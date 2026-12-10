/**
 * `omp://session/<id>?message=<entry-id>` against the real core: the link opens
 * the session and shows that message, whether it starts the app or finds it
 * running (gui#106).
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "@playwright/test";
import { type ElectronApplication, _electron as electron, type Page } from "playwright";

const LINKED = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0106";
const OTHER = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0107";
const LINK = `omp://session/${LINKED}?message=0000u003`;
const START = Date.parse("2026-12-07T11:00:00.000Z");
const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let profile: string;
let project: string;
let otherProject: string;
let app: ElectronApplication | undefined;

test.beforeEach(async () => {
	profile = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-links-"));
	project = path.join(profile, "project");
	otherProject = path.join(profile, "other-project");
	await Promise.all(
		[project, otherProject, path.join(profile, "desktop"), path.join(profile, "agent")].map(dir => fs.mkdir(dir)),
	);
	await fs.writeFile(
		path.join(profile, "agent", "models.yml"),
		JSON.stringify({
			providers: {
				fixture: {
					api: "openai-responses",
					baseUrl: "http://127.0.0.1:1",
					auth: "none",
					models: [{ id: "standard" }],
				},
			},
		}),
	);
});

test.afterEach(async () => {
	if (app) await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
	app = undefined;
	await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Thirty exchanges, so the third is far above the bottom a session opens at. */
async function saveSession(id: string, cwd: string): Promise<string> {
	const lines: object[] = [
		{ type: "session", version: 3, id, title: `Saved ${id}`, timestamp: new Date(START).toISOString(), cwd },
	];
	let parentId: string | null = null;
	for (let i = 1; i <= 30; i++) {
		const at = START + i * 2_000;
		const number = String(i).padStart(3, "0");
		lines.push(
			{
				type: "message",
				id: `0000u${number}`,
				parentId,
				timestamp: new Date(at).toISOString(),
				message: {
					role: "user",
					content: [{ type: "text", text: `Question ${number}. ${"padding ".repeat(20)}` }],
					timestamp: at,
				},
			},
			{
				type: "message",
				id: `0000a${number}`,
				parentId: `0000u${number}`,
				timestamp: new Date(at + 1_000).toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "text", text: `Answer ${number}. ${"details ".repeat(40)}` }],
					api: "openai-responses",
					provider: "fixture",
					model: "standard",
					usage: USAGE,
					stopReason: "stop",
					timestamp: at + 1_000,
				},
			},
		);
		parentId = `0000a${number}`;
	}
	const file = path.join(profile, "agent", "sessions", path.basename(cwd), `2026-12-07T11-00-00-000Z_${id}.jsonl`);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
	return file;
}

async function launch(argument: string | undefined, prefs: object = {}): Promise<ElectronApplication> {
	const desktop = path.join(profile, "desktop");
	await fs.writeFile(
		path.join(desktop, "prefs.json"),
		JSON.stringify({ language: "en", firstRunComplete: true, ...prefs }),
	);
	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: path.join(profile, "agent"),
		PI_CONFIG_DIR: path.relative(os.homedir(), profile),
		OMP_PROFILE: "",
		PI_PROFILE: "",
		OMP_BUNDLED_OMP: path.resolve("resources/omp"),
		OMP_DAEMON_DIR: path.join(profile, "daemon"),
	};
	Reflect.deleteProperty(env, "ELECTRON_RUN_AS_NODE");
	Reflect.deleteProperty(env, "OMP_SIDECAR");
	app = await electron.launch({
		args: [path.resolve("out/main/index.js"), ...(argument ? [argument] : []), `--user-data-dir=${desktop}`],
		env,
	});
	return app;
}

/** What macOS does for a clicked link. */
function openUrl(target: ElectronApplication, url: string): Promise<void> {
	return target.evaluate(({ app }, link) => {
		app.emit("open-url", { preventDefault() {} }, link);
	}, url);
}

async function expectLinkedMessage(page: Page): Promise<void> {
	await expect(page.getByText(/^Question 003\./)).toBeInViewport({ timeout: 20_000 });
}

const tabFor = (cwd: string, sessionPath: string) => ({ cwd, sessionPath, kind: "agent" });

test("a link that starts the app as an argument shows its message", async () => {
	await saveSession(LINKED, project);
	const page = await (await launch(LINK)).firstWindow();
	await expectLinkedMessage(page);
});

test("a link handed over before the window has loaded shows its message", async () => {
	await saveSession(LINKED, project);
	const started = await launch(project);
	await openUrl(started, LINK);
	await expectLinkedMessage(await started.firstWindow());
});

test("a link that starts the app leaves the restored tabs in place", async () => {
	await saveSession(LINKED, project);
	const other = await saveSession(OTHER, otherProject);
	const page = await (
		await launch(LINK, { tabLayouts: [{ version: 1, activeIndex: 0, tabs: [tabFor(otherProject, other)] }] })
	).firstWindow();
	await expectLinkedMessage(page);
	const paths = await page.evaluate(async () => (await window.omp.tabs.list()).map(tab => tab.sessionPath));
	expect(paths).toContain(other);
});

test("a link that starts the app selects the restored tab already on its session", async () => {
	const linked = await saveSession(LINKED, project);
	const other = await saveSession(OTHER, otherProject);
	const page = await (
		await launch(LINK, {
			tabLayouts: [{ version: 1, activeIndex: 1, tabs: [tabFor(project, linked), tabFor(otherProject, other)] }],
		})
	).firstWindow();
	await expectLinkedMessage(page);
	expect(await page.evaluate(async () => (await window.omp.tabs.list()).length)).toBe(2);
});

test("a link to the restored session shows its message", async () => {
	const linked = await saveSession(LINKED, project);
	const page = await (
		await launch(LINK, { tabLayouts: [{ version: 1, activeIndex: 0, tabs: [tabFor(project, linked)] }] })
	).firstWindow();
	await expectLinkedMessage(page);
	expect(await page.evaluate(async () => (await window.omp.tabs.list()).length)).toBe(1);
});

for (const [name, sameProject] of [
	["the open project", true],
	["another project", false],
] as const) {
	test(`a link to a session of ${name} shows its message in the running app`, async () => {
		await saveSession(LINKED, sameProject ? project : otherProject);
		const running = await launch(project);
		const page = await running.firstWindow();
		await expect
			.poll(async () => (await page.evaluate(() => window.omp.sidecar.getStatus())).status, { timeout: 20_000 })
			.toBe("ready");
		await expect(page.getByRole("textbox", { name: /Ask omp/ })).toBeVisible();
		await openUrl(running, LINK);
		await expectLinkedMessage(page);
	});
}
