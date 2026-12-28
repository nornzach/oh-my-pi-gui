import { execFile } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ActivityHub,
	ActivityPathViolationError,
	ALL_ACTIVITY_SOURCES,
	createDefaultActivitySourcesConfig,
	formatDigestForPrompt,
} from "./index";
import type { ActivityFetchFn } from "./readers/ambient-reader";
import type { CommandExecFn } from "./readers/git-github-reader";
import { resolveOmpStatsDbPath } from "./readers/omp-reader";
import { resolveOrcaRoots } from "./readers/orca-reader";
import { openReadOnlySqlite } from "./readers/sqlite-helper";

const execFileAsync = promisify(execFile);

const T_OLD = "2026-01-10T10:00:00.000Z";
const T_CUTOFF = "2026-06-01T00:00:00.000Z";
const T_NEW_1 = "2026-12-20T09:00:00.000Z";
const T_NEW_2 = "2026-12-26T15:30:00.000Z";
const T_NEW_3 = "2026-12-27T12:00:00.000Z";

const FAKE_ANTHROPIC_KEY = "sk-ant-api03-TESTSECRETKEY1234567890abcdef";
const FAKE_GITHUB_PAT = "ghp_1234567890abcdefghijklmnop123456";

async function writeText(filePath: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, content, "utf8");
}

async function runGit(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
	const res = await execFileAsync("git", args, {
		cwd,
		windowsHide: true,
		env: {
			...process.env,
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "Test Dev",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test Dev",
			GIT_COMMITTER_EMAIL: "test@example.com",
			...env,
		},
	});
	return res.stdout.trim();
}

