import { randomUUID } from "node:crypto";
import type { HostToolDefinition } from "../../shared/rpc-types";

export interface ComputerCommandRunner {
	command(
		botId: string,
		args: string[],
		stdin?: string,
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

export function computerHostToolDefinitions(): HostToolDefinition[] {
	return [
		{
			name: "computer_screenshot",
			label: "Take desktop screenshot",
			description:
				"Capture a PNG screenshot of the bot's live Linux desktop (DISPLAY=:99). Read-only and safe even while human takeover is active.",
			loadMode: "essential",
			parameters: { type: "object", properties: {} },
		},
		{
			name: "computer_click",
			label: "Click desktop",
			description: "Move pointer to (x, y) and click on the bot's Linux desktop.",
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
			description: "Paste Unicode/CJK text cleanly into the focused window via clipboard + Ctrl+V.",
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
			description: "Send an X11 key or hotkey chord such as Return, Tab, Escape, ctrl+l, or alt+F4.",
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
			description: "Open an http(s) URL in the bot's persistent headed Chromium browser on DISPLAY=:99.",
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

export class ComputerToolExecutor {
	readonly #runner: ComputerCommandRunner;
	readonly #isTakeoverHeld: (botId: string) => boolean;
	readonly #bgProcesses = new Map<string, BackgroundProcessRecord>();

	constructor(runner: ComputerCommandRunner, isTakeoverHeld: (botId: string) => boolean) {
		this.#runner = runner;
		this.#isTakeoverHeld = isTakeoverHeld;
	}

	canHandle(toolName: string): boolean {
		return COMPUTER_TOOL_NAMES.has(toolName);
	}

	cleanupBot(botId: string): void {
		for (const [id, rec] of this.#bgProcesses) {
			if (rec.botId === botId) this.#bgProcesses.delete(id);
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
		const res = await this.#runner.command(botId, [
			"sh",
			"-c",
			'tmp="$(mktemp /tmp/omp-screen-XXXXXX.png)" && trap \'rm -f "$tmp"\' EXIT && DISPLAY=:99 scrot -z -o "$tmp" && base64 -w 0 "$tmp"',
		]);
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
		const btnMap: Record<string, string> = { left: "1", middle: "2", right: "3" };
		const button = typeof args.button === "string" ? (btnMap[args.button] ?? "1") : "1";
		const rawCount = typeof args.count === "number" && Number.isFinite(args.count) ? Math.round(args.count) : 1;
		const count = Math.max(1, Math.min(3, rawCount));
		const res = await this.#runner.command(botId, [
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
		const res = await this.#runner.command(botId, [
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
		// Use setsid + closed fds so xclip's background selection owner never hangs docker exec stdout/stderr.
		const script = [
			"export DISPLAY=:99",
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
			throw new Error("Invalid X11 key specification.");
		}
		const res = await this.#runner.command(botId, ["env", "DISPLAY=:99", "xdotool", "key", "--clearmodifiers", key]);
		if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `Key press '${key}' failed.`);
		return { content: [{ type: "text", text: `Pressed key ${key}.` }] };
	}

	async #scroll(botId: string, args: Record<string, unknown>): Promise<HostToolExecutionResult> {
		const x = asCoord(args.x, "x");
		const y = asCoord(args.y, "y");
		const dirMap: Record<string, string> = { up: "4", down: "5", left: "6", right: "7" };
		const dir = typeof args.direction === "string" ? dirMap[args.direction] : undefined;
		if (!dir) throw new Error("direction must be one of up, down, left, right.");
		const rawAmount = typeof args.amount === "number" && Number.isFinite(args.amount) ? Math.round(args.amount) : 3;
		const amount = Math.max(1, Math.min(20, rawAmount));
		const res = await this.#runner.command(botId, [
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
		return { content: [{ type: "text", text: `Scrolled ${String(args.direction)} x${amount} at (${x}, ${y}).` }] };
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
			'nohup sh -lc "$1" >"$2" 2>&1 </dev/null & echo $!',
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
