import { promises as fs } from "node:fs";
import path from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import type { FsTreeEntry } from "../shared/ipc-types";
import { resolveWithin } from "./workspace-paths";

type IsIgnored = (relativePath: string, directory: boolean) => boolean;

/** Maximum entries returned when browsing a single directory. */
export const BROWSE_MAX_ENTRIES = 5_000;
/** Maximum directory nesting depth allowed in `browseWorkspace`. */
export const BROWSE_MAX_DEPTH = 32;
/** Maximum directory nesting depth traversed during `searchWorkspace`. */
export const SEARCH_MAX_DEPTH = 24;
/** Hard ceiling on total filesystem entries visited in `searchWorkspace` (even when `showIgnored` is true). */
export const SEARCH_MAX_VISITED_ENTRIES = 25_000;
/** Hard ceiling on matched entries returned by `searchWorkspace`. */
export const SEARCH_MAX_MATCHES = 5_000;

/**
 * Heavy internal VCS and dependency directories that must never be recursively searched
 * even when `showIgnored` is enabled (`.git` loose objects and `node_modules` packages
 * hold tens of thousands of entries that would starve the search budget).
 */
function isUnsearchableDir(relativePath: string): boolean {
	const segments = relativePath.replace(/\\/g, "/").toLowerCase().split("/");
	for (const segment of segments) {
		if (segment === ".git" || segment === "node_modules") return true;
	}
	return false;
}

function pathDepth(relativePath: string): number {
	if (!relativePath) return 0;
	let depth = 1;
	for (let i = 0; i < relativePath.length; i++) {
		if (relativePath.charCodeAt(i) === 47) depth += 1;
	}
	return depth;
}

async function readEntries(
	root: string,
	directory: string,
	prefix: string,
	isIgnored: IsIgnored,
	maxEntries: number,
): Promise<{ entries: FsTreeEntry[]; rawCount: number }> {
	const files: FsTreeEntry[] = [];
	const folders: FsTreeEntry[] = [];
	const dirents = await fs.readdir(directory, { withFileTypes: true });
	let rawCount = 0;
	for (const entry of dirents) {
		rawCount += 1;
		if (folders.length + files.length >= maxEntries) break;
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		let isDirectory = entry.isDirectory();
		const symlink = entry.isSymbolicLink();
		if (symlink) {
			const resolved = await fs.realpath(path.join(root, relative)).catch(() => null);
			if (!resolved || !resolveWithin(root, resolved)) continue;
			const stat = await fs.stat(resolved).catch(() => null);
			if (!stat?.isDirectory() && !stat?.isFile()) continue;
			isDirectory = stat.isDirectory();
		} else if (!isDirectory && !entry.isFile()) {
			continue;
		}
		if (isIgnored(relative, isDirectory)) continue;
		(isDirectory ? folders : files).push({
			name: entry.name,
			path: relative,
			kind: isDirectory ? "dir" : "file",
			...(symlink ? { symlink: true } : {}),
		});
	}
	const byName = (a: FsTreeEntry, b: FsTreeEntry) => a.name.localeCompare(b.name);
	return {
		entries: [...folders.sort(byName), ...files.sort(byName)],
		rawCount,
	};
}

export async function browseWorkspace(root: string, directory: string, isIgnored: IsIgnored): Promise<FsTreeEntry[]> {
	const canonicalRoot = await fs.realpath(root);
	const requested = resolveWithin(root, directory);
	if (!requested) throw new Error("Path escapes the workspace");
	const canonicalDir = await fs.realpath(requested);
	if (!resolveWithin(canonicalRoot, canonicalDir)) throw new Error("Path escapes the workspace");
	const prefix = path.relative(root, requested).split(path.sep).join("/");
	if (pathDepth(prefix) > BROWSE_MAX_DEPTH) return [];
	const { entries } = await readEntries(canonicalRoot, canonicalDir, prefix, isIgnored, BROWSE_MAX_ENTRIES);
	return entries;
}

/**
 * Breadth-first workspace search with hard depth, visited-entry, and match ceilings.
 * BFS visits shallow project files before deep `node_modules` subtrees, skips `.git/objects`
 * even when `showIgnored` is enabled, and yields periodically so `AbortSignal` cancels fast.
 */
export async function searchWorkspace(
	root: string,
	query: string,
	isIgnored: IsIgnored,
	signal?: AbortSignal,
): Promise<FsTreeEntry[]> {
	const canonicalRoot = await fs.realpath(root);
	const needle = query.normalize("NFC").toLocaleLowerCase();
	const folders: Array<{ prefix: string; depth: number }> = [{ prefix: "", depth: 0 }];
	const matches: FsTreeEntry[] = [];
	let cursor = 0;
	let visitedEntries = 0;
	let visitedDirs = 0;

	while (
		cursor < folders.length &&
		visitedEntries < SEARCH_MAX_VISITED_ENTRIES &&
		matches.length < SEARCH_MAX_MATCHES
	) {
		signal?.throwIfAborted();
		const current = folders[cursor++]!;
		const { prefix, depth } = current;
		const directory = path.join(canonicalRoot, prefix);
		if (prefix && (await fs.realpath(directory).catch(() => null)) !== directory) continue;

		const remainingBudget = Math.max(1, SEARCH_MAX_VISITED_ENTRIES - visitedEntries);
		const { entries, rawCount } = await readEntries(
			canonicalRoot,
			directory,
			prefix,
			isIgnored,
			remainingBudget,
		).catch(error => {
			if (!prefix) throw error;
			return { entries: [] as FsTreeEntry[], rawCount: 0 };
		});
		visitedEntries += Math.max(entries.length, Math.min(rawCount, remainingBudget));

		for (const entry of entries) {
			if (entry.kind === "dir" && isUnsearchableDir(entry.path)) {
				continue;
			}
			if (matches.length < SEARCH_MAX_MATCHES && entry.path.normalize("NFC").toLocaleLowerCase().includes(needle)) {
				matches.push(entry);
			}
			if (entry.kind === "dir" && !entry.symlink && depth < SEARCH_MAX_DEPTH) {
				folders.push({ prefix: entry.path, depth: depth + 1 });
			}
		}

		visitedDirs += 1;
		if ((visitedDirs & 31) === 0) {
			await nextTick();
		}
	}
	return matches.sort((a, b) => a.path.localeCompare(b.path));
}
