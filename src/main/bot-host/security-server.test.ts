import { afterEach, describe, expect, test } from "bun:test";
import type { BotEvent, BotRoutineProposal } from "./protocol";
import { BotEventBus, type BotRuntime } from "./runtime";
import { BotHostServer, PairingRateLimiter } from "./server";
import { BotStore } from "./store";
import { MAX_FILE_BODY_BYTES, MAX_JSON_BODY_BYTES, readLimitedBody } from "./supervisor-client";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Fixture {
	store: BotStore;
	events: BotEventBus;
	host: BotHostServer;
	baseUrl: string;
	token: string;
}

async function fixture(): Promise<Fixture> {
	const store = new BotStore(":memory:");
	const events = new BotEventBus();
	const routineToken = "routine-callback-token";
	let vncTicketBotId: string | null = null;
	const runtime = {
		events,
		getComputer: async (botId: string) => store.getComputer(botId),
		issueVncTicket: (botId: string) => {
			if (!store.getComputer(botId).takeover) throw new Error("Take control before opening the bot desktop.");
			vncTicketBotId = botId;
			return "vnc-ticket";
		},
		resolveVncTicket: (ticket: string) => (ticket === "vnc-ticket" ? vncTicketBotId : null),
		hasRoutineToken: (token: string) => token === routineToken,
		listRoutinesForToken: (token: string) => {
			if (token !== routineToken) throw new Error("Invalid routine callback token.");
			return { routines: store.listRoutines(), now: Date.now(), timeZone: "UTC" };
		},
		proposeRoutine: async (token: string, input: unknown) => {
			if (token !== routineToken) throw new Error("Invalid routine callback token.");
			const value = input as {
				action?: unknown;
				name?: unknown;
				instructions?: unknown;
				schedule?: unknown;
				enabled?: unknown;
			};
			const proposal: BotRoutineProposal = {
				id: "proposal-1",
				botId: "bot-1",
				runId: "run-1",
				action: "create",
				routineId: null,
				name: typeof value.name === "string" ? value.name : null,
				prompt: typeof value.instructions === "string" ? value.instructions : null,
				schedule: (value.schedule ?? null) as BotRoutineProposal["schedule"],
				enabled: typeof value.enabled === "boolean" ? value.enabled : null,
				expectedUpdatedAt: null,
				state: "pending",
				createdAt: Date.now(),
				resolvedAt: null,
				resultRoutineId: null,
				error: null,
			};
			store.createRoutineProposal({
				botId: proposal.botId,
				runId: proposal.runId,
				action: proposal.action,
				routineId: proposal.routineId,
				name: proposal.name,
				prompt: proposal.prompt,
				schedule: proposal.schedule,
				enabled: proposal.enabled,
				expectedUpdatedAt: proposal.expectedUpdatedAt,
			});
			events.emit({ type: "routineProposal.updated", proposal });
			return proposal;
		},
		resolveRoutineProposal: async (id: string, approved: boolean) =>
			store.updateRoutineProposal(id, { state: approved ? "applied" : "denied", resolvedAt: Date.now() }),
		runManual: async (botId: string) => store.createRun(botId, "manual"),
		createBot: async (input: Parameters<BotStore["createBot"]>[0]) => store.createBot(input),
		updateBot: async (id: string, patch: Parameters<BotStore["updateBot"]>[1]) => store.updateBot(id, patch),
	} as unknown as BotRuntime;
	const host = new BotHostServer(store, runtime);
	const server = host.start(0);
	cleanups.push(() => {
		host.stop();
		store.close();
	});
	return { store, events, host, baseUrl: `http://127.0.0.1:${server.port}`, token: host.pairing.token };
}

function api(fixture: Fixture, path: string, init?: RequestInit): Promise<Response> {
	const headers = new Headers(init?.headers);
	headers.set("authorization", `Bearer ${fixture.token}`);
	return fetch(`${fixture.baseUrl}${path}`, { ...init, headers });
}

