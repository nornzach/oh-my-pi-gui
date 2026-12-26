import {
	BookOpen,
	Bot,
	Brain,
	Check,
	Code2,
	GitBranch,
	GitCommitHorizontal,
	GitPullRequest,
	History,
	Image as ImageIcon,
	ImageOff,
	ScrollText,
	SquareTerminal,
} from "lucide-react";
import {
	type ComponentPropsWithoutRef,
	createContext,
	isValidElement,
	memo,
	type ReactNode,
	useContext,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import ReactMarkdown, { type Components, defaultUrlTransform, type Options } from "react-markdown";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import "katex/dist/katex.min.css";
import { CodeBlock as SharedCodeBlock } from "../components/chat/CodeBlock";
import { DiffFenceBlock, DirectiveBlock, InlineTagPill } from "../components/chat/MarkdownDirectives";
import { MermaidBlock } from "../components/chat/MermaidBlock";
import { WireRefChip } from "../components/chat/WireRefChip";
import { ZoomableImage } from "../components/common/ImageViewer";
import { showLinkMenu } from "../components/common/LinkMenu";
import { FileLink, PathCode, WebLink } from "../components/common/Links";
import { useAgentPagesStore } from "../stores/agent-pages";
import { usePrCenterStore } from "../stores/pr-center";
import { useRuntimeTabId } from "../stores/session-runtime-context";
import { useSubagentsStore } from "../stores/subagents";
import { useUiStore } from "../stores/ui";
import { saveGuiPreference } from "./display-preferences";
import { previewFile } from "./file-actions";
import { copyText, svgMarkupToDataUrl } from "./format";
import { useT } from "./i18n";
import { type FileTarget, isWebUrl, looksLikeFilePath, parseFileTarget } from "./link-targets";
import { parseDirectiveSegments, rehypeInlineTags, remarkCodeMeta } from "./markdown-directives";
import { useResolvedPath } from "./path-resolver";
import { PREVIEW_HEIGHT_LG, PREVIEW_SCROLL_CODE } from "./preview";
import { rehypeDrivePaths } from "./rehype-drive-paths";
import { remarkAutolinkBoundary } from "./remark-autolink-boundary";
import { remarkDollarGuard } from "./remark-dollar-guard";
import { remarkFilePaths } from "./remark-file-paths";
import { remarkLatexMath } from "./remark-latex-math";
import { openSessionReference, parseSessionLinkUrl, type SessionLinkTarget } from "./session-reference";
import { rehypeWireRefs, remarkWireRefs } from "./wire-refs";

interface MarkdownRendererProps {
	content: string;
	/** Local markdown files resolve relative image and link targets beside the file. */
	sourcePath?: string;
	/**
	 * Parse single-dollar inline math. User-authored prompts disable this so SQL
	 * JSONPath expressions such as `$.field ... $.other` remain literal text.
	 * Display math (`$$...$$`) is still supported in that mode.
	 */
	singleDollarTextMath?: boolean;
	/**
	 * Force the codeLineNumbers pref on/off. When undefined, code blocks follow
	 * the GUI pref (hydrated from prefs IPC, flips live on Settings changes).
	 * SSR/tests pass this — the pref store's server snapshot is always off.
	 */
	codeLineNumbers?: boolean;
	/**
	 * Content is the still-growing tail of a streaming reply: code renders in
	 * its final chrome but skips syntax highlighting, which would otherwise
	 * re-tokenize the whole fence on every frame.
	 */
	streaming?: boolean;
	/**
	 * Disable probing or opening local host filesystem paths, local images/videos,
	 * and local-only workspace navigation (used when rendering remote Bot messages).
	 */
	disableLocalPaths?: boolean;
}

// Hoisted to module scope: stable plugin arrays and component maps keep
// ReactMarkdown from treating the pipeline as changed on every render.
// remark-math must precede rehype-katex: it parses $...$/$$...$$ into math
// nodes that rehype-katex (rehype chain below) then renders. The dollar guard
// registers AFTER remark-math because micromark prepends each extension's
// constructs — later registration means it is tried BEFORE mathText, letting
// it keep prices like `$15 … $25` literal instead of letting them eat the
// markup between them. The autolink boundary follows remark-gfm: its mdast
// transform trims the links GFM's own transform adds.
// CJK-aware emphasis accepts labels like `**数量：**16` at the parser level.
const REMARK_PLUGINS_NO_MATH: Options["remarkPlugins"] = [
	remarkCjkFriendly,
	remarkGfm,
	remarkAutolinkBoundary,
	remarkFilePaths,
	remarkCodeMeta,
];
const REMARK_PLUGINS: Options["remarkPlugins"] = [
	remarkCjkFriendly,
	remarkGfm,
	remarkAutolinkBoundary,
	remarkFilePaths,
	remarkCodeMeta,
	remarkMath,
	remarkDollarGuard,
	remarkWireRefs,
	remarkLatexMath,
];
const REMARK_PLUGINS_LITERAL_SINGLE_DOLLAR: Options["remarkPlugins"] = [
	remarkCjkFriendly,
	remarkGfm,
	remarkAutolinkBoundary,
	remarkFilePaths,
	remarkCodeMeta,
	[remarkMath, { singleDollarTextMath: false }],
	[remarkDollarGuard, { singleDollarTextMath: false }],
	remarkWireRefs,
	remarkLatexMath,
];

type SanitizeSchema = NonNullable<Parameters<typeof rehypeSanitize>[0]>;

// Model output is untrusted: allow only a formatting-oriented HTML subset.
// No script/iframe/object/embed/form/input, no on* handlers, no style — every
// attribute not listed here is dropped. hast-util-sanitize shallow-merges over
// the GitHub default schema, so every field that must differ from the default
// is set explicitly.
const SANITIZE_SCHEMA: SanitizeSchema = {
	tagNames: [
		// Raw-HTML subset (also covers inline markdown output).
		"a",
		"abbr",
		"b",
		"blockquote",
		"br",
		"code",
		"del",
		"details",
		"em",
		"hr",
		"i",
		"ins",
		"kbd",
		"li",
		"mark",
		"ol",
		"p",
		"pre",
		"s",
		"small",
		"span",
		"strong",
		"sub",
		"summary",
		"sup",
		"u",
		"ul",
		// Markdown/GFM block structure that must survive sanitation.
		"h1",
		"h2",
		"h3",
		"h4",
		"h5",
		"h6",
		"img",
		"video",
		// GFM task-list checkboxes. rehype-raw runs BEFORE sanitize, so a raw
		// `<input>` in model output also survives — the attribute value pin below
		// is what keeps `type="password"/"file"/"text"` from becoming interactive.
		"input",
		"table",
		"thead",
		"tbody",
		"tr",
		"th",
		"td",
	],
	attributes: {
		a: ["href"],
		abbr: ["title"],
		// `language-*` on code carries the fence's language tag for the Pre swap.
		// Value-checked: raw HTML must not smuggle arbitrary classes (compiled
		// Tailwind utilities like `fixed inset-0` would let model text overlay
		// the whole app). Spans get no className at all — nothing consumes one.
		code: [
			["className", /^language-[a-zA-Z0-9_-]+$/],
			["dataOmpCodeMeta", /^[^<>'"\r\n]{1,300}$/],
		],
		img: ["src", "alt", "title"],
		video: ["src", "title", ["autoPlay", true]],
		// Value-pinned: only type="checkbox" survives; any other type value is
		// dropped with the attribute. checked/disabled carry the GFM state.
		input: [["type", "checkbox"], "checked", "disabled"],
		// Value-pinned: GFM's task-list marker, so a checkbox item drops its bullet.
		li: [["className", "task-list-item"]],
		ol: ["start"],
		td: ["align"],
		th: ["align"],
	},
	protocols: {
		href: ["http", "https", "mailto", "file", "local", "artifact", "session", "omp"],
		// data: keeps inline base64 images; file: is resolved to a workspace /
		// absolute read by the MarkdownImage component (protocol stripped).
		src: ["http", "https", "data", "file"],
	},
	// Unknown tags are replaced by their children; these hold code/resources,
	// not prose, so drop their contents too.
	strip: ["script", "style", "iframe", "object", "embed", "title", "textarea"],
};

// Order matters: rehype-raw parses embedded HTML into the tree, drive paths
// become file URLs so sanitize keeps them, rehype-sanitize then filters the
// whole tree against the strict schema, and katex runs last so
// its generated MathML is not sanitized away. Fenced code is NOT highlighted in
// this pipeline: the `pre` component swaps every fence for the shared CodeBlock
// (same lazy hljs path as the tool cards), which also owns the language badge,
// copy button, and line-number gutter — one code chrome across the whole GUI.
// Code `language-*` classes survive sanitize for that detection.
// Pre-allocated plugin pipelines selected per segment:
// - When content has no `<[a-zA-Z!/]`, skip `rehypeRaw` (parse5) + `rehypeSanitize`
//   (without `rehypeRaw`, react-markdown drops raw HTML nodes and enforces `URL_TRANSFORM`).
// - When content has no `$` or `\`, skip `remarkMath` + `rehypeKatex` + `rehypeWireRefs`.
const RAW_HTML_RE = /<[a-zA-Z!/]/;
const MATH_HINT_RE = /[$\\]/;

const REHYPE_PLUGINS_PLAIN: Options["rehypePlugins"] = [rehypeDrivePaths, rehypeInlineTags];
const REHYPE_PLUGINS_MATH: Options["rehypePlugins"] = [rehypeDrivePaths, rehypeKatex, rehypeWireRefs, rehypeInlineTags];
const REHYPE_PLUGINS_RAW: Options["rehypePlugins"] = [
	rehypeRaw,
	rehypeDrivePaths,
	[rehypeSanitize, SANITIZE_SCHEMA],
	rehypeInlineTags,
];
const REHYPE_PLUGINS_RAW_MATH: Options["rehypePlugins"] = [
	rehypeRaw,
	rehypeDrivePaths,
	[rehypeSanitize, SANITIZE_SCHEMA],
	rehypeKatex,
	rehypeWireRefs,
	rehypeInlineTags,
];

// react-markdown's defaultUrlTransform blanks data:/file: URLs even when the
// sanitize schema allows them. Images need both (inline base64, local files
// resolved via IPC), so let image-bearing protocols through for <img src> and
// defer to the default everywhere else.
const URL_TRANSFORM: NonNullable<Options["urlTransform"]> = (url, key, node) => {
	if (key === "src" && node?.tagName === "img" && /^(data|blob|file):/i.test(url)) return url;
	if (key === "src" && node?.tagName === "video" && /^file:/i.test(url)) return url;
	if (key === "href" && node?.tagName === "a" && /^(?:file:|(?:local|artifact|session|omp):\/\/)/i.test(url))
		return url;
	return defaultUrlTransform(url);
};

function filePathFromHref(href: string): string | null {
	if (/^(?:local|artifact):\/\//i.test(href)) return href.replace(/#L\d+(?:-L?\d+)?$/, "");
	if (/^(?:https?:|mailto:|#|\/\/)/i.test(href)) return null;
	if (/^file:\/\//i.test(href)) {
		const classified = classifyImageSrc(href);
		return classified.kind === "local" ? classified.path : null;
	}
	// Other schemes belong to their own handlers; a Windows drive prefix is
	// a path, not a URL scheme.
	if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[a-z]:[\\/]/i.test(href)) return null;
	const raw = href.replace(/[?#].*$/, "");
	if (!raw) return null;
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

/** A file link's path and position; `#L12` anchors name the line as GitHub writes it. */
function fileTargetFromHref(href: string): FileTarget | null {
	const path = filePathFromHref(href);
	if (!path) return null;
	const target = parseFileTarget(path);
	const anchorLine = href.match(/#L(\d+)/)?.[1];
	return anchorLine && !target.line ? { ...target, line: Number(anchorLine) } : target;
}

const LINK_CLASS =
	"text-[var(--omp-md-link)] underline decoration-[var(--omp-md-link-url)] hover:decoration-[var(--omp-md-link)]";

/** Set inside a link so its inline code does not become a second, nested link. */
const InsideLink = createContext(false);
const MarkdownSourcePath = createContext<string | undefined>(undefined);

function useMarkdownFilePath(path: string): string {
	const source = useContext(MarkdownSourcePath);
	if (!source || /^(?:[\\/]|~[\\/]|[A-Za-z]:|(?:local|artifact):\/\/)/i.test(path)) return path;
	const normalized = source.replace(/\\/g, "/");
	return normalized.slice(0, normalized.lastIndexOf("/") + 1) + path;
}

function MarkdownFileLink({ target, children }: { target: FileTarget; children: ReactNode }) {
	const tabId = useRuntimeTabId();
	const path = useMarkdownFilePath(target.path);
	const resolved = useResolvedPath(path, tabId);
	return (
		<FileLink target={{ ...target, path }} resolved={resolved} className={LINK_CLASS}>
			{children}
		</FileLink>
	);
}

function SessionMarkdownLink({
	href,
	target,
	children,
}: {
	href: string;
	target: SessionLinkTarget;
	children: ReactNode;
}) {
	const t = useT();
	return (
		<a
			href={href}
			data-session-link={target.sessionId}
			title={`${href}\n${t("sessionRef.openHint")}`}
			onClick={event => {
				event.preventDefault();
				event.stopPropagation();
				const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
				if (selection && !selection.isCollapsed && selection.toString().length > 0) return;
				void openSessionReference(target);
			}}
			onContextMenu={event => showLinkMenu(event, { kind: "session", url: href, ...target })}
			className={LINK_CLASS}
		>
			{children}
		</a>
	);
}

function ExternalLink({ href, children }: ComponentPropsWithoutRef<"a">) {
	const disableLocalPaths = useContext(DisableLocalPaths);
	if (!href || href.startsWith("#")) {
		return (
			<InsideLink.Provider value={true}>
				<a href={href} className={LINK_CLASS}>
					{children}
				</a>
			</InsideLink.Provider>
		);
	}
	const sessionTarget = parseSessionLinkUrl(href);
	if (sessionTarget) {
		if (disableLocalPaths) {
			return <code className={INLINE_CODE_CLASS}>{children}</code>;
		}
		return (
			<InsideLink.Provider value={true}>
				<SessionMarkdownLink href={href} target={sessionTarget}>
					{children}
				</SessionMarkdownLink>
			</InsideLink.Provider>
		);
	}
	const fileTarget = fileTargetFromHref(href);
	if (fileTarget && disableLocalPaths) {
		return <code className={INLINE_CODE_CLASS}>{children}</code>;
	}
	return (
		<InsideLink.Provider value={true}>
			{fileTarget ? (
				<MarkdownFileLink target={fileTarget}>{children}</MarkdownFileLink>
			) : (
				<WebLink url={href} className={LINK_CLASS}>
					{children}
				</WebLink>
			)}
		</InsideLink.Provider>
	);
}

function StyledTable({ children, ...props }: ComponentPropsWithoutRef<"table">) {
	return (
		<div className="omp-markdown-table my-2 overflow-x-auto">
			<table {...props} className="w-full border-collapse text-omp-md">
				{children}
			</table>
		</div>
	);
}

// ── codeLineNumbers pref (GUI prefs file, NOT zustand) ─────────────────────
// Module snapshot hydrated lazily from window.omp.prefs when the first code
// block mounts; Settings writes go through setCodeLineNumbersPref, which
// flips every mounted block live without re-parsing markdown. SSR never runs
// subscriptions, so tests drive rendering via the MarkdownRenderer
// `codeLineNumbers` prop (the server snapshot below is always off).
let codeLineNumbersSnapshot = false;
let codeLineNumbersHydrated = false;
let codeLineNumbersVersion = 0;
const codeLineNumbersListeners = new Set<() => void>();

function setCodeLineNumbersSnapshot(next: boolean): void {
	if (codeLineNumbersSnapshot === next) return;
	codeLineNumbersSnapshot = next;
	for (const listener of codeLineNumbersListeners) listener();
}

function subscribeCodeLineNumbers(listener: () => void): () => void {
	codeLineNumbersListeners.add(listener);
	if (!codeLineNumbersHydrated) {
		codeLineNumbersHydrated = true;
		const version = codeLineNumbersVersion;
		try {
			void window.omp.prefs
				.get("codeLineNumbers")
				.then(value => {
					if (version === codeLineNumbersVersion) setCodeLineNumbersSnapshot(value === true);
				})
				.catch(() => {});
		} catch {
			// prefs IPC unavailable (tests, storybook) — default off.
		}
	}
	return () => {
		codeLineNumbersListeners.delete(listener);
	};
}

/** Live-update the in-memory codeLineNumbers snapshot after a settings import without re-writing prefs. */
export function applyCodeLineNumbersSnapshot(next: boolean): void {
	codeLineNumbersVersion++;
	codeLineNumbersHydrated = true;
	setCodeLineNumbersSnapshot(next);
}

/** Settings GUI-tab write path: flip every mounted code block live + persist. */
export async function setCodeLineNumbersPref(next: boolean): Promise<boolean> {
	return saveGuiPreference("codeLineNumbers", next, () => {
		codeLineNumbersVersion++;
		codeLineNumbersHydrated = true;
		setCodeLineNumbersSnapshot(next);
	});
}

/** MarkdownRenderer prop → Pre, threading around the static components map. */
const CodeLineNumbersOverride = createContext<boolean | undefined>(undefined);
const StreamingContent = createContext(false);
const DisableLocalPaths = createContext(false);

export function MarkdownDisableLocalPathsProvider({ disabled, children }: { disabled: boolean; children: ReactNode }) {
	return <DisableLocalPaths.Provider value={disabled}>{children}</DisableLocalPaths.Provider>;
}

export function useCodeLineNumbers(): boolean {
	const override = useContext(CodeLineNumbersOverride);
	const pref = useSyncExternalStore(
		subscribeCodeLineNumbers,
		() => codeLineNumbersSnapshot,
		() => false,
	);
	return override ?? pref;
}

const MERMAID_CLASS = /(?:^|\s)language-mermaid(?:\s|$)/;

/** Plain-text content of a rendered node (mermaid fences are never highlighted). */
function textOf(node: ReactNode): string {
	if (node == null || typeof node === "boolean") return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textOf).join("");
	if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
	return "";
}

function isMermaidCodeElement(node: ReactNode): boolean {
	return (
		isValidElement<{ className?: unknown }>(node) &&
		typeof node.props.className === "string" &&
		MERMAID_CLASS.test(node.props.className)
	);
}

function CodeBlock({ className, children, ...props }: ComponentPropsWithoutRef<"code">) {
	// Mermaid fences render as diagrams; MermaidBlock falls back to source on error.
	if (typeof className === "string" && MERMAID_CLASS.test(className)) {
		return <MermaidBlock code={textOf(children)} />;
	}
	// Fenced (className-carrying) code reaches here only as Pre's child — Pre
	// swaps the wrapper for the shared CodeBlock chrome and reads the language
	// off this className, so keep it intact and unstyled.
	if (className) {
		return (
			<code {...props} className={className}>
				{children}
			</code>
		);
	}
	return <InlineCode {...props}>{children}</InlineCode>;
}

const INLINE_CODE_CLASS =
	"px-1.5 py-[0.08em] rounded-[5px] border border-[color-mix(in_srgb,var(--omp-border)_70%,transparent)] bg-[var(--omp-code-bg)] text-[var(--omp-md-code)] font-mono text-[0.87em]";
const LINKED_CODE_CLASS =
	"px-1.5 py-[0.08em] rounded-[5px] border border-[color-mix(in_srgb,var(--omp-md-link)_25%,transparent)] bg-[var(--omp-code-bg)] text-[var(--omp-md-link)] font-mono text-[0.87em] underline decoration-dotted decoration-[var(--omp-md-link-url)] underline-offset-2 hover:decoration-solid";
const STRUCTURED_CHIP_CLASS =
	"inline-flex items-center gap-1 px-1.5 py-[0.08em] rounded-[5px] border border-[color-mix(in_srgb,var(--omp-border)_80%,transparent)] bg-[var(--omp-code-bg)] text-[var(--omp-text-secondary)] font-mono text-[0.85em] align-baseline";

const COMMIT_HASH_RE = /^(?:[0-9a-f]{7,12}|[0-9a-f]{40})$/;
const PROTOCOL_CHIP_URI_RE = /^(agent|proc|git|pr|mr|issue|skill|memory|rule):\/\/([^\s/]+(?:\/[^\s]*)?)$/i;

export type ProtocolChipScheme = "agent" | "proc" | "git" | "pr" | "mr" | "issue" | "skill" | "memory" | "rule";

/** True for standard abbreviated (7-12 char) or full (40 char) lowercase hex git commit SHAs. */
export function isInlineCommitHash(text: string): boolean {
	return COMMIT_HASH_RE.test(text) && /[a-f]/.test(text) && /[0-9]/.test(text);
}

/** Parse internal protocol URI inline code chips (`agent://`, `proc://`, `git://`, `pr://`, `mr://`, `issue://`, `skill://`, `memory://`, `rule://`). */
export function parseProtocolChip(text: string): { scheme: ProtocolChipScheme; target: string } | null {
	const match = PROTOCOL_CHIP_URI_RE.exec(text);
	if (!match) return null;
	const scheme = match[1]!.toLowerCase() as ProtocolChipScheme;
	return { scheme, target: match[2]! };
}

function AgentProtocolChip({ text, target }: { text: string; target: string }) {
	const t = useT();
	const tabId = useRuntimeTabId();
	const subagentId = target.split(/[/?#]/)[0];
	const knownSubagent = useSubagentsStore(state => (subagentId ? state.subagents.has(subagentId) : false));
	const content = (
		<>
			<Bot aria-hidden className="shrink-0 text-[var(--omp-status-subagents)]" size={11} />
			<span>{text}</span>
		</>
	);
	if (knownSubagent && subagentId) {
		return (
			<button
				type="button"
				data-omp-chip="agent"
				title={t("chat.custom.tan.openAgents")}
				onClick={() => {
					if (tabId) useAgentPagesStore.getState().open(tabId, subagentId);
					else useUiStore.getState().setPanelTab("agents");
				}}
				className={`${STRUCTURED_CHIP_CLASS} cursor-pointer hover:border-[var(--omp-border-accent)] hover:text-[var(--omp-text)] focus-visible:outline-2 focus-visible:outline-(--omp-accent)`}
			>
				{content}
			</button>
		);
	}
	return (
		<code data-omp-chip="agent" className={STRUCTURED_CHIP_CLASS}>
			{content}
		</code>
	);
}

function SessionProtocolChip({ text, target }: { text: string; target: SessionLinkTarget }) {
	const t = useT();
	return (
		<button
			type="button"
			data-omp-chip="session"
			data-session-id={target.sessionId}
			title={`${text}\n${t("sessionRef.openHint")}`}
			onClick={event => {
				event.preventDefault();
				event.stopPropagation();
				void openSessionReference(target);
			}}
			onContextMenu={event => showLinkMenu(event, { kind: "session", url: text, ...target })}
			className={`${STRUCTURED_CHIP_CLASS} cursor-pointer hover:border-[var(--omp-border-accent)] hover:text-[var(--omp-text)] focus-visible:outline-2 focus-visible:outline-(--omp-accent)`}
		>
			<History aria-hidden className="shrink-0 text-[var(--omp-accent)]" size={11} />
			<span>{text}</span>
		</button>
	);
}

function InternalUriChip({
	scheme,
	target,
	text,
}: {
	scheme: Exclude<ProtocolChipScheme, "agent" | "proc">;
	target: string;
	text: string;
}) {
	const disableLocalPaths = useContext(DisableLocalPaths);
	const [copied, setCopied] = useState(false);
	const copiedTimerRef = useRef<number | null>(null);
	useEffect(
		() => () => {
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
		},
		[],
	);
	const Icon =
		scheme === "git"
			? GitBranch
			: scheme === "pr" || scheme === "mr" || scheme === "issue"
				? GitPullRequest
				: scheme === "skill"
					? BookOpen
					: scheme === "memory"
						? Brain
						: ScrollText;
	const handleClick = () => {
		if (!disableLocalPaths) {
			const ui = useUiStore.getState();
			if (scheme === "skill") {
				ui.openSettings("skills");
				return;
			}
			if (scheme === "memory") {
				ui.openMemory();
				return;
			}
			if (scheme === "pr") {
				ui.openPrCenter();
				const prNumber = Number.parseInt(target.replace(/^#/, "").split("/")[0] ?? "", 10);
				if (Number.isInteger(prNumber) && prNumber > 0) {
					void usePrCenterStore.getState().select(prNumber);
				}
				return;
			}
		}
		void copyText(text).then(ok => {
			if (!ok) return;
			setCopied(true);
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
			copiedTimerRef.current = window.setTimeout(() => {
				copiedTimerRef.current = null;
				setCopied(false);
			}, 1500);
		});
	};
	return (
		<button
			type="button"
			data-omp-chip={scheme}
			title={text}
			onClick={handleClick}
			onContextMenu={event => showLinkMenu(event, { kind: "url", url: text })}
			className={`${STRUCTURED_CHIP_CLASS} cursor-pointer hover:border-[var(--omp-border-accent)] hover:text-[var(--omp-text)] focus-visible:outline-2 focus-visible:outline-(--omp-accent)`}
		>
			{copied ? (
				<Check aria-hidden className="shrink-0 text-[var(--omp-success)]" size={11} />
			) : (
				<Icon aria-hidden className="shrink-0 text-[var(--omp-accent)]" size={11} />
			)}
			<span>{text}</span>
		</button>
	);
}

function CommitHashChip({ hash }: { hash: string }) {
	const [copied, setCopied] = useState(false);
	const copiedTimerRef = useRef<number | null>(null);
	useEffect(
		() => () => {
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
		},
		[],
	);
	const handleCopy = () => {
		void copyText(hash).then(ok => {
			if (!ok) return;
			setCopied(true);
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
			copiedTimerRef.current = window.setTimeout(() => {
				copiedTimerRef.current = null;
				setCopied(false);
			}, 1500);
		});
	};
	return (
		<button
			type="button"
			data-omp-chip="commit"
			title={hash}
			onClick={handleCopy}
			className={`${STRUCTURED_CHIP_CLASS} cursor-pointer hover:border-[var(--omp-border-accent)] hover:text-[var(--omp-text)] focus-visible:outline-2 focus-visible:outline-(--omp-accent)`}
		>
			{copied ? (
				<Check aria-hidden className="shrink-0 text-[var(--omp-success)]" size={11} />
			) : (
				<GitCommitHorizontal aria-hidden className="shrink-0 text-[var(--omp-dim)]" size={11} />
			)}
			<span>{hash.length > 12 ? hash.slice(0, 7) : hash}</span>
		</button>
	);
}

/** Inline code; a whole web address, commit hash, protocol URI, or a path that exists on disk becomes a chip/link. */
function InlineCode({ children, ...props }: ComponentPropsWithoutRef<"code">) {
	const insideLink = useContext(InsideLink);
	const streaming = useContext(StreamingContent);
	const disableLocalPaths = useContext(DisableLocalPaths);
	const text = textOf(children);
	const pathText = useMarkdownFilePath(text);
	if (!insideLink && isWebUrl(text)) {
		return (
			<WebLink url={text}>
				<code {...props} className={LINKED_CODE_CLASS}>
					{children}
				</code>
			</WebLink>
		);
	}
	const sessionTarget = !insideLink && !disableLocalPaths ? parseSessionLinkUrl(text) : null;
	if (sessionTarget) {
		return <SessionProtocolChip text={text} target={sessionTarget} />;
	}
	const protocolChip = !insideLink ? parseProtocolChip(text) : null;
	if (protocolChip) {
		if (protocolChip.scheme === "agent") {
			if (disableLocalPaths) {
				return (
					<code {...props} data-omp-chip="agent" className={STRUCTURED_CHIP_CLASS}>
						<Bot aria-hidden className="shrink-0 text-[var(--omp-status-subagents)]" size={11} />
						<span>{text}</span>
					</code>
				);
			}
			return <AgentProtocolChip text={text} target={protocolChip.target} />;
		}
		if (protocolChip.scheme === "proc") {
			return (
				<code {...props} data-omp-chip="proc" className={STRUCTURED_CHIP_CLASS}>
					<SquareTerminal aria-hidden className="shrink-0 text-[var(--omp-dim)]" size={11} />
					<span>{text}</span>
				</code>
			);
		}
		return <InternalUriChip scheme={protocolChip.scheme} target={protocolChip.target} text={text} />;
	}
	if (!insideLink && isInlineCommitHash(text)) {
		return <CommitHashChip hash={text} />;
	}
	if (!insideLink && !streaming && !disableLocalPaths && looksLikeFilePath(text)) {
		return (
			<PathCode text={pathText} plainClassName={INLINE_CODE_CLASS} linkClassName={LINKED_CODE_CLASS}>
				{children}
			</PathCode>
		);
	}
	return (
		<code {...props} className={INLINE_CODE_CLASS}>
			{children}
		</code>
	);
}

function H1({ children, ...props }: ComponentPropsWithoutRef<"h1">) {
	return (
		<h1 {...props} className="text-omp-2xl font-bold mt-4 mb-2 text-[var(--omp-md-heading)]">
			{children}
		</h1>
	);
}

function H2({ children, ...props }: ComponentPropsWithoutRef<"h2">) {
	return (
		<h2 {...props} className="text-omp-xl font-bold mt-3 mb-2 text-[var(--omp-md-heading)]">
			{children}
		</h2>
	);
}

function H3({ children, ...props }: ComponentPropsWithoutRef<"h3">) {
	return (
		<h3 {...props} className="text-omp-lg font-semibold mt-3 mb-1 text-[var(--omp-md-heading)]">
			{children}
		</h3>
	);
}

function Blockquote({ children, ...props }: ComponentPropsWithoutRef<"blockquote">) {
	return (
		<blockquote {...props} className="omp-md-blockquote text-[var(--omp-md-quote)]">
			{children}
		</blockquote>
	);
}

function Hr(props: ComponentPropsWithoutRef<"hr">) {
	return <hr {...props} className="border-[var(--omp-md-hr)] my-4" />;
}

function Li({ children, className, ...props }: ComponentPropsWithoutRef<"li">) {
	// A task item's checkbox is its marker; a bullet beside it reads as two.
	if (className === "task-list-item") {
		return (
			<li {...props} className="list-none">
				{children}
			</li>
		);
	}
	return (
		<li {...props} className="ml-4 [&::marker]:text-[var(--omp-md-list-bullet)]">
			{children}
		</li>
	);
}

const FENCE_LANGUAGE_RE = /(?:^|\s)language-(\S+)/;

function SvgFenceBlock({
	code,
	language,
	showLineNumbers,
	streaming,
}: {
	code: string;
	language: string;
	showLineNumbers: boolean;
	streaming: boolean;
}) {
	const t = useT();
	const [showSource, setShowSource] = useState(false);
	const [failedUrl, setFailedUrl] = useState<string | null>(null);
	const svgUrl = !streaming ? svgMarkupToDataUrl(code) : null;
	const canShowDrawing = Boolean(svgUrl) && failedUrl !== svgUrl;

	if (!canShowDrawing || showSource) {
		return (
			<div className="my-2 flex flex-col gap-1">
				{canShowDrawing && (
					<div className="flex justify-end">
						<button
							type="button"
							onClick={() => setShowSource(false)}
							className="omp-pressable inline-flex items-center gap-1 rounded border border-[var(--omp-border-muted)] px-1.5 py-0.5 font-sans text-omp-xs text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
						>
							<ImageIcon aria-hidden size={11} />
							<span>{t("tools.read.viewDrawing")}</span>
						</button>
					</div>
				)}
				<SharedCodeBlock
					code={code}
					language={language}
					showLineNumbers={showLineNumbers}
					onToggleLineNumbers={() => void setCodeLineNumbersPref(!showLineNumbers)}
					highlight={!streaming}
					maxHeightClass={PREVIEW_SCROLL_CODE}
				/>
			</div>
		);
	}

	return (
		<div
			data-svg-fence=""
			className="my-2 overflow-hidden rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-bg-elevated)]"
		>
			<div className="flex items-center justify-between border-b border-[var(--omp-border-muted)] px-2.5 py-1 text-omp-xs text-[var(--omp-dim)]">
				<span className="font-mono uppercase">svg</span>
				<button
					type="button"
					onClick={() => setShowSource(true)}
					className="omp-pressable inline-flex items-center gap-1 rounded border border-[var(--omp-border-muted)] px-1.5 py-0.5 font-sans text-omp-xs text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
				>
					<Code2 aria-hidden size={11} />
					<span>{t("tools.read.viewSource")}</span>
				</button>
			</div>
			<div className="flex justify-center p-2">
				<ZoomableImage
					src={svgUrl!}
					alt={t("chat.diagram")}
					onError={() => setFailedUrl(svgUrl)}
					viewerBackground="rgba(255, 255, 255, 0.95)"
					className={`${PREVIEW_HEIGHT_LG} rounded-md bg-white/95 object-contain p-2`} // surface-ok: light canvas so dark-stroke SVGs stay visible on dark themes
				/>
			</div>
		</div>
	);
}

function Pre({ children }: ComponentPropsWithoutRef<"pre">) {
	const showLineNumbers = useCodeLineNumbers();
	const streaming = useContext(StreamingContent);
	const sourcePath = useContext(MarkdownSourcePath);
	// A mermaid fence swaps the whole block for a diagram with its own chrome —
	// skip the <pre> wrapper so the diagram is not boxed like code.
	if (isMermaidCodeElement(children)) return <>{children}</>;
	// Every other fence renders through the shared CodeBlock: same language
	// badge, copy button, gutter, and lazy highlighting as the tool cards. The
	// fence's trailing newline never paints a visible line — strip it.
	const codeProps = isValidElement<{ className?: unknown; "data-omp-code-meta"?: unknown }>(children)
		? children.props
		: undefined;
	const codeClass = typeof codeProps?.className === "string" ? codeProps.className : "";
	const codeMeta = typeof codeProps?.["data-omp-code-meta"] === "string" ? codeProps["data-omp-code-meta"] : undefined;
	// Undefined for an unlabeled fence: CodeBlock then shows no language badge.
	const language = FENCE_LANGUAGE_RE.exec(codeClass)?.[1];
	const rawCode = textOf(children).replace(/\n$/, "");
	const langLower = language?.toLowerCase();
	if (langLower === "diff" || langLower === "patch") {
		return <DiffFenceBlock code={rawCode} meta={codeMeta} sourcePath={sourcePath} />;
	}
	if (langLower === "svg") {
		return (
			<SvgFenceBlock
				code={rawCode}
				language={language ?? "svg"}
				showLineNumbers={showLineNumbers}
				streaming={streaming}
			/>
		);
	}
	return (
		<SharedCodeBlock
			code={rawCode}
			language={language}
			showLineNumbers={showLineNumbers}
			onToggleLineNumbers={() => void setCodeLineNumbersPref(!showLineNumbers)}
			highlight={!streaming}
			maxHeightClass={PREVIEW_SCROLL_CODE}
			className="my-2"
		/>
	);
}

function TaskCheckbox(props: ComponentPropsWithoutRef<"input">) {
	// The checkbox state comes from model output — there is nowhere a click
	// could be stored. Force the readonly form regardless of what the input
	// carried (second layer on top of the sanitize value pin).
	return <input {...props} className="me-2 align-[-1px]" type="checkbox" disabled readOnly tabIndex={-1} />;
}

// ── Markdown images ─────────────────────────────────────────────────────────
// Model output references images three ways: remote URLs, inline data: URLs,
// and local paths (screenshots, generated images) that the browser cannot
// resolve from the bundle origin. Local paths go through the fs:read-image IPC
// (sniffed mime + size cap) and come back as data URLs. Remote URLs are never
// fetched automatically: an `<img>` is a silent outbound request that leaks the
// viewer's IP and reading to whoever the model named, and CSP blocks it anyway,
// so they render as an explicit link the user chooses to open.

export type MarkdownImageSrc =
	| { kind: "direct"; src: string }
	| { kind: "remote"; src: string }
	| { kind: "local"; path: string }
	| { kind: "none" };

/** Classifies an <img> src after sanitize: inline image, remote URL, local path, or unusable. */
export function classifyImageSrc(src: string | undefined): MarkdownImageSrc {
	if (!src) return { kind: "none" };
	if (src.startsWith("data:") || src.startsWith("blob:")) return { kind: "direct", src };
	if (/^https?:\/\//i.test(src)) return { kind: "remote", src };
	if (src.startsWith("//")) return { kind: "remote", src: `https:${src}` };
	if (/^file:\/\//i.test(src)) {
		let raw = src.replace(/^file:\/\/(?:localhost(?=\/))?/i, "");
		try {
			raw = decodeURIComponent(raw);
		} catch {
			// Malformed escapes — resolve the raw string rather than failing the image.
		}
		// After `file://` comes a path (`/…`), a drive written with one slash too
		// few (`file://E:/…`), or a host: `file://nas/share/a` is the share //nas/share/a.
		if (!/^[\\/]/.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw)) raw = `//${raw}`;
		return { kind: "local", path: raw };
	}
	// Bare paths — absolute (/…, ~\…, C:\…), relative (./…, ../…), or plain
	// filenames — all resolve through the workspace/absolute read.
	return { kind: "local", path: src };
}

const MARKDOWN_IMAGE_CLASS = `my-1 ${PREVIEW_HEIGHT_LG} max-w-full rounded-md border border-[var(--omp-border-muted)] object-contain`;

function MarkdownImageFallback({ alt, path }: { alt: string; path?: string }) {
	return (
		<span
			title={path}
			className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--omp-border-muted)] px-2 py-1 text-omp-md text-[var(--omp-dim)]"
		>
			<span className="truncate">{alt || path || "image"}</span>
			{alt && path && <span className="shrink-0 truncate font-mono text-omp-xs opacity-70">{path}</span>}
		</span>
	);
}

/** Markdown is inert until the viewer explicitly requests the image. */
function RemoteMarkdownImage({ src, alt }: { src: string; alt: string }) {
	const t = useT();
	const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
	const [dataUrl, setDataUrl] = useState<string | null>(null);
	const label = alt || t("chat.attachedImage");
	const load = async () => {
		setState("loading");
		try {
			const result = await window.omp.system.fetchRemoteImage(src);
			setDataUrl(result);
			setState(result ? "idle" : "failed");
		} catch {
			setState("failed");
		}
	};
	if (dataUrl) {
		return (
			<ZoomableImage
				src={dataUrl}
				alt={label}
				className={MARKDOWN_IMAGE_CLASS}
				onError={() => {
					setDataUrl(null);
					setState("failed");
				}}
				onOpenInPanel={() => useUiStore.getState().openImagePreview(dataUrl, label)}
			/>
		);
	}
	return (
		<span
			title={src}
			className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--omp-border-muted)] px-2 py-1 text-omp-md text-[var(--omp-dim)]"
		>
			<ImageOff size={13} className="shrink-0" aria-hidden />
			<span className="truncate">{alt || t("markdown.remoteImage")}</span>
			{state === "failed" && <span role="status">{t("markdown.imageFailed")}</span>}
			<button
				type="button"
				className="shrink-0 text-omp-xs text-(--omp-md-link) underline underline-offset-2 disabled:no-underline"
				disabled={state === "loading"}
				onClick={event => {
					event.preventDefault();
					event.stopPropagation();
					void load();
				}}
			>
				{t(state === "loading" ? "common.loading" : "markdown.remoteImageOpen")}
			</button>
		</span>
	);
}

function LocalMarkdownImage({ path: imagePath, alt, title }: { path: string; alt: string; title?: string }) {
	const t = useT();
	const tabId = useRuntimeTabId();
	const path = useMarkdownFilePath(imagePath);
	const [resolved, setResolved] = useState<{ url: string } | { error: true } | null>(null);
	useEffect(() => {
		let cancelled = false;
		window.omp.fs
			.readImage(path, tabId ?? undefined)
			.then(result => {
				if (!cancelled) setResolved(result.ok && result.dataUrl ? { url: result.dataUrl } : { error: true });
			})
			.catch(() => {
				if (!cancelled) setResolved({ error: true });
			});
		return () => {
			cancelled = true;
		};
	}, [path, tabId]);
	if (!resolved) return <MarkdownImageFallback alt={alt} path={path} />;
	if ("error" in resolved) {
		return (
			<span title={t("markdown.imageFailed")}>
				<MarkdownImageFallback alt={alt} path={path} />
			</span>
		);
	}
	return (
		<ZoomableImage
			src={resolved.url}
			alt={alt}
			title={title ?? alt}
			className={MARKDOWN_IMAGE_CLASS}
			onOpenInPanel={() => previewFile(path)}
		/>
	);
}

/** Only the explicitly supported playback option is forwarded from raw HTML. */
function LocalMarkdownVideo({
	path: videoPath,
	label,
	autoPlay = false,
}: {
	path: string;
	label: string;
	autoPlay?: boolean;
}) {
	const t = useT();
	const tabId = useRuntimeTabId();
	const path = useMarkdownFilePath(videoPath);
	const [resolved, setResolved] = useState<{ path: string; url: string | null } | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		let cancelled = false;
		let opened: string | null = null;
		setResolved(null);
		setFailed(false);
		window.omp.fs
			.openVideo(path, tabId ?? undefined)
			.then(result => {
				opened = result.url;
				if (cancelled) {
					if (opened) void window.omp.fs.releaseVideo(opened);
				} else {
					setResolved({ path, url: result.url });
				}
			})
			.catch(() => {
				if (!cancelled) setResolved({ path, url: null });
			});
		return () => {
			cancelled = true;
			if (opened) void window.omp.fs.releaseVideo(opened);
		};
	}, [path, tabId]);
	if (resolved?.path !== path || !resolved.url || failed) {
		return (
			<span
				title={
					failed ? t("markdown.videoFailed") : resolved?.path === path ? t("markdown.videoUnavailable") : undefined
				}
			>
				<MarkdownImageFallback alt={label} path={path} />
			</span>
		);
	}
	return (
		<video
			src={resolved.url}
			title={label || path}
			aria-label={label || path}
			controls
			playsInline
			autoPlay={autoPlay}
			preload="metadata"
			className={MARKDOWN_IMAGE_CLASS}
			onError={() => setFailed(true)}
		/>
	);
}

function MarkdownVideo({ src, title, autoPlay }: ComponentPropsWithoutRef<"video">) {
	const t = useT();
	const disableLocalPaths = useContext(DisableLocalPaths);
	const classified = classifyImageSrc(src);
	if (classified.kind !== "local" || disableLocalPaths) {
		return (
			<MarkdownImageFallback
				alt={title || t("markdown.video")}
				path={classified.kind === "local" ? classified.path : undefined}
			/>
		);
	}
	return (
		<LocalMarkdownVideo path={classified.path} label={title || t("markdown.video")} autoPlay={autoPlay === true} />
	);
}

function MarkdownImage({ src, alt, title, ...props }: ComponentPropsWithoutRef<"img">) {
	const t = useT();
	const disableLocalPaths = useContext(DisableLocalPaths);
	const classified = classifyImageSrc(typeof src === "string" ? src : undefined);
	const altText = typeof alt === "string" ? alt : "";
	if (classified.kind === "none") return <MarkdownImageFallback alt={altText} />;
	if (classified.kind === "local") {
		if (disableLocalPaths) {
			return <MarkdownImageFallback alt={altText} path={classified.path} />;
		}
		if (/\.(?:mp4|mov|webm|m4v)$/i.test(classified.path)) {
			return <LocalMarkdownVideo path={classified.path} label={altText} />;
		}
		return (
			<LocalMarkdownImage
				path={classified.path}
				alt={altText}
				title={typeof title === "string" ? title : undefined}
			/>
		);
	}
	if (classified.kind === "remote")
		return <RemoteMarkdownImage key={classified.src} src={classified.src} alt={altText} />;
	return (
		<ZoomableImage
			{...props}
			src={classified.src}
			alt={altText}
			title={title}
			className={MARKDOWN_IMAGE_CLASS}
			onOpenInPanel={() =>
				useUiStore.getState().openImagePreview(classified.src, altText || t("chat.attachedImage"))
			}
		/>
	);
}

function MarkdownSpan(
	props: ComponentPropsWithoutRef<"span"> & {
		"data-omp-wire-ref"?: string;
		"data-omp-inline-tag"?: string;
		node?: unknown;
	},
) {
	const { node: _node, "data-omp-wire-ref": wireRefId, "data-omp-inline-tag": inlineTag, ...rest } = props;
	if (typeof wireRefId === "string" && wireRefId.length > 0) {
		return <WireRefChip refId={wireRefId} />;
	}
	if (typeof inlineTag === "string" && inlineTag.length > 0) {
		return <InlineTagPill tag={inlineTag} />;
	}
	return <span {...rest} />;
}

const COMPONENTS: Components = {
	a: ExternalLink,
	table: StyledTable,
	code: CodeBlock,
	h1: H1,
	h2: H2,
	h3: H3,
	blockquote: Blockquote,
	hr: Hr,
	li: Li,
	pre: Pre,
	input: TaskCheckbox,
	img: MarkdownImage,
	video: MarkdownVideo,
	span: MarkdownSpan,
};

const MAX_DIRECTIVE_DEPTH = 6;

const MARKDOWN_CACHE_MAX_ENTRIES = 500;
const MARKDOWN_CACHE_MAX_CHARS = 2_000_000;
const markdownSegmentCache = new Map<string, { element: ReactNode; chars: number }>();
let markdownCacheChars = 0;

function renderMarkdownSegment(content: string, singleDollarTextMath: boolean, cacheable: boolean): ReactNode {
	const hasRawHtml = RAW_HTML_RE.test(content);
	const hasMath = MATH_HINT_RE.test(content);
	const remarkPlugins = hasMath
		? singleDollarTextMath
			? REMARK_PLUGINS
			: REMARK_PLUGINS_LITERAL_SINGLE_DOLLAR
		: REMARK_PLUGINS_NO_MATH;
	const rehypePlugins = hasRawHtml
		? hasMath
			? REHYPE_PLUGINS_RAW_MATH
			: REHYPE_PLUGINS_RAW
		: hasMath
			? REHYPE_PLUGINS_MATH
			: REHYPE_PLUGINS_PLAIN;
	if (!cacheable || content.length > MARKDOWN_CACHE_MAX_CHARS) {
		return ReactMarkdown({
			remarkPlugins,
			rehypePlugins,
			components: COMPONENTS,
			urlTransform: URL_TRANSFORM,
			children: content,
		});
	}
	const key = `${singleDollarTextMath ? "1" : "0"}\u0000${content}`;
	const hit = markdownSegmentCache.get(key);
	if (hit) {
		markdownSegmentCache.delete(key);
		markdownSegmentCache.set(key, hit);
		return hit.element;
	}
	const element = ReactMarkdown({
		remarkPlugins,
		rehypePlugins,
		components: COMPONENTS,
		urlTransform: URL_TRANSFORM,
		children: content,
	});
	markdownSegmentCache.set(key, { element, chars: content.length });
	markdownCacheChars += content.length;
	while (
		(markdownSegmentCache.size > MARKDOWN_CACHE_MAX_ENTRIES || markdownCacheChars > MARKDOWN_CACHE_MAX_CHARS) &&
		markdownSegmentCache.size > 1
	) {
		const oldest = markdownSegmentCache.keys().next().value;
		if (oldest === undefined) break;
		const entry = markdownSegmentCache.get(oldest);
		if (entry) markdownCacheChars -= entry.chars;
		markdownSegmentCache.delete(oldest);
	}
	return element;
}

function MarkdownTree({
	content,
	singleDollarTextMath,
	cacheable,
	depth = 0,
}: {
	content: string;
	singleDollarTextMath: boolean;
	cacheable: boolean;
	depth?: number;
}) {
	const segments =
		depth < MAX_DIRECTIVE_DEPTH ? parseDirectiveSegments(content) : [{ type: "markdown" as const, content }];
	if (segments.length === 1 && segments[0]!.type === "markdown") {
		return <>{renderMarkdownSegment(segments[0]!.content, singleDollarTextMath, cacheable)}</>;
	}
	const renderNested = (nestedContent: string, nextDepth: number) => (
		<MarkdownTree
			content={nestedContent}
			singleDollarTextMath={singleDollarTextMath}
			cacheable={cacheable}
			depth={nextDepth}
		/>
	);
	return (
		<>
			{segments.map((segment, index) =>
				segment.type === "markdown" ? (
					<span className="contents" key={`md-${index}`}>
						{renderMarkdownSegment(segment.content, singleDollarTextMath, cacheable)}
					</span>
				) : (
					<DirectiveBlock
						key={`dir-${index}-${segment.name}-${segment.title}`}
						segment={segment}
						depth={depth}
						renderMarkdown={renderNested}
					/>
				),
			)}
		</>
	);
}

/**
 * Renders markdown content with GFM, a sanitized raw-HTML subset, KaTeX math,
 * omp rich directives (`:::note`, `::::tabs`, `:::steps`, `:::stats`, `:::tree`),
 * diff fences, and syntax highlighting. Memoized: re-parses only when `content` changes.
 */
export const MarkdownRenderer = memo(function MarkdownRenderer({
	content,
	sourcePath,
	codeLineNumbers,
	singleDollarTextMath = true,
	streaming = false,
	disableLocalPaths,
}: MarkdownRendererProps) {
	const parentDisabled = useContext(DisableLocalPaths);
	const effectiveDisableLocalPaths = disableLocalPaths ?? parentDisabled;
	return (
		<div className="markdown-body text-[1em] leading-[1.5]">
			<DisableLocalPaths.Provider value={effectiveDisableLocalPaths}>
				<StreamingContent.Provider value={streaming}>
					<CodeLineNumbersOverride.Provider value={codeLineNumbers}>
						<MarkdownSourcePath.Provider value={sourcePath}>
							<MarkdownTree
								content={content}
								singleDollarTextMath={singleDollarTextMath}
								cacheable={!streaming}
							/>
						</MarkdownSourcePath.Provider>
					</CodeLineNumbersOverride.Provider>
				</StreamingContent.Provider>
			</DisableLocalPaths.Provider>
		</div>
	);
});
