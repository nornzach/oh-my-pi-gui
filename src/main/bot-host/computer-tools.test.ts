import { describe, expect, it } from "bun:test";
import { type ComputerCommandRunner, ComputerToolExecutor } from "./computer-tools";

function makeValidPngBase64(): string {
	const bytes = new Uint8Array([
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
		0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
	]);
	return Buffer.from(bytes).toString("base64");
}

describe("ComputerToolExecutor", () => {
	it("refuses desktop mutations while human takeover is held, but allows read-only screenshots", async () => {
		const calls: string[][] = [];
		const runner: ComputerCommandRunner = {
			command: async (_botId, args) => {
				calls.push(args);
				if (args.join(" ").includes("scrot")) {
					return { stdout: makeValidPngBase64(), stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		let takeover = true;
		const executor = new ComputerToolExecutor(runner, () => takeover);

		const clickWhileTakeover = await executor.execute("bot-1", "computer_click", { x: 100, y: 200 });
		expect(clickWhileTakeover.isError).toBe(true);
		expect(clickWhileTakeover.content[0]?.text).toContain("Takeover mode");
		expect(calls).toHaveLength(0);

		const shotWhileTakeover = await executor.execute("bot-1", "computer_screenshot", {});
		expect(shotWhileTakeover.isError).toBeUndefined();
		expect(shotWhileTakeover.content[0]?.type).toBe("image");
		expect(shotWhileTakeover.content[0]?.mimeType).toBe("image/png");

		takeover = false;
		const clickAfterRelease = await executor.execute("bot-1", "computer_click", { x: 120, y: 240, count: 2 });
		expect(clickAfterRelease.isError).toBeUndefined();
		expect(calls.at(-1)).toContain("xdotool");
		expect(calls.at(-1)).toContain("120");
		expect(calls.at(-1)).toContain("240");
	});

	it("validates coordinates, key chords, URLs, and tracks background exec lifecycle", async () => {
		let bgRunning = true;
		const runner: ComputerCommandRunner = {
			command: async (_botId, args) => {
				const joined = args.join(" ");
				if (joined.includes("nohup sh -lc")) return { stdout: "4321\n", stderr: "", exitCode: 0 };
				if (joined.includes("kill -0")) {
					return {
						stdout: `${bgRunning ? "RUNNING" : "EXITED"}\nserver listening on :3000\n`,
						stderr: "",
						exitCode: 0,
					};
				}
				return { stdout: "ok\n", stderr: "", exitCode: 0 };
			},
		};
		const executor = new ComputerToolExecutor(runner, () => false);

		const badCoord = await executor.execute("bot-1", "computer_click", { x: -5, y: 10 });
		expect(badCoord.isError).toBe(true);

		const badKey = await executor.execute("bot-1", "computer_key", { key: "Return; rm -rf /" });
		expect(badKey.isError).toBe(true);

		const badUrl = await executor.execute("bot-1", "computer_open_url", { url: "file:///etc/passwd" });
		expect(badUrl.isError).toBe(true);

		const started = await executor.execute("bot-1", "computer_exec", { command: "bun run dev", background: true });
		expect(started.isError).toBeUndefined();
		const { processId } = JSON.parse(started.content[0]?.text ?? "{}") as { processId: string };
		expect(processId).toMatch(/^bg-/);

		const poll1 = await executor.execute("bot-1", "computer_exec_status", { processId });
		expect(JSON.parse(poll1.content[0]?.text ?? "{}")).toMatchObject({ running: true });

		bgRunning = false;
		const poll2 = await executor.execute("bot-1", "computer_exec_status", { processId });
		expect(JSON.parse(poll2.content[0]?.text ?? "{}")).toMatchObject({ running: false });
	});

	it("generates valid POSIX sh syntax for Unicode computer_type without '& &&'", async () => {
		const calls: string[][] = [];
		const runner: ComputerCommandRunner = {
			command: async (_botId, args) => {
				calls.push(args);
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		const executor = new ComputerToolExecutor(runner, () => false);
		const res = await executor.execute("bot-1", "computer_type", { text: "你好世界" });
		expect(res.isError).toBeUndefined();
		const typeCmd = calls.find(args => args[0] === "sh" && args[1] === "-c");
		expect(typeCmd).toBeDefined();
		const script = typeCmd?.[2] ?? "";
		expect(script).toContain("setsid xclip");
		expect(script).not.toContain("& &&");
		const syntaxCheck = Bun.spawnSync(["sh", "-n", "-c", script]);
		expect(syntaxCheck.exitCode).toBe(0);
	});
});
