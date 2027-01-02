import {
	Archive,
	ArrowRightLeft,
	Bookmark,
	Bot,
	Check,
	ChevronRight,
	CircleAlert,
	Copy,
	CornerDownRight,
	FileDiff,
	FilePlus2,
	FileText,
	GitBranch,
	Pencil,
	RotateCw,
	Square,
	Terminal,
	Trash2,
	X,
} from "lucide-react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
	AgentMessage,
	AudioContent,
	ImageContent,
	MessageContent,
	ToolCallContent,
	VideoReferenceContent,
} from "../../../shared/rpc-types";
import { OutputText } from "../../lib/ansi";
import { splitAttachmentMentions } from "../../lib/attachment-mentions";
import { DiffView } from "../../lib/diff";
import { describeError, describeProviderError, isCyberPolicyError } from "../../lib/errors";
import {
	basename,
	copyText,
	cx,
	dirname,
	formatClock,
	formatTokens,
	languageFromPath,
	resultDetails,
	resultText,
	unlistedChangeCount,
} from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { onEscape } from "../../lib/keymap";
import { MarkdownRenderer } from "../../lib/markdown";
import {
	editableMessageText,
	forkSessionFromMessageInNewTab,
	isNarrationThinkingBlock,
	isReasoningThinkingBlock,
	isRenderableMessageText,
	resendEditedMessage,
} from "../../lib/messages";
import { extractModelMentions, type ModelMentionChip } from "../../lib/model-mentions";
import { PREVIEW_SCROLL_LG } from "../../lib/preview";
import { useTabRpc } from "../../lib/tab-rpc";
import { reportedReasoningTokens } from "../../lib/thinking";
import { saveEntryLabel, useEntryLabelsStore } from "../../stores/entry-labels";
import { useMessagesStore } from "../../stores/messages";
import { type SessionStore, useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { toolEntryKey, useToolsStore } from "../../stores/tools";
import { useUiStore } from "../../stores/ui";
import { Button } from "../common/Button";
import { Collapse, CollapseButton } from "../common/Collapse";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { CopyButton } from "../common/CopyButton";
import { FileAttachmentCard } from "../common/FileAttachmentCard";
import { ZoomableImage } from "../common/ImageViewer";
import { InlineAudioAttachment, InlineVideoAttachment, InlineVideoReference } from "../common/MediaAttachment";
import { TechnicalDetails } from "../common/TechnicalDetails";
import { PathLink } from "../tools/PathLink";
import { type RunningIndicator, ToolCard } from "../tools/ToolCard";
import { CodeBlock } from "./CodeBlock";
import { CustomMessageCard, isCustomMessageCardType } from "./CustomMessageCard";
import { isSilentAbort } from "./chat-stream-utils";
import { ThinkingBlock, type ThinkingBlockProps } from "./ThinkingBlock";
import { useReadOnlyTranscript } from "./transcript-mode";
import { UsageRow } from "./UsageRow";

export interface MessageBubbleProps {
	message: AgentMessage;
	/** Suppress per-message footer/padding inside an expanded Process group. */
	compact?: boolean;
	intermediate?: boolean;
	thinkingDisclosure?: ThinkingBlockProps["disclosure"];
	/** The timeline or process group can own the one animated running state. */
	runningIndicator?: RunningIndicator;
	/** Opening assistant emoji projected onto this user turn. */
	reaction?: string;
	/** Identical failed replies collapsed into this one (auto-retry attempts). */
	repeats?: number;
}

const COMPACTION_METHOD_KEYS: Record<string, string> = {
	remote: "chat.context.compactionMethod.remote",
	soft: "chat.context.compactionMethod.soft",
	handoff: "chat.context.compactionMethod.handoff",
	snapcompact: "chat.context.compactionMethod.snapcompact",
	spotlight: "chat.context.compactionMethod.spotlight",
	shake: "chat.context.compactionMethod.shake",
	smolscan: "chat.context.compactionMethod.smolscan",
};

const LARGE_INLINE_IMAGE_BASE64_CHARS = 100_000;
const inlineImageBlobCache = new Map<string, { url: string; refs: number }>();

function decodeBase64Bytes(base64: string): Uint8Array<ArrayBuffer> {
	const ctor = Uint8Array as typeof Uint8Array & { fromBase64?: (input: string) => Uint8Array<ArrayBuffer> };
	if (typeof ctor.fromBase64 === "function") return ctor.fromBase64(base64);
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function acquireInlineImageBlobUrl(mimeType: string, data: string): string | null {
	if (typeof window === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
		return null;
	}
	const key = `${mimeType}\0${data}`;
	const existing = inlineImageBlobCache.get(key);
	if (existing) {
		existing.refs += 1;
		return existing.url;
	}
	try {
		const blob = new Blob([decodeBase64Bytes(data)], { type: mimeType });
		const url = URL.createObjectURL(blob);
		if (typeof url !== "string" || !url.startsWith("blob:")) return null;
		inlineImageBlobCache.set(key, { url, refs: 1 });
		return url;
	} catch {
		return null;
	}
}

function releaseInlineImageBlobUrl(mimeType: string, data: string): void {
	const key = `${mimeType}\0${data}`;
	const entry = inlineImageBlobCache.get(key);
	if (!entry) return;
	entry.refs -= 1;
	if (entry.refs <= 0) {
		inlineImageBlobCache.delete(key);
		if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
			try {
				URL.revokeObjectURL(entry.url);
			} catch {
				/* already revoked */
			}
		}
	}
}

function InlineImage({ image }: { image: ImageContent }) {
	const t = useT();
	const canUseBlob =
		image.data.length > LARGE_INLINE_IMAGE_BASE64_CHARS &&
		typeof window !== "undefined" &&
		typeof URL !== "undefined" &&
		typeof URL.createObjectURL === "function";
	const [blobUrl, setBlobUrl] = useState<string | null>(null);
	const [blobFailed, setBlobFailed] = useState(false);
	useEffect(() => {
		if (!canUseBlob) {
			setBlobUrl(null);
			setBlobFailed(false);
			return;
		}
		const url = acquireInlineImageBlobUrl(image.mimeType, image.data);
		if (!url) {
			setBlobUrl(null);
			setBlobFailed(true);
			return;
		}
		setBlobFailed(false);
		setBlobUrl(url);
		return () => releaseInlineImageBlobUrl(image.mimeType, image.data);
	}, [canUseBlob, image.mimeType, image.data]);
	const src = canUseBlob && !blobFailed ? (blobUrl ?? undefined) : `data:${image.mimeType};base64,${image.data}`;
	return (
		<ZoomableImage
			src={src}
			alt={t("chat.attachedImage")}
			decoding="async"
			loading="lazy"
			onOpenInPanel={() =>
				useUiStore
					.getState()
					.openImagePreview(`data:${image.mimeType};base64,${image.data}`, t("chat.attachedImage"))
			}
			className="my-1 max-h-48 max-w-64 rounded-md border border-[var(--omp-border-muted)] object-contain"
		/>
	);
}

/**
 * A reply the provider failed. The latest one, once the agent has settled,
 * offers Retry (the agent's own /retry, which knows what the failed turn was);
 * older ones are history and only say what went wrong.
 */
/** The agent's text for a plain user abort, which adds nothing to "Stopped". */
const GENERIC_ABORT_RE =
	/^(?:(?:Request was aborted|Stopped before model call|Interrupted by user|Stopped by parent agent)\.?)?$/i;

const QUIET_USER_INTERRUPT_FLAG = 0x0400_0000;

function isQuietUserInterrupt(message: AgentMessage): boolean {
	return (
		((message.errorId ?? 0) & QUIET_USER_INTERRUPT_FLAG) !== 0 ||
		message.errorMessage === "Interrupted by user" ||
		message.errorMessage === "Stopped by parent agent"
	);
}

function MessageError({ message, repeats = 1 }: { message: AgentMessage; repeats?: number }) {
	const t = useT();
	const rpc = useTabRpc();
	const [retrying, setRetrying] = useState(false);
	const retryingRef = useRef(false);
	const readOnly = useReadOnlyTranscript();
	const isLatest = useMessagesStore(s => (s.liveMessages.at(-1) ?? s.messages.at(-1)) === message);
	const idle = useSessionStore(s => !s.isStreaming && s.retryInfo === null && s.status === "ready");
	const stillTrying = useSessionStore(s => s.isStreaming || s.retryInfo !== null) && isLatest && !readOnly;
	if (isSilentAbort(message)) return null;
	const retry = async () => {
		if (retryingRef.current) return;
		retryingRef.current = true;
		setRetrying(true);
		try {
			const response = await rpc.retry();
			if (!response.success) throw new Error(response.error);
			if (!(response.data as { retried?: boolean } | undefined)?.retried) {
				toast({ variant: "warning", title: t("palette.retryNothing"), message: t("palette.retryNothingDesc") });
			}
		} catch (cause) {
			toast({ variant: "error", title: t("chat.error.retryFailed"), message: describeError(cause) });
		} finally {
			retryingRef.current = false;
			setRetrying(false);
		}
	};
	const policyBlocked = isCyberPolicyError(message.errorMessage);
	const retryButton = !policyBlocked && !readOnly && isLatest && idle && (
		<button
			type="button"
			disabled={retrying}
			onClick={() => void retry()}
			className="omp-pressable -my-0.5 flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--omp-border)] px-2.5 text-omp-sm font-medium text-[var(--omp-text)] hover:bg-[var(--omp-selected-bg)] disabled:opacity-50"
		>
			<RotateCw aria-hidden size={12} className={cx(retrying && "animate-spin")} />
			{t("common.retry")}
		</button>
	);
	// A reply the user stopped is not a failure: a calm interrupted pill, with
	// the abort reason only when it says more than that the request was aborted.
	if (message.stopReason === "aborted" || isQuietUserInterrupt(message)) {
		const quiet = isQuietUserInterrupt(message);
		const reason = quiet || GENERIC_ABORT_RE.test(message.errorMessage?.trim() ?? "") ? null : message.errorMessage;
		return (
			<div className="omp-message-stopped flex min-h-(--omp-step-height) min-w-0 items-center gap-2 px-1 text-omp-sm text-[var(--omp-dim)]">
				<span className="omp-interrupted-pill shrink-0">
					<Square aria-hidden size={9} className="shrink-0 fill-current" />
					{t("chat.interruptedBadge")}
				</span>
				{reason && (
					<span className="min-w-0 truncate text-[var(--omp-muted)]" title={reason}>
						{describeProviderError(reason)}
					</span>
				)}
				{retryButton}
			</div>
		);
	}
	const described = describeProviderError(message.errorMessage);
	return (
		<div
			role={stillTrying ? "status" : "alert"}
			className={cx(
				"omp-message-error mt-2 flex min-w-0 items-start gap-3 rounded-xl border px-3.5 py-2.5",
				stillTrying && "omp-message-error-retrying",
			)}
		>
			<CircleAlert
				aria-hidden
				size={15}
				className={cx("mt-0.5 shrink-0", stillTrying ? "text-[var(--omp-warning)]" : "text-[var(--omp-error)]")}
			/>
			<div className="min-w-0 flex-1">
				<p className="text-omp-md font-medium text-[var(--omp-text)]">
					{policyBlocked
						? t("chat.error.cyberPolicyTitle")
						: stillTrying
							? t("chat.error.retryingTitle")
							: t("chat.error.title")}
					{repeats > 1 && (
						<span className="ml-2 text-omp-sm font-normal tabular-nums text-[var(--omp-dim)]">
							{t("chat.error.repeats", { count: repeats })}
						</span>
					)}
				</p>
				<p className="mt-0.5 break-words text-omp-sm text-[var(--omp-muted)]">{described}</p>
				{policyBlocked && (
					<a
						className="mt-1 inline-block text-omp-sm text-(--omp-link) hover:underline"
						href="https://learn.chatgpt.com/docs/cyber-safety#false-positives"
						rel="noreferrer"
						target="_blank"
					>
						{t("chat.error.cyberPolicyHelp")}
					</a>
				)}
				<TechnicalDetails className="mt-1" raw={message.errorMessage} shown={described} />
			</div>
			{retryButton}
		</div>
	);
}

interface BashFileChange {
	tool: "edit" | "write";
	path: string;
	sourcePath?: string;
	move?: string;
	diff?: string;
	content?: string;
	op?: string;
	firstChangedLine?: number;
}

function extractBashFileChanges(result: unknown): BashFileChange[] {
	const details = resultDetails(result);
	const raw = details?.changes;
	if (!Array.isArray(raw)) return [];
	const out: BashFileChange[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		if (record.tool !== "edit" && record.tool !== "write") continue;
		const args =
			record.args && typeof record.args === "object" && !Array.isArray(record.args)
				? (record.args as Record<string, unknown>)
				: {};
		const inner =
			record.inner && typeof record.inner === "object" && !Array.isArray(record.inner)
				? (record.inner as Record<string, unknown>)
				: {};
		const rawSourcePath = typeof inner.sourcePath === "string" && inner.sourcePath ? inner.sourcePath : undefined;
		const innerPath = typeof inner.path === "string" && inner.path ? inner.path : undefined;
		const move =
			(typeof inner.move === "string" && inner.move) ||
			(typeof args.rename === "string" && args.rename) ||
			(typeof args.move === "string" && args.move) ||
			(rawSourcePath && innerPath && innerPath !== rawSourcePath ? innerPath : undefined);
		const sourcePath = rawSourcePath || (move && typeof args.path === "string" && args.path ? args.path : undefined);
		const path =
			move ||
			(typeof args.path === "string" && args.path) ||
			innerPath ||
			(typeof inner.resolvedPath === "string" && inner.resolvedPath) ||
			"";
		if (!path) continue;
		out.push({
			tool: record.tool,
			path,
			sourcePath,
			move,
			diff: typeof inner.diff === "string" && inner.diff ? inner.diff : undefined,
			content: typeof args.content === "string" ? args.content : undefined,
			op: move
				? "move"
				: typeof inner.op === "string"
					? inner.op
					: typeof args.op === "string"
						? args.op
						: undefined,
			firstChangedLine: typeof inner.firstChangedLine === "number" ? inner.firstChangedLine : undefined,
		});
	}
	return out;
}

/**
 * Cheaply count added/removed lines in a unified or numbered diff without
 * running full `parseDiff`, keeping heavy diff parsing lazy until expanded.
 */
function countDiffLines(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	let offset = 0;
	let sawHunk = false;
	while (offset <= diff.length) {
		const nl = diff.indexOf("\n", offset);
		const end = nl === -1 ? diff.length : nl;
		const len = end - offset;
		if (len > 0) {
			const ch = diff.charCodeAt(offset);
			if (
				ch === 64 /* '@' */ &&
				diff.startsWith("@@", offset) &&
				(diff.charCodeAt(offset + 2) === 32 ||
					diff.charCodeAt(offset + 2) === 9 ||
					diff.charCodeAt(offset + 2) === 45)
			) {
				sawHunk = true;
			} else if (
				(ch === 100 /* 'd' */ && diff.startsWith("diff --git ", offset)) ||
				(ch === 73 /* 'I' */ && diff.startsWith("Index: ", offset))
			) {
				sawHunk = false;
			} else if (ch === 43 /* '+' */) {
				if (sawHunk || !diff.startsWith("+++", offset)) added += 1;
			} else if (ch === 45 /* '-' */) {
				if (sawHunk || !diff.startsWith("---", offset)) removed += 1;
			}
		}
		if (nl === -1) break;
		offset = nl + 1;
	}
	return { added, removed };
}

function BashFileChangeCard({ change }: { change: BashFileChange }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const isMove =
		change.op === "move" || Boolean(change.move) || Boolean(change.sourcePath && change.sourcePath !== change.path);
	const isDelete = change.op === "delete";
	const isWrite = change.tool === "write";
	const Icon = isMove ? ArrowRightLeft : isDelete ? Trash2 : isWrite ? FilePlus2 : Pencil;
	const stats = useMemo(() => (change.diff ? countDiffLines(change.diff) : null), [change.diff]);
	const hasBody = Boolean(change.diff || change.content);
	return (
		<div className="overflow-hidden rounded-lg border border-[var(--omp-border-muted)]">
			<div
				className={cx(
					"flex w-full min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left font-mono text-omp-xs transition-colors",
					hasBody && "hover:bg-[var(--omp-selected-bg)]/50",
				)}
			>
				<button
					type="button"
					aria-expanded={hasBody ? open : undefined}
					disabled={!hasBody}
					onClick={() => hasBody && setOpen(v => !v)}
					className="flex shrink-0 items-center gap-1.5 text-left"
				>
					{hasBody ? (
						<ChevronRight
							aria-hidden
							size={12}
							className={cx("omp-disclosure-chevron shrink-0 text-[var(--omp-dim)]", open && "rotate-90")}
						/>
					) : (
						<span aria-hidden className="inline-block w-3 shrink-0" />
					)}
					<Icon aria-hidden size={12} className="shrink-0 text-[var(--omp-dim)]" />
					<span className="shrink-0 font-semibold text-[var(--omp-muted)]">
						{isMove
							? t("tools.edit.op.move")
							: isDelete
								? t("tools.edit.op.delete")
								: isWrite
									? t("tools.edit.op.create")
									: t("tools.edit.op.edit")}
					</span>
				</button>
				{isMove && change.sourcePath ? (
					<span className="flex min-w-0 flex-1 items-center gap-1">
						<span className="min-w-0 truncate text-[var(--omp-dim)]" title={change.sourcePath}>
							{change.sourcePath}
						</span>
						<span className="shrink-0 text-[var(--omp-dim)]">→</span>
						<PathLink path={change.path} className="min-w-0 truncate text-[var(--omp-text)]">
							{change.path}
						</PathLink>
					</span>
				) : (
					<span className="min-w-0 flex-1 truncate">
						<PathLink path={change.path} className="truncate text-[var(--omp-text)]">
							{basename(change.path)}
							{change.firstChangedLine ? `:${change.firstChangedLine}` : ""}
						</PathLink>
						{dirname(change.path) && <span className="ml-1.5 text-[var(--omp-dim)]">{dirname(change.path)}</span>}
					</span>
				)}
				{stats && (stats.added > 0 || stats.removed > 0) && (
					<span className="shrink-0 tabular-nums text-omp-xxs">
						{stats.added > 0 && <span className="text-[var(--omp-diff-added)]">+{stats.added}</span>}
						{stats.added > 0 && stats.removed > 0 && <span className="mx-0.5 text-[var(--omp-dim)]">/</span>}
						{stats.removed > 0 && <span className="text-[var(--omp-diff-removed)]">-{stats.removed}</span>}
					</span>
				)}
			</div>
			{hasBody && (
				<Collapse open={open}>
					<div className="border-t border-[var(--omp-border-muted)]/70 p-2">
						{change.diff ? (
							<DiffView diff={change.diff} filePath={change.path} className={cx("rounded", PREVIEW_SCROLL_LG)} />
						) : change.content != null ? (
							<CodeBlock
								code={change.content}
								language={languageFromPath(change.path)}
								showLanguage={false}
								showCopy={false}
								maxHeightClass="max-h-72"
							/>
						) : null}
					</div>
				</Collapse>
			)}
		</div>
	);
}

const BATCHED_FILE_CHANGES_THRESHOLD = 10;

export function commonDirectoryPrefix(paths: readonly string[]): string {
	if (paths.length === 0) return "";
	const dirs = paths.map(filePath => dirname(filePath.replace(/\\/g, "/")));
	if (dirs.some(dir => !dir)) return "";
	const allPosixRooted = dirs.every(dir => dir.startsWith("/"));
	const anyPosixRooted = dirs.some(dir => dir.startsWith("/"));
	if (anyPosixRooted && !allPosixRooted) return "";
	const first = dirs[0]!.split("/").filter(Boolean);
	let sharedLen = first.length;
	for (let i = 1; i < dirs.length; i++) {
		const segments = dirs[i]!.split("/").filter(Boolean);
		sharedLen = Math.min(sharedLen, segments.length);
		for (let j = 0; j < sharedLen; j++) {
			if (first[j] !== segments[j]) {
				sharedLen = j;
				break;
			}
		}
		if (sharedLen === 0) return "";
	}
	const joined = first.slice(0, sharedLen).join("/");
	if (!joined) return "";
	if (allPosixRooted) return `/${joined}`;
	if (/^[A-Za-z]:$/.test(joined)) return `${joined}/`;
	return joined;
}

function aggregateDiffCounts(changes: readonly BashFileChange[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const change of changes) {
		if (!change.diff) continue;
		const counts = countDiffLines(change.diff);
		added += counts.added;
		removed += counts.removed;
	}
	return { added, removed };
}

function BashFileChangesStrip({ toolCallId }: { toolCallId: string }) {
	const t = useT();
	const [batchExpanded, setBatchExpanded] = useState(false);
	const entry = useToolsStore(s => s.activeTools.get(toolCallId));
	const settledResult = entry && (entry.status === "done" || entry.status === "error") ? entry.result : undefined;
	const changes = useMemo(() => (settledResult ? extractBashFileChanges(settledResult) : []), [settledResult]);
	const isBatched = changes.length >= BATCHED_FILE_CHANGES_THRESHOLD;
	const commonDir = useMemo(
		() => (isBatched ? commonDirectoryPrefix(changes.map(change => change.path)) : ""),
		[changes, isBatched],
	);
	const totals = useMemo(
		() => (isBatched ? aggregateDiffCounts(changes) : { added: 0, removed: 0 }),
		[changes, isBatched],
	);
	if (changes.length === 0) return null;
	const unlisted = unlistedChangeCount(settledResult);
	const count = changes.length + unlisted;
	if (isBatched) {
		return (
			<div className="omp-bash-changes-strip">
				<div className="overflow-hidden rounded-lg border border-[var(--omp-border-muted)]">
					<button
						type="button"
						aria-expanded={batchExpanded}
						onClick={() => setBatchExpanded(value => !value)}
						className="omp-pressable flex w-full min-w-0 cursor-pointer items-center gap-2 px-2.5 py-2 text-left font-mono text-omp-xs transition-colors hover:bg-[var(--omp-selected-bg)]/50 focus-visible:outline-2 focus-visible:outline-(--omp-accent)"
					>
						<ChevronRight
							aria-hidden
							size={12}
							className={cx(
								"omp-disclosure-chevron shrink-0 text-[var(--omp-dim)]",
								batchExpanded && "rotate-90",
							)}
						/>
						<FileDiff aria-hidden size={12} className="shrink-0 text-[var(--omp-dim)]" />
						<span className="shrink-0 font-semibold text-[var(--omp-text)]">
							{t("chat.bashFileChanges", { count, plural: count === 1 ? "" : "s" })}
						</span>
						{commonDir && (
							<span className="min-w-0 flex-1 truncate text-[var(--omp-dim)]" title={commonDir}>
								{t("chat.bashFileChanges.inDir", { dir: commonDir })}
							</span>
						)}
						{!commonDir && <span className="flex-1" />}
						{(totals.added > 0 || totals.removed > 0) && (
							<span className="shrink-0 tabular-nums text-omp-xxs">
								{totals.added > 0 && <span className="text-[var(--omp-diff-added)]">+{totals.added}</span>}
								{totals.added > 0 && totals.removed > 0 && (
									<span className="mx-0.5 text-[var(--omp-dim)]">/</span>
								)}
								{totals.removed > 0 && (
									<span className="text-[var(--omp-diff-removed)]">-{totals.removed}</span>
								)}
							</span>
						)}
					</button>
					<Collapse open={batchExpanded}>
						<div className="space-y-1.5 border-t border-[var(--omp-border-muted)]/70 p-2">
							{changes.map((change, index) => (
								<BashFileChangeCard key={`${change.path}:${index}`} change={change} />
							))}
							{unlisted > 0 && (
								<div className="px-1 text-omp-xs text-[var(--omp-dim)]">
									{t("chat.bashFileChanges.unlisted", { count: unlisted })}
								</div>
							)}
						</div>
					</Collapse>
				</div>
			</div>
		);
	}
	return (
		<div className="omp-bash-changes-strip">
			<div className="flex items-center gap-1.5 px-1 text-omp-xs font-medium text-[var(--omp-dim)]">
				<FileDiff aria-hidden size={12} className="shrink-0" />
				<span>{t("chat.bashFileChanges", { count, plural: count === 1 ? "" : "s" })}</span>
			</div>
			{changes.map((change, index) => (
				<BashFileChangeCard key={`${change.path}:${index}`} change={change} />
			))}
			{unlisted > 0 && (
				<div className="px-1 text-omp-xs text-[var(--omp-dim)]">
					{t("chat.bashFileChanges.unlisted", { count: unlisted })}
				</div>
			)}
		</div>
	);
}

/** ToolCard subscribes to the tools store itself, so the tool result lands inline. */
function ToolCardWithResult({ call, runningIndicator }: { call: ToolCallContent; runningIndicator: RunningIndicator }) {
	const key = toolEntryKey(call);
	const isShellOrEval = call.name === "bash" || call.name === "eval";
	return (
		<>
			<ToolCard
				toolCallId={key}
				toolName={call.name}
				intent={call.intent}
				args={call.arguments}
				runningIndicator={runningIndicator}
			/>
			{isShellOrEval && <BashFileChangesStrip toolCallId={key} />}
		</>
	);
}

function SlashCommandOutputBubble({ message, compact }: { message: AgentMessage; compact: boolean }) {
	const t = useT();
	const body = resultText(message.content).trim();
	const details = resultDetails(message);
	const command = typeof details?.command === "string" && details.command.trim() ? details.command.trim() : null;
	return (
		<div
			className={cx(
				"omp-custom-turn ps-(--omp-editorial-inset) pe-(--omp-editorial-edge)",
				compact ? "py-1.5" : "py-2.5",
			)}
		>
			<div className="omp-transcript-content omp-slash-output-card">
				<div className="mb-1.5 flex items-center gap-1.5 text-omp-xs font-semibold text-[var(--omp-dim)]">
					<Terminal aria-hidden size={12} className="shrink-0 text-[var(--omp-accent)]" />
					<span>{t("chat.commandOutput")}</span>
					{command && <span className="truncate font-mono font-normal text-[var(--omp-muted)]">{command}</span>}
					{body && <CopyButton className="ml-auto font-normal" text={body} />}
				</div>
				{body && (
					<pre
						className={cx(
							"font-mono text-omp-xs leading-[1.55] break-words whitespace-pre-wrap text-[var(--omp-text)]",
							PREVIEW_SCROLL_LG,
						)}
					>
						<OutputText text={body} />
					</pre>
				)}
			</div>
		</div>
	);
}

const FILE_PREVIEW_CHARS = 12_000;

function ExecutionBubble({ message }: { message: AgentMessage }) {
	const t = useT();
	const rpc = useTabRpc();
	// Local placeholder appended by the composer while an `$` eval is in flight
	// (InputArea): offers abortEval; the hydrated transcript record replaces it
	// on completion, mirroring the bash flow.
	const running = message.running === true;
	const [abortSent, setAbortSent] = useState(false);
	const abortSentRef = useRef(false);
	const readOnly = useReadOnlyTranscript();
	const handleAbortEval = async () => {
		if (abortSentRef.current) return;
		abortSentRef.current = true;
		setAbortSent(true);
		try {
			const response = await rpc.abortEval();
			if (!response.success) {
				abortSentRef.current = false;
				setAbortSent(false);
				toast({ variant: "error", message: describeError(response.error) });
			}
		} catch (cause) {
			abortSentRef.current = false;
			setAbortSent(false);
			toast({ variant: "error", message: describeError(cause) });
		}
	};
	const python = message.role === "pythonExecution";
	const input = python ? message.code : message.command;
	const status = running
		? t("chat.exec.running")
		: message.cancelled
			? t("chat.exec.cancelled")
			: message.exitCode == null
				? t("chat.exec.finished")
				: t("chat.exec.exit", { code: message.exitCode });
	const failed = !running && (message.cancelled || (message.exitCode != null && message.exitCode !== 0));

	return (
		<div className="omp-execution-turn px-6 py-4">
			<div className="omp-transcript-content omp-surface-card overflow-hidden rounded-xl border border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)]">
				<div className="omp-card-header-tint flex items-center gap-2 border-b border-[var(--omp-border-muted)] px-3.5 py-2">
					<span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--omp-selected-bg)] text-[var(--omp-status-path)]">
						<Terminal size={11} />
					</span>
					<span className="text-omp-sm font-semibold text-[var(--omp-text)]">
						{python ? t("chat.exec.python") : t("chat.exec.shell")}
					</span>
					<span
						className="ml-auto rounded-full px-2 py-0.5 font-mono text-omp-xxs font-medium tracking-wide"
						style={{
							background: running
								? "var(--omp-info-dim)"
								: failed
									? "var(--omp-error-dim)"
									: "var(--omp-success-dim)",
							color: running ? "var(--omp-info)" : failed ? "var(--omp-error)" : "var(--omp-success)",
						}}
					>
						{status}
					</span>
					{running && !readOnly && (
						<button
							type="button"
							disabled={abortSent}
							title={t("common.cancel")}
							onClick={() => void handleAbortEval()}
							className="omp-pressable flex items-center rounded-full px-2 py-0.5 text-omp-xxs font-medium tracking-wide text-[var(--omp-error)] hover:bg-[var(--omp-error-dim)] disabled:opacity-50"
						>
							{t("common.cancel")}
						</button>
					)}
				</div>
				{input && (
					<pre className="border-b border-[var(--omp-border-muted)] px-3.5 py-2.5 font-mono text-omp-sm leading-[1.6] break-words whitespace-pre-wrap text-[var(--omp-status-path)]">
						{python ? input : `$ ${input}`}
					</pre>
				)}
				{!running && (
					<pre
						className={cx(
							"px-3.5 py-2.5 font-mono text-omp-sm leading-[1.6] break-words whitespace-pre-wrap text-[var(--omp-tool-output)]",
							PREVIEW_SCROLL_LG,
						)}
					>
						{message.output ? <OutputText text={message.output} /> : t("chat.exec.noOutput")}
						{message.truncated ? `\n${t("chat.exec.truncated")}` : ""}
					</pre>
				)}
			</div>
		</div>
	);
}

