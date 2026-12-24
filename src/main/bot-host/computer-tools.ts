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
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_+-]{0,47}$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IEND = [0x49, 0x45, 0x4e, 0x44];

interface BackgroundProcessRecord {
	id: string;
	botId: string;
	pid: number;
	logFile: string;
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
	// Check IEND chunk marker near the end of the file (last 12 bytes: length=0, 'IEND', crc32)
	const tailStart = Math.max(8, bytes.byteLength - 16);
	for (let i = tailStart; i <= bytes.byteLength - 4; i++) {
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
	escape: 53,
	esc: 53,
	left: 123,
	right: 124,
	down: 125,
	up: 126,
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

	cleanupBot(botId: string): void {
		for (const [id, rec] of this.#bgProcesses) {
			if (rec.botId !== botId) continue;
			this.#bgProcesses.delete(id);
			if (this.#hostMode !== "container-linux") {
				void this.#runner
					.command(botId, ["sh", "-c", 'kill -TERM "$1" 2>/dev/null || true', "sh", String(rec.pid)], undefined, {
						timeoutMs: 5_000,
					})
					.catch(() => undefined);
			}
		}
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
		// On macOS Retina displays, rescale the PNG to logical point dimensions so coordinates match CGPointMake(x, y).
		const macScript = [
			"umask 077",
			'tmp="$(mktemp /tmp/omp-screen-XXXXXX.png)"',
			"trap 'rm -f \"$tmp\"' EXIT",
			'screencapture -x -t png "$tmp"',
			'dims="$(osascript -l JavaScript -e \'ObjC.import("CoreGraphics"); const d = $.CGMainDisplayID(); $.CGDisplayPixelsHigh(d) + " " + $.CGDisplayPixelsWide(d);\' 2>/dev/null || true)"',
			'if [ -n "$dims" ] && command -v sips >/dev/null 2>&1; then sips -z $dims "$tmp" >/dev/null 2>&1 || true; fi',
			"base64 < \"$tmp\" | tr -d '\\n'",
		].join(" && ");
		const script =
			this.#hostMode === "native-darwin"
				? macScript
				: this.#hostMode === "native-linux"
					? `umask 077 && tmp="$(mktemp /tmp/omp-screen-XXXXXX.png)" && trap 'rm -f "$tmp"' EXIT && if [ -n "\${WAYLAND_DISPLAY:-}" ] && command -v grim >/dev/null 2>&1; then grim "$tmp"; elif command -v scrot >/dev/null 2>&1; then DISPLAY="\${DISPLAY:-:0}" scrot -z -o "$tmp"; elif command -v grim >/dev/null 2>&1; then grim "$tmp"; elif command -v import >/dev/null 2>&1; then DISPLAY="\${DISPLAY:-:0}" import -window root "$tmp"; else echo "No screenshot tool (scrot/grim/import) found." >&2; exit 1; fi && base64 -w 0 "$tmp"`
					: 'tmp="$(mktemp /tmp/omp-screen-XXXXXX.png)" && trap \'rm -f "$tmp"\' EXIT && DISPLAY=:99 scrot -z -o "$tmp" && base64 -w 0 "$tmp"';
		const res = await this.#runner.command(botId, ["sh", "-c", script]);
		if (res.exitCode !== 0) {
			throw new Error(res.stderr.trim() || "Failed to capture desktop screenshot.");
		}
		const b64 = res.stdout.trim();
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
		const rawButton = typeof args.button === "string" ? args.button : "left";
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
		const btnMap: Record<string, string> = { left: "1", middle: "2", right: "3" };
		const button = btnMap[rawButton] ?? "1";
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
		return { content: [{ type: "text", text: `Clicked (${x}, ${y}) button=${button} count=${count}.` }] };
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
		const b64 = Buffer.from(text, "utf8").toString("base64");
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
		if (this.#hostMode === "native-linux") {
			const script = [
				"umask 077",
				`if [ -n "\${WAYLAND_DISPLAY:-}" ] && command -v wl-copy >/dev/null 2>&1; then wl-copy; if command -v ydotool >/dev/null 2>&1; then ydotool key 29:1 47:1 47:0 29:0${pressEnter ? " && ydotool key 28:1 28:0" : ""}; elif command -v wtype >/dev/null 2>&1; then wtype -M ctrl -k v -m ctrl${pressEnter ? " && wtype -k Return" : ""}; else echo "Wayland typing requires ydotool or wtype." >&2; exit 1; fi; else export DISPLAY="\${DISPLAY:-:0}"; tmp="$(mktemp /tmp/omp-type-XXXXXX)"; chk="$(mktemp /tmp/omp-type-chk-XXXXXX)"; trap 'rm -f "$tmp" "$chk"' EXIT; cat > "$tmp"; setsid xclip -selection clipboard -i < "$tmp" >/dev/null 2>&1 & for i in $(seq 1 20); do xclip -selection clipboard -o > "$chk" 2>/dev/null || true; if cmp -s "$tmp" "$chk"; then break; fi; sleep 0.05; done; xdotool key --clearmodifiers ctrl+v${pressEnter ? " && xdotool key --clearmodifiers Return" : ""}; fi`,
			].join(" && ");
			const res = await this.#runner.command(botId, ["sh", "-c", script], text);
			if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Linux desktop type failed.");
			return {
				content: [{ type: "text", text: `Typed ${text.length} chars${pressEnter ? " + Enter" : ""}.` }],
			};
		}
		// Container Linux fallback (native-darwin and native-linux already returned above).
		const displayExport = "export DISPLAY=:99";
		const script = [
			displayExport,
			'tmp="$(mktemp /tmp/omp-type-XXXXXX)"',
			'chk="$(mktemp /tmp/omp-type-chk-XXXXXX)"',
			'trap \'rm -f "$tmp" "$chk"\' EXIT',
			'printf \'%s\' "$1" | base64 -d > "$tmp"',
			'setsid xclip -selection clipboard -i < "$tmp" >/dev/null 2>&1 & for i in $(seq 1 20); do xclip -selection clipboard -o > "$chk" 2>/dev/null || true; if cmp -s "$tmp" "$chk"; then break; fi; sleep 0.05; done',
			"xdotool key --clearmodifiers ctrl+v",
			...(pressEnter ? ["xdotool key --clearmodifiers Return"] : []),
		].join(" && ");
		const res = await this.#runner.command(botId, ["sh", "-c", script, "sh", b64]);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Desktop type failed.");
		return {
			content: [{ type: "text", text: `Typed ${text.length} chars${pressEnter ? " + Enter" : ""}.` }],
		};
	}

	async #key(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const key = typeof args.key === "string" ? args.key.trim() : "";
		if (!key || !KEY_PATTERN.test(key)) {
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
		const res =
			this.#hostMode === "native-linux"
				? await this.#runner.command(botId, [
						"sh",
						"-c",
						`${this.#linuxDisplayPrefix()} xdotool key --clearmodifiers "$1"`,
						"sh",
						key,
					])
				: await this.#runner.command(botId, ["env", "DISPLAY=:99", "xdotool", "key", "--clearmodifiers", key]);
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
				`${this.#linuxDisplayPrefix()} nohup xdg-open "$1" >/dev/null 2>&1 &`,
				"sh",
				parsed.toString(),
			]);
			if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Failed to open URL on Linux desktop.");
			return { content: [{ type: "text", text: `Opened ${parsed.toString()} in host browser.` }] };
		}
		const res = await this.#runner.command(botId, [
			"sh",
			"-c",
			'DISPLAY=:99 nohup chromium --no-sandbox --disable-dev-shm-usage --user-data-dir=/data/browser-profile "$1" >/tmp/omp-browser.log 2>&1 &',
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
			const res = await this.#runner.command(botId, [
				"sh",
				"-c",
				`if command -v timeout >/dev/null 2>&1; then timeout ${FOREGROUND_EXEC_TIMEOUT_SECS} sh -lc "$1"; else sh -lc "$1"; fi`,
				"sh",
				command,
			]);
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

		// Prune exited background jobs for this bot before enforcing the cap.
		for (const rec of [...this.#bgProcesses.values()]) {
			if (rec.botId !== botId) continue;
			const probe = await this.#runner
				.command(botId, ["sh", "-c", 'kill -0 "$1" 2>/dev/null', "sh", String(rec.pid)])
				.catch(() => ({ exitCode: 1 }));
			if (probe.exitCode !== 0) this.#bgProcesses.delete(rec.id);
		}
		const activeForBot = [...this.#bgProcesses.values()].filter(rec => rec.botId === botId);
		if (activeForBot.length >= MAX_BG_PROCESSES_PER_BOT) {
			throw new Error(`Background process limit (${MAX_BG_PROCESSES_PER_BOT}) reached for this bot.`);
		}
		const processId = `bg-${randomUUID().slice(0, 8)}`;
		const logFile = `/tmp/omp-${processId}.log`;
		const res = await this.#runner.command(botId, [
			"sh",
			"-c",
			'umask 077 && nohup sh -lc "$1" >"$2" 2>&1 </dev/null & echo $!',
			"sh",
			command,
			logFile,
		]);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Failed to start background process.");
		const pid = Number.parseInt(res.stdout.trim(), 10);
		if (!Number.isInteger(pid) || pid <= 0) throw new Error("Could not read background process PID.");
		this.#bgProcesses.set(processId, { id: processId, botId, pid, logFile, command, startedAt: Date.now() });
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
		const record = this.#bgProcesses.get(processId);
		if (!record || record.botId !== botId) {
			throw new Error(`Background process '${processId}' not found.`);
		}
		const res = await this.#runner.command(botId, [
			"sh",
			"-c",
			'if kill -0 "$1" 2>/dev/null; then echo RUNNING; else echo EXITED; fi; tail -c 8000 "$2" 2>/dev/null || true',
			"sh",
			String(record.pid),
			record.logFile,
		]);
		const [statusLine, ...rest] = res.stdout.split("\n");
		const running = statusLine?.trim() === "RUNNING";
		if (!running) this.#bgProcesses.delete(processId);
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify({
						processId,
						pid: record.pid,
						running,
						output: rest.join("\n").slice(0, MAX_OUTPUT_CHARS),
					}),
				},
			],
		};
	}
}
