import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { shellSpawnEnv } from "../../shell-env";
import { resolveWithin } from "../../workspace-paths";
import type {
	ActivityDetail,
	ActivityItem,
	ActivityReaderResult,
	ActivityReadOptions,
	ActivitySourceHealth,
	ActivitySourcesConfig,
} from "../types";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_REPOS = 20;
const GIT_CONCURRENCY = 4;
const GIT_MAX_COMMITS = 15;
const MAX_DIRTY_MTIME_FILES = 10;
const GH_AUTH_TIMEOUT_MS = 5_000;
const GH_TIMEOUT_MS = 15_000;
const GH_LOGIN_CACHE_TTL_MS = 10 * 60_000;
const MAX_EXEC_BUFFER = 2 * 1024 * 1024;
const DEFAULT_LIMIT = 25;

const GH_ITEM_ID_RE = /^(pr|issue):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const GH_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export type CommandExecFn = (
	command: string,
	args: readonly string[],
	options: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export type ProxyEnvFn = () => Promise<Record<string, string>>;

const ghLoginCache = new WeakMap<CommandExecFn, { login: string; fetchedAt: number }>();

interface GitCommitRecord {
	sha: string;
	shortSha: string;
	timestamp: string;
	author: string;
	subject: string;
}

interface GhSearchItem {
	number?: number;
	title?: string;
	url?: string;
	state?: string;
	repository?: { nameWithOwner?: string; name?: string };
	updatedAt?: string;
	createdAt?: string;
	body?: string;
}

interface GhEventItem {
	id?: string;
	type?: string;
	repo?: { name?: string };
	created_at?: string;
	payload?: Record<string, unknown>;
}

async function defaultExec(
	command: string,
	args: readonly string[],
	options: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
	const result = await execFileAsync(command, [...args], {
		cwd: options.cwd,
		timeout: options.timeoutMs,
		maxBuffer: MAX_EXEC_BUFFER,
		env: options.env,
		windowsHide: true,
	});
	return { stdout: result.stdout, stderr: result.stderr };
}

async function buildToolEnv(extra: Record<string, string>, proxyEnvFn?: ProxyEnvFn): Promise<NodeJS.ProcessEnv> {
	const [shellEnv, proxyEnv] = await Promise.all([
		shellSpawnEnv().catch(() => ({})),
		proxyEnvFn ? proxyEnvFn().catch(() => ({})) : Promise.resolve({}),
	]);
	return {
		...process.env,
		...shellEnv,
		...proxyEnv,
		...extra,
	};
}

function cleanLine(text: string, maxLen: number): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxLen) return collapsed;
	return `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function isEnoent(err: unknown): boolean {
	if (!err || typeof err !== "object" || !("code" in err)) return false;
	return (err as { code?: unknown }).code === "ENOENT";
}

function errorMessage(err: unknown): string {
	if (err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string" && err.stderr.trim()) {
		return err.stderr.trim();
	}
	return err instanceof Error ? err.message : String(err);
}

async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const results = new Array<R>(items.length);
	let cursor = 0;
	const laneCount = Math.min(Math.max(1, concurrency), items.length);
	const lanes: Promise<void>[] = [];
	for (let lane = 0; lane < laneCount; lane++) {
		lanes.push(
			(async () => {
				while (cursor < items.length) {
					const idx = cursor++;
					results[idx] = await worker(items[idx]!);
				}
			})(),
		);
	}
	await Promise.all(lanes);
	return results;
}

function parseGitLog(stdout: string): GitCommitRecord[] {
	const commits: GitCommitRecord[] = [];
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const parts = trimmed.split("\x1f");
		if (parts.length < 4) continue;
		const sha = parts[0]!.trim();
		const timestamp = parts[1]!.trim();
		const author = parts[2]!.trim();
		const subject = parts.slice(3).join(" ").trim();
		if (!sha || !timestamp) continue;
		commits.push({
			sha,
			shortSha: sha.slice(0, 7),
			timestamp,
			author,
			subject: subject || "(no commit message)",
		});
	}
	return commits;
}

function parseDirtyFiles(stdout: string): string[] {
	const files: string[] = [];
	for (const line of stdout.split("\n")) {
		if (!line.trim()) continue;
		const file = line.slice(3).trim();
		if (file) files.push(file);
	}
	return files;
}

function dedupeWorkspaces(workspaces: readonly string[] | undefined): string[] {
	if (!workspaces || workspaces.length === 0) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of workspaces) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const resolved = path.resolve(trimmed);
		if (seen.has(resolved)) continue;
		seen.add(resolved);
		out.push(resolved);
		if (out.length >= GIT_MAX_REPOS) break;
	}
	return out;
}

function normalizePorcelainPath(entry: string): string {
	const arrowIdx = entry.indexOf(" -> ");
	const target = arrowIdx >= 0 ? entry.slice(arrowIdx + 4).trim() : entry.trim();
	if (target.length >= 2 && target.startsWith('"') && target.endsWith('"')) {
		return target.slice(1, -1);
	}
	return target;
}

async function resolveDirtyFilesMtimeMs(repoPath: string, dirtyFiles: readonly string[]): Promise<number | null> {
	let maxMtimeMs = -Infinity;
	for (const entry of dirtyFiles.slice(0, MAX_DIRTY_MTIME_FILES)) {
		const rel = normalizePorcelainPath(entry);
		if (!rel) continue;
		const candidate = resolveWithin(repoPath, path.resolve(repoPath, rel));
		if (!candidate) continue;
		const st = await fs.stat(candidate).catch(() => fs.lstat(candidate).catch(() => null));
		if (st && Number.isFinite(st.mtimeMs) && st.mtimeMs > maxMtimeMs) {
			maxMtimeMs = st.mtimeMs;
		}
	}
	if (Number.isFinite(maxMtimeMs)) return maxMtimeMs;

	// All dirty entries may be deletions — fall back to `.git/index` mtime.
	const indexSt = await fs.stat(path.join(repoPath, ".git", "index")).catch(() => null);
	if (indexSt && Number.isFinite(indexSt.mtimeMs)) return indexSt.mtimeMs;
	return null;
}

export async function readLocalGitActivity(
	config: ActivitySourcesConfig,
	options: ActivityReadOptions = {},
	execFn: CommandExecFn = defaultExec,
	proxyEnvFn?: ProxyEnvFn,
): Promise<ActivityReaderResult> {
	const enabled = config.enabledSources.local_git;
	const workspaces = dedupeWorkspaces(config.registeredWorkspaces);
	const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
	const warnings: string[] = [];

	if (workspaces.length === 0) {
		return {
			items: [],
			warnings,
			health: {
				source: "local_git",
				enabled,
				available: false,
				itemCount: 0,
			},
		};
	}

	const env = await buildToolEnv({ GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, proxyEnvFn);
	let gitReposFound = 0;

	const results = await mapConcurrent(workspaces, GIT_CONCURRENCY, async (repoPath): Promise<ActivityItem | null> => {
		try {
			const st = await fs.stat(repoPath);
			if (!st.isDirectory()) return null;
		} catch {
			return null;
		}

		// Verify this workspace is a git repo before running log/status.
		let branch = "HEAD";
		try {
			const branchRes = await execFn("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
				cwd: repoPath,
				timeoutMs: GIT_TIMEOUT_MS,
				env,
			});
			branch = branchRes.stdout.trim() || "HEAD";
			gitReposFound++;
		} catch (err) {
			if (isEnoent(err)) {
				warnings.push("git CLI not found in PATH");
				return null;
			}
			// Could be an unborn repo with `.git` or not a git repo at all.
			const hasGitDir = await fs
				.stat(path.join(repoPath, ".git"))
				.then(() => true)
				.catch(() => false);
			if (!hasGitDir) return null;
			gitReposFound++;
		}

		const logArgs = ["log"];
		if (options.sinceMs !== undefined) {
			logArgs.push(`--since=${new Date(options.sinceMs).toISOString()}`);
		}
		logArgs.push("--pretty=format:%H%x1f%aI%x1f%an%x1f%s", "-n", String(GIT_MAX_COMMITS));

		const [logResult, statusResult] = await Promise.allSettled([
			execFn("git", logArgs, { cwd: repoPath, timeoutMs: GIT_TIMEOUT_MS, env }),
			execFn("git", ["status", "--porcelain"], { cwd: repoPath, timeoutMs: GIT_TIMEOUT_MS, env }),
		]);

		const commits =
			logResult.status === "fulfilled"
				? parseGitLog(logResult.value.stdout).filter(commit => {
						if (options.sinceMs === undefined) return true;
						const ms = Date.parse(commit.timestamp);
						return Number.isFinite(ms) ? ms >= options.sinceMs : true;
					})
				: [];
		const dirtyFiles = statusResult.status === "fulfilled" ? parseDirtyFiles(statusResult.value.stdout) : [];

		if (commits.length === 0 && dirtyFiles.length === 0) return null;

		const project = path.basename(repoPath) || repoPath;
		const latestCommit = commits[0];
		let updatedAt: string;
		if (latestCommit) {
			updatedAt = latestCommit.timestamp;
		} else {
			// Dirty-only repo: derive updatedAt from the newest dirty file mtime so
			// untouched uncommitted files do not spam every incremental digest forever.
			const dirtyMtimeMs = (await resolveDirtyFilesMtimeMs(repoPath, dirtyFiles)) ?? Date.now();
			if (options.sinceMs !== undefined && dirtyMtimeMs < options.sinceMs) return null;
			updatedAt = new Date(dirtyMtimeMs).toISOString();
		}
		const oldestCommit = commits[commits.length - 1];
		const timestamp = oldestCommit?.timestamp ?? updatedAt;

		const titleParts = [`${project} (${branch})`];
		if (commits.length > 0 && latestCommit) {
			titleParts.push(
				commits.length === 1 ? latestCommit.subject : `${commits.length} commits — ${latestCommit.subject}`,
			);
		} else {
			titleParts.push(`${dirtyFiles.length} uncommitted change(s)`);
		}

		const summaryParts: string[] = [];
		if (commits.length > 0) {
			const commitPreview = commits
				.slice(0, 5)
				.map(c => `${c.shortSha} ${c.subject}`)
				.join("; ");
			summaryParts.push(`Commits: ${commitPreview}`);
		}
		if (dirtyFiles.length > 0) {
			const dirtyPreview = dirtyFiles.slice(0, 5).join(", ");
			summaryParts.push(`Dirty (${dirtyFiles.length}): ${dirtyPreview}${dirtyFiles.length > 5 ? ", …" : ""}`);
		}

		return {
			source: "local_git",
			id: repoPath,
			title: cleanLine(titleParts.join(": "), 160),
			summary: cleanLine(summaryParts.join(" | "), 360),
			cwd: repoPath,
			project,
			timestamp,
			updatedAt,
			metadata: {
				repoPath,
				branch,
				commitCount: commits.length,
				dirtyCount: dirtyFiles.length,
				commits: commits.slice(0, 10),
				dirtyFiles: dirtyFiles.slice(0, 20),
			},
		} satisfies ActivityItem;
	});

	const items = results
		.filter((item): item is ActivityItem => item !== null)
		.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
		.slice(0, limit);

	return {
		items,
		warnings,
		health: {
			source: "local_git",
			enabled,
			available: gitReposFound > 0,
			itemCount: items.length,
		},
	};
}

export async function readLocalGitDetail(
	repoPath: string,
	commitSha?: string,
	maxChars = 16_000,
	execFn: CommandExecFn = defaultExec,
	proxyEnvFn?: ProxyEnvFn,
): Promise<ActivityDetail | null> {
	const env = await buildToolEnv({ GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, proxyEnvFn);
	const project = path.basename(repoPath) || repoPath;
	const nowIso = new Date().toISOString();

	if (commitSha) {
		if (!GIT_SHA_RE.test(commitSha)) return null;
		try {
			const res = await execFn("git", ["show", "--stat", "--format=fuller", commitSha], {
				cwd: repoPath,
				timeoutMs: GIT_TIMEOUT_MS,
				env,
			});
			const content = res.stdout.trim().slice(0, maxChars);
			return {
				source: "local_git",
				id: `${repoPath}#${commitSha}`,
				title: `${project}: commit ${commitSha.slice(0, 7)}`,
				summary: cleanLine(content.split("\n")[0] ?? commitSha, 240),
				cwd: repoPath,
				project,
				timestamp: nowIso,
				updatedAt: nowIso,
				content,
				metadata: { repoPath, sha: commitSha },
			};
		} catch {
			return null;
		}
	}

	const [logRes, statusRes] = await Promise.allSettled([
		execFn("git", ["log", "-n", String(GIT_MAX_COMMITS), "--stat", "--format=medium"], {
			cwd: repoPath,
			timeoutMs: GIT_TIMEOUT_MS,
			env,
		}),
		execFn("git", ["status", "--short", "--branch"], {
			cwd: repoPath,
			timeoutMs: GIT_TIMEOUT_MS,
			env,
		}),
	]);

	if (logRes.status === "rejected" && statusRes.status === "rejected") return null;

	const sections: string[] = [];
	if (statusRes.status === "fulfilled" && statusRes.value.stdout.trim()) {
		sections.push(`## Working Tree Status\n${statusRes.value.stdout.trim()}`);
	}
	if (logRes.status === "fulfilled" && logRes.value.stdout.trim()) {
		sections.push(`## Recent Commits\n${logRes.value.stdout.trim()}`);
	}
	const combined = sections.join("\n\n");
	const content = combined.length > maxChars ? `${combined.slice(0, maxChars - 16)}\n… [truncated]` : combined;

	return {
		source: "local_git",
		id: repoPath,
		title: `${project} Git Activity`,
		summary: cleanLine(sections[0] ?? project, 240),
		cwd: repoPath,
		project,
		timestamp: nowIso,
		updatedAt: nowIso,
		content,
		metadata: { repoPath },
	};
}

