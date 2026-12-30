import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { gzip, gzipSync } from "node:zlib";

const gzipAsync = promisify(gzip);

import type {
	BotMigrationBotRecord,
	BotMigrationBundle,
	BotMigrationExportOptions,
	BotMigrationGroupRecord,
	BotMigrationMemoryRecord,
	BotMigrationMessageRecord,
	BotMigrationRoutineRecord,
	BotProfile,
} from "../../shared/bot-protocol";
import { buildLocalAgentSeedDetailed } from "./agent-seed";
import type { LocalBotStore } from "./store";

const DEFAULT_MAX_WORKSPACE_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_WORKSPACE_FILES = 1_000;
const MAX_SINGLE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_ARCHIVE_BASE64_BYTES = 32 * 1024 * 1024;
/** Stay well below server MAX_MIGRATION_BODY_BYTES (50 MiB) after JSON metadata overhead. */
const MAX_TOTAL_BUNDLE_BASE64_BYTES = 44 * 1024 * 1024;

const EXCLUDED_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	"coverage",
	"htmlcov",
	".next",
	".nuxt",
	".svelte-kit",
	".astro",
	".parcel-cache",
	".cache",
	".playwright",
	"browser-profile",
	".bun",
	"out",
	"target",
	"Pods",
	".gradle",
	".turbo",
	"tmp",
	".tmp",
	"logs",
	".ssh",
	".aws",
	".gnupg",
	".omp",
	".kube",
	".docker",
]);

const EXCLUDED_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx|kdbx))$/i;

interface TarEntry {
	relPath: string;
	content: Buffer;
	mtimeSec: number;
	mode?: number;
}

function writeTarOctal(buf: Buffer, offset: number, length: number, value: number): void {
	const octal = Math.max(0, Math.floor(value)).toString(8);
	const padded = octal.padStart(length - 1, "0").slice(-(length - 1));
	buf.write(padded, offset, length - 1, "ascii");
	buf[offset + length - 1] = 0;
}

function splitUstarName(relPath: string): { name: string; prefix: string } | null {
	const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
	if (!clean || clean.includes("\0")) return null;
	const segments = clean.split("/");
	if (segments.some(seg => !seg || seg === "." || seg === "..")) return null;
	if (Buffer.byteLength(clean, "utf8") <= 100) {
		return { name: clean, prefix: "" };
	}
	// Scan all '/' split positions for any valid ustar prefix (<=155B) + name (<=100B).
	for (let idx = clean.indexOf("/"); idx !== -1; idx = clean.indexOf("/", idx + 1)) {
		const prefix = clean.slice(0, idx);
		const name = clean.slice(idx + 1);
		if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
			return { name, prefix };
		}
	}
	return null;
}

function buildEntriesTarBuffer(entries: readonly TarEntry[]): Buffer {
	const chunks: Buffer[] = [];
	for (const entry of entries) {
		const split = splitUstarName(entry.relPath);
		if (!split) continue;
		const header = Buffer.alloc(512, 0);
		header.write(split.name, 0, 100, "utf8");
		writeTarOctal(header, 100, 8, entry.mode ?? 0o644);
		writeTarOctal(header, 108, 8, 0);
		writeTarOctal(header, 116, 8, 0);
		writeTarOctal(header, 124, 12, entry.content.byteLength);
		writeTarOctal(header, 136, 12, entry.mtimeSec);
		header.fill(0x20, 148, 156);
		header[156] = 0x30;
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		if (split.prefix) {
			header.write(split.prefix, 345, 155, "utf8");
		}
		let checksum = 0;
		for (let i = 0; i < 512; i += 1) {
			checksum += header[i]!;
		}
		writeTarOctal(header, 148, 7, checksum);
		header[155] = 0x20;

		chunks.push(header);
		chunks.push(entry.content);
		const rem = entry.content.byteLength % 512;
		if (rem !== 0) {
			chunks.push(Buffer.alloc(512 - rem, 0));
		}
	}
	chunks.push(Buffer.alloc(1024, 0));
	return Buffer.concat(chunks);
}

export function packEntriesTarGz(entries: readonly TarEntry[]): Buffer {
	return gzipSync(buildEntriesTarBuffer(entries), { level: 6 });
}

export async function packEntriesTarGzAsync(entries: readonly TarEntry[]): Promise<Buffer> {
	return await gzipAsync(buildEntriesTarBuffer(entries), { level: 6 });
}

