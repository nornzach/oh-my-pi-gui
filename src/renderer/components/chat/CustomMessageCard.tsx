/**
 * Dedicated cards for custom/extension message types (TUI parity:
 * packages/coding-agent/src/modes/components/chat-transcript-builder.ts
 * `#appendCustomMessage` + modes/utils/transcript-render-helpers.ts).
 *
 * The TUI renders each of these customTypes as a purpose-built transcript
 * block; the GUI used to flatten them to a bare label. Each card here reads
 * the message `details`/content through the shared unwrappers
 * (`resultDetails`/`resultText`) so live and persisted payloads render alike.
 * `display: false` filtering stays in MessageBubble (same as the TUI).
 */
import {
	AlertTriangle,
	Archive,
	ArrowRightLeft,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Copy,
	GitBranch,
	Lightbulb,
	Loader2,
	type LucideIcon,
	MessagesSquare,
	Mic,
	SlidersHorizontal,
	Terminal,
	Volume2,
	XCircle,
	Zap,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { AgentMessage, ImageContent } from "../../../shared/rpc-types";
import { OutputText } from "../../lib/ansi";
import { isCompactionMethod } from "../../lib/context-strategy";
import {
	copyText,
	cx,
	formatDuration,
	formatTimeAgo,
	formatTokens,
	headLines,
	resultDetails,
	resultText,
} from "../../lib/format";
import { useT } from "../../lib/i18n";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBtwStore } from "../../stores/btw";
import { useSubagentsStore } from "../../stores/subagents";
import { useActiveTabKind } from "../../stores/tabs";
import { useUiStore } from "../../stores/ui";
import { Badge, type BadgeVariant } from "../common/Badge";
import { ZoomableImage } from "../common/ImageViewer";
import {
	type CommandTone,
	classifyTableCell,
	isMcpCommandOutput,
	parseCommandOutput,
	statusBadgeVariant,
} from "./command-output";
import { launchCompletionDaemons } from "./completion-events";
import { useReadOnlyTranscript } from "./transcript-mode";

/** customTypes with a dedicated card (the TUI dispatch set + local slash command output). */
const CARD_TYPES: Record<string, true> = {
	advisor: true,
	"async-result": true,
	"async-notify": true,
	"background-tan-dispatch": true,
	"btw-inject": true,
	command: true,
	"launch-completion": true,
	"lsp-late-diagnostic": true,
	"skill-prompt": true,
	"collab-prompt": true,
	"irc:incoming": true,
	"irc:autoreply": true,
	"irc:relay": true,
	handoff: true,
	"idle-compaction-marker": true,
	"live-transcript": true,
	"live-delegation": true,
};

/** Whether this customType renders as a dedicated card instead of the generic bubble. */
export function isCustomMessageCardType(customType: string | undefined): boolean {
	return customType != null && CARD_TYPES[customType] === true;
}

export function CustomMessageCard({ message, inProcess = false }: { message: AgentMessage; inProcess?: boolean }) {
	switch (message.customType) {
		case "advisor":
			return <AdvisorCard message={message} />;
		case "async-result":
			return <AsyncResultCard inProcess={inProcess} message={message} />;
		case "async-notify":
			return <AsyncNotifyCard inProcess={inProcess} message={message} />;
		case "background-tan-dispatch":
			return <TanDispatchCard inProcess={inProcess} message={message} />;
		case "btw-inject":
			return <BtwToMainCard message={message} />;
		case "command":
			return <CommandOutputCard message={message} />;
		case "launch-completion":
			return <LaunchCompletionCard inProcess={inProcess} message={message} />;
		case "lsp-late-diagnostic":
			return <LateDiagnosticsCard message={message} />;
		case "skill-prompt":
			return <SkillCard message={message} />;
		case "collab-prompt":
			return <CollabCard message={message} />;
		case "irc:incoming":
		case "irc:autoreply":
		case "irc:relay":
			return <IrcCard message={message} />;
		case "handoff":
			return <HandoffCard message={message} />;
		case "idle-compaction-marker":
			return <IdleCompactionRow inProcess={inProcess} message={message} />;
		case "live-transcript":
			return <LiveTranscriptCard message={message} />;
		case "live-delegation":
			return <LiveDelegationCard message={message} />;
		default:
			return null;
	}
}

// ---------------------------------------------------------------------------
// Shared chrome
// ---------------------------------------------------------------------------

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const HEADER_CLASS = "mb-2 flex items-center gap-1.5 text-omp-xs font-semibold text-[var(--omp-custom-msg-label)]";
const HEADER_META_CLASS = "font-medium normal-case tracking-normal text-[var(--omp-dim)]";

/** Card frame matching ContextBubble: rounded custom-message surface on the chat gutter. */
function CardFrame({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div className="omp-custom-turn ps-(--omp-editorial-inset) pe-(--omp-editorial-edge) py-3">
			<div
				className={cx(
					"omp-transcript-content omp-surface-card rounded-xl border border-[var(--omp-border-muted)] bg-[var(--omp-custom-msg-bg)] px-4 py-3.5",
					className,
				)}
			>
				{children}
			</div>
		</div>
	);
}

/** Body text capped at `lines` with a "+N more lines" / "Show less" toggle. */
function CollapsibleText({ text, lines, className }: { text: string; lines: number; className?: string }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const { head, omitted } = headLines(text, lines);
	return (
		<div>
			<pre
				className={cx(
					"font-mono text-omp-sm leading-[1.55] break-words whitespace-pre-wrap text-[var(--omp-tool-output)]",
					!open && "max-h-60 overflow-hidden",
					open && "max-h-80 overflow-auto",
					className,
				)}
			>
				{open ? text : head}
			</pre>
			{omitted > 0 && (
				<button
					type="button"
					onClick={() => setOpen(v => !v)}
					className="omp-pressable mt-0.5 text-omp-xs font-medium text-[var(--omp-dim)] hover:text-[var(--omp-text)]"
				>
					{open
						? t("chat.custom.showLess")
						: t("chat.custom.moreLines", { count: omitted, plural: omitted === 1 ? "" : "s" })}
				</button>
			)}
		</div>
	);
}

function CompletionRows({ children, inProcess }: { children: ReactNode; inProcess: boolean }) {
	return (
		<div className={inProcess ? undefined : "omp-completion-turn"}>
			<div className={cx("space-y-0.5", !inProcess && "omp-transcript-content")}>{children}</div>
		</div>
	);
}

