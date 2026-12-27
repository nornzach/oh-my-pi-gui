/**
 * Conversation search over real session files on disk: what is searchable
 * (spoken text, never tool output), how results group, and that the index stays
 * truthful as files grow, get rewritten, or disappear between searches.
 */
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildRegexSnippet,
	buildSnippet,
	ConversationIndex,
	MARK_CLOSE,
	MARK_OPEN,
	MAX_REGEX_LENGTH,
	validateSafeRegex,
} from "./conversation-index";

let root: string;
let sessionsDir: string;
let index: ConversationIndex;

function header(id: string, cwd: string, title?: string): string {
	const lines = [];
	if (title) lines.push(JSON.stringify({ type: "title", title }));
	lines.push(JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-10-01T00:00:00.000Z" }));
	return `${lines.join("\n")}\n`;
}

function message(id: string, role: "user" | "assistant" | "toolResult", text: string, timestamp: number): string {
	const content = role === "user" ? text : [{ type: "text", text }];
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: new Date(timestamp).toISOString(), message: { role, content, timestamp } })}\n`;
}

async function session(project: string, name: string, body: string): Promise<string> {
	const dir = join(sessionsDir, project);
	await mkdir(dir, { recursive: true });
	const file = join(dir, name);
	await writeFile(file, body);
	return file;
}

/** Bump mtime past the previous signature even on coarse-timestamp filesystems. */
async function touchLater(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, 15);
	await promise;
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "omp-conv-index-"));
	sessionsDir = join(root, "sessions");
	index = new ConversationIndex(join(root, "index.db"), sessionsDir);
});

afterEach(async () => {
	index.close();
	await rm(root, { recursive: true, force: true });
});

describe("ConversationIndex", () => {
	it("finds what the user and assistant said, never tool output, grouped by session", async () => {
		const file = await session(
			"-proj-a-",
			"2026_a.jsonl",
			header("s1", "/proj/a", "Fix the release build") +
				message("u1", "user", "the codesign step fails on the notarize stage", 1000) +
				message("t1", "toolResult", "notarize: tool output that mentions notarize", 1500) +
				message("a1", "assistant", "Notarize needs the hardened runtime flag.", 2000),
		);
		await index.refresh();

		const response = index.search("notarize");
		expect(response.indexed).toBe(1);
		expect(response.results).toHaveLength(1);
		const [result] = response.results;
		expect(result).toMatchObject({
			path: file,
			sessionId: "s1",
			cwd: "/proj/a",
			title: "Fix the release build",
			more: 0,
		});
		// Conversation order inside the session, tool output excluded.
		expect(result?.hits.map(hit => [hit.entryId, hit.role])).toEqual([
			["u1", "user"],
			["a1", "assistant"],
		]);
		expect(result?.hits[1]?.snippet).toBe(`${MARK_OPEN}Notarize${MARK_CLOSE} needs the hardened runtime flag.`);
	});

	it("requires every term and matches short and CJK terms", async () => {
		await session(
			"-proj-a-",
			"x.jsonl",
			header("s1", "/proj/a") +
				message("u1", "user", "把缓存清掉以后 UI 恢复了", 1000) +
				message("u2", "user", "the cache layer is fine", 2000),
		);
		await index.refresh();

		expect(index.search("缓存").results[0]?.hits.map(hit => hit.entryId)).toEqual(["u1"]);
		expect(index.search("ui 缓存").results[0]?.hits.map(hit => hit.entryId)).toEqual(["u1"]);
		expect(index.search("cache 缓存").results).toEqual([]);
	});

	it("limits a search to one project", async () => {
		await session("-proj-a-", "a.jsonl", header("sa", "/proj/a") + message("u1", "user", "deploy the worker", 1000));
		await session("-proj-b-", "b.jsonl", header("sb", "/proj/b") + message("u1", "user", "deploy the site", 2000));
		await index.refresh();

		expect(index.search("deploy").results.map(result => result.sessionId)).toEqual(["sb", "sa"]);
		expect(index.search("deploy", { cwd: "/proj/a" }).results.map(result => result.sessionId)).toEqual(["sa"]);
	});

	it("picks up appended messages once, and a half-written line only when complete", async () => {
		const file = await session(
			"-proj-a-",
			"a.jsonl",
			header("s1", "/proj/a") + message("u1", "user", "alpha topic", 1000),
		);
		await index.refresh();

		const next = message("a1", "assistant", "alpha answer with bravo", 2000);
		await touchLater();
		await appendFile(file, next.slice(0, 40));
		await index.refresh();
		expect(index.search("bravo").results).toEqual([]);

		await touchLater();
		await appendFile(file, next.slice(40));
		await index.refresh();
		expect(index.search("bravo").results[0]?.hits.map(hit => hit.entryId)).toEqual(["a1"]);
		// The first message was not indexed a second time by the append pass.
		expect(index.search("alpha").results[0]?.hits.map(hit => hit.entryId)).toEqual(["u1", "a1"]);
	});

	it("forgets text that a rewrite or removal took away", async () => {
		const file = await session(
			"-proj-a-",
			"a.jsonl",
			header("s1", "/proj/a") + message("u1", "user", "original wording here", 1000),
		);
		const other = await session(
			"-proj-a-",
			"b.jsonl",
			header("s2", "/proj/a") + message("u1", "user", "gone soon", 1000),
		);
		await index.refresh();

		// Same length or longer, but the earlier bytes changed: not an append.
		await touchLater();
		await writeFile(file, header("s1", "/proj/a") + message("u1", "user", "replaced wording here, longer", 1000));
		await rm(other);
		await index.refresh();

		expect(index.search("original").results).toEqual([]);
		expect(index.search("replaced").results[0]?.hits).toHaveLength(1);
		expect(index.search("gone").results).toEqual([]);
		expect(index.search("wording").indexed).toBe(1);
	});

	it("keeps its index across restarts", async () => {
		await session("-proj-a-", "a.jsonl", header("s1", "/proj/a") + message("u1", "user", "persistent memo", 1000));
		await index.refresh();
		index.close();

		index = new ConversationIndex(join(root, "index.db"), sessionsDir);
		expect(index.search("memo").results.map(result => result.sessionId)).toEqual(["s1"]);
	});

	it("supports case-sensitive search and exact-case snippet highlighting", async () => {
		await session(
			"-proj-a-",
			"a.jsonl",
			header("s1", "/proj/a") +
				message("u1", "user", "lowercase omp only", 1000) +
				message("u2", "user", "compare omp against OMP here", 2000) +
				message("u3", "user", "short CY and cy check, plus ЙЦ", 3000),
		);
		await index.refresh();

		const insensitive = index.search("OMP");
		expect(insensitive.results[0]?.hits.map(hit => hit.entryId)).toEqual(["u1", "u2"]);

		const sensitive = index.search("OMP", { caseSensitive: true });
		expect(sensitive.results[0]?.hits.map(hit => hit.entryId)).toEqual(["u2"]);
		expect(sensitive.results[0]?.hits[0]?.snippet).toBe(`compare omp against ${MARK_OPEN}OMP${MARK_CLOSE} here`);

		// Short (<3 char) ASCII and Unicode terms preserve exact case.
		expect(index.search("CY", { caseSensitive: true }).results[0]?.hits.map(hit => hit.entryId)).toEqual(["u3"]);
		expect(index.search("ЙЦ", { caseSensitive: true }).results[0]?.hits.map(hit => hit.entryId)).toEqual(["u3"]);
		expect(index.search("йц", { caseSensitive: true }).results).toEqual([]);
	});

	it("supports regex search, multiline anchors, case flag, zero-width safety, and invalid syntax errors", async () => {
		await session(
			"-proj-a-",
			"a.jsonl",
			header("s1", "/proj/a") +
				message("u1", "user", "failed with ERR_404 and err_500", 1000) +
				message("a1", "assistant", "first line\nTODO: fix --timeout=30s", 2000),
		);
		await index.refresh();

		const insensitive = index.search("ERR_\\d+", { regex: true });
		expect(insensitive.results[0]?.hits[0]?.snippet).toBe(
			`failed with ${MARK_OPEN}ERR_404${MARK_CLOSE} and ${MARK_OPEN}err_500${MARK_CLOSE}`,
		);

		const sensitive = index.search("ERR_\\d+", { regex: true, caseSensitive: true });
		expect(sensitive.results[0]?.hits[0]?.snippet).toBe(`failed with ${MARK_OPEN}ERR_404${MARK_CLOSE} and err_500`);

		const multiline = index.search("^TODO:.*--timeout=\\d+s", { regex: true });
		expect(multiline.results[0]?.hits.map(hit => hit.entryId)).toEqual(["a1"]);
		expect(multiline.results[0]?.hits[0]?.snippet).toContain(`${MARK_OPEN}TODO: fix --timeout=30s${MARK_CLOSE}`);

		// Invalid regex returns regexError instead of throwing.
		const invalid = index.search("[unclosed", { regex: true });
		expect(invalid.results).toEqual([]);
		expect(invalid.regexError).toBeTruthy();

		// Zero-width-only patterns never loop or flood empty matches.
		expect(index.search("^", { regex: true }).results).toEqual([]);
		expect(index.search("zzz*", { regex: true }).results).toEqual([]);
	});

	it("sorts sessions and per-session hit selection by newest or oldest", async () => {
		await session(
			"-proj-a-",
			"old.jsonl",
			header("old", "/proj/a") +
				message("u1", "user", "deploy step 1", 1000) +
				message("u2", "user", "deploy step 2", 2000) +
				message("u3", "user", "deploy step 3", 3000) +
				message("u4", "user", "deploy step 4", 4000),
		);
		await session("-proj-a-", "new.jsonl", header("new", "/proj/a") + message("u9", "user", "deploy latest", 9000));
		await index.refresh();

		const newest = index.search("deploy", { sort: "newest" });
		expect(newest.results.map(result => result.sessionId)).toEqual(["new", "old"]);
		expect(newest.results[1]?.hits.map(hit => hit.entryId)).toEqual(["u2", "u3", "u4"]);
		expect(newest.results[1]?.more).toBe(1);

		const oldest = index.search("deploy", { sort: "oldest" });
		expect(oldest.results.map(result => result.sessionId)).toEqual(["old", "new"]);
		expect(oldest.results[0]?.hits.map(hit => hit.entryId)).toEqual(["u1", "u2", "u3"]);
		expect(oldest.results[0]?.more).toBe(1);
	});

	it("builds per-path snippets for session picker enrichment", async () => {
		const fileA = await session(
			"-proj-a-",
			"a.jsonl",
			header("sa", "/proj/a") +
				message("u1", "user", "older token mention", 1000) +
				message("a1", "assistant", "newer token explanation", 2000),
		);
		const fileB = await session(
			"-proj-b-",
			"b.jsonl",
			header("sb", "/proj/b") + message("u1", "user", "unrelated chat", 1000),
		);
		await index.refresh();

		const snippets = index.snippetsForPaths("token", [fileA, fileB]);
		expect(snippets.get(fileA)).toBe(`newer ${MARK_OPEN}token${MARK_CLOSE} explanation`);
		expect(snippets.has(fileB)).toBe(false);
	});

	it("handles Unicode case-folding (Turkish İ), NUL bytes, surrogate pairs, non-global regex, and snippet caps", async () => {
		await session(
			"-proj-a-",
			"unicode.jsonl",
			header("su", "/proj/a") +
				message("u1", "user", "İstanbul deployment succeeded", 1000) +
				message("u2", "user", "exact  spaced  match and foobar", 2000) +
				message("u3", "user", "x".repeat(4000), 3000),
		);
		await index.refresh();

		// Turkish İ must match in case-sensitive FTS5 pre-filter and highlight without offset shift.
		const turkish = index.search("İstanbul", { caseSensitive: true });
		expect(turkish.results[0]?.hits.map(hit => hit.entryId)).toEqual(["u1"]);
		expect(buildSnippet("İstanbul deployment", ["deployment"], false)).toBe(
			`İstanbul ${MARK_OPEN}deployment${MARK_CLOSE}`,
		);

		// NUL bytes must never throw SQLite FTS5 syntax errors.
		expect(() => index.search("abc\0def")).not.toThrow();
		expect(() => index.snippetsForPaths("abc\0def", ["/proj/a/unicode.jsonl"])).not.toThrow();

		// Regex preserves meaningful leading/trailing spaces and enforces MAX_REGEX_LENGTH.
		const spaced = index.search(" spaced ", { regex: true });
		expect(spaced.results[0]?.hits.map(hit => hit.entryId)).toEqual(["u2"]);
		const tooLong = index.search("a".repeat(MAX_REGEX_LENGTH + 1), { regex: true });
		expect(tooLong.results).toEqual([]);
		expect(tooLong.regexError).toBeTruthy();

		// Broad regex snippets are bounded in length (never return an entire 4 KB body).
		const broad = index.search("x+", { regex: true });
		expect((broad.results[0]?.hits[0]?.snippet.length ?? 0) < 250).toBe(true);

		// Exported buildRegexSnippet handles non-global RegExp and astral emoji without splitting surrogates.
		expect(buildRegexSnippet("hello world hello", /hello/)).toBe(`${MARK_OPEN}hello${MARK_CLOSE} world hello`);
		const emojiSnippet = buildRegexSnippet("😀hello", /^|hello/gm);
		expect(emojiSnippet).not.toContain("\uFFFD");
		expect(emojiSnippet).toBe(`😀${MARK_OPEN}hello${MARK_CLOSE}`);

		// Overlapping terms advance by +1 instead of skipping adjacent non-overlapping matches.
		expect(buildSnippet("aaaaa", ["aaa", "aa"])).toBe(`${MARK_OPEN}aaa${MARK_CLOSE}${MARK_OPEN}aa${MARK_CLOSE}`);
	});

	it("decodes multi-byte UTF-8 CJK text crossing a 2 MiB read chunk boundary without corrupting bytes or offsets", async () => {
		// Build a ~2.1 MiB session file out of valid messages (< MAX_BODY_CHARS each)
		// so a 3-byte CJK character straddles the exact 2 MiB CHUNK_BYTES split.
		const parts: string[] = [header("s-utf8", "/proj/utf8")];
		let totalBytes = Buffer.byteLength(parts[0], "utf8");
		let i = 0;
		const pad = "汉".repeat(5_000); // 15,000 UTF-8 bytes (< MAX_BODY_CHARS)
		while (totalBytes < 2 * 1024 * 1024 - 8_000) {
			const line = message(`p${i++}`, "user", pad, 1000 + i);
			parts.push(line);
			totalBytes += Buffer.byteLength(line, "utf8");
		}
		// Place a boundary message spanning across byte 2 * 1024 * 1024.
		const boundaryLine = message(
			"u-boundary",
			"user",
			`${"汉".repeat(3_000)}边界标记ALPHA${"汉".repeat(1_000)}`,
			5000,
		);
		parts.push(boundaryLine);
		const file = await session("-proj-utf8-", "utf8.jsonl", parts.join(""));
		await index.refresh();

		const initial = index.search("边界标记ALPHA");
		expect(initial.results).toHaveLength(1);
		expect(initial.results[0]?.hits[0]?.entryId).toBe("u-boundary");
		expect(initial.results[0]?.hits[0]?.snippet).not.toContain("\uFFFD");

		// Incremental append must start from the exact raw byte offset of the last line.
		await touchLater();
		await appendFile(file, message("a1", "assistant", "后续追加BETA成功", 6000));
		await index.refresh();

		const appended = index.search("后续追加BETA成功");
		expect(appended.results).toHaveLength(1);
		expect(appended.results[0]?.hits.map(hit => hit.entryId)).toEqual(["a1"]);
	});

	it("returns unavailable cleanly after close() and allows idempotent close()", async () => {
		index.close();
		expect(() => index.close()).not.toThrow();
		expect(index.search("anything")).toEqual({ results: [], indexed: 0, indexing: null, unavailable: true });
		expect(await index.searchFresh("anything")).toEqual({
			results: [],
			indexed: 0,
			indexing: null,
			unavailable: true,
		});
		expect(index.snippetsForPaths("anything", ["/proj/a/x.jsonl"]).size).toBe(0);
		expect((await index.snippetsForPathsAsync("anything", ["/proj/a/x.jsonl"])).size).toBe(0);
	});

	it("executes chunked FTS5 indexing, searchFresh, 1-2 char budgeted queries, and snippetsForPathsAsync in the worker thread", async () => {
		// 320 messages (> 2 * FTS_BATCH_ROWS = 240) to exercise multi-batch chunked FTS5 commits.
		const lines: string[] = [header("s-chunked", "/proj/worker", "Worker Chunked Indexing")];
		for (let i = 1; i <= 320; i++) {
			lines.push(message(`m${i}`, i % 2 === 1 ? "user" : "assistant", `chunked worker message #${i} Go`, i * 1000));
		}
		const file = await session("-proj-worker-", "chunked.jsonl", lines.join(""));

		const fresh = await index.searchFresh("chunked worker");
		expect(fresh.indexed).toBe(1);
		expect(fresh.results).toHaveLength(1);
		expect(fresh.results[0]?.hits.map(h => h.entryId)).toEqual(["m318", "m319", "m320"]);

		// 1–2 character queries use the indexed `entry_meta` B-tree in both worker and sync paths.
		const shortWorker = await index.searchAsync("Go", { cwd: "/proj/worker" });
		expect(shortWorker.results).toHaveLength(1);
		expect(shortWorker.results[0]?.hits.map(h => h.entryId)).toEqual(["m318", "m319", "m320"]);

		const shortSnippets = await index.snippetsForPathsAsync("Go", [file]);
		expect(shortSnippets.get(file)).toContain(`${MARK_OPEN}Go${MARK_CLOSE}`);
	});

	it("rejects catastrophic-backtracking ReDoS regex patterns instantly while allowing safe grouped regexes", async () => {
		await session(
			"-proj-redos-",
			"redos.jsonl",
			header("s-redos", "/proj/redos") +
				message("u1", "user", `${"a".repeat(4_000)}!`, 1000) +
				message("u2", "user", "async fetchUser and foofoobar", 2000),
		);
		await index.refresh();

		for (const evil of ["(a+)+$", "([a-zA-Z]+)*$", "((a+))+$", "(a|aa)+$", "(.*a){12}$", "(a+)\\1+"]) {
			expect(validateSafeRegex(evil)).toBeTruthy();
			const started = performance.now();
			const res = await index.searchAsync(evil, { regex: true });
			expect(performance.now() - started).toBeLessThan(100);
			expect(res.results).toEqual([]);
			expect(res.regexError).toMatch(/catastrophic backtracking/);
		}

		// Safe grouped & quantified patterns continue to match accurately.
		expect(validateSafeRegex("(?:async|await)\\s+\\w+")).toBeNull();
		expect(validateSafeRegex("(foo|bar)+")).toBeNull();
		expect(validateSafeRegex("(a+)?b")).toBeNull();

		const safe = await index.searchAsync("(?:async|await)\\s+\\w+", { regex: true });
		expect(safe.regexError).toBeUndefined();
		expect(safe.results[0]?.hits.map(h => h.entryId)).toEqual(["u2"]);
	});

	it("completes concurrent refresh() and searchAsync() in the worker without terminating mid-refresh", async () => {
		for (let f = 0; f < 12; f++) {
			const lines: string[] = [header(`s-conc-${f}`, "/proj/conc", `Session ${f}`)];
			for (let m = 0; m < 40; m++) {
				lines.push(message(`m-${f}-${m}`, "user", `concurrent refresh token_${f}_${m}`, 1000 + f * 100 + m));
			}
			await session("-proj-conc-", `conc-${f}.jsonl`, lines.join(""));
		}

		// Kick off full refresh and issue searches concurrently while refresh is active in the worker.
		const refreshPromise = index.refresh();
		const [midSearch, midSnippets] = await Promise.all([
			index.searchAsync("concurrent refresh"),
			index.snippetsForPathsAsync("concurrent", [join(sessionsDir, "-proj-conc-", "conc-0.jsonl")]),
		]);
		await refreshPromise;

		expect(midSearch.unavailable).toBeUndefined();
		expect(midSearch.truncated).toBeUndefined();
		expect(midSnippets).toBeInstanceOf(Map);

		const after = await index.searchAsync("token_11_39");
		expect(after.indexed).toBe(12);
		expect(after.results).toHaveLength(1);
		expect(after.results[0]?.sessionId).toBe("s-conc-11");
	});
});
