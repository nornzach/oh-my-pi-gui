import { beforeEach, describe, expect, it } from "vitest";
import type { AgentMessage, AgentSessionEvent } from "../../shared/rpc-types";
import { createMessagesStore, mergeFetchedTranscript, useMessagesStore } from "./messages";

const streamingMessage: AgentMessage = {
	role: "assistant",
	content: [],
	timestamp: 1,
};

function delta(text: string): AgentSessionEvent {
	return {
		type: "message_update",
		message: streamingMessage,
		assistantMessageEvent: {
			type: "text_delta",
			contentIndex: 0,
			delta: text,
			partial: streamingMessage,
		},
	};
}

function userMessage(entryId: string): AgentMessage {
	return { role: "user", content: entryId, timestamp: Number(entryId.length), entryId };
}

beforeEach(() => useMessagesStore.getState().reset());

describe("messages streaming snapshots", () => {
	it("preserves the next reply and follow-up regardless of event batch boundaries", () => {
		const previous: AgentMessage = { role: "assistant", content: "previous", timestamp: 0, entryId: "previous" };
		const followUp: AgentMessage = { role: "user", content: "next request", timestamp: 2 };
		const events: AgentSessionEvent[] = [
			{ type: "message_end", message: previous },
			{ type: "agent_end", messages: [previous], isTerminal: false },
			{ type: "message_start", message: followUp },
			{ type: "message_end", message: followUp },
			{ type: "message_start", message: streamingMessage },
			delta("new reply"),
		];
		for (let cuts = 0; cuts < 2 ** (events.length - 1); cuts++) {
			const store = createMessagesStore();
			let start = 0;
			for (let end = 1; end <= events.length; end++) {
				if (end < events.length && !(cuts & (1 << (end - 1)))) continue;
				store.getState().applyEvents(events.slice(start, end));
				start = end;
			}
			expect(store.getState()).toMatchObject({
				messages: [previous],
				liveMessages: [followUp],
				streamingMessage,
				streamingText: "new reply",
			});
		}
	});
	it("resumes the accumulated prefix after switching away and back", () => {
		useMessagesStore.getState().applyEvents([{ type: "message_start", message: streamingMessage }, delta("hel")]);
		const snapshot = useMessagesStore.getState().snapshot();

		useMessagesStore.getState().applyEvents([delta("discarded")]);
		useMessagesStore.getState().restoreSnapshot(snapshot);
		useMessagesStore.getState().applyEvents([delta("lo")]);

		expect(useMessagesStore.getState().streamingText).toBe("hello");
	});

	it("starts a new stream from an empty buffer even when the start and delta share a batch", () => {
		useMessagesStore.setState({ streamingText: "old stream" });

		useMessagesStore.getState().applyEvents([{ type: "message_start", message: streamingMessage }, delta("new")]);

		expect(useMessagesStore.getState().streamingText).toBe("new");
	});

	it("keeps the assistant stream when an atomic background message arrives", () => {
		const notice: AgentMessage = {
			role: "custom",
			customType: "background",
			content: "Background task completed",
			timestamp: 2,
		};
		useMessagesStore
			.getState()
			.applyEvents([
				{ type: "message_start", message: streamingMessage },
				delta("Before "),
				{ type: "message_start", message: notice },
				{ type: "message_end", message: notice },
				delta("after"),
			]);
		expect(useMessagesStore.getState()).toMatchObject({
			streamingMessage,
			streamingText: "Before after",
			liveMessages: [notice],
		});
	});

	it("clears partial assistant buffers without deleting an optimistic user prompt", () => {
		const optimistic: AgentMessage = { role: "user", content: "send now", timestamp: 2, optimistic: true };
		useMessagesStore.getState().appendLiveMessage(optimistic);
		useMessagesStore.setState({
			streamingMessage,
			streamingText: "partial",
			streamingThinking: "thinking",
		});

		useMessagesStore.getState().clearStreaming();

		expect(useMessagesStore.getState().liveMessages).toEqual([optimistic]);
		expect(useMessagesStore.getState().streamingMessage).toBeNull();
	});
});

