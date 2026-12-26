import { describe, expect, it } from "vitest";
import { createSessionRpcClient } from "./rpc-client";
import type { RpcResponse } from "./rpc-types";

it("clears the credential on this device without requesting provider-wide revocation", async () => {
	const rpc = createSessionRpcClient(async command => {
		expect(command).toMatchObject({ type: "logout", providerId: "test", credentialId: 7, action: "sign-out-local" });
		return { type: "response", command: command.type, success: true };
	});
	await rpc.logout("test", 7);
});

describe("model RPC timeouts", () => {
	it("gives model switches enough time for provider/session reconfiguration", async () => {
		const calls: Array<{ type: string; timeoutMs: number | undefined }> = [];
		const response: RpcResponse = { type: "response", command: "set_model", success: true };
		const rpc = createSessionRpcClient(async (command, timeoutMs) => {
			calls.push({ type: command.type, timeoutMs });
			return response;
		});

		await rpc.setModel("openai", "gpt-test");
		await rpc.cycleModel();

		expect(calls).toEqual([
			{ type: "set_model", timeoutMs: 30_000 },
			{ type: "cycle_model", timeoutMs: 30_000 },
		]);
	});

	it("reassembles paged transcripts without requesting the oversized snapshot", async () => {
		const messages = [
			{ role: "user" as const, content: "first", timestamp: 1 },
			{ role: "assistant" as const, content: [{ type: "text" as const, text: "second" }], timestamp: 2 },
		];
		const calls: string[] = [];
		const rpc = createSessionRpcClient(async command => {
			calls.push(command.type);
			if (command.type !== "get_transcript_page")
				return { type: "response", command: command.type, success: false, error: "unexpected command" };
			return {
				type: "response",
				command: "get_transcript_page",
				success: true,
				data:
					command.cursor === undefined
						? { messages: [messages[0]], totalMessages: messages.length, nextCursor: "next" }
						: { messages: [messages[1]], totalMessages: messages.length },
			};
		});

		expect(await rpc.getTranscript()).toEqual({
			type: "response",
			command: "get_transcript",
			success: true,
			data: { messages },
		});
		expect(calls).toEqual(["get_transcript_page", "get_transcript_page"]);
	});

	it("returns an incremental delta response when afterEntryId matches on the server", async () => {
		const delta = {
			role: "assistant" as const,
			entryId: "e3",
			content: [{ type: "text" as const, text: "new" }],
			timestamp: 3,
		};
		const commands: Array<{ type: string; afterEntryId?: string; cursor?: string }> = [];
		const rpc = createSessionRpcClient(async command => {
			if (command.type === "get_transcript_page") {
				commands.push({ type: command.type, afterEntryId: command.afterEntryId, cursor: command.cursor });
				return {
					type: "response",
					command: "get_transcript_page",
					success: true,
					data: { messages: [delta], totalMessages: 3, incremental: true, anchorFound: true },
				};
			}
			return { type: "response", command: command.type, success: false, error: "unexpected" };
		});

		expect(await rpc.getTranscript({ afterEntryId: "e2" })).toEqual({
			type: "response",
			command: "get_transcript",
			success: true,
			data: { messages: [delta], incremental: true, anchorEntryId: "e2" },
		});
		expect(commands).toEqual([{ type: "get_transcript_page", afterEntryId: "e2", cursor: undefined }]);
	});

	it("resumes an incremental delta fetch after stale_cursor before falling back", async () => {
		const m3 = { role: "user" as const, entryId: "e3", content: "three", timestamp: 3 };
		const m4 = {
			role: "assistant" as const,
			entryId: "e4",
			content: [{ type: "text" as const, text: "four" }],
			timestamp: 4,
		};
		let step = 0;
		const rpc = createSessionRpcClient(async command => {
			if (command.type !== "get_transcript_page") {
				return { type: "response", command: command.type, success: false, error: "unexpected" };
			}
			step += 1;
			if (step === 1) {
				expect(command.afterEntryId).toBe("e2");
				return {
					type: "response",
					command: "get_transcript_page",
					success: true,
					data: { messages: [m3], totalMessages: 4, nextCursor: "c1", incremental: true, anchorFound: true },
				};
			}
			if (step === 2) {
				expect(command.cursor).toBe("c1");
				return {
					type: "response",
					command: "get_transcript_page",
					success: false,
					code: "stale_cursor",
					error: "Session snapshot changed",
				};
			}
			expect(command.afterEntryId).toBe("e3");
			return {
				type: "response",
				command: "get_transcript_page",
				success: true,
				data: { messages: [m4], totalMessages: 4, incremental: true, anchorFound: true },
			};
		});

		expect(await rpc.getTranscript({ afterEntryId: "e2" })).toEqual({
			type: "response",
			command: "get_transcript",
			success: true,
			data: { messages: [m3, m4], incremental: true, anchorEntryId: "e2" },
		});
	});

	it("falls back to full paged reassembly when the server reports anchorFound=false", async () => {
		const m1 = { role: "user" as const, entryId: "b1", content: "branch", timestamp: 1 };
		const rpc = createSessionRpcClient(async command => {
			if (command.type !== "get_transcript_page") {
				return { type: "response", command: command.type, success: false, error: "unexpected" };
			}
			return {
				type: "response",
				command: "get_transcript_page",
				success: true,
				data: { messages: [m1], totalMessages: 1, incremental: false, anchorFound: false },
			};
		});

		expect(await rpc.getTranscript({ afterEntryId: "old-leaf" })).toEqual({
			type: "response",
			command: "get_transcript",
			success: true,
			data: { messages: [m1] },
		});
	});

	it("resumes a full paged fetch incrementally on stale_cursor without falling back to monolithic get_transcript", async () => {
		const m1 = { role: "user" as const, entryId: "e1", content: "one", timestamp: 1 };
		const m2 = {
			role: "assistant" as const,
			entryId: "e2",
			content: [{ type: "text" as const, text: "two" }],
			timestamp: 2,
		};
		const m3 = { role: "user" as const, entryId: "e3", content: "new live commit", timestamp: 3 };
		let step = 0;
		const rpc = createSessionRpcClient(async command => {
			if (command.type === "get_transcript") throw new Error("should not fall back to monolithic get_transcript");
			if (command.type !== "get_transcript_page") {
				return { type: "response", command: command.type, success: false, error: "unexpected" };
			}
			step += 1;
			if (step === 1) {
				expect(command.afterEntryId).toBeUndefined();
				return {
					type: "response",
					command: "get_transcript_page",
					success: true,
					data: { messages: [m1], totalMessages: 2, nextCursor: "c1" },
				};
			}
			if (step === 2) {
				expect(command.cursor).toBe("c1");
				return {
					type: "response",
					command: "get_transcript_page",
					success: false,
					code: "stale_cursor",
					error: "Session snapshot changed",
				};
			}
			expect(command.afterEntryId).toBe("e1");
			return {
				type: "response",
				command: "get_transcript_page",
				success: true,
				data: { messages: [m2, m3], totalMessages: 3, incremental: true, anchorFound: true },
			};
		});

		expect(await rpc.getTranscript()).toEqual({
			type: "response",
			command: "get_transcript",
			success: true,
			data: { messages: [m1, m2, m3] },
		});
	});

	it("does not duplicate an un-id'd trailing message on stale_cursor resume", async () => {
		const m1 = { role: "user" as const, entryId: "e1", content: "one", timestamp: 1 };
		const unPersisted = { role: "user" as const, content: "no-id", timestamp: 2 };
		const m3 = { role: "user" as const, entryId: "e3", content: "three", timestamp: 3 };
		let step = 0;
		const rpc = createSessionRpcClient(async command => {
			if (command.type !== "get_transcript_page") {
				return { type: "response", command: command.type, success: false, error: "unexpected" };
			}
			step += 1;
			if (step === 1) {
				return {
					type: "response",
					command: "get_transcript_page",
					success: true,
					data: {
						messages: [m1, unPersisted],
						totalMessages: 3,
						nextCursor: "c1",
						incremental: true,
						anchorFound: true,
					},
				};
			}
			if (step === 2) {
				return {
					type: "response",
					command: "get_transcript_page",
					success: false,
					code: "stale_cursor",
					error: "Session snapshot changed",
				};
			}
			// Falls back to a clean full paged fetch without afterEntryId instead of resuming from e1.
			expect(command.afterEntryId).toBeUndefined();
			return {
				type: "response",
				command: "get_transcript_page",
				success: true,
				data: { messages: [m1, m3], totalMessages: 2 },
			};
		});

		expect(await rpc.getTranscript({ afterEntryId: "e0" })).toEqual({
			type: "response",
			command: "get_transcript",
			success: true,
			data: { messages: [m1, m3] },
		});
	});

	it("does not fall back to monolithic get_transcript when get_transcript_page reports session_busy", async () => {
		const rpc = createSessionRpcClient(async command => {
			if (command.type === "get_transcript") throw new Error("should not call monolithic get_transcript");
			return {
				type: "response",
				command: command.type,
				success: false,
				code: "session_busy",
				error: "Cannot page messages while the session is changing",
			};
		});

		expect(await rpc.getTranscript()).toMatchObject({
			success: false,
			code: "session_busy",
		});
	});

	it("restarts a clean full paged fetch instead of incremental resume if a prior page held strippedToolCalls", async () => {
		const stripped = {
			role: "assistant" as const,
			entryId: "a1",
			content: [{ type: "text" as const, text: "working" }],
			strippedToolCalls: 1,
			timestamp: 1,
		};
		const restored = {
			role: "assistant" as const,
			entryId: "a1",
			content: [{ type: "toolCall" as const, id: "c1", name: "read", arguments: {} }],
			timestamp: 1,
		};
		const result = {
			role: "toolResult" as const,
			entryId: "t1",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text" as const, text: "ok" }],
			isError: false,
			timestamp: 2,
		};
		let step = 0;
		const rpc = createSessionRpcClient(async command => {
			if (command.type !== "get_transcript_page") {
				return { type: "response", command: command.type, success: false, error: "unexpected" };
			}
			step += 1;
			if (step === 1) {
				return {
					type: "response",
					command: "get_transcript_page",
					success: true,
					data: { messages: [stripped], totalMessages: 2, nextCursor: "c1" },
				};
			}
			if (step === 2) {
				return {
					type: "response",
					command: "get_transcript_page",
					success: false,
					code: "stale_cursor",
					error: "stale",
				};
			}
			expect(command.afterEntryId).toBeUndefined();
			return {
				type: "response",
				command: "get_transcript_page",
				success: true,
				data: { messages: [restored, result], totalMessages: 2 },
			};
		});

		expect(await rpc.getTranscript()).toEqual({
			type: "response",
			command: "get_transcript",
			success: true,
			data: { messages: [restored, result] },
		});
	});

	it("paints the tail page immediately via onPartialPage and backfills earlier pages via prevCursor", async () => {
		const m1 = { role: "user" as const, entryId: "e1", content: "one", timestamp: 1 };
		const m2 = {
			role: "assistant" as const,
			entryId: "e2",
			content: [{ type: "text" as const, text: "two" }],
			timestamp: 2,
		};
		const m3 = { role: "user" as const, entryId: "e3", content: "three", timestamp: 3 };
		const partialSnapshots: Array<{ count: number; startOffset?: number }> = [];
		const sent: Array<{ tail?: boolean; cursor?: string; limit?: number }> = [];
		const rpc = createSessionRpcClient(async command => {
			if (command.type !== "get_transcript_page") {
				return { type: "response", command: command.type, success: false, error: "unexpected" };
			}
			sent.push({ tail: command.tail, cursor: command.cursor, limit: command.limit });
			if (command.tail === true) {
				return {
					type: "response",
					command: "get_transcript_page",
					success: true,
					data: {
						messages: [m3],
						totalMessages: 3,
						prevCursor: "prev-2",
						startOffset: 2,
						sessionId: "s-tail",
						bodyRevision: 1,
					},
				};
			}
			if (command.cursor === "prev-2") {
				return {
					type: "response",
					command: "get_transcript_page",
					success: true,
					data: {
						messages: [m1, m2],
						totalMessages: 3,
						startOffset: 0,
						sessionId: "s-tail",
						bodyRevision: 1,
					},
				};
			}
			return { type: "response", command: command.type, success: false, error: "bad cursor" };
		});

		const res = await rpc.getTranscript({
			onPartialPage: page => {
				partialSnapshots.push({ count: page.messages.length, startOffset: page.startOffset });
			},
		});
		expect(sent).toEqual([
			{ tail: true, cursor: undefined, limit: 128 },
			{ tail: undefined, cursor: "prev-2", limit: 256 },
		]);
		expect(partialSnapshots).toEqual([{ count: 1, startOffset: 2 }]);
		expect(res).toEqual({
			type: "response",
			command: "get_transcript",
			success: true,
			data: { messages: [m1, m2, m3], sessionId: "s-tail", bodyRevision: 1 },
		});
	});

	it.each([
		{
			label: "sessionId changes mid-backfill",
			backfillSessionId: "s-other",
			backfillBodyRevision: 1,
		},
		{
			label: "bodyRevision changes mid-backfill",
			backfillSessionId: "s-tail",
			backfillBodyRevision: 2,
		},
	])(
		"falls back to full paged fetch when $label during prevCursor backfill",
		async ({ backfillSessionId, backfillBodyRevision }) => {
			const m1 = { role: "user" as const, entryId: "e1", content: "one", timestamp: 1 };
			const m2 = {
				role: "assistant" as const,
				entryId: "e2",
				content: [{ type: "text" as const, text: "two" }],
				timestamp: 2,
			};
			const fresh = { role: "user" as const, entryId: "f1", content: "clean full snapshot", timestamp: 3 };
			const sent: Array<{ tail?: boolean; cursor?: string }> = [];
			const rpc = createSessionRpcClient(async command => {
				if (command.type !== "get_transcript_page") {
					return { type: "response", command: command.type, success: false, error: "unexpected" };
				}
				sent.push({ tail: command.tail, cursor: command.cursor });
				if (command.tail === true) {
					return {
						type: "response",
						command: "get_transcript_page",
						success: true,
						data: {
							messages: [m2],
							totalMessages: 2,
							prevCursor: "prev-1",
							startOffset: 1,
							sessionId: "s-tail",
							bodyRevision: 1,
						},
					};
				}
				if (command.cursor === "prev-1") {
					return {
						type: "response",
						command: "get_transcript_page",
						success: true,
						data: {
							messages: [m1],
							totalMessages: 2,
							startOffset: 0,
							sessionId: backfillSessionId,
							bodyRevision: backfillBodyRevision,
						},
					};
				}
				// Clean fallbackFull() forward paged fetch.
				return {
					type: "response",
					command: "get_transcript_page",
					success: true,
					data: {
						messages: [fresh],
						totalMessages: 1,
						sessionId: backfillSessionId,
						bodyRevision: backfillBodyRevision,
					},
				};
			});

			const res = await rpc.getTranscript({ onPartialPage: () => {} });
			expect(sent).toEqual([
				{ tail: true, cursor: undefined },
				{ tail: undefined, cursor: "prev-1" },
				{ tail: undefined, cursor: undefined },
			]);
			expect(res).toEqual({
				type: "response",
				command: "get_transcript",
				success: true,
				data: {
					messages: [fresh],
					sessionId: backfillSessionId,
					bodyRevision: backfillBodyRevision,
				},
			});
		},
	);

	it("falls back to standard forward paging when an older sidecar ignores tail: true", async () => {
		const m1 = { role: "user" as const, entryId: "e1", content: "one", timestamp: 1 };
		const m2 = {
			role: "assistant" as const,
			entryId: "e2",
			content: [{ type: "text" as const, text: "two" }],
			timestamp: 2,
		};
		let partialCalled = false;
		const rpc = createSessionRpcClient(async command => {
			if (command.type !== "get_transcript_page") {
				return { type: "response", command: command.type, success: false, error: "unexpected" };
			}
			if (command.cursor === undefined) {
				// Older sidecar ignores `tail: true` and returns page 0 with `nextCursor` only.
				return {
					type: "response",
					command: "get_transcript_page",
					success: true,
					data: { messages: [m1], totalMessages: 2, nextCursor: "fwd-1" },
				};
			}
			return {
				type: "response",
				command: "get_transcript_page",
				success: true,
				data: { messages: [m2], totalMessages: 2 },
			};
		});

		const res = await rpc.getTranscript({
			onPartialPage: () => {
				partialCalled = true;
			},
		});
		expect(partialCalled).toBe(false);
		expect(res).toEqual({
			type: "response",
			command: "get_transcript",
			success: true,
			data: { messages: [m1, m2] },
		});
	});

	it("forwards optional includeEntries and maxBytes on getSubagentMessages", async () => {
		const seen: unknown[] = [];
		const rpc = createSessionRpcClient(async command => {
			seen.push(command);
			return { type: "response", command: command.type, success: true, data: { messages: [], nextByte: 0 } };
		});
		await rpc.getSubagentMessages("sub-1", "/tmp/sub.jsonl", 64, { includeEntries: false, maxBytes: 131_072 });
		expect(seen).toEqual([
			{
				type: "get_subagent_messages",
				subagentId: "sub-1",
				sessionFile: "/tmp/sub.jsonl",
				fromByte: 64,
				includeEntries: false,
				maxBytes: 131_072,
			},
		]);
	});
});
