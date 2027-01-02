import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useMessagesStore } from "../../stores/messages";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { useToastStore } from "../../stores/toast";
import { useTranscriptFocusStore } from "../../stores/transcript-focus";
import { useUiStore } from "../../stores/ui";
import {
	buildConversationAnchors,
	buildHistoryRowKeys,
	buildHistoryRows,
	buildTimelineMarkers,
	buildTranscriptRowKeys,
	ChatStream,
	claimRowEntrances,
	createRowEntranceState,
	findConversationAnchorIndex,
	hasStreamingTranscriptContent,
	isTranscriptAtLiveEdge,
	LIVE_EDGE_SLACK_PX,
	locateEntryRow,
	ROW_ENTRANCE_TAIL_ROWS,
	shouldRePinTranscript,
	summarizeTurnChanges,
	tabAwaitsTranscript,
} from "./ChatStream";
import { aimedTranscriptEnd } from "./chat-stream-utils";

// Ensure `typeof document !== "undefined"` before `@tanstack/react-virtual` evaluates
// its module-level `useIsomorphicLayoutEffect` binding so it uses `useLayoutEffect` as in Chromium.
vi.hoisted(() => {
	(globalThis as Record<string, unknown>).document ??= {
		compatMode: "CSS1Compat",
		documentElement: { style: {} },
	};
});

const domFixture = (() => {
	let scrollHeightPx = 0;
	let clientHeightPx = 0;
	const rafCallbacks: FrameRequestCallback[] = [];
	const queueRaf = (callback: FrameRequestCallback): number => {
		rafCallbacks.push(callback);
		return rafCallbacks.length;
	};
	const cancelRaf = (id: number): void => {
		if (id > 0 && id <= rafCallbacks.length) rafCallbacks[id - 1] = () => {};
	};
	const dom = parseHTML("<html><body></body></html>");
	const proto = dom.HTMLElement.prototype as unknown as Record<string, unknown>;
	Object.defineProperty(proto, "scrollHeight", {
		configurable: true,
		get(this: HTMLElement) {
			return this.classList?.contains("omp-transcript-scroll") ? scrollHeightPx : 0;
		},
	});
	Object.defineProperty(proto, "clientHeight", {
		configurable: true,
		get(this: HTMLElement) {
			return this.classList?.contains("omp-transcript-scroll") ? clientHeightPx : 0;
		},
	});
	Object.defineProperty(proto, "offsetHeight", {
		configurable: true,
		get(this: HTMLElement) {
			if (this.classList?.contains("omp-transcript-scroll")) return clientHeightPx;
			if (this.hasAttribute?.("data-index")) return 72;
			return 0;
		},
	});
	Object.defineProperty(proto, "offsetWidth", {
		configurable: true,
		get() {
			return 600;
		},
	});
	Object.defineProperty(proto, "getBoundingClientRect", {
		configurable: true,
		value(this: HTMLElement) {
			const height = this.classList?.contains("omp-transcript-scroll")
				? clientHeightPx
				: this.hasAttribute?.("data-index")
					? 72
					: 0;
			return {
				x: 0,
				y: 0,
				top: 0,
				left: 0,
				right: 600,
				bottom: height,
				width: 600,
				height,
				toJSON: () => ({}),
			};
		},
	});
	Object.defineProperty(proto, "scrollTo", {
		configurable: true,
		value(this: HTMLElement, options: ScrollToOptions | number, y?: number) {
			const top = typeof options === "number" ? (y ?? 0) : (options?.top ?? 0);
			this.scrollTop = top;
		},
	});
	(dom.window as unknown as Record<string, unknown>).requestAnimationFrame = queueRaf;
	(dom.window as unknown as Record<string, unknown>).cancelAnimationFrame = cancelRaf;
	(dom.window as unknown as Record<string, unknown>).omp = {
		rpc: {
			command: async (cmd: { type?: string }) =>
				cmd.type === "get_queue"
					? { success: true, data: { steering: [], followUp: [] } }
					: { success: true, data: { entries: [] } },
		},
	};
	Object.assign(globalThis as Record<string, unknown>, {
		document: dom.document,
		window: dom.window,
		Event: dom.Event,
		HTMLElement: dom.HTMLElement,
		Element: dom.Element,
		Node: dom.Node,
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame: queueRaf,
		cancelAnimationFrame: cancelRaf,
	});
	return {
		document: dom.document as unknown as Document,
		rafCallbacks,
		configure(scrollHeight: number, clientHeight: number) {
			scrollHeightPx = scrollHeight;
			clientHeightPx = clientHeight;
			rafCallbacks.length = 0;
		},
	};
})();

const at = "2026-08-05T04:00:00.000Z";

function assistant(content: AgentMessage["content"]): AgentMessage {
	return { role: "assistant", content, timestamp: at };
}

function toolResult(toolCallId: string, isError = false): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "test",
		content: [{ type: "text", text: "result" }],
		isError,
		timestamp: at,
	};
}

const toolRun: AgentMessage[] = [
	assistant([
		{ type: "text", text: "I will inspect the source." },
		{ type: "toolCall", id: "call-read", name: "read", arguments: { path: "src/a.ts" } },
	]),
	toolResult("call-read"),
	assistant([{ type: "toolCall", id: "call-write", name: "write", arguments: { path: "src/a.ts" } }]),
	toolResult("call-write"),
	assistant([{ type: "text", text: "Implemented and verified." }]),
];

