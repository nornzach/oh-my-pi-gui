import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotMcpServerCore, type BotMcpStoreAdapter } from "../../shared/bot-core/mcp-server-core";
import { LocalBotMcpHttpServer } from "./mcp-http";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

function createMinimalCore(): BotMcpServerCore {
	const store: BotMcpStoreAdapter = {
		findGrantByTokenHash: () => null,
		getGrantById: () => null,
		touchGrantUsed: () => undefined,
		getIdempotency: () => null,
		insertIdempotencyInFlight: () => true,
		completeIdempotency: () => undefined,
		markIdempotencyUnknown: () => undefined,
		getDailySpendUsd: () => 0,
	};
	return new BotMcpServerCore({
		store,
		handlers: {
			listBots: () => [],
			askBot: async () => ({}),
			getRunStatus: () => ({}),
			searchBotMemory: () => [],
			readGroupSummary: () => [],
			listRoutines: () => [],
			triggerRoutine: async () => ({}),
		},
	});
}

describe("LocalBotMcpHttpServer /hooks/wait/:token hardening (P2-28)", () => {
	it("enforces 32 KiB body cap (HTTP 413) and 20/min per-token sliding-window rate limit (HTTP 429)", async () => {
		const onWaitWebhook = vi.fn(async (token: string, body: unknown) => ({
			status: 200,
			body: { ok: true, token, received: body },
		}));
		const server = new LocalBotMcpHttpServer({
			core: createMinimalCore(),
			onWaitWebhook,
		});
		const { port } = await server.start(0);
		cleanups.push(() => server.stop());

		const tokenA = "wait_token_alpha_1234567890";
		const urlA = `http://127.0.0.1:${port}/hooks/wait/${tokenA}`;

		// 1) Body > 32 KiB returns 413 without invoking handler.
		const oversizedPayload = JSON.stringify({ data: "x".repeat(33 * 1024) });
		const bigRes = await fetch(urlA, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: oversizedPayload,
		});
		expect(bigRes.status).toBe(413);
		expect(onWaitWebhook).toHaveBeenCalledTimes(0);

		// 2) Normal body <= 32 KiB succeeds up to 20/min per token (1 already counted against rate limit above? Wait: 413 was after rate check, so 19 more succeed and 21st returns 429).
		let okCount = 0;
		let rateLimitedCount = 0;
		for (let i = 0; i < 21; i += 1) {
			const res = await fetch(urlA, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ step: i }),
			});
			if (res.status === 200) okCount += 1;
			else if (res.status === 429) rateLimitedCount += 1;
		}
		expect(okCount).toBe(19);
		expect(rateLimitedCount).toBe(2);

		// 3) Distinct token still succeeds until per-IP limit (60/min) is reached.
		const tokenB = "wait_token_beta_12345678901";
		const resB = await fetch(`http://127.0.0.1:${port}/hooks/wait/${tokenB}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ok: true }),
		});
		expect(resB.status).toBe(200);
	});
});

describe("LocalBotMcpHttpServer dynamic port reconfiguration & EADDRINUSE fallback (F-19)", () => {
	it("rebinds cleanly via reconfigurePort(), falls back with diagnostic & portConflictWarning on EADDRINUSE, and recovers on a free port", async () => {
		// Occupy a loopback port so we can deterministically trigger EADDRINUSE.
		const blocker = createServer((_req, res) => {
			res.writeHead(200);
			res.end("busy");
		});
		const blockerReady = Promise.withResolvers<number>();
		blocker.listen(0, "127.0.0.1", () => {
			const addr = blocker.address() as AddressInfo;
			blockerReady.resolve(addr.port);
		});
		const busyPort = await blockerReady.promise;
		cleanups.push(async () => {
			const closed = Promise.withResolvers<void>();
			blocker.close(() => closed.resolve());
			await closed.promise;
		});

		const server = new LocalBotMcpHttpServer({ core: createMinimalCore() });
		cleanups.push(() => server.stop());

		// 1) Requesting occupied port falls back to an ephemeral port with clear diagnostic & portConflictWarning.
		const fallbackStart = await server.start(busyPort);
		expect(fallbackStart.requestedPort).toBe(busyPort);
		expect(fallbackStart.portFallback).toBe(true);
		expect(fallbackStart.port).not.toBe(busyPort);
		expect(fallbackStart.diagnostic).toContain(String(busyPort));
		expect(fallbackStart.portConflictWarning).toBe(fallbackStart.diagnostic);

		const fallbackStatus = server.getStatus();
		expect(fallbackStatus.running).toBe(true);
		expect(fallbackStatus.requestedPort).toBe(busyPort);
		expect(fallbackStatus.portFallback).toBe(true);
		expect(fallbackStatus.port).toBe(fallbackStart.port);
		expect(fallbackStatus.portConflictWarning).toBe(fallbackStart.diagnostic);

		// 2) Reconfiguring to a free ephemeral port clears fallback/diagnostic and serves HTTP cleanly.
		const freeProbe = createServer();
		const freeReady = Promise.withResolvers<number>();
		freeProbe.listen(0, "127.0.0.1", () => {
			const addr = freeProbe.address() as AddressInfo;
			freeProbe.close(() => freeReady.resolve(addr.port));
		});
		const freePort = await freeReady.promise;

		const rebound = await server.reconfigurePort(freePort);
		expect(rebound.port).toBe(freePort);
		expect(rebound.requestedPort).toBe(freePort);
		expect(rebound.portFallback).toBe(false);
		expect(rebound.diagnostic).toBeUndefined();
		expect(rebound.portConflictWarning).toBeUndefined();
		expect(server.getStatus().port).toBe(freePort);
		expect(server.getStatus().portFallback).toBe(false);
		expect(server.getStatus().portConflictWarning).toBeNull();
	});
});
