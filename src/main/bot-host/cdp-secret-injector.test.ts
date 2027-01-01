import { describe, expect, it } from "bun:test";
import { redactBotSecrets } from "../../shared/bot-core/secrets";
import { type CdpPageTarget, createRemoteCdpSecretInjector } from "./cdp-secret-injector";

class FakeCdpWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	readyState = FakeCdpWebSocket.OPEN;
	readonly sent: Array<Record<string, unknown>> = [];
	readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
	readonly #onSend: (msg: Record<string, unknown>, ws: FakeCdpWebSocket) => void;

	constructor(onSend: (msg: Record<string, unknown>, ws: FakeCdpWebSocket) => void) {
		this.#onSend = onSend;
		queueMicrotask(() => {
			this.#emit("open", {});
		});
	}

	addEventListener(type: string, listener: (event: unknown) => void): void {
		let set = this.#listeners.get(type);
		if (!set) {
			set = new Set();
			this.#listeners.set(type, set);
		}
		set.add(listener);
	}

	send(data: string): void {
		const parsed = JSON.parse(data) as Record<string, unknown>;
		this.sent.push(parsed);
		this.#onSend(parsed, this);
	}

	emitMessage(payload: Record<string, unknown>): void {
		this.#emit("message", { data: JSON.stringify(payload) });
	}

	close(): void {
		if (this.readyState === FakeCdpWebSocket.CLOSED) return;
		this.readyState = FakeCdpWebSocket.CLOSED;
		this.#emit("close", {});
	}

	#emit(type: string, event: unknown): void {
		for (const listener of this.#listeners.get(type) ?? []) {
			listener(event);
		}
	}
}

function makeJsonFetch(pages: CdpPageTarget[]): typeof fetch {
	return (async () =>
		new Response(JSON.stringify(pages), {
			status: 200,
			headers: { "content-type": "application/json" },
		})) as unknown as typeof fetch;
}

