import { describe, expect, it, vi } from "vitest";
import { ELECTRON_LOCAL_PROXY_BYPASS } from "../shared/proxy";
import { SessionPrivateProxyBypassController } from "./session-proxy-bypass";

describe("SessionPrivateProxyBypassController", () => {
	it("applies fixed_servers bypass when OS proxies Tailscale, then recovers to system mode when OS proxy is turned off", async () => {
		let mode: "system" | "fixed_servers" = "system";
		let appliedRules: string | null = null;
		let osProxyEnabled = true;
		let now = 10_000;

		const setProxyCalls: Array<{ mode: string; proxyRules?: string; proxyBypassRules?: string }> = [];
		const controller = new SessionPrivateProxyBypassController(
			{
				resolveProxy: async url => {
					if (mode === "fixed_servers") return "DIRECT"; // simulates our own bypass masking OS proxy
					if (osProxyEnabled && url.includes("100.64.0.1")) return "PROXY 127.0.0.1:7890; DIRECT";
					return "DIRECT";
				},
				setProxy: async config => {
					setProxyCalls.push(config);
					mode = config.mode;
					appliedRules = config.mode === "fixed_servers" ? config.proxyRules : null;
				},
			},
			{ ttlMs: 15_000, now: () => now },
		);

		// First sync detects OS proxy on 100.64.0.1 and applies private-network bypass.
		await controller.ensure();
		expect(mode).toBe("fixed_servers");
		expect(appliedRules).toBe("http://127.0.0.1:7890");
		expect(controller.appliedFixedRules).toBe("http://127.0.0.1:7890");
		expect(setProxyCalls).toEqual([
			{
				mode: "fixed_servers",
				proxyRules: "http://127.0.0.1:7890",
				proxyBypassRules: ELECTRON_LOCAL_PROXY_BYPASS,
			},
		]);

		// Within TTL, rapid ensure() calls do not flap mode: "system".
		now += 1_000;
		await controller.ensure();
		expect(setProxyCalls).toHaveLength(1);

		// User turns off Clash/Surge -> invalidateAndResync resets to mode: "system", probes live OS (DIRECT), and stays in system mode!
		osProxyEnabled = false;
		await controller.invalidateAndResync();
		expect(mode).toBe("system");
		expect(controller.appliedFixedRules).toBeNull();
		expect(setProxyCalls[setProxyCalls.length - 1]).toEqual({ mode: "system" });
	});

	it("probes 192.168.1.1 / 10.0.0.1 / *.ts.net when PAC bypasses 100.64.0.1 but still proxies LAN hosts", async () => {
		const setProxy = vi.fn(async () => undefined);
		const controller = new SessionPrivateProxyBypassController({
			resolveProxy: async url => {
				if (url.includes("192.168.1.1")) return "SOCKS5 127.0.0.1:1080";
				return "DIRECT";
			},
			setProxy,
		});

		await controller.ensure();
		expect(setProxy).toHaveBeenCalledWith({
			mode: "fixed_servers",
			proxyRules: "socks5://127.0.0.1:1080",
			proxyBypassRules: ELECTRON_LOCAL_PROXY_BYPASS,
		});
	});

	it("coalesces concurrent ensure() calls without racing setProxy", async () => {
		const resolveGate = Promise.withResolvers<string>();
		let resolveCount = 0;
		const setProxy = vi.fn(async () => undefined);
		const controller = new SessionPrivateProxyBypassController({
			resolveProxy: async () => {
				resolveCount += 1;
				return await resolveGate.promise;
			},
			setProxy,
		});

		const p1 = controller.ensure();
		const p2 = controller.ensure();
		const p3 = controller.ensure();
		resolveGate.resolve("PROXY 127.0.0.1:8888");
		await Promise.all([p1, p2, p3]);

		// All 4 private probe URLs run in parallel within a single sync pass; setProxy runs once.
		expect(resolveCount).toBe(4);
		expect(setProxy).toHaveBeenCalledTimes(1);
	});

	it("waits for follow-up resync when invalidateAndResync() races with an in-flight ensure()", async () => {
		const run1Gate = Promise.withResolvers<string>();
		const run2Gate = Promise.withResolvers<string>();
		let pass = 1;
		let appliedRules: string | null = null;

		const controller = new SessionPrivateProxyBypassController({
			resolveProxy: async url => {
				if (pass === 1) {
					return url.includes("100.64.0.1") ? await run1Gate.promise : "DIRECT";
				}
				return url.includes("100.64.0.1") ? await run2Gate.promise : "DIRECT";
			},
			setProxy: async config => {
				appliedRules = config.mode === "fixed_servers" ? config.proxyRules : null;
			},
		});

		const p1 = controller.ensure();
		const pResync = controller.invalidateAndResync();
		let resyncSettled = false;
		void pResync.then(() => {
			resyncSettled = true;
		});

		// Complete pass 1 (old proxy 7890); switch OS proxy to 9090 for pass 2.
		pass = 2;
		run1Gate.resolve("PROXY 127.0.0.1:7890");
		await new Promise(r => setTimeout(r, 15));
		// invalidateAndResync() MUST still be pending while pass 2 is in flight!
		expect(resyncSettled).toBe(false);

		run2Gate.resolve("PROXY 127.0.0.1:9090");
		await Promise.all([p1, pResync]);
		expect(resyncSettled).toBe(true);
		expect(appliedRules).toBe("http://127.0.0.1:9090");
		expect(controller.appliedFixedRules).toBe("http://127.0.0.1:9090");
	});

	it("probes all 4 private URLs in parallel within a single probeTimeoutMs budget", async () => {
		const setProxy = vi.fn(async () => undefined);
		const controller = new SessionPrivateProxyBypassController(
			{
				resolveProxy: () => new Promise<string>(() => {}),
				setProxy,
			},
			{ probeTimeoutMs: 40 },
		);

		const start = Date.now();
		await controller.ensure();
		const elapsed = Date.now() - start;
		// Sequential probing would take >= 160ms; parallel must complete near ~40ms.
		expect(elapsed).toBeLessThan(140);
		expect(setProxy).not.toHaveBeenCalled();
	});
});
