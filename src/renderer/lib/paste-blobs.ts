/**
 * Large-paste bookkeeping for the composer, mirroring the TUI editor
 * (`packages/tui/src/components/editor.ts`). The draft text carries compact
 * `[Paste #N, …]` markers; the full blob lives here in memory and is
 * substituted back in at submit time.
 *
 * Two independent thresholds (do NOT merge them):
 * - marker collapse: > 10 lines OR > 1000 chars — pasted text collapses to a marker
 * - menu popup:      `paste.largeMenuThreshold` (default 100) LINES — offers the
 *                    wrap/inline choice; 0 disables the menu but markers still apply
 */

export interface PasteBlob {
	id: number;
	content: string;
	lineCount: number;
	charCount: number;
}

export interface PasteMarkerMatch {
	id: number;
	start: number;
	end: number;
	blob: PasteBlob;
}

export function isMarkerSized(text: string): boolean {
	return text.split("\n").length > 10 || text.length > 1000;
}

export function shouldOfferPasteMenu(lineCount: number, threshold: number): boolean {
	return threshold > 0 && lineCount >= threshold;
}

/** Wrap content as an attachment block (TUI `wrapPasteInAttachmentBlock`). */
export function wrapPasteInAttachmentBlock(content: string): string {
	return `<attachment>\n${content}\n</attachment>`;
}

export function pasteMarkerText(id: number, content: string): string {
	const lineCount = content.split("\n").length;
	return lineCount > 10 ? `[Paste #${id}, +${lineCount} lines]` : `[Paste #${id}, ${content.length} chars]`;
}

const blobs = new Map<number, PasteBlob>();
let pasteCounter = 0;

export function storePaste(content: string): PasteBlob {
	const blob: PasteBlob = {
		id: ++pasteCounter,
		content,
		lineCount: content.split("\n").length,
		charCount: content.length,
	};
	blobs.set(blob.id, blob);
	return blob;
}

export function dropPaste(id: number): void {
	blobs.delete(id);
}

export function clearPastes(): void {
	blobs.clear();
}

export function hasStoredPastes(): boolean {
	return blobs.size > 0;
}

// Accept markers with edited-away suffixes so the agent receives the paste text.
const MARKER_RE = /\[Paste #(\d+)(?:, (?:\+\d+ lines|\d+ chars))?\]/g;

/** Locate known paste markers in a draft, in document order. */
export function findPasteMarkers(draft: string): PasteMarkerMatch[] {
	const matches: PasteMarkerMatch[] = [];
	for (const match of draft.matchAll(MARKER_RE)) {
		const id = Number(match[1]);
		const blob = blobs.get(id);
		const start = match.index;
		if (!blob || start === undefined) continue;
		matches.push({ id, start, end: start + match[0].length, blob });
	}
	return matches;
}

/** Substitute every known marker back to its full content (submit-time). */
export function expandPasteMarkers(draft: string): string {
	return draft.replace(MARKER_RE, (marker, idText: string) => {
		const blob = blobs.get(Number(idText));
		return blob ? blob.content : marker;
	});
}

/**
 * Check whether `draft` or any referenced paste blob contains `needle` without
 * allocating a full expanded copy of large paste payloads on every keystroke.
 */
export function draftContainsSubstring(draft: string, needle: string): boolean {
	if (!needle) return true;
	if (draft.includes(needle)) return true;
	if (blobs.size === 0 || !draft.includes("[Paste #")) return false;
	const checked = new Set<number>();
	for (const match of draft.matchAll(MARKER_RE)) {
		const id = Number(match[1]);
		if (checked.has(id)) continue;
		checked.add(id);
		const blob = blobs.get(id);
		if (blob?.content.includes(needle)) return true;
	}
	return false;
}

/**
 * Replace all occurrences of `target` inside every paste blob referenced by
 * `draft`, updating each mutated blob's line/char counts and refreshing its
 * `[Paste #N, ...]` marker text. Returns the updated draft.
 */
export function replaceInPasteBlobs(draft: string, target: string, replacement: string): string {
	if (!target) return draft;
	const seen = new Set<number>();
	let nextDraft = draft;
	for (const match of findPasteMarkers(draft)) {
		if (seen.has(match.id)) continue;
		seen.add(match.id);
		const blob = blobs.get(match.id);
		if (!blob?.content.includes(target)) continue;
		const updatedContent = blob.content.replaceAll(target, replacement);
		const updatedBlob: PasteBlob = {
			id: blob.id,
			content: updatedContent,
			lineCount: updatedContent.split("\n").length,
			charCount: updatedContent.length,
		};
		blobs.set(blob.id, updatedBlob);
		const updatedMarker = pasteMarkerText(updatedBlob.id, updatedBlob.content);
		nextDraft = nextDraft.replace(
			new RegExp(`\\[Paste #${blob.id}(?:, (?:\\+\\d+ lines|\\d+ chars))?\\]`, "g"),
			updatedMarker,
		);
	}
	return nextDraft;
}

/** Replace one marker occurrence with its full content, leaving every other marker folded. */
export function expandPasteMarker(draft: string, start: number): string {
	const marker = findPasteMarkers(draft).find(candidate => candidate.start === start);
	if (!marker) return draft;
	return draft.slice(0, marker.start) + marker.blob.content + draft.slice(marker.end);
}

/** Remove one marker occurrence and one adjacent separator when it would leave visible whitespace. */
export function removePasteMarker(draft: string, start: number): string {
	const marker = findPasteMarkers(draft).find(candidate => candidate.start === start);
	if (!marker) return draft;
	let from = marker.start;
	let to = marker.end;
	const before = from > 0 ? draft[from - 1] : undefined;
	const after = to < draft.length ? draft[to] : undefined;
	if (before === " " && after === " ") from--;
	else if (before === " " && (after === undefined || /[.,!?;:]/.test(after))) from--;
	else if ((before === "\n" || from === 0) && after === "\n") to++;
	else if (before === "\n" && after === undefined) from--;
	return draft.slice(0, from) + draft.slice(to);
}

export function referencedPasteIds(draft: string): number[] {
	const ids: number[] = [];
	for (const match of draft.matchAll(MARKER_RE)) {
		const id = Number(match[1]);
		if (blobs.has(id)) ids.push(id);
	}
	return ids;
}

/** Remove only blobs consumed by one composer draft. Other tabs can hold their
 * own paste markers at the same time, so successful submit must not clear the
 * process-wide store. */
export function dropReferencedPastes(draft: string): void {
	for (const id of referencedPasteIds(draft)) blobs.delete(id);
}

/** Drop every blob that is not referenced by one of the supplied live drafts. */
export function dropUnreferencedPastes(drafts: Iterable<string>): void {
	const retained = new Set<number>();
	for (const draft of drafts) for (const id of referencedPasteIds(draft)) retained.add(id);
	for (const id of blobs.keys()) if (!retained.has(id)) blobs.delete(id);
}