function ContextBubble({ message }: { message: AgentMessage }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const isFiles = message.role === "fileMention";
	const collapseDetails = (event: MouseEvent<HTMLButtonElement>) => {
		event.currentTarget.closest("details")?.removeAttribute("open");
	};
	const compactionMethodKey = message.method ? COMPACTION_METHOD_KEYS[message.method] : undefined;
	const compactionMethod = message.method
		? compactionMethodKey
			? t(compactionMethodKey)
			: message.method
		: undefined;
	const label =
		message.role === "compactionSummary"
			? compactionMethod && message.tokensBefore !== undefined && message.tokensAfter !== undefined
				? t("chat.context.compactedByFromTo", {
						method: compactionMethod,
						before: formatTokens(message.tokensBefore),
						after: formatTokens(message.tokensAfter),
					})
				: compactionMethod
					? t("chat.context.compactedBy", { method: compactionMethod })
					: message.tokensBefore
						? t("chat.context.compactedFrom", { tokens: message.tokensBefore.toLocaleString() })
						: t("chat.context.compacted")
			: message.role === "branchSummary"
				? t("chat.context.branchSummary")
				: t("chat.context.referencedFiles");

	return (
		<div className="omp-context-turn px-6 py-3">
			<div className="omp-transcript-content omp-surface-card rounded-xl border border-[var(--omp-border-muted)] bg-[var(--omp-custom-msg-bg)] px-4 py-3.5">
				<div className="mb-2 flex items-center gap-1.5 text-omp-xs font-semibold text-[var(--omp-status-context)]">
					{isFiles ? <FileText size={12} /> : <Archive size={12} />}
					{label}
				</div>
				{isFiles ? (
					<div className="space-y-1.5">
						{(message.files ?? []).map(file => (
							<details
								className="overflow-hidden rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)]"
								key={file.path}
							>
								<summary className="cursor-pointer px-3 py-2 font-mono text-omp-sm text-[var(--omp-status-path)]">
									{file.path}
									{file.skippedReason ? ` — ${file.skippedReason}` : ""}
								</summary>
								<pre
									className={cx(
										"border-t border-[var(--omp-border-muted)] px-3 py-2.5 font-mono text-omp-xs leading-[1.6] break-words whitespace-pre-wrap text-[var(--omp-tool-output)]",
										PREVIEW_SCROLL_LG,
									)}
								>
									{file.content.slice(0, FILE_PREVIEW_CHARS)}
									{file.content.length > FILE_PREVIEW_CHARS ? `\n${t("chat.context.previewTruncated")}` : ""}
								</pre>
								<CollapseButton label={t("chat.context.collapseDetails")} onClick={collapseDetails} />
							</details>
						))}
					</div>
				) : (
					<>
						{message.shortSummary && <MarkdownRenderer content={message.shortSummary} />}
						{typeof message.warning === "string" && (
							<p role="status" className="text-omp-md text-(--omp-warning)">
								{message.warning}
							</p>
						)}
						<details onToggle={event => setExpanded(event.currentTarget.open)}>
							<summary className="cursor-pointer py-2 text-omp-md text-(--omp-muted)">
								{t("chat.context.details")}
							</summary>
							{expanded && (
								<>
									<div className={PREVIEW_SCROLL_LG}>
										<MarkdownRenderer content={message.summary ?? ""} />
									</div>
									<CollapseButton label={t("chat.context.collapseDetails")} onClick={collapseDetails} />
								</>
							)}
						</details>
					</>
				)}
			</div>
		</div>
	);
}