describe("createRemoteCdpSecretInjector (P0-02)", () => {
	it("enforces exact origin equality in non-Docker injectSecret (rejects subdomain/cross-port drift)", async () => {
		let wsOpened = false;
		const injector = createRemoteCdpSecretInjector({
			cdpUrl: "http://127.0.0.1:9222",
			fetchFn: makeJsonFetch([
				{
					id: "TARGET-SUB",
					type: "page",
					url: "https://evil.example.com/login",
					webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/TARGET-SUB",
				},
			]),
			createWebSocket: () => {
				wsOpened = true;
				return new FakeCdpWebSocket(() => {}) as unknown as WebSocket;
			},
		});

		try {
			// Subdomain evil.example.com MUST be rejected when params.origin is https://example.com!
			const res = await injector.injectSecret({
				pageId: "active",
				resolvedTargetId: "TARGET-SUB",
				botId: "bot-1",
				selector: "#password",
				value: "SubdomainSecret!2026",
				origin: "https://example.com",
				keyName: "EXAMPLE_LOGIN",
			});
			expect(res.ok).toBe(false);
			expect(res.error).toMatch(/origin/i);
			expect(wsOpened).toBe(false);
			expect(injector.isProtected(undefined, "bot-1")).toBe(false);
		} finally {
			injector.dispose();
		}
	});

	it("keeps protection active & queryable after successful fill until onDidNavigate or clearBotProtection, and cleans up on failed fill", async () => {
		let evalBehavior: "ok" | "fail" = "ok";
		const injector = createRemoteCdpSecretInjector({
			cdpUrl: "http://127.0.0.1:9222",
			retainRedactionMs: 5_000,
			fetchFn: makeJsonFetch([
				{
					id: "TARGET-GH",
					type: "page",
					url: "https://github.com/login",
					webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/TARGET-GH",
				},
			]),
			createWebSocket: () =>
				new FakeCdpWebSocket((msg, ws) => {
					if (evalBehavior === "ok") {
						ws.emitMessage({ id: msg.id, result: { result: { value: { ok: true } } } });
					} else {
						ws.emitMessage({
							id: msg.id,
							result: { result: { value: { ok: false, error: "Element not found" } } },
						});
					}
				}) as unknown as WebSocket,
		});

		try {
			// 1) Failed fill when not previously protected releases protection immediately
			evalBehavior = "fail";
			const failed = await injector.injectSecret({
				pageId: "active",
				resolvedTargetId: "TARGET-GH",
				botId: "bot-native",
				selector: "#missing",
				value: "FailSecret!1234",
				origin: "https://github.com",
				keyName: "GH_FAIL",
			});
			expect(failed.ok).toBe(false);
			expect(injector.isProtected("TARGET-GH", "bot-native")).toBe(false);
			expect(injector.isProtected(undefined, "bot-native")).toBe(false);

			// 2) Successful fill keeps protection active & queryable (NOT torn down before navigation!)
			evalBehavior = "ok";
			const secret = "LiveProtectedSecret!2026";
			const ok = await injector.injectSecret({
				pageId: "active",
				resolvedTargetId: "TARGET-GH",
				botId: "bot-native",
				selector: "#password",
				value: secret,
				origin: "https://github.com",
				keyName: "GH_LIVE",
			});
			expect(ok).toEqual({ ok: true });
			expect(injector.isProtected("TARGET-GH", "bot-native")).toBe(true);
			expect(injector.isProtected("active", "bot-native", "TARGET-GH")).toBe(true);
			expect(injector.isProtected(undefined, "bot-native")).toBe(true);
			expect(injector.isProtected()).toBe(true);

			// Blocked CDP methods include Runtime.evaluate, Page.captureScreenshot, and unsafe/hash-only Page.navigate
			expect(injector.isBlockedCdpMethod("TARGET-GH", "Runtime.evaluate", undefined, undefined, "bot-native")).toBe(
				true,
			);
			expect(
				injector.isBlockedCdpMethod("TARGET-GH", "Page.captureScreenshot", undefined, undefined, "bot-native"),
			).toBe(true);
			expect(
				injector.isBlockedCdpMethod(
					"TARGET-GH",
					"Page.navigate",
					{ url: "javascript:alert(1)" },
					"https://github.com/login",
					"bot-native",
				),
			).toBe(true);
			expect(
				injector.isBlockedCdpMethod(
					"TARGET-GH",
					"Page.navigate",
					{ url: "https://github.com/dashboard" },
					"https://github.com/login",
					"bot-native",
				),
			).toBe(false);

			// 3) onDidNavigate releases active protection while retaining dynamic redaction
			const nav = injector.onDidNavigate("TARGET-GH", `https://github.com/dashboard?echo=${secret}`, "bot-native");
			expect(nav.leaked).toBe(true);
			expect(nav.scrubbedUrl).toContain("[VAULT:GH_LIVE]");
			expect(nav.scrubbedUrl).not.toContain(secret);
			expect(injector.isProtected("TARGET-GH", "bot-native")).toBe(false);
			expect(injector.isProtected(undefined, "bot-native")).toBe(false);
			expect(redactBotSecrets(`log ${secret}`)).toBe("log [VAULT:GH_LIVE]");

			// 4) clearBotProtection tears down active protection cleanly on bot stop
			const ok2 = await injector.injectSecret({
				pageId: "active",
				resolvedTargetId: "TARGET-GH",
				botId: "bot-native",
				selector: "#password",
				value: "SecondSecret!9876",
				origin: "https://github.com",
				keyName: "GH_SECOND",
			});
			expect(ok2).toEqual({ ok: true });
			expect(injector.isProtected(undefined, "bot-native")).toBe(true);
			injector.clearBotProtection("bot-native");
			expect(injector.isProtected(undefined, "bot-native")).toBe(false);
			expect(injector.isProtected()).toBe(false);
		} finally {
			injector.dispose();
		}
	});

	it("keeps protection active in Docker mode after successful container injection until navigation/clear", async () => {
		const injector = createRemoteCdpSecretInjector({
			hostBackend: "docker",
			supervisor: {
				backend: "docker",
				command: async (_botId, _cmd, stdin) => {
					const payload = JSON.parse(typeof stdin === "string" ? stdin : "{}") as {
						op?: string;
						expectedOrigin?: string;
					};
					if (payload.op === "inject") {
						expect(payload.expectedOrigin).toBe("https://github.com");
						return { stdout: JSON.stringify({ ok: true }), stderr: "", exitCode: 0 };
					}
					return { stdout: JSON.stringify({ ok: false }), stderr: "", exitCode: 1 };
				},
			},
		});

		try {
			const res = await injector.injectSecret({
				pageId: "active",
				resolvedTargetId: "DOCKER-PAGE-1",
				botId: "bot-docker",
				selector: "#password",
				value: "DockerSecretPass!2026",
				origin: "https://github.com",
				keyName: "GH_DOCKER",
			});
			expect(res).toEqual({ ok: true });
			expect(injector.isProtected("DOCKER-PAGE-1", "bot-docker")).toBe(true);
			expect(injector.isProtected(undefined, "bot-docker")).toBe(true);

			injector.clearBotProtection("bot-docker");
			expect(injector.isProtected(undefined, "bot-docker")).toBe(false);
		} finally {
			injector.dispose();
		}
	});

	it("auto-expires active secret protection and global dynamicSecrets after protectionTtlMs + retainRedactionMs (RT-06)", async () => {
		const secret = "TtlExpiringSecret!2026_NoLeak";
		const injector = createRemoteCdpSecretInjector({
			cdpUrl: "http://127.0.0.1:9222",
			protectionTtlMs: 40,
			retainRedactionMs: 25,
			fetchFn: makeJsonFetch([
				{
					id: "TARGET-TTL",
					type: "page",
					url: "https://github.com/login",
					webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/TARGET-TTL",
				},
			]),
			createWebSocket: () =>
				new FakeCdpWebSocket((msg, ws) => {
					ws.emitMessage({ id: msg.id, result: { result: { value: { ok: true } } } });
				}) as unknown as WebSocket,
		});

		try {
			const res = await injector.injectSecret({
				pageId: "active",
				resolvedTargetId: "TARGET-TTL",
				botId: "bot-ttl",
				selector: "#password",
				value: secret,
				origin: "https://github.com",
				keyName: "GH_TTL",
			});
			expect(res).toEqual({ ok: true });
			expect(injector.isProtected("TARGET-TTL", "bot-ttl")).toBe(true);
			expect(injector.isProtected(undefined, "bot-ttl")).toBe(true);
			expect(redactBotSecrets(`seen ${secret}`)).toBe("seen [VAULT:GH_TTL]");

			// Wait past protectionTtlMs (40ms) + retainRedactionMs (25ms) without ever calling onDidNavigate or clearBotProtection.
			await Bun.sleep(140);

			expect(injector.isProtected("TARGET-TTL", "bot-ttl")).toBe(false);
			expect(injector.isProtected(undefined, "bot-ttl")).toBe(false);
			expect(injector.isProtected()).toBe(false);
			// Global dynamicSecrets MUST be fully unregistered (no permanent leak).
			expect(redactBotSecrets(`after ttl ${secret}`)).toBe(`after ttl ${secret}`);
		} finally {
			injector.dispose();
		}
	});
});