describe("compact transcript rows", () => {
	it("folds tool narration with its calls and leaves the final answer outside", () => {
		const rows = buildHistoryRows(toolRun, "compact");
		expect(rows.map(row => row.kind)).toEqual(["process", "message"]);

		const process = rows[0];
		if (process?.kind !== "process") throw new Error("process row missing");
		expect(process.stepCount).toBe(2);
		expect(process.toolNames).toEqual(["read", "write"]);
		expect(process.messages).toEqual([toolRun[0], toolRun[2]]);

		const answer = rows[1];
		if (answer?.kind !== "message") throw new Error("final answer row missing");
		expect(answer.message.content).toEqual([{ type: "text", text: "Implemented and verified." }]);
	});

	it("splits final reasoning from final text so only the answer stays outside the process row", () => {
		const rows = buildHistoryRows(
			[
				assistant([
					{ type: "thinking", thinking: "Check the boundary first." },
					{ type: "text", text: "The public answer." },
				]),
			],
			"compact",
		);
		expect(rows.map(row => row.kind)).toEqual(["process", "message"]);

		const process = rows[0];
		const answer = rows[1];
		if (process?.kind !== "process" || answer?.kind !== "message") throw new Error("split rows missing");
		expect(process.stepCount).toBe(1);
		expect(process.messages[0]?.content).toEqual([{ type: "thinking", thinking: "Check the boundary first." }]);
		expect(answer.message.content).toEqual([{ type: "text", text: "The public answer." }]);
	});

	it("omits punctuation filler instead of allocating an invisible virtual row", () => {
		expect(
			buildHistoryRows(
				[
					assistant([
						{ type: "thinking", thinking: "." },
						{ type: "text", text: "." },
					]),
				],
				"compact",
			),
		).toEqual([]);
	});

	it("keeps narration in sequence and status events with the tools they report on", () => {
		const rows = buildHistoryRows(
			[
				assistant([
					{ type: "text", text: "Validate the updater." },
					{ type: "toolCall", id: "call-check", name: "bash", arguments: { command: "bun check" } },
				]),
				assistant([
					{ type: "text", text: "." },
					{ type: "toolCall", id: "call-format", name: "bash", arguments: { command: "bun format" } },
				]),
				{
					role: "custom",
					customType: "launch-completion",
					content: "Supervised process audit failed with exit code 1.",
					details: { daemons: [{ name: "audit", state: "failed", exitCode: 1 }] },
					display: true,
					timestamp: at,
				},
				assistant([
					{ type: "thinking", thinking: "The checks passed; launch the audit build." },
					{ type: "text", text: "Launch the audit build." },
					{ type: "toolCall", id: "call-build", name: "bash", arguments: { command: "bun run build" } },
				]),
				assistant([
					{ type: "text", text: "." },
					{ type: "toolCall", id: "call-launch", name: "hub", arguments: { name: "gui-final" } },
				]),
				{
					role: "custom",
					customType: "async-result",
					content: "<system-notice>Background job bg-1 has completed.\npassed</system-notice>",
					details: { jobs: [{ jobId: "bg-1", type: "bash", label: "tests" }] },
					display: true,
					timestamp: at,
				},
			],
			"compact",
		);

		expect(rows.map(row => row.kind)).toEqual(["process"]);
		const process = rows[0];
		if (process?.kind !== "process") throw new Error("process row missing");
		expect(process.stepCount).toBe(5);
		expect(process.failedEvents).toBe(1);
		expect(process.toolNames).toEqual(["bash", "bash", "bash", "hub"]);
		expect(buildTimelineMarkers(rows)[0]?.state).toBe("error");
	});
});

describe("full transcript rows", () => {
	it("moves an opening assistant emoji onto the preceding user message", () => {
		const rows = buildHistoryRows(
			[
				{ role: "user", content: [{ type: "text", text: "Ship it?" }], timestamp: at },
				assistant([{ type: "text", text: "👍\nShipped." }]),
			],
			"full",
		);

		expect(rows).toHaveLength(2);
		const user = rows[0];
		const reply = rows[1];
		if (user?.kind !== "message" || reply?.kind !== "message") throw new Error("reaction rows missing");
		expect(user.reaction).toBe("👍");
		expect(reply.message.content).toEqual([{ type: "text", text: "Shipped." }]);
	});

	it("collapses back-to-back identical failed attempts into one card that keeps the latest", () => {
		const failed = (errorMessage: string, timestamp: string): AgentMessage => ({
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage,
			timestamp,
		});
		const latest = failed("overloaded", "2026-08-05T04:00:03.000Z");
		const rows = buildHistoryRows(
			[
				{ role: "user", content: [{ type: "text", text: "Go" }], timestamp: at },
				failed("overloaded", at),
				failed("overloaded", "2026-08-05T04:00:02.000Z"),
				latest,
				failed("rate limited", "2026-08-05T04:00:04.000Z"),
			],
			"full",
		);

		expect(rows.map(row => (row.kind === "message" ? [row.message.errorMessage, row.repeats] : row.kind))).toEqual([
			[undefined, undefined],
			["overloaded", 3],
			["rate limited", undefined],
		]);
		expect(rows[1]?.kind === "message" && rows[1].message).toBe(latest);
	});

	it("preserves an earlier failure after the user starts another turn", () => {
		const rows = buildHistoryRows(
			[
				{ ...assistant([{ type: "text", text: "Partial reply" }]), errorMessage: "network disconnected" },
				{ role: "user", content: [{ type: "text", text: "Try again" }], timestamp: at },
			],
			"full",
		);

		expect(rows).toHaveLength(2);
		const failed = rows[0];
		if (failed?.kind !== "message") throw new Error("partial reply row missing");
		expect(failed.message.errorMessage).toBe("network disconnected");
		expect(failed.message.content).toEqual([{ type: "text", text: "Partial reply" }]);
	});

	it("keeps individual process messages but removes standalone tool-result transport rows", () => {
		const rows = buildHistoryRows(toolRun, "full");
		expect(rows.map(row => row.kind)).toEqual(["message", "message", "message"]);
		for (const row of rows) {
			if (row.kind !== "message") throw new Error("full mode unexpectedly folded a process row");
			expect(row.message.role).toBe("assistant");
		}
	});

	it("renders one marker per narrated phase and aggregates continuation tool state", () => {
		const phaseRows = buildHistoryRows(
			[
				assistant([
					{ type: "text", text: "Validate the updater." },
					{ type: "toolCall", id: "call-check", name: "bash", arguments: { command: "bun check" } },
				]),
				assistant([
					{ type: "text", text: "." },
					{ type: "toolCall", id: "call-format", name: "bash", arguments: { command: "bun format" } },
				]),
				assistant([
					{ type: "thinking", thinking: "The checks passed; launch the audit build." },
					{ type: "text", text: "Launch the audit build." },
					{ type: "toolCall", id: "call-build", name: "bash", arguments: { command: "bun run build" } },
				]),
				assistant([
					{ type: "text", text: "." },
					{ type: "toolCall", id: "call-hub", name: "hub", arguments: { name: "gui-final" } },
				]),
				assistant([
					{ type: "text", text: "." },
					{ type: "toolCall", id: "call-write", name: "write", arguments: { path: "xd://browser" } },
				]),
				{ role: "custom", customType: "launch-completion", content: "gui-final exited with code 0", timestamp: at },
			],
			"full",
		);

		const markers = buildTimelineMarkers(phaseRows);
		expect(markers.map(marker => marker?.state ?? null)).toEqual(["done", null, "done", null, null, "launch"]);
		expect(markers[0]?.toolIds).toEqual(["call-check", "call-format"]);
		expect(markers[2]?.toolIds).toEqual(["call-build", "call-hub", "call-write"]);
	});
});