/**
 * A delegated prompt is often long and full of scaffolding: three lines until
 * the reader asks for all of it (plan/24 §5.4).
 */
function ClampedAssignment({ children }: { children: ReactNode }) {
	const t = useT();
	const ref = useRef<HTMLDivElement>(null);
	const [expanded, setExpanded] = useState(false);
	const [overflows, setOverflows] = useState(false);
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element || expanded) return;
		const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [expanded]);
	return (
		<>
			<div
				className={cx(!expanded && "omp-assignment-clamp", !expanded && overflows && "omp-assignment-cut")}
				ref={ref}
			>
				{children}
			</div>
			{(overflows || expanded) && (
				<button
					aria-expanded={expanded}
					className="omp-pressable mt-1 text-omp-sm font-medium text-[var(--omp-link)] hover:underline"
					onClick={() => setExpanded(value => !value)}
					type="button"
				>
					{expanded ? t("agents.page.showLess") : t("agents.page.showAll")}
				</button>
			)}
		</>
	);
}

interface UserMessageEditorProps {
	initialText: string;
	hasAttachments: boolean;
	submitting: boolean;
	disabled: boolean;
	onCancel: () => void;
	onSubmit: (draft: string) => void;
}

function resizeEditTextarea(el: HTMLTextAreaElement | null): void {
	if (!el || !Number.isFinite(el.scrollHeight) || el.scrollHeight <= 0) return;
	el.style.height = "auto";
	el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
}

