/**
 * Workspace-bounded file tree CRUD operations (new file, new folder, rename, trash).
 * Every path is verified against the tab's realpath workspace root before touching disk,
 * filenames with leading/trailing spaces are preserved verbatim, and symlinks are never
 * dereferenced on delete/rename so external or sibling targets cannot be clobbered.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { shell } from "electron";
import type { IpcFsCrudResult } from "../shared/ipc-types";
import { resolveWithin, toAbsolutePath } from "./workspace-paths";

function toRelativePosix(root: string, abs: string): string {
	return path.relative(root, abs).split(path.sep).join("/");
}

async function resolveSafeNewPath(
	cwd: string | null,
	target: string,
): Promise<{ root: string; abs: string } | { error: string }> {
	if (!cwd || typeof target !== "string" || target.trim().length === 0) return { error: "Invalid path" };
	const resolved = toAbsolutePath(target, cwd);
	if ("error" in resolved) return { error: resolved.error };
	try {
		const root = await fs.realpath(cwd);
		// Walk up to the nearest existing ancestor to prevent symlink escapes AND
		// handle symlinked workspaces (e.g. macOS /var -> /private/var).
		let probe = path.dirname(resolved.path);
		let realAncestor: string | null = null;
		while (true) {
			try {
				const candidate = await fs.realpath(probe);
				if (!resolveWithin(root, candidate)) return { error: "Path outside workspace" };
				realAncestor = candidate;
				break;
			} catch {
				const up = path.dirname(probe);
				if (up === probe) return { error: "Path outside workspace" };
				probe = up;
			}
		}
		const tail = path.relative(probe, resolved.path);
		const canonical = path.resolve(realAncestor, tail);
		if (!resolveWithin(root, canonical) || canonical === root) return { error: "Path outside workspace" };
		return { root, abs: canonical };
	} catch (cause) {
		return { error: cause instanceof Error ? cause.message : String(cause) };
	}
}

/**
 * Resolve an existing entry for rename/delete WITHOUT dereferencing the leaf
 * itself (uses `lstat` on the leaf and `realpath` only on its parent directory).
 */
async function resolveSafeExistingEntry(
	cwd: string | null,
	target: string,
): Promise<{ root: string; abs: string } | { error: string }> {
	if (!cwd || typeof target !== "string" || target.trim().length === 0) return { error: "Invalid path" };
	const resolved = toAbsolutePath(target, cwd);
	if ("error" in resolved) return { error: resolved.error };
	try {
		const root = await fs.realpath(cwd);
		const realParent = await fs.realpath(path.dirname(resolved.path));
		if (!resolveWithin(root, realParent)) return { error: "Path outside workspace" };
		const abs = path.join(realParent, path.basename(resolved.path));
		if (!resolveWithin(root, abs) || abs === root) return { error: "Path outside workspace" };
		await fs.lstat(abs);
		return { root, abs };
	} catch (cause) {
		return { error: cause instanceof Error ? cause.message : String(cause) };
	}
}

export async function createWorkspaceEntry(
	cwd: string | null,
	targetPath: string,
	kind: "file" | "directory",
): Promise<IpcFsCrudResult> {
	if (kind !== "file" && kind !== "directory") return { ok: false, error: "Invalid entry kind" };
	const safe = await resolveSafeNewPath(cwd, targetPath);
	if ("error" in safe) return { ok: false, error: safe.error };
	try {
		if (kind === "directory") {
			const existing = await fs.lstat(safe.abs).catch(() => null);
			if (existing) return { ok: false, error: "Target path already exists" };
			await fs.mkdir(safe.abs, { recursive: true });
		} else {
			await fs.mkdir(path.dirname(safe.abs), { recursive: true });
			const handle = await fs.open(safe.abs, "wx");
			await handle.close();
		}
		return { ok: true, path: toRelativePosix(safe.root, safe.abs) };
	} catch (cause) {
		return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
	}
}

export async function renameWorkspaceEntry(
	cwd: string | null,
	fromPath: string,
	toPath: string,
): Promise<IpcFsCrudResult> {
	const fromSafe = await resolveSafeExistingEntry(cwd, fromPath);
	if ("error" in fromSafe) return { ok: false, error: fromSafe.error };
	const toSafe = await resolveSafeNewPath(cwd, toPath);
	if ("error" in toSafe) return { ok: false, error: toSafe.error };
	if (fromSafe.abs === toSafe.abs) return { ok: true, path: toRelativePosix(toSafe.root, toSafe.abs) };
	// Reject moving a directory into itself BEFORE creating any intermediate directories.
	if (resolveWithin(fromSafe.abs, toSafe.abs)) {
		return { ok: false, error: "Cannot move a directory inside itself" };
	}
	try {
		// Prevent silent clobber of an existing distinct destination entry (works accurately on
		// both case-sensitive and case-insensitive APFS/NTFS volumes by comparing dev/ino).
		const toStat = await fs.lstat(toSafe.abs).catch(() => null);
		if (toStat) {
			const fromStat = await fs.lstat(fromSafe.abs);
			const sameInode =
				fromStat.ino !== 0 && toStat.ino !== 0 && fromStat.dev === toStat.dev && fromStat.ino === toStat.ino;
			if (!sameInode) return { ok: false, error: "Target path already exists" };
		}
		await fs.mkdir(path.dirname(toSafe.abs), { recursive: true });
		await fs.rename(fromSafe.abs, toSafe.abs);
		return { ok: true, path: toRelativePosix(toSafe.root, toSafe.abs) };
	} catch (cause) {
		return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
	}
}

export async function deleteWorkspaceEntry(cwd: string | null, targetPath: string): Promise<IpcFsCrudResult> {
	const safe = await resolveSafeExistingEntry(cwd, targetPath);
	if ("error" in safe) return { ok: false, error: safe.error };
	try {
		await shell.trashItem(safe.abs);
		return { ok: true, path: toRelativePosix(safe.root, safe.abs) };
	} catch (cause) {
		return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
	}
}
