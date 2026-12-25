/**
 * Lightweight workspace file checkpoints for per-turn rollback.
 * - Uses a throwaway `GIT_INDEX_FILE` scoped strictly to `cp.cwd` (never touching
 *   sibling directories outside a subdirectory workspace or the real `.git/index`).
 * - Deletes post-checkpoint files on restore and handles file↔directory typechanges.
 * - Serializes Git restores per repository root to avoid concurrent write races.
 * - Enforces symlink containment BEFORE any mkdir/write/unlink, caps untracked blob
 *   sizes, and authorizes caller workspaces on list/bind/restore.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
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
	gitTree?: string;
	/** Exact repo-root-relative POSIX paths inside `cwd` captured into `gitTree`. */
	capturedRelPaths?: Set<string>;
	/**
	 * Every non-ignored file present inside `cwd` when the snapshot was captured
	 * (including large untracked files skipped by byte caps), so restore never
	 * deletes pre-existing files that were intentionally omitted from `gitTree`.
	 */
	preExistingRelPaths?: Set<string>;
}

const MAX_SESSIONS = 40;
const MAX_CHECKPOINTS_PER_SESSION = 25;
const MAX_EXPLICIT_PATHS = 200;
const MAX_FILE_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_CHECKPOINT_TOTAL_BYTES = 32 * 1024 * 1024;
const GIT_TIMEOUT_MS = 20_000;
const checkpointsBySession = new Map<string, StoredCheckpoint[]>();
const repoLocks = new Map<string, Promise<unknown>>();

