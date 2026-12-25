import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LogBatch } from "../../../shared/ipc-types";
import { I18nProvider } from "../../lib/i18n";
import { LogPanel } from "./LogPanel";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

let container: HTMLElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	vi.restoreAllMocks();
});

describe("LogPanel", () => {
	it("clears a transient snapshot error when live log lines arrive", async () => {
		let onBatch: ((batch: LogBatch) => void) | null = null;
		const logSnapshot = vi.fn(async () => {
			throw new Error("snapshot unavailable");
		});
		(window as unknown as Record<string, unknown>).omp = {
			runtime: { logSnapshot },
			events: {
				onLogBatch: (cb: (batch: LogBatch) => void) => {
					onBatch = cb;
					return () => {
						onBatch = null;
					};
				},
			},
		};

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<LogPanel />
				</I18nProvider>,
			);
		});
		await flush();
		expect(document.body.textContent).toContain("snapshot unavailable");

		await act(async () => {
			onBatch?.({ nextSequence: 1, lines: ['{"level":"info","message":"recovered live log"}'] });
		});
		await flush();
		expect(document.body.textContent).not.toContain("snapshot unavailable");
		expect(document.body.textContent).toContain("recovered live log");
	});
});