/** Inline editor shown inside a user chat bubble; forks and resends only on Send (#103). */
function UserMessageEditor({
	initialText,
	hasAttachments,
	submitting,
	disabled,
	onCancel,
	onSubmit,
}: UserMessageEditorProps) {
	const t = useT();
	const shiftEnterToSend = useUiStore(s => s.shiftEnterToSend);
	const [draft, setDraft] = useState(initialText);
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	useEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		el.focus?.();
		el.setSelectionRange?.(el.value.length, el.value.length);
	}, []);

	useLayoutEffect(() => {
		resizeEditTextarea(textareaRef.current);
	}, []);

	const canSend = !submitting && !disabled && (draft.trim().length > 0 || hasAttachments);
	const sendKey = shiftEnterToSend ? "Shift+Enter" : "Enter";

	const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (
			onEscape(event, () => {
				if (!submitting) onCancel();
			})
		) {
			event.stopPropagation();
			return;
		}
		if (isImeKeyEvent(event)) return;
		if (event.key === "Enter") {
			const shouldSend =
				!event.altKey && (event.metaKey || event.ctrlKey || (shiftEnterToSend ? event.shiftKey : !event.shiftKey));
			if (shouldSend) {
				event.preventDefault();
				if (canSend) onSubmit(draft);
			}
		}
	};

	return (
		<div className="flex flex-col gap-2">
			<textarea
				ref={textareaRef}
				aria-label={t("chat.editMessageLabel")}
				className="w-full resize-none overflow-y-auto rounded-lg border border-[var(--omp-input-focus-border)] bg-[var(--omp-input-bg)] px-2.5 py-2 text-omp-md leading-[1.6] text-[var(--omp-text)] outline-none focus:ring-1 focus:ring-[var(--omp-accent)]"
				disabled={submitting}
				onChange={event => {
					setDraft(event.target.value);
					resizeEditTextarea(event.currentTarget);
				}}
				onKeyDown={handleKeyDown}
				rows={2}
				value={draft}
			/>
			<div className="flex items-center justify-end gap-1.5">
				<Button disabled={submitting} onClick={onCancel} size="sm" variant="ghost">
					{t("common.cancel")}
				</Button>
				<Button
					disabled={!canSend}
					loading={submitting}
					onClick={() => onSubmit(draft)}
					size="sm"
					title={t("input.send", { sendKey })}
					variant="primary"
				>
					{t("chat.editSend")}
				</Button>
			</div>
		</div>
	);
}

