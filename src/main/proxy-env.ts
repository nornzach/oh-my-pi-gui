/**
 * The proxy env each agent spawn gets. The agent reads proxy config from env
 * vars only (PI_PROXY_* → PI_PROXY → HTTPS_PROXY → ALL_PROXY). A Finder-launched
 * app has no shell env, so a proxy-only network (codex's chatgpt.com backend
 * behind a firewall) would silently hang every provider request. Resolution
 * order per spawn: explicit GUI pref → inherited env (terminal launch) → system
 * proxy. A source the agent can't use is skipped and reported, so the next one
 * still gets its chance. The "direct" pref opts out of all three. Every proxy
 * handed out carries a NO_PROXY bypass list, because Bun's env-proxy path
 * proxies local hosts too and the agent cannot override it per request.
 */
import { type DroppedProxy, isUnsupportedProxyUrl, LOCAL_NO_PROXY, mergeNoProxy } from "../shared/proxy";

export interface ProxySources {
	/** The saved `proxyUrl` preference, unvalidated: prefs.json may predate the settings check. */
	pref: unknown;
	/** The saved "connect directly" preference: no proxy at all, system proxy included. */
	direct?: boolean;
	/** What the spawn would otherwise inherit. */
	inherited: NodeJS.ProcessEnv;
	/** Chromium's PAC result for a representative URL. */
	systemPac: () => Promise<string>;
}

export interface ProxyResolution {
	/** Layered over the inherited env; empty means "keep what's inherited". */
	env: Record<string, string>;
	dropped: DroppedProxy[];
}

const PROVIDER_PROXY_VAR = /^PI_PROXY_./;
const FALLBACK_PROXY_VAR = /^all_proxy$/i;
const PROXY_VAR = /^(?:PI_PROXY(?:_.+)?|https?_proxy|all_proxy)$/i;
/** An inherited value here means the user chose a proxy, so the system one stays out of it. */
const INHERITED_CHOICE_VARS = ["PI_PROXY", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];

/** Expand one proxy URL into the full env-var set the agent and Bun honor. */
function proxyEnvVars(proxyUrl: string, noProxy: string): Record<string, string> {
	return {
		PI_PROXY: proxyUrl,
		HTTPS_PROXY: proxyUrl,
		HTTP_PROXY: proxyUrl,
		ALL_PROXY: proxyUrl,
		https_proxy: proxyUrl,
		http_proxy: proxyUrl,
		all_proxy: proxyUrl,
		// Bun proxies loopback/private hosts too unless NO_PROXY names them, so a
		// proxy without a bypass list takes local model gateways down with it.
		NO_PROXY: noProxy,
		no_proxy: noProxy,
	};
}

const STANDARD_PROXY_VARS = [
	"PI_PROXY",
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"ALL_PROXY",
	"https_proxy",
	"http_proxy",
	"all_proxy",
];

/**
 * "Direct" has to be an explicit empty value, not an absent key: the spawn env
 * is layered over the inherited one, so only an override can clear a proxy the
 * launch environment (or a per-provider PI_PROXY_*) already carries. Bun reads
 * an empty proxy variable as no proxy.
 */
function directEnvVars(inherited: NodeJS.ProcessEnv): Record<string, string> {
	const names = new Set([...STANDARD_PROXY_VARS, ...Object.keys(inherited).filter(name => PROXY_VAR.test(name))]);
	return Object.fromEntries([...names].map(name => [name, ""]));
}

/** Accept "127.0.0.1:7890" shorthand; keep explicit schemes as-is. Reject control chars / whitespace. */
function normalizeProxyUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return null;
	if (trimmed.includes("://")) return trimmed;
	return `http://${trimmed}`;
}

/**
 * Walk a Chromium PAC result ("SOCKS5 h:p; PROXY h:p; DIRECT") in its own
 * fallback order, past the entries the agent can't use. `DIRECT` ends the walk:
 * anything after it was never going to be tried.
 */
function parsePacResult(pac: string): { url?: string; socksOnly: boolean } {
	let sawSocks = false;
	for (const entry of pac.split(";")) {
		const [rawKind, endpoint] = entry.trim().split(/\s+/, 2);
		const kind = rawKind?.toUpperCase();
		if (kind === "DIRECT") break;
		if (!endpoint) continue;
		if (kind === "PROXY") return { url: `http://${endpoint}`, socksOnly: false };
		if (kind === "HTTPS") return { url: `https://${endpoint}`, socksOnly: false };
		if (kind?.startsWith("SOCKS")) sawSocks = true;
	}
	return { socksOnly: sawSocks };
}

export async function resolveProxyForSpawn({
	pref,
	direct,
	inherited,
	systemPac,
}: ProxySources): Promise<ProxyResolution> {
	if (direct) return { env: directEnvVars(inherited), dropped: [] };
	const noProxy = mergeNoProxy(inherited.NO_PROXY, inherited.no_proxy, LOCAL_NO_PROXY);
	const bypass = { NO_PROXY: noProxy, no_proxy: noProxy };
	const unusableVars = Object.keys(inherited).filter(
		name => PROXY_VAR.test(name) && isUnsupportedProxyUrl(inherited[name] ?? ""),
	);
	const dropped: DroppedProxy[] = [];
	const reportVars = (names: string[]) => {
		if (names.length > 0) dropped.push({ source: "environment", names });
	};

	if (typeof pref === "string" && pref.trim()) {
		const url = normalizeProxyUrl(pref);
		if (url && !isUnsupportedProxyUrl(url)) {
			// The setting replaces every standard variable, so only a per-provider one can go unnoticed.
			reportVars(unusableVars.filter(name => PROVIDER_PROXY_VAR.test(name)));
			return { env: proxyEnvVars(url, noProxy), dropped };
		}
		dropped.push({ source: "setting" });
	}

	const hasInheritedChoice = INHERITED_CHOICE_VARS.some(name => {
		const value = inherited[name];
		return !!value && !isUnsupportedProxyUrl(value);
	});
	if (hasInheritedChoice) {
		// `all_proxy=socks5://…` beside a working https_proxy is what proxy clients'
		// "copy shell command" emits. Nothing the user asked for is lost without it.
		reportVars(unusableVars.filter(name => !FALLBACK_PROXY_VAR.test(name)));
		return { env: bypass, dropped };
	}
	reportVars(unusableVars);

	try {
		const { url, socksOnly } = parsePacResult(await systemPac());
		if (url) return { env: proxyEnvVars(url, noProxy), dropped };
		if (socksOnly) dropped.push({ source: "system" });
	} catch {
		// No system proxy answer: same as having none.
	}
	// HTTP-only and per-provider variables can still reach the sidecar even
	// though they don't suppress a system proxy lookup.
	const hasRemainingProxy = Object.entries(inherited).some(
		([name, value]) => PROXY_VAR.test(name) && !!value && !unusableVars.includes(name),
	);
	return { env: hasRemainingProxy ? bypass : {}, dropped };
}

/**
 * The last stop before an agent process: its proxy vars keep only what it can
 * use, whichever of the inherited, login-shell or GUI layers they came from.
 */
export function dropUnsupportedProxies(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const kept: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(env)) {
		if (PROXY_VAR.test(name) && isUnsupportedProxyUrl(value ?? "")) continue;
		kept[name] = value;
	}
	return kept;
}
