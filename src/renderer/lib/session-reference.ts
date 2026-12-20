/**
 * Shared helpers for referencing sessions across conversations:
 * - Copying session IDs (`<id>`), deep links (`omp://session/<id>`), and file paths
 * - Inserting `session://<id>` references into the active composer
 * - Parsing clickable `session://<id>` and `omp://session/<id>` links
 * - Drag-and-drop payload helpers for dragging a session into the composer
 */
import type { DragEvent } from "react";
import { toast } from "../stores/toast";
import { useUiStore } from "../stores/ui";
import { handleDeepLinkAction } from "./deep-link";
import { copyText } from "./format";
import { translate } from "./i18n";

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const SESSION_REF_DRAG_MIME = "application/x-omp-session-ref";

export interface SessionLinkTarget {
	sessionId: string;
	messageId?: string;
}

/** Canonical Core protocol URL for reading another session's transcript (`session://<id>`). */
export function sessionReferenceUrl(sessionId: string): string {
	return `session://${sessionId}`;
}

/** Desktop deep link URL that opens a session inside omp (`omp://session/<id>`). */
export function sessionDeepLinkUrl(sessionId: string): string {
	return `omp://session/${sessionId}`;
}

/**
 * Parse a `session://<id>[?...]` or `omp://session/<id>[?message=<entry-id>]` URL.
 * Returns null for bare `session://` (list-recent form), malformed IDs, or other schemes.
 */
export function parseSessionLinkUrl(raw: string): SessionLinkTarget | null {
	const trimmed = raw.trim();
	const sessionMatch = /^session:\/\/([^/?#\s]+)(?:[?#].*)?$/i.exec(trimmed);
	if (sessionMatch) {
		let candidate: string;
		try {
			candidate = decodeURIComponent(sessionMatch[1]!);
		} catch {
			return null;
		}
		if (!candidate || !SESSION_ID_RE.test(candidate)) return null;
		return { sessionId: candidate };
	}
	const ompMatch = /^omp:\/\/session\/([^/?#\s]+)\/?(?:\?([^#\s]*))?(?:#.*)?$/i.exec(trimmed);
	if (ompMatch) {
		let candidate: string;
		try {
			candidate = decodeURIComponent(ompMatch[1]!);
		} catch {
			return null;
		}
		if (!candidate || !SESSION_ID_RE.test(candidate)) return null;
		const query = ompMatch[2];
		const rawMessageId = query ? new URLSearchParams(query).get("message") : null;
		const messageId = rawMessageId && MESSAGE_ID_RE.test(rawMessageId) ? rawMessageId : undefined;
		return messageId ? { sessionId: candidate, messageId } : { sessionId: candidate };
	}
	return null;
}

async function copyWithToast(value: string, successKey: string): Promise<boolean> {
	const ok = await copyText(value);
	if (ok) {
		toast({ variant: "success", message: translate(successKey), durationMs: 1500 });
	} else {
		toast({ variant: "error", message: translate("copySelector.failed") });
	}
	return ok;
}

export function copySessionId(sessionId: string): Promise<boolean> {
	return copyWithToast(sessionId, "sessionRef.copiedId");
}

export function copySessionLink(sessionId: string): Promise<boolean> {
	return copyWithToast(sessionDeepLinkUrl(sessionId), "sessionRef.copiedLink");
}

export function copySessionFilePath(filePath: string): Promise<boolean> {
	return copyWithToast(filePath, "sessionRef.copiedFilePath");
}

/** Insert `session://<id>` into the target (or active) tab's composer and focus it. */
export function insertSessionReference(sessionId: string, tabId?: string): void {
	useUiStore.getState().returnToConversation();
	const EventCtor = (typeof window !== "undefined" && window.CustomEvent) || CustomEvent;
	window.dispatchEvent(
		new EventCtor("omp:insert-mention", {
			detail: { text: sessionReferenceUrl(sessionId), tabId },
		}),
	);
}

/** Navigate to the referenced session inside the app using the existing deep-link handler. */
export function openSessionReference(target: SessionLinkTarget): Promise<void> {
	return handleDeepLinkAction({
		action: "switch-session",
		sessionId: target.sessionId,
		...(target.messageId ? { messageId: target.messageId } : {}),
	});
}

/** Attach a session reference to a drag payload (coexists with folder drag). */
export function startSessionReferenceDrag(transfer: DataTransfer, sessionId: string): void {
	if (!sessionId) return;
	transfer.setData(SESSION_REF_DRAG_MIME, sessionId);
	if (!transfer.effectAllowed || transfer.effectAllowed === "uninitialized") {
		transfer.effectAllowed = "copy";
	}
}

export function hasSessionReferenceDrag(event: DragEvent<HTMLElement>): boolean {
	return event.dataTransfer.types.includes(SESSION_REF_DRAG_MIME);
}

export function readSessionReferenceDrag(event: DragEvent<HTMLElement>): string | null {
	if (!hasSessionReferenceDrag(event)) return null;
	const raw = event.dataTransfer.getData(SESSION_REF_DRAG_MIME).trim();
	return raw && SESSION_ID_RE.test(raw) ? raw : null;
}
