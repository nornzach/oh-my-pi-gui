/**
 * Pure projection of settled edit/write/bash-change tool entries into
 * normalized diff candidates. Shared by ChatStream (turn change summary) and
 * DiffPanel so ChatStream does not pull the heavy DiffPanel UI into the eager
 * main chunk.
 */

import type { ToolEntry } from "../stores/tools";
import { parseDiff } from "./diff";
import { resultDetails, resultText, unlistedChangeCount } from "./format";

const DIFF_TOOLS = new Set(["edit", "apply_patch", "ast_edit", "write"]);
const CHANGE_CARRIER_TOOLS = new Set(["bash", "eval"]);

export interface DiffCandidate {
	id: string;
	toolName: string;
	file: string;
	diff: string;
	op?: string;
	timestamp: number;
	adds: number;
	removes: number;
	isError: boolean;
	isContent: boolean;
	isVirtual: boolean;
	/** The call behind this edit changed more files than it listed. */
	isCapped: boolean;
}

function asString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function asAnyString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isVirtualPath(filePath: string): boolean {
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(filePath) && !filePath.startsWith("file://");
}

function normalizeCandidatePath(filePath: string, cwd?: string): string {
	if (isVirtualPath(filePath)) return filePath;
	let normalized = filePath.replace(/\\/g, "/");
	if (normalized.startsWith("file://")) {
		try {
			normalized = decodeURIComponent(new URL(normalized).pathname);
		} catch {
			// Keep original string if malformed.
		}
	}
	normalized = normalized.replace(/\/+/g, "/");
	if (cwd) {
		let base = cwd.replace(/\\/g, "/").replace(/\/+/g, "/");
		if (base.length > 1 && base.endsWith("/")) base = base.slice(0, -1);
		if (normalized === base) return ".";
		const prefix = base === "/" ? "/" : `${base}/`;
		if (normalized.startsWith(prefix)) {
			normalized = normalized.slice(prefix.length);
		} else if (
			/^[a-z]:\//i.test(base) &&
			/^[a-z]:\//i.test(normalized) &&
			normalized.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
		) {
			normalized = normalized.slice(prefix.length);
		}
	}
	while (normalized.startsWith("./")) normalized = normalized.slice(2);
	const parts: string[] = [];
	const absolute = normalized.startsWith("/");
	for (const part of normalized.split("/")) {
		if (!part || part === ".") continue;
		if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") {
			parts.pop();
		} else {
			parts.push(part);
		}
	}
	if (parts.length === 0) return absolute ? "/" : filePath;
	return absolute ? `/${parts.join("/")}` : parts.join("/");
}

/** Best-effort file name from tool args, result details, or hashline input header. */
function deriveFile(args: Record<string, unknown>, diff: string, details: Record<string, unknown> | undefined): string {
	const path =
		asString(args.path) ??
		asString(args.file_path) ??
		asString(args.file) ??
		asString(details?.path) ??
		asString(details?.resolvedPath);
	if (path) return path;
	const header = diff.match(/^\[([^\]#]+)#/);
	return header?.[1] ?? "edit";
}

/** Keep multi-file results distinct; failed or pending writes are never counted as applied changes. */
export function buildEditCandidates(activeTools: ReadonlyMap<string, ToolEntry>, cwd?: string): DiffCandidate[] {
	const out: DiffCandidate[] = [];
	for (const [id, entry] of activeTools) {
		if (entry.status !== "done" && entry.status !== "error") continue;
		if (CHANGE_CARRIER_TOOLS.has(entry.toolName)) {
			const details = resultDetails(entry.result);
			const changes = details?.changes;
			if (!Array.isArray(changes)) continue;
			const isCapped = unlistedChangeCount(entry.result) > 0;
			for (const [changeIndex, rawChange] of changes.entries()) {
				const change = asRecord(rawChange);
				if (!change || (change.tool !== "edit" && change.tool !== "write")) continue;
				const args = asRecord(change.args);
				const inner = asRecord(change.inner);
				const rawFilePath = asString(args?.path) ?? asString(inner?.path) ?? asString(inner?.resolvedPath);
				if (!rawFilePath) continue;
				const op = asString(inner?.op) ?? asString(args?.op) ?? undefined;
				const actualDiff = asString(inner?.diff);
				const content = change.tool === "write" ? asAnyString(args?.content) : null;
				const diff = actualDiff ?? content ?? (op === "delete" ? "" : null);
				if (diff === null) continue;
				const isContent = !actualDiff;
				const rows = isContent ? [] : parseDiff(diff);
				const file = normalizeCandidatePath(rawFilePath, cwd);
				out.push({
					id: `${id}:change:${changeIndex}`,
					toolName: change.tool,
					file,
					diff,
					op,
					timestamp: entry.endTime ?? entry.startTime,
					adds: rows.filter(row => row.type === "add").length,
					removes: rows.filter(row => row.type === "remove").length,
					isError: false,
					isContent,
					isVirtual: isVirtualPath(file),
					isCapped,
				});
			}
			continue;
		}
		if (!DIFF_TOOLS.has(entry.toolName)) continue;
		const details = resultDetails(entry.result);
		const files = Array.isArray(details?.perFileResults) ? details.perFileResults : [details ?? {}];
		for (const [index, raw] of files.entries()) {
			if (!raw || typeof raw !== "object") continue;
			const fileResult = raw as Record<string, unknown>;
			const isError =
				fileResult.error != null || fileResult.isError === true || (entry.isError && files.length === 1);
			const op = asString(fileResult.op) ?? asString(entry.args.op) ?? undefined;
			const actualDiff = asString(fileResult.diff);
			const isContent = isError || !actualDiff;
			const diff = isError
				? (asString(fileResult.error) ?? resultText(entry.result))
				: (actualDiff ??
					(entry.toolName === "write" ? asAnyString(entry.args.content) : null) ??
					(op === "delete" ? "" : null));
			if (diff === null) continue;
			const rawFile = asString(fileResult.path) ?? deriveFile(entry.args, diff, details);
			const file = normalizeCandidatePath(rawFile, cwd);
			const rows = isContent ? [] : parseDiff(diff);
			out.push({
				id: `${id}:${index}`,
				toolName: entry.toolName,
				file,
				diff,
				op,
				timestamp: entry.endTime ?? entry.startTime,
				adds: rows.filter(row => row.type === "add").length,
				removes: rows.filter(row => row.type === "remove").length,
				isError,
				isContent,
				isVirtual: isVirtualPath(file),
				isCapped: false,
			});
		}
	}
	return out.sort((a, b) => b.timestamp - a.timestamp);
}
