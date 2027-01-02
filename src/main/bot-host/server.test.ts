import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { NativeHostSupervisor } from "./native-supervisor";
import { BotEventBus, BotRuntime } from "./runtime";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import { startSupervisor } from "./supervisor";
import { MAX_JSON_BODY_BYTES, MAX_MESSAGE_JSON_BODY_BYTES, SupervisorClient } from "./supervisor-client";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

describe("BotHostServer message body limits and path validation HTTP status", () => {
	test("allows >1 MiB DM and group message uploads up to 16 MiB while keeping 1 MiB default elsewhere (B-P0-4)", async () => {
		const store = new BotStore(":memory:");
		const events = new BotEventBus();
		const bot = store.createBot({ name: "Attachment Bot" });
		const group = store.createGroup({ name: "Attachment Group", memberIds: [bot.id] });

		let dmAttachmentLen = 0;
		let groupAttachmentLen = 0;
		const runtime = {
			events,
			sendMessage: async (botId: string, _content: string, attachments?: Array<{ data?: string }>) => {
				dmAttachmentLen = attachments?.[0]?.data?.length ?? 0;
				return store.createRun(botId, "message");
			},
			sendGroupMessage: async (groupId: string, content: string, attachments?: Array<{ data?: string }>) => {
				groupAttachmentLen = attachments?.[0]?.data?.length ?? 0;
				return store.addGroupMessage(groupId, "user", null, content);
			},
			createBot: async (input: Parameters<BotStore["createBot"]>[0]) => store.createBot(input),
		} as unknown as BotRuntime;

		const host = new BotHostServer(store, runtime);
		const server = host.start(0);
		cleanups.push(() => {
			host.stop();
			store.close();
		});
		const baseUrl = `http://127.0.0.1:${server.port}`;
		const authHeaders = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};

		// ~2 MiB inline base64 payload (> 1 MiB default, < 16 MiB message limit)
		const twoMbBase64 = "A".repeat(2 * 1024 * 1024);
		const dmRes = await fetch(`${baseUrl}/api/bots/${bot.id}/messages`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				content: "See attached screenshot",
				attachments: [{ name: "shot.png", mimeType: "image/png", data: twoMbBase64 }],
			}),
		});
		expect(dmRes.status).toBe(201);
		expect(dmAttachmentLen).toBe(twoMbBase64.length);

		const groupRes = await fetch(`${baseUrl}/api/groups/${group.id}/messages`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				content: "Group attachment",
				attachments: [{ name: "doc.pdf", mimeType: "application/pdf", data: twoMbBase64 }],
			}),
		});
		expect(groupRes.status).toBe(201);
		expect(groupAttachmentLen).toBe(twoMbBase64.length);

		// Message routes still reject > 16 MiB with HTTP 413
		const tooLargeDm = await fetch(`${baseUrl}/api/bots/${bot.id}/messages`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				content: "too big",
				attachments: [
					{
						name: "huge.bin",
						mimeType: "application/octet-stream",
						data: "A".repeat(MAX_MESSAGE_JSON_BODY_BYTES + 1024),
					},
				],
			}),
		});
		expect(tooLargeDm.status).toBe(413);

		// Non-message JSON routes still enforce 1 MiB default limit
		const tooLargeBot = await fetch(`${baseUrl}/api/bots`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ name: "Oversized", instructions: "B".repeat(MAX_JSON_BODY_BYTES + 1024) }),
		});
		expect(tooLargeBot.status).toBe(413);
	});

	test("maps path traversal and symlink escape errors to HTTP 400 across both Docker and Native supervisors (B-P1-7)", async () => {
		// 1) Docker supervisor + SupervisorClient + BotRuntime + BotHostServer
		const supToken = "s".repeat(43);
		const supServer = startSupervisor(0, {
			token: supToken,
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
		});
		cleanups.push(() => supServer.stop(true));

		const dockerStore = new BotStore(":memory:");
		const dockerEvents = new BotEventBus();
		const supClient = new SupervisorClient(`http://127.0.0.1:${supServer.port}`, supToken);
		const dockerRuntime = new BotRuntime(dockerStore, supClient, dockerEvents, { hostBackend: "docker" });
		const dockerBot = dockerStore.createBot({ name: "Docker Bot" });
		const dockerHost = new BotHostServer(dockerStore, dockerRuntime);
		const dockerHttp = dockerHost.start(0);
		cleanups.push(() => {
			dockerHost.stop();
			dockerRuntime.dispose();
			dockerStore.close();
		});

		const dockerHeaders = { authorization: `Bearer ${dockerHost.pairing.token}` };
		const dockerBase = `http://127.0.0.1:${dockerHttp.port}`;

		const listEscape = await fetch(
			`${dockerBase}/api/bots/${dockerBot.id}/files/list?path=${encodeURIComponent("../../etc")}`,
			{ headers: dockerHeaders },
		);
		expect(listEscape.status).toBe(400);

		const readEscape = await fetch(
			`${dockerBase}/api/bots/${dockerBot.id}/files?path=${encodeURIComponent("../../etc/passwd")}`,
			{ headers: dockerHeaders },
		);
		expect(readEscape.status).toBe(400);

		const writeEscape = await fetch(
			`${dockerBase}/api/bots/${dockerBot.id}/files?path=${encodeURIComponent("../outside.txt")}`,
			{ method: "POST", headers: dockerHeaders, body: "nope" },
		);
		expect(writeEscape.status).toBe(400);

		// Also verify direct SupervisorHttpError(400) propagation through server.ts
		const supDirectErrRuntime = {
			events: dockerEvents,
			readFile: async () => await supClient.readFile(dockerBot.id, "/etc/passwd"),
		} as unknown as BotRuntime;
		const directHost = new BotHostServer(dockerStore, supDirectErrRuntime);
		const directHttp = directHost.start(0);
		cleanups.push(() => directHost.stop());
		const sup400Res = await fetch(
			`http://127.0.0.1:${directHttp.port}/api/bots/${dockerBot.id}/files?path=safe.txt`,
			{ headers: { authorization: `Bearer ${dockerHost.pairing.token}` } },
		);
		expect(sup400Res.status).toBe(400);

		// 2) NativeHostSupervisor + BotRuntime + BotHostServer (including symlink escape)
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-srv-"));
		cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
		const outsideFile = path.join(tmpDir, "outside-secret.txt");
		await fs.writeFile(outsideFile, "top-secret");

		const nativeStore = new BotStore(":memory:");
		const nativeEvents = new BotEventBus();
		const nativeSup = new NativeHostSupervisor({
			dataDir: path.join(tmpDir, "data"),
			agentDir: path.join(tmpDir, "agent"),
		});
		const nativeRuntime = new BotRuntime(nativeStore, nativeSup, nativeEvents, { hostBackend: "native" });
		const nativeBot = nativeStore.createBot({ name: "Native Bot" });
		const wsDir = nativeSup.workspaceDirFor(nativeBot.id);
		await fs.mkdir(wsDir, { recursive: true });
		await fs.symlink(outsideFile, path.join(wsDir, "escape-link.txt"));

		const nativeHost = new BotHostServer(nativeStore, nativeRuntime);
		const nativeHttp = nativeHost.start(0);
		cleanups.push(() => {
			nativeHost.stop();
			nativeRuntime.dispose();
			nativeStore.close();
		});

		const nativeHeaders = { authorization: `Bearer ${nativeHost.pairing.token}` };
		const nativeBase = `http://127.0.0.1:${nativeHttp.port}`;

		const nativeTraversal = await fetch(
			`${nativeBase}/api/bots/${nativeBot.id}/files?path=${encodeURIComponent("../../etc/passwd")}`,
			{ headers: nativeHeaders },
		);
		expect(nativeTraversal.status).toBe(400);

		const nativeSymlinkRead = await fetch(
			`${nativeBase}/api/bots/${nativeBot.id}/files?path=${encodeURIComponent("escape-link.txt")}`,
			{ headers: nativeHeaders },
		);
		expect(nativeSymlinkRead.status).toBe(400);

		const nativeSymlinkWrite = await fetch(
			`${nativeBase}/api/bots/${nativeBot.id}/files?path=${encodeURIComponent("escape-link.txt")}`,
			{ method: "POST", headers: nativeHeaders, body: "overwrite" },
		);
		expect(nativeSymlinkWrite.status).toBe(400);

		const nativeNewlineRead = await fetch(
			`${nativeBase}/api/bots/${nativeBot.id}/files?path=${encodeURIComponent("bad\nname.txt")}`,
			{ headers: nativeHeaders },
		);
		expect(nativeNewlineRead.status).toBe(400);

		const nativeCrWrite = await fetch(
			`${nativeBase}/api/bots/${nativeBot.id}/files?path=${encodeURIComponent("bad\rname.txt")}`,
			{ method: "POST", headers: nativeHeaders, body: "nope" },
		);
		expect(nativeCrWrite.status).toBe(400);
	});

	test("enforces non-object JSON 400s, VNC 404/encoded traversal, cross-bot view-card isolation, and fresh consecutiveFailures on resume (R8)", async () => {
		const store = new BotStore(":memory:");
		const events = new BotEventBus();
		const botA = store.createBot({ name: "Bot A" });
		const botB = store.createBot({ name: "Bot B" });
		const msgB = store.addMessage(botB.id, "assistant", "", null, {
			viewCard: { id: "vc-1", kind: "confirm", data: { prompt: "Proceed?" }, state: "pending" },
		});
		const routine = store.createRoutine(
			{
				botId: botA.id,
				name: "Backed off",
				prompt: "Check health",
				schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
				enabled: false,
			},
			null,
		);
		store.recordRoutineOutcome(routine.id, botA.id, Date.now(), "failed", "run-f1");
		store.recordRoutineOutcome(routine.id, botA.id, Date.now() + 1, "failed", "run-f2");
		expect(store.getRoutine(routine.id)?.consecutiveFailures).toBe(2);

		const runtime = {
			events,
			hostBackend: "docker",
			getComputer: async (botId: string) => store.getComputer(botId),
			issueWatchVncTicket: () => "watch-ticket",
			answerViewCard: (
				kind: "bot" | "group",
				msgId: string,
				answer: string,
				dismissed: boolean,
				expectedId?: string,
			) => {
				const state = dismissed ? ("dismissed" as const) : ("answered" as const);
				const updated =
					kind === "bot"
						? store.updateMessageViewCard(msgId, { state, answer }, expectedId)
						: store.updateGroupMessageViewCard(msgId, { state, answer }, expectedId);
				return { ok: Boolean(updated) };
			},
			recreateComputer: async (botId: string) => store.getComputer(botId),
		} as unknown as BotRuntime;

		const host = new BotHostServer(store, runtime);
		const server = host.start(0);
		cleanups.push(() => {
			host.stop();
			store.close();
		});
		const baseUrl = `http://127.0.0.1:${server.port}`;
		const headers = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};

		// Non-object JSON `null` returns 400 (never 500 TypeError)
		const nullMsg = await fetch(`${baseUrl}/api/bots/${botA.id}/messages`, {
			method: "POST",
			headers,
			body: "null",
		});
		expect(nullMsg.status).toBe(400);

		const nullTerminal = await fetch(`${baseUrl}/api/bots/${botA.id}/terminal`, {
			method: "POST",
			headers,
			body: "null",
		});
		expect(nullTerminal.status).toBe(400);

		// Oversized body on optional-body POST route preserves 413 instead of swallowing
		const bigRecreate = await fetch(`${baseUrl}/api/bots/${botA.id}/computer/recreate`, {
			method: "POST",
			headers,
			body: JSON.stringify({ pad: "x".repeat(MAX_JSON_BODY_BYTES + 1024) }),
		});
		expect(bigRecreate.status).toBe(413);

		// VNC ticket on nonexistent bot returns 404 (not watch ticket); URL-encoded traversal returns 400
		const unknownVnc = await fetch(`${baseUrl}/api/bots/00000000-0000-4000-8000-000000000000/computer/vnc/ticket`, {
			method: "POST",
			headers,
			body: JSON.stringify({ mode: "watch" }),
		});
		expect(unknownVnc.status).toBe(404);

		const encodedTraversal = await fetch(`${baseUrl}/api/bots/${botA.id}/computer/vnc/app/%2e%2e%2fsecret`, {
			headers: { authorization: `Bearer ${host.pairing.token}` },
		});
		expect(encodedTraversal.status).toBe(400);

		const doubleEncodedTraversal = await fetch(`${baseUrl}/api/bots/${botA.id}/computer/vnc/app/%252e%252e/secret`, {
			headers: { authorization: `Bearer ${host.pairing.token}` },
		});
		expect(doubleEncodedTraversal.status).toBe(400);

		// Cross-bot view-card PATCH returns 404 and leaves Bot B's card untouched
		const crossBotVc = await fetch(`${baseUrl}/api/bots/${botA.id}/messages/${msgB.id}/view-card`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ answer: "yes" }),
		});
		expect(crossBotVc.status).toBe(404);
		expect(store.listMessages(botB.id).find(m => m.id === msgB.id)?.viewCard?.state).toBe("pending");

		// Re-enabling a backed-off routine returns AND emits consecutiveFailures cleared (undefined / 0)
		const resumed = await fetch(`${baseUrl}/api/routines/${routine.id}/pause`, {
			method: "POST",
			headers,
		});
		expect(resumed.status).toBe(200);
		const resumedBody = (await resumed.json()) as { routine: { enabled: boolean; consecutiveFailures?: number } };
		expect(resumedBody.routine.enabled).toBe(true);
		expect(resumedBody.routine.consecutiveFailures ?? 0).toBe(0);
	});
});

