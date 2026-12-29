import { findMatchingSavedRemoteHost } from "./bot-host-url";
import type { BotHostMode, SavedRemoteHost } from "./bot-protocol";

type DisplaySavedHost = Pick<SavedRemoteHost, "id" | "name" | "baseUrl"> &
	Partial<Pick<SavedRemoteHost, "publicUrl" | "sshHost" | "hostPort">>;

function extractHostLabel(rawUrl: string | null | undefined): string {
	const trimmed = rawUrl?.trim();
	if (!trimmed) return "";
	try {
		return new URL(trimmed).host || trimmed;
	} catch {
		return trimmed;
	}
}

/**
 * Canonical display label for a saved remote host (prefers user-assigned name, falls back to URL host).
 */
export function resolveSavedHostDisplayName(
	host: Pick<SavedRemoteHost, "name" | "baseUrl" | "sshHost"> | null | undefined,
	fallback = "Remote Host",
): string {
	if (!host) return fallback;
	const name = host.name?.trim();
	if (name) return name;
	return extractHostLabel(host.baseUrl) || host.sshHost?.trim() || fallback;
}

/**
 * Resolve a human-readable machine name for the currently active host target across banners,
 * modals, headers, and monitors so raw IPs (`100.x.x.x`) never leak when a name is configured.
 */
export function resolveActiveHostDisplayName(options: {
	hostMode: BotHostMode;
	connectionBaseUrl?: string | null;
	savedRemoteHosts?: ReadonlyArray<DisplaySavedHost>;
	localHostName?: string | null;
	localFallback: string;
	dockerFallback: string;
	remoteFallback: string;
}): string {
	const {
		hostMode,
		connectionBaseUrl,
		savedRemoteHosts,
		localHostName,
		localFallback,
		dockerFallback,
		remoteFallback,
	} = options;
	if (hostMode === "local") {
		return localHostName?.trim() || localFallback;
	}
	if (hostMode === "local-docker") {
		return dockerFallback;
	}
	const rawUrl = connectionBaseUrl?.trim();
	if (rawUrl && savedRemoteHosts && savedRemoteHosts.length > 0) {
		const match = findMatchingSavedRemoteHost(savedRemoteHosts, rawUrl);
		if (match) {
			return resolveSavedHostDisplayName(match, remoteFallback);
		}
	}
	return extractHostLabel(rawUrl) || remoteFallback;
}

/**
 * Match a raw remote URL (HTTP/HTTPS/WS/WSS) against saved remote hosts and return its human label.
 */
export function resolveRemoteUrlDisplayName(
	remoteUrl: string | null | undefined,
	savedRemoteHosts?: ReadonlyArray<DisplaySavedHost>,
	fallback?: string,
): string {
	const trimmed = remoteUrl?.trim();
	if (!trimmed) return fallback ?? "";
	const normalized = trimmed
		.replace(/^ws:/i, "http:")
		.replace(/^wss:/i, "https:")
		.replace(/\/api\/companion-bridge\/?$/i, "")
		.replace(/\/+$/, "");
	if (savedRemoteHosts && savedRemoteHosts.length > 0) {
		const match = findMatchingSavedRemoteHost(savedRemoteHosts, normalized);
		if (match) return resolveSavedHostDisplayName(match, fallback ?? trimmed);
	}
	return fallback ?? trimmed;
}
