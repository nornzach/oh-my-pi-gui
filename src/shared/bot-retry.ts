export const BOT_RUN_MAX_RETRIES = 3;
export const BOT_RUN_RETRY_BASE_MS = 2_000;
export const BOT_RUN_RETRY_MAX_MS = 15_000;
export const BOT_RETRY_AFTER_MAX_MS = 60_000;
export const DEFAULT_BOT_RUN_TIMEOUT_MS = 6 * 60 * 60_000;
export const DEFAULT_BOT_RUN_STALL_TIMEOUT_MS = 12 * 60_000;
export const DEFAULT_MAX_AUTO_RETRY_PAUSE_MS = 10 * 60_000;
export const DEFAULT_EPHEMERAL_SWARM_TIMEOUT_MS = 30 * 60_000;
export const MAX_MID_RUN_CONTINUATION_RETRIES = 1;
export const MAX_DELEGATION_AUTO_RECOVERIES = 2;

export function resolveBotRunTimeoutMs(overrideMs?: number, envRaw?: string): number {
	if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) {
		return overrideMs;
	}
	const raw = envRaw ?? (typeof process !== "undefined" ? process.env.OMP_BOT_RUN_TIMEOUT_MS : undefined);
	if (typeof raw === "string" && raw.trim() !== "") {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return DEFAULT_BOT_RUN_TIMEOUT_MS;
}

export function resolveBotRunStallTimeoutMs(overrideMs?: number, envRaw?: string): number {
	if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) {
		return overrideMs;
	}
	const raw = envRaw ?? (typeof process !== "undefined" ? process.env.OMP_BOT_RUN_STALL_TIMEOUT_MS : undefined);
	if (typeof raw === "string" && raw.trim() !== "") {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return DEFAULT_BOT_RUN_STALL_TIMEOUT_MS;
}

/**
 * Returns true when adding a wait edge `fromBotId -> toBotId` would create a
 * cycle in the active inter-bot wait-for graph (deadlock across branches or
 * concurrent requests).
 */
export function wouldCreateWaitCycle(
	waitGraph: ReadonlyMap<string, ReadonlySet<string> | ReadonlyMap<string, number>>,
	fromBotId: string,
	toBotId: string,
	ignoreEdge?: { from: string; to: string } | ReadonlyArray<{ from: string; to: string }>,
): boolean {
	if (fromBotId === toBotId) return true;
	const ignoredList = ignoreEdge ? (Array.isArray(ignoreEdge) ? ignoreEdge : [ignoreEdge]) : [];
	const ignoredCount = (from: string, to: string): number => {
		let count = 0;
		for (const edge of ignoredList) {
			if (edge.from === from && edge.to === to) count += 1;
		}
		return count;
	};
	const visited = new Set<string>();
	const stack = [toBotId];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current === fromBotId) return true;
		if (visited.has(current)) continue;
		visited.add(current);
		const edges = waitGraph.get(current);
		if (!edges) continue;
		if ("get" in edges) {
			for (const [next, count] of edges.entries()) {
				const effectiveCount = count - ignoredCount(current, next);
				if (effectiveCount > 0 && !visited.has(next)) stack.push(next);
			}
		} else {
			for (const next of edges) {
				if (ignoredCount(current, next) > 0) continue;
				if (!visited.has(next)) stack.push(next);
			}
		}
	}
	return false;
}

/**
 * Ensure sidecar auto-retry is always enabled for Bots without downgrading Core's
 * built-in retry budget (defaults: maxRetries=10, baseDelayMs=500) or overriding
 * higher retry limits configured in the user's config.yml.
 */
export const BOT_SIDECAR_RETRY_YAML = ["retry:", "  enabled: true"].join("\n");

export interface BotRunErrorMetadata {
	retryable?: boolean;
	httpStatus?: number;
	status?: string;
}

export class BotRunError extends Error {
	readonly retryable?: boolean;
	readonly httpStatus?: number;
	readonly status?: string;