describe("BotHostServer reconnect resilience, heartbeat, replay ring, and catch-up APIs", () => {
	test("answers client ping with pong on /api/events, accepts client pong, retains 10k replay ring, and supports ?after= catch-up + expanded bootstrap windows", async () => {
		const store = new BotStore(":memory:");
		const events = new BotEventBus();
		const bot = store.createBot({ name: "Chief" });
		const worker = store.createBot({ name: "Scout" });
		const group = store.createGroup({ name: "Ops Room", memberIds: [bot.id, worker.id] });

		// 1. Verify MAX_EVENT_RING retains >2,000 events without truncation.
		for (let i = 0; i < 2_500; i += 1) {
			events.emit({ type: "log", botId: bot.id, level: "info", message: `evt-${i}`, createdAt: 1000 + i });
		}
		const replay = events.replaySince(100);
		expect(replay.truncated).toBe(false);
		expect(replay.events).toHaveLength(2_400);
		expect(replay.events[0]?.seq).toBe(101);
		expect(replay.events.at(-1)?.seq).toBe(2_500);

		// 2. Seed >100 runs & delegations so we verify expanded /api/bootstrap windows (250).
		for (let i = 0; i < 140; i += 1) {
			const run = store.createRun(bot.id, "message");
			store.updateRun(run.id, { state: "succeeded", endedAt: Date.now() + i });
			store.createDelegation(bot.id, worker.id, `Task ${i}`, null, null, run.id);
		}

		// 3. Seed DM and group messages (including same-millisecond siblings).
		const dmIds: string[] = [];
		for (let i = 0; i < 12; i += 1) {
			const msg = store.addMessage(bot.id, i % 2 === 0 ? "user" : "assistant", `dm-${i}`, null);
			dmIds.push(msg.id);
		}
		const groupIds: string[] = [];
		for (let i = 0; i < 12; i += 1) {
			const msg = store.addGroupMessage(group.id, "user", null, `grp-${i}`);
			groupIds.push(msg.id);
		}
		const allDm = store.listMessages(bot.id, 1000);
		const allGrp = store.listGroupMessages(group.id, 1000);
		expect(allDm).toHaveLength(12);
		expect(allGrp).toHaveLength(12);
		const dmPivot = allDm[6]!.createdAt;
		const grpPivot = allGrp[6]!.createdAt;

		const runtime = {
			events,
			hostBackend: "native",
		} as unknown as BotRuntime;

		const host = new BotHostServer(store, runtime);
		const server = host.start(0);
		cleanups.push(() => {
			host.stop();
			store.close();
		});
		const baseUrl = `http://127.0.0.1:${server.port}`;
		const headers = { authorization: `Bearer ${host.pairing.token}` };

		// Verify expanded /api/bootstrap windows (>100 runs and delegations preserved)
		const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { headers });
		expect(bootRes.status).toBe(200);
		const bootJson = (await bootRes.json()) as {
			runs: Array<{ id: string }>;
			delegations: Array<{ id: string }>;
			latestSeq: number;
		};
		expect(bootJson.runs.length).toBe(140);
		expect(bootJson.delegations.length).toBe(140);
		expect(bootJson.latestSeq).toBe(2_500);

		// Verify ?after=<ms>&limit=1000 inclusive forward catch-up on both DM and group routes
		const dmAfterRes = await fetch(
			`${baseUrl}/api/bots/${bot.id}/messages?after=${encodeURIComponent(String(dmPivot))}&limit=1000`,
			{ headers },
		);
		expect(dmAfterRes.status).toBe(200);
		const dmAfterBody = (await dmAfterRes.json()) as { messages: Array<{ id: string; createdAt: number }> };
		expect(dmAfterBody.messages.length).toBeGreaterThanOrEqual(6);
		expect(dmAfterBody.messages.every(m => m.createdAt >= dmPivot)).toBe(true);
		expect(dmAfterBody.messages.some(m => m.id === allDm[6]!.id)).toBe(true);
		expect(dmAfterBody.messages.at(-1)?.id).toBe(allDm.at(-1)?.id);

		const grpAfterRes = await fetch(
			`${baseUrl}/api/groups/${group.id}/messages?after=${encodeURIComponent(String(grpPivot))}&limit=1000`,
			{ headers },
		);
		expect(grpAfterRes.status).toBe(200);
		const grpAfterBody = (await grpAfterRes.json()) as { messages: Array<{ id: string; createdAt: number }> };
		expect(grpAfterBody.messages.length).toBeGreaterThanOrEqual(6);
		expect(grpAfterBody.messages.every(m => m.createdAt >= grpPivot)).toBe(true);
		expect(grpAfterBody.messages.some(m => m.id === allGrp[6]!.id)).toBe(true);
		expect(grpAfterBody.messages.at(-1)?.id).toBe(allGrp.at(-1)?.id);

		// 4. Verify bidirectional /api/events WebSocket ping/pong & replay afterSeq=2498
		const ticketRes = await fetch(`${baseUrl}/api/events`, { method: "POST", headers });
		expect(ticketRes.status).toBe(200);
		const { ticket } = (await ticketRes.json()) as { ticket: string };

		const received: Array<Record<string, unknown>> = [];
		const pongReceived = Promise.withResolvers<Record<string, unknown>>();
		const liveEventReceived = Promise.withResolvers<Record<string, unknown>>();

		const ws = new WebSocket(
			`ws://127.0.0.1:${server.port}/api/events?ticket=${encodeURIComponent(ticket)}&afterSeq=2498`,
		);
		cleanups.push(() => {
			try {
				ws.close();
			} catch {
				// ignore close error
			}
		});
		ws.addEventListener("open", () => {
			ws.send(JSON.stringify({ type: "ping", ts: 987654 }));
			ws.send(JSON.stringify({ type: "pong", ts: 987655 }));
		});
		ws.addEventListener("message", ev => {
			const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
			received.push(parsed);
			if (parsed.type === "pong") {
				pongReceived.resolve(parsed);
			}
			if (parsed.type === "log" && parsed.message === "after-pong-live") {
				liveEventReceived.resolve(parsed);
			}
		});

		const pong = await Promise.race([
			pongReceived.promise,
			Bun.sleep(3000).then(() => {
				throw new Error("Timed out waiting for server pong");
			}),
		]);
		expect(pong.type).toBe("pong");
		expect(pong.ts).toBe(987654);
		expect(typeof pong.serverTs).toBe("number");

		// Replay frames 2499 and 2500 arrived cleanly without truncation
		const replayedSeqs = received.filter(r => r.type === "log").map(r => r.seq);
		expect(replayedSeqs).toEqual([2499, 2500]);

		// Socket remains healthy after client ping/pong and delivers subsequent live events
		events.emit({ type: "log", botId: bot.id, level: "info", message: "after-pong-live", createdAt: Date.now() });
		const liveEvt = await Promise.race([
			liveEventReceived.promise,
			Bun.sleep(3000).then(() => {
				throw new Error("Timed out waiting for live event after pong");
			}),
		]);
		expect(liveEvt.seq).toBe(2501);
	});
});

