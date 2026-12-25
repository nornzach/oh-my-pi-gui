import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useBtwStore } from "../../stores/btw";
import { useUiStore } from "../../stores/ui";
import { CustomMessageCard, isCustomMessageCardType } from "./CustomMessageCard";
import { InlineAsideDock, splitAsideAnswer } from "./InlineAsideDock";
import { ReadOnlyTranscriptContext } from "./transcript-mode";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

function reactProps(node: Element | null): Record<string, ((...args: unknown[]) => unknown) | undefined> {
	if (!node) return {};
	const key = Object.keys(node).find(candidate => candidate.startsWith("__reactProps$"));
	return key ? (node as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>)[key] : {};
}

describe("splitAsideAnswer", () => {
	it("strips closed <inject> tags from prose and extracts the request", () => {
		expect(splitAsideAnswer("Checking now.\n<inject>Use sqlite instead</inject>\nAll set.")).toEqual({
			prose: "Checking now.\n\nAll set.",
			request: "Use sqlite instead",
		});
	});

	it("handles streaming unclosed <inject> tags without leaking raw markup", () => {
		expect(splitAsideAnswer("Got it.\n<inject>Switch to bun:sq", true)).toEqual({
			prose: "Got it.",
			request: "Switch to bun:sq",
		});
		expect(splitAsideAnswer("Got it.\n<inject>Switch to bun:sqlite</inj", true)).toEqual({
			prose: "Got it.",
			request: "Switch to bun:sqlite",
		});
		expect(splitAsideAnswer("Checking.\n<inj", true)).toEqual({
			prose: "Checking.",
		});
	});

	it("never leaks literal </inject> on empty <inject></inject> or multiple blocks", () => {
		expect(splitAsideAnswer("Nothing to forward.\n<inject>   </inject>")).toEqual({
			prose: "Nothing to forward.",
		});
		expect(splitAsideAnswer("<inject></inject>")).toEqual({
			prose: "",
		});
		expect(splitAsideAnswer("<inject>first</inject> middle <inject>second", true)).toEqual({
			prose: "middle",
			request: "second",
		});
	});
});

