import { describe, expect, it } from "vitest";
import {
	BOT_RETRY_AFTER_MAX_MS,
	BOT_RUN_MAX_RETRIES,
	BOT_RUN_RETRY_BASE_MS,
	BOT_SIDECAR_RETRY_YAML,
	BotRunError,
	botRetryDelayMs,
	botRunErrorFromFrame,
	buildDelegationFailureNoticePrompt,
	buildMidRunContinuationPrompt,
	cancellableSleep,
	DEFAULT_BOT_RUN_STALL_TIMEOUT_MS,
	DEFAULT_BOT_RUN_TIMEOUT_MS,
	DEFAULT_EPHEMERAL_SWARM_TIMEOUT_MS,
	DEFAULT_MAX_AUTO_RETRY_PAUSE_MS,
	isRetryableBotRunError,
	MAX_DELEGATION_AUTO_RECOVERIES,
	MAX_MID_RUN_CONTINUATION_RETRIES,
	parseRetryAfterMs,
	resolveBotRunStallTimeoutMs,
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

	it("computes bounded exponential backoff delays with ±25% decorrelated jitter", () => {
		expect(BOT_RUN_MAX_RETRIES).toBe(3);
		const midpoint = { random: () => 0.5 };
		expect(botRetryDelayMs(1, midpoint)).toBe(BOT_RUN_RETRY_BASE_MS);
		expect(botRetryDelayMs(2, midpoint)).toBe(BOT_RUN_RETRY_BASE_MS * 2);
		expect(botRetryDelayMs(3, midpoint)).toBe(BOT_RUN_RETRY_BASE_MS * 4);
		expect(botRetryDelayMs(10, midpoint)).toBe(15_000);

		// Jitter bounds: [0.75x, 1.25x], never exceeding hard cap
		expect(botRetryDelayMs(1, { random: () => 0 })).toBe(1_500);
		expect(botRetryDelayMs(1, { random: () => 1 })).toBe(2_500);
		expect(botRetryDelayMs(2, { random: () => 0 })).toBe(3_000);
		expect(botRetryDelayMs(2, { random: () => 1 })).toBe(5_000);
		expect(botRetryDelayMs(10, { random: () => 0 })).toBe(11_250);
		expect(botRetryDelayMs(10, { random: () => 1 })).toBe(15_000);

		// 1-arg default random stays within ±25% of base delay
		for (let i = 0; i < 20; i++) {
			const delay = botRetryDelayMs(1);
			expect(delay).toBeGreaterThanOrEqual(1_500);
			expect(delay).toBeLessThanOrEqual(2_500);
		}

		// Backward-compatible numeric overload (attempt, baseMs, maxMs)
		const legacyDelay = botRetryDelayMs(2, 100, 1_000);
		expect(legacyDelay).toBeGreaterThanOrEqual(150);
		expect(legacyDelay).toBeLessThanOrEqual(250);
	});

	it("parses Retry-After and reset-window hints from errorMessage and caps them reasonably", () => {
		expect(parseRetryAfterMs("HTTP 429: retry after 12s")).toBe(12_000);
		expect(parseRetryAfterMs("Rate limited. Retry-After: 30")).toBe(30_000);
		expect(parseRetryAfterMs("Too many requests, please try again in 15 seconds.")).toBe(15_000);
		expect(parseRetryAfterMs("Rate limit reached; reset in 45s")).toBe(45_000);
		expect(parseRetryAfterMs("Quota window resets after 2500ms")).toBe(2_500);
		expect(parseRetryAfterMs("retry after 500 milliseconds")).toBe(500);
		expect(parseRetryAfterMs('{"retry_after": 12.5}')).toBe(12_500);
		expect(parseRetryAfterMs("try again in 1m30s")).toBe(BOT_RETRY_AFTER_MAX_MS);
		expect(parseRetryAfterMs("Retry-After: 180")).toBe(BOT_RETRY_AFTER_MAX_MS);
		expect(parseRetryAfterMs("retry after 2 minutes", 90_000)).toBe(90_000);

		// Must ignore zero/negative/unrelated durations
		expect(parseRetryAfterMs("Retry-After: 0")).toBeNull();
		expect(parseRetryAfterMs("socket hang up after 404ms")).toBeNull();
		expect(parseRetryAfterMs("Request timed out after 30s")).toBeNull();
		expect(parseRetryAfterMs("try again in 2 attempts")).toBeNull();
		expect(parseRetryAfterMs(undefined)).toBeNull();

		// Integrated into botRetryDelayMs with jitter and cap enforcement
		expect(botRetryDelayMs(1, { errorMessage: "HTTP 429 retry-after: 30", random: () => 0.5 })).toBe(30_000);
		expect(botRetryDelayMs(1, { errorMessage: "HTTP 429 retry-after: 30", random: () => 0 })).toBe(22_500);
		expect(botRetryDelayMs(1, { errorMessage: "HTTP 429 retry-after: 30", random: () => 1 })).toBe(37_500);
		expect(botRetryDelayMs(1, { errorMessage: "HTTP 429 retry after 120s", random: () => 1 })).toBe(
			BOT_RETRY_AFTER_MAX_MS,
		);
		expect(botRetryDelayMs(1, { errorMessage: "HTTP 429 retry-after: 30", maxMs: 10_000, random: () => 0.5 })).toBe(
			10_000,
		);
		// Smaller Retry-After does not undercut exponential backoff
		expect(botRetryDelayMs(3, { errorMessage: "retry after 500ms", random: () => 0.5 })).toBe(
			BOT_RUN_RETRY_BASE_MS * 4,
		);
		// Respects ms-level hint when baseMs is smaller
		expect(botRetryDelayMs(1, { baseMs: 100, errorMessage: "retry after 500ms", random: () => 0.5 })).toBe(500);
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

	it("exports stall/auto-retry-pause/ephemeral timeouts and resolves stall timeout cleanly", () => {
		expect(DEFAULT_BOT_RUN_STALL_TIMEOUT_MS).toBe(12 * 60_000);
		expect(DEFAULT_MAX_AUTO_RETRY_PAUSE_MS).toBe(10 * 60_000);
		expect(DEFAULT_EPHEMERAL_SWARM_TIMEOUT_MS).toBe(30 * 60_000);
		expect(resolveBotRunStallTimeoutMs(30_000, "9999")).toBe(30_000);
		expect(resolveBotRunStallTimeoutMs(undefined, "60000")).toBe(60_000);
		expect(resolveBotRunStallTimeoutMs(undefined, "")).toBe(DEFAULT_BOT_RUN_STALL_TIMEOUT_MS);
		expect(resolveBotRunStallTimeoutMs(undefined, "0")).toBe(DEFAULT_BOT_RUN_STALL_TIMEOUT_MS);
		expect(resolveBotRunStallTimeoutMs(undefined, "-5")).toBe(DEFAULT_BOT_RUN_STALL_TIMEOUT_MS);
		expect(resolveBotRunStallTimeoutMs(undefined, "NaN")).toBe(DEFAULT_BOT_RUN_STALL_TIMEOUT_MS);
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
		expect(botRetryDelayMs(Number.NaN, { random: () => 0.5 })).toBe(BOT_RUN_RETRY_BASE_MS);
		expect(botRetryDelayMs(Number.POSITIVE_INFINITY, { random: () => 0.5 })).toBe(BOT_RUN_RETRY_BASE_MS);
		expect(await cancellableSleep(5, () => false, 0)).toBe(true);
		expect(await cancellableSleep(5, () => false, Number.NaN)).toBe(true);
	});

	it("treats unexpected 'Bot run aborted.' as retryable while keeping user cancellations non-retryable", () => {
		expect(isRetryableBotRunError(new Error("Bot run aborted."))).toBe(true);
		expect(isRetryableBotRunError("bot run aborted")).toBe(true);
		expect(isRetryableBotRunError(new BotRunError("Bot run aborted.", { status: "aborted" }))).toBe(true);
		expect(isRetryableBotRunError(new BotRunError("Bot run aborted.", { retryable: false }))).toBe(false);

		for (const cancelErr of [
			new Error("Run cancelled."),
			new Error("Aborted by user"),
			new Error("Cancelled by user"),
			new Error("Canceled by user"),
			new Error("Bot run aborted by user"),
			new BotRunError("Aborted by user", { retryable: true }),
			new BotRunError("Cancelled by user", { retryable: true }),
			new BotRunError("Request cancelled", { retryable: true, status: "aborted" }),
			new BotRunError("Request canceled", { retryable: true, status: "aborted" }),
			new BotRunError("Retry cancelled", { retryable: true, status: "aborted" }),
		]) {
			expect(isRetryableBotRunError(cancelErr), cancelErr.message).toBe(false);
		}
	});

	it("builds concise mid-run continuation and delegation failure notice prompts with recovery constants", () => {
		expect(MAX_MID_RUN_CONTINUATION_RETRIES).toBe(1);
		expect(MAX_DELEGATION_AUTO_RECOVERIES).toBe(2);

		const resumePrompt = buildMidRunContinuationPrompt("Bot run aborted.\n  after partial tool call");
		expect(resumePrompt).toContain("[System Auto-Resume]");
		expect(resumePrompt).toContain("Bot run aborted. after partial tool call");
		expect(resumePrompt).toMatch(/do not repeat completed side-effect actions/i);
		expect(resumePrompt).toMatch(/deliver the final result/i);

		const fallbackResume = buildMidRunContinuationPrompt("   ");
		expect(fallbackResume).toContain("unexpected interruption");

		const longReasonResume = buildMidRunContinuationPrompt("r".repeat(260));
		expect(longReasonResume).toContain(`${"r".repeat(199)}…`);

		const resumeWithGoal = buildMidRunContinuationPrompt("Bot disconnected", "Rework PR #8774 and run tests.");
		expect(resumeWithGoal).toContain("[Original Task Context]");
		expect(resumeWithGoal).toContain("Rework PR #8774 and run tests.");

		const longGoal = `Audit all retry paths ${"detail ".repeat(50)}`;
		const noticeWithSiblings = buildDelegationFailureNoticePrompt({
			workRef: "W2",
			toBotName: "Prototyper",
			goal: longGoal,
			errorMessage: "Bot run aborted.",
			remainingSiblings: [
				{ workRef: "#W1", toBotName: "Scout", state: "running" },
				{ workRef: "W3", toBotName: "Archivist", state: "queued" },
			],
			attempt: 1,
			maxAttempts: MAX_DELEGATION_AUTO_RECOVERIES,
		});
		expect(noticeWithSiblings).toContain("[Delegation Failure Notice]");
		expect(noticeWithSiblings).toContain("#W2 (Prototyper)");
		expect(noticeWithSiblings).not.toContain("##W1");
		expect(noticeWithSiblings).toContain("#W1 (Scout: running), #W3 (Archivist: queued)");
		expect(noticeWithSiblings).toContain("Error: Bot run aborted.");
		expect(noticeWithSiblings).toContain("Recovery attempt: 1/2");
		expect(noticeWithSiblings).toContain("…");
		expect(noticeWithSiblings).toMatch(/re-dispatch a replacement task/i);
		expect(noticeWithSiblings).toMatch(/existing workspace progress/i);
		expect(noticeWithSiblings).toMatch(/permanent or unrecoverable/i);

		const noticeNoSiblings = buildDelegationFailureNoticePrompt({
			workRef: "#W9",
			toBotName: "Scout",
			goal: "Check upstream release notes",
			errorMessage: "403 Forbidden",
			remainingSiblings: [],
			attempt: 2,
			maxAttempts: 2,
		});
		expect(noticeNoSiblings).toContain("#W9 (Scout)");
		expect(noticeNoSiblings).not.toContain("##W9");
		expect(noticeNoSiblings).toContain("Remaining active sibling tasks: none");
		expect(noticeNoSiblings).toContain("Recovery attempt: 2/2");
		expect(noticeNoSiblings).not.toContain("[Partial Progress Preserved]");

		// Empty partialProgress is omitted cleanly
		const noticeEmptyPartial = buildDelegationFailureNoticePrompt({
			workRef: "W10",
			toBotName: "Scout",
			goal: "Scan repo",
			errorMessage: "timeout",
			remainingSiblings: [],
			attempt: 1,
			maxAttempts: 2,
			partialProgress: { completedToolSteps: ["   "], partialOutput: "   ", worktreePath: null, retryAttempts: 0 },
		});
		expect(noticeEmptyPartial).not.toContain("[Partial Progress Preserved]");

		// Populated partialProgress renders compact preserved context with step overflow & output cap
		const noticeWithPartial = buildDelegationFailureNoticePrompt({
			workRef: "W11",
			toBotName: "Prototyper",
			goal: "Fix worker stall handling",
			errorMessage: "Stream stalled for 12m",
			remainingSiblings: [{ workRef: "W12", toBotName: "Tester", state: "running" }],
			attempt: 1,
			maxAttempts: 2,
			partialProgress: {
				worktreeBranch: "bot/fix-stall-w11",
				worktreePath: "/tmp/wt/fix-stall-w11",
				retryAttempts: 3,
				completedToolSteps: Array.from({ length: 10 }, (_, idx) => `step-${idx + 1}`),
				partialOutput: `Draft patch ready: ${"x".repeat(700)}`,
			},
		});
		expect(noticeWithPartial).toContain("[Partial Progress Preserved]");
		expect(noticeWithPartial).toContain("- Worktree branch: bot/fix-stall-w11");
		expect(noticeWithPartial).toContain("- Worktree path: /tmp/wt/fix-stall-w11");
		expect(noticeWithPartial).toContain("- Retries attempted before failure: 3");
		expect(noticeWithPartial).toContain("step-1, step-2, step-3, step-4, step-5, step-6, step-7, step-8 (+2 more)");
		expect(noticeWithPartial).toContain("- Partial output: Draft patch ready:");
		expect(noticeWithPartial).toContain("…");
	});
});
