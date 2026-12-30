import {
	AlertCircle,
	CalendarClock,
	Camera,
	CheckCircle2,
	ChevronRight,
	Code2,
	Compass,
	FileText,
	GitBranch,
	Globe,
	Monitor,
	Network,
	Search,
	Sparkles,
	Terminal,
	Wrench,
} from "lucide-react";
import { memo, useState } from "react";
import { SHADOW_ADVISOR_TOOL_NAME } from "../../../shared/bot-core/shadow-advisor";
import type { BotToolStep } from "../../../shared/bot-protocol";
import { OutputText } from "../../lib/ansi";
import { cx, sanitizeToolText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useNowTick } from "../../lib/now-tick";
import { PREVIEW_SCROLL_SM } from "../../lib/preview";
import { Collapse, CollapseButton } from "../common/Collapse";
import { CopyButton } from "../common/CopyButton";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export function WorkingDots({ className }: { className?: string }) {
	return (
		<span aria-hidden="true" className={cx("inline-flex items-center gap-0.5 text-(--omp-accent)", className)}>
			<span className="omp-bot-dot" />
			<span className="omp-bot-dot" />
			<span className="omp-bot-dot" />
		</span>
	);
}

export interface ToolRunGroupProps {
	steps: BotToolStep[];
	defaultExpanded?: boolean;
	embedded?: boolean;
}

