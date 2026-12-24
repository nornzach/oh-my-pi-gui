import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createGunzip } from "node:zlib";

export const DEFAULT_MAX_COMPRESSED_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_TAR_ENTRIES = 5_000;

export interface SafeTarEntry {
	path: string;
	kind: "file" | "dir";
	mode: number;
	content: Uint8Array;
}

export interface SafeTarLimits {
	maxCompressedBytes?: number;
	maxUncompressedBytes?: number;
	maxEntries?: number;
	allowPath?: (relPath: string) => boolean;
}

const ALLOWED_AGENT_SEED_ROOT_FILES = new Set(["agent.db", "models.yml", "auth.json", "config.yml", "mcp.json"]);
const ALLOWED_AGENT_SEED_SKILL_RE = /^(?:skills|managed-skills)\/[a-zA-Z0-9._-]+\/SKILL\.md$/;

export function isAllowedAgentSeedPath(relPath: string): boolean {
	if (ALLOWED_AGENT_SEED_ROOT_FILES.has(relPath)) return true;
	return ALLOWED_AGENT_SEED_SKILL_RE.test(relPath);
}

export function normalizeSafeTarPath(raw: string): string | null {
	if (!raw || raw.includes("\0")) return null;
	const cleaned = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
	if (!cleaned || cleaned === ".") return null;
	if (cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned)) return null;
	const segments = cleaned.split("/");
	for (const seg of segments) {
		if (!seg || seg === "." || seg === "..") return null;
	}
	return segments.join("/");
}

function readTarString(buf: Uint8Array, offset: number, length: number): string {
	let end = offset;
	const max = Math.min(buf.byteLength, offset + length);
	while (end < max && buf[end] !== 0) end += 1;
	return new TextDecoder().decode(buf.subarray(offset, end));
}

function readTarOctal(buf: Uint8Array, offset: number, length: number): number {
	const raw = readTarString(buf, offset, length).trim();
	if (!raw) return 0;
	const parsed = Number.parseInt(raw, 8);
	if (!Number.isFinite(parsed) || parsed < 0) {
		throw new Error(`Invalid tar octal header field: ${raw}`);
	}
	return parsed;
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
	const text = new TextDecoder().decode(data);
	const records: Record<string, string> = {};
	let pos = 0;
	while (pos < text.length) {
		const spaceIdx = text.indexOf(" ", pos);
		if (spaceIdx === -1) break;
		const len = Number.parseInt(text.slice(pos, spaceIdx), 10);
		if (!Number.isInteger(len) || len <= 0 || pos + len > text.length) break;
		const line = text.slice(spaceIdx + 1, pos + len).replace(/\n$/, "");
		const eqIdx = line.indexOf("=");
		if (eqIdx > 0) {
			records[line.slice(0, eqIdx)] = line.slice(eqIdx + 1);
		}
		pos += len;
	}
	return records;
}

async function gunzipBounded(compressed: Uint8Array, maxUncompressedBytes: number): Promise<Uint8Array> {
	const deferred = Promise.withResolvers<Uint8Array>();
	const gunzip = createGunzip();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let settled = false;

	const fail = (err: Error) => {
		if (settled) return;
		settled = true;
		gunzip.destroy();
		deferred.reject(err);
	};

	gunzip.on("data", (chunk: Buffer) => {
		if (settled) return;
		total += chunk.byteLength;
		if (total > maxUncompressedBytes) {
			fail(
				new Error(
					`Archive exceeds maximum uncompressed size (${Math.round(maxUncompressedBytes / (1024 * 1024))} MiB).`,
				),
			);
			return;
		}
		chunks.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
	});

	gunzip.on("error", err => {
		fail(new Error(`Invalid gzip archive: ${err.message}`));
	});

	gunzip.on("end", () => {
		if (settled) return;
		settled = true;
		const out = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			out.set(chunk, offset);
			offset += chunk.byteLength;
		}
		deferred.resolve(out);
	});

	gunzip.end(compressed);
	return await deferred.promise;
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
	for (let i = 0; i < 512; i += 1) {
		if (buf[offset + i] !== 0) return false;
	}
	return true;
}

/**
 * Pure in-process gzip + POSIX ustar/PAX tar validator & parser.
 * - Enforces hard compressed, uncompressed, and entry-count limits (blocks gzip bombs).
 * - Strictly allowlists regular files and directories (rejects symlinks, hardlinks, device nodes, FIFOs).
 * - Rejects absolute paths, drive letters, NUL bytes, and `..` segments.
 */