function CompletionRow({
	failed,
	icon,
	spinIcon = false,
	label,
	meta,
	hint,
	output,
	markdown = false,
}: {
	failed?: boolean;
	icon?: LucideIcon;
	spinIcon?: boolean;
	label: string;
	meta?: string;
	hint?: string;
	output?: string;
	markdown?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const Icon = icon ?? (failed === undefined ? Zap : failed ? XCircle : CheckCircle2);
	const content = (
		<>
			<Icon
				aria-hidden="true"
				className={cx(
					"shrink-0",
					spinIcon && "animate-spin",
					failed === undefined
						? "text-[var(--omp-custom-msg-label)]"
						: failed
							? "text-[var(--omp-error)]"
							: "text-[var(--omp-success)]",
				)}
				size={13}
			/>
			<span className="min-w-0 truncate font-medium">{label}</span>
			{meta && <span className="shrink-0 text-omp-xs tabular-nums text-[var(--omp-muted)]">{meta}</span>}
		</>
	);
	const rowClass =
		"flex min-h-(--omp-step-height) w-full items-center gap-2 rounded-md px-1 py-px text-left text-omp-sm";
	if (!output)
		return (
			<div title={hint ?? label} className={rowClass}>
				{content}
			</div>
		);
	return (
		<details onToggle={event => setOpen(event.currentTarget.open)}>
			<summary
				title={hint ?? label}
				className={cx("omp-pressable cursor-pointer list-none hover:bg-(--omp-selected-bg)", rowClass)}
			>
				{content}
				<ChevronRight
					aria-hidden="true"
					className={cx("omp-disclosure-chevron shrink-0 text-[var(--omp-dim)]", open && "rotate-90")}
					size={13}
				/>
			</summary>
			{open && (
				<div className="min-w-0 pt-1 pb-2 pl-6 text-omp-sm wrap-anywhere">
					{markdown ? (
						<MarkdownRenderer content={output} />
					) : (
						<pre className="whitespace-pre-wrap">
							<OutputText text={output} />
						</pre>
					)}
				</div>
			)}
		</details>
	);
}

// ---------------------------------------------------------------------------
// advisor — batch of advisor notes injected into the session
// ---------------------------------------------------------------------------

interface AdvisorNote {
	note: string;
	severity?: string;
	advisor?: string;
}

const COLLAPSED_NOTES = 3;

function advisorVariant(severity: string | undefined): BadgeVariant {
	switch (severity) {
		case "blocker":
			return "error";
		case "concern":
			return "warning";
		default:
			return "muted";
	}
}

function advisorRailColor(severity: string | undefined): string {
	switch (severity) {
		case "blocker":
			return "var(--omp-error)";
		case "concern":
			return "var(--omp-warning)";
		default:
			return "var(--omp-dim)";
	}
}

function AdvisorCard({ message }: { message: AgentMessage }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const details = resultDetails(message);
	const notesValue = details?.notes;
	const notes: AdvisorNote[] = (Array.isArray(notesValue) ? notesValue : [])
		.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
		.map(entry => ({ note: str(entry.note) ?? "", severity: str(entry.severity), advisor: str(entry.advisor) }))
		.filter(entry => entry.note);

	const blockers = notes.filter(note => note.severity === "blocker").length;
	const shown = expanded ? notes : notes.slice(0, COLLAPSED_NOTES);
	const hidden = notes.length - shown.length;

	return (
		<CardFrame>
			<div className={HEADER_CLASS}>
				<Lightbulb size={12} />
				<span>{t("chat.custom.advisor")}</span>
				<span className={HEADER_META_CLASS}>
					{t("chat.custom.advisorNotes", { count: notes.length, plural: notes.length === 1 ? "" : "s" })}
					{blockers > 0 && (
						<span className="text-[var(--omp-error)]">
							{" "}
							· {t("chat.custom.blockers", { count: blockers, plural: blockers === 1 ? "" : "s" })}
						</span>
					)}
				</span>
			</div>
			<div className="space-y-2">
				{shown.map((note, i) => (
					<div
						key={i}
						className="flex items-start gap-2 border-l-2 pl-2.5"
						style={{ borderLeftColor: advisorRailColor(note.severity) }}
					>
						{note.severity && (
							<Badge variant={advisorVariant(note.severity)} className="mt-0.5">
								{note.severity}
							</Badge>
						)}
						<div className="min-w-0 flex-1 text-omp-md leading-[1.55] text-[var(--omp-text)]">
							{note.advisor && note.advisor !== "default" && (
								<span className="mr-1.5 font-mono text-omp-xs text-[var(--omp-dim)]">[{note.advisor}]</span>
							)}
							<span className="whitespace-pre-wrap">{note.note}</span>
						</div>
					</div>
				))}
				{hidden > 0 && (
					<button
						type="button"
						onClick={() => setExpanded(true)}
						className="omp-pressable border-l-2 border-[var(--omp-border-muted)] pl-2.5 text-omp-sm font-medium text-[var(--omp-dim)] hover:text-[var(--omp-text)]"
					>
						{t("chat.custom.moreNotes", { count: hidden, plural: hidden === 1 ? "" : "s" })}
					</button>
				)}
			</div>
		</CardFrame>
	);
}

// ---------------------------------------------------------------------------
// async-result — completed background bash/task job rows
// ---------------------------------------------------------------------------

interface AsyncJob {
	jobId?: string;
	type?: string;
	label?: string;
	durationMs?: number;
}

function asyncJobs(details: Record<string, unknown> | undefined): AsyncJob[] {
	const jobsValue = details?.jobs;
	if (!Array.isArray(jobsValue)) return [];
	return jobsValue
		.filter((job): job is Record<string, unknown> => typeof job === "object" && job !== null)
		.map(job => ({
			jobId: str(job.jobId),
			type: str(job.type),
			label: str(job.label),
			durationMs: num(job.durationMs),
		}));
}

/**
 * Recover each job's result text from the agent-facing message content (a
 * `<system-notice>` block; multi-job batches split on `── Job <id> ──`
 * section headers). Best-effort: jobs without a recoverable section just
 * render their status row.
 */
function asyncJobResults(content: string, jobs: AsyncJob[]): Map<string, string> {
	const results = new Map<string, string>();
	const body = content
		.trim()
		.replace(/^<system-notice>\s*([\s\S]*?)\s*<\/system-notice>$/, "$1")
		.trim();
	if (!body) return results;
	if (jobs.length === 1) {
		const id = jobs[0]?.jobId;
		const text = body
			.replace(
				/^Background job [^\n]+ has completed\.[ \t]*(?:\r?\n|$)(?:Resume your work using the result below\.[ \t]*(?:\r?\n|$))?/,
				"",
			)
			.trim();
		if (id && text) results.set(id, text);
		return results;
	}
	const sectionRe = /^── Job (\S+)(?:[ \t]+\([^\n]*\))? ──[ \t]*\r?$/gm;
	const ids = new Set(jobs.map(job => job.jobId));
	const matches = [...body.matchAll(sectionRe)].filter(match => ids.has(match[1]));
	if (matches.length > 0) {
		for (let i = 0; i < matches.length; i++) {
			const match = matches[i];
			const start = (match.index ?? 0) + match[0].length;
			const next = matches[i + 1];
			const end = next ? (next.index ?? body.length) : body.length;
			const text = body.slice(start, end).trim();
			if (text && match[1]) results.set(match[1], text);
		}
		return results;
	}
	return results;
}

function taskResultBody(text: string, previewLabel: string): string {
	const envelope = /^<task-result\b[^>]*>\s*\n([\s\S]*)\n<\/task-result>(?=\s|$)([\s\S]*)$/.exec(text);
	if (!envelope) return text;
	const sections: string[] = [];
	let rest = (envelope[1] ?? "").trim().replace(/^<meta\b[^>]*\/>\s*/, "");
	while (rest) {
		const section =
			/^<(error|abort-reason|output|preview|merge-summary)(?:\s[^>]*?)?>([\s\S]*?)<\/\1>(?=\s*(?:$|<(?:error|abort-reason|output|preview|merge-summary)\b))/.exec(
				rest,
			);
		if (!section) return text;
		if (section[1] === "preview") {
			const source = /^<preview\b[^>]*\bfull-output="([^"]+)"/.exec(rest)?.[1];
			sections.push(source ? `${previewLabel} · ${source}` : previewLabel);
		}
		sections.push((section[2] ?? "").trim());
		rest = rest.slice(section[0].length).trimStart();
	}
	sections.push((envelope[2] ?? "").trim());
	return sections.filter(Boolean).join("\n\n");
}