export async function packWorkspaceDirTarGzBase64(
	workspaceDir: string,
	options?: { maxBytes?: number; maxFiles?: number },
): Promise<{ base64: string | null; fileCount: number; skippedCount: number; truncated: boolean }> {
	const maxBytes = options?.maxBytes ?? DEFAULT_MAX_WORKSPACE_BYTES;
	const maxFiles = options?.maxFiles ?? DEFAULT_MAX_WORKSPACE_FILES;
	const entries: TarEntry[] = [];
	let totalBytes = 0;
	let skippedCount = 0;
	let truncated = false;

	const rootResolved = path.resolve(workspaceDir);
	try {
		const st = await fs.stat(rootResolved);
		if (!st.isDirectory()) return { base64: null, fileCount: 0, skippedCount: 0, truncated: false };
	} catch {
		return { base64: null, fileCount: 0, skippedCount: 0, truncated: false };
	}

	const MAX_SKIPPED_COUNT_SCAN = 10_000;
	// Breadth-first traversal so root scripts/configs are always packed before deep subdirectories,
	// with root-level `attachments/` deferred to the end so old uploads cannot crowd out scripts.
	const queue: Array<{ dir: string; relPrefix: string }> = [{ dir: rootResolved, relPrefix: "" }];
	const deferredQueue: Array<{ dir: string; relPrefix: string }> = [];

	const processNextDir = async (dir: string, relPrefix: string): Promise<void> => {
		let dirents: Dirent[];
		try {
			dirents = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		dirents.sort((a, b) => a.name.localeCompare(b.name));
		const childDirs: Array<{ dir: string; relPrefix: string }> = [];
		for (const dirent of dirents) {
			if (skippedCount >= MAX_SKIPPED_COUNT_SCAN) break;
			if (dirent.isSymbolicLink()) continue;
			const fullPath = path.join(dir, dirent.name);
			const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
			if (dirent.isDirectory()) {
				if (EXCLUDED_DIRS.has(dirent.name)) continue;
				if (!relPrefix && dirent.name === "attachments") {
					deferredQueue.push({ dir: fullPath, relPrefix: relPath });
				} else {
					childDirs.push({ dir: fullPath, relPrefix: relPath });
				}
				continue;
			}
			if (!dirent.isFile() || EXCLUDED_FILES.has(dirent.name) || SENSITIVE_FILE_RE.test(dirent.name)) continue;
			if (entries.length >= maxFiles || totalBytes >= maxBytes) {
				truncated = true;
				skippedCount += 1;
				continue;
			}
			if (!splitUstarName(relPath)) {
				skippedCount += 1;
				continue;
			}
			try {
				const st = await fs.lstat(fullPath);
				if (st.isSymbolicLink() || !st.isFile()) continue;
				if (st.size > MAX_SINGLE_FILE_BYTES) {
					skippedCount += 1;
					continue;
				}
				if (totalBytes + st.size > maxBytes) {
					truncated = true;
					skippedCount += 1;
					continue;
				}
				const content = await fs.readFile(fullPath);
				if (content.byteLength > MAX_SINGLE_FILE_BYTES) {
					skippedCount += 1;
					continue;
				}
				if (totalBytes + content.byteLength > maxBytes) {
					truncated = true;
					skippedCount += 1;
					continue;
				}
				totalBytes += content.byteLength;
				const mode = (st.mode & 0o111) !== 0 ? 0o755 : 0o644;
				entries.push({
					relPath,
					content,
					mtimeSec: Math.floor((st.mtimeMs || Date.now()) / 1000),
					mode,
				});
			} catch {
				// skip unreadable files and surface accurately in warnings
				skippedCount += 1;
			}
		}
		for (const child of childDirs) {
			queue.push(child);
		}
	};

	while (skippedCount < MAX_SKIPPED_COUNT_SCAN && (queue.length > 0 || deferredQueue.length > 0)) {
		const next = queue.length > 0 ? queue.shift()! : deferredQueue.shift()!;
		await processNextDir(next.dir, next.relPrefix);
	}
	if (entries.length === 0) return { base64: null, fileCount: 0, skippedCount, truncated };
	return {
		base64: (await packEntriesTarGzAsync(entries)).toString("base64"),
		fileCount: entries.length,
		skippedCount,
		truncated,
	};
}

async function isInsideManagedRoot(dirPath: string, managedRoot: string): Promise<boolean> {
	const resolvedDir = path.resolve(dirPath);
	const resolvedRoot = path.resolve(managedRoot);
	const lexicalOk = resolvedDir === resolvedRoot || resolvedDir.startsWith(`${resolvedRoot}${path.sep}`);
	if (!lexicalOk) return false;
	try {
		const [realDir, realRoot] = await Promise.all([fs.realpath(resolvedDir), fs.realpath(resolvedRoot)]);
		return realDir === realRoot || realDir.startsWith(`${realRoot}${path.sep}`);
	} catch {
		return lexicalOk;
	}
}

export async function buildLocalMigrationBundle(
	store: LocalBotStore,
	getWorkspaceDir: (bot: BotProfile) => string,
	options?: BotMigrationExportOptions & { managedWorkRoot?: string; agentDir?: string },
): Promise<BotMigrationBundle> {
	const includeWorkspaces = options?.includeWorkspaces !== false;
	const includeAgentSeed = options?.includeAgentSeed !== false;
	const includeMessages = options?.includeMessages === true;
	const maxMessagesPerBot = Number.isFinite(options?.maxMessagesPerBot)
		? Math.max(1, Math.min(200, Math.floor(options!.maxMessagesPerBot!)))
		: 80;
	const filterIds = Array.isArray(options?.botIds) && options.botIds.length > 0 ? new Set(options.botIds) : null;
	const warnings: string[] = [];

	const allBots = store.listBots();
	const selectedBots = filterIds ? allBots.filter(b => filterIds.has(b.id)) : allBots;
	const selectedBotIds = new Set(selectedBots.map(b => b.id));

	const bots: BotMigrationBotRecord[] = await Promise.all(
		selectedBots.map(async b => {
			const wsDir = getWorkspaceDir(b);
			const includeSourceWs =
				!options?.managedWorkRoot || (await isInsideManagedRoot(wsDir, options.managedWorkRoot));
			const record: BotMigrationBotRecord & { fallbackModels?: string[] } = {
				sourceBotId: b.id,
				...(includeSourceWs ? { sourceWorkspaceDir: path.resolve(wsDir) } : {}),
				name: b.name,
				...(b.role !== undefined ? { role: b.role } : {}),
				avatar: b.avatar,
				...(b.avatarShape ? { avatarShape: b.avatarShape } : {}),
				...(b.avatarColor ? { avatarColor: b.avatarColor } : {}),
				instructions: b.instructions,
				model: b.model,
				...(b.fallbackModels && b.fallbackModels.length > 0 ? { fallbackModels: [...b.fallbackModels] } : {}),
				isMain: b.isMain,
				approvalMode: b.approvalMode ?? "inherit",
				...(b.actMode ? { actMode: b.actMode } : {}),
				...(b.computerEnabled !== undefined ? { computerEnabled: b.computerEnabled } : {}),
				...(b.computerTakeover ? { computerTakeover: b.computerTakeover } : {}),
				...(b.crossInstance !== undefined ? { crossInstance: b.crossInstance } : {}),
				...(b.approvalTimeoutSec !== undefined ? { approvalTimeoutSec: b.approvalTimeoutSec } : {}),
				...(b.dailyBudgetUsd !== undefined ? { dailyBudgetUsd: b.dailyBudgetUsd } : {}),
				...(b.maxRunCostUsd !== undefined ? { maxRunCostUsd: b.maxRunCostUsd } : {}),
				...(b.section !== undefined ? { section: b.section } : {}),
				...(b.pinned !== undefined ? { pinned: b.pinned } : {}),
				...(b.parentBotId ? { parentBotId: b.parentBotId } : {}),
				...(b.ephemeral ? { ephemeral: true } : {}),
			};
			return record;
		}),
	);

	const selectedGroups = store.listGroups().filter(g => g.memberIds.some(memberId => selectedBotIds.has(memberId)));
	const selectedGroupIds = new Set(selectedGroups.map(g => g.id));
	const groups: BotMigrationGroupRecord[] = selectedGroups.map(g => ({
		sourceGroupId: g.id,
		name: g.name,
		memberSourceBotIds: g.memberIds.filter(id => selectedBotIds.has(id)),
		notice: g.notice,
		mode: g.mode,
		adminSourceBotId: g.adminBotId && selectedBotIds.has(g.adminBotId) ? g.adminBotId : null,
		...(g.section !== undefined ? { section: g.section } : {}),
		...(g.pinned !== undefined ? { pinned: g.pinned } : {}),
	}));

	const routines: BotMigrationRoutineRecord[] = store
		.listRoutines()
		.filter(r => selectedBotIds.has(r.botId))
		.map(r => ({
			sourceRoutineId: r.id,
			sourceBotId: r.botId,
			name: r.name,
			prompt: r.prompt,
			schedule: r.schedule,
			enabled: r.enabled,
			...(r.mode ? { mode: r.mode } : {}),
			...(r.precheckCommand !== undefined ? { precheckCommand: r.precheckCommand } : {}),
			...(r.model !== undefined ? { model: r.model } : {}),
			...(r.gateModel !== undefined ? { gateModel: r.gateModel } : {}),
			...(r.suppressNoop !== undefined ? { suppressNoop: r.suppressNoop } : {}),
			...(r.misfirePolicy ? { misfirePolicy: r.misfirePolicy } : {}),
		}));

	const memories: BotMigrationMemoryRecord[] = store
		.listMemories({ limit: 5000 })
		.filter(m => {
			if (m.scope === "user" || m.scope === "team") return true;
			if (m.scope === "bot") return selectedBotIds.has(m.scopeId);
			if (m.scope === "group") return selectedGroupIds.has(m.scopeId);
			return false;
		})
		.map(m => ({
			scope: m.scope,
			scopeId: m.scopeId,
			kind: m.kind,
			content: m.content,
			pinned: m.pinned,
			author: m.author,
		}));

	let messages: BotMigrationMessageRecord[] | undefined;
	if (includeMessages) {
		const collected: BotMigrationMessageRecord[] = [];
		for (const bot of selectedBots) {
			const recent = store.listMessages(bot.id, maxMessagesPerBot);
			for (const msg of recent) {
				if (!msg.content.trim()) continue;
				collected.push({
					sourceBotId: bot.id,
					role: msg.role,
					content: msg.content,
					createdAt: msg.createdAt,
				});
			}
		}
		if (collected.length > 0) messages = collected;
	}

	// Build the agent seed archive BEFORE workspace archives so its size is accounted for in the
	// combined HTTP body budget (< 50 MiB server limit) and warnings surface cleanly.
	let agentSeedTarGzBase64: string | null | undefined;
	if (includeAgentSeed) {
		const seedRes = await buildLocalAgentSeedDetailed(options?.agentDir, {
			includeMcpSecrets: true,
			includePlugins: true,
		});
		for (const w of seedRes.warnings) warnings.push(w);
		if (seedRes.skippedSealedProviders.length > 0) {
			const sealedSet = new Set(seedRes.skippedSealedProviders.map(p => p.toLowerCase()));
			const affectedBots = selectedBots
				.filter(b => {
					const rawModel = b.model?.trim() ?? "";
					const slash = rawModel.indexOf("/");
					return slash > 0 && sealedSet.has(rawModel.slice(0, slash).toLowerCase());
				})
				.map(b => `${b.name} (${b.model})`);
			if (affectedBots.length > 0) {
				warnings.push(
					`Bots using machine-sealed credentials must be re-authenticated on the remote host: ${affectedBots.join(", ")}.`,
				);
			}
		}
		if (seedRes.base64 && seedRes.base64.length > MAX_TOTAL_BUNDLE_BASE64_BYTES) {
			warnings.push(
				"Agent seed archive exceeded the 44 MB migration transfer limit and was skipped (consider cleaning large plugin caches).",
			);
		} else {
			agentSeedTarGzBase64 = seedRes.base64;
		}
	}

	let workspaceArchives: Record<string, string> | undefined;
	if (includeWorkspaces) {
		const archives: Record<string, string> = {};
		const seedBytes = agentSeedTarGzBase64?.length ?? 0;
		const workspaceBudget = Math.max(
			0,
			Math.min(MAX_TOTAL_ARCHIVE_BASE64_BYTES, MAX_TOTAL_BUNDLE_BASE64_BYTES - seedBytes),
		);
		let totalB64Bytes = 0;
		for (const bot of selectedBots) {
			const dir = getWorkspaceDir(bot);
			if (options?.managedWorkRoot && !(await isInsideManagedRoot(dir, options.managedWorkRoot))) {
				warnings.push(`Skipped workspace for "${bot.name}": points to an external local folder (${dir}).`);
				continue;
			}
			const packed = await packWorkspaceDirTarGzBase64(dir);
			if (packed.truncated || packed.skippedCount > 0) {
				warnings.push(
					`Workspace for "${bot.name}" partially packed (${packed.fileCount} files; ${packed.skippedCount} skipped/truncated).`,
				);
			}
			if (packed.base64) {
				if (totalB64Bytes + packed.base64.length > workspaceBudget) {
					warnings.push(
						`Skipped workspace for "${bot.name}": total migration bundle reached the transfer size limit.`,
					);
					continue;
				}
				archives[bot.id] = packed.base64;
				totalB64Bytes += packed.base64.length;
			}
		}
		if (Object.keys(archives).length > 0) {
			workspaceArchives = archives;
		}
	}

	return {
		version: 1,
		exportedAt: Date.now(),
		workspaceSettings: store.getWorkspaceSettings(),
		bots,
		groups,
		routines,
		memories,
		...(messages ? { messages } : {}),
		...(workspaceArchives ? { workspaceArchives } : {}),
		...(agentSeedTarGzBase64 ? { agentSeedTarGzBase64 } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
	};
}
