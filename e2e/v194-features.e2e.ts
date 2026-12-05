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
	profile = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-v194-e2e-"));
	const project = path.join(profile, "project");
	const userData = path.join(profile, "desktop");
	const agent = path.join(profile, "agent");
	await Promise.all([fs.mkdir(project), fs.mkdir(userData), fs.mkdir(agent)]);
	await fs.writeFile(path.join(userData, "prefs.json"), JSON.stringify({ language: "en", firstRunComplete: true }));

	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: agent,
		PI_CONFIG_DIR: path.relative(os.homedir(), profile),
		OMP_PROFILE: "",
		PI_PROFILE: "",
		// Use the REAL compiled bundled omp sidecar binary!
		OMP_BUNDLED_OMP: path.resolve("resources/omp"),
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
	// Wait for the real omp sidecar to connect and become ready.
	await expect(page.getByRole("button", { name: "Schedule prompt" })).toBeEnabled({ timeout: 30_000 });
	// Dismiss any startup modal (e.g. changelog or foreign-config review on fresh profile).
	await page.waitForTimeout(1000);
	for (let attempt = 0; attempt < 5; attempt++) {
		const overlay = page.locator(".omp-dialog-overlay");
		if ((await overlay.count()) === 0) break;
		const closeBtn = overlay
			.locator(
				'button[aria-label="Close"], button:has-text("Skip"), button:has-text("Later"), button:has-text("Close")',
			)
			.first();
		if ((await closeBtn.count()) > 0) {
			await closeBtn.click();
		} else {
			await page.keyboard.press("Escape");
		}
		await page.waitForTimeout(300);
	}
	await fs.mkdir(path.resolve("test-results"), { recursive: true });
});

