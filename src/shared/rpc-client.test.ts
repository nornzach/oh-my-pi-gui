import { describe, expect, it } from "vitest";
import { createSessionRpcClient, timeoutForCommand } from "./rpc-client";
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

	it("assigns redundant timeouts for /wt, slash commands, prompts, and slow network/git/model RPCs (#147)", () => {
		expect(timeoutForCommand({ type: "prompt", message: "/wt" })).toBe(660_000);
		expect(timeoutForCommand({ type: "prompt", message: "  /wt feat/my-branch" })).toBe(660_000);
		expect(timeoutForCommand({ type: "prompt", message: "/worktree fix-123" })).toBe(660_000);
		expect(timeoutForCommand({ type: "prompt", message: "/reload keep" })).toBe(660_000);
		expect(timeoutForCommand({ type: "prompt", message: "/move /tmp/next" })).toBe(300_000);
		expect(timeoutForCommand({ type: "prompt", message: "/skill:deploy prod" })).toBe(300_000);
		expect(timeoutForCommand({ type: "prompt", message: "hello world" })).toBe(60_000);
		expect(timeoutForCommand({ type: "prompt", message: "/Users/zach/project/file.ts explain this" })).toBe(60_000);
		expect(
			timeoutForCommand({
				type: "prompt",
				message: "voice note",
				audios: [{ type: "audio", data: "AA==", mimeType: "audio/wav" }],
			}),
		).toBe(120_000);

		expect(timeoutForCommand({ type: "worktree_create", name: "feat" })).toBe(300_000);
		expect(timeoutForCommand({ type: "move_session", path: "/tmp/next" })).toBe(180_000);
		expect(timeoutForCommand({ type: "pr_checkout", number: 42 })).toBe(300_000);
		expect(timeoutForCommand({ type: "pr_draft" })).toBe(180_000);
		expect(timeoutForCommand({ type: "mcp_reauth", name: "github" })).toBe(660_000);
		expect(timeoutForCommand({ type: "marketplace_action", action: "install", plugin: "demo" })).toBe(300_000);
		expect(timeoutForCommand({ type: "discover_provider_models", provider: "openai" } as never)).toBe(90_000);
		expect(timeoutForCommand({ type: "get_state" })).toBe(30_000);
		expect(timeoutForCommand({ type: "switch_session", sessionPath: "/tmp/s.jsonl" })).toBe(60_000);
		// Dotted plugin slash commands resolve as general slash commands; filesystem paths do not.
		expect(timeoutForCommand({ type: "prompt", message: "/plugin.cmd run" })).toBe(300_000);
		expect(timeoutForCommand({ type: "prompt", message: "/Users/foo/bar" })).toBe(60_000);
		// Dynamic discover_provider_models timeout scaling with 15s headroom and 90s floor.
		expect(
			timeoutForCommand({
				type: "discover_provider_models",
				api: "openai",
				baseUrl: "http://localhost:11434",
				timeoutMs: 120_000,
			}),
		).toBe(135_000);
		expect(
			timeoutForCommand({
				type: "discover_provider_models",
				api: "openai",
				baseUrl: "http://localhost:11434",
				timeoutMs: 10_000,
			}),
		).toBe(90_000);
		// Newly promoted / missing heavy RPC commands live in RPC_COMMAND_TIMEOUTS.
		expect(timeoutForCommand({ type: "host_dictation_start" })).toBe(30 * 60_000);
		expect(timeoutForCommand({ type: "host_dictation_stop" })).toBe(120_000);
		expect(timeoutForCommand({ type: "pr_create", title: "t", body: "b" })).toBe(120_000);
		expect(timeoutForCommand({ type: "collab_join", link: "l" })).toBe(120_000);
		expect(timeoutForCommand({ type: "share_session" })).toBe(120_000);
		expect(timeoutForCommand({ type: "get_omp_update" })).toBe(60_000);
		expect(timeoutForCommand({ type: "debug", params: {} as never })).toBe(120_000);
		expect(timeoutForCommand({ type: "get_plugin_detail", pluginId: "p" })).toBe(60_000);
		expect(timeoutForCommand({ type: "live_stop" })).toBe(30_000);
		expect(timeoutForCommand({ type: "get_security_dashboard" })).toBe(60_000);
		expect(timeoutForCommand({ type: "get_security_scan", scanId: "s" })).toBe(60_000);
		expect(timeoutForCommand({ type: "get_ssh_hosts" })).toBe(30_000);
		expect(timeoutForCommand({ type: "mcp_reauth_cancel", name: "m" })).toBe(30_000);
		expect(timeoutForCommand({ type: "get_mcp_servers" })).toBe(90_000);
		expect(timeoutForCommand({ type: "navigate_tree" } as never)).toBe(660_000);
		expect(timeoutForCommand({ type: "transcribe_audio" } as never)).toBe(120_000);
		expect(timeoutForCommand({ type: "live_connect" } as never)).toBe(90_000);
		expect(timeoutForCommand({ type: "dictation_start" } as never)).toBe(90_000);
		expect(timeoutForCommand({ type: "dictation_stop" } as never)).toBe(120_000);
		expect(timeoutForCommand({ type: "abort_and_restore_queue" })).toBe(60_000);
		expect(timeoutForCommand({ type: "abort_and_deliver_queue" })).toBe(60_000);
		expect(timeoutForCommand({ type: "set_loop_mode", enabled: true })).toBe(120_000);
		expect(timeoutForCommand({ type: "get_hooks" })).toBe(60_000);
		expect(timeoutForCommand({ type: "get_active_tools" })).toBe(60_000);
		expect(timeoutForCommand({ type: "get_plugins" })).toBe(60_000);
		expect(timeoutForCommand({ type: "get_marketplaces" })).toBe(60_000);
		expect(timeoutForCommand({ type: "get_skills" })).toBe(60_000);
		expect(timeoutForCommand({ type: "get_skill_detail", name: "s" })).toBe(60_000);
		expect(timeoutForCommand({ type: "manage_skill", action: "create", name: "s" })).toBe(60_000);
		expect(timeoutForCommand({ type: "set_skill_enabled", name: "s", enabled: true })).toBe(60_000);
		expect(timeoutForCommand({ type: "set_hook_enabled", hookId: "h", enabled: true })).toBe(60_000);
		expect(timeoutForCommand({ type: "get_agent_definitions" })).toBe(60_000);
		expect(timeoutForCommand({ type: "get_session_oauth_accounts" })).toBe(60_000);
		expect(timeoutForCommand({ type: "review_foreign_config" })).toBe(60_000);
		expect(timeoutForCommand({ type: "set_session_name", name: "n" })).toBe(30_000);
		expect(timeoutForCommand({ type: "revive_subagent", agentId: "a" })).toBe(60_000);
		expect(timeoutForCommand({ type: "steer_subagent", subagentId: "a", message: "m" })).toBe(60_000);
		expect(timeoutForCommand({ type: "open_session" } as never)).toBe(60_000);
		expect(timeoutForCommand({ type: "get_entries" } as never)).toBe(60_000);
		expect(timeoutForCommand({ type: "get_tree" } as never)).toBe(60_000);
		expect(timeoutForCommand({ type: "schedule_prompt", text: "t" })).toBe(60_000);
	});

	it("delegates createSessionRpcClient methods to single-source RPC_COMMAND_TIMEOUTS without downgrading", async () => {
		const seen: Array<{ type: string; timeoutMs: number | undefined }> = [];
		const rpc = createSessionRpcClient(async (command, timeoutMs) => {
			seen.push({ type: command.type, timeoutMs });
			return { type: "response", command: command.type, success: true };
		});

		await rpc.worktreeCreate("feat");
		await rpc.worktreeRemove("/tmp/wt");
		await rpc.moveSession("/tmp/next");
		await rpc.mcpReauth("github");
		await rpc.mcpAdd("github", {} as never);
		await rpc.marketplaceAction({ action: "install", plugin: "demo" });
		await rpc.dictationStart();
		await rpc.dictationStop();
		await rpc.prCreate({ title: "t", body: "b" });
		await rpc.prCheckout(42);
		await rpc.collabJoin("https://collab.test/1");
		await rpc.shareSession("snap-1");
		await rpc.securityValidate("scan-1", "finding-1");
		await rpc.editMemory({ kind: "erase" });
		await rpc.discoverProviderModels({ api: "openai", baseUrl: "http://localhost:11434", timeoutMs: 120_000 });

		expect(seen).toEqual([
			{ type: "worktree_create", timeoutMs: 300_000 },
			{ type: "worktree_remove", timeoutMs: 180_000 },
			{ type: "move_session", timeoutMs: 180_000 },
			{ type: "mcp_reauth", timeoutMs: 660_000 },
			{ type: "mcp_add", timeoutMs: 120_000 },
			{ type: "marketplace_action", timeoutMs: 300_000 },
			{ type: "host_dictation_start", timeoutMs: 30 * 60_000 },
			{ type: "host_dictation_stop", timeoutMs: 120_000 },
			{ type: "pr_create", timeoutMs: 120_000 },
			{ type: "pr_checkout", timeoutMs: 300_000 },
			{ type: "collab_join", timeoutMs: 120_000 },
			{ type: "share_session", timeoutMs: 120_000 },
			{ type: "security_validate", timeoutMs: 300_000 },
			{ type: "edit_memory", timeoutMs: 120_000 },
			{ type: "discover_provider_models", timeoutMs: 135_000 },
		]);
	});
});
