import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import {
	findNext,
	findPrevious,
	highlightSelectionMatches,
	openSearchPanel,
	search,
	searchKeymap,
} from "@codemirror/search";
import { Compartment, type Extension } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { RefreshCw, Search, WrapText } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { FileEditFailure } from "../../../shared/ipc-types";
import { describeError } from "../../lib/errors";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { Button, ConfirmDialog } from "../common";
import { useFileTabs } from "./file-tabs";

/** Theme-synced syntax highlighting backed by the active theme's `--omp-syntax-*` tokens. */
const ompSyntaxHighlight = HighlightStyle.define([
	{ tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--omp-syntax-comment)" },
	{
		tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.operatorKeyword],
		color: "var(--omp-syntax-keyword)",
	},
	{
		tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.labelName],
		color: "var(--omp-syntax-function)",
	},
	{ tag: [tags.variableName, tags.propertyName, tags.attributeName], color: "var(--omp-syntax-variable)" },
	{ tag: [tags.string, tags.special(tags.string), tags.regexp, tags.escape], color: "var(--omp-syntax-string)" },
	{ tag: [tags.number, tags.integer, tags.float, tags.bool, tags.null, tags.atom], color: "var(--omp-syntax-number)" },
	{
		tag: [tags.typeName, tags.className, tags.namespace, tags.tagName, tags.macroName],
		color: "var(--omp-syntax-type)",
	},
	{
		tag: [tags.operator, tags.arithmeticOperator, tags.logicOperator, tags.compareOperator],
		color: "var(--omp-syntax-operator)",
	},
	{
		tag: [tags.punctuation, tags.bracket, tags.separator],
		color: "var(--omp-syntax-punctuation, var(--omp-syntax-operator))",
	},
	{ tag: tags.heading, color: "var(--omp-syntax-keyword)", fontWeight: "600" },
	{ tag: tags.strong, fontWeight: "600" },
	{ tag: tags.emphasis, fontStyle: "italic" },
	{ tag: tags.link, color: "var(--omp-link)", textDecoration: "underline" },
]);

type EditFailure = { reason: FileEditFailure; detail?: string };
interface FileDraft {
	initial: string;
	revision: string;
	content: string;
	saving?: boolean;
	failure?: EditFailure;
	cursor?: { anchor: number; head: number };
	scroll?: { top: number; left: number };
	lastLineRequest?: number;
}

// Window-local drafts survive a file switch, closing the drawer, or opening another panel.
export const useFileDrafts = create<{ drafts: ReadonlyMap<string, FileDraft> }>()(() => ({ drafts: new Map() }));

/** Keep the close guard alive while drawers and editor tabs are hidden. */
export function connectFileDraftGuard(): () => void {
	let previous: boolean | undefined;
	const report = () => {
		const dirty = [...useFileDrafts.getState().drafts.values()].some(
			draft => draft.saving || draft.content !== draft.initial,
		);
		if (dirty === previous) return;
		window.omp.app.setUnsavedFiles(dirty);
		previous = dirty;
	};
	report();
	return useFileDrafts.subscribe(report);
}

export function setFileDraft(id: string, draft: FileDraft | null): void {
	useFileDrafts.setState(state => {
		const drafts = new Map(state.drafts);
		if (draft) drafts.set(id, draft);
		else drafts.delete(id);
		return { drafts };
	});
}

/** Extract the workspace cwd embedded in a file-tab draft key (`JSON.stringify([cwd, relPath])`). */
export function draftWorkspaceCwd(draftId: string): string | null {
	try {
		const parsed = JSON.parse(draftId) as unknown;
		return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : null;
	} catch {
		return null;
	}
}

/** True when any file draft belonging to `cwd` has unsaved edits or an in-flight save. */
export function hasDirtyFileDraftsForCwd(cwd: string): boolean {
	if (!cwd) return false;
	for (const [id, draft] of useFileDrafts.getState().drafts.entries()) {
		if (draftWorkspaceCwd(id) !== cwd) continue;
		if (draft.saving || draft.content !== draft.initial) return true;
	}
	return false;
}

/** Drop all file drafts and open file tabs for a workspace whose last tab just closed. */
export function purgeFileDraftsForCwd(cwd: string): void {
	if (!cwd) return;
	useFileTabs.getState().clearWorkspace(cwd);
	useFileDrafts.setState(state => {
		let changed = false;
		const drafts = new Map(state.drafts);
		for (const id of drafts.keys()) {
			if (draftWorkspaceCwd(id) === cwd) {
				drafts.delete(id);
				changed = true;
			}
		}
		return changed ? { drafts } : state;
	});
}

