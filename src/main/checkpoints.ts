/**
 * Lightweight workspace file checkpoints for per-turn rollback.
 * - Seeds a throwaway `GIT_INDEX_FILE` from the repository's index (resolving
 *   worktree index paths via `git rev-parse --git-path index`), then stages or
 *   removes ONLY dirty/untracked paths reported by `git status -z -uall`.
 * - Never walks clean tracked files and never retains full-repo path Sets in memory;
 *   tracked paths are reconstructed on demand during restore via `git ls-tree`.
 * - Scoped strictly to `cp.cwd` (never touching sibling directories outside a
 *   subdirectory workspace or the real `.git/index`).
 * - Deletes post-checkpoint files on restore and handles file↔directory typechanges.
 * - Serializes Git operations per repository root to avoid concurrent write races.
 * - Enforces symlink containment BEFORE any mkdir/write/unlink, caps untracked blob
 *   sizes/counts, and authorizes caller workspaces on list/bind/restore.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { IpcCheckpointSummary, IpcGitOpResult } from "../shared/ipc-types";
import { shellSpawnEnv } from "./shell-env";
import { resolveWithin, toAbsolutePath } from "./workspace-paths";

const execFileAsync = promisify(execFile);

interface CapturedFile {
	relPath: string;
	existed: boolean;
	content?: Buffer;
}

interface StoredCheckpoint {
	id: string;
	sessionKey: string;
	tabId?: string;
	cwd: string;
	repoRoot?: string;
	relSubdir?: string;
	label: string;
	entryId?: string;
	createdAt: number;
	files: CapturedFile[];
	explicitBytes: number;
	gitTree?: string;
	fileCount: number;
	/**
	 * Pre-existing untracked files inside `cwd` that were intentionally skipped
	 * due to byte/count caps at capture time, so restore never deletes them.
	 */
	skippedRelPaths?: string[];
}

const MAX_SESSIONS = 40;
const MAX_CHECKPOINTS_PER_SESSION = 25;
const MAX_TOTAL_CHECKPOINTS = 250;
const MAX_TOTAL_EXPLICIT_BYTES = 128 * 1024 * 1024;
const MAX_EXPLICIT_PATHS = 200;
const MAX_UNTRACKED_STAGE_FILES = 2_000;
const MAX_FILE_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_CHECKPOINT_TOTAL_BYTES = 32 * 1024 * 1024;
const LSTAT_CONCURRENCY = 24;
const GIT_TIMEOUT_MS = 60_000;
const GIT_REV_PARSE_TIMEOUT_MS = 15_000;
const GIT_INDEX_OP_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

const checkpointsBySession = new Map<string, StoredCheckpoint[]>();
let totalStoredCheckpoints = 0;
let totalStoredExplicitBytes = 0;
const repoLocks = new Map<string, Promise<unknown>>();

function withRepoLock<T>(key: string, work: () => Promise<T>): Promise<T> {
	const previous = repoLocks.get(key) ?? Promise.resolve();
	const run = previous.then(work, work);
	const settled = run.then(
		() => {
			if (repoLocks.get(key) === settled) repoLocks.delete(key);
		},
		() => {
			if (repoLocks.get(key) === settled) repoLocks.delete(key);
		},
	);
	repoLocks.set(key, settled);
	return run;
}

async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const results = new Array<R>(items.length);
	let cursor = 0;
	const laneCount = Math.min(Math.max(1, concurrency), items.length);
	const lanes: Promise<void>[] = [];
	for (let lane = 0; lane < laneCount; lane++) {
		lanes.push(
			(async () => {
				while (cursor < items.length) {
					const index = cursor++;
					results[index] = await worker(items[index]!, index);
				}
			})(),
		);
	}
	await Promise.all(lanes);
	return results;
}

