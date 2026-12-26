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

	it("drains non-message chunks when hasMore is true and hides Load more once hasMore is false on completed transcript", async () => {
		const getSubagentMessages = vi
			.fn()
			.mockResolvedValueOnce({
				type: "response",
				command: "get_subagent_messages",
				success: true,
				data: { messages: [], nextByte: 524_288, hasMore: true },
			})
			.mockResolvedValueOnce({
				type: "response",
				command: "get_subagent_messages",
				success: true,
				data: {
					messages: [{ role: "assistant", content: "Reached final answer after non-message chunk" }],
					nextByte: 600_000,
					hasMore: false,
				},
			});
		Reflect.set(window, "omp", { rpc: { getSubagentMessages } });

		const agent: SubagentSnapshot = {
			id: "sub-3",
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

		expect(getSubagentMessages).toHaveBeenCalledTimes(2);
		expect(getSubagentMessages.mock.calls[0]?.[2]).toBe(0);
		expect(getSubagentMessages.mock.calls[1]?.[2]).toBe(524_288);
		expect(container.textContent).toContain("Reached final answer after non-message chunk");
		const buttons = [...container.querySelectorAll("button")].map(button => button.textContent ?? "");
		expect(buttons.some(label => label.includes("Load more"))).toBe(false);
	});

	it("loads multi-chunk >512 KB completed transcripts across consecutive chunks to EOF", async () => {
		const chunkSize = 512 * 1024;
		const getSubagentMessages = vi.fn(async (_id: string, _file: string | undefined, fromByte: number) => {
			const chunkIndex = Math.round(fromByte / chunkSize);
			const isLast = chunkIndex >= 2;
			return {
				type: "response",
				command: "get_subagent_messages",
				success: true,
				data: {
					messages: [{ role: "assistant", content: `chunk-${chunkIndex}` }],
					nextByte: (chunkIndex + 1) * chunkSize,
					hasMore: !isLast,
				},
			};
		});
		Reflect.set(window, "omp", { rpc: { getSubagentMessages } });

		const agent: SubagentSnapshot = {
			id: "sub-4",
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

		expect(getSubagentMessages).toHaveBeenCalledTimes(3);
		expect(container.textContent).toContain("chunk-0");
		expect(container.textContent).toContain("chunk-1");
		expect(container.textContent).toContain("chunk-2");
		const buttons = [...container.querySelectorAll("button")].map(button => button.textContent ?? "");
		expect(buttons.some(label => label.includes("Load more"))).toBe(false);
	});

	it("hides Load more on a completed transcript when server explicitly reports hasMore: false with messages", async () => {
		const getSubagentMessages = vi.fn(async () => ({
			type: "response",
			command: "get_subagent_messages",
			success: true,
			data: {
				messages: [{ role: "assistant", content: "Single page complete" }],
				nextByte: 256,
				hasMore: false,
			},
		}));
		Reflect.set(window, "omp", { rpc: { getSubagentMessages } });

		const agent: SubagentSnapshot = {
			id: "sub-5",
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

		expect(container.textContent).toContain("Single page complete");
		const buttons = [...container.querySelectorAll("button")].map(button => button.textContent ?? "");
		expect(buttons.some(label => label.includes("Load more"))).toBe(false);
	});
});