function languageExtensionsForPath(filePath: string): Extension[] {
	const lower = filePath.toLowerCase();
	if (/\.(?:tsx|mts|cts|ts)$/.test(lower)) {
		return [javascript({ typescript: true, jsx: lower.endsWith(".tsx") })];
	}
	if (/\.(?:jsx|mjs|cjs|js)$/.test(lower)) {
		return [javascript({ typescript: false, jsx: lower.endsWith(".jsx") })];
	}
	if (/\.mdx?$/.test(lower)) return [markdown()];
	if (/\.jsonc?$/.test(lower)) return [json()];
	if (/\.pyw?$/.test(lower)) return [python()];
	if (/\.rs$/.test(lower)) return [rust()];
	if (/\.(?:css|scss|less)$/.test(lower)) return [css()];
	if (/\.(?:html?|xhtml|svg|xml)$/.test(lower)) return [html()];
	if (/\.ya?ml$/.test(lower)) return [yaml()];
	if (/\.sql$/.test(lower)) return [sql()];
	return [];
}

const editorTheme = EditorView.theme({
	"&": { height: "100%", color: "var(--omp-text)", backgroundColor: "var(--omp-code-bg)" },
	"&.cm-focused": { outline: "none" },
	".cm-scroller": { fontFamily: "var(--font-mono, monospace)", fontSize: "var(--text-omp-sm)", lineHeight: "1.6" },
	".cm-content": { padding: "8px 0" },
	".cm-line": { padding: "0 10px" },
	".cm-cursor": { borderLeftColor: "var(--omp-accent)" },
	".cm-gutters": {
		backgroundColor: "var(--omp-code-bg)",
		borderRight: "1px solid var(--omp-border-muted)",
		color: "var(--omp-dim)",
	},
	".cm-activeLineGutter": { backgroundColor: "var(--omp-selected-bg)" },
	".cm-selectionBackground": { backgroundColor: "var(--omp-selected-bg) !important" },
	".cm-panels": {
		backgroundColor: "var(--omp-bg-elevated)",
		color: "var(--omp-text)",
		borderBottom: "1px solid var(--omp-border-muted)",
	},
	".cm-search input, .cm-search button": {
		fontSize: "var(--text-omp-xs)",
		borderRadius: "4px",
	},
});

