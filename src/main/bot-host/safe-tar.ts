import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { createGunzip, gzip, gzipSync } from "node:zlib";

const gzipAsync = promisify(gzip);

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
const ALLOWED_AGENT_SEED_SKILL_RE = /^(?:skills|managed-skills)\/[a-zA-Z0-9._-]+\/.+$/;
const ALLOWED_AGENT_SEED_PLUGIN_FILES = new Set([
	"omp-plugins/marketplaces.json",
	"omp-plugins/installed_plugins.json",
]);
const ALLOWED_AGENT_SEED_PLUGIN_CACHE_RE =
	/^omp-plugins\/cache\/(?:plugins\/[a-zA-Z0-9._-]+\/.+|marketplaces\/[a-zA-Z0-9._-]+\/marketplace\.json)$/;

export function isAllowedAgentSeedPath(relPath: string): boolean {
	if (ALLOWED_AGENT_SEED_ROOT_FILES.has(relPath)) return true;
	if (ALLOWED_AGENT_SEED_PLUGIN_FILES.has(relPath)) return true;
	if (ALLOWED_AGENT_SEED_SKILL_RE.test(relPath)) return true;
	return ALLOWED_AGENT_SEED_PLUGIN_CACHE_RE.test(relPath);
}

export function normalizeSafeTarPath(raw: string): string | null {
	if (!raw || raw.includes("\0") || raw.includes("\n") || raw.includes("\r")) return null;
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
	const decoder = new TextDecoder("utf-8", { fatal: false });
	const records: Record<string, string> = {};
	let pos = 0;
	while (pos < data.byteLength) {
		let spaceIdx = pos;
		while (spaceIdx < data.byteLength && data[spaceIdx] !== 0x20) spaceIdx += 1;
		if (spaceIdx >= data.byteLength) {
			throw new Error("Malformed PAX extended header record.");
		}
		const lenStr = decoder.decode(data.subarray(pos, spaceIdx));
		if (!/^\d+$/.test(lenStr)) {
			throw new Error("Invalid PAX record length.");
		}
		const len = Number.parseInt(lenStr, 10);
		if (!Number.isInteger(len) || len <= spaceIdx - pos + 1 || pos + len > data.byteLength) {
			throw new Error("Out-of-bounds PAX record length.");
		}
		let recordEnd = pos + len;
		if (data[recordEnd - 1] === 0x0a) recordEnd -= 1;
		const line = decoder.decode(data.subarray(spaceIdx + 1, recordEnd));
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
	let pendingPaxSize: number | null = null;
	let pendingGnuLongName: string | null = null;

	while (offset + 512 <= tarBytes.byteLength) {
		if (isZeroBlock(tarBytes, offset)) {
			offset += 512;
			continue;
		}
		const header = tarBytes.subarray(offset, offset + 512);
		const nameField = readTarString(header, 0, 100);
		const mode = readTarOctal(header, 100, 8);
		const headerSize = readTarOctal(header, 124, 12);
		const typeFlag = String.fromCharCode(header[156] ?? 0);
		const prefix = readTarString(header, 345, 155);

		if (pendingPaxSize !== null && typeFlag !== "x" && typeFlag !== "L" && pendingPaxSize !== headerSize) {
			throw new Error("Refusing tar archive with mismatched PAX size override.");
		}
		const size = pendingPaxSize !== null && typeFlag !== "x" && typeFlag !== "L" ? pendingPaxSize : headerSize;

		offset += 512;
		const paddedSize = Math.ceil(size / 512) * 512;
		if (offset + size > tarBytes.byteLength) {
			throw new Error("Truncated tar archive entry.");
		}
		const content = tarBytes.subarray(offset, offset + size);
		offset += paddedSize;

		if (typeFlag === "x") {
			const pax = parsePaxRecords(content);
			if (pax.linkpath !== undefined) {
				throw new Error("Refusing to extract archive containing PAX linkpath headers.");
			}
			if (pax.size !== undefined) {
				if (!/^\d+$/.test(pax.size)) {
					throw new Error("Invalid PAX size header.");
				}
				const parsedPaxSize = Number.parseInt(pax.size, 10);
				if (!Number.isSafeInteger(parsedPaxSize) || parsedPaxSize < 0) {
					throw new Error("Invalid PAX size header.");
				}
				pendingPaxSize = parsedPaxSize;
			}
			if (typeof pax.path === "string" && pax.path.length > 0) {
				pendingPaxPath = pax.path;
			}
			continue;
		}
		if (typeFlag === "g") {
			throw new Error("Refusing tar archive containing PAX global extended headers.");
		}
		if (typeFlag === "L") {
			pendingGnuLongName = new TextDecoder().decode(content).replace(/\0+$/, "");
			continue;
		}

		const rawPath = pendingPaxPath ?? pendingGnuLongName ?? (prefix ? `${prefix}/${nameField}` : nameField);
		pendingPaxPath = null;
		pendingPaxSize = null;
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

		if (limits?.allowPath) {
			if (typeFlag === "5" || !limits.allowPath(safePath)) {
				continue;
			}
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

		const hasExec = (entry.mode & 0o111) !== 0;
		const fileMode = privateMode ? (hasExec ? 0o700 : 0o600) : hasExec ? 0o755 : 0o644;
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

function writeTarHeaderBlock(
	nameBytes: Uint8Array,
	prefixBytes: Uint8Array,
	mode: number,
	size: number,
	typeFlag: string,
): Uint8Array {
	const header = new Uint8Array(512);
	const encoder = new TextEncoder();
	const writeAscii = (offset: number, length: number, value: string) => {
		const encoded = encoder.encode(value);
		header.set(encoded.subarray(0, length), offset);
	};
	const writeOctal = (offset: number, length: number, value: number) => {
		const octal = Math.max(0, Math.floor(value))
			.toString(8)
			.padStart(length - 1, "0");
		writeAscii(offset, length - 1, octal.slice(-(length - 1)));
		header[offset + length - 1] = 0;
	};
	header.set(nameBytes.subarray(0, 100), 0);
	writeOctal(100, 8, mode & 0o777);
	writeOctal(108, 8, 0);
	writeOctal(116, 8, 0);
	writeOctal(124, 12, size);
	writeOctal(136, 12, Math.floor(Date.now() / 1000));
	// Checksum field filled with spaces during computation.
	header.fill(0x20, 148, 156);
	header[156] = typeFlag.charCodeAt(0);
	writeAscii(257, 6, "ustar\0");
	writeAscii(263, 2, "00");
	if (prefixBytes.byteLength > 0) {
		header.set(prefixBytes.subarray(0, 155), 345);
	}
	let checksum = 0;
	for (let i = 0; i < 512; i += 1) checksum += header[i]!;
	const chk = checksum.toString(8).padStart(6, "0");
	writeAscii(148, 6, chk);
	header[154] = 0;
	header[155] = 0x20;
	return header;
}

function buildPaxPathRecord(entryPath: string): Uint8Array {
	const encoder = new TextEncoder();
	const tail = encoder.encode(` path=${entryPath}\n`);
	let totalLen = tail.byteLength + 1;
	for (;;) {
		const lenPrefix = encoder.encode(String(totalLen));
		const nextTotal = lenPrefix.byteLength + tail.byteLength;
		if (nextTotal === totalLen) {
			const out = new Uint8Array(totalLen);
			out.set(lenPrefix, 0);
			out.set(tail, lenPrefix.byteLength);
			return out;
		}
		totalLen = nextTotal;
	}
}

function buildSafeTarBytes(entries: readonly SafeTarEntry[]): Uint8Array {
	const encoder = new TextEncoder();
	const chunks: Uint8Array[] = [];
	const padTo512 = (bytes: Uint8Array) => {
		chunks.push(bytes);
		const rem = bytes.byteLength % 512;
		if (rem !== 0) chunks.push(new Uint8Array(512 - rem));
	};

	for (const entry of entries) {
		const safePath = normalizeSafeTarPath(entry.path);
		if (!safePath) throw new Error(`Unsafe archive path rejected: ${entry.path}`);
		const isDir = entry.kind === "dir";
		const tarPath = isDir ? `${safePath}/` : safePath;
		const pathBytes = encoder.encode(tarPath);
		const safeMode = isDir ? 0o755 : (entry.mode & 0o111) !== 0 ? 0o755 : 0o644;

		if (pathBytes.byteLength > 100) {
			const paxBody = buildPaxPathRecord(tarPath);
			const paxName = encoder.encode("PaxHeaders/entry");
			chunks.push(writeTarHeaderBlock(paxName, new Uint8Array(0), 0o644, paxBody.byteLength, "x"));
			padTo512(paxBody);
		}

		const fallbackName = pathBytes.byteLength <= 100 ? pathBytes : pathBytes.subarray(0, 100);
		const body = isDir ? new Uint8Array(0) : entry.content;
		chunks.push(writeTarHeaderBlock(fallbackName, new Uint8Array(0), safeMode, body.byteLength, isDir ? "5" : "0"));
		if (body.byteLength > 0) padTo512(body);
	}

	// End-of-archive marker (two 512-byte zero blocks).
	chunks.push(new Uint8Array(1024));
	const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const tar = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		tar.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return tar;
}

/**
 * Repack validated `SafeTarEntry` items into a clean POSIX ustar/PAX `.tar.gz` archive
 * containing only regular files and directories (never forwarding untrusted raw tar headers).
 */
export function buildSafeTarGz(entries: readonly SafeTarEntry[]): Uint8Array {
	const gz = gzipSync(buildSafeTarBytes(entries), { level: 6 });
	return new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength);
}

/**
 * Async libuv-threadpool variant of `buildSafeTarGz` so large workspace/seed
 * repacks never block the main event loop.
 */
export async function buildSafeTarGzAsync(entries: readonly SafeTarEntry[]): Promise<Uint8Array> {
	const gz = await gzipAsync(buildSafeTarBytes(entries), { level: 6 });
	return new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength);
}

export async function extractSafeTarGzBase64(
	tarGzBase64: string,
	targetDir: string,
	options?: SafeTarLimits & { privateMode?: boolean; onlyIfMissing?: boolean },
): Promise<number> {
	const entries = await parseSafeTarGzBase64(tarGzBase64, options);
	return await extractSafeTarEntries(entries, targetDir, options);
}
