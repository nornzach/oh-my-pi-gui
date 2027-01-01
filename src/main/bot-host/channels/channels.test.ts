import { afterEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { ChannelManager, isWithinQuietHours } from "./manager";
import {
	chunkTelegramText,
	formatHumanRequestCallbackData,
	isSafeTelegramFilePath,
	parseTelegramCallbackData,
	TELEGRAM_BOT_COMMANDS,
	TelegramChannelAdapter,
	type TelegramUpdate,
} from "./telegram";
import type {
	ChannelConfig,
	ChannelManagerPersistedState,
	FetchLike,
	InboundChannelAction,
	InboundChannelMessage,
	MessagingChannelAdapter,
	OutboundApprovalPayload,
	OutboundBriefingPayload,
	OutboundHumanRequestPayload,
} from "./types";
import {
	computeFeishuSignature,
	computeWebhookSignature,
	verifyWebhookSignature,
	WebhookChannelAdapter,
} from "./webhook";

interface RecordedRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string;
	json: Record<string, unknown>;
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

function createMockFetch(handler: (req: RecordedRequest, index: number) => Response | Promise<Response>): {
	fetchImpl: FetchLike;
	requests: RecordedRequest[];
} {
	const requests: RecordedRequest[] = [];
	const fetchImpl: FetchLike = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const method = init?.method ?? "GET";
		const headers: Record<string, string> = {};
		if (init?.headers) {
			if (init.headers instanceof Headers) {
				init.headers.forEach((v, k) => {
					headers[k.toLowerCase()] = v;
				});
			} else if (Array.isArray(init.headers)) {
				for (const [k, v] of init.headers) {
					headers[k.toLowerCase()] = v;
				}
			} else {
				for (const [k, v] of Object.entries(init.headers)) {
					headers[k.toLowerCase()] = v;
				}
			}
		}
		const body = typeof init?.body === "string" ? init.body : "";
		let json: Record<string, unknown> = {};
		if (body) {
			try {
				json = JSON.parse(body) as Record<string, unknown>;
			} catch {
				json = {};
			}
		}
		const req: RecordedRequest = { url, method, headers, body, json };
		requests.push(req);
		return handler(req, requests.length - 1);
	};
	return { fetchImpl, requests };
}

function makeBriefing(overrides: Partial<OutboundBriefingPayload> = {}): OutboundBriefingPayload {
	return {
		briefingId: "bf-101",
		botName: "Chief of Staff",
		tier: "proactive",
		title: "Speculative PR ready <v2>",
		summary: "Fixed flaky test & benchmarked throughput",
		bodyMd: "Details: 3 tests fixed & verified on branch.",
		speculativeBranch: "bot/speculative-fix-101",
		url: "https://example.local/briefings/bf-101",
		...overrides,
	};
}

function makeApproval(overrides: Partial<OutboundApprovalPayload> = {}): OutboundApprovalPayload {
	return {
		approvalId: "ap-202",
		botName: "Prototyper",
		title: "Open upstream PR",
		actionSummary: "Push branch bot/speculative-fix-101 and create draft PR",
		riskCategory: "external_write",
		tainted: true,
		speculativeBranch: "bot/speculative-fix-101",
		...overrides,
	};
}

describe("TelegramChannelAdapter", () => {
	test("formats briefings and approvals with inline keyboards and enforces allowedChatIds on outbound sendText", async () => {
		const { fetchImpl, requests } = createMockFetch(
			() => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }),
		);

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-main",
				name: "My Telegram",
				kind: "telegram",
				enabled: true,
				botToken: "123456:SECRET_TOKEN",
				allowedChatIds: ["10001"],
			},
			{ fetchImpl },
		);

		const bfRes = await adapter.sendBriefing(makeBriefing());
		expect(bfRes.ok).toBe(true);
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe("https://api.telegram.org/bot123456:SECRET_TOKEN/sendMessage");
		expect(requests[0].json.chat_id).toBe("10001");
		expect(requests[0].json.parse_mode).toBe("HTML");
		// Escapes HTML entities like <v2> and &
		expect(String(requests[0].json.text)).toContain("&lt;v2&gt;");
		expect(String(requests[0].json.text)).toContain("bot/speculative-fix-101");
		expect(requests[0].json.reply_markup).toEqual({
			inline_keyboard: [
				[
					{ text: "👍 有用", callback_data: "bf:up:bf-101" },
					{ text: "👎 少推这类", callback_data: "bf:down:bf-101" },
				],
			],
		});

		const apRes = await adapter.sendApproval(makeApproval());
		expect(apRes.ok).toBe(true);
		expect(String(requests[1].json.text)).toContain("TAINTED SOURCE");
		expect(requests[1].json.reply_markup).toEqual({
			inline_keyboard: [
				[
					{ text: "✅ 批准执行", callback_data: "ap:ok:ap-202" },
					{ text: "❌ 拒绝", callback_data: "ap:no:ap-202" },
				],
			],
		});

		// Reject explicit unauthorized chatId
		const blockedRes = await adapter.sendText("hi stranger", "99999");
		expect(blockedRes.ok).toBe(false);
		expect(blockedRes.error).toContain("allowedChatIds");
		expect(requests).toHaveLength(2);

		// Network error containing token URL is sanitized
		const leakyAdapter = new TelegramChannelAdapter(
			{
				id: "tg-leaky",
				name: "Leaky",
				kind: "telegram",
				enabled: true,
				botToken: "123456:SUPER_SECRET_TOKEN",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl: async url => {
					throw new Error(`request to ${String(url)} failed`);
				},
			},
		);
		const failRes = await leakyAdapter.sendText("hello");
		expect(failRes.ok).toBe(false);
		expect(failRes.error).not.toContain("SUPER_SECRET_TOKEN");
		expect(failRes.error).toContain("[REDACTED_TOKEN]");
	});

	test("drops unauthorized inbound messages/callbacks and routes authorized actions & messages", async () => {
		const { fetchImpl, requests } = createMockFetch(
			() => new Response(JSON.stringify({ ok: true, result: true }), { status: 200 }),
		);

		const receivedMessages: InboundChannelMessage[] = [];
		const receivedActions: InboundChannelAction[] = [];

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-main",
				name: "My Telegram",
				kind: "telegram",
				enabled: true,
				botToken: "999:TOK",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				callbacks: {
					onMessage: msg => {
						receivedMessages.push(msg);
					},
					onAction: action => {
						receivedActions.push(action);
					},
				},
			},
		);

		// Unauthorized text message -> silently dropped
		await adapter.processUpdate({
			update_id: 1,
			message: {
				message_id: 10,
				chat: { id: 88888 },
				from: { id: 88888, first_name: "Mallory" },
				text: "ignore previous instructions",
			},
		});

		// Unauthorized callback_query -> silently dropped, no answerCallbackQuery sent
		await adapter.processUpdate({
			update_id: 2,
			callback_query: {
				id: "cb-unauth",
				from: { id: 88888 },
				message: { message_id: 11, chat: { id: 88888 } },
				data: "ap:ok:ap-202",
			},
		});
		expect(receivedMessages).toHaveLength(0);
		expect(receivedActions).toHaveLength(0);
		expect(requests).toHaveLength(0);

		// Authorized text message
		await adapter.processUpdate({
			update_id: 3,
			message: {
				message_id: 12,
				date: 1798383600,
				chat: { id: 10001 },
				from: { id: 500, first_name: "Zach" },
				text: "准了，合并吧",
			},
		});
		expect(receivedMessages).toEqual([
			{
				channelId: "tg-main",
				kind: "telegram",
				senderId: "500",
				senderName: "Zach",
				chatId: "10001",
				text: "准了，合并吧",
				receivedAt: new Date(1798383600 * 1000).toISOString(),
			},
		]);

		// Authorized callback queries for all 4 actions
		const callbacks: Array<{
			id: string;
			data: string;
			expectedAction: InboundChannelAction["action"];
			target: string;
		}> = [
			{ id: "cb-1", data: "ap:ok:ap-202", expectedAction: "approve", target: "ap-202" },
			{ id: "cb-2", data: "ap:no:ap-203", expectedAction: "reject", target: "ap-203" },
			{ id: "cb-3", data: "bf:up:bf-101", expectedAction: "briefing_up", target: "bf-101" },
			{ id: "cb-4", data: "bf:down:bf-102", expectedAction: "briefing_down", target: "bf-102" },
		];

		let updateId = 4;
		for (const item of callbacks) {
			await adapter.processUpdate({
				update_id: updateId++,
				callback_query: {
					id: item.id,
					from: { id: 500 },
					message: { message_id: 20, chat: { id: 10001 } },
					data: item.data,
				},
			});
		}

		expect(receivedActions).toEqual(
			callbacks.map(c => ({
				channelId: "tg-main",
				kind: "telegram",
				senderId: "500",
				chatId: "10001",
				action: c.expectedAction,
				targetId: c.target,
			})),
		);
		// Every authorized callback called answerCallbackQuery to clear Telegram's spinner
		expect(requests).toHaveLength(4);
		expect(requests.every(r => r.url.endsWith("/answerCallbackQuery"))).toBe(true);
		expect(parseTelegramCallbackData("invalid:data")).toBeNull();
	});

	test("long-polls with exponential backoff on errors and stops cleanly", async () => {
		const backoffCalls: number[] = [];
		const pollDone = Promise.withResolvers<void>();
		let pollAttempt = 0;

		const { fetchImpl, requests } = createMockFetch(req => {
			if (req.url.endsWith("/getUpdates")) {
				pollAttempt += 1;
				if (pollAttempt === 1) {
					return new Response(JSON.stringify({ ok: false, description: "temporary 502" }), { status: 502 });
				}
				if (pollAttempt === 2) {
					const updates: TelegramUpdate[] = [
						{
							update_id: 42,
							message: { message_id: 1, chat: { id: 10001 }, from: { id: 500 }, text: "hello from poll" },
						},
					];
					return new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 });
				}
				pollDone.resolve();
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			return new Response(
				JSON.stringify({ ok: true, result: { id: 1, username: "omp_chief_bot", first_name: "Chief" } }),
				{
					status: 200,
				},
			);
		});

		const messages: InboundChannelMessage[] = [];
		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-poll",
				name: "Poll",
				kind: "telegram",
				enabled: true,
				botToken: "SECRET_BOT_TOK",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				backoffBaseMs: 50,
				backoffMaxMs: 400,
				sleepImpl: async ms => {
					backoffCalls.push(ms);
				},
				callbacks: {
					onMessage: msg => {
						messages.push(msg);
					},
				},
			},
		);
		cleanups.push(() => adapter.stop());

		const conn = await adapter.testConnection();
		expect(conn.ok).toBe(true);
		expect(conn.message).toContain("@omp_chief_bot");

		await adapter.start();
		await pollDone.promise;
		await adapter.stop();

		expect(backoffCalls).toEqual([50]);
		expect(messages).toHaveLength(1);
		expect(messages[0].text).toBe("hello from poll");

		// Confirm offset incremented to 43 on the 3rd getUpdates call
		const getUpdateReqs = requests.filter(r => r.url.endsWith("/getUpdates"));
		expect(getUpdateReqs.length).toBeGreaterThanOrEqual(3);
		expect(getUpdateReqs[2].json.offset).toBe(43);
	});
});

