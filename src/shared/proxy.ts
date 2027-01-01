/**
 * Bun's fetch, which carries every agent request, only speaks http:// and
 * https:// proxies. Any other scheme (socks5://, socks5h://, ...) fails before
 * touching the network; a value with no scheme is read as http://.
 */
export function isUnsupportedProxyUrl(value: string): boolean {
	const scheme = /^\s*([a-z][a-z0-9+.-]*):\/\//i.exec(value)?.[1]?.toLowerCase();
	return scheme !== undefined && scheme !== "http" && scheme !== "https";
}

/** A proxy the GUI kept from the agent. Never carries the value, which may hold credentials. */
export type DroppedProxy = { source: "setting" } | { source: "environment"; names: string[] } | { source: "system" };

/**
 * Hosts that must never enter a proxy, in the rule forms Bun's NO_PROXY parser
 * accepts (exact host, dot-suffix, IPv4/IPv6 CIDR — all verified against Bun
 * 1.4.4). Bun's native fetch proxies loopback and private addresses too unless a
 * rule names them, and it reads only the environment: the agent's own
 * per-request bypass just declines to set `proxy`, which cannot undo an env
 * proxy. Mirrors the agent's local/metadata bypass set so both layers agree —
 * otherwise a local gateway (ollama, LM Studio, an OpenAI-compatible shim) is
 * sent to the system proxy and every turn dies there.
 */
export const LOCAL_NO_PROXY = [
	"localhost",
	".localhost",
	"127.0.0.0/8",
	"0.0.0.0/8",
	"::1",
	"100.64.0.0/10",
	".ts.net",
	".local",
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"169.254.0.0/16",
	"fe80::/10",
	"fc00::/7",
	"metadata.google.internal",
].join(",");

/**
 * Chromium / Electron `proxyBypassRules` keeping local, LAN, and Tailscale
 * CGNAT/MagicDNS hosts off system proxies (many desktop proxy tools omit
 * `100.64.0.0/10` from macOS ExceptionsList, causing 503/timeouts to Tailscale
 * Bot Hosts).
 */
export const ELECTRON_LOCAL_PROXY_BYPASS = [
	"<local>",
	"localhost",
	"127.0.0.0/8",
	"[::1]",
	"100.64.0.0/10",
	"*.ts.net",
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"169.254.0.0/16",
	"*.local",
].join(",");

/** Convert a Chromium `resolveProxy()` PAC string into Electron `setProxy` `proxyRules`, or null if DIRECT. */
export function proxyRulesFromSystemPac(pac: string): string | null {
	const rules: string[] = [];
	for (const entry of pac.split(";")) {
		const [rawKind, endpoint] = entry.trim().split(/\s+/, 2);
		const kind = rawKind?.toUpperCase();
		if (kind === "DIRECT") break;
		if (!endpoint) continue;
		if (kind === "PROXY") rules.push(`http://${endpoint}`);
		else if (kind === "HTTPS") rules.push(`https://${endpoint}`);
		else if (kind === "SOCKS5") rules.push(`socks5://${endpoint}`);
		else if (kind === "SOCKS" || kind === "SOCKS4") rules.push(`socks4://${endpoint}`);
	}
	return rules.length > 0 ? rules.join(",") : null;
}

/** Combine bypass lists (comma- or whitespace-separated), keeping the user's own entries and dropping duplicates. */
export function mergeNoProxy(...lists: (string | undefined)[]): string {
	const seen = new Set<string>();
	const rules: string[] = [];
	for (const list of lists) {
		for (const entry of (list ?? "").split(/[,\s]+/)) {
			const rule = entry.trim();
			if (!rule || seen.has(rule.toLowerCase())) continue;
			seen.add(rule.toLowerCase());
			rules.push(rule);
		}
	}
	return rules.join(",");
}

/**
 * Returns `true` only for valid `http://` or `https://` proxy URLs with a non-empty host
 * (rejecting `socks5://`, `socks5h://`, `socks4://`, control chars, whitespace, and schemeless strings
 * that Bun's `fetch` / `WebSocket` proxy layer cannot use directly).
 */
export function isSupportedHttpProxyUrl(raw: string): boolean {
	if (typeof raw !== "string") return false;
	const trimmed = raw.trim();
	if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return false;
	try {
		const parsed = new URL(trimmed);
		return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
	} catch {
		return false;
	}
}

function parseIpv4ToUint32(ip: string): number | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	let acc = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const octet = Number(part);
		if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
		acc = (acc << 8) | octet;
	}
	return acc >>> 0;
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
	let ip = rawIp.trim().toLowerCase();
	if (ip.startsWith("[") && ip.endsWith("]")) {
		ip = ip.slice(1, -1);
	}
	const zoneIdx = ip.indexOf("%");
	if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
	if (!ip.includes(":")) return null;

	// Handle IPv4-mapped suffix like ::ffff:127.0.0.1
	const lastColon = ip.lastIndexOf(":");
	const tail = ip.slice(lastColon + 1);
	if (tail.includes(".")) {
		const v4 = parseIpv4ToUint32(tail);
		if (v4 === null) return null;
		const hi = ((v4 >>> 16) & 0xffff).toString(16);
		const lo = (v4 & 0xffff).toString(16);
		ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const halves = ip.split("::");
	if (halves.length > 2) return null;
	const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
	const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
	if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

	const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
	if (groups.length !== 8) return null;

	let result = 0n;
	for (const group of groups) {
		if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
		result = (result << 16n) | BigInt(Number.parseInt(group, 16));
	}
	return result;
}

