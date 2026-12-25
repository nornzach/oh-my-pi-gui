import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { VibeWaitRenderer } from "./VibeRenderer";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

describe("VibeRenderer progress and stage", () => {
	let container: HTMLElement | null = null;
	let root: Root | null = null;

	beforeEach(() => {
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

	it("renders clamped completionPercent and stage for running vibe workers and hides them once idle", async () => {
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<VibeWaitRenderer
						args={{}}
						isError={false}
						isPartial
						partialResult={{
							content: [],
							details: {
								op: "wait",
								screens: [
									{
										id: "worker-1",
										cli: "fast",
										state: "running",
										turns: 2,
										queued: 0,
										completionPercent: 142,
										stage: "Running unit tests",
										trace: [],
										outputTail: [],
									},
									{
										id: "worker-2",
										cli: "good",
										state: "idle",
										turns: 3,
										queued: 0,
										completionPercent: 80,
										stage: "Finished",
										lastActivity: "Done",
										trace: [],
										outputTail: [],
									},
								],
							},
						}}
						result={undefined}
					/>
				</I18nProvider>,
			);
		});

		const completions = [...document.body.querySelectorAll("[data-vibe-completion]")];
		expect(completions).toHaveLength(1);
		expect(completions[0]?.textContent).toBe("100%");

		const stages = [...document.body.querySelectorAll("[data-vibe-stage]")];
		expect(stages).toHaveLength(1);
		expect(stages[0]?.textContent).toContain("Running unit tests");
	});
});