describe("streaming transcript visibility", () => {
	const shell = assistant([]);

	it("does not allocate a blank row for punctuation-only deltas", () => {
		expect(hasStreamingTranscriptContent(shell, ".", "…", new Map())).toBe(false);
	});

	it("counts active empty thinking deltas (omitThinking / pre-summary) as visible streaming content", () => {
		expect(hasStreamingTranscriptContent(shell, "", "", new Map(), true)).toBe(true);
	});

	it("shows a tool-only turn as soon as its live tool starts", () => {
		expect(
			hasStreamingTranscriptContent(
				shell,
				"",
				"",
				new Map([
					[
						"call-read",
						{
							toolName: "read",
							args: { path: "src/a.ts" },
							status: "running",
							partialResult: null,
							streamingArgs: "",
							result: null,
							isError: false,
							startTime: Date.parse(at),
							endTime: null,
						},
					],
				]),
			),
		).toBe(true);
	});
});

describe("virtual transcript identity", () => {
	it("keeps tail following across layout slack and releases on a real scroll-up", () => {
		expect(isTranscriptAtLiveEdge({ scrollHeight: 1000, scrollTop: 800, clientHeight: 200 })).toBe(true);
		// Row re-measurement and fractional scrollTop leave a few pixels under the
		// last row; that gap must not read as "the user scrolled away".
		expect(isTranscriptAtLiveEdge({ scrollHeight: 1000, scrollTop: 790, clientHeight: 200 })).toBe(true);
		expect(
			isTranscriptAtLiveEdge({ scrollHeight: 1000, scrollTop: 800 - LIVE_EDGE_SLACK_PX, clientHeight: 200 }),
		).toBe(false);
		expect(isTranscriptAtLiveEdge({ scrollHeight: 1000, scrollTop: 600, clientHeight: 200 })).toBe(false);
	});

	it("remembers the end a scroll headed for, and none for a scroll that stops short of it", () => {
		const metrics = { scrollHeight: 1000, scrollTop: 500, clientHeight: 200 };
		expect(aimedTranscriptEnd(metrics, 120)).toBe(null);
		expect(aimedTranscriptEnd(metrics, 300)).toBe(800);
		expect(aimedTranscriptEnd(metrics, Number.POSITIVE_INFINITY)).toBe(800);
	});

	it("hands the tail back only to a gesture that moved toward it", () => {
		// A tail-follow write that slips into the same frame as an upward gesture
		// leaves the viewport at the live edge. Reading that position as intent clears
		// the gesture latch, so every later append follows and the view the reader just
		// took is lost for the rest of the run.
		expect(shouldRePinTranscript(false, true)).toBe(false);
		expect(shouldRePinTranscript(null, true)).toBe(false);
		// Dragging or flicking to the very bottom re-engages when the gesture ends,
		// not from a position the system itself produced.
		expect(shouldRePinTranscript(true, true)).toBe(true);
		// Toward the tail is not yet on it.
		expect(shouldRePinTranscript(true, false)).toBe(false);
		expect(shouldRePinTranscript(false, false)).toBe(false);
	});

	it("keeps an empty wire message anchored when a tool call finalizes it", () => {
		const message: AgentMessage = {
			role: "assistant",
			content: [],
			timestamp: at,
		};

		const liveKey = buildTranscriptRowKeys([{ kind: "streaming", message }]);
		const finalized: AgentMessage = {
			...message,
			entryId: "persisted-tool",
			content: [{ type: "toolCall", id: "call-finalized", name: "read", arguments: { path: "src/a.ts" } }],
		};
		const finalizedKey = buildHistoryRowKeys(buildHistoryRows([finalized], "full"));

		expect(liveKey).toEqual(finalizedKey);
	});

	it("keeps an expanded live phase separate when compact history absorbs it", () => {
		const first: AgentMessage = {
			role: "assistant",
			timestamp: 1,
			content: [{ type: "thinking", thinking: "First phase" }],
		};
		const next: AgentMessage = {
			role: "assistant",
			timestamp: 2,
			content: [{ type: "thinking", thinking: "Next phase" }],
		};
		const [expandedKey] = buildTranscriptRowKeys([{ kind: "streaming", message: next }]);
		expect(buildHistoryRows([first, next], "compact")).toHaveLength(1);
		const rows = buildHistoryRows([first, next], "compact", new Set([expandedKey]));
		expect(buildHistoryRowKeys(rows)).toContain(expandedKey);
		expect(rows).toHaveLength(2);
	});

	it("anchors compact finalization to the first row produced from the live assistant", () => {
		const cases: AgentMessage[] = [
			{
				id: "assistant-thinking",
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Inspect the boundary." },
					{ type: "text", text: "Final answer" },
				],
				timestamp: at,
			},
			{
				id: "assistant-tool",
				role: "assistant",
				content: [{ type: "toolCall", id: "call-compact", name: "read", arguments: { path: "src/a.ts" } }],
				timestamp: at,
			},
		];

		for (const message of cases) {
			const [liveKey] = buildTranscriptRowKeys([{ kind: "streaming", message }]);
			const [firstFinalizedKey] = buildHistoryRowKeys(buildHistoryRows([message], "compact"));
			expect(firstFinalizedKey).toBe(liveKey);
		}
	});

	it("keeps existing row keys stable when a new message is inserted before them", () => {
		const existingRows = buildHistoryRows(
			[assistant([{ type: "text", text: "First" }]), assistant([{ type: "text", text: "Second" }])],
			"full",
		);
		const existingKeys = buildHistoryRowKeys(existingRows);
		const prependedRows = buildHistoryRows(
			[
				{ role: "user", content: [{ type: "text", text: "Prompt" }], timestamp: "2026-08-05T03:59:59.000Z" },
				assistant([{ type: "text", text: "First" }]),
				assistant([{ type: "text", text: "Second" }]),
			],
			"full",
		);
		expect(buildHistoryRowKeys(prependedRows).slice(1)).toEqual(existingKeys);
	});
});