function isEnoent(err: unknown): boolean {
	return Boolean(err && typeof err === "object" && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT");
}

function isGitMetadataSegment(segment: string): boolean {
	return segment.toLowerCase().replace(/[. ]+$/, "") === ".git";
}

function touchesGitMetadata(relPath: string): boolean {
	return relPath.split(/[\\/]+/).some(seg => seg.length > 0 && isGitMetadataSegment(seg));
}

async function gitEnv(extra?: Record<string, string>): Promise<NodeJS.ProcessEnv> {
	const shellEnv = await shellSpawnEnv().catch(() => ({}));
	return { ...process.env, ...shellEnv, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...extra };
}

function spawnGitWithStdin(cwd: string, args: string[], env: NodeJS.ProcessEnv, stdinData: Buffer): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const child = spawn("git", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	let stdout = "";
	let stderr = "";
	let settled = false;
	const finish = (err: Error | null, out?: string) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		if (err) reject(err);
		else resolve(out ?? "");
	};
	const timer = setTimeout(() => {
		child.kill("SIGKILL");
		finish(new Error("git command timed out"));
	}, GIT_TIMEOUT_MS);
	child.stdout.on("data", chunk => {
		stdout += String(chunk);
	});
	child.stderr.on("data", chunk => {
		stderr += String(chunk);
	});
	child.stdin.on("error", () => {});
	child.on("error", err => finish(err));
	child.on("close", code => {
		if (code === 0) finish(null, stdout);
		else finish(new Error((stderr || stdout || `git exited with code ${code}`).trim()));
	});
	child.stdin.end(stdinData);
	return promise;
}

function encodeNullSeparated(paths: Iterable<string>): Buffer {
	const parts: string[] = [];
	for (const p of paths) {
		if (p) parts.push(p);
	}
	return Buffer.from(parts.length > 0 ? `${parts.join("\0")}\0` : "", "utf8");
}

/**
 * Verify that the nearest existing ancestor of `targetAbs` resolves inside `root`
 * via `realpath`, BEFORE any `fs.mkdir` call can traverse a symlinked directory.
 */
async function ensureParentInsideRoot(root: string, targetAbs: string): Promise<string | null> {
	const parentDir = path.dirname(targetAbs);
	let probe = parentDir;
	while (true) {
		try {
			const realProbe = await fs.realpath(probe);
			if (!resolveWithin(root, realProbe)) return null;
			const tail = path.relative(probe, parentDir);
			const canonicalParent = path.resolve(realProbe, tail);
			if (!resolveWithin(root, canonicalParent)) return null;
			if (tail) await fs.mkdir(canonicalParent, { recursive: true });
			const finalParent = await fs.realpath(canonicalParent);
			return resolveWithin(root, finalParent) ? finalParent : null;
		} catch (cause) {
			if (!isEnoent(cause)) return null;
			const up = path.dirname(probe);
			if (up === probe) return null;
			probe = up;
		}
	}
}

async function listScopedRepoFiles(repoRoot: string, relSubdir: string, env: NodeJS.ProcessEnv): Promise<string[]> {
	const args = [
		"--no-optional-locks",
		"--literal-pathspecs",
		"ls-files",
		"--cached",
		"--others",
		"--exclude-standard",
		"-z",
	];
	if (relSubdir) args.push("--", relSubdir);
	const { stdout } = await execFileAsync("git", args, {
		cwd: repoRoot,
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: GIT_MAX_BUFFER_BYTES,
		env,
		windowsHide: true,
	});
	const unique = new Set<string>();
	for (const entry of stdout.split("\0")) {
		if (!entry) continue;
		const posix = entry.replace(/\\/g, "/");
		if (touchesGitMetadata(posix)) continue;
		if (relSubdir && posix !== relSubdir && !posix.startsWith(`${relSubdir}/`)) continue;
		unique.add(posix);
	}
	return [...unique];
}

interface DirtyCandidate {
	rel: string;
	y: string;
	untracked: boolean;
	unmerged: boolean;
}

/**
 * Parse `git status --porcelain=v1 -z -uall` output against `tmpIndex`, returning
 * ONLY entries where the working tree diverges from `tmpIndex` (or unmerged entries).
 */
function parseDirtyPorcelainZ(statusOut: string, relSubdir: string): DirtyCandidate[] {
	const tokens = statusOut.split("\0");
	const dirty: DirtyCandidate[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token || token.length < 4) continue;
		const x = token[0]!;
		const y = token[1]!;
		const rawPath = token.slice(3);
		// In `-z` mode, rename/copy (`R` or `C`) emits a second NUL token for the origin path.
		if (x === "R" || x === "C" || y === "R" || y === "C") {
			i++;
		}
		const unmerged = x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
		const untracked = x === "?" && y === "?";
		// `tmpIndex` already carries staged changes (`X`); skip entries whose worktree matches `tmpIndex`.
		if (!untracked && !unmerged && y === " ") continue;
		const posix = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
		if (!posix || seen.has(posix) || touchesGitMetadata(posix)) continue;
		if (relSubdir && posix !== relSubdir && !posix.startsWith(`${relSubdir}/`)) continue;
		seen.add(posix);
		dirty.push({ rel: posix, y, untracked, unmerged });
	}
	return dirty;
}