test.afterAll(async () => {
	if (app) await app.evaluate(({ app }) => app.exit(0));
	if (profile) await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("real omp sidecar v19.4.1+ Coding GUI & Bots UI verification in Light & Dark themes", async () => {
	test.setTimeout(120_000);

	const composer = page.locator("textarea").first();

	// 1. Schedule popover: viewport clamping + preset scheduling + live countdown strip + cancel
	await composer.fill("Review the v19.4.1 release checklist");
	const scheduleBtn = page.getByRole("button", { name: "Schedule prompt" });
	await expect(scheduleBtn).toBeVisible();
	await scheduleBtn.click();

	const popover = page.locator(".omp-schedule-popover");
	await expect(popover).toBeVisible();
	const popBox = await popover.boundingBox();
	expect(popBox).not.toBeNull();
	if (popBox) {
		expect(popBox.x).toBeGreaterThanOrEqual(8);
		expect(popBox.y).toBeGreaterThanOrEqual(8);
		expect(popBox.x + popBox.width).toBeLessThanOrEqual(1352);
		expect(popBox.y + popBox.height).toBeLessThanOrEqual(852);
	}
	await page.screenshot({
		path: "test-results/v194-schedule-popover-light.png",
		scale: "css",
		animations: "disabled",
	});

	await popover.getByRole("button", { name: "In 15m" }).click();
	const strip = page.locator(".omp-schedule-strip");
	await expect(strip).toBeVisible({ timeout: 10_000 });
	await expect(strip).toContainText("Sends at");
	await expect(strip).toContainText(/in 1[45]m/);
	await expect(strip).toContainText("Review the v19.4.1 release checklist");
	await page.screenshot({ path: "test-results/v194-schedule-strip-light.png", scale: "css", animations: "disabled" });

	// Cancel via strip button
	await strip.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(strip).toHaveCount(0, { timeout: 10_000 });

	// Verify /schedule slash command + /schedule cancel #1 roundtrip against real omp!
	await composer.fill("/schedule 10m Slash scheduled prompt");
	await page.getByRole("button", { name: "Send (Enter)", exact: true }).click();
	await expect(strip).toBeVisible({ timeout: 10_000 });
	await expect(strip).toContainText("Slash scheduled prompt");

	// Prompt #1 was already created & cancelled above, so this second prompt has id #2.
	// Verify cancelling a non-existent id (#1) warns cleanly, then cancelling #2 clears the strip.
	await composer.fill("/schedule cancel #1");
	await page.getByRole("button", { name: "Send (Enter)", exact: true }).click();
	await expect(page.getByText("No matching scheduled prompt to cancel")).toBeVisible({ timeout: 5_000 });
	await expect(strip).toBeVisible();

	await composer.fill("/schedule cancel #2");
	await page.getByRole("button", { name: "Send (Enter)", exact: true }).click();
	await expect(strip).toHaveCount(0, { timeout: 10_000 });

	// 1b. Issue #99 Part B: per-session Tool Approval override against real omp sidecar
	const approvalBtn = page
		.getByRole("button", { name: /Full access|Approve edits|Ask every time|Ask \(remember\)/i })
		.first();
	await expect(approvalBtn).toBeVisible();
	await approvalBtn.click();
	const approvalMenu = page.getByRole("menu");
	await expect(approvalMenu).toBeVisible();
	await expect(approvalMenu).toContainText("This session only");
	await approvalMenu.getByRole("menuitemradio", { name: /Ask every time/i }).click();
	await expect(approvalMenu).toHaveCount(0);
	// Reopen to verify Session override pill + Use global default action, then reset
	await page
		.getByRole("button", { name: /Ask every time/i })
		.first()
		.click();
	await expect(approvalMenu).toContainText("Session override");
	await expect(approvalMenu).toContainText("Use global default");
	await page.screenshot({
		path: "test-results/v194-approval-session-scope-light.png",
		scale: "css",
		animations: "disabled",
	});
	await approvalMenu.getByRole("menuitem", { name: "Use global default" }).click();
	await expect(approvalMenu).toHaveCount(0);

	// 2. Open Providers window via /login (real catalog providers, vendor grouping, ProviderMark)
	await composer.fill("/login");
	await page.getByRole("button", { name: "Send (Enter)", exact: true }).click();
	await expect(page.locator(".omp-provider-mark").first()).toBeVisible({ timeout: 15_000 });
	await page.screenshot({ path: "test-results/v194-providers-light.png", scale: "css", animations: "disabled" });
	// Return to coding chat before entering Bots so "Back to coding" lands on the chat composer.
	await page.getByRole("button", { name: "Back" }).first().click();

	// 3. Switch to Bots mode and inspect Capabilities & Safety + Active Core Capabilities + Activity
	await page.getByRole("button", { name: "Bots" }).click();
	await expect(page.getByText("Chief", { exact: true }).first()).toBeVisible({ timeout: 15_000 });

	// Open Settings drawer -> scroll to Capabilities & Safety card
	await page.getByRole("banner").getByRole("button", { name: "Settings", exact: true }).click();
	const inspector = page.getByLabel("Bot inspector");
	await expect(inspector).toContainText("Capabilities & Safety");
	await expect(inspector).toContainText("Semantic Act (act / expect)");
	await expect(inspector).toContainText("Host desktop control");
	await expect(inspector).toContainText("Cross-instance Agent Mesh");
	await inspector.getByText("Capabilities & Safety").scrollIntoViewIfNeeded();
	await page.screenshot({ path: "test-results/v194-bots-settings-light.png", scale: "css", animations: "disabled" });

	// Enable desktop control + mesh and Save
	const capSwitches = inspector.getByRole("switch");
	const switchCount = await capSwitches.count();
	expect(switchCount).toBeGreaterThanOrEqual(2);
	await capSwitches.nth(0).click();
	await capSwitches.nth(1).click();
	await inspector.getByRole("button", { name: "Save", exact: true }).click();

	// Open Computer drawer -> Active Core Capabilities chips + Takeover elapsed timer
	await page.getByRole("button", { name: "Computer", exact: true }).click();
	await expect(inspector).toContainText("Active Core Capabilities");
	await expect(inspector).toContainText("Browser CDP / ARIA");
	await expect(inspector).toContainText("Desktop AX");
	await expect(inspector).toContainText("Agent Mesh");
	await inspector.getByRole("button", { name: "Take control" }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Take control" }).click();
	await expect(inspector).toContainText("Human control ·");
	await page.screenshot({ path: "test-results/v194-bots-computer-light.png", scale: "css", animations: "disabled" });
	await inspector.getByRole("button", { name: "Release control" }).click();

	// Open Activity drawer -> Approvals section + Recent runs
	await page.getByRole("button", { name: "Activity", exact: true }).click();
	await expect(inspector).toContainText("Recent runs");

	// Switch back to Coding, switch to Dark theme (Graphite), and capture Dark theme visual checks
	await page.getByRole("button", { name: "Back to coding" }).click();
	await expect(page.getByRole("button", { name: "Send (Enter)", exact: true })).toBeVisible();

	await page.locator('button[aria-label*="theme" i]').first().click();
	const themePicker = page.getByRole("dialog");
	await themePicker.getByPlaceholder("Search themes…").fill("Graphite");
	await themePicker.locator("button[aria-pressed]").filter({ hasText: "Graphite" }).click();
	await expect(themePicker).toHaveCount(0);

	// Capture Dark Providers via /login
	await composer.fill("/login");
	await page.getByRole("button", { name: "Send (Enter)", exact: true }).click();
	await expect(page.locator(".omp-provider-mark").first()).toBeVisible({ timeout: 15_000 });
	await page.screenshot({ path: "test-results/v194-providers-dark.png", scale: "css", animations: "disabled" });

	// Capture Dark Bots Settings + Capabilities
	await page.getByRole("button", { name: "Bots" }).click();
	await expect(page.getByText("Chief", { exact: true }).first()).toBeVisible();
	await page.getByRole("banner").getByRole("button", { name: "Settings", exact: true }).click();
	const darkInspector = page.getByLabel("Bot inspector");
	await expect(darkInspector).toContainText("Capabilities & Safety");
	await darkInspector.getByText("Capabilities & Safety").scrollIntoViewIfNeeded();
	await page.screenshot({ path: "test-results/v194-bots-settings-dark.png", scale: "css", animations: "disabled" });

	// 4. Verify v19.4.4 native features against the real compiled omp sidecar:
	//    (a) /secrets dialog save/insert/delete, (b) paste-secret banner redaction,
	//    (c) Session Info /sampling controls, (d) Model Compare Frontier chart.
	await page.getByRole("button", { name: "Back to coding" }).click();
	await expect(composer).toBeVisible();

	// (a) /secrets dialog round-trip
	await composer.fill("/secrets");
	await page.getByRole("button", { name: "Send (Enter)", exact: true }).click();
	const secretsDialog = page.getByRole("dialog", { name: "Secrets" });
	await expect(secretsDialog).toBeVisible({ timeout: 10_000 });
	await secretsDialog.getByRole("textbox", { name: "Secret name" }).fill("e2e-demo");
	await secretsDialog.locator('input[type="password"]').fill("sk-ant-api03-e2edemosecretvalue1234567890");
	await secretsDialog.getByRole("button", { name: "Save secret", exact: true }).click();
	await expect(secretsDialog).toContainText("@s:e2e-demo", { timeout: 10_000 });
	await page.screenshot({ path: "test-results/v1944-secrets-dark.png", scale: "css", animations: "disabled" });
	await secretsDialog.getByRole("button", { name: "Insert", exact: true }).first().click();
	await expect(secretsDialog).toHaveCount(0);
	await expect(composer).toHaveValue(/@s:e2e-demo/);
	await composer.fill("");

	// (b) Paste-secret banner redaction on real paste (including collapsed multi-line paste!)
	const fakeKey = "sk-ant-api03-pasteBannerTestSecretValue9876543210";
	await composer.focus();
	await composer.evaluate((el, secret) => {
		const dt = new DataTransfer();
		dt.setData("text/plain", `Use ${secret} here`);
		el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
		const ta = el as HTMLTextAreaElement;
		const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		setter?.call(ta, `Use ${secret} here`);
		ta.dispatchEvent(new Event("input", { bubbles: true }));
	}, fakeKey);
	const secretBanner = page.locator("[data-secret-paste-banner]");
	await expect(secretBanner).toBeVisible({ timeout: 5_000 });
	await page.screenshot({ path: "test-results/v1944-secret-banner-dark.png", scale: "css", animations: "disabled" });
	await secretBanner.getByRole("button", { name: "Hide for session", exact: true }).click();
	await expect(secretBanner).toHaveCount(0, { timeout: 10_000 });
	await expect(composer).toHaveValue(/Use @s:\S+ here/);
	await composer.fill("");

	// (c) Session Info docked page via Session actions menu: Sampling Overrides round-trip
	await page.getByRole("button", { name: "Session actions", exact: true }).click();
	await page.getByRole("menuitem", { name: "Session info", exact: false }).click();
	const workspacePage = page.locator("[data-workspace-page]");
	const sessionInfo = workspacePage.getByRole("region", { name: "Session Info", exact: true });
	await expect(sessionInfo).toBeVisible({ timeout: 10_000 });
	await expect(sessionInfo).toContainText("Sampling Overrides");
	const tempInput = sessionInfo.getByRole("spinbutton", { name: "temperature" });
	await expect(tempInput).toBeVisible();
	await tempInput.fill("0.7");
	await tempInput.press("Enter");
	await expect(sessionInfo).toContainText("Override", { timeout: 10_000 });
	await page.screenshot({ path: "test-results/v1944-session-info-dark.png", scale: "css", animations: "disabled" });
	await sessionInfo.getByRole("button", { name: "Reset to default" }).first().click();
	await sessionInfo.getByRole("button", { name: "Back to chat", exact: true }).click();
	await expect(composer).toBeVisible();

	// (d) Model Comparison Frontier toggle
	await composer.fill("/compare");
	await page.getByRole("button", { name: "Send (Enter)", exact: true }).click();
	await expect(workspacePage).toContainText("Model Comparison", { timeout: 15_000 });
	const frontierBtn = workspacePage.getByRole("button", { name: "Frontier", exact: true });
	await frontierBtn.click();
	await expect(frontierBtn).toHaveAttribute("aria-pressed", "true");
	await page.screenshot({ path: "test-results/v1944-frontier-dark.png", scale: "css", animations: "disabled" });

	expect(pageErrors).toEqual([]);
});