describe("conversation navigation anchors", () => {
	it("indexes only user-authored turns and keeps their rendered row targets", () => {
		const rows = buildHistoryRows(
			[
				{ role: "user", content: [{ type: "text", text: "  First\nquestion  " }], timestamp: 100 },
				assistant([{ type: "text", text: "First answer" }]),
				{ role: "user", content: [{ type: "text", text: "Second question" }], timestamp: 300 },
			],
			"full",
		);
		const keys = buildHistoryRowKeys(rows);

		expect(buildConversationAnchors(rows, keys)).toEqual([
			{ key: keys[0], rowIndex: 0, preview: "First question", timestamp: 100 },
			{ key: keys[2], rowIndex: 2, preview: "Second question", timestamp: 300 },
		]);
	});

	it("selects the user turn at or immediately before the visible row", () => {
		const anchors = [
			{ key: "one", rowIndex: 2, preview: "One" },
			{ key: "two", rowIndex: 7, preview: "Two" },
			{ key: "three", rowIndex: 12, preview: "Three" },
		];

		expect(findConversationAnchorIndex(anchors, 0)).toBe(0);
		expect(findConversationAnchorIndex(anchors, 7)).toBe(1);
		expect(findConversationAnchorIndex(anchors, 11)).toBe(1);
		expect(findConversationAnchorIndex(anchors, 99)).toBe(2);
		expect(findConversationAnchorIndex([], 3)).toBe(-1);
	});

	it("bounds long prompt previews without changing their target row", () => {
		const rows = buildHistoryRows(
			[{ role: "user", content: [{ type: "text", text: "SQL ".repeat(100) }], timestamp: 100 }],
			"full",
		);
		const [anchor] = buildConversationAnchors(rows, buildHistoryRowKeys(rows));

		expect(anchor?.rowIndex).toBe(0);
		expect(anchor?.preview.length).toBeLessThanOrEqual(180);
		expect(anchor?.preview.endsWith("…")).toBe(true);
	});

	it("hides external scheduled-task harness prompts from transcript rows and navigation anchors while preserving assistant work and user follow-ups", () => {
		const scheduledPrompt =
			"This is a scheduled run of an omp task. Nobody is watching it: do not ask questions.\n\n# Task: Hourly ClickHouse patrol\n\nInspect logs.\n\n## Finishing a round\nEnd each round by calling the `task_report` tool";
		const round2Prompt =
			"Round 2 of this scheduled run.\n\nGo deeper.\n\nEnd the round by calling `task_report`; it replaces your last report, so cover the whole run so far.";
		const rows = buildHistoryRows(
			[
				{ role: "user", content: [{ type: "text", text: scheduledPrompt }], timestamp: 100 },
				assistant([{ type: "text", text: "Round 1 report: 0 anomalies." }]),
				{ role: "user", content: [{ type: "text", text: round2Prompt }], timestamp: 200 },
				assistant([{ type: "text", text: "Round 2 report: verified cleanly." }]),
				{ role: "user", content: [{ type: "text", text: "Thanks, check channel 2692 too" }], timestamp: 300 },
			],
			"full",
		);
		expect(rows).toHaveLength(3);
		expect(rows.map(r => (r.kind === "message" ? r.message.role : r.kind))).toEqual([
			"assistant",
			"assistant",
			"user",
		]);
		const anchors = buildConversationAnchors(rows, buildHistoryRowKeys(rows));
		expect(anchors).toHaveLength(1);
		expect(anchors[0]?.preview).toBe("Thanks, check channel 2692 too");
	});
});