function isLoopbackHost(hostname: string): boolean {
	const bare = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "");
	if (bare === "localhost" || bare.endsWith(".localhost") || bare === "0.0.0.0" || bare === "::1") return true;
	const v4 = parseIpv4ToUint32(bare);
	if (v4 !== null && v4 >>> 24 === 127) return true;
	const v6 = parseIpv6ToBigInt(bare);
	if (v6 !== null) {
		if (v6 === 1n || v6 === 0n) return true;
		// IPv4-mapped IPv6 loopback (::ffff:127.0.0.0/8) or unspecified (::ffff:0.0.0.0)
		if (v6 >> 32n === 0xffffn) {
			const mappedV4 = Number(v6 & 0xffff_ffffn);
			if (mappedV4 === 0 || mappedV4 >>> 24 === 127) return true;
		}
	}
	return false;
}

const IPV4_LINK_LOCAL_PREFIX = (169 << 8) | 254;
const IPV6_LINK_LOCAL_TOP10 = 0xfe80n >> 6n;

function isLocalOrMetadataHost(hostname: string): boolean {
	const bare = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "");
	if (!bare) return false;
	if (isLoopbackHost(bare)) return true;
	if (bare === "metadata.google.internal") return true;
	const v4 = parseIpv4ToUint32(bare);
	if (v4 !== null && v4 >>> 16 === IPV4_LINK_LOCAL_PREFIX) return true;
	const v6 = parseIpv6ToBigInt(bare);
	if (v6 !== null) {
		if (v6 >> 118n === IPV6_LINK_LOCAL_TOP10) return true;
		if (v6 >> 32n === 0xffffn) {
			const mappedV4 = Number(v6 & 0xffff_ffffn);
			if (mappedV4 >>> 16 === IPV4_LINK_LOCAL_PREFIX) return true;
		}
	}
	return false;
}

/**
 * Rewrites loopback proxy hostnames (`127.0.0.1`, `127.x.y.z`, `localhost`, `[::1]`, `0.0.0.0`)
 * to `hostAlias` (default `"host.docker.internal"`) so containers can reach a host proxy,
 * preserving scheme, credentials, port, and path.
 */
export function rewriteLoopbackProxyForDocker(
	raw: string,
	hostAlias = "host.docker.internal",
): { url: string; rewritten: boolean } {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (!trimmed) return { url: "", rewritten: false };
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { url: trimmed, rewritten: false };
	}
	if (!isLoopbackHost(parsed.hostname)) {
		return { url: trimmed, rewritten: false };
	}
	const cleanAlias = hostAlias.trim() || "host.docker.internal";
	const formattedAlias = cleanAlias.includes(":") && !cleanAlias.startsWith("[") ? `[${cleanAlias}]` : cleanAlias;
	parsed.hostname = formattedAlias;
	let out = parsed.toString();
	if (parsed.pathname === "/" && !parsed.search && !parsed.hash && !trimmed.endsWith("/") && out.endsWith("/")) {
		out = out.slice(0, -1);
	}
	return { url: out, rewritten: true };
}

function splitNoProxyRuleHostAndPort(rule: string): { hostPattern: string; port: string | null } {
	if (rule.includes("/")) {
		// CIDR rule — never split on `:`
		return { hostPattern: rule, port: null };
	}
	if (rule.startsWith("[")) {
		const closeIdx = rule.indexOf("]");
		if (closeIdx > 0) {
			const host = rule.slice(1, closeIdx);
			const rest = rule.slice(closeIdx + 1);
			if (rest.startsWith(":") && /^\d+$/.test(rest.slice(1))) {
				return { hostPattern: host, port: rest.slice(1) };
			}
			return { hostPattern: host, port: null };
		}
	}
	const firstColon = rule.indexOf(":");
	const lastColon = rule.lastIndexOf(":");
	if (firstColon > 0 && firstColon === lastColon) {
		const maybePort = rule.slice(lastColon + 1);
		if (/^\d+$/.test(maybePort)) {
			return { hostPattern: rule.slice(0, lastColon), port: maybePort };
		}
	}
	return { hostPattern: rule, port: null };
}