export async function checkLocalGitHealth(
	config: ActivitySourcesConfig,
	execFn: CommandExecFn = defaultExec,
	proxyEnvFn?: ProxyEnvFn,
): Promise<ActivitySourceHealth> {
	const enabled = config.enabledSources.local_git;
	const workspaces = dedupeWorkspaces(config.registeredWorkspaces);
	if (workspaces.length === 0) {
		return { source: "local_git", enabled, available: false, itemCount: 0 };
	}
	const env = await buildToolEnv({ GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, proxyEnvFn);
	try {
		await execFn("git", ["--version"], { timeoutMs: GIT_TIMEOUT_MS, env });
	} catch (err) {
		if (isEnoent(err)) {
			return {
				source: "local_git",
				enabled,
				available: false,
				error: "git CLI not found",
				permissionHint: "Install git to track local repository activity",
			};
		}
		return { source: "local_git", enabled, available: false, error: errorMessage(err) };
	}

	let validCount = 0;
	for (const repo of workspaces) {
		const isGit = await fs
			.stat(path.join(repo, ".git"))
			.then(() => true)
			.catch(() => false);
		if (isGit) validCount++;
	}
	return {
		source: "local_git",
		enabled,
		available: validCount > 0,
		itemCount: validCount,
	};
}

function parseJsonArray<T>(raw: string): T[] {
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? (parsed as T[]) : [];
	} catch {
		return [];
	}
}