describe("conversation activity projection", () => {
	it.each(["compact", "full"] as const)(
		"omits todo updates without hiding narration or failed calls in %s",
		detail => {
			const update = { type: "toolCall", id: "ok", name: "todo", arguments: {} } as const;
			const failed = { ...update, id: "failed" };
			const rows = buildHistoryRows(
				[assistant([update]), assistant([update, { type: "text", text: "Still working" }]), assistant([failed])],
				detail,
				undefined,
				new Set(["failed"]),
			);
			expect(rows).toHaveLength(2);
			expect(rows[0]).toMatchObject({
				kind: "message",
				message: { content: [{ type: "text", text: "Still working" }] },
			});
			expect(
				detail === "compact"
					? rows[1]?.kind === "process" && rows[1].toolCallIds
					: rows[1]?.kind === "message" && rows[1].message.content,
			).toEqual(detail === "compact" ? ["failed"] : [failed]);
		},
	);

	it("keeps ask tool calls outside collapsed process groups in compact mode (#78)", () => {
		const rows = buildHistoryRows(
			[
				assistant([{ type: "toolCall", id: "r1", name: "read", arguments: { path: "a.ts" } }]),
				assistant([
					{ type: "thinking", thinking: "Need user input" },
					{ type: "toolCall", id: "a1", name: "ask", arguments: { html: "<form><input name='x'></form>" } },
				]),
			],
			"compact",
		);
		expect(rows.map(row => row.kind)).toEqual(["process", "message"]);
		expect(
			rows[1]?.kind === "message" && Array.isArray(rows[1].message.content) ? rows[1].message.content : [],
		).toEqual([{ type: "toolCall", id: "a1", name: "ask", arguments: { html: "<form><input name='x'></form>" } }]);
	});
});

describe("transcript row entrances", () => {
	function claim(
		latch: ReturnType<typeof createRowEntranceState>,
		sessionId: string,
		live: boolean,
		rowKeys: string[],
	) {
		const mounted = rowKeys.map((key, index) => ({ index, key }));
		return claimRowEntrances(latch, { sessionId, live, rowKeys, mounted });
	}

	/** A transcript long enough that its tail is a definite place. */
	function history(count: number): string[] {
		return Array.from({ length: count }, (_, index) => `r${index}`);
	}

	it("leaves a restored transcript alone, however it lands", () => {
		const latch = createRowEntranceState("session-a", []);
		const restored = history(5);
		// Opening a session restores a view, not content arriving: no cascade, even
		// though the row set grew well past its empty baseline.
		expect(claim(latch, "session-a", false, restored)).toEqual([]);
		expect(claim(latch, "session-a", true, restored)).toEqual([]);
	});

	it("claims a row appended at the tail, exactly once", () => {
		const restored = history(20);
		const latch = createRowEntranceState("session-a", restored);
		const next = [...restored, "live"];
		expect(claim(latch, "session-a", true, next)).toEqual(["live"]);
		// The same row keeps mounting as the view follows the run: no replay.
		expect(claim(latch, "session-a", true, next)).toEqual([]);
	});

	it("claims the reply even when it replaces the waiting row", () => {
		const restored = [...history(20), "pending"];
		const latch = createRowEntranceState("session-a", restored);
		// Sending trades the placeholder for the user row, so the row count never
		// grows: arrival has to be read from the tail, not from a delta.
		expect(claim(latch, "session-a", true, [...history(20), "user", "streaming"])).toEqual(["user", "streaming"]);
	});

	it("does not claim history landing above the tail", () => {
		const restored = history(20);
		const latch = createRowEntranceState("session-a", restored);
		// A page of older rows is fetched while the run is live, so `live` alone
		// cannot tell them apart from the reply.
		const older = ["older-1", "older-2"];
		const next = [...older, ...restored, "live"];
		const claims = claimRowEntrances(latch, {
			sessionId: "session-a",
			live: true,
			rowKeys: next,
			mounted: next.map((key, index) => ({ index, key })),
		});
		expect(claims).toEqual(["live"]);
	});

	it("treats a bulk jump as a restore", () => {
		const latch = createRowEntranceState("session-a", history(2));
		const page = [...history(2), ...Array.from({ length: ROW_ENTRANCE_TAIL_ROWS + 8 }, (_, i) => `hydrated-${i}`)];
		expect(claim(latch, "session-a", true, page)).toEqual([]);
		// The hydrate becomes the baseline: the next live row is the only claim.
		expect(claim(latch, "session-a", true, [...page, "live"])).toEqual(["live"]);
	});

	it("rebaselines on a session switch instead of animating the new view", () => {
		const latch = createRowEntranceState("session-a", history(20));
		const other = history(30);
		expect(claim(latch, "session-b", true, other)).toEqual([]);
		expect(claim(latch, "session-b", true, [...other, "a30"])).toEqual(["a30"]);
	});
});

describe("tabAwaitsTranscript", () => {
	it("lets a fresh tab show its start screen while the sidecar boots", () => {
		expect(tabAwaitsTranscript({})).toBe(false);
	});

	it("keeps a resuming tab on the loading state so the start screen never flashes before history", () => {
		expect(tabAwaitsTranscript({ sessionPath: "/sessions/a.jsonl" })).toBe(true);
		expect(tabAwaitsTranscript({ pendingSessionPath: "/sessions/b.jsonl" })).toBe(true);
		// An unknown tab is treated conservatively, as one with history.
		expect(tabAwaitsTranscript(undefined)).toBe(true);
	});
});

describe("summarizeTurnChanges", () => {
	const edit = (file: string, timestamp: number, adds: number, removes: number, extra = {}) => ({
		file,
		timestamp,
		adds,
		removes,
		isError: false,
		isVirtual: false,
		isCapped: false,
		...extra,
	});

	it("counts the run's files once and its lines every time, ignoring what changed nothing on disk", () => {
		const summary = summarizeTurnChanges(
			[
				edit("src/a.ts", 900, 7, 7), // before this prompt: an earlier run's edit
				edit("src/a.ts", 1_000, 2, 1),
				edit("src/a.ts", 1_100, 3, 0), // same file again
				edit("src/b.ts", 1_200, 1, 4),
				edit("src/c.ts", 1_300, 9, 9, { isError: true }), // failed edit
				edit("memory://notes", 1_400, 5, 0, { isVirtual: true }), // not a file
			],
			1_000,
		);
		expect(summary).toEqual({ files: 2, more: false, adds: 6, removes: 5 });
		expect(summarizeTurnChanges([edit("src/a.ts", 900, 1, 1)], 1_000)).toBeNull();
	});

	it("says the run changed more files only when one of its own calls left some out", () => {
		const capped = { isCapped: true };
		expect(
			summarizeTurnChanges([edit("src/a.ts", 900, 1, 0, capped), edit("src/b.ts", 1_000, 1, 0)], 1_000)?.more,
		).toBe(false);
		expect(
			summarizeTurnChanges([edit("src/a.ts", 1_000, 1, 0, capped), edit("src/b.ts", 1_100, 1, 0)], 1_000)?.more,
		).toBe(true);
	});
});

