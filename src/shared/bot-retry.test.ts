import { describe, expect, it } from "vitest";
import {
	BOT_RUN_MAX_RETRIES,
	BOT_RUN_RETRY_BASE_MS,
	BOT_SIDECAR_RETRY_YAML,
	BotRunError,
	botRetryDelayMs,
	botRunErrorFromFrame,
	cancellableSleep,
	DEFAULT_BOT_RUN_TIMEOUT_MS,
	isRetryableBotRunError,
	resolveBotRunTimeoutMs,
	summarizeBotRetryReason,
	wouldCreateWaitCycle,
} from "./bot-retry";

describe("bot-retry", () => {
	it("treats transient API, network, stream, transport abort, and sidecar crash errors as retryable", () => {
		const retryable = [
			new Error("HTTP 429 Too Many Requests"),
			new Error("API returned 503 Service Unavailable"),
			new Error("529 overloaded_error"),
			new Error("fetch failed: ECONNRESET"),
			new Error("socket hang up"),
			new Error("Unable to connect. Is the computer able to access the url?"),
			new Error("The socket connection was closed unexpectedly"),
			new Error("other side closed (UND_ERR_SOCKET)"),
			new Error("connection aborted: ECONNABORTED"),
			new Error("Request was aborted"),
			new Error("HTTP2StreamReset: stream stalled"),
			new Error("Request timed out after 30s"),
			new Error("Bot process did not become ready in time."),
			new Error("Exit code 1 — sidecar crashed"),
			new Error("Exit code 137 (signal: SIGKILL)"),
			new Error("Bot disconnected."),
			new Error("Bot session closed before replying."),
			new Error("Supervisor exec socket failed."),
			new Error("Bot RPC client is unavailable."),
			new Error("stream closed unexpectedly"),
			new Error("502 Bad Gateway"),
		];
		for (const err of retryable) {
			expect(isRetryableBotRunError(err), err.message).toBe(true);
		}
	});

	it("never retries cancellation, auth, billing, context-limit, empty-stop cap, or usage errors", () => {
		const nonRetryable = [
			new Error("Run cancelled."),
			new Error("Cancelled by user"),
			new Error("401 Unauthorized: invalid_api_key"),
			new Error("403 Forbidden"),
			new Error("402 Payment Required: insufficient_quota"),
			new Error("400 Bad Request: context_length_exceeded"),
			new Error("404 model_not_found"),
			new Error("Exit code 2 — invalid flag"),
			new Error("Normal shutdown"),
			new Error("Assistant returned empty stop after retry cap; try switching models"),
			new Error("You are currently controlling this bot's computer."),
			new Error("Bot run hit its time limit."),
			new Error("Unexpected local TypeError in renderer"),
			"",
		];
		for (const err of nonRetryable) {
			expect(isRetryableBotRunError(err), String(err)).toBe(false);
		}
	});

	it("honors structured retryable and httpStatus metadata from Core prompt_result frames", () => {
		expect(
			isRetryableBotRunError(botRunErrorFromFrame({ message: "opaque upstream blip", retryable: true }, "fail")),
		).toBe(true);
		expect(
			isRetryableBotRunError(botRunErrorFromFrame({ message: "503 looking text", retryable: false }, "fail")),
		).toBe(false);
		expect(
			isRetryableBotRunError(botRunErrorFromFrame({ message: "denied", httpStatus: 403, retryable: true }, "fail")),
		).toBe(false);
		expect(isRetryableBotRunError(new BotRunError("upstream", { httpStatus: 503 }))).toBe(true);
		expect(isRetryableBotRunError(new BotRunError("Run cancelled.", { retryable: true }))).toBe(false);
	});

	it("does not misclassify incidental numbers like 404ms or line 500 as HTTP statuses, and lets non-retryable patterns override retryable flag", () => {
		expect(isRetryableBotRunError(new Error("socket hang up after 404ms"))).toBe(true);
		expect(isRetryableBotRunError(new Error("SyntaxError at line 500"))).toBe(false);
		expect(isRetryableBotRunError(new Error("Failed to bind port 5030"))).toBe(false);
		expect(isRetryableBotRunError(new Error("HTTP 500 Internal Server Error"))).toBe(true);
		expect(isRetryableBotRunError(new Error("status 503"))).toBe(true);
		expect(isRetryableBotRunError(new BotRunError("401 Unauthorized: invalid_api_key", { retryable: true }))).toBe(
			false,
		);
		expect(isRetryableBotRunError(new BotRunError("context_length_exceeded", { retryable: true }))).toBe(false);
	});

	it("computes bounded exponential backoff delays", () => {
		expect(BOT_RUN_MAX_RETRIES).toBe(3);
		expect(botRetryDelayMs(1)).toBe(BOT_RUN_RETRY_BASE_MS);
		expect(botRetryDelayMs(2)).toBe(BOT_RUN_RETRY_BASE_MS * 2);
		expect(botRetryDelayMs(3)).toBe(BOT_RUN_RETRY_BASE_MS * 4);
		expect(botRetryDelayMs(10)).toBe(15_000);
	});

	it("aborts cancellableSleep immediately when cancelled", async () => {
		let cancelled = false;
		setTimeout(() => {
			cancelled = true;
		}, 15);
		const start = Date.now();
		const completed = await cancellableSleep(2_000, () => cancelled, 10);
		expect(completed).toBe(false);
		expect(Date.now() - start).toBeLessThan(300);
	});

	it("enables sidecar retry without downgrading Core retry count or base delay", () => {
		expect(summarizeBotRetryReason(new Error("line 1\n  line 2"))).toBe("line 1 line 2");
		expect(summarizeBotRetryReason("x".repeat(200), 20)).toHaveLength(20);
		expect(BOT_SIDECAR_RETRY_YAML).toContain("enabled: true");
		expect(BOT_SIDECAR_RETRY_YAML).not.toContain("maxRetries:");
		expect(BOT_SIDECAR_RETRY_YAML).not.toContain("baseDelayMs:");
	});

	it("resolves positive finite run timeouts and falls back to the 6-hour default on invalid values", () => {
		expect(DEFAULT_BOT_RUN_TIMEOUT_MS).toBe(6 * 60 * 60_000);
		expect(resolveBotRunTimeoutMs(5_000, "9999")).toBe(5_000);
		expect(resolveBotRunTimeoutMs(undefined, "45000")).toBe(45_000);
		expect(resolveBotRunTimeoutMs(undefined, "")).toBe(DEFAULT_BOT_RUN_TIMEOUT_MS);
		expect(resolveBotRunTimeoutMs(undefined, "0")).toBe(DEFAULT_BOT_RUN_TIMEOUT_MS);
		expect(resolveBotRunTimeoutMs(undefined, "-10")).toBe(DEFAULT_BOT_RUN_TIMEOUT_MS);
		expect(resolveBotRunTimeoutMs(undefined, "not-a-number")).toBe(DEFAULT_BOT_RUN_TIMEOUT_MS);
	});

	it("detects direct and transitive inter-bot wait cycles", () => {
		const graph = new Map<string, Set<string>>([
			["chief", new Set(["a", "b"])],
			["a", new Set(["b"])],
		]);
		expect(wouldCreateWaitCycle(graph, "a", "a")).toBe(true);
		expect(wouldCreateWaitCycle(graph, "b", "a")).toBe(true);
		expect(wouldCreateWaitCycle(graph, "b", "chief")).toBe(true);
		expect(wouldCreateWaitCycle(graph, "b", "c")).toBe(false);
	});

	it("handles HTTP 422 non-retryable text, NaN backoff attempts, and invalid sleep stepMs", async () => {
		expect(isRetryableBotRunError(new Error("HTTP 422 Unprocessable Entity"))).toBe(false);
		expect(isRetryableBotRunError(new Error("422 validation failed"))).toBe(false);
		expect(botRetryDelayMs(Number.NaN)).toBe(BOT_RUN_RETRY_BASE_MS);
		expect(botRetryDelayMs(Number.POSITIVE_INFINITY)).toBe(BOT_RUN_RETRY_BASE_MS);
		expect(await cancellableSleep(5, () => false, 0)).toBe(true);
		expect(await cancellableSleep(5, () => false, Number.NaN)).toBe(true);
	});
});
