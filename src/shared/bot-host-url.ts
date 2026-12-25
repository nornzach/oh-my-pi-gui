import type { SavedRemoteHost } from "./bot-protocol";

export type SavedRemoteHostUrlFields = Pick<SavedRemoteHost, "baseUrl"> &
	Partial<Pick<SavedRemoteHost, "publicUrl" | "sshHost" | "hostPort">>;

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

export const DEFAULT_BOT_HOST_PORT = 18780;

/**
 * Returns true if `raw` points to a loopback Local Docker Bot Host URL
 * (default port 18780, plus legacy ports 8080 and 4195).
 */
export function isLocalDockerHostUrl(raw: string | null | undefined): boolean {
	const normalized = normalizeHostUrl(raw);
	if (!normalized) return false;
	try {
		const parsed = new URL(normalized);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
		if (!isLoopback) return false;
		return parsed.port === String(DEFAULT_BOT_HOST_PORT) || parsed.port === "8080" || parsed.port === "4195";
	} catch {
		return false;
	}
}

/**
 * Normalize a Bot Host HTTP(S) URL for comparison and storage:
 * trims whitespace, strips trailing slashes, defaults bare host[:port] to http://,
 * lowercases the hostname, and strips redundant default ports (:80 / :443).
 */
export function normalizeHostUrl(raw: string | null | undefined): string {
	if (!raw) return "";
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return "";
	const withScheme = SCHEME_RE.test(trimmed) ? trimmed : `http://${trimmed}`;
	try {
		const parsed = new URL(withScheme);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return trimmed;
		}
		const defaultPort = parsed.protocol === "https:" ? "443" : "80";
		const port = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : "";
		const cleanPath = parsed.pathname.replace(/\/+$/, "");
		return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}${cleanPath}`;
	} catch {
		return withScheme;
	}
}

/**
 * Build ordered, deduplicated HTTP(S) candidate URLs for a saved remote host.
 * Tries `primaryUrl` (when provided), `baseUrl`, `publicUrl`, and direct `http://${sshHost}:${hostPort}`
 * (defaulting `hostPort` to 18780) so failover connections match the same saved host record.
 */
export function getSavedHostCandidateUrls(
	host?: SavedRemoteHostUrlFields | null,
	primaryUrl?: string | null,
): string[] {
	const seen = new Set<string>();
	const urls: string[] = [];
	const push = (raw: string | null | undefined) => {
		if (!raw?.trim()) return;
		const normalized = normalizeHostUrl(raw);
		if (!normalized) return;
		try {
			const parsed = new URL(normalized);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
			if (seen.has(normalized)) return;
			seen.add(normalized);
			urls.push(normalized);
		} catch {
			// ignore invalid candidate URL
		}
	};

	push(primaryUrl);
	push(host?.baseUrl);
	push(host?.publicUrl);

	const sshHost = host?.sshHost?.trim();
	if (sshHost && !/\s/.test(sshHost)) {
		const port =
			typeof host?.hostPort === "number" &&
			Number.isInteger(host.hostPort) &&
			host.hostPort >= 1 &&
			host.hostPort <= 65535
				? host.hostPort
				: DEFAULT_BOT_HOST_PORT;
		const bracketed = sshHost.includes(":") && !sshHost.startsWith("[") ? `[${sshHost}]` : sshHost;
		push(`http://${bracketed}:${port}`);
	}

	return urls;
}

/**
 * Returns true if `url` matches any candidate URL of `host`
 * (`baseUrl`, `publicUrl`, or `http://${sshHost}:${hostPort}`).
 */
export function matchesSavedRemoteHost(
	host: SavedRemoteHostUrlFields | null | undefined,
	url: string | null | undefined,
): boolean {
	if (!host) return false;
	const target = normalizeHostUrl(url);
	if (!target) return false;
	return getSavedHostCandidateUrls(host).includes(target);
}

/**
 * Find the saved remote host matching `url`, preferring an exact normalized `baseUrl` match
 * before falling back to `publicUrl` or `http://${sshHost}:${hostPort}` candidates.
 */
export function findMatchingSavedRemoteHost<T extends SavedRemoteHostUrlFields>(
	hosts: readonly T[],
	url: string | null | undefined,
): T | undefined {
	const target = normalizeHostUrl(url);
	if (!target) return undefined;
	const exact = hosts.find(host => normalizeHostUrl(host.baseUrl) === target);
	if (exact) return exact;
	return hosts.find(host => matchesSavedRemoteHost(host, target));
}
