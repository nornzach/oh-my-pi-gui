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
