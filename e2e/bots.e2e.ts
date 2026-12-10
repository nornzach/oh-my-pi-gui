import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "@playwright/test";
import { type ElectronApplication, _electron as electron, type Page } from "playwright";

let app: ElectronApplication;
let page: Page;
let profile: string;
const pageErrors: string[] = [];

test.beforeAll(async () => {
	profile = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-bots-e2e-"));
	const project = path.join(profile, "project");
	const userData = path.join(profile, "desktop");
	const agent = path.join(profile, "agent");
	await Promise.all([fs.mkdir(project), fs.mkdir(userData), fs.mkdir(agent)]);
	await fs.writeFile(path.join(userData, "prefs.json"), JSON.stringify({ language: "en", firstRunComplete: true }));
	const fixture = path.resolve("e2e/sidecar-fixture.ts");
	await fs.chmod(fixture, 0o755);
	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: agent,
		PI_CONFIG_DIR: path.relative(os.homedir(), profile),
		OMP_PROFILE: "",
		PI_PROFILE: "",
		OMP_BUNDLED_OMP: fixture,
		OMP_FIXTURE_EMIT_PROMPT_RESULT: "1",
		OMP_GUI_TEST_STATS_BINARY: path.resolve("resources/omp"),
	};
	Reflect.deleteProperty(env, "ELECTRON_RUN_AS_NODE");
	app = await electron.launch({
		args: [path.resolve("out/main/index.js"), project, `--user-data-dir=${userData}`],
		env,
	});
	page = await app.firstWindow();
	page.on("pageerror", error => pageErrors.push(error.message));
	await page.setViewportSize({ width: 1360, height: 860 });
	await page.waitForFunction(() => window.omp?.bots != null);
});

