import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionInfo } from "../shared/ipc-types";
import { SessionIndex } from "./session-index";

const tempDirs: string[] = [];

async function makeIndex(): Promise<{ index: SessionIndex; dir: string }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-session-index-"));
	tempDirs.push(dir);
	return { index: new SessionIndex(dir, dir), dir };
}

/** Minimal on-disk session: title-slot line, then the header line (the layout SessionIndex parses). */
async function writeSession(dir: string, id: string, kind?: "chat"): Promise<string> {
	// #scanDir only collects <sessionsDir>/<projectDir>/*.jsonl.
	const projectDir = path.join(dir, "project-x");
	await fs.mkdir(projectDir, { recursive: true });
	const file = path.join(projectDir, `${id}.jsonl`);
	const slot = `${JSON.stringify({ updatedAt: new Date().toISOString() })}\n`;
	const header = {
		type: "session",
		version: 3,
		id,
		timestamp: new Date().toISOString(),
		cwd: dir,
		...(kind ? { kind } : {}),
	};
	const message = { type: "message", message: { role: "user", content: `hello ${id}` } };
	await fs.writeFile(file, `${slot}${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
	return file;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("SessionIndex session kind", () => {
	it("reads kind from the session header into SessionInfo, absent on legacy files", async () => {
		const { index, dir } = await makeIndex();
		await writeSession(dir, "chat-one", "chat");
		await writeSession(dir, "agent-one");

		const infos = await index.list("global");
		expect(infos.find(info => info.id === "chat-one")?.kind).toBe("chat");
		expect(infos.find(info => info.id === "agent-one")?.kind).toBeUndefined();
	});

	it("kindFor cold-reads a single file and degrades unreadable files to agent", async () => {
		const { index, dir } = await makeIndex();
		const chatFile = await writeSession(dir, "chat-two", "chat");
		const agentFile = await writeSession(dir, "agent-two");

		expect(await index.kindFor(chatFile)).toBe("chat");
		expect(await index.kindFor(agentFile)).toBe("agent");
		expect(await index.kindFor(path.join(dir, "missing.jsonl"))).toBe("agent");
	});
});

describe("SessionIndex cache scope", () => {
	function row(infos: SessionInfo[], id: string) {
		return infos.find(info => info.id === id);
	}

	it("re-reads only the session that was written to", async () => {
		const { index, dir } = await makeIndex();
		const growing = await writeSession(dir, "growing");
		await writeSession(dir, "quiet");

		const first = await index.list("global");
		const quietBefore = row(first, "quiet");
		expect(row(first, "growing")?.messageCount).toBe(1);

		await fs.appendFile(
			growing,
			`${JSON.stringify({ type: "message", message: { role: "user", content: "next turn" } })}\n`,
		);
		const second = await index.list("global");

		// The written file's row is a fresh parse…
		expect(row(second, "growing")?.messageCount).toBe(2);
		// …and the untouched one is the very same object, which is only true if it
		// was never re-stat'ed or re-parsed. One append used to invalidate every
		// entry whose key merely contained a path.
		expect(row(second, "quiet")).toBe(quietBefore);
	});
});

describe("SessionIndex empty sessions", () => {
	it("lists a session only once something was said in it", async () => {
		const { index, dir } = await makeIndex();
		await writeSession(dir, "kept");
		// What a tab leaves on disk when its session is deleted and it starts a
		// fresh one: a header and a thinking-level entry, no messages.
		const file = path.join(dir, "project-x", "fresh.jsonl");
		const header = { type: "session", version: 3, id: "fresh", timestamp: new Date().toISOString(), cwd: dir };
		await fs.writeFile(
			file,
			`${JSON.stringify({ type: "title", v: 1, title: "" })}\n${JSON.stringify(header)}\n${JSON.stringify({ type: "thinking_level_change", thinkingLevel: "off" })}\n`,
		);

		expect((await index.list("global")).map(info => info.id)).toEqual(["kept"]);

		await fs.appendFile(file, `${JSON.stringify({ type: "message", message: { role: "user", content: "hi" } })}\n`);
		expect((await index.list("global")).map(info => info.id).sort()).toEqual(["fresh", "kept"]);
	});
});

describe("SessionIndex headers and watching", () => {
	it("keeps the folder of a session whose header runs past 4KB of UTF-8", async () => {
		const { index, dir } = await makeIndex();
		const projectDir = path.join(dir, "project-x");
		await fs.mkdir(projectDir, { recursive: true });
		const file = path.join(projectDir, "imported.jsonl");
		// Imported sessions carry metadata like this; 2k CJK characters is 6KB of UTF-8.
		const header = { type: "session", version: 3, id: "imported", cwd: "/work/infron", note: "导入".repeat(1000) };
		const message = { type: "message", id: "u1", message: { role: "user", content: "hello" } };
		await fs.writeFile(
			file,
			`{"type":"title","v":1,"title":"Imported"}\n${JSON.stringify(header)}\n${JSON.stringify(message)}\n`,
		);

		const [info] = await index.list("global");
		expect(info?.cwd).toBe("/work/infron");
		expect(info?.id).toBe("imported");
	});

	it("notices new sessions when the sessions folder did not exist at start", async () => {
		// A fresh install has no sessions folder until the first agent writes one.
		const { dir: home } = await makeIndex();
		const dir = path.join(home, "sessions");
		const index = new SessionIndex(dir, home);
		let changes = 0;
		index.onChange = () => changes++;
		index.start();
		try {
			await new Promise(resolve => setTimeout(resolve, 300));
			await writeSession(dir, "first");
			await expect.poll(() => changes, { timeout: 4000 }).toBeGreaterThan(0);
			expect((await index.list("global")).map(info => info.id)).toEqual(["first"]);
		} finally {
			index.stop();
		}
	});

	it("nests subagent transcripts under the session file they were saved beside", async () => {
		const { index, dir } = await makeIndex();
		const parent = await writeSession(dir, "parent");
		const artifacts = parent.slice(0, -".jsonl".length);
		await fs.mkdir(path.join(artifacts, "agent"), { recursive: true });
		const child = path.join(artifacts, "agent.jsonl");
		const nested = path.join(artifacts, "agent", "helper.jsonl");
		const advisor = path.join(artifacts, "__advisor.jsonl");
		const write = async (file: string, id: string) => {
			const header = {
				type: "session",
				version: 3,
				id,
				timestamp: new Date().toISOString(),
				cwd: dir,
				parentSession: "not-the-file",
			};
			const message = { type: "message", message: { role: "user", content: `task ${id}` } };
			await fs.writeFile(
				file,
				`${JSON.stringify({ type: "title", title: "" })}\n${JSON.stringify(header)}\n${JSON.stringify(message)}\n`,
			);
		};
		await write(child, "agent");
		await write(nested, "helper");
		await write(advisor, "advisor");
		// A sibling fork records the parent by session id, not by living in the artifact directory.
		const fork = path.join(path.dirname(parent), "fork.jsonl");
		const forkHeader = {
			type: "session",
			version: 3,
			id: "fork",
			timestamp: new Date().toISOString(),
			cwd: dir,
			parentSession: "parent",
		};
		await fs.writeFile(
			fork,
			`${JSON.stringify({ type: "title", title: "Fork" })}\n${JSON.stringify(forkHeader)}\n${JSON.stringify({ type: "message", message: { role: "user", content: "forked" } })}\n`,
		);

		const listed = await index.list("global");
		const byId = (id: string) => listed.find(info => info.id === id);
		expect(listed.map(info => info.id).sort()).toEqual(["agent", "fork", "helper", "parent"]);
		expect(byId("agent")?.parentSessionPath).toBe(parent);
		expect(byId("helper")?.parentSessionPath).toBe(child);
		expect(byId("fork")?.parentSessionPath).toBe("parent");
		expect(byId("advisor")).toBeUndefined();
		// Lists tell transcripts from forks by this, wherever the transcript hangs.
		expect(
			listed
				.filter(info => info.subagent)
				.map(info => info.id)
				.sort(),
		).toEqual(["agent", "helper"]);

		// A new index is what a restart does: the link is read from disk, not from a live roster.
		const reloaded = new SessionIndex(dir, dir);
		const again = await reloaded.list("global");
		expect(again.find(info => info.id === "agent")?.parentSessionPath).toBe(parent);
		expect(again.find(info => info.id === "helper")?.parentSessionPath).toBe(child);
	});

	it("keeps a subagent under the session that ran it when a fork copied its transcript", async () => {
		const { index, dir } = await makeIndex();
		const parent = await writeSession(dir, "parent");
		const fork = await writeSession(dir, "fork");
		const transcript = (session: string) => path.join(session.slice(0, -".jsonl".length), "agent.jsonl");
		const header = { type: "session", version: 3, id: "agent", timestamp: new Date().toISOString(), cwd: dir };
		const body = `${JSON.stringify({ type: "title", title: "" })}\n${JSON.stringify(header)}\n${JSON.stringify({ type: "message", message: { role: "user", content: "task" } })}\n`;
		for (const session of [parent, fork]) await fs.mkdir(path.dirname(transcript(session)), { recursive: true });
		await fs.writeFile(transcript(parent), body);
		// The fork's copy is written later, as copying the artifact folder does.
		await fs.writeFile(transcript(fork), body);
		const hourAgo = new Date(Date.now() - 3_600_000);
		await fs.utimes(transcript(parent), hourAgo, hourAgo);

		const agents = (await index.list("global")).filter(info => info.id === "agent");
		expect(agents.map(info => info.parentSessionPath)).toEqual([parent]);
	});

	it("watches session files without holding a handle per artifact file", async () => {
		const { index, dir } = await makeIndex();
		const file = await writeSession(dir, "with-artifacts");
		const artifacts = file.replace(/\.jsonl$/, "");
		await fs.mkdir(artifacts, { recursive: true });
		await Promise.all(Array.from({ length: 40 }, (_, n) => fs.writeFile(path.join(artifacts, `out-${n}.md`), "x")));
		const watchHandles = () => process.getActiveResourcesInfo().filter(kind => kind === "FSEventWrap").length;
		const before = watchHandles();
		index.start();
		try {
			await expect.poll(() => watchHandles() - before, { timeout: 2000 }).toBeGreaterThan(0);
			await new Promise(resolve => setTimeout(resolve, 300));
			// Root, project folder and its one session file — not the 40 artifacts.
			expect(watchHandles() - before).toBeLessThan(10);
		} finally {
			index.stop();
		}
	});

	it("extracts last-used model from model_change and falls back to head when tail exceeds 32KB", async () => {
		const { index, dir } = await makeIndex();
		const sessionFile = path.join(dir, "project-a", "large-tail.jsonl");
		await fs.mkdir(path.dirname(sessionFile), { recursive: true });
		const header = {
			type: "session",
			version: 3,
			id: "large-tail",
			timestamp: new Date().toISOString(),
			cwd: dir,
		};
		const bigToolOutput = "x".repeat(40_000);
		const lines = [
			JSON.stringify({ type: "title", title: "Large Tail Session" }),
			JSON.stringify(header),
			JSON.stringify({ type: "model_change", model: "anthropic/claude-sonnet-4-6" }),
			JSON.stringify({ type: "message", message: { role: "user", content: "run build" } }),
			JSON.stringify({ type: "message", message: { role: "toolResult", content: bigToolOutput } }),
		];
		await fs.writeFile(sessionFile, `${lines.join("\n")}\n`);

		const listed = await index.list("global");
		const found = listed.find(info => info.id === "large-tail");
		expect(found?.model).toBe("anthropic/claude-sonnet-4-6");
	});
});

describe("SessionIndex conversation activity ordering (Issue #94)", () => {
	async function writeTimedSession(
		dir: string,
		id: string,
		entries: Record<string, unknown>[],
		mtime?: Date,
	): Promise<string> {
		const projectDir = path.join(dir, "project-x");
		await fs.mkdir(projectDir, { recursive: true });
		const file = path.join(projectDir, `${id}.jsonl`);
		const header = {
			type: "session",
			version: 3,
			id,
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: dir,
		};
		const lines = [
			JSON.stringify({ type: "title", v: 1, title: id }),
			JSON.stringify(header),
			...entries.map(entry => JSON.stringify(entry)),
		];
		await fs.writeFile(file, `${lines.join("\n")}\n`);
		if (mtime) {
			await fs.utimes(file, mtime, mtime);
		}
		return file;
	}

	it("does not reorder or flip status when session_activation and session_exit are appended", async () => {
		const { index, dir } = await makeIndex();
		const olderMsgTime = "2026-01-01T10:00:00.000Z";
		const newerMsgTime = "2026-01-01T12:00:00.000Z";

		const olderFile = await writeTimedSession(
			dir,
			"older-session",
			[
				{ type: "message", timestamp: "2026-01-01T09:59:00.000Z", message: { role: "user", content: "hi" } },
				{ type: "message", timestamp: olderMsgTime, message: { role: "assistant", content: "done" } },
			],
			new Date(olderMsgTime),
		);
		await writeTimedSession(
			dir,
			"newer-session",
			[
				{ type: "message", timestamp: "2026-01-01T11:59:00.000Z", message: { role: "user", content: "work" } },
				{ type: "message", timestamp: newerMsgTime, message: { role: "assistant", content: "all set" } },
			],
			new Date(newerMsgTime),
		);

		const before = await index.list("global");
		expect(before.map(info => info.id)).toEqual(["newer-session", "older-session"]);
		expect(before.find(info => info.id === "older-session")?.modified).toBe(olderMsgTime);
		expect(before.find(info => info.id === "older-session")?.status).toBe("complete");

		// Opening and closing the older session appends custom bookkeeping entries
		// with much newer timestamps and bumps file mtime.
		const reopenTime = "2026-01-02T08:00:00.000Z";
		const exitTime = "2026-01-02T08:05:00.000Z";
		await fs.appendFile(
			olderFile,
			`${JSON.stringify({ type: "custom", customType: "session_activation", timestamp: reopenTime, data: {} })}\n${JSON.stringify({ type: "custom", customType: "session_exit", timestamp: exitTime, data: {} })}\n`,
		);
		const bumpedMtime = new Date("2026-01-02T08:05:01.000Z");
		await fs.utimes(olderFile, bumpedMtime, bumpedMtime);

		const after = await index.list("global");
		expect(after.map(info => info.id)).toEqual(["newer-session", "older-session"]);
		const olderAfter = after.find(info => info.id === "older-session");
		expect(olderAfter?.modified).toBe(olderMsgTime);
		expect(olderAfter?.status).toBe("complete");
	});

	it("leaves a session where it was when the agent compacts it in the background", async () => {
		const { index, dir } = await makeIndex();
		const idleFile = await writeTimedSession(dir, "idle-session", [
			{ type: "message", timestamp: "2026-01-01T09:59:00.000Z", message: { role: "user", content: "hi" } },
			{ type: "message", timestamp: "2026-01-01T10:00:00.000Z", message: { role: "assistant", content: "done" } },
		]);
		await writeTimedSession(dir, "recent-session", [
			{ type: "message", timestamp: "2026-01-01T12:00:00.000Z", message: { role: "assistant", content: "recent" } },
		]);
		const before = (await index.list("global")).find(info => info.id === "idle-session");

		const marker = { customType: "idle-compaction-marker", content: "idle compact (shake) · 120K → 48K tokens" };
		await fs.appendFile(
			idleFile,
			`${JSON.stringify({ type: "custom_message", timestamp: "2026-01-02T08:00:00.000Z", ...marker, display: true })}\n`,
		);

		const after = await index.list("global");
		expect(after.map(info => info.id)).toEqual(["recent-session", "idle-session"]);
		expect(after.find(info => info.id === "idle-session")).toMatchObject({
			modified: before?.modified,
			status: before?.status,
		});
	});

	it("updates modified and moves a session to the top when a new message is appended", async () => {
		const { index, dir } = await makeIndex();
		const olderMsgTime = "2026-01-01T10:00:00.000Z";
		const newerMsgTime = "2026-01-01T12:00:00.000Z";

		const olderFile = await writeTimedSession(
			dir,
			"older-session",
			[{ type: "message", timestamp: olderMsgTime, message: { role: "assistant", content: "done" } }],
			new Date(olderMsgTime),
		);
		await writeTimedSession(
			dir,
			"newer-session",
			[{ type: "message", timestamp: newerMsgTime, message: { role: "assistant", content: "recent" } }],
			new Date(newerMsgTime),
		);

		expect((await index.list("global")).map(info => info.id)).toEqual(["newer-session", "older-session"]);

		const replyTime = "2026-01-02T09:00:00.000Z";
		await fs.appendFile(
			olderFile,
			`${JSON.stringify({ type: "message", timestamp: replyTime, message: { role: "user", content: "follow up" } })}\n`,
		);

		const after = await index.list("global");
		expect(after.map(info => info.id)).toEqual(["older-session", "newer-session"]);
		expect(after[0]?.modified).toBe(replyTime);
	});

	it("recovers the conversation timestamp and status past >32KB of trailing non-conversation entries", async () => {
		const { index, dir } = await makeIndex();
		const msgTime = "2026-01-01T10:00:00.000Z";
		// Each bookkeeping entry is ~1KB; 50 of them (~50KB) push the last message
		// well outside the initial 32KB tail window.
		const padding = "p".repeat(1000);
		const trailingCustom = Array.from({ length: 50 }, (_, i) => ({
			type: "custom",
			customType: i % 2 === 0 ? "session_activation" : "session_exit",
			timestamp: `2026-01-02T00:${String(i).padStart(2, "0")}:00.000Z`,
			data: { padding },
		}));

		const file = await writeTimedSession(
			dir,
			"padded-tail",
			[
				{ type: "message", timestamp: "2026-01-01T09:59:00.000Z", message: { role: "user", content: "hi" } },
				{ type: "message", timestamp: msgTime, message: { role: "assistant", content: "complete" } },
				{
					type: "custom_message",
					customType: "eval_state_context",
					timestamp: "2026-01-02T05:00:00.000Z",
					content: "ignored eval snapshot",
				},
				...trailingCustom,
			],
			new Date("2026-01-03T00:00:00.000Z"),
		);
		const statInfo = await fs.stat(file);
		expect(statInfo.size).toBeGreaterThan(32 * 1024);

		const [info] = await index.list("global");
		expect(info?.id).toBe("padded-tail");
		expect(info?.modified).toBe(msgTime);
		expect(info?.status).toBe("complete");
	});

	it("reads epoch ms from message.timestamp and breaks equal-modified ties by mtime for fork-copied transcripts", async () => {
		const { index, dir } = await makeIndex();
		const parent = await writeTimedSession(dir, "parent", [
			{ type: "message", timestamp: "2026-01-01T10:00:00.000Z", message: { role: "user", content: "p" } },
		]);
		const fork = await writeTimedSession(dir, "fork", [
			{ type: "message", timestamp: "2026-01-01T11:00:00.000Z", message: { role: "user", content: "f" } },
		]);
		const transcript = (session: string) => path.join(session.slice(0, -".jsonl".length), "agent.jsonl");
		const epochMs = Date.parse("2026-01-01T10:05:00.000Z");
		const header = { type: "session", version: 3, id: "agent", timestamp: "2026-01-01T10:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify({ type: "title", title: "" })}\n${JSON.stringify(header)}\n${JSON.stringify({ type: "message", message: { role: "user", content: "task", timestamp: epochMs } })}\n`;
		for (const session of [parent, fork]) await fs.mkdir(path.dirname(transcript(session)), { recursive: true });
		await fs.writeFile(transcript(parent), body);
		await fs.writeFile(transcript(fork), body);
		const hourAgo = new Date(Date.now() - 3_600_000);
		await fs.utimes(transcript(parent), hourAgo, hourAgo);

		const agents = (await index.list("global")).filter(info => info.id === "agent");
		expect(agents).toHaveLength(1);
		expect(agents[0]?.parentSessionPath).toBe(parent);
		expect(agents[0]?.modified).toBe("2026-01-01T10:05:00.000Z");
	});

	it("ignores hyphenated eval-state-context and header-only mtime updates when opening child/fork sessions (#94)", async () => {
		const { index, dir } = await makeIndex();
		const parentTime = "2026-01-01T09:00:00.000Z";
		const forkMsgTime = "2026-01-01T10:00:00.000Z";
		const emptyForkHeaderTime = "2026-01-01T10:30:00.000Z";
		const recentTime = "2026-01-02T12:00:00.000Z";

		const parentFile = await writeTimedSession(dir, "parent-session", [
			{ type: "message", timestamp: parentTime, message: { role: "user", content: "parent" } },
		]);
		const projectDir = path.dirname(parentFile);
		const forkFile = path.join(projectDir, "fork-session.jsonl");
		await fs.writeFile(
			forkFile,
			`${[
				JSON.stringify({ type: "title", title: "Fork with eval" }),
				JSON.stringify({
					type: "session",
					version: 3,
					id: "fork-session",
					timestamp: "2026-01-01T09:30:00.000Z",
					cwd: dir,
					parentSession: parentFile,
				}),
				JSON.stringify({
					type: "message",
					timestamp: forkMsgTime,
					message: { role: "assistant", content: "done" },
				}),
			].join("\n")}\n`,
		);
		const emptyForkFile = path.join(projectDir, "empty-fork.jsonl");
		await fs.writeFile(
			emptyForkFile,
			`${[
				JSON.stringify({ type: "title", title: "Untouched Fork" }),
				JSON.stringify({
					type: "session",
					version: 3,
					id: "empty-fork",
					timestamp: emptyForkHeaderTime,
					cwd: dir,
					parentSession: parentFile,
				}),
			].join("\n")}\n`,
		);
		await writeTimedSession(dir, "recent-session", [
			{ type: "message", timestamp: recentTime, message: { role: "user", content: "newer" } },
		]);

		// Simulate opening both child/fork sessions later: Core appends hyphenated
		// `eval-state-context` and `session_activation`, bumping file mtime to "now".
		const openTime = "2026-01-05T18:00:00.000Z";
		await fs.appendFile(
			forkFile,
			`${[
				JSON.stringify({ type: "custom", customType: "session_activation", timestamp: openTime }),
				JSON.stringify({
					type: "custom_message",
					customType: "eval-state-context",
					timestamp: openTime,
					content: "eval snapshot on open",
				}),
			].join("\n")}\n`,
		);
		await fs.appendFile(
			emptyForkFile,
			`${JSON.stringify({ type: "custom", customType: "session_activation", timestamp: openTime })}\n`,
		);
		const openDate = new Date(openTime);
		await fs.utimes(forkFile, openDate, openDate);
		await fs.utimes(emptyForkFile, openDate, openDate);

		const sessions = await index.list("global");
		expect(sessions[0]?.id).toBe("recent-session");
		expect(sessions.find(s => s.id === "fork-session")?.modified).toBe(forkMsgTime);
		expect(sessions.find(s => s.id === "fork-session")?.status).toBe("complete");
		expect(sessions.find(s => s.id === "empty-fork")?.modified).toBe(emptyForkHeaderTime);
	});

	it("preserves status across label/model_change/message-eval bookkeeping, backdates abort recovery, and keeps parent subagent ownership", async () => {
		const { index, dir } = await makeIndex();
		const oldMsgTime = "2026-01-01T10:00:00.000Z";
		const openNowTime = "2026-01-05T18:00:00.000Z";

		const parentFile = await writeTimedSession(dir, "completed-parent", [
			{ type: "message", timestamp: oldMsgTime, message: { role: "assistant", content: "finished" } },
			{ type: "label", timestamp: openNowTime, label: "branch-point" },
			{ type: "model_change", timestamp: openNowTime, model: "openai/gpt-5.4" },
			{
				type: "message",
				timestamp: openNowTime,
				message: { role: "custom", customType: "eval-state-context", content: "post-compaction snapshot" },
			},
		]);
		const interruptedFile = await writeTimedSession(dir, "interrupted-session", [
			{
				type: "message",
				timestamp: openNowTime,
				message: {
					role: "assistant",
					stopReason: "aborted",
					timestamp: Date.parse(oldMsgTime),
					content: [],
				},
			},
		]);
		const forkFile = path.join(path.dirname(parentFile), "newer-fork.jsonl");
		await fs.writeFile(
			forkFile,
			`${[
				JSON.stringify({ type: "title", title: "Newer fork" }),
				JSON.stringify({
					type: "session",
					version: 3,
					id: "newer-fork",
					timestamp: "2026-01-03T10:00:00.000Z",
					cwd: dir,
					parentSession: parentFile,
				}),
				JSON.stringify({
					type: "message",
					timestamp: "2026-01-03T10:05:00.000Z",
					message: { role: "user", content: "x" },
				}),
			].join("\n")}\n`,
		);
		const transcript = (session: string) => path.join(session.slice(0, -".jsonl".length), "agent.jsonl");
		const subBody = `${[
			JSON.stringify({ type: "title", title: "Subagent" }),
			JSON.stringify({ type: "session", version: 3, id: "shared-sub", timestamp: oldMsgTime, cwd: dir }),
			JSON.stringify({ type: "message", timestamp: oldMsgTime, message: { role: "assistant", content: "ok" } }),
		].join("\n")}\n`;
		for (const s of [parentFile, forkFile]) {
			await fs.mkdir(path.dirname(transcript(s)), { recursive: true });
			await fs.writeFile(transcript(s), subBody);
		}
		// Simulate opening parent/agent.jsonl later, making its mtime NEWER than fork/agent.jsonl.
		const newerDate = new Date("2026-01-06T00:00:00.000Z");
		await fs.utimes(transcript(parentFile), newerDate, newerDate);
		const olderDate = new Date("2026-01-03T10:05:00.000Z");
		await fs.utimes(transcript(forkFile), olderDate, olderDate);

		const list = await index.list("global");
		const completed = list.find(s => s.id === "completed-parent");
		expect(completed?.status).toBe("complete");
		expect(completed?.modified).toBe(oldMsgTime);

		const interrupted = list.find(s => s.path === interruptedFile);
		expect(interrupted?.status).toBe("aborted");
		expect(interrupted?.modified).toBe(oldMsgTime);

		const sub = list.find(s => s.id === "shared-sub");
		expect(sub?.parentSessionPath).toBe(parentFile);
	});

	it("recovers subagent handle, firstMessage past >32KB session_init, and title_change (#105)", async () => {
		const { index, dir } = await makeIndex();
		const parent = await writeSession(dir, "parent");
		const artifacts = parent.slice(0, -".jsonl".length);
		await fs.mkdir(artifacts, { recursive: true });

		// 1. Subagent whose session_init systemPrompt exceeds HEAD_BYTES (32KB),
		// with an empty title slot (e.g. cancelled before tiny-model title finished).
		const largePrompt = "x".repeat(48 * 1024);
		const parityFile = path.join(artifacts, "parity2.jsonl");
		await fs.writeFile(
			parityFile,
			`${[
				JSON.stringify({ type: "title", title: "" }),
				JSON.stringify({
					type: "session",
					version: 3,
					id: "sub-parity2",
					timestamp: "2026-12-07T00:00:00.000Z",
					cwd: dir,
				}),
				JSON.stringify({ type: "session_init", systemPrompt: largePrompt, task: "Re-run parity suite headless" }),
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-07T00:00:01.000Z",
					message: {
						role: "user",
						content: "Complete assignment thoroughly:\n\nRe-run the parity suite headless",
					},
				}),
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-07T00:00:02.000Z",
					message: { role: "assistant", stopReason: "aborted", content: [] },
				}),
			].join("\n")}\n`,
		);

		// 2. Cancelled before any user message was written — falls back to session_init.task.
		const abortedEarlyFile = path.join(artifacts, "early-cancel.jsonl");
		await fs.writeFile(
			abortedEarlyFile,
			`${[
				JSON.stringify({ type: "title", title: "" }),
				JSON.stringify({
					type: "session",
					version: 3,
					id: "sub-early",
					timestamp: "2026-12-07T00:01:00.000Z",
					cwd: dir,
				}),
				JSON.stringify({ type: "session_init", systemPrompt: "short", task: "Check migration script" }),
			].join("\n")}\n`,
		);

		// 3. Title written only via title_change entry when title slot remained empty.
		const titleChangeFile = path.join(artifacts, "renamed-worker.jsonl");
		await fs.writeFile(
			titleChangeFile,
			`${[
				JSON.stringify({ type: "title", title: "" }),
				JSON.stringify({
					type: "session",
					version: 3,
					id: "sub-titled",
					timestamp: "2026-12-07T00:02:00.000Z",
					cwd: dir,
				}),
				JSON.stringify({ type: "title_change", title: "Audit login flow", source: "auto" }),
			].join("\n")}\n`,
		);

		const list = await index.list("global");
		const parity = list.find(s => s.id === "sub-parity2");
		expect(parity?.subagent).toBe(true);
		expect(parity?.subagentHandle).toBe("parity2");
		expect(parity?.firstMessage).toContain("Re-run the parity suite headless");

		const early = list.find(s => s.id === "sub-early");
		expect(early?.subagentHandle).toBe("early-cancel");
		expect(early?.firstMessage).toBe("Check migration script");

		const titled = list.find(s => s.id === "sub-titled");
		expect(titled?.subagentHandle).toBe("renamed-worker");
		expect(titled?.title).toBe("Audit login flow");
	});
});