function TanDispatchCard({ message, inProcess }: { message: AgentMessage; inProcess: boolean }) {
	const t = useT();
	const tabKind = useActiveTabKind();
	const readOnly = useReadOnlyTranscript();
	const details = resultDetails(message);
	const agentId = str(details?.agentId);
	const jobId = str(details?.jobId);
	const work = str(details?.work) ?? resultText(message.content).trim();
	const liveAgent = useSubagentsStore(s => (agentId ? s.subagents.get(agentId) : undefined));
	const status = liveAgent?.status;
	const isLive = status === "running" || status === "started" || status === "pending";
	const isFailed = status === "failed" || status === "aborted" || status === "cancelled";
	const isDone = status === "completed" || status === "parked" || status === "idle";
	const canOpenAgents = Boolean(liveAgent) && readOnly === null && tabKind !== "chat";

	const statusText = isLive
		? t("chat.custom.tan.running")
		: isFailed
			? t("chat.custom.tan.failed")
			: isDone
				? t("chat.custom.tan.completed")
				: t("chat.custom.tan.dispatched");
	const badgeVariant: BadgeVariant = isLive ? "info" : isFailed ? "error" : isDone ? "success" : "muted";
	const duration = liveAgent?.progress?.durationMs;

	if (inProcess) {
		return (
			<CompletionRows inProcess>
				<CompletionRow
					failed={isFailed ? true : isDone ? false : undefined}
					icon={isLive ? Loader2 : GitBranch}
					spinIcon={isLive}
					label={agentId ? `${t("chat.custom.tan.title")} · ${agentId}` : t("chat.custom.tan.title")}
					meta={[statusText, duration != null && duration > 0 ? formatDuration(duration) : undefined]
						.filter(Boolean)
						.join(" · ")}
					output={work || undefined}
				/>
			</CompletionRows>
		);
	}

	return (
		<CardFrame>
			<div className={HEADER_CLASS}>
				{isLive ? (
					<Loader2 size={13} aria-hidden className="shrink-0 animate-spin text-[var(--omp-accent)]" />
				) : (
					<GitBranch size={13} aria-hidden className="shrink-0 text-[var(--omp-status-subagents)]" />
				)}
				<span>{t("chat.custom.tan.title")}</span>
				{agentId && (
					<span className="rounded bg-[var(--omp-selected-bg)] px-1.5 py-0.5 font-mono text-omp-2xs font-medium text-[var(--omp-text)]">
						{agentId}
					</span>
				)}
				<Badge variant={badgeVariant}>{statusText}</Badge>
				{duration != null && duration > 0 && (
					<span className={cx(HEADER_META_CLASS, "tabular-nums")}>{formatDuration(duration)}</span>
				)}
				{canOpenAgents && (
					<button
						type="button"
						onClick={() => useUiStore.getState().setPanelTab("agents")}
						className="ml-auto text-omp-xs font-medium text-[var(--omp-md-link)] hover:underline"
					>
						{t("chat.custom.tan.openAgents")}
					</button>
				)}
			</div>
			{work && <div className="whitespace-pre-wrap text-omp-sm leading-relaxed text-[var(--omp-text)]">{work}</div>}
			{jobId && (
				<div className="mt-1.5 font-mono text-omp-2xs text-[var(--omp-dim)]">
					{t("chat.custom.tan.jobId", { id: jobId })}
				</div>
			)}
		</CardFrame>
	);
}

function AsyncNotifyCard({ message, inProcess }: { message: AgentMessage; inProcess: boolean }) {
	const t = useT();
	const reports: unknown = resultDetails(message)?.reports;
	const rows = Array.isArray(reports)
		? reports.flatMap((report: unknown, index: number) => {
				if (!report || typeof report !== "object" || !("id" in report) || !str(report.id)) return [];
				const lines =
					"lines" in report && Array.isArray(report.lines)
						? report.lines.filter((line: unknown): line is string => typeof line === "string")
						: [];
				const omitted = "omitted" in report && num(report.omitted);
				if (omitted && omitted > 0) lines.push(t("input.paste.moreLines", { count: omitted }));
				if ("stopped" in report && report.stopped === true) lines.push(t("chat.custom.notificationsStopped"));
				const label = t(
					"type" in report && report.type === "service" ? "chat.custom.serviceOutput" : "chat.custom.jobOutput",
				);
				return [<CompletionRow key={index} label={`${label} · ${str(report.id)}`} output={lines.join("\n")} />];
			})
		: [];
	return (
		<CompletionRows inProcess={inProcess}>
			{rows.length ? rows : <CompletionRow label={t("chat.custom.jobOutput")} />}
		</CompletionRows>
	);
}

function AsyncResultCard({ message, inProcess }: { message: AgentMessage; inProcess: boolean }) {
	const t = useT();
	const jobs = asyncJobs(resultDetails(message));
	const results = asyncJobResults(resultText(message.content), jobs);

	// A batch without job rows must not invent one: the delivery text is the
	// only truthful summary left.
	if (jobs.length === 0) {
		return (
			<CompletionRows inProcess={inProcess}>
				<CompletionRow label={resultText(message.content) || t("chat.exec.finished")} />
			</CompletionRows>
		);
	}

	return (
		<CompletionRows inProcess={inProcess}>
			{jobs.map((job, index) => {
				const raw = job.jobId ? results.get(job.jobId) : undefined;
				const output = raw && job.type === "task" ? taskResultBody(raw, t("chat.context.previewTruncated")) : raw;
				const name = job.label ?? job.jobId;
				const label = name ?? t("chat.custom.asyncDone");
				const meta = [
					name && t("subagent.status.completed"),
					job.durationMs != null && formatDuration(job.durationMs),
				]
					.filter(Boolean)
					.join(" · ");
				const hint = [label, job.type ? `[${job.type}]` : undefined, job.jobId !== label ? job.jobId : undefined]
					.filter(Boolean)
					.join(" · ");
				return (
					<CompletionRow
						failed={false}
						key={job.jobId ?? index}
						label={label}
						hint={hint}
						meta={meta}
						output={output}
						markdown={job.type === "task"}
					/>
				);
			})}
		</CompletionRows>
	);
}

function LaunchCompletionCard({ message, inProcess }: { message: AgentMessage; inProcess: boolean }) {
	const t = useT();
	const daemons = launchCompletionDaemons(message);
	if (daemons.length === 0) {
		return (
			<CompletionRows inProcess={inProcess}>
				<CompletionRow label={resultText(message.content) || t("chat.exec.finished")} />
			</CompletionRows>
		);
	}
	return (
		<CompletionRows inProcess={inProcess}>
			{daemons.map(daemon => {
				const failed = daemon.state === "failed" || (daemon.exitCode !== undefined && daemon.exitCode !== 0);
				const duration =
					daemon.startedAt !== undefined && daemon.exitedAt !== undefined
						? formatDuration(daemon.exitedAt - daemon.startedAt)
						: undefined;
				const meta = [
					daemon.exitCode !== undefined ? t("chat.exec.exit", { code: daemon.exitCode }) : undefined,
					duration,
				]
					.filter(Boolean)
					.join(" · ");
				return <CompletionRow failed={failed} key={daemon.name} label={daemon.name} meta={meta} />;
			})}
		</CompletionRows>
	);
}

// ---------------------------------------------------------------------------
// lsp-late-diagnostic — diagnostics that arrived after edit/write returned
// ---------------------------------------------------------------------------

/** TUI diagnostic line format: `path:line:col [severity] [source]? message (code)?`. */
const DIAG_LINE_RE = /^(.+?):(\d+):(\d+)\s+\[(\w+)\]\s+(?:\[([^\]]+)\]\s+)?(.+?)(?:\s+\(([^)]+)\))?$/;
const COLLAPSED_DIAGS = 5;

interface DiagEntry {
	line: number;
	col: number;
	severity: string;
	source?: string;
	text: string;
	code?: string;
}

type DiagItem = { kind: "diag"; diag: DiagEntry } | { kind: "raw"; text: string };

interface DiagGroup {
	path?: string;
	items: DiagItem[];
}

function severityRank(severity: string): number {
	switch (severity) {
		case "error":
			return 0;
		case "warning":
			return 1;
		case "info":
			return 2;
		case "hint":
			return 3;
		default:
			return 4;
	}
}

function severityColor(severity: string): string {
	switch (severity) {
		case "error":
			return "var(--omp-error)";
		case "warning":
			return "var(--omp-warning)";
		case "info":
			return "var(--omp-link)";
		default:
			return "var(--omp-dim)";
	}
}

