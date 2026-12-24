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
});
