import { describe, expect, it } from "bun:test";
import { type ComputerCommandRunner, ComputerToolExecutor, waitForAllComputerToolCleanups } from "./computer-tools";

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
				if (joined.includes("setsid") && joined.includes("nohup sh -c")) {
					return { stdout: "4321\n", stderr: "", exitCode: 0 };
				}
				if (joined.includes("kill -0")) {
					return {
						stdout: `${bgRunning ? "RUNNING" : "EXITED 0"}\nserver listening on :3000\n`,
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

	it("uses suffix-free mktemp -d + UUID filename (never broken BSD mktemp XXXXXX.png) across all host modes", async () => {
		for (const hostMode of ["native-darwin", "native-linux", "container-linux"] as const) {
			const calls: string[][] = [];
			const runner: ComputerCommandRunner = {
				command: async (_botId, args) => {
					calls.push(args);
					return { stdout: makeValidPngBase64(), stderr: "", exitCode: 0 };
				},
			};
			const executor = new ComputerToolExecutor(runner, () => false, { hostMode });
			const res = await executor.execute("bot-1", "computer_screenshot", {});
			expect(res.isError).toBeUndefined();
			const script = calls[0]?.[2] ?? "";
			expect(script).not.toContain("XXXXXX.png");
			expect(script).toContain("mktemp -d");
			expect(script).toMatch(/omp-screen-[0-9a-f-]{36}\.png/);
			const syntaxCheck = Bun.spawnSync(["sh", "-n", "-c", script]);
			expect(syntaxCheck.exitCode).toBe(0);
		}
	});

	it("accepts '+' and punctuation shortcuts while rejecting shell injection in computer_key", async () => {
		const punctuationShortcuts = [
			"+",
			"cmd++",
			"cmd+,",
			"cmd+.",
			"cmd+/",
			"cmd+[",
			"cmd+]",
			"cmd+=",
			"cmd+-",
			"cmd+;",
			"cmd+'",
			"cmd+`",
			"cmd+\\",
		];

		// macOS native mode
		const macCalls: string[][] = [];
		const macExec = new ComputerToolExecutor(
			{
				command: async (_botId, args) => {
					macCalls.push(args);
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			},
			() => false,
			{ hostMode: "native-darwin" },
		);
		for (const key of punctuationShortcuts) {
			const res = await macExec.execute("bot-1", "computer_key", { key });
			expect(res.isError).toBeUndefined();
		}
		expect(macCalls).toHaveLength(punctuationShortcuts.length);

		// Linux container mode maps punctuation to X11 keysyms
		const linuxCalls: string[][] = [];
		const linuxExec = new ComputerToolExecutor(
			{
				command: async (_botId, args) => {
					linuxCalls.push(args);
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			},
			() => false,
			{ hostMode: "container-linux" },
		);
		for (const key of ["+", "ctrl++", "ctrl+,", "ctrl+/", "ctrl+[", "ctrl+;", "ctrl+\\"]) {
			const res = await linuxExec.execute("bot-1", "computer_key", { key });
			expect(res.isError).toBeUndefined();
		}
		expect(linuxCalls.map(c => c.at(-1))).toEqual([
			"plus",
			"ctrl+plus",
			"ctrl+comma",
			"ctrl+slash",
			"ctrl+bracketleft",
			"ctrl+semicolon",
			"ctrl+backslash",
		]);

		// Injection strings must remain rejected.
		for (const bad of ["Return; rm -rf /", "cmd+$(whoami)", "a;b", "cmd+", 'cmd+"']) {
			const macBad = await macExec.execute("bot-1", "computer_key", { key: bad });
			expect(macBad.isError).toBe(true);
			const linuxBad = await linuxExec.execute("bot-1", "computer_key", { key: bad });
			expect(linuxBad.isError).toBe(true);
		}
	});

	it("starts background commands in a dedicated process group and kills process groups on cleanupBot", async () => {
		const calls: Array<{ args: string[]; options?: { timeoutMs?: number } }> = [];
		const runner: ComputerCommandRunner = {
			command: async (_botId, args, _stdin, options) => {
				calls.push({ args, options });
				const joined = args.join(" ");
				if (joined.includes("start_new_session") || joined.includes("nohup sh -lc")) {
					return { stdout: "9876\n", stderr: "", exitCode: 0 };
				}
				return { stdout: "ok\n", stderr: "", exitCode: 0 };
			},
		};
		const executor = new ComputerToolExecutor(runner, () => false, { hostMode: "native-darwin" });

		// Foreground exec passes timeoutMs and uses timeout -k 5 when available.
		const fgRes = await executor.execute("bot-1", "computer_exec", { command: "echo hi" });
		expect(fgRes.isError).toBe(false);
		expect(calls[0]?.options?.timeoutMs).toBe(120_000);
		expect(calls[0]?.args[2]).toContain("timeout -k 5 120");
		expect(Bun.spawnSync(["sh", "-n", "-c", calls[0]?.args[2] ?? ""]).exitCode).toBe(0);

		// Background launch script uses setsid / python3 start_new_session and passes sh -n.
		const bgRes = await executor.execute("bot-1", "computer_exec", { command: "sleep 30", background: true });
		expect(bgRes.isError).toBeUndefined();
		const bgScript = calls[1]?.args[2] ?? "";
		expect(bgScript).toContain("setsid");
		expect(bgScript).toContain("start_new_session=True");
		expect(Bun.spawnSync(["sh", "-n", "-c", bgScript]).exitCode).toBe(0);

		// cleanupBot sends TERM and KILL to process group (-$1) and removes the background log file.
		executor.cleanupBot("bot-1");
		const cleanupCall = calls.at(-1);
		expect(cleanupCall?.args[2]).toContain('kill -TERM -- "-$1"');
		expect(cleanupCall?.args[2]).toContain('kill -KILL -- "-$1"');
		expect(cleanupCall?.args[2]).toContain("rm -f '/tmp/omp-bg-");
		expect(cleanupCall?.args.at(-1)).toBe("9876");
		expect(Bun.spawnSync(["sh", "-n", "-c", cleanupCall?.args[2] ?? ""]).exitCode).toBe(0);
	});

	it("validates click button values, strips wrapped screenshot base64, and rejects PNG truncated before IEND CRC", async () => {
		const wrappedPng = `${makeValidPngBase64().slice(0, 12)}\n${makeValidPngBase64().slice(12)}\r\n`;
		const truncatedIendBytes = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
			0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
		]);
		let screenshotStdout = wrappedPng;
		const runner: ComputerCommandRunner = {
			command: async (_botId, args) => {
				if (args.join(" ").includes("scrot")) {
					return { stdout: screenshotStdout, stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		const executor = new ComputerToolExecutor(runner, () => false, { hostMode: "container-linux" });

		const invalidBtn = await executor.execute("bot-1", "computer_click", { x: 10, y: 20, button: "bogus" });
		expect(invalidBtn.isError).toBe(true);
		expect(invalidBtn.content[0]?.text).toContain("left, middle, right");

		const rightClick = await executor.execute("bot-1", "computer_click", { x: 10, y: 20, button: "right" });
		expect(rightClick.isError).toBeUndefined();
		expect(rightClick.content[0]?.text).toContain("button=right");

		const okShot = await executor.execute("bot-1", "computer_screenshot", {});
		expect(okShot.isError).toBeUndefined();
		expect(okShot.content[0]?.data).not.toMatch(/\s/);

		screenshotStdout = Buffer.from(truncatedIendBytes).toString("base64");
		const badShot = await executor.execute("bot-1", "computer_screenshot", {});
		expect(badShot.isError).toBe(true);
	});

	it("pipes computer_type text via stdin with umask 077 and clipboard verification across Linux modes, and checks browser binaries in open_url", async () => {
		for (const hostMode of ["native-linux", "container-linux"] as const) {
			const calls: Array<{ args: string[]; stdin?: string }> = [];
			const executor = new ComputerToolExecutor(
				{
					command: async (_botId, args, stdin) => {
						calls.push({ args, stdin });
						return { stdout: "", stderr: "", exitCode: 0 };
					},
				},
				() => false,
				{ hostMode },
			);

			const typeRes = await executor.execute("bot-1", "computer_type", { text: "s3cr3t-pass", pressEnter: true });
			expect(typeRes.isError).toBeUndefined();
			const typeCall = calls[0]!;
			expect(typeCall.stdin).toBe("s3cr3t-pass");
			expect(typeCall.args.join(" ")).not.toContain("s3cr3t-pass");
			expect(typeCall.args[2]).toContain("umask 077");
			expect(typeCall.args[2]).toContain('[ "$ok" -eq 1 ]');
			if (hostMode === "native-linux") {
				expect(typeCall.args[2]).toContain("wl-copy &&");
			}
			expect(Bun.spawnSync(["sh", "-n", "-c", typeCall.args[2] ?? ""]).exitCode).toBe(0);

			const urlRes = await executor.execute("bot-1", "computer_open_url", { url: "https://example.com" });
			expect(urlRes.isError).toBeUndefined();
			const urlScript = calls[1]?.args[2] ?? "";
			expect(urlScript).toContain("command -v");
			expect(Bun.spawnSync(["sh", "-n", "-c", urlScript]).exitCode).toBe(0);
		}
	});

	it("normalizes X11 modifier/keysym aliases and macOS arrow/del aliases in computer_key", async () => {
		const linuxKeys: string[] = [];
		const linuxExec = new ComputerToolExecutor(
			{
				command: async (_botId, args) => {
					linuxKeys.push(args.at(-1) ?? "");
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			},
			() => false,
			{ hostMode: "container-linux" },
		);
		for (const key of ["Enter", "Esc", "Backspace", "PageUp", "ArrowUp", "cmd+c", "control+opt+f5", "ctrl+Space"]) {
			const res = await linuxExec.execute("bot-1", "computer_key", { key });
			expect(res.isError).toBeUndefined();
		}
		expect(linuxKeys).toEqual([
			"Return",
			"Escape",
			"BackSpace",
			"Page_Up",
			"Up",
			"super+c",
			"ctrl+alt+F5",
			"ctrl+space",
		]);

		const macScripts: string[] = [];
		const macExec = new ComputerToolExecutor(
			{
				command: async (_botId, args) => {
					macScripts.push(args.at(-1) ?? "");
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			},
			() => false,
			{ hostMode: "native-darwin" },
		);
		for (const key of ["ArrowUp", "del"]) {
			const res = await macExec.execute("bot-1", "computer_key", { key });
			expect(res.isError).toBeUndefined();
		}
		expect(macScripts).toEqual([
			'tell application "System Events" to key code 126',
			'tell application "System Events" to key code 117',
		]);
	});

	it("preserves bg process record on status probe failure, cleans up log on exit, and kills bg processes spawned concurrently with cleanupBot", async () => {
		let failStatusProbe = true;
		const bgDeferred = Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>();
		let launchCount = 0;
		const calls: string[][] = [];
		const runner: ComputerCommandRunner = {
			command: async (_botId, args) => {
				calls.push(args);
				const joined = args.join(" ");
				if (joined.includes("start_new_session")) {
					launchCount += 1;
					if (launchCount === 1) return { stdout: "5001\n", stderr: "", exitCode: 0 };
					return bgDeferred.promise;
				}
				if (joined.includes("kill -0")) {
					if (failStatusProbe) {
						return { stdout: "", stderr: "ssh connection lost", exitCode: 255 };
					}
					return { stdout: "EXITED\ndone\n", stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		const executor = new ComputerToolExecutor(runner, () => false, { hostMode: "container-linux" });

		const started = await executor.execute("bot-1", "computer_exec", { command: "sleep 10", background: true });
		const { processId } = JSON.parse(started.content[0]?.text ?? "{}") as { processId: string };

		// Transient status probe failure must return error AND keep the background process tracked.
		const failedPoll = await executor.execute("bot-1", "computer_exec_status", { processId });
		expect(failedPoll.isError).toBe(true);
		expect(failedPoll.content[0]?.text).toContain("ssh connection lost");

		// Subsequent probe succeeds, reports EXITED, and removes the log file in the shell command.
		failStatusProbe = false;
		const okPoll = await executor.execute("bot-1", "computer_exec_status", { processId });
		expect(okPoll.isError).toBeUndefined();
		expect(JSON.parse(okPoll.content[0]?.text ?? "{}")).toMatchObject({ running: false, output: "done\n" });
		expect(calls.at(-1)?.[2]).toContain('rm -f "$2"');

		// Launch a second bg command and invoke cleanupBot while launch is still in flight -> must kill orphan PID!
		const racingLaunch = executor.execute("bot-1", "computer_exec", { command: "sleep 60", background: true });
		await Promise.resolve();
		executor.cleanupBot("bot-1");
		bgDeferred.resolve({ stdout: "5002\n", stderr: "", exitCode: 0 });
		const raceRes = await racingLaunch;
		expect(raceRes.isError).toBe(true);
		expect(raceRes.content[0]?.text).toContain("stopped");
		const killOrphan = calls.find(c => c[2]?.includes('kill -TERM -- "-$1"') && c.at(-1) === "5002");
		expect(killOrphan).toBeDefined();
	});

	it("F-43 & P1-33: records real background exitCode via .exit file, supports stopBgProcess/workspace_exec_stop, and awaits cleanupBot kills", async () => {
		const realRunner: ComputerCommandRunner = {
			command: async (_botId, args) => {
				const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				return { stdout, stderr, exitCode };
			},
		};
		const executor = new ComputerToolExecutor(realRunner, () => false, { hostMode: "native-darwin" });

		// 1) Background command exiting with non-zero status 42 records exitCode: 42 in #execStatus.
		const start42 = await executor.execute("bot-real", "workspace_exec_bg", {
			command: "echo fail-out; exit 42",
		});
		expect(start42.isError).toBeUndefined();
		const { processId: pid42 } = JSON.parse(start42.content[0]?.text ?? "{}") as { processId: string };

		let finalStatus: { running: boolean; exitCode?: number | null; output?: string } | null = null;
		for (let i = 0; i < 40; i += 1) {
			const res = await executor.execute("bot-real", "workspace_exec_status", { processId: pid42 });
			const parsed = JSON.parse(res.content[0]?.text ?? "{}") as {
				running: boolean;
				exitCode?: number | null;
				output?: string;
			};
			if (!parsed.running) {
				finalStatus = parsed;
				break;
			}
			await Bun.sleep(50);
		}
		expect(finalStatus).not.toBeNull();
		expect(finalStatus?.running).toBe(false);
		expect(finalStatus?.exitCode).toBe(42);
		expect(finalStatus?.output).toContain("fail-out");

		// 2) stopBgProcess / workspace_exec_stop terminates a long-running background job and frees its slot.
		const startLong = await executor.execute("bot-real", "workspace_exec_bg", { command: "sleep 30" });
		const { processId: longId } = JSON.parse(startLong.content[0]?.text ?? "{}") as { processId: string };
		const stopRes = await executor.execute("bot-real", "workspace_exec_stop", { processId: longId });
		expect(stopRes.isError).toBeUndefined();
		expect(JSON.parse(stopRes.content[0]?.text ?? "{}")).toMatchObject({ stopped: true, processId: longId });
		const afterStop = await executor.execute("bot-real", "workspace_exec_status", { processId: longId });
		expect(afterStop.isError).toBe(true);

		// 3) cleanupBot returns a Promise and waitForAllComputerToolCleanups drains cleanly.
		const startCleanup = await executor.execute("bot-real", "workspace_exec_bg", { command: "sleep 30" });
		expect(startCleanup.isError).toBeUndefined();
		await executor.cleanupBot("bot-real");
		await waitForAllComputerToolCleanups(1_000);
	});

	it("rotates /tmp/omp-browser.log > 5 MiB and sweeps dead /tmp/omp-bg-* files on cleanupBot & startup (P4-13)", async () => {
		const commands: string[][] = [];
		const executor = new ComputerToolExecutor(
			{
				command: async (_botId, args) => {
					commands.push(args);
					return { stdout: "12345\n", stderr: "", exitCode: 0 };
				},
			},
			() => false,
			{ hostMode: "container-linux" },
		);

		// 1) openUrl includes Chromium cache caps and /tmp/omp-browser.log 5 MiB rotation check
		await executor.execute("bot-log", "computer_open_url", { url: "https://example.com" });
		const openScript = commands[0]?.[2] ?? "";
		expect(openScript).toContain("5242880");
		expect(openScript).toContain("/tmp/omp-browser.log");
		expect(openScript).toContain("--disk-cache-size=134217728");
		expect(openScript).toContain("--media-cache-size=67108864");

		// 2) First workspace_exec_bg triggers lazy stale /tmp/omp-bg-* age sweep
		commands.length = 0;
		await executor.execute("bot-log", "workspace_exec_bg", { command: "echo hi" });
		expect(commands.some(c => (c[2] ?? "").includes("omp-bg-*.log") && (c[2] ?? "").includes("-mmin +60"))).toBe(
			true,
		);

		// 3) cleanupBot runs removeAllBgFiles sweep & browser log rotation check
		commands.length = 0;
		await executor.cleanupBot("bot-log");
		await waitForAllComputerToolCleanups(1_000);
		expect(
			commands.some(
				c =>
					(c[2] ?? "").includes("rm -f /tmp/omp-bg-*.log /tmp/omp-bg-*.exit") &&
					(c[2] ?? "").includes("/tmp/omp-browser.log"),
			),
		).toBe(true);
	});
});
