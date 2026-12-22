import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { parseMessageLine } from "../../main/conversation-index";
import type { AgentMessage, ThinkingContent } from "../../shared/rpc-types";
import { buildHistoryRows } from "../components/chat/chat-stream-utils";
import { MessageBubble } from "../components/chat/MessageBubble";
import { ThinkingBlock } from "../components/chat/ThinkingBlock";
import { findTranscriptMatches } from "../components/chat/transcript-find";
import { useMessagesStore } from "../stores/messages";
import { useSettingsStore } from "../stores/settings";
import { useToolsStore } from "../stores/tools";
import { buildPrintableHtml } from "./export-session";
import { I18nProvider } from "./i18n";
import { messageText, presentNarrationAsAnswer } from "./messages";
import { formatTranscriptMarkdown } from "./transcript-copy";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const at = "2026-12-22T04:00:00.000Z";
let root: Root | null = null;

async function renderHtml(element: ReactElement): Promise<string> {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<I18nProvider>{element}</I18nProvider>);
	});
	return container.innerHTML;
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	document.body.innerHTML = "";
	useSettingsStore.getState().reset();
	useMessagesStore.getState().reset();
	useToolsStore.getState().reset();
});

describe("Anthropic narration thinking blocks (#124)", () => {
	it("renders narration blocks as assistant markdown instead of ThinkingBlock, even when hideThinkingBlock is true", async () => {
		useSettingsStore.setState({ hideThinkingBlock: true });
		const narrationBlock: ThinkingContent = {
			type: "thinking",
			thinking: "Checking the router implementation before editing.",
			narration: true,
		};
		const reasoningBlock: ThinkingContent = {
			type: "thinking",
			thinking: "Internal private chain of thought.",
		};
		const message: AgentMessage = {
			role: "assistant",
			content: [
				reasoningBlock,
				narrationBlock,
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/router.ts" } },
			],
			timestamp: at,
		};
		useToolsStore.getState().hydrateMessages([message]);

		const html = await renderHtml(<MessageBubble message={message} />);

		expect(html).toContain("Checking the router implementation before editing.");
		expect(html).toContain("markdown-body");
		expect(html).not.toContain("Internal private chain of thought.");
		expect(html).not.toContain("omp-thinking-block");
		// Raw persisted block keeps its type and narration flag intact for replay.
		expect(narrationBlock.type).toBe("thinking");
		expect(narrationBlock.narration).toBe(true);
	});

	it("renders both real reasoning and narration separately when hideThinkingBlock is false", async () => {
		useSettingsStore.setState({ hideThinkingBlock: false });
		const message: AgentMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Private reasoning step." },
				{ type: "thinking", thinking: "Public progress update.", narration: true },
			],
			timestamp: at,
		};

		const html = await renderHtml(<MessageBubble message={message} />);

		expect(html).toContain("omp-thinking-block");
		expect(html).toContain("Public progress update.");
		expect(html).toContain("markdown-body");
	});

	it("keeps narration outside compact thinking splits, excludes it from thinking step counts, and lifts reactions", () => {
		const messages: AgentMessage[] = [
			{ role: "user", content: [{ type: "text", text: "Check the build." }], timestamp: at },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Private thought." },
					{ type: "thinking", thinking: "👍\nRunning the build check now.", narration: true },
				],
				timestamp: at,
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Inspecting package.json.", narration: true },
					{ type: "toolCall", id: "call-read", name: "read", arguments: { path: "package.json" } },
				],
				timestamp: at,
			},
		];

		const rows = buildHistoryRows(messages, "compact");
		expect(rows.map(row => row.kind)).toEqual(["message", "process", "message", "process"]);

		const userRow = rows[0];
		const thinkingProcess = rows[1];
		const answerRow = rows[2];
		const toolProcess = rows[3];
		if (
			userRow?.kind !== "message" ||
			thinkingProcess?.kind !== "process" ||
			answerRow?.kind !== "message" ||
			toolProcess?.kind !== "process"
		) {
			throw new Error("Expected message/process rows");
		}

		expect(userRow.reaction).toBe("👍");
		expect(thinkingProcess.stepCount).toBe(1);
		expect(thinkingProcess.messages[0]?.content).toEqual([{ type: "thinking", thinking: "Private thought." }]);
		expect(answerRow.message.content).toEqual([
			{ type: "thinking", thinking: "Running the build check now.", narration: true },
		]);
		expect(toolProcess.stepCount).toBe(1);
	});

	it("promotes streaming narration (delta mode), separates multiple thinking blocks, ignores punctuation/duplicates, and never leaks prior reasoning", () => {
		const store = useMessagesStore.getState();
		const msg: AgentMessage = { role: "assistant", content: [], timestamp: 100 };

		store.applyEvents([
			{ type: "message_start", message: msg },
			{ type: "message_update", message: msg, assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Real reasoning 1." },
			},
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: {
					type: "thinking_end",
					contentIndex: 0,
					block: { type: "thinking", duration: 250 },
				},
			},
			// Empty/atomic narration without start/delta must NOT wipe or leak block 0's private reasoning.
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: {
					type: "thinking_end",
					contentIndex: 1,
					content: "",
					block: { type: "thinking", narration: true },
				},
			},
			// Punctuation-only narration must not promote into streamingText.
			{ type: "message_update", message: msg, assistantMessageEvent: { type: "thinking_start", contentIndex: 2 } },
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 2, delta: "." },
			},
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: {
					type: "thinking_end",
					contentIndex: 2,
					content: ".",
					block: { type: "thinking", narration: true },
				},
			},
			// Real narration block + duplicate thinking_end (must not duplicate).
			{ type: "message_update", message: msg, assistantMessageEvent: { type: "thinking_start", contentIndex: 3 } },
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 3, delta: "Scanning source files now." },
			},
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: {
					type: "thinking_end",
					contentIndex: 3,
					content: "Scanning source files now.",
					block: { type: "thinking", narration: true },
				},
			},
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: {
					type: "thinking_end",
					contentIndex: 3,
					content: "Scanning source files now.",
					block: { type: "thinking", narration: true },
				},
			},
			// Subsequent real reasoning block gets a clean paragraph separator from block 0.
			{ type: "message_update", message: msg, assistantMessageEvent: { type: "thinking_start", contentIndex: 4 } },
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 4, delta: "Real reasoning 2." },
			},
		]);

		let state = useMessagesStore.getState();
		expect(state.streamingThinking).toBe("Real reasoning 1.\n\nReal reasoning 2.");
		expect(state.streamingThinkingActive).toBe(true);
		expect(state.streamingThinkingDurationMs).toBe(250);
		expect(state.streamingText).toBe("Scanning source files now.");

		// Subsequent text_delta ends active thinking and starts a new paragraph after promoted narration.
		store.applyEvents([
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: { type: "text_delta", contentIndex: 5, delta: "Found 2 files." },
			},
		]);
		state = useMessagesStore.getState();
		expect(state.streamingThinkingActive).toBe(false);
		expect(state.streamingText).toBe("Scanning source files now.\n\nFound 2 files.");
	});

	it("keeps ThinkingBlock live (and pulsing when hidden) when reasoning resumes after a promoted narration block", async () => {
		useSettingsStore.setState({ hideThinkingBlock: true });
		const store = useMessagesStore.getState();
		const msg: AgentMessage = { role: "assistant", content: [], timestamp: 200 };

		store.applyEvents([
			{ type: "message_start", message: msg },
			{ type: "message_update", message: msg, assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Checking files." },
			},
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: {
					type: "thinking_end",
					contentIndex: 0,
					content: "Checking files.",
					block: { type: "thinking", narration: true },
				},
			},
			{ type: "message_update", message: msg, assistantMessageEvent: { type: "thinking_start", contentIndex: 1 } },
			{
				type: "message_update",
				message: msg,
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta: "Analyzing edge cases..." },
			},
		]);

		const html = await renderHtml(<ThinkingBlock live />);
		expect(html).toContain("omp-thinking-block--pulse");
	});

	it("treats narration as assistant text in messageText, presentNarrationAsAnswer, find, copy, export, and conversation index", () => {
		const message: AgentMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Hidden reasoning." },
				{ type: "thinking", thinking: "Opening config.json.", narration: true },
			],
			timestamp: at,
		};

		expect(messageText(message)).toBe("Opening config.json.");
		const projected = presentNarrationAsAnswer(message);
		expect(projected.content).toEqual([
			{ type: "thinking", thinking: "Hidden reasoning." },
			{ type: "text", text: "Opening config.json." },
		]);
		expect((message.content as ThinkingContent[])[1]?.type).toBe("thinking");
		expect((message.content as ThinkingContent[])[1]?.narration).toBe(true);

		const rows = buildHistoryRows([message], "full");
		expect(findTranscriptMatches(rows, "Opening config.json")).toHaveLength(1);
		expect(findTranscriptMatches(rows, "Hidden reasoning")).toHaveLength(0);

		const markdown = formatTranscriptMarkdown([message]);
		expect(markdown).toContain("> **Thinking**\n>\n> Hidden reasoning.");
		expect(markdown).toContain("\nOpening config.json.");
		expect(markdown).not.toContain("> Opening config.json.");

		const printable = buildPrintableHtml("Export", [message], { includeThinking: false });
		expect(printable).toContain("Opening config.json.");
		expect(printable).not.toContain("Hidden reasoning.");

		// Conversation search index picks up narration blocks and skips private reasoning.
		const indexed = parseMessageLine(
			JSON.stringify({
				type: "message",
				id: "entry-1",
				timestamp: at,
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Private thought." },
						{ type: "thinking", thinking: "Opening config.json.", narration: true },
					],
				},
			}),
		);
		expect(indexed?.body).toBe("Opening config.json.");
	});
});
