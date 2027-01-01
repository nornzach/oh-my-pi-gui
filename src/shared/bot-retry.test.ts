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
	buildPhoenixResurrectionPrompt,
	buildSessionHealPrompt,
	cancellableSleep,
	DEFAULT_BOT_RUN_STALL_TIMEOUT_MS,
	DEFAULT_BOT_RUN_TIMEOUT_MS,
	DEFAULT_EPHEMERAL_SWARM_TIMEOUT_MS,
	DEFAULT_MAX_AUTO_RETRY_PAUSE_MS,
	DEFAULT_MODEL_COOLDOWN_MS,
	DEFAULT_PRIMARY_MODEL_SENTINEL,
	isDefaultPrimaryModelKey,
	isLargeBodyConnectionResetError,
	isModelFailoverEligibleError,
	isMultimodalSessionPoisonError,
	isPhoenixResurrectableError,
	isRetryableBotRunError,
	isSessionPoisonError,
	MAX_DELEGATION_AUTO_RECOVERIES,
	MAX_FALLBACK_MODELS,
	MAX_MID_RUN_CONTINUATION_RETRIES,
	MAX_SESSION_HEALS_PER_RUN,
	ModelCooldownTracker,
	normalizeFallbackModels,
	PHOENIX_DEFAULT_BACKOFF_MS,
	PHOENIX_MAX_RESURRECTIONS,
	parseRetryAfterMs,
	resolveBotRunStallTimeoutMs,
	resolveBotRunTimeoutMs,
	resolvePrimaryModelKey,
	sanitizeMultimodalPlaceholderTokens,
	shouldShortCircuitSidecarAutoRetry,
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

	it("sanitizes multimodal control tokens and bare <image> tags while preserving SVG <image href=.../> elements", () => {
		expect(sanitizeMultimodalPlaceholderTokens("plain text without tags")).toBe("plain text without tags");
		expect(
			sanitizeMultimodalPlaceholderTokens(
				"Tokens: <|image_pad|> <|vision_start|> <|vision_end|> <|video_pad|> <|video_start|> <|video_end|> <|audio_pad|> <|audio_start|> <|audio_end|> <|image|> <|image_bos|> <|image_eos|> <|image_12|> <|img|> <|img_start|> <|img_end|>",
			),
		).toBe(
			"Tokens: <｜image_pad｜> <｜vision_start｜> <｜vision_end｜> <｜video_pad｜> <｜video_start｜> <｜video_end｜> <｜audio_pad｜> <｜audio_start｜> <｜audio_end｜> <｜image｜> <｜image_bos｜> <｜image_eos｜> <｜image_12｜> <｜img｜> <｜img_start｜> <｜img_end｜>",
		);
		expect(sanitizeMultimodalPlaceholderTokens("Bare <image> and </image> and <IMAGE>")).toBe(
			"Bare [image] and [/image] and [image]",
		);
		const svg = '<svg><image href="a.png" width="64" height="64"/><image xlink:href="b.png" /></svg>';
		expect(sanitizeMultimodalPlaceholderTokens(svg)).toBe(svg);
		expect(sanitizeMultimodalPlaceholderTokens("Keep <|endoftext|> untouched")).toBe("Keep <|endoftext|> untouched");
	});

	it("classifies multimodal, tool-pairing, role-order, context-overflow, and thinking-signature session poison errors while excluding auth/billing/cancel/not-found", () => {
		const multimodalErrors = [
			new Error("400 Prompt has 3 image placeholders but 2 image inputs were provided (type=BadRequestError)"),
			new Error("400 Number of image tokens does not match number of image features"),
			new Error("400 media placeholder mismatch with media inputs"),
			new Error("400 invalid_image_url: failed to download"),
			new Error("400 Could not process image"),
			new Error("400 Failed to decode image payload"),
			new Error("400 corrupted image data"),
			new Error("400 invalid base64 image"),
			new Error("400 Too many images in request"),
			new Error("400 image exceeds maximum allowed dimensions"),
		];
		for (const err of multimodalErrors) {
			expect(isMultimodalSessionPoisonError(err), err.message).toBe(true);
			expect(isSessionPoisonError(err), err.message).toBe(true);
		}

		const nonMultimodalPoisonErrors = [
			new Error(
				"400 An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'.",
			),
			new Error("400 messages with role 'tool' must be a response to a preceding message with 'tool_calls'."),
			new Error("400 messages.4.content.0: unexpected `tool_use_id` found in `tool_result` blocks"),
			new Error("400 Each `tool_use` block must have a corresponding `tool_result` block in the next message."),
			new Error("400 `tool_use` ids were found without `tool_result` blocks immediately after: toolu_123"),
			new Error("400 orphaned tool call detected"),
			new Error("400 Conversation roles must alternate user/assistant/user/assistant"),
			new Error("400 Invalid message order: consecutive user messages"),
			new Error("400 Bad Request: context_length_exceeded"),
			new Error("400 This model's maximum context length is 128000 tokens"),
			new Error("400 prompt is too long: 210000 tokens > 200000 maximum"),
			new Error("400 Input is too long for this model"),
			new Error("400 Request exceeds the model's context window"),
			new Error("400 Invalid thinking signature in assistant turn"),
			new Error("400 thinking block is malformed"),
			new Error("400 redacted_thinking block cannot be modified"),
			new Error("413 Payload Too Large"),
			new Error("HTTP 413 Request Entity Too Large"),
			new Error("connection lost after 2.7s, 0.6MB request body, no response received (ECONNRESET)"),
		];
		for (const err of nonMultimodalPoisonErrors) {
			expect(isMultimodalSessionPoisonError(err), err.message).toBe(false);
			expect(isSessionPoisonError(err), err.message).toBe(true);
		}

		const nonPoisonErrors = [
			new Error("Run cancelled."),
			new Error("Cancelled by user"),
			new Error("401 Unauthorized: invalid_api_key"),
			new Error("402 Payment Required: insufficient_quota"),
			new Error("403 Forbidden: billing disabled"),
			new Error("404 model_not_found"),
			new Error("404 The requested model was not found"),
			new Error("400 credit balance is too low"),
			new Error("400 content_policy violation"),
			new Error("Daily cost cap reached"),
			new Error("Bot computer is not enabled"),
			new Error("You are currently controlling this bot's computer."),
			new BotRunError("Prompt has 3 image placeholders but 2 image inputs were provided", { httpStatus: 403 }),
			new BotRunError("context_length_exceeded", { httpStatus: 401 }),
			new Error("HTTP 429 Too Many Requests"),
			new Error("503 Service Unavailable"),
			new Error("socket hang up"),
			"",
		];
		for (const err of nonPoisonErrors) {
			expect(isSessionPoisonError(err), String(err)).toBe(false);
		}
	});

	it("builds a sanitized, bounded session-heal prompt preserving the most recent turns and optional recovery notes", () => {
		const healed = buildSessionHealPrompt({
			reason: "400 Prompt has 3 <|image_pad|> placeholders but 2 image inputs were provided",
			originalPrompt: "Inspect <image> and <|vision_start|> screenshot at /workspace/shot.png",
			recentHistory: [
				{ role: "user", speaker: "Alice", content: `Oldest turn ${"a".repeat(120)}` },
				{ role: "assistant", content: "Middle turn mentioning <|image_pad|> and <image>" },
				{ role: "user", speaker: "Alice", content: "Latest turn with <|video_pad|>" },
			],
			completedToolSteps: ["read /workspace/shot.png (<|image_pad|>)", "bash ls -la"],
			droppedInlineImages: true,
			maxHistoryChars: 130,
		});

		expect(healed).toContain("[Session Context Auto-Recovered]");
		expect(healed).toMatch(/do not mention this technical recovery to the user/i);
		expect(healed).toContain("400 Prompt has 3 <｜image_pad｜> placeholders but 2 image inputs were provided");
		expect(healed).toContain("staged attachment paths in the workspace remain available on disk");

		// Bounded to maxHistoryChars keeping most recent turns, dropping oldest turn
		expect(healed).toContain("<recent-conversation>");
		expect(healed).toContain("</recent-conversation>");
		expect(healed).not.toContain("Oldest turn");
		expect(healed).toContain("[assistant]: Middle turn mentioning <｜image_pad｜> and [image]");
		expect(healed).toContain("[user · Alice]: Latest turn with <｜video_pad｜>");

		// Completed tool steps sanitized
		expect(healed).toContain("[Completed Tool Steps Before Recovery]");
		expect(healed).toContain("- read /workspace/shot.png (<｜image_pad｜>)");
		expect(healed).toContain("- bash ls -la");

		// Current request sanitized and preserved
		expect(healed).toContain("[Current Request]");
		expect(healed).toContain("Inspect [image] and <｜vision_start｜> screenshot at /workspace/shot.png");

		// Minimal call omits optional sections cleanly
		const minimal = buildSessionHealPrompt({
			reason: "   ",
			originalPrompt: "Continue the review",
		});
		expect(minimal).toContain("[Session Context Auto-Recovered]");
		expect(minimal).not.toContain("<recent-conversation>");
		expect(minimal).not.toContain("[Completed Tool Steps Before Recovery]");
		expect(minimal).not.toContain("Inline images from the failed request");
		expect(minimal).toContain("[Current Request]\nContinue the review");
	});

	it("normalizes fallback models by trimming, dropping empties, deduping case-sensitively, excluding primary, and capping at MAX_FALLBACK_MODELS", () => {
		expect(MAX_FALLBACK_MODELS).toBe(6);
		expect(normalizeFallbackModels(null, "anthropic/claude-sonnet-4")).toEqual([]);
		expect(normalizeFallbackModels("openai/gpt-4o", "anthropic/claude-sonnet-4")).toEqual([]);
		expect(
			normalizeFallbackModels(
				[
					"  anthropic/claude-sonnet-4  ",
					"",
					"   ",
					123,
					"openai/gpt-4o",
					" openai/gpt-4o ",
					"OpenAI/gpt-4o",
					"google/gemini-2.5-pro",
					"deepseek/deepseek-r1",
					"xai/grok-3",
					"mistral/mistral-large",
					"meta/llama-4",
					"cohere/command-a",
				],
				"  anthropic/claude-sonnet-4 ",
			),
		).toEqual([
			"openai/gpt-4o",
			"OpenAI/gpt-4o",
			"google/gemini-2.5-pro",
			"deepseek/deepseek-r1",
			"xai/grok-3",
			"mistral/mistral-large",
		]);
		expect(normalizeFallbackModels(["  openai/gpt-4o  "], null)).toEqual(["openai/gpt-4o"]);
	});

	it("tracks model cooldowns with pruning, clearing, 200-entry cap, and two-pass pickNextModel failover selection", () => {
		expect(DEFAULT_MODEL_COOLDOWN_MS).toBe(5 * 60_000);
		const tracker = new ModelCooldownTracker();
		const t0 = 1_000_000;

		// Ignores empty strings
		tracker.markFailed("   ", t0);
		expect(tracker.isCoolingDown("", t0)).toBe(false);

		// Primary healthy -> picked first
		const fallbacks = ["openai/gpt-4o", "google/gemini-2.5-pro"];
		expect(tracker.pickNextModel("anthropic/claude-sonnet-4", fallbacks, new Set(), t0)).toBe(
			"anthropic/claude-sonnet-4",
		);

		// Mark primary failed -> cooling down until t0 + DEFAULT_MODEL_COOLDOWN_MS
		tracker.markFailed("anthropic/claude-sonnet-4", t0);
		expect(tracker.isCoolingDown("anthropic/claude-sonnet-4", t0 + 1_000)).toBe(true);
		expect(tracker.pickNextModel("anthropic/claude-sonnet-4", fallbacks, new Set(), t0 + 1_000)).toBe(
			"openai/gpt-4o",
		);

		// When all untried candidates are cooling down, second pass returns first untried candidate
		tracker.markFailed("openai/gpt-4o", t0 + 1_000);
		tracker.markFailed("google/gemini-2.5-pro", t0 + 2_000);
		expect(
			tracker.pickNextModel(
				"anthropic/claude-sonnet-4",
				fallbacks,
				new Set(["anthropic/claude-sonnet-4"]),
				t0 + 3_000,
			),
		).toBe("openai/gpt-4o");

		// Once all candidates are tried -> returns null
		expect(
			tracker.pickNextModel(
				"anthropic/claude-sonnet-4",
				fallbacks,
				new Set(["anthropic/claude-sonnet-4", "openai/gpt-4o", "google/gemini-2.5-pro"]),
				t0 + 3_000,
			),
		).toBeNull();

		// Clear removes cooldown immediately
		tracker.clear("openai/gpt-4o");
		expect(tracker.isCoolingDown("openai/gpt-4o", t0 + 3_000)).toBe(false);

		// Expiration prunes stale cooldowns automatically
		expect(tracker.isCoolingDown("anthropic/claude-sonnet-4", t0 + DEFAULT_MODEL_COOLDOWN_MS)).toBe(false);

		// Empty primary with configured fallback still picks fallback; empty all -> null
		expect(tracker.pickNextModel("", ["openai/gpt-4o"], new Set(), t0)).toBe("openai/gpt-4o");
		expect(tracker.pickNextModel("", [], new Set(), t0)).toBeNull();

		// Map size stays bounded at 200 entries (evicting oldest)
		const bounded = new ModelCooldownTracker();
		for (let i = 0; i < 205; i++) {
			bounded.markFailed(`provider/model-${i}`, t0 + i);
		}
		expect(bounded.isCoolingDown("provider/model-0", t0 + 500)).toBe(false);
		expect(bounded.isCoolingDown("provider/model-4", t0 + 500)).toBe(false);
		expect(bounded.isCoolingDown("provider/model-5", t0 + 500)).toBe(true);
		expect(bounded.isCoolingDown("provider/model-204", t0 + 500)).toBe(true);
	});

	it("classifies model failover eligibility accurately across provider failures and hard non-recoverable guards", () => {
		const eligible = [
			new Error("HTTP 429 Too Many Requests"),
			new Error("503 Service Unavailable"),
			new Error("socket hang up"),
			new Error("400 Prompt has 3 image placeholders but 2 image inputs were provided"),
			new Error("400 Bad Request: invalid parameter"),
			new Error("401 Unauthorized: invalid_api_key"),
			new Error("402 Payment Required: insufficient_quota"),
			new Error("403 Forbidden"),
			new Error("404 model_not_found"),
			new Error("HTTP 422 Unprocessable Entity"),
			new BotRunError("upstream rejected", { httpStatus: 402 }),
			new Error("The requested model was not found"),
			new Error("quota exceeded for current billing period"),
			new Error("credit balance is too low"),
			new Error("billing account disabled"),
			new Error("invalid_request_error: unsupported tool"),
			new Error("Assistant returned empty stop after retry cap"),
			new Error("No final output after retry cap"),
		];
		for (const err of eligible) {
			expect(isModelFailoverEligibleError(err), err.message).toBe(true);
		}

		const ineligible = [
			new Error("Run cancelled."),
			new Error("Cancelled by user"),
			new Error("Aborted by user"),
			new Error("You are currently controlling this bot's computer."),
			new Error("Bot computer is not enabled."),
			new Error("Daily cost cap reached"),
			new Error("cost_cap exceeded"),
			new Error("Daily budget limit ($5.00) reached"),
			new Error("Run exceeded max cost limit ($1.00)"),
			new Error("400 content_policy violation"),
			new BotRunError("content_policy rejected", { httpStatus: 400 }),
			new Error("Normal shutdown"),
			new Error("spawn omp ENOENT"),
			new Error("Unexpected local TypeError in renderer"),
			"",
		];
		for (const err of ineligible) {
			expect(isModelFailoverEligibleError(err), String(err)).toBe(false);
		}
	});

	it("classifies Phoenix Watchdog resurrectable errors with and without fallback models", () => {
		expect(PHOENIX_DEFAULT_BACKOFF_MS).toEqual([15_000, 45_000, 120_000]);
		expect(PHOENIX_MAX_RESURRECTIONS).toBe(3);

		const alwaysResurrectable = [
			new Error("HTTP 429 Too Many Requests"),
			new Error("503 Service Unavailable"),
			new Error("Bot disconnected."),
			new Error("400 Prompt has 3 image placeholders but 2 image inputs were provided"),
			new Error("400 Bad Request: context_length_exceeded"),
			new Error("Assistant returned empty stop after retry cap"),
			new Error("No final output after retry cap"),
			new BotRunError("Bot run stalled (no activity for 12m).", { retryable: false, status: "stalled" }),
			new Error("Run timed out waiting for upstream stream"),
			new Error("Worker exceeded maximum runtime"),
		];
		for (const err of alwaysResurrectable) {
			expect(isPhoenixResurrectableError(err), err.message).toBe(true);
			expect(isPhoenixResurrectableError(err, { hasFallbackModels: false }), err.message).toBe(true);
			expect(isPhoenixResurrectableError(err, { hasFallbackModels: true }), err.message).toBe(true);
		}

		// Auth/billing/not-found errors only resurrect when fallback models are configured
		const fallbackOnlyResurrectable = [
			new Error("401 Unauthorized: invalid_api_key"),
			new Error("402 Payment Required: insufficient_quota"),
			new Error("403 Forbidden"),
			new Error("404 model_not_found"),
			new BotRunError("Payment required", { httpStatus: 402 }),
		];
		for (const err of fallbackOnlyResurrectable) {
			expect(isPhoenixResurrectableError(err), `${err.message} (no fallbacks)`).toBe(false);
			expect(isPhoenixResurrectableError(err, { hasFallbackModels: false }), `${err.message} (false)`).toBe(false);
			expect(isPhoenixResurrectableError(err, { hasFallbackModels: true }), `${err.message} (true)`).toBe(true);
		}

		// Hard exclusions NEVER resurrect, even with fallback models configured
		const neverResurrectable = [
			new Error("Run cancelled."),
			new Error("Cancelled by user"),
			new Error("You are currently controlling this bot's computer."),
			new Error("Bot computer is not enabled"),
			new Error("cost_cap exceeded"),
			new Error("Daily budget limit ($10.00) reached"),
			new Error("Run exceeded max cost limit ($2.00)"),
			new Error("400 content_policy violation"),
			new Error("Normal shutdown"),
			new Error("spawn omp ENOENT"),
			new Error("Unexpected local TypeError in renderer"),
			"",
		];
		for (const err of neverResurrectable) {
			expect(isPhoenixResurrectableError(err), String(err)).toBe(false);
			expect(isPhoenixResurrectableError(err, { hasFallbackModels: true }), String(err)).toBe(false);
		}
	});

	it("builds a sanitized, bounded Phoenix resurrection prompt with optional model failover, tool steps, and dropped-image notes", () => {
		const prompt = buildPhoenixResurrectionPrompt({
			attempt: 2,
			maxAttempts: PHOENIX_MAX_RESURRECTIONS,
			reason: "Bot run stalled after <|image_pad|> timeout",
			originalPrompt: "Finish auditing <image> and <|vision_start|> in /repo/app",
			recentHistory: [
				{ role: "user", speaker: "Zach", content: `Oldest message ${"z".repeat(140)}` },
				{ role: "assistant", content: "Checked logs with <|image_pad|> token" },
				{ role: "user", speaker: "Zach", content: "Please ship the fix for <image>" },
			],
			completedToolSteps: Array.from({ length: 14 }, (_, idx) => `step-${idx + 1} (<|image_pad|>)`),
			droppedInlineImages: true,
			modelSwitchedTo: "openai/gpt-4o",
			maxHistoryChars: 130,
		});

		expect(prompt).toContain("[Phoenix Auto-Resurrection (Attempt 2/3)]");
		expect(prompt).toMatch(/do not mention this technical resurrection to the user/i);
		expect(prompt).toContain("Bot run stalled after <｜image_pad｜> timeout");
		expect(prompt).toContain('backup model "openai/gpt-4o"');
		expect(prompt).toContain("staged attachment paths in the workspace remain available on disk");

		expect(prompt).toContain("<recent-conversation>");
		expect(prompt).toContain("</recent-conversation>");
		expect(prompt).not.toContain("Oldest message");
		expect(prompt).toContain("[assistant]: Checked logs with <｜image_pad｜> token");
		expect(prompt).toContain("[user · Zach]: Please ship the fix for [image]");

		expect(prompt).toContain("[Completed Tool Steps Before Interruption]");
		expect(prompt).toContain("- (2 earlier tool steps omitted)");
		expect(prompt).toContain("- step-3 (<｜image_pad｜>)");
		expect(prompt).toContain("- step-14 (<｜image_pad｜>)");

		expect(prompt).toContain("[Original Task]");
		expect(prompt).toContain("Finish auditing [image] and <｜vision_start｜> in /repo/app");

		// Minimal call omits optional sections cleanly
		const minimal = buildPhoenixResurrectionPrompt({
			attempt: 1,
			maxAttempts: 3,
			reason: "   ",
			originalPrompt: "Summarize the diff",
		});
		expect(minimal).toContain("[Phoenix Auto-Resurrection (Attempt 1/3)]");
		expect(minimal).toContain("unexpected runtime interruption");
		expect(minimal).not.toContain("backup model");
		expect(minimal).not.toContain("Inline images from the failed request");
		expect(minimal).not.toContain("<recent-conversation>");
		expect(minimal).not.toContain("[Completed Tool Steps Before Interruption]");
		expect(minimal).toContain("[Original Task]\nSummarize the diff");
	});

	it("handles extended VLM tokens, fallback switch failures, and default-primary model sentinel cooldowns", () => {
		expect(
			sanitizeMultimodalPlaceholderTokens(
				'Keep <image href="a.png"/> while neutralizing <|vision_pad|> <|begin_of_image|> <start_of_image> <IMG_CONTEXT>',
			),
		).toBe(
			'Keep <image href="a.png"/> while neutralizing <\uFF5Cvision_pad\uFF5C> <\uFF5Cbegin_of_image\uFF5C> [start_of_image] [IMG_CONTEXT]',
		);
		expect(isModelFailoverEligibleError(new Error("Failed to switch model to fallback bad/invalid."))).toBe(true);
		expect(resolvePrimaryModelKey("")).toBe(DEFAULT_PRIMARY_MODEL_SENTINEL);
		expect(resolvePrimaryModelKey("default")).toBe(DEFAULT_PRIMARY_MODEL_SENTINEL);
		expect(resolvePrimaryModelKey("openai/gpt-5")).toBe("openai/gpt-5");
		expect(isDefaultPrimaryModelKey(DEFAULT_PRIMARY_MODEL_SENTINEL)).toBe(true);
		expect(isDefaultPrimaryModelKey("default")).toBe(true);
		expect(isDefaultPrimaryModelKey("openai/gpt-5")).toBe(false);

		const tracker = new ModelCooldownTracker();
		const primaryKey = resolvePrimaryModelKey("");
		tracker.markFailed(primaryKey, 1_000, 60_000);
		expect(tracker.isCoolingDown(primaryKey, 2_000)).toBe(true);
		expect(tracker.pickNextModel(primaryKey, ["openai/gpt-5.4-mini"], new Set(), 2_000)).toBe("openai/gpt-5.4-mini");
	});

	it("short-circuits doomed sidecar auto_retry loops and preserves mid-run progress in session-heal prompts", () => {
		expect(MAX_SESSION_HEALS_PER_RUN).toBe(3);
		const largeReset = "connection lost after 3.6s, 0.6MB request body, no response received (ECONNRESET)";
		expect(isLargeBodyConnectionResetError(largeReset)).toBe(true);
		expect(isLargeBodyConnectionResetError("HTTP 413 Payload Too Large")).toBe(true);
		expect(isLargeBodyConnectionResetError("503 Service Unavailable")).toBe(false);

		// Session poison / oversized-body ECONNRESET short-circuits immediately on Attempt 1 (even without fallbacks)
		expect(shouldShortCircuitSidecarAutoRetry(largeReset, 1, { hasFallbackModels: false })).toBe(true);
		expect(
			shouldShortCircuitSidecarAutoRetry("400 Prompt has 3 image placeholders but 2 image inputs were provided", 1, {
				hasFallbackModels: false,
			}),
		).toBe(true);

		// Ordinary transient 503 waits for 2 Core attempts, then short-circuits on Attempt 3 when backup models exist
		expect(shouldShortCircuitSidecarAutoRetry("503 Service Unavailable", 1, { hasFallbackModels: true })).toBe(false);
		expect(shouldShortCircuitSidecarAutoRetry("503 Service Unavailable", 2, { hasFallbackModels: true })).toBe(false);
		expect(shouldShortCircuitSidecarAutoRetry("503 Service Unavailable", 3, { hasFallbackModels: true })).toBe(true);
		expect(shouldShortCircuitSidecarAutoRetry("503 Service Unavailable", 3, { hasFallbackModels: false })).toBe(
			false,
		);

		// Mid-run session heal includes prior progress instruction and sanitized partial output
		const midRunPrompt = buildSessionHealPrompt({
			reason: largeReset,
			originalPrompt: "Continue scanning repos",
			completedToolSteps: ["bash", "delegate_work"],
			partialOutput: "Checked 4 repos with <|image_pad|> marker",
			hadPriorProgress: true,
		});
		expect(midRunPrompt).toContain("do NOT repeat completed tool calls");
		expect(midRunPrompt).toContain("do NOT re-spawn already-created delegations");
		expect(midRunPrompt).toContain("[Partial Output Already Produced]");
		expect(midRunPrompt).toContain("Checked 4 repos with <\uFF5Cimage_pad\uFF5C> marker");
	});

	it("treats 'Bot run stalled' watchdog timeouts as retryable (P1-74)", () => {
		expect(isRetryableBotRunError(new Error("Bot run stalled (no activity for 12m)."))).toBe(true);
		expect(isRetryableBotRunError("bot run stalled")).toBe(true);
		expect(isRetryableBotRunError(new BotRunError("Bot run stalled", { retryable: false }))).toBe(false);
	});

	it("narrows authentication/billing regexes to actual failures and excludes permanent TLS cert errors from retry & Phoenix (P4-08)", () => {
		// Transient upstream errors that merely mention 'billing' or 'authentication' services ARE retryable!
		expect(isRetryableBotRunError(new Error("503 Service Unavailable from billing service"))).toBe(true);
		expect(isRetryableBotRunError(new Error("ECONNRESET talking to authentication proxy"))).toBe(true);
		expect(isRetryableBotRunError(new Error("TLS handshake timeout while connecting to upstream"))).toBe(true);

		// Genuine authentication & billing failures stay non-retryable (and remain failover-eligible)
		for (const permanentAuthBilling of [
			new Error("Authentication failed: invalid bearer token"),
			new Error("Invalid authentication credentials"),
			new Error("billing account disabled"),
			new Error("quota exceeded for current billing period"),
		]) {
			expect(isRetryableBotRunError(permanentAuthBilling), permanentAuthBilling.message).toBe(false);
			expect(isModelFailoverEligibleError(permanentAuthBilling), permanentAuthBilling.message).toBe(true);
		}

		// Permanent TLS certificate verification errors are NOT retryable and NOT Phoenix-resurrectable
		for (const certErr of [
			new Error("request failed: CERT_HAS_EXPIRED (TLS certificate has expired)"),
			new Error("ERR_TLS_CERT_ALTNAME_INVALID: Hostname/IP does not match certificate's altnames"),
			new Error("DEPTH_ZERO_SELF_SIGNED_CERT on TLS endpoint"),
			new Error("SELF_SIGNED_CERT_IN_CHAIN while opening TLS socket"),
			new Error("UNABLE_TO_VERIFY_LEAF_SIGNATURE (SSL handshake failed)"),
			new Error("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"),
			new Error("unable to verify the first certificate"),
		]) {
			expect(isRetryableBotRunError(certErr), certErr.message).toBe(false);
			expect(isPhoenixResurrectableError(certErr), certErr.message).toBe(false);
			expect(isPhoenixResurrectableError(certErr, { hasFallbackModels: true }), certErr.message).toBe(false);
		}
	});

	it("gates large-body ECONNRESET session-poison detection at >= 400KB / 0.4MB so normal ~0.1MB Bot turns do not wipe sessions (Wave 4.5)", () => {
		const smallBodyResets = [
			"connection lost after 2.7s, 0.1MB request body, no response received (ECONNRESET)",
			"connection lost after 2.7s, 0.2MB request body, no response received (ECONNRESET)",
			"connection lost after 2.7s, 0.39MB request body, no response received (ECONNRESET)",
			"connection lost after 1.8s, 350KB request body, no response received (ECONNRESET)",
			"connection lost after 1.8s, 399KB request body, no response received (socket hang up)",
		];
		for (const msg of smallBodyResets) {
			expect(isLargeBodyConnectionResetError(msg), msg).toBe(false);
			expect(isSessionPoisonError(msg), msg).toBe(false);
			expect(shouldShortCircuitSidecarAutoRetry(msg, 1, { hasFallbackModels: false }), msg).toBe(false);
			// Ordinary network ECONNRESET remains retryable on transport/run retry without wiping session
			expect(isRetryableBotRunError(msg), msg).toBe(true);
		}

		const largeBodyResets = [
			"connection lost after 2.7s, 0.4MB request body, no response received (ECONNRESET)",
			"connection lost after 2.7s, 0.6MB request body, no response received (ECONNRESET)",
			"connection lost after 4.1s, 1.2MB request body, no response received (ECONNRESET)",
			"connection lost after 3.0s, 500KB request body, no response received (ECONNRESET)",
			"connection lost after 8.5s, 32.0MB request body, no response received (socket hang up)",
			"connection lost after 2.0s, 400KB request body, no response received (reset)",
			"HTTP 413 Payload Too Large",
		];
		for (const msg of largeBodyResets) {
			expect(isLargeBodyConnectionResetError(msg), msg).toBe(true);
			expect(isSessionPoisonError(msg), msg).toBe(true);
			expect(shouldShortCircuitSidecarAutoRetry(msg, 1, { hasFallbackModels: false }), msg).toBe(true);
		}
	});
});
