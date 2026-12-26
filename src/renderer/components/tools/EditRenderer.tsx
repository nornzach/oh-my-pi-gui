import { ArrowRightLeft, Circle, FilePlus2, Pencil, Trash2, Undo2 } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { DiffView } from "../../lib/diff";
import { describeError } from "../../lib/errors";
import { basename, cx, dirname, headLines, sanitizeToolText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { PREVIEW_SCROLL_LG } from "../../lib/preview";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { CodeBlock } from "../chat/CodeBlock";
import { useReadOnlyTranscript } from "../chat/transcript-mode";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { editArgumentPaths } from "./edit-args";
import { PathLink } from "./PathLink";
import { resultBodyText, resultDetails } from "./result";
import type { ToolRendererProps } from "./ToolCard";

const NUMBERED_DIFF_ROW_RE = /^([+\- ])(\d+)\|(.*)$/;
const HUNK_HEADER_RE = /^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s*@@/;
const TRUNCATED_DIFF_RE = /^[ \t]*(?:…|\.{3})\s*\(truncated\)/m;
const MAX_REVERTED_CACHE = 200;
const revertedEdits = new Set<string>();

function rememberRevertedEdit(key: string): void {
	revertedEdits.delete(key);
	revertedEdits.add(key);
	while (revertedEdits.size > MAX_REVERTED_CACHE) {
		const oldest = revertedEdits.values().next().value;
		if (oldest === undefined) break;
		revertedEdits.delete(oldest);
	}
}

function quoteGitDiffPath(prefix: "a/" | "b/", relPath: string): string {
	const joined = `${prefix}${relPath}`;
	if (/[\s"\\]/.test(joined) || /[^\x20-\x7e]/.test(joined)) {
		return `"${joined.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
	}
	return joined;
}

/**
 * Convert either a standard unified diff or Core's numbered diff wire format
 * (`-12|old`, `+12|new`, ` 11|ctx`) into a git-applyable unified patch.
 * Tracks cumulative line deltas across hunks so multi-hunk reverses target
 * the exact post-edit coordinates, and handles create/delete headers properly.
 */
export function buildUnifiedRevertPatch(
	diff: string,
	filePath: string,
	cwd: string,
	op?: EditOp,
	moveTo?: string,
): string | null {
	const trimmed = diff.trim();
	if (!trimmed || !filePath || moveTo || TRUNCATED_DIFF_RE.test(diff)) return null;
	let relPath = filePath.replace(/\\/g, "/");
	const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
	if (normCwd) {
		const isWinDrive = /^[a-zA-Z]:\//.test(normCwd);
		const prefixMatch = isWinDrive
			? relPath.toLowerCase().startsWith(`${normCwd.toLowerCase()}/`)
			: relPath.startsWith(`${normCwd}/`);
		if (prefixMatch) relPath = relPath.slice(normCwd.length + 1);
	}
	relPath = relPath.replace(/^\.\/+/, "");
	if (!relPath || relPath.startsWith("/") || /^[a-zA-Z]:/.test(relPath)) return null;

	const lines = diff.split("\n");
	// Only treat `--- ` / `+++ ` as file headers if they appear BEFORE the first hunk.
	let hasHeaderMinus = false;
	let hasHeaderPlus = false;
	for (const line of lines) {
		if (HUNK_HEADER_RE.test(line) || NUMBERED_DIFF_ROW_RE.test(line)) break;
		if (line.startsWith("--- ")) hasHeaderMinus = true;
		if (line.startsWith("+++ ")) hasHeaderPlus = true;
	}
	if (hasHeaderMinus && hasHeaderPlus) {
		return diff.endsWith("\n") ? diff : `${diff}\n`;
	}

	const isNumbered = lines.some(line => NUMBERED_DIFF_ROW_RE.test(line));
	const fromHeader = op === "create" ? "--- /dev/null" : `--- ${quoteGitDiffPath("a/", relPath)}`;
	const toHeader = op === "delete" ? "+++ /dev/null" : `+++ ${quoteGitDiffPath("b/", relPath)}`;

	if (!isNumbered) {
		if (!lines.some(line => HUNK_HEADER_RE.test(line))) return null;
		return `${fromHeader}\n${toHeader}\n${diff.endsWith("\n") ? diff : `${diff}\n`}`;
	}

	// Group contiguous numbered rows into unified hunks, splitting on gaps or line jumps.
	type Row = { prefix: "+" | "-" | " "; num: number; text: string };
	const hunks: Row[][] = [];
	let current: Row[] = [];
	let expectedOld: number | null = null;
	let expectedNew: number | null = null;
	const flush = () => {
		if (current.length > 0) {
			hunks.push(current);
			current = [];
			expectedOld = null;
			expectedNew = null;
		}
	};
	for (const line of lines) {
		const m = NUMBERED_DIFF_ROW_RE.exec(line);
		if (!m) {
			flush();
			continue;
		}
		const prefix = m[1] as "+" | "-" | " ";
		const num = Number(m[2]);
		const text = m[3] ?? "";
		if (current.length > 0) {
			if ((prefix === " " || prefix === "-") && expectedOld !== null && num !== expectedOld) {
				flush();
			} else if (prefix === "+" && expectedNew !== null && num !== expectedNew) {
				flush();
			}
		}
		current.push({ prefix, num, text });
		if (prefix === " ") {
			expectedOld = num + 1;
			if (expectedNew !== null) expectedNew += 1;
		} else if (prefix === "-") {
			expectedOld = num + 1;
		} else {
			expectedNew = num + 1;
		}
	}
	flush();
	const changeHunks = hunks.filter(hunk => hunk.some(row => row.prefix === "+" || row.prefix === "-"));
	if (changeHunks.length === 0) return null;

	const out: string[] = [fromHeader, toHeader];
	let cumulativeDelta = 0;
	for (const hunk of changeHunks) {
		let oldCount = 0;
		let newCount = 0;
		let oldStart: number | null = null;
		let explicitNewStart: number | null = null;
		for (const row of hunk) {
			if (row.prefix === " " || row.prefix === "-") {
				oldCount++;
				if (oldStart === null) oldStart = row.num;
			}
			if (row.prefix === " " || row.prefix === "+") {
				newCount++;
				if (row.prefix === "+" && explicitNewStart === null) explicitNewStart = row.num;
			}
		}
		// Context rows carry OLD-file line numbers; derive post-edit start with cumulativeDelta.
		// Per unified diff conventions:
		// - Create / insert at top of 0-byte file (`oldCount === 0` at new line 1) uses oStart = 0.
		// - Mid-file zero-context insert (`oldCount === 0`, `explicitNewStart > 1`) uses the preceding old line.
		// - Delete / pure delete from line 1 (`newCount === 0` at old line 1) uses nStart = 0.
		// - Mid-file zero-context delete (`newCount === 0`, `oldStart > 1`) uses the preceding new line.
		const oStart =
			op === "create"
				? 0
				: oldCount === 0
					? Math.max(0, (explicitNewStart ?? 1) - cumulativeDelta - 1)
					: (oldStart ?? Math.max(1, (explicitNewStart ?? 1) - cumulativeDelta));
		const nStart =
			op === "delete"
				? 0
				: newCount === 0
					? Math.max(0, (oldStart ?? 1) + cumulativeDelta - 1)
					: oldStart !== null
						? Math.max(1, oldStart + cumulativeDelta)
						: (explicitNewStart ?? 1);
		out.push(`@@ -${oStart},${oldCount} +${nStart},${newCount} @@`);
		for (const row of hunk) {
			out.push(`${row.prefix}${row.text}`);
		}
		cumulativeDelta += newCount - oldCount;
	}
	return `${out.join("\n")}\n`;
}

type EditOp = "create" | "delete" | "update";

/** Ceiling for error bodies (hashline mismatches embed source context). */
const EDIT_ERROR_LINES = 100;

/** Per-file entry of `details.perFileResults` (multi-file edit results). */
interface EditPerFileResult {
	path: string;
	diff: string;
	firstChangedLine?: number;
	op?: EditOp;
	move?: string;
	sourcePath?: string;
	isError?: boolean;
	errorText?: string;
	displayErrorText?: string;
}

/** Non-empty string or undefined — the wire shape's optional string fields. */
function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOp(value: unknown): EditOp | undefined {
	return value === "create" || value === "delete" || value === "update" ? value : undefined;
}

function asPerFileResults(value: unknown): EditPerFileResult[] {
	if (!Array.isArray(value)) return [];
	const out: EditPerFileResult[] = [];
	for (const entry of value) {
		if (entry == null || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.path !== "string") continue;
		out.push({
			path: record.path,
			diff: typeof record.diff === "string" ? record.diff : "",
			firstChangedLine: typeof record.firstChangedLine === "number" ? record.firstChangedLine : undefined,
			op: asOp(record.op),
			move: asString(record.move),
			sourcePath: asString(record.sourcePath),
			isError: record.isError === true,
			errorText: asString(record.errorText),
			displayErrorText: asString(record.displayErrorText),
		});
	}
	return out;
}

/** Added/removed line counts of a unified diff (file headers excluded). */
function diffStats(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

/** Synthesize a unified-diff-shaped block from an old/new text pair (args fallback). */
function oldNewDiff(oldStr: string | null | undefined, newStr: string | null | undefined): string {
	const lines: string[] = [];
	if (oldStr != null) for (const line of oldStr.split("\n")) lines.push(`-${line}`);
	if (newStr != null) for (const line of newStr.split("\n")) lines.push(`+${line}`);
	return lines.join("\n");
}

interface EditHeaderProps {
	op?: EditOp;
	/** Title override — set by move-only rows, which also take the move icon. */
	title?: string;
	path: string;
	/** Destination of a move/rename — rendered as `path → moveTo`. */
	moveTo?: string;
	firstChangedLine?: number;
	/** Diff whose +added/-removed stats ride the header; omitted when absent. */
	diff?: string;
	isError?: boolean;
	/** Allow one-click patch revert for finalized edits. */
	canRevert?: boolean;
	/** Tool-call identity scoping revert state so identical repeated edits remain revertible. */
	toolCallId?: string;
}

function EditHeader({
	op,
	title,
	path,
	moveTo,
	firstChangedLine,
	diff,
	isError,
	canRevert,
	toolCallId,
}: EditHeaderProps) {
	const t = useT();
	const cwd = useSessionStore(s => s.cwd);
	const sessionId = useSessionStore(s => s.sessionId);
	const tabId = useRuntimeTabId();
	const readOnly = useReadOnlyTranscript();
	const editKey = `${tabId ?? ""}\0${sessionId ?? ""}\0${toolCallId ?? ""}\0${path}`;
	const [reverting, setReverting] = useState(false);
	const [reverted, setReverted] = useState(() => revertedEdits.has(editKey));
	const [confirmOpen, setConfirmOpen] = useState(false);

	useEffect(() => {
		setReverted(revertedEdits.has(editKey));
	}, [editKey]);
	const revertPatch = useMemo(
		() =>
			canRevert && !readOnly && !isError && !moveTo && diff && path
				? buildUnifiedRevertPatch(diff, path, cwd, op, moveTo)
				: null,
		[canRevert, readOnly, isError, moveTo, diff, path, cwd, op],
	);
	const hasRevert = revertPatch !== null && typeof window.omp?.git?.revertPatch === "function";

	const handleRevert = async () => {
		setConfirmOpen(false);
		if (!revertPatch || !path || reverting || reverted) return;
		setReverting(true);
		try {
			const res = await window.omp.git.revertPatch(revertPatch, tabId ?? undefined);
			if (!res.ok) {
				toast({
					variant: "error",
					title: t("tools.edit.revertFailed"),
					message: res.error ?? t("common.unknownError"),
				});
				return;
			}
			rememberRevertedEdit(editKey);
			setReverted(true);
			toast({ variant: "success", message: t("tools.edit.reverted", { file: basename(path) }) });
		} catch (cause) {
			toast({ variant: "error", title: t("tools.edit.revertFailed"), message: describeError(cause) });
		} finally {
			setReverting(false);
		}
	};

	const Icon = op === "delete" ? Trash2 : op === "create" ? FilePlus2 : title != null ? ArrowRightLeft : Pencil;
	const label =
		title ??
		(op === "create"
			? t("tools.edit.op.create")
			: op === "delete"
				? t("tools.edit.op.delete")
				: t("tools.edit.op.edit"));
	const stats = useMemo(() => (diff ? diffStats(diff) : null), [diff]);
	return (
		<div className="flex items-center gap-1.5 font-mono text-omp-sm">
			<Icon size={12} className={cx("shrink-0", isError ? "text-[var(--omp-error)]" : "text-[var(--omp-dim)]")} />
			<span
				className={cx("shrink-0 font-semibold", isError ? "text-[var(--omp-error)]" : "text-[var(--omp-muted)]")}
			>
				{label}
			</span>
			{path && (
				<>
					<PathLink path={path} className="truncate text-[var(--omp-text)]">
						{basename(path)}
						{firstChangedLine ? `:${firstChangedLine}` : ""}
					</PathLink>
					<span className="truncate text-[var(--omp-dim)]">{dirname(path)}</span>
				</>
			)}
			{moveTo && (
				<>
					<span className="shrink-0 text-[var(--omp-dim)]">→</span>
					<PathLink path={moveTo} className="truncate text-[var(--omp-text)]">
						{basename(moveTo)}
					</PathLink>
					<span className="truncate text-[var(--omp-dim)]">{dirname(moveTo)}</span>
				</>
			)}
			{stats && (stats.added > 0 || stats.removed > 0) && (
				<span className="shrink-0 text-omp-xxs tabular-nums">
					<span className="text-[var(--omp-dim)]">[</span>
					{stats.added > 0 && <span className="text-[var(--omp-diff-added)]">+{stats.added}</span>}
					{stats.added > 0 && stats.removed > 0 && <span className="text-[var(--omp-dim)]">/</span>}
					{stats.removed > 0 && <span className="text-[var(--omp-diff-removed)]">-{stats.removed}</span>}
					<span className="text-[var(--omp-dim)]">]</span>
				</span>
			)}
			{hasRevert && (
				<>
					<button
						className="ml-auto inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-sans text-omp-xxs text-[var(--omp-dim)] transition-colors hover:bg-[var(--omp-bg-tertiary)] hover:text-[var(--omp-text)] disabled:opacity-50"
						disabled={reverting || reverted}
						onClick={() => setConfirmOpen(true)}
						title={t("tools.edit.revertHint")}
						type="button"
					>
						<Undo2 size={11} />
						<span>{t(reverted ? "tools.edit.revertedShort" : "tools.edit.revert")}</span>
					</button>
					<ConfirmDialog
						confirmLabel={t("tools.edit.revert")}
						message={t("tools.edit.revertHint")}
						onCancel={() => setConfirmOpen(false)}
						onConfirm={() => void handleRevert()}
						open={confirmOpen}
						title={`${t("tools.edit.revert")} ${basename(path)}`}
					/>
				</>
			)}
		</div>
	);
}

/** One file of a multi-file edit result: header + diff, or an inline op row. */
function PerFileEditBlock({
	file,
	canRevert,
	isPartial,
	toolCallId,
}: {
	file: EditPerFileResult;
	canRevert?: boolean;
	isPartial?: boolean;
	toolCallId?: string;
}) {
	const t = useT();
	const displayPath = file.sourcePath ?? file.path;

	if (file.isError) {
		return (
			<div className="flex flex-col gap-1.5">
				<EditHeader op={file.op} path={displayPath} moveTo={file.move} isError />
				<div className="whitespace-pre-wrap rounded bg-[var(--omp-tool-error-bg)] px-2 py-1.5 text-omp-sm text-[var(--omp-error)]">
					{sanitizeToolText(file.displayErrorText ?? file.errorText ?? t("tools.edit.failed"))}
				</div>
			</div>
		);
	}

	// Delete and move-only results carry no diff — inline status rows.
	if (!file.diff) {
		if (file.op === "delete") {
			return <EditHeader op="delete" path={displayPath} moveTo={file.move} />;
		}
		if (file.move || file.sourcePath) {
			return <EditHeader title={t("tools.edit.op.move")} path={displayPath} moveTo={file.move ?? file.path} />;
		}
		return (
			<div className="flex flex-col gap-1.5">
				<EditHeader op={file.op} path={displayPath} />
				{file.op !== "create" && (
					<div className="text-omp-sm italic text-[var(--omp-dim)]">
						{t("tools.edit.noChangesTo", { path: file.path })}
					</div>
				)}
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-1.5">
			<EditHeader
				op={file.op}
				path={displayPath}
				moveTo={file.move}
				firstChangedLine={file.firstChangedLine}
				diff={file.diff}
				canRevert={canRevert}
				toolCallId={toolCallId}
			/>
			<DiffView
				diff={file.diff}
				filePath={displayPath}
				isPartial={isPartial}
				className={cx("rounded", PREVIEW_SCROLL_LG)}
			/>
		</div>
	);
}

/**
 * File edit: op/path/stats header + unified diff from `details.diff` (or
 * `details.perFileResults` for multi-file batches), rendered via DiffView.
 * Delete/move-only ops render as inline rows. Falls back to the args
 * (edits[] pairs, patch diff, apply_patch input, legacy old/new strings)
 * while streaming or for history entries without details.
 */
export const EditRenderer = memo(function EditRenderer({
	toolCallId,
	args,
	result,
	isError,
	isPartial,
	partialResult,
}: ToolRendererProps) {
	const t = useT();
	const details = resultDetails(result) ?? resultDetails(partialResult);
	const perFileResults = asPerFileResults(details?.perFileResults);

	// Args drive the header and the no-details fallback (streaming previews,
	// legacy history). Replace mode: edits[] of old_text/new_text; patch mode:
	// edits[] of op/rename/diff; hashline: edits[] with per-entry paths.
	const argEdits = Array.isArray(args.edits)
		? args.edits.filter((entry): entry is Record<string, unknown> => entry != null && typeof entry === "object")
		: [];
	const firstEdit = argEdits[0];
	const argPaths = editArgumentPaths(args);
	const totalFiles = argPaths.length;

	const op = asOp(args.op) ?? asOp(firstEdit?.op) ?? asOp(details?.op);
	const rawPath = asString(details?.sourcePath) ?? argPaths[0] ?? asString(details?.path) ?? "";
	const rename =
		asString(args.rename) ?? asString(firstEdit?.rename) ?? asString(firstEdit?.move) ?? asString(details?.move);
	const detailDiff = typeof details?.diff === "string" ? details.diff : "";
	const firstChangedLine = typeof details?.firstChangedLine === "number" ? details.firstChangedLine : undefined;

	// Multi-file batch: one block per file result, plus a pending indicator
	// for files still being processed.
	if (perFileResults.length > 1 || (perFileResults.length > 0 && totalFiles > 1)) {
		const remaining = Math.max(0, totalFiles - perFileResults.length);
		return (
			<div className="flex flex-col gap-3">
				{perFileResults.map((file, index) => (
					<PerFileEditBlock
						key={`${index}:${file.path}`}
						file={file}
						canRevert={!isPartial}
						isPartial={isPartial}
						toolCallId={toolCallId ? `${toolCallId}:${index}` : undefined}
					/>
				))}
				{remaining > 0 && isPartial && (
					<div className="flex items-center gap-1.5 text-omp-sm text-[var(--omp-dim)]">
						<Circle aria-hidden size={7} className="fill-current text-[var(--omp-accent)]" />
						{t("tools.edit.morePending", { count: remaining, plural: remaining === 1 ? "" : "s" })}
					</div>
				)}
			</div>
		);
	}

	if (isError) {
		const bodyText = (resultBodyText(result) || resultBodyText(partialResult)).trim();
		const rawError = asString(details?.displayErrorText) ?? asString(details?.errorText) ?? bodyText;
		// Hashline-mismatch errors embed source context; a single minified line
		// can be enormous — cap before it enters the DOM.
		const { head: cappedError, omitted } = headLines(rawError || t("tools.edit.failed"), EDIT_ERROR_LINES);
		return (
			<div className="flex flex-col gap-1.5">
				<EditHeader op={op} path={rawPath} moveTo={rename} isError />
				<div className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded bg-[var(--omp-tool-error-bg)] px-2 py-1.5 text-omp-sm text-[var(--omp-error)]">
					{sanitizeToolText(cappedError)}
					{omitted > 0 && (
						<div className="mt-1 text-omp-xs opacity-70">
							{t("tools.read.more", { count: omitted, plural: omitted === 1 ? "" : "s" })}
						</div>
					)}
				</div>
			</div>
		);
	}

	// Authoritative single-file result.
	if (details) {
		// Delete / move-only: no diff to box — an inline status row.
		if (!detailDiff && (op === "delete" || rename)) {
			return (
				<EditHeader
					op={op}
					title={op === "delete" ? undefined : t("tools.edit.op.move")}
					path={rawPath}
					moveTo={rename}
				/>
			);
		}
		if (detailDiff) {
			return (
				<div className="flex flex-col gap-1.5">
					<EditHeader
						op={op}
						path={rawPath}
						moveTo={rename}
						firstChangedLine={firstChangedLine}
						diff={detailDiff}
						canRevert={!isPartial}
						toolCallId={toolCallId}
					/>
					<DiffView
						diff={detailDiff}
						filePath={rawPath}
						isPartial={isPartial}
						className={cx("rounded", PREVIEW_SCROLL_LG)}
					/>
				</div>
			);
		}
		// No textual diff: a create (header says it all) or a genuine no-op.
		return (
			<div className="flex flex-col gap-1.5">
				<EditHeader op={op} path={rawPath} moveTo={rename} />
				{op !== "create" && (
					<div className="text-omp-sm italic text-[var(--omp-dim)]">
						{rawPath ? t("tools.edit.noChangesTo", { path: rawPath }) : t("tools.edit.noChanges")}
					</div>
				)}
			</div>
		);
	}

	// ── No details yet (streaming) or legacy history: reconstruct from args. ──
	const argDiff = asString(args.diff) ?? asString(args.previewDiff);
	if (argDiff) {
		return (
			<div className="flex flex-col gap-1.5">
				<EditHeader op={op} path={rawPath} moveTo={rename} diff={argDiff} />
				<DiffView
					diff={argDiff}
					filePath={rawPath}
					isPartial={isPartial}
					className={cx("rounded", PREVIEW_SCROLL_LG)}
				/>
			</div>
		);
	}

	if (argEdits.length > 0) {
		// Hashline-style batches span files: no single header path, every
		// entry gets its own path label. A single entry's diff also feeds the
		// header stats.
		const multiFileArgs = totalFiles > 1;
		const single = argEdits.length === 1 ? argEdits[0] : undefined;
		const singleOld = single
			? (asString(single.old_text) ?? asString(single.old_string) ?? asString(single.oldText))
			: undefined;
		const singleNew = single
			? (asString(single.new_text) ?? asString(single.new_string) ?? asString(single.newText))
			: undefined;
		const singleDiff = single
			? (asString(single.diff) ??
				(singleOld != null || singleNew != null ? oldNewDiff(singleOld, singleNew) : undefined))
			: undefined;
		return (
			<div className="flex flex-col gap-1.5">
				<EditHeader op={op} path={multiFileArgs ? "" : rawPath} moveTo={rename} diff={singleDiff} />
				{argEdits.map((entry, index) => {
					const entryPath = asString(entry.path);
					const entryDiff = asString(entry.diff);
					const entryOld = asString(entry.old_text) ?? asString(entry.old_string) ?? asString(entry.oldText);
					const entryNew = asString(entry.new_text) ?? asString(entry.new_string) ?? asString(entry.newText);
					const entryOp = asOp(entry.op);
					const entryRename = asString(entry.rename) ?? asString(entry.move);
					const key = `${index}:${entryPath ?? ""}`;
					const showPathLabel = entryPath !== undefined && (multiFileArgs || entryPath !== rawPath);
					if (entryDiff) {
						return (
							<div key={key} className="flex flex-col gap-1">
								{showPathLabel && (
									<div className="truncate font-mono text-omp-xs text-[var(--omp-dim)]">{entryPath}</div>
								)}
								<DiffView
									diff={entryDiff}
									filePath={entryPath ?? rawPath}
									isPartial={isPartial}
									className={cx("rounded", PREVIEW_SCROLL_LG)}
								/>
							</div>
						);
					}
					if (entryOld != null || entryNew != null) {
						return (
							<div key={key} className="flex flex-col gap-1">
								{showPathLabel && (
									<div className="truncate font-mono text-omp-xs text-[var(--omp-dim)]">{entryPath}</div>
								)}
								<DiffView
									diff={oldNewDiff(entryOld, entryNew)}
									filePath={entryPath ?? rawPath}
									isPartial={isPartial}
									className={cx("rounded", PREVIEW_SCROLL_LG)}
								/>
							</div>
						);
					}
					if (entryOp === "delete" || entryRename) {
						return (
							<EditHeader
								key={key}
								op={entryOp}
								title={entryOp === "delete" ? undefined : t("tools.edit.op.move")}
								path={entryPath ?? rawPath}
								moveTo={entryRename}
							/>
						);
					}
					return null;
				})}
			</div>
		);
	}

	// apply_patch mode: the raw input is a patch document, not a unified diff.
	const patchInput = asString(args.input) ?? asString(args._input);
	if (patchInput) {
		return (
			<div className="flex flex-col gap-1.5">
				<EditHeader op={op} path={rawPath} moveTo={rename} />
				<CodeBlock
					code={patchInput}
					language="diff"
					showLanguage={false}
					showCopy={false}
					maxHeightClass="max-h-72"
				/>
			</div>
		);
	}

	// Single old/new pair (legacy replace args).
	const oldStr = asString(args.old_string) ?? asString(args.old_text) ?? asString(args.oldText);
	const newStr = asString(args.new_string) ?? asString(args.new_text) ?? asString(args.newText);
	if (oldStr != null || newStr != null) {
		const fallbackDiff = oldNewDiff(oldStr, newStr);
		return (
			<div className="flex flex-col gap-1.5">
				<EditHeader op={op} path={rawPath} moveTo={rename} diff={fallbackDiff} />
				<DiffView
					diff={fallbackDiff}
					filePath={rawPath}
					isPartial={isPartial}
					className={cx("rounded", PREVIEW_SCROLL_LG)}
				/>
			</div>
		);
	}

	if (isPartial) {
		return (
			<div className="flex items-center gap-1.5 text-omp-sm text-[var(--omp-dim)]">
				<Circle aria-hidden size={7} className="fill-current text-[var(--omp-accent)]" />
				{t("tools.edit.applying")}
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-1.5">
			<EditHeader op={op} path={rawPath} moveTo={rename} />
			<div className="text-omp-sm italic text-[var(--omp-dim)]">{t("tools.edit.applied")}</div>
		</div>
	);
});
