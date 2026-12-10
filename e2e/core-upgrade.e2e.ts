import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";

test("migrate inherited rules and launch a fresh preset session without changing workspace defaults", async () => {
	test.setTimeout(120_000);
	const profile = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-upgrade-"));
	const agent = path.join(profile, "agent");
	const desktop = path.join(profile, "desktop");
	const project = path.join(profile, "demo-project");
	const claude = path.join(profile, "claude");
	const fresh = path.join(profile, "new-workspace");
	await Promise.all(
		[agent, desktop, project, fresh, path.join(claude, "commands")].map(dir => fs.mkdir(dir, { recursive: true })),
	);
	await Promise.all([
		fs.writeFile(path.join(claude, "CLAUDE.md"), "A project rule"),
		fs.writeFile(path.join(claude, "commands", "review.md"), "Review"),
		fs.writeFile(path.join(agent, "AGENTS.md"), "Existing rule"),
		fs.writeFile(path.join(project, "project notes.txt"), "notes"),
		fs.writeFile(path.join(project, "demo-a.txt"), "a"),
		fs.writeFile(path.join(project, "demo-b.txt"), "b"),
		fs.writeFile(path.join(project, "migration-example.txt"), "demo"),
		fs.writeFile(path.join(desktop, "prefs.json"), JSON.stringify({ language: "en" })),
		fs.writeFile(
			path.join(agent, "models.yml"),
			JSON.stringify({
				providers: {
					fixture: {
						api: "openai-responses",
						baseUrl: "http://127.0.0.1:1",
						auth: "none",
						models: ["standard", "reviewer"].map(id => ({ id, reasoning: true })),
					},
				},
			}),
		),
		fs.writeFile(
			path.join(agent, "config.yml"),
			"defaultThinkingLevel: low\nmodelRoles:\n  default: fixture/standard\nmodelPresets:\n  review:\n    modelRoles:\n      default: fixture/reviewer\n      smol: openai/gpt-4o-mini\n    defaultThinkingLevel: high\n",
		),
	]);
	const env = {
		...process.env,
		CLAUDE_CONFIG_DIR: claude,
		PI_CODING_AGENT_DIR: agent,
		PI_CONFIG_DIR: path.relative(os.homedir(), profile),
		OMP_PROFILE: "",
		PI_PROFILE: "",
		OMP_DAEMON_DIR: path.join(profile, "daemon"),
		OMP_BUNDLED_OMP: path.resolve("resources/omp"),
	};
	Reflect.deleteProperty(env, "ELECTRON_RUN_AS_NODE");
	Reflect.deleteProperty(env, "OMP_SIDECAR");
	const app = await electron.launch({
		args: [path.resolve("out/main/index.js"), project, `--user-data-dir=${desktop}`],
		env,
	});
	try {
		const page = await app.firstWindow();
		await expect
			.poll(() => page.evaluate(async () => (await window.omp.sidecar.getStatus()).status), { timeout: 45_000 })
			.toBe("ready");
		const composer = page.locator(".omp-composer-box textarea");
		await composer.fill("@migration-ex");
		await page.locator("[data-completion-menu]").getByRole("button", { name: "Agents", exact: true }).click();
		await expect(composer).toHaveValue("@p2p:migration-ex");
		for (const scope of ["@s:", "@m:", "@"]) {
			// Switching scope reopens the menu, which is what takes the next keystroke.
			await expect(page.locator("[data-completion-menu]")).toBeVisible();
			await composer.press("Alt+ArrowLeft");
			await expect(composer).toHaveValue(`${scope}migration-ex`);
		}
		await page
			.locator("[data-completion-menu]")
			.getByRole("button", { name: /migration-example\.txt/ })
			.click();
		await expect(composer).toHaveValue("@migration-example.txt ");
		await composer.fill('before @"project n after');
		await composer.evaluate((el: HTMLTextAreaElement) => {
			el.setSelectionRange(18, 18);
			el.dispatchEvent(new Event("select"));
		});
		await page
			.locator("[data-completion-menu]")
			.getByRole("button", { name: /project notes/ })
			.click();
		await expect(composer).toHaveValue('before @"project notes.txt"  after');
		await composer.fill("review mr://42 ");
		await composer.press("Backspace");
		await expect(composer).toHaveValue("review mr://42");
		await composer.fill("review #42");
		await page
			.locator("[data-completion-menu]")
			.getByRole("button", { name: /pr:\/\/42/ })
			.click();
		await expect(composer).toHaveValue("review pr://42 ");
		await composer.press("Backspace");
		await expect(composer).toHaveValue("review ");
		await composer.fill("@demo-");
		await expect(page.locator("[data-menu-active]")).toHaveCount(2);
		await composer.press("ArrowDown");
		await expect(page.locator('[data-menu-active="true"]')).toContainText("demo-b.txt");
		await page.waitForTimeout(450);
		await composer.press("Tab");
		await expect(composer).toHaveValue("@demo-b.txt ");
		await composer.fill("@migration");
		await expect(page.locator("[data-completion-menu]")).toBeVisible();
		await composer.press("Escape");
		await page.waitForTimeout(450);
		await expect(page.locator("[data-completion-menu]")).toHaveCount(0);
		await composer.clear();
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page.getByRole("button", { name: "Review inherited configuration" }).click();
		await page.getByRole("combobox", { name: "Claude Code" }).selectOption("copy");
		await page
			.locator("section")
			.filter({ has: page.getByRole("combobox", { name: "Claude Code" }) })
			.getByRole("button", { name: "Apply", exact: true })
			.first()
			.click();
		await expect
			.poll(() => fs.readFile(path.join(agent, "commands/review.md"), "utf8").catch(() => ""))
			.toBe("Review");
		expect(await fs.readFile(path.join(agent, "AGENTS.md"), "utf8")).toBe("Existing rule");
		const retry = await page.evaluate(() => window.omp.rpc.reviewForeignConfig());
		expect(retry.data).toMatchObject({ sources: [{ name: "Claude Code", items: [{ name: "CLAUDE.md" }] }] });
		await fs.unlink(path.join(agent, "AGENTS.md"));
		await page
			.locator("section")
			.filter({ has: page.getByRole("combobox", { name: "Claude Code" }) })
			.getByRole("button", { name: "Apply", exact: true })
			.first()
			.click();
		await expect
			.poll(() => fs.readFile(path.join(agent, "AGENTS.md"), "utf8").catch(() => ""))
			.toBe("A project rule");
		await page.keyboard.press("Escape");
		await page.getByRole("button", { name: "Session actions" }).click();
		await page.getByRole("menuitem", { name: "New session — choose workspace" }).click();
		const workspace = page.getByRole("dialog", { name: "New session — choose workspace" });
		await app.evaluate(({ dialog }, folder) => {
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		}, fresh);
		await workspace.getByRole("button", { name: "Add project…" }).click();
		await expect(workspace.getByRole("button", { name: /new-workspace/, pressed: true })).toContainText(fresh);
		await workspace.getByRole("combobox").selectOption("review");
		await workspace.getByRole("button", { name: "New session", exact: true }).click();
		await expect(workspace).toHaveCount(0);
		await expect
			.poll(() => page.evaluate(async () => (await window.omp.rpc.getSettings(["defaultThinkingLevel"])).data), {
				timeout: 45_000,
			})
			.toMatchObject({ values: { defaultThinkingLevel: "high" } });
		expect(await fs.readFile(path.join(agent, "config.yml"), "utf8")).toContain("defaultThinkingLevel: low");
		const settings = () =>
			page.evaluate(async () => (await window.omp.rpc.getSettings(["modelRoles", "defaultThinkingLevel"])).data);
		const expected = { values: { modelRoles: { smol: "openai/gpt-4o-mini" }, defaultThinkingLevel: "high" } };
		const state = () => page.evaluate(async () => (await window.omp.rpc.getState()).data);
		expect(await state()).toMatchObject({ model: { id: "reviewer" }, thinkingLevel: "high" });
		expect(await settings()).toMatchObject(expected);
		expect((await page.evaluate(() => window.omp.rpc.bash("echo preset"))).success).toBe(true);
		const saved = await page.evaluate(
			async () => ((await window.omp.rpc.getState()).data as { sessionFile: string }).sessionFile,
		);
		expect((await page.evaluate(() => window.omp.rpc.newSession())).success).toBe(true);
		// Reopening a session only records that it was opened.
		const conversation = async () =>
			(await fs.readFile(saved, "utf8")).split("\n").filter(line => !line.includes('"session_activation"'));
		const savedConversation = await conversation();
		expect(await state()).toMatchObject({ model: { id: "standard" }, thinkingLevel: "low" });
		expect(await settings()).toMatchObject({ values: { defaultThinkingLevel: "low" } });
		expect(await settings()).not.toMatchObject({ values: { modelRoles: { smol: "openai/gpt-4o-mini" } } });
		expect((await page.evaluate(file => window.omp.rpc.switchSession(file), saved)).success).toBe(true);
		expect(await settings()).toMatchObject(expected);
		await page.evaluate(sessionPath => window.omp.sidecar.restart({ sessionPath }), saved);
		await expect.poll(settings, { timeout: 45_000 }).toMatchObject(expected);
		expect(await state()).toMatchObject({ model: { id: "reviewer" }, thinkingLevel: "high", sessionFile: saved });
		expect(await conversation()).toEqual(savedConversation);
	} finally {
		await app.close();
		await fs.rm(profile, { recursive: true, force: true });
	}
});
