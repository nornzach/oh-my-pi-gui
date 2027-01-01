import { randomUUID } from "node:crypto";
import type { HostToolDefinition } from "../../shared/rpc-types";

export type ComputerHostMode = "container-linux" | "native-darwin" | "native-linux";

export interface ComputerCommandRunner {
	command(
		botId: string,
		args: string[],
		stdin?: string,
		options?: { timeoutMs?: number },
	): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

export interface HostToolContentBlock {
	type: "text" | "image";
	text?: string;
	data?: string;
	mimeType?: string;
}

export interface HostToolExecutionResult {
	content: HostToolContentBlock[];
	isError?: boolean;
}

const MAX_COORD = 4096;
const MAX_BG_PROCESSES_PER_BOT = 6;
const MAX_OUTPUT_CHARS = 12_000;
const FOREGROUND_EXEC_TIMEOUT_SECS = 120;
const MAX_KEY_SPEC_LENGTH = 48;
const KEY_PATTERN = /^(?:[A-Za-z][A-Za-z0-9_-]{0,15}\+){0,4}(?:[A-Za-z0-9][A-Za-z0-9_-]{0,31}|[+,./[\]=\-;`\\'])$/;
const X11_PUNCTUATION_KEYSYMS: Record<string, string> = {
	"+": "plus",
	",": "comma",
	".": "period",
	"/": "slash",
	"[": "bracketleft",
	"]": "bracketright",
	"=": "equal",
	"-": "minus",
	";": "semicolon",
	"'": "apostrophe",
	"`": "grave",
	"\\": "backslash",
};
const X11_MODIFIER_ALIASES: Record<string, string> = {
	ctrl: "ctrl",
	control: "ctrl",
	alt: "alt",
	opt: "alt",
	option: "alt",
	shift: "shift",
	super: "super",
	cmd: "super",
	command: "super",
	meta: "super",
};
const X11_KEY_ALIASES: Record<string, string> = {
	return: "Return",
	enter: "Return",
	kp_enter: "KP_Enter",
	tab: "Tab",
	space: "space",
	backspace: "BackSpace",
	delete: "Delete",
	del: "Delete",
	insert: "Insert",
	ins: "Insert",
	escape: "Escape",
	esc: "Escape",
	left: "Left",
	arrowleft: "Left",
	right: "Right",
	arrowright: "Right",
	up: "Up",
	arrowup: "Up",
	down: "Down",
	arrowdown: "Down",
	home: "Home",
	end: "End",
	page_up: "Page_Up",
	pageup: "Page_Up",
	prior: "Page_Up",
	page_down: "Page_Down",
	pagedown: "Page_Down",
	next: "Page_Down",
	f1: "F1",
	f2: "F2",
	f3: "F3",
	f4: "F4",
	f5: "F5",
	f6: "F6",
	f7: "F7",
	f8: "F8",
	f9: "F9",
	f10: "F10",
	f11: "F11",
	f12: "F12",
};
const SAFE_BG_LOG_RE = /^\/tmp\/omp-bg-[0-9a-f]{8}\.log$/;
const SAFE_BG_EXIT_RE = /^\/tmp\/omp-bg-[0-9a-f]{8}\.exit$/;
const MAX_BROWSER_LOG_BYTES = 5 * 1024 * 1024;
const KEEP_BROWSER_LOG_BYTES = 1024 * 1024;
const STALE_BG_FILE_AGE_MINUTES = 60;
const pendingComputerToolCleanups = new Set<Promise<void>>();

export async function waitForAllComputerToolCleanups(timeoutMs = 3_000): Promise<void> {
	if (pendingComputerToolCleanups.size === 0) return;
	const snapshot = [...pendingComputerToolCleanups];
	await Promise.race([Promise.allSettled(snapshot), Bun.sleep(Math.max(50, timeoutMs))]);
}
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IEND = [0x49, 0x45, 0x4e, 0x44];

function normalizeX11KeySpec(keySpec: string): string {
	let mainKey: string;
	let modParts: string[];
	if (keySpec === "+") {
		mainKey = "+";
		modParts = [];
	} else if (keySpec.endsWith("++")) {
		mainKey = "+";
		modParts = keySpec.slice(0, -2).split("+").filter(Boolean);
	} else {
		const parts = keySpec.split("+");
		mainKey = parts.pop()!;
		modParts = parts;
	}
	const normalizedMods = modParts.map(mod => X11_MODIFIER_ALIASES[mod.toLowerCase()] ?? mod);
	const normalizedKey = X11_PUNCTUATION_KEYSYMS[mainKey] ?? X11_KEY_ALIASES[mainKey.toLowerCase()] ?? mainKey;
	return normalizedMods.length > 0 ? `${normalizedMods.join("+")}+${normalizedKey}` : normalizedKey;
}

interface BackgroundProcessRecord {
	id: string;
	botId: string;
	pid: number;
	logFile: string;
	exitFile: string;
	command: string;
	startedAt: number;
}

function asCoord(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${label} must be a finite number.`);
	}
	const rounded = Math.round(value);
	if (rounded < 0 || rounded > MAX_COORD) {
		throw new Error(`${label} must be between 0 and ${MAX_COORD}.`);
	}
	return rounded;
}

function isValidPng(bytes: Uint8Array): boolean {
	if (bytes.byteLength < 24) return false;
	for (let i = 0; i < PNG_SIGNATURE.length; i++) {
		if (bytes[i] !== PNG_SIGNATURE[i]) return false;
	}
	// Check IEND chunk marker near the end of the file (last 12 bytes: length=0, 'IEND', 4-byte crc32).
	const tailStart = Math.max(8, bytes.byteLength - 16);
	for (let i = tailStart; i <= bytes.byteLength - 8; i++) {
		if (
			bytes[i] === PNG_IEND[0] &&
			bytes[i + 1] === PNG_IEND[1] &&
			bytes[i + 2] === PNG_IEND[2] &&
			bytes[i + 3] === PNG_IEND[3]
		) {
			return true;
		}
	}
	return false;
}

export function computerHostToolDefinitions(hostMode: ComputerHostMode = "container-linux"): HostToolDefinition[] {
	const envLabel =
		hostMode === "native-darwin"
			? "the host macOS desktop"
			: hostMode === "native-linux"
				? "the host Linux desktop"
				: "the bot's live Linux desktop (DISPLAY=:99)";
	const pasteShortcut = hostMode === "native-darwin" ? "Cmd+V" : "Ctrl+V";
	const keyExample =
		hostMode === "native-darwin"
			? "Return, Tab, Escape, cmd+l, cmd+c, or cmd+Tab"
			: "Return, Tab, Escape, ctrl+l, or alt+F4";
	const browserDesc =
		hostMode === "native-darwin"
			? "Open an http(s) URL in the macOS host's default browser."
			: hostMode === "native-linux"
				? "Open an http(s) URL in the Linux host's desktop browser."
				: "Open an http(s) URL in the bot's persistent headed Chromium browser on DISPLAY=:99.";
	return [
		{
			name: "computer_screenshot",
			label: "Take desktop screenshot",
			description: `Capture a PNG screenshot of ${envLabel}. Read-only and safe even while human takeover is active.`,
			loadMode: "essential",
			parameters: { type: "object", properties: {} },
		},
		{
			name: "computer_click",
			label: "Click desktop",
			description: `Move pointer to (x, y) and click on ${envLabel}.`,
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					x: { type: "number" },
					y: { type: "number" },
					button: { type: "string", enum: ["left", "middle", "right"] },
					count: { type: "number", minimum: 1, maximum: 3 },
				},
				required: ["x", "y"],
			},
		},
		{
			name: "computer_drag",
			label: "Drag on desktop",
			description: "Press left mouse button at (fromX, fromY), drag to (toX, toY), and release.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					fromX: { type: "number" },
					fromY: { type: "number" },
					toX: { type: "number" },
					toY: { type: "number" },
				},
				required: ["fromX", "fromY", "toX", "toY"],
			},
		},
		{
			name: "computer_type",
			label: "Type Unicode text",
			description: `Paste Unicode/CJK text cleanly into the focused window via clipboard + ${pasteShortcut}.`,
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					text: { type: "string" },
					pressEnter: { type: "boolean" },
				},
				required: ["text"],
			},
		},
		{
			name: "computer_key",
			label: "Press key or shortcut",
			description: `Send a key or hotkey chord such as ${keyExample}.`,
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					key: { type: "string" },
				},
				required: ["key"],
			},
		},
		{
			name: "computer_scroll",
			label: "Scroll desktop",
			description: "Scroll at (x, y) in direction up, down, left, or right.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					x: { type: "number" },
					y: { type: "number" },
					direction: { type: "string", enum: ["up", "down", "left", "right"] },
					amount: { type: "number", minimum: 1, maximum: 20 },
				},
				required: ["x", "y", "direction"],
			},
		},
		{
			name: "computer_open_url",
			label: "Open URL in desktop browser",
			description: browserDesc,
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					url: { type: "string" },
				},
				required: ["url"],
			},
		},
		{
			name: "computer_exec",
			label: "Run desktop shell command",
			description:
				"Run a shell command inside the bot computer. Set background=true for long-running servers or jobs and poll with computer_exec_status.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string" },
					background: { type: "boolean" },
				},
				required: ["command"],
			},
		},
		{
			name: "computer_exec_status",
			label: "Check background command",
			description: "Inspect running state and recent output of a background command started with computer_exec.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					processId: { type: "string" },
				},
				required: ["processId"],
			},
		},
	];
}

export function workspaceBgHostToolDefinitions(): HostToolDefinition[] {
	return [
		{
			name: "workspace_exec_bg",
			label: "Start background command",
			description:
				"Start a long-running shell command in the background inside the bot workspace (max 6 per bot) and poll its logs with workspace_exec_status.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string" },
				},
				required: ["command"],
			},
		},
		{
			name: "workspace_exec_status",
			label: "Check background command",
			description: "Inspect running state, exit code, and recent output of a background command.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					processId: { type: "string" },
				},
				required: ["processId"],
			},
		},
		{
			name: "workspace_exec_stop",
			label: "Stop background command",
			description: "Terminate a running background command and clean up its process group and log files.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					processId: { type: "string" },
				},
				required: ["processId"],
			},
		},
	];
}

export const WORKSPACE_BG_TOOL_NAMES = new Set(workspaceBgHostToolDefinitions().map(tool => tool.name));
export const COMPUTER_TOOL_NAMES = new Set([
	...computerHostToolDefinitions().map(tool => tool.name),
	...WORKSPACE_BG_TOOL_NAMES,
]);

const MACOS_KEY_CODES: Record<string, number> = {
	return: 36,
	enter: 36,
	kp_enter: 76,
	tab: 48,
	space: 49,
	backspace: 51,
	delete: 117,
	del: 117,
	escape: 53,
	esc: 53,
	left: 123,
	arrowleft: 123,
	right: 124,
	arrowright: 124,
	down: 125,
	arrowdown: 125,
	up: 126,
	arrowup: 126,
	home: 115,
	end: 119,
	page_up: 116,
	pageup: 116,
	prior: 116,
	page_down: 121,
	pagedown: 121,
	next: 121,
	minus: 27,
	equal: 24,
	plus: 24,
	comma: 43,
	period: 47,
	slash: 44,
	bracketleft: 33,
	bracketright: 30,
	semicolon: 41,
	apostrophe: 39,
	grave: 50,
	backslash: 42,
	f1: 122,
	f2: 120,
	f3: 99,
	f4: 118,
	f5: 96,
	f6: 97,
	f7: 98,
	f8: 100,
	f9: 101,
	f10: 109,
	f11: 103,
	f12: 111,
};

const MACOS_AX_TRUST_PREAMBLE =
	'ObjC.import("ApplicationServices"); if (!$.AXIsProcessTrusted()) { throw new Error("macOS Accessibility permission is required. Enable it for the terminal/bot-host runner in System Settings -> Privacy & Security -> Accessibility."); }';

function buildMacOsKeyAppleScript(keySpec: string): string {
	// Support chords ending with literal '+' such as "cmd++" or "+".
	let mainKey: string;
	let modParts: string[];
	if (keySpec === "+") {
		mainKey = "+";
		modParts = [];
	} else if (keySpec.endsWith("++")) {
		mainKey = "+";
		modParts = keySpec
			.slice(0, -2)
			.split("+")
			.map(p => p.trim())
			.filter(Boolean);
	} else {
		const parts = keySpec
			.split("+")
			.map(p => p.trim())
			.filter(Boolean);
		if (parts.length === 0) throw new Error("Invalid macOS key specification.");
		mainKey = parts.pop()!;
		modParts = parts;
	}
	const modifiers: string[] = [];
	let hasShift = false;
	for (const mod of modParts) {
		const lower = mod.toLowerCase();
		if (lower === "cmd" || lower === "command" || lower === "super" || lower === "meta") {
			modifiers.push("command down");
		} else if (lower === "ctrl" || lower === "control") {
			modifiers.push("control down");
		} else if (lower === "alt" || lower === "opt" || lower === "option") {
			modifiers.push("option down");
		} else if (lower === "shift") {
			hasShift = true;
			modifiers.push("shift down");
		} else {
			throw new Error(`Unsupported macOS modifier: ${mod}`);
		}
	}
	if (mainKey === "+" || mainKey.toLowerCase() === "plus") {
		if (!hasShift) modifiers.push("shift down");
		const usingClause = modifiers.length > 0 ? ` using {${modifiers.join(", ")}}` : "";
		return `tell application "System Events" to key code 24${usingClause}`;
	}
	const usingClause = modifiers.length > 0 ? ` using {${modifiers.join(", ")}}` : "";
	const code = MACOS_KEY_CODES[mainKey.toLowerCase()];
	if (code !== undefined) {
		return `tell application "System Events" to key code ${code}${usingClause}`;
	}
	if (mainKey.length === 1) {
		// Lowercase single-char keys when Shift was not explicitly requested so cmd+V does not send Cmd+Shift+V.
		const normalizedChar =
			!hasShift && /[A-Z]/.test(mainKey) && modifiers.length > 0 ? mainKey.toLowerCase() : mainKey;
		const escaped = normalizedChar.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
		return `tell application "System Events" to keystroke "${escaped}"${usingClause}`;
	}
	throw new Error(`Unsupported macOS key: ${mainKey}`);
}

export class ComputerToolExecutor {
	readonly #runner: ComputerCommandRunner;
	readonly #isTakeoverHeld: (botId: string) => boolean;
	readonly #hostMode: ComputerHostMode;
	readonly #bgProcesses = new Map<string, BackgroundProcessRecord>();
	readonly #cleanupGeneration = new Map<string, number>();
	readonly #sweptBots = new Set<string>();

	constructor(
		runner: ComputerCommandRunner,
		isTakeoverHeld: (botId: string) => boolean,
		options?: { hostMode?: ComputerHostMode },
	) {
		this.#runner = runner;
		this.#isTakeoverHeld = isTakeoverHeld;
		this.#hostMode = options?.hostMode ?? "container-linux";
	}

	get hostMode(): ComputerHostMode {
		return this.#hostMode;
	}

	#linuxDisplayPrefix(): string {
		return this.#hostMode === "native-linux" ? `DISPLAY="\${DISPLAY:-:0}"` : "DISPLAY=:99";
	}

	canHandle(toolName: string): boolean {
		return COMPUTER_TOOL_NAMES.has(toolName);
	}

	#killBgProcess(botId: string, pid: number, logFile: string, exitFile?: string): Promise<void> {
		const filesToRemove = [
			...(SAFE_BG_LOG_RE.test(logFile) ? [`'${logFile}'`] : []),
			...(exitFile && SAFE_BG_EXIT_RE.test(exitFile) ? [`'${exitFile}'`] : []),
		];
		const rmClause = filesToRemove.length > 0 ? `; rm -f ${filesToRemove.join(" ")} 2>/dev/null || true` : "";
		// Terminate the entire background process group (and direct PID fallback) so grandchildren never leak.
		const killPromise = this.#runner
			.command(
				botId,
				[
					"sh",
					"-c",
					`kill -TERM -- "-$1" 2>/dev/null || true; kill -TERM "$1" 2>/dev/null || true; sleep 0.2; kill -KILL -- "-$1" 2>/dev/null || true; kill -KILL "$1" 2>/dev/null || true${rmClause}`,
					"sh",
					String(pid),
				],
				undefined,
				{ timeoutMs: 5_000 },
			)
			.then(() => undefined)
			.catch(() => undefined);
		pendingComputerToolCleanups.add(killPromise);
		void killPromise.finally(() => {
			pendingComputerToolCleanups.delete(killPromise);
		});
		return killPromise;
	}

	/**
	 * Rotate `/tmp/omp-browser.log` when > 5 MiB and remove stale `/tmp/omp-bg-*`
	 * files orphaned across restarts so the 512 MiB `/tmp` tmpfs never fills (P4-13).
	 */
	sweepStaleTmpFiles(botId: string, options?: { removeAllBgFiles?: boolean }): Promise<void> {
		if (this.#hostMode === "native-darwin") {
			return Promise.resolve();
		}
		const bgCleanupClause = options?.removeAllBgFiles
			? "rm -f /tmp/omp-bg-*.log /tmp/omp-bg-*.exit 2>/dev/null || true"
			: `find /tmp -maxdepth 1 \\( -name "omp-bg-*.log" -o -name "omp-bg-*.exit" \\) -mmin +${STALE_BG_FILE_AGE_MINUTES} -delete 2>/dev/null || true`;
		const browserRotateClause = `if [ -f /tmp/omp-browser.log ]; then sz=$(wc -c < /tmp/omp-browser.log 2>/dev/null || echo 0); if [ "$sz" -gt ${MAX_BROWSER_LOG_BYTES} ]; then tail -c ${KEEP_BROWSER_LOG_BYTES} /tmp/omp-browser.log > /tmp/omp-browser.log.tmp 2>/dev/null && mv /tmp/omp-browser.log.tmp /tmp/omp-browser.log 2>/dev/null || : > /tmp/omp-browser.log; fi; fi`;
		const sweepPromise = this.#runner
			.command(botId, ["sh", "-c", `${bgCleanupClause}; ${browserRotateClause}`], undefined, { timeoutMs: 5_000 })
			.then(() => undefined)
			.catch(() => undefined);
		pendingComputerToolCleanups.add(sweepPromise);
		void sweepPromise.finally(() => {
			pendingComputerToolCleanups.delete(sweepPromise);
		});
		return sweepPromise;
	}

	cleanupBot(botId: string): Promise<void> {
		this.#cleanupGeneration.set(botId, (this.#cleanupGeneration.get(botId) ?? 0) + 1);
		const tasks: Array<Promise<void>> = [];
		for (const [id, rec] of this.#bgProcesses) {
			if (rec.botId !== botId) continue;
			this.#bgProcesses.delete(id);
			tasks.push(this.#killBgProcess(botId, rec.pid, rec.logFile, rec.exitFile));
		}
		tasks.push(this.sweepStaleTmpFiles(botId, { removeAllBgFiles: true }));
		return Promise.allSettled(tasks).then(() => undefined);
	}

	async stopBgProcess(
		botId: string,
		processId: string,
	): Promise<{ stopped: boolean; processId: string; pid?: number; output?: string }> {
		const cleanId = processId.trim();
		if (!cleanId) throw new Error("processId is required.");
		const record = this.#bgProcesses.get(cleanId);
		if (!record || record.botId !== botId) {
			throw new Error(`Background process '${cleanId}' not found.`);
		}
		this.#bgProcesses.delete(cleanId);
		let tailOutput = "";
		if (SAFE_BG_LOG_RE.test(record.logFile)) {
			const logRes = await this.#runner
				.command(botId, ["sh", "-c", 'tail -c 8000 "$1" 2>/dev/null || true', "sh", record.logFile], undefined, {
					timeoutMs: 5_000,
				})
				.catch(() => null);
			if (logRes?.exitCode === 0) {
				tailOutput = logRes.stdout.slice(0, MAX_OUTPUT_CHARS);
			}
		}
		await this.#killBgProcess(botId, record.pid, record.logFile, record.exitFile);
		return {
			stopped: true,
			processId: cleanId,
			pid: record.pid,
			...(tailOutput ? { output: tailOutput } : {}),
		};
	}

	async execute(botId: string, toolName: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const isReadOnly =
			toolName === "computer_screenshot" ||
			toolName === "computer_exec_status" ||
			toolName === "workspace_exec_status";
		if (!isReadOnly && this.#isTakeoverHeld(botId)) {
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: "Control is currently held by the user (Takeover mode). Wait until the user releases control before performing desktop or browser mutations.",
					},
				],
			};
		}

		try {
			switch (toolName) {
				case "computer_screenshot":
					return await this.#screenshot(botId);
				case "computer_click":
					return await this.#click(botId, args);
				case "computer_drag":
					return await this.#drag(botId, args);
				case "computer_type":
					return await this.#type(botId, args);
				case "computer_key":
					return await this.#key(botId, args);
				case "computer_scroll":
					return await this.#scroll(botId, args);
				case "computer_open_url":
					return await this.#openUrl(botId, args);
				case "computer_exec":
					return await this.#exec(botId, args);
				case "workspace_exec_bg":
					return await this.#exec(botId, { command: args.command, background: true });
				case "computer_exec_status":
				case "workspace_exec_status":
					return await this.#execStatus(botId, args);
				case "computer_exec_stop":
				case "workspace_exec_stop": {
					const processId = typeof args.processId === "string" ? args.processId.trim() : "";
					const result = await this.stopBgProcess(botId, processId);
					return { content: [{ type: "text", text: JSON.stringify(result) }] };
				}
				default:
					return { isError: true, content: [{ type: "text", text: `Unknown computer tool: ${toolName}` }] };
			}
		} catch (error) {
			return {
				isError: true,
				content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
			};
		}
	}

	async #screenshot(botId: string): Promise<HostToolExecutionResult> {
		// Use suffix-free `mktemp -d` + UUID filename so BSD mktemp on macOS (which ignores non-trailing X's)
		// and GNU mktemp on Linux both produce a private, collision-free `.png` path.
		const uniquePngName = `omp-screen-${randomUUID()}.png`;
		// On macOS Retina displays, rescale the PNG to logical point dimensions so coordinates match CGPointMake(x, y).
		const macScript = [
			"umask 077",
			`tmpBase="\${TMPDIR:-/tmp}"`,
			`tmpBase="\${tmpBase%/}"`,
			`tmpDir="$(mktemp -d "\${tmpBase:-/tmp}/omp-screen-XXXXXX")"`,
			"trap 'rm -rf \"$tmpDir\"' EXIT",
			`tmp="$tmpDir/${uniquePngName}"`,
			'screencapture -x -t png "$tmp"',
			'dims="$(osascript -l JavaScript -e \'ObjC.import("CoreGraphics"); const d = $.CGMainDisplayID(); $.CGDisplayPixelsHigh(d) + " " + $.CGDisplayPixelsWide(d);\' 2>/dev/null || true)"',
			'if [ -n "$dims" ] && command -v sips >/dev/null 2>&1; then sips -z $dims "$tmp" >/dev/null 2>&1 || true; fi',
			"base64 < \"$tmp\" | tr -d '\\n'",
		].join(" && ");
		const script =
			this.#hostMode === "native-darwin"
				? macScript
				: this.#hostMode === "native-linux"
					? `umask 077 && tmpBase="\${TMPDIR:-/tmp}" && tmpBase="\${tmpBase%/}" && tmpDir="$(mktemp -d "\${tmpBase:-/tmp}/omp-screen-XXXXXX")" && trap 'rm -rf "$tmpDir"' EXIT && tmp="$tmpDir/${uniquePngName}" && if [ -n "\${WAYLAND_DISPLAY:-}" ] && command -v grim >/dev/null 2>&1; then grim "$tmp"; elif command -v scrot >/dev/null 2>&1; then DISPLAY="\${DISPLAY:-:0}" scrot -z -o "$tmp"; elif command -v grim >/dev/null 2>&1; then grim "$tmp"; elif command -v import >/dev/null 2>&1; then DISPLAY="\${DISPLAY:-:0}" import -window root "$tmp"; else echo "No screenshot tool (scrot/grim/import) found." >&2; exit 1; fi && base64 < "$tmp" | tr -d '\\n'`
					: `umask 077 && tmpDir="$(mktemp -d /tmp/omp-screen-XXXXXX)" && trap 'rm -rf "$tmpDir"' EXIT && tmp="$tmpDir/${uniquePngName}" && DISPLAY=:99 scrot -z -o "$tmp" && base64 < "$tmp" | tr -d '\\n'`;
		const res = await this.#runner.command(botId, ["sh", "-c", script]);
		if (res.exitCode !== 0) {
			throw new Error(res.stderr.trim() || "Failed to capture desktop screenshot.");
		}
		const b64 = res.stdout.replace(/\s+/g, "");
		const bytes = Uint8Array.from(Buffer.from(b64, "base64"));
		if (!isValidPng(bytes)) {
			throw new Error("Captured screenshot was truncated or not a valid PNG.");
		}
		return {
			content: [
				{ type: "image", data: b64, mimeType: "image/png" },
				{ type: "text", text: `Screenshot captured (${bytes.byteLength} bytes PNG).` },
			],
		};
	}

	async #click(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const x = asCoord(args.x, "x");
		const y = asCoord(args.y, "y");
		const rawButton = args.button === undefined ? "left" : typeof args.button === "string" ? args.button : "";
		if (rawButton !== "left" && rawButton !== "middle" && rawButton !== "right") {
			throw new Error("button must be one of left, middle, right.");
		}
		const rawCount = typeof args.count === "number" && Number.isFinite(args.count) ? Math.round(args.count) : 1;
		const count = Math.max(1, Math.min(3, rawCount));
		if (this.#hostMode === "native-darwin") {
			const jxa = [
				MACOS_AX_TRUST_PREAMBLE,
				'ObjC.import("CoreGraphics");',
				`const pt = $.CGPointMake(${x}, ${y});`,
				`const btn = ${rawButton === "right" ? "$.kCGMouseButtonRight" : rawButton === "middle" ? "$.kCGMouseButtonCenter" : "$.kCGMouseButtonLeft"};`,
				`const downType = ${rawButton === "right" ? "$.kCGEventRightMouseDown" : rawButton === "middle" ? "$.kCGEventOtherMouseDown" : "$.kCGEventLeftMouseDown"};`,
				`const upType = ${rawButton === "right" ? "$.kCGEventRightMouseUp" : rawButton === "middle" ? "$.kCGEventOtherMouseUp" : "$.kCGEventLeftMouseUp"};`,
				"const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft);",
				"$.CGEventPost($.kCGHIDEventTap, move);",
				`for (let i = 1; i <= ${count}; i++) {`,
				"  const down = $.CGEventCreateMouseEvent(null, downType, pt, btn);",
				"  $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, i);",
				"  $.CGEventPost($.kCGHIDEventTap, down);",
				"  const up = $.CGEventCreateMouseEvent(null, upType, pt, btn);",
				"  $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, i);",
				"  $.CGEventPost($.kCGHIDEventTap, up);",
				"  delay(0.05);",
				"}",
			].join("\n");
			const res = await this.#runner.command(botId, ["osascript", "-l", "JavaScript", "-e", jxa]);
			if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "macOS desktop click failed.");
			return { content: [{ type: "text", text: `Clicked (${x}, ${y}) button=${rawButton} count=${count}.` }] };
		}
		const btnMap: Record<"left" | "middle" | "right", string> = { left: "1", middle: "2", right: "3" };
		const button = btnMap[rawButton];
		const res =
			this.#hostMode === "native-linux"
				? await this.#runner.command(botId, [
						"sh",
						"-c",
						`${this.#linuxDisplayPrefix()} xdotool mousemove --sync "$1" "$2" click --repeat "$3" --delay 100 "$4"`,
						"sh",
						String(x),
						String(y),
						String(count),
						button,
					])
				: await this.#runner.command(botId, [
						"env",
						"DISPLAY=:99",
						"xdotool",
						"mousemove",
						"--sync",
						String(x),
						String(y),
						"click",
						"--repeat",
						String(count),
						"--delay",
						"100",
						button,
					]);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Desktop click failed.");
		return { content: [{ type: "text", text: `Clicked (${x}, ${y}) button=${rawButton} count=${count}.` }] };
	}

	async #drag(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const fromX = asCoord(args.fromX, "fromX");
		const fromY = asCoord(args.fromY, "fromY");
		const toX = asCoord(args.toX, "toX");
		const toY = asCoord(args.toY, "toY");
		if (this.#hostMode === "native-darwin") {
			const jxa = [
				MACOS_AX_TRUST_PREAMBLE,
				'ObjC.import("CoreGraphics");',
				`const start = $.CGPointMake(${fromX}, ${fromY});`,
				`const end = $.CGPointMake(${toX}, ${toY});`,
				"$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, start, $.kCGMouseButtonLeft));",
				"$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, start, $.kCGMouseButtonLeft));",
				"delay(0.06);",
				"for (let i = 1; i <= 6; i++) {",
				`  const pt = $.CGPointMake(${fromX} + (${toX} - ${fromX}) * (i / 6), ${fromY} + (${toY} - ${fromY}) * (i / 6));`,
				"  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDragged, pt, $.kCGMouseButtonLeft));",
				"  delay(0.02);",
				"}",
				"$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, end, $.kCGMouseButtonLeft));",
			].join("\n");
			const res = await this.#runner.command(botId, ["osascript", "-l", "JavaScript", "-e", jxa]);
			if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "macOS desktop drag failed.");
			return { content: [{ type: "text", text: `Dragged from (${fromX}, ${fromY}) to (${toX}, ${toY}).` }] };
		}
		const res =
			this.#hostMode === "native-linux"
				? await this.#runner.command(botId, [
						"sh",
						"-c",
						`${this.#linuxDisplayPrefix()} xdotool mousemove --sync "$1" "$2" mousedown 1 mousemove --sync "$3" "$4" mouseup 1`,
						"sh",
						String(fromX),
						String(fromY),
						String(toX),
						String(toY),
					])
				: await this.#runner.command(botId, [
						"env",
						"DISPLAY=:99",
						"xdotool",
						"mousemove",
						"--sync",
						String(fromX),
						String(fromY),
						"mousedown",
						"1",
						"mousemove",
						"--sync",
						String(toX),
						String(toY),
						"mouseup",
						"1",
					]);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Desktop drag failed.");
		return { content: [{ type: "text", text: `Dragged from (${fromX}, ${fromY}) to (${toX}, ${toY}).` }] };
	}

	async #type(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const text = typeof args.text === "string" ? args.text : "";
		if (!text) throw new Error("text is required.");
		const pressEnter = args.pressEnter === true;
		if (this.#hostMode === "native-darwin") {
			// Pipe raw UTF-8 text via stdin directly to pbcopy (avoids base64 -D vs GNU -d drift & ARG_MAX).
			const script = [
				"export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8",
				"pbcopy",
				'osascript -e \'tell application "System Events" to keystroke "v" using command down\'',
				...(pressEnter ? ["sleep 0.08", "osascript -e 'tell application \"System Events\" to key code 36'"] : []),
			].join(" && ");
			const res = await this.#runner.command(botId, ["sh", "-c", script], text);
			if (res.exitCode !== 0) {
				const errMsg = res.stderr.trim();
				if (errMsg.includes("1002")) {
					throw new Error(
						"macOS Accessibility permission is required to paste text. Enable it in System Settings -> Privacy & Security -> Accessibility.",
					);
				}
				throw new Error(errMsg || "macOS desktop type failed.");
			}
			return {
				content: [{ type: "text", text: `Typed ${text.length} chars${pressEnter ? " + Enter" : ""}.` }],
			};
		}
		const x11PasteBlock = [
			'tmp="$(mktemp /tmp/omp-type-XXXXXX)"',
			'chk="$(mktemp /tmp/omp-type-chk-XXXXXX)"',
			'trap \'rm -f "$tmp" "$chk"\' EXIT',
			'cat > "$tmp"',
			'setsid xclip -selection clipboard -i < "$tmp" >/dev/null 2>&1 & ok=0; for i in $(seq 1 20); do xclip -selection clipboard -o > "$chk" 2>/dev/null || true; if cmp -s "$tmp" "$chk"; then ok=1; break; fi; sleep 0.05; done; [ "$ok" -eq 1 ] || { echo "Failed to set X11 clipboard via xclip." >&2; exit 1; }',
			"xdotool key --clearmodifiers ctrl+v",
			...(pressEnter ? ["xdotool key --clearmodifiers Return"] : []),
		].join(" && ");
		if (this.#hostMode === "native-linux") {
			const waylandPaste = `wl-copy && if command -v ydotool >/dev/null 2>&1; then ydotool key 29:1 47:1 47:0 29:0${pressEnter ? " && ydotool key 28:1 28:0" : ""}; elif command -v wtype >/dev/null 2>&1; then wtype -M ctrl -k v -m ctrl${pressEnter ? " && wtype -k Return" : ""}; else echo "Wayland typing requires ydotool or wtype." >&2; exit 1; fi`;
			const script = `umask 077 && if [ -n "\${WAYLAND_DISPLAY:-}" ] && command -v wl-copy >/dev/null 2>&1; then ${waylandPaste}; else export DISPLAY="\${DISPLAY:-:0}" && ${x11PasteBlock}; fi`;
			const res = await this.#runner.command(botId, ["sh", "-c", script], text);
			if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Linux desktop type failed.");
			return {
				content: [{ type: "text", text: `Typed ${text.length} chars${pressEnter ? " + Enter" : ""}.` }],
			};
		}
		// Container Linux fallback: pipe UTF-8 text via stdin so secrets never appear in argv/cmdline.
		const script = `umask 077 && export DISPLAY=:99 && ${x11PasteBlock}`;
		const res = await this.#runner.command(botId, ["sh", "-c", script], text);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Desktop type failed.");
		return {
			content: [{ type: "text", text: `Typed ${text.length} chars${pressEnter ? " + Enter" : ""}.` }],
		};
	}

	async #key(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const key = typeof args.key === "string" ? args.key.trim() : "";
		if (!key || key.length > MAX_KEY_SPEC_LENGTH || !KEY_PATTERN.test(key)) {
			throw new Error(
				this.#hostMode === "native-darwin" ? "Invalid macOS key specification." : "Invalid X11 key specification.",
			);
		}
		if (this.#hostMode === "native-darwin") {
			const appleScript = buildMacOsKeyAppleScript(key);
			const res = await this.#runner.command(botId, ["osascript", "-e", appleScript]);
			if (res.exitCode !== 0) {
				const errMsg = res.stderr.trim();
				if (errMsg.includes("1002")) {
					throw new Error(
						"macOS Accessibility permission is required to send keys. Enable it in System Settings -> Privacy & Security -> Accessibility.",
					);
				}
				throw new Error(errMsg || `macOS key press '${key}' failed.`);
			}
			return { content: [{ type: "text", text: `Pressed key ${key}.` }] };
		}
		const x11Key = normalizeX11KeySpec(key);
		const res =
			this.#hostMode === "native-linux"
				? await this.#runner.command(botId, [
						"sh",
						"-c",
						`${this.#linuxDisplayPrefix()} xdotool key --clearmodifiers "$1"`,
						"sh",
						x11Key,
					])
				: await this.#runner.command(botId, ["env", "DISPLAY=:99", "xdotool", "key", "--clearmodifiers", x11Key]);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `Key press '${key}' failed.`);
		return { content: [{ type: "text", text: `Pressed key ${key}.` }] };
	}

	async #scroll(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const x = asCoord(args.x, "x");
		const y = asCoord(args.y, "y");
		const direction = typeof args.direction === "string" ? args.direction : "";
		const dirMap: Record<string, string> = { up: "4", down: "5", left: "6", right: "7" };
		const dir = dirMap[direction];
		if (!dir) throw new Error("direction must be one of up, down, left, right.");
		const rawAmount = typeof args.amount === "number" && Number.isFinite(args.amount) ? Math.round(args.amount) : 3;
		const amount = Math.max(1, Math.min(20, rawAmount));
		if (this.#hostMode === "native-darwin") {
			const dy = direction === "up" ? amount * 3 : direction === "down" ? -amount * 3 : 0;
			const dx = direction === "left" ? amount * 3 : direction === "right" ? -amount * 3 : 0;
			const jxa = [
				MACOS_AX_TRUST_PREAMBLE,
				'ObjC.import("CoreGraphics");',
				`const pt = $.CGPointMake(${x}, ${y});`,
				"$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft));",
				`const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, ${dy}, ${dx});`,
				"$.CGEventPost($.kCGHIDEventTap, ev);",
			].join("\n");
			const res = await this.#runner.command(botId, ["osascript", "-l", "JavaScript", "-e", jxa]);
			if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "macOS desktop scroll failed.");
			return { content: [{ type: "text", text: `Scrolled ${direction} x${amount} at (${x}, ${y}).` }] };
		}
		const res =
			this.#hostMode === "native-linux"
				? await this.#runner.command(botId, [
						"sh",
						"-c",
						`${this.#linuxDisplayPrefix()} xdotool mousemove --sync "$1" "$2" click --repeat "$3" --delay 80 "$4"`,
						"sh",
						String(x),
						String(y),
						String(amount),
						dir,
					])
				: await this.#runner.command(botId, [
						"env",
						"DISPLAY=:99",
						"xdotool",
						"mousemove",
						"--sync",
						String(x),
						String(y),
						"click",
						"--repeat",
						String(amount),
						"--delay",
						"80",
						dir,
					]);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Desktop scroll failed.");
		return { content: [{ type: "text", text: `Scrolled ${direction} x${amount} at (${x}, ${y}).` }] };
	}

	async #openUrl(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const raw = typeof args.url === "string" ? args.url.trim() : "";
		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			throw new Error("url must be a valid http:// or https:// URL.");
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error("Only http:// and https:// URLs are allowed.");
		}
		if (this.#hostMode === "native-darwin") {
			const res = await this.#runner.command(botId, ["open", parsed.toString()]);
			if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Failed to open URL on macOS.");
			return { content: [{ type: "text", text: `Opened ${parsed.toString()} in default macOS browser.` }] };
		}
		if (this.#hostMode === "native-linux") {
			const res = await this.#runner.command(botId, [
				"sh",
				"-c",
				`command -v xdg-open >/dev/null 2>&1 || { echo "xdg-open not found." >&2; exit 1; }; ${this.#linuxDisplayPrefix()} nohup xdg-open "$1" >/dev/null 2>&1 &`,
				"sh",
				parsed.toString(),
			]);
			if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Failed to open URL on Linux desktop.");
			return { content: [{ type: "text", text: `Opened ${parsed.toString()} in host browser.` }] };
		}
		const res = await this.#runner.command(botId, [
			"sh",
			"-c",
			`if [ -f /tmp/omp-browser.log ]; then sz=$(wc -c < /tmp/omp-browser.log 2>/dev/null || echo 0); if [ "$sz" -gt ${MAX_BROWSER_LOG_BYTES} ]; then tail -c ${KEEP_BROWSER_LOG_BYTES} /tmp/omp-browser.log > /tmp/omp-browser.log.tmp 2>/dev/null && mv /tmp/omp-browser.log.tmp /tmp/omp-browser.log 2>/dev/null || : > /tmp/omp-browser.log; fi; fi; browser="$(command -v chromium || command -v chromium-browser || command -v google-chrome || true)"; [ -n "$browser" ] || { echo "Chromium browser not found." >&2; exit 1; }; DISPLAY=:99 nohup "$browser" --no-sandbox --disable-dev-shm-usage --disk-cache-size=134217728 --media-cache-size=67108864 --user-data-dir=/data/browser-profile "$1" >>/tmp/omp-browser.log 2>&1 &`,
			"sh",
			parsed.toString(),
		]);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Failed to launch browser.");
		return { content: [{ type: "text", text: `Opened ${parsed.toString()} in Chromium.` }] };
	}

	async #exec(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const command = typeof args.command === "string" ? args.command.trim() : "";
		if (!command) throw new Error("command is required.");
		const background = args.background === true;
		if (!background) {
			const res = await this.#runner.command(
				botId,
				[
					"sh",
					"-c",
					`if command -v timeout >/dev/null 2>&1; then timeout -k 5 ${FOREGROUND_EXEC_TIMEOUT_SECS} sh -lc "$1"; else sh -lc "$1"; fi`,
					"sh",
					command,
				],
				undefined,
				{ timeoutMs: FOREGROUND_EXEC_TIMEOUT_SECS * 1000 },
			);
			const output = [res.stdout.trimEnd(), res.stderr ? `[stderr]\n${res.stderr.trimEnd()}` : ""]
				.filter(Boolean)
				.join("\n")
				.slice(0, MAX_OUTPUT_CHARS);
			const timeoutNote = res.exitCode === 124 ? `\n[timed out after ${FOREGROUND_EXEC_TIMEOUT_SECS}s]` : "";
			return {
				isError: res.exitCode !== 0,
				content: [{ type: "text", text: `${output || "(no output)"}${timeoutNote}\n[exit ${res.exitCode}]` }],
			};
		}

		const cleanupGen = this.#cleanupGeneration.get(botId) ?? 0;

		if (!this.#sweptBots.has(botId)) {
			this.#sweptBots.add(botId);
			await this.sweepStaleTmpFiles(botId);
		}

		// Prune exited background jobs for this bot before enforcing the cap.
		for (const rec of [...this.#bgProcesses.values()]) {
			if (rec.botId !== botId) continue;
			const probe = await this.#runner
				.command(botId, [
					"sh",
					"-c",
					'if kill -0 "$1" 2>/dev/null; then exit 0; else rm -f "$2" "$3" 2>/dev/null || true; exit 1; fi',
					"sh",
					String(rec.pid),
					rec.logFile,
					rec.exitFile,
				])
				.catch(() => ({ exitCode: 1 }));
			if (probe.exitCode !== 0) this.#bgProcesses.delete(rec.id);
		}
		const activeForBot = [...this.#bgProcesses.values()].filter(rec => rec.botId === botId);
		if (activeForBot.length >= MAX_BG_PROCESSES_PER_BOT) {
			throw new Error(`Background process limit (${MAX_BG_PROCESSES_PER_BOT}) reached for this bot.`);
		}
		const processId = `bg-${randomUUID().slice(0, 8)}`;
		const logFile = `/tmp/omp-${processId}.log`;
		const exitFile = `/tmp/omp-${processId}.exit`;
		// Launch in a dedicated process group / session (setsid on Linux, python3 start_new_session on macOS,
		// nohup fallback) and record the command's exit code to `.exit` so `#execStatus` returns real `exitCode`
		// and `cleanupBot`/`stopBgProcess` can kill the full process tree via `-pid`.
		const bgLaunchScript = [
			"umask 077 &&",
			'if command -v setsid >/dev/null 2>&1; then setsid sh -c \'sh -lc "$1"; ec=$?; printf "%s\\n" "$ec" > "$2"; exit "$ec"\' _ "$1" "$3" >"$2" 2>&1 </dev/null & echo $!;',
			'elif command -v python3 >/dev/null 2>&1; then python3 -c \'import subprocess, sys; f=open(sys.argv[2], "wb"); p=subprocess.Popen(["sh", "-c", "sh -lc \\"$1\\"; ec=$?; printf \\"%s\\\\n\\" \\"$ec\\" > \\"$2\\"; exit \\"$ec\\"", "_", sys.argv[1], sys.argv[3]], stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, start_new_session=True); print(p.pid)\' "$1" "$2" "$3";',
			'else nohup sh -c \'sh -lc "$1"; ec=$?; printf "%s\\n" "$ec" > "$2"; exit "$ec"\' _ "$1" "$3" >"$2" 2>&1 </dev/null & echo $!; fi',
		].join(" ");
		const res = await this.#runner.command(botId, ["sh", "-c", bgLaunchScript, "sh", command, logFile, exitFile]);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Failed to start background process.");
		const pid = Number.parseInt(res.stdout.trim(), 10);
		if (!Number.isInteger(pid) || pid <= 0) throw new Error("Could not read background process PID.");
		if ((this.#cleanupGeneration.get(botId) ?? 0) !== cleanupGen) {
			void this.#killBgProcess(botId, pid, logFile, exitFile);
			throw new Error("Bot was stopped while starting background process.");
		}
		this.#bgProcesses.set(processId, {
			id: processId,
			botId,
			pid,
			logFile,
			exitFile,
			command,
			startedAt: Date.now(),
		});
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify({ processId, pid, logFile, status: "running" }),
				},
			],
		};
	}

	async #execStatus(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const processId = typeof args.processId === "string" ? args.processId.trim() : "";
		if (!processId) throw new Error("processId is required.");
		const record = this.#bgProcesses.get(processId);
		if (!record || record.botId !== botId) {
			throw new Error(`Background process '${processId}' not found.`);
		}
		const res = await this.#runner.command(botId, [
			"sh",
			"-c",
			'if kill -0 "$1" 2>/dev/null; then echo RUNNING; tail -c 8000 "$2" 2>/dev/null || true; else ec=""; [ -f "$3" ] && ec="$(tr -dc "0-9" < "$3" 2>/dev/null || true)"; if [ -n "$ec" ]; then echo "EXITED $ec"; else echo EXITED; fi; tail -c 8000 "$2" 2>/dev/null || true; rm -f "$2" "$3" 2>/dev/null || true; fi',
			"sh",
			String(record.pid),
			record.logFile,
			record.exitFile,
		]);
		if (res.exitCode !== 0) {
			throw new Error(res.stderr.trim() || "Failed to inspect background process status.");
		}
		const [statusLine, ...rest] = res.stdout.split("\n");
		const trimmedStatus = statusLine?.trim() ?? "";
		let running: boolean;
		let exitCode: number | null = null;
		if (trimmedStatus === "RUNNING") {
			running = true;
		} else if (trimmedStatus === "EXITED" || trimmedStatus.startsWith("EXITED ")) {
			running = false;
			const rawCode = trimmedStatus.slice("EXITED".length).trim();
			if (/^\d+$/.test(rawCode)) {
				exitCode = Number.parseInt(rawCode, 10);
			}
		} else {
			throw new Error("Unexpected background process status response.");
		}
		if (!running) this.#bgProcesses.delete(processId);
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify({
						processId,
						pid: record.pid,
						running,
						...(running ? {} : { exitCode }),
						output: rest.join("\n").slice(0, MAX_OUTPUT_CHARS),
					}),
				},
			],
		};
	}
}
