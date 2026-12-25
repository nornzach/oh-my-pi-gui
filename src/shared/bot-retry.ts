export const BOT_RUN_MAX_RETRIES = 3;
export const BOT_RUN_RETRY_BASE_MS = 2_000;
export const BOT_RUN_RETRY_MAX_MS = 15_000;
export const DEFAULT_BOT_RUN_TIMEOUT_MS = 6 * 60 * 60_000;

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

export function botRetryDelayMs(
	attempt: number,
	baseMs: number = BOT_RUN_RETRY_BASE_MS,
	maxMs: number = BOT_RUN_RETRY_MAX_MS,
): number {
	const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
	return Math.min(maxMs, baseMs * 2 ** (safeAttempt - 1));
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