describe("committed transcript ownership", () => {
	it("retires an image prompt when persistence replaces its base64 with a blob reference", () => {
		const delivered: AgentMessage = {
			role: "user",
			content: [
				{ type: "text", text: "look at this" },
				{ type: "image", data: "AQID", mimeType: "image/png" },
			],
			timestamp: 10,
		};
		const committed: AgentMessage = {
			...delivered,
			content: [
				{ type: "text", text: "look at this" },
				{
					type: "image",
					data: "blob:sha256:039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
					mimeType: "image/png",
				},
			],
			entryId: "user-entry",
		};
		useMessagesStore.getState().appendLiveMessage({
			...delivered,
			optimistic: true,
			optimisticAfterEntryId: null,
		});

		useMessagesStore.getState().applyEvents([{ type: "message_end", message: delivered }]);
		useMessagesStore.getState().applyEvents([{ type: "agent_end", messages: [committed], isTerminal: true }]);

		const state = useMessagesStore.getState();
		expect(state.messages).toEqual([committed]);
		expect(state.liveMessages).toEqual([]);
	});

	it("reconciles the matching image after transcript hydration without swallowing another image at the same timestamp", () => {
		const persisted: AgentMessage = {
			role: "user",
			content: [
				{ type: "text", text: "look at this" },
				{
					type: "image",
					data: "blob:sha256:039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
					mimeType: "image/png",
				},
			],
			timestamp: 10,
			entryId: "user-entry",
		};
		const delivered: AgentMessage = {
			role: "user",
			content: [
				{ type: "text", text: "look at this" },
				{ type: "image", data: "AQID", mimeType: "image/png" },
			],
			timestamp: 10,
		};
		const otherImage: AgentMessage = {
			...delivered,
			content: [
				{ type: "text", text: "look at this" },
				{ type: "image", data: "BAUG", mimeType: "image/png" },
			],
		};
		const store = createMessagesStore();
		store.getState().reconcileFetched([persisted]);

		store.getState().applyEvents([
			{ type: "message_end", message: delivered },
			{ type: "message_end", message: otherImage },
		]);

		expect(store.getState().messages).toEqual([persisted]);
		expect(store.getState().liveMessages).toEqual([otherImage]);
	});

	it("keeps the original prompt when steering and follow-up deliveries join the same run", () => {
		const original: AgentMessage = { role: "user", content: [{ type: "text", text: "original" }], timestamp: 10 };
		useMessagesStore.getState().appendLiveMessage({ ...original, optimistic: true, optimisticAfterEntryId: null });
		useMessagesStore.getState().applyEvents([
			{ type: "message_end", message: { ...original, content: "expanded original", timestamp: 11 } },
			{ type: "message_end", message: { role: "user", content: "correction", steering: true, timestamp: 12 } },
			{ type: "message_end", message: { role: "user", content: "follow-up", timestamp: 13 } },
		]);
		expect(useMessagesStore.getState().liveMessages.map(message => message.content)).toEqual([
			"expanded original",
			"correction",
			"follow-up",
		]);
	});

	it("reconciles delivered messages without dropping another delivery sharing its timestamp", () => {
		const first: AgentMessage = { role: "assistant", content: "saved reply", timestamp: 20 };
		const next: AgentMessage = { ...first, content: "next reply" };
		useMessagesStore.getState().applyEvents([
			{ type: "message_end", message: first },
			{ type: "message_end", message: next },
		]);
		useMessagesStore.getState().reconcileFetched([{ ...first, entryId: "saved" }]);
		expect(useMessagesStore.getState().messages).toEqual([{ ...first, entryId: "saved" }]);
		expect(useMessagesStore.getState().liveMessages).toEqual([next]);
	});
	it("keeps message_end deliveries temporary and commits the turn once by entry id", () => {
		const optimistic: AgentMessage = {
			role: "user",
			content: "question",
			timestamp: 10,
			optimistic: true,
			optimisticAfterEntryId: null,
		};
		const user: AgentMessage = { role: "user", content: "question", timestamp: 10 };
		const assistant: AgentMessage = { role: "assistant", content: "answer", timestamp: 11 };
		useMessagesStore.getState().appendLiveMessage(optimistic);

		useMessagesStore.getState().applyEvents([{ type: "message_end", message: user }]);
		useMessagesStore.getState().applyEvents([{ type: "message_end", message: assistant }]);
		expect(useMessagesStore.getState().messages).toEqual([]);
		expect(useMessagesStore.getState().liveMessages).toEqual([
			{ ...user, optimistic: true, optimisticDelivered: true, optimisticAfterEntryId: null },
			assistant,
		]);

		useMessagesStore.getState().applyEvents([
			{
				type: "agent_end",
				messages: [
					{ ...user, entryId: "user-entry" },
					{ ...assistant, entryId: "assistant-entry" },
				],
			},
		]);

		expect(useMessagesStore.getState().messages).toEqual([
			{ ...user, entryId: "user-entry" },
			{ ...assistant, entryId: "assistant-entry" },
		]);
		expect(useMessagesStore.getState().liveMessages).toEqual([]);
	});

	it("upserts repeated or maintenance-rewritten settlements by entry id", () => {
		const first = userMessage("entry-1");
		useMessagesStore.getState().applyEvents([{ type: "agent_end", messages: [first] }]);
		const rewritten = { ...first, content: "rewritten" };
		useMessagesStore.getState().applyEvents([{ type: "agent_end", messages: [rewritten] }]);

		expect(useMessagesStore.getState().messages).toEqual([rewritten]);
		expect(useMessagesStore.getState().totalMessages).toBe(1);
	});

	it("does not erase a live response without a persisted replacement", () => {
		const transient: AgentMessage = { role: "custom", customType: "notice", content: "temporary", timestamp: 1 };
		useMessagesStore.getState().applyEvents([{ type: "message_end", message: transient }]);
		useMessagesStore.getState().applyEvents([{ type: "agent_end", messages: [transient] }]);

		expect(useMessagesStore.getState().messages).toEqual([]);
		expect(useMessagesStore.getState().liveMessages).toEqual([transient]);
	});
});