/**
 * Read entry count directly from Git's flat index binary header (`DIRC` + u32 version + u32 count)
 * for root workspaces, avoiding spawning an extra `git ls-files` process.
 */
async function readGitIndexEntryCount(indexPath: string): Promise<number | null> {
	let fh: fs.FileHandle | null = null;
	try {
		fh = await fs.open(indexPath, "r");
		const hdr = Buffer.alloc(12);
		const { bytesRead } = await fh.read(hdr, 0, 12, 0);
		if (bytesRead < 12) return 0;
		if (hdr.toString("ascii", 0, 4) !== "DIRC") return null;
		return hdr.readUInt32BE(8);
	} catch (err) {
		if (isEnoent(err)) return 0;
		return null;
	} finally {
		await fh?.close().catch(() => {});
	}
}

async function countScopedIndexedFiles(
	repoRoot: string,
	relSubdir: string,
	tmpIndex: string,
	env: NodeJS.ProcessEnv,
): Promise<number> {
	if (!relSubdir) {
		const headerCount = await readGitIndexEntryCount(tmpIndex);
		if (headerCount !== null) return headerCount;
	}
	const args = ["--literal-pathspecs", "ls-files", "-z"];
	if (relSubdir) args.push("--", relSubdir);
	const { stdout } = await execFileAsync("git", args, {
		cwd: repoRoot,
		timeout: GIT_INDEX_OP_TIMEOUT_MS,
		maxBuffer: GIT_MAX_BUFFER_BYTES,
		encoding: "buffer",
		env,
		windowsHide: true,
	});
	let count = 0;
	for (let i = 0; i < stdout.length; i++) {
		if (stdout[i] === 0) count++;
	}
	return count;
}

/**
 * Reconstruct the blob paths captured in `treeOid` (scoped to `relSubdir`) on demand
 * during restore. Filters `blob` entries only so gitlink submodules (`160000 commit`)
 * are never treated as regular files or deleted as file→dir typechanges.
 */
async function listCapturedTreeBlobs(
	repoRoot: string,
	treeOid: string,
	relSubdir: string,
	env: NodeJS.ProcessEnv,
): Promise<Set<string>> {
	const args = ["--no-optional-locks", "--literal-pathspecs", "ls-tree", "-r", "-z", treeOid];
	if (relSubdir) args.push("--", relSubdir);
	const { stdout } = await execFileAsync("git", args, {
		cwd: repoRoot,
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: GIT_MAX_BUFFER_BYTES,
		env,
		windowsHide: true,
	});
	const paths = new Set<string>();
	for (const record of stdout.split("\0")) {
		if (!record) continue;
		const tabIdx = record.indexOf("\t");
		if (tabIdx === -1) continue;
		const meta = record.slice(0, tabIdx);
		// `<mode> <type> <oid>` — only restore file/symlink blobs, never `160000 commit` submodules.
		if (!meta.includes(" blob ")) continue;
		const posix = record.slice(tabIdx + 1).replace(/\\/g, "/");
		if (!posix || touchesGitMetadata(posix)) continue;
		if (relSubdir && posix !== relSubdir && !posix.startsWith(`${relSubdir}/`)) continue;
		paths.add(posix);
	}
	return paths;
}

/**
 * Snapshot all tracked and bounded non-ignored untracked files under `realCwd`
 * into an orphan Git tree object using a throwaway temporary `GIT_INDEX_FILE`
 * seeded from the repository's real index.
 */
async function gitSnapshotTree(realCwd: string): Promise<
	| {
			repoRoot: string;
			relSubdir: string;
			treeOid: string;
			fileCount: number;
			skippedRelPaths?: string[];
	  }
	| undefined
