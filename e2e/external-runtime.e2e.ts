import { execSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";

function resolveOmpBinary(): string {
	if (process.env.OMP_GUI_EXTERNAL_OMP) return process.env.OMP_GUI_EXTERNAL_OMP;
	try {
		return execSync("command -v omp", { encoding: "utf8" }).trim();
	} catch {
		throw new Error("No omp binary on PATH; set OMP_GUI_EXTERNAL_OMP to run this spec.");
	}
}

/**
 * The external-runtime path end to end: the GUI is pointed at a real omp
 * binary (prefs.ompRuntime external) instead of a bundled sidecar, reaches
 * `ready` through that process, classifies it as an official (non-fork) build,
 * and the persisted runtime preference round-trips. No model requests are made.
 */
test("external omp runtime boots the real omp and reports standard capabilities", async () => {
	test.setTimeout(180_000);
	const binary = resolveOmpBinary();
	const profile = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-external-e2e-"));
	const project = path.join(profile, "project");
	const desktop = path.join(profile, "desktop");
	await Promise.all([fs.mkdir(project), fs.mkdir(desktop)]);
	await fs.writeFile(
		path.join(desktop, "prefs.json"),
		JSON.stringify({ language: "en", ompRuntime: { mode: "external", path: binary } }),
	);
	const env = { ...process.env, PI_CODING_AGENT_DIR: path.join(profile, "agent"), OMP_PROFILE: "", PI_PROFILE: "" };
	// The external pref is the ONLY runtime source in this spec: no bundled
	// override, no source CLI.
	Reflect.deleteProperty(env, "OMP_BUNDLED_OMP");
	Reflect.deleteProperty(env, "OMP_SIDECAR");
	Reflect.deleteProperty(env, "ELECTRON_RUN_AS_NODE");

	const app = await electron.launch({
		args: [path.resolve("out/main/index.js"), project, `--user-data-dir=${desktop}`],
		env,
	});
	try {
		const page = await app.firstWindow();
		// The tab's sidecar reaches ready through the external binary.
		await expect
			.poll(async () => (await page.evaluate(() => window.omp.sidecar.getStatus())).status, { timeout: 90_000 })
			.toBe("ready");
		const status = await page.evaluate(() => window.omp.sidecar.getStatus());
		// Official omp lacks the fork surface; the probe classifies it standard.
		expect(status.capabilities?.forkExt).toBe(false);

		// The persisted runtime pref round-trips unchanged.
		const pref = await page.evaluate(() => window.omp.prefs.get("ompRuntime"));
		expect(pref).toEqual({ mode: "external", path: binary });
	} finally {
		// A live external sidecar can delay the quit-guard on a graceful close;
		// force-kill after a short grace so the spec's teardown cannot hang.
		const { promise: grace, resolve } = Promise.withResolvers<void>();
		const timer = setTimeout(resolve, 5000);
		await Promise.race([app.close().catch(() => {}), grace.then(() => app.process().kill("SIGKILL"))]);
		clearTimeout(timer);
		await fs.rm(profile, { recursive: true, force: true });
	}
});