export function WorkspaceFileEditor({
	draftId,
	path,
	tabId,
	line,
	lineRequest,
}: {
	draftId: string;
	path: string;
	tabId: string | null;
	line: number | null;
	lineRequest?: number;
}) {
	const t = useT();
	const draft = useFileDrafts(s => s.drafts.get(draftId));
	const host = useRef<HTMLDivElement>(null);
	const currentView = useRef<EditorView | null>(null);
	const wrapCompartment = useRef(new Compartment());
	const [wordWrap, setWordWrap] = useState(false);
	const [resolvingConflict, setResolvingConflict] = useState(false);
	const [confirmReload, setConfirmReload] = useState(false);
	const resolvingRef = useRef(false);
	resolvingRef.current = resolvingConflict;
	const activeDraftIdRef = useRef(draftId);
	activeDraftIdRef.current = draftId;
	const dirty = !!draft && draft.content !== draft.initial;

	const save = async (overrideRevision?: string) => {
		if (!overrideRevision && resolvingRef.current) return;
		const current = useFileDrafts.getState().drafts.get(draftId);
		if (!current || current.saving || (!overrideRevision && current.content === current.initial)) return;
		setFileDraft(draftId, { ...current, saving: true, failure: undefined });
		const response = await window.omp.fs
			.saveEdit({
				path,
				tabId: tabId ?? undefined,
				revision: overrideRevision ?? current.revision,
				content: current.content,
			})
			.catch((error): { ok: false; reason: "io"; detail: string } => ({
				ok: false,
				reason: "io",
				detail: describeError(error),
			}));
		const latest = useFileDrafts.getState().drafts.get(draftId);
		if (!latest) return;
		if (!response.ok) {
			setFileDraft(draftId, { ...latest, saving: false, failure: response });
			return;
		}
		setFileDraft(draftId, { ...latest, saving: false, initial: response.content, revision: response.revision });
	};
	const saveRef = useRef(save);
	saveRef.current = save;

	const reloadFromDisk = async () => {
		const currentDraft = useFileDrafts.getState().drafts.get(draftId);
		if (resolvingRef.current || currentDraft?.saving) return;
		const targetDraftId = draftId;
		const targetView = currentView.current;
		resolvingRef.current = true;
		setResolvingConflict(true);
		try {
			const response = await window.omp.fs.openEdit({ path, tabId: tabId ?? undefined });
			if (activeDraftIdRef.current !== targetDraftId) return;
			const latest = useFileDrafts.getState().drafts.get(targetDraftId);
			if (!latest) return;
			if (!response.ok) {
				setFileDraft(targetDraftId, { ...latest, failure: response });
				return;
			}
			if (targetView && currentView.current === targetView) {
				targetView.dispatch({
					changes: { from: 0, to: targetView.state.doc.length, insert: response.content },
				});
			}
			setFileDraft(targetDraftId, {
				...latest,
				initial: response.content,
				content: response.content,
				revision: response.revision,
				failure: undefined,
			});
		} catch (cause) {
			if (activeDraftIdRef.current !== targetDraftId) return;
			const latest = useFileDrafts.getState().drafts.get(targetDraftId);
			if (latest) {
				setFileDraft(targetDraftId, {
					...latest,
					failure: { reason: "io", detail: describeError(cause) },
				});
			}
		} finally {
			resolvingRef.current = false;
			setResolvingConflict(false);
		}
	};

	const forceOverwrite = async () => {
		const currentDraft = useFileDrafts.getState().drafts.get(draftId);
		if (resolvingRef.current || currentDraft?.saving) return;
		const targetDraftId = draftId;
		resolvingRef.current = true;
		setResolvingConflict(true);
		try {
			const fresh = await window.omp.fs.openEdit({ path, tabId: tabId ?? undefined });
			if (activeDraftIdRef.current !== targetDraftId) return;
			const latest = useFileDrafts.getState().drafts.get(targetDraftId);
			if (!latest) return;
			if (!fresh.ok) {
				setFileDraft(targetDraftId, { ...latest, failure: fresh });
				return;
			}
			await save(fresh.revision);
		} catch (cause) {
			if (activeDraftIdRef.current !== targetDraftId) return;
			const latest = useFileDrafts.getState().drafts.get(targetDraftId);
			if (latest) {
				setFileDraft(targetDraftId, {
					...latest,
					failure: { reason: "io", detail: describeError(cause) },
				});
			}
		} finally {
			resolvingRef.current = false;
			setResolvingConflict(false);
		}
	};

	const editorLabel = t("filesPanel.editorContent");

	// Mount once for a file. Subsequent store updates must not replace the buffer or reset its undo history.
	// biome-ignore lint/correctness/useExhaustiveDependencies: initial caret and document are mount values.
	useEffect(() => {
		const element = host.current;
		const initial = useFileDrafts.getState().drafts.get(draftId);
		if (!element || !initial) return;
		const language = languageExtensionsForPath(path);
		const view = new EditorView({
			doc: initial.content,
			selection: initial.cursor,
			extensions: [
				history(),
				drawSelection(),
				lineNumbers(),
				highlightActiveLineGutter(),
				syntaxHighlighting(ompSyntaxHighlight, { fallback: true }),
				search({ top: true }),
				highlightSelectionMatches(),
				wrapCompartment.current.of(wordWrap ? EditorView.lineWrapping : []),
				editorTheme,
				...language,
				keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
				EditorView.contentAttributes.of({ "aria-label": editorLabel, spellcheck: "false", autocapitalize: "off" }),
				EditorView.updateListener.of(update => {
					const current = useFileDrafts.getState().drafts.get(draftId);
					if (update.docChanged && current)
						setFileDraft(draftId, { ...current, content: update.state.doc.toString() });
				}),
				EditorView.domEventHandlers({
					keydown(event) {
						if (isImeKeyEvent(event) || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s")
							return false;
						event.preventDefault();
						void saveRef.current();
						return true;
					},
				}),
			],
			parent: element,
		});
		currentView.current = view;
		if (initial.scroll) {
			view.scrollDOM.scrollTop = initial.scroll.top;
			view.scrollDOM.scrollLeft = initial.scroll.left;
		}
		view.focus();
		return () => {
			currentView.current = null;
			const snapshot = useFileDrafts.getState().drafts.get(draftId);
			if (snapshot) {
				const { anchor, head } = view.state.selection.main;
				setFileDraft(draftId, {
					...snapshot,
					cursor: { anchor, head },
					scroll: { top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft },
				});
			}
			view.destroy();
		};
	}, [draftId]);

	useEffect(() => {
		const view = currentView.current;
		if (!view) return;
		view.dispatch({ effects: wrapCompartment.current.reconfigure(wordWrap ? EditorView.lineWrapping : []) });
	}, [wordWrap]);

	// Keep a mounted editor in sync when a clean draft is reloaded from disk (e.g. after agent edits).
	useEffect(() => {
		const view = currentView.current;
		if (!view || !draft || draft.saving || draft.content !== draft.initial) return;
		if (view.state.doc.toString() === draft.content) return;
		view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: draft.content } });
	}, [draft]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: draft?.revision re-applies line jump after a clean disk reload.
	useEffect(() => {
		const view = currentView.current;
		const snapshot = useFileDrafts.getState().drafts.get(draftId);
		if (!view || !snapshot || !line || line < 1 || snapshot.lastLineRequest === lineRequest) return;
		const anchor = view.state.doc.line(Math.min(line, view.state.doc.lines)).from;
		view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
		setFileDraft(draftId, { ...snapshot, lastLineRequest: lineRequest });
	}, [draftId, line, lineRequest, draft?.revision]);

	useEffect(() => {
		const onFind = (event: Event) => {
			const view = currentView.current;
			if (!view) return;
			const cmd = (event as CustomEvent<"find" | "next" | "previous">).detail;
			if (cmd === "next") findNext(view);
			else if (cmd === "previous") findPrevious(view);
			else openSearchPanel(view);
		};
		window.addEventListener("omp:editor-find", onFind);
		return () => window.removeEventListener("omp:editor-find", onFind);
	}, []);

	if (!draft) return null;
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-(--omp-code-bg)" data-file-editor="" data-file-preview="">
			<div className="flex shrink-0 items-center justify-end gap-1 border-b border-(--omp-border-muted) px-2 py-1">
				<button
					type="button"
					onClick={() => {
						if (currentView.current) openSearchPanel(currentView.current);
					}}
					aria-label={t("filesPanel.editorFind")}
					title={t("filesPanel.editorFind")}
					className="omp-pressable flex h-6 items-center gap-1 rounded px-1.5 text-omp-xxs text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
				>
					<Search size={12} />
					<span>{t("filesPanel.editorFind")}</span>
				</button>
				<button
					type="button"
					aria-pressed={wordWrap}
					onClick={() => setWordWrap(value => !value)}
					aria-label={t("filesPanel.editorWrap")}
					title={t("filesPanel.editorWrap")}
					className={cx(
						"omp-pressable flex h-6 items-center gap-1 rounded px-1.5 text-omp-xxs hover:bg-(--omp-selected-bg) hover:text-(--omp-text)",
						wordWrap ? "bg-(--omp-selected-bg) text-(--omp-accent)" : "text-(--omp-muted)",
					)}
				>
					<WrapText size={12} />
					<span>{t("filesPanel.editorWrap")}</span>
				</button>
				<button
					type="button"
					disabled={resolvingConflict || draft.saving}
					onClick={() => {
						if (draft.content !== draft.initial) setConfirmReload(true);
						else void reloadFromDisk();
					}}
					aria-label={t("filesPanel.editorReload")}
					title={t("filesPanel.editorReload")}
					className="omp-pressable flex h-6 items-center gap-1 rounded px-1.5 text-omp-xxs text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40"
				>
					<RefreshCw size={11} />
				</button>
			</div>
			<ConfirmDialog
				confirmLabel={t("filesPanel.editorReload")}
				message={t("filesPanel.discardHint")}
				onCancel={() => setConfirmReload(false)}
				onConfirm={() => {
					setConfirmReload(false);
					void reloadFromDisk();
				}}
				open={confirmReload}
				title={t("filesPanel.editorReload")}
			/>
			{draft.failure && (
				<div
					className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-(--omp-border-muted) bg-(--omp-error-dim) px-3 py-2 text-omp-sm text-(--omp-error)"
					role="alert"
					title={draft.failure.detail}
				>
					<span className="min-w-0 flex-1">{t(`filesPanel.editError.${draft.failure.reason}`)}</span>
					{draft.failure.reason === "changed" && (
						<div className="flex shrink-0 items-center gap-1.5">
							<Button
								size="sm"
								variant="secondary"
								disabled={draft.saving}
								loading={resolvingConflict}
								onClick={() => void reloadFromDisk()}
							>
								{t("filesPanel.editorReload")}
							</Button>
							<Button
								size="sm"
								variant="danger"
								disabled={draft.saving}
								loading={resolvingConflict}
								onClick={() => void forceOverwrite()}
							>
								{t("filesPanel.editorOverwrite")}
							</Button>
						</div>
					)}
				</div>
			)}
			<div className="min-h-0 flex-1 overflow-hidden" ref={host} />
			{(dirty || draft.saving) && (
				<div className="flex shrink-0 justify-end border-t border-(--omp-border-muted) px-3 py-1.5">
					<Button
						variant="primary"
						size="sm"
						disabled={resolvingConflict}
						loading={draft.saving}
						onClick={() => void save()}
					>
						{t("common.save")}
					</Button>
				</div>
			)}
		</div>
	);
}
