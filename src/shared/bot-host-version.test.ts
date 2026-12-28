import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	BOT_HOST_APP_VERSION,
	compareSemver,
	evaluateHostUpgradeStatus,
	formatHostVersionLabel,
	HOST_CAPABILITIES,
	parseSemver,
	REQUIRED_HOST_CAPABILITIES,
} from "./bot-host-version";

const FULL_CAPABILITIES = [...HOST_CAPABILITIES, "fork-omp-rpc", "host-upgrade", "native-host"];

describe("bot-host-version", () => {
	it("stays strictly in sync with packages/gui/package.json version", () => {
		const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
		const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version: string };
		expect(BOT_HOST_APP_VERSION).toBe(pkg.version);
		expect(parseSemver(BOT_HOST_APP_VERSION)).not.toBeNull();
	});

	it("compares semver strings including v-prefixes and prereleases accurately", () => {
		expect(compareSemver("1.10.0", "1.10.1")).toBe(-1);
		expect(compareSemver("v1.10.1", "1.10.1")).toBe(0);
		expect(compareSemver("1.10.2", "1.10.1")).toBe(1);
		expect(compareSemver("1.10.1-rc.1", "1.10.1")).toBe(-1);
		expect(compareSemver("1.10.1-rc.2", "1.10.1-rc.10")).toBe(-1);
		expect(compareSemver("2.0.0", "1.99.99")).toBe(1);
		expect(compareSemver("2", "1.10.1")).toBeNull();
		expect(formatHostVersionLabel("1.10.1")).toBe("v1.10.1");
		expect(formatHostVersionLabel("v1.10.1")).toBe("v1.10.1");
		expect(formatHostVersionLabel("2")).toBeNull();
	});

	it("flags live remote hosts that omit appVersion or report an older appVersion even when protocol v2 capabilities match", () => {
		// Pre-version-tracking host running v1.10.0 with all capabilities -> MUST need upgrade!
		const missingAppVer = evaluateHostUpgradeStatus({
			targetAppVersion: "1.10.1",
			hostVersion: "2",
			remoteAppVersion: null,
			capabilities: FULL_CAPABILITIES,
			isLive: true,
		});
		expect(missingAppVer.needsUpgrade).toBe(true);
		expect(missingAppVer.reason).toBe("missing-app-version");

		// Older semver host (1.10.0 < 1.10.1) -> MUST need upgrade!
		const outdated = evaluateHostUpgradeStatus({
			targetAppVersion: "1.10.1",
			hostVersion: "2",
			remoteAppVersion: "1.10.0",
			capabilities: FULL_CAPABILITIES,
			isLive: true,
		});
		expect(outdated.needsUpgrade).toBe(true);
		expect(outdated.reason).toBe("outdated-version");
		expect(outdated.remoteAppVersion).toBe("1.10.0");

		// Matching semver + full capabilities -> up to date.
		const upToDate = evaluateHostUpgradeStatus({
			targetAppVersion: "1.10.1",
			hostVersion: "2",
			remoteAppVersion: "1.10.1",
			capabilities: FULL_CAPABILITIES,
			isLive: true,
		});
		expect(upToDate.needsUpgrade).toBe(false);
		expect(upToDate.reason).toBeNull();
		expect(upToDate.isAheadOfDesktop).toBe(false);

		// Newer remote host (1.10.2 > 1.10.1) -> ahead of desktop, does not nag to upgrade.
		const ahead = evaluateHostUpgradeStatus({
			targetAppVersion: "1.10.1",
			hostVersion: "2",
			remoteAppVersion: "1.10.2",
			capabilities: FULL_CAPABILITIES,
			isLive: true,
		});
		expect(ahead.needsUpgrade).toBe(false);
		expect(ahead.isAheadOfDesktop).toBe(true);
	});

	it("detects legacy protocol v1, missing required capabilities, and cached offline outdated versions", () => {
		const legacyProto = evaluateHostUpgradeStatus({
			targetAppVersion: "1.10.1",
			hostVersion: "1",
			isLive: false,
		});
		expect(legacyProto.needsUpgrade).toBe(true);
		expect(legacyProto.reason).toBe("legacy-protocol");

		// Same appVersion but missing fork-omp-rpc still flags missing-capabilities.
		const missingCap = evaluateHostUpgradeStatus({
			targetAppVersion: "1.10.1",
			hostVersion: "2",
			remoteAppVersion: "1.10.1",
			capabilities: FULL_CAPABILITIES.filter(c => c !== "fork-omp-rpc"),
			isLive: true,
		});
		expect(missingCap.needsUpgrade).toBe(true);
		expect(missingCap.reason).toBe("missing-capabilities");

		// Offline saved host with cached older appVersion flags outdated-version.
		const offlineCachedOld = evaluateHostUpgradeStatus({
			targetAppVersion: "1.10.1",
			hostVersion: "2",
			remoteAppVersion: "1.10.0",
			isLive: false,
		});
		expect(offlineCachedOld.needsUpgrade).toBe(true);
		expect(offlineCachedOld.reason).toBe("outdated-version");

		// Offline unprobed v2 host with no cached appVersion yet does not falsely nag before probing.
		const offlineUnknown = evaluateHostUpgradeStatus({
			targetAppVersion: "1.10.1",
			hostVersion: "2",
			remoteAppVersion: null,
			isLive: false,
		});
		expect(offlineUnknown.needsUpgrade).toBe(false);

		// Every required capability except dynamic fork-omp-rpc must be listed in HOST_CAPABILITIES.
		for (const cap of REQUIRED_HOST_CAPABILITIES) {
			if (cap === "fork-omp-rpc") continue;
			expect(HOST_CAPABILITIES).toContain(cap);
		}
	});
});