describe("locating a message to open at", () => {
	const narrated = assistant([
		{ type: "text", text: "Checking the signer." },
		{ type: "toolCall", id: "call-sign", name: "bash", arguments: { command: "codesign -v" } },
	]);
	const transcript: AgentMessage[] = [
		{ role: "user", content: "why does notarize fail", timestamp: at, entryId: "u1" },
		{ ...narrated, entryId: "a1" },
		toolResult("call-sign"),
		{ ...assistant([{ type: "text", text: "It needs the hardened runtime." }]), entryId: "a2" },
	];

	it("locates folded tool narration in the disclosure that can reveal it", () => {
		const compact = buildHistoryRows(transcript, "compact");
		expect(locateEntryRow(compact, "u1")).toEqual({ index: 0, kind: "message" });
		expect(locateEntryRow(compact, "a1")).toEqual({ index: 1, kind: "process" });
		expect(locateEntryRow(compact, "a2")).toEqual({ index: 2, kind: "message" });

		const full = buildHistoryRows(transcript, "full");
		expect(locateEntryRow(full, "a1")?.kind).toBe("message");
	});

	it("reports a message the open branch does not contain", () => {
		expect(locateEntryRow(buildHistoryRows(transcript, "compact"), "elsewhere")).toBeNull();
	});
});

