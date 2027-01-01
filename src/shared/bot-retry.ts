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
export const MAX_SESSION_HEALS_PER_RUN = 3;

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

const AUTH_FAILURE_RE =
	/\b(?:authentication\s+(?:failed|error|required|invalid|rejected|denied|expired)|invalid\s+authentication|auth\s+failed)\b/i;

const BILLING_FAILURE_RE =
	/\b(?:billing\s+(?:disabled|error|issue|limit|suspended|required|not\s+active|hard\s+limit|account\s+(?:disabled|suspended|inactive))|hard\s+limit\s+for\s+billing|current\s+billing\s+period)\b/i;

const PERMANENT_TLS_CERT_PATTERNS: RegExp[] = [
	/\bCERT_HAS_EXPIRED\b/i,
	/\bERR_TLS_CERT_ALTNAME_INVALID\b/i,
	/\bDEPTH_ZERO_SELF_SIGNED_CERT\b/i,
	/\bSELF_SIGNED_CERT_IN_CHAIN\b/i,
	/\bUNABLE_TO_VERIFY_LEAF_SIGNATURE\b/i,
	/\bUNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?\b/i,
	/\bERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED\b/i,
	/\bCERT_NOT_YET_VALID\b/i,
	/\bCERT_REVOKED\b/i,
	/\bHostname\/IP does not match certificate's altnames\b/i,
	/\bcertificate has expired\b/i,
	/\bself[- ]signed certificate\b/i,
	/\bunable to verify the first certificate\b/i,
];