describe("SessionIndex content snippets", () => {
	it("extracts a clean highlighted snippet from matching JSONL entries including tool output", async () => {
		const { index, dir } = await makeIndex();
		const projectDir = path.join(dir, "project-x");
		await fs.mkdir(projectDir, { recursive: true });
		const file = path.join(projectDir, "tool-hit.jsonl");
		await fs.writeFile(
			file,
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "tool-hit",
					timestamp: "2026-12-07T00:00:00.000Z",
					cwd: dir,
				}),
				JSON.stringify({ type: "message", message: { role: "user", content: "Run the migration check" } }),
				JSON.stringify({
					type: "message",
					message: {
						role: "toolResult",
						content: [{ type: "text", text: "Error: migration ECONNREFUSED on port 5432" }],
					},
				}),
			].join("\n")}\n`,
		);

		const snippet = await index.extractContentSnippet(file, "econnrefused");
		expect(snippet).toBe("Error: migration \u0001ECONNREFUSED\u0002 on port 5432");
		expect(await index.extractContentSnippet(file, "nonexistent")).toBeUndefined();
	});

	it("extracts snippets from toolCall arguments and title_change entries", async () => {
		const { index, dir } = await makeIndex();
		const projectDir = path.join(dir, "project-x");
		await fs.mkdir(projectDir, { recursive: true });
		const file = path.join(projectDir, "tool-call.jsonl");
		await fs.writeFile(
			file,
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "tool-call",
					timestamp: "2026-12-07T00:00:00.000Z",
					cwd: dir,
				}),
				JSON.stringify({ type: "title_change", title: "Inspect webpack bundle" }),
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "toolCall", name: "bash", arguments: { command: "bun run check:protocol" } }],
					},
				}),
			].join("\n")}\n`,
		);

		expect(await index.extractContentSnippet(file, "protocol")).toBe("bash: bun run check:\u0001protocol\u0002");
		expect(await index.extractContentSnippet(file, "webpack")).toBe("Inspect \u0001webpack\u0002 bundle");
	});

	it("caps backward tail scanning on multi-MB single-line toolResult payloads and handles 80+ concurrent session files", async () => {
		const { index, dir } = await makeIndex();
		const projectDir = path.join(dir, "project-scale");
		await fs.mkdir(projectDir, { recursive: true });

		// 1) Session with a valid message followed by a 1.5 MiB single-line toolResult (> MAX_TAIL_LINE_PARSE_CHARS)
		//    and a 5 MiB single-line toolResult (> MAX_OLDER_TAIL_SCAN_BYTES).
		const moderateFile = path.join(projectDir, "oversized-line.jsonl");
		const expectedModTime = "2026-06-15T10:30:00.000Z";
		await fs.writeFile(
			moderateFile,
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "oversized-line",
					timestamp: "2026-06-01T00:00:00.000Z",
					cwd: dir,
				}),
				JSON.stringify({
					type: "message",
					timestamp: expectedModTime,
					message: { role: "user", content: "inspect large output" },
				}),
				JSON.stringify({
					type: "custom",
					customType: "big-blob",
					payload: "A".repeat(1_500_000),
				}),
			].join("\n")}\n`,
		);

		const ceilingFile = path.join(projectDir, "ceiling-blob.jsonl");
		const headerCreated = "2026-05-01T00:00:00.000Z";
		await fs.writeFile(
			ceilingFile,
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "ceiling-blob",
					timestamp: headerCreated,
					cwd: dir,
				}),
				JSON.stringify({
					type: "custom",
					customType: "huge-blob",
					payload: "B".repeat(5 * 1024 * 1024),
				}),
			].join("\n")}\n`,
		);

		// 2) 80 additional session files to exercise bounded FS_SCAN_CONCURRENCY pool.
		await Promise.all(
			Array.from({ length: 80 }, (_, idx) =>
				fs.writeFile(
					path.join(projectDir, `bulk-${idx}.jsonl`),
					`${[
						JSON.stringify({
							type: "session",
							version: 3,
							id: `bulk-${idx}`,
							timestamp: "2026-06-10T00:00:00.000Z",
							cwd: dir,
						}),
						JSON.stringify({
							type: "message",
							timestamp: `2026-06-10T00:01:${String(idx % 60).padStart(2, "0")}.000Z`,
							message: { role: "user", content: `Prompt ${idx}` },
						}),
					].join("\n")}\n`,
				),
			),
		);

		const listed = await index.list("global");
		expect(listed.length).toBe(82);

		const moderate = listed.find(s => s.id === "oversized-line");
		expect(moderate?.modified).toBe(expectedModTime);

		// Ceiling file stops at MAX_OLDER_TAIL_SCAN_BYTES (4 MiB) without reading 5+ MiB into RAM and falls back to header timestamp.
		const ceiling = listed.find(s => s.id === "ceiling-blob");
		expect(ceiling?.modified).toBe(headerCreated);
	});

	it("incrementally refreshes only dirty watched sessions and subagent transcripts without re-parsing untouched files", async () => {
		const { index, dir } = await makeIndex();
		const active = await writeSession(dir, "active-stream");
		await writeSession(dir, "untouched-session");

		let changeCount = 0;
		index.onChange = () => changeCount++;
		index.start();
		try {
			// Initial full scan populates known entries + parsed cache.
			const initial = await index.list("global");
			const untouchedBefore = initial.find(s => s.id === "untouched-session");
			expect(untouchedBefore).toBeDefined();
			expect(initial.find(s => s.id === "active-stream")?.messageCount).toBe(1);

			await new Promise(resolve => setTimeout(resolve, 150));

			// Append to the active session and spawn a subagent transcript beside it.
			await fs.appendFile(
				active,
				`${JSON.stringify({ type: "message", message: { role: "assistant", content: "streaming reply" } })}\n`,
			);
			const subDir = active.slice(0, -".jsonl".length);
			await fs.mkdir(subDir, { recursive: true });
			const subFile = path.join(subDir, "worker-1.jsonl");
			await fs.writeFile(
				subFile,
				`${[
					JSON.stringify({ type: "title", title: "" }),
					JSON.stringify({
						type: "session",
						version: 3,
						id: "worker-1",
						timestamp: new Date().toISOString(),
						cwd: dir,
					}),
					JSON.stringify({ type: "message", message: { role: "user", content: "subtask" } }),
				].join("\n")}\n`,
			);

			await expect.poll(() => changeCount, { timeout: 4000 }).toBeGreaterThan(0);

			const updated = await index.list("global");
			expect(updated.find(s => s.id === "active-stream")?.messageCount).toBe(2);
			expect(updated.find(s => s.id === "worker-1")?.parentSessionPath).toBe(active);
			// Untouched session keeps the exact same cached SessionInfo object reference.
			expect(updated.find(s => s.id === "untouched-session")).toBe(untouchedBefore);

			// Deleting a session immediately removes it from incremental listings.
			await index.deleteSession(active);
			const afterDelete = await index.list("global");
			expect(afterDelete.find(s => s.id === "active-stream")).toBeUndefined();
			expect(afterDelete.find(s => s.id === "untouched-session")).toBe(untouchedBefore);
		} finally {
			index.stop();
		}
	});

	it("notifies on newly created project directories and prunes ghost subagents when an artifact dir is removed", async () => {
		const { index, dir } = await makeIndex();
		const parent = await writeSession(dir, "parent-with-artifacts");
		const subDir = parent.slice(0, -".jsonl".length);
		await fs.mkdir(subDir, { recursive: true });
		await fs.writeFile(
			path.join(subDir, "ghost-worker.jsonl"),
			`${[
				JSON.stringify({ type: "title", title: "" }),
				JSON.stringify({
					type: "session",
					version: 3,
					id: "ghost-worker",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}),
				JSON.stringify({ type: "message", message: { role: "user", content: "subtask" } }),
			].join("\n")}\n`,
		);

		let changeCount = 0;
		index.onChange = () => changeCount++;
		index.start();
		try {
			const before = await index.list("global");
			expect(before.some(s => s.id === "ghost-worker")).toBe(true);

			await new Promise(resolve => setTimeout(resolve, 150));
			const changesBeforeRm = changeCount;

			// Delete only the artifact directory while keeping the parent `.jsonl` untouched.
			await fs.rm(subDir, { recursive: true, force: true });
			await expect.poll(() => changeCount, { timeout: 4000 }).toBeGreaterThan(changesBeforeRm);

			const afterRm = await index.list("global");
			expect(afterRm.some(s => s.id === "ghost-worker")).toBe(false);
			expect(afterRm.some(s => s.id === "parent-with-artifacts")).toBe(true);

			// Create a brand new project directory and move/create a session inside it.
			const changesBeforeNewProj = changeCount;
			const newProjDir = path.join(dir, "project-brand-new");
			await fs.mkdir(newProjDir, { recursive: true });
			await expect.poll(() => changeCount, { timeout: 4000 }).toBeGreaterThan(changesBeforeNewProj);

			await fs.writeFile(
				path.join(newProjDir, "new-proj-session.jsonl"),
				`${[
					JSON.stringify({ type: "title", title: "New Project" }),
					JSON.stringify({
						type: "session",
						version: 3,
						id: "new-proj-session",
						timestamp: new Date().toISOString(),
						cwd: dir,
					}),
					JSON.stringify({ type: "message", message: { role: "user", content: "hello new project" } }),
				].join("\n")}\n`,
			);
			await expect
				.poll(async () => (await index.list("global")).some(s => s.id === "new-proj-session"), { timeout: 4000 })
				.toBe(true);
		} finally {
			index.stop();
		}
	});

	it("serializes concurrent list() calls so waiters never observe cleared dirty sets with stale data", async () => {
		const { index, dir } = await makeIndex();
		const target = await writeSession(dir, "concurrent-target");
		for (let i = 0; i < 12; i++) {
			await writeSession(dir, `peer-${i}`);
		}

		let changes = 0;
		index.onChange = () => changes++;
		index.start();
		try {
			const initial = await index.list("global");
			expect(initial.find(s => s.id === "concurrent-target")?.messageCount).toBe(1);

			await new Promise(resolve => setTimeout(resolve, 150));
			const beforeChange = changes;
			await fs.appendFile(
				target,
				`${JSON.stringify({ type: "message", message: { role: "assistant", content: "fresh reply" } })}\n`,
			);
			await expect.poll(() => changes, { timeout: 4000 }).toBeGreaterThan(beforeChange);

			// Issue multiple concurrent list() calls while dirty paths are pending; every caller
			// must wait for the in-flight refresh and observe the updated messageCount (2).
			const [a, b, c] = await Promise.all([index.list("global"), index.list("global"), index.list("global")]);
			expect(a.find(s => s.id === "concurrent-target")?.messageCount).toBe(2);
			expect(b.find(s => s.id === "concurrent-target")?.messageCount).toBe(2);
			expect(c.find(s => s.id === "concurrent-target")?.messageCount).toBe(2);
		} finally {
			index.stop();
		}
	});

	it("refreshes modified subagents of dirty parents when running with chokidar depth: 1 fallback", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-session-index-chokidar-"));
		tempDirs.push(dir);
		const index = new SessionIndex(dir, dir, { preferNativeWatcher: false });
		const parent = await writeSession(dir, "chokidar-parent");
		const subDir = parent.slice(0, -".jsonl".length);
		await fs.mkdir(subDir, { recursive: true });
		const subFile = path.join(subDir, "worker-sub.jsonl");
		await fs.writeFile(
			subFile,
			`${[
				JSON.stringify({ type: "title", title: "" }),
				JSON.stringify({
					type: "session",
					version: 3,
					id: "worker-sub",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}),
				JSON.stringify({ type: "message", message: { role: "user", content: "step 1" } }),
			].join("\n")}\n`,
		);

		let changes = 0;
		index.onChange = () => changes++;
		index.start();
		try {
			const initial = await index.list("global");
			expect(initial.find(s => s.id === "worker-sub")?.messageCount).toBe(1);

			await new Promise(resolve => setTimeout(resolve, 250));
			const before = changes;
			// Modify subagent (unwatched by depth: 1 chokidar) AND parent session.
			await fs.appendFile(
				subFile,
				`${JSON.stringify({ type: "message", message: { role: "assistant", content: "step 2 done" } })}\n`,
			);
			await fs.appendFile(
				parent,
				`${JSON.stringify({ type: "message", message: { role: "assistant", content: "parent update" } })}\n`,
			);
			await expect.poll(() => changes, { timeout: 4000 }).toBeGreaterThan(before);

			const updated = await index.list("global");
			expect(updated.find(s => s.id === "chokidar-parent")?.messageCount).toBe(2);
			expect(updated.find(s => s.id === "worker-sub")?.messageCount).toBe(2);
		} finally {
			index.stop();
		}
	});

	it("scans older tail chunks with raw Buffer carry so multi-byte UTF-8 straddling chunk boundaries never corrupts", async () => {
		const { index, dir } = await makeIndex();
		const projectDir = path.join(dir, "project-utf8");
		await fs.mkdir(projectDir, { recursive: true });
		const file = path.join(projectDir, "utf8-boundary.jsonl");
		const expectedModTime = "2026-07-01T12:34:56.000Z";

		const headerLine = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "utf8-boundary",
			timestamp: "2026-07-01T00:00:00.000Z",
			cwd: dir,
		})}\n`;
		const messageLine = `${JSON.stringify({
			type: "message",
			timestamp: expectedModTime,
			message: { role: "assistant", content: `${"中文🚀".repeat(80)} done` },
		})}\n`;
		const msgBuf = Buffer.from(messageLine, "utf-8");
		// Pick an offset strictly on a UTF-8 continuation byte (0b10xxxxxx) inside messageLine.
		let splitByte = -1;
		for (let i = 0; i < msgBuf.length; i++) {
			if ((msgBuf[i]! & 0xc0) === 0x80) {
				splitByte = i;
				break;
			}
		}
		expect(splitByte).toBeGreaterThan(0);

		// Pad trailing bookkeeping entries so `size - 32768` (`TAIL_BYTES`) lands directly on `splitByte`.
		const bytesAfterSplitInMsg = msgBuf.length - splitByte;
		const trailingTargetBytes = 32 * 1024 - bytesAfterSplitInMsg;
		const fillerLines: string[] = [];
		let fillerBytes = 0;
		const unitLine = `${JSON.stringify({
			type: "custom",
			customType: "session_activation",
			timestamp: "2026-07-02T00:00:00.000Z",
			data: { p: "x".repeat(900) },
		})}\n`;
		const unitBytes = Buffer.byteLength(unitLine, "utf-8");
		while (fillerBytes + unitBytes + 200 < trailingTargetBytes) {
			fillerLines.push(unitLine);
			fillerBytes += unitBytes;
		}
		const baseFinal = `${JSON.stringify({
			type: "custom",
			customType: "session_exit",
			timestamp: "2026-07-02T01:00:00.000Z",
			data: { p: "" },
		})}\n`;
		const padLen = trailingTargetBytes - fillerBytes - Buffer.byteLength(baseFinal, "utf-8");
		expect(padLen).toBeGreaterThanOrEqual(0);
		fillerLines.push(
			`${JSON.stringify({
				type: "custom",
				customType: "session_exit",
				timestamp: "2026-07-02T01:00:00.000Z",
				data: { p: "y".repeat(padLen) },
			})}\n`,
		);

		const fullContent = headerLine + messageLine + fillerLines.join("");
		const totalBytes = Buffer.byteLength(fullContent, "utf-8");
		const headerBytes = Buffer.byteLength(headerLine, "utf-8");
		// Verify `totalBytes - 32768` lands exactly on the continuation byte inside `messageLine`.
		expect(totalBytes - 32 * 1024).toBe(headerBytes + splitByte);

		await fs.writeFile(file, fullContent, "utf-8");
		const [info] = await index.list("global");
		expect(info?.id).toBe("utf8-boundary");
		expect(info?.modified).toBe(expectedModTime);
		expect(info?.status).toBe("complete");
	});
});
