const fs = require("node:fs/promises");
const path = require("node:path");
const plist = require("plist");

/** Committed marker shipped only by no-core (external-runtime) packages. */
const EXTERNAL_RUNTIME_MARKER = "external-runtime.marker.json";

async function exists(filePath) {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

/**
 * electron-builder enables arbitrary ATS loads after applying mac.extendInfo so
 * its localhost updater exception works. Restore the app's explicit policy
 * after that mutation and before the bundle is signed.
 */
async function restoreMacAts(context) {
	const infoPath = path.join(context.appOutDir, "omp.app", "Contents", "Info.plist");
	const info = plist.parse(await fs.readFile(infoPath, "utf8"));
	const transport = info.NSAppTransportSecurity;
	info.NSAppTransportSecurity = {
		...(transport && typeof transport === "object" ? transport : {}),
		NSAllowsArbitraryLoads: false,
		NSAllowsLocalNetworking: true,
	};
	await fs.writeFile(infoPath, plist.build(info));
}

/**
 * A no-core (external-runtime) package must not regain a bundled sidecar: an
 * `extraResources` leak would silently turn an external install back into a
 * bundled one and defeat the updater variant separation. Fail the build instead
 * of shipping that. Bundled packages carry no marker and keep the status quo.
 */
async function verifyNoCoreBundle(context) {
	// For macOS, appOutDir is the platform output dir that CONTAINS the app
	// bundle — same contract restoreMacAts relies on (appOutDir/omp.app/…).
	const resourcesDir =
		context.electronPlatformName === "darwin"
			? path.join(context.appOutDir, "omp.app", "Contents", "Resources")
			: path.join(context.appOutDir, "resources");
	if (!(await exists(path.join(resourcesDir, EXTERNAL_RUNTIME_MARKER)))) return;
	const sidecarName = context.electronPlatformName === "win32" ? "omp.exe" : "omp";
	if (await exists(path.join(resourcesDir, sidecarName))) {
		throw new Error(`external-runtime package must not bundle a sidecar: found ${sidecarName} in resources`);
	}
	console.log(`[after-pack] external-runtime (no-core) package: resources contain no bundled omp sidecar`);
}

async function afterPack(context) {
	if (context.electronPlatformName === "darwin") await restoreMacAts(context);
	await verifyNoCoreBundle(context);
}

module.exports = { afterPack };
