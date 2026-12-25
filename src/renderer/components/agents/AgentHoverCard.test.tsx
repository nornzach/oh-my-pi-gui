import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { deleteSessionRuntime, sessionRuntimeStore } from "../../stores/session-runtime-context";
import type { SubagentsStore } from "../../stores/subagents";
import { createTabRuntime } from "../../stores/tab-runtime";
import { AGENT_HOVER_CARD_ID, AgentHoverCardLayer, hideAgentHoverCard, useAgentHoverCard } from "./AgentHoverCard";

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
(window as unknown as Record<string, unknown>).setTimeout = setTimeout;
(window as unknown as Record<string, unknown>).clearTimeout = clearTimeout;

let container: HTMLElement;
let root: Root;

function Row({ tabId, agentId }: { tabId: string; agentId: string }) {
	const hover = useAgentHoverCard(tabId, agentId, "right");
	return (
		<button type="button" {...hover}>
			{agentId}
		</button>
	);
}

beforeEach(() => {
	vi.useFakeTimers();
	(window as unknown as Record<string, unknown>).setTimeout = globalThis.setTimeout;
	(window as unknown as Record<string, unknown>).clearTimeout = globalThis.clearTimeout;
	createTabRuntime("t-hover");
	sessionRuntimeStore<SubagentsStore>("t-hover", "subagents")!
		.getState()
		.setSnapshots([{ id: "a1", index: 0, agent: "scout", status: "running", description: "Scout", lastUpdate: 1 }]);
});

afterEach(async () => {
	hideAgentHoverCard();
	await act(async () => root?.unmount());
	container?.remove();
	deleteSessionRuntime("t-hover");
	vi.useRealTimers();
});

describe("AgentHoverCard", () => {
	it("does not display a ghost hover card if the hovered row unmounts before the 400ms delay", async () => {
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<AgentHoverCardLayer />
					<Row agentId="a1" tabId="t-hover" />
				</I18nProvider>,
			);
		});

		const button = container.querySelector("button")!;
		const propsKey = Object.getOwnPropertyNames(button).find(name => name.startsWith("__reactProps$"));
		const props = propsKey
			? (button as unknown as Record<string, { onPointerEnter?: (event: { currentTarget: Element }) => void }>)[
					propsKey
				]
			: undefined;

		await act(async () => {
			props?.onPointerEnter?.({ currentTarget: button });
		});

		// Unmount the row before the 400ms timer fires.
		await act(async () => {
			root.render(
				<I18nProvider>
					<AgentHoverCardLayer />
				</I18nProvider>,
			);
		});

		await act(async () => {
			await vi.advanceTimersByTimeAsync(500);
		});

		expect(document.getElementById(AGENT_HOVER_CARD_ID)).toBeNull();
	});
});