function diagGroups(details: Record<string, unknown> | undefined): DiagGroup[] {
	const filesValue = details?.files;
	const files = Array.isArray(filesValue) ? filesValue : [];
	const groups: DiagGroup[] = [];
	for (const file of files) {
		if (typeof file !== "object" || file === null) continue;
		const record = file as Record<string, unknown>;
		const messages = Array.isArray(record.messages) ? record.messages.filter(m => typeof m === "string") : [];
		if (messages.length === 0) continue;
		const diags: DiagEntry[] = [];
		const raws: string[] = [];
		for (const message of messages as string[]) {
			const match = message.match(DIAG_LINE_RE);
			if (!match) {
				raws.push(message);
				continue;
			}
			diags.push({
				line: Number.parseInt(match[2], 10),
				col: Number.parseInt(match[3], 10),
				severity: match[4],
				source: match[5],
				text: match[6],
				code: match[7],
			});
		}
		diags.sort(
			(a, b) =>
				severityRank(a.severity) - severityRank(b.severity) ||
				a.line - b.line ||
				a.col - b.col ||
				a.text.localeCompare(b.text),
		);
		const items: DiagItem[] = [
			...diags.map(diag => ({ kind: "diag", diag }) as DiagItem),
			...raws.map(text => ({ kind: "raw", text }) as DiagItem),
		];
		groups.push({ path: str(record.path), items });
	}
	return groups;
}

function LateDiagnosticsCard({ message }: { message: AgentMessage }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const details = resultDetails(message);
	const filesValue = details?.files;
	const files = Array.isArray(filesValue) ? filesValue : [];
	const errored = files.some(
		file => typeof file === "object" && file !== null && (file as Record<string, unknown>).errored === true,
	);
	const summary = files
		.map(file =>
			typeof file === "object" && file !== null ? str((file as Record<string, unknown>).summary) : undefined,
		)
		.filter(Boolean)
		.join(", ");
	const groups = diagGroups(details);
	const total = groups.reduce((sum, group) => sum + group.items.length, 0);
	// TUI renders nothing when no diagnostics survived; keep that.
	if (total === 0) return null;

	let budget = expanded ? Number.POSITIVE_INFINITY : COLLAPSED_DIAGS;
	const rendered = groups
		.map(group => {
			const take = Math.max(0, Math.min(group.items.length, budget));
			budget -= take;
			return { path: group.path, items: group.items.slice(0, take) };
		})
		.filter(group => group.items.length > 0);
	const hidden = total - rendered.reduce((sum, group) => sum + group.items.length, 0);

	return (
		<CardFrame>
			<div className={HEADER_CLASS}>
				{errored ? (
					<XCircle size={12} className="text-[var(--omp-error)]" />
				) : (
					<AlertTriangle size={12} className="text-[var(--omp-warning)]" />
				)}
				<span>{t("chat.custom.lateDiagnostics")}</span>
				{summary && <span className={HEADER_META_CLASS}>({summary})</span>}
			</div>
			<div className="space-y-2">
				{rendered.map((group, gi) => (
					<div key={group.path ?? gi}>
						{group.path && (
							<div className="mb-0.5 font-mono text-omp-sm text-[var(--omp-status-path)]">{group.path}</div>
						)}
						{group.items.map((item, ii) =>
							item.kind === "raw" ? (
								<div
									key={ii}
									className="font-mono text-omp-sm leading-[1.55] break-words whitespace-pre-wrap text-[var(--omp-muted)]"
								>
									{item.text}
								</div>
							) : (
								<div key={ii} className="flex items-baseline gap-1.5 font-mono text-omp-sm leading-[1.55]">
									<span className="shrink-0 tabular-nums text-[var(--omp-dim)]">
										{item.diag.line}:{item.diag.col}
									</span>
									<span
										className="shrink-0 font-semibold"
										style={{ color: severityColor(item.diag.severity) }}
									>
										{item.diag.severity}
									</span>
									<span className="min-w-0 break-words text-[var(--omp-text)]">
										{item.diag.text}
										{item.diag.code && <span className="text-[var(--omp-dim)]"> ({item.diag.code})</span>}
										{item.diag.source && <span className="text-[var(--omp-dim)]"> [{item.diag.source}]</span>}
									</span>
								</div>
							),
						)}
					</div>
				))}
				{hidden > 0 && (
					<button
						type="button"
						onClick={() => setExpanded(true)}
						className="omp-pressable text-omp-xs font-medium text-[var(--omp-dim)] hover:text-[var(--omp-text)]"
					>
						{t("chat.custom.moreDiagnostics", { count: hidden, plural: hidden === 1 ? "" : "s" })}
					</button>
				)}
			</div>
		</CardFrame>
	);
}

// ---------------------------------------------------------------------------
// skill-prompt — a skill invocation rendered as a distinct card (#133)
// ---------------------------------------------------------------------------

const SKILL_PROMPT_PREVIEW_LINES = 6;
const SKILL_PROMPT_PREVIEW_CHARS = 400;

function flattenSkillRichText(value: unknown, options?: { omitMediaPlaceholders?: boolean }): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	const out: string[] = [];
	for (const part of value) {
		if (typeof part === "string") {
			out.push(part);
			continue;
		}
		if (!part || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		switch (record.type) {
			case "skill":
				if (typeof record.name === "string") out.push(`/skill:${record.name}`);
				break;
			case "paste":
				if (record.content !== undefined) out.push(flattenSkillRichText(record.content, options));
				break;
			case "md":
				if (typeof record.data === "string") out.push(record.data);
				break;
			case "mention":
				if (typeof record.url === "string") out.push(record.url);
				break;
			case "model":
				if (typeof record.selector === "string") out.push(record.selector);
				break;
			case "secret":
				out.push("••••••••");
				break;
			case "image":
				if (!options?.omitMediaPlaceholders && typeof record.n === "number") out.push(`[Image #${record.n}]`);
				break;
			case "video":
				if (!options?.omitMediaPlaceholders && typeof record.n === "number") out.push(`[Video #${record.n}]`);
				break;
			case "audio":
				if (!options?.omitMediaPlaceholders && typeof record.n === "number") out.push(`[Audio #${record.n}]`);
				break;
			default:
				if (typeof record.text === "string") out.push(record.text);
				break;
		}
	}
	return out.join("");
}

function stripLeadingSkillInvocation(text: string, name: string): string {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return text.replace(new RegExp(`^(?:/skill:|skill://)${escaped}(?:\\s+|$)`), "").trim();
}

const USER_SKILL_FOOTER_RE =
	/\n---\n\n\[Skill directory:[^\n]*\]\nResolve relative paths in this skill[^\n]*(?:\n\n?User:\s*([\s\S]*))?$/;
const AUTOLOAD_SKILL_FOOTER_RE = /\n---\n\nSkill:\s*[^\n]*(?:\nUser:\s*([\s\S]*))?$/;

function extractSkillUserPrompt(
	details: Record<string, unknown> | undefined,
	rawText: string,
	name: string,
	hasImages: boolean,
): string | undefined {
	const omitMediaPlaceholders = hasImages;
	const rawPrompt = str(details?.prompt) ?? str(flattenSkillRichText(details?.richText, { omitMediaPlaceholders }));
	// Preserve mid-prompt submissions verbatim (e.g. "check auth then /skill:review PR")
	// so the user sees the exact sentence they sent.
	if (rawPrompt) {
		const leadingToken = new RegExp(`^(?:/skill:|skill://)${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`);
		if (!leadingToken.test(rawPrompt)) return rawPrompt;
	}
	const rawArgs = str(details?.args) ?? str(flattenSkillRichText(details?.argsRichText, { omitMediaPlaceholders }));
	if (rawArgs) return rawArgs;
	if (rawPrompt) {
		const stripped = stripLeadingSkillInvocation(rawPrompt, name);
		if (stripped) return stripped;
	}
	// Legacy persisted skill-prompt fallback when `details.args`/`details.prompt` were omitted.
	const templateFooter = USER_SKILL_FOOTER_RE.exec(rawText);
	if (templateFooter?.[1]?.trim()) return templateFooter[1].trim();
	const autoloadFooter = AUTOLOAD_SKILL_FOOTER_RE.exec(rawText);
	if (autoloadFooter?.[1]?.trim()) return autoloadFooter[1].trim();
	return undefined;
}