> {
	const envBase = await gitEnv();
	let repoRoot: string;
	let gitIndexPath: string;
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel", "--git-path", "index"], {
			cwd: realCwd,
			timeout: GIT_REV_PARSE_TIMEOUT_MS,
			env: envBase,
			windowsHide: true,
		});
		const lines = stdout.split(/\r?\n/).filter(Boolean);
		const rawTop = lines[0]?.trim();
		const rawIndex = lines[1]?.trim();
		if (!rawTop || !rawIndex) return undefined;
		repoRoot = await fs.realpath(rawTop).catch(() => rawTop);
		gitIndexPath = path.resolve(realCwd, rawIndex);
	} catch {
		return undefined;
	}

	const rawSubdir = path.relative(repoRoot, realCwd);
	if (rawSubdir.startsWith("..") || path.isAbsolute(rawSubdir)) return undefined;
	const relSubdir = rawSubdir ? rawSubdir.split(path.sep).filter(Boolean).join("/") : "";

	return withRepoLock(repoRoot, async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cp-idx-"));
		const tmpIndex = path.join(tmpDir, "index");
		try {
			const env = { ...envBase, GIT_INDEX_FILE: tmpIndex };
			let seededFromCopy = false;
			try {
				await fs.copyFile(gitIndexPath, tmpIndex);
				seededFromCopy = true;
			} catch (copyErr) {
				if (!isEnoent(copyErr)) throw copyErr;
				// Fresh repo or missing `.git/index` — seed from `HEAD` when a commit exists.
				await execFileAsync("git", ["read-tree", "HEAD"], {
					cwd: repoRoot,
					timeout: GIT_INDEX_OP_TIMEOUT_MS,
					env,
					windowsHide: true,
				}).catch(() => {});
			}

			const statusArgs = ["--no-optional-locks", "--literal-pathspecs", "status", "--porcelain=v1", "-z", "-uall"];
			if (relSubdir) statusArgs.push("--", relSubdir);

			const stageScopedDelta = async (): Promise<string[]> => {
				const { stdout: statusOut } = await execFileAsync("git", statusArgs, {
					cwd: repoRoot,
					timeout: GIT_TIMEOUT_MS,
					maxBuffer: GIT_MAX_BUFFER_BYTES,
					env,
					windowsHide: true,
				});

				const dirty = parseDirtyPorcelainZ(statusOut, relSubdir);
				const statted = await mapConcurrent(dirty, LSTAT_CONCURRENCY, async item => {
					const abs = path.resolve(repoRoot, item.rel);
					if (!resolveWithin(realCwd, abs)) return { item, within: false, stat: null as Stats | null };
					const stat = await fs.lstat(abs).catch(() => null);
					return { item, within: true, stat };
				});

				const toRemove: string[] = [];
				const toStage: string[] = [];
				const skipped: string[] = [];
				let untrackedBytes = 0;
				let untrackedCount = 0;

				for (const { item, within, stat } of statted) {
					if (!within) continue;
					if (!stat) {
						if (!item.untracked) toRemove.push(item.rel);
						continue;
					}
					if (stat.isDirectory()) {
						// Tracked blob replaced on disk by a directory (file -> dir typechange) or unmerged dir.
						if (!item.untracked && (item.y === "T" || item.unmerged)) {
							toRemove.push(item.rel);
						}
						continue;
					}
					if (item.untracked) {
						if (stat.isFile()) {
							if (
								stat.size > MAX_FILE_SNAPSHOT_BYTES ||
								untrackedBytes + stat.size > MAX_CHECKPOINT_TOTAL_BYTES ||
								untrackedCount >= MAX_UNTRACKED_STAGE_FILES
							) {
								skipped.push(item.rel);
								continue;
							}
							untrackedBytes += stat.size;
						} else if (untrackedCount >= MAX_UNTRACKED_STAGE_FILES) {
							skipped.push(item.rel);
							continue;
						}
						untrackedCount++;
						toStage.push(item.rel);
					} else {
						toStage.push(item.rel);
					}
				}

				if (toRemove.length > 0) {
					await spawnGitWithStdin(
						repoRoot,
						[
							"--literal-pathspecs",
							"rm",
							"--cached",
							"-f",
							"--ignore-unmatch",
							"--pathspec-from-file=-",
							"--pathspec-file-nul",
						],
						env,
						encodeNullSeparated(toRemove),
					);
				}
				if (toStage.length > 0) {
					await spawnGitWithStdin(
						repoRoot,
						["--literal-pathspecs", "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"],
						env,
						encodeNullSeparated(toStage),
					);
				}
				return skipped;
			};

			let skippedRelPaths = await stageScopedDelta();

			let treeOid: string;
			try {
				const { stdout: treeOut } = await execFileAsync("git", ["write-tree"], {
					cwd: repoRoot,
					timeout: GIT_INDEX_OP_TIMEOUT_MS,
					env,
					windowsHide: true,
				});
				treeOid = treeOut.trim();
			} catch (writeErr) {
				// If a sibling directory outside `relSubdir` had unmerged conflict stages in the copied
				// `.git/index`, reset `tmpIndex` to `HEAD` and recompute the scoped delta against `HEAD`
				// so staged-but-worktree-clean files inside `relSubdir` are preserved.
				if (!seededFromCopy || !relSubdir) throw writeErr;
				await fs.rm(tmpIndex, { force: true }).catch(() => {});
				await execFileAsync("git", ["read-tree", "HEAD"], {
					cwd: repoRoot,
					timeout: GIT_INDEX_OP_TIMEOUT_MS,
					env,
					windowsHide: true,
				}).catch(() => {});
				skippedRelPaths = await stageScopedDelta();
				const { stdout: retryTreeOut } = await execFileAsync("git", ["write-tree"], {
					cwd: repoRoot,
					timeout: GIT_INDEX_OP_TIMEOUT_MS,
					env,
					windowsHide: true,
				});
				treeOid = retryTreeOut.trim();
			}

			if (!treeOid) return undefined;
			const fileCount = await countScopedIndexedFiles(repoRoot, relSubdir, tmpIndex, env);
			return {
				repoRoot,
				relSubdir,
				treeOid,
				fileCount,
				...(skippedRelPaths.length > 0 ? { skippedRelPaths } : {}),
			};
		} catch {
			return undefined;
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});
}