function describeGhEvent(event: GhEventItem): { title: string; summary: string } | null {
	const type = event.type ?? "";
	const repo = event.repo?.name ?? "unknown";
	const payload = event.payload ?? {};

	if (type === "PushEvent") {
		const commits = Array.isArray(payload.commits) ? payload.commits : [];
		const ref = typeof payload.ref === "string" ? payload.ref.replace(/^refs\/heads\//, "") : "";
		const firstMsg =
			commits[0] &&
			typeof commits[0] === "object" &&
			typeof (commits[0] as { message?: unknown }).message === "string"
				? cleanLine((commits[0] as { message: string }).message, 120)
				: `${commits.length} commit(s)`;
		return {
			title: `Push to ${repo}${ref ? ` (${ref})` : ""}`,
			summary: firstMsg,
		};
	}
	if (type === "PullRequestEvent" || type === "PullRequestReviewEvent") {
		const pr = payload.pull_request as { number?: number; title?: string } | undefined;
		const action = typeof payload.action === "string" ? payload.action : "updated";
		return {
			title: `PR #${pr?.number ?? "?"} in ${repo}: ${pr?.title ?? action}`,
			summary: `${type === "PullRequestReviewEvent" ? "Reviewed" : action} PR on ${repo}`,
		};
	}
	if (type === "IssuesEvent" || type === "IssueCommentEvent") {
		const issue = payload.issue as { number?: number; title?: string } | undefined;
		const action = typeof payload.action === "string" ? payload.action : "updated";
		return {
			title: `Issue #${issue?.number ?? "?"} in ${repo}: ${issue?.title ?? action}`,
			summary: `${type === "IssueCommentEvent" ? "Commented on" : action} issue on ${repo}`,
		};
	}
	if (type === "ReleaseEvent") {
		const rel = payload.release as { tag_name?: string; name?: string } | undefined;
		return {
			title: `Release ${rel?.tag_name ?? rel?.name ?? ""} in ${repo}`.trim(),
			summary: `Published release on ${repo}`,
		};
	}
	return null;
}

async function resolveGithubLogin(execFn: CommandExecFn, env: NodeJS.ProcessEnv): Promise<string | null> {
	const cached = ghLoginCache.get(execFn);
	if (cached && Date.now() - cached.fetchedAt < GH_LOGIN_CACHE_TTL_MS) {
		return cached.login;
	}
	try {
		const res = await execFn("gh", ["api", "user", "--jq", ".login"], {
			timeoutMs: GH_AUTH_TIMEOUT_MS,
			env,
		});
		const login =
			res.stdout
				.split("\n")
				.map(line => line.trim())
				.find(Boolean) ?? "";
		if (!login || !GH_LOGIN_RE.test(login)) return null;
		ghLoginCache.set(execFn, { login, fetchedAt: Date.now() });
		return login;
	} catch {
		return null;
	}
}

export async function readGithubActivity(
	config: ActivitySourcesConfig,
	options: ActivityReadOptions = {},
	execFn: CommandExecFn = defaultExec,
	proxyEnvFn?: ProxyEnvFn,
): Promise<ActivityReaderResult> {
	const enabled = config.enabledSources.github;
	const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
	const warnings: string[] = [];
	const env = await buildToolEnv({ GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }, proxyEnvFn);

	try {
		await execFn("gh", ["auth", "status"], { timeoutMs: GH_AUTH_TIMEOUT_MS, env });
	} catch (err) {
		if (isEnoent(err)) {
			return {
				items: [],
				warnings,
				health: {
					source: "github",
					enabled,
					available: false,
					error: "GitHub CLI (gh) not installed",
					permissionHint: "Install GitHub CLI (gh) and run 'gh auth login'",
				},
			};
		}
		return {
			items: [],
			warnings,
			health: {
				source: "github",
				enabled,
				available: false,
				error: errorMessage(err),
				permissionHint: "Run 'gh auth login' to connect GitHub activity",
			},
		};
	}

	const fetchUserEvents = async (): Promise<{ stdout: string; stderr: string } | null> => {
		const login = await resolveGithubLogin(execFn, env);
		if (!login) return null;
		return execFn("gh", ["api", `users/${encodeURIComponent(login)}/events?per_page=30`], {
			timeoutMs: GH_TIMEOUT_MS,
			env,
		});
	};

	const [prsRes, issuesRes, eventsRes] = await Promise.allSettled([
		execFn(
			"gh",
			[
				"search",
				"prs",
				"--author=@me",
				"--sort=updated",
				"--limit=15",
				"--json",
				"number,title,url,state,repository,updatedAt,createdAt,body",
			],
			{ timeoutMs: GH_TIMEOUT_MS, env },
		),
		execFn(
			"gh",
			[
				"search",
				"issues",
				"--author=@me",
				"--sort=updated",
				"--limit=15",
				"--json",
				"number,title,url,state,repository,updatedAt,createdAt,body",
			],
			{ timeoutMs: GH_TIMEOUT_MS, env },
		),
		fetchUserEvents(),
	]);

	const byId = new Map<string, ActivityItem>();

	if (prsRes.status === "fulfilled") {
		for (const pr of parseJsonArray<GhSearchItem>(prsRes.value.stdout)) {
			const repo = pr.repository?.nameWithOwner || pr.repository?.name || "unknown";
			const num = pr.number;
			if (!num) continue;
			const updatedAt = pr.updatedAt || pr.createdAt || new Date().toISOString();
			const updatedMs = Date.parse(updatedAt);
			if (options.sinceMs !== undefined && Number.isFinite(updatedMs) && updatedMs < options.sinceMs) continue;
			const id = `pr:${repo}#${num}`;
			byId.set(id, {
				source: "github",
				id,
				title: cleanLine(`PR #${num} [${pr.state ?? "open"}] ${pr.title ?? ""}`, 160),
				summary: cleanLine(pr.body || `${repo} PR #${num} (${pr.state ?? "open"})`, 280),
				project: repo,
				timestamp: pr.createdAt || updatedAt,
				updatedAt,
				metadata: {
					kind: "pr",
					repo,
					number: num,
					state: pr.state,
					url: pr.url,
				},
			});
		}
	} else {
		warnings.push(`gh search prs failed: ${cleanLine(errorMessage(prsRes.reason), 120)}`);
	}

	if (issuesRes.status === "fulfilled") {
		for (const issue of parseJsonArray<GhSearchItem>(issuesRes.value.stdout)) {
			const repo = issue.repository?.nameWithOwner || issue.repository?.name || "unknown";
			const num = issue.number;
			if (!num) continue;
			const updatedAt = issue.updatedAt || issue.createdAt || new Date().toISOString();
			const updatedMs = Date.parse(updatedAt);
			if (options.sinceMs !== undefined && Number.isFinite(updatedMs) && updatedMs < options.sinceMs) continue;
			const id = `issue:${repo}#${num}`;
			byId.set(id, {
				source: "github",
				id,
				title: cleanLine(`Issue #${num} [${issue.state ?? "open"}] ${issue.title ?? ""}`, 160),
				summary: cleanLine(issue.body || `${repo} Issue #${num} (${issue.state ?? "open"})`, 280),
				project: repo,
				timestamp: issue.createdAt || updatedAt,
				updatedAt,
				metadata: {
					kind: "issue",
					repo,
					number: num,
					state: issue.state,
					url: issue.url,
				},
			});
		}
	} else {
		warnings.push(`gh search issues failed: ${cleanLine(errorMessage(issuesRes.reason), 120)}`);
	}

	if (eventsRes.status === "fulfilled" && eventsRes.value !== null) {
		for (const ev of parseJsonArray<GhEventItem>(eventsRes.value.stdout)) {
			if (!ev.id || !ev.created_at) continue;
			const ms = Date.parse(ev.created_at);
			if (options.sinceMs !== undefined && Number.isFinite(ms) && ms < options.sinceMs) continue;
			const described = describeGhEvent(ev);
			if (!described) continue;
			const id = `event:${ev.id}`;
			if (byId.has(id)) continue;
			byId.set(id, {
				source: "github",
				id,
				title: cleanLine(described.title, 160),
				summary: cleanLine(described.summary, 280),
				...(ev.repo?.name ? { project: ev.repo.name } : {}),
				timestamp: ev.created_at,
				updatedAt: ev.created_at,
				metadata: {
					kind: "event",
					eventType: ev.type,
					repo: ev.repo?.name,
				},
			});
		}
	} else if (eventsRes.status === "rejected") {
		warnings.push(`gh api user events failed: ${cleanLine(errorMessage(eventsRes.reason), 120)}`);
	}

	const allQueriesFailed =
		prsRes.status === "rejected" &&
		issuesRes.status === "rejected" &&
		(eventsRes.status === "rejected" || eventsRes.value === null);

	const items = [...byId.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, limit);

	return {
		items,
		warnings,
		health: allQueriesFailed
			? {
					source: "github",
					enabled,
					available: false,
					error: warnings[0] ?? "All GitHub CLI queries failed",
				}
			: {
					source: "github",
					enabled,
					available: true,
					itemCount: items.length,
				},
	};
}

export async function readGithubItemDetail(
	id: string,
	maxChars = 16_000,
	execFn: CommandExecFn = defaultExec,
	proxyEnvFn?: ProxyEnvFn,
): Promise<ActivityDetail | null> {
	const match = GH_ITEM_ID_RE.exec(id.trim());
	if (!match) return null;
	const kind = match[1] as "pr" | "issue";
	const repo = match[2]!;
	const num = match[3]!;
	const env = await buildToolEnv({ GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }, proxyEnvFn);
	const fields =
		kind === "pr"
			? "number,title,body,state,url,createdAt,updatedAt,comments,reviews"
			: "number,title,body,state,url,createdAt,updatedAt,comments";

	try {
		const res = await execFn("gh", [kind, "view", num, "--repo", repo, "--json", fields], {
			timeoutMs: GH_TIMEOUT_MS,
			env,
		});
		const parsed = JSON.parse(res.stdout) as {
			title?: string;
			body?: string;
			state?: string;
			url?: string;
			createdAt?: string;
			updatedAt?: string;
			comments?: Array<{ author?: { login?: string }; body?: string; createdAt?: string }>;
			reviews?: Array<{ author?: { login?: string }; state?: string; body?: string; submittedAt?: string }>;
		};
		const nowIso = new Date().toISOString();
		const lines: string[] = [];
		lines.push(`# ${kind.toUpperCase()} #${num} [${parsed.state ?? "unknown"}] ${parsed.title ?? ""}`);
		if (parsed.url) lines.push(`URL: ${parsed.url}`);
		if (parsed.body?.trim()) lines.push(`\n${parsed.body.trim()}`);
		if (Array.isArray(parsed.comments) && parsed.comments.length > 0) {
			lines.push("\n## Comments");
			for (const c of parsed.comments.slice(-10)) {
				lines.push(`- ${c.author?.login ?? "user"}: ${cleanLine(c.body ?? "", 400)}`);
			}
		}
		if (Array.isArray(parsed.reviews) && parsed.reviews.length > 0) {
			lines.push("\n## Reviews");
			for (const r of parsed.reviews.slice(-10)) {
				lines.push(`- ${r.author?.login ?? "reviewer"} (${r.state ?? ""}): ${cleanLine(r.body ?? "", 300)}`);
			}
		}
		const joined = lines.join("\n");
		const content = joined.length > maxChars ? `${joined.slice(0, maxChars - 16)}\n… [truncated]` : joined;
		return {
			source: "github",
			id,
			title: `${kind.toUpperCase()} #${num}: ${parsed.title ?? repo}`,
			summary: cleanLine(parsed.body || parsed.title || id, 280),
			project: repo,
			timestamp: parsed.createdAt || parsed.updatedAt || nowIso,
			updatedAt: parsed.updatedAt || parsed.createdAt || nowIso,
			content,
			metadata: { kind, repo, number: Number(num), state: parsed.state, url: parsed.url },
		};
	} catch {
		return null;
	}
}

export async function checkGithubHealth(
	config: ActivitySourcesConfig,
	execFn: CommandExecFn = defaultExec,
	proxyEnvFn?: ProxyEnvFn,
): Promise<ActivitySourceHealth> {
	const enabled = config.enabledSources.github;
	const env = await buildToolEnv({ GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }, proxyEnvFn);
	try {
		await execFn("gh", ["auth", "status"], { timeoutMs: GH_AUTH_TIMEOUT_MS, env });
		return { source: "github", enabled, available: true };
	} catch (err) {
		if (isEnoent(err)) {
			return {
				source: "github",
				enabled,
				available: false,
				error: "GitHub CLI (gh) not installed",
				permissionHint: "Install GitHub CLI (gh) and run 'gh auth login'",
			};
		}
		return {
			source: "github",
			enabled,
			available: false,
			error: errorMessage(err),
			permissionHint: "Run 'gh auth login' to connect GitHub activity",
		};
	}
}
