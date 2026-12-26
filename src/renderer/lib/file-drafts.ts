import { create } from "zustand";
import type { FileEditFailure } from "../../shared/ipc-types";
import { useFileTabs } from "../components/panels/file-tabs";

export type EditFailure = { reason: FileEditFailure; detail?: string };

export interface FileDraft {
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
