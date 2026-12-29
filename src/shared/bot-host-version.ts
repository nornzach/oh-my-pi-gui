/**
 * Single source of truth for Bot Host application version, protocol version,
 * capability requirements, and semver upgrade evaluation.
 *
 * Lives under `src/shared/` so it is automatically included in:
 *  - Desktop GUI renderer & main bundles
 *  - Native Remote Bot Host sparse checkouts (`git sparse-checkout set src/main src/shared`)
 *  - Docker Bot Host control images (`COPY src/shared ./src/shared`)
 *
 * `BOT_HOST_APP_VERSION` MUST match `packages/gui/package.json` `version`.
 * Automated checks in `scripts/check-protocol.ts` and `bot-host-version.test.ts`
 * fail the build immediately if they ever diverge.
 */

export const BOT_HOST_APP_VERSION = "1.12.0-rc.1";

export const HOST_PROTOCOL_VERSION = "2";

export const HOST_CAPABILITIES = [
	"smart-auto",
	"memory-fts",
	"logs",
	"skills",
	"view-card-persist",
	"message-pagination",
	"oauth-url",
	"self-config",
	"ask-back-answer",
	"message-search",
	"migration-import",
	"seed-merge-v2",
	"migration-ecosystem-v2",
	"executive-chief",
	"companion-bridge",
	"channels",
	"model-catalog-sync",
	"autonomy-monitor",
	"bot-compact",
	"prompt-suggestions",
	"bot-aside",
	"bot-threads",
	"bot-resource-locks",
	"group-ownership",
	"agent-waits",
	"structured-precheck",
	"safe-mode",
	"mcp-server",
	"vault-browser-bubble",
	"cache-expiry-compaction",
	"queue-controls",
] as const;

export const REQUIRED_HOST_CAPABILITIES = [
	"smart-auto",
	"migration-import",
	"seed-merge-v2",
	"migration-ecosystem-v2",
	"fork-omp-rpc",
	"executive-chief",
	"companion-bridge",
	"channels",
] as const;

export interface ParsedSemver {
	major: number;
	minor: number;
	patch: number;
	prerelease: string | null;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const INTEGER_VERSION_RE = /^\d+$/;

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
	if (typeof raw !== "string") return null;
	const match = SEMVER_RE.exec(raw.trim());
	if (!match) return null;
	const major = Number.parseInt(match[1]!, 10);
	const minor = Number.parseInt(match[2]!, 10);
	const patch = Number.parseInt(match[3]!, 10);
	if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
		return null;
	}
	return {
		major,
		minor,
		patch,
		prerelease: match[4] ?? null,
	};
}

function comparePrerelease(a: string | null, b: string | null): -1 | 0 | 1 {
	if (a === b) return 0;
	// Stable release (no prerelease) takes precedence over a prerelease of the same tuple.
	if (a === null) return 1;
	if (b === null) return -1;
	const partsA = a.split(".");
	const partsB = b.split(".");
	const len = Math.max(partsA.length, partsB.length);
	for (let i = 0; i < len; i += 1) {
		const partA = partsA[i];
		const partB = partsB[i];
		if (partA === undefined) return -1;
		if (partB === undefined) return 1;
		if (partA === partB) continue;
		const numA = INTEGER_VERSION_RE.test(partA) ? Number.parseInt(partA, 10) : null;
		const numB = INTEGER_VERSION_RE.test(partB) ? Number.parseInt(partB, 10) : null;
		if (numA !== null && numB !== null) {
			return numA < numB ? -1 : 1;
		}
		if (numA !== null) return -1;
		if (numB !== null) return 1;
		return partA < partB ? -1 : 1;
	}
	return 0;
}

/**
 * Compares two semver strings. Returns -1 if `a < b`, 0 if equal, 1 if `a > b`,
 * or `null` if either string is not a valid semver.
 */
export function compareSemver(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
	const parsedA = parseSemver(a);
	const parsedB = parseSemver(b);
	if (!parsedA || !parsedB) return null;
	if (parsedA.major !== parsedB.major) return parsedA.major < parsedB.major ? -1 : 1;
	if (parsedA.minor !== parsedB.minor) return parsedA.minor < parsedB.minor ? -1 : 1;
	if (parsedA.patch !== parsedB.patch) return parsedA.patch < parsedB.patch ? -1 : 1;
	return comparePrerelease(parsedA.prerelease, parsedB.prerelease);
}

