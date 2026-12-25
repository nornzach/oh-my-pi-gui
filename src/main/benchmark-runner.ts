import { type ChildProcess, spawn } from "node:child_process";
import { z } from "zod";
import type { IpcBenchmarkRunOptions, IpcBenchmarkRunResult, IpcBenchmarkSummary } from "../shared/ipc-types";

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const BENCHMARK_TIMEOUT_MS = 15 * 60 * 1000;

function boundedInteger(name: string, value: number, min: number, max: number): number {
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new Error(`${name} must be between ${min} and ${max}`);
	}
	return value;
}

export function benchmarkArgs(options: IpcBenchmarkRunOptions): string[] {
	if (!options || !Array.isArray(options.models) || options.models.length < 1 || options.models.length > 8) {
		throw new Error("Select between 1 and 8 models");
	}
	if (!(["mix", "chat", "prefill", "generation"] as const).includes(options.profile)) {
		throw new Error("Invalid benchmark profile");
	}
	const models = [
		...new Set(
			options.models.map(model => {
				if (typeof model !== "string") throw new Error("Invalid model selector");
				const value = model.trim();
				if (!value || value.length > 200 || value.startsWith("-") || /[\r\n\0]/.test(value)) {
					throw new Error("Invalid model selector");
				}
				return value;
			}),
		),
	];
	const args = [
		"bench",
		...models,
		"--profile",
		options.profile,
		"--runs",
		String(boundedInteger("runs", options.runs, 1, 20)),
		"--par",
		String(boundedInteger("parallel", options.parallel, 1, 8)),
		"--json",
	];
	if (options.maxTokens !== undefined) {
		args.push("--max-tokens", String(boundedInteger("maxTokens", options.maxTokens, 1, 8192)));
	}
	return args;
}

const metric = z.object({
	mean: z.number().finite(),
	min: z.number().finite(),
	p50: z.number().finite(),
	p95: z.number().finite(),
	max: z.number().finite(),
});
const stats = z.object({
	ttftMs: metric,
	durationMs: metric,
	tokensPerSecond: metric,
	generationTps: metric,
	prefillTps: metric,
	inputTokens: z.number().finite(),
	outputTokens: z.number().finite(),
	cost: z.number().finite(),
});
const summary = z.object({
	runs: z.number().int().positive(),
	failures: z.number().int().nonnegative(),
	profile: z.enum(["mix", "chat", "prefill", "generation"]).optional(),
	models: z.array(
		z.object({
			selector: z.string(),
			model: z.string(),
			stats: stats.nullable(),
			byChallenge: z.record(stats).default({}),
			results: z.array(z.object({ ok: z.boolean(), error: z.string().optional() })),
		}),
	),
});
export function parseBenchmarkSummary(stdout: string): IpcBenchmarkSummary {
	const parsed = summary.safeParse(JSON.parse(stdout));
	if (!parsed.success) throw new Error("Benchmark returned malformed JSON");
	return parsed.data;
}

export interface BenchmarkRunLimits {
	timeoutMs?: number;
	maxOutputBytes?: number;
}

export class BenchmarkRunner {
	#child: ChildProcess | null = null;
	#terminationReason: string | null = null;
	#killTimer: NodeJS.Timeout | null = null;

	get running(): boolean {
		return this.#child !== null;
	}

	abort(): boolean {
		return this.#terminate("Benchmark cancelled");
	}

