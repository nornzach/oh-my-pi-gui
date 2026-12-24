import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
	collectLocalAgentSeedFiles,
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
});
