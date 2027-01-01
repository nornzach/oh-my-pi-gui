import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotUsageRunRecord } from "../../shared/bot-protocol";
import { useBotHostStore } from "../stores/bot-host";
import { type BotUsageRunsState, useBotUsageRuns } from "./use-bot-usage-runs";

const origFetch = globalThis.fetch;

function installDom() {
	const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	Object.assign(globalThis, {
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
	});
	return dom;
}

function makeRecord(overrides: Partial<BotUsageRunRecord> = {}): BotUsageRunRecord {
	const now = Date.now();
	return {
		id: "run-1",
		botId: "b1",
		botName: "Chief",
		source: "local",
		trigger: "message",
		state: "succeeded",
		routineName: null,
		routineTrack: null,
		createdAt: now - 5_000,
		startedAt: now - 5_000,
		endedAt: now - 2_000,
		error: null,
		model: "claude-sonnet-4-6",
		provider: "anthropic",
		inputTokens: 1_000,
		outputTokens: 300,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		costUsd: 0.05,
		turns: 1,
		...overrides,
	};
}

function UsageProbe({ onState }: { onState: (state: BotUsageRunsState) => void }) {
	onState(useBotUsageRuns("24h", true));
	return null;
}

describe("useBotUsageRuns (P2-14)", () => {
	let container: HTMLElement | null = null;
	let root: Root | null = null;

	beforeEach(() => {
		const dom = installDom();
		container = dom.document.getElementById("root");
		useBotHostStore.setState({
			hostMode: "local",
			connection: null,
			bots: [],
			hostRostersByKey: {},
			savedRemoteHosts: [],
		});
	});

	afterEach(async () => {
		if (root) {
			await act(async () => {
				root?.unmount();
			});
			root = null;
		}
		container = null;
		globalThis.fetch = origFetch;
		vi.restoreAllMocks();
	});

	function mountHook(): { getLatest: () => BotUsageRunsState } {
		let latest!: BotUsageRunsState;
		root = createRoot(container!);
		act(() => {
			root!.render(
				<UsageProbe
					onState={s => {
						latest = s;
					}}
				/>,
			);
		});
		return { getLatest: () => latest };
	}

	it("classifies Local Docker usage as source='local' (not 'remote') and keeps it visible when switching back to Local mode", async () => {
		const nativeRun = makeRecord({ id: "native-1", botName: "Local Native", source: "local", costUsd: 0.04 });
		const dockerRun = makeRecord({ id: "docker-1", botName: "Docker Bot", source: "remote", costUsd: 0.09 });
		const dockerCred = {
			baseUrl: "http://127.0.0.1:18780",
			token: "docker-tok",
			saveToSavedHosts: false,
		};

		(window as unknown as { omp: unknown }).omp = {
			bots: {
				listUsageRuns: vi.fn(async () => [nativeRun]),
			},
			botHost: {
				getCredential: vi.fn(async () => dockerCred),
				listSavedHosts: vi.fn(async () => []),
				selectSavedHost: vi.fn(async () => null),
			},
		};

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("http://127.0.0.1:18780/api/usage-runs")) {
				return new Response(JSON.stringify({ runs: [dockerRun] }), { status: 200 });
			}
			return new Response(JSON.stringify({}), { status: 404 });
		}) as unknown as typeof fetch;

		// 1. Active Local Docker mode: Docker runs MUST be tagged "local", NOT "remote", and hasRemoteConfigured MUST be false.
		useBotHostStore.setState({
			hostMode: "local-docker",
			connection: { baseUrl: "http://127.0.0.1:18780", token: "docker-tok" },
		});

		const { getLatest } = mountHook();
		await vi.waitFor(() => {
			expect(getLatest().isLoading).toBe(false);
		});

		expect(getLatest().hasRemoteConfigured).toBe(false);
		expect(getLatest().remoteReachable).toBe(false);
		expect(getLatest().runs).toHaveLength(2);
		expect(
			getLatest()
				.runs.map(r => `${r.id}:${r.source}`)
				.sort(),
		).toEqual(["docker-1:local", "native-1:local"]);

		// 2. Switch back to Local mode (connection becomes null): Local Docker runs MUST NOT vanish!
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "local",
				connection: null,
			});
		});

		await vi.waitFor(() => {
			expect(getLatest().isLoading).toBe(false);
			expect(getLatest().runs).toHaveLength(2);
		});

		expect(getLatest().hasRemoteConfigured).toBe(false);
		expect(
			getLatest()
				.runs.map(r => `${r.id}:${r.source}`)
				.sort(),
		).toEqual(["docker-1:local", "native-1:local"]);
	});

	it("still loads a saved remote host as source='remote' while Local Docker is active", async () => {
		const dockerRun = makeRecord({ id: "docker-2", botName: "Docker Bot", source: "local", costUsd: 0.05 });
		const remoteRun = makeRecord({ id: "vps-1", botName: "VPS Chief", source: "remote", costUsd: 0.25 });

		(window as unknown as { omp: unknown }).omp = {
			bots: {
				listUsageRuns: vi.fn(async () => []),
			},
			botHost: {
				getCredential: vi.fn(async () => ({
					baseUrl: "http://127.0.0.1:18780",
					token: "docker-tok",
					saveToSavedHosts: false,
				})),
				listSavedHosts: vi.fn(async () => [
					{ id: "vps-a", name: "VPS A", baseUrl: "https://vps.example.com", lastConnectedAt: 100 },
				]),
				selectSavedHost: vi.fn(async () => ({
					baseUrl: "https://vps.example.com",
					token: "vps-tok",
					host: { id: "vps-a", name: "VPS A", baseUrl: "https://vps.example.com", lastConnectedAt: 100 },
				})),
			},
		};

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("http://127.0.0.1:18780/api/usage-runs")) {
				return new Response(JSON.stringify({ runs: [dockerRun] }), { status: 200 });
			}
			if (url.startsWith("https://vps.example.com/api/usage-runs")) {
				return new Response(JSON.stringify({ runs: [remoteRun] }), { status: 200 });
			}
			return new Response(JSON.stringify({}), { status: 404 });
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "local-docker",
			connection: { baseUrl: "http://127.0.0.1:18780", token: "docker-tok" },
		});

		const { getLatest } = mountHook();
		await vi.waitFor(() => {
			expect(getLatest().isLoading).toBe(false);
		});

		expect(getLatest().hasRemoteConfigured).toBe(true);
		expect(getLatest().remoteReachable).toBe(true);
		expect(
			getLatest()
				.runs.map(r => `${r.id}:${r.source}`)
				.sort(),
		).toEqual(["docker-2:local", "vps-1:remote"]);
	});
});