describe("InlineAsideDock & BtwToMainCard", () => {
	let container: HTMLElement | null = null;
	let root: Root | null = null;

	beforeEach(() => {
		useBtwStore.getState().reset();
		document.body.innerHTML = "";
		container = document.createElement("div");
		document.body.appendChild(container);
	});

	afterEach(async () => {
		if (root) {
			await act(async () => root?.unmount());
			root = null;
		}
		container?.remove();
		container = null;
	});

	it("renders streaming aside cards, transitions to passed state, and dismisses settled cards", async () => {
		useBtwStore.getState().applyFrame({
			type: "btw_aside",
			aside: {
				id: "aside-1",
				question: "Switch DB to sqlite",
				answer: "Sure!\n<inject>Use sqlite</inject>",
				status: "complete",
				delivery: "sent",
				injectedText: "Use sqlite",
			},
		});

		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<InlineAsideDock />
				</I18nProvider>,
			);
		});

		const card = document.body.querySelector('[data-aside-id="aside-1"]');
		expect(card).toBeTruthy();
		expect(card?.getAttribute("data-aside-passed")).toBe("true");
		expect(card?.textContent).toContain("Sure!");
		expect(card?.textContent).not.toContain("<inject>");
		expect(card?.textContent).toContain("Use sqlite");
		expect(card?.textContent).toContain("Passed to the agent");

		const closeBtn = card?.querySelector('button[aria-label="Close"]') ?? null;
		expect(closeBtn).toBeTruthy();
		await act(async () => {
			reactProps(closeBtn).onClick?.();
		});
		expect(document.body.querySelector('[data-aside-id="aside-1"]')).toBeNull();
	});

	it("renders btw-inject custom messages as BtwToMainCard with images", async () => {
		expect(isCustomMessageCardType("btw-inject")).toBe(true);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<CustomMessageCard
						message={{
							role: "custom",
							customType: "btw-inject",
							content: [
								{ type: "text", text: "Focus on the parser first." },
								{ type: "image", data: "AQID", mimeType: "image/png" },
							],
							display: true,
							timestamp: 1000,
						}}
					/>
				</I18nProvider>,
			);
		});

		expect(document.body.textContent).toContain("btw → main");
		expect(document.body.textContent).toContain("Focus on the parser first.");
		const img = document.body.querySelector("img");
		expect(img?.getAttribute("src")).toBe("data:image/png;base64,AQID");
	});

	it("suppresses duplicate BtwToMainCard while matching aside card is visible, and hides InlineAsideDock in read-only views", async () => {
		useBtwStore.getState().applyFrame({
			type: "btw_aside",
			aside: {
				id: "aside-dup",
				recordId: "rec-dup",
				question: "Focus parser",
				answer: "<inject>Focus on the parser first.</inject>",
				status: "running",
				delivery: "sent",
				injectedText: "Focus on the parser first.",
			},
		});

		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<InlineAsideDock />
					<CustomMessageCard
						message={{
							role: "custom",
							customType: "btw-inject",
							content: "Focus on the parser first.",
							display: true,
							timestamp: 1000,
						}}
					/>
				</I18nProvider>,
			);
		});

		// InlineAsideDock renders running aside with Cancel + Open in Side Questions buttons; duplicate BtwToMainCard is hidden.
		expect(document.body.querySelector('[data-aside-id="aside-dup"]')).toBeTruthy();
		expect(document.body.querySelector('button[aria-label="Stop answer"]')).toBeTruthy();
		const openBtn = document.body.querySelector('button[aria-label="Open in Side Questions"]');
		expect(openBtn).toBeTruthy();
		await act(async () => {
			reactProps(openBtn).onClick?.();
		});
		expect(useBtwStore.getState().selectedId).toBe("rec-dup");
		expect(useUiStore.getState().panelTab).toBe("btw");
		expect(document.body.textContent).not.toContain("btw → main");

		// Dismissing the aside reveals BtwToMainCard in transcript history.
		await act(async () => {
			useBtwStore.getState().dismissAside("aside-dup");
		});
		expect(document.body.textContent).toContain("btw → main");

		// In read-only subagent transcripts, InlineAsideDock stays hidden.
		useBtwStore.getState().applyFrame({
			type: "btw_aside",
			aside: { id: "aside-ro", question: "Hidden", answer: "Nope", status: "complete" },
		});
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ReadOnlyTranscriptContext.Provider value={{ authorLabel: "Subagent" }}>
						<InlineAsideDock />
					</ReadOnlyTranscriptContext.Provider>
				</I18nProvider>,
			);
		});
		expect(document.body.querySelector('[data-aside-id="aside-ro"]')).toBeNull();
	});

	it("auto-folds older completed asides when a newer aside arrives and allows manual expand/collapse", async () => {
		useBtwStore.getState().applyFrame({
			type: "btw_aside",
			aside: { id: "aside-1", question: "Older question", answer: "Older answer body", status: "complete" },
		});
		useBtwStore.getState().applyFrame({
			type: "btw_aside",
			aside: { id: "aside-2", question: "Newer question", answer: "Newer answer body", status: "complete" },
		});

		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<InlineAsideDock />
				</I18nProvider>,
			);
		});

		const older = document.body.querySelector('[data-aside-id="aside-1"]');
		const newer = document.body.querySelector('[data-aside-id="aside-2"]');
		expect(older?.getAttribute("data-aside-folded")).toBe("true");
		expect(newer?.getAttribute("data-aside-folded")).toBeNull();
		expect(older?.textContent).not.toContain("Older answer body");
		expect(newer?.textContent).toContain("Newer answer body");

		const expandBtn = older?.querySelector('button[aria-label="Expand aside"]') ?? null;
		expect(expandBtn).toBeTruthy();
		await act(async () => {
			reactProps(expandBtn).onClick?.();
		});
		expect(older?.getAttribute("data-aside-folded")).toBeNull();
		expect(older?.textContent).toContain("Older answer body");
	});

	it("omits fold toggle when aside has no collapsible body and shows error cue when errored aside folds", async () => {
		useBtwStore.getState().applyFrame({
			type: "btw_aside",
			aside: { id: "aside-err", question: "Failed check", answer: "", status: "error", error: "Upstream timeout" },
		});
		useBtwStore.getState().applyFrame({
			type: "btw_aside",
			aside: { id: "aside-empty", question: "Starting…", answer: "", status: "running" },
		});

		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<InlineAsideDock />
				</I18nProvider>,
			);
		});

		const errored = document.body.querySelector('[data-aside-id="aside-err"]');
		const empty = document.body.querySelector('[data-aside-id="aside-empty"]');
		expect(empty?.querySelector("button[aria-expanded]")).toBeNull();
		expect(errored?.getAttribute("data-aside-folded")).toBe("true");
		expect(errored?.textContent).toContain("Side question failed.");
	});

	it("prevents duplicate btw_cancel RPCs on rapid double-click of Stop answer", async () => {
		const cancelDeferred = Promise.withResolvers<{
			type: "response";
			command: string;
			success: boolean;
			data: { cancelled: boolean };
		}>();
		const command = vi.fn().mockReturnValueOnce(cancelDeferred.promise);
		(window as unknown as { omp?: unknown }).omp = { rpc: { command } };

		useBtwStore.getState().applyFrame({
			type: "btw_aside",
			aside: {
				id: "aside-stop",
				recordId: "rec-stop",
				question: "Long check",
				answer: "working",
				status: "running",
			},
		});

		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<InlineAsideDock />
				</I18nProvider>,
			);
		});

		const stopBtn = document.body.querySelector('button[aria-label="Stop answer"]') as HTMLButtonElement | null;
		expect(stopBtn).not.toBeNull();
		await act(async () => {
			reactProps(stopBtn).onClick?.();
			reactProps(stopBtn).onClick?.();
		});
		expect(command).toHaveBeenCalledTimes(1);
		expect(command).toHaveBeenCalledWith({ type: "btw_cancel", recordId: "rec-stop" }, undefined);
		expect(stopBtn?.disabled).toBe(true);

		await act(async () => {
			cancelDeferred.resolve({ type: "response", command: "btw_cancel", success: true, data: { cancelled: true } });
			await Promise.resolve();
		});
		delete (window as unknown as { omp?: unknown }).omp;
	});
});