test.afterAll(async () => {
	if (app) await app.evaluate(({ app }) => app.exit(0));
	if (profile) await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("full Bot workflow end-to-end: chat, cancel-unblocks-queue, reset, bot/group creation, computer, routines, activity, settings & themes", async () => {
	test.setTimeout(120_000);

	// 1. Switch from Coding workspace into Bots mode via sidebar button
	await page.getByRole("button", { name: "Bots" }).click();
	await expect(page.getByText("Chief", { exact: true }).first()).toBeVisible();
	// A healthy local host shows only its dot.
	await expect(page.getByTitle("Connected", { exact: true })).toBeVisible();

	// 2. Send a fast prompt -> proves EventBatcher.flushNow() + persistence delivers reply before 32ms race
	const chiefComposer = page.getByLabel("Message Chief…");
	await chiefComposer.fill("hello chief");
	await chiefComposer.press("Enter");
	await expect(page.locator('[data-bot-message-role="user"]')).toContainText("hello chief");
	await expect(page.locator('[data-bot-message-role="assistant"]').last()).toContainText("Local fixture reply");

	// 3. Send slow streaming turn + queued follow-up -> cancel active run -> verify queue drains & executes #2
	await chiefComposer.fill("fixture slow");
	await chiefComposer.press("Enter");
	await expect(page.getByText("Working slow step...")).toBeVisible();

	await chiefComposer.fill("second after cancel");
	await chiefComposer.press("Enter");
	const queued = page.locator("[data-bot-queued-run]");
	await expect(queued).toContainText("second after cancel");
	// Live stream stays visible while #2 is queued
	await expect(page.getByText("Working slow step...")).toBeVisible();

	await page.locator(".omp-bot-composer").getByRole("button", { name: "Stop run" }).click();
	await expect(queued).toHaveCount(0);
	await expect(page.locator('[data-bot-message-role="assistant"]')).toHaveCount(3);
	await expect(page.locator('[data-bot-message-role="assistant"]').last()).toContainText("Local fixture reply");

	// Capture clean light-mode workspace screenshot with populated conversation
	await fs.mkdir(path.resolve("test-results"), { recursive: true });
	await page.screenshot({ path: "test-results/bots-audit-light.png", scale: "css", animations: "disabled" });

	// 4. Reset session clears chat transcript cleanly
	await page.getByRole("button", { name: "Clear conversation session" }).click();
	await page.getByRole("button", { name: "Confirm reset" }).click();
	await expect(page.getByText("Start a conversation with Chief")).toBeVisible();

	// 5. Create a specialist Bot via CreateBotDialog
	await page.getByRole("button", { name: "New Bot" }).first().click();
	const createBotDialog = page.getByRole("dialog");
	await expect(createBotDialog).toBeVisible();
	await createBotDialog.getByPlaceholder("e.g. Research assistant").fill("Reviewer");
	await createBotDialog.getByPlaceholder("e.g. Research analyst").fill("Code Auditor");
	await createBotDialog.getByRole("button", { name: "Create bot" }).click();
	await expect(createBotDialog).toHaveCount(0);
	await expect(page.getByText("Start a conversation with Reviewer")).toBeVisible();

	// Send a message to Reviewer as well
	const reviewerComposer = page.getByLabel("Message Reviewer…");
	await reviewerComposer.fill("audit check");
	await reviewerComposer.press("Enter");
	await expect(page.locator('[data-bot-message-role="assistant"]').first()).toContainText("Local fixture reply");

	// Switch back to Chief in sidebar
	await page.locator("aside").getByText("Chief", { exact: true }).first().click();
	await expect(page.getByText("Start a conversation with Chief")).toBeVisible();

	// 6. Create a Group chat and send @Reviewer message
	await page.getByRole("button", { name: "New Group" }).first().click();
	const createGroupDialog = page.getByRole("dialog");
	await expect(createGroupDialog).toBeVisible();
	await createGroupDialog.getByPlaceholder("e.g. Release squad").fill("Launch Room");
	await createGroupDialog.getByRole("button", { name: /Reviewer/ }).click();
	await createGroupDialog.getByRole("button", { name: "Create group" }).click();
	await expect(createGroupDialog).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "Launch Room" })).toBeVisible();

	const groupComposer = page.getByLabel("Message #Launch Room (type @ to mention a bot)…");
	await groupComposer.fill("@Reviewer please review");
	await groupComposer.press("Enter");
	await expect(page.getByText("Local fixture reply")).toBeVisible();

	// Select Chief again before testing per-bot drawers
	await page.locator("aside").getByText("Chief", { exact: true }).first().click();
	await expect(page.getByText("Start a conversation with Chief")).toBeVisible();

	// 7. Computer drawer: run terminal command, inspect workspace file, edit/save, takeover & release
	await page.getByRole("button", { name: "Computer", exact: true }).click();
	const inspector = page.getByLabel("Bot inspector");
	await expect(inspector).toBeVisible();
	const terminalInput = inspector.getByPlaceholder("Run a shell command in this bot workspace…");
	await terminalInput.fill("echo audit-ok > audit.txt");
	await inspector.getByRole("button", { name: "Run", exact: true }).click();
	await expect(inspector).toContainText("$ echo audit-ok > audit.txt");

	await inspector.getByRole("button", { name: "Refresh files" }).click();
	await expect(inspector.getByRole("button", { name: /audit\.txt/ })).toBeVisible();
	await inspector.getByRole("button", { name: /audit\.txt/ }).click();
	const editor = inspector.locator("textarea").last();
	await expect(editor).toHaveValue("audit-ok\n");
	await editor.fill("audit-updated");
	await inspector.getByRole("button", { name: "Write", exact: true }).click();

	await inspector.getByRole("button", { name: "Take control" }).click();
	const takeoverDialog = page.getByRole("dialog");
	await takeoverDialog.getByRole("button", { name: "Take control" }).click();
	await expect(inspector.getByRole("button", { name: "Release control" })).toBeVisible();
	await inspector.getByRole("button", { name: "Release control" }).click();
	await expect(inspector.getByRole("button", { name: "Take control" })).toBeVisible();

	// 8. Routines drawer
	await page.getByRole("button", { name: "Routines", exact: true }).click();
	await expect(inspector).toContainText("No routines scheduled.");
	await inspector
		.getByLabel("e.g. Every weekday at 9am, summarize my unread messages.")
		.fill("Every day check workspace status");
	await inspector.getByRole("button", { name: "Ask bot" }).click();

	// 9. Activity drawer
	await page.getByRole("button", { name: "Activity", exact: true }).click();
	await expect(inspector).toContainText("Recent runs");
	await expect(inspector).toContainText("Audit trail");

	// 10. Settings drawer: edit Chief role, save, and verify Scheme B SSH Remote Deploy modal
	// Each roster row has a Settings button of its own.
	await page.locator('button[aria-pressed][aria-label="Settings"]').click();
	await expect(inspector).toContainText("Host & execution mode");
	await expect(inspector).toContainText("Bot profile");
	await inspector.getByRole("button", { name: /Remote/i }).click();
	await inspector.getByRole("button", { name: "SSH Deploy" }).click();
	const sshModal = page.getByRole("dialog");
	await expect(sshModal).toBeVisible();
	await expect(sshModal).toContainText("Cloudflare Tunnel (HTTPS)");
	await sshModal.getByRole("button", { name: "Close" }).click();
	await expect(sshModal).toHaveCount(0);
	await inspector.getByRole("button", { name: /Local/i }).first().click();
	await inspector.getByLabel("Role").fill("Lead Orchestrator");
	await inspector.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Lead Orchestrator").first()).toBeVisible();

	// 11. Back to coding workspace cleanly exits Bots mode -> switch theme to dark (Graphite) -> reopen Bots & capture dark screenshot
	await page.getByRole("button", { name: "Back to coding" }).click();
	await expect(page.getByRole("button", { name: "Send (Enter)", exact: true })).toBeVisible();

	const codeComposer = page.locator("textarea").first();
	await codeComposer.fill("/theme");
	await page.getByRole("button", { name: "Send (Enter)", exact: true }).click();
	const themePicker = page.getByRole("dialog");
	await themePicker.getByPlaceholder("Search themes…").fill("Graphite");
	await themePicker.locator("button[aria-pressed]").filter({ hasText: "Graphite" }).click();
	await expect(themePicker).toHaveCount(0);

	await page.getByRole("button", { name: "Bots" }).click();
	await expect(page.getByText("Chief", { exact: true }).first()).toBeVisible();
	await page.screenshot({ path: "test-results/bots-audit-dark.png", scale: "css", animations: "disabled" });

	expect(pageErrors).toEqual([]);
});