function withRepoLock<T>(key: string, work: () => Promise<T>): Promise<T> {
	const previous = repoLocks.get(key) ?? Promise.resolve();
	const run = previous.then(work, work);
	const settled = run.finally(() => {
		if (repoLocks.get(key) === settled) repoLocks.delete(key);
	});
	repoLocks.set(key, settled);
	return run;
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
	const args = ["--literal-pathspecs", "ls-files", "--cached", "--others", "--exclude-standard", "-z"];
	if (relSubdir) args.push("--", relSubdir);
	const { stdout } = await execFileAsync("git", args, {
		cwd: repoRoot,
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: 16 * 1024 * 1024,
		env,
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

/**
 * Snapshot all tracked and bounded non-ignored untracked files under `realCwd`
 * into an orphan Git tree object using a throwaway temporary `GIT_INDEX_FILE`.
 * Scoped strictly to `realCwd` (never touches sibling directories in a monorepo
 * or the repository's real `.git/index`).
 */
async function gitSnapshotTree(realCwd: string): Promise<
	| {
			repoRoot: string;
			relSubdir: string;
			treeOid: string;
			capturedRelPaths: Set<string>;
			preExistingRelPaths: Set<string>;
	  }
	| undefined
> {
	const envBase = await gitEnv();
	let repoRoot: string;
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
			cwd: realCwd,
			timeout: 5_000,
			env: envBase,
		});
		const rawTop = stdout.trim();
		if (!rawTop) return undefined;
		repoRoot = await fs.realpath(rawTop).catch(() => rawTop);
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
			const candidates = await listScopedRepoFiles(repoRoot, relSubdir, envBase);
			const trackedOut = await execFileAsync(
				"git",
				["--literal-pathspecs", "ls-files", "--cached", "-z", ...(relSubdir ? ["--", relSubdir] : [])],
				{ cwd: repoRoot, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: envBase },
			)
				.then(res => res.stdout)
				.catch(() => "");
			const trackedSet = new Set(trackedOut.split("\0").filter(Boolean));

			const toStage: string[] = [];
			const preExistingRelPaths = new Set<string>();
			let untrackedBytes = 0;
			for (const rel of candidates) {
				const abs = path.resolve(repoRoot, rel);
				if (!resolveWithin(realCwd, abs)) continue;
				const stat = await fs.lstat(abs).catch(() => null);
				// Deleted tracked files or nested repos/directories are skipped from staging.
				if (!stat || stat.isDirectory()) continue;
				preExistingRelPaths.add(rel);
				if (!trackedSet.has(rel) && stat.isFile()) {
					if (stat.size > MAX_FILE_SNAPSHOT_BYTES) continue;
					if (untrackedBytes + stat.size > MAX_CHECKPOINT_TOTAL_BYTES) continue;
					untrackedBytes += stat.size;
				}
				toStage.push(rel);
			}

			if (toStage.length > 0) {
				await spawnGitWithStdin(
					repoRoot,
					["--literal-pathspecs", "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"],
					env,
					encodeNullSeparated(toStage),
				);
			}
			const { stdout: treeOut } = await execFileAsync("git", ["write-tree"], {
				cwd: repoRoot,
				timeout: 10_000,
				env,
			});
			const treeOid = treeOut.trim();
			if (!treeOid) return undefined;
			const { stdout: indexedOut } = await execFileAsync("git", ["ls-files", "-z"], {
				cwd: repoRoot,
				timeout: 10_000,
				maxBuffer: 16 * 1024 * 1024,
				env,
			});
			const capturedRelPaths = new Set(
				indexedOut
					.split("\0")
					.filter(Boolean)
					.map(p => p.replace(/\\/g, "/")),
			);
			return { repoRoot, relSubdir, treeOid, capturedRelPaths, preExistingRelPaths };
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
 * 1. Delete files created after snapshot time (present now under `cp.cwd` but absent from `capturedRelPaths`).
 * 2. Clear any file→directory typechange blocking a captured file path.
 * 3. Restore ONLY `capturedRelPaths` via `git checkout-index -f --stdin -z` with a throwaway `GIT_INDEX_FILE`.
 */
async function gitRestoreTree(cp: StoredCheckpoint): Promise<void> {
	const repoRoot = cp.repoRoot;
	const treeOid = cp.gitTree;
	const capturedRelPaths = cp.capturedRelPaths;
	if (!repoRoot || !treeOid || !capturedRelPaths) return;

	await withRepoLock(repoRoot, async () => {
		const envBase = await gitEnv();
		const relSubdir = cp.relSubdir ?? "";
		const currentFiles = await listScopedRepoFiles(repoRoot, relSubdir, envBase);

		// 1. Remove files added after the checkpoint was captured (never pre-existing skipped files).
		const preExisting = cp.preExistingRelPaths ?? capturedRelPaths;
		for (const rel of currentFiles) {
			if (capturedRelPaths.has(rel) || preExisting.has(rel) || touchesGitMetadata(rel)) continue;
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

		// 2. Remove blocking directories where a captured file became a directory (file -> dir typechange).
		for (const rel of capturedRelPaths) {
			if (touchesGitMetadata(rel)) continue;
			const abs = path.resolve(repoRoot, rel);
			if (!resolveWithin(cp.cwd, abs) || abs === cp.cwd) continue;
			const stat = await fs.lstat(abs).catch(() => null);
			if (stat?.isDirectory()) {
				const realParent = await fs.realpath(path.dirname(abs)).catch(() => null);
				if (realParent && resolveWithin(cp.cwd, realParent)) {
					await fs.rm(path.join(realParent, path.basename(abs)), { recursive: true, force: true });
				}
			}
		}

		if (capturedRelPaths.size === 0) return;

		// 3. Checkout ONLY captured files using a throwaway GIT_INDEX_FILE.
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cp-restore-"));
		const tmpIndex = path.join(tmpDir, "index");
		try {
			const env = { ...envBase, GIT_INDEX_FILE: tmpIndex };
			await execFileAsync("git", ["read-tree", treeOid], { cwd: repoRoot, timeout: 10_000, env });
			await spawnGitWithStdin(
				repoRoot,
				["checkout-index", "-f", "--stdin", "-z"],
				env,
				encodeNullSeparated(capturedRelPaths),
			);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});
}

function evictOldSessions(): void {
	while (checkpointsBySession.size > MAX_SESSIONS) {
		const oldestKey = checkpointsBySession.keys().next().value;
		if (oldestKey === undefined) break;
		checkpointsBySession.delete(oldestKey);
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
		gitTree: gitSnap?.treeOid,
		capturedRelPaths: gitSnap?.capturedRelPaths,
		preExistingRelPaths: gitSnap?.preExistingRelPaths,
	};

	const list = checkpointsBySession.get(sessionKey) ?? [];
	// Refresh insertion order for LRU eviction.
	checkpointsBySession.delete(sessionKey);
	list.push(checkpoint);
	while (list.length > MAX_CHECKPOINTS_PER_SESSION) list.shift();
	checkpointsBySession.set(sessionKey, list);
	evictOldSessions();

	return {
		id: checkpoint.id,
		label: checkpoint.label,
		entryId: checkpoint.entryId,
		createdAt: checkpoint.createdAt,
		fileCount: checkpoint.gitTree ? (checkpoint.capturedRelPaths?.size ?? 0) : checkpoint.files.length,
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
			fileCount: cp.gitTree ? (cp.capturedRelPaths?.size ?? 0) : cp.files.length,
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
	checkpointsBySession.delete(sessionKeyOrTabId);
	for (const [key, list] of checkpointsBySession) {
		const remaining = list.filter(cp => cp.tabId !== sessionKeyOrTabId);
		if (remaining.length === 0) checkpointsBySession.delete(key);
		else if (remaining.length !== list.length) checkpointsBySession.set(key, remaining);
	}
}
