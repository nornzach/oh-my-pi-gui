import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	FolderRow,
	GainData,
	ModelsData,
	OverviewData,
	ProvidersData,
	RequestPage,
} from "../../../shared/stats-types";
import { I18nProvider } from "../../lib/i18n";
import { useToastStore } from "../../stores/toast";

vi.mock("react-chartjs-2", () => ({
	Line: ({ data }: { data: unknown }) => <div data-chart="line" data-payload={JSON.stringify(data)} />,
	Bar: ({ data }: { data: unknown }) => <div data-chart="bar" data-payload={JSON.stringify(data)} />,
	Pie: ({ data }: { data: unknown }) => <div data-chart="pie" data-payload={JSON.stringify(data)} />,
}));

import { GainRoute } from "./GainRoute";
import { ModelsRoute } from "./ModelsRoute";
import { OverviewRoute } from "./OverviewRoute";
import { ProjectsRoute } from "./ProjectsRoute";
import { ProvidersRoute } from "./ProvidersRoute";
import { RequestsRoute } from "./RequestsRoute";
import { StatsDashboard } from "./StatsDashboard";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, { document, window, Event, HTMLElement, Element, Node, IS_REACT_ACT_ENVIRONMENT: true });
Object.assign(window, { setInterval, clearInterval, setTimeout, clearTimeout });

type Handlers = Record<string, ((event: object) => unknown) | undefined>;

function reactProps(element: Element | null): Handlers {
	if (!element) return {};
	const record = element as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
	return (key ? record[key] : {}) as Handlers;
}

let container: InstanceType<typeof HTMLElement>;
let root: Root;

async function flush(rounds = 3): Promise<void> {
	for (let i = 0; i < rounds; i++) {
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 0);
			await promise;
		});
	}
}

async function mount(node: React.ReactNode): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as never);
	await act(async () => {
		root.render(<I18nProvider>{node}</I18nProvider>);
	});
	await flush();
}

function setFetch(fn: (path: string, params?: Record<string, string>) => Promise<unknown>): void {
	(window as unknown as { omp: unknown }).omp = { stats: { fetch: fn } };
}