/** Normalizes a valid semver string without leading `v`, or returns null. */
export function normalizeSemverString(raw: string | null | undefined): string | null {
	const parsed = parseSemver(raw);
	if (!parsed) return null;
	return `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease ? `-${parsed.prerelease}` : ""}`;
}

/** Formats a semver string with a single leading `v` for UI badges (e.g. "v1.10.1"). */
export function formatHostVersionLabel(raw: string | null | undefined): string | null {
	const normalized = normalizeSemverString(raw);
	return normalized ? `v${normalized}` : null;
}

export type HostUpgradeReason = "legacy-protocol" | "missing-capabilities" | "missing-app-version" | "outdated-version";

export interface HostUpgradeCheckInput {
	/** Expected desktop app version (defaults to BOT_HOST_APP_VERSION). */
	targetAppVersion?: string | null;
	/** Remote host's reported appVersion (from /health, /api/bootstrap, or cached saved host). */
	remoteAppVersion?: string | null;
	/** Remote host's protocol version (e.g. "1" or "2"). */
	hostVersion?: string | null;
	/** Remote host's advertised capability list (undefined when offline / not yet probed). */
	capabilities?: readonly string[] | undefined;
	/** True when backed by a live /health probe or active bootstrap snapshot. */
	isLive?: boolean;
}

export interface HostUpgradeEvaluation {
	needsUpgrade: boolean;
	reason: HostUpgradeReason | null;
	isAheadOfDesktop: boolean;
	remoteAppVersion: string | null;
	targetAppVersion: string;
}

export function evaluateHostUpgradeStatus(input: HostUpgradeCheckInput): HostUpgradeEvaluation {
	const targetAppVersion = normalizeSemverString(input.targetAppVersion) ?? BOT_HOST_APP_VERSION;
	const remoteAppVersion = normalizeSemverString(input.remoteAppVersion);

	// 1. Legacy protocol v1 hosts always require an upgrade.
	if (typeof input.hostVersion === "string") {
		const trimmed = input.hostVersion.trim();
		if (INTEGER_VERSION_RE.test(trimmed)) {
			const parsedProto = Number.parseInt(trimmed, 10);
			if (Number.isFinite(parsedProto) && parsedProto < 2) {
				return {
					needsUpgrade: true,
					reason: "legacy-protocol",
					isAheadOfDesktop: false,
					remoteAppVersion,
					targetAppVersion,
				};
			}
		}
	}

	// 2. Live capability check catches missing features (e.g. missing fork-omp-rpc or channels).
	if (Array.isArray(input.capabilities)) {
		const missingCap = REQUIRED_HOST_CAPABILITIES.some(cap => !input.capabilities?.includes(cap));
		if (missingCap) {
			return {
				needsUpgrade: true,
				reason: "missing-capabilities",
				isAheadOfDesktop: false,
				remoteAppVersion,
				targetAppVersion,
			};
		}
	}

	// 3. Real semver comparison between remote Bot Host and local desktop GUI.
	if (remoteAppVersion) {
		const cmp = compareSemver(remoteAppVersion, targetAppVersion);
		if (cmp !== null) {
			if (cmp < 0) {
				return {
					needsUpgrade: true,
					reason: "outdated-version",
					isAheadOfDesktop: false,
					remoteAppVersion,
					targetAppVersion,
				};
			}
			return {
				needsUpgrade: false,
				reason: null,
				isAheadOfDesktop: cmp > 0,
				remoteAppVersion,
				targetAppVersion,
			};
		}
	}

	// 4. Live hosts that do not report `appVersion` at all predate real version tracking.
	if (input.isLive || Array.isArray(input.capabilities)) {
		return {
			needsUpgrade: true,
			reason: "missing-app-version",
			isAheadOfDesktop: false,
			remoteAppVersion: null,
			targetAppVersion,
		};
	}

	return {
		needsUpgrade: false,
		reason: null,
		isAheadOfDesktop: false,
		remoteAppVersion: null,
		targetAppVersion,
	};
}

export function hostNeedsUpgrade(input: HostUpgradeCheckInput): boolean {
	return evaluateHostUpgradeStatus(input).needsUpgrade;
}