function formatDurationMs(startedAt: number, endedAt: number | null, now?: number): string | null {
	const end = endedAt ?? now;
	if (
		typeof startedAt !== "number" ||
		!Number.isFinite(startedAt) ||
		typeof end !== "number" ||
		!Number.isFinite(end)
	) {
		return null;
	}
	if (!end || end < startedAt) return null;
	const ms = end - startedAt;
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function ToolGlyph({ toolName, args }: { toolName: string; args?: Record<string, unknown> }) {
	const name = (toolName ?? "").toLowerCase();
	const safeArgs = args && typeof args === "object" ? args : undefined;
	if (name === SHADOW_ADVISOR_TOOL_NAME) {
		return <Compass size={12} className="shrink-0 text-(--omp-accent)" />;
	}
	if (name.includes("agent://") || name.includes("peer") || name.includes("mesh")) {
		return <Network size={12} className="shrink-0 text-(--omp-accent)" />;
	}
	if (/(?:^|[._:-])(act|expect)(?:$|[._:-])/.test(name)) {
		return <Sparkles size={12} className="shrink-0 text-(--omp-accent)" />;
	}
	if (name === "eval" || name.includes("eval")) {
		const code =
			typeof safeArgs?.code === "string"
				? safeArgs.code
				: typeof safeArgs?.script === "string"
					? safeArgs.script
					: "";
		if (/\.(?:act|expect)\s*\(/.test(code)) {
			return <Sparkles size={12} className="shrink-0 text-(--omp-accent)" />;
		}
		return <Code2 size={12} className="shrink-0 text-(--omp-muted)" />;
	}
	if (name.includes("screenshot")) return <Camera size={12} className="shrink-0 text-(--omp-muted)" />;
	if (name.includes("open_url") || name.includes("browser") || name.includes("web")) {
		return <Globe size={12} className="shrink-0 text-(--omp-muted)" />;
	}
	if (name.startsWith("computer_")) return <Monitor size={12} className="shrink-0 text-(--omp-muted)" />;
	if (name.includes("bash") || name.includes("exec") || name.includes("terminal")) {
		return <Terminal size={12} className="shrink-0 text-(--omp-muted)" />;
	}
	if (
		name.includes("delegate") ||
		name.includes("dispatch") ||
		name.includes("wait_work") ||
		name.includes("swarm_fanout") ||
		name.includes("cancel_work")
	) {
		return <GitBranch size={12} className="shrink-0 text-(--omp-muted)" />;
	}
	if (name.includes("routine") || name.includes("check_back")) {
		return <CalendarClock size={12} className="shrink-0 text-(--omp-muted)" />;
	}
	if (name.includes("grep") || name.includes("find") || name.includes("search") || name.includes("recall")) {
		return <Search size={12} className="shrink-0 text-(--omp-muted)" />;
	}
	if (name.includes("read") || name.includes("write") || name.includes("edit")) {
		return <FileText size={12} className="shrink-0 text-(--omp-muted)" />;
	}
	return <Wrench size={12} className="shrink-0 text-(--omp-muted)" />;
}

function summarizeArgs(args: Record<string, unknown> | null | undefined, options?: { fullSummary?: boolean }): string {
	if (!args || typeof args !== "object") return "";
	if (options?.fullSummary && typeof args.summary === "string" && args.summary.trim()) {
		return sanitizeToolText(args.summary).trim().replace(/\s+/g, " ");
	}
	for (const key of [
		"summary",
		"intent",
		"condition",
		"path",
		"command",
		"code",
		"script",
		"query",
		"url",
		"name",
		"to",
		"toBotId",
		"goal",
		"note",
	]) {
		const val = args[key];
		if (typeof val === "string" && val.trim()) {
			const clean = sanitizeToolText(val).trim().replace(/\s+/g, " ");
			return clean.length > 52 ? `${Array.from(clean).slice(0, 49).join("")}…` : clean;
		}
	}
	return Object.keys(args).slice(0, 3).join(", ");
}

export const ToolRunGroup = memo(function ToolRunGroup({
	steps,
	defaultExpanded = false,
	embedded = false,
}: ToolRunGroupProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const [expanded, setExpanded] = useState(defaultExpanded);
	const runningStep = steps.find(step => step.state === "running");
	const liveNow = useNowTick(workspaceActive && Boolean(runningStep));

	if (steps.length === 0) return null;

	const advisorSteps = steps.filter(step => step.toolName === SHADOW_ADVISOR_TOOL_NAME);
	const regularSteps = steps.filter(step => step.toolName !== SHADOW_ADVISOR_TOOL_NAME);
	const advisorOnly = regularSteps.length === 0;
	const hasMixedAdvisor = !advisorOnly && advisorSteps.length > 0;
	const failedCount = regularSteps.filter(step => step.state === "failed").length;
	const doneCount = regularSteps.filter(step => step.state === "succeeded").length;
	const latestAdvisorSummary =
		advisorOnly && advisorSteps.length > 0
			? summarizeArgs(advisorSteps[advisorSteps.length - 1]?.args, { fullSummary: true })
			: "";

	const formatStepName = (step: BotToolStep): string => {
		if (step.toolName !== SHADOW_ADVISOR_TOOL_NAME) return step.toolName;
		const action = typeof step.args?.action === "string" ? step.args.action : "";
		const actionLabel =
			action === "expand"
				? t("bots.advisor.action.expand")
				: action === "critique_refine"
					? t("bots.advisor.action.critique_refine")
					: action === "escalate_loop"
						? t("bots.advisor.action.escalate_loop")
						: "";
		return actionLabel ? `${t("bots.advisor.label")} · ${actionLabel}` : t("bots.advisor.label");
	};

	const formatScopeBadge = (step: BotToolStep): string | null => {
		if (step.toolName !== SHADOW_ADVISOR_TOOL_NAME) return null;
		const scope = typeof step.args?.scopeAssessment === "string" ? step.args.scopeAssessment : "";
		if (scope === "too_narrow") return t("bots.advisor.scope.too_narrow");
		if (scope === "too_broad") return t("bots.advisor.scope.too_broad");
		if (scope === "unverified_assumptions") return t("bots.advisor.scope.unverified_assumptions");
		if (scope === "well_scoped") return t("bots.advisor.scope.well_scoped");
		return null;
	};

	const headline = runningStep
		? `${formatStepName(runningStep)}${summarizeArgs(runningStep.args) ? ` · ${summarizeArgs(runningStep.args)}` : ""}`
		: advisorOnly
			? latestAdvisorSummary
				? t("bots.advisor.headline", { summary: latestAdvisorSummary })
				: t("bots.advisor.headlineSimple")
			: failedCount > 0
				? t("bots.toolsFailed", { count: failedCount })
				: t("bots.toolsCompleted", { count: doneCount });
	const runningElapsed = runningStep ? formatDurationMs(runningStep.startedAt, null, liveNow) : null;

	const stepList =
		embedded || expanded ? (
			<div
				className={cx(
					embedded
						? "divide-y divide-(--omp-border-muted)/70"
						: "mt-1.5 ml-3 divide-y divide-(--omp-border-muted)/60 border-l border-(--omp-border-muted) pl-3",
				)}
			>
				{steps.map(step => {
					const isAdvisor = step.toolName === SHADOW_ADVISOR_TOOL_NAME;
					const duration = formatDurationMs(
						step.startedAt,
						step.endedAt,
						step.state === "running" ? liveNow : undefined,
					);
					const argSummary = summarizeArgs(step.args, { fullSummary: isAdvisor });
					const scopeBadge = formatScopeBadge(step);
					return (
						<div key={step.id} className="py-1.5 first:pt-0.5 last:pb-0.5">
							<div className="flex items-center justify-between gap-2">
								<div className="flex min-w-0 items-center gap-1.5">
									{!isAdvisor &&
										(step.state === "running" ? (
											<WorkingDots />
										) : step.state === "failed" ? (
											<AlertCircle size={12} className="shrink-0 text-(--omp-error)" />
										) : (
											<CheckCircle2 size={12} className="shrink-0 text-(--omp-success)" />
										))}
									<ToolGlyph toolName={step.toolName} args={step.args} />
									<span
										className={cx(
											"shrink-0 text-omp-xxs font-medium text-(--omp-text)",
											isAdvisor ? "font-sans" : "font-mono",
										)}
									>
										{formatStepName(step)}
									</span>
									{scopeBadge && (
										<span className="shrink-0 rounded-full border border-(--omp-border-muted) px-1.5 py-px text-omp-xxs text-(--omp-muted)">
											{scopeBadge}
										</span>
									)}
									{argSummary && (
										<span title={argSummary} className="truncate text-omp-xxs text-(--omp-muted)">
											{argSummary}
										</span>
									)}
								</div>
								<div className="flex shrink-0 items-center gap-1.5">
									{step.outputPreview && <CopyButton text={sanitizeToolText(step.outputPreview)} />}
									{!isAdvisor && duration && (
										<span className="shrink-0 font-mono tabular-nums text-omp-xxs text-(--omp-dim)">
											{duration}
										</span>
									)}
								</div>
							</div>
							{step.outputPreview &&
								(isAdvisor ? (
									<div
										className={cx(
											"mt-1 whitespace-pre-wrap break-words rounded-lg border border-(--omp-border-muted)/70 bg-(--omp-surface-subtle,var(--omp-code-bg)) px-2.5 py-1.5 font-sans text-omp-xs leading-relaxed text-(--omp-text-secondary)",
											PREVIEW_SCROLL_SM,
										)}
									>
										{sanitizeToolText(step.outputPreview)}
									</div>
								) : (
									<pre
										className={cx(
											"mt-1 whitespace-pre-wrap rounded-lg border border-(--omp-border-muted)/70 bg-(--omp-code-bg) px-2 py-1 font-mono text-omp-xxs text-(--omp-text-secondary)",
											PREVIEW_SCROLL_SM,
										)}
									>
										<OutputText text={step.outputPreview} />
									</pre>
								))}
						</div>
					);
				})}
				{!embedded && (
					<div className="pt-1">
						<CollapseButton label={t("tools.collapseOutput")} onClick={() => setExpanded(false)} />
					</div>
				)}
			</div>
		) : null;

	if (embedded) {
		return <div className="text-omp-xs">{stepList}</div>;
	}

	return (
		<div className="my-0.5 text-omp-xs">
			<button
				type="button"
				aria-expanded={expanded}
				title={headline}
				onClick={() => setExpanded(prev => !prev)}
				className={cx(
					"inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-left transition-colors duration-150",
					runningStep
						? "border-(--omp-accent)/30 bg-(--omp-accent-dim)/60 text-(--omp-text)"
						: failedCount > 0
							? "border-(--omp-error)/30 bg-(--omp-error-dim)/60 text-(--omp-text-secondary) hover:text-(--omp-text)"
							: "border-(--omp-border-muted) bg-transparent text-(--omp-muted) hover:border-(--omp-border) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)",
				)}
			>
				{runningStep ? (
					<WorkingDots />
				) : failedCount > 0 ? (
					<AlertCircle size={12} className="shrink-0 text-(--omp-error)" />
				) : advisorOnly ? (
					<Compass size={12} className="shrink-0 text-(--omp-accent)" />
				) : (
					<CheckCircle2 size={12} className="shrink-0 text-(--omp-success)" />
				)}
				{!runningStep && !advisorOnly && (
					<ToolGlyph
						toolName={regularSteps[regularSteps.length - 1]?.toolName ?? ""}
						args={regularSteps[regularSteps.length - 1]?.args}
					/>
				)}
				<span className="min-w-0 truncate font-medium">{headline}</span>
				{hasMixedAdvisor && !runningStep && (
					<span className="inline-flex shrink-0 items-center gap-1 text-omp-xxs text-(--omp-accent)">
						<Compass size={11} className="shrink-0" />
						{t("bots.advisor.label")}
					</span>
				)}
				{runningElapsed ? (
					<span className="shrink-0 font-mono tabular-nums text-omp-xxs text-(--omp-accent)">
						{runningElapsed}
					</span>
				) : advisorOnly ? (
					advisorSteps.length > 1 ? (
						<span className="shrink-0 tabular-nums text-omp-xxs text-(--omp-dim)">×{advisorSteps.length}</span>
					) : null
				) : (
					<span className="shrink-0 tabular-nums text-omp-xxs text-(--omp-dim)">
						{t("bots.toolStepsCount", { count: regularSteps.length })}
					</span>
				)}
				<ChevronRight
					size={12}
					className={cx("omp-disclosure-chevron shrink-0 text-(--omp-dim)", expanded && "rotate-90")}
				/>
			</button>
			<Collapse open={expanded}>{stepList}</Collapse>
		</div>
	);
});