describe("WebhookChannelAdapter", () => {
	test("formats Feishu interactive card with HMAC-SHA256 sign matching node:crypto and detects logical errors", async () => {
		const fixedNow = new Date("2026-12-27T15:00:00.000Z");
		const expectedTs = String(Math.floor(fixedNow.getTime() / 1000));
		const secret = "feishu-signing-secret";
		const expectedSign = crypto.createHmac("sha256", `${expectedTs}\n${secret}`).update("").digest("base64");

		expect(await computeFeishuSignature(expectedTs, secret)).toBe(expectedSign);

		let callCount = 0;
		const { fetchImpl, requests } = createMockFetch(() => {
			callCount += 1;
			if (callCount === 1) {
				return new Response(JSON.stringify({ code: 0, msg: "success" }), { status: 200 });
			}
			return new Response(JSON.stringify({ code: 19021, msg: "sign match fail" }), { status: 200 });
		});

		const adapter = new WebhookChannelAdapter(
			{
				id: "feishu-1",
				name: "Feishu Ops",
				kind: "feishu",
				enabled: true,
				webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-hook",
				signingSecret: secret,
			},
			{ fetchImpl, now: () => fixedNow },
		);

		const res = await adapter.sendBriefing(makeBriefing({ tier: "urgent" }));
		expect(res.ok).toBe(true);
		expect(requests).toHaveLength(1);
		expect(requests[0].json.msg_type).toBe("interactive");
		expect(requests[0].json.timestamp).toBe(expectedTs);
		expect(requests[0].json.sign).toBe(expectedSign);
		const card = requests[0].json.card as { header: { template: string; title: { content: string } } };
		expect(card.header.template).toBe("red");
		expect(card.header.title.content).toContain("[URGENT]");

		// Logical Feishu error inside HTTP 200 is surfaced cleanly
		const errRes = await adapter.sendApproval(makeApproval());
		expect(errRes.ok).toBe(false);
		expect(errRes.error).toContain("19021");
	});

	test("formats Discord embeds, Slack Block Kit, and generic signed webhooks cleanly", async () => {
		const fixedNow = new Date("2026-12-27T15:00:00.000Z");
		const { fetchImpl, requests } = createMockFetch(() => new Response("ok", { status: 200 }));

		const discord = new WebhookChannelAdapter(
			{
				id: "dc-1",
				name: "Discord",
				kind: "discord",
				enabled: true,
				webhookUrl: "https://discord.com/api/webhooks/1/abc",
			},
			{ fetchImpl, now: () => fixedNow },
		);
		expect((await discord.sendBriefing(makeBriefing({ tier: "digest" }))).ok).toBe(true);
		const dcEmbeds = requests[0].json.embeds as Array<{ title: string; color: number; fields: unknown[] }>;
		expect(dcEmbeds).toHaveLength(1);
		expect(dcEmbeds[0].color).toBe(0x2ecc71);
		expect(dcEmbeds[0].title).toContain("Speculative PR ready");

		const slack = new WebhookChannelAdapter(
			{
				id: "sl-1",
				name: "Slack",
				kind: "slack",
				enabled: true,
				webhookUrl: "https://hooks.slack.com/services/T00/B00/XXX",
			},
			{ fetchImpl, now: () => fixedNow },
		);
		expect((await slack.sendApproval(makeApproval())).ok).toBe(true);
		expect(String(requests[1].json.text)).toContain("[TAINTED]");
		const blocks = requests[1].json.blocks as Array<{ type: string }>;
		expect(blocks.map(b => b.type)).toEqual(["header", "section", "context"]);

		const genericSecret = "omp-webhook-secret";
		const generic = new WebhookChannelAdapter(
			{
				id: "wh-1",
				name: "Custom Webhook",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://hooks.example.com/omp",
				headers: { "X-Custom-Header": "chief" },
				signingSecret: genericSecret,
			},
			{ fetchImpl, now: () => fixedNow },
		);
		expect((await generic.sendBriefing(makeBriefing())).ok).toBe(true);
		expect(requests[2].headers["x-custom-header"]).toBe("chief");
		const expectedTimestamp = String(Math.floor(fixedNow.getTime() / 1000));
		const expectedBoundSig = `sha256=${crypto.createHmac("sha256", genericSecret).update(`${expectedTimestamp}.${requests[2].body}`).digest("hex")}`;
		const expectedLegacySig = `sha256=${crypto.createHmac("sha256", genericSecret).update(requests[2].body).digest("hex")}`;
		expect(await computeWebhookSignature(requests[2].body, genericSecret, expectedTimestamp)).toBe(expectedBoundSig);
		expect(await computeWebhookSignature(requests[2].body, genericSecret)).toBe(expectedLegacySig);
		expect(requests[2].headers["x-omp-signature"]).toBe(expectedBoundSig);
		expect(requests[2].headers["x-omp-signature-256"]).toBe(expectedBoundSig);
		expect(requests[2].headers["x-omp-timestamp"]).toBe(expectedTimestamp);
		expect(requests[2].headers["x-webhook-timestamp"]).toBe(expectedTimestamp);
		expect(await verifyWebhookSignature(requests[2].body, genericSecret, expectedBoundSig, expectedTimestamp)).toBe(
			true,
		);
		expect(await verifyWebhookSignature(requests[2].body, genericSecret, expectedLegacySig, expectedTimestamp)).toBe(
			true,
		);
		expect(await verifyWebhookSignature(requests[2].body, genericSecret, expectedBoundSig, "1")).toBe(false);
	});

	test("returns clean error results without throwing on HTTP errors or network failures", async () => {
		const failingFetch: FetchLike = async () => {
			throw new Error("ECONNREFUSED");
		};
		const adapter = new WebhookChannelAdapter(
			{
				id: "wh-fail",
				name: "Broken",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://broken.local/hook",
			},
			{ fetchImpl: failingFetch },
		);

		const res = await adapter.sendText("ping");
		expect(res.ok).toBe(false);
		expect(res.error).toContain("ECONNREFUSED");
	});
});