type PendingInterruptAction =
	{ kind: "branch" } | { kind: "edit"; draft: string; images: ImageContent[]; audios: AudioContent[] };

/**
 * One finalized message. User messages sit right-aligned; assistant messages
 * render text, thinking, images, and tool cards. Standalone toolResult messages
 * are folded into their matching card through the tools store.
 */
export const MessageBubble = memo(function MessageBubble({
	message,
	compact = false,
	intermediate = false,
	thinkingDisclosure,
	reaction,
	repeats,
	runningIndicator = "spinner",
}: MessageBubbleProps) {
	const t = useT();
	const rpc = useTabRpc();
	const tabId = useRuntimeTabId();
	const [copied, setCopied] = useState(false);
	const copyTimerRef = useRef<number | null>(null);
	const [branching, setBranching] = useState(false);
	const branchingRef = useRef(false);
	const [editing, setEditing] = useState(false);
	const [pendingInterrupt, setPendingInterrupt] = useState<PendingInterruptAction | null>(null);
	const [bookmarkEditing, setBookmarkEditing] = useState(false);
	const [bookmarkDraft, setBookmarkDraft] = useState("");
	const [bookmarkSaving, setBookmarkSaving] = useState(false);
	const bookmarkSavingRef = useRef(false);
	const sessionId = useSessionStore(state => state.sessionId);
	const labelSessionKey = `${tabId ?? "default"}:${sessionId || "none"}`;
	const entryLabel = useEntryLabelsStore(state =>
		message.entryId ? state.bySession[labelSessionKey]?.[message.entryId] : undefined,
	);
	const switchPending = useSessionStore(state => state.switchPending !== null);
	// A subagent page: copy stays, edit and branch would act on the main session.
	const readOnly = useReadOnlyTranscript();
	const messageKey = `${message.entryId ?? ""}:${message.timestamp ?? ""}`;
	const prevMessageKeyRef = useRef(messageKey);
	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
		};
	}, []);
	useEffect(() => {
		if (prevMessageKeyRef.current !== messageKey) {
			prevMessageKeyRef.current = messageKey;
			setEditing(false);
			setBookmarkEditing(false);
			setPendingInterrupt(null);
		}
	}, [messageKey]);
	const openBookmarkEditor = () => {
		if (!message.entryId || readOnly) return;
		setBookmarkDraft(entryLabel ?? "");
		setBookmarkEditing(true);
	};
	const commitBookmark = async (value: string | undefined) => {
		if (!message.entryId || bookmarkSavingRef.current) return;
		const originKey = messageKey;
		bookmarkSavingRef.current = true;
		setBookmarkSaving(true);
		try {
			const ok = await saveEntryLabel(labelSessionKey, message.entryId, value, rpc);
			if (!ok) {
				toast({ variant: "error", message: t("chat.bookmark.saveFailed") });
				return;
			}
			if (prevMessageKeyRef.current === originKey) setBookmarkEditing(false);
		} finally {
			bookmarkSavingRef.current = false;
			setBookmarkSaving(false);
		}
	};
	if (message.role === "bashExecution" || message.role === "pythonExecution") {
		return <ExecutionBubble message={message} />;
	}
	if (message.role === "branchSummary" || message.role === "compactionSummary" || message.role === "fileMention") {
		return <ContextBubble message={message} />;
	}
	if (message.role === "custom" && message.customType === "slash-command-output") {
		if (message.display === false) return null;
		return <SlashCommandOutputBubble message={message} compact={compact} />;
	}
	if (message.role === "custom" || message.role === "hookMessage") {
		if (message.display === false) return null;
		// Dedicated cards for the TUI customType set; unknown types fall through
		// to the generic label + content bubble below.
		if (isCustomMessageCardType(message.customType)) {
			return <CustomMessageCard inProcess={compact} message={message} />;
		}
	}
	if (message.role === "toolResult") return null;

	const content: MessageContent[] = Array.isArray(message.content)
		? message.content
		: typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: [];
	const isUser = message.role === "user";
	const isAssistant = message.role === "assistant";
	const isSteering = Boolean(message.steering);
	const timestamp = formatClock(message.timestamp);
	const exactTimestamp =
		typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
			? new Date(message.timestamp).toLocaleString()
			: undefined;
	// User delegations (`^provider/model`, persisted as <model …/> tags) render
	// as atomic chips; the raw tags/selectors are stripped from the body text.
	// Computed inline (no hook) because this component early-returns above.
	const userMentions = (() => {
		if (!isUser) return { chips: [] as ModelMentionChip[], files: [] as string[], blocks: content };
		const chips: ModelMentionChip[] = [];
		const files = new Set<string>();
		const blocks = content.map(block => {
			if (block.type !== "text") return block;
			const extracted = extractModelMentions(block.text);
			const attachments = splitAttachmentMentions(extracted.body);
			chips.push(...extracted.chips);
			for (const path of attachments.paths) files.add(path);
			return { ...block, text: attachments.body };
		});
		return { chips, files: [...files], blocks };
	})();
	const customLabel =
		message.role === "custom" || message.role === "hookMessage"
			? (message.customType ?? t("chat.extensionMessage"))
			: null;

	const handleCopy = () => {
		const text = content
			.flatMap(block =>
				block.type === "text" ? [block.text] : isNarrationThinkingBlock(block) ? [block.thinking] : [],
			)
			.join("\n\n");
		void copyText(text).then(ok => {
			if (!ok) return;
			setCopied(true);
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
			copyTimerRef.current = window.setTimeout(() => {
				copyTimerRef.current = null;
				setCopied(false);
			}, 1400);
		});
	};

	const isSessionStreaming = (): boolean =>
		(tabId ? sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().isStreaming : undefined) ??
		useSessionStore.getState().isStreaming;

	const executeBranch = async () => {
		if (branchingRef.current || switchPending) return;
		branchingRef.current = true;
		setBranching(true);
		try {
			const result = await forkSessionFromMessageInNewTab(message, rpc, tabId ?? undefined);
			if (result === "saved") toast({ variant: "warning", message: t("chat.branchSaved") });
		} catch (cause) {
			toast({ variant: "error", title: t("sessionTree.forkFailed"), message: describeError(cause) });
		} finally {
			branchingRef.current = false;
			setBranching(false);
		}
	};

	const handleBranch = () => {
		if (branchingRef.current || switchPending) return;
		if (isSessionStreaming()) {
			setPendingInterrupt({ kind: "branch" });
			return;
		}
		void executeBranch();
	};

	const handleEdit = () => {
		if (branchingRef.current || switchPending) return;
		setEditing(true);
	};

	const handleCancelEdit = () => {
		if (branchingRef.current) return;
		setEditing(false);
	};

	const executeSubmitEdit = async (draft: string, images: ImageContent[], audios: AudioContent[] = []) => {
		if (branchingRef.current || switchPending) return;
		branchingRef.current = true;
		setBranching(true);
		try {
			const result = await resendEditedMessage(message, draft, images, rpc, tabId, audios);
			if (result === "cancelled") {
				toast({ variant: "info", message: t("branchPicker.cancelled") });
				return;
			}
			setEditing(false);
		} catch (cause) {
			toast({ variant: "error", title: t("branchPicker.failed"), message: describeError(cause) });
		} finally {
			branchingRef.current = false;
			setBranching(false);
		}
	};

	const handleSubmitEdit = (draft: string, images: ImageContent[], audios: AudioContent[] = []) => {
		if (branchingRef.current || switchPending) return;
		if (isSessionStreaming()) {
			setPendingInterrupt({ kind: "edit", draft, images, audios });
			return;
		}
		void executeSubmitEdit(draft, images, audios);
	};

	const interruptConfirmDialog = pendingInterrupt !== null && (
		<ConfirmDialog
			open
			title={t("message.interruptStreamingTitle")}
			message={t("message.interruptStreamingBody")}
			confirmLabel={t("message.interruptStreamingConfirm")}
			busy={branching}
			onCancel={() => setPendingInterrupt(null)}
			onConfirm={() => {
				const action = pendingInterrupt;
				setPendingInterrupt(null);
				if (action.kind === "branch") {
					void executeBranch();
				} else {
					void executeSubmitEdit(action.draft, action.images, action.audios);
				}
			}}
		/>
	);

	if (isUser) {
		const userImages = userMentions.blocks.filter((block): block is ImageContent => block.type === "image");
		const userAudios = userMentions.blocks.filter((block): block is AudioContent => block.type === "audio");
		const userVideos = userMentions.blocks.filter((block): block is VideoReferenceContent => block.type === "video");
		const isVideoFilePath = (filePath: string) => /\.(?:mp4|mov|webm|m4v|mkv|ogv)$/i.test(filePath);
		const userBlocks = userMentions.blocks.map((block, i) => {
			if (block.type === "text" && isRenderableMessageText(block.text)) {
				return (
					<div key={i} className="text-omp-md leading-[1.6] text-[var(--omp-text)]">
						<MarkdownRenderer content={block.text} singleDollarTextMath={false} />
					</div>
				);
			}
			return null;
		});
		return (
			<div className="omp-user-turn group flex flex-col items-end px-6 py-2.5">
				{readOnly && (
					<div className="omp-assignment-from mb-1.5 flex min-w-0 max-w-full items-center gap-1 text-omp-xs text-[var(--omp-dim)]">
						<CornerDownRight aria-hidden className="shrink-0" size={12} />
						<span className="truncate">{readOnly.authorLabel}</span>
					</div>
				)}
				<div
					data-editing={editing ? "true" : undefined}
					className="omp-transcript-content omp-user-bubble relative rounded-xl border border-[var(--omp-user-msg-border)] bg-[var(--omp-user-msg-bg)] px-3.5 py-3"
					style={{ boxShadow: "var(--omp-shadow-sm)" }}
				>
					{reaction ? (
						<span
							aria-label={reaction}
							className="absolute -top-2 right-3 z-10 flex h-7 min-w-7 items-center justify-center rounded-full border border-[var(--omp-border)] bg-[var(--omp-bg-elevated)] px-1 text-omp-lg shadow-[var(--omp-shadow-sm)]"
							role="img"
						>
							{reaction}
						</span>
					) : null}
					<div className="omp-user-bubble-layout">
						<span className="omp-user-bubble-author">{readOnly ? readOnly.authorLabel : t("live.you")}</span>
						<div className="omp-user-bubble-content">
							{entryLabel && !bookmarkEditing && (
								<button
									type="button"
									data-entry-bookmark={message.entryId}
									onClick={openBookmarkEditor}
									className="mb-1.5 inline-flex items-center gap-1 rounded-full border border-[var(--omp-warning)]/40 bg-[var(--omp-warning)]/10 px-2 py-0.5 text-omp-xxs font-semibold text-[var(--omp-warning)] hover:bg-[var(--omp-warning)]/20"
								>
									<Bookmark size={10} className="fill-current" />
									<span>{entryLabel}</span>
								</button>
							)}
							{bookmarkEditing && message.entryId && (
								<form
									className="mb-2 flex items-center gap-1.5"
									onSubmit={event => {
										event.preventDefault();
										void commitBookmark(bookmarkDraft.trim() || t("chat.bookmark.defaultLabel"));
									}}
								>
									<input
										type="text"
										autoFocus
										value={bookmarkDraft}
										disabled={bookmarkSaving}
										placeholder={t("chat.bookmark.placeholder")}
										onChange={event => setBookmarkDraft(event.target.value)}
										onKeyDown={event => {
											if (isImeKeyEvent(event)) {
												if (event.key === "Enter") event.preventDefault();
												return;
											}
											if (
												onEscape(event, () => {
													if (!bookmarkSaving) setBookmarkEditing(false);
												})
											) {
												event.stopPropagation();
											}
										}}
										className="h-6 min-w-0 flex-1 rounded border border-(--omp-input-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) outline-none focus:border-(--omp-input-focus-border)"
									/>
									<Button size="sm" variant="primary" loading={bookmarkSaving} type="submit">
										{t("common.save")}
									</Button>
									{entryLabel && (
										<Button
											size="sm"
											variant="ghost"
											disabled={bookmarkSaving}
											onClick={() => void commitBookmark(undefined)}
											type="button"
										>
											{t("chat.bookmark.remove")}
										</Button>
									)}
									<button
										type="button"
										disabled={bookmarkSaving}
										aria-label={t("common.cancel")}
										onClick={() => setBookmarkEditing(false)}
										className="flex size-6 items-center justify-center rounded text-(--omp-dim) hover:text-(--omp-text) disabled:opacity-50"
									>
										<X size={12} />
									</button>
								</form>
							)}
							{isSteering && (
								<div className="mb-1.5 flex items-center gap-1.5 text-omp-xs font-semibold text-[var(--omp-custom-msg-label)]">
									<span className="h-1 w-1 rounded-full bg-current" />
									{t("chat.steering")}
								</div>
							)}
							{!editing && userMentions.chips.length > 0 && (
								<div className="mb-1.5 flex flex-wrap items-center gap-1.5">
									{userMentions.chips.map((chip, chipIndex) => (
										<span
											key={chipIndex}
											title={t("chat.delegatedTo", {
												name: chip.name ?? chip.selector ?? (chip.agent ? `@${chip.agent}` : ""),
											})}
											className="inline-flex items-center gap-1 rounded-full border border-[var(--omp-border-muted)] bg-[var(--omp-selected-bg)] px-2 py-0.5 font-mono text-omp-xxs font-medium text-[var(--omp-accent)]"
										>
											<Bot size={10} />
											{chip.name ?? chip.selector ?? (chip.agent ? `@${chip.agent}` : "")}
										</span>
									))}
								</div>
							)}
							{((!editing && userMentions.files.length > 0) ||
								userImages.length > 0 ||
								userAudios.length > 0 ||
								userVideos.length > 0) && (
								<div className="mb-1.5 flex flex-wrap items-start gap-2" data-message-attachments>
									{!editing &&
										userMentions.files.map(filePath =>
											isVideoFilePath(filePath) ? (
												<InlineVideoAttachment key={filePath} filePath={filePath} />
											) : (
												<FileAttachmentCard key={filePath} path={filePath} />
											),
										)}
									{userImages.map((image, index) => (
										<InlineImage key={index} image={image} />
									))}
									{userAudios.map((audio, index) => (
										<InlineAudioAttachment key={`audio-${index}`} audio={audio} />
									))}
									{userVideos.map((video, index) => (
										<InlineVideoReference key={`video-${index}`} video={video} />
									))}
								</div>
							)}
							{editing ? (
								<UserMessageEditor
									key={messageKey}
									disabled={switchPending}
									hasAttachments={userImages.length > 0 || userAudios.length > 0}
									initialText={editableMessageText(message)}
									onCancel={handleCancelEdit}
									onSubmit={draft => handleSubmitEdit(draft, userImages, userAudios)}
									submitting={branching}
								/>
							) : readOnly ? (
								<ClampedAssignment>{userBlocks}</ClampedAssignment>
							) : (
								userBlocks
							)}
						</div>
					</div>
				</div>
				{!editing && (
					<div className="mt-1 flex items-center justify-end gap-1 text-omp-xs tabular-nums text-[var(--omp-dim)]">
						{timestamp && (
							<span title={exactTimestamp} className="me-1 font-mono text-omp-xxs text-[var(--omp-dim)]">
								{timestamp}
							</span>
						)}
						<div className="omp-user-bubble-actions flex items-center gap-0.5">
							<button
								type="button"
								onClick={handleCopy}
								title={t("chat.copyMessage")}
								className="omp-pressable flex h-6 w-6 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
							>
								{copied ? <Check size={13} className="text-[var(--omp-success)]" /> : <Copy size={13} />}
							</button>
							{!isSteering && !readOnly && (
								<button
									type="button"
									onClick={handleEdit}
									disabled={branching || switchPending}
									aria-label={t("chat.editFromHere")}
									title={t("chat.editFromHere")}
									className="omp-pressable flex h-6 w-6 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)] disabled:cursor-not-allowed disabled:opacity-50"
								>
									<Pencil size={13} />
								</button>
							)}
							{!readOnly && message.entryId && (
								<button
									type="button"
									onClick={openBookmarkEditor}
									aria-label={entryLabel ? t("chat.bookmark.edit") : t("chat.bookmark.add")}
									title={entryLabel ? `${t("chat.bookmark.edit")}: ${entryLabel}` : t("chat.bookmark.add")}
									className={cx(
										"omp-pressable flex h-6 w-6 items-center justify-center rounded-md hover:bg-[var(--omp-selected-bg)]",
										entryLabel
											? "text-[var(--omp-warning)]"
											: "text-[var(--omp-dim)] hover:text-[var(--omp-text)]",
									)}
								>
									<Bookmark size={13} className={entryLabel ? "fill-current" : undefined} />
								</button>
							)}
							{!readOnly && (
								<button
									type="button"
									onClick={handleBranch}
									disabled={branching || switchPending}
									aria-label={t("chat.branchFromHere")}
									title={t("chat.branchFromHere")}
									className="omp-pressable flex h-6 w-6 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)] disabled:cursor-wait disabled:opacity-50"
								>
									<GitBranch size={13} />
								</button>
							)}
						</div>
					</div>
				)}
				{interruptConfirmDialog}
			</div>
		);
	}

	// Assistant / system: render block by block.
	const blocks: ReactNode[] = [];
	let sawNonToolBlock = false;
	let sawReplyContent = false;
	let thinking: string[] = [];
	let thinkingTitles = false;
	let thinkingDurationMs = 0;
	let hasThinkingDuration = false;
	let messageReasoningTokens = reportedReasoningTokens(message.usage);
	const flushThinking = () => {
		if (thinking.length === 0) return;
		blocks.push(
			<ThinkingBlock
				key={blocks.length}
				text={thinking.join("\n\n")}
				titles={thinkingTitles || undefined}
				durationMs={hasThinkingDuration && thinkingDurationMs > 0 ? thinkingDurationMs : undefined}
				messageReasoningTokens={messageReasoningTokens}
				disclosure={thinkingDisclosure}
			/>,
		);
		messageReasoningTokens = undefined;
		thinking = [];
		thinkingTitles = false;
		thinkingDurationMs = 0;
		hasThinkingDuration = false;
		sawNonToolBlock = true;
	};
	for (const block of content) {
		if (isNarrationThinkingBlock(block)) {
			if (!isRenderableMessageText(block.thinking)) continue;
			flushThinking();
			blocks.push(<MarkdownRenderer key={blocks.length} content={block.thinking} />);
			sawNonToolBlock = true;
			sawReplyContent = true;
			continue;
		}
		if (isReasoningThinkingBlock(block)) {
			if (isRenderableMessageText(block.thinking)) {
				thinking.push(block.thinking);
				if (block.titles === true) thinkingTitles = true;
				if (typeof block.duration === "number" && Number.isFinite(block.duration) && block.duration > 0) {
					thinkingDurationMs += block.duration;
					hasThinkingDuration = true;
				}
			}
			continue;
		}
		if (block.type === "text" && !isRenderableMessageText(block.text)) continue;
		flushThinking();
		switch (block.type) {
			case "text": {
				blocks.push(<MarkdownRenderer key={blocks.length} content={block.text} />);
				sawNonToolBlock = true;
				sawReplyContent = true;
				break;
			}
			case "toolCall": {
				blocks.push(
					<ToolCardWithResult key={toolEntryKey(block)} call={block} runningIndicator={runningIndicator} />,
				);
				break;
			}
			case "image": {
				blocks.push(<InlineImage key={blocks.length} image={block} />);
				sawNonToolBlock = true;
				sawReplyContent = true;
				break;
			}
		}
	}
	flushThinking();

	const showMessageError =
		!isSilentAbort(message) &&
		(Boolean(message.errorMessage) || (message.role === "assistant" && message.stopReason === "aborted"));

	if (blocks.length === 0 && !showMessageError && !customLabel && !isSteering) return null;

	// Tool-only messages and messages nested inside an expanded Process group
	// don't need the 28px hover footer plus py-3 padding. Tool-only copy would
	// be empty; the Process disclosure owns the grouped chrome and branch point.
	const compactChrome = compact || (!sawNonToolBlock && !showMessageError && !customLabel && !isSteering);
	const hasToolCalls = content.some(block => block.type === "toolCall");
	const showActions = !compact && !intermediate && !hasToolCalls && sawReplyContent;

	return (
		<div
			className={cx(
				"group flex px-6",
				!compactChrome && "omp-assistant-turn",
				compactChrome && "omp-assistant-turn--compact",
				intermediate && "omp-assistant-turn--intermediate",
				compactChrome ? "py-1.5" : "py-3",
			)}
		>
			<div className="omp-transcript-content min-w-0">
				{entryLabel && !bookmarkEditing && (
					<button
						type="button"
						data-entry-bookmark={message.entryId}
						onClick={openBookmarkEditor}
						className="mb-1.5 inline-flex items-center gap-1 rounded-full border border-[var(--omp-warning)]/40 bg-[var(--omp-warning)]/10 px-2 py-0.5 text-omp-xxs font-semibold text-[var(--omp-warning)] hover:bg-[var(--omp-warning)]/20"
					>
						<Bookmark size={10} className="fill-current" />
						<span>{entryLabel}</span>
					</button>
				)}
				{bookmarkEditing && message.entryId && (
					<form
						className="mb-2 flex max-w-md items-center gap-1.5"
						onSubmit={event => {
							event.preventDefault();
							void commitBookmark(bookmarkDraft.trim() || t("chat.bookmark.defaultLabel"));
						}}
					>
						<input
							type="text"
							autoFocus
							value={bookmarkDraft}
							disabled={bookmarkSaving}
							placeholder={t("chat.bookmark.placeholder")}
							onChange={event => setBookmarkDraft(event.target.value)}
							onKeyDown={event => {
								if (isImeKeyEvent(event)) {
									if (event.key === "Enter") event.preventDefault();
									return;
								}
								if (
									onEscape(event, () => {
										if (!bookmarkSaving) setBookmarkEditing(false);
									})
								) {
									event.stopPropagation();
								}
							}}
							className="h-6 min-w-0 flex-1 rounded border border-(--omp-input-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) outline-none focus:border-(--omp-input-focus-border)"
						/>
						<Button size="sm" variant="primary" loading={bookmarkSaving} type="submit">
							{t("common.save")}
						</Button>
						{entryLabel && (
							<Button
								size="sm"
								variant="ghost"
								disabled={bookmarkSaving}
								onClick={() => void commitBookmark(undefined)}
								type="button"
							>
								{t("chat.bookmark.remove")}
							</Button>
						)}
						<button
							type="button"
							disabled={bookmarkSaving}
							aria-label={t("common.cancel")}
							onClick={() => setBookmarkEditing(false)}
							className="flex size-6 items-center justify-center rounded text-(--omp-dim) hover:text-(--omp-text) disabled:opacity-50"
						>
							<X size={12} />
						</button>
					</form>
				)}
				{customLabel && (
					<div className="mb-2 text-omp-sm font-semibold text-[var(--omp-status-context)]">{customLabel}</div>
				)}
				{isSteering && (
					<div className="mb-2 flex items-center gap-1.5 text-omp-sm font-semibold text-[var(--omp-custom-msg-label)]">
						<span className="h-1.5 w-1.5 rounded-full bg-current" />
						{t("chat.steeringResponse")}
					</div>
				)}
				{blocks}
				{showMessageError && <MessageError message={message} repeats={repeats} />}
				{(!intermediate || hasToolCalls) && (
					<UsageRow message={message} hideTimestamp={showActions && Boolean(timestamp)} />
				)}
				{showActions && (
					<div className="omp-message-actions mt-1 flex h-6 items-center gap-1 text-omp-xs tabular-nums text-[var(--omp-dim)]">
						{timestamp && (
							<span title={exactTimestamp} className="me-1 font-mono text-omp-xxs text-[var(--omp-dim)]">
								{timestamp}
							</span>
						)}
						<div className="flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
							<button
								type="button"
								onClick={handleCopy}
								title={t("chat.copyMessage")}
								className="omp-pressable flex h-6 w-6 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
							>
								{copied ? <Check size={13} className="text-[var(--omp-success)]" /> : <Copy size={13} />}
							</button>
							{isAssistant && !readOnly && message.entryId && (
								<button
									type="button"
									onClick={openBookmarkEditor}
									aria-label={entryLabel ? t("chat.bookmark.edit") : t("chat.bookmark.add")}
									title={entryLabel ? `${t("chat.bookmark.edit")}: ${entryLabel}` : t("chat.bookmark.add")}
									className={cx(
										"omp-pressable flex h-6 w-6 items-center justify-center rounded-md hover:bg-[var(--omp-selected-bg)]",
										entryLabel
											? "text-[var(--omp-warning)]"
											: "text-[var(--omp-dim)] hover:text-[var(--omp-text)]",
									)}
								>
									<Bookmark size={13} className={entryLabel ? "fill-current" : undefined} />
								</button>
							)}
							{isAssistant && !readOnly && (
								<button
									type="button"
									onClick={handleBranch}
									disabled={branching || switchPending}
									aria-label={t("chat.branchFromHere")}
									title={t("chat.branchFromHere")}
									className="omp-pressable flex h-6 w-6 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)] disabled:cursor-wait disabled:opacity-50"
								>
									<GitBranch size={13} />
								</button>
							)}
						</div>
					</div>
				)}
			</div>
			{interruptConfirmDialog}
		</div>
	);
});