	constructor(message: string, meta?: BotRunErrorMetadata) {
		super(message);
		this.name = "BotRunError";
		this.retryable = meta?.retryable;
		this.httpStatus = meta?.httpStatus;
		this.status = meta?.status;
	}
}

export function botRunErrorFromFrame(frameError: unknown, fallbackMessage: string, status?: string): BotRunError {
	if (frameError && typeof frameError === "object") {
		const record = frameError as Record<string, unknown>;
		const message =
			typeof record.message === "string" && record.message.trim() ? record.message.trim() : fallbackMessage;
		const retryable = typeof record.retryable === "boolean" ? record.retryable : undefined;
		const httpStatus = typeof record.httpStatus === "number" ? record.httpStatus : undefined;
		return new BotRunError(message, { retryable, httpStatus, status });
	}
	if (typeof frameError === "string" && frameError.trim()) {
		return new BotRunError(frameError.trim(), { status });
	}
	return new BotRunError(fallbackMessage, { status });
}

const USER_CANCEL_PATTERNS: RegExp[] = [
	/\brun cancelled\b/i,
	/\bcancelled by user\b/i,
	/\baborted by user\b/i,
	/\bcanceled by user\b/i,
	/\brequest cancell?ed\b/i,
	/\bretry cancell?ed\b/i,
];

