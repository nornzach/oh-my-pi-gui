/**
 * Jobs dialog contract: a sidecar that sends the job tree gets its subagent
 * jobs shown nested in the agent's display order, including subagents whose
 * task job is no longer listed. Same linkedom harness as the other dialog tests.
 */

import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcJobsResult, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useUiStore } from "../../stores/ui";
import { JobsDialog } from "./JobsDialog";
import { JobWidgetCard } from "./JobWidgetCard";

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

const getJobs = vi.fn<() => Promise<RpcResponse>>();
const cancelJob = vi.fn<(jobId: string) => Promise<RpcResponse>>();
(
	window as unknown as {
		omp: { rpc: { getJobs: typeof getJobs; cancelJob: typeof cancelJob } };
	}
).omp = { rpc: { getJobs, cancelJob } };

let container: InstanceType<typeof HTMLElement>;
let root: Root;

async function openWith(data: RpcJobsResult): Promise<void> {
	getJobs.mockResolvedValue({ command: "get_jobs", data, success: true, type: "response" });
	useUiStore.getState().openJobs();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root.render(
			<I18nProvider>
				<JobsDialog />
			</I18nProvider>,
		);
	});
	await act(async () => {
		await Promise.resolve();
	});
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	getJobs.mockReset();
	cancelJob.mockReset();
	useUiStore.getState().closeJobs();
});

describe("JobsDialog", () => {
	it("renders the sidecar's job tree in order, with subagent headers and running count", async () => {
		const own = { id: "j1", type: "bash", status: "completed", label: "npm test", startTime: 1, endedAt: 2 } as const;
		const task = {
			id: "scout",
			type: "task",
			status: "running",
			label: "scout",
			startTime: 1,
			agentId: "0-Scout",
		} as const;
		const child = {
			id: "j3",
			type: "bash",
			status: "running",
			label: "grep",
			startTime: 1,
			ownerId: "0-Scout",
		} as const;
		const orphan = {
			id: "j4",
			type: "bash",
			status: "running",
			label: "make",
			startTime: 1,
			ownerId: "1-Gone",
		} as const;
		await openWith({
			jobs: [own, task],
			tree: [
				{ depth: 0, job: task, agentId: "0-Scout" },
				{ depth: 1, job: child },
				{ depth: 0, agentId: "1-Gone" },
				{ depth: 1, job: orphan },
				{ depth: 0, job: own },
			],
		});
		const text = document.body.textContent ?? "";
		const order = ["[scout]", "[j3]", "1-Gone", "[j4]", "[j1]"].map(marker => text.indexOf(marker));
		expect(order.every(index => index >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(text).toContain("3 running");
	});

	it("leads a job with the purpose the model gave, then its caption, ahead of the command", async () => {
		const job = {
			id: "j1",
			type: "bash",
			status: "running",
			label: "bun test --coverage",
			intent: "Run the test suite",
			caption: "Runs all package tests; ends when coverage is written",
			startTime: 1,
		} as const;
		await openWith({ jobs: [job] });
		const text = document.body.textContent ?? "";
		const order = ["Run the test suite", "Runs all package tests", "bun test --coverage"].map(part =>
			text.indexOf(part),
		);
		expect(order.every(index => index >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
	});

	it("renders extension jobs and completion percent while running", async () => {
		const job = {
			id: "ext-1",
			type: "extension",
			status: "running",
			label: "indexing workspace",
			completionPercent: 42.4,
			startTime: 1,
		} as const;
		await openWith({ jobs: [job] });
		const text = document.body.textContent ?? "";
		expect(text).toContain("extension");
		expect(text).toContain("42%");
		expect(text).toContain("indexing workspace");
	});

	it("blocks synchronous double-cancel and ignores stale cancel results across close/reopen", async () => {
		const deferred = Promise.withResolvers<RpcResponse>();
		cancelJob.mockReturnValue(deferred.promise);
		const job = {
			id: "j-run",
			type: "bash",
			status: "running",
			label: "sleep 10",
			startTime: Date.now() - 5_000,
		} as const;
		await openWith({ jobs: [job] });
		const stopBtn = document.querySelector('button[data-cancel-job="j-run"]') as HTMLElement | null;
		expect(stopBtn).not.toBeNull();
		const reactKey = Object.getOwnPropertyNames(stopBtn).find(k => k.startsWith("__reactProps$"));
		const onClick = (stopBtn as unknown as Record<string, { onClick?: () => void }>)[reactKey!]?.onClick;
		await act(async () => {
			onClick?.();
			onClick?.();
		});
		expect(cancelJob).toHaveBeenCalledTimes(1);

		// Close and reopen before cancel resolves; stale error must not corrupt new open.
		getJobs.mockResolvedValue({ command: "get_jobs", data: { jobs: [] }, success: true, type: "response" });
		await act(async () => {
			useUiStore.getState().closeJobs();
		});
		await act(async () => {
			useUiStore.getState().openJobs();
		});
		await act(async () => {
			deferred.resolve({ command: "cancel_job", success: false, error: "stale cancel error", type: "response" });
			await Promise.resolve();
		});
		expect(document.body.textContent ?? "").not.toContain("stale cancel error");
	});

	it("clamps JobWidgetCard spark/bars/meter math and guards NaN values", async () => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		await act(async () => {
			root.render(
				<JobWidgetCard
					widget={{
						title: "Metrics",
						state: "live",
						updatedAt: 1,
						blocks: [
							{
								kind: "spark",
								label: "CPU",
								last: "150%",
								min: 0,
								max: 100,
								values: [150, Number.NaN],
								marks: [{ value: Number.NaN, label: "bad" }],
							},
							{
								kind: "bars",
								label: "Queues",
								max: Number.NaN,
								items: [{ label: "a", value: Number.NaN, text: "n/a" }],
							},
							{
								kind: "meter",
								label: "Mem",
								value: Number.NaN,
								text: "n/a",
							},
						],
					}}
				/>,
			);
		});
		const rects = Array.from(container.querySelectorAll("rect"));
		expect(rects).toHaveLength(2);
		for (const rect of rects) {
			const h = Number(rect.getAttribute("height"));
			const y = Number(rect.getAttribute("y"));
			expect(Number.isFinite(h)).toBe(true);
			expect(Number.isFinite(y)).toBe(true);
			expect(y).toBeGreaterThanOrEqual(0);
			expect(h).toBeLessThanOrEqual(100);
		}
		expect(container.querySelectorAll("line")).toHaveLength(0);
		expect(container.innerHTML).not.toContain("NaN");
	});
});
