import { Check, Copy, Hash } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { copyText, cx, escapeHtml, escapeRegExp } from "../../lib/format";
import { getLoadedHljs, HIGHLIGHT_CHAR_CAP, loadHljs } from "../../lib/highlight";
import { useT } from "../../lib/i18n";
import { LineNumberGutter } from "./LineNumberGutter";

export interface CodeBlockProps {
	/** Raw source code (highlighted client-side). */
	code?: string;
	/** Language hint for highlighting and the badge. */
	language?: string;
	/** Pre-highlighted HTML (hljs output) — rendered verbatim. */
	highlightedHtml?: string;
	/** Show the language badge. */
	showLanguage?: boolean;
	/** Show the copy button. */
	showCopy?: boolean;
	/** Show the line-number gutter. */
	showLineNumbers?: boolean;
	/** Optional inline toggle for code-block line numbers (wired for markdown fences). */
	onToggleLineNumbers?: () => void;
	/** Tokenize with highlight.js. Off for code that is still streaming in. */
	highlight?: boolean;
	/** Highlight these literal strings inside the code (e.g. grep pattern). */
	highlightPattern?: string;
	/** Number shown on the first gutter line (ranged reads start past 1). */
	startLine?: number;
	/** Explicit per-row numbers for non-contiguous reads. */
	lineNumbers?: readonly (number | null)[];
	/** Cap the visible height; taller blocks scroll internally. */
	maxHeightClass?: string;
	className?: string;
}

const LANGUAGE_ALIASES: Record<string, string> = {
	js: "javascript",
	jsx: "javascript",
	ts: "typescript",
	tsx: "typescript",
	py: "python",
	rb: "ruby",
	rs: "rust",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	yml: "yaml",
	md: "markdown",
	text: "plaintext",
	txt: "plaintext",
	log: "plaintext",
	ansi: "plaintext",
	raw: "plaintext",
	"": "plaintext",
};

const HIGHLIGHT_CACHE_MAX_ENTRIES = 256;
const HIGHLIGHT_CACHE_MAX_CHARS = 2_000_000;
const highlightCache = new Map<string, { html: string; chars: number }>();
let highlightCacheChars = 0;

function readHighlightCache(key: string): string | undefined {
	const hit = highlightCache.get(key);
	if (!hit) return undefined;
	highlightCache.delete(key);
	highlightCache.set(key, hit);
	return hit.html;
}

function writeHighlightCache(key: string, html: string, chars: number): void {
	if (chars > HIGHLIGHT_CACHE_MAX_CHARS) return;
	const prev = highlightCache.get(key);
	if (prev) {
		highlightCacheChars -= prev.chars;
		highlightCache.delete(key);
	}
	highlightCache.set(key, { html, chars });
	highlightCacheChars += chars;
	while (
		(highlightCache.size > HIGHLIGHT_CACHE_MAX_ENTRIES || highlightCacheChars > HIGHLIGHT_CACHE_MAX_CHARS) &&
		highlightCache.size > 1
	) {
		const oldest = highlightCache.keys().next().value;
		if (oldest === undefined) break;
		const entry = highlightCache.get(oldest);
		if (entry) highlightCacheChars -= entry.chars;
		highlightCache.delete(oldest);
	}
}

export function clearCodeHighlightCache(): void {
	highlightCache.clear();
	highlightCacheChars = 0;
}

function normalizeLanguage(lang: string | undefined): string {
	if (!lang) return "plaintext";
	const lower = lang.toLowerCase();
	return LANGUAGE_ALIASES[lower] ?? lower;
}

function unescapeHtmlEntities(text: string): string {
	return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos|#x27));/g, (entity, hex, dec, named) => {
		if (hex) {
			const cp = Number.parseInt(hex, 16);
			return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
		}
		if (dec) {
			const cp = Number.parseInt(dec, 10);
			return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
		}
		switch (named) {
			case "amp":
				return "&";
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "quot":
				return '"';
			case "apos":
			case "#x27":
				return "'";
			default:
				return entity;
		}
	});
}

/**
 * Wrap literal pattern matches inside text nodes of pre-rendered HTML without
 * ever mutating `<tag ...>` markup or splitting HTML entities (`&lt;`, `&amp;`).
 */