const NON_RETRYABLE_PATTERNS: RegExp[] = [
	...USER_CANCEL_PATTERNS,
	/\b(?:http|status|code|error)\s*[:=]?\s*(400|401|402|403|404|422)\b/i,
	/^\s*(400|401|402|403|404|422)\s+[a-z]/i,
	/\bunauthorized\b/i,
	/\bforbidden\b/i,
	/\binvalid[ _-]?api[ _-]?key\b/i,
	/\bauthentication\b/i,
	/\bauth failed\b/i,
	/\binsufficient[ _-]?quota\b/i,
	/\bquota exceeded\b/i,
	/\bbilling\b/i,
	/\bcredit balance\b/i,
	/\bpayment required\b/i,
	/\bcontext[ _-]?length[ _-]?exceeded\b/i,
	/\bmaximum context\b/i,
	/\bprompt is too long\b/i,
	/\btoo many tokens\b/i,
	/\binvalid[ _-]?request\b/i,
	/\bbad request\b/i,
	/\bmodel[ _-]?not[ _-]?found\b/i,
	/\bcontent[ _-]?policy\b/i,
	/\bcost[ _-]?cap\b/i,
	/controlling this bot['’]s computer/i,
	/computer is not enabled/i,
	/\bexit code 2\b/i,
	/\benoent\b/i,
	/\bnormal shutdown\b/i,
	/\bempty stop after retry cap\b/i,
	/\bno final output after retry cap\b/i,
];

const RETRYABLE_PATTERNS: RegExp[] = [
	/\b(?:http|status|code|error|returned|response|upstream)\s*[:=#]?\s*(408|409|425|429|500|502|503|504|520|521|522|523|524|529)\b/i,
	/^\s*(408|409|425|429|500|502|503|504|520|521|522|523|524|529)\b/,
	/\b(408|425|429|500|502|503|504|520|521|522|523|524|529)\s+(?:request timeout|too early|too many|internal|bad gateway|service unavailable|gateway|overloaded|server error|error|timeout)\b/i,
	/\brate[ _-]?limit\b/i,
	/\btoo many requests\b/i,
	/\boverloaded\b/i,
	/\bservice unavailable\b/i,
	/\bbad gateway\b/i,
	/\bgateway timeout\b/i,
	/\bserver[ _-]?error\b/i,
	/\binternal server error\b/i,
	/\btemporarily unavailable\b/i,
	/\btry again\b/i,
	/\bupstream request failed\b/i,
	/\bprovider returned error\b/i,
	/\bfetch failed\b/i,
	/\bunable to connect\b/i,
	/\bnetwork\b/i,
	/\beconnreset\b/i,
	/\beconnrefused\b/i,
	/\beconnaborted\b/i,
	/\betimedout\b/i,
	/\betimeout\b/i,
	/\benotfound\b/i,
	/\beai_again\b/i,
	/\bepipe\b/i,
	/\behostunreach\b/i,
	/\benetunreach\b/i,
	/\bfailedtoopensocket\b/i,
	/\bund_err_[a-z0-9_]+\b/i,
	/\bhttp2streamreset\b/i,
	/\bnghttp2_internal_error\b/i,
	/\breset before headers\b/i,
	/\bsocket hang up\b/i,
	/\bsocket connection was closed unexpectedly\b/i,
	/\bother side closed\b/i,
	/\bconnection (reset|closed|refused|lost|dropped|terminated|aborted)\b/i,
	/\brequest was aborted\b/i,
	/\bthe operation was aborted\b/i,
	/\bbot run aborted\b/i,
	/\bpremature close\b/i,
	/\bunexpected eof\b/i,
	/\bterminated\b/i,
	/\bstream (closed|ended|interrupted|error|stall(ed)?)\b/i,
	/\b(?:request|connection|socket|network|stream|gateway|upstream|provider|rpc|connect|read|idle|http|fetch|headers|body|response)\s+(?:timed out|timeout)\b/i,
	/\b(?:timed out|timeout)\s+(?:waiting for|connecting to|reading from|talking to)\b/i,
	/\bdid not (become ready|start) in time\b/i,
	/\bbot desktop did not become ready\b/i,
	/\bbroken pipe\b/i,
	/\b(tls|ssl)\b/i,
	/\bbot disconnected\b/i,
	/\bbot session closed\b/i,
	/\bbot process (exited|restarted|crashed)\b/i,
	/\bsidecar (exited|closed|crashed|restarting|disconnected)\b/i,
	/\bexit code (1|137|143)\b/i,
	/\b(sigkill|sigterm|sigsegv|sigabrt)\b/i,
	/\bsupervisor exec socket failed\b/i,
	/\bbot rpc client is unavailable\b/i,
	/\brpc (closed|disconnected|timeout)\b/i,
	/\bcontainer (exited|stopped)\b/i,
	/\bexec session closed\b/i,
];

const RETRYABLE_HTTP_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
const NON_RETRYABLE_HTTP_STATUSES = new Set([400, 401, 402, 403, 404, 422]);

export function botRunErrorMessage(error: unknown): string {
	if (error instanceof Error) return error.message || error.name;
	if (typeof error === "string") return error;
	if (error && typeof error === "object" && "message" in error) {
		const msg = (error as { message?: unknown }).message;
		if (typeof msg === "string") return msg;
	}
	return String(error ?? "");
}

export function isRetryableBotRunError(error: unknown): boolean {
	const message = botRunErrorMessage(error).trim();
	if (message) {
		for (const pattern of USER_CANCEL_PATTERNS) {
			if (pattern.test(message)) return false;
		}
	}
	if (error instanceof BotRunError && typeof error.httpStatus === "number") {
		if (NON_RETRYABLE_HTTP_STATUSES.has(error.httpStatus)) return false;
		if (RETRYABLE_HTTP_STATUSES.has(error.httpStatus)) return true;
	}
	if (message) {
		for (const pattern of NON_RETRYABLE_PATTERNS) {
			if (pattern.test(message)) return false;
		}
	}
	if (error instanceof BotRunError && typeof error.retryable === "boolean") {
		return error.retryable;
	}
	if (!message) return false;
	for (const pattern of RETRYABLE_PATTERNS) {
		if (pattern.test(message)) return true;
	}
	return false;
}

const RETRY_AFTER_COMPOUND_RE =
	/\b(?:retry[-_\s]?after["']?\s*(?:[:=]\s*|\s+)|(?:try again|retry|resets?)\s+(?:in|after)\s+)(\d+)\s*(?:m|min|mins|minutes?)\s*(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/i;
const RETRY_AFTER_HEADER_RE =
	/\bretry[-_\s]?after["']?\s*(?:[:=]\s*|\s+)(?:in\s+)?(\d+(?:\.\d+)?)\s*(ms|msec|msecs|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)?\b/i;
const RETRY_WINDOW_HINT_RE =
	/\b(?:try again|retry|resets?)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|msec|msecs|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)\b/i;

function durationToMs(value: number, unit?: string): number | null {
	if (!Number.isFinite(value) || value <= 0) return null;
	const normalized = (unit ?? "s").toLowerCase();
	if (normalized.startsWith("ms") || normalized.startsWith("milli")) return value;
	if (normalized === "m" || normalized.startsWith("min")) return value * 60_000;
	return value * 1_000;
}

/**
 * Extracts explicit provider `Retry-After` or rate-limit reset window hints from an error message,
 * capped to `maxMs` (default 60s) so retries respect rate limits without stalling indefinitely.
 */
export function parseRetryAfterMs(errorMessage?: string, maxMs: number = BOT_RETRY_AFTER_MAX_MS): number | null {
	if (typeof errorMessage !== "string" || !errorMessage.trim()) return null;
	const capMs = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : BOT_RETRY_AFTER_MAX_MS;

	const compound = RETRY_AFTER_COMPOUND_RE.exec(errorMessage);
	if (compound) {
		const mins = Number(compound[1]);
		const secs = Number(compound[2]);
		const totalMs = mins * 60_000 + secs * 1_000;
		if (Number.isFinite(totalMs) && totalMs > 0) {
			return Math.min(capMs, Math.round(totalMs));
		}
	}

	const headerMatch = RETRY_AFTER_HEADER_RE.exec(errorMessage);
	if (headerMatch) {
		const ms = durationToMs(Number(headerMatch[1]), headerMatch[2]);
		if (ms !== null) return Math.min(capMs, Math.round(ms));
	}

	const windowMatch = RETRY_WINDOW_HINT_RE.exec(errorMessage);
	if (windowMatch) {
		const ms = durationToMs(Number(windowMatch[1]), windowMatch[2]);
		if (ms !== null) return Math.min(capMs, Math.round(ms));
	}

	return null;
}

export interface BotRetryDelayOptions {
	baseMs?: number;
	maxMs?: number;
	errorMessage?: string;
	random?: () => number;
	/** Cap for explicit `Retry-After` / reset-window hints (default: 60_000ms). */
	retryAfterMaxMs?: number;
}

export function botRetryDelayMs(attempt: number, options?: BotRetryDelayOptions): number;
export function botRetryDelayMs(attempt: number, baseMs: number, maxMs?: number): number;
export function botRetryDelayMs(
	attempt: number,
	baseMsOrOptions?: number | BotRetryDelayOptions,
	maxMsArg?: number,
): number {
	const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
	const options: BotRetryDelayOptions =
		typeof baseMsOrOptions === "object" && baseMsOrOptions !== null
			? baseMsOrOptions
			: {
					...(typeof baseMsOrOptions === "number" ? { baseMs: baseMsOrOptions } : {}),
					...(typeof maxMsArg === "number" ? { maxMs: maxMsArg } : {}),
				};

	const baseMs =
		typeof options.baseMs === "number" && Number.isFinite(options.baseMs) && options.baseMs >= 0
			? options.baseMs
			: BOT_RUN_RETRY_BASE_MS;
	const explicitMaxMs =
		typeof options.maxMs === "number" && Number.isFinite(options.maxMs) && options.maxMs >= 0
			? options.maxMs
			: undefined;
	const expCapMs = explicitMaxMs ?? BOT_RUN_RETRY_MAX_MS;
	const expDelay = Math.min(expCapMs, baseMs * 2 ** (safeAttempt - 1));

	const retryAfterCapMs =
		typeof options.retryAfterMaxMs === "number" &&
		Number.isFinite(options.retryAfterMaxMs) &&
		options.retryAfterMaxMs > 0
			? explicitMaxMs !== undefined
				? Math.min(explicitMaxMs, options.retryAfterMaxMs)
				: options.retryAfterMaxMs
			: explicitMaxMs !== undefined
				? explicitMaxMs
				: BOT_RETRY_AFTER_MAX_MS;
	const retryAfterMs = parseRetryAfterMs(options.errorMessage, retryAfterCapMs);

	const rawDelay = retryAfterMs !== null ? Math.max(expDelay, retryAfterMs) : expDelay;
	const hardCapMs = explicitMaxMs ?? (retryAfterMs !== null ? Math.max(expCapMs, retryAfterCapMs) : expCapMs);
	if (rawDelay <= 0 || hardCapMs <= 0) return 0;

	const randomFn = typeof options.random === "function" ? options.random : Math.random;
	const sample = randomFn();
	const clampedRandom = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
	// Decorrelated ±25% jitter spreads concurrent swarm retries across [0.75x, 1.25x].
	const jitterFactor = 0.75 + clampedRandom * 0.5;
	const jittered = Math.round(rawDelay * jitterFactor);
	return Math.max(1, Math.min(hardCapMs, jittered));
}

export function summarizeBotRetryReason(error: unknown, maxLength = 120): string {
	const collapsed = botRunErrorMessage(error).replace(/\s+/g, " ").trim();
	if (!collapsed) return "Transient error";
	if (collapsed.length <= maxLength) return collapsed;
	return `${collapsed.slice(0, maxLength - 1)}…`;
}

export async function cancellableSleep(ms: number, isCancelled: () => boolean, stepMs = 100): Promise<boolean> {
	if (isCancelled()) return false;
	const safeStep = Number.isFinite(stepMs) && stepMs > 0 ? stepMs : 100;
	const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
	const deadline = Date.now() + safeMs;
	while (Date.now() < deadline) {
		if (isCancelled()) return false;
		const remaining = deadline - Date.now();
		const chunk = Math.min(safeStep, Math.max(1, remaining));
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, chunk);
		await promise;
	}
	return !isCancelled();
}

function formatWorkRef(raw: string): string {
	const trimmed = raw.trim().replace(/^#+/, "");
	return trimmed ? `#${trimmed}` : "#unknown";
}

export function buildMidRunContinuationPrompt(reason: string, originalPrompt?: string): string {
	const collapsed = reason.replace(/\s+/g, " ").trim();
	const reasonText = collapsed
		? collapsed.length > 200
			? `${collapsed.slice(0, 199)}…`
			: collapsed
		: "unexpected interruption";
	const lines = [
		"[System Auto-Resume]",
		`Your previous turn was unexpectedly interrupted after partial progress (${reasonText}).`,
		"Continue from where you left off: inspect current workspace/tool state if needed, do NOT repeat completed side-effect actions, and deliver the final result.",
	];
	const cleanOriginal = originalPrompt?.trim();
	if (cleanOriginal) {
		const clipped = cleanOriginal.length > 4_000 ? `${cleanOriginal.slice(0, 3_999).trimEnd()}…` : cleanOriginal;
		lines.push("", "[Original Task Context]", clipped);
	}
	return lines.join("\n");
}

export interface DelegationPartialProgress {
	completedToolSteps?: readonly string[];
	partialOutput?: string | null;
	worktreePath?: string | null;
	worktreeBranch?: string | null;
	retryAttempts?: number;
}

export interface DelegationFailureNoticeParams {
	workRef: string;
	toBotName: string;
	goal: string;
	errorMessage: string;
	remainingSiblings: ReadonlyArray<{ workRef: string; toBotName: string; state: string }>;
	attempt: number;
	maxAttempts: number;
	partialProgress?: DelegationPartialProgress | null;
}

function buildPartialProgressLines(progress?: DelegationPartialProgress | null): string[] {
	if (!progress) return [];
	const bullets: string[] = [];
	const branch = progress.worktreeBranch?.trim();
	if (branch) {
		bullets.push(`- Worktree branch: ${branch.length > 120 ? `${branch.slice(0, 119)}…` : branch}`);
	}
	const wtPath = progress.worktreePath?.trim();
	if (wtPath) {
		bullets.push(`- Worktree path: ${wtPath.length > 240 ? `${wtPath.slice(0, 239)}…` : wtPath}`);
	}
	if (
		typeof progress.retryAttempts === "number" &&
		Number.isFinite(progress.retryAttempts) &&
		progress.retryAttempts > 0
	) {
		bullets.push(`- Retries attempted before failure: ${Math.floor(progress.retryAttempts)}`);
	}
	const steps = (progress.completedToolSteps ?? []).map(step => step.replace(/\s+/g, " ").trim()).filter(Boolean);
	if (steps.length > 0) {
		const visible = steps.slice(0, 8).map(step => (step.length > 120 ? `${step.slice(0, 119)}…` : step));
		const overflow = steps.length > 8 ? ` (+${steps.length - 8} more)` : "";
		bullets.push(`- Completed tool steps: ${visible.join(", ")}${overflow}`);
	}
	const partialOutput = progress.partialOutput?.replace(/\s+/g, " ").trim();
	if (partialOutput) {
		const clipped = partialOutput.length > 600 ? `${partialOutput.slice(0, 599)}…` : partialOutput;
		bullets.push(`- Partial output: ${clipped}`);
	}
	if (bullets.length === 0) return [];
	return ["", "[Partial Progress Preserved]", ...bullets];
}

export function buildDelegationFailureNoticePrompt(params: DelegationFailureNoticeParams): string {
	const workRefLabel = formatWorkRef(params.workRef);
	const specialist = params.toBotName.trim() || "specialist";
	const collapsedGoal = params.goal.replace(/\s+/g, " ").trim();
	const goalText =
		collapsedGoal.length > 240 ? `${collapsedGoal.slice(0, 239)}…` : collapsedGoal || "(no goal provided)";
	const collapsedError = params.errorMessage.replace(/\s+/g, " ").trim();
	const errorText =
		collapsedError.length > 300 ? `${collapsedError.slice(0, 299)}…` : collapsedError || "Unknown error";
	const siblingsText =
		params.remainingSiblings.length > 0
			? params.remainingSiblings
					.map(
						s =>
							`${formatWorkRef(s.workRef)} (${s.toBotName.trim() || "specialist"}: ${s.state.trim() || "running"})`,
					)
					.join(", ")
			: "none";
	const safeMax = Number.isFinite(params.maxAttempts)
		? Math.max(1, Math.floor(params.maxAttempts))
		: MAX_DELEGATION_AUTO_RECOVERIES;
	const safeAttempt = Number.isFinite(params.attempt) ? Math.max(1, Math.floor(params.attempt)) : 1;
	const partialProgressLines = buildPartialProgressLines(params.partialProgress);
	return [
		"[Delegation Failure Notice]",
		`Failed task: ${workRefLabel} (${specialist})`,
		`Goal: ${goalText}`,
		`Error: ${errorText}`,
		`Remaining active sibling tasks: ${siblingsText}`,
		`Recovery attempt: ${safeAttempt}/${safeMax}`,
		...partialProgressLines,
		"Evaluate this failure autonomously:",
		`- If the failure is transient or recoverable (unexpected abort, timeout, network/stream drop), re-dispatch a replacement task to ${specialist} (or another suitable specialist) to inspect existing workspace progress and continue where ${workRefLabel} stopped without exceeding ${safeMax} recovery attempts.`,
		"- If the failure is permanent or unrecoverable, adjust your plan or inform the user concisely.",
	].join("\n");
}