describe("ChatStream mount pinned tail restoration (#137)", () => {
	let root: Root | null = null;
	let container: HTMLElement | null = null;

	function seedHistory(count: number): AgentMessage[] {
		const list: AgentMessage[] = [];
		for (let i = 0; i < count; i++) {
			list.push({
				role: i % 2 === 0 ? "user" : "assistant",
				content: [{ type: "text", text: `Message ${i + 1}` }],
				timestamp: `2026-08-05T04:00:${String(i).padStart(2, "0")}.000Z`,
				entryId: `entry-${i + 1}`,
			});
		}
		return list;
	}

	async function mountStream(): Promise<HTMLElement> {
		container = domFixture.document.createElement("div") as unknown as HTMLElement;
		domFixture.document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ChatStream />
				</I18nProvider>,
			);
		});
		const scroller = container.querySelector<HTMLElement>(".omp-transcript-scroll");
		if (!scroller) throw new Error("transcript scroll container missing");
		return scroller;
	}

	afterEach(async () => {
		if (root) {
			await act(async () => {
				root?.unmount();
			});
			root = null;
		}
		container?.remove();
		container = null;
		useMessagesStore.getState().reset();
		useSessionStore.getState().reset();
		useTabsStore.getState().reset();
		useUiStore.setState({ transcriptDetail: "full", autoCollapseProcess: false });
	});

	it("synchronously scrolls to the tail before first paint on mount when pinned with existing messages", async () => {
		domFixture.configure(2400, 400);
		useUiStore.setState({ transcriptDetail: "full", autoCollapseProcess: false });
		useSessionStore.setState({ sessionId: "sess-mount-pinned", status: "ready", transcriptView: null });
		useMessagesStore.setState({ messages: seedHistory(16) });

		// requestAnimationFrame callbacks are intentionally queued and NOT flushed:
		// scrollTop must already be at the tail from useLayoutEffect before any rAF runs.
		const scroller = await mountStream();
		expect(scroller.scrollTop).toBe(2400);
		expect(domFixture.rafCallbacks.length).toBeGreaterThan(0);
	});

	it("synchronously restores the tail on remount when saved transcriptView is pinned", async () => {
		domFixture.configure(3200, 500);
		useUiStore.setState({ transcriptDetail: "full", autoCollapseProcess: false });
		useSessionStore.setState({
			sessionId: "sess-remount-pinned",
			status: "ready",
			transcriptView: {
				sessionId: "sess-remount-pinned",
				pinned: true,
				preCompactionOpen: false,
				processExpansion: new Map(),
				scrollOffset: 2700,
				anchorOffset: 0,
				measurements: [],
			},
		});
		useMessagesStore.setState({ messages: seedHistory(20) });

		const scroller = await mountStream();
		expect(scroller.scrollTop).toBe(3200);
	});

	it("preserves an unpinned restored view instead of jumping to the tail", async () => {
		domFixture.configure(3200, 500);
		const history = seedHistory(20);
		const rows = buildHistoryRows(history, "full");
		const keys = buildTranscriptRowKeys(rows);
		useUiStore.setState({ transcriptDetail: "full", autoCollapseProcess: false });
		useSessionStore.setState({
			sessionId: "sess-remount-unpinned",
			status: "ready",
			transcriptView: {
				sessionId: "sess-remount-unpinned",
				pinned: false,
				preCompactionOpen: false,
				processExpansion: new Map(),
				scrollOffset: 300,
				anchorKey: keys[4],
				anchorOffset: 20,
				measurements: [],
			},
		});
		useMessagesStore.setState({ messages: history });

		const scroller = await mountStream();
		// Must restore the unpinned anchor (row 4 * 72px estimate + 20px = 308), NOT jump to scrollHeight (3200).
		expect(scroller.scrollTop).toBeLessThan(1000);
		expect(scroller.scrollTop).toBeGreaterThan(0);
	});

	it("synchronously scrolls to the tail before paint when messages hydrate after an empty mount", async () => {
		domFixture.configure(2800, 400);
		useUiStore.setState({ transcriptDetail: "full", autoCollapseProcess: false });
		useSessionStore.setState({ sessionId: "sess-hydrate", status: "ready", transcriptView: null });
		useMessagesStore.setState({ messages: [] });

		const scroller = await mountStream();
		expect(scroller.scrollTop).toBe(0);

		await act(async () => {
			useMessagesStore.setState({ messages: seedHistory(18) });
		});
		// Even with rAF still queued and un-flushed, useLayoutEffect aligns scrollTop to scrollHeight.
		expect(scroller.scrollTop).toBe(2800);
	});

	it("re-pins when the reader scrolls back to the tail after unpinning via navigator jump", async () => {
		domFixture.configure(3200, 500);
		useUiStore.setState({ transcriptDetail: "full", autoCollapseProcess: false });
		useSessionStore.setState({ sessionId: "sess-repin", status: "ready", transcriptView: null });
		useMessagesStore.setState({ messages: seedHistory(20) });

		const scroller = await mountStream();
		const jumpLatestBtn = container?.querySelector('button[aria-label="Jump to latest"]');
		expect(jumpLatestBtn?.getAttribute("class")).toContain("opacity-0");

		// Jump to an earlier conversation turn via the navigator (calls revealRow, unpinning with userScrollIntentRef=false).
		const firstNavMarker = container?.querySelector(".omp-conversation-nav-marker") as HTMLButtonElement | null;
		expect(firstNavMarker).not.toBeNull();
		await act(async () => {
			firstNavMarker?.click();
		});
		expect(jumpLatestBtn?.getAttribute("class")).toContain("opacity-100");

		// Now wheel downward back to the live edge: must re-pin and hide "Jump to latest".
		const wheelKey = Object.keys(scroller).find(k => k.startsWith("__reactProps$"));
		const scrollerProps = wheelKey
			? (scroller as unknown as Record<string, Record<string, (e: unknown) => void>>)[wheelKey]
			: {};
		await act(async () => {
			scroller.scrollTop = 2690;
			scrollerProps.onWheel?.({ deltaY: 120 });
			scroller.scrollTop = 2700;
			scrollerProps.onScroll?.({});
		});
		expect(jumpLatestBtn?.getAttribute("class")).toContain("opacity-0");
	});

	it("keeps TranscriptLoading visible between sidecar ready and transcript hydration so empty landing never flashes (#139)", async () => {
		domFixture.configure(1200, 400);
		useTabsStore.setState({
			activeTabId: "tab-resumed",
			tabs: [
				{
					id: "tab-resumed",
					cwd: "/work",
					status: "ready",
					kind: "agent",
					sessionPath: "/sessions/resumed.jsonl",
					unreadDone: false,
				},
			],
		});
		useSessionStore.setState({ sessionId: "sess-resumed", status: "ready", transcriptView: null });
		useMessagesStore.getState().reset();

		await mountStream();
		// Sidecar is ready, but transcript has not hydrated yet: must keep loading state and NOT flash empty landing.
		expect(container?.querySelector(".omp-empty-canvas")).toBeNull();
		expect(container?.querySelector('[role="status"]')).not.toBeNull();

		// Committing hydrated messages transitions directly from loading to messages without showing empty landing.
		await act(async () => {
			useMessagesStore.getState().reconcileFetched(seedHistory(4));
		});
		expect(container?.querySelector(".omp-empty-canvas")).toBeNull();
		expect(useMessagesStore.getState().transcriptHydrated).toBe(true);
	});

	it("reveals the empty landing page once an empty session finishes hydrating and immediately for brand-new tabs (#139)", async () => {
		domFixture.configure(400, 400);
		useTabsStore.setState({
			activeTabId: "tab-empty-file",
			tabs: [
				{
					id: "tab-empty-file",
					cwd: "/work",
					status: "ready",
					kind: "agent",
					sessionPath: "/sessions/empty.jsonl",
					unreadDone: false,
				},
			],
		});
		useSessionStore.setState({ sessionId: "sess-empty", status: "ready", transcriptView: null });
		useMessagesStore.getState().reset();

		await mountStream();
		expect(container?.querySelector(".omp-empty-canvas")).toBeNull();

		// Even an empty transcript [] flips transcriptHydrated=true so empty landing reveals cleanly.
		await act(async () => {
			useMessagesStore.getState().reconcileFetched([]);
		});
		expect(useMessagesStore.getState().transcriptHydrated).toBe(true);
		expect(container?.querySelector(".omp-empty-canvas")).not.toBeNull();

		// A fresh tab without sessionPath/pendingSessionPath shows empty landing immediately even before hydration.
		await act(async () => {
			useMessagesStore.getState().reset();
			useTabsStore.setState({
				activeTabId: "tab-fresh",
				tabs: [
					{
						id: "tab-fresh",
						cwd: "/work",
						status: "starting",
						kind: "agent",
						unreadDone: false,
					},
				],
			});
			useSessionStore.setState({ sessionId: "", status: "starting", transcriptView: null });
		});
		expect(container?.querySelector(".omp-empty-canvas")).not.toBeNull();
	});

	it("keeps TranscriptLoading visible for asleep and restarting persisted tabs until hydrated (#139)", async () => {
		domFixture.configure(400, 400);
		useTabsStore.setState({
			activeTabId: "tab-sleep",
			tabs: [
				{
					id: "tab-sleep",
					cwd: "/work",
					status: "asleep",
					kind: "agent",
					sessionPath: "/s/a.jsonl",
					unreadDone: false,
				},
			],
		});
		useSessionStore.setState({ sessionId: "sess-sleep", status: "asleep", transcriptView: null });
		useMessagesStore.getState().reset();

		await mountStream();
		expect(container?.querySelector(".omp-empty-canvas")).toBeNull();
		expect(container?.querySelector('[role="status"]')).not.toBeNull();

		await act(async () => {
			useTabsStore.setState({
				activeTabId: "tab-sleep",
				tabs: [
					{
						id: "tab-sleep",
						cwd: "/work",
						status: "restarting",
						kind: "agent",
						sessionPath: "/s/a.jsonl",
						unreadDone: false,
					},
				],
			});
			useSessionStore.setState({ sessionId: "sess-sleep", status: "restarting", transcriptView: null });
		});
		expect(container?.querySelector(".omp-empty-canvas")).toBeNull();
		expect(container?.querySelector('[role="status"]')).not.toBeNull();
	});

	it("defers Conversation Search focusTarget while transcriptBackfilling is true and preserves unpinned scrollTop after backfill", async () => {
		domFixture.configure(1200, 400);
		useTabsStore.setState({
			activeTabId: "tab-bf",
			tabs: [
				{
					id: "tab-bf",
					cwd: "/work",
					status: "ready",
					kind: "agent",
					sessionPath: "/s/bf.jsonl",
					unreadDone: false,
				},
			],
		});
		useSessionStore.setState({
			sessionId: "sess-bf",
			sessionFile: "/s/bf.jsonl",
			status: "ready",
			transcriptView: null,
		});
		const olderMsg: AgentMessage = { role: "user", entryId: "older-hit", content: "search hit", timestamp: at };
		const tailMsg: AgentMessage = { role: "user", entryId: "tail-msg", content: "latest", timestamp: at };
		useMessagesStore.getState().reset();
		useMessagesStore.getState().reconcileFetched([tailMsg], { backfilling: true });
		useToastStore.setState({ toasts: [] });
		useTranscriptFocusStore.getState().focus("/s/bf.jsonl", "older-hit");

		try {
			await mountStream();
			// Must NOT falsely toast "not on branch" or settle the search jump while backfilling.
			expect(useTranscriptFocusStore.getState().target?.entryId).toBe("older-hit");
			expect(useToastStore.getState().toasts).toHaveLength(0);

			// Simulate user scrolling up (unpinned) while backfilling, then earlier pages prepend.
			const scroller = container?.querySelector(".omp-transcript-scroll") as unknown as HTMLElement;
			scroller.scrollTop = 250;
			await act(async () => {
				scroller.dispatchEvent(Object.assign(new Event("wheel", { bubbles: true }), { deltaY: -80 }));
			});

			// Clear focus target first to isolate unpinned scrollTop preservation on backfill completion.
			useTranscriptFocusStore.setState({ target: null });
			domFixture.configure(2800, 400);
			await act(async () => {
				useMessagesStore.getState().reconcileFetched([olderMsg, tailMsg]);
			});
			expect(scroller.scrollTop).toBe(250 + (2800 - 1200));

			// Now verify a deferred search jump settles cleanly once full history is present.
			useMessagesStore.getState().reconcileFetched([tailMsg], { backfilling: true });
			useTranscriptFocusStore.getState().focus("/s/bf.jsonl", "older-hit");
			await act(async () => {});
			expect(useTranscriptFocusStore.getState().target?.entryId).toBe("older-hit");

			await act(async () => {
				useMessagesStore.getState().reconcileFetched([olderMsg, tailMsg]);
			});
			expect(useTranscriptFocusStore.getState().target).toBeNull();
			expect(useToastStore.getState().toasts).toHaveLength(0);
		} finally {
			useTranscriptFocusStore.setState({ target: null });
			useToastStore.setState({ toasts: [] });
		}
	});

	it("renders a read-only offline transcript with notice banner when sidecar is in error and live messages are empty (UX-B02)", async () => {
		const readOffline = vi.fn(async (sessionPath: string) => ({
			ok: true,
			sessionPath,
			title: "Archived debugging session",
			cwd: "/deleted/project",
			messages: [
				{ id: "m1", role: "user" as const, text: "Why did the build fail?", timestamp: at },
				{
					id: "m2",
					role: "assistant" as const,
					text: "The workspace directory was renamed.",
					timestamp: at + 1000,
				},
			],
		}));
		const winOmp = (globalThis.window as unknown as { omp: Record<string, unknown> }).omp;
		const prevSessions = winOmp.sessions;
		winOmp.sessions = { readOffline };

		useTabsStore.setState({
			activeTabId: "tab-offline",
			tabs: [
				{
					id: "tab-offline",
					cwd: "/deleted/project",
					status: "error",
					errorCode: "missing_workspace",
					kind: "agent",
					sessionPath: "/s/deleted.jsonl",
					unreadDone: false,
				},
			],
		});
		useSessionStore.setState({
			sessionId: "",
			sessionFile: null,
			cwd: "/deleted/project",
			status: "error",
			errorCode: "missing_workspace",
			transcriptView: null,
		});
		useMessagesStore.getState().reset();

		try {
			await mountStream();
			await act(async () => {
				await Promise.resolve();
			});

			expect(readOffline).toHaveBeenCalledWith("/s/deleted.jsonl");
			expect(container?.querySelector("[data-offline-transcript]")).not.toBeNull();
			expect(container?.querySelector("[data-offline-transcript-notice]")?.textContent).toContain(
				"Read-only transcript — workspace is disconnected",
			);
			expect(container?.textContent).toContain("Why did the build fail?");
			expect(container?.textContent).toContain("The workspace directory was renamed.");
			expect(container?.querySelector(".omp-empty-canvas")).toBeNull();

			// Recovering the sidecar clears the offline banner cleanly.
			await act(async () => {
				useSessionStore.getState().setStatus("ready", "/recovered/project", null);
			});
			expect(container?.querySelector("[data-offline-transcript]")).toBeNull();
		} finally {
			winOmp.sessions = prevSessions;
		}
	});
});
