import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";

test("local MP4 and WebM play and seek inside a restored conversation", async () => {
	const profile = await fs.mkdtemp(path.join(os.tmpdir(), "omp-video-e2e-"));
	const userData = path.join(profile, "desktop");
	const agent = path.join(profile, "agent");
	await fs.mkdir(userData);
	await fs.mkdir(agent);
	// A runnable model keeps the welcome dialog from covering the conversation.
	await fs.writeFile(
		path.join(agent, "models.yml"),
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
	for (const [extension, codec] of [
		["mp4", "libx264"],
		["webm", "libvpx"],
	]) {
		execFileSync("ffmpeg", [
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=size=480x270:rate=10",
			"-t",
			"4",
			"-c:v",
			codec,
			"-pix_fmt",
			"yuv420p",
			path.join(profile, `clip.${extension}`),
		]);
	}
	const sessionPath = path.join(profile, "video-session.jsonl");
	const timestamp = new Date().toISOString();
	const webmPath = process.platform === "win32" ? path.join(profile, "clip.webm") : "clip.webm";
	const content = `# Inline video playback\n\n<video src="clip.mp4" title="Autoplay clip" autoplay></video>\n\n![MP4 clip](clip.mp4)\n\n<video src="${webmPath}" title="WebM clip"></video>`;
	await fs.writeFile(
		sessionPath,
		`${[
			{ type: "session", version: 3, id: randomUUID(), timestamp, cwd: profile },
			{
				type: "message",
				id: "aabbccdd",
				parentId: null,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "text", text: content }],
					api: "openai-completions",
					provider: "test",
					model: "test",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
			},
		]
			.map(value => JSON.stringify(value))
			.join("\n")}\n`,
	);
	await fs.writeFile(
		path.join(userData, "prefs.json"),
		JSON.stringify({
			language: "en",
			firstRunComplete: true,
			tabLayouts: [{ version: 1, tabs: [{ cwd: profile, sessionPath, kind: "agent" }], activeIndex: 0 }],
		}),
	);
	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: agent,
		PI_CONFIG_DIR: path.relative(os.homedir(), profile),
		OMP_PROFILE: "",
		PI_PROFILE: "",
	};
	Reflect.deleteProperty(env, "ELECTRON_RUN_AS_NODE");
	const app = await electron.launch({
		args: [path.resolve("out/main/index.js"), `--user-data-dir=${userData}`],
		env,
	});
	try {
		const page = await app.firstWindow();
		page.on("pageerror", error => console.log("Renderer error:", error.message));
		page.on("console", message => {
			if (message.type() === "error") console.log("Renderer console:", message.text());
		});
		const videos = page.locator("video");
		try {
			await expect(videos).toHaveCount(3);
		} catch (error) {
			console.log(
				"GUI runtime:",
				await fs.readFile(path.join(userData, "logs", "gui-runtime.jsonl"), "utf8").catch(() => ""),
			);
			console.log("Page URL:", page.url());
			await page.screenshot({ path: "test-results/video-start-failure.png" });
			throw error;
		}
		const automatic = videos.nth(0);
		expect(await automatic.evaluate((node: HTMLVideoElement) => node.autoplay)).toBe(true);
		await expect.poll(() => automatic.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(0.1);
		await page.screenshot({ path: "test-results/video-loaded.png" });
		for (let index = 1; index < 3; index++) {
			const video = videos.nth(index);
			await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState)).toBeGreaterThanOrEqual(2);
			expect(await video.evaluate((node: HTMLVideoElement) => node.autoplay)).toBe(false);
			expect(await video.evaluate((node: HTMLVideoElement) => node.paused)).toBe(true);
			expect(await video.evaluate((node: HTMLVideoElement) => node.currentTime)).toBe(0);
			// Use native controls; seeking while paused cannot pass through ordinary playback.
			await video.focus();
			await page.keyboard.press("Space");
			await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(0.1);
			await page.keyboard.press("Space");
			await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.paused)).toBe(true);
			const beforeSeek = await video.evaluate((node: HTMLVideoElement) => node.currentTime);
			const player = (await video.boundingBox())!;
			await page.mouse.click(player.x + player.width * 0.75, player.y + player.height - 23);
			await expect
				.poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime))
				.toBeGreaterThan(beforeSeek + 1);
			expect(await video.evaluate((node: HTMLVideoElement) => node.paused)).toBe(true);
		}
		await page.screenshot({ path: "test-results/video-smoke.png" });
		console.log("Explicit autoplay started without interaction; manual MP4/WebM playback and paused seeking passed");
	} finally {
		await app.close();
		await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});