function jsonRequest(body: unknown): RequestInit {
	return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

describe("BotHostServer security boundaries", () => {
	test("allows native and loopback origins without wildcard CORS", async () => {
		const current = await fixture();
		for (const origin of [null, "null", "file://", "http://localhost:5173", "http://127.0.0.1:5173"]) {
			const headers = new Headers();
			if (origin !== null) headers.set("origin", origin);
			const response = await fetch(`${current.baseUrl}/health`, { headers });
			expect(response.status).toBe(200);
			expect(response.headers.get("vary")).toContain("Origin");
			expect(response.headers.get("access-control-allow-origin")).toBe(origin);
		}
	});

	test("rejects browser origins outside the native and loopback allowlist", async () => {
		const current = await fixture();
		for (const origin of ["https://example.com", "http://localhost.example.com", "file:///tmp/index.html"]) {
			const response = await fetch(`${current.baseUrl}/health`, { headers: { origin } });
			expect(response.status).toBe(403);
			expect(response.headers.get("vary")).toContain("Origin");
			expect(response.headers.get("access-control-allow-origin")).toBeNull();
		}
	});

	test("answers allowed preflights without a wildcard origin", async () => {
		const current = await fixture();
		const response = await fetch(`${current.baseUrl}/health`, {
			method: "OPTIONS",
			headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" },
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
		expect(response.headers.get("access-control-allow-methods")).toContain("POST");
		expect(response.headers.get("vary")).toContain("Origin");
	});

	test("pairs native clients and rate limits repeated attempts per server", async () => {
		const current = await fixture();
		const paired = await fetch(`${current.baseUrl}/api/pair`, {
			...jsonRequest({ code: current.host.pairing.code }),
			headers: { "content-type": "application/json", origin: "null" },
		});
		expect(paired.status).toBe(200);
		expect(paired.headers.get("access-control-allow-origin")).toBe("null");
		expect(await paired.json()).toEqual({ token: current.token });

		for (let attempt = 0; attempt < 9; attempt++) {
			const response = await fetch(`${current.baseUrl}/api/pair`, jsonRequest({ code: "wrong" }));
			expect(response.status).toBe(401);
		}
		const limited = await fetch(`${current.baseUrl}/api/pair`, jsonRequest({ code: "wrong" }));
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).not.toBeNull();
	});

	test("resets pairing limits when the window expires", () => {
		let now = 0;
		const limiter = new PairingRateLimiter(2, 1_000, () => now);
		expect(limiter.check("192.0.2.1").allowed).toBe(true);
		expect(limiter.check("192.0.2.1").allowed).toBe(true);
		expect(limiter.check("192.0.2.1").allowed).toBe(false);
		expect(limiter.check("192.0.2.2").allowed).toBe(true);
		now = 1_000;
		expect(limiter.check("192.0.2.1").allowed).toBe(true);
	});

	test("rejects oversized declared JSON and file bodies before reading them", async () => {
		for (const maxBytes of [MAX_JSON_BODY_BYTES, MAX_FILE_BODY_BYTES]) {
			let reads = 0;
			const request = {
				headers: new Headers({ "content-length": String(maxBytes + 1) }),
				body: {
					getReader() {
						reads++;
						throw new Error("body should not be read");
					},
				},
			} as unknown as Request;
			await expect(readLimitedBody(request, maxBytes)).rejects.toMatchObject({ status: 413 });
			expect(reads).toBe(0);
		}
	});

	test("caps chunked bodies and cancels the stream when the limit is exceeded", async () => {
		let canceled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(5));
			},
			cancel() {
				canceled = true;
			},
		});
		const request = { headers: new Headers(), body: stream } as unknown as Request;
		await expect(readLimitedBody(request, 4)).rejects.toMatchObject({ status: 413 });
		expect(canceled).toBe(true);
	});

	test("issues single-use event tickets and rejects token URLs", async () => {
		const current = await fixture();
		const unauthorized = await fetch(`${current.baseUrl}/api/events`, { method: "POST" });
		expect(unauthorized.status).toBe(401);

		const issued = await api(current, "/api/events", { method: "POST" });
		expect(issued.status).toBe(200);
		const { ticket } = (await issued.json()) as { ticket: string };
		expect(ticket).toHaveLength(43);

		const legacy = await fetch(`${current.baseUrl}/api/events?token=${encodeURIComponent(current.token)}`);
		expect(legacy.status).toBe(401);
		const first = await fetch(`${current.baseUrl}/api/events?ticket=${encodeURIComponent(ticket)}`);
		expect(first.status).toBe(500);
		const replay = await fetch(`${current.baseUrl}/api/events?ticket=${encodeURIComponent(ticket)}`);
		expect(replay.status).toBe(401);
	});

	test("requires takeover and authentication before issuing a VNC ticket", async () => {
		const current = await fixture();
		const bot = current.store.createBot({ name: "VNC Bot" });
		current.store.setComputer({
			botId: bot.id,
			state: "running",
			containerId: "container-1",
			ip: "127.0.0.1",
			takeover: false,
		});
		const path = `/api/bots/${bot.id}/computer/vnc/ticket`;
		const unauthorized = await fetch(`${current.baseUrl}${path}`, { method: "POST" });
		expect(unauthorized.status).toBe(401);
		const blocked = await api(current, path, { method: "POST" });
		expect(blocked.status).toBe(409);

		current.store.setComputer({
			botId: bot.id,
			state: "running",
			containerId: "container-1",
			ip: "127.0.0.1",
			takeover: true,
		});
		const issued = await api(current, path, { method: "POST" });
		expect(issued.status).toBe(200);
		const { ticket } = (await issued.json()) as { ticket: string };
		expect(ticket).toBe("vnc-ticket");
		const rejected = await fetch(`${current.baseUrl}/api/bots/${bot.id}/computer/vnc/vnc.html?ticket=wrong`);
		expect(rejected.status).toBe(401);
	});

	test("authenticates routine callbacks and resolves durable proposals", async () => {
		const current = await fixture();
		const unauthorized = await fetch(`${current.baseUrl}/internal/routine-requests`, {
			...jsonRequest({
				action: "create",
				instructions: "Check",
				schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
			}),
			headers: { "content-type": "application/json", authorization: "Bearer wrong" },
		});
		expect(unauthorized.status).toBe(401);

		const proposed = await fetch(`${current.baseUrl}/internal/routine-requests`, {
			...jsonRequest({
				action: "create",
				name: "Callback check",
				instructions: "Check the inbox.",
				schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
				enabled: true,
			}),
			headers: { "content-type": "application/json", authorization: "Bearer routine-callback-token" },
		});
		expect(proposed.status).toBe(201);
		const stored = current.store.listRoutineProposals()[0];
		expect(stored).toMatchObject({ action: "create", name: "Callback check", state: "pending" });

		const resolved = await api(
			current,
			`/api/routine-proposals/${stored!.id}/resolve`,
			jsonRequest({ approved: true }),
		);
		expect(resolved.status).toBe(200);
		expect(current.store.getRoutineProposal(stored!.id)?.state).toBe("applied");
	});

	test("records routine lifecycle audits and emits audit.created", async () => {
		const current = await fixture();
		const bot = current.store.createBot({ name: "Audit Bot" });
		const auditEvents: BotEvent[] = [];
		current.events.subscribe(event => {
			if (event.type === "audit.created") auditEvents.push(event);
		});

		const created = await api(
			current,
			`/api/bots/${bot.id}/routines`,
			jsonRequest({
				name: "Daily check",
				prompt: "Check the workspace",
				schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
			}),
		);
		expect(created.status).toBe(201);
		const { routine } = (await created.json()) as { routine: { id: string } };

		const paused = await api(current, `/api/routines/${routine.id}/pause`, { method: "POST" });
		expect(paused.status).toBe(200);
		const runResponse = await api(current, `/api/routines/${routine.id}/run`, { method: "POST" });
		expect(runResponse.status).toBe(201);
		const { run } = (await runResponse.json()) as { run: { id: string } };
		const deleted = await api(current, `/api/routines/${routine.id}`, { method: "DELETE" });
		expect(deleted.status).toBe(200);

		const entries = auditEvents.flatMap(event => (event.type === "audit.created" ? [event.entry] : []));
		expect(entries.map(entry => entry.action)).toEqual([
			"routine.create",
			"routine.pause",
			"routine.run",
			"routine.delete",
		]);
		expect(entries.find(entry => entry.action === "routine.run")?.runId).toBe(run.id);
		expect(current.store.listAudit(bot.id).map(entry => entry.action)).toEqual(
			expect.arrayContaining(["routine.create", "routine.pause", "routine.run", "routine.delete"]),
		);
	});

	test("validates bot create/patch capabilities and exposes computers in bootstrap", async () => {
		const current = await fixture();
		const invalidCreate = await api(current, "/api/bots", jsonRequest({ name: "Bad Bot", actMode: "invalid-mode" }));
		expect(invalidCreate.status).toBe(400);

		const created = await api(
			current,
			"/api/bots",
			jsonRequest({
				name: "Cap Bot",
				actMode: "on",
				computerEnabled: true,
				computerTakeover: "foreground",
				crossInstance: true,
				approvalTimeoutSec: 300,
			}),
		);
		expect(created.status).toBe(201);
		const { bot } = (await created.json()) as { bot: { id: string; isMain?: boolean; actMode?: string } };
		expect(bot.actMode).toBe("on");

		const invalidPatch = await api(current, `/api/bots/${bot.id}`, {
			...jsonRequest({ computerTakeover: "bogus" }),
			method: "PATCH",
		});
		expect(invalidPatch.status).toBe(400);

		const protectedPatch = await api(current, `/api/bots/${bot.id}`, {
			...jsonRequest({ id: "hijacked", isMain: true, actMode: "off" }),
			method: "PATCH",
		});
		expect(protectedPatch.status).toBe(200);
		const { bot: patched } = (await protectedPatch.json()) as {
			bot: { id: string; isMain?: boolean; actMode?: string };
		};
		expect(patched.id).toBe(bot.id);
		expect(patched.isMain).not.toBe(true);
		expect(patched.actMode).toBe("off");

		const bootstrap = await api(current, "/api/bootstrap");
		expect(bootstrap.status).toBe(200);
		const body = (await bootstrap.json()) as { computers?: Record<string, unknown>; pairingCode?: string };
		expect(body.computers).toBeDefined();
		expect(body.pairingCode).toBe(current.host.pairing.code);

		const pairing = await api(current, "/api/pairing");
		expect(pairing.status).toBe(200);
		expect(await pairing.json()).toEqual({ pairingCode: current.host.pairing.code });
		expect((await fetch(`${current.baseUrl}/api/pairing`)).status).toBe(401);
	});

	test("validates container profile/quotas and blocks VNC tickets on headless containers", async () => {
		const current = await fixture();

		const badProfile = await api(
			current,
			"/api/bots",
			jsonRequest({ name: "Bad Profile", containerProfile: "windows" }),
		);
		expect(badProfile.status).toBe(400);

		const badCpu = await api(current, "/api/bots", jsonRequest({ name: "Bad CPU", containerCpus: 64 }));
		expect(badCpu.status).toBe(400);

		const badMem = await api(current, "/api/bots", jsonRequest({ name: "Bad Mem", containerMemoryMb: 128 }));
		expect(badMem.status).toBe(400);

		const created = await api(
			current,
			"/api/bots",
			jsonRequest({
				name: "Headless Ops",
				containerProfile: "headless",
				containerCpus: 1,
				containerMemoryMb: 1024,
				computerEnabled: true,
			}),
		);
		expect(created.status).toBe(201);
		const { bot } = (await created.json()) as {
			bot: {
				id: string;
				containerProfile?: string;
				containerCpus?: number;
				containerMemoryMb?: number;
				computerEnabled?: boolean;
			};
		};
		expect(bot.containerProfile).toBe("headless");
		expect(bot.containerCpus).toBe(1);
		expect(bot.containerMemoryMb).toBe(1024);
		expect(bot.computerEnabled).toBe(false);

		current.store.setComputer({
			botId: bot.id,
			state: "running",
			containerId: "cid-headless",
			ip: "172.18.0.9",
			takeover: true,
			profile: "headless",
		});

		const vncDenied = await api(current, `/api/bots/${bot.id}/computer/vnc/ticket`, jsonRequest({ mode: "watch" }));
		expect(vncDenied.status).toBe(409);

		const unauthStats = await fetch(`${current.baseUrl}/api/bots/${bot.id}/computer/stats`);
		expect(unauthStats.status).toBe(401);
	});
});