function extractSkillBody(
	details: Record<string, unknown> | undefined,
	rawText: string,
	userPrompt: string | undefined,
): string {
	const source = rawText || flattenSkillRichText(details?.bodyRichText).trim();
	if (!source) return "";
	let body = source;
	body = body.replace(/^\[IMPORTANT:\s*User invoked the "[^"]*" skill;[^\n]*\]\s*/i, "");
	// Remove the trailing `User: <userPrompt>` first so `[Skill directory:` inside the
	// user's own prompt can never be mistaken for the skill template footer.
	if (userPrompt) {
		const userSuffix = `\nUser: ${userPrompt}`;
		if (body.endsWith(userSuffix)) {
			body = body.slice(0, -userSuffix.length).trimEnd();
		}
	}
	body = body.replace(USER_SKILL_FOOTER_RE, "").replace(AUTOLOAD_SKILL_FOOTER_RE, "");
	const simpleFooter = body.lastIndexOf("\n---\n\n[Skill directory:");
	if (simpleFooter >= 0) body = body.slice(0, simpleFooter);
	return body.trim() || source;
}

function extractSkillImages(content: AgentMessage["content"]): ImageContent[] {
	if (!Array.isArray(content)) return [];
	return content.filter((part): part is ImageContent => part.type === "image");
}

function sliceCodePoints(text: string, limit: number): { text: string; truncated: boolean } {
	const points = Array.from(text);
	if (points.length <= limit) return { text, truncated: false };
	return { text: `${points.slice(0, limit).join("").trimEnd()}…`, truncated: true };
}

function previewSkillPrompt(text: string): { preview: string; truncated: boolean } {
	const { head, omitted } = headLines(text, SKILL_PROMPT_PREVIEW_LINES);
	const sliced = sliceCodePoints(head, SKILL_PROMPT_PREVIEW_CHARS);
	if (omitted > 0 || sliced.truncated) {
		return { preview: sliced.text, truncated: true };
	}
	return { preview: text, truncated: false };
}

function SkillCard({ message }: { message: AgentMessage }) {
	const t = useT();
	const [promptOpen, setPromptOpen] = useState(false);
	const [instructionsOpen, setInstructionsOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const copyTimerRef = useRef<number | null>(null);
	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
		};
	}, []);
	const details = resultDetails(message);
	const name = str(details?.name) ?? "unknown";
	const path = str(details?.path);
	const lineCount = num(details?.lineCount);
	const rawText = resultText(message.content).trim();
	const images = useMemo(() => extractSkillImages(message.content), [message.content]);
	const userPrompt = useMemo(
		() => extractSkillUserPrompt(details, rawText, name, images.length > 0),
		[details, rawText, name, images.length],
	);
	const skillBody = useMemo(() => extractSkillBody(details, rawText, userPrompt), [details, rawText, userPrompt]);
	const promptPreview = useMemo(() => (userPrompt ? previewSkillPrompt(userPrompt) : null), [userPrompt]);
	const copyPayload = userPrompt ?? `/skill:${name}`;

	const handleCopy = () => {
		void copyText(copyPayload).then(ok => {
			if (!ok) return;
			setCopied(true);
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
			copyTimerRef.current = window.setTimeout(() => {
				copyTimerRef.current = null;
				setCopied(false);
			}, 1400);
		});
	};

	return (
		<CardFrame>
			<div className="flex items-center gap-1.5">
				<Zap size={12} className="shrink-0 text-[var(--omp-custom-msg-label)]" />
				<span className="text-omp-xs font-semibold text-[var(--omp-custom-msg-label)]">
					{t("chat.custom.skill")}
				</span>
				<span className="min-w-0 truncate text-omp-md font-semibold text-[var(--omp-text)]">{name}</span>
				<button
					type="button"
					onClick={handleCopy}
					title={t("chat.copyMessage")}
					aria-label={t("chat.copyMessage")}
					className="omp-pressable ml-auto flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
				>
					{copied ? <Check size={12} className="text-[var(--omp-success)]" /> : <Copy size={12} />}
				</button>
			</div>
			{(path || lineCount != null) && (
				<div className="mt-1 flex items-center gap-1.5 font-mono text-omp-xs">
					{path && <span className="min-w-0 truncate text-[var(--omp-accent)]">{path}</span>}
					{path && lineCount != null && <span className="text-[var(--omp-dim)]">·</span>}
					{lineCount != null && (
						<span className="shrink-0 text-[var(--omp-muted)]">
							{t("chat.custom.skillLines", { count: lineCount, plural: lineCount === 1 ? "" : "s" })}
						</span>
					)}
				</div>
			)}
			{images.length > 0 && (
				<div className="mt-2 flex flex-wrap items-start gap-2">
					{images.map((image, index) => {
						const src = `data:${image.mimeType};base64,${image.data}`;
						return (
							<ZoomableImage
								key={index}
								src={src}
								alt={t("chat.attachedImage")}
								onOpenInPanel={() => useUiStore.getState().openImagePreview(src, t("chat.attachedImage"))}
								className="my-1 max-h-48 max-w-64 rounded-md border border-[var(--omp-border-muted)] object-contain"
							/>
						);
					})}
				</div>
			)}
			{userPrompt && promptPreview && (
				<div data-skill-user-prompt className="mt-2.5 border-t border-[var(--omp-border-muted)]/70 pt-2.5">
					<div className="mb-1 text-omp-xs font-semibold text-[var(--omp-muted)]">{t("chat.custom.prompt")}</div>
					<div className="text-omp-md leading-[1.6] text-[var(--omp-text)]">
						<MarkdownRenderer
							content={promptOpen || !promptPreview.truncated ? userPrompt : promptPreview.preview}
							singleDollarTextMath={false}
						/>
					</div>
					{promptPreview.truncated && (
						<button
							type="button"
							aria-expanded={promptOpen}
							data-skill-prompt-toggle
							onClick={() => setPromptOpen(v => !v)}
							className="mt-1.5 inline-flex items-center gap-1 text-omp-xs font-medium text-[var(--omp-link)] hover:underline"
						>
							{promptOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
							<span>{promptOpen ? t("chat.custom.showLess") : t("chat.custom.skillShowFullPrompt")}</span>
						</button>
					)}
				</div>
			)}
			{skillBody && (
				<div className="mt-2 border-t border-[var(--omp-border-muted)]/70 pt-2">
					<button
						type="button"
						aria-expanded={instructionsOpen}
						data-skill-instructions-toggle
						onClick={() => setInstructionsOpen(v => !v)}
						className="flex w-full cursor-pointer items-center gap-1.5 text-left text-omp-xs font-medium text-[var(--omp-muted)] hover:text-[var(--omp-text)]"
					>
						{instructionsOpen ? (
							<ChevronDown size={13} className="shrink-0 text-[var(--omp-dim)]" />
						) : (
							<ChevronRight size={13} className="shrink-0 text-[var(--omp-dim)]" />
						)}
						<span>{t("chat.custom.skillInstructions")}</span>
						{lineCount != null && (
							<span className="font-mono text-[var(--omp-dim)]">
								· {t("chat.custom.skillLines", { count: lineCount, plural: lineCount === 1 ? "" : "s" })}
							</span>
						)}
					</button>
					{instructionsOpen && (
						<div
							data-skill-instructions-body
							className="mt-2 max-h-[28rem] overflow-y-auto rounded-lg border border-[var(--omp-border-muted)]/70 bg-[var(--omp-code-bg)]/50 px-3 py-2"
						>
							<MarkdownRenderer content={skillBody} />
						</div>
					)}
				</div>
			)}
		</CardFrame>
	);
}