describe("transcript hydration", () => {
	it("preserves a committed tail that arrived while the snapshot was in flight", () => {
		const a = userMessage("a");
		const before = [a];
		const b = userMessage("b");
		const current = [a, b];

		useMessagesStore.getState().reconcileFetched(mergeFetchedTranscript([a], before, current));
		expect(useMessagesStore.getState().messages).toEqual([a, b]);
	});

	it("preserves the tail when an existing committed row was replaced by the same entry id", () => {
		const a = userMessage("a");
		const b = userMessage("b");
		const refreshedA = { ...a, content: "refreshed" };
		const fetchedA = { ...a, content: "fetched" };

		expect(mergeFetchedTranscript([fetchedA], [a], [refreshedA, b])).toEqual([fetchedA, b]);
	});

	it("clears delivered live rows after idle hydration but preserves local echo", () => {
		const optimistic: AgentMessage = { role: "user", content: "pending", timestamp: 1, optimistic: true };
		const delivered: AgentMessage = { role: "assistant", content: "stale", timestamp: 2 };
		useMessagesStore.setState({ liveMessages: [optimistic, delivered] });

		useMessagesStore.getState().clearDeliveredLiveMessages();

		expect(useMessagesStore.getState().liveMessages).toEqual([optimistic]);
	});

	it("retires the live user echo when streaming hydration persists that turn", () => {
		const previous = userMessage("previous-entry");
		const optimistic: AgentMessage = {
			role: "user",
			content: "new question",
			timestamp: 2,
			optimistic: true,
			optimisticAfterEntryId: previous.entryId ?? null,
		};
		const delivered: AgentMessage = { role: "user", content: "new question", timestamp: 3 };
		const persisted = { ...delivered, entryId: "current-entry" };
		useMessagesStore.setState({ messages: [previous], totalMessages: 1 });
		useMessagesStore.getState().appendLiveMessage(optimistic);
		useMessagesStore.getState().applyEvents([{ type: "message_end", message: delivered }]);

		useMessagesStore.getState().reconcileFetched([previous, persisted]);

		expect(useMessagesStore.getState().messages).toEqual([previous, persisted]);
		expect(useMessagesStore.getState().liveMessages).toEqual([]);
	});

	it("shows a turn once when its transcript fetch overtakes the message_end events", () => {
		const user: AgentMessage = { role: "user", content: "question", timestamp: 2 };
		const reply: AgentMessage = { role: "assistant", content: "answer", timestamp: 3 };
		const committed = [
			{ ...user, entryId: "user-entry" },
			{ ...reply, entryId: "reply-entry" },
		];
		useMessagesStore
			.getState()
			.appendLiveMessage({ ...user, timestamp: 1, optimistic: true, optimisticAfterEntryId: null });

		useMessagesStore.getState().reconcileFetched(committed);
		useMessagesStore.getState().applyEvents([
			{ type: "message_end", message: user },
			{ type: "message_start", message: reply },
			{ type: "message_end", message: reply },
		]);

		const state = useMessagesStore.getState();
		expect([...state.messages, ...state.liveMessages]).toEqual(committed);
		expect(state.streamingMessage).toBeNull();
	});

	describe("a transcript read while the reply's tools run", () => {
		const signedThinking = {
			type: "thinking" as const,
			thinking: "Check the hosts.",
			thinkingSignature: "reasoning_content",
		};
		const reply: AgentMessage = {
			role: "assistant",
			content: [
				signedThinking,
				{ type: "text", text: "Testing access:" },
				{ type: "toolCall", id: "call_one", name: "bash", arguments: { command: "ssh a true" } },
			],
			timestamp: 3,
		};
		const user: AgentMessage = { role: "user", content: "survey", timestamp: 2, entryId: "user-entry" };
		// The agent's transcript drops the running call and the thinking signature.
		const stripped: AgentMessage = {
			...reply,
			content: [
				{ type: "thinking", thinking: "Check the hosts." },
				{ type: "text", text: "Testing access:" },
			],
			strippedToolCalls: 1,
			entryId: "reply-entry",
		};
		const shown = () => {
			const state = useMessagesStore.getState();
			return [...state.messages, ...state.liveMessages];
		};

		it("shows the reply once, with its tool call, when the read lands after message_end", () => {
			useMessagesStore.setState({ messages: [user], totalMessages: 1 });
			useMessagesStore.getState().applyEvents([
				{ type: "message_start", message: reply },
				{ type: "message_end", message: reply },
			]);

			useMessagesStore.getState().reconcileFetched([user, stripped]);

			expect(shown()).toEqual([user, { ...reply, entryId: "reply-entry" }]);
		});

		it("shows the reply once, with its tool call, when the read overtakes message_end", () => {
			useMessagesStore.getState().reconcileFetched([user, stripped]);
			useMessagesStore.getState().applyEvents([
				{ type: "message_start", message: reply },
				{ type: "message_end", message: reply },
			]);

			expect(shown()).toEqual([user, { ...reply, entryId: "reply-entry" }]);
		});

		it("keeps a different reply that shares the timestamp as its own row", () => {
			const other: AgentMessage = { ...reply, content: [{ type: "text", text: "Another answer" }] };
			useMessagesStore.setState({ messages: [user], totalMessages: 1 });
			useMessagesStore.getState().applyEvents([{ type: "message_end", message: other }]);

			useMessagesStore.getState().reconcileFetched([user, stripped]);

			expect(shown()).toEqual([user, stripped, other]);
		});
	});

	it("retires the local echo when the transcript already committed its expanded prompt", () => {
		const delivered: AgentMessage = { role: "user", content: "expanded question", timestamp: 2 };
		const committed = { ...delivered, entryId: "user-entry" };
		useMessagesStore.getState().appendLiveMessage({
			role: "user",
			content: "question",
			timestamp: 1,
			optimistic: true,
			optimisticAfterEntryId: null,
		});

		useMessagesStore.getState().reconcileFetched([committed]);
		useMessagesStore.getState().applyEvents([{ type: "message_end", message: delivered }]);

		const state = useMessagesStore.getState();
		expect([...state.messages, ...state.liveMessages]).toEqual([committed]);
	});

	it("replaces a different persisted branch instead of guessing by content or timestamp", () => {
		const a = userMessage("a");
		useMessagesStore.setState({ messages: [a], totalMessages: 1 });
		const next = userMessage("other");
		useMessagesStore.getState().reconcileFetched([next]);
		expect(useMessagesStore.getState().messages).toEqual([next]);
	});
});