export async function parseSafeTarGz(compressed: Uint8Array, limits?: SafeTarLimits): Promise<SafeTarEntry[]> {
	const maxCompressed = limits?.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES;
	const maxUncompressed = limits?.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
	const maxEntries = limits?.maxEntries ?? DEFAULT_MAX_TAR_ENTRIES;

	if (compressed.byteLength === 0) return [];
	if (compressed.byteLength > maxCompressed) {
		throw new Error(`Archive exceeds ${Math.round(maxCompressed / (1024 * 1024))} MiB compressed limit.`);
	}

	const tarBytes = await gunzipBounded(compressed, maxUncompressed);
	const entries: SafeTarEntry[] = [];
	let offset = 0;
	let pendingPaxPath: string | null = null;
	let pendingGnuLongName: string | null = null;

	while (offset + 512 <= tarBytes.byteLength) {
		if (isZeroBlock(tarBytes, offset)) {
			offset += 512;
			continue;
		}
		const header = tarBytes.subarray(offset, offset + 512);
		const nameField = readTarString(header, 0, 100);
		const mode = readTarOctal(header, 100, 8);
		const size = readTarOctal(header, 124, 12);
		const typeFlag = String.fromCharCode(header[156] ?? 0);
		const prefix = readTarString(header, 345, 155);

		offset += 512;
		const paddedSize = Math.ceil(size / 512) * 512;
		if (offset + size > tarBytes.byteLength) {
			throw new Error("Truncated tar archive entry.");
		}
		const content = tarBytes.subarray(offset, offset + size);
		offset += paddedSize;

		if (typeFlag === "x") {
			const pax = parsePaxRecords(content);
			if (typeof pax.path === "string" && pax.path.length > 0) {
				pendingPaxPath = pax.path;
			}
			continue;
		}
		if (typeFlag === "g") {
			continue;
		}
		if (typeFlag === "L") {
			pendingGnuLongName = new TextDecoder().decode(content).replace(/\0+$/, "");
			continue;
		}

		const rawPath = pendingPaxPath ?? pendingGnuLongName ?? (prefix ? `${prefix}/${nameField}` : nameField);
		pendingPaxPath = null;
		pendingGnuLongName = null;

		if (typeFlag === "1" || typeFlag === "2" || typeFlag === "3" || typeFlag === "4" || typeFlag === "6") {
			throw new Error("Refusing to extract archive containing links or device nodes.");
		}
		if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5") {
			throw new Error(`Unsupported tar entry type '${typeFlag}'.`);
		}

		// Skip root directory placeholder "."
		const trimmedRaw = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
		if (typeFlag === "5" && (trimmedRaw === "." || trimmedRaw === "./" || trimmedRaw === "")) {
			continue;
		}

		const safePath = normalizeSafeTarPath(rawPath);
		if (!safePath) {
			throw new Error(`Unsafe archive path rejected: ${rawPath}`);
		}

		if (limits?.allowPath && typeFlag !== "5" && !limits.allowPath(safePath)) {
			continue;
		}

		entries.push({
			path: safePath,
			kind: typeFlag === "5" ? "dir" : "file",
			mode,
			content: typeFlag === "5" ? new Uint8Array() : new Uint8Array(content),
		});
		if (entries.length > maxEntries) {
			throw new Error(`Archive exceeds maximum entry limit (${maxEntries}).`);
		}
	}

	return entries;
}

export async function parseSafeTarGzBase64(tarGzBase64: string, limits?: SafeTarLimits): Promise<SafeTarEntry[]> {
	const raw = Buffer.from(tarGzBase64, "base64");
	return await parseSafeTarGz(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), limits);
}

async function ensureDirNoSymlinks(rootDir: string, relDir: string, dirMode: number): Promise<string> {
	const resolvedRoot = path.resolve(rootDir);
	await fs.mkdir(resolvedRoot, { recursive: true, mode: dirMode });
	const realRoot = await fs.realpath(resolvedRoot);
	if (!relDir) return realRoot;
	const parts = relDir.split("/").filter(Boolean);
	let current = realRoot;
	for (const part of parts) {
		current = path.join(current, part);
		try {
			const st = await fs.lstat(current);
			if (st.isSymbolicLink()) {
				throw new Error(`Refusing to traverse symlink inside target directory: ${part}`);
			}
			if (!st.isDirectory()) {
				throw new Error(`Path component is not a directory: ${part}`);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				await fs.mkdir(current, { mode: dirMode });
			} else {
				throw err;
			}
		}
	}
	return current;
}

/**
 * Safely extract validated tar entries into `targetDir` with:
 * - Component-by-component `lstat` symlink refusal (blocks pre-existing symlink escape).
 * - `O_NOFOLLOW` file writes (prevents symlink TOCTOU).
 * - Safe mode normalization (never preserves setuid/setgid or foreign ownership).
 */
export async function extractSafeTarEntries(
	entries: readonly SafeTarEntry[],
	targetDir: string,
	options?: { privateMode?: boolean; onlyIfMissing?: boolean },
): Promise<number> {
	const privateMode = options?.privateMode === true;
	const dirMode = privateMode ? 0o700 : 0o755;
	let written = 0;

	await ensureDirNoSymlinks(targetDir, "", dirMode);

	for (const entry of entries) {
		if (entry.kind === "dir") {
			await ensureDirNoSymlinks(targetDir, entry.path, dirMode);
			continue;
		}
		const slash = entry.path.lastIndexOf("/");
		const relDir = slash === -1 ? "" : entry.path.slice(0, slash);
		const fileName = slash === -1 ? entry.path : entry.path.slice(slash + 1);
		const parentAbs = await ensureDirNoSymlinks(targetDir, relDir, dirMode);
		const destPath = path.join(parentAbs, fileName);

		try {
			const existing = await fs.lstat(destPath);
			if (existing.isSymbolicLink()) {
				throw new Error(`Refusing to overwrite symlink: ${entry.path}`);
			}
			if (options?.onlyIfMissing) continue;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}

		const execBit = !privateMode && (entry.mode & 0o111) !== 0;
		const fileMode = privateMode ? 0o600 : execBit ? 0o755 : 0o644;
		const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
		const handle = await fs.open(destPath, flags, fileMode);
		try {
			await handle.writeFile(entry.content);
			await handle.chmod(fileMode);
		} finally {
			await handle.close();
		}
		written += 1;
	}
	return written;
}

export async function extractSafeTarGzBase64(
	tarGzBase64: string,
	targetDir: string,
	options?: SafeTarLimits & { privateMode?: boolean; onlyIfMissing?: boolean },
): Promise<number> {
	const entries = await parseSafeTarGzBase64(tarGzBase64, options);
	return await extractSafeTarEntries(entries, targetDir, options);
}
