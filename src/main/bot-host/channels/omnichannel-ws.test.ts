import { afterEach, describe, expect, test } from "bun:test";
import {
	createBotHostProxyFetch,
	isRunningInsideDockerBackend,
	prepareBotHostProxyEnv,
	sanitizeUnsupportedBotHostProxyEnv,
} from "../index";
import {
	DISCORD_DEFAULT_INTENTS,
	DiscordGatewayAdapter,
	isAllowedDiscordWsUrl,
	parseDiscordCustomId,
} from "./discord-gateway";
import {
	decodePbbp2Frame,
	encodePbbp2Frame,
	getPbbp2Header,
	PBBP2_METHOD_CONTROL,
	PBBP2_METHOD_DATA,
	type Pbbp2Frame,
} from "./feishu-pbbp2";
import { FeishuWsAdapter, isAllowedFeishuWsUrl, parseFeishuCallbackAction } from "./feishu-ws";
import { ChannelManager } from "./manager";
import { isAllowedSlackWsUrl, parseSlackActionId, SlackSocketAdapter } from "./slack-socket";
import {
	type BunWebSocketConstructor,
	type ChannelWebSocketLike,
	createDefaultChannelWebSocket,
	type FetchLike,
	type InboundChannelAction,
	type InboundChannelMessage,
} from "./types";

interface RecordedFetch {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string;
	json: Record<string, unknown>;
}

class FakeChannelWebSocket implements ChannelWebSocketLike {
	readyState = 0;
	binaryType?: string;
	readonly url: string;
	readonly sent: Array<string | Uint8Array> = [];
	readonly closedWith: Array<{ code?: number; reason?: string }> = [];
	readonly #listeners = new Map<string, Set<(...args: unknown[]) => void>>();

	constructor(url: string, autoOpen = true) {
		this.url = url;
		if (autoOpen) {
			queueMicrotask(() => {
				if (this.readyState === 0) this.emitOpen();
			});
		}
	}

	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
	addEventListener(type: string, listener: (...args: never[]) => void): void {
		let set = this.#listeners.get(type);
		if (!set) {
			set = new Set();
			this.#listeners.set(type, set);
		}
		set.add(listener as (...args: unknown[]) => void);
	}

	send(data: string | Uint8Array): void {
		this.sent.push(data);
	}

	close(code?: number, reason?: string): void {
		this.closedWith.push({ code, reason });
		this.readyState = 3;
	}

