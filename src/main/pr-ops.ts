/**
 * Pull Request review & comment operations backed by the local `gh` CLI.
 * Invokes `gh` via `execFile`/`spawn` directly (no shell) with login-shell and
 * configured GUI proxy env so Homebrew `gh` and proxy setups work reliably.
 * Review bodies are piped via `--body-file -` on stdin (no argv size limits).
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { IpcPrActionResult, IpcPrCommentsResult } from "../shared/ipc-types";
import { shellSpawnEnv } from "./shell-env";

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 60_000;
const GH_MUTATION_TIMEOUT_MS = 90_000;

type ProxyEnvProvider = () => Promise<Record<string, string>>;

async function ghEnv(proxyEnv?: ProxyEnvProvider): Promise<NodeJS.ProcessEnv> {
	const [shellEnv, proxy] = await Promise.all([
		shellSpawnEnv().catch(() => ({})),
		proxyEnv ? proxyEnv().catch(() => ({})) : Promise.resolve({}),
	]);
	return {
		...process.env,
		...shellEnv,
		...proxy,
		GH_PROMPT_DISABLED: "1",
		NO_COLOR: "1",
	};
}

async function runGh(
	cwd: string,
	args: string[],
	proxyEnv?: ProxyEnvProvider,
	timeoutMs = GH_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
	const result = await execFileAsync("gh", args, {
		cwd,
		timeout: timeoutMs,
		maxBuffer: 4 * 1024 * 1024,
		env: await ghEnv(proxyEnv),
		windowsHide: true,
	});
	return { stdout: result.stdout, stderr: result.stderr };
}

async function runGhWithStdin(
	cwd: string,
	args: string[],
	stdinBody: string,
	proxyEnv?: ProxyEnvProvider,
	timeoutMs = GH_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
	const env = await ghEnv(proxyEnv);
	const { promise, resolve, reject } = Promise.withResolvers<{ stdout: string; stderr: string }>();
	const child = spawn("gh", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	let stdout = "";
	let stderr = "";
	let settled = false;
	const finish = (err: Error | null) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		if (err) reject(err);
		else resolve({ stdout, stderr });
	};
	const timer = setTimeout(() => {
		child.kill("SIGKILL");
		finish(new Error("gh command timed out"));
	}, timeoutMs);
	child.stdout.on("data", chunk => {
		stdout += String(chunk);
	});
	child.stderr.on("data", chunk => {
		stderr += String(chunk);
	});
	child.stdin.on("error", () => {});
	child.on("error", err => finish(err));
	child.on("close", code => {
		if (code === 0) finish(null);
		else finish(new Error((stderr || stdout || `gh exited with code ${code}`).trim()));
	});
	child.stdin.end(stdinBody, "utf8");
	return promise;
}

function errorText(cause: unknown): string {
	if (
		cause &&
		typeof cause === "object" &&
		"stderr" in cause &&
		typeof cause.stderr === "string" &&
		cause.stderr.trim()
	) {
		return cause.stderr.trim();
	}
	return cause instanceof Error ? cause.message : String(cause);
}

function isValidPrNumber(prNumber: number): boolean {
	return Number.isSafeInteger(prNumber) && prNumber >= 1;
}

const GH_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function repoFlagArgs(repo?: string): string[] {
	const trimmed = typeof repo === "string" ? repo.trim() : "";
	if (!trimmed || !GH_REPO_SLUG_RE.test(trimmed)) return [];
	return ["--repo", trimmed];
}

export async function getPrComments(
	cwd: string | null,
	prNumber: number,
	proxyEnv?: ProxyEnvProvider,
	repo?: string,
): Promise<IpcPrCommentsResult> {
	if (!cwd || !isValidPrNumber(prNumber)) {
		return { ok: false, comments: [], reviews: [], error: "Invalid PR reference" };
	}
	try {
		const { stdout } = await runGh(
			cwd,
			["pr", "view", String(prNumber), ...repoFlagArgs(repo), "--json", "comments,reviews,state"],
			proxyEnv,
		);
		const parsed: unknown = JSON.parse(stdout);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, comments: [], reviews: [], error: "Unexpected gh response shape" };
		}
		const data = parsed as {
			state?: unknown;
			comments?: unknown;
			reviews?: unknown;
		};
		const rawComments = Array.isArray(data.comments) ? data.comments : [];
		const rawReviews = Array.isArray(data.reviews) ? data.reviews : [];
		return {
			ok: true,
			state: typeof data.state === "string" ? data.state : undefined,
			comments: rawComments
				.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
				.map((item, index) => {
					const author =
						item.author && typeof item.author === "object" && "login" in item.author
							? String((item.author as { login?: unknown }).login ?? "unknown")
							: "unknown";
					return {
						id: typeof item.id === "string" ? item.id : `comment-${index}`,
						author,
						body: typeof item.body === "string" ? item.body : "",
						createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
						url: typeof item.url === "string" ? item.url : undefined,
					};
				}),
			reviews: rawReviews
				.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
				.map((item, index) => {
					const author =
						item.author && typeof item.author === "object" && "login" in item.author
							? String((item.author as { login?: unknown }).login ?? "unknown")
							: "unknown";
					return {
						id: typeof item.id === "string" ? item.id : `review-${index}`,
						author,
						body: typeof item.body === "string" ? item.body : "",
						state: typeof item.state === "string" ? item.state : "COMMENTED",
						submittedAt: typeof item.submittedAt === "string" ? item.submittedAt : "",
					};
				}),
		};
	} catch (cause) {
		return { ok: false, comments: [], reviews: [], error: errorText(cause) };
	}
}

export async function submitPrReview(
	cwd: string | null,
	prNumber: number,
	action: "approve" | "request-changes" | "comment",
	body: string,
	proxyEnv?: ProxyEnvProvider,
	repo?: string,
): Promise<IpcPrActionResult> {
	if (!cwd || !isValidPrNumber(prNumber)) {
		return { ok: false, error: "Invalid PR reference" };
	}
	const trimmed = typeof body === "string" ? body.trim() : "";
	const repoArgs = repoFlagArgs(repo);
	let args: string[];
	let useStdin = false;
	switch (action) {
		case "approve":
			if (trimmed) {
				args = ["pr", "review", String(prNumber), ...repoArgs, "--approve", "--body-file", "-"];
				useStdin = true;
			} else {
				args = ["pr", "review", String(prNumber), ...repoArgs, "--approve"];
			}
			break;
		case "request-changes":
			if (!trimmed) return { ok: false, error: "A comment body is required" };
			args = ["pr", "review", String(prNumber), ...repoArgs, "--request-changes", "--body-file", "-"];
			useStdin = true;
			break;
		case "comment":
			if (!trimmed) return { ok: false, error: "A comment body is required" };
			args = ["pr", "comment", String(prNumber), ...repoArgs, "--body-file", "-"];
			useStdin = true;
			break;
		default:
			return { ok: false, error: "Invalid review action" };
	}
	try {
		const { stdout, stderr } = useStdin
			? await runGhWithStdin(cwd, args, trimmed, proxyEnv, GH_MUTATION_TIMEOUT_MS)
			: await runGh(cwd, args, proxyEnv, GH_MUTATION_TIMEOUT_MS);
		return { ok: true, output: (stdout || stderr).trim() };
	} catch (cause) {
		return { ok: false, error: errorText(cause) };
	}
}

export async function mergePr(
	cwd: string | null,
	prNumber: number,
	method: "merge" | "squash" | "rebase",
	proxyEnv?: ProxyEnvProvider,
	repo?: string,
): Promise<IpcPrActionResult> {
	if (!cwd || !isValidPrNumber(prNumber)) {
		return { ok: false, error: "Invalid PR reference" };
	}
	let flag: string;
	switch (method) {
		case "merge":
			flag = "--merge";
			break;
		case "squash":
			flag = "--squash";
			break;
		case "rebase":
			flag = "--rebase";
			break;
		default:
			return { ok: false, error: "Invalid merge method" };
	}
	try {
		const { stdout, stderr } = await runGh(
			cwd,
			["pr", "merge", String(prNumber), ...repoFlagArgs(repo), flag],
			proxyEnv,
			GH_MUTATION_TIMEOUT_MS,
		);
		return { ok: true, output: (stdout || stderr).trim() };
	} catch (cause) {
		return { ok: false, error: errorText(cause) };
	}
}