function matchesCidr(targetHost: string, cidrRule: string): boolean {
	const slashIdx = cidrRule.indexOf("/");
	if (slashIdx <= 0) return false;
	const netStr = cidrRule.slice(0, slashIdx).trim();
	const prefixStr = cidrRule.slice(slashIdx + 1).trim();
	if (!/^\d+$/.test(prefixStr)) return false;
	const prefix = Number(prefixStr);

	const netV4 = parseIpv4ToUint32(netStr);
	if (netV4 !== null) {
		if (prefix < 0 || prefix > 32) return false;
		const targetV4 = parseIpv4ToUint32(targetHost);
		if (targetV4 === null) return false;
		if (prefix === 0) return true;
		const mask = (~0 << (32 - prefix)) >>> 0;
		return (targetV4 & mask) === (netV4 & mask);
	}

	const netV6 = parseIpv6ToBigInt(netStr);
	if (netV6 !== null) {
		if (prefix < 0 || prefix > 128) return false;
		const targetV6 = parseIpv6ToBigInt(targetHost);
		if (targetV6 === null) return false;
		if (prefix === 0) return true;
		const shift = BigInt(128 - prefix);
		return targetV6 >> shift === netV6 >> shift;
	}

	return false;
}

function matchesNoProxy(targetHostRaw: string, targetPort: string, noProxyRaw: string): boolean {
	if (!noProxyRaw.trim()) return false;
	const targetHost = targetHostRaw
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
	if (!targetHost) return false;
	const targetIsIpv4 = parseIpv4ToUint32(targetHost) !== null;
	const targetV6 = parseIpv6ToBigInt(targetHost);
	const targetIsIp = targetIsIpv4 || targetV6 !== null;

	for (const rawEntry of noProxyRaw.split(/[,\s]+/)) {
		const entry = rawEntry.trim().toLowerCase();
		if (!entry) continue;
		if (entry === "*") return true;

		const { hostPattern, port } = splitNoProxyRuleHostAndPort(entry);
		if (port !== null && port !== targetPort) continue;

		const pattern = hostPattern.replace(/^\[|\]$/g, "").replace(/\.$/, "");
		if (!pattern) continue;

		if (pattern.includes("/")) {
			if (matchesCidr(targetHost, pattern)) return true;
			continue;
		}

		// Exact IPv6 comparison normalizing expanded/compressed forms (e.g. ::1 vs 0:0:0:0:0:0:0:1)
		const patternV6 = parseIpv6ToBigInt(pattern);
		if (patternV6 !== null) {
			if (targetV6 !== null && targetV6 === patternV6) return true;
			continue;
		}

		const patternIsIpv4 = parseIpv4ToUint32(pattern) !== null;
		if (patternIsIpv4) {
			if (targetHost === pattern) return true;
			continue;
		}

		// Wildcard / dot-suffix / bare-suffix domain rules (never match raw IP literals)
		if (targetIsIp) continue;
		const suffix = pattern.startsWith("*.") ? pattern.slice(2) : pattern.startsWith(".") ? pattern.slice(1) : pattern;
		if (!suffix) continue;
		if (targetHost === suffix || targetHost.endsWith(`.${suffix}`)) {
			return true;
		}
	}

	return false;
}

/**
 * Resolves the effective HTTP/HTTPS proxy URL for `targetUrl` (`http:`, `https:`, `ws:`, `wss:`)
 * from environment variables:
 * - Honors `NO_PROXY` / `no_proxy` (exact host, `.suffix` / bare suffix / `*.suffix`, `*`, IPv4/IPv6 CIDR, loopback).
 * - Checks `PI_PROXY`, `HTTPS_PROXY`/`https_proxy` (for `https:`/`wss:`), `HTTP_PROXY`/`http_proxy`
 *   (for `http:`/`ws:`), and `ALL_PROXY`/`all_proxy`.
 * - Filters out unsupported schemes (`socks5://`, `socks5h://`, `socks4://`) via `isSupportedHttpProxyUrl`.
 */
export function resolveHttpProxyForUrl(
	targetUrl: string,
	env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): string | null {
	if (typeof targetUrl !== "string" || !targetUrl.trim()) return null;
	let parsed: URL;
	try {
		parsed = new URL(targetUrl.trim());
	} catch {
		return null;
	}
	const protocol = parsed.protocol.toLowerCase();
	if (protocol !== "http:" && protocol !== "https:" && protocol !== "ws:" && protocol !== "wss:") {
		return null;
	}
	if (!parsed.hostname) return null;

	const isSecure = protocol === "https:" || protocol === "wss:";
	if (isLocalOrMetadataHost(parsed.hostname)) {
		return null;
	}
	const effectivePort = parsed.port || (isSecure ? "443" : "80");
	const noProxy = mergeNoProxy(env.NO_PROXY, env.no_proxy);
	if (noProxy && matchesNoProxy(parsed.hostname, effectivePort, noProxy)) {
		return null;
	}

	const keys = isSecure
		? (["PI_PROXY", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const)
		: (["PI_PROXY", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const);

	for (const key of keys) {
		const raw = env[key];
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (!trimmed) continue;
		if (isSupportedHttpProxyUrl(trimmed)) {
			return trimmed;
		}
	}

	return null;
}