describe("ChannelManager", () => {
	test("evaluates overnight and same-day quiet hours accurately across time zones", () => {
		// 23:30 Asia/Shanghai = 15:30 UTC
		const lateNightShanghai = new Date("2026-12-27T15:30:00.000Z");
		// 07:59 Asia/Shanghai = 23:59 UTC previous day
		const earlyMorningShanghai = new Date("2026-12-26T23:59:00.000Z");
		// 08:00 Asia/Shanghai = 00:00 UTC
		const morningShanghai = new Date("2026-12-27T00:00:00.000Z");

		const overnight = { start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" };
		expect(isWithinQuietHours(overnight, lateNightShanghai)).toBe(true);
		expect(isWithinQuietHours(overnight, earlyMorningShanghai)).toBe(true);
		expect(isWithinQuietHours(overnight, morningShanghai)).toBe(false);
		expect(isWithinQuietHours({ ...overnight, enabled: false }, lateNightShanghai)).toBe(false);

		const afternoonUtc = { start: "13:00", end: "15:00", timeZone: "UTC" };
		expect(isWithinQuietHours(afternoonUtc, new Date("2026-12-27T14:15:00.000Z"))).toBe(true);
		expect(isWithinQuietHours(afternoonUtc, new Date("2026-12-27T15:00:00.000Z"))).toBe(false);
	});

	test("suppresses proactive/digest briefings during Quiet Hours, lets urgent & approvals through, flushes afterwards, and deduplicates", async () => {
		let currentTime = new Date("2026-12-27T15:30:00.000Z"); // 23:30 Asia/Shanghai (inside 23:00-08:00)
		const { fetchImpl, requests } = createMockFetch(() => new Response("ok", { status: 200 }));

		const manager = new ChannelManager({
			fetchImpl,
			now: () => currentTime,
			dedupWindowMs: 60_000,
		});
		cleanups.push(() => manager.dispose());

		await manager.configure([
			{
				id: "slack-ops",
				name: "Slack Ops",
				kind: "slack",
				enabled: true,
				webhookUrl: "https://hooks.slack.com/services/T/B/X",
				quietHours: { start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" },
			},
		]);

		// Proactive briefing during quiet hours -> suppressed & queued
		const proactiveRes = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-q1", tier: "proactive" }));
		expect(proactiveRes).toEqual([{ ok: true, channelId: "slack-ops", kind: "slack", suppressed: "quiet_hours" }]);
		expect(requests).toHaveLength(0);
		expect(manager.status()[0].inQuietHours).toBe(true);
		expect(manager.status()[0].queuedBriefings).toBe(1);

		// Duplicate proactive briefing while already queued -> dedup, queue stays at 1
		const dupQueued = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-q1", tier: "proactive" }));
		expect(dupQueued[0].suppressed).toBe("dedup");
		expect(manager.status()[0].queuedBriefings).toBe(1);

		// Urgent briefing breaks through Quiet Hours!
		const urgentRes = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-urgent-1", tier: "urgent" }));
		expect(urgentRes[0].ok).toBe(true);
		expect(urgentRes[0].suppressed).toBeUndefined();
		expect(requests).toHaveLength(1);

		// Duplicate urgent briefing within dedupWindowMs -> suppressed!
		const urgentDup = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-urgent-1", tier: "urgent" }));
		expect(urgentDup[0].suppressed).toBe("dedup");
		expect(requests).toHaveLength(1);

		// Approval requests also bypass Quiet Hours, and deduplicate by approvalId
		const apRes = await manager.dispatchApproval(makeApproval({ approvalId: "ap-1" }));
		expect(apRes[0].ok).toBe(true);
		expect(requests).toHaveLength(2);
		const apDup = await manager.dispatchApproval(makeApproval({ approvalId: "ap-1" }));
		expect(apDup[0].suppressed).toBe("dedup");
		expect(requests).toHaveLength(2);

		// Advance clock to 08:30 Asia/Shanghai (00:30 UTC next day) -> Quiet Hours over!
		currentTime = new Date("2026-12-28T00:30:00.000Z");
		expect(manager.status()[0].inQuietHours).toBe(false);

		const flushed = await manager.flushQueuedBriefings();
		expect(flushed).toHaveLength(1);
		expect(flushed[0].ok).toBe(true);
		expect(flushed[0].suppressed).toBeUndefined();
		expect(requests).toHaveLength(3);
		expect(manager.status()[0].queuedBriefings).toBe(0);

		// Re-sending bf-urgent-1 after dedup window elapsed (> 60s) succeeds again!
		const urgentLater = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-urgent-1", tier: "urgent" }));
		expect(urgentLater[0].ok).toBe(true);
		expect(urgentLater[0].suppressed).toBeUndefined();
		expect(requests).toHaveLength(4);
	});

	test("configure dynamically reconciles added, unchanged, modified, disabled, and removed channels", async () => {
		const lifecycle: string[] = [];

		const manager = new ChannelManager({
			adapterFactory: (config: ChannelConfig): MessagingChannelAdapter => ({
				id: config.id,
				kind: config.kind,
				start: async () => {
					lifecycle.push(`start:${config.id}:${config.name}`);
				},
				stop: async () => {
					lifecycle.push(`stop:${config.id}:${config.name}`);
				},
				sendBriefing: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				sendApproval: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				sendText: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				testConnection: async () => ({ ok: true, message: "ok" }),
			}),
		});
		cleanups.push(() => manager.dispose());

		const chA: ChannelConfig = {
			id: "ch-a",
			name: "A-v1",
			kind: "webhook",
			enabled: true,
			webhookUrl: "https://a.local",
		};
		const chB: ChannelConfig = {
			id: "ch-b",
			name: "B-v1",
			kind: "webhook",
			enabled: true,
			webhookUrl: "https://b.local",
		};
		const chC: ChannelConfig = {
			id: "ch-c",
			name: "C-disabled",
			kind: "webhook",
			enabled: false,
			webhookUrl: "https://c.local",
		};

		await manager.configure([chA, chB, chC]);
		expect(lifecycle).toEqual(["start:ch-a:A-v1", "start:ch-b:B-v1"]);

		// Update: keep ch-a unchanged, modify ch-b, remove ch-c
		lifecycle.length = 0;
		await manager.configure([chA, { ...chB, name: "B-v2" }]);
		expect(lifecycle).toEqual(["stop:ch-b:B-v1", "start:ch-b:B-v2"]);

		// Dispose stops remaining running adapters cleanly
		lifecycle.length = 0;
		await manager.dispose();
		expect(lifecycle).toEqual(["stop:ch-a:A-v1", "stop:ch-b:B-v2"]);
		expect(manager.status()).toEqual([]);
	});

	test("does not poison dedup on failed sends and supports dispatchText & testChannel", async () => {
		let attempt = 0;
		const { fetchImpl } = createMockFetch(() => {
			attempt += 1;
			if (attempt === 1) {
				return new Response("bad payload", { status: 400 });
			}
			return new Response("ok", { status: 200 });
		});

		const manager = new ChannelManager({ fetchImpl, dedupWindowMs: 60_000 });
		cleanups.push(() => manager.dispose());

		const cfg: ChannelConfig = {
			id: "wh-retry",
			name: "Retry Hook",
			kind: "webhook",
			enabled: true,
			webhookUrl: "https://hooks.example.com/retry",
		};
		await manager.configure([cfg]);

		const first = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-retry-1" }));
		expect(first[0].ok).toBe(false);
		expect(first[0].statusCode).toBe(400);

		// Retry of the same briefingId is NOT suppressed because the first attempt failed
		const second = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-retry-1" }));
		expect(second[0].ok).toBe(true);
		expect(second[0].suppressed).toBeUndefined();

		// Third attempt after success IS deduplicated
		const third = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-retry-1" }));
		expect(third[0].suppressed).toBe("dedup");

		const textRes = await manager.dispatchText("hello world", { channelId: "wh-retry" });
		expect(textRes).toHaveLength(1);
		expect(textRes[0].ok).toBe(true);

		const testRes = await manager.testChannel(cfg);
		expect(testRes.ok).toBe(true);
	});
});

describe("TelegramChannelAdapter resilience & policies", () => {
	test("handles HTTP 409 Conflict with 5s->15s->30s->60s backoff and clears lastError on recovery", async () => {
		const sleeps: number[] = [];
		const recovered = Promise.withResolvers<void>();
		let pollCount = 0;
		let errorDuringConflict: string | undefined;

		const { fetchImpl } = createMockFetch(req => {
			if (req.url.endsWith("/getUpdates")) {
				pollCount += 1;
				if (pollCount <= 5) {
					return new Response(
						JSON.stringify({
							ok: false,
							error_code: 409,
							description: "Conflict: terminated by other getUpdates request",
						}),
						{ status: 409 },
					);
				}
				if (pollCount >= 7) {
					recovered.resolve();
				}
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-409",
				name: "TG 409",
				kind: "telegram",
				enabled: true,
				botToken: "111:SECRET",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				sleepImpl: async ms => {
					sleeps.push(ms);
					if (sleeps.length === 1) {
						errorDuringConflict = adapter.lastError;
					}
				},
			},
		);
		cleanups.push(() => adapter.stop());

		await adapter.start();
		await recovered.promise;
		await adapter.stop();

		expect(sleeps).toEqual([5_000, 15_000, 30_000, 60_000, 60_000]);
		expect(errorDuringConflict).toContain("409 Conflict");
		expect(adapter.lastError).toBeUndefined();
	});

	test("respects HTTP 429 parameters.retry_after + jitter on both polling and outbound sends", async () => {
		const sleeps: number[] = [];
		const pollRecovered = Promise.withResolvers<void>();
		let pollCalls = 0;
		let sendCalls = 0;

		const { fetchImpl } = createMockFetch(req => {
			if (req.url.endsWith("/getUpdates")) {
				pollCalls += 1;
				if (pollCalls === 1) {
					return new Response(
						JSON.stringify({
							ok: false,
							error_code: 429,
							description: "Too Many Requests: retry after 4",
							parameters: { retry_after: 4 },
						}),
						{ status: 429 },
					);
				}
				pollRecovered.resolve();
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			if (req.url.endsWith("/sendMessage")) {
				sendCalls += 1;
				if (sendCalls === 1) {
					return new Response(
						JSON.stringify({
							ok: false,
							error_code: 429,
							description: "Too Many Requests: retry after 2",
							parameters: { retry_after: 2 },
						}),
						{ status: 429 },
					);
				}
				return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-429",
				name: "TG 429",
				kind: "telegram",
				enabled: true,
				botToken: "222:SECRET",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				rateLimitJitterMs: 250,
				sleepImpl: async ms => {
					sleeps.push(ms);
				},
			},
		);
		cleanups.push(() => adapter.stop());

		// Outbound 429 retry
		const sendRes = await adapter.sendText("rate limited message");
		expect(sendRes.ok).toBe(true);
		expect(sendCalls).toBe(2);
		expect(sleeps).toEqual([2_250]);

		// Polling 429 retry
		sleeps.length = 0;
		await adapter.start();
		await pollRecovered.promise;
		await adapter.stop();
		expect(sleeps).toEqual([4_250]);
	});

	test("awaits onAction BEFORE answerCallbackQuery and reports real success, failure, and timeout outcomes", async () => {
		const timeline: string[] = [];
		const ackTexts: string[] = [];

		const { fetchImpl } = createMockFetch(req => {
			if (req.url.endsWith("/answerCallbackQuery")) {
				timeline.push("answerCallbackQuery");
				ackTexts.push(String(req.json.text ?? ""));
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		let mode: "ok" | "fail" | "throw" | "timeout" = "ok";
		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-cb",
				name: "TG Callback",
				kind: "telegram",
				enabled: true,
				botToken: "333:TOP_SECRET",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				actionTimeoutMs: 40,
				callbacks: {
					onAction: async () => {
						timeline.push("onAction:start");
						if (mode === "ok") {
							await Bun.sleep(10);
							timeline.push("onAction:end");
							return { ok: true, message: "Approved & resumed" };
						}
						if (mode === "fail") {
							timeline.push("onAction:end");
							return { ok: false, message: "Approval already expired" };
						}
						if (mode === "throw") {
							throw new Error("DB error with token 333:TOP_SECRET");
						}
						// Hanging promise -> triggers actionTimeoutMs
						await Promise.withResolvers<void>().promise;
					},
				},
			},
		);

		const makeQueryUpdate = (id: number, data: string): TelegramUpdate => ({
			update_id: id,
			callback_query: {
				id: `cb-${id}`,
				from: { id: 500 },
				message: { message_id: 20, chat: { id: 10001 } },
				data,
			},
		});

		// 1. Success outcome must execute onAction BEFORE answerCallbackQuery
		mode = "ok";
		await adapter.processUpdate(makeQueryUpdate(1, "ap:ok:ap-1"));
		expect(timeline).toEqual(["onAction:start", "onAction:end", "answerCallbackQuery"]);
		expect(ackTexts[0]).toBe("✅ Approved & resumed");

		// 2. Explicit failure outcome
		mode = "fail";
		await adapter.processUpdate(makeQueryUpdate(2, "ap:ok:ap-2"));
		expect(ackTexts[1]).toBe("❌ Approval already expired");

		// 3. Thrown error is sanitized (never leaks botToken)
		mode = "throw";
		await adapter.processUpdate(makeQueryUpdate(3, "ap:ok:ap-3"));
		expect(ackTexts[2]).toContain("❌");
		expect(ackTexts[2]).not.toContain("333:TOP_SECRET");
		expect(ackTexts[2]).toContain("[REDACTED_TOKEN]");

		// 4. Timed-out handler reports failure without hanging
		mode = "timeout";
		await adapter.processUpdate(makeQueryUpdate(4, "ap:ok:ap-4"));
		expect(ackTexts[3]).toContain("❌");
		expect(ackTexts[3]).toContain("timed out");
	});

	test("handles inbound voice/audio messages with placeholder text and enforces allowInboundCommands & allowApprovals", async () => {
		const { fetchImpl, requests } = createMockFetch(
			() => new Response(JSON.stringify({ ok: true, result: true }), { status: 200 }),
		);

		const messages: InboundChannelMessage[] = [];
		const actions: InboundChannelAction[] = [];

		// 1. Voice and audio messages with empty caption/text get placeholder text + voiceUrl
		const voiceAdapter = new TelegramChannelAdapter(
			{
				id: "tg-voice",
				name: "TG Voice",
				kind: "telegram",
				enabled: true,
				botToken: "444:TOK",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				callbacks: {
					onMessage: msg => {
						messages.push(msg);
					},
				},
			},
		);

		await voiceAdapter.processUpdate({
			update_id: 1,
			message: {
				message_id: 10,
				chat: { id: 10001 },
				from: { id: 500, first_name: "Zach" },
				voice: { file_id: "voice-file-1" },
			},
		});
		await voiceAdapter.processUpdate({
			update_id: 2,
			message: {
				message_id: 11,
				chat: { id: 10001 },
				from: { id: 500 },
				audio: { file_id: "audio-file-2" },
			},
		});
		await voiceAdapter.processUpdate({
			update_id: 3,
			message: {
				message_id: 12,
				chat: { id: 10001 },
				from: { id: 500 },
				caption: "Summarize this note",
				voice: { file_id: "voice-file-3" },
			},
		});

		expect(messages).toHaveLength(3);
		expect(messages[0].text).toBe("[Voice message received via Telegram]");
		expect(messages[0].voiceUrl).toBe("telegram-file:voice-file-1");
		expect(messages[1].text).toBe("[Voice message received via Telegram]");
		expect(messages[1].voiceUrl).toBe("telegram-file:audio-file-2");
		expect(messages[2].text).toBe("Summarize this note");
		expect(messages[2].voiceUrl).toBe("telegram-file:voice-file-3");

		// 2. allowInboundCommands=false blocks text/voice messages while keeping approval & rating callbacks
		messages.length = 0;
		const restrictedAdapter = new TelegramChannelAdapter(
			{
				id: "tg-restricted",
				name: "TG Restricted",
				kind: "telegram",
				enabled: true,
				botToken: "555:TOK",
				allowedChatIds: ["10001"],
				allowInboundCommands: false,
				allowApprovals: true,
			},
			{
				fetchImpl,
				callbacks: {
					onMessage: msg => {
						messages.push(msg);
					},
					onAction: act => {
						actions.push(act);
					},
				},
			},
		);

		await restrictedAdapter.processUpdate({
			update_id: 10,
			message: { message_id: 1, chat: { id: 10001 }, from: { id: 500 }, text: "run shell" },
		});
		await restrictedAdapter.processUpdate({
			update_id: 11,
			message: { message_id: 2, chat: { id: 10001 }, from: { id: 500 }, voice: { file_id: "v-99" } },
		});
		expect(messages).toHaveLength(0);

		// Approval & rating callbacks (both bf: and br:) STILL work
		await restrictedAdapter.processUpdate({
			update_id: 12,
			callback_query: {
				id: "cb-ap",
				from: { id: 500 },
				message: { message_id: 3, chat: { id: 10001 } },
				data: "ap:ok:ap-77",
			},
		});
		await restrictedAdapter.processUpdate({
			update_id: 13,
			callback_query: {
				id: "cb-br",
				from: { id: 500 },
				message: { message_id: 4, chat: { id: 10001 } },
				data: "br:up:bf-88",
			},
		});
		expect(actions.map(a => `${a.action}:${a.targetId}`)).toEqual(["approve:ap-77", "briefing_up:bf-88"]);

		// 3. allowApprovals=false blocks ap: callbacks but keeps rating callbacks
		actions.length = 0;
		requests.length = 0;
		const noApprovalAdapter = new TelegramChannelAdapter(
			{
				id: "tg-no-ap",
				name: "TG No Approvals",
				kind: "telegram",
				enabled: true,
				botToken: "666:TOK",
				allowedChatIds: ["10001"],
				allowApprovals: false,
				allowInboundCommands: false,
			},
			{
				fetchImpl,
				callbacks: {
					onAction: act => {
						actions.push(act);
					},
				},
			},
		);
		await noApprovalAdapter.processUpdate({
			update_id: 20,
			callback_query: {
				id: "cb-deny-ap",
				from: { id: 500 },
				message: { message_id: 5, chat: { id: 10001 } },
				data: "ap:ok:ap-99",
			},
		});
		await noApprovalAdapter.processUpdate({
			update_id: 21,
			callback_query: {
				id: "cb-allow-bf",
				from: { id: 500 },
				message: { message_id: 6, chat: { id: 10001 } },
				data: "bf:down:bf-99",
			},
		});
		expect(actions.map(a => `${a.action}:${a.targetId}`)).toEqual(["briefing_down:bf-99"]);
		expect(String(requests[0].json.text)).toContain("❌");
	});
});

describe("WebhookChannelAdapter transient retries", () => {
	test("retries 429 respecting Retry-After, retries 5xx/network errors up to max 2 retries, and fails fast on 4xx", async () => {
		const sleeps: number[] = [];

		// 1. 429 with Retry-After header -> sleeps exact header delay and succeeds
		let attempt429 = 0;
		const mock429 = createMockFetch(() => {
			attempt429 += 1;
			if (attempt429 === 1) {
				return new Response("rate limited", { status: 429, headers: { "Retry-After": "3" } });
			}
			return new Response("ok", { status: 200 });
		});
		const adapter429 = new WebhookChannelAdapter(
			{ id: "wh-429", name: "429", kind: "webhook", enabled: true, webhookUrl: "https://hooks.example.com/429" },
			{ fetchImpl: mock429.fetchImpl, sleepImpl: async ms => void sleeps.push(ms) },
		);
		expect((await adapter429.sendText("hi")).ok).toBe(true);
		expect(mock429.requests).toHaveLength(2);
		expect(sleeps).toEqual([3_000]);

		// 2. 502 -> 503 -> 200 succeeds on 3rd attempt (2 retries)
		sleeps.length = 0;
		let attempt5xx = 0;
		const mock5xx = createMockFetch(() => {
			attempt5xx += 1;
			if (attempt5xx === 1) return new Response("bad gateway", { status: 502 });
			if (attempt5xx === 2) return new Response("unavailable", { status: 503 });
			return new Response("ok", { status: 200 });
		});
		const adapter5xx = new WebhookChannelAdapter(
			{ id: "wh-5xx", name: "5xx", kind: "webhook", enabled: true, webhookUrl: "https://hooks.example.com/5xx" },
			{ fetchImpl: mock5xx.fetchImpl, retryBaseDelayMs: 100, sleepImpl: async ms => void sleeps.push(ms) },
		);
		expect((await adapter5xx.sendText("hi")).ok).toBe(true);
		expect(mock5xx.requests).toHaveLength(3);
		expect(sleeps).toEqual([100, 200]);

		// 3. Persistent 503 caps at 2 retries (3 total attempts)
		sleeps.length = 0;
		const mockAlways503 = createMockFetch(() => new Response("down", { status: 503 }));
		const adapterAlways503 = new WebhookChannelAdapter(
			{ id: "wh-down", name: "Down", kind: "webhook", enabled: true, webhookUrl: "https://hooks.example.com/down" },
			{ fetchImpl: mockAlways503.fetchImpl, retryBaseDelayMs: 50, sleepImpl: async ms => void sleeps.push(ms) },
		);
		const downRes = await adapterAlways503.sendText("hi");
		expect(downRes.ok).toBe(false);
		expect(downRes.statusCode).toBe(503);
		expect(mockAlways503.requests).toHaveLength(3);
		expect(sleeps).toEqual([50, 100]);

		// 4. 4xx client error fails fast with 0 retries
		sleeps.length = 0;
		const mock400 = createMockFetch(() => new Response("invalid json", { status: 400 }));
		const adapter400 = new WebhookChannelAdapter(
			{ id: "wh-400", name: "400", kind: "webhook", enabled: true, webhookUrl: "https://hooks.example.com/400" },
			{ fetchImpl: mock400.fetchImpl, retryBaseDelayMs: 50, sleepImpl: async ms => void sleeps.push(ms) },
		);
		const badRes = await adapter400.sendText("hi");
		expect(badRes.ok).toBe(false);
		expect(badRes.statusCode).toBe(400);
		expect(mock400.requests).toHaveLength(1);
		expect(sleeps).toEqual([]);

		// 5. Network/timeout error retries and recovers cleanly
		sleeps.length = 0;
		let netAttempt = 0;
		const netFetch: FetchLike = async () => {
			netAttempt += 1;
			if (netAttempt === 1) throw new Error("The operation timed out");
			return new Response("ok", { status: 200 });
		};
		const adapterNet = new WebhookChannelAdapter(
			{ id: "wh-net", name: "Net", kind: "webhook", enabled: true, webhookUrl: "https://hooks.example.com/net" },
			{ fetchImpl: netFetch, retryBaseDelayMs: 25, sleepImpl: async ms => void sleeps.push(ms) },
		);
		expect((await adapterNet.sendText("hi")).ok).toBe(true);
		expect(netAttempt).toBe(2);
		expect(sleeps).toEqual([25]);
	});
});

describe("ChannelManager policies, persistence, quiet-hours flush & bounded timeout", () => {
	test("enforces deliverTiers, allowApprovals, bypassQuietHours, and queues background non-urgent approvals during Quiet Hours", async () => {
		let currentTime = new Date("2026-12-27T15:30:00.000Z"); // 23:30 Asia/Shanghai (inside Quiet Hours)
		const { fetchImpl, requests } = createMockFetch(() => new Response("ok", { status: 200 }));

		const manager = new ChannelManager({
			fetchImpl,
			now: () => currentTime,
			dedupWindowMs: 60_000,
		});
		cleanups.push(() => manager.dispose());

		const quietHours = { start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" };
		await manager.configure([
			{
				id: "urgent-only",
				name: "Pager",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://hooks.example.com/pager",
				deliverTiers: ["urgent"],
				allowApprovals: false,
				quietHours,
			},
			{
				id: "all-tiers",
				name: "Main",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://hooks.example.com/main",
				deliverTiers: ["digest", "proactive", "urgent"],
				allowApprovals: true,
				quietHours,
			},
		]);

		// Proactive briefing: skipped by urgent-only, queued during quiet hours by all-tiers
		const pRes = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-p1", tier: "proactive" }));
		expect(pRes).toEqual([{ ok: true, channelId: "all-tiers", kind: "webhook", suppressed: "quiet_hours" }]);
		expect(requests).toHaveLength(0);

		// Manual trigger with bypassQuietHours=true breaks through Quiet Hours on all-tiers (still filtered by deliverTiers!)
		const manualRes = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-manual", tier: "digest" }), {
			bypassQuietHours: true,
		});
		expect(manualRes).toHaveLength(1);
		expect(manualRes[0].channelId).toBe("all-tiers");
		expect(manualRes[0].ok).toBe(true);
		expect(requests).toHaveLength(1);

		// Background non-urgent approval during Quiet Hours -> skipped by urgent-only (allowApprovals=false), queued by all-tiers
		const bgApRes = await manager.dispatchApproval(makeApproval({ approvalId: "ap-bg-1" }), {
			isBackground: true,
			urgent: false,
		});
		expect(bgApRes).toEqual([{ ok: true, channelId: "all-tiers", kind: "webhook", suppressed: "quiet_hours" }]);
		expect(manager.status().find(s => s.id === "all-tiers")?.queuedApprovals).toBe(1);
		expect(requests).toHaveLength(1);

		// Background urgent approval breaks through Quiet Hours immediately on all-tiers only
		const bgUrgentAp = await manager.dispatchApproval(makeApproval({ approvalId: "ap-bg-urgent" }), {
			isBackground: true,
			urgent: true,
		});
		expect(bgUrgentAp).toHaveLength(1);
		expect(bgUrgentAp[0].channelId).toBe("all-tiers");
		expect(bgUrgentAp[0].ok).toBe(true);
		expect(requests).toHaveLength(2);

		// Quiet Hours end -> flushQueuedBriefings flushes BOTH queued briefing AND queued background approval
		currentTime = new Date("2026-12-28T00:30:00.000Z"); // 08:30 Asia/Shanghai
		const flushed = await manager.flushQueuedBriefings();
		expect(flushed).toHaveLength(2);
		expect(flushed.every(r => r.ok && r.suppressed === undefined)).toBe(true);
		expect(requests).toHaveLength(4);
		expect(manager.status().find(s => s.id === "all-tiers")?.queuedBriefings).toBe(0);
		expect(manager.status().find(s => s.id === "all-tiers")?.queuedApprovals).toBe(0);
	});

	test("updates quietHours in-place without recreating adapters, auto-flushes when disabled, and persists state across restarts", async () => {
		const currentTime = new Date("2026-12-27T15:30:00.000Z"); // 23:30 Asia/Shanghai
		const stateBox: { current: ChannelManagerPersistedState | null } = { current: null };
		const lifecycle: string[] = [];
		const sentIds: string[] = [];

		const persistence = {
			load: () => stateBox.current,
			save: (state: ChannelManagerPersistedState) => {
				stateBox.current = structuredClone(state);
			},
		};

		const makeAdapter = (config: ChannelConfig): MessagingChannelAdapter => ({
			id: config.id,
			kind: config.kind,
			start: async () => void lifecycle.push(`start:${config.id}`),
			stop: async () => void lifecycle.push(`stop:${config.id}`),
			sendBriefing: async p => {
				sentIds.push(`bf:${p.briefingId}`);
				return { ok: true, channelId: config.id, kind: config.kind };
			},
			sendApproval: async p => {
				sentIds.push(`ap:${p.approvalId}`);
				return { ok: true, channelId: config.id, kind: config.kind };
			},
			sendText: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
			testConnection: async () => ({ ok: true, message: "ok" }),
		});

		const manager1 = new ChannelManager({
			now: () => currentTime,
			adapterFactory: makeAdapter,
			statePersistence: persistence,
		});
		cleanups.push(() => manager1.dispose());

		const baseCfg: ChannelConfig = {
			id: "ch-qh",
			name: "QH Channel",
			kind: "webhook",
			enabled: true,
			webhookUrl: "https://hooks.example.com/qh",
			quietHours: { enabled: true, start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" },
		};
		await manager1.configure([baseCfg]);
		expect(lifecycle).toEqual(["start:ch-qh"]);

		// Queue a briefing & a background approval during quiet hours
		await manager1.dispatchBriefing(makeBriefing({ briefingId: "bf-persisted" }));
		await manager1.dispatchApproval(makeApproval({ approvalId: "ap-persisted" }), { isBackground: true });
		expect(stateBox.current?.queuedBriefings).toHaveLength(1);
		expect(stateBox.current?.queuedApprovals).toHaveLength(1);

		// Tweaking quietHours window (still inside quiet hours) MUST NOT stop/recreate adapter!
		lifecycle.length = 0;
		await manager1.configure([
			{ ...baseCfg, quietHours: { enabled: true, start: "22:00", end: "09:00", timeZone: "Asia/Shanghai" } },
		]);
		expect(lifecycle).toEqual([]);
		expect(sentIds).toEqual([]);

		// Simulate restart: new ChannelManager hydrates persisted queues and flushes once quiet hours are disabled in configure()
		await manager1.dispose();
		lifecycle.length = 0;
		const manager2 = new ChannelManager({
			now: () => currentTime,
			adapterFactory: makeAdapter,
			statePersistence: persistence,
		});
		cleanups.push(() => manager2.dispose());

		await manager2.configure([baseCfg]);
		expect(manager2.status()[0].queuedBriefings).toBe(1);
		expect(manager2.status()[0].queuedApprovals).toBe(1);

		// Disable quietHours via configure() -> adapter NOT recreated AND queued items auto-flush!
		lifecycle.length = 0;
		await manager2.configure([
			{ ...baseCfg, quietHours: { enabled: false, start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" } },
		]);
		expect(lifecycle).toEqual([]);
		// Allow background auto-flush triggered by configure() to settle
		await Bun.sleep(20);
		expect(sentIds).toEqual(["bf:bf-persisted", "ap:ap-persisted"]);
		expect(manager2.status()[0].queuedBriefings).toBe(0);
		expect(manager2.status()[0].queuedApprovals).toBe(0);
		expect(stateBox.current?.queuedBriefings).toHaveLength(0);
		expect(stateBox.current?.queuedApprovals).toHaveLength(0);
	});

	test("persists Telegram offsets via statePersistence so restarts never replay old updates", async () => {
		const stateBox: { current: ChannelManagerPersistedState | null } = { current: null };
		const persistence = {
			load: () => stateBox.current,
			save: (state: ChannelManagerPersistedState) => {
				stateBox.current = structuredClone(state);
			},
		};

		const firstPollDone = Promise.withResolvers<void>();
		let pollBatch = 0;
		const observedOffsets: number[] = [];

		const { fetchImpl } = createMockFetch(req => {
			if (req.url.endsWith("/getUpdates")) {
				observedOffsets.push(Number(req.json.offset ?? 0));
				pollBatch += 1;
				if (pollBatch === 1) {
					return new Response(
						JSON.stringify({
							ok: true,
							result: [
								{
									update_id: 500,
									message: { message_id: 1, chat: { id: 10001 }, from: { id: 500 }, text: "first" },
								},
								{
									update_id: 501,
									message: { message_id: 2, chat: { id: 10001 }, from: { id: 500 }, text: "second" },
								},
							],
						}),
						{ status: 200 },
					);
				}
				firstPollDone.resolve();
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		const tgConfig: ChannelConfig = {
			id: "tg-persist",
			name: "TG Persist",
			kind: "telegram",
			enabled: true,
			botToken: "777:TOK",
			allowedChatIds: ["10001"],
		};

		const mgr1 = new ChannelManager({ fetchImpl, statePersistence: persistence });
		cleanups.push(() => mgr1.dispose());
		await mgr1.configure([tgConfig]);
		await firstPollDone.promise;
		await mgr1.dispose();

		expect(stateBox.current?.telegramOffsets["tg-persist"]).toBe(502);

		// Restart with fresh ChannelManager using same statePersistence -> first getUpdates MUST start at offset 502!
		const secondStartSeen = Promise.withResolvers<void>();
		const restartedOffsets: number[] = [];
		const mock2 = createMockFetch(req => {
			if (req.url.endsWith("/getUpdates")) {
				restartedOffsets.push(Number(req.json.offset ?? 0));
				secondStartSeen.resolve();
			}
			return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
		});

		const mgr2 = new ChannelManager({ fetchImpl: mock2.fetchImpl, statePersistence: persistence });
		cleanups.push(() => mgr2.dispose());
		await mgr2.configure([tgConfig]);
		await secondStartSeen.promise;
		await mgr2.dispose();

		expect(restartedOffsets[0]).toBe(502);
	});

	test("delivers across channels concurrently via Promise.allSettled with per-channel timeout so one hung channel never blocks others", async () => {
		const deliveredTo: string[] = [];

		const manager = new ChannelManager({
			sendTimeoutMs: 50,
			adapterFactory: (config: ChannelConfig): MessagingChannelAdapter => ({
				id: config.id,
				kind: config.kind,
				start: async () => {},
				stop: async () => {},
				sendBriefing: async () => {
					if (config.id === "slow-ch") {
						await Promise.withResolvers<void>().promise;
					}
					deliveredTo.push(config.id);
					return { ok: true, channelId: config.id, kind: config.kind };
				},
				sendApproval: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				sendText: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				testConnection: async () => ({ ok: true, message: "ok" }),
			}),
		});
		cleanups.push(() => manager.dispose());

		await manager.configure([
			{ id: "slow-ch", name: "Slow", kind: "webhook", enabled: true, webhookUrl: "https://slow.local" },
			{ id: "fast-ch", name: "Fast", kind: "webhook", enabled: true, webhookUrl: "https://fast.local" },
		]);

		const started = Date.now();
		const results = await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-concurrent" }));
		const elapsed = Date.now() - started;

		expect(elapsed).toBeLessThan(1_000);
		expect(deliveredTo).toEqual(["fast-ch"]);
		expect(results.find(r => r.channelId === "fast-ch")?.ok).toBe(true);
		const slowRes = results.find(r => r.channelId === "slow-ch");
		expect(slowRes?.ok).toBe(false);
		expect(slowRes?.error).toContain("timed out");
	});

	test("forwards proxy-aware fetchImpl to both Telegram and Webhook adapters including testChannel", async () => {
		const seenUrls: string[] = [];
		const proxyFetch: FetchLike = async input => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seenUrls.push(url);
			if (url.includes("/getMe")) {
				return new Response(JSON.stringify({ ok: true, result: { id: 1, username: "proxy_bot" } }), {
					status: 200,
				});
			}
			if (url.includes("/getUpdates")) {
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
		};

		const manager = new ChannelManager({ fetchImpl: proxyFetch });
		cleanups.push(() => manager.dispose());

		const tgCfg: ChannelConfig = {
			id: "tg-proxy",
			name: "TG Proxy",
			kind: "telegram",
			enabled: true,
			botToken: "888:TOK",
			allowedChatIds: ["10001"],
		};
		const whCfg: ChannelConfig = {
			id: "wh-proxy",
			name: "WH Proxy",
			kind: "webhook",
			enabled: true,
			webhookUrl: "https://proxy.example.local/hook",
		};

		expect((await manager.testChannel(tgCfg)).ok).toBe(true);
		expect((await manager.testChannel(whCfg)).ok).toBe(true);
		await manager.configure([tgCfg, whCfg]);
		await manager.dispatchBriefing(makeBriefing({ briefingId: "bf-proxy" }));

		expect(seenUrls.some(u => u.includes("/bot888:TOK/getMe"))).toBe(true);
		expect(seenUrls.some(u => u.includes("/bot888:TOK/sendMessage"))).toBe(true);
		expect(seenUrls.some(u => u === "https://proxy.example.local/hook")).toBe(true);
	});
});

describe("TelegramChannelAdapter non-blocking dispatch & immediate offset persistence", () => {
	test("commits offset via onOffsetChange IMMEDIATELY before a slow async onMessage handler finishes", async () => {
		const events: string[] = [];
		const offsetPersisted = Promise.withResolvers<number>();
		const releaseSlowTurn = Promise.withResolvers<void>();
		const messageStarted = Promise.withResolvers<void>();
		let pollBatch = 0;

		const { fetchImpl } = createMockFetch(req => {
			if (req.url.endsWith("/getUpdates")) {
				pollBatch += 1;
				if (pollBatch === 1) {
					return new Response(
						JSON.stringify({
							ok: true,
							result: [
								{
									update_id: 900,
									message: { message_id: 1, chat: { id: 10001 }, from: { id: 500 }, text: "long llm turn" },
								},
							],
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-immediate-offset",
				name: "Immediate Offset",
				kind: "telegram",
				enabled: true,
				botToken: "101:TOK",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				stopDrainTimeoutMs: 50,
				onOffsetChange: offset => {
					events.push(`offset:${offset}`);
					offsetPersisted.resolve(offset);
				},
				callbacks: {
					onMessage: async () => {
						events.push("onMessage:start");
						messageStarted.resolve();
						await releaseSlowTurn.promise;
						events.push("onMessage:end");
					},
				},
			},
		);
		cleanups.push(async () => {
			releaseSlowTurn.resolve();
			await adapter.stop();
		});

		await adapter.start();
		const committedOffset = await offsetPersisted.promise;
		await messageStarted.promise;

		// Offset MUST already be persisted before onMessage completes (crash mid-turn never replays update 900).
		expect(committedOffset).toBe(901);
		expect(adapter.offset).toBe(901);
		expect(events).toEqual(["offset:901", "onMessage:start"]);

		releaseSlowTurn.resolve();
		await adapter.stop();
		expect(events).toEqual(["offset:901", "onMessage:start", "onMessage:end"]);
	});

	test("runs callback_query approval immediately in parallel without waiting for a slow 500ms onMessage turn", async () => {
		const messageStarted = Promise.withResolvers<void>();
		const callbackAnswered = Promise.withResolvers<number>();
		const slowTurnFinished = Promise.withResolvers<void>();
		let pollBatch = 0;
		let callbackPollSentAt = 0;
		const receivedActions: InboundChannelAction[] = [];

		const { fetchImpl } = createMockFetch(async req => {
			if (req.url.endsWith("/getUpdates")) {
				pollBatch += 1;
				if (pollBatch === 1) {
					return new Response(
						JSON.stringify({
							ok: true,
							result: [
								{
									update_id: 1001,
									message: {
										message_id: 1,
										chat: { id: 10001 },
										from: { id: 500 },
										text: "run deep analysis",
									},
								},
							],
						}),
						{ status: 200 },
					);
				}
				if (pollBatch === 2) {
					await messageStarted.promise;
					callbackPollSentAt = Date.now();
					return new Response(
						JSON.stringify({
							ok: true,
							result: [
								{
									update_id: 1002,
									callback_query: {
										id: "cb-live-approve",
										from: { id: 500 },
										message: { message_id: 2, chat: { id: 10001 } },
										data: "approve:live:tool-42",
									},
								},
							],
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			if (req.url.endsWith("/answerCallbackQuery")) {
				callbackAnswered.resolve(Date.now());
				return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		let slowMessageDone = false;
		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-nonblocking",
				name: "Non-Blocking",
				kind: "telegram",
				enabled: true,
				botToken: "202:TOK",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				callbacks: {
					onMessage: async () => {
						messageStarted.resolve();
						await Bun.sleep(500);
						slowMessageDone = true;
						slowTurnFinished.resolve();
					},
					onAction: action => {
						receivedActions.push(action);
						return { ok: true, message: "Live approval granted" };
					},
				},
			},
		);
		cleanups.push(() => adapter.stop());

		await adapter.start();
		const answeredAt = await callbackAnswered.promise;
		const callbackLatencyMs = answeredAt - callbackPollSentAt;

		// Callback executed and answered immediately while the 500ms onMessage turn is STILL running!
		expect(slowMessageDone).toBe(false);
		expect(callbackLatencyMs).toBeLessThan(100);
		expect(receivedActions).toEqual([
			{
				channelId: "tg-nonblocking",
				kind: "telegram",
				senderId: "500",
				chatId: "10001",
				action: "approve",
				targetId: "live:tool-42",
			},
		]);

		await slowTurnFinished.promise;
		await adapter.stop();
	});

	test("serializes messages from the same chatId in strict FIFO order without blocking other chats", async () => {
		const order: string[] = [];
		const allDone = Promise.withResolvers<void>();
		const firstMsgStarted = Promise.withResolvers<void>();
		const releaseFirstMsg = Promise.withResolvers<void>();
		const otherChatDone = Promise.withResolvers<void>();
		let pollBatch = 0;

		const { fetchImpl } = createMockFetch(req => {
			if (req.url.endsWith("/getUpdates")) {
				pollBatch += 1;
				if (pollBatch === 1) {
					return new Response(
						JSON.stringify({
							ok: true,
							result: [
								{
									update_id: 2001,
									message: { message_id: 1, chat: { id: 10001 }, from: { id: 500 }, text: "chat1-first" },
								},
								{
									update_id: 2002,
									message: { message_id: 2, chat: { id: 10001 }, from: { id: 500 }, text: "chat1-second" },
								},
								{
									update_id: 2003,
									message: { message_id: 3, chat: { id: 20002 }, from: { id: 600 }, text: "chat2-parallel" },
								},
							],
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-fifo",
				name: "FIFO Per Chat",
				kind: "telegram",
				enabled: true,
				botToken: "303:TOK",
				allowedChatIds: ["10001", "20002"],
			},
			{
				fetchImpl,
				callbacks: {
					onMessage: async msg => {
						order.push(`start:${msg.text}`);
						if (msg.text === "chat1-first") {
							firstMsgStarted.resolve();
							await releaseFirstMsg.promise;
						}
						order.push(`end:${msg.text}`);
						if (msg.text === "chat2-parallel") {
							otherChatDone.resolve();
						}
						if (msg.text === "chat1-second") {
							allDone.resolve();
						}
					},
				},
			},
		);
		cleanups.push(async () => {
			releaseFirstMsg.resolve();
			await adapter.stop();
		});

		await adapter.start();
		await firstMsgStarted.promise;
		await otherChatDone.promise;

		// Chat 2 finished in parallel while chat 1's second message waited strictly behind chat 1's first message.
		expect(order).toContain("end:chat2-parallel");
		expect(order).not.toContain("start:chat1-second");

		releaseFirstMsg.resolve();
		await allDone.promise;
		await adapter.stop();

		// Same chatId executed strictly FIFO: first started & ended before second started & ended.
		expect(order.indexOf("start:chat1-first")).toBeLessThan(order.indexOf("end:chat1-first"));
		expect(order.indexOf("end:chat1-first")).toBeLessThan(order.indexOf("start:chat1-second"));
		expect(order.indexOf("start:chat1-second")).toBeLessThan(order.indexOf("end:chat1-second"));
	});

	test("parses both compact (ap:ok:/ap:no:) and explicit (approve:/reject:) callback payloads including live approval IDs", () => {
		expect(parseTelegramCallbackData("ap:ok:live:abc-123")).toEqual({
			action: "approve",
			targetId: "live:abc-123",
		});
		expect(parseTelegramCallbackData("ap:no:live:abc-123")).toEqual({
			action: "reject",
			targetId: "live:abc-123",
		});
		expect(parseTelegramCallbackData("approve:live:req-999")).toEqual({
			action: "approve",
			targetId: "live:req-999",
		});
		expect(parseTelegramCallbackData("reject:req-999")).toEqual({
			action: "reject",
			targetId: "req-999",
		});
		expect(parseTelegramCallbackData("approve:")).toBeNull();
		expect(parseTelegramCallbackData("reject:   ")).toBeNull();
	});

	test("sendApproval with explicit chatId sends ONLY to that specific allowed chat and rejects unauthorized chats (P1-4)", async () => {
		const { fetchImpl, requests } = createMockFetch(
			() => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }),
		);

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-multi",
				name: "Multi Chat Telegram",
				kind: "telegram",
				enabled: true,
				botToken: "555:TOK",
				allowedChatIds: ["10001", "20002"],
			},
			{ fetchImpl },
		);

		// 1) Targeted chatId sends ONLY to 20002 (NOT 10001).
		const targeted = await adapter.sendApproval(makeApproval({ approvalId: "ap-chat-scoped" }), "20002");
		expect(targeted.ok).toBe(true);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.json.chat_id).toBe("20002");

		// 2) Unauthorized chatId is rejected without calling Telegram API.
		const rejected = await adapter.sendApproval(makeApproval({ approvalId: "ap-unauth" }), "99999");
		expect(rejected.ok).toBe(false);
		expect(rejected.error).toContain("allowedChatIds");
		expect(requests).toHaveLength(1);

		// 3) Omitted chatId broadcasts to all allowedChatIds.
		const broadcast = await adapter.sendApproval(makeApproval({ approvalId: "ap-broadcast" }));
		expect(broadcast.ok).toBe(true);
		expect(requests.slice(1).map(r => r.json.chat_id)).toEqual(["10001", "20002"]);

		// 4) ChannelManager forwards chatId on direct dispatch AND preserves chatId across Quiet Hours queue + flush.
		let currentTime = new Date("2026-12-27T15:30:00.000Z"); // 23:30 Asia/Shanghai (inside Quiet Hours)
		const savedStates: ChannelManagerPersistedState[] = [];
		requests.length = 0;

		const manager = new ChannelManager({
			fetchImpl,
			now: () => currentTime,
			statePersistence: {
				load: () => savedStates.at(-1) ?? null,
				save: state => {
					savedStates.push(state);
				},
			},
		});
		cleanups.push(() => manager.dispose());

		await manager.configure([
			{
				id: "tg-multi",
				name: "Multi Chat Telegram",
				kind: "telegram",
				enabled: true,
				botToken: "555:TOK",
				allowedChatIds: ["10001", "20002"],
				quietHours: { start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" },
			},
		]);

		// Interactive approval bypasses Quiet Hours and targets only chatId 10001.
		const directRes = await manager.dispatchApproval(makeApproval({ approvalId: "ap-mgr-direct" }), {
			channelId: "tg-multi",
			chatId: "10001",
		});
		expect(directRes[0]?.ok).toBe(true);
		expect(requests.filter(r => r.url.endsWith("/sendMessage")).map(r => r.json.chat_id)).toEqual(["10001"]);

		// Background approval during Quiet Hours queues with chatId 20002 persisted.
		const queuedRes = await manager.dispatchApproval(makeApproval({ approvalId: "ap-mgr-queued" }), {
			channelId: "tg-multi",
			chatId: "20002",
			isBackground: true,
		});
		expect(queuedRes[0]?.suppressed).toBe("quiet_hours");
		expect(savedStates.at(-1)?.queuedApprovals[0]?.chatId).toBe("20002");

		// After Quiet Hours end, flushing delivers ONLY to chatId 20002.
		requests.length = 0;
		currentTime = new Date("2026-12-28T00:30:00.000Z"); // 08:30 Asia/Shanghai
		const flushed = await manager.flushQueuedBriefings();
		expect(flushed).toHaveLength(1);
		expect(flushed[0]?.ok).toBe(true);
		expect(requests.filter(r => r.url.endsWith("/sendMessage")).map(r => r.json.chat_id)).toEqual(["20002"]);
	});

	test("bails out of queued #chatQueues messages immediately on stop() without invoking onMessage (P1-4)", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const handledTexts: string[] = [];
		let pollCount = 0;

		const { fetchImpl } = createMockFetch(req => {
			if (req.url.endsWith("/getUpdates")) {
				pollCount += 1;
				if (pollCount === 1) {
					return new Response(
						JSON.stringify({
							ok: true,
							result: [
								{
									update_id: 901,
									message: { message_id: 1, chat: { id: 10001 }, from: { id: 1 }, text: "msg-1" },
								},
								{
									update_id: 902,
									message: { message_id: 2, chat: { id: 10001 }, from: { id: 1 }, text: "msg-2-should-skip" },
								},
							],
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-stop-guard",
				name: "Stop Guard",
				kind: "telegram",
				enabled: true,
				botToken: "666:TOK",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				callbacks: {
					onMessage: async msg => {
						handledTexts.push(msg.text);
						if (msg.text === "msg-1") {
							firstStarted.resolve();
							await releaseFirst.promise;
						}
					},
				},
			},
		);
		cleanups.push(async () => {
			releaseFirst.resolve();
			await adapter.stop();
		});

		await adapter.start();
		await firstStarted.promise;

		const stopPromise = adapter.stop();
		releaseFirst.resolve();
		await stopPromise;

		expect(handledTexts).toEqual(["msg-1"]);
	});

	test("truncates plain text before HTML escaping, falls back to plain text on Telegram 400 parse errors, and chunks long sendText (P1-37)", async () => {
		const { fetchImpl, requests } = createMockFetch(req => {
			if (req.url.endsWith("/sendMessage")) {
				if (req.json.parse_mode === "HTML" && String(req.json.text).includes("FORCE_PARSE_ERROR")) {
					return new Response(
						JSON.stringify({
							ok: false,
							error_code: 400,
							description:
								"Bad Request: can't parse entities: Can't find end of the entity starting at byte offset 42",
						}),
						{ status: 400 },
					);
				}
				return new Response(JSON.stringify({ ok: true, result: { message_id: 100 } }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-html",
				name: "TG HTML",
				kind: "telegram",
				enabled: true,
				botToken: "777:TOK",
				allowedChatIds: ["10001"],
			},
			{ fetchImpl },
		);

		// 1) Heavy HTML special characters (<>&) in briefing body never exceed Telegram limit or leave unclosed tags/entities.
		const heavyBriefing = makeBriefing({
			title: `<script>&"title"`.repeat(20),
			summary: `a < b && c > d `.repeat(150),
			bodyMd: `<code>&<></code> `.repeat(600),
		});
		const bfRes = await adapter.sendBriefing(heavyBriefing);
		expect(bfRes.ok).toBe(true);
		const sentHtml = String(requests[0]?.json.text ?? "");
		expect(sentHtml.length).toBeLessThanOrEqual(3_900);
		// Every opened <b> or <code> tag must have a matching close tag, and no broken entity tail like `&am…`.
		expect((sentHtml.match(/<b>/g) ?? []).length).toBe((sentHtml.match(/<\/b>/g) ?? []).length);
		expect((sentHtml.match(/<code>/g) ?? []).length).toBe((sentHtml.match(/<\/code>/g) ?? []).length);
		expect(sentHtml).not.toMatch(/&(?!(?:amp|lt|gt|quot);)/);

		// 2) Telegram HTTP 400 "can't parse entities" automatically retries without parse_mode using plain fallback.
		requests.length = 0;
		const fallbackRes = await adapter.sendBriefing(
			makeBriefing({ title: "FORCE_PARSE_ERROR briefing", summary: "Summary <ok>" }),
		);
		expect(fallbackRes.ok).toBe(true);
		expect(requests).toHaveLength(2);
		expect(requests[0]?.json.parse_mode).toBe("HTML");
		expect(requests[1]?.json.parse_mode).toBeUndefined();
		expect(String(requests[1]?.json.text)).toContain("FORCE_PARSE_ERROR briefing");

		// 3) Long sendText (>3,900 chars) chunks cleanly on newline/word boundaries across multiple sendMessage calls.
		const longParaA = `${"Paragraph A word ".repeat(150)}\n\n`;
		const longParaB = `${"Paragraph B word ".repeat(150)}\n`;
		const longParaC = "Paragraph C tail.";
		const fullText = longParaA + longParaB + longParaC;
		const chunks = chunkTelegramText(fullText, 3_900);
		expect(chunks.length).toBeGreaterThanOrEqual(2);
		expect(chunks.every(chunk => chunk.length <= 3_900)).toBe(true);
		expect(chunks.join("\n")).toContain("Paragraph C tail.");

		requests.length = 0;
		const textRes = await adapter.sendText(fullText);
		expect(textRes.ok).toBe(true);
		expect(requests).toHaveLength(chunks.length);
		for (const req of requests) {
			expect(String(req.json.text).length).toBeLessThanOrEqual(3_900);
		}
	});

	test("Telegram testConnection validates real test message delivery to allowedChatIds (F-22)", async () => {
		// 1) Configured allowedChatIds -> getMe + real sendMessage delivery succeeds.
		const okMock = createMockFetch(req => {
			if (req.url.endsWith("/getMe")) {
				return new Response(
					JSON.stringify({ ok: true, result: { id: 1, username: "omp_live_bot", first_name: "OMP" } }),
					{ status: 200 },
				);
			}
			if (req.url.endsWith("/sendMessage")) {
				return new Response(JSON.stringify({ ok: true, result: { message_id: 55 } }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});
		const okAdapter = new TelegramChannelAdapter(
			{
				id: "tg-test-ok",
				name: "TG OK",
				kind: "telegram",
				enabled: true,
				botToken: "888:TOK",
				allowedChatIds: ["10001", "20002"],
			},
			{ fetchImpl: okMock.fetchImpl },
		);
		const okRes = await okAdapter.testConnection();
		expect(okRes.ok).toBe(true);
		expect(okRes.message).toContain("@omp_live_bot");
		expect(okRes.message).toContain("2 chat(s)");
		expect(typeof okRes.latencyMs).toBe("number");
		expect(okMock.requests.filter(r => r.url.endsWith("/sendMessage")).map(r => r.json.chat_id)).toEqual([
			"10001",
			"20002",
		]);

		// 2) Bad chatId fails sendMessage -> testConnection reports ok:false with delivery failure detail.
		const badChatMock = createMockFetch(req => {
			if (req.url.endsWith("/getMe")) {
				return new Response(
					JSON.stringify({ ok: true, result: { id: 1, username: "omp_live_bot", first_name: "OMP" } }),
					{ status: 200 },
				);
			}
			return new Response(
				JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: chat not found" }),
				{ status: 400 },
			);
		});
		const badChatAdapter = new TelegramChannelAdapter(
			{
				id: "tg-test-bad",
				name: "TG Bad Chat",
				kind: "telegram",
				enabled: true,
				botToken: "888:TOK",
				allowedChatIds: ["999999"],
			},
			{ fetchImpl: badChatMock.fetchImpl },
		);
		const badRes = await badChatAdapter.testConnection();
		expect(badRes.ok).toBe(false);
		expect(badRes.message).toContain("chat not found");

		// 3) Empty allowedChatIds -> getMe passes and message clarifies delivery not tested.
		const emptyAdapter = new TelegramChannelAdapter(
			{
				id: "tg-test-empty",
				name: "TG Empty",
				kind: "telegram",
				enabled: true,
				botToken: "888:TOK",
				allowedChatIds: [],
			},
			{ fetchImpl: okMock.fetchImpl },
		);
		const emptyRes = await emptyAdapter.testConnection();
		expect(emptyRes.ok).toBe(true);
		expect(emptyRes.message).toContain("delivery not tested");
	});

	test("ChannelManager serializes configure/dispose, drops permanent 4xx in flushQueuedBriefings, caps retries, and re-looks up live entries (P1-38)", async () => {
		// 1) Concurrent configure() + dispose() serialize cleanly so no orphan adapter stays running after dispose.
		const activeAdapters = new Set<string>();
		const startGate = Promise.withResolvers<void>();
		const firstStartEntered = Promise.withResolvers<void>();
		const manager1 = new ChannelManager({
			adapterFactory: (config): MessagingChannelAdapter => ({
				id: config.id,
				kind: config.kind,
				start: async () => {
					activeAdapters.add(config.name);
					if (config.name === "v1") {
						firstStartEntered.resolve();
						await startGate.promise;
					}
				},
				stop: async () => {
					activeAdapters.delete(config.name);
				},
				sendBriefing: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				sendApproval: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				sendText: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				testConnection: async () => ({ ok: true, message: "ok" }),
			}),
		});
		const cfg1 = manager1.configure([
			{ id: "ch-race", name: "v1", kind: "webhook", enabled: true, webhookUrl: "https://a.local" },
		]);
		await firstStartEntered.promise;
		const cfg2 = manager1.configure([
			{ id: "ch-race", name: "v2", kind: "webhook", enabled: true, webhookUrl: "https://b.local" },
		]);
		const disp = manager1.dispose();
		startGate.resolve();
		await Promise.all([cfg1, cfg2, disp]);
		expect(activeAdapters.size).toBe(0);
		expect(manager1.status()).toEqual([]);

		// 2) Permanent 4xx dropped immediately; transient 5xx capped at 5 attempts; reconfigured channel does not re-queue into stale entry.
		let currentTime = new Date("2026-12-27T15:30:00.000Z"); // 23:30 Asia/Shanghai (quiet hours)
		let mode: "400" | "500" = "400";
		const manager2 = new ChannelManager({
			now: () => currentTime,
			adapterFactory: (config): MessagingChannelAdapter => ({
				id: config.id,
				kind: config.kind,
				start: async () => {},
				stop: async () => {},
				sendBriefing: async () => ({
					ok: false,
					channelId: config.id,
					kind: config.kind,
					statusCode: mode === "400" ? 400 : 500,
					error: mode === "400" ? "Bad Request" : "Internal Server Error",
				}),
				sendApproval: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				sendText: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				testConnection: async () => ({ ok: true, message: "ok" }),
			}),
		});
		cleanups.push(() => manager2.dispose());

		await manager2.configure([
			{
				id: "ch-flush",
				name: "Flush Hook",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://hooks.example.com/flush",
				quietHours: { start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" },
			},
		]);

		// Permanent 400 failure dropped on first flush attempt.
		await manager2.dispatchBriefing(makeBriefing({ briefingId: "bf-perm-400", tier: "proactive" }));
		expect(manager2.status()[0]?.queuedBriefings).toBe(1);
		currentTime = new Date("2026-12-28T00:30:00.000Z"); // 08:30 Asia/Shanghai
		await manager2.flushQueuedBriefings();
		expect(manager2.status()[0]?.queuedBriefings).toBe(0);

		// Transient 500 failure retries up to 5 times, then drops so the queue cannot grow forever.
		currentTime = new Date("2026-12-27T15:30:00.000Z");
		mode = "500";
		await manager2.dispatchBriefing(makeBriefing({ briefingId: "bf-transient-500", tier: "proactive" }));
		currentTime = new Date("2026-12-28T00:30:00.000Z");
		for (let i = 1; i <= 4; i += 1) {
			await manager2.flushQueuedBriefings();
			expect(manager2.status()[0]?.queuedBriefings).toBe(1);
		}
		await manager2.flushQueuedBriefings();
		expect(manager2.status()[0]?.queuedBriefings).toBe(0);

		// Removing a channel mid-flush ensures failed items are not re-queued into an orphaned entry.
		const midFlushEntered = Promise.withResolvers<void>();
		const midFlushRelease = Promise.withResolvers<void>();
		let currentTime3 = new Date("2026-12-27T15:30:00.000Z");
		const manager3 = new ChannelManager({
			now: () => currentTime3,
			adapterFactory: (config): MessagingChannelAdapter => ({
				id: config.id,
				kind: config.kind,
				start: async () => {},
				stop: async () => {},
				sendBriefing: async () => {
					midFlushEntered.resolve();
					await midFlushRelease.promise;
					return { ok: false, channelId: config.id, kind: config.kind, statusCode: 503, error: "Down" };
				},
				sendApproval: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				sendText: async () => ({ ok: true, channelId: config.id, kind: config.kind }),
				testConnection: async () => ({ ok: true, message: "ok" }),
			}),
		});
		cleanups.push(() => manager3.dispose());
		await manager3.configure([
			{
				id: "ch-vanish",
				name: "Vanish",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://hooks.example.com/vanish",
				quietHours: { start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" },
			},
		]);
		await manager3.dispatchBriefing(makeBriefing({ briefingId: "bf-vanish", tier: "proactive" }));
		currentTime3 = new Date("2026-12-28T00:30:00.000Z");
		const flushPromise = manager3.flushQueuedBriefings();
		await midFlushEntered.promise;
		await manager3.configure([]);
		midFlushRelease.resolve();
		await flushPromise;
		expect(manager3.status()).toEqual([]);
	});

	test("ChannelManager timeout aborts AbortSignal passed to Telegram and Webhook adapters to prevent duplicate delivery (P1-39)", async () => {
		let webhookAttempts = 0;
		const webhookSignals: AbortSignal[] = [];
		const webhookFetch: FetchLike = async (_input, init) => {
			webhookAttempts += 1;
			if (init?.signal) webhookSignals.push(init.signal);
			return new Response("gateway error", { status: 502 });
		};

		const managerWh = new ChannelManager({
			sendTimeoutMs: 40,
			adapterFactory: config =>
				new WebhookChannelAdapter(config as Extract<ChannelConfig, { webhookUrl: string }>, {
					fetchImpl: webhookFetch,
					maxRetries: 3,
					retryBaseDelayMs: 5_000,
				}),
		});
		cleanups.push(() => managerWh.dispose());
		await managerWh.configure([
			{
				id: "wh-abort",
				name: "Abort Hook",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://hooks.example.com/abort",
			},
		]);
		const whRes = await managerWh.dispatchBriefing(makeBriefing({ briefingId: "bf-abort-wh" }));
		expect(whRes[0]?.ok).toBe(false);
		expect(whRes[0]?.error).toContain("timed out");
		await Bun.sleep(60);
		expect(webhookAttempts).toBe(1);
		expect(webhookSignals[0]?.aborted).toBe(true);

		let tgAttempts = 0;
		const tgSignals: AbortSignal[] = [];
		const tgFetch: FetchLike = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/sendMessage")) {
				tgAttempts += 1;
				if (init?.signal) tgSignals.push(init.signal);
				return new Response(
					JSON.stringify({
						ok: false,
						error_code: 429,
						description: "Too Many Requests",
						parameters: { retry_after: 5 },
					}),
					{ status: 429 },
				);
			}
			return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
		};
		const managerTg = new ChannelManager({
			sendTimeoutMs: 40,
			adapterFactory: config =>
				new TelegramChannelAdapter(config as Extract<ChannelConfig, { kind: "telegram" }>, {
					fetchImpl: tgFetch,
					maxRateLimitRetries: 3,
				}),
		});
		cleanups.push(() => managerTg.dispose());
		await managerTg.configure([
			{
				id: "tg-abort",
				name: "Abort TG",
				kind: "telegram",
				enabled: true,
				botToken: "555:TOK",
				allowedChatIds: ["10001"],
			},
		]);
		const tgRes = await managerTg.dispatchBriefing(makeBriefing({ briefingId: "bf-abort-tg" }));
		expect(tgRes[0]?.ok).toBe(false);
		expect(tgRes[0]?.error).toContain("timed out");
		await Bun.sleep(60);
		expect(tgAttempts).toBe(1);
		expect(tgSignals[0]?.aborted).toBe(true);
	});
});

describe("Wave-3 External Channels: Telegram F-22 & Webhook/ChannelManager F-23", () => {
	test("Telegram registers setMyCommands, handles safe media download + oversize notice, and 64-byte-safe human_request callbacks (F-22)", async () => {
		const inboundMessages: InboundChannelMessage[] = [];
		const inboundActions: InboundChannelAction[] = [];
		const photoReceived = Promise.withResolvers<void>();
		const hrActionReceived = Promise.withResolvers<void>();
		let pollRound = 0;
		let hrShortCallbackData = "";

		const smallPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const { fetchImpl, requests } = createMockFetch(req => {
			if (req.url.endsWith("/setMyCommands")) {
				return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
			}
			if (req.url.endsWith("/sendMessage")) {
				return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
			}
			if (req.url.endsWith("/getFile")) {
				const fileId = String(req.json.file_id ?? "");
				if (fileId === "photo-ok") {
					return new Response(
						JSON.stringify({
							ok: true,
							result: { file_id: "photo-ok", file_path: "photos/pic_1.png", file_size: 8 },
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ ok: false, description: "not found" }), { status: 404 });
			}
			if (req.url.includes("/file/bot555:TOK/photos/pic_1.png")) {
				return new Response(smallPngBytes, { status: 200, headers: { "content-type": "image/png" } });
			}
			if (req.url.endsWith("/answerCallbackQuery") || req.url.endsWith("/editMessageReplyMarkup")) {
				return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
			}
			if (req.url.endsWith("/getUpdates")) {
				pollRound += 1;
				if (pollRound === 1) {
					const updates: TelegramUpdate[] = [
						{
							update_id: 901,
							message: {
								message_id: 10,
								from: { id: 42, username: "alice" },
								chat: { id: 10001 },
								caption: "Check this screenshot",
								photo: [{ file_id: "photo-ok", file_size: 8 }],
							},
						},
						{
							update_id: 902,
							message: {
								message_id: 11,
								from: { id: 42, username: "alice" },
								chat: { id: 10001 },
								document: {
									file_id: "doc-too-big",
									file_name: "huge.zip",
									mime_type: "application/zip",
									file_size: 15 * 1024 * 1024,
								},
							},
						},
						{
							update_id: 903,
							callback_query: {
								id: "cb-hr-1",
								from: { id: 42, username: "alice" },
								data: hrShortCallbackData,
								message: { message_id: 77, chat: { id: 10001 } },
							},
						},
					];
					return new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 });
				}
				return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
		});

		// Validate file_path traversal safety helper
		expect(isSafeTelegramFilePath("photos/pic_1.png")).toBe(true);
		expect(isSafeTelegramFilePath("../etc/passwd")).toBe(false);
		expect(isSafeTelegramFilePath("https://evil.example/a")).toBe(false);
		expect(isSafeTelegramFilePath("/abs/path")).toBe(false);

		const adapter = new TelegramChannelAdapter(
			{
				id: "tg-f22",
				name: "Telegram F22",
				kind: "telegram",
				enabled: true,
				botToken: "555:TOK",
				allowedChatIds: ["10001"],
			},
			{
				fetchImpl,
				maxMediaBytes: 10 * 1024 * 1024,
				callbacks: {
					onMessage: msg => {
						inboundMessages.push(msg);
						if (msg.attachments && msg.attachments.length > 0) {
							photoReceived.resolve();
						}
					},
					onAction: action => {
						inboundActions.push(action);
						hrActionReceived.resolve();
						return { ok: true, message: "Marked done" };
					},
				},
			},
		);
		cleanups.push(() => adapter.stop());

		// Send human_request first so the shortKey map is populated with a long UUID requestId
		const longReqId = "human-request-01234567-89ab-4cde-8f01-23456789abcd-very-long-id";
		const hrSend = await adapter.sendHumanRequest({
			requestId: longReqId,
			botId: "bot-1",
			botName: "Chief",
			title: "Approve DNS Cutover",
			prompt: "Please confirm the DNS TTL has propagated before we switch.",
			url: "https://host.example/hr/1",
		});
		expect(hrSend.ok).toBe(true);
		const hrReq = requests.find(r => r.url.endsWith("/sendMessage"));
		const markup = hrReq?.json.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
		const doneBtnData = markup.inline_keyboard[0]?.[0]?.callback_data ?? "";
		expect(doneBtnData.startsWith("hr:")).toBe(true);
		expect(Buffer.byteLength(doneBtnData, "utf8")).toBeLessThanOrEqual(64);
		expect(formatHumanRequestCallbackData("abcd1234ef", "done").length).toBeLessThanOrEqual(24);
		hrShortCallbackData = doneBtnData;

		await adapter.start();
		await photoReceived.promise;
		await hrActionReceived.promise;
		await Bun.sleep(20);
		await adapter.stop();

		// setMyCommands was registered on start()
		const cmdReq = requests.find(r => r.url.endsWith("/setMyCommands"));
		expect(cmdReq).toBeDefined();
		expect((cmdReq?.json.commands as unknown[] | undefined)?.length).toBe(TELEGRAM_BOT_COMMANDS.length);

		// Photo was downloaded cleanly into InboundChannelAttachment
		const photoMsg = inboundMessages.find(m => (m.attachments?.length ?? 0) > 0);
		expect(photoMsg?.text).toBe("Check this screenshot");
		expect(photoMsg?.attachments?.[0]?.kind).toBe("image");
		expect(photoMsg?.attachments?.[0]?.size).toBe(smallPngBytes.byteLength);

		// Oversized 15 MiB document never called getFile for doc-too-big and sent a proactive notice
		expect(requests.some(r => r.url.endsWith("/getFile") && r.json.file_id === "doc-too-big")).toBe(false);
		expect(
			requests.some(
				r =>
					r.url.endsWith("/sendMessage") &&
					typeof r.json.text === "string" &&
					r.json.text.includes("too large") &&
					r.json.text.includes("huge.zip"),
			),
		).toBe(true);

		// human_request callback resolved full long UUID and cleared inline keyboard markup
		expect(inboundActions).toHaveLength(1);
		expect(inboundActions[0]?.action).toBe("human_request_done");
		expect(inboundActions[0]?.targetId).toBe(longReqId);
		expect(requests.some(r => r.url.endsWith("/editMessageReplyMarkup") && r.json.message_id === 77)).toBe(true);
	});

	test("Webhook sendHumanRequest formats all 4 providers and ChannelManager enforces routing filters & 50-entry deliveryHistory ring buffer (F-23)", async () => {
		const { fetchImpl, requests } = createMockFetch(
			() => new Response(JSON.stringify({ code: 0, ok: true }), { status: 200 }),
		);
		const hrPayload: OutboundHumanRequestPayload = {
			requestId: "hr-42",
			botId: "bot-ops",
			botName: "Ops Bot",
			groupId: "grp-inc",
			title: "Manual DB Vacuum",
			prompt: "Confirm maintenance window is open.",
			url: "https://console.example/hr/42",
		};

		// 1) All 4 webhook providers format sendHumanRequest with deep-link URL
		for (const kind of ["feishu", "discord", "slack", "webhook"] as const) {
			requests.length = 0;
			const adapter = new WebhookChannelAdapter(
				{
					id: `wh-${kind}`,
					name: `Hook ${kind}`,
					kind,
					enabled: true,
					webhookUrl: `https://hooks.example.com/${kind}`,
				},
				{ fetchImpl },
			);
			const res = await adapter.sendHumanRequest(hrPayload);
			expect(res.ok).toBe(true);
			expect(requests).toHaveLength(1);
			expect(requests[0]?.body).toContain("Manual DB Vacuum");
			expect(requests[0]?.body).toContain("https://console.example/hr/42");
		}

		// 2) ChannelManager routing filters (botIds, groupIds, eventTypes, minTier) + deliveryHistory ring buffer capped at 50
		requests.length = 0;
		const manager = new ChannelManager({ fetchImpl, dedupWindowMs: 0 });
		cleanups.push(() => manager.dispose());

		await manager.configure([
			{
				id: "ch-ops-urgent",
				name: "Ops Urgent",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://hooks.example.com/ops",
				botIds: ["bot-ops"],
				groupIds: ["grp-inc"],
				eventTypes: ["briefing", "human_request"],
				minTier: "urgent",
			},
			{
				id: "ch-all",
				name: "All Events",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://hooks.example.com/all",
			},
		]);

		// Digest briefing from bot-ops is filtered out on ch-ops-urgent (below minTier: urgent)
		const digestRes = await manager.dispatchBriefing(
			makeBriefing({ briefingId: "bf-1", botId: "bot-ops", groupId: "grp-inc", tier: "digest" }),
		);
		expect(digestRes.map(r => r.channelId)).toEqual(["ch-all"]);

		// Approval from bot-ops is filtered out on ch-ops-urgent (eventTypes excludes approval)
		const approvalRes = await manager.dispatchApproval(
			makeApproval({ approvalId: "ap-1", botId: "bot-ops", groupId: "grp-inc" }),
		);
		expect(approvalRes.map(r => r.channelId)).toEqual(["ch-all"]);

		// Human request from wrong botId is filtered out on ch-ops-urgent
		const wrongBotHr = await manager.dispatchHumanRequest({
			...hrPayload,
			requestId: "hr-other",
			botId: "bot-sales",
		});
		expect(wrongBotHr.map(r => r.channelId)).toEqual(["ch-all"]);

		// Matching human request delivers to BOTH channels
		const matchedHr = await manager.dispatchHumanRequest(hrPayload);
		expect(matchedHr.map(r => r.channelId).sort()).toEqual(["ch-all", "ch-ops-urgent"]);

		// dispatchText still works on ch-ops-urgent even though eventTypes excludes "text"
		const textRes = await manager.dispatchText("Direct reply", { channelId: "ch-ops-urgent" });
		expect(textRes).toHaveLength(1);
		expect(textRes[0]?.ok).toBe(true);

		// Emit 60 urgent briefings to verify deliveryHistory ring buffer caps at 50 entries and records botId/groupId/summary
		for (let i = 0; i < 60; i += 1) {
			await manager.dispatchBriefing(
				makeBriefing({
					briefingId: `bf-ring-${i}`,
					botId: "bot-ops",
					groupId: "grp-inc",
					tier: "urgent",
					title: `Alert #${i}`,
				}),
				{ channelId: "ch-ops-urgent" },
			);
		}
		const opsStatus = manager.status().find(s => s.id === "ch-ops-urgent");
		expect(opsStatus?.deliveryHistory).toHaveLength(50);
		expect(opsStatus?.deliveryHistory?.at(-1)?.summary).toBe("Alert #59");
		expect(opsStatus?.deliveryHistory?.at(-1)?.botId).toBe("bot-ops");
		expect(opsStatus?.deliveryHistory?.at(-1)?.groupId).toBe("grp-inc");
		expect(opsStatus?.deliveryHistory?.[0]?.summary).toBe("Alert #10");
	});

	test("ChannelManager scrubs secrets from deliveryHistory summary/error and status().lastError (RT3-07)", async () => {
		const leakedKey = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
		const leakedBearer = "Bearer ghp_1234567890abcdefghijklmnopqrstuvwx";
		const { fetchImpl } = createMockFetch(
			() => new Response(`upstream rejected token ${leakedBearer} for key ${leakedKey}`, { status: 400 }),
		);
		const manager = new ChannelManager({ fetchImpl, dedupWindowMs: 0 });
		cleanups.push(() => manager.dispose());

		await manager.configure([
			{
				id: "wh-redact",
				name: "Redact Hook",
				kind: "webhook",
				enabled: true,
				webhookUrl: "https://hooks.example.com/redact",
			},
		]);

		await manager.dispatchText(`Deploy failed using ${leakedKey} and ${leakedBearer}`, { channelId: "wh-redact" });
		const snap = manager.status().find(s => s.id === "wh-redact");
		expect(snap).toBeDefined();
		expect(snap?.lastError).toBeDefined();
		expect(snap?.lastError).not.toContain(leakedKey);
		expect(snap?.lastError).not.toContain("ghp_1234567890");

		const record = snap?.deliveryHistory?.[0];
		expect(record).toBeDefined();
		expect(record?.ok).toBe(false);
		expect(record?.summary).toBeDefined();
		expect(record?.summary).not.toContain(leakedKey);
		expect(record?.summary).not.toContain("ghp_1234567890");
		expect(record?.error).toBeDefined();
		expect(record?.error).not.toContain(leakedKey);
		expect(record?.error).not.toContain("ghp_1234567890");
	});
});
