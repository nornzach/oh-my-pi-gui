import { ELECTRON_LOCAL_PROXY_BYPASS, proxyRulesFromSystemPac } from "../shared/proxy";

export interface SessionProxyControlApi {
	resolveProxy(url: string): Promise<string>;
	setProxy(
		config: { mode: "system" } | { mode: "fixed_servers"; proxyRules: string; proxyBypassRules: string },
	): Promise<void>;
}

const PRIVATE_NETWORK_PROBE_URLS = [
	"http://100.64.0.1:8080",
	"http://192.168.1.1:8080",
	"http://10.0.0.1:8080",
	"http://host.ts.net:8080",
] as const;

const DEFAULT_RESYNC_TTL_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;

function resolveProxyBounded(api: SessionProxyControlApi, url: string, timeoutMs: number): Promise<string> {
	const deferred = Promise.withResolvers<string>();
	const timer = setTimeout(() => deferred.resolve("DIRECT"), timeoutMs);
	timer.unref?.();
	void api
		.resolveProxy(url)
		.then(pac => deferred.resolve(pac))
		.catch(() => deferred.resolve("DIRECT"));
	return deferred.promise.finally(() => clearTimeout(timer));
}

function detectSystemProxyRules(api: SessionProxyControlApi, timeoutMs: number): Promise<string | null> {
	const deferred = Promise.withResolvers<string | null>();
	let remaining = PRIVATE_NETWORK_PROBE_URLS.length;
	let settled = false;
	for (const url of PRIVATE_NETWORK_PROBE_URLS) {
		void resolveProxyBounded(api, url, timeoutMs).then(pac => {
			if (settled) return;
			const rules = proxyRulesFromSystemPac(pac);
			if (rules) {
				settled = true;
				deferred.resolve(rules);
				return;
			}
			remaining -= 1;
			if (remaining === 0) {
				settled = true;
				deferred.resolve(null);
			}
		});
	}
	return deferred.promise;
}

/**
 * Keeps Electron's renderer network stack bypassing system proxies for Tailscale and
 * private LAN addresses without locking Chromium to stale `fixed_servers` rules when
 * the user toggles or changes their system proxy tool (Clash / Surge / V2Ray / PAC).
 */
export class SessionPrivateProxyBypassController {
	readonly #api: SessionProxyControlApi;
	readonly #ttlMs: number;
	readonly #probeTimeoutMs: number;
	readonly #now: () => number;
	#appliedFixedRules: string | null = null;
	#lastSyncedAt = 0;
	#inFlight: Promise<void> | null = null;
	#needsResync = false;

	constructor(api: SessionProxyControlApi, options?: { ttlMs?: number; probeTimeoutMs?: number; now?: () => number }) {
		this.#api = api;
		this.#ttlMs = options?.ttlMs ?? DEFAULT_RESYNC_TTL_MS;
		this.#probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
		this.#now = options?.now ?? (() => Date.now());
	}

	get appliedFixedRules(): string | null {
		return this.#appliedFixedRules;
	}

	/**
	 * Coalesces concurrent callers. When `force` is false and a sync finished within the TTL,
	 * returns immediately without flapping `mode: "system"`. Callers racing with `invalidateAndResync()`
	 * wait until the follow-up resync completes before returning.
	 */
	async ensure(options?: { force?: boolean }): Promise<void> {
		let wantForce = options?.force === true;
		for (;;) {
			if (this.#inFlight) {
				if (wantForce) {
					this.#needsResync = true;
					wantForce = false;
				}
				await this.#inFlight;
				if (this.#inFlight !== null || this.#needsResync) continue;
				return;
			}
			if (
				!wantForce &&
				!this.#needsResync &&
				this.#lastSyncedAt > 0 &&
				this.#now() - this.#lastSyncedAt < this.#ttlMs
			) {
				return;
			}
			wantForce = false;
			this.#needsResync = false;
			const run = this.#syncOnce().finally(() => {
				if (this.#inFlight === run) {
					this.#inFlight = null;
				}
			});
			this.#inFlight = run;
			await run;
			if (this.#inFlight === null && !this.#needsResync) return;
		}
	}

	/**
	 * Invalidates TTL cache and forces a live re-probe against the current OS proxy state.
	 */
	invalidateAndResync(): Promise<void> {
		this.#lastSyncedAt = 0;
		return this.ensure({ force: true });
	}

	async #syncOnce(): Promise<void> {
		try {
			// If we previously pinned `fixed_servers`, reset back to `mode: "system"` first so
			// `resolveProxy()` reflects live OS proxy changes (e.g. user stopped/changed Clash/Surge).
			if (this.#appliedFixedRules !== null) {
				await this.#api.setProxy({ mode: "system" });
				this.#appliedFixedRules = null;
			}
			const detectedRules = await detectSystemProxyRules(this.#api, this.#probeTimeoutMs);
			if (detectedRules) {
				await this.#api.setProxy({
					mode: "fixed_servers",
					proxyRules: detectedRules,
					proxyBypassRules: ELECTRON_LOCAL_PROXY_BYPASS,
				});
				this.#appliedFixedRules = detectedRules;
			}
			this.#lastSyncedAt = this.#now();
		} catch {
			// Best effort: never block startup or remote pairing if proxy inspection fails.
		}
	}
}