describe("BotHostServer audit wave regressions", () => {
	test("F-08, P1-22, P1-34, P1-65, P1-72, P2-16: pairing refresh, Memory V2 CRUD, invalid timezone 400, routine delete wait.updated, internal routine target_bot_id, and MCP grant cancel hook", async () => {
		const store = new BotStore(":memory:");
		const events = new BotEventBus();
		const chief = store.ensureChiefBot();
		const specialist = store.createBot({ name: "Specialist" });

		const listRoutinesCalls: Array<{ token: string; targetBotRef?: string }> = [];
		const cancelledGrants: Array<{ grantId: string; reason: string }> = [];

		const runtime = {
			events,
			addMemory: (input: Parameters<BotStore["addMemoryItem"]>[0]) => store.addMemoryItem(input).item,
			updateMemory: (id: string, patch: Parameters<BotStore["updateMemoryItem"]>[1]) =>
				store.updateMemoryItem(id, patch),
			updateExecutiveSettings: async (patch: Parameters<BotStore["updateExecutiveSettings"]>[0]) =>
				store.updateExecutiveSettings(patch),
			updateWorkspaceSettings: (patch: Parameters<BotStore["updateWorkspaceSettings"]>[0]) =>
				store.updateWorkspaceSettings(patch),
			hasRoutineToken: (token: string) => token === "rtok-123",
			listRoutinesForToken: (token: string, targetBotRef?: string) => {
				listRoutinesCalls.push({ token, targetBotRef });
				return { bot: specialist, routines: store.listRoutines(specialist.id) };
			},
			cancelRunsForMcpGrant: async (grantId: string, reason: string) => {
				cancelledGrants.push({ grantId, reason });
				return 1;
			},
		} as unknown as BotRuntime;

		const host = new BotHostServer(store, runtime);
		const server = host.start(0);
		cleanups.push(() => {
			host.stop();
			store.close();
		});
		const baseUrl = `http://127.0.0.1:${server.port}`;
		const authHeaders = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};

		// F-08: GET /api/pairing rotates immediately after POST /api/pair consumes the current code
		const p1Res = await fetch(`${baseUrl}/api/pairing`, { headers: authHeaders });
		expect(p1Res.status).toBe(200);
		const p1 = (await p1Res.json()) as { pairingCode: string };
		expect(p1.pairingCode).toBeTruthy();

		const pairRes = await fetch(`${baseUrl}/api/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: p1.pairingCode, label: "Audit Client" }),
		});
		expect(pairRes.status).toBe(200);

		const p2Res = await fetch(`${baseUrl}/api/pairing`, { headers: authHeaders });
		expect(p2Res.status).toBe(200);
		const p2 = (await p2Res.json()) as { pairingCode: string };
		expect(p2.pairingCode).toBeTruthy();
		expect(p2.pairingCode).not.toBe(p1.pairingCode);

		// P2-16: POST /api/memory and PATCH /api/memory/:id forward Memory V2 fields
		const createMemRes = await fetch(`${baseUrl}/api/memory`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				scope: "bot",
				scopeId: chief.id,
				kind: "fact",
				content: "Initial deploy freeze rule",
				sourceKind: "chat",
				sourceRef: "ticket:42",
				trustLevel: "trusted_user",
				confidence: 0.9,
				keywords: ["deploy", "freeze"],
				links: ["mem-other"],
				validFrom: "2026-01-01T00:00:00.000Z",
			}),
		});
		expect(createMemRes.status).toBe(201);
		const { item: createdMem } = (await createMemRes.json()) as {
			item: {
				id: string;
				sourceKind?: string;
				sourceRef?: string | null;
				trustLevel?: string;
				confidence?: number;
				keywords?: string[];
				links?: string[];
				validFrom?: string | null;
			};
		};
		expect(createdMem.sourceKind).toBe("chat");
		expect(createdMem.sourceRef).toBe("ticket:42");
		expect(createdMem.trustLevel).toBe("trusted_user");
		expect(createdMem.confidence).toBeCloseTo(0.9, 2);
		expect(createdMem.keywords).toEqual(["deploy", "freeze"]);
		expect(createdMem.links).toEqual(["mem-other"]);
		expect(createdMem.validFrom).toBe("2026-01-01T00:00:00.000Z");

		const patchMemRes = await fetch(`${baseUrl}/api/memory/${createdMem.id}`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({
				confidence: 0.75,
				trustLevel: "untrusted_external",
				keywords: ["deploy", "updated"],
				invalidatedAt: "2026-06-01T00:00:00.000Z",
			}),
		});
		expect(patchMemRes.status).toBe(200);
		const { item: patchedMem } = (await patchMemRes.json()) as {
			item: {
				confidence?: number;
				trustLevel?: string;
				keywords?: string[];
				invalidatedAt?: string | null;
			};
		};
		expect(patchedMem.confidence).toBeCloseTo(0.75, 2);
		expect(patchedMem.trustLevel).toBe("untrusted_external");
		expect(patchedMem.keywords).toEqual(["deploy", "updated"]);
		expect(patchedMem.invalidatedAt).toBe("2026-06-01T00:00:00.000Z");

		// P1-72: PUT /api/executive-settings returns HTTP 400 on invalid IANA timezone
		const badTzRes = await fetch(`${baseUrl}/api/executive-settings`, {
			method: "PUT",
			headers: authHeaders,
			body: JSON.stringify({ quietHours: { timezone: "UTC+8" } }),
		});
		expect(badTzRes.status).toBe(400);

		// P1-22: DELETE /api/routines/:id closes linked agent_waits and emits wait.updated
		const routine = store.createRoutine(
			{
				botId: chief.id,
				name: "Poll PR",
				prompt: "Check PR status",
				schedule: { kind: "interval", everyMs: 600_000, anchor: Date.now() },
			},
			Date.now() + 600_000,
		);
		const linkedWait = store.createAgentWait({
			botId: chief.id,
			requestSummary: "Wait for PR merge",
			note: "check merge",
			wakeSource: "routine",
			routineId: routine.id,
			expiresAt: Date.now() + 3_600_000,
		});
		const waitEvents: Array<{ id: string; status: string }> = [];
		const unsub = events.subscribe(evt => {
			if (evt.type === "wait.updated") {
				waitEvents.push({ id: evt.wait.id, status: evt.wait.status });
			}
		});
		cleanups.push(unsub);
		const delRoutineRes = await fetch(`${baseUrl}/api/routines/${routine.id}`, {
			method: "DELETE",
			headers: authHeaders,
		});
		expect(delRoutineRes.status).toBe(200);
		expect(waitEvents).toContainEqual({ id: linkedWait.id, status: "closed" });

		// P1-65: /internal/routine-requests action="list" forwards target_bot_id
		const listReqRes = await fetch(`${baseUrl}/internal/routine-requests`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer rtok-123" },
			body: JSON.stringify({ action: "list", target_bot_id: specialist.id }),
		});
		expect(listReqRes.status).toBe(200);
		expect(listRoutinesCalls).toEqual([{ token: "rtok-123", targetBotRef: specialist.id }]);

		// P1-34: Revoking and deleting MCP grants triggers cancelRunsForMcpGrant
		const g1 = store.createMcpGrant({ name: "G1", allowedActions: ["chat"], allowedBotIds: ["*"] }).grant;
		const g2 = store.createMcpGrant({ name: "G2", allowedActions: ["chat"], allowedBotIds: ["*"] }).grant;
		const revokeRes = await fetch(`${baseUrl}/api/mcp/grants/${g1.id}/revoke`, {
			method: "POST",
			headers: authHeaders,
		});
		expect(revokeRes.status).toBe(200);
		const deleteGrantRes = await fetch(`${baseUrl}/api/mcp/grants/${g2.id}`, {
			method: "DELETE",
			headers: authHeaders,
		});
		expect(deleteGrantRes.status).toBe(200);
		expect(cancelledGrants.map(c => c.grantId)).toEqual([g1.id, g2.id]);

		// UX-C03: PATCH /api/workspace-settings rejects spend caps < $0.01 with HTTP 400 and accepts null / >= 0.01
		const zeroDailyRes = await fetch(`${baseUrl}/api/workspace-settings`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({ dailySpendCapUsd: 0 }),
		});
		expect(zeroDailyRes.status).toBe(400);
		const tinyMonthlyRes = await fetch(`${baseUrl}/api/workspace-settings`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({ monthlySpendCapUsd: 0.005 }),
		});
		expect(tinyMonthlyRes.status).toBe(400);
		const validCapsRes = await fetch(`${baseUrl}/api/workspace-settings`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({ dailySpendCapUsd: 0.5, monthlySpendCapUsd: null }),
		});
		expect(validCapsRes.status).toBe(200);
	});
});
