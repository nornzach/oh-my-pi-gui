import {
	AlertCircle,
	AlertTriangle,
	Check,
	ChevronRight,
	Circle,
	Flame,
	Info,
	Lightbulb,
	Sparkles,
	X,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { DiffView } from "../../lib/diff";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { looksLikeFilePath } from "../../lib/link-targets";
import {
	type CalloutName,
	DIRECTIVES,
	type DirectiveBlockSegment,
	parseStatTiles,
	parseStepItems,
	parseTreeNodes,
	type StepStatus,
	splitDiffFenceSections,
	type TreeNode,
} from "../../lib/markdown-directives";
import { PREVIEW_SCROLL_CODE } from "../../lib/preview";
import { PathCode } from "../common/Links";

export type RenderNestedMarkdown = (content: string, depth: number) => ReactNode;

const CALLOUT_STYLES: Readonly<
	Record<
		CalloutName,
		{
			readonly border: string;
			readonly bg: string;
			readonly title: string;
			readonly icon: typeof Info;
			readonly labelKey: string;
		}
	>
> = {
	note: {
		border: "border-l-[var(--omp-accent)]",
		bg: "bg-[color-mix(in_srgb,var(--omp-accent)_7%,transparent)]",
		title: "text-[var(--omp-accent)]",
		icon: Info,
		labelKey: "markdown.directive.note",
	},
	tip: {
		border: "border-l-[var(--omp-success)]",
		bg: "bg-[color-mix(in_srgb,var(--omp-success)_7%,transparent)]",
		title: "text-[var(--omp-success)]",
		icon: Lightbulb,
		labelKey: "markdown.directive.tip",
	},
	important: {
		border: "border-l-[var(--omp-syntax-function)]",
		bg: "bg-[color-mix(in_srgb,var(--omp-syntax-function)_7%,transparent)]",
		title: "text-[var(--omp-syntax-function)]",
		icon: AlertCircle,
		labelKey: "markdown.directive.important",
	},
	warning: {
		border: "border-l-[var(--omp-warning)]",
		bg: "bg-[color-mix(in_srgb,var(--omp-warning)_8%,transparent)]",
		title: "text-[var(--omp-warning)]",
		icon: AlertTriangle,
		labelKey: "markdown.directive.warning",
	},
	caution: {
		border: "border-l-[var(--omp-error)]",
		bg: "bg-[color-mix(in_srgb,var(--omp-error)_8%,transparent)]",
		title: "text-[var(--omp-error)]",
		icon: Flame,
		labelKey: "markdown.directive.caution",
	},
	insight: {
		border: "border-l-[var(--omp-syntax-type)]",
		bg: "bg-[color-mix(in_srgb,var(--omp-syntax-type)_7%,transparent)]",
		title: "text-[var(--omp-syntax-type)]",
		icon: Sparkles,
		labelKey: "markdown.directive.insight",
	},
};

function CalloutBlock({
	name,
	title,
	body,
	depth,
	renderMarkdown,
}: {
	name: CalloutName;
	title: string;
	body: string;
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	const t = useT();
	const style = CALLOUT_STYLES[name];
	const Icon = style.icon;
	const heading = title || t(style.labelKey);

	return (
		<div
			data-omp-directive={name}
			className={cx(
				"my-2.5 rounded-r-lg border border-[var(--omp-border-muted)] border-l-[3px] px-3 py-2",
				style.border,
				style.bg,
			)}
		>
			<div className={cx("mb-1 flex items-center gap-1.5 text-omp-sm font-semibold", style.title)}>
				<Icon size={13} className="shrink-0" aria-hidden />
				<span className="min-w-0 break-words">{heading}</span>
			</div>
			{body.trim().length > 0 && (
				<div className="text-[var(--omp-text)] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
					{renderMarkdown(body, depth + 1)}
				</div>
			)}
		</div>
	);
}

function DetailsBlock({
	title,
	body,
	depth,
	renderMarkdown,
}: {
	title: string;
	body: string;
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const heading = title || t("markdown.directive.details");

	return (
		<div
			data-omp-directive="details"
			className="my-2.5 overflow-hidden rounded-lg border border-[var(--omp-border-muted)]"
		>
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(v => !v)}
				className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-omp-sm font-medium text-[var(--omp-text)] transition-colors hover:bg-[var(--omp-selected-bg)]"
			>
				<ChevronRight
					size={13}
					aria-hidden
					className={cx("shrink-0 text-[var(--omp-dim)] transition-transform duration-150", open && "rotate-90")}
				/>
				<span className="min-w-0 truncate">{heading}</span>
			</button>
			{open && body.trim().length > 0 && (
				<div className="border-t border-[var(--omp-border-muted)] px-3 py-2 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
					{renderMarkdown(body, depth + 1)}
				</div>
			)}
		</div>
	);
}

function TabsBlock({
	members,
	depth,
	renderMarkdown,
}: {
	members: readonly DirectiveBlockSegment[];
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	const t = useT();
	const [activeIndex, setActiveIndex] = useState(0);
	const safeIndex = activeIndex < members.length ? activeIndex : 0;
	const activeTab = members[safeIndex];

	if (members.length === 0) return null;

	return (
		<div
			data-omp-directive="tabs"
			className="my-2.5 overflow-hidden rounded-lg border border-[var(--omp-border-muted)]"
		>
			<div
				role="tablist"
				className="flex flex-wrap items-center gap-0.5 border-b border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)] px-2 pt-1.5"
			>
				{members.map((tab, index) => {
					const selected = index === safeIndex;
					const label = tab.title || t("markdown.directive.tabLabel", { index: index + 1 });
					return (
						<button
							key={`${index}-${label}`}
							type="button"
							role="tab"
							aria-selected={selected}
							onClick={() => setActiveIndex(index)}
							className={cx(
								"relative -mb-px rounded-t-md border-b-2 px-2.5 py-1 text-omp-xs font-medium transition-colors",
								selected
									? "border-[var(--omp-accent)] bg-[var(--omp-selected-bg)] text-[var(--omp-text)]"
									: "border-transparent text-[var(--omp-dim)] hover:text-[var(--omp-text)]",
							)}
						>
							{label}
						</button>
					);
				})}
			</div>
			{activeTab && (
				<div role="tabpanel" className="px-3 py-2 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
					{renderMarkdown(activeTab.body, depth + 1)}
				</div>
			)}
		</div>
	);
}

function ColumnsBlock({
	members,
	depth,
	renderMarkdown,
}: {
	members: readonly DirectiveBlockSegment[];
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	if (members.length === 0) return null;
	const cols = Math.min(Math.max(members.length, 1), 4);
	const gridCols =
		cols === 1
			? "grid-cols-1"
			: cols === 2
				? "grid-cols-1 md:grid-cols-2"
				: cols === 3
					? "grid-cols-1 md:grid-cols-3"
					: "grid-cols-1 md:grid-cols-2 lg:grid-cols-4";

	return (
		<div data-omp-directive="columns" className={cx("my-2.5 grid gap-3", gridCols)}>
			{members.map((column, index) => (
				<div
					key={`${index}-${column.title}`}
					className="min-w-0 rounded-lg border border-[var(--omp-border-muted)] px-3 py-2"
				>
					{column.title && (
						<div className="mb-1.5 border-b border-[var(--omp-border-muted)] pb-1 text-omp-sm font-semibold text-[var(--omp-md-heading)]">
							{column.title}
						</div>
					)}
					<div className="[&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
						{renderMarkdown(column.body, depth + 1)}
					</div>
				</div>
			))}
		</div>
	);
}

function CardsBlock({
	members,
	depth,
	renderMarkdown,
}: {
	members: readonly DirectiveBlockSegment[];
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	if (members.length === 0) return null;
	return (
		<div data-omp-directive="cards" className="my-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
			{members.map((card, index) => (
				<div
					key={`${index}-${card.title}`}
					className="min-w-0 rounded-lg border border-[var(--omp-border)] px-3 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
				>
					{card.title && (
						<div className="mb-1 text-omp-sm font-semibold text-[var(--omp-md-heading)]">{card.title}</div>
					)}
					<div className="text-omp-sm text-[var(--omp-text-secondary)] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
						{renderMarkdown(card.body, depth + 1)}
					</div>
				</div>
			))}
		</div>
	);
}

const STEP_BADGE_CLASS: Readonly<Record<StepStatus, string>> = {
	done: "border-[color-mix(in_srgb,var(--omp-success)_45%,transparent)] bg-[var(--omp-success-dim)] text-[var(--omp-success)]",
	failed:
		"border-[color-mix(in_srgb,var(--omp-error)_45%,transparent)] bg-[var(--omp-error-dim)] text-[var(--omp-error)]",
	pending: "border-[var(--omp-border-strong)] text-[var(--omp-dim)]",
};

function StepIcon({ status }: { status: StepStatus }) {
	if (status === "done") return <Check size={11} strokeWidth={2.5} aria-hidden />;
	if (status === "failed") return <X size={11} strokeWidth={2.5} aria-hidden />;
	return <Circle size={8} aria-hidden />;
}

function StepsBlock({
	title,
	body,
	depth,
	renderMarkdown,
}: {
	title: string;
	body: string;
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	const items = useMemo(() => parseStepItems(body), [body]);
	if (items.length === 0) {
		return <div className="my-2">{renderMarkdown(body, depth + 1)}</div>;
	}

	return (
		<div data-omp-directive="steps" className="my-2.5 rounded-lg border border-[var(--omp-border-muted)] px-3 py-2.5">
			{title && <div className="mb-2 text-omp-sm font-semibold text-[var(--omp-md-heading)]">{title}</div>}
			<ol className="m-0 list-none space-y-2 p-0">
				{items.map((item, index) => {
					const isLast = index === items.length - 1;
					return (
						<li key={`${index}-${item.status}`} className="relative flex items-start gap-2.5">
							<div className="relative flex flex-col items-center self-stretch">
								<span
									className={cx(
										"mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-omp-xs font-semibold",
										STEP_BADGE_CLASS[item.status],
									)}
									title={`${index + 1}`}
								>
									<StepIcon status={item.status} />
								</span>
								{!isLast && <span className="mt-1 w-px flex-1 bg-[var(--omp-border-muted)]" aria-hidden />}
							</div>
							<div className="min-w-0 flex-1 pt-0.5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
								{renderMarkdown(item.content, depth + 1)}
							</div>
						</li>
					);
				})}
			</ol>
		</div>
	);
}

function InlineMd({
	text,
	depth,
	renderMarkdown,
}: {
	text: string;
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	return <span className="[&>p]:m-0 [&>p]:inline">{renderMarkdown(text, depth + 1)}</span>;
}

function StatsBlock({
	title,
	body,
	depth,
	renderMarkdown,
}: {
	title: string;
	body: string;
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	const tiles = useMemo(() => parseStatTiles(body), [body]);
	if (tiles.length === 0) return <div className="my-2">{renderMarkdown(body, depth + 1)}</div>;

	return (
		<div data-omp-directive="stats" className="my-2.5">
			{title && <div className="mb-1.5 text-omp-sm font-semibold text-[var(--omp-md-heading)]">{title}</div>}
			<div className="flex flex-wrap gap-2">
				{tiles.map((tile, index) => (
					<div
						key={`${index}-${tile.value}-${tile.label}`}
						className="flex min-w-[110px] flex-col rounded-lg border border-[var(--omp-border-muted)] px-3 py-2"
					>
						<div className="flex flex-wrap items-baseline gap-1.5 font-mono text-omp-md leading-tight">
							{tile.before !== undefined && tile.after !== undefined ? (
								<>
									<span className="text-omp-xs text-[var(--omp-dim)]">
										<InlineMd text={tile.before} depth={depth} renderMarkdown={renderMarkdown} />
									</span>
									<span className="text-omp-xs text-[var(--omp-dim)]" aria-hidden>
										→
									</span>
									<span className="font-semibold text-[var(--omp-text)]">
										<InlineMd text={tile.after} depth={depth} renderMarkdown={renderMarkdown} />
									</span>
									{tile.deltaPct !== undefined && (
										<span
											className={cx(
												"rounded px-1 py-0.5 text-omp-2xs font-medium",
												tile.deltaPct > 0
													? "bg-[var(--omp-success-dim)] text-[var(--omp-success)]"
													: "bg-[var(--omp-info-dim)] text-[var(--omp-info)]",
											)}
										>
											{tile.deltaPct > 0 ? `+${tile.deltaPct}%` : `−${Math.abs(tile.deltaPct)}%`}
										</span>
									)}
								</>
							) : (
								<span className="font-semibold text-[var(--omp-text)]">
									<InlineMd text={tile.value} depth={depth} renderMarkdown={renderMarkdown} />
								</span>
							)}
						</div>
						{tile.label && (
							<div className="mt-0.5 text-omp-xs text-[var(--omp-dim)]">
								<InlineMd text={tile.label} depth={depth} renderMarkdown={renderMarkdown} />
							</div>
						)}
					</div>
				))}
			</div>
		</div>
	);
}

function TreeBranchRows({
	nodes,
	depth,
	renderMarkdown,
	prefix = "",
}: {
	nodes: readonly TreeNode[];
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
	prefix?: string;
}) {
	return (
		<>
			{nodes.map((node, index) => {
				const isLast = index === nodes.length - 1;
				const branch = isLast ? "└── " : "├── ";
				const childPrefix = prefix + (isLast ? "    " : "│   ");
				return (
					<div key={`${prefix}-${index}-${node.label}`}>
						<div className="whitespace-pre font-mono text-omp-xs leading-[1.55]">
							<span className="select-none text-[var(--omp-dim)]">
								{prefix}
								{branch}
							</span>
							<span
								className={
									node.isDirectory ? "font-semibold text-[var(--omp-accent)]" : "text-[var(--omp-text)]"
								}
							>
								<InlineMd text={node.label} depth={depth} renderMarkdown={renderMarkdown} />
							</span>
						</div>
						{node.children.length > 0 && (
							<TreeBranchRows
								nodes={node.children}
								depth={depth}
								renderMarkdown={renderMarkdown}
								prefix={childPrefix}
							/>
						)}
					</div>
				);
			})}
		</>
	);
}

function TreeBlock({
	title,
	body,
	depth,
	renderMarkdown,
}: {
	title: string;
	body: string;
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	const nodes = useMemo(() => parseTreeNodes(body), [body]);
	if (nodes.length === 0) return <div className="my-2">{renderMarkdown(body, depth + 1)}</div>;

	return (
		<div
			data-omp-directive="tree"
			className="my-2.5 overflow-x-auto rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)] px-3 py-2"
		>
			{title && <div className="mb-1.5 text-omp-xs font-semibold text-[var(--omp-md-heading)]">{title}</div>}
			<TreeBranchRows nodes={nodes} depth={depth} renderMarkdown={renderMarkdown} />
		</div>
	);
}

/** Render a parsed omp directive block (`:::note`, `:::details`, `::::tabs`, `:::steps`, `:::stats`, `:::tree`, etc.). */
export function DirectiveBlock({
	segment,
	depth,
	renderMarkdown,
}: {
	segment: DirectiveBlockSegment;
	depth: number;
	renderMarkdown: RenderNestedMarkdown;
}) {
	const spec = DIRECTIVES[segment.name];
	switch (spec.kind) {
		case "callout":
			return (
				<CalloutBlock
					name={segment.name as CalloutName}
					title={segment.title}
					body={segment.body}
					depth={depth}
					renderMarkdown={renderMarkdown}
				/>
			);
		case "fold":
			return (
				<DetailsBlock title={segment.title} body={segment.body} depth={depth} renderMarkdown={renderMarkdown} />
			);
		case "tabs":
			return segment.members && segment.members.length > 0 ? (
				<TabsBlock members={segment.members} depth={depth} renderMarkdown={renderMarkdown} />
			) : (
				renderMarkdown(segment.body, depth + 1)
			);
		case "columns":
			return segment.members && segment.members.length > 0 ? (
				<ColumnsBlock members={segment.members} depth={depth} renderMarkdown={renderMarkdown} />
			) : (
				renderMarkdown(segment.body, depth + 1)
			);
		case "cards":
			return segment.members && segment.members.length > 0 ? (
				<CardsBlock members={segment.members} depth={depth} renderMarkdown={renderMarkdown} />
			) : (
				renderMarkdown(segment.body, depth + 1)
			);
		case "steps":
			return <StepsBlock title={segment.title} body={segment.body} depth={depth} renderMarkdown={renderMarkdown} />;
		case "stats":
			return <StatsBlock title={segment.title} body={segment.body} depth={depth} renderMarkdown={renderMarkdown} />;
		case "tree":
			return <TreeBlock title={segment.title} body={segment.body} depth={depth} renderMarkdown={renderMarkdown} />;
		default:
			return (
				<div className="my-2 rounded-lg border border-[var(--omp-border-muted)] px-3 py-2">
					{segment.title && (
						<div className="mb-1 text-omp-sm font-semibold text-[var(--omp-md-heading)]">{segment.title}</div>
					)}
					{renderMarkdown(segment.body, depth + 1)}
				</div>
			);
	}
}

const DIFF_PATH_CLASS = "font-mono text-omp-xs text-[var(--omp-text-secondary)] truncate";
const DIFF_LINK_CLASS =
	"font-mono text-omp-xs text-[var(--omp-md-link)] underline decoration-dotted decoration-[var(--omp-md-link-url)] underline-offset-2 hover:decoration-solid truncate";

function resolveRelativePath(filePath: string, sourcePath: string | undefined): string {
	if (!sourcePath || /^(?:[\\/]|~[\\/]|[A-Za-z]:|(?:local|artifact):\/\/)/i.test(filePath)) return filePath;
	const normalized = sourcePath.replace(/\\/g, "/");
	return normalized.slice(0, normalized.lastIndexOf("/") + 1) + filePath;
}

/** Framed diff fence (` ```diff ` / ` ```diff src/foo.ts ` / multi-file patch) rendered through `DiffView`. */
export function DiffFenceBlock({ code, meta, sourcePath }: { code: string; meta?: string; sourcePath?: string }) {
	const sections = useMemo(() => splitDiffFenceSections(code, meta), [code, meta]);

	return (
		<div className="my-2 space-y-2" data-omp-diff-fence="true">
			{sections.map((section, index) => {
				const resolvedPath = section.path ? resolveRelativePath(section.path, sourcePath) : undefined;
				return (
					<div
						key={`${index}-${section.path ?? "diff"}`}
						className="overflow-hidden rounded-lg border border-[var(--omp-md-code-block-border)] bg-[var(--omp-code-bg)]"
					>
						<div className="flex items-center justify-between gap-2 border-b border-[var(--omp-border-muted)] px-2.5 py-1">
							<div className="min-w-0 flex-1 truncate">
								{section.path ? (
									looksLikeFilePath(section.path) ? (
										<PathCode
											text={resolvedPath ?? section.path}
											plainClassName={DIFF_PATH_CLASS}
											linkClassName={DIFF_LINK_CLASS}
										>
											{section.path}
										</PathCode>
									) : (
										<span className={DIFF_PATH_CLASS}>{section.path}</span>
									)
								) : (
									<span className="font-mono text-omp-2xs uppercase tracking-wide text-[var(--omp-dim)]">
										diff
									</span>
								)}
							</div>
							{section.path && (
								<span className="shrink-0 font-mono text-omp-2xs uppercase tracking-wide text-[var(--omp-dim)]">
									diff
								</span>
							)}
						</div>
						<div className="py-1.5">
							<DiffView diff={section.diff} filePath={section.path} className={PREVIEW_SCROLL_CODE} />
						</div>
					</div>
				);
			})}
		</div>
	);
}

/** Styled inline tag pill such as `[INFERENCE]`. */
export function InlineTagPill({ tag }: { tag: string }) {
	const t = useT();
	const label = tag === "inference" ? t("markdown.inlineTag.inference") : tag.toUpperCase();
	return (
		<span
			data-omp-inline-tag={tag}
			className="mx-0.5 inline-flex items-center rounded border border-[color-mix(in_srgb,var(--omp-warning)_40%,transparent)] bg-[var(--omp-warning-dim)] px-1.5 py-[0.04em] align-middle font-mono text-[0.72em] font-semibold uppercase tracking-wide text-[var(--omp-warning)]"
		>
			{label}
		</span>
	);
}
