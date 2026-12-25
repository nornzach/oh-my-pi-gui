import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { IpcBenchmarkRunOptions } from "../shared/ipc-types";
import { BenchmarkRunner, benchmarkArgs, parseBenchmarkSummary } from "./benchmark-runner";

const tempDirs: string[] = [];

async function makeStubBinary(jsBody: string): Promise<{ dir: string; binPath: string }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bench-test-"));
	tempDirs.push(dir);
	const binPath = path.join(dir, "fake-omp.mjs");
	await fs.writeFile(binPath, `#!${process.execPath}\n${jsBody}\n`, "utf-8");
	await fs.chmod(binPath, 0o755);
	return { dir, binPath };
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

const baseOptions: IpcBenchmarkRunOptions = {
	models: ["anthropic/opus"],
	profile: "mix",
	runs: 1,
	parallel: 1,
};

describe("benchmark runner contract", () => {
	it("builds a bounded argv-only bench invocation and rejects invalid selectors", () => {
		expect(
			benchmarkArgs({ models: ["anthropic/opus", "openai/gpt-5.6"], profile: "mix", runs: 3, parallel: 2 }),
		).toEqual([
			"bench",
			"anthropic/opus",
			"openai/gpt-5.6",
			"--profile",
			"mix",
			"--runs",
			"3",
			"--par",
			"2",
			"--json",
		]);
		expect(() => benchmarkArgs({ models: ["--help"], profile: "chat", runs: 1, parallel: 1 })).toThrow(
			"Invalid model selector",
		);
		expect(() => benchmarkArgs({ models: ["bad\nselector"], profile: "chat", runs: 1, parallel: 1 })).toThrow(
			"Invalid model selector",
		);
		expect(() =>
			benchmarkArgs({ models: [123 as unknown as string], profile: "chat", runs: 1, parallel: 1 }),
		).toThrow("Invalid model selector");
	});

	it("accepts the summary shape consumed by the GUI", () => {
		expect(parseBenchmarkSummary('{"runs":1,"models":[],"failures":0}')).toEqual({
			runs: 1,
			models: [],
			failures: 0,
		});
	});

	it("rejects malformed nested reports before the results table can crash", () => {
		expect(() =>
			parseBenchmarkSummary(JSON.stringify({ runs: 1, models: [{ model: "one", results: null }], failures: 0 })),
		).toThrow("malformed JSON");
		expect(() => parseBenchmarkSummary("null")).toThrow("malformed JSON");
	});
});

describe("BenchmarkRunner process lifecycle", () => {
	it("rejects concurrent runs, supports abort(), and cleanly resets running state", async () => {
		const { dir, binPath } = await makeStubBinary("setTimeout(() => {}, 10_000);");
		const runner = new BenchmarkRunner();
		const first = runner.run(binPath, dir, baseOptions, process.env);
		expect(runner.running).toBe(true);

		const concurrent = await runner.run(binPath, dir, baseOptions, process.env);
		expect(concurrent).toEqual({ success: false, error: "A benchmark is already running" });

		expect(runner.abort()).toBe(true);
		const result = await first;
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toBe("Benchmark cancelled");
		expect(runner.running).toBe(false);
		expect(runner.abort()).toBe(false);
	});

	it("enforces timeout limit and terminates the subprocess", async () => {
		const { dir, binPath } = await makeStubBinary("setTimeout(() => {}, 10_000);");
		const runner = new BenchmarkRunner();
		const result = await runner.run(binPath, dir, baseOptions, process.env, { timeoutMs: 80 });
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toBe("Benchmark timed out after 15 minutes");
		expect(runner.running).toBe(false);
	});

	it("enforces output byte cap and preserves the overflow reason across repeated chunks", async () => {
		const { dir, binPath } = await makeStubBinary(
			'for (let i = 0; i < 20; i++) process.stdout.write("x".repeat(64)); setTimeout(() => {}, 10_000);',
		);
		const runner = new BenchmarkRunner();
		const result = await runner.run(binPath, dir, baseOptions, process.env, { maxOutputBytes: 128 });
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toBe("Benchmark output exceeded 8 MiB");
		expect(runner.running).toBe(false);
	});

	it("decodes multi-byte UTF-8 split across stdout chunks without corruption", async () => {
		const payload = JSON.stringify({
			runs: 1,
			failures: 0,
			models: [{ selector: "测试🚀", model: "测试🚀", stats: null, byChallenge: {}, results: [{ ok: true }] }],
		});
		const { dir, binPath } = await makeStubBinary(
			`const buf = Buffer.from(${JSON.stringify(payload)}, "utf8");
			for (let i = 0; i < buf.length; i += 2) {
				process.stdout.write(buf.subarray(i, i + 2));
			}`,
		);
		const runner = new BenchmarkRunner();
		const result = await runner.run(binPath, dir, baseOptions, process.env);
		expect(result.success).toBe(true);
		if (result.success) expect(result.summary.models[0]?.model).toBe("测试🚀");
	});

	it("surfaces stderr on non-zero exit instead of a JSON parse error", async () => {
		const { dir, binPath } = await makeStubBinary(
			'process.stderr.write("API key missing for provider\\n"); process.exit(2);',
		);
		const runner = new BenchmarkRunner();
		const result = await runner.run(binPath, dir, baseOptions, process.env);
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error).toBe("API key missing for provider");
			expect(result.stderr).toBe("API key missing for provider");
		}
	});

	it("handles missing binary errors cleanly without rejecting", async () => {
		const runner = new BenchmarkRunner();
		const result = await runner.run("/nonexistent/omp-binary-xyz", os.tmpdir(), baseOptions, process.env);
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toBeTruthy();
		expect(runner.running).toBe(false);
	});
});
