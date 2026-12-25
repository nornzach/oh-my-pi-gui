import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { SessionContentMatch, SessionInfo } from "../../../shared/ipc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useUiStore } from "../../stores/ui";
import { SessionPickerDialog } from "./SessionPickerDialog";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, { document, window, Event, HTMLElement, Node, IS_REACT_ACT_ENVIRONMENT: true });
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
(HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView = () => {};

const SESSIONS: SessionInfo[] = [
	{
		id: "s1",
		path: "/s/app/one.jsonl",
		cwd: "/work/app",
		title: "Release checklist",
		firstMessage: "Prepare release notes",
		created: "2026-12-16T10:00:00.000Z",
		modified: "2026-12-16T12:00:00.000Z",
		messageCount: 12,
		size: 2048,
		status: "complete",
	},
	{
		id: "s2",
		path: "/s/app/two.jsonl",
		cwd: "/work/app",
		title: "Database setup",
		firstMessage: "Configure postgres container",
		created: "2026-12-15T10:00:00.000Z",
		modified: "2026-12-15T12:00:00.000Z",
		messageCount: 8,
		size: 1024,
		status: "complete",
	},
];

let container: HTMLElement;
let root: Root;
let listMock: Mock;
let searchMock: Mock;

function reactProps(element: Element | null): Record<string, ((event: object) => unknown) | undefined> {
	const record = element as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
	return (key ? record[key] : {}) as Record<string, ((event: object) => unknown) | undefined>;
}

beforeEach(async () => {
	vi.useFakeTimers();
	listMock = vi.fn(async () => SESSIONS);
	searchMock = vi.fn(
		async (): Promise<SessionContentMatch[]> => [
			{ path: "/s/app/two.jsonl", snippet: "Error: migration \u0001ECONNREFUSED\u0002 on port 5432" },
		],
	);
	(window as unknown as { omp: unknown }).omp = {
		sessions: {
			list: listMock,
			search: searchMock,
		},
	};
	useSessionStore.setState({ sessionId: "s1" });
	useUiStore.setState({ sessionPickerOpen: true });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root.render(
			<I18nProvider>
				<SessionPickerDialog />
			</I18nProvider>,
		);
	});
	await act(async () => {
		await vi.advanceTimersByTimeAsync(50);
	});
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ sessionPickerOpen: false });
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("SessionPickerDialog", () => {
	it("closes when clicking the esc chip in the header", async () => {
		const escBtn = document.body.querySelector('button[aria-label="Close"]');
		expect(escBtn?.textContent).toBe("esc");
		await act(async () => reactProps(escBtn).onClick?.({}));
		expect(useUiStore.getState().sessionPickerOpen).toBe(false);
	});

	it("renders highlighted snippets for full-text content-only matches", async () => {
		const input = document.body.querySelector('input[role="combobox"]');
		await act(async () => reactProps(input).onChange?.({ target: { value: "ECONNREFUSED" } }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(250);
		});

		expect(searchMock).toHaveBeenCalledWith("ECONNREFUSED", "global");
		expect(document.body.textContent).toContain("Database setup");
		expect(document.body.textContent).toContain("content match");
		const mark = document.body.querySelector("mark.omp-hl");
		expect(mark?.textContent).toBe("ECONNREFUSED");
		expect(document.body.textContent).toContain("Error: migration ECONNREFUSED on port 5432");
	});

	it("ignores stale in-flight content search results after backspacing below 2 characters or changing query", async () => {
		const deferred = Promise.withResolvers<SessionContentMatch[]>();
		searchMock.mockReturnValueOnce(deferred.promise);

		const input = document.body.querySelector('input[role="combobox"]');
		await act(async () => reactProps(input).onChange?.({ target: { value: "ECONNREFUSED" } }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(250);
		});
		expect(searchMock).toHaveBeenCalledTimes(1);

		// Backspace below 2 chars while the IPC is still in flight.
		await act(async () => reactProps(input).onChange?.({ target: { value: "z" } }));
		await act(async () => {
			deferred.resolve([{ path: "/s/app/two.jsonl", snippet: "stale \u0001ECONNREFUSED\u0002 snippet" }]);
			await Promise.resolve();
		});

		expect(document.body.textContent).not.toContain("ECONNREFUSED");
		expect(document.body.textContent).not.toContain("content match");
	});

	it("clears previous content matches immediately when query changes before next debounce settles", async () => {
		const input = document.body.querySelector('input[role="combobox"]');
		await act(async () => reactProps(input).onChange?.({ target: { value: "ECONNREFUSED" } }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(250);
		});
		expect(document.body.textContent).toContain("Error: migration ECONNREFUSED on port 5432");

		// Typing a different query clears old snippets immediately during the 200ms debounce window.
		await act(async () => reactProps(input).onChange?.({ target: { value: "nomatchquery" } }));
		expect(document.body.textContent).not.toContain("Error: migration ECONNREFUSED on port 5432");
		expect(document.body.textContent).not.toContain("Database setup");
	});

	it("copies session ID via the quick row button and references sessions from the row context menu", async () => {
		const writeText = vi.fn(async () => {});
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		const inserted: Array<{ text?: string }> = [];
		const onInsert = (event: Event) => {
			inserted.push((event as CustomEvent<{ text?: string }>).detail);
		};
		window.addEventListener("omp:insert-mention", onInsert);
		try {
			const copyBtn = document.body.querySelector('button[data-copy-session-id="s2"]');
			expect(copyBtn).not.toBeNull();
			await act(async () => reactProps(copyBtn).onClick?.({ stopPropagation: () => {} }));
			expect(writeText).toHaveBeenCalledWith("s2");
			expect(useUiStore.getState().sessionPickerOpen).toBe(true);

			const option = document.body.querySelectorAll('[role="option"]')[1] ?? null;
			await act(async () =>
				reactProps(option).onContextMenu?.({
					preventDefault: () => {},
					stopPropagation: () => {},
					clientX: 40,
					clientY: 60,
				}),
			);
			const menuButtons = [...document.body.querySelectorAll('[role="menu"] button')];
			const labels = menuButtons.map(b => (b.textContent ?? "").trim());
			expect(labels).toContain("Copy session ID");
			expect(labels).toContain("Reference in composer");
			expect(labels).toContain("Copy session link");

			const insertItem = menuButtons.find(b => (b.textContent ?? "").includes("Reference in composer"));
			await act(async () => reactProps(insertItem ?? null).onClick?.({}));
			expect(inserted).toEqual([{ text: "session://s2", tabId: undefined }]);
			expect(useUiStore.getState().sessionPickerOpen).toBe(false);
		} finally {
			window.removeEventListener("omp:insert-mention", onInsert);
			vi.unstubAllGlobals();
		}
	});

	it("resets activeIndex to 0 when typing a query and ignores stale switchScope results after reopen", async () => {
		const input = document.body.querySelector('input[role="combobox"]');
		await act(async () => reactProps(input).onKeyDown?.({ key: "ArrowDown", preventDefault: () => {} }));
		expect(input?.getAttribute("aria-activedescendant")).toContain("-option-1");
		await act(async () => reactProps(input).onChange?.({ target: { value: "Release" } }));
		expect(input?.getAttribute("aria-activedescendant")).toContain("-option-0");

		// Start a slow local-scope load, close & reopen before it resolves.
		const localDeferred = Promise.withResolvers<SessionInfo[]>();
		listMock.mockImplementation((scope: string) =>
			scope === "local" ? localDeferred.promise : Promise.resolve(SESSIONS),
		);
		const scopeBtn = document.body.querySelector('button[aria-pressed="true"]');
		await act(async () => reactProps(scopeBtn).onClick?.({}));
		await act(async () => useUiStore.setState({ sessionPickerOpen: false }));
		await act(async () => {
			useUiStore.setState({ sessionPickerOpen: true });
			await vi.advanceTimersByTimeAsync(50);
		});
		await act(async () => {
			localDeferred.resolve([]);
			await Promise.resolve();
		});
		expect(document.body.textContent).toContain("Release checklist");
	});
});