export function highlightPatternInHtml(html: string, pattern: string): string {
	if (!pattern) return html;
	const re = new RegExp(escapeRegExp(pattern), "gi");
	const parts = html.split(/(<[^>]+>)/g);
	for (let i = 0; i < parts.length; i += 2) {
		const segment = parts[i];
		if (!segment) continue;
		const decoded = unescapeHtmlEntities(segment);
		re.lastIndex = 0;
		if (!re.test(decoded)) continue;
		re.lastIndex = 0;
		let out = "";
		let cursor = 0;
		for (const match of decoded.matchAll(re)) {
			const start = match.index ?? 0;
			const value = match[0];
			if (value.length === 0) break;
			if (start > cursor) out += escapeHtml(decoded.slice(cursor, start));
			out += `<mark class="omp-hl">${escapeHtml(value)}</mark>`;
			cursor = start + value.length;
		}
		if (cursor < decoded.length) out += escapeHtml(decoded.slice(cursor));
		parts[i] = out;
	}
	return parts.join("");
}

export function CodeBlock({
	code,
	language,
	highlightedHtml,
	showLanguage = true,
	showCopy = true,
	showLineNumbers = true,
	onToggleLineNumbers,
	highlight = true,
	startLine,
	lineNumbers,
	highlightPattern,
	maxHeightClass,
	className,
}: CodeBlockProps) {
	const t = useT();
	const lang = normalizeLanguage(language);
	const label = showLanguage && language ? lang : null;
	const [copied, setCopied] = useState(false);
	const copyTimerRef = useRef<number | null>(null);
	// Never run 36-grammar hljs.highlightAuto on unlabeled or plaintext blocks:
	// a single 20 KB log fence stalls the main thread 160-300 ms on scroll.
	const tokenize =
		highlight &&
		!highlightedHtml &&
		lang !== "plaintext" &&
		Boolean(code) &&
		(code?.length ?? 0) <= HIGHLIGHT_CHAR_CAP;
	const [hljsReady, setHljsReady] = useState(() => getLoadedHljs() !== null);

	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
		};
	}, []);

	useEffect(() => {
		if (!tokenize || hljsReady) return;
		let cancelled = false;
		void loadHljs().then(() => {
			if (!cancelled) setHljsReady(true);
		});
		return () => {
			cancelled = true;
		};
	}, [tokenize, hljsReady]);

	const hlHtml = useMemo(() => {
		if (!tokenize || !code || !hljsReady) return null;
		const hljs = getLoadedHljs();
		if (!hljs?.getLanguage(lang)) return null;
		const cacheKey = `${lang}\u0000${code}`;
		const cached = readHighlightCache(cacheKey);
		if (cached !== undefined) return cached;
		const value = hljs.highlight(code, { language: lang }).value;
		writeHighlightCache(cacheKey, value, code.length);
		return value;
	}, [code, lang, tokenize, hljsReady]);

	// Final rendered HTML: pre-highlighted input, lazy hljs output, or escaped
	// plain code — with optional pattern matches wrapped in <mark>. Pattern
	// highlighting runs on the rendered HTML (works for both raw and
	// pre-highlighted sources). hljs output never contains a bare "<" in text,
	// so wrapping text-level matches cannot split a tag.
	const html = useMemo(() => {
		// Over-cap code must ignore any cached highlight from a previous
		// shorter value — otherwise the old source displays while Copy takes
		// the new one.
		const overCap = code != null && code.length > HIGHLIGHT_CHAR_CAP;
		const plain = overCap || (!highlight && !highlightedHtml);
		const base = plain
			? code != null
				? escapeHtml(code)
				: null
			: (highlightedHtml ?? hlHtml ?? (code != null ? escapeHtml(code) : null));
		if (base == null) return null;
		if (!highlightPattern) return base;
		return highlightPatternInHtml(base, highlightPattern);
	}, [highlightedHtml, hlHtml, code, highlightPattern, highlight]);

	const codeElement =
		html != null ? (
			// biome-ignore lint/security/noDangerouslySetInnerHtml: hljs/escapeHtml output only; pattern matches are escapeHtml'd before the <mark> wrap
			<code className={`language-${lang}`} dangerouslySetInnerHTML={{ __html: html }} />
		) : (
			<code className={`language-${lang}`}>{code ?? ""}</code>
		);

	const lineCount = useMemo(() => {
		if (!code) return 0;
		let n = 1;
		for (let i = 0; i < code.length; i++) if (code[i] === "\n") n++;
		return n;
	}, [code]);

	const handleCopy = () => {
		void copyText(code ?? "").then(ok => {
			if (!ok) return;
			setCopied(true);
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
			copyTimerRef.current = window.setTimeout(() => {
				copyTimerRef.current = null;
				setCopied(false);
			}, 1400);
		});
	};

	const copyButton = (
		<button
			type="button"
			onClick={handleCopy}
			title={t("chat.copyCode")}
			className="omp-pressable inline-flex h-6 items-center gap-1 rounded-md px-2 text-omp-xs font-medium text-[var(--omp-dim)] opacity-75 transition-[opacity,background-color,color] duration-150 hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)] focus:opacity-100 group-hover/code:opacity-100"
		>
			{copied ? (
				<>
					<Check size={11} className="text-[var(--omp-success)]" />
					<span className="text-[var(--omp-success)]">{t("chat.custom.commandCopied")}</span>
				</>
			) : (
				<>
					<Copy size={11} />
					<span>{t("chat.custom.copyShort")}</span>
				</>
			)}
		</button>
	);

	const lineNumbersButton =
		onToggleLineNumbers && lineCount > 1 ? (
			<button
				type="button"
				aria-pressed={showLineNumbers}
				aria-label={t("codeblock.lineNumbers")}
				title={t("codeblock.lineNumbers")}
				data-code-line-numbers-toggle=""
				onClick={onToggleLineNumbers}
				className={cx(
					"omp-pressable inline-flex h-6 w-6 items-center justify-center rounded-md text-omp-xs transition-[opacity,background-color,color] duration-150 hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)] focus:opacity-100 group-hover/code:opacity-100",
					showLineNumbers ? "text-[var(--omp-accent)] opacity-90" : "text-[var(--omp-dim)] opacity-60",
				)}
			>
				<Hash aria-hidden="true" size={11} />
			</button>
		) : null;

	return (
		<div
			className={cx(
				"omp-code-block group/code relative overflow-hidden rounded-xl border border-[color:var(--omp-md-code-block-border,var(--omp-border))] bg-[var(--omp-code-bg)]",
				className,
			)}
		>
			{label !== null && (
				<div className="omp-code-block-header flex h-9 items-center gap-2 px-3.5">
					<span className="font-mono text-omp-xs font-medium text-[var(--omp-muted)]">{label}</span>
					{lineCount > 1 && (
						<span className="rounded-full bg-[var(--omp-selected-bg)] px-1.5 py-px font-mono text-omp-xxs tabular-nums text-[var(--omp-dim)]">
							{lineCount}
						</span>
					)}
					{(lineNumbersButton || showCopy) && (
						<span className="ml-auto flex items-center gap-1">
							{lineNumbersButton}
							{showCopy && copyButton}
						</span>
					)}
				</div>
			)}
			{label === null && (lineNumbersButton || showCopy) && (
				// No header to sit in: actions float over the code's corner on hover.
				<span className="absolute end-2 top-2 z-10 flex items-center gap-0.5 rounded-md border border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)] shadow-[var(--omp-shadow-sm)]">
					{lineNumbersButton}
					{showCopy && copyButton}
				</span>
			)}
			<div className={cx("overflow-auto", maxHeightClass)}>
				{showLineNumbers && lineCount > 0 ? (
					<div className="flex">
						<LineNumberGutter
							lineCount={lineCount}
							lineNumbers={lineNumbers}
							startLine={startLine}
							className="px-2.5 py-3 text-omp-md leading-[1.5]"
						/>
						<pre className="min-w-0 flex-1 overflow-x-auto px-4 py-3 font-mono text-omp-md leading-[1.5]">
							{codeElement}
						</pre>
					</div>
				) : (
					<pre className="overflow-x-auto px-4 py-3 font-mono text-omp-md leading-[1.55]">{codeElement}</pre>
				)}
			</div>
		</div>
	);
}
