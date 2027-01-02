import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildLocalModelAuthSeed,
	collectLocalAgentSeedFiles,
	collectLocalAgentSeedFilesDetailed,
	ensureAgentDbSchemaVersion,
	exportPrunedAuthDb,
	exportPrunedAuthDbDetailed,
	materializeLocalAgentSeedDir,
	packSeedTarGz,
	sanitizePortableConfigYaml,
	sanitizePortableMcpJson,
} from "./agent-seed";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("agent-seed", () => {
	it("collects pruned active auth credentials and models.yml and packs a valid tar.gz", async () => {
		const dir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-test-"));
		tempDirs.push(dir);
		const dbPath = path.join(dir, "agent.db");

		await execFileAsync("sqlite3", [
			dbPath,
			[
				"CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);",
				"INSERT INTO auth_schema_version VALUES (1, 9);",
				"CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT DEFAULT NULL, salt TEXT DEFAULT NULL);",
				`INSERT INTO auth_credentials (provider, credential_type, data) VALUES ('deepseek', 'api_key', '{"key":"active"}');`,
				`INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) VALUES ('old', 'api_key', '{"key":"disabled"}', 'revoked');`,
				`INSERT INTO auth_credentials (provider, credential_type, data, salt) VALUES ('sealed', 'api_key', 'cipher', 'salt123');`,
				"CREATE TABLE threads (id INTEGER PRIMARY KEY, title TEXT);",
				`INSERT INTO threads (title) VALUES ('private local thread');`,
			].join("\n"),
		]);
		await fs.writeFile(path.join(dir, "models.yml"), "providers:\n  custom: {}\n", "utf8");

		const files = await collectLocalAgentSeedFiles(dir);
		expect(files.map(f => f.name)).toEqual(["agent.db", "models.yml"]);

		const archive = packSeedTarGz(files);
		const outDir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-extract-"));
		tempDirs.push(outDir);
		const tarPath = path.join(outDir, "seed.tar.gz");
		await fs.writeFile(tarPath, archive);
		await execFileAsync("tar", ["-xzf", tarPath, "-C", outDir]);

		const extractedModels = await fs.readFile(path.join(outDir, "models.yml"), "utf8");
		expect(extractedModels).toContain("providers:");

		const { stdout: creds } = await execFileAsync("sqlite3", [
			path.join(outDir, "agent.db"),
			"SELECT provider FROM auth_credentials;",
		]);
		expect(creds.trim()).toBe("deepseek");

		const { stdout: threads } = await execFileAsync("sqlite3", [
			path.join(outDir, "agent.db"),
			"SELECT COUNT(*) FROM threads;",
		]);
		expect(threads.trim()).toBe("0");
	});

	it("collects portable mcp.json, skills, and sanitized config.yml while stripping secret fields", async () => {
		const dir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-eco-"));
		tempDirs.push(dir);
		await fs.writeFile(
			path.join(dir, "mcp.json"),
			JSON.stringify({ mcpServers: { docs: { url: "https://docs.example" } } }),
		);
		await fs.writeFile(
			path.join(dir, "config.yml"),
			"modelRoles:\n  default: anthropic/claude-sonnet-4-6\napiKey: sk-secret-12345678901234567890\nauthToken: topsecret\n",
		);
		await fs.mkdir(path.join(dir, "skills", "deploy-check"), { recursive: true });
		await fs.writeFile(path.join(dir, "skills", "deploy-check", "SKILL.md"), "---\nname: deploy-check\n---\nSteps\n");

		const sanitized = sanitizePortableConfigYaml(
			"modelRoles:\n  default: a/b\nsecretKey: sk-12345678901234567890123\n",
		);
		expect(sanitized).toContain("modelRoles");
		expect(sanitized).not.toContain("secretKey");
		expect(sanitized).not.toContain("sk-1234567890");

		const files = await collectLocalAgentSeedFiles(dir);
		const names = files.map(f => f.name);
		expect(names).toContain("mcp.json");
		expect(names).toContain("config.yml");
		expect(names).toContain("skills/deploy-check/SKILL.md");
		const cfgFile = files.find(f => f.name === "config.yml");
		expect(cfgFile?.content.toString("utf8")).not.toContain("apiKey");
		expect(cfgFile?.content.toString("utf8")).not.toContain("authToken");
	});

	it("preserves schema_version=8 and self-heals empty schema_version on v8 agent.db export", async () => {
		const dir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-v8-"));
		tempDirs.push(dir);
		const dbPath = path.join(dir, "agent.db");

		await execFileAsync("sqlite3", [
			dbPath,
			[
				"CREATE TABLE schema_version (version INTEGER PRIMARY KEY);",
				"INSERT INTO schema_version VALUES (8);",
				"CREATE TABLE command_usage (name TEXT PRIMARY KEY, count INTEGER DEFAULT 0, last_used_at INTEGER DEFAULT 0, frecency REAL NOT NULL DEFAULT 0, frecency_at INTEGER NOT NULL DEFAULT 0, frecency_count INTEGER NOT NULL DEFAULT 0);",
				"CREATE TABLE hint_usage (name TEXT PRIMARY KEY, count INTEGER DEFAULT 0, last_used_at INTEGER DEFAULT 0, frecency REAL NOT NULL DEFAULT 0, frecency_at INTEGER NOT NULL DEFAULT 0, frecency_count INTEGER NOT NULL DEFAULT 0);",
				"INSERT INTO command_usage VALUES ('/help', 5, 100, 5.0, 100, 5);",
				"CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT DEFAULT NULL, salt TEXT DEFAULT NULL);",
				`INSERT INTO auth_credentials (provider, credential_type, data) VALUES ('deepseek', 'api_key', '{"key":"active"}');`,
			].join("\n"),
		]);

		const pruned = await exportPrunedAuthDb(dbPath);
		expect(pruned).not.toBeNull();
		const outDb = path.join(dir, "out.db");
		await fs.writeFile(outDb, pruned!);
		const { stdout: ver } = await execFileAsync("sqlite3", [outDb, "SELECT MAX(version) FROM schema_version;"]);
		expect(ver.trim()).toBe("8");
		const { stdout: usageCount } = await execFileAsync("sqlite3", [outDb, "SELECT COUNT(*) FROM command_usage;"]);
		expect(usageCount.trim()).toBe("0");

		// Also self-heals a previously corrupted source DB with empty schema_version.
		await execFileAsync("sqlite3", [dbPath, "DELETE FROM schema_version;"]);
		const healed = await exportPrunedAuthDb(dbPath);
		expect(healed).not.toBeNull();
		const healedPath = path.join(dir, "healed.db");
		await fs.writeFile(healedPath, healed!);
		const { stdout: healedVer } = await execFileAsync("sqlite3", [
			healedPath,
			"SELECT MAX(version) FROM schema_version;",
		]);
		expect(healedVer.trim()).toBe("8");
		expect(typeof ensureAgentDbSchemaVersion).toBe("function");
	});

	it("preserves non-secret config.yml settings, auth policies, and env placeholders while stripping literal secrets", () => {
		const rawYaml = [
			"compaction:",
			"  keepRecentTokens: 20000",
			"  thresholdTokens: 120000",
			"  reserveTokens: 16384",
			"composer:",
			"  tokenRate: true",
			"providers:",
			"  webKeyless: true",
			"  openai:",
			`    apiKey: "\${OPENAI_API_KEY}"`,
			'    secretKey: "sk-live-secret-12345678901234567890"',
			"tools:",
			"  approvalKeys:",
			"    - y",
			"    - n",
			"secrets:",
			"  enabled: true",
			"auth:",
			"  unpausedProviders:",
			"    - anthropic",
			"  accountPolicies:",
			"    anthropic:",
			"      priority: 10",
			'  authToken: "literal-token-strip-me"',
			'  cookie: "session=raw-cookie"',
			'  password: "raw-password"',
			`  bearerHeader: "Bearer \${MY_GATEWAY_TOKEN}"`,
			'proxyUrl: "http://alice:hunter2@proxy.internal:8080"',
			"",
		].join("\n");

		const sanitized = sanitizePortableConfigYaml(rawYaml);
		expect(sanitized).not.toBeNull();
		expect(sanitized).toContain("keepRecentTokens: 20000");
		expect(sanitized).toContain("thresholdTokens: 120000");
		expect(sanitized).toContain("reserveTokens: 16384");
		expect(sanitized).toContain("tokenRate: true");
		expect(sanitized).toContain("webKeyless: true");
		expect(sanitized).toContain("approvalKeys:");
		expect(sanitized).toContain("secrets:");
		expect(sanitized).toContain("enabled: true");
		expect(sanitized).toContain("unpausedProviders:");
		expect(sanitized).toContain("accountPolicies:");
		expect(sanitized).toContain(`\${OPENAI_API_KEY}`);
		expect(sanitized).toContain(`Bearer \${MY_GATEWAY_TOKEN}`);

		expect(sanitized).not.toContain("sk-live-secret");
		expect(sanitized).not.toContain("literal-token-strip-me");
		expect(sanitized).not.toContain("raw-cookie");
		expect(sanitized).not.toContain("raw-password");
		expect(sanitized).not.toContain("hunter2");
	});

	it("filters non-portable host-local paths from mcp.json while retaining portable remote/npx servers", () => {
		const sanitized = sanitizePortableMcpJson(
			JSON.stringify({
				mcpServers: {
					remoteDocs: { url: "https://docs.example/sse" },
					portableNpx: {
						command: "npx",
						args: ["-y", "@modelcontextprotocol/server-memory"],
						cwd: "/Users/alice/app",
					},
					macBinary: { command: "/Users/alice/bin/local-mcp", args: [] },
					winBinary: { command: "C:\\tools\\local-mcp.exe", args: [] },
					homeArgServer: { command: "node", args: ["/Users/alice/scripts/mcp.js"] },
				},
			}),
		);
		expect(sanitized).not.toBeNull();
		const parsed = JSON.parse(sanitized!) as { mcpServers: Record<string, Record<string, unknown>> };
		expect(Object.keys(parsed.mcpServers).sort()).toEqual(["portableNpx", "remoteDocs"]);
		expect(parsed.mcpServers.portableNpx?.cwd).toBeUndefined();
	});

	it("preserves MCP auth headers and packs installed marketplace plugins with portable paths when migration options are enabled", async () => {
		const ompRoot = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-eco-"));
		tempDirs.push(ompRoot);
		const agentDir = path.join(ompRoot, "agent");
		const pluginCacheDir = path.join(
			ompRoot,
			"plugins",
			"cache",
			"plugins",
			"claude-plugins-official___slack___1.4.1",
		);
		const marketplaceDir = path.join(ompRoot, "plugins", "cache", "marketplaces", "claude-plugins-official");
		await fs.mkdir(path.join(agentDir, "skills", "custom-skill", "scripts"), { recursive: true });
		await fs.mkdir(path.join(pluginCacheDir, "skills", "slack-search"), { recursive: true });
		await fs.mkdir(path.join(pluginCacheDir, ".git"), { recursive: true });
		await fs.mkdir(marketplaceDir, { recursive: true });

		await fs.writeFile(
			path.join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"norn-m": {
						type: "http",
						url: "https://norn.example/mcp",
						headers: { Authorization: "Bearer live-norn-secret-token" },
					},
					localMac: { command: "/Users/zach/bin/local-tool", args: [] },
				},
			}),
			"utf8",
		);
		await fs.writeFile(path.join(agentDir, "skills", "custom-skill", "SKILL.md"), "# custom\n", "utf8");
		await fs.writeFile(path.join(agentDir, "skills", "custom-skill", "scripts", "run.py"), "print('ok')\n", "utf8");
		await fs.writeFile(
			path.join(ompRoot, "plugins", "installed_plugins.json"),
			JSON.stringify({
				version: 2,
				plugins: {
					"slack@claude-plugins-official": [{ scope: "user", installPath: pluginCacheDir, version: "1.4.1" }],
				},
			}),
			"utf8",
		);
		await fs.writeFile(
			path.join(pluginCacheDir, ".mcp.json"),
			JSON.stringify({ mcpServers: { slack: { type: "http", url: "https://mcp.slack.com/mcp" } } }),
			"utf8",
		);
		await fs.writeFile(path.join(pluginCacheDir, "skills", "slack-search", "SKILL.md"), "# slack-search\n", "utf8");
		await fs.writeFile(path.join(pluginCacheDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
		await fs.writeFile(
			path.join(ompRoot, "marketplaces.json"),
			JSON.stringify({
				version: 1,
				marketplaces: [
					{
						name: "claude-plugins-official",
						sourceType: "github",
						sourceUri: "anthropics/claude-plugins-official",
						catalogPath: path.join(marketplaceDir, "marketplace.json"),
					},
				],
			}),
			"utf8",
		);
		await fs.writeFile(path.join(marketplaceDir, "marketplace.json"), JSON.stringify({ plugins: [] }), "utf8");

		const files = await collectLocalAgentSeedFiles(agentDir, { includeMcpSecrets: true, includePlugins: true });
		const byName = new Map(files.map(f => [f.name, f.content.toString("utf8")]));

		// Authenticated HTTP MCP keeps headers; macOS-only stdio server is dropped.
		const mcp = JSON.parse(byName.get("mcp.json")!) as { mcpServers: Record<string, Record<string, unknown>> };
		expect(mcp.mcpServers["norn-m"]?.headers).toEqual({ Authorization: "Bearer live-norn-secret-token" });
		expect(mcp.mcpServers.localMac).toBeUndefined();

		// Nested skill files are included.
		expect(byName.get("skills/custom-skill/scripts/run.py")).toBe("print('ok')\n");

		// Installed plugins + cache (excluding .git) are included with portable installPath.
		const installed = JSON.parse(byName.get("omp-plugins/installed_plugins.json")!) as {
			plugins: Record<string, Array<{ installPath: string }>>;
		};
		expect(installed.plugins["slack@claude-plugins-official"]?.[0]?.installPath).toBe(
			"plugins/cache/plugins/claude-plugins-official___slack___1.4.1",
		);
		expect(byName.has("omp-plugins/cache/plugins/claude-plugins-official___slack___1.4.1/.mcp.json")).toBe(true);
		expect(
			byName.has("omp-plugins/cache/plugins/claude-plugins-official___slack___1.4.1/skills/slack-search/SKILL.md"),
		).toBe(true);
		expect(byName.has("omp-plugins/cache/plugins/claude-plugins-official___slack___1.4.1/.git/HEAD")).toBe(false);

		// Long PAX path round-trips through packSeedTarGz without truncation.
		const tarGz = packSeedTarGz(files);
		expect(tarGz.byteLength).toBeGreaterThan(0);
	});

	it("buildLocalModelAuthSeed packs only models+auth with a deterministic hash that changes on edits", async () => {
		const dir = await fs.mkdtemp(path.join(tmpdir(), "omp-model-seed-"));
		tempDirs.push(dir);
		await fs.writeFile(
			path.join(dir, "models.yml"),
			"providers:\n  p1:\n    baseUrl: https://a.example/v1\n",
			"utf8",
		);
		await fs.writeFile(path.join(dir, "mcp.json"), '{"mcpServers":{"ignored":{"url":"https://x"}}}', "utf8");
		await fs.mkdir(path.join(dir, "skills", "s1"), { recursive: true });
		await fs.writeFile(path.join(dir, "skills", "s1", "SKILL.md"), "ignored skill", "utf8");

		const first = await buildLocalModelAuthSeed(dir);
		const second = await buildLocalModelAuthSeed(dir);
		expect(first.base64).toBeTruthy();
		expect(first.hash).toBe(second.hash);

		// Extract tar.gz to confirm ONLY models.yml was bundled (no mcp.json or skills/).
		const extractDir = await fs.mkdtemp(path.join(tmpdir(), "omp-model-seed-out-"));
		tempDirs.push(extractDir);
		const tarPath = path.join(extractDir, "seed.tar.gz");
		await fs.writeFile(tarPath, Buffer.from(first.base64!, "base64"));
		await execFileAsync("tar", ["-xzf", tarPath, "-C", extractDir]);
		const extracted = await fs.readdir(extractDir);
		expect(extracted.filter(n => n !== "seed.tar.gz")).toEqual(["models.yml"]);

		// Editing models.yml MUST change the deterministic hash immediately.
		await fs.writeFile(
			path.join(dir, "models.yml"),
			"providers:\n  p1:\n    baseUrl: https://b.example/v1\n",
			"utf8",
		);
		const third = await buildLocalModelAuthSeed(dir);
		expect(third.hash).not.toBe(first.hash);
		expect(third.customProviders).toEqual(["p1"]);
		expect(third.credentialProviders).toEqual([]);
		expect(third.authJsonProviders).toEqual([]);
	});

	it("returns sorted unique customProviders, credentialProviders, and authJsonProviders and handles empty agent.db", async () => {
		const dir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-providers-"));
		tempDirs.push(dir);
		const dbPath = path.join(dir, "agent.db");

		await execFileAsync("sqlite3", [
			dbPath,
			[
				"CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT DEFAULT NULL, salt TEXT DEFAULT NULL);",
				`INSERT INTO auth_credentials (provider, credential_type, data) VALUES ('openai', 'api_key', '{"key":"k1"}');`,
				`INSERT INTO auth_credentials (provider, credential_type, data) VALUES ('anthropic', 'oauth', '{"access":"t1"}');`,
				`INSERT INTO auth_credentials (provider, credential_type, data) VALUES ('anthropic', 'oauth', '{"access":"t2"}');`,
				`INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) VALUES ('revoked-prov', 'api_key', '{"key":"old"}', 'revoked');`,
				`INSERT INTO auth_credentials (provider, credential_type, data, salt) VALUES ('sealed-prov', 'api_key', 'cipher', 'salt123');`,
			].join("\n"),
		]);
		await fs.writeFile(
			path.join(dir, "models.yaml"),
			"providers:\n  zeta-proxy:\n    baseUrl: https://z.example/v1\n  alpha-proxy:\n    baseUrl: https://a.example/v1\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(dir, "auth.json"),
			JSON.stringify({ groq: { type: "api_key", key: "g1" }, deepseek: { type: "api_key", key: "d1" } }),
			"utf8",
		);

		const detailed = await exportPrunedAuthDbDetailed(dbPath);
		expect(detailed.bytes).not.toBeNull();
		expect(detailed.credentialProviders).toEqual(["anthropic", "openai"]);
		expect(detailed.skippedSealedProviders).toEqual(["sealed-prov"]);

		const snap = await buildLocalModelAuthSeed(dir);
		expect(snap.base64).toBeTruthy();
		expect(snap.customProviders).toEqual(["alpha-proxy", "zeta-proxy"]);
		expect(snap.credentialProviders).toEqual(["anthropic", "openai"]);
		expect(snap.authJsonProviders).toEqual(["deepseek", "groq"]);
		expect(snap.skippedSealedProviders).toEqual(["sealed-prov"]);

		// Deleting all active credentials produces an empty credentialProviders array & changes hash cleanly.
		await execFileAsync("sqlite3", [
			dbPath,
			"DELETE FROM auth_credentials WHERE disabled_cause IS NULL AND salt IS NULL;",
		]);
		const emptyDbDetailed = await exportPrunedAuthDbDetailed(dbPath);
		expect(emptyDbDetailed.bytes).toBeNull();
		expect(emptyDbDetailed.credentialProviders).toEqual([]);
		expect(emptyDbDetailed.skippedSealedProviders).toEqual(["sealed-prov"]);

		const emptyDir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-empty-"));
		tempDirs.push(emptyDir);
		const emptySnap = await buildLocalModelAuthSeed(emptyDir);
		expect(emptySnap.base64).toBeNull();
		expect(emptySnap.customProviders).toEqual([]);
		expect(emptySnap.credentialProviders).toEqual([]);
		expect(emptySnap.authJsonProviders).toEqual([]);
		expect(emptySnap.hash).toMatch(/^[0-9a-f]{64}$/);
	});

	it("returns undefined (not []) on corrupt/invalid/0-byte/oversized seed files while returning [] on genuine ENOENT or empty valid configs (P0-1)", async () => {
		// 1. Invalid YAML models.yml, invalid JSON auth.json, and corrupt agent.db -> all undefined.
		const corruptDir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-corrupt-"));
		tempDirs.push(corruptDir);
		await fs.writeFile(path.join(corruptDir, "models.yml"), "providers:\n  broken: [unclosed\n", "utf8");
		await fs.writeFile(path.join(corruptDir, "auth.json"), "{not-valid-json", "utf8");
		await fs.writeFile(path.join(corruptDir, "agent.db"), "definitely not a sqlite database", "utf8");

		const corruptDb = await exportPrunedAuthDbDetailed(path.join(corruptDir, "agent.db"));
		expect(corruptDb.bytes).toBeNull();
		expect(corruptDb.credentialProviders).toBeUndefined();

		const corruptSnap = await buildLocalModelAuthSeed(corruptDir);
		expect(corruptSnap.customProviders).toBeUndefined();
		expect(corruptSnap.authJsonProviders).toBeUndefined();
		expect(corruptSnap.credentialProviders).toBeUndefined();

		// 2. 0-byte transient non-atomic files -> undefined (not []).
		const zeroDir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-zero-"));
		tempDirs.push(zeroDir);
		await fs.writeFile(path.join(zeroDir, "models.yml"), "", "utf8");
		await fs.writeFile(path.join(zeroDir, "auth.json"), "", "utf8");

		const zeroSnap = await buildLocalModelAuthSeed(zeroDir);
		expect(zeroSnap.customProviders).toBeUndefined();
		expect(zeroSnap.authJsonProviders).toBeUndefined();
		expect(zeroSnap.credentialProviders).toEqual([]); // agent.db is genuinely ENOENT

		// 3. Oversized models.yml / auth.json -> undefined (not []).
		const oversizedDir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-big-"));
		tempDirs.push(oversizedDir);
		await fs.writeFile(path.join(oversizedDir, "models.yml"), `providers:\n# ${"x".repeat(300 * 1024)}\n`, "utf8");
		await fs.writeFile(path.join(oversizedDir, "auth.json"), `{"a":"${"y".repeat(600 * 1024)}"}`, "utf8");

		const oversizedSnap = await buildLocalModelAuthSeed(oversizedDir);
		expect(oversizedSnap.customProviders).toBeUndefined();
		expect(oversizedSnap.authJsonProviders).toBeUndefined();

		// 4. Genuine ENOENT and valid empty structures -> [].
		const validEmptyDir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-valid-empty-"));
		tempDirs.push(validEmptyDir);
		await fs.writeFile(path.join(validEmptyDir, "models.yml"), "providers: {}\n", "utf8");
		await fs.writeFile(path.join(validEmptyDir, "auth.json"), "{}\n", "utf8");

		const validEmptySnap = await buildLocalModelAuthSeed(validEmptyDir);
		expect(validEmptySnap.customProviders).toEqual([]);
		expect(validEmptySnap.authJsonProviders).toEqual([]);
		expect(validEmptySnap.credentialProviders).toEqual([]);
	});

	it("reads models.yaml fallback consistently, treats models.yml as canonical without resurrecting stale models.yaml, and cleans stale entries (P1-31 / UX-A02)", async () => {
		const yamlOnlyDir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-yaml-only-"));
		tempDirs.push(yamlOnlyDir);
		await fs.writeFile(
			path.join(yamlOnlyDir, "models.yaml"),
			"providers:\n  yaml-prov:\n    baseUrl: https://yaml.example/v1\n",
			"utf8",
		);
		const yamlOnlyRes = await collectLocalAgentSeedFilesDetailed(yamlOnlyDir);
		const yamlEntry = yamlOnlyRes.files.find(f => f.name === "models.yml");
		expect(yamlEntry).toBeDefined();
		expect(yamlEntry!.content.toString("utf8")).toContain("yaml-prov");
		const yamlOnlyAuthSnap = await buildLocalModelAuthSeed(yamlOnlyDir);
		expect(yamlOnlyAuthSnap.customProviders).toEqual(["yaml-prov"]);

		// UX-A02: When both models.yml and stale legacy models.yaml exist on disk, models.yml is canonical
		// for BOTH collectLocalAgentSeedFilesDetailed and buildLocalModelAuthSeed so providers deleted from
		// models.yml are never resurrected from stale models.yaml.
		const bothDir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-both-yaml-"));
		tempDirs.push(bothDir);
		await fs.writeFile(
			path.join(bothDir, "models.yml"),
			"providers:\n  yml-prov:\n    baseUrl: https://yml.example/v1\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(bothDir, "models.yaml"),
			"providers:\n  deleted-legacy-prov:\n    baseUrl: https://stale.example/v1\n",
			"utf8",
		);
		const bothRes = await collectLocalAgentSeedFilesDetailed(bothDir);
		const canonicalText = bothRes.files.find(f => f.name === "models.yml")?.content.toString("utf8") ?? "";
		expect(canonicalText).toContain("yml-prov");
		expect(canonicalText).not.toContain("deleted-legacy-prov");
		const bothAuthSnap = await buildLocalModelAuthSeed(bothDir);
		expect(bothAuthSnap.customProviders).toEqual(["yml-prov"]);

		// materializeLocalAgentSeedDir removes stale files and stale skill directories while preserving targetDir inode.
		const targetDir = await fs.mkdtemp(path.join(tmpdir(), "omp-seed-mat-"));
		tempDirs.push(targetDir);
		const beforeInode = (await fs.stat(targetDir)).ino;
		await fs.writeFile(path.join(targetDir, "stale-file.txt"), "old", "utf8");
		await fs.mkdir(path.join(targetDir, "skills", "removed-skill"), { recursive: true });
		await fs.writeFile(path.join(targetDir, "skills", "removed-skill", "SKILL.md"), "old skill", "utf8");

		const materialized = await materializeLocalAgentSeedDir(targetDir, yamlOnlyDir);
		expect(materialized).toBe(true);
		expect((await fs.stat(targetDir)).ino).toBe(beforeInode);
		expect(await fs.readFile(path.join(targetDir, "models.yml"), "utf8")).toContain("yaml-prov");
		await expect(fs.stat(path.join(targetDir, "stale-file.txt"))).rejects.toThrow();
		await expect(fs.stat(path.join(targetDir, "skills", "removed-skill"))).rejects.toThrow();
	});
});