/** Prune empty parent directories after removing post-checkpoint files, stopping at `stopRoot`. */
async function pruneEmptyParents(dirPath: string, stopRoot: string): Promise<void> {
	let current = dirPath;
	while (current !== stopRoot && resolveWithin(stopRoot, current)) {
		try {
			const entries = await fs.readdir(current);
			if (entries.length > 0) break;
			await fs.rmdir(current);
			current = path.dirname(current);
		} catch {
			break;
		}
	}
}

/**
 * Restore a scoped Git checkpoint strictly inside `cp.cwd`:
 * 1. Reconstruct `capturedRelPaths` on demand via `git ls-tree -r -z <treeOid>`.
 * 2. Delete files created after snapshot time (present now under `cp.cwd` but absent from
 *    `capturedRelPaths` and `skippedRelPaths`).
 * 3. Clear any file→directory typechange blocking a captured file path.
 * 4. Restore ONLY `capturedRelPaths` via `git checkout-index -f --stdin -z` with a throwaway `GIT_INDEX_FILE`.
 */
async function gitRestoreTree(cp: StoredCheckpoint): Promise<void> {
	const repoRoot = cp.repoRoot;
	const treeOid = cp.gitTree;
	if (!repoRoot || !treeOid) return;

	await withRepoLock(repoRoot, async () => {
		const envBase = await gitEnv();
		const relSubdir = cp.relSubdir ?? "";
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cp-restore-"));
		const tmpIndex = path.join(tmpDir, "index");
		try {
			const indexEnv = { ...envBase, GIT_INDEX_FILE: tmpIndex };
			// Stage and verify the target tree into the throwaway index BEFORE mutating
			// the working tree, so an unreadable/pruned tree never half-wipes files on disk.
			await execFileAsync("git", ["read-tree", treeOid], {
				cwd: repoRoot,
				timeout: GIT_INDEX_OP_TIMEOUT_MS,
				env: indexEnv,
				windowsHide: true,
			});

			const [capturedRelPaths, currentFiles] = await Promise.all([
				listCapturedTreeBlobs(repoRoot, treeOid, relSubdir, envBase),
				listScopedRepoFiles(repoRoot, relSubdir, envBase),
			]);

			// 1. Remove files added after the checkpoint was captured (never pre-existing skipped files).
			const skipped = cp.skippedRelPaths ? new Set(cp.skippedRelPaths) : null;
			for (const rel of currentFiles) {
				if (capturedRelPaths.has(rel) || skipped?.has(rel) || touchesGitMetadata(rel)) continue;
				const abs = path.resolve(repoRoot, rel);
				if (!resolveWithin(cp.cwd, abs) || abs === cp.cwd) continue;
				const realParent = await fs.realpath(path.dirname(abs)).catch(() => null);
				if (!realParent || !resolveWithin(cp.cwd, realParent)) continue;
				const safeAbs = path.join(realParent, path.basename(abs));
				if (!resolveWithin(cp.cwd, safeAbs) || safeAbs === cp.cwd) continue;
				const stat = await fs.lstat(safeAbs).catch(() => null);
				if (stat && (stat.isFile() || stat.isSymbolicLink())) {
					await fs.unlink(safeAbs).catch(() => {});
					await pruneEmptyParents(realParent, cp.cwd);
				}
			}

			// 2. Remove blocking ancestor symlinks/files and leaf directories (file <-> dir/symlink typechanges).
			for (const rel of capturedRelPaths) {
				if (touchesGitMetadata(rel)) continue;
				const abs = path.resolve(repoRoot, rel);
				if (!resolveWithin(cp.cwd, abs) || abs === cp.cwd) continue;
				const relFromCwd = path.relative(cp.cwd, abs);
				const parts = relFromCwd.split(path.sep).filter(Boolean);
				let cursor = cp.cwd;
				let ancestorBlocked = false;
				for (let i = 0; i < parts.length - 1; i++) {
					const next = path.join(cursor, parts[i]!);
					const ancStat = await fs.lstat(next).catch(() => null);
					if (ancStat && !ancStat.isDirectory()) {
						await fs.unlink(next).catch(() => {});
						ancestorBlocked = true;
						break;
					}
					cursor = next;
				}
				if (ancestorBlocked) continue;
				const stat = await fs.lstat(abs).catch(() => null);
				if (stat?.isDirectory()) {
					const realParent = await fs.realpath(path.dirname(abs)).catch(() => null);
					if (realParent && resolveWithin(cp.cwd, realParent)) {
						await fs.rm(path.join(realParent, path.basename(abs)), { recursive: true, force: true });
					}
				}
			}

			if (capturedRelPaths.size === 0) return;

			// 3. Checkout ONLY captured files using the verified throwaway GIT_INDEX_FILE.
			await spawnGitWithStdin(
				repoRoot,
				["checkout-index", "-f", "--stdin", "-z"],
				indexEnv,
				encodeNullSeparated(capturedRelPaths),
			);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});
}

function dropCheckpointAccounting(cp: StoredCheckpoint): void {
	totalStoredCheckpoints = Math.max(0, totalStoredCheckpoints - 1);
	totalStoredExplicitBytes = Math.max(0, totalStoredExplicitBytes - cp.explicitBytes);
}

function evictWithinLimits(): void {
	while (checkpointsBySession.size > MAX_SESSIONS) {
		const oldestKey = checkpointsBySession.keys().next().value;
		if (oldestKey === undefined) break;
		const evicted = checkpointsBySession.get(oldestKey);
		checkpointsBySession.delete(oldestKey);
		if (evicted) {
			for (const cp of evicted) dropCheckpointAccounting(cp);
		}
	}
	while (
		(totalStoredCheckpoints > MAX_TOTAL_CHECKPOINTS || totalStoredExplicitBytes > MAX_TOTAL_EXPLICIT_BYTES) &&
		checkpointsBySession.size > 0
	) {
		const oldestKey = checkpointsBySession.keys().next().value;
		if (oldestKey === undefined) break;
		const list = checkpointsBySession.get(oldestKey);
		if (!list || list.length === 0) {
			checkpointsBySession.delete(oldestKey);
			continue;
		}
		const removed = list.shift();
		if (removed) dropCheckpointAccounting(removed);
		if (list.length === 0) checkpointsBySession.delete(oldestKey);
	}
}

export async function captureWorkspaceCheckpoint(
	cwd: string | null,
	sessionKey: string,
	options: { label?: string; entryId?: string; paths?: string[]; tabId?: string },
): Promise<IpcCheckpointSummary | null> {
	if (!cwd || typeof sessionKey !== "string" || !sessionKey.trim()) return null;
	const root = await fs.realpath(cwd).catch(() => null);
	if (!root) return null;

	const files: CapturedFile[] = [];
	const requestedPaths = Array.isArray(options?.paths)
		? options.paths
				.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
				.slice(0, MAX_EXPLICIT_PATHS)
		: [];
	let totalBytes = 0;

	for (const rel of requestedPaths) {
		const resolved = toAbsolutePath(rel, root);
		if ("error" in resolved) continue;
		const normalized = path.resolve(resolved.path);
		if (!resolveWithin(root, normalized) || normalized === root) continue;
		const relPath = path.relative(root, normalized);
		if (touchesGitMetadata(relPath)) continue;
		try {
			// Verify parent via realpath and leaf via lstat so symlinks cannot escape workspace.
			const realParent = await fs.realpath(path.dirname(normalized));
			if (!resolveWithin(root, realParent)) continue;
			const safeAbs = path.join(realParent, path.basename(normalized));
			const stat = await fs.lstat(safeAbs);
			if (stat.isSymbolicLink() || !stat.isFile()) continue;
			if (stat.size > MAX_FILE_SNAPSHOT_BYTES || totalBytes + stat.size > MAX_CHECKPOINT_TOTAL_BYTES) continue;
			const content = await fs.readFile(safeAbs);
			totalBytes += content.byteLength;
			files.push({ relPath, existed: true, content });
		} catch (cause) {
			if (isEnoent(cause)) {
				files.push({ relPath, existed: false });
			}
		}
	}

	const gitSnap = requestedPaths.length === 0 ? await gitSnapshotTree(root) : undefined;
	// Never store an empty un-restorable checkpoint (e.g. non-git workspace with no explicit paths).
	if (files.length === 0 && !gitSnap) return null;

	const rawLabel = typeof options?.label === "string" ? options.label.trim() : "";
	const checkpoint: StoredCheckpoint = {
		id: `cp-${Date.now()}-${randomBytes(4).toString("hex")}`,
		sessionKey,
		tabId: typeof options?.tabId === "string" && options.tabId ? options.tabId : undefined,
		cwd: root,
		repoRoot: gitSnap?.repoRoot,
		relSubdir: gitSnap?.relSubdir,
		label: (rawLabel || "Turn").slice(0, 120),
		entryId: typeof options?.entryId === "string" && options.entryId ? options.entryId : undefined,
		createdAt: Date.now(),
		files,
		explicitBytes: totalBytes,
		gitTree: gitSnap?.treeOid,
		fileCount: gitSnap ? gitSnap.fileCount : files.length,
		skippedRelPaths: gitSnap?.skippedRelPaths,
	};

	const list = checkpointsBySession.get(sessionKey) ?? [];
	// Refresh insertion order for LRU eviction.
	checkpointsBySession.delete(sessionKey);
	list.push(checkpoint);
	totalStoredCheckpoints += 1;
	totalStoredExplicitBytes += totalBytes;
	while (list.length > MAX_CHECKPOINTS_PER_SESSION) {
		const evicted = list.shift();
		if (evicted) dropCheckpointAccounting(evicted);
	}
	checkpointsBySession.set(sessionKey, list);
	evictWithinLimits();

	return {
		id: checkpoint.id,
		label: checkpoint.label,
		entryId: checkpoint.entryId,
		createdAt: checkpoint.createdAt,
		fileCount: checkpoint.fileCount,
		hasGitTree: Boolean(checkpoint.gitTree),
	};
}

async function resolveAllowedCwd(allowedCwd?: string | null): Promise<string | null> {
	if (!allowedCwd) return null;
	return fs.realpath(allowedCwd).catch(() => null);
}

/** Attach a committed transcript `entryId` to a checkpoint captured before the user message persisted. */
export async function bindWorkspaceCheckpointEntry(
	sessionKey: string,
	checkpointId: string,
	entryId: string,
	allowedCwd?: string | null,
): Promise<boolean> {
	if (
		typeof sessionKey !== "string" ||
		typeof checkpointId !== "string" ||
		typeof entryId !== "string" ||
		!entryId.trim()
	) {
		return false;
	}
	const list = checkpointsBySession.get(sessionKey);
	const cp = list?.find(item => item.id === checkpointId);
	if (!cp) return false;
	if (allowedCwd !== undefined) {
		const expectedCwd = await resolveAllowedCwd(allowedCwd);
		if (!expectedCwd || cp.cwd !== expectedCwd) return false;
	}
	cp.entryId = entryId.trim();
	return true;
}

export async function listWorkspaceCheckpoints(
	sessionKey: string,
	allowedCwd?: string | null,
): Promise<IpcCheckpointSummary[]> {
	if (typeof sessionKey !== "string" || !sessionKey.trim()) return [];
	const list = checkpointsBySession.get(sessionKey) ?? [];
	const expectedCwd = allowedCwd === undefined ? undefined : await resolveAllowedCwd(allowedCwd);
	return list
		.filter(cp => (expectedCwd === undefined ? true : expectedCwd !== null && cp.cwd === expectedCwd))
		.map(cp => ({
			id: cp.id,
			label: cp.label,
			entryId: cp.entryId,
			createdAt: cp.createdAt,
			fileCount: cp.fileCount,
			hasGitTree: Boolean(cp.gitTree),
		}));
}

export async function restoreWorkspaceCheckpoint(
	sessionKey: string,
	checkpointId: string,
	allowedCwd?: string | null,
): Promise<IpcGitOpResult> {
	if (typeof sessionKey !== "string" || typeof checkpointId !== "string") {
		return { ok: false, error: "Invalid checkpoint reference" };
	}
	const list = checkpointsBySession.get(sessionKey) ?? [];
	const cp = list.find(item => item.id === checkpointId);
	if (!cp) return { ok: false, error: "Checkpoint not found" };
	if (allowedCwd !== undefined) {
		const expectedCwd = await resolveAllowedCwd(allowedCwd);
		if (!expectedCwd || cp.cwd !== expectedCwd) {
			return { ok: false, error: "Checkpoint does not belong to the active workspace" };
		}
	}
	try {
		if (cp.files.length > 0) {
			for (const file of cp.files) {
				if (touchesGitMetadata(file.relPath)) continue;
				const abs = path.resolve(cp.cwd, file.relPath);
				if (!resolveWithin(cp.cwd, abs) || abs === cp.cwd) continue;
				if (file.existed && file.content) {
					const realParent = await ensureParentInsideRoot(cp.cwd, abs);
					if (!realParent) continue;
					const safeAbs = path.join(realParent, path.basename(abs));
					if (!resolveWithin(cp.cwd, safeAbs) || safeAbs === cp.cwd) continue;
					const existing = await fs.lstat(safeAbs).catch(() => null);
					if (existing?.isSymbolicLink()) continue;
					if (existing?.isDirectory()) {
						await fs.rm(safeAbs, { recursive: true, force: true });
					}
					const tmpPath = path.join(realParent, `.omp-cp-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
					try {
						await fs.writeFile(tmpPath, file.content, { flag: "wx" });
						await fs.rename(tmpPath, safeAbs);
					} catch (writeErr) {
						await fs.unlink(tmpPath).catch(() => {});
						throw writeErr;
					}
				} else if (!file.existed) {
					const realParent = await fs.realpath(path.dirname(abs)).catch(() => null);
					if (!realParent || !resolveWithin(cp.cwd, realParent)) continue;
					const safeAbs = path.join(realParent, path.basename(abs));
					if (!resolveWithin(cp.cwd, safeAbs) || safeAbs === cp.cwd) continue;
					const existing = await fs.lstat(safeAbs).catch(() => null);
					if (existing && !existing.isSymbolicLink() && existing.isFile()) {
						await fs.unlink(safeAbs).catch(() => {});
						await pruneEmptyParents(realParent, cp.cwd);
					}
				}
			}
			return { ok: true };
		}
		if (cp.gitTree && cp.repoRoot) {
			await gitRestoreTree(cp);
			return { ok: true };
		}
		return { ok: false, error: "Checkpoint contains no restorable files" };
	} catch (cause) {
		return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
	}
}

export function clearWorkspaceCheckpoints(sessionKeyOrTabId: string): void {
	const direct = checkpointsBySession.get(sessionKeyOrTabId);
	if (direct) {
		checkpointsBySession.delete(sessionKeyOrTabId);
		for (const cp of direct) dropCheckpointAccounting(cp);
	}
	for (const [key, list] of checkpointsBySession) {
		const remaining: StoredCheckpoint[] = [];
		for (const cp of list) {
			if (cp.tabId === sessionKeyOrTabId) dropCheckpointAccounting(cp);
			else remaining.push(cp);
		}
		if (remaining.length === 0) checkpointsBySession.delete(key);
		else if (remaining.length !== list.length) checkpointsBySession.set(key, remaining);
	}
}
