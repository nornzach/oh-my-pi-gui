import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
	BotMemoryEngine,
	createNodeSqliteMemoryAdapter,
	extractComplexRunTakeaway,
	formatLiveMemoryContext,
} from "./memory-db";
import { formatToolPreview, runWithConcurrency, safeSlice } from "./message-utils";
import { parseBotConfigToolArgs } from "./team-tools";

function createEngine(softCapPerScope = 200) {
	const db = new DatabaseSync(":memory:");
	const engine = new BotMemoryEngine(createNodeSqliteMemoryAdapter(db), { softCapPerScope });
	return { db, engine };
}

describe("BotMemoryEngine (FTS5 + 4-tier memory)", () => {
	it("supports 4 scopes, BM25 search, pin boost, CJK fallback, and secret redaction", () => {
		const { db, engine } = createEngine();
		try {
			expect(engine.ftsAvailable).toBe(true);
			engine.add({
				scope: "user",
				scopeId: "global",
				content: "User prefers concise Chinese summaries",
				kind: "preference",
				pinned: true,
				author: "user",
			});
			engine.add({
				scope: "team",
				scopeId: "global",
				content: "Production deploys go through GitHub Actions tags only",
				kind: "procedure",
				pinned: true,
				author: "chief",
			});
			engine.add({
				scope: "bot",
				scopeId: "bot-1",
				content: "API token is sk-ant-api03-abcdef1234567890abcdef on staging",
				kind: "fact",
				author: "bot-1",
			});
			engine.add({
				scope: "bot",
				scopeId: "bot-1",
				content: "前端发布前必须跑 biome 检查和单元测试",
				kind: "procedure",
				author: "bot-1",
			});

			const scopes = [
				{ scope: "user" as const, scopeId: "global" },
				{ scope: "team" as const, scopeId: "global" },
				{ scope: "bot" as const, scopeId: "bot-1" },
			];

			const enHits = engine.search(scopes, "GitHub Actions deploy");
			expect(enHits[0]?.content).toContain("GitHub Actions");

			const cjkHits = engine.search(scopes, "单元测试");
			expect(cjkHits.some(item => item.content.includes("biome"))).toBe(true);

			const redactedHits = engine.search(scopes, "staging");
			expect(redactedHits[0]?.content).toContain("[REDACTED]");
			expect(redactedHits[0]?.content).not.toContain("sk-ant-api03");

			const pinned = engine.pinnedSummary(scopes, 3000);
			expect(pinned).toContain("Chinese summaries");
			expect(pinned).toContain("GitHub Actions");
		} finally {
			db.close();
		}
	});

	it("deduplicates entries, protects pinned items under soft cap, and supports live updatedSince", () => {
		const { db, engine } = createEngine(20);
		try {
			const pinned = engine.add(
				{ scope: "bot", scopeId: "bot-1", content: "NEVER delete production DB", pinned: true, author: "user" },
				1_000,
			);
			const dup = engine.add(
				{ scope: "bot", scopeId: "bot-1", content: "  never   delete production db ", author: "bot" },
				1_010,
			);
			expect(dup.deduplicated).toBe(true);
			expect(dup.item.id).toBe(pinned.item.id);
			expect(dup.item.pinned).toBe(true);

			for (let i = 0; i < 25; i++) {
				engine.add(
					{ scope: "bot", scopeId: "bot-1", content: `ephemeral observation #${i}`, author: "bot" },
					2_000 + i,
				);
			}
			const all = engine.list({ scope: "bot", scopeId: "bot-1", limit: 100 });
			expect(all.some(item => item.id === pinned.item.id)).toBe(true);
			expect(all.filter(item => !item.pinned).length).toBeLessThanOrEqual(20);

			const recent = engine.updatedSince([{ scope: "bot", scopeId: "bot-1" }], 2_020);
			expect(recent.length).toBe(4);

			const ctx = formatLiveMemoryContext([], recent);
			expect(ctx).toContain("<memory-context>");
			expect(ctx).toContain("ephemeral observation #24");

			expect(engine.deleteScope("bot", "bot-1")).toBeGreaterThan(0);
			expect(engine.list({ scope: "bot", scopeId: "bot-1" })).toEqual([]);
		} finally {
			db.close();
		}
	});

	it("extracts concise operational takeaways only for complex multi-step runs", () => {
		expect(extractComplexRunTakeaway("hi", "hello there friend how are you today?", ["read"])).toBeNull();
		const note = extractComplexRunTakeaway(
			"Fix build failure in packages/gui",
			"Fixed TypeScript strict error in rfb-filter.ts and verified all 65 tests pass.",
			["read", "edit", "bash"],
		);
		expect(note).toContain("Fix build failure");
		expect(note).toContain("rfb-filter.ts");
	});

	it("keeps FTS5 consistent across VACUUM, updates, deletes, and escapes LIKE wildcards", () => {
		const { db, engine } = createEngine();
		try {
			const first = engine.add({ scope: "bot", scopeId: "b1", content: "Alpha baseline rule", author: "user" }).item;
			const second = engine.add({
				scope: "bot",
				scopeId: "b1",
				content: "Progress hit 100% on sprint_4",
				author: "user",
			}).item;
			engine.add({
				scope: "bot",
				scopeId: "b1",
				content: "Progress hit 1000 on sprintX4",
				author: "user",
			});

			// Delete first row then VACUUM to ensure rowid alignment cannot corrupt FTS5 virtual table.
			expect(engine.remove(first.id)).toBe(true);
			db.exec("VACUUM");
			engine.update(second.id, { content: "Progress hit 100% on sprint_4 verified" });

			// Literal '%' and '_' queries bypass FTS5 and hit LIKE ESCAPE '\' — must NOT act as wildcards.
			const pctHits = engine.search([{ scope: "bot", scopeId: "b1" }], "%");
			expect(pctHits.map(item => item.id)).toEqual([second.id]);

			const underscoreHits = engine.search([{ scope: "bot", scopeId: "b1" }], "_");
			expect(underscoreHits.map(item => item.id)).toEqual([second.id]);

			// Deleting after VACUUM must succeed without SQLITE_CORRUPT_VTAB.
			expect(engine.remove(second.id)).toBe(true);
		} finally {
			db.close();
		}
	});

	it("redacts secrets before takeaway slicing, lists bot scope without scopeId, guards NaN limits, and blocks inherit->full-auto pinning (R8)", async () => {
		const { db, engine } = createEngine();
		try {
			// Secret straddling char 220 must be redacted BEFORE slicing.
			const padding = "x".repeat(208);
			const secret = "sk-proj-1234567890abcdef1234567890";
			const takeaway = extractComplexRunTakeaway("Deploy service", `${padding}${secret}`, ["read", "edit", "bash"]);
			expect(takeaway).not.toBeNull();
			expect(takeaway).not.toContain("sk-proj-1234");
			expect(takeaway).toContain("[REDACTED]");

			// list({ scope: "bot" }) without scopeId lists bot-scoped entries across bots, and NaN limit falls back safely.
			engine.add({ scope: "bot", scopeId: "bot-a", content: "Bot A rule", author: "user" });
			engine.add({ scope: "bot", scopeId: "bot-b", content: "Bot B rule", author: "user" });
			const allBotMems = engine.list({ scope: "bot", limit: Number.NaN });
			expect(allBotMems.map(m => m.scopeId).sort()).toEqual(["bot-a", "bot-b"]);

			// safeSlice never splits surrogate pairs; runWithConcurrency(NaN) still executes all items; >4KB PEM preview is redacted.
			const emoji = "a😀b";
			expect(safeSlice(emoji, 2)).toBe("a");
			expect(safeSlice(emoji, 3)).toBe("a😀");
			const seen: number[] = [];
			await runWithConcurrency([1, 2, 3], Number.NaN, async n => {
				seen.push(n);
			});
			expect(seen).toEqual([1, 2, 3]);
			const hugePem = `-----BEGIN RSA PRIVATE KEY-----\n${"A".repeat(5000)}\n-----END RSA PRIVATE KEY-----`;
			const preview = formatToolPreview(hugePem);
			expect(preview).toBe("[REDACTED_PRIVATE_KEY]");

			// parseBotConfigToolArgs requires approval when pinning inherit -> explicit full-auto even if workspace default is full-auto.
			const parsed = parseBotConfigToolArgs(
				{
					id: "b1",
					name: "Ops",
					avatar: "OP",
					instructions: "",
					model: "",
					engine: "omp",
					status: "ready",
					approvalMode: "inherit",
					createdAt: 1,
					updatedAt: 1,
				},
				{ approvalMode: "full-auto" },
				{ hostMode: "remote", hostBackend: "native", workspaceDefaultApprovalMode: "full-auto" },
			);
			expect(parsed.requiresApproval).toBe(true);
			expect(parsed.escalationReasons.some(r => /full-auto/i.test(r))).toBe(true);
		} finally {
			db.close();
		}
	});
});