afterEach(async () => {
	if (root) await act(async () => root.unmount());
	container?.remove();
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("GainRoute", () => {
	it("keeps the project selector visible when a selected project has zero savings so the user is never trapped", async () => {
		setFetch(async (_path, params) => {
			const project = params?.project ?? "";
			const data: GainData =
				project === "empty-proj"
					? {
							overall: {
								savedTokens: 0,
								savedBytes: 0,
								hits: 0,
								outputBytes: 0,
								originalBytes: 0,
								reductionPercent: null,
							},
							bySource: {},
							timeSeries: [],
							project: "empty-proj",
							projects: ["active-proj"],
						}
					: {
							overall: {
								savedTokens: 1200,
								savedBytes: 4000,
								hits: 3,
								outputBytes: 1000,
								originalBytes: 5000,
								reductionPercent: 80,
							},
							bySource: {},
							timeSeries: [{ date: "2026-01-01", snapcompact: 1200, total: 1200 }],
							project: null,
							projects: ["active-proj", "empty-proj"],
						};
			return data;
		});

		await mount(<GainRoute range="24h" refreshKey={0} />);
		const select = container.querySelector("#gain-project");
		expect(select).not.toBeNull();

		await act(async () => {
			reactProps(select).onChange?.({ target: { value: "empty-proj" } });
		});
		await flush();

		// Even though overall.savedTokens === 0 shows the empty state, the project dropdown stays reachable.
		const selectAfter = container.querySelector("#gain-project") as HTMLSelectElement | null;
		expect(selectAfter).not.toBeNull();
		expect(selectAfter?.value).toBe("empty-proj");

		// Switching back to All projects recovers immediately.
		await act(async () => {
			reactProps(selectAfter).onChange?.({ target: { value: "" } });
		});
		await flush();
		expect(container.textContent).toContain("1.2k");
	});
});

describe("RequestsRoute", () => {
	it("resets pagination cursor on range change and shows emptyPayload label instead of {}", async () => {
		const calls: Array<{ path: string; params?: Record<string, string> }> = [];
		setFetch(async (path, params) => {
			calls.push({ path, params });
			if (path.startsWith("/api/request/")) return { id: 1 };
			const page: RequestPage = params?.cursor
				? { rows: [], total: 26, nextCursor: null, snapshotAt: 100 }
				: {
						rows: [
							{
								id: 1,
								entryId: "e1",
								sessionFile: "s.jsonl",
								folder: "/p",
								model: "claude",
								provider: "anthropic",
								api: "messages",
								timestamp: 1_700_000_000_000,
								duration: 100,
								ttft: 20,
								stopReason: "stop",
								errorMessage: null,
								usage: {
									input: 10,
									output: 5,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 15,
									cost: { total: 0.01 },
								},
							},
						],
						total: 26,
						nextCursor: "cursor-page-2",
						snapshotAt: 100,
					};
			return page;
		});

		await mount(<RequestsRoute range="24h" refreshKey={0} />);

		// Open detail drawer for row 1 (detail has neither messages nor output).
		// Modal portals into document.body.
		const row = container.querySelector("tbody tr");
		await act(async () => {
			reactProps(row).onClick?.({});
		});
		await flush();
		expect(document.body.textContent).not.toContain("{}");
		expect(document.body.textContent).toContain("(empty)");

		// Advance to page 2 (which returns 0 rows); Prev button must still be rendered and clickable.
		const nextBtn = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Next"));
		await act(async () => {
			reactProps(nextBtn ?? null).onClick?.({});
		});
		await flush();
		expect(calls.at(-1)?.params?.cursor).toBe("cursor-page-2");
		const prevBtn = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Prev"));
		expect(prevBtn).not.toBeUndefined();

		// Changing range resets cursor back to page 1 (no stale cursor param).
		await act(async () => {
			root.render(
				<I18nProvider>
					<RequestsRoute range="7d" refreshKey={0} />
				</I18nProvider>,
			);
		});
		await flush();
		const last7dCall = calls.filter(c => c.path === "/api/stats/requests" && c.params?.range === "7d").at(-1);
		expect(last7dCall?.params?.cursor).toBeUndefined();
	});
});

describe("Stats routes numeric safety and multi-provider accuracy", () => {
	it("guards NaN/Infinity/negative values in OverviewRoute and ProjectsRoute", async () => {
		const overview: OverviewData = {
			overall: {
				totalRequests: 5,
				successfulRequests: 5,
				failedRequests: Number.NaN,
				errorRate: Number.NaN,
				totalInputTokens: 100,
				totalOutputTokens: Number.POSITIVE_INFINITY,
				totalCacheReadTokens: 0,
				totalCacheWriteTokens: 0,
				cacheRate: Number.POSITIVE_INFINITY,
				totalCost: Number.NaN,
				avgDuration: Number.NaN,
				avgTtft: Number.NaN,
				avgTokensPerSecond: Number.NaN,
			},
			byAgentType: [],
			timeSeries: [],
		};
		setFetch(async () => overview);
		await mount(<OverviewRoute range="24h" refreshKey={0} />);
		expect(container.textContent).not.toContain("NaN");
		expect(container.textContent).not.toContain("Infinity");

		await act(async () => root.unmount());
		container.remove();

		const folders: FolderRow[] = [
			{
				folder: "/a",
				totalRequests: 1,
				failedRequests: 0,
				errorRate: 0,
				totalInputTokens: 10,
				totalOutputTokens: 5,
				totalCacheReadTokens: 0,
				totalCacheWriteTokens: 0,
				totalCost: -5,
				avgDuration: 10,
				avgTokensPerSecond: Number.NaN,
			},
			{
				folder: "/b",
				totalRequests: 2,
				failedRequests: 0,
				errorRate: 0,
				totalInputTokens: 20,
				totalOutputTokens: 10,
				totalCacheReadTokens: 0,
				totalCacheWriteTokens: 0,
				totalCost: 10,
				avgDuration: 10,
				avgTokensPerSecond: 40,
			},
		];
		setFetch(async () => folders);
		await mount(<ProjectsRoute range="24h" refreshKey={0} />);
		expect(container.textContent).not.toContain("NaN");
		expect(container.textContent).not.toContain("-50%");
	});

	it("separates same-name models across providers in ModelsRoute perfChart", async () => {
		const models: ModelsData = {
			byModel: [
				{
					model: "claude-sonnet",
					provider: "anthropic",
					totalRequests: 20,
					failedRequests: 0,
					errorRate: 0,
					totalInputTokens: 100,
					totalOutputTokens: 100,
					totalCacheReadTokens: 0,
					totalCacheWriteTokens: 0,
					cacheRate: 0,
					totalCost: 1,
					avgDuration: 100,
					avgTtft: 10,
					avgTokensPerSecond: 50,
				},
				{
					model: "claude-sonnet",
					provider: "openrouter",
					totalRequests: 10,
					failedRequests: 0,
					errorRate: 0,
					totalInputTokens: 50,
					totalOutputTokens: 50,
					totalCacheReadTokens: 0,
					totalCacheWriteTokens: 0,
					cacheRate: 0,
					totalCost: 0.5,
					avgDuration: 100,
					avgTtft: 10,
					avgTokensPerSecond: 90,
				},
			],
			modelSeries: [],
			modelPerformanceSeries: [
				{
					timestamp: 1000,
					model: "claude-sonnet",
					provider: "anthropic",
					requests: 1,
					avgTtft: 10,
					avgTokensPerSecond: 50,
				},
				{
					timestamp: 1000,
					model: "claude-sonnet",
					provider: "openrouter",
					requests: 1,
					avgTtft: 10,
					avgTokensPerSecond: 90,
				},
			],
		};
		setFetch(async () => models);
		await mount(<ModelsRoute range="24h" refreshKey={0} />);
		const line = container.querySelector('[data-chart="line"]');
		const payload = JSON.parse(line?.getAttribute("data-payload") ?? "{}") as {
			datasets: Array<{ label: string; data: number[] }>;
		};
		expect(payload.datasets.map(d => [d.label, d.data])).toEqual([
			["claude-sonnet (anthropic)", [50]],
			["claude-sonnet (openrouter)", [90]],
		]);
	});

	it("ignores out-of-bounds hourly indices in ProvidersRoute and retries both endpoints", async () => {
		const paths: string[] = [];
		let failProviders = true;
		setFetch(async path => {
			paths.push(path);
			if (path === "/api/stats/providers") {
				if (failProviders) return { error: "boom" };
				const data: ProvidersData = {
					providers: [
						{
							provider: "anthropic",
							totalRequests: 5,
							failedRequests: 0,
							models: 1,
							totalInputTokens: 10,
							totalOutputTokens: 10,
							totalCacheReadTokens: 0,
							totalCacheWriteTokens: 0,
							totalTokens: 20,
							totalCost: 0.1,
							avgTokensPerSecond: 30,
						},
					],
					hourly: [
						{ provider: "anthropic", hour: 2, totalTokens: 100, outputTokens: 50, requests: 1 },
						{ provider: "anthropic", hour: 24, totalTokens: 999, outputTokens: 0, requests: 1 },
						{ provider: "anthropic", hour: -1, totalTokens: 999, outputTokens: 0, requests: 1 },
					],
					series: [],
				};
				return data;
			}
			return { windowInsights: [] };
		});

		await mount(<ProvidersRoute range="24h" refreshKey={0} />);
		failProviders = false;
		const retryBtn = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Retry"));
		paths.length = 0;
		await act(async () => {
			reactProps(retryBtn ?? null).onClick?.({});
		});
		await flush();
		expect(paths).toContain("/api/stats/providers");
		expect(paths).toContain("/api/stats/provider-windows");

		const bar = container.querySelector('[data-chart="bar"]');
		const payload = JSON.parse(bar?.getAttribute("data-payload") ?? "{}") as {
			datasets: Array<{ data: number[] }>;
		};
		expect(payload.datasets[0]?.data).toHaveLength(24);
		expect(payload.datasets[0]?.data[2]).toBe(100);
		expect(payload.datasets[0]?.data.every(Number.isFinite)).toBe(true);
	});
});

describe("StatsDashboard sync guard and unmount cleanup", () => {
	it("disables Sync while in-flight, preserves active route state across refreshKey, and cancels on close", async () => {
		let syncCalls = 0;
		const firstSync = Promise.withResolvers<unknown>();
		setFetch(async path => {
			if (path === "/api/sync") {
				syncCalls += 1;
				if (syncCalls === 1) return firstSync.promise;
				return { sync: { phase: "idle", current: 0, total: 1, processed: 5, lastSyncedAt: 999, error: null } };
			}
			if (path === "/api/status") {
				return { sync: { phase: "idle", current: 0, total: 1, processed: 5, lastSyncedAt: 1000, error: null } };
			}
			return {
				overall: {
					savedTokens: 500,
					savedBytes: 1000,
					hits: 2,
					outputBytes: 100,
					originalBytes: 1100,
					reductionPercent: 50,
				},
				bySource: {},
				timeSeries: [],
				project: null,
				projects: ["alpha", "beta"],
			};
		});

		await mount(<StatsDashboard onClose={() => {}} open />);
		// Modal portals into document.body. Auto-sync on open is in flight; Sync button must be disabled
		// and clicking it must not issue a second /api/sync.
		const syncBtn = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("Sync"));
		expect((syncBtn as HTMLButtonElement | undefined)?.disabled).toBe(true);
		await act(async () => {
			reactProps(syncBtn ?? null).onClick?.({});
		});
		expect(syncCalls).toBe(1);

		// Switch to Gain tab and select project "alpha" BEFORE auto-sync completes.
		const gainTab = [...document.body.querySelectorAll("nav button")].find(b => b.textContent?.includes("Gain"));
		await act(async () => {
			reactProps(gainTab ?? null).onClick?.({});
		});
		await flush();
		const select = document.body.querySelector("#gain-project");
		await act(async () => {
			reactProps(select).onChange?.({ target: { value: "alpha" } });
		});
		await flush();

		// Resolve auto-sync -> increments refreshKey; GainRoute MUST NOT remount and lose "alpha"!
		firstSync.resolve({
			sync: { phase: "syncing", current: 0, total: 1, processed: 0, lastSyncedAt: 1, error: null },
		});
		await flush();
		expect((document.body.querySelector("#gain-project") as HTMLSelectElement | null)?.value).toBe("alpha");
	});
});
