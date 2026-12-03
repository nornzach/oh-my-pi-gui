import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

const execFileAsync = promisify(execFile);

export interface AgentSeedFile {
	name: "agent.db" | "models.yml" | "auth.json";
	content: Buffer;
}

const MAX_MODELS_YML_BYTES = 256 * 1024;
const MAX_AUTH_JSON_BYTES = 512 * 1024;
const MAX_AGENT_DB_BYTES = 2 * 1024 * 1024;

function escapeSqlString(value: string): string {
	return value.replaceAll("'", "''");
}

function escapeSqlIdent(value: string): string {
	return value.replaceAll('"', '""');
}

/**
 * Export a minimal, single-file SQLite snapshot of local `agent.db` containing only
 * active, unsealed `auth_credentials` (and auth metadata tables). Private local coding
 * history, threads, usage logs, and disabled/sealed entries are stripped before transfer.
 */
async function exportPrunedAuthDb(sourceDbPath: string): Promise<Buffer | null> {
	let tempDir: string | null = null;
	try {
		await fs.access(sourceDbPath);
		tempDir = await fs.mkdtemp(path.join(tmpdir(), "omp-agent-seed-"));
		const snapshotPath = path.join(tempDir, "agent.db");
		await execFileAsync("sqlite3", [sourceDbPath, `VACUUM INTO '${escapeSqlString(snapshotPath)}';`], {
			timeout: 10_000,
			maxBuffer: 1024 * 1024,
		});

		const { stdout: tablesOut } = await execFileAsync(
			"sqlite3",
			[
				snapshotPath,
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'auth_%' AND name != 'sqlite_sequence';",
			],
			{ timeout: 10_000, maxBuffer: 1024 * 1024 },
		);

		const cleanupStatements = [
			"DELETE FROM auth_credentials WHERE disabled_cause IS NOT NULL OR salt IS NOT NULL;",
			...tablesOut
				.split(/\r?\n/)
				.map(name => name.trim())
				.filter(Boolean)
				.map(name => `DELETE FROM "${escapeSqlIdent(name)}";`),
			"VACUUM;",
		];
		await execFileAsync("sqlite3", [snapshotPath, cleanupStatements.join("\n")], {
			timeout: 10_000,
			maxBuffer: 1024 * 1024,
		});

		const { stdout: countOut } = await execFileAsync(
			"sqlite3",
			[snapshotPath, "SELECT COUNT(*) FROM auth_credentials;"],
			{ timeout: 5_000, maxBuffer: 64 * 1024 },
		);
		const activeCount = Number.parseInt(countOut.trim(), 10);
		if (!Number.isFinite(activeCount) || activeCount <= 0) {
			return null;
		}

		const content = await fs.readFile(snapshotPath);
		if (content.byteLength === 0 || content.byteLength > MAX_AGENT_DB_BYTES) {
			return null;
		}
		return content;
	} catch {
		return null;
	} finally {
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

export async function collectLocalAgentSeedFiles(
	agentDir = path.join(homedir(), ".omp", "agent"),
): Promise<AgentSeedFile[]> {
	const files: AgentSeedFile[] = [];

	const prunedDb = await exportPrunedAuthDb(path.join(agentDir, "agent.db"));
	if (prunedDb) {
		files.push({ name: "agent.db", content: prunedDb });
	}

	try {
		const rawModels = await fs.readFile(path.join(agentDir, "models.yml"));
		if (rawModels.byteLength > 0 && rawModels.byteLength <= MAX_MODELS_YML_BYTES) {
			files.push({ name: "models.yml", content: rawModels });
		}
	} catch {
		// models.yml is optional
	}

	try {
		const rawAuth = await fs.readFile(path.join(agentDir, "auth.json"));
		if (rawAuth.byteLength > 0 && rawAuth.byteLength <= MAX_AUTH_JSON_BYTES) {
			files.push({ name: "auth.json", content: rawAuth });
		}
	} catch {
		// legacy auth.json is optional
	}

	return files;
}

function writeTarOctal(buf: Buffer, offset: number, length: number, value: number): void {
	const octal = Math.max(0, Math.floor(value)).toString(8);
	const padded = octal.padStart(length - 1, "0").slice(-(length - 1));
	buf.write(padded, offset, length - 1, "ascii");
	buf[offset + length - 1] = 0;
}

/**
 * Pack seed files into a minimal POSIX ustar `.tar.gz` buffer with zero external binaries.
 */
export function packSeedTarGz(files: readonly AgentSeedFile[]): Buffer {
	const chunks: Buffer[] = [];
	const mtime = Math.floor(Date.now() / 1000);

	for (const file of files) {
		const header = Buffer.alloc(512, 0);
		header.write(file.name, 0, 100, "utf8");
		writeTarOctal(header, 100, 8, 0o600);
		writeTarOctal(header, 108, 8, 0);
		writeTarOctal(header, 116, 8, 0);
		writeTarOctal(header, 124, 12, file.content.byteLength);
		writeTarOctal(header, 136, 12, mtime);
		header.fill(0x20, 148, 156); // checksum placeholder spaces
		header[156] = 0x30; // '0' regular file
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");

		let checksum = 0;
		for (let i = 0; i < 512; i += 1) {
			checksum += header[i]!;
		}
		writeTarOctal(header, 148, 7, checksum);
		header[155] = 0x20;

		chunks.push(header);
		chunks.push(file.content);
		const remainder = file.content.byteLength % 512;
		if (remainder !== 0) {
			chunks.push(Buffer.alloc(512 - remainder, 0));
		}
	}

	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks), { level: 9 });
}

export async function buildLocalAgentSeedTarGzBase64(
	agentDir = path.join(homedir(), ".omp", "agent"),
): Promise<string | null> {
	const files = await collectLocalAgentSeedFiles(agentDir);
	if (files.length === 0) return null;
	return packSeedTarGz(files).toString("base64");
}

export async function materializeLocalAgentSeedDir(
	targetDir: string,
	agentDir = path.join(homedir(), ".omp", "agent"),
): Promise<boolean> {
	const files = await collectLocalAgentSeedFiles(agentDir);
	if (files.length === 0) return false;
	await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
	for (const file of files) {
		await fs.writeFile(path.join(targetDir, file.name), file.content, { mode: 0o600 });
	}
	return true;
}