describe("local-only builtin output survives hydration (#75)", () => {
	function commandRow(text: string, anchor: string | null): AgentMessage {
		return {
			role: "custom",
			customType: "command",
			content: [{ type: "text", text }],
			timestamp: 9,
			localOnly: true,
			localAfterEntryId: anchor,
		};
	}

	it("keeps output appended before the transcript request began", () => {
		const a = userMessage("a");
		const output = commandRow("mcp servers", "a");
		const current = [a, output];

		useMessagesStore.getState().reconcileFetched(mergeFetchedTranscript([a], current, current));

		expect(useMessagesStore.getState().messages).toEqual([a, output]);
	});

	it("keeps output appended while the transcript request was in flight", () => {
		const a = userMessage("a");
		const output = commandRow("mcp servers", "a");

		expect(mergeFetchedTranscript([a], [a], [a, output])).toEqual([a, output]);
	});

	it("keeps several outputs in creation order around later committed rows", () => {
		const a = userMessage("a");
		const b = userMessage("b");
		const first = commandRow("first", "a");
		const second = commandRow("second", "b");
		const current = [a, first, b, second];

		expect(mergeFetchedTranscript([a, b], current, current)).toEqual([a, first, b, second]);
	});

	it("keeps outputs sharing one anchor in creation order", () => {
		const a = userMessage("a");
		const first = commandRow("first", "a");
		const second = commandRow("second", "a");
		const current = [a, first, second];

		expect(mergeFetchedTranscript([a], current, current)).toEqual([a, first, second]);
	});

	it("re-anchors output at the end when a rewrite dropped its anchor", () => {
		const a = userMessage("a");
		const output = commandRow("orphan", "a");
		const rewritten = userMessage("c");

		expect(mergeFetchedTranscript([rewritten], [a, output], [a, output])).toEqual([rewritten, output]);
	});

	it("still drops delivered rows that the fetch will own", () => {
		const a = userMessage("a");
		const delivered: AgentMessage = { role: "assistant", content: "stale", timestamp: 2 };

		expect(mergeFetchedTranscript([a], [a], [a, delivered])).toEqual([a]);
	});
});

