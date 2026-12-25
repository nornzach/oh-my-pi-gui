import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useExtensionUiStore } from "../../stores/extension-ui";
import { useUiStore } from "../../stores/ui";
import { InlineApprovalCard } from "./InlineApprovalCard";
import { InlineAskCard } from "./InlineAskCard";
import { ReadOnlyTranscriptContext } from "./transcript-mode";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

describe("InlineApprovalCard & InlineAskCard in read-only subagent transcripts", () => {
	let container: HTMLElement | null = null;
	let root: Root | null = null;

	afterEach(async () => {
		vi.useRealTimers();
		if (root) {
			await act(async () => root?.unmount());
			root = null;
		}
		container?.remove();
		container = null;
		useExtensionUiStore.getState().clearAll();
		useUiStore.setState({ askInline: true, approvalInline: true });
		delete (window as unknown as { omp?: unknown }).omp;
	});

	it("does not render or auto-timeout parent tab approval/ask requests while readOnly is set", async () => {
		vi.useFakeTimers();
		const respondExtensionUi = vi.fn();
		(window as unknown as { omp?: unknown }).omp = {
			ui: { respondExtensionUi },
			rpc: { command: vi.fn() },
		};
		useUiStore.setState({ askInline: true, approvalInline: true });
		useExtensionUiStore.getState().pushRequest({
			id: "approval-1",
			method: "select",
			title: "Allow tool?",
			options: ["Allow", "Deny"],
			timeout: 100,
			metadata: { approvalKind: "tool", toolName: "bash" },
		} as never);
		useExtensionUiStore.getState().pushRequest({
			id: "ask-1",
			method: "ask",
			questions: [{ id: "q1", question: "Pick one", options: [{ label: "A" }] }],
			timeout: 100,
		} as never);

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<ReadOnlyTranscriptContext.Provider value={{ authorLabel: "Subagent" }}>
						<InlineApprovalCard />
						<InlineAskCard />
					</ReadOnlyTranscriptContext.Provider>
				</I18nProvider>,
			);
		});

		expect(container.querySelector("[data-inline-approval]")).toBeNull();
		expect(container.querySelector("[data-inline-ask]")).toBeNull();

		// Advancing past both request timeouts must NOT auto-cancel the parent tab's requests.
		await act(async () => {
			vi.advanceTimersByTime(600);
		});

		expect(respondExtensionUi).not.toHaveBeenCalled();
		expect(useExtensionUiStore.getState().pendingRequests.map(req => req.id)).toEqual(["approval-1", "ask-1"]);
	});
});