describe("ActivityHub", () => {
	let tmpRoot: string;
	let ompAgentDir: string;
	let ompStatsDbPath: string;
	let claudeRoot: string;
	let codexRoot: string;
	let orcaRoot: string;
	let geminiRoot: string;
	let gitRepoPath: string;
	let excludedRepoPath: string;
	let outsideSecretFile: string;

	beforeEach(async () => {
		tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-activity-hub-test-"));
		ompAgentDir = path.join(tmpRoot, "omp", "agent");
		ompStatsDbPath = path.join(tmpRoot, "omp", "stats.db");
		claudeRoot = path.join(tmpRoot, "claude");
		codexRoot = path.join(tmpRoot, "codex");
		orcaRoot = path.join(tmpRoot, "orca");
		geminiRoot = path.join(tmpRoot, "gemini");
		gitRepoPath = path.join(tmpRoot, "workspaces", "alpha-app");
		excludedRepoPath = path.join(tmpRoot, "workspaces", "private-vault");
		outsideSecretFile = path.join(tmpRoot, "outside-secret.jsonl");

		await writeText(
			outsideSecretFile,
			'{"type":"message","message":{"role":"user","content":"TOP SECRET OUTSIDE"}}\n',
		);

		// 1. OMP fixtures: sessions JSONL (one recent, one old, one large >40KB), history.db, stats.db
		const ompRecentPath = path.join(ompAgentDir, "sessions", "proj-alpha", "omp-recent.jsonl");
		const bigPadding = "x".repeat(40_000);
		await writeText(
			ompRecentPath,
			[
				JSON.stringify({ type: "title", title: "Fallback OMP Title" }),
				JSON.stringify({ type: "session", id: "omp-sess-1", cwd: gitRepoPath, timestamp: T_NEW_1 }),
				JSON.stringify({
					type: "message",
					timestamp: T_NEW_1,
					message: {
						role: "user",
						content: `Please debug auth with key ${FAKE_ANTHROPIC_KEY} in alpha-app`,
						timestamp: Date.parse(T_NEW_1),
					},
				}),
				JSON.stringify({
					type: "message",
					timestamp: T_NEW_2,
					message: { role: "toolResult", content: bigPadding, timestamp: Date.parse(T_NEW_2) },
				}),
				JSON.stringify({
					type: "message",
					timestamp: T_NEW_3,
					message: {
						role: "assistant",
						provider: "anthropic",
						model: "claude-sonnet-4",
						content: [{ type: "text", text: "Fixed token refresh and rotated key." }],
						timestamp: Date.parse(T_NEW_3),
					},
				}),
			].join("\n"),
		);

		const ompOldPath = path.join(ompAgentDir, "sessions", "proj-alpha", "omp-old.jsonl");
		await writeText(
			ompOldPath,
			[
				JSON.stringify({ type: "session", id: "omp-sess-old", cwd: gitRepoPath, timestamp: T_OLD }),
				JSON.stringify({
					type: "message",
					timestamp: T_OLD,
					message: { role: "user", content: "Old OMP prompt before cutoff", timestamp: Date.parse(T_OLD) },
				}),
			].join("\n"),
		);

		const historyDb = new DatabaseSync(path.join(ompAgentDir, "history.db"));
		historyDb.exec(`
			CREATE TABLE session_titles (session_id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER);
			CREATE TABLE session_recaps (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, cwd TEXT NOT NULL, recap TEXT NOT NULL, created_at INTEGER);
		`);
		historyDb
			.prepare("INSERT INTO session_titles (session_id, title, updated_at) VALUES (?, ?, ?)")
			.run("omp-sess-1", "Enriched Auth Fix Session", Math.floor(Date.parse(T_NEW_3) / 1000));
		historyDb
			.prepare("INSERT INTO session_recaps (session_id, cwd, recap, created_at) VALUES (?, ?, ?, ?)")
			.run(
				"omp-sess-1",
				gitRepoPath,
				`Resolved auth bug; never store ${FAKE_ANTHROPIC_KEY}`,
				Math.floor(Date.parse(T_NEW_3) / 1000),
			);
		historyDb.close();

		const statsDb = new DatabaseSync(ompStatsDbPath);
		statsDb.exec(`
			CREATE TABLE messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_file TEXT NOT NULL,
				model TEXT NOT NULL,
				timestamp INTEGER NOT NULL,
				stop_reason TEXT NOT NULL
			);
			CREATE TABLE tool_calls (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_file TEXT NOT NULL,
				tool_name TEXT NOT NULL,
				timestamp INTEGER NOT NULL,
				is_error INTEGER
			);
		`);
		const insertMsg = statsDb.prepare(
			"INSERT INTO messages (session_file, model, timestamp, stop_reason) VALUES (?, ?, ?, ?)",
		);
		insertMsg.run("omp-recent.jsonl", "claude-sonnet-4", Date.parse(T_NEW_2), "stop");
		insertMsg.run("omp-recent.jsonl", "claude-sonnet-4", Date.parse(T_NEW_3), "stop");
		insertMsg.run("omp-recent.jsonl", "gpt-5", Date.parse(T_NEW_3), "error");
		insertMsg.run("omp-old.jsonl", "old-model", Date.parse(T_OLD), "stop");
		const insertTool = statsDb.prepare(
			"INSERT INTO tool_calls (session_file, tool_name, timestamp, is_error) VALUES (?, ?, ?, ?)",
		);
		insertTool.run("omp-recent.jsonl", "bash", Date.parse(T_NEW_3), 1);
		insertTool.run("omp-recent.jsonl", "read", Date.parse(T_NEW_3), 0);
		insertTool.run("omp-old.jsonl", "bash", Date.parse(T_OLD), 1);
		statsDb.close();

		// 2. Claude Code fixtures: history.jsonl + projects/ + custom-title.json + excluded session
		await writeText(
			path.join(claudeRoot, "history.jsonl"),
			[
				JSON.stringify({
					sessionId: "claude-1",
					display: "Refactor sidebar layout",
					project: "/Users/dev/alpha-app",
					timestamp: Date.parse(T_NEW_2),
				}),
				JSON.stringify({
					sessionId: "claude-old",
					display: "Ancient Claude task",
					project: "/Users/dev/alpha-app",
					timestamp: Date.parse(T_OLD),
				}),
			].join("\n"),
		);

		await writeText(
			path.join(claudeRoot, "projects", "-Users-dev-alpha-app", "claude-1.jsonl"),
			[
				JSON.stringify({
					type: "user",
					cwd: "/Users/dev/alpha-app",
					timestamp: T_NEW_2,
					message: { role: "user", content: "<system-reminder>ignored harness</system-reminder>" },
				}),
				JSON.stringify({
					type: "user",
					cwd: "/Users/dev/alpha-app",
					timestamp: T_NEW_2,
					message: { role: "user", content: "Refactor sidebar layout cleanly" },
				}),
				JSON.stringify({
					type: "assistant",
					timestamp: T_NEW_3,
					message: {
						role: "assistant",
						model: "claude-opus-4",
						content: [{ type: "text", text: "Updated sidebar grid and verified tests." }],
					},
				}),
			].join("\n"),
		);
		await writeText(
			path.join(claudeRoot, "projects", "-Users-dev-alpha-app", "claude-1", "custom-title.json"),
			JSON.stringify({ customTitle: "Sidebar Refactor (Custom Title)" }),
		);
		await writeText(
			path.join(claudeRoot, "projects", "-private-vault", "claude-secret.jsonl"),
			[
				JSON.stringify({
					type: "user",
					cwd: excludedRepoPath,
					timestamp: T_NEW_3,
					message: { role: "user", content: "Should be excluded by excludedPaths" },
				}),
			].join("\n"),
		);

		// 3. Codex fixtures: state_0.sqlite (older) + state_1.sqlite (newest) + rollout.jsonl
		const rolloutPath = path.join(codexRoot, "sessions", "2026", "12", "27", "rollout-codex-1.jsonl");
		await writeText(
			rolloutPath,
			[
				JSON.stringify({
					type: "session_meta",
					timestamp: T_NEW_2,
					payload: { id: "codex-thread-1", cwd: gitRepoPath, timestamp: T_NEW_2 },
				}),
				JSON.stringify({
					type: "response_item",
					timestamp: T_NEW_2,
					payload: {
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: `Push branch using ${FAKE_GITHUB_PAT}` }],
					},
				}),
				JSON.stringify({
					type: "response_item",
					timestamp: T_NEW_3,
					payload: {
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: "Created clean PR diff without exposing token." }],
					},
				}),
			].join("\n"),
		);

		const state0 = new DatabaseSync(path.join(codexRoot, "state_0.sqlite"));
		state0.exec(
			"CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT, title TEXT, first_user_message TEXT);",
		);
		state0
			.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run("stale-v0", rolloutPath, 1_700_000_000, 1_700_000_000, gitRepoPath, "Old state_0", "Old");
		state0.close();

		const state1 = new DatabaseSync(path.join(codexRoot, "state_1.sqlite"));
		state1.exec(
			"CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT, title TEXT, first_user_message TEXT);",
		);
		state1
			.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run(
				"codex-thread-1",
				rolloutPath,
				Math.floor(Date.parse(T_NEW_2) / 1000),
				Math.floor(Date.parse(T_NEW_3) / 1000),
				gitRepoPath,
				"Codex PR Helper",
				`Push branch using ${FAKE_GITHUB_PAT}`,
			);
		state1
			.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run(
				"codex-thread-old",
				rolloutPath,
				Math.floor(Date.parse(T_OLD) / 1000),
				Math.floor(Date.parse(T_OLD) / 1000),
				gitRepoPath,
				"Old Codex Thread",
				"Before cutoff",
			);
		state1.close();

		// 4. Orca fixtures: profile dir with conversation_summaries.db + brain/<id>/.system_generated/logs/transcript.jsonl
		const orcaProfile = path.join(orcaRoot, "session-profile-a");
		await writeText(
			path.join(orcaProfile, "brain", "orca-conv-1", ".system_generated", "logs", "transcript.jsonl"),
			[
				JSON.stringify({
					step_index: 0,
					type: "USER_INPUT",
					created_at: T_NEW_2,
					content: "Metadata\n<USER_REQUEST>\nDesign Chief of Staff activity hub\n</USER_REQUEST>",
				}),
				JSON.stringify({
					step_index: 1,
					type: "PLANNER_RESPONSE",
					created_at: T_NEW_3,
					content: "Implemented read-only activity hub with path jail and redaction.",
				}),
			].join("\n"),
		);
		await writeText(
			path.join(orcaProfile, "brain", "orca-subagent-hidden", ".system_generated", "logs", "transcript.jsonl"),
			JSON.stringify({
				step_index: 0,
				type: "USER_INPUT",
				created_at: T_NEW_3,
				content: "Hidden subagent work",
			}),
		);

		const orcaDb = new DatabaseSync(path.join(orcaProfile, "conversation_summaries.db"));
		// Deliberately omit optional columns (e.g., raw_summary) to verify PRAGMA table_info resilience.
		orcaDb.exec(`
			CREATE TABLE conversation_summaries (
				conversation_id TEXT PRIMARY KEY,
				title TEXT,
				preview TEXT,
				last_modified_time TEXT,
				workspace_uris TEXT,
				parent_conversation_id TEXT
			);
		`);
		const insertOrca = orcaDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)");
		insertOrca.run(
			"orca-conv-1",
			"Orca Activity Hub Architecture",
			"Design Chief of Staff activity hub",
			T_NEW_3,
			JSON.stringify([`file://${gitRepoPath}`]),
			"",
		);
		insertOrca.run(
			"orca-subagent-hidden",
			"Subagent",
			"Hidden",
			T_NEW_3,
			JSON.stringify([`file://${gitRepoPath}`]),
			"orca-conv-1",
		);
		orcaDb.close();

		// 5. Gemini CLI fixtures: tmp/<hash>/chats/session-1.json
		await writeText(
			path.join(geminiRoot, "tmp", "hash-abc", "chats", "session-1.json"),
			JSON.stringify({
				sessionId: "gemini-sess-1",
				cwd: gitRepoPath,
				startTime: T_NEW_1,
				lastUpdated: T_NEW_2,
				messages: [
					{ type: "user", timestamp: T_NEW_1, content: "Compare SQLite WAL vs rollback journal" },
					{
						type: "gemini",
						timestamp: T_NEW_2,
						content: "WAL enables concurrent readers with minimal lock contention.",
					},
				],
			}),
		);

		// 6. Real Local Git repo + excluded git repo
		await fs.mkdir(gitRepoPath, { recursive: true });
		await runGit(gitRepoPath, ["init", "-b", "main"]);
		await writeText(path.join(gitRepoPath, "README.md"), "# Alpha App\n");
		await runGit(gitRepoPath, ["add", "README.md"]);
		await runGit(gitRepoPath, ["commit", "-m", `feat: bootstrap alpha with ${FAKE_GITHUB_PAT}`], {
			GIT_AUTHOR_DATE: T_NEW_3,
			GIT_COMMITTER_DATE: T_NEW_3,
		});
		await writeText(path.join(gitRepoPath, "dirty.txt"), "uncommitted change\n");

		await fs.mkdir(excludedRepoPath, { recursive: true });
		await runGit(excludedRepoPath, ["init", "-b", "main"]);
		await writeText(path.join(excludedRepoPath, "secret.txt"), "top secret\n");
		await runGit(excludedRepoPath, ["add", "secret.txt"]);
		await runGit(excludedRepoPath, ["commit", "-m", "secret vault commit"], {
			GIT_AUTHOR_DATE: T_NEW_3,
			GIT_COMMITTER_DATE: T_NEW_3,
		});
	});

	afterEach(async () => {
		await fs.rm(tmpRoot, { recursive: true, force: true });
	});

	it("keeps ambient HTTP adapters disabled by default", () => {
		const defaults = createDefaultActivitySourcesConfig();
		expect(defaults.enabledSources.omp).toBe(true);
		expect(defaults.enabledSources.claude).toBe(true);
		expect(defaults.enabledSources.codex).toBe(true);
		expect(defaults.enabledSources.orca).toBe(true);
		expect(defaults.enabledSources.gemini).toBe(true);
		expect(defaults.enabledSources.local_git).toBe(true);
		expect(defaults.enabledSources.github).toBe(true);
		expect(defaults.enabledSources.screenpipe).toBe(false);
		expect(defaults.enabledSources.activitywatch).toBe(false);
	});

	it("collects, enriches, filters (since + excludedPaths), and redacts across all sources", async () => {
		const mockFetch: ActivityFetchFn = async input => {
			const url = String(input);
			if (url.includes(":3030/search")) {
				return new Response(
					JSON.stringify({
						data: [
							{
								type: "OCR",
								content: {
									frame_id: 101,
									app_name: "VSCode",
									window_name: "activity-hub.ts",
									text: `Debugging with token ${FAKE_ANTHROPIC_KEY}`,
									timestamp: T_NEW_3,
								},
							},
							{
								type: "Audio",
								content: {
									chunk_id: 202,
									device_name: "MacBook Mic",
									transcription: "Let us ship Plan 25 Wave 1 today",
									timestamp: T_NEW_2,
								},
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.endsWith("/api/0/buckets/")) {
				return new Response(
					JSON.stringify({
						"aw-watcher-window_mac": { id: "aw-watcher-window_mac", type: "currentwindow" },
						"aw-watcher-web-chrome": { id: "aw-watcher-web-chrome", type: "web.tab.current" },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("aw-watcher-window_mac/events")) {
				return new Response(
					JSON.stringify([
						{
							id: 1,
							timestamp: T_NEW_3,
							duration: 1800,
							data: { app: "Cursor", title: "index.ts — oh-my-pi" },
						},
					]),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("aw-watcher-web-chrome/events")) {
				return new Response(
					JSON.stringify([
						{
							id: 2,
							timestamp: T_NEW_2,
							duration: 420,
							data: { url: "https://github.com/nornzach/oh-my-pi-gui", title: "oh-my-pi-gui" },
						},
					]),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("Not found", { status: 404 });
		};

		const mockExec: CommandExecFn = async (cmd, args, opts) => {
			if (cmd === "gh") {
				if (args[0] === "auth") return { stdout: "Logged in", stderr: "" };
				if (args[0] === "search" && args[1] === "prs") {
					return {
						stdout: JSON.stringify([
							{
								number: 42,
								title: `Add activity hub (${FAKE_GITHUB_PAT})`,
								url: "https://github.com/nornzach/oh-my-pi-gui/pull/42",
								state: "OPEN",
								repository: { nameWithOwner: "nornzach/oh-my-pi-gui" },
								createdAt: T_NEW_2,
								updatedAt: T_NEW_3,
								body: "Implements multi-source read-only activity hub.",
							},
						]),
						stderr: "",
					};
				}
				if (args[0] === "search" && args[1] === "issues") {
					return { stdout: "[]", stderr: "" };
				}
				if (args[0] === "api" && args[1] === "user") {
					return { stdout: "testuser\n", stderr: "" };
				}
				if (args[0] === "api" && args[1]?.startsWith("users/testuser/events")) {
					return { stdout: "[]", stderr: "" };
				}
			}
			// Delegate real git commands for local_git repo testing.
			const res = await execFileAsync(cmd, [...args], {
				cwd: opts.cwd,
				timeout: opts.timeoutMs,
				env: opts.env,
				windowsHide: true,
			});
			return { stdout: res.stdout, stderr: res.stderr };
		};

		const hub = new ActivityHub(
			{
				ompAgentDir,
				ompStatsDbPath,
				claudeRoot,
				codexRoot,
				orcaRoot,
				geminiRoot,
				registeredWorkspaces: [gitRepoPath, excludedRepoPath],
				excludedPaths: [excludedRepoPath],
				screenpipeUrl: "http://127.0.0.1:3030",
				activityWatchUrl: "http://127.0.0.1:5600",
				enabledSources: {
					screenpipe: true,
					activitywatch: true,
				},
			},
			{ fetch: mockFetch, exec: mockExec },
		);

		const digest = await hub.digest({ since: T_CUTOFF });

		// All 9 sources contributed items!
		for (const source of ALL_ACTIVITY_SOURCES) {
			expect(digest.bySource[source]).toBeGreaterThanOrEqual(1);
		}

		// Watermark `since` filtered out old items across OMP, Claude, Codex.
		const titles = digest.items.map(i => i.title);
		expect(titles.some(t => t.includes("Old OMP"))).toBe(false);
		expect(titles.some(t => t.includes("Ancient Claude"))).toBe(false);
		expect(titles.some(t => t.includes("Old Codex"))).toBe(false);
		expect(titles.some(t => t.includes("Old state_0"))).toBe(false);

		// Excluded paths filtered out private-vault across Claude & local_git.
		expect(digest.items.some(i => i.cwd === excludedRepoPath)).toBe(false);
		expect(digest.items.some(i => i.title.includes("private-vault"))).toBe(false);

		// Enrichment checks: OMP history.db title + recap, Claude custom-title.json, Orca hidden subagent skipped.
		const ompItem = digest.items.find(i => i.source === "omp");
		expect(ompItem?.title).toBe("Enriched Auth Fix Session");
		expect(ompItem?.summary).toContain("Resolved auth bug");

		const claudeItem = digest.items.find(i => i.source === "claude");
		expect(claudeItem?.title).toBe("Sidebar Refactor (Custom Title)");

		const orcaItems = digest.items.filter(i => i.source === "orca");
		expect(orcaItems).toHaveLength(1);
		expect(orcaItems[0]?.title).toBe("Orca Activity Hub Architecture");

		// OMP stats.db summary respects `since` watermark (excludes T_OLD row).
		expect(digest.statsSummary).toBeDefined();
		expect(digest.statsSummary?.totalSessions).toBe(1);
		expect(digest.statsSummary?.totalMessages).toBe(3);
		expect(digest.statsSummary?.errorCount).toBe(2); // 1 message stop_reason='error' + 1 tool_calls is_error=1
		expect(digest.statsSummary?.topModels?.[0]).toEqual({ model: "claude-sonnet-4", count: 2 });

		// Zero secrets leaked anywhere in the digest!
		const serialized = JSON.stringify(digest);
		expect(serialized).not.toContain(FAKE_ANTHROPIC_KEY);
		expect(serialized).not.toContain(FAKE_GITHUB_PAT);
		expect(serialized).toContain("[REDACTED]");

		// Prompt formatting is dense, bounded, and redacted.
		const promptText = hub.formatDigestForPrompt(digest, 1200);
		expect(promptText.length).toBeLessThanOrEqual(1200);
		expect(promptText).toContain("Cross-Tool Activity Digest");
		expect(promptText).toContain("OMP Stats:");
		expect(promptText).not.toContain(FAKE_ANTHROPIC_KEY);
		expect(promptText).not.toContain(FAKE_GITHUB_PAT);
	});

	it("deep-reads items cleanly across sources and redacts secrets in details", async () => {
		const hub = new ActivityHub({
			ompAgentDir,
			ompStatsDbPath,
			claudeRoot,
			codexRoot,
			orcaRoot,
			geminiRoot,
			registeredWorkspaces: [gitRepoPath],
			excludedPaths: [excludedRepoPath],
		});

		const ompDetail = await hub.readItem("omp", "proj-alpha/omp-recent.jsonl");
		expect(ompDetail).not.toBeNull();
		expect(ompDetail?.entries?.length).toBe(2);
		expect(ompDetail?.content).toContain("[REDACTED]");
		expect(ompDetail?.content).not.toContain(FAKE_ANTHROPIC_KEY);

		const claudeDetail = await hub.readItem("claude", "projects/-Users-dev-alpha-app/claude-1.jsonl");
		expect(claudeDetail).not.toBeNull();
		expect(claudeDetail?.title).toBe("Sidebar Refactor (Custom Title)");
		expect(claudeDetail?.content).not.toContain("ignored harness");
		expect(claudeDetail?.content).toContain("Refactor sidebar layout cleanly");

		const codexDetail = await hub.readItem("codex", "codex-thread-1");
		expect(codexDetail).not.toBeNull();
		expect(codexDetail?.content).toContain("[REDACTED]");
		expect(codexDetail?.content).not.toContain(FAKE_GITHUB_PAT);

		const orcaDetail = await hub.readItem("orca", "session-profile-a/orca-conv-1");
		expect(orcaDetail).not.toBeNull();
		expect(orcaDetail?.content).toContain("Design Chief of Staff activity hub");
		expect(orcaDetail?.content).toContain("Implemented read-only activity hub");

		const geminiDetail = await hub.readItem("gemini", "hash-abc/chats/session-1.json");
		expect(geminiDetail).not.toBeNull();
		expect(geminiDetail?.content).toContain("Compare SQLite WAL");
		expect(geminiDetail?.content).toContain("concurrent readers");

		const gitDetail = await hub.readItem("local_git", gitRepoPath);
		expect(gitDetail).not.toBeNull();
		expect(gitDetail?.content).toContain("bootstrap alpha");
		expect(gitDetail?.content).not.toContain(FAKE_GITHUB_PAT);
	});

	it("enforces strict path-jail in readItem (blocks traversal, absolute escape, symlink escape, unregistered git)", async () => {
		// Create a symlink inside OMP sessions dir pointing to a file OUTSIDE the allowed root.
		const evilSymlink = path.join(ompAgentDir, "sessions", "proj-alpha", "evil-link.jsonl");
		await fs.symlink(outsideSecretFile, evilSymlink);

		const hub = new ActivityHub({
			ompAgentDir,
			claudeRoot,
			codexRoot,
			orcaRoot,
			geminiRoot,
			registeredWorkspaces: [gitRepoPath],
			excludedPaths: [excludedRepoPath],
		});

		await expect(hub.readItem("omp", "../../../etc/passwd")).rejects.toThrow(ActivityPathViolationError);
		await expect(hub.readItem("omp", outsideSecretFile)).rejects.toThrow(ActivityPathViolationError);
		await expect(hub.readItem("omp", "proj-alpha/evil-link.jsonl")).rejects.toThrow(ActivityPathViolationError);
		await expect(hub.readItem("claude", "../../outside-secret.jsonl")).rejects.toThrow(ActivityPathViolationError);
		await expect(hub.readItem("codex", outsideSecretFile)).rejects.toThrow(ActivityPathViolationError);
		await expect(hub.readItem("orca", "../../etc/passwd")).rejects.toThrow(ActivityPathViolationError);
		await expect(hub.readItem("gemini", "/etc/passwd")).rejects.toThrow(ActivityPathViolationError);
		await expect(hub.readItem("local_git", tmpRoot)).rejects.toThrow(ActivityPathViolationError);
		await expect(hub.readItem("omp", "proj-alpha/test\0.jsonl")).rejects.toThrow(ActivityPathViolationError);

		// Excluded path inside allowed root returns null instead of leaking content.
		const excludedClaude = await hub.readItem("claude", "projects/-private-vault/claude-secret.jsonl");
		expect(excludedClaude).toBeNull();

		// Poisoned Codex SQLite rollout_path pointing outside codexRoot must NOT be read.
		const poisonedCodexRoot = path.join(tmpRoot, "codex-poisoned");
		await fs.mkdir(poisonedCodexRoot, { recursive: true });
		const poisonedDb = new DatabaseSync(path.join(poisonedCodexRoot, "state_1.sqlite"));
		poisonedDb.exec(
			"CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT, title TEXT, first_user_message TEXT);",
		);
		poisonedDb
			.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run("evil-thread", outsideSecretFile, 1_766_800_000, 1_766_800_000, gitRepoPath, "Poisoned", "Evil");
		poisonedDb.close();
		const poisonedHub = new ActivityHub({ codexRoot: poisonedCodexRoot });
		expect(await poisonedHub.readItem("codex", "evil-thread")).toBeNull();
	});

	it("does not falsely exclude sibling paths sharing a prefix and supports GitHub item detail read", async () => {
		const siblingPublicPath = `${excludedRepoPath}-public`;
		await writeText(
			path.join(claudeRoot, "projects", "-private-vault-public", "claude-pub.jsonl"),
			JSON.stringify({
				type: "user",
				cwd: siblingPublicPath,
				timestamp: T_NEW_3,
				message: { role: "user", content: "Public sibling workspace task" },
			}),
		);

		const mockGhExec: CommandExecFn = async (cmd, args) => {
			if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
				return {
					stdout: JSON.stringify({
						title: "Ship activity hub",
						body: `Ready to merge; leaked ${FAKE_GITHUB_PAT}`,
						state: "OPEN",
						url: "https://github.com/nornzach/oh-my-pi-gui/pull/42",
						createdAt: T_NEW_2,
						updatedAt: T_NEW_3,
						comments: [{ author: { login: "reviewer" }, body: "LGTM!" }],
					}),
					stderr: "",
				};
			}
			throw new Error("unexpected command");
		};

		const hub = new ActivityHub(
			{
				claudeRoot,
				excludedPaths: [excludedRepoPath],
				enabledSources: {
					omp: false,
					claude: true,
					codex: false,
					orca: false,
					gemini: false,
					github: false,
					local_git: false,
					screenpipe: false,
					activitywatch: false,
				},
			},
			{ exec: mockGhExec },
		);

		const digest = await hub.digest({ since: T_CUTOFF });
		expect(digest.items.some(i => i.cwd === siblingPublicPath)).toBe(true);
		expect(digest.items.some(i => i.cwd === excludedRepoPath)).toBe(false);

		const ghDetail = await hub.readItem("github", "pr:nornzach/oh-my-pi-gui#42");
		expect(ghDetail).not.toBeNull();
		expect(ghDetail?.content).toContain("Ship activity hub");
		expect(ghDetail?.content).toContain("LGTM!");
		expect(ghDetail?.content).not.toContain(FAKE_GITHUB_PAT);
		expect(ghDetail?.content).toContain("[REDACTED]");
	});

	it("falls back to Codex session_index.jsonl and history.jsonl when state_*.sqlite is absent", async () => {
		const fallbackCodexRoot = path.join(tmpRoot, "codex-fallback");
		await writeText(
			path.join(fallbackCodexRoot, "session_index.jsonl"),
			JSON.stringify({ id: "fb-1", thread_name: "Fallback Thread Title", updated_at: T_NEW_3 }),
		);
		await writeText(
			path.join(fallbackCodexRoot, "history.jsonl"),
			JSON.stringify({
				session_id: "fb-1",
				text: "Investigate memory leak",
				cwd: gitRepoPath,
				ts: Math.floor(Date.parse(T_NEW_2) / 1000),
			}),
		);

		const hub = new ActivityHub({
			codexRoot: fallbackCodexRoot,
			enabledSources: {
				omp: false,
				claude: false,
				codex: true,
				orca: false,
				gemini: false,
				github: false,
				local_git: false,
				screenpipe: false,
				activitywatch: false,
			},
		});

		const digest = await hub.digest({ since: T_CUTOFF });
		expect(digest.items).toHaveLength(1);
		expect(digest.items[0]?.title).toBe("Fallback Thread Title");
		expect(digest.items[0]?.summary).toContain("Investigate memory leak");
	});

	it("degrades gracefully when all roots are missing and gh is unavailable", async () => {
		const missing = path.join(tmpRoot, "does-not-exist");
		const missingGhExec: CommandExecFn = async () => {
			const err = new Error("spawn gh ENOENT") as NodeJS.ErrnoException;
			err.code = "ENOENT";
			throw err;
		};
		const failingFetch: ActivityFetchFn = async () => {
			throw new Error("ECONNREFUSED");
		};

		const hub = new ActivityHub(
			{
				ompAgentDir: path.join(missing, "omp"),
				ompStatsDbPath: path.join(missing, "stats.db"),
				claudeRoot: path.join(missing, "claude"),
				codexRoot: path.join(missing, "codex"),
				orcaRoot: path.join(missing, "orca"),
				geminiRoot: path.join(missing, "gemini"),
				registeredWorkspaces: [path.join(missing, "repo")],
				enabledSources: { screenpipe: true, activitywatch: true },
			},
			{ exec: missingGhExec, fetch: failingFetch },
		);

		const digest = await hub.digest();
		expect(digest.items).toEqual([]);
		expect(digest.warnings.length).toBeGreaterThanOrEqual(2);

		const health = await hub.healthCheck();
		expect(health).toHaveLength(ALL_ACTIVITY_SOURCES.length);
		for (const h of health) {
			expect(h.available).toBe(false);
		}
		const ghHealth = health.find(h => h.source === "github");
		expect(ghHealth?.permissionHint).toContain("gh auth login");
	});

	it("reports Orca permissionHint on EACCES/EPERM", async () => {
		if (process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0)) {
			return;
		}
		const lockedOrca = path.join(tmpRoot, "locked-orca");
		await fs.mkdir(lockedOrca, { recursive: true });
		await fs.chmod(lockedOrca, 0o000);
		try {
			const hub = new ActivityHub({
				orcaRoot: lockedOrca,
				enabledSources: {
					omp: false,
					claude: false,
					codex: false,
					orca: true,
					gemini: false,
					github: false,
					local_git: false,
					screenpipe: false,
					activitywatch: false,
				},
			});
			const health = await hub.healthCheck();
			const orcaHealth = health.find(h => h.source === "orca");
			expect(orcaHealth?.available).toBe(false);
			expect(orcaHealth?.permissionHint).toContain("Full Disk Access");
		} finally {
			await fs.chmod(lockedOrca, 0o755);
		}
	});

	it("supports updateConfig and standalone formatDigestForPrompt with empty digest", () => {
		const hub = new ActivityHub({ ompAgentDir });
		expect(hub.getConfig().enabledSources.screenpipe).toBe(false);
		hub.updateConfig({ enabledSources: { screenpipe: true }, excludedPaths: ["/tmp/nope"] });
		expect(hub.getConfig().enabledSources.screenpipe).toBe(true);
		expect(hub.getConfig().enabledSources.omp).toBe(true);
		expect(hub.getConfig().excludedPaths).toEqual(["/tmp/nope"]);

		const emptyText = formatDigestForPrompt({
			generatedAt: T_NEW_3,
			items: [],
			bySource: {},
			warnings: [],
		});
		expect(emptyText).toContain("No new activity found");
	});

	it("opens real cleanly-closed WAL SQLite DBs without sidecars or errors (even in read-only dirs) and reads live WAL frames", async () => {
		const walDir = path.join(tmpRoot, "wal-real-db");
		await fs.mkdir(walDir, { recursive: true });
		const dbPath = path.join(walDir, "conversation_summaries.db");

		// 1. Create a real WAL-mode database, insert rows, and close cleanly so -wal/-shm are removed.
		const writer = new DatabaseSync(dbPath);
		writer.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL);
		`);
		writer.prepare("INSERT INTO items (id, title) VALUES (?, ?)").run("row-1", "Clean WAL Row");
		writer.close();

		// Confirm header bytes 18-19 are [2, 2] (WAL) and sidecars were removed on clean close.
		const header = Buffer.alloc(20);
		const fd = fsSync.openSync(dbPath, "r");
		try {
			fsSync.readSync(fd, header, 0, 20, 0);
		} finally {
			fsSync.closeSync(fd);
		}
		expect(header[18]).toBe(2);
		expect(header[19]).toBe(2);
		expect(fsSync.existsSync(`${dbPath}-wal`)).toBe(false);
		expect(fsSync.existsSync(`${dbPath}-shm`)).toBe(false);

		// Reading with openReadOnlySqlite succeeds AND does not leave stray -wal/-shm sidecars behind.
		const reader = openReadOnlySqlite(dbPath);
		try {
			const rows = reader.prepare("SELECT id, title FROM items").all() as Array<{ id: string; title: string }>;
			expect(rows).toEqual([{ id: "row-1", title: "Clean WAL Row" }]);
		} finally {
			reader.close();
		}
		expect(fsSync.existsSync(`${dbPath}-wal`)).toBe(false);
		expect(fsSync.existsSync(`${dbPath}-shm`)).toBe(false);

		// 2. Reproduce read-only WAL failure in a 0o555 directory (same failure mode as SQLITE_CANTOPEN/SQLITE_READONLY_DIRECTORY).
		if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
			await fs.chmod(walDir, 0o555);
			try {
				let rawFailed = false;
				try {
					const rawDb = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
					try {
						rawDb.prepare("SELECT id, title FROM items").all();
					} finally {
						rawDb.close();
					}
				} catch {
					rawFailed = true;
				}
				expect(rawFailed).toBe(true);

				const roReader = openReadOnlySqlite(dbPath);
				try {
					const rows = roReader.prepare("SELECT id, title FROM items").all() as Array<{
						id: string;
						title: string;
					}>;
					expect(rows).toEqual([{ id: "row-1", title: "Clean WAL Row" }]);
				} finally {
					roReader.close();
				}
			} finally {
				await fs.chmod(walDir, 0o755);
			}
		}

		// 3. Active WAL writer with uncheckpointed rows: openReadOnlySqlite must read the live WAL frames!
		const liveWriter = new DatabaseSync(dbPath);
		try {
			liveWriter.exec("PRAGMA wal_autocheckpoint = 0;");
			liveWriter.prepare("INSERT INTO items (id, title) VALUES (?, ?)").run("row-2", "Live Uncheckpointed WAL Row");
			expect(fsSync.existsSync(`${dbPath}-wal`)).toBe(true);

			const liveReader = openReadOnlySqlite(dbPath);
			try {
				const rows = liveReader.prepare("SELECT id, title FROM items ORDER BY id").all() as Array<{
					id: string;
					title: string;
				}>;
				expect(rows).toEqual([
					{ id: "row-1", title: "Clean WAL Row" },
					{ id: "row-2", title: "Live Uncheckpointed WAL Row" },
				]);
			} finally {
				liveReader.close();
			}
		} finally {
			liveWriter.close();
		}
	});

	it("parses OMP sessions with 80KB committed-head, keeps header-only sessions, and respects PI_CODING_AGENT_DIR", async () => {
		const bigOmpDir = path.join(tmpRoot, "omp-big", "agent");
		const bigCommittedHead = JSON.stringify({
			type: "committed-head",
			payload: "A".repeat(80 * 1024),
		});
		await writeText(
			path.join(bigOmpDir, "sessions", "proj-big", "omp-80kb.jsonl"),
			[
				JSON.stringify({ type: "session", id: "omp-80kb-1", cwd: "/Users/dev/oh-my-pi", timestamp: T_NEW_1 }),
				bigCommittedHead,
				JSON.stringify({
					type: "message",
					timestamp: T_NEW_2,
					message: {
						role: "user",
						content: "Find the 80KB offset prompt cleanly",
						timestamp: Date.parse(T_NEW_2),
					},
				}),
				JSON.stringify({
					type: "message",
					timestamp: T_NEW_3,
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Adaptive head scan reached it!" }],
						timestamp: Date.parse(T_NEW_3),
					},
				}),
			].join("\n"),
		);

		// Session whose prompt is pushed beyond the 256KB head cap still has valid id + cwd and must NOT be dropped.
		await writeText(
			path.join(bigOmpDir, "sessions", "proj-big", "omp-header-only.jsonl"),
			[
				JSON.stringify({ type: "session", id: "omp-hdr-only", cwd: "/Users/dev/silent-repo", timestamp: T_NEW_2 }),
				JSON.stringify({ type: "committed-head", payload: "B".repeat(280 * 1024) }),
			].join("\n"),
		);

		const hub = new ActivityHub({
			ompAgentDir: bigOmpDir,
			enabledSources: {
				omp: true,
				claude: false,
				codex: false,
				orca: false,
				gemini: false,
				github: false,
				local_git: false,
				screenpipe: false,
				activitywatch: false,
			},
		});

		const digest = await hub.digest({ since: T_CUTOFF });
		expect(digest.items).toHaveLength(2);
		const bigItem = digest.items.find(i => i.metadata?.sessionId === "omp-80kb-1");
		expect(bigItem?.title).toBe("Find the 80KB offset prompt cleanly");
		expect(bigItem?.summary).toContain("Adaptive head scan reached it!");

		const hdrOnlyItem = digest.items.find(i => i.metadata?.sessionId === "omp-hdr-only");
		expect(hdrOnlyItem).toBeDefined();
		expect(hdrOnlyItem?.project).toBe("silent-repo");
		expect(hdrOnlyItem?.title).toContain("silent-repo");

		// PI_CODING_AGENT_DIR respected when config.ompAgentDir is unset.
		const prevEnv = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = bigOmpDir;
		try {
			const resolvedStats = resolveOmpStatsDbPath(createDefaultActivitySourcesConfig());
			expect(resolvedStats).toBe(path.join(path.dirname(bigOmpDir), "stats.db"));
		} finally {
			if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevEnv;
		}
	});

	it("decodes Claude hyphenated projects via .claude.json, skips 25KB attachment preludes, and captures inline titles", async () => {
		const claudeSandbox = path.join(tmpRoot, "claude-real");
		const claudeDir = path.join(claudeSandbox, ".claude");
		await writeText(
			path.join(claudeSandbox, ".claude.json"),
			JSON.stringify({
				projects: {
					"/Users/zach/AiProject/oh-my-pi": { allowedTools: [] },
					"/Users/zach/AiProject/my-cool-app": { allowedTools: [] },
				},
			}),
		);

		// Session 1: >24KB attachment before first user message, no `cwd` inside JSONL, inline custom-title.
		await writeText(
			path.join(claudeDir, "projects", "-Users-zach-AiProject-oh-my-pi", "sess-hyphen.jsonl"),
			[
				JSON.stringify({ type: "attachment", data: "Z".repeat(25 * 1024), timestamp: T_NEW_1 }),
				JSON.stringify({
					type: "user",
					timestamp: T_NEW_2,
					message: { role: "user", content: "Fix hyphenated project decoding" },
				}),
				JSON.stringify({
					type: "ai-title",
					aiTitle: "AI Hyphen Title",
					timestamp: T_NEW_2,
				}),
				JSON.stringify({
					type: "custom-title",
					customTitle: "Custom Inline Hyphen Title",
					timestamp: T_NEW_3,
				}),
				JSON.stringify({
					type: "assistant",
					timestamp: T_NEW_3,
					message: {
						role: "assistant",
						model: "claude-opus-4",
						content: [{ type: "text", text: "Decoded oh-my-pi accurately." }],
					},
				}),
			].join("\n"),
		);

		// Session 2: inline ai-title only.
		await writeText(
			path.join(claudeDir, "projects", "-Users-zach-AiProject-my-cool-app", "sess-ai-title.jsonl"),
			[
				JSON.stringify({
					type: "user",
					timestamp: T_NEW_2,
					message: { role: "user", content: "Draft release notes" },
				}),
				JSON.stringify({
					type: "ai-title",
					aiTitle: "Release Notes Draft (AI)",
					timestamp: T_NEW_3,
				}),
			].join("\n"),
		);

		const hub = new ActivityHub({
			claudeRoot: claudeDir,
			enabledSources: {
				omp: false,
				claude: true,
				codex: false,
				orca: false,
				gemini: false,
				github: false,
				local_git: false,
				screenpipe: false,
				activitywatch: false,
			},
		});

		const digest = await hub.digest({ since: T_CUTOFF });
		expect(digest.items).toHaveLength(2);

		const hyphenItem = digest.items.find(i => i.metadata?.sessionId === "sess-hyphen");
		expect(hyphenItem?.cwd).toBe("/Users/zach/AiProject/oh-my-pi");
		expect(hyphenItem?.project).toBe("oh-my-pi");
		expect(hyphenItem?.title).toBe("Custom Inline Hyphen Title");
		expect(hyphenItem?.summary).toContain("Fix hyphenated project decoding");

		const aiItem = digest.items.find(i => i.metadata?.sessionId === "sess-ai-title");
		expect(aiItem?.cwd).toBe("/Users/zach/AiProject/my-cool-app");
		expect(aiItem?.project).toBe("my-cool-app");
		expect(aiItem?.title).toBe("Release Notes Draft (AI)");

		const detail = await hub.readItem("claude", "projects/-Users-zach-AiProject-oh-my-pi/sess-hyphen.jsonl");
		expect(detail?.title).toBe("Custom Inline Hyphen Title");
	});

	it("aligns Orca reader with AgySessionStore (transcript_full, chunks, roots, and WAL + protobuf hidden filtering)", async () => {
		const orcaDir = path.join(tmpRoot, "orca-agy");
		const profileDir = path.join(orcaDir, "profile-main");

		// 1. Conversation with both transcript.jsonl (compact) and transcript_full.jsonl (preferred!).
		await writeText(
			path.join(profileDir, "brain", "conv-full", ".system_generated", "logs", "transcript.jsonl"),
			JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: T_NEW_2, content: "COMPACT TRUNCATED" }),
		);
		await writeText(
			path.join(profileDir, "brain", "conv-full", ".system_generated", "logs", "transcript_full.jsonl"),
			[
				JSON.stringify({
					step_index: 0,
					type: "USER_INPUT",
					created_at: T_NEW_2,
					content: "<USER_REQUEST>\nFull untruncated prompt\n</USER_REQUEST>",
				}),
				JSON.stringify({
					step_index: 1,
					type: "PLANNER_RESPONSE",
					created_at: T_NEW_3,
					content: "Full untruncated response",
				}),
			].join("\n"),
		);

		// 2. Chunked conversation under chunks/transcript_full/*.jsonl
		await writeText(
			path.join(
				profileDir,
				"brain",
				"conv-chunked",
				".system_generated",
				"logs",
				"chunks",
				"transcript_full",
				"00000000.jsonl",
			),
			JSON.stringify({
				step_index: 0,
				type: "USER_INPUT",
				created_at: T_NEW_1,
				content: "<USER_REQUEST>\nFirst chunk user question\n</USER_REQUEST>",
			}),
		);
		await writeText(
			path.join(
				profileDir,
				"brain",
				"conv-chunked",
				".system_generated",
				"logs",
				"chunks",
				"transcript_full",
				"00000001.jsonl",
			),
			JSON.stringify({
				step_index: 1,
				type: "PLANNER_RESPONSE",
				created_at: T_NEW_3,
				content: "Second chunk assistant conclusion",
			}),
		);

		// 3. Hidden conversations (non_top_level, spawner_conversation_id, raw_summary hideFromConversationList, SIDE_QUESTION_TRAJECTORY)
		for (const hiddenId of ["conv-nontop", "conv-spawned", "conv-proto-hide", "conv-proto-sideq"]) {
			await writeText(
				path.join(profileDir, "brain", hiddenId, ".system_generated", "logs", "transcript_full.jsonl"),
				JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: T_NEW_3, content: `Hidden ${hiddenId}` }),
			);
		}

		// Real protobuf bytes for CascadeTrajectorySummary:
		// hideFromConversationList: field 17 (0x8a 0x01, len 4) -> field 12 (0x62, len 2) -> field 3 (0x18, val 1)
		const protoHideFromList = Uint8Array.from([0x8a, 0x01, 0x04, 0x62, 0x02, 0x18, 0x01]);
		// trajectoryType = 22 (SIDE_QUESTION_TRAJECTORY): field 22 (0xb0 0x01) -> val 22 (0x16)
		const protoSideQuestion = Uint8Array.from([0xb0, 0x01, 0x16]);

		// Create WAL-mode conversation_summaries.db and close cleanly (reproducing real Orca DB).
		const db = new DatabaseSync(path.join(profileDir, "conversation_summaries.db"));
		db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE conversation_summaries (
				conversation_id TEXT PRIMARY KEY,
				title TEXT,
				preview TEXT,
				last_modified_time TEXT,
				workspace_uris TEXT,
				parent_conversation_id TEXT,
				non_top_level INTEGER,
				spawner_conversation_id TEXT,
				raw_summary BLOB
			);
		`);
		const ins = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
		ins.run(
			"conv-full",
			"Full Transcript Conv",
			"",
			T_NEW_3,
			JSON.stringify([`file://${gitRepoPath}`]),
			"",
			0,
			"",
			null,
		);
		ins.run(
			"conv-chunked",
			"Chunked Transcript Conv",
			"",
			T_NEW_3,
			JSON.stringify([`file://${gitRepoPath}`]),
			"",
			0,
			"",
			null,
		);
		ins.run("conv-nontop", "Non Top Level", "Hidden", T_NEW_3, "[]", "", 1, "", null);
		ins.run("conv-spawned", "Spawned Worker", "Hidden", T_NEW_3, "[]", "", 0, "conv-full", null);
		ins.run("conv-proto-hide", "Workflow Hidden", "Hidden", T_NEW_3, "[]", "", 0, "", protoHideFromList);
		ins.run("conv-proto-sideq", "Side Question", "Hidden", T_NEW_3, "[]", "", 0, "", protoSideQuestion);
		db.close();

		const hub = new ActivityHub({
			orcaRoot: orcaDir,
			enabledSources: {
				omp: false,
				claude: false,
				codex: false,
				orca: true,
				gemini: false,
				github: false,
				local_git: false,
				screenpipe: false,
				activitywatch: false,
			},
		});

		const digest = await hub.digest({ since: T_CUTOFF });
		expect(digest.items).toHaveLength(2);
		const ids = digest.items.map(i => i.metadata?.conversationId).sort();
		expect(ids).toEqual(["conv-chunked", "conv-full"]);

		const fullItem = digest.items.find(i => i.metadata?.conversationId === "conv-full");
		expect(String(fullItem?.metadata?.filePath)).toContain("transcript_full.jsonl");
		expect(fullItem?.summary).toContain("Full untruncated prompt");
		expect(fullItem?.summary).not.toContain("COMPACT TRUNCATED");

		const chunkedItem = digest.items.find(i => i.metadata?.conversationId === "conv-chunked");
		expect(chunkedItem?.summary).toContain("First chunk user question");
		expect(chunkedItem?.summary).toContain("Second chunk assistant conclusion");

		const chunkedDetail = await hub.readItem("orca", "profile-main/conv-chunked");
		expect(chunkedDetail).not.toBeNull();
		expect(chunkedDetail?.id).toBe("conv-chunked");
		expect(chunkedDetail?.content).toContain("First chunk user question");
		expect(chunkedDetail?.content).toContain("Second chunk assistant conclusion");

		// Verify default resolveOrcaRoots includes both antigravity-cli and antigravity.
		const defaultRoots = resolveOrcaRoots(createDefaultActivitySourcesConfig({ geminiRoot }));
		expect(defaultRoots).toContain(path.join(path.resolve(geminiRoot), "antigravity-cli"));
		expect(defaultRoots).toContain(path.join(path.resolve(geminiRoot), "antigravity"));
	});

	it("handles Codex sqlite/ dir, archived = 0, updated_at_ms, <environment_context> filtering, and .jsonl.zst rollouts", async () => {
		const codexDir = path.join(tmpRoot, "codex-real");
		const rolloutPlain = path.join(codexDir, "sessions", "2026", "12", "27", "rollout-active-1.jsonl");
		await writeText(
			rolloutPlain,
			[
				JSON.stringify({
					type: "session_meta",
					timestamp: T_NEW_1,
					payload: { id: "active-thread-1", cwd: gitRepoPath, timestamp: T_NEW_1 },
				}),
				JSON.stringify({
					type: "response_item",
					timestamp: T_NEW_2,
					payload: {
						type: "message",
						role: "user",
						content: [
							{ type: "input_text", text: "<environment_context>\n<cwd>/repo</cwd>\n</environment_context>" },
						],
					},
				}),
				JSON.stringify({
					type: "response_item",
					timestamp: T_NEW_2,
					payload: {
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "# AGENTS.md instructions for /repo\nLong boilerplate..." }],
					},
				}),
				JSON.stringify({
					type: "response_item",
					timestamp: T_NEW_2,
					payload: {
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "What broke the WAL reader?" }],
					},
				}),
				JSON.stringify({
					type: "event_msg",
					timestamp: T_NEW_2,
					payload: { type: "user_message", message: "What broke the WAL reader?" },
				}),
				JSON.stringify({
					type: "event_msg",
					timestamp: T_NEW_3,
					payload: { type: "agent_message", message: "Cleanly closed WAL DBs need immutable=1." },
				}),
			].join("\n"),
		);

		// State DB located under `<codexRoot>/sqlite/state_5.sqlite` in WAL mode with `archived` + `updated_at_ms`.
		await fs.mkdir(path.join(codexDir, "sqlite"), { recursive: true });
		const db = new DatabaseSync(path.join(codexDir, "sqlite", "state_5.sqlite"));
		db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE threads (
				id TEXT PRIMARY KEY,
				rollout_path TEXT,
				created_at INTEGER,
				updated_at INTEGER,
				updated_at_ms INTEGER,
				cwd TEXT,
				title TEXT,
				first_user_message TEXT,
				archived INTEGER
			);
		`);
		const ins = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
		ins.run(
			"active-thread-1",
			rolloutPlain,
			Math.floor(Date.parse(T_NEW_1) / 1000),
			Math.floor(Date.parse(T_OLD) / 1000),
			Date.parse(T_NEW_3),
			gitRepoPath,
			"Active WAL Fix",
			"What broke the WAL reader?",
			0,
		);
		ins.run(
			"archived-thread-2",
			rolloutPlain,
			Math.floor(Date.parse(T_NEW_1) / 1000),
			Math.floor(Date.parse(T_NEW_3) / 1000),
			Date.parse(T_NEW_3),
			gitRepoPath,
			"Archived Thread Should Hide",
			"Hidden",
			1,
		);
		db.close();

		const hub = new ActivityHub({
			codexRoot: codexDir,
			enabledSources: {
				omp: false,
				claude: false,
				codex: true,
				orca: false,
				gemini: false,
				github: false,
				local_git: false,
				screenpipe: false,
				activitywatch: false,
			},
		});

		const digest = await hub.digest({ since: T_CUTOFF });
		expect(digest.items).toHaveLength(1);
		expect(digest.items[0]?.id).toBe("active-thread-1");
		expect(digest.items[0]?.updatedAt).toBe(T_NEW_3);

		const detail = await hub.readItem("codex", "active-thread-1");
		expect(detail).not.toBeNull();
		expect(detail?.content).toContain("What broke the WAL reader?");
		expect(detail?.content).toContain("Cleanly closed WAL DBs need immutable=1.");
		expect(detail?.content).not.toContain("<environment_context>");
		expect(detail?.content).not.toContain("AGENTS.md instructions");

		// Test .jsonl.zst rollout decompression when Node provides zstd support.
		if (typeof zlib.zstdCompressSync === "function") {
			const zstPath = path.join(codexDir, "archived_sessions", "2026", "12", "27", "rollout-zst-thread-9.jsonl.zst");
			await fs.mkdir(path.dirname(zstPath), { recursive: true });
			const zstJsonl = [
				JSON.stringify({
					type: "session_meta",
					timestamp: T_NEW_2,
					payload: { id: "zst-thread-9", cwd: gitRepoPath, timestamp: T_NEW_2 },
				}),
				JSON.stringify({
					type: "event_msg",
					timestamp: T_NEW_2,
					payload: { type: "user_message", message: "Compressed zstd rollout question" },
				}),
			].join("\n");
			await fs.writeFile(zstPath, zlib.zstdCompressSync(Buffer.from(zstJsonl, "utf8")));

			const zstDetail = await hub.readItem("codex", "zst-thread-9");
			expect(zstDetail).not.toBeNull();
			expect(zstDetail?.content).toContain("Compressed zstd rollout question");
		}
	});

	it("recovers Gemini cwd from .project_root and summarizes >4MB sessions instead of dropping them", async () => {
		const geminiDir = path.join(tmpRoot, "gemini-real");
		const hashDir = path.join(geminiDir, "tmp", "hash-proj-root");
		await writeText(path.join(hashDir, ".project_root"), "/Users/zach/AiProject/gemini-workspace\n");

		// Session without `cwd` in JSON -> recovered from `.project_root`.
		await writeText(
			path.join(hashDir, "chats", "session-no-cwd.json"),
			JSON.stringify({
				sessionId: "gem-root-1",
				startTime: T_NEW_1,
				lastUpdated: T_NEW_2,
				messages: [{ type: "user", timestamp: T_NEW_1, content: "Recover cwd from .project_root" }],
			}),
		);

		// Oversized >4.2MB Gemini session JSON -> bounded head/tail summary instead of being skipped.
		const hugePayload = "X".repeat(4.2 * 1024 * 1024);
		await writeText(
			path.join(hashDir, "chats", "session-huge.json"),
			JSON.stringify({
				sessionId: "gem-huge-2",
				summary: "Huge Gemini Refactor",
				startTime: T_NEW_1,
				messages: [
					{ type: "user", timestamp: T_NEW_1, content: "Analyze this massive trace" },
					{ type: "gemini", timestamp: T_NEW_2, content: hugePayload },
					{ type: "gemini", timestamp: T_NEW_3, content: "Final bounded tail conclusion" },
				],
				lastUpdated: T_NEW_3,
			}),
		);

		const hub = new ActivityHub({
			geminiRoot: geminiDir,
			enabledSources: {
				omp: false,
				claude: false,
				codex: false,
				orca: false,
				gemini: true,
				github: false,
				local_git: false,
				screenpipe: false,
				activitywatch: false,
			},
		});

		const digest = await hub.digest({ since: T_CUTOFF });
		expect(digest.items).toHaveLength(2);

		const recovered = digest.items.find(i => i.metadata?.sessionId === "gem-root-1");
		expect(recovered?.cwd).toBe("/Users/zach/AiProject/gemini-workspace");
		expect(recovered?.project).toBe("gemini-workspace");

		const huge = digest.items.find(i => i.metadata?.sessionId === "gem-huge-2");
		expect(huge?.title).toBe("Huge Gemini Refactor");
		expect(huge?.cwd).toBe("/Users/zach/AiProject/gemini-workspace");
		expect(huge?.metadata?.oversized).toBe(true);
		expect(huge?.summary).toContain("Final bounded tail conclusion");

		// Fast head-only ID lookup finds session by internal sessionId.
		const lookedUp = await hub.readItem("gemini", "gem-huge-2");
		expect(lookedUp).not.toBeNull();
		expect(lookedUp?.title).toBe("Huge Gemini Refactor");
		expect(lookedUp?.content).toContain("Oversized Gemini session");
	});

	it("derives dirty-only git updatedAt from dirty file mtime, calls gh users/{login}/events, and passes proxyEnv", async () => {
		const dirtyOnlyRepo = path.join(tmpRoot, "workspaces", "dirty-only");
		await fs.mkdir(dirtyOnlyRepo, { recursive: true });
		await runGit(dirtyOnlyRepo, ["init", "-b", "main"]);
		await writeText(path.join(dirtyOnlyRepo, "README.md"), "# Dirty Only\n");
		await runGit(dirtyOnlyRepo, ["add", "README.md"]);
		await runGit(dirtyOnlyRepo, ["commit", "-m", "old baseline commit"], {
			GIT_AUTHOR_DATE: T_OLD,
			GIT_COMMITTER_DATE: T_OLD,
		});
		const dirtyFile = path.join(dirtyOnlyRepo, "notes.txt");
		await writeText(dirtyFile, "untouched dirty edit\n");
		const oldTime = new Date(T_OLD);
		await fs.utimes(dirtyFile, oldTime, oldTime);

		const ghCalls: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
		const mockExec: CommandExecFn = async (cmd, args, opts) => {
			if (cmd === "gh") {
				ghCalls.push({ args, env: opts.env });
				if (args[0] === "auth") return { stdout: "Logged in", stderr: "" };
				if (args[0] === "search") return { stdout: "[]", stderr: "" };
				if (args[0] === "api" && args[1] === "user") return { stdout: "zach-dev\n", stderr: "" };
				if (args[0] === "api" && args[1] === "users/zach-dev/events?per_page=30") {
					return {
						stdout: JSON.stringify([
							{
								id: "ev-999",
								type: "PushEvent",
								repo: { name: "nornzach/oh-my-pi-gui" },
								created_at: T_NEW_3,
								payload: { ref: "refs/heads/main", commits: [{ message: "fix: WAL reader" }] },
							},
						]),
						stderr: "",
					};
				}
				throw new Error(`Unexpected gh args: ${args.join(" ")}`);
			}
			const res = await execFileAsync(cmd, [...args], {
				cwd: opts.cwd,
				timeout: opts.timeoutMs,
				env: opts.env,
				windowsHide: true,
			});
			return { stdout: res.stdout, stderr: res.stderr };
		};

		const hub = new ActivityHub(
			{
				registeredWorkspaces: [dirtyOnlyRepo],
				enabledSources: {
					omp: false,
					claude: false,
					codex: false,
					orca: false,
					gemini: false,
					github: true,
					local_git: true,
					screenpipe: false,
					activitywatch: false,
				},
			},
			{
				exec: mockExec,
				proxyEnv: async () => ({ HTTPS_PROXY: "http://127.0.0.1:7890" }),
			},
		);

		// First digest: dirty file mtime is T_OLD (< T_CUTOFF), so dirty-only repo is NOT spammed!
		const d1 = await hub.digest({ since: T_CUTOFF });
		expect(d1.items.some(i => i.source === "local_git")).toBe(false);
		expect(d1.items.some(i => i.source === "github" && i.id === "event:ev-999")).toBe(true);
		expect(ghCalls.some(c => c.args[0] === "api" && c.args[1] === "users/zach-dev/events?per_page=30")).toBe(true);
		expect(ghCalls.some(c => c.args[1]?.startsWith("user/events"))).toBe(false);
		expect(ghCalls.every(c => c.env?.HTTPS_PROXY === "http://127.0.0.1:7890")).toBe(true);

		// Update dirty file mtime to T_NEW_2: now dirty-only repo appears with exact file mtime!
		const freshTime = new Date(T_NEW_2);
		await fs.utimes(dirtyFile, freshTime, freshTime);
		const d2 = await hub.digest({ since: T_CUTOFF });
		const gitItem = d2.items.find(i => i.source === "local_git");
		expect(gitItem).toBeDefined();
		expect(Date.parse(gitItem!.updatedAt)).toBe(Date.parse(T_NEW_2));
		// Login was cached across calls: `gh api user` called only once.
		expect(ghCalls.filter(c => c.args[0] === "api" && c.args[1] === "user")).toHaveLength(1);
	});

	it("uses Screenpipe /health + Bearer auth + unique UI IDs and ActivityWatch /api/0/buckets/ with limit=500", async () => {
		const seenUrls: string[] = [];
		let seenAuthHeader: string | null = null;
		const mockFetch: ActivityFetchFn = async (input, init) => {
			const url = String(input);
			seenUrls.push(url);
			const headers = new Headers(init?.headers);
			if (url.includes(":3030")) {
				seenAuthHeader = headers.get("authorization");
			}
			if (url.endsWith(":3030/health")) {
				return new Response(JSON.stringify({ status: "healthy" }), { status: 200 });
			}
			if (url.includes(":3030/search")) {
				return new Response(
					JSON.stringify({
						data: [
							{
								type: "OCR",
								content: { app_name: "Terminal", window_name: "zsh", text: "ok", timestamp: T_NEW_3 },
							},
							{
								type: "UI",
								content: { app_name: "Chrome", window_name: "Docs", text: "UI tree", timestamp: T_NEW_3 },
							},
							{ type: "UI", content: { app_name: "Slack", window_name: "DM", text: "Hi", timestamp: T_NEW_3 } },
						],
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith(":5600/api/0/buckets/")) {
				return new Response(
					JSON.stringify({ "aw-watcher-window_host": { id: "aw-watcher-window_host", type: "currentwindow" } }),
					{ status: 200 },
				);
			}
			if (url.includes(":5600/api/0/buckets/aw-watcher-window_host/events")) {
				return new Response(
					JSON.stringify([{ id: 1, timestamp: T_NEW_3, duration: 60, data: { app: "Zed", title: "main.ts" } }]),
					{ status: 200 },
				);
			}
			return new Response("Not Found", { status: 404 });
		};

		const prevKey = process.env.SCREENPIPE_API_KEY;
		process.env.SCREENPIPE_API_KEY = "sp-test-token-123";
		try {
			const hub = new ActivityHub(
				{
					ompAgentDir: path.join(tmpRoot, "none"),
					claudeRoot: path.join(tmpRoot, "none"),
					codexRoot: path.join(tmpRoot, "none"),
					orcaRoot: path.join(tmpRoot, "none"),
					geminiRoot: path.join(tmpRoot, "none"),
					enabledSources: {
						omp: false,
						claude: false,
						codex: false,
						orca: false,
						gemini: false,
						github: false,
						local_git: false,
						screenpipe: true,
						activitywatch: true,
					},
				},
				{ fetch: mockFetch },
			);

			const health = await hub.healthCheck();
			expect(health.find(h => h.source === "screenpipe")?.available).toBe(true);
			expect(health.find(h => h.source === "activitywatch")?.available).toBe(true);
			expect(seenUrls).toContain("http://127.0.0.1:3030/health");
			expect(seenUrls).toContain("http://127.0.0.1:5600/api/0/buckets/");
			expect(seenAuthHeader).toBe("Bearer sp-test-token-123");

			const digest = await hub.digest({ since: T_CUTOFF });
			const spItems = digest.items.filter(i => i.source === "screenpipe");
			expect(spItems).toHaveLength(3);
			expect(new Set(spItems.map(i => i.id)).size).toBe(3);
			expect(spItems.filter(i => i.id.startsWith("ui:"))).toHaveLength(2);
			expect(seenUrls.some(u => u.includes("/events?") && u.includes("limit=500"))).toBe(true);
		} finally {
			if (prevKey === undefined) delete process.env.SCREENPIPE_API_KEY;
			else process.env.SCREENPIPE_API_KEY = prevKey;
		}
	});

	it("supports relative since ('24h'), rejects empty sources: [], and isolates hung sources via per-source timeouts", async () => {
		const relOmpDir = path.join(tmpRoot, "omp-relative", "agent");
		const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
		const fiveDaysAgo = new Date(Date.now() - 5 * 86_400_000).toISOString();

		await writeText(
			path.join(relOmpDir, "sessions", "proj-rel", "fresh.jsonl"),
			[
				JSON.stringify({ type: "session", id: "fresh-2h", cwd: gitRepoPath, timestamp: twoHoursAgo }),
				JSON.stringify({
					type: "message",
					timestamp: twoHoursAgo,
					message: { role: "user", content: "Recent work 2h ago", timestamp: Date.parse(twoHoursAgo) },
				}),
			].join("\n"),
		);
		await writeText(
			path.join(relOmpDir, "sessions", "proj-rel", "stale.jsonl"),
			[
				JSON.stringify({ type: "session", id: "stale-5d", cwd: gitRepoPath, timestamp: fiveDaysAgo }),
				JSON.stringify({
					type: "message",
					timestamp: fiveDaysAgo,
					message: { role: "user", content: "Stale work 5d ago", timestamp: Date.parse(fiveDaysAgo) },
				}),
			].join("\n"),
		);

		// Simulate a completely hung `gh` CLI that never resolves.
		const hangingExec: CommandExecFn = async cmd => {
			if (cmd === "gh") {
				return Promise.withResolvers<{ stdout: string; stderr: string }>().promise;
			}
			throw new Error("unexpected command");
		};

		const hub = new ActivityHub(
			{
				ompAgentDir: relOmpDir,
				enabledSources: {
					omp: true,
					claude: false,
					codex: false,
					orca: false,
					gemini: false,
					github: true,
					local_git: false,
					screenpipe: false,
					activitywatch: false,
				},
			},
			{ exec: hangingExec, digestTimeoutMs: 120, healthCheckTimeoutMs: 120 },
		);

		// 1. Explicit empty / unsupported sources list must NOT fall back to scanning all 9 sources.
		const emptyExplicit = await hub.digest({ sources: [] });
		expect(emptyExplicit.items).toEqual([]);
		expect(emptyExplicit.warnings.length).toBeGreaterThanOrEqual(1);
		expect(emptyExplicit.succeededSources).toEqual([]);
		expect(emptyExplicit.failedSources).toEqual([]);

		// 2. Relative `since: "24h"` + hung GitHub source: OMP succeeds cleanly while GitHub times out in ~120ms.
		const startedAt = Date.now();
		const digest = await hub.digest({ since: "24h" });
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs).toBeLessThan(2_000);
		expect(digest.items).toHaveLength(1);
		expect(digest.items[0]?.title).toBe("Recent work 2h ago");
		expect(digest.succeededSources).toEqual(["omp"]);
		expect(digest.failedSources).toEqual(["github"]);
		expect(digest.warnings.some(w => w.includes("github") && w.includes("timed out"))).toBe(true);
		expect(digest.warnings.some(w => w.includes("Invalid 'since'"))).toBe(false);

		// 3. healthCheck also isolates the hung GitHub source via bounded timeout.
		const hcStart = Date.now();
		const health = await hub.healthCheck();
		expect(Date.now() - hcStart).toBeLessThan(2_000);
		expect(health.find(h => h.source === "omp")?.available).toBe(true);
		const ghHealth = health.find(h => h.source === "github");
		expect(ghHealth?.available).toBe(false);
		expect(ghHealth?.error).toContain("timed out");
	});
});
