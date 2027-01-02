import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SETTINGS_TRANSFER_CATEGORIES } from "../shared/settings-transfer";
import {
	applySettingsTransferBundle,
	buildSettingsTransferBundle,
	type PrefsStoreLike,
	type SettingsTransferEnv,
} from "./settings-transfer";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeFakeStore(initial: Record<string, unknown> = {}): PrefsStoreLike {
	const data: Record<string, unknown> = structuredClone(initial);
	return {
		get: key => data[key],
		set: (key, value) => {
			data[key] = structuredClone(value);
		},
		get store() {
			return data;
		},
	};
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("settings-transfer main engine", () => {
	it("exports and imports credentials, models.yml, themes, and GUI prefs cleanly without duplicating rows", async () => {
		const srcRoot = await makeTempDir("omp-transfer-src-");
		const dstRoot = await makeTempDir("omp-transfer-dst-");
		const srcAgentDir = path.join(srcRoot, "agent");
		const dstAgentDir = path.join(dstRoot, "agent");
		const srcThemesDir = path.join(srcRoot, "themes");
		const dstThemesDir = path.join(dstRoot, "themes");
		await fs.mkdir(srcAgentDir, { recursive: true });
		await fs.mkdir(dstAgentDir, { recursive: true });
		await fs.mkdir(srcThemesDir, { recursive: true });

		// Seed source SQLite agent.db with 1 unsealed credential + 1 OS-sealed credential
		const srcDb = new DatabaseSync(path.join(srcAgentDir, "agent.db"));
		srcDb.exec(`
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				salt TEXT DEFAULT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL DEFAULT 0
			);
			INSERT INTO auth_credentials (provider, credential_type, data, salt, identity_key)
			VALUES ('anthropic', 'api_key', '{"type":"api_key","key":"sk-ant-demo"}', NULL, 'acct-1');
			INSERT INTO auth_credentials (provider, credential_type, data, salt, identity_key)
			VALUES ('openai', 'oauth', 'encrypted-blob', 'random-salt', 'acct-2');
		`);
		srcDb.close();

		// Seed source models.yml + custom theme
		await fs.writeFile(
			path.join(srcAgentDir, "models.yml"),
			"providers:\n  imported-provider:\n    baseUrl: https://api.example.com/v1\n    apiKey: sk-custom\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(dstAgentDir, "models.yml"),
			"providers:\n  existing-local:\n    baseUrl: http://localhost:11434/v1\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(srcThemesDir, "midnight.json"),
			JSON.stringify({ name: "Midnight", scheme: "dark", colors: { accent: "#60a5fa" } }),
			"utf8",
		);

		const srcEnv: SettingsTransferEnv = {
			prefsStore: makeFakeStore({
				fontSize: 15,
				sidebarSessionModel: false,
				proxyUrl: "http://127.0.0.1:7890",
				sidebar: { workspaceSort: "name", pinnedNavIds: ["agents", "tools"] },
			}),
			agentDir: srcAgentDir,
			customThemesDir: srcThemesDir,
			platform: "darwin",
			homeDir: "/Users/alice",
			appVersion: "1.4.0",
		};

		const exported = await buildSettingsTransferBundle(srcEnv, {
			categories: [...SETTINGS_TRANSFER_CATEGORIES],
			agentSettings: { "task.steps": true },
			agentSecretSettings: { "live.apiKey": "live-secret" },
		});

		expect(exported.sealedCredentialsCount).toBe(1);
		expect(exported.bundle.credentials?.authCredentials).toHaveLength(1);
		expect(exported.bundle.customThemes).toHaveLength(1);

		const dstStore = makeFakeStore();
		const dstEnv: SettingsTransferEnv = {
			prefsStore: dstStore,
			agentDir: dstAgentDir,
			customThemesDir: dstThemesDir,
			platform: "darwin",
			homeDir: "/Users/bob",
			appVersion: "1.4.0",
		};

		const applied = await applySettingsTransferBundle(dstEnv, exported.bundle, [...SETTINGS_TRANSFER_CATEGORIES]);
		expect(applied.importedCounts.gui).toBe(5);
		expect(applied.importedCounts.keymapsAndThemes).toBe(1);
		expect(applied.importedCounts.credentials).toBe(2); // 1 auth credential + models.yml
		expect(applied.warnings.some(w => w.reasonCode === "credentials_sealed")).toBe(true);
		expect(applied.restartRequired).toBe(true);
		expect(applied.agentSettingsToApply).toEqual({ "task.steps": true });
		expect(applied.agentSecretSettingsToApply).toEqual({ "live.apiKey": "live-secret" });
		expect(dstStore.get("sidebarSessionModel")).toBe(false);

		// Verify models.yml merged without dropping existing local provider
		const mergedModels = await fs.readFile(path.join(dstAgentDir, "models.yml"), "utf8");
		expect(mergedModels).toContain("existing-local");
		expect(mergedModels).toContain("imported-provider");

		// Re-importing the same bundle must not duplicate SQLite auth_credentials rows
		await applySettingsTransferBundle(dstEnv, exported.bundle, ["credentials"]);
		const dstDb = new DatabaseSync(path.join(dstAgentDir, "agent.db"), { readOnly: true });
		const rows = dstDb.prepare("SELECT provider, data FROM auth_credentials").all() as Array<{
			provider: string;
			data: string;
		}>;
		dstDb.close();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.provider).toBe("anthropic");
	});

	it("validates and converts paths across macOS -> Windows and reports unsupported items", async () => {
		const dstRoot = await makeTempDir("omp-transfer-win-");
		const dstAgentDir = path.join(dstRoot, "agent");
		const dstThemesDir = path.join(dstRoot, "themes");
		await fs.mkdir(dstAgentDir, { recursive: true });

		const existingWinPaths = new Set(["C:\\Users\\bob\\projects\\alpha"]);
		const dstStore = makeFakeStore();
		const dstEnv: SettingsTransferEnv = {
			prefsStore: dstStore,
			agentDir: dstAgentDir,
			customThemesDir: dstThemesDir,
			platform: "win32",
			homeDir: "C:\\Users\\bob",
			appVersion: "1.4.0",
			pathExists: candidate => existingWinPaths.has(candidate),
		};

		const applied = await applySettingsTransferBundle(
			dstEnv,
			{
				schemaVersion: 1,
				exportedAt: "2026-12-06T00:00:00.000Z",
				appVersion: "1.4.0",
				sourcePlatform: "darwin",
				sourceHomeDir: "/Users/alice",
				gui: {
					proxyUrl: "socks5://127.0.0.1:1080",
					fontSize: 16,
				},
				agentSettings: {
					"shell.path": "/bin/zsh",
					"task.steps": true,
				},
				environment: {
					configEditor: "sublime",
					workspaces: {
						registered: ["/Users/alice/projects/alpha", "/Users/alice/projects/missing"],
						aliases: { "/Users/alice/projects/alpha": "Alpha" },
					},
					mcp: {
						mcpServers: {
							remoteDocs: { url: "https://mcp.example.com" },
							localTool: { command: "/usr/local/bin/custom-mcp" },
						},
					},
					ssh: {
						hosts: {
							prod: { host: "10.0.0.9", username: "deploy", keyPath: "/Users/alice/.ssh/id_ed25519" },
						},
					},
				},
			},
			["gui", "agentSettings", "environment"],
		);

		// Converted home-relative workspace path
		expect(applied.converted).toContainEqual(
			expect.objectContaining({
				item: "workspace",
				from: "/Users/alice/projects/alpha",
				to: "C:\\Users\\bob\\projects\\alpha",
				reasonCode: "path_relocated",
			}),
		);
		expect(dstStore.get("sidebar")).toMatchObject({
			registeredWorkspaces: ["C:\\Users\\bob\\projects\\alpha"],
			groupAliases: { "C:\\Users\\bob\\projects\\alpha": "Alpha" },
		});

		// Skipped incompatible/missing items with exact reasons
		expect(applied.skipped).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ item: "proxyUrl", reasonCode: "proxy_unsupported" }),
				expect.objectContaining({ item: "shell.path", reasonCode: "path_platform_incompatible" }),
				expect.objectContaining({ item: "configEditor", reasonCode: "path_platform_incompatible" }),
				expect.objectContaining({ item: "workspace:/Users/alice/projects/missing", reasonCode: "path_missing" }),
				expect.objectContaining({ item: "mcp:localTool", reasonCode: "path_platform_incompatible" }),
			]),
		);

		// Remote MCP server imported, local incompatible MCP skipped
		const savedMcp = JSON.parse(await fs.readFile(path.join(dstAgentDir, "mcp.json"), "utf8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(Object.keys(savedMcp.mcpServers)).toEqual(["remoteDocs"]);

		// SSH host imported even when keyPath was missing, with a clear warning
		const savedSsh = JSON.parse(await fs.readFile(path.join(dstAgentDir, "ssh.json"), "utf8")) as {
			hosts: Record<string, Record<string, unknown>>;
		};
		expect(savedSsh.hosts.prod).toEqual({ host: "10.0.0.9", username: "deploy" });
		expect(applied.warnings).toContainEqual(
			expect.objectContaining({ item: "ssh:prod", reasonCode: "ssh_key_missing" }),
		);

		// Valid non-path Core setting passes through
		expect(applied.agentSettingsToApply).toEqual({ "task.steps": true });
		expect(applied.restartRequired).toBe(true);
	});

	it("validates GUI numeric bounds, displayPreferences whitelist, standalone workspace pins/aliases, and relative MCP commands", async () => {
		const dstRoot = await makeTempDir("omp-transfer-hardening-");
		const dstAgentDir = path.join(dstRoot, "agent");
		const dstThemesDir = path.join(dstRoot, "themes");
		await fs.mkdir(dstAgentDir, { recursive: true });

		const existingPaths = new Set([
			"/Users/bob/session-ws",
			"/Users/bob/mcp-tools",
			"/Users/bob/mcp-tools/bin/server.js",
		]);
		const dstStore = makeFakeStore({
			displayPreferences: { hideThinkingBlock: false },
		});
		const dstEnv: SettingsTransferEnv = {
			prefsStore: dstStore,
			agentDir: dstAgentDir,
			customThemesDir: dstThemesDir,
			platform: "darwin",
			homeDir: "/Users/bob",
			appVersion: "1.4.0",
			pathExists: candidate => existingPaths.has(candidate),
		};

		const applied = await applySettingsTransferBundle(
			dstEnv,
			{
				schemaVersion: 1,
				exportedAt: "2026-12-06T00:00:00.000Z",
				appVersion: "1.4.0",
				sourcePlatform: "darwin",
				sourceHomeDir: "/Users/alice",
				gui: {
					fontSize: 999,
					composerRows: 0,
					composerFontScale: 105,
					displayPreferences: {
						hideThinkingBlock: true,
						unknownField: "ignore-me",
						pasteMenuThreshold: -5,
					},
				},
				environment: {
					workspaces: {
						// Workspace discovered from sessions (not in `registered`)
						pinned: ["/Users/alice/session-ws"],
						aliases: { "/Users/alice/session-ws": "Session WS" },
					},
					mcp: {
						mcpServers: {
							relWithCwd: { cwd: "/Users/alice/mcp-tools", command: "./bin/server.js" },
							relNoCwd: { command: "./orphan-server.js" },
						},
					},
				},
			},
			["gui", "environment"],
		);

		expect(dstStore.get("fontSize")).toBeUndefined();
		expect(dstStore.get("composerRows")).toBeUndefined();
		expect(dstStore.get("composerFontScale")).toBeUndefined();
		expect(dstStore.get("displayPreferences")).toEqual({ hideThinkingBlock: true });
		expect(applied.appliedGuiPrefs.displayPreferences).toEqual({ hideThinkingBlock: true });

		expect(dstStore.get("sidebar")).toMatchObject({
			pinnedGroups: ["/Users/bob/session-ws"],
			groupAliases: { "/Users/bob/session-ws": "Session WS" },
		});

		const savedMcp = JSON.parse(await fs.readFile(path.join(dstAgentDir, "mcp.json"), "utf8")) as {
			mcpServers: Record<string, { cwd?: string; command?: string }>;
		};
		expect(Object.keys(savedMcp.mcpServers)).toEqual(["relWithCwd"]);
		expect(savedMcp.mcpServers.relWithCwd).toEqual({
			cwd: "/Users/bob/mcp-tools",
			command: "./bin/server.js",
		});
		expect(applied.restartRequired).toBe(true);

		expect(applied.skipped).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ item: "fontSize", reasonCode: "invalid_value" }),
				expect.objectContaining({ item: "composerRows", reasonCode: "invalid_value" }),
				expect.objectContaining({ item: "composerFontScale", reasonCode: "invalid_value" }),
				expect.objectContaining({ item: "displayPreferences.unknownField", reasonCode: "invalid_value" }),
				expect.objectContaining({ item: "displayPreferences.pasteMenuThreshold", reasonCode: "invalid_value" }),
				expect.objectContaining({ item: "mcp:relNoCwd", reasonCode: "mcp_command_missing" }),
			]),
		);
	});

	it("UX-A06: rotates anonymous auth_credentials in place, ensures schema_version/WAL on fresh DB, and unlinks legacy models.yaml", async () => {
		const dstRoot = await makeTempDir("omp-transfer-uxa06-");
		const dstAgentDir = path.join(dstRoot, "agent");
		const dstThemesDir = path.join(dstRoot, "themes");
		await fs.mkdir(dstAgentDir, { recursive: true });

		// Seed legacy models.yaml ONLY on destination before import.
		const legacyYamlPath = path.join(dstAgentDir, "models.yaml");
		const canonicalYmlPath = path.join(dstAgentDir, "models.yml");
		await fs.writeFile(
			legacyYamlPath,
			"providers:\n  legacy-only:\n    baseUrl: http://127.0.0.1:11434/v1\n",
			"utf8",
		);

		const dstEnv: SettingsTransferEnv = {
			prefsStore: makeFakeStore(),
			agentDir: dstAgentDir,
			customThemesDir: dstThemesDir,
			platform: "darwin",
			homeDir: "/Users/bob",
			appVersion: "1.4.0",
			pathExists: () => true,
		};

		// First import bootstraps a fresh agent.db with an anonymous api_key (identity_key = null).
		const first = await applySettingsTransferBundle(
			dstEnv,
			{
				schemaVersion: 1,
				exportedAt: "2026-12-06T00:00:00.000Z",
				appVersion: "1.4.0",
				sourcePlatform: "darwin",
				sourceHomeDir: "/Users/alice",
				credentials: {
					authCredentials: [
						{
							provider: "anthropic",
							credentialType: "api_key",
							data: '{"type":"api_key","key":"sk-ant-old"}',
							identityKey: null,
						},
					],
					modelsYaml: "providers:\n  imported-gw:\n    baseUrl: https://gw.example/v1\n",
					sealedCount: 0,
				},
			},
			["credentials"],
		);
		expect(first.importedCounts.credentials).toBeGreaterThanOrEqual(2);

		// Legacy models.yaml must be reconciled into canonical models.yml and unlinked.
		await expect(fs.stat(legacyYamlPath)).rejects.toThrow();
		const mergedYaml = await fs.readFile(canonicalYmlPath, "utf8");
		expect(mergedYaml).toContain("legacy-only");
		expect(mergedYaml).toContain("imported-gw");

		// Second import rotates the anonymous api_key with a new key -> MUST update in place (1 row, not 2!).
		await applySettingsTransferBundle(
			dstEnv,
			{
				schemaVersion: 1,
				exportedAt: "2026-12-07T00:00:00.000Z",
				appVersion: "1.4.0",
				sourcePlatform: "darwin",
				sourceHomeDir: "/Users/alice",
				credentials: {
					authCredentials: [
						{
							provider: "anthropic",
							credentialType: "api_key",
							data: '{"type":"api_key","key":"sk-ant-rotated"}',
							identityKey: null,
						},
					],
					sealedCount: 0,
				},
			},
			["credentials"],
		);

		const db = new DatabaseSync(path.join(dstAgentDir, "agent.db"));
		try {
			const rows = db
				.prepare("SELECT provider, credential_type, data, identity_key FROM auth_credentials")
				.all() as Array<{ provider: string; credential_type: string; data: string; identity_key: string | null }>;
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				provider: "anthropic",
				credential_type: "api_key",
				data: '{"type":"api_key","key":"sk-ant-rotated"}',
				identity_key: null,
			});

			// schema_version table exists (left empty so Core executes full first-run table migrations cleanly).
			const tables = db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'")
				.all() as Array<{ name: string }>;
			expect(tables).toHaveLength(1);

			const journalMode = (db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined)
				?.journal_mode;
			expect(journalMode?.toLowerCase()).toBe("wal");
		} finally {
			db.close();
		}
	});
});
