import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { sanitizePortableMcpJson } from "./agent-seed";
import { buildLocalMigrationBundle, packWorkspaceDirTarGzBase64 } from "./migration-export";
import { LocalBotStore } from "./store";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("Local Bot Migration Export", () => {
	it("packs workspace files while skipping node_modules, .git, .ssh, .env, *.pem, and symlinks", async () => {
		const wsDir = await makeTempDir("omp-mig-ws-");
		await fs.mkdir(path.join(wsDir, "src"), { recursive: true });
		await fs.mkdir(path.join(wsDir, "node_modules/pkg"), { recursive: true });
		await fs.mkdir(path.join(wsDir, ".git/objects"), { recursive: true });
		await fs.mkdir(path.join(wsDir, ".ssh"), { recursive: true });
		await fs.writeFile(path.join(wsDir, "src/v1..v2.ts"), "export const ok = true;\n");
		await fs.writeFile(path.join(wsDir, "node_modules/pkg/index.js"), "ignored");
		await fs.writeFile(path.join(wsDir, ".git/HEAD"), "ref: refs/heads/main\n");
		await fs.writeFile(path.join(wsDir, ".ssh/id_ed25519"), "PRIVATE KEY");
		await fs.writeFile(path.join(wsDir, ".env.local"), "API_KEY=secret");
		await fs.writeFile(path.join(wsDir, "cert.pem"), "SECRET CERT");
		await fs.writeFile(path.join(wsDir, ".DS_Store"), "mac");
		await fs.symlink(path.join(wsDir, "src/v1..v2.ts"), path.join(wsDir, "link.ts"));

		const packed = await packWorkspaceDirTarGzBase64(wsDir);
		expect(packed.fileCount).toBe(1);
		expect(packed.base64).toBeTruthy();

		const tarText = gunzipSync(Buffer.from(packed.base64!, "base64")).toString("utf8");
		expect(tarText).toContain("src/v1..v2.ts");
		expect(tarText).not.toContain("node_modules");
		expect(tarText).not.toContain(".git/HEAD");
		expect(tarText).not.toContain(".ssh");
		expect(tarText).not.toContain(".env.local");
		expect(tarText).not.toContain("cert.pem");
		expect(tarText).not.toContain(".DS_Store");
		expect(tarText).not.toContain("link.ts");
	});

	it("skips external custom workDir outside managedWorkRoot with warning and strips literal MCP secrets", async () => {
		const tmpDir = await makeTempDir("omp-mig-store-");
		const externalRepo = await makeTempDir("omp-mig-external-");
		await fs.writeFile(path.join(externalRepo, "secret.txt"), "do not upload");

		const store = new LocalBotStore(path.join(tmpDir, "local-bots.db"));
		cleanups.push(() => store.close());

		const wsRoot = path.join(tmpDir, "workspaces");
		const chief = store.ensureChiefBot(wsRoot);
		const helper = store.createBot({
			name: "Data Analyst",
			role: "SQL & Charts",
			instructions: "Analyze data cleanly.",
			model: "anthropic/claude-sonnet-4",
		});
		const extBot = store.createBot({
			name: "Repo Bot",
			workDir: externalRepo,
		});
		const group = store.createGroup({
			name: "Analytics Squad",
			memberIds: [chief.id, helper.id],
			adminBotId: chief.id,
			mode: "admin",
		});
		store.createRoutine(
			{
				botId: helper.id,
				name: "Weekly Report",
				prompt: "Summarize KPIs.",
				schedule: { kind: "interval", everyMs: 24 * 60 * 60_000, anchor: Date.now() },
				enabled: true,
			},
			Date.now() + 60_000,
		);
		store.addMemoryItem({
			scope: "bot",
			scopeId: helper.id,
			kind: "fact",
			content: "Primary warehouse is ClickHouse.",
			pinned: true,
			author: "user",
		});
		store.addMessage(helper.id, "user", "Show revenue trends");

		await fs.mkdir(path.join(wsRoot, helper.id), { recursive: true });
		await fs.writeFile(path.join(wsRoot, helper.id, "query.sql"), "SELECT 1;\n");

		const bundle = await buildLocalMigrationBundle(store, bot => bot.workDir || path.join(wsRoot, bot.id), {
			includeWorkspaces: true,
			includeAgentSeed: false,
			includeMessages: true,
			managedWorkRoot: wsRoot,
		});

		expect(bundle.version).toBe(1);
		expect(bundle.bots).toHaveLength(3);
		expect(bundle.groups).toHaveLength(1);
		expect(bundle.groups[0]?.sourceGroupId).toBe(group.id);
		expect(bundle.routines).toHaveLength(1);
		expect(bundle.memories).toHaveLength(1);
		expect(bundle.messages?.some(m => m.sourceBotId === helper.id && m.content === "Show revenue trends")).toBe(true);
		expect(bundle.workspaceArchives?.[helper.id]).toBeTruthy();
		expect(bundle.workspaceArchives?.[extBot.id]).toBeUndefined();
		expect(bundle.warnings?.some(w => w.includes("Repo Bot") && w.includes("external"))).toBe(true);

		// Verify sanitizePortableMcpJson strips literal secrets while keeping ${ENV_VAR} references.
		const sanitized = sanitizePortableMcpJson(
			JSON.stringify({
				mcpServers: {
					api: {
						url: "https://mcp.example.com",
						headers: {
							Authorization: "Bearer sk-live-secret-1234",
							"X-Api-Key": `\${MY_API_KEY}`,
						},
						oauth: { clientId: "pub", clientSecret: "literal-oauth-secret" },
					},
				},
			}),
		);
		expect(sanitized).toBeTruthy();
		const parsed = JSON.parse(sanitized!) as {
			mcpServers: { api: { headers?: Record<string, string>; oauth?: Record<string, string> } };
		};
		expect(parsed.mcpServers.api.headers?.Authorization).toBeUndefined();
		expect(parsed.mcpServers.api.headers?.["X-Api-Key"]).toBe(`\${MY_API_KEY}`);
		expect(parsed.mcpServers.api.oauth?.clientSecret).toBeUndefined();
	});

	it("filters excluded entries before maxFiles and reports accurate skippedCount on truncation", async () => {
		const exactDir = await makeTempDir("omp-mig-exact-");
		await fs.writeFile(path.join(exactDir, "a.txt"), "a");
		await fs.writeFile(path.join(exactDir, "b.txt"), "b");
		await fs.writeFile(path.join(exactDir, "c.txt"), "c");
		await fs.mkdir(path.join(exactDir, "node_modules/pkg"), { recursive: true });
		await fs.writeFile(path.join(exactDir, "node_modules/pkg/z.js"), "ignored");
		await fs.mkdir(path.join(exactDir, ".git"), { recursive: true });
		await fs.writeFile(path.join(exactDir, ".git/HEAD"), "ref");
		await fs.writeFile(path.join(exactDir, ".DS_Store"), "mac");
		await fs.writeFile(path.join(exactDir, ".env"), "SECRET=1");

		// Exactly 3 eligible files with maxFiles=3 + excluded dirs/files must NOT report truncated.
		const exactPacked = await packWorkspaceDirTarGzBase64(exactDir, { maxFiles: 3 });
		expect(exactPacked.fileCount).toBe(3);
		expect(exactPacked.skippedCount).toBe(0);
		expect(exactPacked.truncated).toBe(false);

		// Adding 2 more eligible files exceeds maxFiles=3 and must report skippedCount=2 (never 0).
		await fs.writeFile(path.join(exactDir, "d.txt"), "d");
		await fs.writeFile(path.join(exactDir, "e.txt"), "e");
		const truncPacked = await packWorkspaceDirTarGzBase64(exactDir, { maxFiles: 3 });
		expect(truncPacked.fileCount).toBe(3);
		expect(truncPacked.skippedCount).toBe(2);
		expect(truncPacked.truncated).toBe(true);
	});

	it("blocks symlink workspace escaping managedWorkRoot and handles non-finite maxMessagesPerBot", async () => {
		const tmpDir = await makeTempDir("omp-mig-symlink-");
		const outsideDir = await makeTempDir("omp-mig-outside-");
		await fs.writeFile(path.join(outsideDir, "private.txt"), "external secret");

		const wsRoot = path.join(tmpDir, "workspaces");
		await fs.mkdir(wsRoot, { recursive: true });
		const store = new LocalBotStore(path.join(tmpDir, "local-bots.db"));
		cleanups.push(() => store.close());

		const escapedBot = store.createBot({ name: "Symlink Bot" });
		await fs.symlink(outsideDir, path.join(wsRoot, escapedBot.id));
		store.addMessage(escapedBot.id, "user", "Hello world");

		const bundle = await buildLocalMigrationBundle(store, bot => path.join(wsRoot, bot.id), {
			includeWorkspaces: true,
			includeAgentSeed: false,
			includeMessages: true,
			maxMessagesPerBot: Number.NaN,
			managedWorkRoot: wsRoot,
		});

		expect(bundle.workspaceArchives?.[escapedBot.id]).toBeUndefined();
		expect(bundle.warnings?.some(w => w.includes("Symlink Bot") && w.includes("external"))).toBe(true);
		expect(bundle.messages?.some(m => m.content === "Hello world")).toBe(true);
	});

	it("packs root scripts breadth-first before large subdirectories/attachments and populates sourceRoutineId", async () => {
		const wsDir = await makeTempDir("omp-mig-bfs-");
		await fs.mkdir(path.join(wsDir, "attachments"), { recursive: true });
		await fs.mkdir(path.join(wsDir, "aaa-data"), { recursive: true });
		for (let i = 0; i < 6; i += 1) {
			await fs.writeFile(path.join(wsDir, "attachments", `upload-${i}.txt`), `upload ${i}`);
			await fs.writeFile(path.join(wsDir, "aaa-data", `row-${i}.txt`), `row ${i}`);
		}
		// Root file sorting AFTER both `aaa-data` and `attachments` lexicographically must STILL be packed first!
		await fs.writeFile(path.join(wsDir, "zeta_script.py"), "print('hi')\n");

		const packed = await packWorkspaceDirTarGzBase64(wsDir, { maxFiles: 3 });
		expect(packed.fileCount).toBe(3);
		expect(packed.truncated).toBe(true);
		const tarText = gunzipSync(Buffer.from(packed.base64!, "base64")).toString("utf8");
		expect(tarText).toContain("zeta_script.py");
		expect(tarText).toContain("aaa-data/");
		expect(tarText).not.toContain("attachments/");

		// Verify exported routine carries sourceRoutineId for local pause-after-sync.
		const tmpDir = await makeTempDir("omp-mig-routine-id-");
		const store = new LocalBotStore(path.join(tmpDir, "local-bots.db"));
		cleanups.push(() => store.close());
		const chief = store.ensureChiefBot(path.join(tmpDir, "workspaces"));
		const routine = store.createRoutine(
			{
				botId: chief.id,
				name: "Morning Digest",
				prompt: "Summarize updates",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
				enabled: true,
			},
			Date.now() + 60_000,
		);
		const bundle = await buildLocalMigrationBundle(store, () => wsDir, {
			includeWorkspaces: false,
			includeAgentSeed: false,
		});
		expect(bundle.routines[0]?.sourceRoutineId).toBe(routine.id);
	});

	it("exports trustZone, quietHours, autonomyTrack, routine metadata, excludes archived mission groups, and packs >100B UTF-8 filenames via PAX safe-tar (P1-29, P1-30)", async () => {
		const tmpDir = await makeTempDir("omp-mig-p1-29-");
		const wsRoot = path.join(tmpDir, "workspaces");
		const store = new LocalBotStore(path.join(tmpDir, "local-bots.db"));
		cleanups.push(() => store.close());

		const chief = store.ensureChiefBot(wsRoot);
		const research = store.createBot({
			name: "Researcher",
			trustZone: "quarantined",
			autonomyTrack: "executive",
			quietHours: { enabled: true, startHour: 22, endHour: 8, timezone: "Asia/Shanghai" },
		});

		const activeGroup = store.createGroup({
			name: "Ops Standup",
			memberIds: [chief.id, research.id],
			adminBotId: chief.id,
			mode: "admin",
			kind: "persistent",
		});
		const archivedMission = store.createGroup({
			name: "Finished Mission",
			memberIds: [chief.id, research.id],
			adminBotId: chief.id,
			mode: "admin",
			kind: "mission",
			archived: true,
		});
		expect(archivedMission.archived).toBe(true);

		store.createRoutine(
			{
				botId: research.id,
				ownerBotId: chief.id,
				targetGroupId: activeGroup.id,
				name: "Standup Check",
				prompt: "Post standup summary",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
				enabled: true,
				precheckArgv: ["git", "status", "--porcelain"],
				track: "proactive_exec",
			},
			Date.now() + 60_000,
		);

		// Create a workspace file with a >100-byte multi-byte UTF-8 filename (previously silently dropped by custom ustar).
		const researchWs = path.join(wsRoot, research.id);
		const longChineseName = `深度调研报告_${"人工智能底座兼容性与稳定性测试方案".repeat(4)}.md`;
		expect(Buffer.byteLength(longChineseName, "utf8")).toBeGreaterThan(100);
		await fs.mkdir(researchWs, { recursive: true });
		await fs.writeFile(path.join(researchWs, longChineseName), "# 报告内容\n", "utf8");

		const bundle = await buildLocalMigrationBundle(store, bot => bot.workDir || path.join(wsRoot, bot.id), {
			includeWorkspaces: true,
			includeAgentSeed: false,
			managedWorkRoot: wsRoot,
		});

		const exportedResearch = bundle.bots.find(b => b.sourceBotId === research.id);
		expect(exportedResearch?.trustZone).toBe("quarantined");
		expect(exportedResearch?.autonomyTrack).toBe("executive");
		expect(exportedResearch?.quietHours).toEqual({
			enabled: true,
			startHour: 22,
			endHour: 8,
			timezone: "Asia/Shanghai",
		});

		// Archived mission group MUST be excluded; persistent group preserves kind & ownerBotId.
		expect(bundle.groups.map(g => g.sourceGroupId)).toEqual([activeGroup.id]);
		expect(bundle.groups[0]?.kind).toBe("persistent");
		expect(bundle.groups[0]?.ownerSourceBotId).toBe(chief.id);
		expect(bundle.groups[0]?.ownerBotId).toBe(chief.id);

		const exportedRoutine = bundle.routines.find(r => r.name === "Standup Check");
		expect(exportedRoutine?.precheckArgv).toEqual(["git", "status", "--porcelain"]);
		expect(exportedRoutine?.track).toBe("proactive_exec");
		expect(exportedRoutine?.ownerBotId).toBe(chief.id);
		expect(exportedRoutine?.targetGroupId).toBe(activeGroup.id);

		// Verify PAX safe-tar preserved the >100B UTF-8 filename without skipping.
		const wsArchive = bundle.workspaceArchives?.[research.id];
		expect(wsArchive).toBeTruthy();
		const tarText = gunzipSync(Buffer.from(wsArchive!, "base64")).toString("utf8");
		expect(tarText).toContain(longChineseName);
		expect(tarText).toContain("# 报告内容");
	});
});