	#terminate(reason: string): boolean {
		const child = this.#child;
		if (!child) return false;
		if (this.#terminationReason !== null) return true;
		this.#terminationReason = reason;
		try {
			child.kill("SIGTERM");
		} catch {
			// Process may have already exited before signal delivery.
		}
		this.#killTimer = setTimeout(() => {
			if (this.#child === child) {
				try {
					child.kill("SIGKILL");
				} catch {
					// Already gone.
				}
			}
		}, 2_000);
		this.#killTimer.unref();
		return true;
	}

	async run(
		binaryPath: string,
		cwd: string,
		options: IpcBenchmarkRunOptions,
		env: NodeJS.ProcessEnv,
		limits?: BenchmarkRunLimits,
	): Promise<IpcBenchmarkRunResult> {
		if (this.#child) return { success: false, error: "A benchmark is already running" };
		let args: string[];
		try {
			args = benchmarkArgs(options);
		} catch (error) {
			return { success: false, error: error instanceof Error ? error.message : String(error) };
		}
		const maxOutputBytes = limits?.maxOutputBytes ?? MAX_OUTPUT_BYTES;
		const timeoutMs = limits?.timeoutMs ?? BENCHMARK_TIMEOUT_MS;
		this.#terminationReason = null;
		let child: ChildProcess;
		try {
			child = spawn(binaryPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		} catch (error) {
			return { success: false, error: error instanceof Error ? error.message : String(error) };
		}
		this.#child = child;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let outputBytes = 0;
		let settled = false;
		let timeout: NodeJS.Timeout | null = null;
		const { promise, resolve } = Promise.withResolvers<IpcBenchmarkRunResult>();
		const finish = (result: IpcBenchmarkRunResult) => {
			if (settled) return;
			settled = true;
			if (timeout) {
				clearTimeout(timeout);
				timeout = null;
			}
			if (this.#killTimer) {
				clearTimeout(this.#killTimer);
				this.#killTimer = null;
			}
			this.#child = null;
			this.#terminationReason = null;
			resolve(result);
		};
		const append = (target: "stdout" | "stderr", chunk: Buffer) => {
			if (settled || this.#terminationReason !== null) return;
			outputBytes += chunk.byteLength;
			if (outputBytes > maxOutputBytes) {
				this.#terminate("Benchmark output exceeded 8 MiB");
				return;
			}
			if (target === "stdout") stdoutChunks.push(chunk);
			else stderrChunks.push(chunk);
		};
		child.stdout?.on("data", (chunk: Buffer) => append("stdout", chunk));
		child.stderr?.on("data", (chunk: Buffer) => append("stderr", chunk));
		child.once("error", error => {
			const stderr = Buffer.concat(stderrChunks).toString("utf8").trim() || undefined;
			finish({ success: false, error: error.message, stderr });
		});
		child.once("close", (exitCode, signal) => {
			const stdout = Buffer.concat(stdoutChunks).toString("utf8");
			const stderr = Buffer.concat(stderrChunks).toString("utf8").trim() || undefined;
			const terminationReason = this.#terminationReason;
			if (terminationReason) {
				finish({ success: false, error: terminationReason, stderr });
				return;
			}
			if (stdout.trim()) {
				try {
					finish({
						success: true,
						summary: parseBenchmarkSummary(stdout),
						exitCode,
						stderr,
					});
					return;
				} catch (error) {
					if (signal) {
						finish({ success: false, error: `Benchmark terminated by signal ${signal}`, stderr });
						return;
					}
					if (exitCode !== null && exitCode !== 0) {
						finish({ success: false, error: stderr ?? `Benchmark exited with code ${exitCode}`, stderr });
						return;
					}
					finish({
						success: false,
						error: error instanceof Error ? error.message : String(error),
						stderr,
					});
					return;
				}
			}
			if (signal) {
				finish({ success: false, error: `Benchmark terminated by signal ${signal}`, stderr });
				return;
			}
			if (exitCode !== null && exitCode !== 0) {
				finish({ success: false, error: stderr ?? `Benchmark exited with code ${exitCode}`, stderr });
				return;
			}
			finish({ success: false, error: "Benchmark returned empty output", stderr });
		});
		timeout = setTimeout(() => {
			this.#terminate("Benchmark timed out after 15 minutes");
		}, timeoutMs);
		timeout.unref();
		return promise;
	}
}