	emitOpen(): void {
		this.readyState = 1;
		for (const fn of [...(this.#listeners.get("open") ?? [])]) fn();
	}

	emitMessage(data: unknown): void {
		for (const fn of [...(this.#listeners.get("message") ?? [])]) fn({ data });
	}

	emitClose(code = 1006, reason = ""): void {
		this.readyState = 3;
		for (const fn of [...(this.#listeners.get("close") ?? [])]) fn({ code, reason });
	}
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

function createMockFetch(handler: (req: RecordedFetch) => Response | Promise<Response>): {
	fetchImpl: FetchLike;
	requests: RecordedFetch[];
} {
	const requests: RecordedFetch[] = [];
	const fetchImpl: FetchLike = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const method = init?.method ?? "GET";
		const headers: Record<string, string> = {};
		if (init?.headers) {
			for (const [k, v] of new Headers(init.headers).entries()) {
				headers[k.toLowerCase()] = v;
			}
		}
		const body = typeof init?.body === "string" ? init.body : "";
		let json: Record<string, unknown> = {};
		if (body) {
			try {
				json = JSON.parse(body) as Record<string, unknown>;
			} catch {
				// ignore non-JSON
			}
		}
		const rec: RecordedFetch = { url, method, headers, body, json };
		requests.push(rec);
		return await handler(rec);
	};
	return { fetchImpl, requests };
}

describe("Feishu pbbp2 zero-dep protobuf codec", () => {
	test("roundtrips 64-bit BigInt SeqID/LogID, service/method, headers, binary payload, logIdNew, and skips unknown fields", () => {
		const frame: Pbbp2Frame = {
			seqId: 9_007_199_254_740_995n, // > Number.MAX_SAFE_INTEGER
			logId: 18_446_744_073_709_551_610n,
			service: 10042,
			method: PBBP2_METHOD_DATA,
			headers: [
				{ key: "type", value: "event" },
				{ key: "message_id", value: "msg-abc" },
				{ key: "sum", value: "2" },
				{ key: "seq", value: "0" },
			],
			payloadEncoding: "utf-8",
			payloadType: "json",
			payload: new TextEncoder().encode('{"hello":"飞书"}'),
			logIdNew: "log-new-123",
		};
		const encoded = encodePbbp2Frame(frame);
		// Append an unknown field #15 (wire type 0, varint 42) to verify forward compatibility.
		const extended = new Uint8Array(encoded.byteLength + 2);
		extended.set(encoded, 0);
		extended[encoded.byteLength] = (15 << 3) | 0;
		extended[encoded.byteLength + 1] = 42;

		const decoded = decodePbbp2Frame(extended);
		expect(decoded.seqId).toBe(frame.seqId);
		expect(decoded.logId).toBe(frame.logId);
		expect(decoded.service).toBe(10042);
		expect(decoded.method).toBe(PBBP2_METHOD_DATA);
		expect(getPbbp2Header(decoded, "type")).toBe("event");
		expect(getPbbp2Header(decoded, "MESSAGE_ID")).toBe("msg-abc");
		expect(decoded.payloadEncoding).toBe("utf-8");
		expect(decoded.payloadType).toBe("json");
		expect(new TextDecoder().decode(decoded.payload)).toBe('{"hello":"飞书"}');
		expect(decoded.logIdNew).toBe("log-new-123");
	});
});

describe("SlackSocketAdapter (zero-public-URL two-way Socket Mode)", () => {
	test("opens WS, ACKs envelopes immediately, routes mentions/IMs with dedupe & allowlist, handles block_actions + SSRF-safe response_url, and sends Block Kit outbound", async () => {
		const sockets: FakeChannelWebSocket[] = [];
		const messages: InboundChannelMessage[] = [];
		const actions: InboundChannelAction[] = [];
		const msgDone = Promise.withResolvers<void>();
		const actionDone = Promise.withResolvers<void>();

		const { fetchImpl, requests } = createMockFetch(req => {
			if (req.url.endsWith("/auth.test")) {
				return new Response(JSON.stringify({ ok: true, user: "omp_chief", user_id: "U_BOT", team: "Acme" }), {
					status: 200,
				});
			}
			if (req.url.endsWith("/apps.connections.open")) {
				return new Response(JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=1" }), {
					status: 200,
				});
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});

		const adapter = new SlackSocketAdapter(
			{
				id: "slack-ws-1",
				name: "Slack Socket",
				kind: "slack",
				mode: "socket",
				enabled: true,
				appToken: "xapp-1-secret-token",
				botToken: "xoxb-secret-bot-token",
				allowedChannelIds: ["C_OPS"],
				allowedUserIds: ["U_ALICE"],
			},
			{
				fetchImpl,
				webSocketFactory: url => {
					const ws = new FakeChannelWebSocket(url);
					sockets.push(ws);
					return ws;
				},
				callbacks: {
					onMessage: m => {
						messages.push(m);
						msgDone.resolve();
					},
					onAction: a => {
						actions.push(a);
						actionDone.resolve();
						return { ok: true, message: "Approved via Slack" };
					},
				},
			},
		);
		cleanups.push(() => adapter.stop());

		expect(parseSlackActionId("ap:ok:req-9")).toEqual({ action: "approve", targetId: "req-9" });
		expect(parseSlackActionId("hr:abc1234567:done")).toEqual({
			action: "human_request_done",
			targetId: "abc1234567",
		});

		const testRes = await adapter.testConnection();
		expect(testRes.ok).toBe(true);
		expect(testRes.message).toContain("@omp_chief");

		await adapter.start();
		expect(sockets).toHaveLength(1);
		const ws = sockets[0]!;
		ws.emitOpen();

		// Send app_mention + duplicate event_id + unauthorized user -> only U_ALICE's first event is delivered, AND envelope_id is ACKed immediately!
		const mentionEnvelope = {
			type: "events_api",
			envelope_id: "env-1",
			payload: {
				event_id: "Ev001",
				event: { type: "app_mention", channel: "C_OPS", user: "U_ALICE", text: "<@U_BOT> deploy staging" },
			},
		};
		ws.emitMessage(JSON.stringify(mentionEnvelope));
		ws.emitMessage(JSON.stringify({ ...mentionEnvelope, envelope_id: "env-1-dup" }));
		ws.emitMessage(
			JSON.stringify({
				type: "events_api",
				envelope_id: "env-2",
				payload: {
					event_id: "Ev002",
					event: { type: "app_mention", channel: "C_OPS", user: "U_MALLORY", text: "<@U_BOT> steal keys" },
				},
			}),
		);
		await msgDone.promise;
		await Bun.sleep(10);

		expect(ws.sent.map(s => JSON.parse(String(s)))).toContainEqual({ envelope_id: "env-1" });
		expect(messages).toHaveLength(1);
		expect(messages[0]?.text).toBe("deploy staging");
		expect(messages[0]?.senderId).toBe("U_ALICE");

		// Interactive block_actions approve button -> onAction + POST to trusted hooks.slack.com response_url
		ws.emitMessage(
			JSON.stringify({
				type: "interactive",
				envelope_id: "env-3",
				payload: {
					type: "block_actions",
					user: { id: "U_ALICE" },
					channel: { id: "C_OPS" },
					response_url: "https://hooks.slack.com/actions/T1/123/xyz",
					actions: [{ action_id: "ap:ok:ap-42", value: "ap-42" }],
				},
			}),
		);
		await actionDone.promise;
		await Bun.sleep(10);

		expect(actions).toEqual([
			{
				channelId: "slack-ws-1",
				kind: "slack",
				senderId: "U_ALICE",
				chatId: "C_OPS",
				action: "approve",
				targetId: "ap-42",
			},
		]);
		expect(requests.some(r => r.url === "https://hooks.slack.com/actions/T1/123/xyz")).toBe(true);

		// Untrusted SSRF response_url must never be fetched
		ws.emitMessage(
			JSON.stringify({
				type: "interactive",
				envelope_id: "env-ssrf",
				payload: {
					type: "block_actions",
					user: { id: "U_ALICE" },
					channel: { id: "C_OPS" },
					response_url: "http://169.254.169.254/latest/meta-data",
					actions: [{ action_id: "bf:up:bf-1", value: "bf-1" }],
				},
			}),
		);
		await Bun.sleep(15);
		expect(requests.some(r => r.url.includes("169.254.169.254"))).toBe(false);

		// Outbound approval + human request use chat.postMessage with Block Kit buttons
		const sendRes = await adapter.sendApproval({
			approvalId: "ap-77",
			botName: "Chief",
			title: "Run Migration",
			actionSummary: "Apply schema v12",
			riskCategory: "database",
		});
		expect(sendRes.ok).toBe(true);
		const postReq = requests.find(r => r.url.endsWith("/chat.postMessage"));
		expect(postReq?.json.channel).toBe("C_OPS");
		expect(JSON.stringify(postReq?.json.blocks)).toContain("ap:ok:ap-77");

		// Clean disconnect refresh_requested reconnects seamlessly
		ws.emitMessage(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
		await Bun.sleep(150);
		expect(sockets.length).toBeGreaterThanOrEqual(2);
	});
});

describe("DiscordGatewayAdapter (zero-public-URL two-way Gateway v10)", () => {
	test("handles Hello/Identify/Heartbeat/Resume, stops on fatal 4004/4014 close codes, routes MESSAGE_CREATE & INTERACTION_CREATE, and sends Action Rows", async () => {
		const sockets: FakeChannelWebSocket[] = [];
		const messages: InboundChannelMessage[] = [];
		const actions: InboundChannelAction[] = [];
		const msgDone = Promise.withResolvers<void>();
		const actionDone = Promise.withResolvers<void>();

		const { fetchImpl, requests } = createMockFetch(req => {
			if (req.url.endsWith("/users/@me")) {
				return new Response(JSON.stringify({ id: "BOT_1", username: "omp-bot" }), { status: 200 });
			}
			if (req.url.endsWith("/gateway/bot")) {
				return new Response(JSON.stringify({ url: "wss://gateway.discord.gg" }), { status: 200 });
			}
			return new Response(JSON.stringify({ id: "m-1" }), { status: 200 });
		});

		const adapter = new DiscordGatewayAdapter(
			{
				id: "discord-gw-1",
				name: "Discord Gateway",
				kind: "discord",
				mode: "gateway",
				enabled: true,
				botToken: "discord-secret-bot-token",
				allowedChannelIds: ["CHAN_1"],
				allowedUserIds: ["USER_1"],
			},
			{
				fetchImpl,
				heartbeatJitterFn: () => 0.1,
				reconnectDelaysMs: [50],
				webSocketFactory: url => {
					const ws = new FakeChannelWebSocket(url);
					sockets.push(ws);
					return ws;
				},
				callbacks: {
					onMessage: m => {
						messages.push(m);
						msgDone.resolve();
					},
					onAction: a => {
						actions.push(a);
						actionDone.resolve();
						return { ok: true, message: "Rejected via Discord" };
					},
				},
			},
		);
		cleanups.push(() => adapter.stop());

		expect(parseDiscordCustomId("ap:no:ap-99")).toEqual({ action: "reject", targetId: "ap-99" });
		const testRes = await adapter.testConnection();
		expect(testRes.ok).toBe(true);
		expect(testRes.message).toContain("@omp-bot");

		await adapter.start();
		expect(sockets).toHaveLength(1);
		const ws1 = sockets[0]!;
		expect(ws1.url).toContain("v=10");
		expect(ws1.url).toContain("encoding=json");
		ws1.emitOpen();

		// op:10 Hello -> triggers op:2 Identify with default intents
		ws1.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
		const identify = ws1.sent.map(s => JSON.parse(String(s))).find(p => p.op === 2);
		expect(identify?.d?.intents).toBe(DISCORD_DEFAULT_INTENTS);

		// READY + MESSAGE_CREATE (ignoring bot authors & stripping bot mention)
		ws1.emitMessage(
			JSON.stringify({
				op: 0,
				s: 1,
				t: "READY",
				d: { session_id: "sess-1", resume_gateway_url: "wss://resume.discord.gg", user: { id: "BOT_1" } },
			}),
		);
		ws1.emitMessage(
			JSON.stringify({
				op: 0,
				s: 2,
				t: "MESSAGE_CREATE",
				d: {
					id: "m-bot",
					channel_id: "CHAN_1",
					guild_id: "G1",
					author: { id: "BOT_2", bot: true },
					content: "echo",
				},
			}),
		);
		ws1.emitMessage(
			JSON.stringify({
				op: 0,
				s: 3,
				t: "MESSAGE_CREATE",
				d: {
					id: "m-user",
					channel_id: "CHAN_1",
					guild_id: "G1",
					author: { id: "USER_1", username: "zach" },
					content: "<@!BOT_1> status report",
				},
			}),
		);
		await msgDone.promise;
		expect(messages).toHaveLength(1);
		expect(messages[0]?.text).toBe("status report");

		// INTERACTION_CREATE button -> immediate type:6 ACK + onAction + ephemeral follow-up
		ws1.emitMessage(
			JSON.stringify({
				op: 0,
				s: 4,
				t: "INTERACTION_CREATE",
				d: {
					type: 3,
					id: "int-1",
					token: "int-tok-1",
					application_id: "app-1",
					channel_id: "CHAN_1",
					member: { user: { id: "USER_1" } },
					data: { custom_id: "ap:no:ap-99" },
				},
			}),
		);
		await actionDone.promise;
		await Bun.sleep(10);
		expect(actions[0]).toMatchObject({ action: "reject", targetId: "ap-99", senderId: "USER_1" });
		expect(requests.some(r => r.url.endsWith("/interactions/int-1/int-tok-1/callback") && r.json.type === 6)).toBe(
			true,
		);

		// op:7 Reconnect -> reconnects to resume_gateway_url and sends op:6 Resume
		ws1.emitMessage(JSON.stringify({ op: 7 }));
		await Bun.sleep(250);
		expect(sockets.length).toBeGreaterThanOrEqual(2);
		const ws2 = sockets[1]!;
		expect(ws2.url).toContain("wss://resume.discord.gg");
		ws2.emitOpen();
		ws2.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
		const resume = ws2.sent.map(s => JSON.parse(String(s))).find(p => p.op === 6);
		expect(resume?.d?.session_id).toBe("sess-1");

		// Fatal close code 4014 (disallowed privileged intents) MUST NOT auto-reconnect and MUST set actionable lastError
		const beforeCount = sockets.length;
		ws2.emitClose(4014, "Disallowed intent");
		await Bun.sleep(120);
		expect(sockets.length).toBe(beforeCount);
		expect(adapter.lastError).toContain("4014");
		expect(adapter.lastError).toContain("Message Content Intent");

		// Outbound approval sends Action Row buttons
		const outRes = await adapter.sendApproval({
			approvalId: "ap-disc-1",
			botName: "Chief",
			title: "Restart DB",
			actionSummary: "Restart postgres service",
			riskCategory: "ops",
		});
		expect(outRes.ok).toBe(true);
		const msgReq = requests.find(r => r.url.endsWith("/channels/CHAN_1/messages"));
		expect(JSON.stringify(msgReq?.json.components)).toContain("ap:ok:ap-disc-1");
	});
});

describe("FeishuWsAdapter & ChannelManager two-way mode routing", () => {
	test("bootstraps /callback/ws/endpoint, reassembles multi-frame pbbp2 DATA chunks, ACKs events & card.action.trigger, sends Card JSON 2.0, and wires cleanly into ChannelManager", async () => {
		const sockets: FakeChannelWebSocket[] = [];
		const messages: InboundChannelMessage[] = [];
		const actions: InboundChannelAction[] = [];
		const msgDone = Promise.withResolvers<void>();
		const actionDone = Promise.withResolvers<void>();

		const { fetchImpl, requests } = createMockFetch(req => {
			if (req.url.endsWith("/callback/ws/endpoint")) {
				return new Response(
					JSON.stringify({
						code: 0,
						data: {
							URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=777",
							ClientConfig: { PingInterval: 60 },
						},
					}),
					{ status: 200 },
				);
			}
			if (req.url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
				return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-feishu-token", expire: 7200 }), {
					status: 200,
				});
			}
			return new Response(JSON.stringify({ code: 0, msg: "ok" }), { status: 200 });
		});

		expect(parseFeishuCallbackAction({ callback_data: "ap:ok:ap-fs-1" })).toEqual({
			action: "approve",
			targetId: "ap-fs-1",
		});

		const manager = new ChannelManager({
			fetchImpl,
			webSocketFactory: url => {
				const ws = new FakeChannelWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			callbacks: {
				onMessage: m => {
					messages.push(m);
					msgDone.resolve();
				},
				onAction: a => {
					actions.push(a);
					actionDone.resolve();
					return { ok: true, message: "已批准" };
				},
			},
		});
		cleanups.push(() => manager.dispose());

		await manager.configure([
			{
				id: "feishu-ws-1",
				name: "Feishu Long Conn",
				kind: "feishu",
				mode: "ws",
				enabled: true,
				appId: "cli_test_app",
				appSecret: "sec_test_secret",
				domain: "feishu",
				allowedChannelIds: ["oc_chat_1"],
				allowedUserIds: ["ou_zach"],
			},
		]);

		expect(sockets).toHaveLength(1);
		const ws = sockets[0]!;
		ws.emitOpen();

		// Send a multi-frame chunked im.message.receive_v1 event (split into 2 frames, delivered out of order: seq=1 then seq=0!)
		const fullEventBytes = new TextEncoder().encode(
			JSON.stringify({
				header: { event_id: "ev-fs-1", event_type: "im.message.receive_v1" },
				event: {
					sender: { sender_type: "user", sender_id: { open_id: "ou_zach" } },
					message: {
						chat_id: "oc_chat_1",
						chat_type: "group",
						content: JSON.stringify({ text: "@_user_1 检查生产状态" }),
					},
				},
			}),
		);
		const mid = Math.floor(fullEventBytes.byteLength / 2);
		ws.emitMessage(
			encodePbbp2Frame({
				seqId: 101n,
				logId: 201n,
				service: 777,
				method: PBBP2_METHOD_DATA,
				headers: [
					{ key: "type", value: "event" },
					{ key: "message_id", value: "chunked-msg-1" },
					{ key: "sum", value: "2" },
					{ key: "seq", value: "1" },
				],
				payload: fullEventBytes.subarray(mid),
			}),
		);
		ws.emitMessage(
			encodePbbp2Frame({
				seqId: 102n,
				logId: 201n,
				service: 777,
				method: PBBP2_METHOD_DATA,
				headers: [
					{ key: "type", value: "event" },
					{ key: "message_id", value: "chunked-msg-1" },
					{ key: "sum", value: "2" },
					{ key: "seq", value: "0" },
				],
				payload: fullEventBytes.subarray(0, mid),
			}),
		);
		await msgDone.promise;
		expect(messages).toHaveLength(1);
		expect(messages[0]?.text).toBe("检查生产状态");
		expect(messages[0]?.chatId).toBe("oc_chat_1");

		// Verify DATA ACK frame was sent back over pbbp2
		const ackFrame = decodePbbp2Frame(ws.sent[0] as Uint8Array);
		expect(ackFrame.method).toBe(PBBP2_METHOD_DATA);
		expect(ackFrame.seqId).toBe(102n);
		expect(JSON.parse(new TextDecoder().decode(ackFrame.payload))).toMatchObject({ code: 200 });

		// Send card.action.trigger v2.0 interactive button callback -> verify toast response in DATA ACK
		const cardBytes = new TextEncoder().encode(
			JSON.stringify({
				event: {
					operator: { open_id: "ou_zach" },
					context: { open_chat_id: "oc_chat_1" },
					action: { value: { callback_data: "ap:ok:ap-fs-9" } },
				},
			}),
		);
		ws.emitMessage(
			encodePbbp2Frame({
				seqId: 103n,
				logId: 202n,
				service: 777,
				method: PBBP2_METHOD_DATA,
				headers: [{ key: "type", value: "card" }],
				payload: cardBytes,
			}),
		);
		await actionDone.promise;
		await Bun.sleep(15);
		expect(actions[0]).toMatchObject({ action: "approve", targetId: "ap-fs-9", senderId: "ou_zach" });
		const cardAck = decodePbbp2Frame(ws.sent[1] as Uint8Array);
		const cardAckBody = JSON.parse(new TextDecoder().decode(cardAck.payload)) as { code: number; data?: string };
		expect(cardAckBody.code).toBe(200);
		const decodedToast = JSON.parse(Buffer.from(cardAckBody.data ?? "", "base64").toString("utf8")) as {
			toast?: { type?: string; content?: string };
		};
		expect(decodedToast.toast).toEqual({ type: "success", content: "已批准" });

		// Respond to server CONTROL ping with pong
		ws.emitMessage(
			encodePbbp2Frame({
				seqId: 104n,
				logId: 0n,
				service: 777,
				method: PBBP2_METHOD_CONTROL,
				headers: [{ key: "type", value: "ping" }],
			}),
		);
		await Bun.sleep(10);
		const pongFrame = decodePbbp2Frame(ws.sent[2] as Uint8Array);
		expect(pongFrame.method).toBe(PBBP2_METHOD_CONTROL);
		expect(getPbbp2Header(pongFrame, "type")).toBe("pong");

		// Outbound approval through ChannelManager acquires tenant_access_token & posts Card JSON 2.0
		const dispatchRes = await manager.dispatchApproval({
			approvalId: "ap-fs-out-1",
			botName: "Chief",
			title: "Approve Deploy",
			actionSummary: "Deploy v2.0 to prod",
			riskCategory: "deploy",
		});
		expect(dispatchRes[0]?.ok).toBe(true);
		const imReq = requests.find(r => r.url.includes("/open-apis/im/v1/messages"));
		expect(imReq?.json.receive_id).toBe("oc_chat_1");
		expect(imReq?.json.msg_type).toBe("interactive");
		expect(String(imReq?.json.content)).toContain('"schema":"2.0"');
		expect(String(imReq?.json.content)).toContain("ap:ok:ap-fs-out-1");

		// testConnection validates credentials via ChannelManager.testChannel
		const directAdapter = new FeishuWsAdapter(
			{
				id: "feishu-test",
				name: "Feishu Test",
				kind: "feishu",
				mode: "ws",
				enabled: true,
				appId: "cli_test_app",
				appSecret: "sec_test_secret",
			},
			{ fetchImpl },
		);
		const tested = await directAdapter.testConnection();
		expect(tested.ok).toBe(true);
	});
});

describe("Wave-4 Red-Team Hardening (RT4-01, RT4-02, RT4-03)", () => {
	test("RT4-01: rejects pbbp2 >32-bit wrapped tags, >256 headers, and Feishu sum > 128 OOM DoS chunk headers", async () => {
		// 1) Tag > 0xffffffffn throws instead of wrapping via Number(...) >>> 3
		// Varint encoding of 0x1_0000_0008n: low 32 bits = 0x08 (field 1, wire 0), bit 32 set!
		const wrappedTagBytes = new Uint8Array([0x88, 0x80, 0x80, 0x80, 0x10, 0x01]);
		expect(() => decodePbbp2Frame(wrappedTagBytes)).toThrow(/invalid.*tag/i);

		// 2) > 256 headers rejected cleanly
		const tooManyHeaders = Array.from({ length: 260 }, (_, i) => ({ key: `k${i}`, value: "v" }));
		const overHeaderFrame = encodePbbp2Frame({
			seqId: 1n,
			logId: 1n,
			service: 1,
			method: PBBP2_METHOD_DATA,
			headers: tooManyHeaders,
		});
		expect(() => decodePbbp2Frame(overHeaderFrame)).toThrow(/header limit/i);

		// 3) Feishu sum="2000000000" does NOT allocate or throw RangeError/OOM
		const sockets: FakeChannelWebSocket[] = [];
		const messages: InboundChannelMessage[] = [];
		const { fetchImpl } = createMockFetch(req => {
			if (req.url.endsWith("/callback/ws/endpoint")) {
				return new Response(
					JSON.stringify({ code: 0, data: { URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=1" } }),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify({ code: 0 }), { status: 200 });
		});
		const adapter = new FeishuWsAdapter(
			{
				id: "fs-oom",
				name: "Feishu OOM Guard",
				kind: "feishu",
				mode: "ws",
				enabled: true,
				appId: "app",
				appSecret: "sec",
				allowedUserIds: ["ou_1"],
			},
			{
				fetchImpl,
				webSocketFactory: url => {
					const ws = new FakeChannelWebSocket(url);
					sockets.push(ws);
					return ws;
				},
				callbacks: { onMessage: m => void messages.push(m) },
			},
		);
		cleanups.push(() => adapter.stop());
		await adapter.start();
		const ws = sockets[0]!;
		ws.emitOpen();
		ws.emitMessage(
			encodePbbp2Frame({
				seqId: 1n,
				logId: 1n,
				service: 1,
				method: PBBP2_METHOD_DATA,
				headers: [
					{ key: "type", value: "event" },
					{ key: "message_id", value: "dos-1" },
					{ key: "sum", value: "2000000000" },
					{ key: "seq", value: "0" },
				],
				payload: new TextEncoder().encode("{}"),
			}),
		);
		await Bun.sleep(15);
		expect(messages).toHaveLength(0);
	});

	test("RT4-02: fails closed when allowlists are empty AND blocks DM bypass when only allowedChannelIds is set across Slack, Discord, and Feishu", async () => {
		const slackMsgs: InboundChannelMessage[] = [];
		const slackActions: InboundChannelAction[] = [];
		const slackSockets: FakeChannelWebSocket[] = [];
		const { fetchImpl: slackFetch } = createMockFetch(req => {
			if (req.url.endsWith("/auth.test")) return new Response(JSON.stringify({ ok: true, user_id: "U_BOT" }));
			if (req.url.endsWith("/apps.connections.open")) {
				return new Response(JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link" }));
			}
			return new Response(JSON.stringify({ ok: true }));
		});

		// Empty allowlists -> fail closed on both message and button action
		const slackEmpty = new SlackSocketAdapter(
			{
				id: "s-empty",
				name: "Slack Empty",
				kind: "slack",
				mode: "socket",
				enabled: true,
				appToken: "xapp-1",
				botToken: "xoxb-1",
			},
			{
				fetchImpl: slackFetch,
				webSocketFactory: url => {
					const ws = new FakeChannelWebSocket(url);
					slackSockets.push(ws);
					return ws;
				},
				callbacks: { onMessage: m => void slackMsgs.push(m), onAction: a => void slackActions.push(a) },
			},
		);
		cleanups.push(() => slackEmpty.stop());
		await slackEmpty.start();
		slackSockets[0]!.emitOpen();
		slackSockets[0]!.emitMessage(
			JSON.stringify({
				type: "events_api",
				envelope_id: "e1",
				payload: {
					event_id: "ev1",
					event: { type: "message", channel_type: "im", channel: "D999", user: "U_RAND", text: "hi" },
				},
			}),
		);
		slackSockets[0]!.emitMessage(
			JSON.stringify({
				type: "interactive",
				envelope_id: "e2",
				payload: {
					type: "block_actions",
					user: { id: "U_RAND" },
					channel: { id: "C1" },
					actions: [{ action_id: "ap:ok:1" }],
				},
			}),
		);

		// allowedChannelIds set (no allowedUserIds) -> DM from unknown user in D999 MUST be rejected!
		const slackChanOnly = new SlackSocketAdapter(
			{
				id: "s-chan",
				name: "Slack ChanOnly",
				kind: "slack",
				mode: "socket",
				enabled: true,
				appToken: "xapp-1",
				botToken: "xoxb-1",
				allowedChannelIds: ["C_OPS"],
			},
			{
				fetchImpl: slackFetch,
				webSocketFactory: url => {
					const ws = new FakeChannelWebSocket(url);
					slackSockets.push(ws);
					return ws;
				},
				callbacks: { onMessage: m => void slackMsgs.push(m) },
			},
		);
		cleanups.push(() => slackChanOnly.stop());
		await slackChanOnly.start();
		slackSockets[1]!.emitOpen();
		slackSockets[1]!.emitMessage(
			JSON.stringify({
				type: "events_api",
				envelope_id: "e3",
				payload: {
					event_id: "ev3",
					event: { type: "message", channel_type: "im", channel: "D999", user: "U_OUTSIDER", text: "bypass" },
				},
			}),
		);

		// Discord & Feishu channel-only DM bypass checks
		const discordMsgs: InboundChannelMessage[] = [];
		const discordSockets: FakeChannelWebSocket[] = [];
		const { fetchImpl: discordFetch } = createMockFetch(
			() => new Response(JSON.stringify({ url: "wss://gateway.discord.gg" })),
		);
		const discordChanOnly = new DiscordGatewayAdapter(
			{
				id: "d-chan",
				name: "Discord ChanOnly",
				kind: "discord",
				mode: "gateway",
				enabled: true,
				botToken: "tok",
				allowedChannelIds: ["CHAN_OPS"],
			},
			{
				fetchImpl: discordFetch,
				webSocketFactory: url => {
					const ws = new FakeChannelWebSocket(url);
					discordSockets.push(ws);
					return ws;
				},
				callbacks: { onMessage: m => void discordMsgs.push(m) },
			},
		);
		cleanups.push(() => discordChanOnly.stop());
		await discordChanOnly.start();
		discordSockets[0]!.emitOpen();
		discordSockets[0]!.emitMessage(
			JSON.stringify({
				op: 0,
				s: 1,
				t: "MESSAGE_CREATE",
				d: { id: "dm-1", channel_id: "DM_STRANGER", author: { id: "U_STRANGER" }, content: "bypass" },
			}),
		);

		const feishuMsgs: InboundChannelMessage[] = [];
		const feishuSockets: FakeChannelWebSocket[] = [];
		const { fetchImpl: feishuFetch } = createMockFetch(
			() =>
				new Response(JSON.stringify({ code: 0, data: { URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=1" } })),
		);
		const feishuChanOnly = new FeishuWsAdapter(
			{
				id: "f-chan",
				name: "Feishu ChanOnly",
				kind: "feishu",
				mode: "ws",
				enabled: true,
				appId: "app",
				appSecret: "sec",
				allowedChatIds: ["oc_ops"],
			},
			{
				fetchImpl: feishuFetch,
				webSocketFactory: url => {
					const ws = new FakeChannelWebSocket(url);
					feishuSockets.push(ws);
					return ws;
				},
				callbacks: { onMessage: m => void feishuMsgs.push(m) },
			},
		);
		cleanups.push(() => feishuChanOnly.stop());
		await feishuChanOnly.start();
		feishuSockets[0]!.emitOpen();
		feishuSockets[0]!.emitMessage(
			encodePbbp2Frame({
				seqId: 1n,
				logId: 1n,
				service: 1,
				method: PBBP2_METHOD_DATA,
				headers: [{ key: "type", value: "event" }],
				payload: new TextEncoder().encode(
					JSON.stringify({
						header: { event_id: "f-dm-1", event_type: "im.message.receive_v1" },
						event: {
							sender: { sender_type: "user", sender_id: { open_id: "ou_stranger" } },
							message: {
								chat_id: "oc_dm_stranger",
								chat_type: "p2p",
								content: JSON.stringify({ text: "bypass" }),
							},
						},
					}),
				),
			}),
		);

		await Bun.sleep(25);
		expect(slackMsgs).toHaveLength(0);
		expect(slackActions).toHaveLength(0);
		expect(discordMsgs).toHaveLength(0);
		expect(feishuMsgs).toHaveLength(0);
	});

	test("RT4-03: validates dynamic WS URLs against SSRF/token theft and clears dead Discord resume_gateway_url to fall back to /gateway/bot", async () => {
		expect(isAllowedSlackWsUrl("wss://wss-primary.slack.com/link", "https://slack.com/api")).toBe(true);
		expect(isAllowedSlackWsUrl("wss://evil.example/steal", "https://slack.com/api")).toBe(false);
		expect(isAllowedSlackWsUrl("ws://slack.com/plain", "https://slack.com/api")).toBe(false);

		expect(isAllowedDiscordWsUrl("wss://gateway-us-east1.discord.gg", "https://discord.com/api/v10")).toBe(true);
		expect(isAllowedDiscordWsUrl("wss://attacker.evil/discord.gg", "https://discord.com/api/v10")).toBe(false);

		expect(isAllowedFeishuWsUrl("wss://msg-frontier.feishu.cn/ws/v2", "https://open.feishu.cn")).toBe(true);
		expect(isAllowedFeishuWsUrl("wss://evil.example/ws", "https://open.feishu.cn")).toBe(false);

		// Dead resume_gateway_url closes before RESUMED -> next reconnect MUST clear resume_gateway_url and call /gateway/bot again!
		const sockets: FakeChannelWebSocket[] = [];
		let gatewayFetches = 0;
		const { fetchImpl } = createMockFetch(req => {
			if (req.url.endsWith("/gateway/bot")) {
				gatewayFetches += 1;
				return new Response(JSON.stringify({ url: "wss://gateway.discord.gg" }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});

		const adapter = new DiscordGatewayAdapter(
			{
				id: "d-resume-fallback",
				name: "Discord Resume Fallback",
				kind: "discord",
				mode: "gateway",
				enabled: true,
				botToken: "tok",
				allowedUserIds: ["u1"],
			},
			{
				fetchImpl,
				reconnectDelaysMs: [30],
				webSocketFactory: url => {
					const ws = new FakeChannelWebSocket(url, false);
					sockets.push(ws);
					return ws;
				},
			},
		);
		cleanups.push(() => adapter.stop());

		await adapter.start();
		expect(gatewayFetches).toBe(1);
		sockets[0]!.emitOpen();
		sockets[0]!.emitMessage(
			JSON.stringify({
				op: 0,
				s: 5,
				t: "READY",
				d: { session_id: "s-1", resume_gateway_url: "wss://dead-edge.discord.gg", user: { id: "B1" } },
			}),
		);

		// Trigger reconnect -> dials dead-edge.discord.gg, which closes before open/RESUMED
		sockets[0]!.emitMessage(JSON.stringify({ op: 7 }));
		await Bun.sleep(240);
		expect(sockets[1]?.url).toContain("wss://dead-edge.discord.gg");
		sockets[1]!.emitClose(1006, "Edge died");

		// Next reconnect MUST clear #resumeGatewayUrl and re-fetch GET /gateway/bot!
		await Bun.sleep(100);
		expect(gatewayFetches).toBe(2);
		expect(sockets[2]?.url).toContain("wss://gateway.discord.gg");
	});

	test("Wave-4.5: createDefaultChannelWebSocket passes HTTP/HTTPS proxy option, skips socks5/NO_PROXY, and bot-host proxy fetch honors PI_PROXY", async () => {
		const wsCalls: Array<{ url: string; options?: { proxy?: string } }> = [];
		class RecordingWebSocket extends FakeChannelWebSocket {
			constructor(url: string, options?: { proxy?: string }) {
				super(url, false);
				wsCalls.push({ url, options });
			}
		}
		const RecordingCtor: BunWebSocketConstructor = RecordingWebSocket;

		// 1) PI_PROXY wins over HTTPS_PROXY and passes `{ proxy }`
		createDefaultChannelWebSocket(
			"wss://gateway.discord.gg/?v=10&encoding=json",
			{
				PI_PROXY: "http://127.0.0.1:7890",
				HTTPS_PROXY: "http://127.0.0.1:7891",
			},
			RecordingCtor,
		);
		expect(wsCalls.at(-1)).toEqual({
			url: "wss://gateway.discord.gg/?v=10&encoding=json",
			options: { proxy: "http://127.0.0.1:7890" },
		});

		// 2) Unsupported socks5:// is skipped and falls back to HTTP/HTTPS or direct (no options)
		createDefaultChannelWebSocket(
			"wss://wss-primary.slack.com/link/?ticket=abc",
			{
				ALL_PROXY: "socks5://127.0.0.1:1080",
				HTTPS_PROXY: "socks5h://127.0.0.1:1080",
			},
			RecordingCtor,
		);
		expect(wsCalls.at(-1)).toEqual({
			url: "wss://wss-primary.slack.com/link/?ticket=abc",
			options: undefined,
		});

		// 3) NO_PROXY bypass omits `{ proxy }`
		createDefaultChannelWebSocket(
			"wss://msg-frontier.feishu.cn/ws/v2",
			{
				HTTPS_PROXY: "http://127.0.0.1:7890",
				NO_PROXY: ".feishu.cn,localhost",
			},
			RecordingCtor,
		);
		expect(wsCalls.at(-1)).toEqual({
			url: "wss://msg-frontier.feishu.cn/ws/v2",
			options: undefined,
		});

		// 3b) Non-Bun runtime (Electron/Node) must NOT pass Bun-only `{ proxy }` options object (#148 Finding #3)
		createDefaultChannelWebSocket(
			"wss://gateway.discord.gg/?v=10&encoding=json",
			{ PI_PROXY: "http://127.0.0.1:7890" },
			RecordingCtor,
			{ isBunRuntime: false },
		);
		expect(wsCalls.at(-1)).toEqual({
			url: "wss://gateway.discord.gg/?v=10&encoding=json",
			options: undefined,
		});

		// 4) bot-host global fetch proxy wrapper honors PI_PROXY, respects NO_PROXY, skips socks5, and keeps explicit init.proxy
		const fetchCalls: Array<{ input: string; proxy?: unknown }> = [];
		const baseFetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit & { proxy?: unknown }): Promise<Response> => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				fetchCalls.push({ input: url, proxy: init?.proxy });
				return new Response("ok", { status: 200 });
			},
			{ preconnect: () => {} },
		) as unknown as typeof globalThis.fetch;

		const wrapped = createBotHostProxyFetch(baseFetch, {
			PI_PROXY: "http://127.0.0.1:7890",
			ALL_PROXY: "socks5://127.0.0.1:1080",
			NO_PROXY: "127.0.0.1,localhost,.internal",
		});

		await wrapped("https://api.telegram.org/bot123/getMe");
		expect(fetchCalls.at(-1)).toEqual({
			input: "https://api.telegram.org/bot123/getMe",
			proxy: "http://127.0.0.1:7890",
		});

		await wrapped("http://127.0.0.1:18780/health");
		expect(fetchCalls.at(-1)).toEqual({
			input: "http://127.0.0.1:18780/health",
			proxy: undefined,
		});

		await wrapped("https://api.telegram.org/bot123/getMe", {
			proxy: "http://custom-caller-proxy:9999",
		} as RequestInit);
		expect(fetchCalls.at(-1)).toEqual({
			input: "https://api.telegram.org/bot123/getMe",
			proxy: "http://custom-caller-proxy:9999",
		});

		// 5) sanitizeUnsupportedBotHostProxyEnv removes socks5:// while preserving HTTP/HTTPS proxies
		const mutableEnv: Record<string, string | undefined> = {
			ALL_PROXY: "socks5://127.0.0.1:1080",
			HTTP_PROXY: "http://127.0.0.1:7890",
			HTTPS_PROXY: "socks5h://127.0.0.1:1080",
			PI_PROXY: "https://proxy.example:8443",
		};
		sanitizeUnsupportedBotHostProxyEnv(mutableEnv);
		expect(mutableEnv.ALL_PROXY).toBeUndefined();
		expect(mutableEnv.HTTPS_PROXY).toBeUndefined();
		expect(mutableEnv.HTTP_PROXY).toBe("http://127.0.0.1:7890");
		expect(mutableEnv.PI_PROXY).toBe("https://proxy.example:8443");

		// 6) prepareBotHostProxyEnv with rewriteLoopbackForDocker rewrites 127.0.0.1/localhost/[::1] for Docker host container (#148 Finding #1)
		const dockerHostEnv: Record<string, string | undefined> = {
			HTTP_PROXY: "http://127.0.0.1:7890",
			HTTPS_PROXY: "http://localhost:7891",
			PI_PROXY: "http://[::1]:7892",
			ALL_PROXY: "socks5://127.0.0.1:1080",
		};
		prepareBotHostProxyEnv(dockerHostEnv, { rewriteLoopbackForDocker: true });
		expect(dockerHostEnv.HTTP_PROXY).toBe("http://host.docker.internal:7890");
		expect(dockerHostEnv.HTTPS_PROXY).toBe("http://host.docker.internal:7891");
		expect(dockerHostEnv.PI_PROXY).toBe("http://host.docker.internal:7892");
		expect(dockerHostEnv.ALL_PROXY).toBeUndefined();

		// 7) isRunningInsideDockerBackend detects Docker & Podman containers while never rewriting Native or bare-metal (#159 Finding #3)
		expect(isRunningInsideDockerBackend({}, p => p === "/.dockerenv")).toBe(true);
		expect(isRunningInsideDockerBackend({}, p => p === "/run/.containerenv")).toBe(true);
		expect(isRunningInsideDockerBackend({ OMP_BOT_BACKEND: "native" }, p => p === "/.dockerenv")).toBe(false);
		expect(isRunningInsideDockerBackend({ OMP_BOT_BACKEND: "docker" }, () => false)).toBe(false);
	});
});
