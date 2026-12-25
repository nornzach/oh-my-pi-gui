import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SubagentSnapshot } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { SubagentTranscript } from "./SubagentTranscript";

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

let container: HTMLElement;
let root: Root;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	Reflect.deleteProperty(window, "omp");
});

describe("SubagentTranscript", () => {
	it("keeps the load-more refresh button visible for a running subagent even when caught up", async () => {
		const getSubagentMessages = vi.fn(async () => ({
			type: "response",
			command: "get_subagent_messages",
			success: true,
			data: { messages: [], nextByte: 120 },
		}));
		Reflect.set(window, "omp", { rpc: { getSubagentMessages } });

		const agent: SubagentSnapshot = {
			id: "sub-1",
			index: 0,
			agent: "scout",
			status: "running",
			lastUpdate: Date.now(),
		};

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root.render(
				<I18nProvider>
					<SubagentTranscript agent={agent} />
				</I18nProvider>,
			);
		});
		await flush();

		const buttons = [...container.querySelectorAll("button")].map(button => button.textContent ?? "");
		expect(buttons.some(label => label.includes("Load more"))).toBe(true);
	});

	it("handles nullish response.data without crashing", async () => {
		const getSubagentMessages = vi.fn(async () => ({
			type: "response",
			command: "get_subagent_messages",
			success: true,
			data: undefined,
		}));
		Reflect.set(window, "omp", { rpc: { getSubagentMessages } });

		const agent: SubagentSnapshot = {
			id: "sub-2",
			index: 0,
			agent: "scout",
			status: "completed",
			lastUpdate: Date.now(),
		};

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root.render(
				<I18nProvider>
					<SubagentTranscript agent={agent} />
				</I18nProvider>,
			);
		});
		await flush();

		expect(container.textContent).toContain("No transcript entries yet.");
	});
});