describe("skill:// optimistic reconciliation (#131)", () => {
	it("retires the optimistic user row when canonical skill-prompt arrives and does not duplicate the next message", () => {
		const store = useMessagesStore.getState();
		const prior: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ready" }],
			entryId: "e0",
			timestamp: 1,
		};
		store.loadPage({ messages: [prior], totalMessages: 1, nextCursor: undefined });

		// Turn 1: user submits a skill:// prompt — composer appends an optimistic user row.
		store.appendLiveMessage({
			role: "user",
			content: [{ type: "text", text: "skill://review check auth module" }],
			timestamp: 2,
			optimistic: true,
			optimisticAfterEntryId: "e0",
		});

		const skillPrompt: AgentMessage = {
			role: "custom",
			customType: "skill-prompt",
			attribution: "user",
			content:
				'[IMPORTANT: User invoked the "review" skill]\n\n# Review skill\n\n---\n\n[Skill directory: /skills/review]\n\nUser: check auth module',
			details: {
				name: "review",
				path: "/skills/review/SKILL.md",
				args: "check auth module",
				prompt: "skill://review check auth module",
				lineCount: 40,
			},
			timestamp: 3,
		};
		const reply1: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Looks good." }],
			timestamp: 4,
		};

		store.applyEvents([
			{ type: "message_end", message: skillPrompt },
			{ type: "message_end", message: reply1 },
			{
				type: "agent_end",
				messages: [
					{ ...skillPrompt, entryId: "e1" },
					{ ...reply1, entryId: "e2" },
				],
			},
		]);

		expect(useMessagesStore.getState().liveMessages).toEqual([]);
		expect(useMessagesStore.getState().messages.map(m => m.entryId)).toEqual(["e0", "e1", "e2"]);

		// Turn 2: plain user message must appear exactly once, never duplicated.
		store.appendLiveMessage({
			role: "user",
			content: [{ type: "text", text: "now check tests" }],
			timestamp: 5,
			optimistic: true,
			optimisticAfterEntryId: "e2",
		});
		const user2: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "now check tests" }],
			timestamp: 6,
		};
		store.applyEvents([{ type: "message_end", message: user2 }]);

		const live = useMessagesStore.getState().liveMessages;
		expect(live).toHaveLength(1);
		expect(live[0]?.role).toBe("user");
		expect(live[0]?.optimisticDelivered).toBe(true);
	});

	it("cleans up a skill:// optimistic echo on reconcileFetched even when message_end was skipped", () => {
		const store = useMessagesStore.getState();
		const prior: AgentMessage = { role: "user", content: "hi", entryId: "e0", timestamp: 1 };
		store.loadPage({ messages: [prior], totalMessages: 1, nextCursor: undefined });
		store.appendLiveMessage({
			role: "user",
			content: [{ type: "text", text: "please run skill://audit on src" }],
			timestamp: 2,
			optimistic: true,
			optimisticAfterEntryId: "e0",
		});

		const committedSkill: AgentMessage = {
			role: "custom",
			customType: "skill-prompt",
			attribution: "user",
			content: "expanded skill body",
			details: {
				name: "audit",
				path: "/skills/audit/SKILL.md",
				args: "please run on src",
				lineCount: 120,
			},
			entryId: "e1",
			timestamp: 3,
		};

		store.reconcileFetched([prior, committedSkill]);

		expect(useMessagesStore.getState().liveMessages).toEqual([]);
	});

	it("never lets a plain user message overwrite an unrelated /skill: optimistic echo, while still retiring rewritten skill:// prompts", () => {
		const store = useMessagesStore.getState();
		store.loadPage({ messages: [], totalMessages: 0, nextCursor: undefined });
		store.appendLiveMessage({
			role: "user",
			content: [{ type: "text", text: "check /skill:acme/review foo" }],
			timestamp: 1,
			optimistic: true,
			optimisticAfterEntryId: null,
		});
		store.appendLiveMessage({
			role: "user",
			content: [{ type: "text", text: "plain question" }],
			timestamp: 2,
			optimistic: true,
			optimisticAfterEntryId: null,
		});

		store.applyEvents([
			{
				type: "message_end",
				message: { role: "user", content: [{ type: "text", text: "plain question" }], timestamp: 3 },
			},
		]);

		const live = useMessagesStore.getState().liveMessages;
		expect(live).toHaveLength(2);
		expect(live[0]?.optimisticDelivered).toBeUndefined();
		expect(live[1]?.optimisticDelivered).toBe(true);

		// A plain skill:// mention rewritten by the backend (e.g. expanded model tag) still retires its own optimistic row.
		store.loadPage({ messages: [], totalMessages: 0, nextCursor: undefined });
		store.appendLiveMessage({
			role: "user",
			content: [{ type: "text", text: "use skill://review ^sonnet" }],
			timestamp: 10,
			optimistic: true,
			optimisticAfterEntryId: null,
		});
		store.applyEvents([
			{
				type: "message_end",
				message: {
					role: "user",
					content: [{ type: "text", text: 'use skill://review <model id="sonnet"/>' }],
					timestamp: 11,
				},
			},
		]);
		expect(useMessagesStore.getState().liveMessages).toHaveLength(1);
		expect(useMessagesStore.getState().liveMessages[0]?.optimisticDelivered).toBe(true);
	});

	it("retires secret-masked /skill: optimistic echoes and ignores steering skill-prompts", () => {
		const store = useMessagesStore.getState();
		const prior: AgentMessage = { role: "user", content: "hi", entryId: "e0", timestamp: 1 };
		store.loadPage({ messages: [prior], totalMessages: 1, nextCursor: undefined });
		store.appendLiveMessage({
			role: "user",
			content: [{ type: "text", text: "deploy /skill:acme/release with sk-live-secret-999" }],
			timestamp: 2,
			optimistic: true,
			optimisticAfterEntryId: "e0",
		});

		const maskedSkill: AgentMessage = {
			role: "custom",
			customType: "skill-prompt",
			attribution: "user",
			content: "expanded",
			details: {
				name: "acme/release",
				path: "/skills/release/SKILL.md",
				args: "deploy with [redacted]",
				richText: ["deploy ", { type: "skill", name: "acme/release" }, " with ", { type: "secret", id: "s1" }],
				lineCount: 10,
			},
			entryId: "e1",
			timestamp: 3,
		};
		store.reconcileFetched([prior, maskedSkill]);
		expect(useMessagesStore.getState().liveMessages).toEqual([]);

		// Steering skill-prompt must NOT retire an unrelated undelivered optimistic echo.
		store.appendLiveMessage({
			role: "user",
			content: [{ type: "text", text: "/skill:review check auth" }],
			timestamp: 4,
			optimistic: true,
			optimisticAfterEntryId: "e1",
		});
		const steeringSkill: AgentMessage = {
			role: "custom",
			customType: "skill-prompt",
			attribution: "user",
			content: "expanded",
			details: {
				name: "review",
				path: "/skills/review/SKILL.md",
				args: "check auth",
				prompt: "/skill:review check auth",
				steering: true,
				lineCount: 10,
			},
			entryId: "e2",
			timestamp: 5,
		};
		store.reconcileFetched([prior, maskedSkill, steeringSkill]);
		expect(useMessagesStore.getState().liveMessages).toHaveLength(1);
	});

	it("preserves and resets needsTranscriptSync across snapshot and restoreSnapshot", () => {
		const cleanSnap = useMessagesStore.getState().snapshot();
		expect(cleanSnap.needsTranscriptSync).toBe(false);

		useMessagesStore.setState({ needsTranscriptSync: true });
		const dirtySnap = useMessagesStore.getState().snapshot();
		expect(dirtySnap.needsTranscriptSync).toBe(true);

		useMessagesStore.getState().restoreSnapshot(cleanSnap);
		expect(useMessagesStore.getState().needsTranscriptSync).toBe(false);

		useMessagesStore.getState().restoreSnapshot(dirtySnap);
		expect(useMessagesStore.getState().needsTranscriptSync).toBe(true);
	});

	it("tracks transcriptHydrated across markTranscriptHydrated, empty reconcileFetched, snapshot, and reset", () => {
		const store = createMessagesStore();
		expect(store.getState().transcriptHydrated).toBe(false);

		store.getState().markTranscriptHydrated();
		expect(store.getState().transcriptHydrated).toBe(true);
		const hydratedSnap = store.getState().snapshot();
		expect(hydratedSnap.transcriptHydrated).toBe(true);

		store.getState().reset();
		expect(store.getState().transcriptHydrated).toBe(false);

		// Empty fetched transcript still marks hydration complete.
		store.getState().reconcileFetched([]);
		expect(store.getState().transcriptHydrated).toBe(true);

		store.getState().reset();
		store.getState().restoreSnapshot(hydratedSnap);
		expect(store.getState().transcriptHydrated).toBe(true);
	});

	it("tracks transcriptBackfilling and reverts transcriptHydrated cleanly", () => {
		const store = createMessagesStore();
		const tailMsg: AgentMessage = { role: "user", entryId: "e2", content: "tail", timestamp: 2 };
		const oldMsg: AgentMessage = { role: "user", entryId: "e1", content: "old", timestamp: 1 };

		expect(store.getState().transcriptBackfilling).toBe(false);
		store.getState().reconcileFetched([tailMsg], { backfilling: true });
		expect(store.getState().transcriptBackfilling).toBe(true);
		expect(store.getState().transcriptHydrated).toBe(true);

		// Failure after partial tail reverts both flags so partial data is never sealed.
		store.getState().setTranscriptHydrated(false);
		store.getState().setTranscriptBackfilling(false);
		expect(store.getState().transcriptHydrated).toBe(false);
		expect(store.getState().transcriptBackfilling).toBe(false);

		// Full hydration commit clears transcriptBackfilling atomically.
		store.getState().setTranscriptBackfilling(true);
		store.getState().reconcileFetched([oldMsg, tailMsg]);
		expect(store.getState().transcriptBackfilling).toBe(false);
		expect(store.getState().transcriptHydrated).toBe(true);

		store.getState().setTranscriptBackfilling(true);
		store.getState().reset();
		expect(store.getState().transcriptBackfilling).toBe(false);
	});
});
