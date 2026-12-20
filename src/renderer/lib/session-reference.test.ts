import { parseHTML } from "linkedom";
import type { DragEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { useToastStore } from "../stores/toast";
import { useUiStore } from "../stores/ui";
import {
	copySessionFilePath,
	copySessionId,
	copySessionLink,
	hasSessionReferenceDrag,
	insertSessionReference,
	parseSessionLinkUrl,
	readSessionReferenceDrag,
	SESSION_REF_DRAG_MIME,
	sessionDeepLinkUrl,
	sessionReferenceUrl,
	startSessionReferenceDrag,
} from "./session-reference";

const { window, CustomEvent } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;

describe("session-reference", () => {
	let writeText: Mock<(text: string) => Promise<void>>;

	beforeEach(() => {
		globals.window = window;
		globals.CustomEvent = CustomEvent;
		writeText = vi.fn(async () => {});
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		useToastStore.setState({ toasts: [] });
		useUiStore.setState({ botsOpen: false });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("formats session:// reference and omp:// deep link URLs", () => {
		expect(sessionReferenceUrl("abc-123")).toBe("session://abc-123");
		expect(sessionDeepLinkUrl("abc-123")).toBe("omp://session/abc-123");
	});

	it("parses valid session:// and omp://session/ URLs while preserving case", () => {
		expect(parseSessionLinkUrl("session://AbC_123.xyz")).toEqual({ sessionId: "AbC_123.xyz" });
		expect(parseSessionLinkUrl("session://abc-123?detail=brief&turns=-5")).toEqual({ sessionId: "abc-123" });
		expect(parseSessionLinkUrl("omp://session/AbC-123")).toEqual({ sessionId: "AbC-123" });
		expect(parseSessionLinkUrl("omp://session/AbC-123/?message=entry_42-a")).toEqual({
			sessionId: "AbC-123",
			messageId: "entry_42-a",
		});
		expect(parseSessionLinkUrl("omp://session/abc-123?message=<script>")).toEqual({ sessionId: "abc-123" });
	});

	it("rejects bare session://, extra path segments, and unrelated schemes", () => {
		expect(parseSessionLinkUrl("session://")).toBeNull();
		expect(parseSessionLinkUrl("session://abc/extra")).toBeNull();
		expect(parseSessionLinkUrl("omp://new")).toBeNull();
		expect(parseSessionLinkUrl("omp://session/")).toBeNull();
		expect(parseSessionLinkUrl("https://example.com/session/abc")).toBeNull();
	});

	it("copies session ID, deep link, and file path with toast feedback", async () => {
		await expect(copySessionId("sess-42")).resolves.toBe(true);
		await expect(copySessionLink("sess-42")).resolves.toBe(true);
		await expect(copySessionFilePath("/tmp/sess-42.jsonl")).resolves.toBe(true);

		expect(writeText.mock.calls).toEqual([["sess-42"], ["omp://session/sess-42"], ["/tmp/sess-42.jsonl"]]);
		expect(useToastStore.getState().toasts.map(item => item.variant)).toEqual(["success", "success", "success"]);
	});

	it("shows an error toast when clipboard copy fails", async () => {
		writeText.mockRejectedValueOnce(new Error("denied"));
		await expect(copySessionId("sess-42")).resolves.toBe(false);
		expect(useToastStore.getState().toasts.at(-1)?.variant).toBe("error");
	});

	it("inserts a session:// reference into the composer and returns to the conversation", () => {
		useUiStore.setState({ botsOpen: true });
		const received: Array<{ text?: string; tabId?: string }> = [];
		const listener = (event: Event) => {
			received.push((event as CustomEvent<{ text?: string; tabId?: string }>).detail);
		};
		window.addEventListener("omp:insert-mention", listener);
		try {
			insertSessionReference("sess-99", "tab-2");
		} finally {
			window.removeEventListener("omp:insert-mention", listener);
		}
		expect(useUiStore.getState().botsOpen).toBe(false);
		expect(received).toEqual([{ text: "session://sess-99", tabId: "tab-2" }]);
	});

	it("round-trips drag-and-drop session reference payloads", () => {
		const store = new Map<string, string>();
		const transfer = {
			effectAllowed: "uninitialized",
			get types() {
				return Array.from(store.keys());
			},
			setData(type: string, value: string) {
				store.set(type, value);
			},
			getData(type: string) {
				return store.get(type) ?? "";
			},
		} as unknown as DataTransfer;

		startSessionReferenceDrag(transfer, "sess-drag-1");
		expect(transfer.effectAllowed).toBe("copy");
		expect(store.get(SESSION_REF_DRAG_MIME)).toBe("sess-drag-1");

		const event = { dataTransfer: transfer } as unknown as DragEvent<HTMLElement>;
		expect(hasSessionReferenceDrag(event)).toBe(true);
		expect(readSessionReferenceDrag(event)).toBe("sess-drag-1");

		store.set(SESSION_REF_DRAG_MIME, "bad/id with spaces");
		expect(readSessionReferenceDrag(event)).toBeNull();
	});
});