const NON_RETRYABLE_PATTERNS: RegExp[] = [
	...USER_CANCEL_PATTERNS,
	...PERMANENT_TLS_CERT_PATTERNS,
	/\b(?:http|status|code|error)\s*[:=]?\s*(400|401|402|403|404|422)\b/i,
	/^\s*(400|401|402|403|404|422)\s+[a-z]/i,
	/\bunauthorized\b/i,
	/\bforbidden\b/i,
	/\binvalid[ _-]?api[ _-]?key\b/i,
	AUTH_FAILURE_RE,
	/\binsufficient[ _-]?quota\b/i,
	/\bquota exceeded\b/i,
	BILLING_FAILURE_RE,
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
	/\bbot run stalled\b/i,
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

const MULTIMODAL_PIPE_TOKEN_RE =
	/<\|(image_pad|vision_pad|vision_start|vision_end|video_pad|video_start|video_end|audio_pad|audio_start|audio_end|begin_of_image|end_of_image|begin_of_video|end_of_video|media_start|media_end|media_pad|media_content|image_start|image_end|image_token|video_token|audio_token|image|image_bos|image_eos|image_\d+|video|video_bos|video_eos|video_\d+|audio|audio_bos|audio_eos|audio_\d+|img|img_start|img_end)\|>/gi;
const MULTIMODAL_ANGLE_TOKEN_RE = /<(start_of_image|end_of_image|image_soft_token|image_placeholder|IMG_CONTEXT)>/gi;
const BARE_IMAGE_TAG_RE = /<(\/?)image>/gi;

/**
 * Neutralizes literal multimodal placeholder control tokens (`<|image_pad|>`,
 * `<|vision_pad|>`, `<|vision_start|>`, `<start_of_image>`, `<IMG_CONTEXT>`,
 * etc.) and bare `<image>`/`</image>` tags so vLLM / SGLang / MLX-VLM /
 * llama.cpp chat templates do not miscount them as extra media inputs, while
 * preserving SVG `<image href="..."/>` elements with attributes.
 */
export function sanitizeMultimodalPlaceholderTokens(text: string): string {
	if (!text?.includes("<")) return text;
	let out = text;
	if (out.includes("<|")) {
		out = out.replace(MULTIMODAL_PIPE_TOKEN_RE, "<\uFF5C$1\uFF5C>");
	}
	out = out.replace(MULTIMODAL_ANGLE_TOKEN_RE, "[$1]");
	return out.replace(BARE_IMAGE_TAG_RE, "[$1image]");
}

const MULTIMODAL_SESSION_POISON_PATTERNS: RegExp[] = [
	/\bprompt has \d+ (?:image|video|audio|media) placeholders? but \d+ .*?inputs?\b/i,
	/\bnumber of (?:image|media|video|audio) (?:tokens?|placeholders?).*(?:does not match|mismatch)\b/i,
	/\b(?:image|media|video|audio) placeholders?\b.*\b(?:image|media|video|audio) inputs?\b/i,
	/\binvalid[ _-]?image[ _-]?url\b/i,
	/\bcould not process image\b/i,
	/\bfailed to (?:load|decode|parse|process|download|read) (?:the )?image\b/i,
	/\b(?:unsupported|corrupt(?:ed)?|malformed|invalid) (?:image|base64 image|image data|image format)\b/i,
	/\binvalid base64 image\b/i,
	/\btoo many images\b/i,
	/\bimage exceeds\b/i,
];

const SESSION_POISON_EXCLUDED_HTTP_STATUSES = new Set([401, 402, 403, 404]);

const SESSION_POISON_EXCLUDED_PATTERNS: RegExp[] = [
	...USER_CANCEL_PATTERNS,
	...PERMANENT_TLS_CERT_PATTERNS,
	/\b(?:http|status|code|error)\s*[:=]?\s*(401|402|403|404)\b/i,
	/^\s*(401|402|403|404)\s+[a-z]/i,
	/\bunauthorized\b/i,
	/\bforbidden\b/i,
	/\binvalid[ _-]?api[ _-]?key\b/i,
	AUTH_FAILURE_RE,
	/\bquota[ _-]?exceeded\b/i,
	/\binsufficient[ _-]?quota\b/i,
	BILLING_FAILURE_RE,
	/\bcredit balance\b/i,
	/\bpayment required\b/i,
	/\bmodel[ _-]?not[ _-]?found\b/i,
	/\bmodel\b[^\n]{0,60}\bnot found\b/i,
	/\bcontent[ _-]?policy\b/i,
	/\bcost[ _-]?cap\b/i,
	/computer is not enabled/i,
	/controlling this bot['’]s computer/i,
];

const HTTP_413_LARGE_BODY_RE =
	/\b(?:http|status|code|error)\s*[:=]?\s*413\b|^\s*413\b|\bpayload too large\b|\brequest entity too large\b|\bbody too large\b|\brequest body exceeds\b/i;

const CONNECTION_LOST_BODY_SIZE_RE =
	/connection lost after [^\n]{0,40}?(?<![.\d])(\d+(?:\.\d+)?)\s*(kb|mb|gb)\s+request body[^\n]{0,80}(?:econnreset|socket hang up|reset|closed|no response)/i;

/** Aligned with Core's 400KB / 0.4MB threshold so normal ~100KB Bot turns never falsely wipe sessions on network ECONNRESET. */
const LARGE_BODY_RESET_MIN_KB = 400;

function isLargeBodyConnectionResetMessage(message: string): boolean {
	if (HTTP_413_LARGE_BODY_RE.test(message)) return true;
	const match = CONNECTION_LOST_BODY_SIZE_RE.exec(message);
	if (!match) return false;
	const amount = Number(match[1]);
	if (!Number.isFinite(amount) || amount <= 0) return false;
	const unit = match[2]!.toLowerCase();
	const sizeKb = unit === "gb" ? amount * 1_000_000 : unit === "mb" ? amount * 1_000 : amount;
	return sizeKb >= LARGE_BODY_RESET_MIN_KB;
}

const SESSION_POISON_PATTERNS: RegExp[] = [
	// Corrupted tool-call / tool-result pairing in transcript
	/assistant message with ['"`]?tool_calls['"`]? must be followed by tool/i,
	/messages? with role ['"`]?tool['"`]? must be a response/i,
	/unexpected [`'"]?tool_use_id[`'"]?|must have a corresponding [`'"]?tool_result[`'"]?|[`'"]?tool_use[`'"]? ids? were found without [`'"]?tool_result[`'"]?|orphan(?:ed)? tool/i,
	// Role alternation / malformed message order
	/conversation roles must alternate|roles must alternate|invalid message (?:order|sequence)|consecutive (?:user|assistant) messages/i,
	// Context overflow / prompt too long (fallback when Core auto-compaction couldn't recover)
	/context[ _-]?length[ _-]?exceeded|maximum context length|prompt is too long|too many tokens|exceeds? (?:the )?(?:model'?s? )?context (?:window|limit|length)|input(?:s)? (?:are |is )?too long/i,
	// Cross-model thinking / signature corruption
	/invalid.*thinking.*signature|thinking.*block.*(?:corrupt|invalid|malformed)|redacted_thinking/i,
];

/**
 * Detects oversized request body drops (HTTP 413 or pre-response `ECONNRESET` on a
 * `>= 400KB / 0.4MB` request body) where resending the identical bloated transcript
 * keeps failing until the session is slimmed/reset.
 */
export function isLargeBodyConnectionResetError(error: unknown): boolean {
	const message = botRunErrorMessage(error).trim();
	if (!message) return false;
	return isLargeBodyConnectionResetMessage(message);
}

/**
 * Returns `true` when the Bot runtime should immediately send `abort_retry` to
 * short-circuit the sidecar's internal `auto_retry_start` loop (which otherwise
 * spins up to 10× multi-minute cycles on older sidecars or downed primaries) and
 * hand control straight to Tier 1 Session Auto-Heal / Tier 2 Model Failover:
 * - On `attempt >= 1` for any session-poison / oversized-body error (since Core's
 *   transport already retried multiple POSTs before `auto_retry_start` fired).
 * - On `attempt >= 3` when backup `fallbackModels` are configured and the error
 *   is failover-eligible, so a dead primary fails over promptly instead of waiting
 *   through 10 full backoff cycles.
 */
export function shouldShortCircuitSidecarAutoRetry(
	errorMessage: string | null | undefined,
	attempt: number,
	options?: { hasFallbackModels?: boolean },
): boolean {
	const message = typeof errorMessage === "string" ? errorMessage.trim() : "";
	if (!message) return false;
	const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
	if (isSessionPoisonError(message)) return true;
	if (options?.hasFallbackModels && safeAttempt >= 3 && isModelFailoverEligibleError(message)) {
		return true;
	}
	return false;
}

/**
 * Detects 400-class multimodal / image-input errors caused by placeholder count
 * mismatches or unreadable image payloads in the conversation transcript.
 */
export function isMultimodalSessionPoisonError(error: unknown): boolean {
	const message = botRunErrorMessage(error).trim();
	if (!message) return false;
	for (const pattern of MULTIMODAL_SESSION_POISON_PATTERNS) {
		if (pattern.test(message)) return true;
	}
	return false;
}

/**
 * Detects unrecoverable session-transcript poisoning errors (multimodal mismatch,
 * broken tool-call/result pairing, role alternation corruption, context overflow,
 * cross-model thinking signature corruption) where resetting into a fresh session
 * with sanitized context can self-heal the run.
 */
export function isSessionPoisonError(error: unknown): boolean {
	const message = botRunErrorMessage(error).trim();
	if (message) {
		for (const pattern of SESSION_POISON_EXCLUDED_PATTERNS) {
			if (pattern.test(message)) return false;
		}
	}
	if (error instanceof BotRunError && typeof error.httpStatus === "number") {
		if (SESSION_POISON_EXCLUDED_HTTP_STATUSES.has(error.httpStatus)) return false;
	}
	if (!message) return false;
	if (isMultimodalSessionPoisonError(error)) return true;
	if (isLargeBodyConnectionResetMessage(message)) return true;
	for (const pattern of SESSION_POISON_PATTERNS) {
		if (pattern.test(message)) return true;
	}
	return false;
}

export interface SessionHealHistoryItem {
	role: "user" | "assistant" | "system";
	speaker?: string | null;
	content: string;
}

export interface SessionHealPromptParams {
	reason: string;
	originalPrompt: string;
	recentHistory?: readonly SessionHealHistoryItem[];
	completedToolSteps?: readonly string[];
	partialOutput?: string | null;
	hadPriorProgress?: boolean;
	droppedInlineImages?: boolean;
	maxHistoryChars?: number;
}

const DEFAULT_SESSION_HEAL_MAX_HISTORY_CHARS = 6_000;
const MAX_SESSION_HEAL_REASON_CHARS = 240;
const MAX_SESSION_HEAL_TOOL_STEPS = 12;
const MAX_SESSION_HEAL_TOOL_STEP_CHARS = 200;

function formatBoundedSessionHistory(
	recentHistory: readonly SessionHealHistoryItem[] | undefined,
	maxHistoryChars: number,
): string[] {
	if (!recentHistory || recentHistory.length === 0 || maxHistoryChars <= 0) return [];
	const formatted: string[] = [];
	for (const item of recentHistory) {
		const cleanContent = sanitizeMultimodalPlaceholderTokens(item.content).trim();
		if (!cleanContent) continue;
		const cleanSpeaker = item.speaker ? sanitizeMultimodalPlaceholderTokens(item.speaker).trim() : "";
		const prefix = cleanSpeaker ? `[${item.role} · ${cleanSpeaker}]` : `[${item.role}]`;
		formatted.push(`${prefix}: ${cleanContent}`);
	}
	if (formatted.length === 0) return [];

	const keptReversed: string[] = [];
	let usedChars = 0;
	for (let i = formatted.length - 1; i >= 0; i--) {
		const entry = formatted[i]!;
		const separatorLen = keptReversed.length > 0 ? 1 : 0;
		if (usedChars + separatorLen + entry.length <= maxHistoryChars) {
			keptReversed.push(entry);
			usedChars += separatorLen + entry.length;
		} else if (keptReversed.length === 0) {
			const clipped = maxHistoryChars <= 1 ? "…" : `${entry.slice(0, maxHistoryChars - 1).trimEnd()}…`;
			keptReversed.push(clipped);
			break;
		} else {
			break;
		}
	}
	return keptReversed.reverse();
}

export function buildSessionHealPrompt(params: SessionHealPromptParams): string {
	const collapsedReason = sanitizeMultimodalPlaceholderTokens(params.reason).replace(/\s+/g, " ").trim();
	const reasonText = collapsedReason
		? collapsedReason.length > MAX_SESSION_HEAL_REASON_CHARS
			? `${collapsedReason.slice(0, MAX_SESSION_HEAL_REASON_CHARS - 1)}…`
			: collapsedReason
		: "session transcript became incompatible with the model API";

	const historyCap =
		typeof params.maxHistoryChars === "number" && Number.isFinite(params.maxHistoryChars)
			? Math.max(0, Math.floor(params.maxHistoryChars))
			: DEFAULT_SESSION_HEAL_MAX_HISTORY_CHARS;

	const lines: string[] = [
		"[Session Context Auto-Recovered]",
		`The previous session encountered a context/protocol error and was transparently reset into a clean session (${reasonText}).`,
		"Do NOT mention this technical recovery to the user unless explicitly asked. Use the preserved context below as continuity, avoid repeating already-completed side-effect actions, and directly fulfill [Current Request].",
	];

	if (params.hadPriorProgress) {
		lines.push(
			"This recovery occurred mid-run after partial progress, intermediate replies, or sub-bot delegations. Continue seamlessly from where you left off — do NOT repeat completed tool calls, do NOT re-spawn already-created delegations, and check existing workspace/delegation state if uncertain.",
		);
	}

	if (params.droppedInlineImages) {
		lines.push(
			"Note: Inline images from the failed request were omitted during recovery; any staged attachment paths in the workspace remain available on disk if you need to inspect them.",
		);
	}

	const historyLines = formatBoundedSessionHistory(params.recentHistory, historyCap);
	if (historyLines.length > 0) {
		lines.push("", "<recent-conversation>", ...historyLines, "</recent-conversation>");
	}

	const cleanSteps = (params.completedToolSteps ?? [])
		.map(step => sanitizeMultimodalPlaceholderTokens(step).replace(/\s+/g, " ").trim())
		.filter(Boolean);
	if (cleanSteps.length > 0) {
		const visible = cleanSteps.slice(-MAX_SESSION_HEAL_TOOL_STEPS).map(step => {
			const clipped =
				step.length > MAX_SESSION_HEAL_TOOL_STEP_CHARS
					? `${step.slice(0, MAX_SESSION_HEAL_TOOL_STEP_CHARS - 1)}…`
					: step;
			return `- ${clipped}`;
		});
		const omittedCount = cleanSteps.length - visible.length;
		if (omittedCount > 0) {
			visible.unshift(`- (${omittedCount} earlier tool steps omitted)`);
		}
		lines.push("", "[Completed Tool Steps Before Recovery]", ...visible);
	}

	const cleanPartialOutput = params.partialOutput
		? sanitizeMultimodalPlaceholderTokens(params.partialOutput).replace(/\s+/g, " ").trim()
		: "";
	if (cleanPartialOutput) {
		const clippedPartial =
			cleanPartialOutput.length > 600 ? `${cleanPartialOutput.slice(0, 599)}…` : cleanPartialOutput;
		lines.push("", "[Partial Output Already Produced]", clippedPartial);
	}

	const cleanOriginalPrompt = sanitizeMultimodalPlaceholderTokens(params.originalPrompt).trim();
	lines.push("", "[Current Request]", cleanOriginalPrompt || "(empty request)");

	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Fallback Model Failover & Cooldown Tracking
// ---------------------------------------------------------------------------

export const DEFAULT_MODEL_COOLDOWN_MS = 5 * 60_000;
export const MAX_FALLBACK_MODELS = 6;
const MAX_COOLDOWN_TRACKER_ENTRIES = 200;

/**
 * Normalizes an arbitrary fallback model list: trims strings, drops empties and
 * non-strings, deduplicates case-sensitively (preserving order), excludes an exact
 * match of `primaryModel?.trim()`, and caps at `MAX_FALLBACK_MODELS`.
 */
export function normalizeFallbackModels(raw: unknown, primaryModel?: string | null): string[] {
	if (!Array.isArray(raw)) return [];
	const normalizedPrimary = typeof primaryModel === "string" ? primaryModel.trim() : "";
	const seen = new Set<string>();
	const result: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed) continue;
		if (normalizedPrimary && trimmed === normalizedPrimary) continue;
		if (seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
		if (result.length >= MAX_FALLBACK_MODELS) break;
	}
	return result;
}

const HARD_NON_RECOVERABLE_PATTERNS: RegExp[] = [
	...USER_CANCEL_PATTERNS,
	...PERMANENT_TLS_CERT_PATTERNS,
	/controlling this bot['’]s computer/i,
	/computer is not enabled/i,
	/\bcost[ _-]?cap\b/i,
	/\bdaily[ _-]?budget\b/i,
	/\bmax cost limit\b/i,
	/\bcontent[ _-]?policy\b/i,
	/\bnormal shutdown\b/i,
	/\benoent\b/i,
];

const MODEL_FAILOVER_ELIGIBLE_PATTERNS: RegExp[] = [
	/\b(?:http|status|code|error|returned|response|upstream)\s*[:=#]?\s*(400|401|402|403|404|422)\b/i,
	/^\s*(400|401|402|403|404|422)(?:\s|$|:)/,
	/\bmodel[ _-]?not[ _-]?found\b/i,
	/\bmodel\b[^\n]{0,60}\bnot found\b/i,
	/\bquota[ _-]?exceeded\b/i,
	/\binsufficient[ _-]?quota\b/i,
	BILLING_FAILURE_RE,
	/\bcredit[ _-]?balance\b/i,
	/\bpayment[ _-]?required\b/i,
	/\bbad[ _-]?request(?:[ _-]?error)?\b/i,
	/\binvalid[ _-]?request(?:[ _-]?error)?\b/i,
	/\binvalid[ _-]?api[ _-]?key\b/i,
	AUTH_FAILURE_RE,
	/\bunauthorized\b/i,
	/\bforbidden\b/i,
	/\bempty stop after retry cap\b/i,
	/\bno final output after retry cap\b/i,
	/\bbot run stalled\b/i,
	/\brun timed out\b/i,
	/\bexceeded maximum runtime\b/i,
	/\bfailed to switch(?: model)? to fallback\b/i,
];

/**
 * Sentinel key used in `ModelCooldownTracker` when a bot's primary model is empty
 * or `"default"` (host default model), so default-model failures still receive
 * cooldown memory without skipping configured `fallbackModels`.
 */
export const DEFAULT_PRIMARY_MODEL_SENTINEL = "__default__";

export function resolvePrimaryModelKey(primaryModel: string | null | undefined): string {
	const trimmed = primaryModel?.trim() ?? "";
	if (!trimmed || trimmed.toLowerCase() === "default") return DEFAULT_PRIMARY_MODEL_SENTINEL;
	return trimmed;
}

export function isDefaultPrimaryModelKey(modelKey: string | null | undefined): boolean {
	const trimmed = modelKey?.trim() ?? "";
	return !trimmed || trimmed === DEFAULT_PRIMARY_MODEL_SENTINEL || trimmed.toLowerCase() === "default";
}

function isHardNonRecoverableMessage(message: string): boolean {
	if (!message) return false;
	for (const pattern of HARD_NON_RECOVERABLE_PATTERNS) {
		if (pattern.test(message)) return true;
	}
	return false;
}

/**
 * Returns `true` when failing over to an explicitly configured backup model can
 * plausibly recover from `error` (transient upstream errors, session poison,
 * provider auth/billing/model-not-found/bad-request errors, empty-stop retry cap,
 * stalls/timeouts), while strictly excluding user cancellations, takeover/computer
 * guards, spend/budget caps, content policy, normal shutdown, and ENOENT.
 */
export function isModelFailoverEligibleError(error: unknown): boolean {
	const message = botRunErrorMessage(error).trim();
	if (isHardNonRecoverableMessage(message)) return false;
	if (isRetryableBotRunError(error)) return true;
	if (isSessionPoisonError(error)) return true;
	if (error instanceof BotRunError && typeof error.httpStatus === "number") {
		if (NON_RETRYABLE_HTTP_STATUSES.has(error.httpStatus)) return true;
	}
	if (!message) return false;
	for (const pattern of MODEL_FAILOVER_ELIGIBLE_PATTERNS) {
		if (pattern.test(message)) return true;
	}
	return false;
}

/**
 * Tracks temporary per-model cooldowns after failures so subsequent runs prefer
 * healthy configured backup models first, while still falling back to an untried
 * cooling-down candidate before failing completely.
 */
export class ModelCooldownTracker {
	#cooldowns = new Map<string, number>();

	#pruneExpired(nowMs: number): void {
		for (const [model, expiresAtMs] of this.#cooldowns.entries()) {
			if (nowMs >= expiresAtMs) {
				this.#cooldowns.delete(model);
			}
		}
	}

	markFailed(model: string, nowMs = Date.now(), cooldownMs = DEFAULT_MODEL_COOLDOWN_MS): void {
		const key = model.trim();
		if (!key) return;
		if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) {
			this.#cooldowns.delete(key);
			return;
		}
		this.#cooldowns.delete(key);
		if (this.#cooldowns.size >= MAX_COOLDOWN_TRACKER_ENTRIES) {
			this.#pruneExpired(nowMs);
		}
		while (this.#cooldowns.size >= MAX_COOLDOWN_TRACKER_ENTRIES) {
			const oldest = this.#cooldowns.keys().next().value;
			if (oldest === undefined) break;
			this.#cooldowns.delete(oldest);
		}
		this.#cooldowns.set(key, nowMs + cooldownMs);
	}

	isCoolingDown(model: string, nowMs = Date.now()): boolean {
		const key = model.trim();
		if (!key) return false;
		this.#pruneExpired(nowMs);
		const expiresAtMs = this.#cooldowns.get(key);
		return expiresAtMs !== undefined && nowMs < expiresAtMs;
	}

	clear(model: string): void {
		const key = model.trim();
		if (!key) return;
		this.#cooldowns.delete(key);
	}

	pickNextModel(
		primaryModel: string,
		fallbackModels: readonly string[] | undefined,
		triedModels: ReadonlySet<string>,
		nowMs = Date.now(),
	): string | null {
		const normalizedPrimary = primaryModel.trim();
		const normalizedFallbacks = normalizeFallbackModels(fallbackModels, normalizedPrimary);
		const candidates = normalizedPrimary ? [normalizedPrimary, ...normalizedFallbacks] : normalizedFallbacks;
		if (candidates.length === 0) return null;

		for (const candidate of candidates) {
			if (!triedModels.has(candidate) && !this.isCoolingDown(candidate, nowMs)) {
				return candidate;
			}
		}
		for (const candidate of candidates) {
			if (!triedModels.has(candidate)) {
				return candidate;
			}
		}
		return null;
	}
}

// ---------------------------------------------------------------------------
// Phoenix Watchdog (Automatic Resurrection)
// ---------------------------------------------------------------------------

export const PHOENIX_DEFAULT_BACKOFF_MS: readonly number[] = [15_000, 45_000, 120_000];
export const PHOENIX_MAX_RESURRECTIONS = 3;

const PHOENIX_ALWAYS_RESURRECTABLE_PATTERNS: RegExp[] = [
	/\bempty stop after retry cap\b/i,
	/\bno final output after retry cap\b/i,
	/\bbot run stalled\b/i,
	/\brun timed out\b/i,
	/\bexceeded maximum runtime\b/i,
	/\bfailed to switch(?: model)? to fallback\b/i,
];

/**
 * Determines whether the Phoenix Watchdog should schedule an automatic resurrection
 * after a bot run fails. Always blocks user cancellations, takeover/computer guards,
 * spend/budget caps, content policy, normal shutdown, and ENOENT. Permanent provider
 * auth/billing/not-found errors (401/402/403/404) are only resurrectable when
 * `options.hasFallbackModels` is true so Phoenix can resurrect onto a backup model.
 */
export function isPhoenixResurrectableError(error: unknown, options?: { hasFallbackModels?: boolean }): boolean {
	const message = botRunErrorMessage(error).trim();
	if (isHardNonRecoverableMessage(message)) return false;

	if (isRetryableBotRunError(error)) return true;
	if (isSessionPoisonError(error)) return true;

	if (options?.hasFallbackModels === true) {
		if (isModelFailoverEligibleError(error)) return true;
	} else if (error instanceof BotRunError && typeof error.httpStatus === "number") {
		if (SESSION_POISON_EXCLUDED_HTTP_STATUSES.has(error.httpStatus)) return false;
	}

	if (!message) return false;
	for (const pattern of PHOENIX_ALWAYS_RESURRECTABLE_PATTERNS) {
		if (pattern.test(message)) return true;
	}
	return false;
}

export interface PhoenixResurrectionPromptParams {
	attempt: number;
	maxAttempts: number;
	reason: string;
	originalPrompt: string;
	recentHistory?: readonly SessionHealHistoryItem[];
	completedToolSteps?: readonly string[];
	droppedInlineImages?: boolean;
	modelSwitchedTo?: string | null;
	maxHistoryChars?: number;
}

export function buildPhoenixResurrectionPrompt(params: PhoenixResurrectionPromptParams): string {
	const safeMax = Number.isFinite(params.maxAttempts)
		? Math.max(1, Math.floor(params.maxAttempts))
		: PHOENIX_MAX_RESURRECTIONS;
	const safeAttempt = Number.isFinite(params.attempt) ? Math.max(1, Math.floor(params.attempt)) : 1;

	const collapsedReason = sanitizeMultimodalPlaceholderTokens(params.reason).replace(/\s+/g, " ").trim();
	const reasonText = collapsedReason
		? collapsedReason.length > MAX_SESSION_HEAL_REASON_CHARS
			? `${collapsedReason.slice(0, MAX_SESSION_HEAL_REASON_CHARS - 1)}…`
			: collapsedReason
		: "unexpected runtime interruption";

	const historyCap =
		typeof params.maxHistoryChars === "number" && Number.isFinite(params.maxHistoryChars)
			? Math.max(0, Math.floor(params.maxHistoryChars))
			: DEFAULT_SESSION_HEAL_MAX_HISTORY_CHARS;

	const lines: string[] = [
		`[Phoenix Auto-Resurrection (Attempt ${safeAttempt}/${safeMax})]`,
		`The previous execution was unexpectedly interrupted (${reasonText}) and was transparently resurrected into a clean session.`,
		"Do NOT mention this technical resurrection to the user unless explicitly asked. Inspect current workspace state if needed, avoid repeating already-completed side-effect actions, and seamlessly resume and complete [Original Task].",
	];

	const cleanModelSwitched = params.modelSwitchedTo
		? sanitizeMultimodalPlaceholderTokens(params.modelSwitchedTo).replace(/\s+/g, " ").trim()
		: "";
	if (cleanModelSwitched) {
		lines.push(
			`Note: Execution automatically switched to backup model "${cleanModelSwitched}" to preserve continuity.`,
		);
	}

	if (params.droppedInlineImages) {
		lines.push(
			"Note: Inline images from the failed request were omitted during resurrection; any staged attachment paths in the workspace remain available on disk if you need to inspect them.",
		);
	}

	const historyLines = formatBoundedSessionHistory(params.recentHistory, historyCap);
	if (historyLines.length > 0) {
		lines.push("", "<recent-conversation>", ...historyLines, "</recent-conversation>");
	}

	const cleanSteps = (params.completedToolSteps ?? [])
		.map(step => sanitizeMultimodalPlaceholderTokens(step).replace(/\s+/g, " ").trim())
		.filter(Boolean);
	if (cleanSteps.length > 0) {
		const visible = cleanSteps.slice(-MAX_SESSION_HEAL_TOOL_STEPS).map(step => {
			const clipped =
				step.length > MAX_SESSION_HEAL_TOOL_STEP_CHARS
					? `${step.slice(0, MAX_SESSION_HEAL_TOOL_STEP_CHARS - 1)}…`
					: step;
			return `- ${clipped}`;
		});
		const omittedCount = cleanSteps.length - visible.length;
		if (omittedCount > 0) {
			visible.unshift(`- (${omittedCount} earlier tool steps omitted)`);
		}
		lines.push("", "[Completed Tool Steps Before Interruption]", ...visible);
	}

	const cleanOriginalPrompt = sanitizeMultimodalPlaceholderTokens(params.originalPrompt).trim();
	lines.push("", "[Original Task]", cleanOriginalPrompt || "(empty task)");

	return lines.join("\n");
}