// ---------------------------------------------------------------------------
// collab-prompt — guest prompt shown on every participant's transcript
// ---------------------------------------------------------------------------

function CollabCard({ message }: { message: AgentMessage }) {
	const from = str(resultDetails(message)?.from) ?? "guest";
	const text = resultText(message.content).trim();
	return (
		<div className="ps-(--omp-editorial-inset) pe-(--omp-editorial-edge) py-3">
			<div className="omp-transcript-content rounded-xl border border-[var(--omp-user-msg-border)] bg-[var(--omp-user-msg-bg)] px-3.5 py-3 shadow-[var(--omp-shadow-sm)]">
				<div className="mb-1.5 text-omp-md font-semibold text-[var(--omp-accent)]">«{from}» ›</div>
				{text && <MarkdownRenderer content={text} singleDollarTextMath={false} />}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// irc:incoming / irc:autoreply / irc:relay — live IRC traffic cards
// ---------------------------------------------------------------------------

function IrcCard({ message }: { message: AgentMessage }) {
	const t = useT();
	const details = resultDetails(message);
	const kind =
		message.customType === "irc:incoming"
			? "incoming"
			: message.customType === "irc:autoreply"
				? "autoreply"
				: "relay";
	const from = str(details?.from) ?? "?";
	const to = str(details?.to) ?? "?";
	const body = str(kind === "incoming" ? details?.message : details?.body) ?? "";
	const title = kind === "incoming" ? `IRC ← ${from}` : kind === "autoreply" ? `IRC → ${to}` : `IRC ${from} → ${to}`;
	// Relative age ("8m"); timestamp arrives as epoch ms or ISO.
	const age =
		message.timestamp == null
			? ""
			: formatTimeAgo(
					typeof message.timestamp === "number" ? new Date(message.timestamp).toISOString() : message.timestamp,
				);

	return (
		<CardFrame>
			<div className="mb-1.5 flex items-center gap-1.5 text-omp-sm font-semibold text-[var(--omp-custom-msg-label)]">
				<MessagesSquare size={12} className="shrink-0" />
				<span className="min-w-0 truncate">{title}</span>
				{kind === "autoreply" && <Badge variant="muted">{t("chat.custom.ircAuto")}</Badge>}
				{str(details?.replyTo) && <Badge variant="muted">{t("chat.custom.ircReply")}</Badge>}
				{age && (
					<span className="ml-auto shrink-0 font-mono text-omp-xs font-normal text-[var(--omp-dim)]">{age}</span>
				)}
			</div>
			{body && <CollapsibleText text={body} lines={3} />}
		</CardFrame>
	);
}

// ---------------------------------------------------------------------------
// handoff — handoff context extracted from <handoff-context> tags
// ---------------------------------------------------------------------------

/** Pull the `<handoff-context>` document out of the raw message content. */
function extractHandoffDocument(text: string): string {
	const openTag = "<handoff-context>";
	const closeTag = "</handoff-context>";
	const openIndex = text.indexOf(openTag);
	if (openIndex === -1) return text.trim();
	const start = openIndex + openTag.length;
	const closeIndex = text.indexOf(closeTag, start);
	return (closeIndex === -1 ? text.slice(start) : text.slice(start, closeIndex)).trim();
}

function HandoffCard({ message }: { message: AgentMessage }) {
	const t = useT();
	const doc = extractHandoffDocument(resultText(message.content));
	return (
		<CardFrame>
			<div className={HEADER_CLASS}>
				<ArrowRightLeft size={12} />
				<span>{t("chat.custom.handoff")}</span>
			</div>
			<MarkdownRenderer content={doc || t("chat.custom.handoffEmpty")} />
		</CardFrame>
	);
}

// ---------------------------------------------------------------------------
// idle-compaction-marker — the agent compacted the context between turns
// ---------------------------------------------------------------------------

const IDLE_COMPACTION_LABELS: Record<string, string> = {
	"idle-timer": "chat.custom.idleCompaction.idleTimer",
	"cold-resume": "chat.custom.idleCompaction.coldResume",
};

function IdleCompactionRow({ message, inProcess }: { message: AgentMessage; inProcess: boolean }) {
	const t = useT();
	const details = resultDetails(message);
	const labelKey = typeof details?.trigger === "string" ? IDLE_COMPACTION_LABELS[details.trigger] : undefined;
	const method = details?.method;
	const before = num(details?.tokensBefore);
	if (!labelKey || !isCompactionMethod(method) || before === undefined) {
		// Details this build cannot read: the agent's own one-line summary still can be.
		return (
			<CompletionRows inProcess={inProcess}>
				<CompletionRow icon={Archive} label={resultText(message.content) || t("chat.context.compacted")} />
			</CompletionRows>
		);
	}
	const methodName = t(`contextStrategy.method.${method}`);
	const after = num(details?.tokensAfter);
	const freed = num(details?.tokensFreed);
	const tokens =
		after !== undefined && before > 0
			? `${formatTokens(before)} → ${formatTokens(after)}`
			: freed
				? t("chat.custom.idleCompaction.freed", { tokens: formatTokens(freed) })
				: formatTokens(before);
	const fallbackFrom = details?.fallbackFrom;
	return (
		<CompletionRows inProcess={inProcess}>
			<CompletionRow
				hint={
					isCompactionMethod(fallbackFrom) && fallbackFrom !== method
						? t("chat.custom.idleCompaction.fallback", {
								fallbackFrom: t(`contextStrategy.method.${fallbackFrom}`),
								method: methodName,
							})
						: undefined
				}
				icon={Archive}
				label={t(labelKey)}
				meta={`${methodName} · ${tokens}`}
			/>
		</CompletionRows>
	);
}

// ---------------------------------------------------------------------------
// command — local builtin slash-command output (/mcp list, /mcp help, etc.)
// ---------------------------------------------------------------------------

const COMMAND_PREVIEW_LINES = 14;

function ToneIcon({ tone }: { tone: CommandTone }) {
	if (tone === "success") {
		return <CheckCircle2 aria-hidden="true" size={14} className="mt-0.5 shrink-0 text-[var(--omp-success)]" />;
	}
	if (tone === "error") {
		return <XCircle aria-hidden="true" size={14} className="mt-0.5 shrink-0 text-[var(--omp-error)]" />;
	}
	if (tone === "warning") {
		return <AlertTriangle aria-hidden="true" size={14} className="mt-0.5 shrink-0 text-[var(--omp-warning)]" />;
	}
	return null;
}

function CommandOutputCard({ message }: { message: AgentMessage }) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const copyTimerRef = useRef<number | null>(null);
	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
		};
	}, []);

	const rawText = resultText(message.content);
	const details = resultDetails(message);
	const command = str(details?.command);
	const parsed = useMemo(() => parseCommandOutput(rawText), [rawText]);
	const isMcp = useMemo(() => isMcpCommandOutput(command, rawText, parsed), [command, rawText, parsed]);

	const countLabel = useMemo(() => {
		switch (parsed.kind) {
			case "mcp-list":
				return t("chat.custom.mcp.count", {
					count: parsed.rows.length,
					plural: parsed.rows.length === 1 ? "" : "s",
				});
			case "pipe-table":
				return t("chat.custom.entriesCount", {
					count: parsed.rows.length,
					plural: parsed.rows.length === 1 ? "" : "s",
				});
			case "usage-help":
				return t("chat.custom.entriesCount", {
					count: parsed.rows.length,
					plural: parsed.rows.length === 1 ? "" : "s",
				});
			case "kv":
				return t("chat.custom.entriesCount", {
					count: parsed.rows.length,
					plural: parsed.rows.length === 1 ? "" : "s",
				});
			case "bullet-list":
				return t("chat.custom.entriesCount", {
					count: parsed.items.length,
					plural: parsed.items.length === 1 ? "" : "s",
				});
			default:
				return null;
		}
	}, [parsed, t]);

	const handleCopy = () => {
		void copyText(rawText).then(ok => {
			if (!ok) return;
			setCopied(true);
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
			copyTimerRef.current = window.setTimeout(() => {
				copyTimerRef.current = null;
				setCopied(false);
			}, 1400);
		});
	};

	const renderBody = () => {
		if (parsed.kind === "mcp-list") {
			const hasTarget = parsed.rows.some(row => row.target);
			const hasScope = parsed.rows.some(row => row.scope);
			return (
				<div className="omp-command-table-wrap overflow-x-auto">
					<table className="omp-command-table w-full border-collapse text-left">
						<thead>
							<tr>
								<th>{t("chat.custom.mcp.server")}</th>
								<th>{t("chat.custom.mcp.transport")}</th>
								<th>{t("chat.custom.mcp.status")}</th>
								{hasTarget && <th>{t("chat.custom.mcp.target")}</th>}
								{hasScope && <th className="text-right">{t("chat.custom.mcp.scope")}</th>}
							</tr>
						</thead>
						<tbody>
							{parsed.rows.map((row, index) => (
								<tr key={`${row.name}-${index}`}>
									<td className="font-mono text-omp-sm font-semibold whitespace-nowrap text-[var(--omp-text)]">
										{row.name}
									</td>
									<td className="whitespace-nowrap">
										<span className="omp-command-chip">{row.transport}</span>
									</td>
									<td className="whitespace-nowrap">
										<Badge dot variant={statusBadgeVariant(row.status)}>
											{row.status}
										</Badge>
									</td>
									{hasTarget && (
										<td className="max-w-[24rem]">
											<span
												title={row.target}
												className="block truncate font-mono text-omp-xs text-[var(--omp-muted)]"
											>
												{row.target ?? "—"}
											</span>
										</td>
									)}
									{hasScope && (
										<td className="text-right whitespace-nowrap">
											{row.scope ? <Badge variant="muted">{row.scope}</Badge> : null}
										</td>
									)}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			);
		}

		if (parsed.kind === "pipe-table") {
			const hasScope = parsed.rows.some(row => row.scope);
			return (
				<div className="omp-command-table-wrap overflow-x-auto">
					<table className="omp-command-table w-full border-collapse text-left">
						<tbody>
							{parsed.rows.map((row, rowIndex) => (
								<tr key={rowIndex}>
									{row.cells.map((cell, cellIndex) => {
										const semantic = cellIndex > 0 ? classifyTableCell(cell) : null;
										return (
											<td
												key={cellIndex}
												className={cx(
													cellIndex === 0
														? "font-mono text-omp-sm font-semibold whitespace-nowrap text-[var(--omp-text)]"
														: "text-omp-sm text-[var(--omp-muted)]",
												)}
											>
												{semantic?.kind === "status" ? (
													<Badge dot variant={semantic.variant}>
														{cell}
													</Badge>
												) : semantic?.kind === "tag" ? (
													<span className="omp-command-chip">{cell}</span>
												) : (
													<span
														title={cell.length > 48 ? cell : undefined}
														className="block max-w-[26rem] truncate font-mono text-omp-xs"
													>
														{cell}
													</span>
												)}
											</td>
										);
									})}
									{hasScope && (
										<td className="text-right whitespace-nowrap">
											{row.scope ? <Badge variant="muted">{row.scope}</Badge> : null}
										</td>
									)}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			);
		}

		if (parsed.kind === "usage-help") {
			return (
				<div className="px-4 py-3">
					{parsed.title && (
						<p className="mb-2.5 text-omp-sm font-medium text-[var(--omp-text-secondary)]">{parsed.title}</p>
					)}
					<div className="omp-command-kv-list divide-y divide-[var(--omp-border-muted)]/60">
						{parsed.rows.map((row, index) => (
							<div key={index} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-1.5">
								<code className="shrink-0 font-mono text-omp-xs font-medium text-[var(--omp-accent)]">
									{row.command}
								</code>
								<span className="min-w-0 flex-1 text-omp-sm text-[var(--omp-muted)]">{row.description}</span>
							</div>
						))}
					</div>
				</div>
			);
		}

		if (parsed.kind === "kv") {
			return (
				<div className="px-4 py-3">
					{parsed.title && (
						<p className="mb-2.5 text-omp-sm font-medium text-[var(--omp-text-secondary)]">{parsed.title}</p>
					)}
					<dl className="grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] gap-x-4 gap-y-2">
						{parsed.rows.map((row, index) => (
							<div key={index} className="contents">
								<dt className="text-omp-xs font-medium text-[var(--omp-dim)]">{row.key}</dt>
								<dd className="min-w-0 break-words font-mono text-omp-sm text-[var(--omp-text)]">
									{row.value}
								</dd>
							</div>
						))}
					</dl>
				</div>
			);
		}

		if (parsed.kind === "bullet-list") {
			return (
				<div className="px-4 py-3">
					{parsed.title && (
						<div className="mb-2.5 flex items-start gap-2 text-omp-sm font-medium text-[var(--omp-text)]">
							<ToneIcon tone={parsed.tone} />
							<span>{parsed.title}</span>
						</div>
					)}
					<ul className="flex flex-wrap gap-1.5">
						{parsed.items.map((item, index) => (
							<li key={index} className="omp-command-chip">
								{item}
							</li>
						))}
					</ul>
				</div>
			);
		}

		if (parsed.singleLine) {
			return (
				<div className="flex items-start gap-2 px-4 py-3 text-omp-sm leading-[1.55] text-[var(--omp-text)]">
					<ToneIcon tone={parsed.tone} />
					<span className="min-w-0 flex-1 break-words font-mono text-omp-sm text-[var(--omp-text-secondary)]">
						<OutputText text={parsed.text} />
					</span>
				</div>
			);
		}

		const { head, omitted } = headLines(parsed.text, COMMAND_PREVIEW_LINES);
		return (
			<div className="px-4 py-3">
				<pre
					className={cx(
						"font-mono text-omp-sm leading-[1.6] break-words whitespace-pre-wrap text-[var(--omp-tool-output)]",
						expanded ? "max-h-96 overflow-auto" : "overflow-x-auto",
					)}
				>
					<OutputText text={expanded ? parsed.text : head} />
				</pre>
				{omitted > 0 && (
					<button
						type="button"
						onClick={() => setExpanded(value => !value)}
						className="omp-pressable mt-2 text-omp-xs font-medium text-[var(--omp-accent)] hover:underline"
					>
						{expanded
							? t("chat.custom.showLess")
							: t("chat.custom.moreLines", { count: omitted, plural: omitted === 1 ? "" : "s" })}
					</button>
				)}
			</div>
		);
	};

	return (
		<div className="omp-custom-turn ps-(--omp-editorial-inset) pe-(--omp-editorial-edge) py-3">
			<div className="omp-transcript-content omp-command-card overflow-hidden rounded-xl border border-[var(--omp-border-muted)] bg-[var(--omp-custom-msg-bg)]">
				<div className="omp-command-card-header flex flex-wrap items-center gap-2 border-b border-[var(--omp-border-muted)] px-3.5 py-2">
					<span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--omp-accent-dim)] text-[var(--omp-accent)]">
						<Terminal aria-hidden="true" size={11} />
					</span>
					{command ? (
						<code className="min-w-0 truncate font-mono text-omp-sm font-semibold text-[var(--omp-text)]">
							{command}
						</code>
					) : (
						<span className="text-omp-xs font-semibold text-[var(--omp-text-secondary)]">
							{t("chat.custom.commandOutput")}
						</span>
					)}
					{countLabel && (
						<span className="rounded-full bg-[var(--omp-selected-bg)] px-2 py-px text-omp-xxs font-medium tabular-nums text-[var(--omp-muted)]">
							{countLabel}
						</span>
					)}
					<div className="ml-auto flex shrink-0 items-center gap-1">
						{isMcp && (
							<button
								type="button"
								onClick={() => useUiStore.getState().openExtensions("mcp")}
								className="omp-pressable inline-flex h-6 items-center gap-1 rounded-md border border-[var(--omp-border-muted)] px-2 text-omp-xs font-medium text-[var(--omp-muted)] hover:border-[var(--omp-border)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
							>
								<SlidersHorizontal aria-hidden="true" size={11} />
								<span>{t("chat.custom.openMcp")}</span>
							</button>
						)}
						<button
							type="button"
							onClick={handleCopy}
							title={t("chat.custom.commandCopy")}
							className="omp-pressable inline-flex h-6 items-center gap-1 rounded-md px-2 text-omp-xs font-medium text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
						>
							{copied ? (
								<>
									<Check aria-hidden="true" size={11} className="text-[var(--omp-success)]" />
									<span className="text-[var(--omp-success)]">{t("chat.custom.commandCopied")}</span>
								</>
							) : (
								<>
									<Copy aria-hidden="true" size={11} />
									<span>{t("chat.custom.copyShort")}</span>
								</>
							)}
						</button>
					</div>
				</div>
				{renderBody()}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// live-transcript & live-delegation — /live voice turns and delegations
// ---------------------------------------------------------------------------

function LiveTranscriptCard({ message }: { message: AgentMessage }) {
	const t = useT();
	const role = message.details === "user" || message.details === "assistant" ? message.details : "assistant";
	const text = (typeof message.content === "string" ? message.content : resultText(message.content)).trim();
	if (!text) return null;
	const isUser = role === "user";
	return (
		<div className="omp-custom-turn ps-(--omp-editorial-inset) pe-(--omp-editorial-edge) py-1.5">
			<div className={cx("omp-transcript-content flex", isUser ? "justify-end" : "justify-start")}>
				<div
					className={cx(
						"max-w-[82%] rounded-2xl border px-3.5 py-2 text-omp-md leading-relaxed italic",
						isUser
							? "border-[var(--omp-user-msg-border)] bg-[var(--omp-user-msg-bg)] text-[var(--omp-text)]"
							: "border-[var(--omp-border-muted)] bg-[var(--omp-custom-msg-bg)] text-[var(--omp-text-secondary)]",
					)}
				>
					<div
						className={cx(
							"mb-0.5 flex items-center gap-1.5 text-omp-xxs font-semibold not-italic",
							isUser ? "text-[var(--omp-custom-msg-label)]" : "text-[var(--omp-dim)]",
						)}
					>
						{isUser ? <Mic aria-hidden="true" size={11} /> : <Volume2 aria-hidden="true" size={11} />}
						<span>{isUser ? t("live.transcript.user") : t("live.transcript.assistant")}</span>
					</div>
					<div className="break-words whitespace-pre-wrap">{text}</div>
				</div>
			</div>
		</div>
	);
}

interface LiveDelegationTurn {
	role?: string;
	text?: string;
}

function LiveDelegationCard({ message }: { message: AgentMessage }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const details = resultDetails(message);
	const text = (typeof message.content === "string" ? message.content : resultText(message.content)).trim();
	const whileBusy = details?.whileBusy === true;
	const conversation = Array.isArray(details?.conversation)
		? (details.conversation as LiveDelegationTurn[]).filter(
				turn => typeof turn?.text === "string" && turn.text.trim().length > 0,
			)
		: [];
	if (!text && conversation.length === 0) return null;
	return (
		<div className="omp-custom-turn ps-(--omp-editorial-inset) pe-(--omp-editorial-edge) py-2">
			<div className="omp-transcript-content rounded-xl border border-[var(--omp-border-muted)] bg-[var(--omp-custom-msg-bg)] px-3.5 py-2.5 text-omp-sm text-[var(--omp-muted)]">
				<div className="flex flex-wrap items-center gap-2">
					<Mic aria-hidden="true" className="shrink-0 text-[var(--omp-dim)]" size={12} />
					<span className="font-semibold text-[var(--omp-text-secondary)]">{t("live.delegation.label")}</span>
					{whileBusy && <Badge variant="warning">{t("live.delegation.whileBusy")}</Badge>}
					{conversation.length > 0 && (
						<button
							type="button"
							aria-expanded={open}
							onClick={() => setOpen(value => !value)}
							className="omp-pressable ml-auto inline-flex items-center gap-1 text-omp-xs font-medium text-[var(--omp-dim)] hover:text-[var(--omp-text)]"
						>
							{open ? (
								<ChevronDown aria-hidden="true" size={12} />
							) : (
								<ChevronRight aria-hidden="true" size={12} />
							)}
							<span>
								{t("live.delegation.turns", {
									count: conversation.length,
									plural: conversation.length === 1 ? "" : "s",
								})}
							</span>
						</button>
					)}
				</div>
				{text && <div className="mt-1 break-words whitespace-pre-wrap italic text-[var(--omp-muted)]">{text}</div>}
				{open && conversation.length > 0 && (
					<div className="mt-2 space-y-1.5 border-t border-[var(--omp-border-muted)] pt-2 text-omp-xs">
						{conversation.map((turn, index) => (
							<div key={`${turn.role ?? "turn"}-${index}`} className="flex gap-2">
								<span className="shrink-0 font-semibold text-[var(--omp-dim)]">
									{turn.role === "user" ? t("live.you") : t("live.assistant")}:
								</span>
								<span className="min-w-0 break-words whitespace-pre-wrap text-[var(--omp-text-secondary)]">
									{turn.text}
								</span>
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	);
}

/**
 * A steering prompt passed from `/btw` or `steeringTarget: aside` (`BTW_INJECT_MESSAGE_TYPE`):
 * rendered behind a success-accent left rail as `btw → main`, matching TUI `BtwToMain`.
 */
function BtwToMainCard({ message }: { message: AgentMessage }) {
	const t = useT();
	const readOnly = useReadOnlyTranscript();
	const text = (typeof message.content === "string" ? message.content : resultText(message.content)).trim();
	const shownInAside = useBtwStore(
		state => readOnly === null && text.length > 0 && state.asides.some(item => item.injectedText?.trim() === text),
	);
	const images = Array.isArray(message.content)
		? message.content.filter(
				(part): part is { type: "image"; data: string; mimeType: string } =>
					part !== null &&
					typeof part === "object" &&
					part.type === "image" &&
					typeof part.data === "string" &&
					typeof part.mimeType === "string",
			)
		: [];
	if (shownInAside || (!text && images.length === 0)) return null;
	return (
		<div className="omp-custom-turn ps-(--omp-editorial-inset) pe-(--omp-editorial-edge) py-2">
			<div className="omp-transcript-content rounded-xl border border-(--omp-border-muted) border-l-2 border-l-(--omp-success) bg-(--omp-custom-msg-bg) px-3.5 py-2.5">
				<div className="mb-1 flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-accent)">
					<MessagesSquare aria-hidden="true" size={12} />
					<span>{t("btw.aside.toMain")}</span>
				</div>
				{text && (
					<div className="text-omp-sm text-(--omp-text-secondary)">
						<MarkdownRenderer content={text} />
					</div>
				)}
				{images.length > 0 && (
					<div className="mt-2 flex flex-wrap gap-2">
						{images.map((image, index) => (
							<img
								key={`${image.mimeType}-${index}`}
								alt={t("btw.aside.attachmentAlt", { index: index + 1 })}
								className="max-h-32 max-w-48 rounded-lg border border-(--omp-border-muted) object-contain"
								src={`data:${image.mimeType};base64,${image.data}`}
							/>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
