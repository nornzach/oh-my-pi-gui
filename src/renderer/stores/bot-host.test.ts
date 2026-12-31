import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BotActiveCompanionCall,
	BotCancelDelegationResult,
	BotConnectorActionResult,
	BotConnectorItem,
	BotDelegation,
	BotEvent,
	BotGroupMessage,
	BotMessage,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
} from "../../shared/bot-protocol";
import { useBotAttentionStore } from "./bot-attention";
import {
	type BotTarget,
	buildActiveHostCacheEntry,
	buildCandidateHostUrls,
	computeBotTotalAttention,
	connectorItemKey,
	deriveConnectorItemAfterAction,
	getHostSwitchGeneration,
	mergeBriefingSummaryIntoTargets,
	mergeGroupMessages,
	mergeMessages,
	readLocalHostProfile,
	useBotHostStore,
	writeLocalHostProfile,
} from "./bot-host";
import { useToastStore } from "./toast";
import { useUiStore } from "./ui";

const connection = { baseUrl: "https://bot.example", token: "test-token" };
const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;
const originalWindow = globalThis.window;
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const originalStoreSync = useBotHostStore.getState().sync;
const credentialStore = {
	getCredential: vi.fn(async (): Promise<typeof connection | null> => null),
	setCredential: vi.fn(async (_credential: typeof connection) => {}),
	clearCredential: vi.fn(async () => {}),
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function bootstrap(bots: BotProfile[] = []) {
	return { bots, routines: [], routineProposals: [], runs: [], approvals: [], audit: [] };
}

function bot(id: string): BotProfile {
	return {
		id,
		name: id,
		avatar: "B",
		instructions: "",
		model: "",
		engine: "omp",
		status: "ready",
		createdAt: 1,
		updatedAt: 1,
	};
}

function message(id: string, botId: string, content: string, role: BotMessage["role"] = "user"): BotMessage {
	return { id, botId, runId: null, role, content, createdAt: 1 };
}

type SocketListener = (event: { data?: unknown }) => void;

class FakeWebSocket {
	static instances: FakeWebSocket[] = [];
	readonly url: string;
	readyState = 0;
	#listeners = new Map<string, Set<SocketListener>>();

	constructor(url: string | URL) {
		this.url = String(url);
		FakeWebSocket.instances.push(this);
	}

	addEventListener(type: string, listener: SocketListener): void {
		const listeners = this.#listeners.get(type) ?? new Set<SocketListener>();
		listeners.add(listener);
		this.#listeners.set(type, listeners);
	}

	close(): void {
		this.readyState = 3;
	}

	emit(type: string, data?: unknown): void {
		for (const listener of this.#listeners.get(type) ?? []) listener({ data });
	}
}

beforeEach(() => {
	FakeWebSocket.instances = [];
	credentialStore.getCredential.mockResolvedValue(null);
	credentialStore.setCredential.mockClear();
	credentialStore.clearCredential.mockClear();
	globalThis.window = { omp: { botHost: credentialStore } } as unknown as Window & typeof globalThis;
	useBotHostStore.getState().stopBackgroundHostObservers();
	useBotHostStore.getState().disconnect();
	useBotHostStore.setState({
		sync: originalStoreSync,
		connection,
		connectionState: "disconnected",
		connected: false,
		connecting: false,
		error: null,
		bots: [],
		routines: [],
		routineProposals: [],
		runs: [],
		approvals: [],
		audit: [],
		messages: {},
		computers: {},
		streaming: {},
		activeBotId: null,
		connectorSnapshot: null,
		connectorSnapshotBotId: null,
		connectorItemsByKey: {},
		removedConnectorKeys: {},
		connectorsLoading: false,
		connectorsLoadingBotId: null,
		connectorsError: null,
		busyConnectorKey: null,
		pendingOAuth: null,
	});
	globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
	useBotHostStore.getState().stopBackgroundHostObservers();
	useBotHostStore.getState().disconnect();
	globalThis.fetch = originalFetch;
	globalThis.WebSocket = originalWebSocket;
	if (originalWindow === undefined) Reflect.deleteProperty(globalThis, "window");
	else globalThis.window = originalWindow;
	if (originalLocalStorage) Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
	else Reflect.deleteProperty(globalThis, "localStorage");
});

describe("Bot Host store", () => {
	it("migrates a legacy localStorage credential into secure storage once", async () => {
		const values = new Map<string, string>([["omp.bot-host.connection", JSON.stringify(connection)]]);
		const localStorage = {
			getItem: (key: string) => values.get(key) ?? null,
			removeItem: (key: string) => values.delete(key),
		} as unknown as Storage;
		Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
		globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ ticket: "event-ticket" })) as unknown as typeof fetch;
		useBotHostStore.setState({ connection: null, connectionState: "disconnected", connected: false });

		await useBotHostStore.getState().restoreConnection();
		expect(credentialStore.setCredential).toHaveBeenCalledWith(connection);
		expect(values.has("omp.bot-host.connection")).toBe(false);
		expect(useBotHostStore.getState().connection).toEqual(connection);
		await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
		expect(FakeWebSocket.instances[0]?.url).toContain("ticket=event-ticket");
		expect(FakeWebSocket.instances[0]?.url).not.toContain(connection.token);

		await useBotHostStore.getState().restoreConnection();
		expect(credentialStore.setCredential).toHaveBeenCalledTimes(1);
		expect(credentialStore.getCredential).not.toHaveBeenCalled();
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("shares one in-flight sync and releases the guard after it settles", async () => {
		const firstResponse = Promise.withResolvers<Response>();
		const fetchMock = vi.fn().mockReturnValueOnce(firstResponse.promise).mockResolvedValue(jsonResponse(bootstrap()));
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const firstSync = useBotHostStore.getState().sync();
		const overlappingSync = useBotHostStore.getState().sync();
		expect(fetchMock).toHaveBeenCalledTimes(1);

		firstResponse.resolve(jsonResponse(bootstrap()));
		await Promise.all([firstSync, overlappingSync]);
		await useBotHostStore.getState().sync();

		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("turns a JSON error body into an actionable Error message", async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(
				jsonResponse({ error: { message: "Pairing code is invalid." } }, 400),
			) as unknown as typeof fetch;

		await expect(useBotHostStore.getState().readClipboard("bot-1")).rejects.toThrow(
			"The server rejected the request (400). The server said: Pairing code is invalid.",
		);
	});

	it("ignores history from a bot that is no longer active", async () => {
		useBotHostStore.setState({ activeBotId: "bot-a", bots: [bot("bot-a"), bot("bot-b")] });
		const olderResponse = Promise.withResolvers<Response>();
		const activeResponse = Promise.withResolvers<Response>();
		const fetchMock = vi.fn().mockReturnValueOnce(olderResponse.promise).mockReturnValueOnce(activeResponse.promise);
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const olderLoad = useBotHostStore.getState().loadMessages("bot-a");
		useBotHostStore.setState({ activeBotId: "bot-b" });
		const activeLoad = useBotHostStore.getState().loadMessages("bot-b");
		const activeMessage = message("b-1", "bot-b", "current bot");

		activeResponse.resolve(jsonResponse({ messages: [activeMessage] }));
		await activeLoad;
		olderResponse.resolve(jsonResponse({ messages: [message("a-1", "bot-a", "stale bot")] }));
		await olderLoad;

		expect(useBotHostStore.getState().activeBotId).toBe("bot-b");
		expect(useBotHostStore.getState().messages["bot-b"]).toEqual([activeMessage]);
		expect(useBotHostStore.getState().messages["bot-a"]).toBeUndefined();
	});

	it("merges live messages and streaming into a late history response", async () => {
		const historyResponse = Promise.withResolvers<Response>();
		const historyStarted = Promise.withResolvers<void>();
		const fetchMock = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/pair")) return Promise.resolve(jsonResponse({ token: "test-token" }));
			if (url.endsWith("/api/events")) return Promise.resolve(jsonResponse({ ticket: "event-ticket" }));
			if (url.endsWith("/api/bootstrap")) return Promise.resolve(jsonResponse(bootstrap([bot("bot-1")])));
			if (url.endsWith("/computer"))
				return Promise.resolve(
					jsonResponse({
						computer: {
							botId: "bot-1",
							state: "running",
							containerId: "container-1",
							ip: "10.0.0.2",
							takeover: false,
						},
					}),
				);
			if (url.endsWith("/messages")) {
				historyStarted.resolve();
				return historyResponse.promise;
			}
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const connecting = useBotHostStore.getState().connect("https://bot.example/", " CODE ");
		await historyStarted.promise;
		const socket = FakeWebSocket.instances[0];
		const historicalMessage = message("history-1", "bot-1", "Earlier message");
		const liveMessage = message("live-1", "bot-1", "Live message", "assistant");
		socket.emit("message", JSON.stringify({ type: "message.created", message: liveMessage }));
		socket.emit(
			"message",
			JSON.stringify({ type: "message.delta", botId: "bot-1", runId: "run-1", delta: "Live stream" }),
		);

		historyResponse.resolve(jsonResponse({ messages: [historicalMessage] }));
		await connecting;

		expect(useBotHostStore.getState().messages["bot-1"]).toEqual([historicalMessage, liveMessage]);
		expect(useBotHostStore.getState().streaming["bot-1"]).toBe("Live stream");
	});

	it("creates one reconnect socket and ignores stale close events", async () => {
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		try {
			globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
				const url = String(input);
				if (url.endsWith("/api/pair")) return Promise.resolve(jsonResponse({ token: "test-token" }));
				if (url.endsWith("/api/events")) return Promise.resolve(jsonResponse({ ticket: "event-ticket" }));
				if (url.endsWith("/api/bootstrap")) return Promise.resolve(jsonResponse(bootstrap()));
				return Promise.reject(new Error(`Unexpected request: ${url}`));
			}) as unknown as typeof fetch;

			await useBotHostStore.getState().connect("https://bot.example", "CODE");
			const firstSocket = FakeWebSocket.instances[0];
			firstSocket.emit("close");
			firstSocket.emit("close");

			const reconnectCalls = setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 1000);
			expect(reconnectCalls).toHaveLength(1);
			const callIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 1000);
			const timer = setTimeoutSpy.mock.results[callIndex]?.value as ReturnType<typeof setTimeout>;
			clearTimeout(timer);
			const reconnect = reconnectCalls[0]?.[0];
			if (typeof reconnect !== "function") throw new Error("Reconnect timer was not scheduled.");
			reconnect();
			await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
			firstSocket.emit("close");
			expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 1000)).toHaveLength(1);
		} finally {
			setTimeoutSpy.mockRestore();
		}
	});

	it("applies live routine proposal events and posts confirmation decisions", async () => {
		const proposal: BotRoutineProposal = {
			id: "proposal-1",
			botId: "bot-1",
			runId: "run-1",
			action: "create",
			routineId: null,
			name: "Morning brief",
			prompt: "Summarize the inbox.",
			schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "UTC" },
			enabled: true,
			expectedUpdatedAt: null,
			state: "pending",
			createdAt: 1,
			resolvedAt: null,
			resultRoutineId: null,
			error: null,
		};
		globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/pair")) return Promise.resolve(jsonResponse({ token: "test-token" }));
			if (url.endsWith("/api/events")) return Promise.resolve(jsonResponse({ ticket: "event-ticket" }));
			if (url.endsWith("/api/bootstrap")) return Promise.resolve(jsonResponse(bootstrap([bot("bot-1")])));
			if (url.endsWith("/computer"))
				return Promise.resolve(
					jsonResponse({
						computer: {
							botId: "bot-1",
							state: "running",
							containerId: "container-1",
							ip: "10.0.0.2",
							takeover: false,
						},
					}),
				);
			if (url.endsWith("/messages")) return Promise.resolve(jsonResponse({ messages: [] }));
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		}) as unknown as typeof fetch;

		await useBotHostStore.getState().connect("https://bot.example", "CODE");
		const socket = FakeWebSocket.instances[0];
		socket?.emit("message", JSON.stringify({ type: "routineProposal.updated", proposal }));
		expect(useBotHostStore.getState().routineProposals).toEqual([proposal]);

		const applied = { ...proposal, state: "applied" as const, resolvedAt: 2, resultRoutineId: "routine-1" };
		const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ proposal: applied }));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		await useBotHostStore.getState().resolveRoutineProposal(proposal.id, true);

		expect(fetchMock).toHaveBeenCalledWith(
			"https://bot.example/api/routine-proposals/proposal-1/resolve",
			expect.objectContaining({ method: "POST", body: JSON.stringify({ approved: true }) }),
		);
		expect(useBotHostStore.getState().routineProposals).toEqual([applied]);
	});

	it("exposes UI actions for clearing errors and patching routines", async () => {
		const routine: BotRoutine = {
			id: "routine-1",
			botId: "bot-1",
			name: "Old name",
			prompt: "Check the server",
			schedule: { kind: "interval", everyMs: 60_000, anchor: 1 },
			enabled: true,
			nextRunAt: 2,
			createdAt: 1,
			updatedAt: 1,
		};
		const fetchMock = vi
			.fn()
			.mockResolvedValue(jsonResponse({ routine: { ...routine, name: "New name", enabled: false, updatedAt: 2 } }));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		useBotHostStore.setState({ error: "Failure", routines: [routine] });

		useBotHostStore.getState().clearError();
		const pending = useBotHostStore.getState().updateRoutine(routine.id, { name: "New name", enabled: false });

		expect(useBotHostStore.getState().error).toBeNull();
		expect(useBotHostStore.getState().routines).toEqual([
			{ ...routine, name: "New name", enabled: false, updatedAt: expect.any(Number) },
		]);
		await pending;
		expect(fetchMock).toHaveBeenCalledWith(
			"https://bot.example/api/routines/routine-1",
			expect.objectContaining({
				method: "PATCH",
				body: JSON.stringify({ name: "New name", enabled: false }),
			}),
		);
	});

	it("initializes local mode via IPC bridge, processes live tool/group events, and deduplicates optimistic sends", async () => {
		const listeners = new Set<(event: unknown) => void>();
		const emitLocalEvent = (event: unknown) => {
			for (const listener of listeners) listener(event);
		};
		const chief: BotProfile = {
			...bot("chief-1"),
			name: "Chief",
			isMain: true,
			avatarShape: "shield",
		};
		const botsBridge = {
			bootstrap: vi.fn(async () => ({
				bots: [chief],
				routines: [],
				routineProposals: [],
				runs: [],
				approvals: [],
				audit: [],
				groups: [
					{
						id: "group-1",
						name: "Squad",
						notice: "Daily sync",
						memberIds: [chief.id],
						adminBotId: chief.id,
						mode: "admin" as const,
						workDir: null,
						createdAt: 1,
						updatedAt: 1,
					},
				],
			})),
			loadMessages: vi.fn(async () => []),
			loadGroupMessages: vi.fn(async () => []),
			sendMessage: vi.fn(async () => ({
				id: "run-1",
				botId: chief.id,
				routineId: null,
				trigger: "message" as const,
				state: "running" as const,
				createdAt: 10,
				startedAt: 10,
				endedAt: null,
				error: null,
			})),
			dockerStatus: vi.fn(async () => ({
				available: false,
				running: false,
				runtime: null,
				hostUrl: null,
				pairingCode: null,
				imageReady: false,
				error: null,
			})),
			onEvent: vi.fn((cb: (event: unknown) => void) => {
				listeners.add(cb);
				return () => {
					listeners.delete(cb);
				};
			}),
		};
		globalThis.window = {
			omp: { botHost: credentialStore, bots: botsBridge },
		} as unknown as Window & typeof globalThis;

		await useBotHostStore.getState().restoreConnection();
		expect(useBotHostStore.getState().hostMode).toBe("local");
		expect(useBotHostStore.getState().bots).toHaveLength(1);
		expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: chief.id });

		// Optimistic message added right away, then replaced without duplication on message.created
		await useBotHostStore.getState().sendMessage(chief.id, "Run health check");
		expect(useBotHostStore.getState().messages[chief.id]).toHaveLength(1);
		expect(useBotHostStore.getState().messages[chief.id]?.[0]?.id).toMatch(/^optimistic:/);

		emitLocalEvent({
			type: "message.created",
			message: {
				id: "msg-user-1",
				botId: chief.id,
				runId: "run-1",
				role: "user",
				source: "chat",
				content: "Run health check",
				createdAt: Date.now(),
			},
		});
		expect(useBotHostStore.getState().messages[chief.id]).toHaveLength(1);
		expect(useBotHostStore.getState().messages[chief.id]?.[0]?.id).toBe("msg-user-1");

		// Tool started / ended events update toolSteps and workingPhrases
		emitLocalEvent({
			type: "tool.started",
			botId: chief.id,
			runId: "run-1",
			toolId: "step-1",
			toolName: "read",
			args: { path: "package.json" },
		});
		expect(useBotHostStore.getState().toolSteps["run-1"]).toHaveLength(1);
		expect(useBotHostStore.getState().workingPhrases[chief.id]).toContain("read");

		emitLocalEvent({
			type: "tool.ended",
			botId: chief.id,
			runId: "run-1",
			toolId: "step-1",
			toolName: "read",
			ok: true,
			outputPreview: "40 lines",
		});
		expect(useBotHostStore.getState().toolSteps["run-1"]?.[0]?.state).toBe("succeeded");

		// Group message event updates groupMessages
		emitLocalEvent({
			type: "group.message.created",
			message: {
				id: "gm-1",
				groupId: "group-1",
				runId: null,
				senderKind: "bot",
				senderBotId: chief.id,
				content: "All checks green.",
				mentions: [],
				intent: "visible",
				createdAt: 20,
			},
		});
		expect(useBotHostStore.getState().groupMessages["group-1"]).toHaveLength(1);
	});

	it("preserves run-grouped message ordering on loadMessages and updates approvals optimistically", async () => {
		const botA = bot("bot-1");
		const m1 = { ...message("m1", "bot-1", "Turn 1 user", "user"), runId: "r1", createdAt: 100 };
		const m2 = { ...message("m2", "bot-1", "Turn 1 reply", "assistant"), runId: "r1", createdAt: 300 };
		const m3 = { ...message("m3", "bot-1", "Turn 2 user", "user"), runId: "r2", createdAt: 200 };

		const resolveDeferred = Promise.withResolvers<Response>();
		globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/messages")) return Promise.resolve(jsonResponse({ messages: [m1, m2, m3] }));
			if (url.endsWith("/resolve")) return resolveDeferred.promise;
			return Promise.reject(new Error(`Unexpected URL: ${url}`));
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			activeBotId: "bot-1",
			activeTarget: { kind: "bot", id: "bot-1" },
			bots: [botA],
			approvals: [
				{
					id: "apr-1",
					botId: "bot-1",
					runId: "r1",
					title: "Run shell command",
					body: "ls -la",
					options: ["Allow", "Deny"],
					state: "pending",
					createdAt: 1,
					resolvedAt: null,
				},
			],
		});

		await useBotHostStore.getState().loadMessages("bot-1");
		expect(useBotHostStore.getState().messages["bot-1"]?.map(m => m.id)).toEqual(["m1", "m2", "m3"]);

		const approving = useBotHostStore.getState().resolveApproval("apr-1", true);
		expect(useBotHostStore.getState().approvals[0]?.state).toBe("approved");
		resolveDeferred.resolve(jsonResponse({ ok: true }));
		await approving;
	});

	it("preserves active streaming on queued run events and clears both streaming and groupStreaming on terminal failure", async () => {
		const listeners = new Set<(event: unknown) => void>();
		const emitLocalEvent = (event: unknown) => {
			for (const listener of listeners) listener(event);
		};
		const chief = { ...bot("chief-1"), name: "Chief", isMain: true };
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([chief])),
					loadMessages: vi.fn(async () => []),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: (cb: (event: unknown) => void) => {
						listeners.add(cb);
						return () => listeners.delete(cb);
					},
				},
			},
		};

		await useBotHostStore.getState().switchHostMode("local");

		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "r1",
				botId: chief.id,
				routineId: null,
				trigger: "message",
				state: "running",
				createdAt: 10,
				startedAt: 10,
				endedAt: null,
				error: null,
			},
		});
		emitLocalEvent({ type: "message.delta", botId: chief.id, runId: "r1", delta: "Streaming now" });
		emitLocalEvent({ type: "group.delta", groupId: "grp-1", botId: chief.id, runId: "r1", delta: "Group stream" });

		// A queued follow-up run must NOT wipe active streaming or working phrase
		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "r2",
				botId: chief.id,
				routineId: null,
				trigger: "message",
				state: "queued",
				createdAt: 20,
				startedAt: null,
				endedAt: null,
				error: null,
			},
		});
		expect(useBotHostStore.getState().streaming[chief.id]).toBe("Streaming now");
		expect(useBotHostStore.getState().groupStreaming["grp-1"]?.[chief.id]).toBe("Group stream");
		expect(useBotHostStore.getState().workingPhrases[chief.id]).toBe("Thinking…");

		// When the active run fails and no other running run exists, both DM and group streams clear
		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "r1",
				botId: chief.id,
				routineId: null,
				trigger: "message",
				state: "failed",
				createdAt: 10,
				startedAt: 10,
				endedAt: 30,
				error: "Boom",
			},
		});
		expect(useBotHostStore.getState().streaming[chief.id]).toBeUndefined();
		expect(useBotHostStore.getState().groupStreaming["grp-1"]?.[chief.id]).toBeUndefined();
	});

	it("tracks unread messages while Bots is closed, surfaces toast notifications, and clears partial stream on retry", async () => {
		const listeners = new Set<(event: unknown) => void>();
		const emitLocalEvent = (event: unknown) => {
			for (const listener of listeners) listener(event);
		};
		const chief = { ...bot("chief-1"), name: "Chief", isMain: true };
		useUiStore.setState({ botsOpen: false, notifications: false });
		useToastStore.setState({ toasts: [] });
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: credentialStore,
				bots: {
					bootstrap: vi.fn(async () => bootstrap([chief])),
					loadMessages: vi.fn(async () => []),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: (cb: (event: unknown) => void) => {
						listeners.add(cb);
						return () => listeners.delete(cb);
					},
				},
			},
		};

		await useBotHostStore.getState().switchHostMode("local");
		expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: chief.id });

		// Even though Chief is the activeTarget, Bots window is closed — incoming reply MUST count as unread and push a toast.
		emitLocalEvent({
			type: "message.created",
			message: {
				id: "m-unread-1",
				botId: chief.id,
				runId: "r-unread",
				role: "assistant",
				content: "Deploy finished cleanly.",
				createdAt: Date.now(),
			},
		});
		expect(useBotHostStore.getState().unreadCounts[`bot:${chief.id}`]).toBe(1);
		expect(useToastStore.getState().toasts.some(toast => toast.message.includes("Deploy finished cleanly."))).toBe(
			true,
		);

		useBotHostStore.getState().clearActiveUnread();
		expect(useBotHostStore.getState().unreadCounts[`bot:${chief.id}`]).toBeUndefined();

		// Retry update clears stale partial stream and updates working phrase
		emitLocalEvent({ type: "message.delta", botId: chief.id, runId: "r-retry", delta: "Broken partial" });
		expect(useBotHostStore.getState().streaming[chief.id]).toBe("Broken partial");
		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "r-retry",
				botId: chief.id,
				routineId: null,
				trigger: "message",
				state: "running",
				createdAt: 100,
				startedAt: 100,
				endedAt: null,
				error: null,
				retryAttempt: 1,
				retryMaxAttempts: 3,
				retryReason: "503 Service Unavailable",
			},
		});
		expect(useBotHostStore.getState().streaming[chief.id]).toBeUndefined();
		expect(useBotHostStore.getState().workingPhrases[chief.id]).toContain("1/3");
	});

	it("hydrates unreadCounts from targetSummaries, skips punctuation stubs, notifies on viewCard/failures with clickable toast, and clears group unread on deletion", async () => {
		const listeners = new Set<(event: unknown) => void>();
		const emitLocalEvent = (event: unknown) => {
			for (const listener of listeners) listener(event);
		};
		const chief = { ...bot("chief-1"), name: "Chief", isMain: true };
		const ops = { ...bot("ops-1"), name: "Ops" };
		const markRead = vi.fn(async () => {});
		useUiStore.setState({ botsOpen: false, notifications: false });
		useToastStore.setState({ toasts: [] });
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: credentialStore,
				bots: {
					bootstrap: vi.fn(async () => ({
						...bootstrap([chief, ops]),
						groups: [
							{
								id: "grp-del",
								name: "Temp Room",
								notice: "",
								memberIds: [chief.id, ops.id],
								adminBotId: chief.id,
								mode: "admin" as const,
								workDir: null,
								createdAt: 1,
								updatedAt: 1,
							},
						],
						targetSummaries: {
							[`bot:${ops.id}`]: {
								lastMessageAt: 500,
								lastPreview: "Nightly audit finished",
								unreadCount: 3,
								lastReadAt: 100,
							},
							"group:grp-del": {
								lastMessageAt: 600,
								lastPreview: "Group ping",
								unreadCount: 2,
								lastReadAt: 100,
							},
						},
					})),
					loadMessages: vi.fn(async () => []),
					loadGroupMessages: vi.fn(async () => []),
					markRead,
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: (cb: (event: unknown) => void) => {
						listeners.add(cb);
						return () => listeners.delete(cb);
					},
				},
			},
		};

		await useBotHostStore.getState().switchHostMode("local");
		expect(useBotHostStore.getState().unreadCounts[`bot:${ops.id}`]).toBe(3);
		expect(useBotHostStore.getState().unreadCounts["group:grp-del"]).toBe(2);

		// Punctuation-only assistant stub must NOT increment unread or trigger a toast.
		emitLocalEvent({
			type: "message.created",
			message: {
				id: "m-stub",
				botId: ops.id,
				runId: "r-stub",
				role: "assistant",
				content: "...",
				createdAt: 700,
			},
		});
		expect(useBotHostStore.getState().unreadCounts[`bot:${ops.id}`]).toBe(3);
		expect(useToastStore.getState().toasts).toHaveLength(0);

		// viewCard-only assistant message (empty content) MUST increment unread and push a clickable toast.
		emitLocalEvent({
			type: "message.created",
			message: {
				id: "m-card",
				botId: ops.id,
				runId: "r-card",
				role: "assistant",
				content: "",
				viewCard: { id: "vc-1", kind: "table", title: "Disk Report", spec: {} },
				createdAt: 800,
			},
		});
		expect(useBotHostStore.getState().unreadCounts[`bot:${ops.id}`]).toBe(4);
		const cardToast = useToastStore.getState().toasts.find(item => item.message.includes("Disk Report"));
		expect(cardToast).toBeDefined();
		expect(typeof cardToast?.onClick).toBe("function");

		// Failed run records failedAttention and pushes a clickable error toast that routes to that bot.
		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "r-fail",
				botId: ops.id,
				routineId: null,
				trigger: "message",
				state: "failed",
				createdAt: 900,
				startedAt: 900,
				endedAt: 950,
				error: "Upstream 503",
			},
		});
		expect(useBotHostStore.getState().failedAttention[`bot:${ops.id}`]).toBe("r-fail");
		const errorToast = useToastStore.getState().toasts.find(item => item.message.includes("Upstream 503"));
		expect(errorToast).toBeDefined();
		errorToast?.onClick?.();
		expect(useUiStore.getState().botsOpen).toBe(true);
		expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: ops.id });
		expect(useBotHostStore.getState().failedAttention[`bot:${ops.id}`]).toBeUndefined();

		// Deleting a group clears its ghost unread count cleanly.
		emitLocalEvent({ type: "group.deleted", groupId: "grp-del" });
		expect(useBotHostStore.getState().unreadCounts["group:grp-del"]).toBeUndefined();
	});

	it("rolls back optimistic updateRoutine on backend failure and sets unread divider on cold switch", async () => {
		const chief = { ...bot("chief-1"), name: "Chief", isMain: true };
		const ops = { ...bot("ops-1"), name: "Ops" };
		const routine: BotRoutine = {
			id: "routine-rb",
			botId: chief.id,
			name: "Original",
			prompt: "Check",
			schedule: { kind: "interval", everyMs: 60_000, anchor: 1 },
			enabled: true,
			nextRunAt: 2,
			createdAt: 1,
			updatedAt: 1,
		};
		const loadedOpsMsgs: BotMessage[] = [
			{ id: "m-old", botId: ops.id, runId: null, role: "assistant", content: "Earlier", createdAt: 50 },
			{ id: "m-new-1", botId: ops.id, runId: "r-new", role: "assistant", content: "Fresh alert", createdAt: 200 },
		];
		const loadMessages = vi.fn(async (botId: string) => (botId === ops.id ? loadedOpsMsgs : []));
		const markRead = vi.fn(async () => undefined);
		const updateRoutine = vi.fn(async () => {
			throw new Error("Invalid schedule");
		});
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => ({
						...bootstrap([chief, ops]),
						routines: [routine],
						targetSummaries: {
							[`bot:${ops.id}`]: {
								lastMessageAt: 200,
								lastPreview: "Fresh alert",
								unreadCount: 1,
								lastReadAt: 100,
							},
						},
					})),
					loadMessages,
					loadGroupMessages: vi.fn(async () => []),
					markRead,
					updateRoutine,
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: () => () => {},
				},
			},
		};

		await useBotHostStore.getState().switchHostMode("local");

		// Failed updateRoutine must throw AND roll back optimistic name edit.
		await expect(useBotHostStore.getState().updateRoutine(routine.id, { name: "Bad Edit" })).rejects.toThrow(
			/Invalid schedule/,
		);
		expect(useBotHostStore.getState().routines[0]?.name).toBe("Original");

		// Cold-switching to unread bot-ops sets unreadDividerMessageIdByTarget once loadMessages resolves and zeroes summary unreadCount.
		useBotHostStore.getState().setActiveTarget({ kind: "bot", id: ops.id });
		expect(useBotHostStore.getState().targetSummaries[`bot:${ops.id}`]?.unreadCount).toBe(0);
		await useBotHostStore.getState().loadMessages(ops.id);
		expect(useBotHostStore.getState().unreadDividerMessageIdByTarget[`bot:${ops.id}`]).toBe("m-new-1");
	});

	it("preserves paginated older history in mergeMessages/mergeGroupMessages and matches optimistic sends by clientMessageId", () => {
		const older: BotMessage = { id: "m-1", botId: "b1", runId: null, role: "user", content: "Old", createdAt: 10 };
		const mid: BotMessage = { id: "m-2", botId: "b1", runId: null, role: "assistant", content: "Mid", createdAt: 20 };
		const optimistic: BotMessage = {
			id: "optimistic:cid-1",
			clientMessageId: "cid-1",
			botId: "b1",
			runId: null,
			role: "user",
			content: "Same text",
			createdAt: 30,
		};
		const persisted: BotMessage = {
			id: "m-3",
			clientMessageId: "cid-1",
			botId: "b1",
			runId: "r-3",
			role: "user",
			content: "Same text",
			createdAt: 31,
		};
		const merged = mergeMessages([older, mid, optimistic], [mid, persisted]);
		expect(merged.map(m => m.id)).toEqual(["m-1", "m-2", "m-3"]);

		const gOld: BotGroupMessage = {
			id: "g-1",
			groupId: "grp",
			runId: null,
			senderKind: "user",
			senderBotId: null,
			content: "Earlier group msg",
			mentions: [],
			intent: "visible",
			createdAt: 10,
		};
		const gMid: BotGroupMessage = {
			...gOld,
			id: "g-2",
			content: "Window start",
			createdAt: 20,
		};
		const gOpt: BotGroupMessage = {
			...gOld,
			id: "optimistic:gcid-9",
			clientMessageId: "gcid-9",
			content: "Hello team",
			createdAt: 30,
		};
		const gNew: BotGroupMessage = {
			...gOld,
			id: "g-3",
			clientMessageId: "gcid-9",
			content: "Hello team",
			createdAt: 31,
		};
		expect(mergeGroupMessages([gOld, gMid, gOpt], [gMid, gNew]).map(m => m.id)).toEqual(["g-1", "g-2", "g-3"]);
	});

	it("downgrades smart-auto to workspace-auto on legacy remote hosts and revokes draft blob URLs on clear", async () => {
		const fetchMock = vi
			.fn()
			.mockImplementation(async () =>
				jsonResponse({ bot: bot("b1"), settings: { defaultApprovalMode: "workspace-auto" } }),
			);
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connectionState: "connected",
				connected: true,
				hostVersion: "1",
				hostCapabilities: [],
				bots: [bot("b1")],
			});

			await useBotHostStore.getState().updateBot("b1", { approvalMode: "smart-auto" });
			const botPatchBody = JSON.parse(
				String((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.body ?? "{}"),
			) as {
				approvalMode?: string;
			};
			expect(botPatchBody.approvalMode).toBe("workspace-auto");

			await useBotHostStore.getState().updateWorkspaceSettings({ defaultApprovalMode: "smart-auto" });
			const wsPatchBody = JSON.parse(
				String((fetchMock.mock.calls[1]?.[1] as RequestInit | undefined)?.body ?? "{}"),
			) as {
				defaultApprovalMode?: string;
			};
			expect(wsPatchBody.defaultApprovalMode).toBe("ask");

			useBotHostStore.getState().setTargetDraft("bot:b1", {
				text: "draft",
				attachments: [
					{
						id: "att-1",
						kind: "image",
						name: "shot.png",
						mimeType: "image/png",
						size: 100,
						previewUrl: "blob:https://bot.example/abc-123",
					},
				],
			});
			useBotHostStore.getState().clearTargetDraft("bot:b1");
			expect(revokeSpy).toHaveBeenCalledWith("blob:https://bot.example/abc-123");
		} finally {
			revokeSpy.mockRestore();
		}
	});

	it("clears pendingOAuth in finally on thrown reauth errors, tracks removedConnectorKeys, and drops stale searchConnectors responses", async () => {
		const slowA = Promise.withResolvers<{
			query: string;
			items: Array<{
				itemType: "mcp";
				id: string;
				name: string;
				status: "connected";
				installed: true;
				enabled: true;
			}>;
			connectedCount: number;
			installedPluginCount: number;
			marketplaceCount: number;
		}>();
		const fastB = Promise.withResolvers<{
			query: string;
			items: Array<{
				itemType: "mcp";
				id: string;
				name: string;
				status: "connected";
				installed: true;
				enabled: true;
			}>;
			connectedCount: number;
			installedPluginCount: number;
			marketplaceCount: number;
		}>();

		const searchConnectors = vi.fn(async (_q?: string, opts?: { botId?: string }) =>
			opts?.botId === "bot-a" ? await slowA.promise : await fastB.promise,
		);
		const runConnectorAction = vi.fn(async (input: { action: string; id: string }) => {
			if (input.action === "reauth") {
				throw new Error("Reauth timed out");
			}
			return { ok: true, message: "Removed", itemType: "mcp" as const };
		});
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: { searchConnectors, runConnectorAction },
			},
		};

		useBotHostStore.setState({
			hostMode: "local",
			connection: null,
			connectorSnapshot: null,
			connectorSnapshotBotId: null,
			connectorItemsByKey: {},
			removedConnectorKeys: {},
			busyConnectorKey: null,
			pendingOAuth: {
				requestId: "req-timeout",
				botId: "bot-a",
				connectorId: "slack",
				title: "Authorize Slack",
			},
		});

		// 1. Thrown reauth error clears pendingOAuth and busyConnectorKey in finally
		await expect(
			useBotHostStore.getState().runConnectorAction({ itemType: "mcp", action: "reauth", id: "slack" }, "bot-a"),
		).rejects.toThrow("Reauth timed out");
		expect(useBotHostStore.getState().pendingOAuth).toBeNull();
		expect(useBotHostStore.getState().busyConnectorKey).toBeNull();

		// 2. Out-of-order searchConnectors drops stale bot-a response after bot-b completes
		const pA = useBotHostStore.getState().searchConnectors("", { botId: "bot-a", limit: 500 });
		const pB = useBotHostStore.getState().searchConnectors("", { botId: "bot-b", limit: 500 });
		fastB.resolve({
			query: "",
			items: [{ itemType: "mcp", id: "beta", name: "beta", status: "connected", installed: true, enabled: true }],
			connectedCount: 1,
			installedPluginCount: 0,
			marketplaceCount: 1,
		});
		await pB;
		slowA.resolve({
			query: "",
			items: [{ itemType: "mcp", id: "alpha", name: "alpha", status: "connected", installed: true, enabled: true }],
			connectedCount: 1,
			installedPluginCount: 0,
			marketplaceCount: 1,
		});
		await pA;
		expect(useBotHostStore.getState().connectorSnapshotBotId).toBe("bot-b");
		expect(useBotHostStore.getState().connectorSnapshot?.items.map(i => i.id)).toEqual(["beta"]);

		// 3. remove_mcp marks removedConnectorKeys for bot-b
		await useBotHostStore
			.getState()
			.runConnectorAction({ itemType: "mcp", action: "remove_mcp", id: "beta" }, "bot-b");
		expect(useBotHostStore.getState().removedConnectorKeys["mcp:beta"]).toBe(true);
		expect(useBotHostStore.getState().connectorItemsByKey["mcp:beta"]).toBeUndefined();
	});

	it("derives connecting (never connected/authorized) when the action result carries no item or status", () => {
		const existing: BotConnectorItem = {
			itemType: "mcp",
			id: "slack",
			name: "slack",
			transport: "http",
			status: "disconnected",
			authState: "required",
			installed: true,
			enabled: true,
		};
		const res: BotConnectorActionResult = { ok: true, message: "started" };
		const connected = deriveConnectorItemAfterAction(
			existing,
			{ itemType: "mcp", action: "connect", id: "slack" },
			res,
		);
		expect(connected?.status).toBe("connecting");
		const reauthed = deriveConnectorItemAfterAction(
			existing,
			{ itemType: "mcp", action: "reauth", id: "slack" },
			res,
		);
		expect(reauthed?.status).toBe("connecting");
		expect(reauthed?.authState).toBe("required");
	});

	it("keeps a warm connector cache when a passive search returns an empty snapshot", async () => {
		const cachedItem: BotConnectorItem = {
			itemType: "mcp",
			id: "slack",
			name: "slack",
			transport: "http",
			status: "connected",
			installed: true,
			enabled: true,
		};
		const searchConnectors = vi.fn(async () => ({
			query: "",
			items: [],
			connectedCount: 0,
			installedPluginCount: 0,
			marketplaceCount: 0,
		}));
		(globalThis as Record<string, unknown>).window = { omp: { bots: { searchConnectors } } };
		useBotHostStore.setState({
			hostMode: "local",
			connection: null,
			connectorSnapshotBotId: "bot-a",
			connectorSnapshot: {
				query: "",
				items: [cachedItem],
				connectedCount: 1,
				installedPluginCount: 0,
				marketplaceCount: 0,
			},
			connectorItemsByKey: { [connectorItemKey("mcp", "slack")]: cachedItem },
		});

		const snap = await useBotHostStore.getState().searchConnectors("", { botId: "bot-a" });
		expect(snap.items).toEqual([]);
		const state = useBotHostStore.getState();
		expect(state.connectorSnapshot?.items.map(item => item.id)).toEqual(["slack"]);
		expect(state.connectorSnapshotBotId).toBe("bot-a");
		expect(state.connectorItemsByKey[connectorItemKey("mcp", "slack")]).toBeDefined();
		expect(state.connectorsLoading).toBe(false);
		expect(state.connectorsError).toBeNull();
	});

	it("dispatches omp:connectors-updated on mutations/events (not test) and clears pendingOAuth on WS close/resync", async () => {
		const dispatched: string[] = [];
		const listeners = new Set<(event: unknown) => void>();
		const runConnectorAction = vi.fn(async (input: { action: string }) => ({
			ok: true,
			message: `ok:${input.action}`,
		}));
		const chief = { ...bot("chief-1"), name: "Chief", isMain: true };
		(globalThis as Record<string, unknown>).window = {
			dispatchEvent: vi.fn((evt: Event) => {
				dispatched.push(evt.type);
				return true;
			}),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([chief])),
					loadMessages: vi.fn(async () => []),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					runConnectorAction,
					onEvent: (cb: (event: unknown) => void) => {
						listeners.add(cb);
						return () => listeners.delete(cb);
					},
				},
			},
		};

		await useBotHostStore.getState().switchHostMode("local");

		// Read-only test action must NOT dispatch omp:connectors-updated
		await useBotHostStore.getState().runConnectorAction({ itemType: "mcp", action: "test", id: "slack" }, chief.id);
		expect(dispatched).toEqual([]);

		// Mutating action dispatches omp:connectors-updated
		await useBotHostStore
			.getState()
			.runConnectorAction({ itemType: "mcp", action: "connect", id: "slack" }, chief.id);
		expect(dispatched).toEqual(["omp:connectors-updated"]);

		// Backend connectors.updated event dispatches omp:connectors-updated
		for (const listener of listeners) {
			listener({
				type: "connectors.updated",
				botId: chief.id,
				removedId: "slack",
				itemType: "mcp",
				action: "remove_mcp",
			});
		}
		expect(dispatched).toEqual(["omp:connectors-updated", "omp:connectors-updated"]);

		// Remote WS close and resync_required clear stale pendingOAuth
		const originalWebSocket = globalThis.WebSocket;
		const wsHandlers = new Map<string, Array<(event: { data?: string }) => void>>();
		class FakeWebSocket {
			addEventListener(type: string, handler: (event: { data?: string }) => void) {
				const list = wsHandlers.get(type) ?? [];
				list.push(handler);
				wsHandlers.set(type, list);
			}
			close() {}
		}
		globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/pair")) return jsonResponse({ token: "tok-1" });
			if (url.endsWith("/api/bootstrap")) return jsonResponse(bootstrap([chief]));
			if (url.endsWith("/api/events")) return jsonResponse({ ticket: "ticket-1" });
			if (url.endsWith("/messages")) return jsonResponse({ messages: [] });
			return jsonResponse({});
		}) as unknown as typeof fetch;

		try {
			await useBotHostStore.getState().connect("http://127.0.0.1:4199", "PAIR-123", "remote");
			useBotHostStore.setState({
				pendingOAuth: {
					requestId: "req-ws-1",
					botId: chief.id,
					connectorId: "slack",
					title: "Authorize Slack",
				},
			});
			for (const h of wsHandlers.get("message") ?? []) {
				h({ data: JSON.stringify({ type: "resync_required" }) });
			}
			expect(useBotHostStore.getState().pendingOAuth).toBeNull();

			useBotHostStore.setState({
				pendingOAuth: {
					requestId: "req-ws-2",
					botId: chief.id,
					connectorId: "slack",
					title: "Authorize Slack",
				},
			});
			for (const h of wsHandlers.get("close") ?? []) {
				h({});
			}
			expect(useBotHostStore.getState().pendingOAuth).toBeNull();
			expect(useBotHostStore.getState().connectionState).toBe("reconnecting");
		} finally {
			useBotHostStore.getState().disconnect();
			globalThis.WebSocket = originalWebSocket;
		}
	});

	it("connectSavedRemoteHost stays connecting until verified and aborts immediately on disconnect", async () => {
		const fetchStarted = Promise.withResolvers<void>();
		let capturedSignal: AbortSignal | undefined;
		const previousWindow = (globalThis as Record<string, unknown>).window;
		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				botHost: {
					selectSavedHost: vi.fn(async () => ({
						baseUrl: "http://100.90.162.47:8080",
						token: "saved-tok",
					})),
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};
		globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			capturedSignal = init?.signal ?? undefined;
			fetchStarted.resolve();
			const deferred = Promise.withResolvers<Response>();
			capturedSignal?.addEventListener("abort", () => deferred.reject(new Error("aborted")), { once: true });
			return deferred.promise;
		}) as unknown as typeof fetch;

		try {
			const connectPromise = useBotHostStore.getState().connectSavedRemoteHost("host-dead");
			await fetchStarted.promise;

			// Must NOT optimistically report connected before the remote server responds.
			expect(useBotHostStore.getState().connected).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("connecting");
			expect(useBotHostStore.getState().hostBootstrapLoaded).toBe(false);

			// Disconnecting aborts the hanging fetch immediately and settles connect cleanly.
			useBotHostStore.getState().disconnect();
			expect(capturedSignal?.aborted).toBe(true);
			await connectPromise;
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");
			expect(useBotHostStore.getState().connection).toBeNull();
		} finally {
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("builds deduplicated candidate URLs, preserves active session on dead host switch, and fails over to alternate route", async () => {
		expect(
			buildCandidateHostUrls({
				baseUrl: "https://expired.trycloudflare.com/",
				publicUrl: "https://bots.example.com",
				sshHost: "100.90.162.47",
				hostPort: 8080,
			}),
		).toEqual(["https://expired.trycloudflare.com", "https://bots.example.com", "http://100.90.162.47:8080"]);
		expect(
			buildCandidateHostUrls({
				baseUrl: "http://[::1]:4195",
				sshHost: "::1",
				hostPort: 4195,
			}),
		).toEqual(["http://[::1]:4195"]);

		const chief = bot("chief");
		const commitSpy = vi.fn();
		const previousWindow = (globalThis as Record<string, unknown>).window;
		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				botHost: {
					selectSavedHost: vi.fn(async (id: string, options?: { commit?: boolean }) => {
						if (options?.commit !== false) commitSpy(id);
						if (id === "dead") {
							return {
								baseUrl: "http://100.90.162.99:8080",
								token: "tok-dead",
								host: {
									id: "dead",
									name: "Dead Host",
									baseUrl: "http://100.90.162.99:8080",
									lastConnectedAt: 1,
								},
							};
						}
						return {
							baseUrl: "https://expired.trycloudflare.com",
							token: "tok-failover",
							host: {
								id: "mac-mini",
								name: "Mac Mini",
								baseUrl: "https://expired.trycloudflare.com",
								sshHost: "100.90.162.47",
								hostPort: 8080,
								lastConnectedAt: 2,
							},
						};
					}),
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		// 1. Live local session MUST stay intact when switching to an unreachable saved host.
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief],
			activeBotId: chief.id,
		});
		globalThis.fetch = vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;

		try {
			await expect(useBotHostStore.getState().connectSavedRemoteHost("dead")).rejects.toThrow("ECONNREFUSED");
			expect(commitSpy).not.toHaveBeenCalled();
			expect(useBotHostStore.getState().hostMode).toBe("local");
			expect(useBotHostStore.getState().connected).toBe(true);
			expect(useBotHostStore.getState().bots).toEqual([chief]);
			expect(useBotHostStore.getState().switchingHostId).toBeNull();

			// 2. When primary tunnel URL is dead, seamlessly fail over to http://sshHost:hostPort and reuse ticket.
			const eventsCalls: string[] = [];
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.startsWith("https://expired.trycloudflare.com/")) {
					throw new Error("tunnel down");
				}
				if (url === "http://100.90.162.47:8080/api/events") {
					eventsCalls.push(url);
					return jsonResponse({ ticket: "ticket-fallback" });
				}
				if (url === "http://100.90.162.47:8080/api/bootstrap") {
					return jsonResponse(bootstrap([chief]));
				}
				if (url.endsWith("/messages")) return jsonResponse({ messages: [] });
				if (url.endsWith("/computer"))
					return jsonResponse({ computer: { botId: chief.id, state: "running", takeover: false } });
				return jsonResponse({});
			}) as unknown as typeof fetch;

			await useBotHostStore.getState().connectSavedRemoteHost("mac-mini");
			expect(commitSpy).toHaveBeenCalledWith("mac-mini");
			expect(useBotHostStore.getState().hostMode).toBe("remote");
			expect(useBotHostStore.getState().connected).toBe(true);
			expect(useBotHostStore.getState().connection?.baseUrl).toBe("http://100.90.162.47:8080");
			// Reuses the pre-fetched ticket — only 1 /api/events call!
			expect(eventsCalls).toHaveLength(1);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("surfaces post-commit failures in connect() and connectSavedRemoteHost() instead of swallowing them (F-P0-1)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const setCredential = vi.fn<() => Promise<void>>(async () => {
			throw new Error("Keychain locked");
		});
		const selectSavedHost = vi.fn(async (_id: string, opts?: { commit?: boolean }) => {
			if (opts?.commit === false) {
				return {
					baseUrl: "https://remote.example.com",
					token: "tok-saved",
					host: {
						id: "h1",
						name: "Remote 1",
						baseUrl: "https://remote.example.com",
						lastConnectedAt: 1,
					},
				};
			}
			throw new Error("Failed to commit saved host");
		});
		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				botHost: {
					setCredential,
					selectSavedHost,
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};
		try {
			// Case 1: connect() fails in writeSecureConnection after /api/pair commits.
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).endsWith("/api/pair")) return jsonResponse({ token: "paired-tok" });
				return jsonResponse({});
			}) as unknown as typeof fetch;

			await expect(useBotHostStore.getState().connect("https://remote.example.com", "123456")).rejects.toThrow(
				"Keychain locked",
			);
			expect(useBotHostStore.getState().connecting).toBe(false);
			expect(useBotHostStore.getState().connected).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");
			expect(useBotHostStore.getState().error).toBe("Keychain locked");

			// Case 2: connect() commits and writes credential, then connectSocket() returns false (event ticket fails).
			setCredential.mockImplementationOnce(async () => {});
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.endsWith("/api/pair")) return jsonResponse({ token: "paired-tok-2" });
				if (url.endsWith("/api/events")) return new Response("Unauthorized", { status: 401 });
				return jsonResponse({});
			}) as unknown as typeof fetch;

			await expect(useBotHostStore.getState().connect("https://remote.example.com", "123456")).rejects.toThrow(
				/401/,
			);
			expect(useBotHostStore.getState().connecting).toBe(false);
			expect(useBotHostStore.getState().connected).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");
			expect(useBotHostStore.getState().error).toMatch(/401/);

			// Case 3: connectSavedRemoteHost() fails on selectSavedHost(id, { commit: true }) post-commit.
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).endsWith("/api/events")) return jsonResponse({ ticket: "ws-ticket" });
				return jsonResponse({});
			}) as unknown as typeof fetch;

			await expect(useBotHostStore.getState().connectSavedRemoteHost("h1")).rejects.toThrow(
				"Failed to commit saved host",
			);
			expect(useBotHostStore.getState().connecting).toBe(false);
			expect(useBotHostStore.getState().connected).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");
			expect(useBotHostStore.getState().error).toBe("Failed to commit saved host");
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("matches saved hosts across failover URLs in removeSavedRemoteHost, sync backfill, and upgradeRemoteHost (F-P0-2)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const updateSavedHost = vi.fn(async (_id: string, patch: Record<string, unknown>) => [
			{
				id: "h-failover",
				name: "Mac Mini",
				baseUrl: "https://dead.trycloudflare.com",
				sshHost: "100.64.0.10",
				hostPort: 8080,
				backend: (patch.backend as "native" | "docker" | undefined) ?? null,
				hostVersion: (patch.hostVersion as string | undefined) ?? null,
				lastConnectedAt: 1,
			},
		]);
		const removeSavedHost = vi.fn(async () => []);
		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				botHost: {
					updateSavedHost,
					removeSavedHost,
					clearCredential: vi.fn(async () => {}),
				},
			},
		};
		try {
			const chief = bot("chief");
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "http://100.64.0.10:8080", token: "tok" },
				hostCapabilities: ["host-upgrade"],
				savedRemoteHosts: [
					{
						id: "h-failover",
						name: "Mac Mini",
						baseUrl: "https://dead.trycloudflare.com",
						sshHost: "100.64.0.10",
						hostPort: 8080,
						lastConnectedAt: 1,
					},
				],
			});

			// 1. sync() backfills backend & hostVersion onto the matched saved host via sshHost:hostPort.
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.endsWith("/api/bootstrap")) {
					return jsonResponse({
						...bootstrap([chief]),
						capabilities: ["host-upgrade"],
						hostBackend: "native",
						hostVersion: "3",
					});
				}
				if (url.endsWith("/messages")) return jsonResponse({ messages: [] });
				if (url.endsWith("/computer")) {
					return jsonResponse({ computer: { botId: chief.id, state: "running", takeover: false } });
				}
				if (url.endsWith("/health")) return jsonResponse({ ok: true, bootId: "b1" });
				if (url.endsWith("/api/host/upgrade")) {
					return jsonResponse({ ok: true, status: "up-to-date", message: "Up to date" });
				}
				return jsonResponse({});
			}) as unknown as typeof fetch;

			await useBotHostStore.getState().sync();
			expect(updateSavedHost).toHaveBeenCalledWith("h-failover", { backend: "native", hostVersion: "3" });

			// 2. upgradeRemoteHost("h-failover") recognizes active failover connection as isConnectedTarget.
			const upgradeRes = await useBotHostStore.getState().upgradeRemoteHost("h-failover");
			expect(upgradeRes).toEqual({ ok: true, status: "upgraded", message: "Up to date" });

			// 3. removeSavedRemoteHost("h-failover") disconnects active failover connection.
			await useBotHostStore.getState().removeSavedRemoteHost("h-failover");
			expect(useBotHostStore.getState().connection).toBeNull();
			expect(useBotHostStore.getState().connected).toBe(false);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("keeps remoteDeploying true until connect() finishes and forwards cleared optional fields (F-P0-4, F-P2-1)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const connectGate = Promise.withResolvers<void>();
		let deployingDuringConnect = false;
		const capturedDeployReqs: Array<Record<string, unknown>> = [];
		const capturedConnectMetas: Array<Record<string, unknown> | null> = [];

		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				bots: {
					deployRemote: vi.fn(async (req: Record<string, unknown>) => {
						capturedDeployReqs.push(req);
						return {
							hostUrl: "https://fresh.trycloudflare.com",
							pairingCode: "AA11BB",
							exposureMode: "cloudflare-tunnel" as const,
							backend: "native" as const,
						};
					}),
				},
			},
		};
		const origConnect = useBotHostStore.getState().connect;
		useBotHostStore.setState({
			connect: vi.fn(async (_url, _code, _mode, meta) => {
				deployingDuringConnect = useBotHostStore.getState().remoteDeploying;
				capturedConnectMetas.push((meta ?? null) as Record<string, unknown> | null);
				await connectGate.promise;
			}),
		});

		try {
			const promise = useBotHostStore.getState().deployRemoteHost(
				{
					host: "100.64.0.10",
					port: 22,
					username: "zach",
					identityFile: "",
					publicUrl: "",
					remoteDir: "",
					hostPort: undefined,
					exposureMode: "cloudflare-tunnel",
				},
				{ name: "Mac Studio", replaceSavedHostId: "h-1", clearFields: ["hostPort"] },
			);

			await Promise.resolve();
			await Promise.resolve();
			expect(deployingDuringConnect).toBe(true);
			expect(useBotHostStore.getState().remoteDeploying).toBe(true);

			connectGate.resolve();
			await promise;

			expect(useBotHostStore.getState().remoteDeploying).toBe(false);
			// Empty strings were stripped before calling SSH deployer.
			const capturedDeployReq = capturedDeployReqs[0];
			expect(capturedDeployReq?.publicUrl).toBeUndefined();
			expect(capturedDeployReq?.remoteDir).toBeUndefined();
			expect(capturedDeployReq?.identityFile).toBeUndefined();
			expect(capturedDeployReq?.hostPort).toBeUndefined();
			// Explicit nulls were forwarded to connect() metadata to clear persisted optional fields.
			expect(capturedConnectMetas[0]).toMatchObject({
				replaceSavedHostId: "h-1",
				publicUrl: null,
				remoteDir: null,
				sshIdentityFile: null,
				hostPort: null,
			});
		} finally {
			useBotHostStore.setState({ connect: origConnect });
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("loads savedRemoteHosts before connecting and sets connecting: true in restoreConnection & switchHostMode('remote') (F-P1-1, F-P1-2)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const callOrder: string[] = [];
		const savedHost = {
			id: "h-startup",
			name: "Office Mac",
			baseUrl: "https://dead-startup.trycloudflare.com",
			sshHost: "100.64.0.12",
			hostPort: 8080,
			lastConnectedAt: 10,
		};
		const getCredGate = Promise.withResolvers<{ baseUrl: string; token: string } | null>();
		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				botHost: {
					getCredential: vi.fn(async () => {
						callOrder.push("getCredential");
						return await getCredGate.promise;
					}),
					listSavedHosts: vi.fn(async () => {
						callOrder.push("listSavedHosts");
						return [savedHost];
					}),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			callOrder.push(`fetch:${url}`);
			if (url.startsWith("https://dead-startup.trycloudflare.com/")) {
				throw new Error("tunnel dead");
			}
			if (url === "http://100.64.0.12:8080/api/events") {
				return jsonResponse({ ticket: "startup-ticket" });
			}
			return jsonResponse(bootstrap([]));
		}) as unknown as typeof fetch;

		try {
			const restorePromise = useBotHostStore.getState().restoreConnection();
			// Immediately sets connecting: true while awaiting credentials/hosts.
			expect(useBotHostStore.getState().connecting).toBe(true);
			expect(useBotHostStore.getState().connectionState).toBe("connecting");

			getCredGate.resolve({ baseUrl: "https://dead-startup.trycloudflare.com", token: "tok-startup" });
			await restorePromise;

			// savedRemoteHosts loaded before ticket probe -> startup failover succeeded to sshHost:hostPort!
			expect(callOrder.indexOf("listSavedHosts")).toBeLessThan(callOrder.findIndex(c => c.startsWith("fetch:")));
			expect(useBotHostStore.getState().savedRemoteHosts).toEqual([savedHost]);
			expect(useBotHostStore.getState().connection?.baseUrl).toBe("http://100.64.0.12:8080");

			// switchHostMode("remote") also sets connecting: true immediately and loads savedRemoteHosts first.
			callOrder.length = 0;
			const switchCredGate = Promise.withResolvers<{ baseUrl: string; token: string } | null>();
			(
				(globalThis as Record<string, unknown>).window as {
					omp: { botHost: { getCredential: () => Promise<{ baseUrl: string; token: string } | null> } };
				}
			).omp.botHost.getCredential = vi.fn(async () => {
				callOrder.push("getCredential");
				return await switchCredGate.promise;
			});
			const switchPromise = useBotHostStore.getState().switchHostMode("remote");
			expect(useBotHostStore.getState().connecting).toBe(true);
			expect(useBotHostStore.getState().connectionState).toBe("connecting");
			switchCredGate.resolve(null);
			await switchPromise;
			expect(useBotHostStore.getState().connecting).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");

			// reconnectNow() when connection === null and restoreAttempted === true forces restoreConnection({ force: true }).
			useBotHostStore.setState({ hostMode: "remote", connection: null, restoreAttempted: true });
			(
				(globalThis as Record<string, unknown>).window as {
					omp: { botHost: { getCredential: () => Promise<{ baseUrl: string; token: string } | null> } };
				}
			).omp.botHost.getCredential = vi.fn(async () => ({
				baseUrl: "http://100.64.0.12:8080",
				token: "tok-retry",
			}));
			await useBotHostStore.getState().reconnectNow();
			expect(useBotHostStore.getState().connection?.baseUrl).toBe("http://100.64.0.12:8080");
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("times out a hung pre-open WebSocket handshake after 15s and schedules reconnect (F-P1-2)", async () => {
		vi.useFakeTimers();
		try {
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).endsWith("/api/events")) return jsonResponse({ ticket: "hung-ticket" });
				return jsonResponse(bootstrap([]));
			}) as unknown as typeof fetch;

			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://hung.example.com", token: "tok" },
				connected: false,
				connecting: true,
				connectionState: "connecting",
			});

			const reconnectPromise = useBotHostStore.getState().reconnectNow();
			await vi.advanceTimersByTimeAsync(0);
			await reconnectPromise;

			// Socket created but never emitted "open".
			expect(FakeWebSocket.instances).toHaveLength(1);
			const hungSocket = FakeWebSocket.instances[0]!;
			expect(hungSocket.readyState).toBe(0);
			expect(useBotHostStore.getState().connectionState).toBe("connecting");

			// After 15s pre-open handshake timeout, socket is closed and store transitions to reconnecting.
			await vi.advanceTimersByTimeAsync(15_000);
			expect(hungSocket.readyState).toBe(3);
			expect(useBotHostStore.getState().connecting).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("reconnecting");

			// Backoff reconnect fires after 1s and creates a fresh socket.
			await vi.advanceTimersByTimeAsync(1_000);
			expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);
		} finally {
			useBotHostStore.getState().disconnect();
			vi.useRealTimers();
		}
	});

	it("uses extended timeouts for recreateComputer(pull: true) and runTerminal, and AbortSignals on file ops (F-P1-3, F-P1-6)", async () => {
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
		const capturedSignals: Array<{ url: string; signal?: AbortSignal }> = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			capturedSignals.push({ url, signal: init?.signal ?? undefined });
			if (url.endsWith("/computer/recreate")) {
				return jsonResponse({ computer: { botId: "b1", state: "running", takeover: false } });
			}
			if (url.endsWith("/terminal")) {
				return jsonResponse({ exitCode: 0, stdout: "ok", stderr: "" });
			}
			if (url.includes("/files?path=")) {
				return new Response("hello file", { status: 200 });
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://remote.example.com", token: "tok" },
		});

		await useBotHostStore.getState().recreateComputer("b1", { pull: true });
		expect(timeoutSpy).toHaveBeenCalledWith(480_000);

		timeoutSpy.mockClear();
		await useBotHostStore.getState().runTerminal("b1", "sleep 5 && echo ok");
		expect(timeoutSpy).toHaveBeenCalledWith(135_000);

		timeoutSpy.mockClear();
		expect(await useBotHostStore.getState().readFile("b1", "notes.txt")).toBe("hello file");
		expect(timeoutSpy).toHaveBeenCalledWith(30_000);

		timeoutSpy.mockClear();
		await useBotHostStore.getState().writeFile("b1", "notes.txt", "updated");
		expect(timeoutSpy).toHaveBeenCalledWith(30_000);

		timeoutSpy.mockClear();
		await useBotHostStore.getState().downloadFile("b1", "notes.txt");
		expect(timeoutSpy).toHaveBeenCalledWith(60_000);

		// All file requests received an AbortSignal, and host disconnect aborts an in-flight readFile.
		expect(capturedSignals.every(entry => entry.signal instanceof AbortSignal)).toBe(true);

		const readStarted = Promise.withResolvers<void>();
		let inflightSignal: AbortSignal | undefined;
		globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			inflightSignal = init?.signal ?? undefined;
			readStarted.resolve();
			const deferred = Promise.withResolvers<Response>();
			inflightSignal?.addEventListener("abort", () => deferred.reject(new Error("aborted")), { once: true });
			return deferred.promise;
		}) as unknown as typeof fetch;

		const readPromise = useBotHostStore.getState().readFile("b1", "slow.bin");
		await readStarted.promise;
		useBotHostStore.getState().disconnect();
		expect(inflightSignal?.aborted).toBe(true);
		await expect(readPromise).rejects.toThrow("aborted");
	});

	it("handles cancelRemoteUpgrade without polluting store.error and preserves real connect errors during SSH fallback (F-P1-5)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const upgradeGate = Promise.withResolvers<Response>();
		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://mac.example.com", token: "tok" },
			hostCapabilities: ["host-upgrade"],
			savedRemoteHosts: [
				{
					id: "h-up",
					name: "Mac Host",
					baseUrl: "https://mac.example.com",
					sshHost: "100.64.0.5",
					sshUser: "zach",
					sshPort: 22,
					lastConnectedAt: 1,
				},
			],
		});

		// Case 1: cancelling an in-flight upgrade returns status: "cancelled" and does NOT set store.error.
		globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/health")) return Promise.resolve(jsonResponse({ ok: true, bootId: "b1" }));
			init?.signal?.addEventListener("abort", () => upgradeGate.reject(new Error("aborted")), { once: true });
			return upgradeGate.promise;
		}) as unknown as typeof fetch;

		const upgradePromise = useBotHostStore.getState().upgradeRemoteHost("h-up");
		await Promise.resolve();
		await Promise.resolve();
		useBotHostStore.getState().cancelRemoteUpgrade();
		const cancelRes = await upgradePromise;
		expect(cancelRes.ok).toBe(false);
		expect(cancelRes.status).toBe("cancelled");
		expect(useBotHostStore.getState().error).toBeNull();

		// Case 2: SSH fallback -> deployRemoteHost -> connect() fails post-commit -> real error surfaced (NOT "Cancel").
		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				bots: {
					deployRemote: vi.fn(async () => ({
						hostUrl: "https://new-mac.trycloudflare.com",
						pairingCode: "998877",
						exposureMode: "cloudflare-tunnel" as const,
						backend: "native" as const,
					})),
				},
				botHost: {
					setCredential: vi.fn(async () => {
						throw new Error("Disk quota exceeded while saving token");
					}),
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/health")) return jsonResponse({ ok: true, bootId: "b1" });
			if (url.endsWith("/api/host/upgrade")) {
				return new Response(JSON.stringify({ ok: false, status: "unsupported", message: "use ssh" }), {
					status: 501,
				});
			}
			if (url.endsWith("/api/pair")) return jsonResponse({ token: "tok-new" });
			return jsonResponse({});
		}) as unknown as typeof fetch;

		try {
			const failRes = await useBotHostStore.getState().upgradeRemoteHost("h-up");
			expect(failRes.ok).toBe(false);
			expect(failRes.status).toBe("failed");
			expect(failRes.message).toBe("Disk quota exceeded while saving token");
			expect(useBotHostStore.getState().error).toBe("Disk quota exceeded while saving token");
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("drops stale connector search & action responses after host switch (F-P1-8)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const searchGate = Promise.withResolvers<{
			query: string;
			items: Array<{ itemType: "mcp"; id: string; name: string; status: "connected" }>;
			connectedCount: number;
			installedPluginCount: number;
			marketplaceCount: number;
		}>();
		const actionGate = Promise.withResolvers<{
			ok: boolean;
			message: string;
			item: { itemType: "mcp"; id: string; name: string; status: "connected" };
		}>();

		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				bots: {
					searchConnectors: vi.fn(() => searchGate.promise),
					runConnectorAction: vi.fn(() => actionGate.promise),
					onEvent: vi.fn(() => () => {}),
				},
				botHost: {
					getCredential: vi.fn(async () => null),
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		try {
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				bots: [bot("local-bot")],
				activeBotId: "local-bot",
			});

			const staleSearch = useBotHostStore.getState().searchConnectors("", { bootIfNeeded: true });
			const staleAction = useBotHostStore
				.getState()
				.runConnectorAction({ itemType: "mcp", action: "connect", id: "local-mcp" }, "local-bot");

			// Switch host mode while both local connector requests are in flight.
			await useBotHostStore.getState().switchHostMode("remote");
			expect(useBotHostStore.getState().hostMode).toBe("remote");
			expect(useBotHostStore.getState().connectorSnapshot).toBeNull();
			expect(useBotHostStore.getState().busyConnectorKey).toBeNull();

			// Late local responses settle — must NOT pollute remote host state.
			searchGate.resolve({
				query: "",
				items: [{ itemType: "mcp", id: "local-mcp", name: "Local MCP", status: "connected" }],
				connectedCount: 1,
				installedPluginCount: 0,
				marketplaceCount: 0,
			});
			actionGate.resolve({
				ok: true,
				message: "connected",
				item: { itemType: "mcp", id: "local-mcp", name: "Local MCP", status: "connected" },
			});
			await Promise.all([staleSearch, staleAction]);

			expect(useBotHostStore.getState().connectorSnapshot).toBeNull();
			expect(useBotHostStore.getState().connectorItemsByKey).toEqual({});
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("rolls back answerViewCard to pending on failure and cleans up superseded optimistic blob URLs & optimisticQueuedIds (F-P2-4)", async () => {
		const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		try {
			// 1. answerViewCard rollback on remote 500 error (bot target) and ok: false (group target).
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "https://remote.example.com", token: "tok" },
				bots: [bot("b1")],
				activeBotId: "b1",
				activeTarget: { kind: "bot", id: "b1" },
				messages: {
					b1: [
						{
							id: "m-card",
							botId: "b1",
							runId: null,
							role: "assistant",
							content: "Choose one",
							viewCard: { id: "vc-1", kind: "confirm", data: {}, state: "pending" },
							createdAt: 100,
						},
					],
				},
				groupMessages: {
					g1: [
						{
							id: "gm-card",
							groupId: "g1",
							senderKind: "bot",
							senderBotId: "b1",
							runId: null,
							content: "Confirm?",
							mentions: [],
							intent: "visible",
							viewCard: { id: "vc-2", kind: "confirm", data: {}, state: "pending" },
							createdAt: 100,
						},
					],
				},
			});

			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).includes("/bots/b1/")) return new Response("Server Error", { status: 500 });
				return jsonResponse({ ok: false });
			}) as unknown as typeof fetch;

			const botOk = await useBotHostStore.getState().answerViewCard("bot", "b1", "m-card", "yes");
			expect(botOk).toBe(false);
			expect(useBotHostStore.getState().messages.b1?.[0]?.viewCard?.state).toBe("pending");
			expect(useBotHostStore.getState().messages.b1?.[0]?.viewCard?.answer).toBeUndefined();

			const groupOk = await useBotHostStore.getState().answerViewCard("group", "g1", "gm-card", "no");
			expect(groupOk).toBe(false);
			expect(useBotHostStore.getState().groupMessages.g1?.[0]?.viewCard?.state).toBe("pending");

			// 2. mergeMessages revokes superseded optimistic blob URLs and loadMessages cleans optimisticQueuedIds.
			const optimisticId = "optimistic:cm-1";
			const optimisticMsg = {
				id: optimisticId,
				botId: "b1",
				runId: null,
				role: "user" as const,
				content: "with image",
				clientMessageId: "cm-1",
				attachments: [
					{
						id: "att-1",
						kind: "image" as const,
						name: "pic.png",
						mimeType: "image/png",
						size: 12,
						previewUrl: "blob:http://localhost/opt-img-1",
					},
				],
				createdAt: 200,
			};
			const persistedMsg = {
				id: "msg-persisted-1",
				botId: "b1",
				runId: null,
				role: "user" as const,
				content: "with image",
				clientMessageId: "cm-1",
				attachments: [
					{
						id: "att-1",
						kind: "image" as const,
						name: "pic.png",
						mimeType: "image/png",
						size: 12,
					},
				],
				createdAt: 201,
			};

			const merged = mergeMessages([optimisticMsg], [persistedMsg]);
			expect(merged.map(m => m.id)).toEqual(["msg-persisted-1"]);
			expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/opt-img-1");

			// Verify loadMessages removes superseded optimistic ID from optimisticQueuedIds.
			revokeSpy.mockClear();
			useBotHostStore.setState({
				messages: { b1: [optimisticMsg] },
				optimisticQueuedIds: { [optimisticId]: true },
			});
			globalThis.fetch = vi.fn(async () => jsonResponse({ messages: [persistedMsg] })) as unknown as typeof fetch;

			await useBotHostStore.getState().loadMessages("b1");
			expect(useBotHostStore.getState().optimisticQueuedIds).toEqual({});
			expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/opt-img-1");
		} finally {
			revokeSpy.mockRestore();
			useBotHostStore.getState().disconnect();
		}
	});

	it("cancelRemoteDeploy aborts post-SSH connect() and prevents committing or resolving as deployed (SF-P1-1)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const pairStarted = Promise.withResolvers<void>();
		let pairSignal: AbortSignal | undefined;
		const setCredential = vi.fn(async () => {});
		const cancelRemoteDeploy = vi.fn(async () => {});

		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				bots: {
					deployRemote: vi.fn(async () => ({
						hostUrl: "https://fresh-deploy.trycloudflare.com",
						pairingCode: "PAIR99",
						exposureMode: "cloudflare-tunnel" as const,
						backend: "native" as const,
					})),
					cancelRemoteDeploy,
				},
				botHost: {
					setCredential,
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		const chief = bot("chief");
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief],
			activeBotId: chief.id,
		});

		globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			pairSignal = init?.signal ?? undefined;
			pairStarted.resolve();
			const deferred = Promise.withResolvers<Response>();
			pairSignal?.addEventListener("abort", () => deferred.reject(new Error("aborted")), { once: true });
			return deferred.promise;
		}) as unknown as typeof fetch;

		try {
			const deployPromise = useBotHostStore.getState().deployRemoteHost({
				host: "100.64.0.20",
				port: 22,
				username: "zach",
				exposureMode: "cloudflare-tunnel",
			});

			await pairStarted.promise;
			expect(useBotHostStore.getState().remoteDeploying).toBe(true);

			await useBotHostStore.getState().cancelRemoteDeploy();
			expect(pairSignal?.aborted).toBe(true);
			await expect(deployPromise).rejects.toThrow("Remote deployment cancelled.");
			// Must NOT commit credentials or clobber existing local session or pollute store.error.
			expect(setCredential).not.toHaveBeenCalled();
			expect(useBotHostStore.getState().hostMode).toBe("local");
			expect(useBotHostStore.getState().connected).toBe(true);
			expect(useBotHostStore.getState().remoteDeploying).toBe(false);
			expect(useBotHostStore.getState().error).toBeNull();
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("isolates local-docker and remote credentials across switchHostMode and restoreConnection (SF-P1-2)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const storageMap = new Map<string, string>();
		const mockStorage = {
			getItem: (k: string) => storageMap.get(k) ?? null,
			setItem: (k: string, v: string) => storageMap.set(k, v),
			removeItem: (k: string) => storageMap.delete(k),
		};
		Object.defineProperty(globalThis, "localStorage", { value: mockStorage, configurable: true });

		const fetchSpy = vi.fn(async () => jsonResponse({ ticket: "should-not-happen" }));
		globalThis.fetch = fetchSpy as unknown as typeof fetch;

		const dockerStatusSpy = vi.fn(async () => ({
			installed: true,
			running: false,
			hostUrl: null,
			pairingCode: null,
		}));
		const getCred = vi.fn(
			async (): Promise<{ baseUrl: string; token: string; saveToSavedHosts?: boolean } | null> => ({
				baseUrl: "http://127.0.0.1:8080",
				token: "tok-docker",
			}),
		);
		const savedHost = {
			id: "vps-1",
			name: "VPS 1",
			baseUrl: "https://vps.example.com",
			lastConnectedAt: 1,
		};

		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([])),
					dockerStatus: dockerStatusSpy,
					onEvent: vi.fn(() => () => {}),
				},
				botHost: {
					getCredential: getCred,
					listSavedHosts: vi.fn(async () => [savedHost]),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		try {
			// Path A: switchHostMode("remote") must ignore a local-docker credential instead of connecting to 127.0.0.1:4195.
			await useBotHostStore.getState().switchHostMode("remote");
			expect(useBotHostStore.getState().hostMode).toBe("remote");
			expect(useBotHostStore.getState().connection).toBeNull();
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");
			expect(useBotHostStore.getState().savedRemoteHosts).toEqual([savedHost]);
			expect(fetchSpy).not.toHaveBeenCalled();

			// Path B: restoreConnection() in local-docker mode must ignore a remote VPS credential.
			storageMap.set("omp.bots.preferredMode", "local-docker");
			getCred.mockResolvedValue({
				baseUrl: "https://vps.example.com",
				token: "tok-vps",
			});
			useBotHostStore.setState({ restoreAttempted: false, connection: null });
			await useBotHostStore.getState().restoreConnection();
			expect(useBotHostStore.getState().hostMode).toBe("local-docker");
			expect(useBotHostStore.getState().connection).toBeNull();
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("rejects connect() and connectSavedRemoteHost() when initial bootstrap fails instead of resolving empty (SF-P1-6)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				botHost: {
					setCredential: vi.fn(async () => {}),
					selectSavedHost: vi.fn(async () => ({
						baseUrl: "https://remote.example.com",
						token: "tok-saved",
						host: { id: "h1", name: "Remote", baseUrl: "https://remote.example.com", lastConnectedAt: 1 },
					})),
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/pair")) return jsonResponse({ token: "paired-tok" });
			if (url.endsWith("/api/events")) return jsonResponse({ ticket: "ws-ticket" });
			if (url.endsWith("/api/bootstrap")) return new Response("Service Unavailable", { status: 503 });
			return jsonResponse({});
		}) as unknown as typeof fetch;

		try {
			await expect(useBotHostStore.getState().connect("https://remote.example.com", "123456")).rejects.toThrow(
				/503/,
			);
			expect(useBotHostStore.getState().connected).toBe(false);
			expect(useBotHostStore.getState().connecting).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");
			expect(useBotHostStore.getState().hostBootstrapLoaded).toBe(false);
			expect(useBotHostStore.getState().error).toMatch(/503/);

			await expect(useBotHostStore.getState().connectSavedRemoteHost("h1")).rejects.toThrow(/503/);
			expect(useBotHostStore.getState().connected).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");
			expect(useBotHostStore.getState().error).toMatch(/503/);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("keeps dockerStarting true through connect() and guards startLocalDocker() against mid-start host switch (SF-P2-2)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const dockerStartGate = Promise.withResolvers<{
			installed: boolean;
			running: boolean;
			hostUrl: string;
			pairingCode: string;
		}>();
		const connectGate = Promise.withResolvers<void>();
		let startingDuringConnect = false;
		const connectSpy = vi.fn(async () => {
			startingDuringConnect = useBotHostStore.getState().dockerStarting;
			await connectGate.promise;
		});

		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				bots: {
					dockerStart: vi.fn(() => dockerStartGate.promise),
					onEvent: vi.fn(() => () => {}),
				},
				botHost: {
					getCredential: vi.fn(async () => null),
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};
		const origConnect = useBotHostStore.getState().connect;
		useBotHostStore.setState({ connect: connectSpy });

		try {
			// Case 1: dockerStarting remains true while connect() is awaiting, cleared in finally.
			const startPromise = useBotHostStore.getState().startLocalDocker();
			dockerStartGate.resolve({
				installed: true,
				running: true,
				hostUrl: "http://127.0.0.1:4195",
				pairingCode: "DOC123",
			});
			await Promise.resolve();
			await Promise.resolve();
			expect(startingDuringConnect).toBe(true);
			expect(useBotHostStore.getState().dockerStarting).toBe(true);
			connectGate.resolve();
			await startPromise;
			expect(useBotHostStore.getState().dockerStarting).toBe(false);

			// Case 2: switching hosts while dockerStart() is pending prevents hijacking back to local-docker.
			connectSpy.mockClear();
			const secondGate = Promise.withResolvers<{
				installed: boolean;
				running: boolean;
				hostUrl: string;
				pairingCode: string;
			}>();
			(
				(globalThis as Record<string, unknown>).window as {
					omp: { bots: { dockerStart: () => Promise<unknown> } };
				}
			).omp.bots.dockerStart = vi.fn(() => secondGate.promise);

			const hijackedAttempt = useBotHostStore.getState().startLocalDocker();
			await useBotHostStore.getState().switchHostMode("remote");
			secondGate.resolve({
				installed: true,
				running: true,
				hostUrl: "http://127.0.0.1:4195",
				pairingCode: "DOC456",
			});
			await hijackedAttempt;
			expect(connectSpy).not.toHaveBeenCalled();
			expect(useBotHostStore.getState().hostMode).toBe("remote");
			expect(useBotHostStore.getState().dockerStarting).toBe(false);
		} finally {
			useBotHostStore.setState({ connect: origConnect });
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("clears migratingToRemote on host switch and ignores stale export completion (SF-P2-4)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const exportGate = Promise.withResolvers<{
			version: 1;
			exportedAt: number;
			bots: [];
			groups: [];
			routines: [];
			memories: [];
		}>();
		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				bots: {
					exportMigrationBundle: vi.fn(() => exportGate.promise),
					onEvent: vi.fn(() => () => {}),
				},
				botHost: {
					getCredential: vi.fn(async () => null),
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "https://host-a.example.com", token: "tok-a" },
				hostCapabilities: ["migration-import"],
			});

			const migrationPromise = useBotHostStore.getState().syncLocalBotsToRemote();
			expect(useBotHostStore.getState().migratingToRemote).toBe(true);

			// Switching hosts immediately clears migratingToRemote so the new host is never blocked.
			await useBotHostStore.getState().switchHostMode("remote");
			expect(useBotHostStore.getState().migratingToRemote).toBe(false);

			// Simulate a new migration starting on Host B; old export settling must NOT clear Host B's flag.
			useBotHostStore.setState({ migratingToRemote: true });
			exportGate.resolve({ version: 1, exportedAt: 1, bots: [], groups: [], routines: [], memories: [] });
			await expect(migrationPromise).rejects.toThrow(/Host switched/);
			expect(useBotHostStore.getState().migratingToRemote).toBe(true);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("revokes optimistic message blob URLs on host switch and bumps getHostSwitchGeneration (SF-P2-6)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				botHost: {
					getCredential: vi.fn(async () => null),
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		try {
			const genBefore = getHostSwitchGeneration();
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "https://host-a.example.com", token: "tok-a" },
				messages: {
					b1: [
						{
							id: "optimistic:m1",
							botId: "b1",
							runId: null,
							role: "user",
							content: "photo",
							attachments: [
								{
									id: "a1",
									kind: "image",
									name: "a.png",
									mimeType: "image/png",
									size: 10,
									previewUrl: "blob:http://localhost/dm-opt-1",
								},
							],
							createdAt: 1,
						},
					],
				},
				groupMessages: {
					g1: [
						{
							id: "optimistic:gm1",
							groupId: "g1",
							runId: null,
							senderKind: "user",
							senderBotId: null,
							content: "group photo",
							mentions: [],
							intent: "visible",
							attachments: [
								{
									id: "a2",
									kind: "image",
									name: "b.png",
									mimeType: "image/png",
									size: 10,
									previewUrl: "blob:http://localhost/group-opt-1",
								},
							],
							createdAt: 2,
						},
					],
				},
			});

			await useBotHostStore.getState().switchHostMode("remote");
			expect(getHostSwitchGeneration()).toBeGreaterThan(genBefore);
			expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/dm-opt-1");
			expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/group-opt-1");
		} finally {
			revokeSpy.mockRestore();
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("preserves pendingOAuth when cancelConnectorOAuth fails, matches connectorId case-insensitively, guards with modeSwitchGeneration, and clears connectorsLoadingBotId on error (R18)", async () => {
		const previousWindow = (globalThis as Record<string, unknown>).window;
		const cancelGate = Promise.withResolvers<{ ok: boolean; error?: string }>();
		const submitGate = Promise.withResolvers<{ ok: boolean; error?: string }>();
		const cancelConnectorOAuth = vi
			.fn()
			.mockResolvedValueOnce({ ok: false, error: "busy" })
			.mockResolvedValueOnce({ ok: true })
			.mockImplementationOnce(() => cancelGate.promise);
		const submitConnectorOAuth = vi.fn(() => submitGate.promise);
		const searchConnectors = vi.fn(async () => {
			throw new Error("boom");
		});

		(globalThis as Record<string, unknown>).window = {
			...(typeof previousWindow === "object" && previousWindow ? previousWindow : {}),
			omp: {
				bots: {
					searchConnectors,
					cancelConnectorOAuth,
					submitConnectorOAuth,
					onEvent: vi.fn(() => () => {}),
				},
				botHost: {
					getCredential: vi.fn(async () => null),
					listSavedHosts: vi.fn(async () => []),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		try {
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				bots: [bot("b1")],
				activeBotId: "b1",
				pendingOAuth: {
					requestId: "req-1",
					botId: "b1",
					connectorId: "GitHub-MCP",
					title: "Auth",
				},
			});

			// 1. Failed cancelConnectorOAuth (ok: false) MUST NOT clear pendingOAuth.
			const failedCancel = await useBotHostStore.getState().cancelConnectorOAuth("b1", "github-mcp");
			expect(failedCancel.ok).toBe(false);
			expect(useBotHostStore.getState().pendingOAuth?.requestId).toBe("req-1");

			// 2. Successful cancelConnectorOAuth matches connectorId case-insensitively.
			const okCancel = await useBotHostStore.getState().cancelConnectorOAuth("b1", "github-mcp");
			expect(okCancel.ok).toBe(true);
			expect(useBotHostStore.getState().pendingOAuth).toBeNull();

			// 3. searchConnectors catch clears connectorsLoadingBotId back to null.
			await expect(useBotHostStore.getState().searchConnectors("", { botId: "b1" })).rejects.toThrow("boom");
			expect(useBotHostStore.getState().connectorsLoading).toBe(false);
			expect(useBotHostStore.getState().connectorsLoadingBotId).toBeNull();

			// 4. Stale submitConnectorOAuthCode / cancelConnectorOAuth across host switch does not clear new host's pendingOAuth.
			useBotHostStore.setState({
				pendingOAuth: { requestId: "req-old", botId: "b1", connectorId: "slack", title: "Old" },
			});
			const staleCancel = useBotHostStore.getState().cancelConnectorOAuth("b1", "slack", "req-old");
			const staleSubmit = useBotHostStore.getState().submitConnectorOAuthCode("req-old", "code-1", "b1");

			await useBotHostStore.getState().switchHostMode("remote");
			useBotHostStore.setState({
				pendingOAuth: { requestId: "req-old", botId: "b1", connectorId: "slack", title: "New" },
			});
			cancelGate.resolve({ ok: true });
			submitGate.resolve({ ok: true });
			await Promise.all([staleCancel, staleSubmit]);
			expect(useBotHostStore.getState().pendingOAuth?.title).toBe("New");
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = previousWindow;
		}
	});

	it("marks messagesLoadedByBot / groupMessagesLoaded true across createBot, createGroup, resetBotSession, empty bootstrap, and failed message fetches", async () => {
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/bots") && init?.method === "POST") {
				return jsonResponse({ bot: bot("bot-created") });
			}
			if (url.endsWith("/api/bots/bot-created/messages")) {
				return jsonResponse({ messages: [] });
			}
			if (url.endsWith("/api/bots/bot-created/computer")) {
				return jsonResponse({
					computer: {
						botId: "bot-created",
						state: "stopped",
						containerId: null,
						ip: null,
						takeover: false,
					},
				});
			}
			if (url.endsWith("/api/groups") && init?.method === "POST") {
				return jsonResponse({
					group: {
						id: "grp-created",
						name: "New Team",
						notice: "",
						memberIds: ["bot-created"],
						adminBotId: "bot-created",
						mode: "everyone",
						workDir: null,
						createdAt: 1,
						updatedAt: 1,
					},
				});
			}
			if (url.endsWith("/api/groups/grp-created/messages")) {
				return jsonResponse({ messages: [] });
			}
			if (url.endsWith("/api/bots/bot-reset/reset-session") && init?.method === "POST") {
				return jsonResponse({ ok: true });
			}
			if (url.endsWith("/api/bots/bot-fail/messages")) {
				return jsonResponse({ error: "Upstream unavailable" }, 500);
			}
			if (url.endsWith("/api/groups/grp-fail/messages")) {
				return jsonResponse({ error: "Upstream unavailable" }, 500);
			}
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection,
			connected: true,
			connectionState: "connected",
			bots: [bot("bot-reset"), bot("bot-fail")],
			groups: [
				{
					id: "grp-fail",
					name: "Broken Group",
					notice: "",
					memberIds: ["bot-fail"],
					adminBotId: "bot-fail",
					mode: "everyone",
					workDir: null,
					createdAt: 1,
					updatedAt: 1,
				},
			],
		});

		const createdBot = await useBotHostStore.getState().createBot({ name: "Created Bot" });
		expect(createdBot.id).toBe("bot-created");
		expect(useBotHostStore.getState().messagesLoadedByBot["bot-created"]).toBe(true);
		expect(useBotHostStore.getState().hasMoreMessagesByBot["bot-created"]).toBe(false);

		const createdGroup = await useBotHostStore.getState().createGroup({
			name: "New Team",
			memberIds: ["bot-created"],
		});
		expect(createdGroup.id).toBe("grp-created");
		expect(useBotHostStore.getState().groupMessagesLoaded["grp-created"]).toBe(true);
		expect(useBotHostStore.getState().hasMoreGroupMessages["grp-created"]).toBe(false);

		// resetBotSession marks messagesLoadedByBot[id] = true even when previously undefined
		expect(useBotHostStore.getState().messagesLoadedByBot["bot-reset"]).toBeUndefined();
		await useBotHostStore.getState().resetBotSession("bot-reset");
		expect(useBotHostStore.getState().messagesLoadedByBot["bot-reset"]).toBe(true);
		expect(useBotHostStore.getState().messages["bot-reset"]).toEqual([]);

		// Failed loadMessages / loadGroupMessages on active targets resolve cleanly and clear loading state
		useBotHostStore.getState().setActiveTarget({ kind: "bot", id: "bot-fail" });
		await vi.waitFor(() => {
			expect(useBotHostStore.getState().messagesLoadedByBot["bot-fail"]).toBe(true);
		});

		useBotHostStore.getState().setActiveTarget({ kind: "group", id: "grp-fail" });
		await vi.waitFor(() => {
			expect(useBotHostStore.getState().groupMessagesLoaded["grp-fail"]).toBe(true);
		});
	});

	it("applies hardened timeouts across host operations and requires 2 consecutive unreachable polls before setting sawDown during upgradeRemoteHost", async () => {
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/bots")) {
				return jsonResponse({
					bot: bot("b-new"),
					computer: { botId: "b-new", state: "running", takeover: false },
				});
			}
			if (url.includes("/computer")) {
				return jsonResponse({ computer: { botId: "b1", state: "running", takeover: false } });
			}
			if (url.endsWith("/messages")) return jsonResponse({ messages: [] });
			if (url.endsWith("/api/sync-seed")) return jsonResponse({ synced: ["b1"], errors: [] });
			if (url.includes("/api/models")) return jsonResponse({ models: [] });
			if (url.includes("/skills")) return jsonResponse({ skills: [] });
			if (url.endsWith("/connectors/action")) return jsonResponse({ ok: true, message: "ok" });
			if (url.includes("/connectors")) {
				return jsonResponse({
					query: "",
					items: [],
					connectedCount: 0,
					installedPluginCount: 0,
					marketplaceCount: 0,
				});
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://remote.example.com", token: "tok" },
			bots: [bot("b1")],
			activeBotId: "b1",
		});

		const expectTimeout = async (fn: () => Promise<unknown>, expectedMs: number) => {
			timeoutSpy.mockClear();
			await fn();
			expect(timeoutSpy).toHaveBeenCalledWith(expectedMs);
		};

		await expectTimeout(() => useBotHostStore.getState().createBot({ name: "New" }), 180_000);
		await expectTimeout(() => useBotHostStore.getState().startComputer("b1"), 180_000);
		await expectTimeout(() => useBotHostStore.getState().stopComputer("b1"), 180_000);
		await expectTimeout(() => useBotHostStore.getState().restartComputer("b1"), 180_000);
		await expectTimeout(() => useBotHostStore.getState().recreateComputer("b1", { pull: false }), 200_000);
		await expectTimeout(() => useBotHostStore.getState().recreateComputer("b1", { pull: true }), 480_000);
		await expectTimeout(() => useBotHostStore.getState().syncSeed("b1"), 180_000);
		await expectTimeout(() => useBotHostStore.getState().loadRemoteModels("b1"), 90_000);
		await expectTimeout(() => useBotHostStore.getState().listSkills("b1"), 90_000);
		await expectTimeout(() => useBotHostStore.getState().searchConnectors("", { botId: "b1" }), 120_000);
		await expectTimeout(
			() =>
				useBotHostStore.getState().runConnectorAction({ itemType: "plugin", action: "install", id: "p@m" }, "b1"),
			330_000,
		);
		await expectTimeout(
			() => useBotHostStore.getState().runConnectorAction({ itemType: "mcp", action: "reauth", id: "slack" }, "b1"),
			690_000,
		);
		await expectTimeout(
			() => useBotHostStore.getState().runConnectorAction({ itemType: "mcp", action: "connect", id: "slack" }, "b1"),
			150_000,
		);

		// upgradeRemoteHost requires 2 consecutive unreachable polls before setting sawDown = true.
		vi.useFakeTimers();
		const origReconnectNow = useBotHostStore.getState().reconnectNow;
		try {
			const reconnectNow = vi.fn(async () => {});
			useBotHostStore.setState({
				hostCapabilities: ["host-upgrade"],
				reconnectNow,
				savedRemoteHosts: [
					{ id: "h-lat", name: "Tunnel Host", baseUrl: "https://remote.example.com", lastConnectedAt: 1 },
				],
			});

			let healthCalls = 0;
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.endsWith("/api/host/upgrade")) {
					return jsonResponse({ ok: true, status: "restarting", message: "restarting" });
				}
				if (url.endsWith("/health")) {
					healthCalls += 1;
					// 1: preHealth -> boot-1
					if (healthCalls === 1) return jsonResponse({ ok: true, bootId: "boot-1" });
					// 2: single transient tunnel blip -> must NOT set sawDown
					if (healthCalls === 2) throw new TypeError("Failed to fetch");
					// 3: still old boot-1 -> must NOT declare done yet; resets consecutiveUnreachable
					if (healthCalls === 3) return jsonResponse({ ok: true, bootId: "boot-1" });
					// 4 & 5: two consecutive unreachable polls -> sets sawDown = true
					if (healthCalls === 4 || healthCalls === 5) return new Response("down", { status: 502 });
					// 6: host back up (even without bootId) -> declares upgraded
					return jsonResponse({ ok: true });
				}
				return jsonResponse({});
			}) as unknown as typeof fetch;

			const upgradePromise = useBotHostStore.getState().upgradeRemoteHost("h-lat");
			await vi.advanceTimersByTimeAsync(15_000);
			const res = await upgradePromise;
			expect(res.ok).toBe(true);
			expect(res.status).toBe("upgraded");
			expect(healthCalls).toBe(6);
			expect(reconnectNow).toHaveBeenCalledTimes(1);
		} finally {
			useBotHostStore.setState({ reconnectNow: origReconnectNow });
			vi.useRealTimers();
		}
	});

	it("tracks uncertain DM and group sends on timeout/network failure and reconciles them when WS confirms delivery", async () => {
		useBotHostStore.getState().disconnect();
		const origWebSocket = globalThis.WebSocket;
		const wsHandlers: Record<string, Array<(ev: unknown) => void>> = {};
		class FakeWebSocket {
			addEventListener(type: string, fn: (ev: unknown) => void) {
				wsHandlers[type] = wsHandlers[type] ?? [];
				wsHandlers[type]!.push(fn);
			}
			close() {}
		}
		(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;

		try {
			const sentClientIds: string[] = [];
			let failMode: "timeout" | "bad-request" | "ws-raced" = "timeout";
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/api/events")) return jsonResponse({ ticket: "t-uncertain" });
				if (url.endsWith("/api/bootstrap")) return jsonResponse({ bots: [bot("b1")], groups: [], latestSeq: 1 });
				if (url.endsWith("/api/bots/b1/messages") && init?.method === "POST") {
					const body = JSON.parse(String(init.body)) as { content: string; clientMessageId: string };
					sentClientIds.push(body.clientMessageId);
					if (failMode === "bad-request") {
						return new Response(JSON.stringify({ error: "Too long" }), { status: 400 });
					}
					if (failMode === "ws-raced") {
						// WS delivers the persisted message BEFORE HTTP drops.
						for (const h of wsHandlers.message ?? []) {
							h({
								data: JSON.stringify({
									type: "message.created",
									seq: 5,
									message: {
										id: "m-raced",
										botId: "b1",
										runId: "r-raced",
										role: "user",
										source: "chat",
										content: body.content,
										clientMessageId: body.clientMessageId,
										createdAt: Date.now(),
									},
								}),
							});
						}
						throw new TypeError("network reset");
					}
					const abortErr = new Error("The operation was aborted due to timeout");
					abortErr.name = "TimeoutError";
					throw abortErr;
				}
				if (url.endsWith("/api/groups/g1/messages") && init?.method === "POST") {
					const body = JSON.parse(String(init.body)) as { content: string; clientMessageId: string };
					sentClientIds.push(body.clientMessageId);
					throw new TypeError("Failed to fetch");
				}
				return jsonResponse({ messages: [] });
			}) as unknown as typeof fetch;

			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "https://remote.example.com", token: "tok" },
				bots: [bot("b1")],
				groups: [
					{
						id: "g1",
						name: "Ops",
						notice: "",
						memberIds: ["b1"],
						adminBotId: "b1",
						mode: "everyone",
						workDir: null,
						createdAt: 1,
						updatedAt: 1,
					},
				],
			});
			await useBotHostStore.getState().reconnectNow();
			for (const h of wsHandlers.open ?? []) h({});

			// 1. Definite HTTP 400 rejection does NOT record an uncertain send.
			failMode = "bad-request";
			await expect(useBotHostStore.getState().sendMessage("b1", "Rejected msg")).rejects.toThrow(/400/);
			expect(useBotHostStore.getState().uncertainSendsByTarget["bot:b1"]).toBeUndefined();

			// 2. Timeout records uncertain DM send; later WS message.created clears uncertain state & emits late confirmation.
			failMode = "timeout";
			await expect(useBotHostStore.getState().sendMessage("b1", "Slow DM")).rejects.toThrow(/timeout/i);
			const dmClientId = sentClientIds.at(-1)!;
			expect(useBotHostStore.getState().uncertainSendsByTarget["bot:b1"]).toHaveLength(1);
			expect(useBotHostStore.getState().uncertainSendsByTarget["bot:b1"]?.[0]).toMatchObject({
				clientMessageId: dmClientId,
				text: "Slow DM",
			});

			for (const h of wsHandlers.message ?? []) {
				h({
					data: JSON.stringify({
						type: "message.created",
						seq: 2,
						message: {
							id: "m-late-1",
							botId: "b1",
							runId: "r-1",
							role: "user",
							source: "chat",
							content: "Slow DM",
							clientMessageId: dmClientId,
							createdAt: Date.now(),
						},
					}),
				});
			}
			expect(useBotHostStore.getState().uncertainSendsByTarget["bot:b1"]).toBeUndefined();
			expect(useBotHostStore.getState().lateConfirmedSendsByTarget["bot:b1"]).toMatchObject({
				clientMessageId: dmClientId,
				text: "Slow DM",
			});

			// 3. Group network failure records uncertain send; later WS group.message.created reconciles it.
			await expect(useBotHostStore.getState().sendGroupMessage("g1", "Slow Group")).rejects.toThrow(/fetch/i);
			const groupClientId = sentClientIds.at(-1)!;
			expect(useBotHostStore.getState().uncertainSendsByTarget["group:g1"]).toHaveLength(1);

			for (const h of wsHandlers.message ?? []) {
				h({
					data: JSON.stringify({
						type: "group.message.created",
						seq: 3,
						message: {
							id: "gm-late-1",
							groupId: "g1",
							runId: null,
							senderKind: "user",
							senderBotId: null,
							content: "Slow Group",
							clientMessageId: groupClientId,
							mentions: [],
							intent: "visible",
							createdAt: Date.now(),
						},
					}),
				});
			}
			expect(useBotHostStore.getState().uncertainSendsByTarget["group:g1"]).toBeUndefined();
			expect(useBotHostStore.getState().lateConfirmedSendsByTarget["group:g1"]).toMatchObject({
				clientMessageId: groupClientId,
				text: "Slow Group",
			});

			// 4. If WS already delivered the persisted message before HTTP failed, sendMessage resolves cleanly.
			failMode = "ws-raced";
			await expect(useBotHostStore.getState().sendMessage("b1", "Raced DM")).resolves.toBeUndefined();
			expect(useBotHostStore.getState().uncertainSendsByTarget["bot:b1"]).toBeUndefined();
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).WebSocket = origWebSocket;
		}
	});
});

describe("Plan 25 Chief of Staff executive store state, actions, events & companion bridge", () => {
	it("dispatches all executive actions to remote REST endpoints and updates store state", async () => {
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];
		const sampleBriefing = {
			id: "bf-1",
			botId: "chief",
			tier: "proactive" as const,
			title: "Morning Pulse",
			summary: "Summary text",
			bodyMd: "# Body",
			topicTags: ["rust"],
			deliveredAt: 100,
			readAt: null,
			rating: 0 as const,
			createdAt: 100,
		};
		const sampleLoop = {
			id: "loop-1",
			botId: "chief",
			topic: "Track release",
			kind: "project_followup" as const,
			summary: "",
			whyItMatters: "",
			status: "active" as const,
			checkIntervalMin: 60,
			nextCheckAt: 200,
			lastCheckedAt: null,
			lastNotifiedAt: null,
			lastSnapshot: null,
			ownerBotId: null,
			sourceRef: null,
			salience: 0.8,
			createdAt: 100,
			updatedAt: 100,
		};
		const sampleDeferred = {
			id: "def-1",
			botId: "chief",
			title: "Push tag",
			actionSummary: "git push origin v2.0.0",
			toolName: "bash",
			argsJson: "{}",
			riskCategory: "external_write",
			tainted: true,
			provenance: "github:issue#42",
			status: "pending" as const,
			createdAt: 100,
		};
		const sampleExecSettings = {
			enabled: true,
			autonomyTrack: "executive" as const,
			quietHours: { enabled: true, startHour: 23, endHour: 8 },
			heartbeatIntervalMin: 60,
			sleepDreamIntervalHours: 6,
			proactiveDailyQuota: 4,
			allowSpeculativeWorktrees: true,
			deferExternalWritesToInbox: true,
			enableVoiceBriefing: false,
			activitySources: {
				enabledSources: {
					omp: true,
					orca: true,
					claude: true,
					codex: true,
					gemini: true,
					github: true,
					local_git: true,
					"norn-m": true,
					screenpipe: false,
					activitywatch: false,
				},
				excludedPaths: [],
			},
			messagingChannels: [],
		};

		const localCompanionStatus = {
			connected: true,
			remoteUrl: connection.baseUrl,
			nodeId: "mac-1",
			lastSyncAt: "2026-12-27T10:00:00Z",
			error: null,
		};
		const getCompanionStatus = vi.fn(async () => localCompanionStatus);
		const connectCompanionBridge = vi.fn(async () => localCompanionStatus);
		globalThis.window = {
			omp: {
				botHost: credentialStore,
				bots: {
					getCompanionStatus,
					connectCompanionBridge,
				},
			},
		} as unknown as Window & typeof globalThis;

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });

			if (url.endsWith("/api/briefings?botId=chief&unreadOnly=true")) {
				return jsonResponse({ briefings: [sampleBriefing] });
			}
			if (url.endsWith("/api/briefings/bf-1/read")) {
				return jsonResponse({ briefing: { ...sampleBriefing, readAt: 500 } });
			}
			if (url.endsWith("/api/briefings/bf-1/rate")) {
				return jsonResponse({ briefing: { ...sampleBriefing, readAt: 500, rating: 1 } });
			}
			if (url.endsWith("/api/briefings/bf-1/curate")) {
				return jsonResponse({
					briefing: { ...sampleBriefing, readAt: 500, rating: 1, curatedFollowup: "Dig deeper" },
				});
			}
			if (url.endsWith("/api/briefings/bf-1/audio")) {
				return jsonResponse({ audioBase64: "UklGRg==", audioMimeType: "audio/wav" });
			}
			if (url.endsWith("/api/briefings/bf-1/speculative/merge")) {
				return jsonResponse({ ok: true, branch: "bot/speculative-1" });
			}
			if (url.endsWith("/api/briefings/bf-1/speculative/discard")) {
				return jsonResponse({ ok: true, branch: "bot/speculative-1" });
			}
			if (url.endsWith("/api/open-loops?status=active")) {
				return jsonResponse({ loops: [sampleLoop] });
			}
			if (url.endsWith("/api/open-loops") && method === "POST") {
				return jsonResponse({ loop: { ...sampleLoop, id: "loop-2", topic: "New watch" } });
			}
			if (url.endsWith("/api/open-loops/loop-2") && method === "PATCH") {
				return jsonResponse({ loop: { ...sampleLoop, id: "loop-2", topic: "New watch", status: "resolved" } });
			}
			if (url.endsWith("/api/deferred-approvals?status=pending")) {
				return jsonResponse({ approvals: [sampleDeferred] });
			}
			if (url.endsWith("/api/deferred-approvals/def-1/resolve")) {
				return jsonResponse({ deferred: { ...sampleDeferred, status: "approved", resolutionNote: "Ship it" } });
			}
			if (url.endsWith("/api/brain/files")) {
				return jsonResponse({ files: [{ path: "SOUL.md", size: 120, updatedAt: 10, protected: true }] });
			}
			if (url.endsWith("/api/brain/file?path=SOUL.md")) {
				return jsonResponse({ content: "# SOUL" });
			}
			if (url.endsWith("/api/brain/file") && method === "PUT") {
				return jsonResponse({ ok: true, path: "USER.md", bytes: 42, commitSha: "abc1234" });
			}
			if (url.endsWith("/api/brain/commits?limit=20")) {
				return jsonResponse({
					commits: [{ sha: "abc1234", shortSha: "abc1234", message: "init", author: "chief", date: "2026-12-27" }],
				});
			}
			if (url.endsWith("/api/brain/diff/abc1234")) {
				return jsonResponse({ diff: "+hello" });
			}
			if (url.endsWith("/api/brain/revert/abc1234")) {
				return jsonResponse({
					ok: true,
					commitSha: "def5678",
					commit: { sha: "def5678", shortSha: "def5678", message: "revert", author: "user", date: "2026-12-27" },
				});
			}
			if (url.endsWith("/api/executive-settings") && method === "GET") {
				return jsonResponse({ settings: sampleExecSettings });
			}
			if (url.endsWith("/api/executive-settings") && method === "PUT") {
				return jsonResponse({ settings: { ...sampleExecSettings, proactiveDailyQuota: 5 } });
			}
			if (url.endsWith("/api/activity/health")) {
				return jsonResponse({ health: [{ source: "omp", enabled: true, available: true, itemCount: 12 }] });
			}
			if (url.endsWith("/api/companion/nodes")) {
				return jsonResponse({
					nodes: [
						{
							deviceId: "mac-1",
							hostname: "MacBook-Pro",
							platform: "darwin",
							online: true,
							capabilities: ["omp_sessions"],
							lastSeenAt: 1000,
						},
					],
				});
			}
			if (url.endsWith("/api/companion/sync")) {
				return jsonResponse({ ok: true, syncedAt: "2026-12-27T11:00:00Z" });
			}
			if (url.endsWith("/api/channels/status")) {
				return jsonResponse({
					channels: [{ id: "ch-1", kind: "telegram", name: "Phone", enabled: true, running: true }],
				});
			}
			if (url.endsWith("/api/channels/test")) {
				return jsonResponse({ ok: true, message: "Delivered" });
			}
			if (url.endsWith("/api/bots/chief/trigger-track")) {
				return jsonResponse({ ok: true, runId: "run-track-1" });
			}
			return jsonResponse({ error: `Unexpected ${method} ${url}` }, 500);
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection,
			connected: true,
			bots: [{ ...bot("chief"), isMain: true }],
		});

		const s = useBotHostStore.getState();
		await expect(s.loadBriefings({ botId: "chief", unreadOnly: true })).resolves.toHaveLength(1);
		expect(useBotHostStore.getState().briefingsLoading).toBe(false);
		await expect(s.markBriefingRead("bf-1")).resolves.toMatchObject({ readAt: 500 });
		await expect(s.rateBriefing("bf-1", 1)).resolves.toMatchObject({ rating: 1 });
		await expect(s.curateBriefing("bf-1", "Dig deeper")).resolves.toMatchObject({ curatedFollowup: "Dig deeper" });
		await expect(s.generateBriefingAudio("bf-1")).resolves.toMatchObject({
			audioBase64: "UklGRg==",
			audioMimeType: "audio/wav",
		});
		await expect(s.mergeSpeculativeBranch("bf-1")).resolves.toMatchObject({ ok: true });
		await expect(s.discardSpeculativeBranch("bf-1")).resolves.toMatchObject({ ok: true });

		await expect(s.loadOpenLoops({ status: "active" })).resolves.toHaveLength(1);
		expect(useBotHostStore.getState().openLoopsLoading).toBe(false);
		await expect(s.createOpenLoop({ topic: "New watch" })).resolves.toMatchObject({ id: "loop-2" });
		await expect(s.updateOpenLoop("loop-2", { status: "resolved" })).resolves.toMatchObject({ status: "resolved" });

		await expect(s.loadDeferredApprovals({ status: "pending" })).resolves.toHaveLength(1);
		await expect(s.resolveDeferredApproval("def-1", true, "Ship it")).resolves.toMatchObject({
			status: "approved",
			resolutionNote: "Ship it",
		});

		await expect(s.loadBrainFiles()).resolves.toHaveLength(1);
		await expect(s.readBrainFile("SOUL.md")).resolves.toBe("# SOUL");
		await expect(s.writeBrainFile("USER.md", "# Updated", { commitMessage: "edit" })).resolves.toMatchObject({
			commitSha: "abc1234",
		});
		await expect(s.loadBrainCommits(20)).resolves.toHaveLength(1);
		await expect(s.diffBrainCommit("abc1234")).resolves.toBe("+hello");
		await expect(s.revertBrainCommit("abc1234")).resolves.toMatchObject({ ok: true, commitSha: "def5678" });
		expect(useBotHostStore.getState().brainCommits[0]?.sha).toBe("def5678");

		await expect(s.loadExecutiveSettings()).resolves.toMatchObject({ proactiveDailyQuota: 4 });
		await expect(s.updateExecutiveSettings({ proactiveDailyQuota: 5 })).resolves.toMatchObject({
			proactiveDailyQuota: 5,
		});
		await expect(s.loadActivityHealth()).resolves.toEqual([
			{ source: "omp", enabled: true, available: true, itemCount: 12 },
		]);

		await expect(s.loadCompanionNodes()).resolves.toHaveLength(1);
		expect(getCompanionStatus).toHaveBeenCalledTimes(1);
		expect(useBotHostStore.getState().companionLocalStatus).toEqual(localCompanionStatus);

		// connectCompanionBridge ALWAYS calls the local IPC bridge even in remote hostMode.
		await expect(
			s.connectCompanionBridge({ remoteUrl: connection.baseUrl, token: connection.token }),
		).resolves.toEqual(localCompanionStatus);
		expect(connectCompanionBridge).toHaveBeenCalledWith({
			remoteUrl: connection.baseUrl,
			token: connection.token,
		});

		await expect(s.syncCompanionNow()).resolves.toMatchObject({ ok: true, syncedAt: "2026-12-27T11:00:00Z" });
		expect(useBotHostStore.getState().companionLocalStatus?.lastSyncAt).toBe("2026-12-27T11:00:00Z");

		await expect(s.loadChannelStatuses()).resolves.toHaveLength(1);
		await expect(s.testMessagingChannel({ kind: "telegram", botToken: "x" })).resolves.toMatchObject({ ok: true });
		await expect(s.triggerBackgroundTrack("chief", "sleep_dream")).resolves.toMatchObject({
			ok: true,
			runId: "run-track-1",
		});

		expect(calls.some(c => c.url.endsWith("/api/bots/chief/trigger-track") && c.method === "POST")).toBe(true);
	});

	it("handles local mode fallback for older mocks and applies all new BotEvent types cleanly", async () => {
		const listenerState: { handler: ((event: unknown) => void) | null } = { handler: null };
		const listBriefings = vi.fn(async () => []);
		const onEvent = vi.fn((cb: (event: unknown) => void) => {
			listenerState.handler = cb;
			return () => {
				listenerState.handler = null;
			};
		});
		const emitLocalEvent = (event: unknown) => {
			if (!listenerState.handler) throw new Error("Expected local event listener to be registered.");
			listenerState.handler(event);
		};
		const bootstrapFn = vi.fn(async () => ({
			...bootstrap([bot("chief")]),
			briefings: [],
			openLoops: [],
			deferredApprovals: [],
			companionNodes: [],
		}));
		globalThis.window = {
			omp: {
				botHost: credentialStore,
				bots: {
					bootstrap: bootstrapFn,
					onEvent,
					listBriefings,
					loadMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => ({
						botId: "chief",
						state: "running",
						containerId: null,
						ip: null,
						takeover: false,
					})),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
				},
			},
		} as unknown as Window & typeof globalThis;

		await useBotHostStore.getState().switchHostMode("local");
		expect(useBotHostStore.getState().hostMode).toBe("local");

		// Present method works; missing optional methods degrade cleanly without throwing TypeError.
		await expect(useBotHostStore.getState().loadBriefings()).resolves.toEqual([]);
		expect(listBriefings).toHaveBeenCalledTimes(1);
		await expect(useBotHostStore.getState().loadOpenLoops()).resolves.toEqual([]);
		await expect(useBotHostStore.getState().loadDeferredApprovals()).resolves.toEqual([]);
		await expect(useBotHostStore.getState().loadBrainFiles()).resolves.toEqual([]);
		await expect(useBotHostStore.getState().loadBrainCommits()).resolves.toEqual([]);
		await expect(useBotHostStore.getState().loadExecutiveSettings()).resolves.toBeNull();
		await expect(useBotHostStore.getState().loadActivityHealth()).resolves.toEqual([]);
		await expect(useBotHostStore.getState().loadChannelStatuses()).resolves.toEqual([]);
		await expect(useBotHostStore.getState().triggerBackgroundTrack("chief", "heartbeat")).resolves.toMatchObject({
			ok: false,
		});

		// Fire all 7 new BotEvent types through local subscription.
		expect(listenerState.handler).toBeTypeOf("function");
		emitLocalEvent({
			type: "briefing.created",
			briefing: {
				id: "bf-ev-1",
				botId: "chief",
				tier: "digest",
				title: "Evening Brief",
				summary: "All good",
				bodyMd: "Body",
				topicTags: [],
				deliveredAt: 10,
				readAt: null,
				rating: 0,
				createdAt: 10,
			},
		});
		expect(useBotHostStore.getState().briefings).toHaveLength(1);

		emitLocalEvent({
			type: "briefing.updated",
			briefing: {
				id: "bf-ev-1",
				botId: "chief",
				tier: "digest",
				title: "Evening Brief",
				summary: "All good",
				bodyMd: "Body",
				topicTags: [],
				deliveredAt: 10,
				readAt: 99,
				rating: 1,
				createdAt: 10,
			},
		});
		expect(useBotHostStore.getState().briefings[0]).toMatchObject({ readAt: 99, rating: 1 });

		emitLocalEvent({
			type: "open_loop.updated",
			loop: {
				id: "ol-1",
				botId: "chief",
				topic: "Watch CI",
				kind: "interest_watch",
				summary: "",
				whyItMatters: "",
				status: "active",
				checkIntervalMin: 30,
				nextCheckAt: 50,
				lastCheckedAt: null,
				lastNotifiedAt: null,
				lastSnapshot: null,
				ownerBotId: null,
				sourceRef: null,
				salience: 0.7,
				createdAt: 10,
				updatedAt: 10,
			},
		});
		expect(useBotHostStore.getState().openLoops[0]?.topic).toBe("Watch CI");

		emitLocalEvent({
			type: "approval.deferred",
			deferred: {
				id: "da-1",
				botId: "chief",
				title: "Send email",
				actionSummary: "Send summary",
				toolName: "mail",
				argsJson: "{}",
				riskCategory: "external",
				tainted: false,
				status: "pending",
				createdAt: 10,
			},
		});
		expect(useBotHostStore.getState().deferredApprovals[0]?.status).toBe("pending");

		emitLocalEvent({
			type: "approval.deferred.resolved",
			deferred: {
				id: "da-1",
				botId: "chief",
				title: "Send email",
				actionSummary: "Send summary",
				toolName: "mail",
				argsJson: "{}",
				riskCategory: "external",
				tainted: false,
				status: "rejected",
				createdAt: 10,
				resolvedAt: 55,
				resolutionNote: "Hold off",
			},
		});
		expect(useBotHostStore.getState().deferredApprovals[0]).toMatchObject({
			status: "rejected",
			resolutionNote: "Hold off",
		});

		emitLocalEvent({
			type: "brain.committed",
			commit: { sha: "111aaaa", shortSha: "111aaaa", message: "dream", author: "archivist", date: "2026-12-27" },
		});
		expect(useBotHostStore.getState().brainCommits[0]?.sha).toBe("111aaaa");

		emitLocalEvent({
			type: "companion.nodes",
			nodes: [
				{
					deviceId: "win-1",
					hostname: "Workstation",
					platform: "win32",
					online: true,
					capabilities: ["local_git"],
					lastSeenAt: 100,
				},
			],
		});
		expect(useBotHostStore.getState().companionNodes[0]?.deviceId).toBe("win-1");

		// Disconnecting resets all new transient state fields cleanly.
		useBotHostStore.getState().disconnect();
		const reset = useBotHostStore.getState();
		expect(reset.briefings).toEqual([]);
		expect(reset.openLoops).toEqual([]);
		expect(reset.deferredApprovals).toEqual([]);
		expect(reset.brainFiles).toEqual([]);
		expect(reset.brainCommits).toEqual([]);
		expect(reset.executiveSettings).toBeNull();
		expect(reset.activityHealth).toEqual([]);
		expect(reset.companionNodes).toEqual([]);
		expect(reset.companionLocalStatus).toBeNull();
		expect(reset.channelStatuses).toEqual([]);
	});

	it("auto-links companion bridge best-effort without blocking connect() or connectSavedRemoteHost()", async () => {
		const connectCompanionBridge = vi.fn().mockRejectedValueOnce(new Error("bridge offline")).mockResolvedValueOnce({
			connected: true,
			remoteUrl: "https://saved.example.com",
			nodeId: "mac-local",
			lastSyncAt: null,
			error: null,
		});
		const selectSavedHost = vi.fn(async () => ({
			baseUrl: "https://saved.example.com",
			token: "saved-token",
			host: {
				id: "h-saved",
				name: "Saved VPS",
				baseUrl: "https://saved.example.com",
				lastConnectedAt: 1,
			},
		}));
		globalThis.window = {
			omp: {
				botHost: {
					...credentialStore,
					listSavedHosts: vi.fn(async () => []),
					selectSavedHost,
				},
				bots: {
					connectCompanionBridge,
				},
			},
		} as unknown as Window & typeof globalThis;

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/pair")) return jsonResponse({ token: "paired-token" });
			if (url.endsWith("/api/events")) return jsonResponse({ ticket: "ws-ticket" });
			if (url.endsWith("/api/bootstrap")) return jsonResponse(bootstrap());
			return jsonResponse({});
		}) as unknown as typeof fetch;

		// connect() succeeds even when connectCompanionBridge rejects!
		await useBotHostStore.getState().connect("https://paired.example.com", "CODE123", "remote");
		expect(useBotHostStore.getState().hostBootstrapLoaded).toBe(true);
		expect(connectCompanionBridge).toHaveBeenCalledWith({
			remoteUrl: "https://paired.example.com",
			token: "paired-token",
		});

		// connectSavedRemoteHost() also triggers connectCompanionBridge and updates companionLocalStatus.
		await useBotHostStore.getState().connectSavedRemoteHost("h-saved");
		expect(useBotHostStore.getState().hostBootstrapLoaded).toBe(true);
		await vi.waitFor(() => {
			expect(useBotHostStore.getState().companionLocalStatus).toMatchObject({
				connected: true,
				remoteUrl: "https://saved.example.com",
				nodeId: "mac-local",
			});
		});
		expect(connectCompanionBridge).toHaveBeenCalledWith({
			remoteUrl: "https://saved.example.com",
			token: "saved-token",
		});
	});

	it("never swallows { ok: false, error } from local IPC for writeBrainFile, generateBriefingAudio, and resolveDeferredApproval", async () => {
		const updatedFailedApproval = {
			id: "def-fail",
			botId: "chief",
			title: "Push tag",
			actionSummary: "git push",
			toolName: "bash",
			argsJson: "{}",
			riskCategory: "external_write",
			tainted: false,
			status: "pending" as const,
			createdAt: 100,
			resolutionNote: "Command exited 1",
		};
		const writeBrainFile = vi.fn(async () => ({ ok: false, path: "SOUL.md", error: "SOUL.md is protected" }));
		const generateBriefingAudio = vi
			.fn()
			.mockResolvedValueOnce({ ok: false, error: "TTS engine offline" })
			.mockResolvedValueOnce({ ok: true, audioBase64: "UklGRg==", mimeType: "audio/mpeg" });
		const resolveDeferredApproval = vi
			.fn()
			.mockResolvedValueOnce({ ok: false, approval: updatedFailedApproval, error: "Execution failed" })
			.mockResolvedValueOnce({
				ok: true,
				approval: { ...updatedFailedApproval, status: "expired" as const },
			});

		globalThis.window = {
			omp: {
				botHost: credentialStore,
				bots: {
					writeBrainFile,
					generateBriefingAudio,
					resolveDeferredApproval,
				},
			},
		} as unknown as Window & typeof globalThis;

		const existingBriefing = {
			id: "bf-audio",
			botId: "chief",
			tier: "proactive" as const,
			title: "Audio Brief",
			summary: "Summary",
			bodyMd: "Body",
			topicTags: [],
			deliveredAt: 100,
			readAt: null,
			rating: 0 as const,
			createdAt: 100,
		};

		useBotHostStore.setState({
			hostMode: "local",
			connection: null,
			connected: true,
			brainFiles: [{ path: "SOUL.md", size: 50, updatedAt: 10, protected: true }],
			briefings: [existingBriefing],
			deferredApprovals: [{ ...updatedFailedApproval, resolutionNote: null }],
		});

		// writeBrainFile rejects and does NOT mutate brainFiles
		await expect(useBotHostStore.getState().writeBrainFile("SOUL.md", "tampered")).rejects.toThrow(
			"SOUL.md is protected",
		);
		expect(useBotHostStore.getState().brainFiles[0]?.size).toBe(50);

		// generateBriefingAudio rejects on { ok: false, error }, then reads mimeType fallback on success
		await expect(useBotHostStore.getState().generateBriefingAudio("bf-audio")).rejects.toThrow("TTS engine offline");
		const withAudio = await useBotHostStore.getState().generateBriefingAudio("bf-audio");
		expect(withAudio).toMatchObject({ audioBase64: "UklGRg==", audioMimeType: "audio/mpeg" });

		// resolveDeferredApproval upserts returned approval even when ok === false, then throws error
		await expect(useBotHostStore.getState().resolveDeferredApproval("def-fail", true, "try")).rejects.toThrow(
			"Execution failed",
		);
		expect(useBotHostStore.getState().deferredApprovals[0]?.resolutionNote).toBe("Command exited 1");

		// Passing 4th arg resolution="expired" forwards all 4 args to local IPC
		const expired = await useBotHostStore.getState().resolveDeferredApproval("def-fail", false, "stale", "expired");
		expect(resolveDeferredApproval).toHaveBeenLastCalledWith("def-fail", false, "stale", "expired");
		expect(expired?.status).toBe("expired");
	});

	it("preserves other bots' briefings/openLoops/deferredApprovals on scoped loads and loads companion nodes + links saved hosts in local mode", async () => {
		const listBriefings = vi.fn(async () => [
			{
				id: "bf-worker-new",
				botId: "worker",
				tier: "digest" as const,
				title: "Worker digest",
				summary: "Updated worker summary",
				bodyMd: "Body",
				topicTags: [],
				deliveredAt: 200,
				readAt: null,
				rating: 0 as const,
				createdAt: 200,
			},
		]);
		const listOpenLoops = vi.fn(async () => []);
		const listDeferredApprovals = vi.fn(async () => []);
		const listCompanionNodes = vi.fn(async () => [
			{
				deviceId: "mac-local-1",
				hostname: "Zachs-MacBook",
				platform: "darwin",
				online: true,
				capabilities: ["omp_sessions"],
				lastSeenAt: 1000,
			},
		]);
		const getCompanionStatus = vi.fn(async () => ({
			connected: true,
			remoteUrl: "https://vps.example.com",
			nodeId: "mac-local-1",
			lastSyncAt: "2026-12-27T12:00:00Z",
			error: null,
		}));
		const linkCompanion = vi.fn(async (savedHostId: string) => ({
			ok: true,
			remoteUrl: `https://${savedHostId}.example.com`,
			status: {
				connected: true,
				remoteUrl: `https://${savedHostId}.example.com`,
				nodeId: "mac-local-1",
				lastSyncAt: null,
				error: null,
			},
		}));
		const recordBriefingSignal = vi.fn(async (id: string, signal: "replied" | "dismissed") => ({
			id,
			botId: "chief",
			tier: "proactive" as const,
			title: "Chief Brief",
			summary: `Signal: ${signal}`,
			bodyMd: "Body",
			topicTags: [],
			deliveredAt: 100,
			readAt: 555,
			rating: 0 as const,
			createdAt: 100,
		}));

		globalThis.window = {
			omp: {
				botHost: { ...credentialStore, linkCompanion },
				bots: {
					listBriefings,
					listOpenLoops,
					listDeferredApprovals,
					listCompanionNodes,
					getCompanionStatus,
					recordBriefingSignal,
				},
			},
		} as unknown as Window & typeof globalThis;

		useBotHostStore.setState({
			hostMode: "local",
			connection: null,
			connected: true,
			briefings: [
				{
					id: "bf-chief",
					botId: "chief",
					tier: "proactive",
					title: "Chief Brief",
					summary: "Important",
					bodyMd: "Body",
					topicTags: [],
					deliveredAt: 100,
					readAt: null,
					rating: 0,
					createdAt: 100,
				},
				{
					id: "bf-worker-old",
					botId: "worker",
					tier: "digest",
					title: "Old worker",
					summary: "Old",
					bodyMd: "Body",
					topicTags: [],
					deliveredAt: 50,
					readAt: null,
					rating: 0,
					createdAt: 50,
				},
			],
			openLoops: [
				{
					id: "ol-chief",
					botId: "chief",
					topic: "Chief loop",
					kind: "commitment",
					summary: "",
					whyItMatters: "",
					status: "active",
					checkIntervalMin: 60,
					nextCheckAt: 200,
					lastCheckedAt: null,
					lastNotifiedAt: null,
					lastSnapshot: null,
					ownerBotId: null,
					sourceRef: null,
					salience: 0.9,
					createdAt: 100,
					updatedAt: 100,
				},
			],
			deferredApprovals: [
				{
					id: "def-chief",
					botId: "chief",
					title: "Chief action",
					actionSummary: "Deploy",
					toolName: "bash",
					argsJson: "{}",
					riskCategory: "external_write",
					tainted: false,
					status: "pending",
					createdAt: 100,
				},
			],
		});

		await useBotHostStore.getState().loadBriefings({ botId: "worker" });
		await useBotHostStore.getState().loadOpenLoops({ botId: "worker" });
		await useBotHostStore.getState().loadDeferredApprovals({ botId: "worker" });

		// Chief's items are preserved; worker's old briefing is replaced by new worker briefing!
		expect(useBotHostStore.getState().briefings.map(b => b.id)).toEqual(["bf-worker-new", "bf-chief"]);
		expect(useBotHostStore.getState().openLoops.map(l => l.id)).toEqual(["ol-chief"]);
		expect(useBotHostStore.getState().deferredApprovals.map(d => d.id)).toEqual(["def-chief"]);

		// Local loadCompanionNodes uses bridge.listCompanionNodes() instead of wiping to []
		const nodes = await useBotHostStore.getState().loadCompanionNodes();
		expect(listCompanionNodes).toHaveBeenCalledTimes(1);
		expect(nodes).toHaveLength(1);
		expect(useBotHostStore.getState().companionNodes[0]?.deviceId).toBe("mac-local-1");

		// linkCompanionToSavedHost calls botHost.linkCompanion and refreshes status + nodes
		const linkRes = await useBotHostStore.getState().linkCompanionToSavedHost("host-vps-1");
		expect(linkCompanion).toHaveBeenCalledWith("host-vps-1");
		expect(linkRes.ok).toBe(true);
		expect(useBotHostStore.getState().companionLocalStatus?.connected).toBe(true);

		// recordBriefingSignal upserts returned briefing in store
		const signaled = await useBotHostStore.getState().recordBriefingSignal("bf-chief", "dismissed");
		expect(recordBriefingSignal).toHaveBeenCalledWith("bf-chief", "dismissed");
		expect(signaled?.readAt).toBe(555);
	});

	it("normalizes remote syncCompanionNow/triggerBackgroundTrack/speculative actions, mirrors activitySources to local MacBook, and handles executive events/notifications/attention", async () => {
		const localUpdateExec = vi.fn(async patch => patch);
		const localListBrainFiles = vi.fn(async () => [{ path: "MEMORY.md", size: 88, updatedAt: 500 }]);
		const localGetCompanionStatus = vi.fn(async () => ({
			connected: true,
			remoteUrl: connection.baseUrl,
			nodeId: "mac-hydrated",
			lastSyncAt: null,
			error: null,
		}));
		const localConnectCompanion = vi.fn(async () => ({ ok: true }));
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];

		globalThis.window = {
			omp: {
				botHost: credentialStore,
				bots: {
					updateExecutiveSettings: localUpdateExec,
					listBrainFiles: localListBrainFiles,
					getCompanionStatus: localGetCompanionStatus,
					connectCompanionBridge: localConnectCompanion,
				},
			},
		} as unknown as Window & typeof globalThis;

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });

			if (url.endsWith("/api/pair")) return jsonResponse({ token: "paired-tok" });
			if (url.endsWith("/api/events")) return jsonResponse({ ticket: "ws-ticket" });
			if (url.endsWith("/api/bootstrap")) return jsonResponse(bootstrap([bot("chief")]));
			if (url.endsWith("/api/bots/chief/messages")) return jsonResponse({ messages: [] });
			if (url.endsWith("/api/bots/chief/computer")) {
				return jsonResponse({
					computer: { botId: "chief", state: "running", containerId: null, ip: null, takeover: false },
				});
			}
			if (url.endsWith("/api/companion/sync")) {
				const syncCallCount = calls.filter(c => c.url.endsWith("/api/companion/sync")).length;
				if (syncCallCount === 1) {
					return jsonResponse({ ok: false, syncedNodes: [], error: "No online desktop nodes connected." });
				}
				return jsonResponse({
					ok: true,
					memoriesPulled: 2,
					memoriesPushed: 3,
					openLoopsPulled: 1,
					openLoopsPushed: 1,
					errors: [{ nodeId: "mac-2", error: "timeout" }],
				});
			}
			if (url.endsWith("/api/bots/chief/trigger-track")) {
				return jsonResponse({ ok: true, run: { id: "run-remote-track-7" } });
			}
			if (url.endsWith("/api/briefings/bf-spec/speculative/merge")) {
				return jsonResponse({ ok: true, output: "Fast-forward merged shadow branch" });
			}
			if (url.endsWith("/api/briefings/bf-spec-2/speculative/discard")) {
				return jsonResponse({ ok: true, output: "Removed shadow worktree" });
			}
			if (url.endsWith("/api/briefings/bf-spec/signal")) {
				return jsonResponse({
					briefing: {
						id: "bf-spec",
						botId: "chief",
						tier: "proactive",
						title: "Shadow PR",
						summary: "Done",
						bodyMd: "Body",
						topicTags: [],
						deliveredAt: 100,
						readAt: 999,
						rating: 0,
						createdAt: 100,
					},
				});
			}
			if (url.endsWith("/api/deferred-approvals/def-rem/resolve")) {
				return jsonResponse({
					ok: true,
					approval: {
						id: "def-rem",
						botId: "chief",
						title: "Post tweet",
						actionSummary: "Tweet",
						toolName: "http",
						argsJson: "{}",
						riskCategory: "external",
						tainted: false,
						status: "expired",
						createdAt: 100,
					},
				});
			}
			if (url.endsWith("/api/executive-settings") && method === "PUT") {
				return jsonResponse({
					settings: {
						enabled: true,
						autonomyTrack: "executive",
						quietHours: { enabled: false, startHour: 23, endHour: 8 },
						heartbeatIntervalMin: 60,
						sleepDreamIntervalHours: 6,
						proactiveDailyQuota: 5,
						allowSpeculativeWorktrees: true,
						deferExternalWritesToInbox: true,
						enableVoiceBriefing: false,
						activitySources: {
							enabledSources: {
								omp: true,
								orca: true,
								claude: true,
								codex: true,
								gemini: true,
								github: true,
								local_git: true,
								"norn-m": true,
								screenpipe: true,
								activitywatch: true,
							},
							excludedPaths: ["~/Secrets"],
						},
						messagingChannels: [],
					},
				});
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		// connect() calls connectCompanionBridge({ ok: true }) and then hydrates via getCompanionStatus()
		await useBotHostStore.getState().connect(connection.baseUrl, "CODE-1", "remote");
		await vi.waitFor(() => {
			expect(useBotHostStore.getState().companionLocalStatus?.nodeId).toBe("mac-hydrated");
		});

		// Remote syncCompanionNow respects ok: false when 0 nodes online, then normalizes counts & errors array
		const syncFail = await useBotHostStore.getState().syncCompanionNow();
		expect(syncFail).toMatchObject({ ok: false, syncedAt: null, error: "No online desktop nodes connected." });
		expect(useBotHostStore.getState().companionLocalStatus?.lastSyncAt).toBeNull();

		const syncPartial = await useBotHostStore.getState().syncCompanionNow();
		expect(syncPartial).toMatchObject({
			ok: true,
			memoriesSynced: 5,
			openLoopsSynced: 2,
			error: "mac-2: timeout",
		});
		expect(typeof syncPartial.syncedAt).toBe("string");

		// Remote triggerBackgroundTrack normalizes res.run.id -> runId
		const trig = await useBotHostStore.getState().triggerBackgroundTrack("chief", "heartbeat");
		expect(trig).toMatchObject({ ok: true, runId: "run-remote-track-7" });

		// Remote merge/discard speculative normalizes output -> message and clears speculativeBranch + sets resolution immediately
		useBotHostStore.setState({
			briefings: [
				{
					id: "bf-spec",
					botId: "chief",
					tier: "proactive",
					title: "Shadow PR",
					summary: "Ready",
					bodyMd: "Body",
					speculativeBranch: "bot/spec-1",
					topicTags: [],
					deliveredAt: 100,
					readAt: null,
					rating: 0,
					createdAt: 100,
				},
				{
					id: "bf-spec-2",
					botId: "chief",
					tier: "urgent",
					title: "Shadow PR 2",
					summary: "Ready 2",
					bodyMd: "Body",
					speculativeBranch: "bot/spec-2",
					topicTags: [],
					deliveredAt: 100,
					readAt: null,
					rating: 0,
					createdAt: 100,
				},
			],
		});
		// Attention includes the 2 unread proactive/urgent briefings!
		expect(computeBotTotalAttention(useBotHostStore.getState())).toBe(2);

		const merged = await useBotHostStore.getState().mergeSpeculativeBranch("bf-spec");
		expect(merged).toMatchObject({ ok: true, message: "Fast-forward merged shadow branch" });
		expect(useBotHostStore.getState().briefings.find(b => b.id === "bf-spec")).toMatchObject({
			speculativeBranch: null,
			speculativeResolution: "merged",
		});

		const discarded = await useBotHostStore.getState().discardSpeculativeBranch("bf-spec-2");
		expect(discarded).toMatchObject({ ok: true, message: "Removed shadow worktree" });
		expect(useBotHostStore.getState().briefings.find(b => b.id === "bf-spec-2")).toMatchObject({
			speculativeBranch: null,
			speculativeResolution: "discarded",
		});

		// Remote recordBriefingSignal posts to /api/briefings/:id/signal
		await useBotHostStore.getState().recordBriefingSignal("bf-spec", "replied");
		expect(calls.some(c => c.url.endsWith("/api/briefings/bf-spec/signal") && c.method === "POST")).toBe(true);

		// Remote resolveDeferredApproval sends { status: "expired" }
		await useBotHostStore.getState().resolveDeferredApproval("def-rem", false, "ignore", "expired");
		const resolveCall = calls.find(c => c.url.endsWith("/api/deferred-approvals/def-rem/resolve"));
		expect(resolveCall?.body).toMatchObject({ approved: false, status: "expired", note: "ignore" });

		// Remote updateExecutiveSettings mirrors activitySources exclusions back to local MacBook!
		await useBotHostStore.getState().updateExecutiveSettings({
			activitySources: { excludedPaths: ["~/Secrets"] },
		});
		expect(localUpdateExec).toHaveBeenCalledWith({
			activitySources: { excludedPaths: ["~/Secrets"] },
		});

		// Legacy deep-link setActiveTarget with stale drawer opens the bot's chat directly without drawer redirects
		useBotHostStore.getState().setActiveTarget({ kind: "bot", id: "chief", drawer: "inbox" });
		expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: "chief" });
	});

	it("advertises executive local capabilities, notifies on approval.deferred & proactive/urgent briefings, refreshes brainFiles on brain.committed, and handles companion.status", async () => {
		const listenerState: { handler: ((event: unknown) => void) | null } = { handler: null };
		const listBrainFiles = vi.fn(async () => [{ path: "MEMORY.md", size: 120, updatedAt: 999 }]);
		globalThis.window = {
			omp: {
				botHost: credentialStore,
				bots: {
					bootstrap: vi.fn(async () => ({ ...bootstrap([{ ...bot("chief"), isMain: true }]) })),
					onEvent: vi.fn((cb: (event: unknown) => void) => {
						listenerState.handler = cb;
						return () => {
							listenerState.handler = null;
						};
					}),
					loadMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => ({
						botId: "chief",
						state: "running",
						containerId: null,
						ip: null,
						takeover: false,
					})),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					listBrainFiles,
				},
			},
		} as unknown as Window & typeof globalThis;

		useUiStore.setState({ botsOpen: false });
		useToastStore.setState({ toasts: [] });

		await useBotHostStore.getState().switchHostMode("local");
		const caps = useBotHostStore.getState().hostCapabilities;
		expect(caps).toContain("executive-chief");
		expect(caps).toContain("companion-bridge");
		expect(caps).toContain("channels");

		// 1. approval.deferred pushes warning toast & increases total attention
		listenerState.handler?.({
			type: "approval.deferred",
			deferred: {
				id: "da-notify-1",
				botId: "chief",
				title: "Publish release tag",
				actionSummary: "git push origin v3.0.0",
				toolName: "bash",
				argsJson: "{}",
				riskCategory: "external_write",
				tainted: false,
				status: "pending",
				createdAt: 100,
			},
		});
		expect(
			useToastStore
				.getState()
				.toasts.some(t => t.variant === "warning" && t.message.includes("Publish release tag")),
		).toBe(true);
		expect(useBotAttentionStore.getState().totalAttention).toBe(1);

		// 2. briefing.created updates targetSummaries & unreadCounts for non-silent_log tiers; proactive/urgent also fires toast without double-counting attention
		useToastStore.setState({ toasts: [] });
		listenerState.handler?.({
			type: "briefing.created",
			briefing: {
				id: "bf-digest-1",
				botId: "chief",
				tier: "digest",
				title: "Quiet Digest",
				summary: "Low priority recap",
				bodyMd: "Body",
				topicTags: [],
				deliveredAt: 100,
				readAt: null,
				rating: 0,
				createdAt: 100,
			},
		});
		expect(useToastStore.getState().toasts).toHaveLength(0);
		expect(useBotHostStore.getState().targetSummaries["bot:chief"]).toMatchObject({
			lastMessageAt: 100,
			lastPreview: "Quiet Digest",
		});
		expect(useBotHostStore.getState().unreadCounts["bot:chief"]).toBe(1);
		expect(useBotAttentionStore.getState().totalAttention).toBe(2);

		listenerState.handler?.({
			type: "briefing.created",
			briefing: {
				id: "bf-urgent-1",
				botId: "chief",
				tier: "urgent",
				title: "CI Pipeline Red",
				summary: "Main branch build failed",
				bodyMd: "Body",
				topicTags: [],
				deliveredAt: 101,
				readAt: null,
				rating: 0,
				createdAt: 101,
			},
		});
		expect(
			useToastStore
				.getState()
				.toasts.some(t => t.variant === "warning" && t.message.includes("Main branch build failed")),
		).toBe(true);
		expect(useBotHostStore.getState().targetSummaries["bot:chief"]).toMatchObject({
			lastMessageAt: 101,
			lastPreview: "CI Pipeline Red",
		});
		expect(useBotHostStore.getState().unreadCounts["bot:chief"]).toBe(2);
		expect(useBotAttentionStore.getState().totalAttention).toBe(3);

		// 3. brain.committed lazily refreshes brainFiles
		listenerState.handler?.({
			type: "brain.committed",
			commit: { sha: "aaa1111", shortSha: "aaa1111", message: "update memory", author: "chief", date: "2026-12-27" },
		});
		await vi.waitFor(() => {
			expect(listBrainFiles).toHaveBeenCalledTimes(1);
			expect(useBotHostStore.getState().brainFiles[0]?.path).toBe("MEMORY.md");
		});

		// 4. companion.status updates companionLocalStatus live
		listenerState.handler?.({
			type: "companion.status",
			status: {
				connected: true,
				remoteUrl: "https://vps.example.com",
				nodeId: "mac-live",
				lastSyncAt: "2026-12-27T15:00:00Z",
				error: null,
			},
		});
		expect(useBotHostStore.getState().companionLocalStatus).toMatchObject({
			connected: true,
			nodeId: "mac-live",
			remoteUrl: "https://vps.example.com",
		});
	});

	it("merges non-silent briefings into targetSummaries, handles humanRequests CRUD + vault secrets (local & remote), and processes Plan 26 live events", async () => {
		const chief = { ...bot("chief"), name: "Chief", isMain: true };
		const ops = { ...bot("ops"), name: "Ops" };

		// Direct helper check: skips silent_log and older briefings, picks newest non-silent title/summary
		const merged = mergeBriefingSummaryIntoTargets(
			{
				"bot:chief": { lastMessageAt: 500, lastPreview: "Old DM", unreadCount: 0, lastReadAt: 500 },
			},
			[
				{
					id: "bf-old",
					botId: "chief",
					tier: "proactive",
					title: "Older Briefing",
					summary: "Should be ignored",
					bodyMd: "Old",
					topicTags: [],
					deliveredAt: 400,
					readAt: null,
					rating: 0,
					createdAt: 400,
				},
				{
					id: "bf-silent",
					botId: "chief",
					tier: "silent_log",
					title: "Silent Trace",
					summary: "Should be ignored",
					bodyMd: "Silent",
					topicTags: [],
					deliveredAt: 900,
					readAt: null,
					rating: 0,
					createdAt: 900,
				},
				{
					id: "bf-new",
					botId: "chief",
					tier: "proactive",
					title: "Nightly Perf Summary",
					summary: "Latency down 22%",
					bodyMd: "Details",
					topicTags: [],
					deliveredAt: 800,
					readAt: null,
					rating: 0,
					createdAt: 800,
				},
			],
			[chief, ops],
		);
		expect(merged["bot:chief"]).toMatchObject({
			lastMessageAt: 800,
			lastPreview: "Nightly Perf Summary",
		});

		// Local mode: bootstrap hydrates humanRequests & briefing summaries, live events update previews/attention, actions enforce ok:false throws
		const listenerState: { handler: ((event: unknown) => void) | null } = { handler: null };
		const localListHumanRequests = vi.fn(async (opts?: { botId?: string }) =>
			opts?.botId === "ops"
				? [
						{
							id: "hr-ops-1",
							botId: "ops",
							kind: "permission" as const,
							title: "Grant S3 read access",
							reason: "Need log bucket access",
							status: "pending" as const,
							createdAt: 2000,
						},
					]
				: [],
		);
		const localFulfillHumanRequest = vi
			.fn()
			.mockResolvedValueOnce({ ok: false, error: "Vault encryption unavailable" })
			.mockResolvedValueOnce({
				ok: true,
				request: {
					id: "hr-boot-1",
					botId: "chief",
					kind: "secret" as const,
					title: "Provide API key",
					reason: "Required for search",
					secretKeyName: "SEARCH_API_KEY",
					status: "fulfilled" as const,
					createdAt: 1000,
					resolvedAt: 2500,
				},
			});
		const localDeclineHumanRequest = vi.fn(async (id: string, note?: string) => ({
			ok: true,
			request: {
				id,
				botId: "ops",
				kind: "permission" as const,
				title: "Grant S3 read access",
				reason: "Need log bucket access",
				status: "declined" as const,
				responseNote: note ?? null,
				createdAt: 2000,
				resolvedAt: 2600,
			},
		}));
		const localListBriefings = vi.fn(async () => [
			{
				id: "bf-load-1",
				botId: "ops",
				tier: "digest" as const,
				title: "Ops Morning Digest",
				summary: "All clusters green",
				bodyMd: "All clusters green",
				topicTags: [],
				deliveredAt: 1800,
				readAt: null,
				rating: 0,
				createdAt: 1800,
			},
		]);
		const localListVaultSecrets = vi.fn(async () => [
			{
				keyName: "GITHUB_TOKEN",
				description: "CI read",
				scope: "actions:read",
				maskedHint: "ghp_...99",
				createdAt: 100,
				updatedAt: 100,
			},
		]);
		const localSetVaultSecret = vi.fn(async (keyName: string) => ({
			ok: true,
			secret: {
				keyName,
				description: "",
				scope: "default",
				maskedHint: "sk-...12",
				createdAt: 200,
				updatedAt: 200,
			},
		}));
		const localDeleteVaultSecret = vi.fn(async () => ({ ok: true, deleted: true }));

		globalThis.window = {
			omp: {
				botHost: credentialStore,
				bots: {
					bootstrap: vi.fn(async () => ({
						...bootstrap([chief, ops]),
						briefings: [
							{
								id: "bf-boot-1",
								botId: "chief",
								tier: "proactive",
								title: "Bootstrap Chief Update",
								summary: "PR merged",
								bodyMd: "PR merged",
								topicTags: [],
								deliveredAt: 1200,
								readAt: 1200,
								rating: 0,
								createdAt: 1200,
							},
						],
						humanRequests: [
							{
								id: "hr-boot-1",
								botId: "chief",
								kind: "secret",
								title: "Provide API key",
								reason: "Required for search",
								secretKeyName: "SEARCH_API_KEY",
								status: "pending",
								createdAt: 1000,
							},
						],
					})),
					onEvent: vi.fn((cb: (event: unknown) => void) => {
						listenerState.handler = cb;
						return () => {
							listenerState.handler = null;
						};
					}),
					loadMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => ({
						botId: "chief",
						state: "running",
						containerId: null,
						ip: null,
						takeover: false,
					})),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					listBriefings: localListBriefings,
					listHumanRequests: localListHumanRequests,
					fulfillHumanRequest: localFulfillHumanRequest,
					declineHumanRequest: localDeclineHumanRequest,
					listVaultSecrets: localListVaultSecrets,
					setVaultSecret: localSetVaultSecret,
					deleteVaultSecret: localDeleteVaultSecret,
				},
			},
		} as unknown as Window & typeof globalThis;

		useUiStore.setState({ botsOpen: false });
		useToastStore.setState({ toasts: [] });

		await useBotHostStore.getState().switchHostMode("local");
		expect(useBotHostStore.getState().humanRequests).toHaveLength(1);
		expect(useBotHostStore.getState().targetSummaries["bot:chief"]).toMatchObject({
			lastMessageAt: 1200,
			lastPreview: "Bootstrap Chief Update",
		});
		expect(useBotAttentionStore.getState().totalAttention).toBe(1);

		// loadBriefings merges into targetSummaries and counts unread digest in totalAttention (P1-11)
		await useBotHostStore.getState().loadBriefings({ botId: "ops" });
		expect(useBotHostStore.getState().targetSummaries["bot:ops"]).toMatchObject({
			lastMessageAt: 1800,
			lastPreview: "Ops Morning Digest",
		});
		expect(useBotAttentionStore.getState().totalAttention).toBe(2);

		// Scoped loadHumanRequests({ botId: "ops" }) preserves chief's requests!
		await useBotHostStore.getState().loadHumanRequests({ botId: "ops" });
		expect(
			useBotHostStore
				.getState()
				.humanRequests.map(r => r.id)
				.sort(),
		).toEqual(["hr-boot-1", "hr-ops-1"]);
		expect(useBotAttentionStore.getState().totalAttention).toBe(3);

		// fulfillHumanRequest throws on { ok: false, error } and upserts on success
		await expect(
			useBotHostStore.getState().fulfillHumanRequest("hr-boot-1", { secretValue: "sk-123" }),
		).rejects.toThrow("Vault encryption unavailable");
		const fulfilled = await useBotHostStore.getState().fulfillHumanRequest("hr-boot-1", { secretValue: "sk-123" });
		expect(fulfilled?.status).toBe("fulfilled");
		expect(useBotHostStore.getState().humanRequests.find(r => r.id === "hr-boot-1")?.status).toBe("fulfilled");
		expect(useBotAttentionStore.getState().totalAttention).toBe(2);

		// declineHumanRequest upserts declined request
		const declined = await useBotHostStore.getState().declineHumanRequest("hr-ops-1", "Not needed");
		expect(declined?.status).toBe("declined");
		expect(useBotAttentionStore.getState().totalAttention).toBe(1);

		// Local vault secret actions
		expect(await useBotHostStore.getState().listVaultSecrets()).toHaveLength(1);
		expect((await useBotHostStore.getState().setVaultSecret("OPENAI_API_KEY", "sk-x"))?.keyName).toBe(
			"OPENAI_API_KEY",
		);
		expect(await useBotHostStore.getState().deleteVaultSecret("OPENAI_API_KEY")).toBe(true);

		// Live event: human_request.created updates targetSummaries, fires warning toast, increments attention
		useToastStore.setState({ toasts: [] });
		listenerState.handler?.({
			type: "human_request.created",
			request: {
				id: "hr-live-1",
				botId: "ops",
				kind: "payment_budget",
				title: "Approve $20 GPU budget",
				reason: "Need A100 instance for 4h eval",
				status: "pending",
				createdAt: 3000,
			},
		});
		expect(useBotHostStore.getState().targetSummaries["bot:ops"]).toMatchObject({
			lastMessageAt: 3000,
			lastPreview: "Approve $20 GPU budget",
		});
		expect(
			useToastStore
				.getState()
				.toasts.some(t => t.variant === "warning" && t.message.includes("Approve $20 GPU budget")),
		).toBe(true);
		expect(useBotAttentionStore.getState().totalAttention).toBe(2);

		// Live event: evolution.recorded is a complete UI no-op (zero toasts, zero attention change)
		useToastStore.setState({ toasts: [] });
		listenerState.handler?.({
			type: "evolution.recorded",
			entry: {
				id: "ev-1",
				botId: "chief",
				kind: "prompt",
				target: "SOUL.md",
				hypothesis: "Shorter daily recap",
				status: "active",
				createdAt: 3100,
			},
		});
		expect(useToastStore.getState().toasts).toHaveLength(0);
		expect(useBotAttentionStore.getState().totalAttention).toBe(2);

		// Live event: human_request.resolved updates item and clears its attention (digest briefing remains unread)
		listenerState.handler?.({
			type: "human_request.resolved",
			request: {
				id: "hr-live-1",
				botId: "ops",
				kind: "payment_budget",
				title: "Approve $20 GPU budget",
				reason: "Need A100 instance for 4h eval",
				status: "fulfilled",
				createdAt: 3000,
				resolvedAt: 3200,
			},
		});
		expect(useBotHostStore.getState().humanRequests.find(r => r.id === "hr-live-1")?.status).toBe("fulfilled");
		expect(useBotAttentionStore.getState().totalAttention).toBe(1);

		// Remote REST mode: verify /api/human-requests* and /api/vault/secrets* + disconnect reset
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });
			if (url.endsWith("/api/pair")) return jsonResponse({ token: "tok-rem" });
			if (url.endsWith("/api/events")) return jsonResponse({ ticket: "ws-rem" });
			if (url.endsWith("/api/bootstrap")) return jsonResponse(bootstrap([chief]));
			if (url.endsWith("/api/bots/chief/messages")) return jsonResponse({ messages: [] });
			if (url.endsWith("/api/bots/chief/computer")) {
				return jsonResponse({
					computer: { botId: "chief", state: "running", containerId: null, ip: null, takeover: false },
				});
			}
			if (url.includes("/api/human-requests?botId=chief&status=pending")) {
				return jsonResponse({
					requests: [
						{
							id: "hr-rem-1",
							botId: "chief",
							kind: "secret",
							title: "Remote Token",
							reason: "Need token",
							secretKeyName: "REM_KEY",
							status: "pending",
							createdAt: 4000,
						},
					],
				});
			}
			if (url.endsWith("/api/human-requests/hr-rem-1/fulfill")) {
				return jsonResponse({
					ok: true,
					request: {
						id: "hr-rem-1",
						botId: "chief",
						kind: "secret",
						title: "Remote Token",
						reason: "Need token",
						secretKeyName: "REM_KEY",
						status: "fulfilled",
						createdAt: 4000,
						resolvedAt: 4100,
					},
				});
			}
			if (url.endsWith("/api/human-requests/hr-rem-2/decline")) {
				return jsonResponse({ ok: false, error: "Already expired" });
			}
			if (url.endsWith("/api/vault/secrets") && method === "GET") {
				return jsonResponse({
					secrets: [
						{
							keyName: "REM_KEY",
							description: "",
							scope: "default",
							maskedHint: "rm_...01",
							createdAt: 1,
							updatedAt: 1,
						},
					],
				});
			}
			if (url.endsWith("/api/vault/secrets") && method === "POST") {
				return jsonResponse({
					ok: true,
					secret: {
						keyName: "NEW_KEY",
						description: "desc",
						scope: "read",
						maskedHint: "nw_...02",
						createdAt: 2,
						updatedAt: 2,
					},
				});
			}
			if (url.endsWith("/api/vault/secrets/NEW_KEY") && method === "DELETE") {
				return jsonResponse({ ok: true, deleted: true });
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		await useBotHostStore.getState().connect(connection.baseUrl, "PAIR-1", "remote");
		expect(useBotHostStore.getState().humanRequests).toEqual([]);

		await useBotHostStore.getState().loadHumanRequests({ botId: "chief", status: "pending" });
		expect(useBotHostStore.getState().humanRequests).toHaveLength(1);

		const remFulfilled = await useBotHostStore
			.getState()
			.fulfillHumanRequest("hr-rem-1", { secretValue: "remote-secret" });
		expect(remFulfilled?.status).toBe("fulfilled");
		expect(
			calls.some(
				c =>
					c.url.endsWith("/api/human-requests/hr-rem-1/fulfill") &&
					c.method === "POST" &&
					(c.body as { secretValue?: string })?.secretValue === "remote-secret",
			),
		).toBe(true);

		await expect(useBotHostStore.getState().declineHumanRequest("hr-rem-2", "nope")).rejects.toThrow(
			"Already expired",
		);
		expect(await useBotHostStore.getState().listVaultSecrets()).toHaveLength(1);
		expect(
			(await useBotHostStore.getState().setVaultSecret("NEW_KEY", "val", { description: "desc", scope: "read" }))
				?.keyName,
		).toBe("NEW_KEY");
		expect(await useBotHostStore.getState().deleteVaultSecret("NEW_KEY")).toBe(true);

		// disconnect resets humanRequests
		useBotHostStore.getState().disconnect();
		expect(useBotHostStore.getState().humanRequests).toEqual([]);
	});

	it("marks briefing read on recordBriefingSignal('replied' | 'dismissed'), includes non-silent briefings in attention (P1-11), and blocks stale hydration loads from resurrecting resolved cards (P1-14)", async () => {
		const chief = { ...bot("chief"), name: "Chief", isMain: true };
		const listenerState: { handler: ((event: unknown) => void) | null } = { handler: null };

		let pendingBriefingsLoad = Promise.withResolvers<unknown>();
		let pendingDeferredLoad = Promise.withResolvers<unknown>();
		let pendingHumanLoad = Promise.withResolvers<unknown>();

		const staleBriefing = {
			id: "bf-race-1",
			botId: chief.id,
			tier: "digest" as const,
			title: "Morning Digest",
			summary: "Summary",
			bodyMd: "Body",
			topicTags: [],
			deliveredAt: 1000,
			readAt: null,
			rating: 0 as const,
			createdAt: 1000,
		};
		const staleDeferred = {
			id: "def-race-1",
			botId: chief.id,
			title: "Deferred write",
			actionSummary: "Push tag",
			toolName: "gh_release",
			argsJson: "{}",
			riskCategory: "external_write",
			tainted: false,
			status: "pending" as const,
			createdAt: 1000,
		};
		const staleHumanReq = {
			id: "hr-race-1",
			botId: chief.id,
			kind: "decision" as const,
			title: "Choose region",
			reason: "Need region",
			status: "pending" as const,
			createdAt: 1000,
		};

		globalThis.window = {
			omp: {
				botHost: credentialStore,
				bots: {
					bootstrap: vi.fn(async () => ({
						...bootstrap([chief]),
						briefings: [
							staleBriefing,
							{
								...staleBriefing,
								id: "bf-silent-ignore",
								tier: "silent_log" as const,
							},
						],
						deferredApprovals: [staleDeferred],
						humanRequests: [staleHumanReq],
					})),
					onEvent: vi.fn((cb: (event: unknown) => void) => {
						listenerState.handler = cb;
						return () => {
							listenerState.handler = null;
						};
					}),
					loadMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => ({
						botId: chief.id,
						state: "running",
						containerId: null,
						ip: null,
						takeover: false,
					})),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					listBriefings: vi.fn(() => pendingBriefingsLoad.promise),
					listDeferredApprovals: vi.fn(() => pendingDeferredLoad.promise),
					listHumanRequests: vi.fn(() => pendingHumanLoad.promise),
					recordBriefingSignal: vi.fn(async () => ({ ok: true })),
					resolveDeferredApproval: vi.fn(async () => ({ ok: true })),
					fulfillHumanRequest: vi.fn(async () => ({ ok: true })),
					declineHumanRequest: vi.fn(async () => ({ ok: true })),
				},
			},
		} as unknown as Window & typeof globalThis;

		await useBotHostStore.getState().switchHostMode("local");

		// P1-11: computeBotTotalAttention counts unread digest + pending deferred + pending humanRequest, excluding silent_log!
		expect(computeBotTotalAttention(useBotHostStore.getState())).toBe(3);

		// P1-14 (Mutation race): start slow hydrations for all three collections
		const slowBriefingsPromise = useBotHostStore.getState().loadBriefings();
		const slowDeferredPromise = useBotHostStore.getState().loadDeferredApprovals();
		const slowHumanPromise = useBotHostStore.getState().loadHumanRequests();
		expect(useBotHostStore.getState().briefingsLoading).toBe(true);

		// User acts BEFORE slow hydrations finish:
		// - recordBriefingSignal("replied") immediately sets readAt even on { ok: true } fallback (P1-11)
		const replied = await useBotHostStore.getState().recordBriefingSignal("bf-race-1", "replied");
		expect(replied?.readAt).not.toBeNull();
		expect(useBotHostStore.getState().briefings.find(b => b.id === "bf-race-1")?.readAt).not.toBeNull();

		await useBotHostStore.getState().resolveDeferredApproval("def-race-1", true);
		expect(useBotHostStore.getState().deferredApprovals.find(d => d.id === "def-race-1")?.status).toBe("approved");

		await useBotHostStore.getState().fulfillHumanRequest("hr-race-1", { note: "us-east-1" });
		expect(useBotHostStore.getState().humanRequests.find(r => r.id === "hr-race-1")?.status).toBe("fulfilled");
		expect(computeBotTotalAttention(useBotHostStore.getState())).toBe(0);

		// Now resolve stale slow hydrations with old pending/unread snapshots -> NONE may overwrite newer state!
		pendingBriefingsLoad.resolve([staleBriefing]);
		pendingDeferredLoad.resolve([staleDeferred]);
		pendingHumanLoad.resolve([staleHumanReq]);
		await Promise.all([slowBriefingsPromise, slowDeferredPromise, slowHumanPromise]);

		expect(useBotHostStore.getState().briefingsLoading).toBe(false);
		expect(useBotHostStore.getState().briefings.find(b => b.id === "bf-race-1")?.readAt).not.toBeNull();
		expect(useBotHostStore.getState().deferredApprovals.find(d => d.id === "def-race-1")?.status).toBe("approved");
		expect(useBotHostStore.getState().humanRequests.find(r => r.id === "hr-race-1")?.status).toBe("fulfilled");

		// P1-14 (Live event race): start new slow hydrations, then live events resolve items before fetches return
		pendingBriefingsLoad = Promise.withResolvers<unknown>();
		pendingDeferredLoad = Promise.withResolvers<unknown>();
		pendingHumanLoad = Promise.withResolvers<unknown>();

		const slowBriefingsPromise2 = useBotHostStore.getState().loadBriefings();
		const slowDeferredPromise2 = useBotHostStore.getState().loadDeferredApprovals();
		const slowHumanPromise2 = useBotHostStore.getState().loadHumanRequests();

		listenerState.handler?.({
			type: "briefing.updated",
			briefing: { ...staleBriefing, id: "bf-race-2", readAt: 7777 },
		});
		listenerState.handler?.({
			type: "approval.deferred.resolved",
			deferred: { ...staleDeferred, id: "def-race-2", status: "rejected", resolvedAt: 7778 },
		});
		listenerState.handler?.({
			type: "human_request.resolved",
			request: { ...staleHumanReq, id: "hr-race-2", status: "declined", resolvedAt: 7779 },
		});

		pendingBriefingsLoad.resolve([{ ...staleBriefing, id: "bf-race-2", readAt: null }]);
		pendingDeferredLoad.resolve([{ ...staleDeferred, id: "def-race-2", status: "pending" }]);
		pendingHumanLoad.resolve([{ ...staleHumanReq, id: "hr-race-2", status: "pending" }]);
		await Promise.all([slowBriefingsPromise2, slowDeferredPromise2, slowHumanPromise2]);

		expect(useBotHostStore.getState().briefingsLoading).toBe(false);
		expect(useBotHostStore.getState().briefings.find(b => b.id === "bf-race-2")?.readAt).toBe(7777);
		expect(useBotHostStore.getState().deferredApprovals.find(d => d.id === "def-race-2")?.status).toBe("rejected");
		expect(useBotHostStore.getState().humanRequests.find(r => r.id === "hr-race-2")?.status).toBe("declined");

		// P1-14 (abortInFlightConnectionOps on disconnect): late hydration resolves after disconnect -> ignored!
		pendingDeferredLoad = Promise.withResolvers<unknown>();
		pendingHumanLoad = Promise.withResolvers<unknown>();
		const slowDeferredPromise3 = useBotHostStore.getState().loadDeferredApprovals();
		const slowHumanPromise3 = useBotHostStore.getState().loadHumanRequests();

		useBotHostStore.getState().disconnect();
		pendingDeferredLoad.resolve([staleDeferred]);
		pendingHumanLoad.resolve([staleHumanReq]);
		await Promise.all([slowDeferredPromise3, slowHumanPromise3]);

		expect(useBotHostStore.getState().deferredApprovals).toEqual([]);
		expect(useBotHostStore.getState().humanRequests).toEqual([]);
	});

	it("Wave 1D: guards dismissed running /btw resurrection, enforces remote capability gates, forwards closeAgentWait note, and forwards M11 vault metadata", async () => {
		const chief = { ...bot("chief"), name: "Chief", isMain: true };
		const listenerState: { handler: ((event: unknown) => void) | null } = { handler: null };
		const closeWaitSpy = vi.fn(async (waitId: string, note?: string) => ({
			id: waitId,
			botId: chief.id,
			requestSummary: "Wait",
			wakeSource: "manual" as const,
			status: "closed" as const,
			resolutionNote: note ?? null,
			createdAt: 1000,
			updatedAt: 2000,
		}));
		const setVaultSecretSpy = vi.fn(async (keyName: string, _val: string, meta?: Record<string, unknown>) => ({
			ok: true,
			secret: {
				keyName,
				description: String(meta?.description ?? ""),
				scope: "default",
				kind: meta?.kind,
				username: meta?.username,
				allowedOrigins: meta?.allowedOrigins,
				hasTotp: Boolean(meta?.totpSecret),
				maskedHint: "••••12",
				createdAt: 1,
				updatedAt: 2,
			},
		}));
		const askAsideSpy = vi.fn(async (botId: string, question: string) => ({
			id: "aside-new",
			botId,
			question,
			answer: "",
			status: "running" as const,
			createdAt: 3000,
			updatedAt: 3000,
		}));

		(globalThis as Record<string, unknown>).window = {
			...(typeof originalWindow === "object" && originalWindow ? originalWindow : {}),
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([chief])),
					onEvent: vi.fn((cb: (event: unknown) => void) => {
						listenerState.handler = cb;
						return () => {
							listenerState.handler = null;
						};
					}),
					loadMessages: vi.fn(async () => []),
					loadGroupMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => null),
					askAside: askAsideSpy,
					cancelAside: vi.fn(async () => {}),
					closeWait: closeWaitSpy,
					setVaultSecret: setVaultSecretSpy,
				},
			},
		};

		await useBotHostStore.getState().switchHostMode("local");

		// M6: Dismissed running /btw aside must NEVER resurrect on subsequent bot.aside.updated (including cancelled)
		listenerState.handler?.({
			type: "bot.aside.updated",
			botId: chief.id,
			aside: {
				id: "aside-1",
				botId: chief.id,
				question: "Old side Q",
				answer: "Streaming...",
				status: "running",
				createdAt: 1000,
				updatedAt: 1000,
			},
		});
		expect(useBotHostStore.getState().asideByBot[chief.id]?.id).toBe("aside-1");
		useBotHostStore.getState().clearBotAside(chief.id);
		expect(useBotHostStore.getState().asideByBot[chief.id]).toBeUndefined();

		listenerState.handler?.({
			type: "bot.aside.updated",
			botId: chief.id,
			aside: {
				id: "aside-1",
				botId: chief.id,
				question: "Old side Q",
				answer: "More streaming...",
				status: "running",
				createdAt: 1000,
				updatedAt: 1100,
			},
		});
		expect(useBotHostStore.getState().asideByBot[chief.id]).toBeUndefined();

		listenerState.handler?.({
			type: "bot.aside.updated",
			botId: chief.id,
			aside: {
				id: "aside-1",
				botId: chief.id,
				question: "Old side Q",
				answer: "Cancelled",
				status: "cancelled",
				createdAt: 1000,
				updatedAt: 1200,
			},
		});
		expect(useBotHostStore.getState().asideByBot[chief.id]).toBeUndefined();

		// Starting a NEW askBotAside clears the bot's dismissed entry and renders normally
		await useBotHostStore.getState().askBotAside(chief.id, "Fresh side Q");
		expect(useBotHostStore.getState().asideByBot[chief.id]?.id).toBe("aside-new");

		// M8/M14: closeAgentWait forwards note in Local mode (and calls 1-arg when omitted)
		await useBotHostStore.getState().closeAgentWait("wait-note-1", "Done via email");
		expect(closeWaitSpy).toHaveBeenCalledWith("wait-note-1", "Done via email");
		await useBotHostStore.getState().closeAgentWait("wait-no-note");
		expect(closeWaitSpy).toHaveBeenLastCalledWith("wait-no-note");

		// M11: Local IPC setVaultSecret forwards kind, username, allowedOrigins, totpSecret
		await useBotHostStore.getState().setVaultSecret("GH_LOGIN", "pw-123", {
			description: "GitHub",
			kind: "login",
			username: "dev@example.com",
			allowedOrigins: ["https://github.com"],
			totpSecret: "JBSWY3DPEHPK3PXP",
		});
		expect(setVaultSecretSpy).toHaveBeenCalledWith("GH_LOGIN", "pw-123", {
			description: "GitHub",
			kind: "login",
			username: "dev@example.com",
			allowedOrigins: ["https://github.com"],
			totpSecret: "JBSWY3DPEHPK3PXP",
		});

		// M6 & M11 on Remote mode: capability gates block 404 requests; setVaultSecret forwards full metadata
		const remoteCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			remoteCalls.push({ url, method, body });
			if (url.endsWith("/api/vault/secrets") && method === "POST") {
				return jsonResponse({
					ok: true,
					secret: {
						keyName: "GH_LOGIN",
						description: "GitHub",
						scope: "default",
						kind: "login",
						username: "dev@example.com",
						allowedOrigins: ["https://github.com"],
						hasTotp: true,
						maskedHint: "••••12",
						createdAt: 1,
						updatedAt: 2,
					},
				});
			}
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection,
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			hostCapabilities: ["smart-auto"],
		});

		await expect(useBotHostStore.getState().askBotAside(chief.id, "Side question")).rejects.toThrow(
			/does not support side questions/i,
		);
		expect(await useBotHostStore.getState().listAgentWaits()).toEqual([]);
		expect(remoteCalls).toHaveLength(0);

		await useBotHostStore.getState().setVaultSecret("GH_LOGIN", "pw-123", {
			description: "GitHub",
			kind: "login",
			username: "dev@example.com",
			allowedOrigins: ["https://github.com"],
			totpSecret: "JBSWY3DPEHPK3PXP",
		});
		expect(remoteCalls[0]).toEqual({
			url: `${connection.baseUrl}/api/vault/secrets`,
			method: "POST",
			body: {
				keyName: "GH_LOGIN",
				value: "pw-123",
				description: "GitHub",
				kind: "login",
				username: "dev@example.com",
				allowedOrigins: ["https://github.com"],
				totpSecret: "JBSWY3DPEHPK3PXP",
			},
		});
	});

	it("Wave 1D (M9 & M2): version-tags localProfile with downgrade sidecar, detects post-upgrade Safe Mode, and refreshes inactive local-docker pending attention", async () => {
		const storageMap = new Map<string, string>();
		const mockStorage = {
			getItem: (k: string) => storageMap.get(k) ?? null,
			setItem: (k: string, v: string) => storageMap.set(k, v),
			removeItem: (k: string) => storageMap.delete(k),
		};
		Object.defineProperty(globalThis, "localStorage", { value: mockStorage, configurable: true });

		// M9: writeLocalHostProfile wraps JSON with schemaVersion: 1
		writeLocalHostProfile({ name: "My Mac", description: "Primary laptop" });
		const savedPrimary = JSON.parse(storageMap.get("omp.botHost.localProfile") ?? "{}") as {
			schemaVersion?: number;
			data?: { name?: string; description?: string };
		};
		expect(savedPrimary.schemaVersion).toBe(1);
		expect(savedPrimary.data).toEqual({ name: "My Mac", description: "Primary laptop" });
		expect(readLocalHostProfile()).toEqual({ name: "My Mac", description: "Primary laptop" });

		// M9 downgrade protection: if primary has schemaVersion > 1, read/write uses sidecar ".v1" and NEVER overwrites primary
		const v2Payload = JSON.stringify({
			schemaVersion: 2,
			data: { name: "Future v2 Host", description: "Do not clobber", extraV2Field: true },
		});
		storageMap.set("omp.botHost.localProfile", v2Payload);
		expect(readLocalHostProfile()).toEqual({ name: "", description: "" });

		writeLocalHostProfile({ name: "Downgraded v1", description: "Sidecar write" });
		expect(storageMap.get("omp.botHost.localProfile")).toBe(v2Payload);
		expect(readLocalHostProfile()).toEqual({ name: "Downgraded v1", description: "Sidecar write" });
		expect(storageMap.get("omp.botHost.localProfile.v1")).toContain('"schemaVersion":1');

		// M9: upgradeRemoteHost detects safeMode: true after bootChanged -> updates hostSafeMode & returns status: "safe_mode"
		vi.useFakeTimers();
		let healthPollCount = 0;
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/health")) {
				healthPollCount += 1;
				if (healthPollCount === 1) {
					return jsonResponse({ ok: true, bootId: "boot-old", capabilities: ["host-upgrade"] });
				}
				return jsonResponse({
					ok: true,
					bootId: "boot-new",
					safeMode: true,
					safeModeReason: "Database schema v99 is newer than host v12",
					dbSchemaVersion: 99,
					hostSchemaVersion: 12,
					recoveryHint: "Install a newer host binary",
				});
			}
			if (url.endsWith("/api/host/upgrade") && init?.method === "POST") {
				return jsonResponse({ ok: true, status: "restarting", message: "Restarting" });
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection,
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			hostCapabilities: ["smart-auto", "host-upgrade"],
			savedRemoteHosts: [{ id: "h-up-safe", name: "VPS", baseUrl: connection.baseUrl, lastConnectedAt: 1 }],
			hostSafeMode: null,
			remoteUpgradingHostId: null,
		});

		const upgradePromise = useBotHostStore.getState().upgradeRemoteHost("h-up-safe");
		await vi.advanceTimersByTimeAsync(5_000);
		const upgradeRes = await upgradePromise;
		vi.useRealTimers();

		expect(upgradeRes).toEqual({
			ok: false,
			status: "safe_mode",
			message: "Database schema v99 is newer than host v12",
			error: "Database schema v99 is newer than host v12",
		});
		expect(useBotHostStore.getState().hostSafeMode).toMatchObject({
			active: true,
			reason: "Database schema v99 is newer than host v12",
			dbSchemaVersion: 99,
			hostSchemaVersion: 12,
		});

		// M2: loadAllHostRosters refreshes inactive configured/paired local-docker and populates pendingAttentionCount
		const dockerStatusMock = vi.fn(async () => ({
			available: true,
			running: true,
			runtime: "docker" as const,
			hostUrl: "http://127.0.0.1:18780",
			pairingCode: "PAIR-DOC",
			imageReady: true,
			error: null,
		}));
		(globalThis as Record<string, unknown>).window = {
			...(typeof originalWindow === "object" && originalWindow ? originalWindow : {}),
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([bot("local-chief")])),
					dockerStatus: dockerStatusMock,
					onEvent: vi.fn(() => () => {}),
				},
				botHost: {
					listSavedHosts: vi.fn(async () => []),
					getCredential: vi.fn(async () => ({
						baseUrl: "http://127.0.0.1:18780",
						token: "tok-docker",
						saveToSavedHosts: false,
					})),
				},
			},
		};
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "http://127.0.0.1:18780/health") {
				return jsonResponse({
					ok: true,
					hostBackend: "docker",
					hostVersion: "2",
					appVersion: "1.11.0",
					capabilities: ["smart-auto"],
					pendingAttentionCount: 3,
				});
			}
			if (url === "http://127.0.0.1:18780/api/bots") {
				return jsonResponse({ bots: [bot("docker-chief")] });
			}
			if (url === "http://127.0.0.1:18780/api/groups") {
				return jsonResponse({ groups: [] });
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "local",
			connection: null,
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			savedRemoteHosts: [],
			hostRostersByKey: {},
			dockerStatus: null,
			sync: vi.fn(async () => {}),
		});

		await useBotHostStore.getState().loadAllHostRosters();
		expect(dockerStatusMock).toHaveBeenCalledTimes(1);
		const dockerRoster = useBotHostStore.getState().hostRostersByKey["local-docker"];
		expect(dockerRoster?.status).toBe("online");
		expect(dockerRoster?.pendingAttentionCount).toBe(3);
		expect(dockerRoster?.bots.map(b => b.id)).toEqual(["docker-chief"]);
	});

	it("isolates Main DM streaming from concurrent parallel branch runs on completion and retry (P1 M13)", async () => {
		const listeners = new Set<(event: unknown) => void>();
		const emitLocalEvent = (event: unknown) => {
			for (const listener of listeners) listener(event);
		};
		const chief = { ...bot("chief-m13"), name: "Chief", isMain: true };
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([chief])),
					loadMessages: vi.fn(async () => []),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: (cb: (event: unknown) => void) => {
						listeners.add(cb);
						return () => listeners.delete(cb);
					},
				},
			},
		};

		await useBotHostStore.getState().switchHostMode("local");

		// Start both a Main DM run and a forked parallel branch run concurrently
		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "r-main",
				botId: chief.id,
				routineId: null,
				threadId: null,
				trigger: "message",
				state: "running",
				createdAt: 10,
				startedAt: 10,
				endedAt: null,
				error: null,
			},
		});
		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "r-branch",
				botId: chief.id,
				routineId: null,
				threadId: "t-branch",
				trigger: "message",
				state: "running",
				createdAt: 11,
				startedAt: 11,
				endedAt: null,
				error: null,
			},
		});

		emitLocalEvent({ type: "message.delta", botId: chief.id, runId: "r-main", delta: "Main answer draft" });
		emitLocalEvent({
			type: "message.delta",
			botId: chief.id,
			runId: "r-branch",
			threadId: "t-branch",
			delta: "Branch partial draft",
		});
		expect(useBotHostStore.getState().streaming[chief.id]).toBe("Main answer draft");
		expect(useBotHostStore.getState().streamingByThread["t-branch"]).toBe("Branch partial draft");

		// (b) Parallel branch retrying clears ONLY streamingByThread["t-branch"] and leaves Main DM streaming untouched
		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "r-branch",
				botId: chief.id,
				routineId: null,
				threadId: "t-branch",
				trigger: "message",
				state: "running",
				createdAt: 11,
				startedAt: 11,
				endedAt: null,
				error: null,
				retryAttempt: 1,
				retryMaxAttempts: 3,
				retryReason: "429 rate limit",
			},
		});
		expect(useBotHostStore.getState().streamingByThread["t-branch"]).toBeUndefined();
		expect(useBotHostStore.getState().streaming[chief.id]).toBe("Main answer draft");

		// Branch resumes streaming while Main DM finishes
		emitLocalEvent({
			type: "message.delta",
			botId: chief.id,
			runId: "r-branch",
			threadId: "t-branch",
			delta: "Branch retry stream",
		});
		expect(useBotHostStore.getState().streamingByThread["t-branch"]).toBe("Branch retry stream");

		// (a) Main DM message.created + run.updated(succeeded) clears Main DM streaming even while t-branch is still running
		emitLocalEvent({
			type: "message.created",
			message: {
				id: "m-main-done",
				botId: chief.id,
				runId: "r-main",
				threadId: null,
				role: "assistant",
				content: "Main final answer",
				createdAt: 20,
			},
		});
		expect(useBotHostStore.getState().streaming[chief.id]).toBeUndefined();
		expect(useBotHostStore.getState().streamingByThread["t-branch"]).toBe("Branch retry stream");

		// Simulate trailing Main DM streaming delta before terminal run.updated — run.updated(succeeded) must also clear it
		emitLocalEvent({ type: "message.delta", botId: chief.id, runId: "r-main", delta: "Stale main tail" });
		expect(useBotHostStore.getState().streaming[chief.id]).toBe("Stale main tail");
		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "r-main",
				botId: chief.id,
				routineId: null,
				threadId: null,
				trigger: "message",
				state: "succeeded",
				createdAt: 10,
				startedAt: 10,
				endedAt: 25,
				error: null,
			},
		});
		expect(useBotHostStore.getState().streaming[chief.id]).toBeUndefined();
		expect(useBotHostStore.getState().streamingByThread["t-branch"]).toBe("Branch retry stream");
	});

	it("applyBackgroundHostEvent updates hostRostersByKey, pushes companion.call, ignores message.delta, and buildActiveHostCacheEntry snapshots live runs/delegations", () => {
		const hostAUrl = "http://100.90.1.10:18780";
		const hostBUrl = "http://100.90.1.20:18780";
		const hostABot = { ...bot("a-chief"), name: "AChief", isMain: true };
		const hostBBot = { ...bot("b-chief"), name: "BChief", isMain: true };
		const hostBWorker = { ...bot("b-worker"), name: "BWorker" };

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: hostAUrl, token: "tok-a" },
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [hostABot],
			runs: [
				{
					id: "run-a-1",
					botId: hostABot.id,
					routineId: null,
					trigger: "message",
					state: "running",
					createdAt: 100,
					startedAt: 100,
					endedAt: null,
					error: null,
				},
			],
			delegations: [
				{
					id: "del-a-1",
					workRef: "wa-1",
					fromBotId: hostABot.id,
					toBotId: "a-sub",
					goal: "Check metrics",
					state: "running",
					result: null,
					createdAt: 110,
					updatedAt: 110,
				},
			],
			savedRemoteHosts: [
				{ id: "host-a", name: "Host A", baseUrl: hostAUrl, lastConnectedAt: 2 },
				{ id: "host-b", name: "Host B", baseUrl: hostBUrl, lastConnectedAt: 1 },
			],
			hostRostersByKey: {
				"remote:host-b": {
					hostKey: "remote:host-b",
					status: "online",
					latencyMs: 20,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [hostBBot, hostBWorker],
					groups: [],
					resolvedBaseUrl: hostBUrl,
					loadedAt: 100,
					error: null,
				},
			},
		});

		// 1. buildActiveHostCacheEntry preserves live runs, delegations, and resolvedBaseUrl for outgoing Host A.
		const snapshotA = buildActiveHostCacheEntry(useBotHostStore.getState());
		expect(snapshotA?.hostKey).toBe("remote:host-a");
		expect(snapshotA?.runs?.map(r => r.id)).toEqual(["run-a-1"]);
		expect(snapshotA?.delegations?.map(d => d.id)).toEqual(["del-a-1"]);
		expect(snapshotA?.resolvedBaseUrl).toBe(hostAUrl);

		// 2. run.updated (failed -> sets failedAttention; succeeded -> clears failedAttention)
		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "run.updated",
			run: {
				id: "run-b-fail",
				botId: hostBWorker.id,
				routineId: null,
				trigger: "message",
				state: "failed",
				createdAt: 200,
				startedAt: 200,
				endedAt: 220,
				error: "Bot run aborted",
			},
		});
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.runs?.[0]?.id).toBe("run-b-fail");
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.failedAttention?.["bot:b-worker"]).toBe(
			"run-b-fail",
		);

		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "run.updated",
			run: {
				id: "run-b-ok",
				botId: hostBWorker.id,
				routineId: null,
				trigger: "message",
				state: "succeeded",
				createdAt: 250,
				startedAt: 250,
				endedAt: 260,
				error: null,
			},
		});
		expect(
			useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.failedAttention?.["bot:b-worker"],
		).toBeUndefined();

		// 3. delegation.updated + approval.requested / approval.resolved update pendingAttentionCount
		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "delegation.updated",
			delegation: {
				id: "del-b-1",
				workRef: "wb-1",
				fromBotId: hostBBot.id,
				toBotId: hostBWorker.id,
				goal: "Run QA",
				state: "running",
				result: null,
				createdAt: 300,
				updatedAt: 300,
			},
		});
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.delegations?.map(d => d.id)).toEqual([
			"del-b-1",
		]);

		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "approval.requested",
			approval: {
				id: "app-b-1",
				botId: hostBWorker.id,
				runId: "run-b-ok",
				title: "Delete old branch",
				body: "git branch -D tmp",
				options: ["Approve", "Deny"],
				state: "pending",
				createdAt: 310,
				resolvedAt: null,
			},
		});
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.pendingAttentionCount).toBe(1);

		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "approval.resolved",
			approval: {
				id: "app-b-1",
				botId: hostBWorker.id,
				runId: "run-b-ok",
				title: "Delete old branch",
				body: "git branch -D tmp",
				options: ["Approve", "Deny"],
				state: "approved",
				createdAt: 310,
				resolvedAt: 320,
			},
		});
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.pendingAttentionCount).toBe(0);

		// 4. message.created updates targetSummaries preview + unreadCounts for non-silent assistant messages
		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "message.created",
			message: {
				id: "msg-b-1",
				botId: hostBWorker.id,
				runId: "run-b-ok",
				role: "assistant",
				content: "All 42 checks passed!",
				createdAt: 350,
			},
		});
		expect(
			useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.targetSummaries?.["bot:b-worker"]?.lastPreview,
		).toBe("All 42 checks passed!");
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.unreadCounts?.["bot:b-worker"]).toBe(1);

		// 5. companion.call from Host B pushes a cross-machine arc attributed to remote:host-b (NOT active remote:host-a!)
		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "companion.call",
			callId: "call-b-local",
			phase: "start",
			fromBotId: hostBBot.id,
			toHostKey: "local",
			toBotName: "LocalChief",
			label: "Read local logs",
			at: 400,
		});
		expect(useBotHostStore.getState().crossCallLinks).toEqual([
			expect.objectContaining({
				id: "call-b-local",
				fromHostKey: "remote:host-b",
				fromBotId: hostBBot.id,
				fromBotName: "BChief",
				toHostKey: "local",
				crossMachine: true,
				state: "active",
			}),
		]);

		// 6. High-frequency message.delta is completely ignored (zero state mutation / re-render storm!)
		const rosterRefBeforeDelta = useBotHostStore.getState().hostRostersByKey["remote:host-b"];
		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "message.delta",
			botId: hostBWorker.id,
			runId: "run-b-ok",
			delta: "streaming token chunk",
		});
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]).toBe(rosterRefBeforeDelta);
	});

	it("routes Local IPC events into hostRostersByKey.local while viewing a Remote host and manages background WS observer lifecycle", async () => {
		const localListeners = new Set<(event: unknown) => void>();
		const emitLocalEvent = (event: unknown) => {
			for (const listener of localListeners) listener(event);
		};
		const hostAUrl = "http://100.90.1.10:18780";
		const hostBUrl = "http://100.90.1.20:18780";
		const localChief = { ...bot("local-chief"), name: "LocalChief", isMain: true };
		const hostBChief = { ...bot("b-chief"), name: "HostBChief", isMain: true };
		const savedHosts = [
			{ id: "host-a", name: "Host A", baseUrl: hostAUrl, lastConnectedAt: 2 },
			{ id: "host-b", name: "Host B", baseUrl: hostBUrl, lastConnectedAt: 1 },
		];

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => ({
						...bootstrap([localChief]),
						runs: [
							{
								id: "local-boot-run",
								botId: localChief.id,
								routineId: null,
								trigger: "message",
								state: "running",
								createdAt: 50,
								startedAt: 50,
								endedAt: null,
								error: null,
							},
						],
					})),
					onEvent: (cb: (event: unknown) => void) => {
						localListeners.add(cb);
						return () => localListeners.delete(cb);
					},
				},
				botHost: {
					listSavedHosts: vi.fn(async () => savedHosts),
					selectSavedHost: vi.fn(async (id: string) => {
						const found = savedHosts.find(h => h.id === id);
						return found ? { baseUrl: found.baseUrl, token: `tok-${id}`, host: found } : null;
					}),
					getCredential: vi.fn(async () => null),
					setCredential: vi.fn(async () => {}),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === `${hostBUrl}/health`) {
				return jsonResponse({ ok: true, appVersion: "1.11.0", capabilities: ["host-upgrade"] });
			}
			if (url === `${hostBUrl}/api/bootstrap`) {
				return jsonResponse({
					...bootstrap([hostBChief]),
					latestSeq: 12,
					runs: [
						{
							id: "run-b-boot",
							botId: hostBChief.id,
							routineId: null,
							trigger: "message",
							state: "queued",
							createdAt: 80,
							startedAt: null,
							endedAt: null,
							error: null,
						},
					],
				});
			}
			if (url === `${hostBUrl}/api/events` && init?.method === "POST") {
				return jsonResponse({ ticket: "bg-ticket-b" });
			}
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: hostAUrl, token: "tok-host-a" },
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [bot("a-chief")],
			savedRemoteHosts: savedHosts,
			hostRostersByKey: {},
			sync: vi.fn(async () => {}),
		});

		// Hydrate passive rosters from Local bootstrap + Remote Host B /api/bootstrap.
		await useBotHostStore.getState().loadAllHostRosters();
		expect(useBotHostStore.getState().hostRostersByKey.local?.runs?.map(r => r.id)).toEqual(["local-boot-run"]);
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.runs?.map(r => r.id)).toEqual([
			"run-b-boot",
		]);
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.resolvedBaseUrl).toBe(hostBUrl);
		// Before BotWindow mounts (syncBackgroundHostObservers not active), zero background WebSockets are opened.
		expect(FakeWebSocket.instances).toHaveLength(0);

		// Activating background host observers subscribes Local IPC + opens a single background WS to Host B with afterSeq=12.
		useBotHostStore.getState().syncBackgroundHostObservers();
		await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
		const bgWs = FakeWebSocket.instances[0]!;
		expect(bgWs.url).toContain("ticket=bg-ticket-b");
		expect(bgWs.url).toContain("afterSeq=12");

		// Live Local IPC run.updated while viewing Remote Host A updates hostRostersByKey.local without touching Host A runs!
		emitLocalEvent({
			type: "run.updated",
			run: {
				id: "local-live-run",
				botId: localChief.id,
				routineId: null,
				trigger: "message",
				state: "running",
				createdAt: 500,
				startedAt: 500,
				endedAt: null,
				error: null,
			},
		});
		expect(useBotHostStore.getState().hostRostersByKey.local?.runs?.[0]?.id).toBe("local-live-run");
		expect(useBotHostStore.getState().runs).toEqual([]);

		// Live Remote Host B WebSocket frame updates hostRostersByKey["remote:host-b"] in real time!
		bgWs.emit("open");
		bgWs.emit(
			"message",
			JSON.stringify({
				seq: 13,
				type: "run.updated",
				run: {
					id: "run-b-ws-live",
					botId: hostBChief.id,
					routineId: null,
					trigger: "message",
					state: "running",
					createdAt: 600,
					startedAt: 600,
					endedAt: null,
					error: null,
				},
			}),
		);
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.runs?.[0]?.id).toBe("run-b-ws-live");

		// Cleanup closes background WebSocket immediately.
		useBotHostStore.getState().stopBackgroundHostObservers();
		expect(bgWs.readyState).toBe(3);
	});

	it("keeps background observers alive across disconnect() while BotWindow stays mounted, and restarts them on reconnect/refresh (C-P0)", async () => {
		const hostAUrl = "http://100.90.1.10:18780";
		const hostBUrl = "http://100.90.1.20:18780";
		const hostBChief = { ...bot("b-chief"), name: "HostBChief", isMain: true };
		const savedHosts = [
			{ id: "host-a", name: "Host A", baseUrl: hostAUrl, lastConnectedAt: 2 },
			{ id: "host-b", name: "Host B", baseUrl: hostBUrl, lastConnectedAt: 1 },
		];
		const localListeners = new Set<(event: unknown) => void>();

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([bot("local-chief")])),
					loadMessages: vi.fn(async () => []),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: (cb: (event: unknown) => void) => {
						localListeners.add(cb);
						return () => localListeners.delete(cb);
					},
				},
				botHost: {
					listSavedHosts: vi.fn(async () => savedHosts),
					selectSavedHost: vi.fn(async (id: string) => {
						const found = savedHosts.find(h => h.id === id);
						return found ? { baseUrl: found.baseUrl, token: `tok-${id}`, host: found } : null;
					}),
					getCredential: vi.fn(async () => null),
					setCredential: vi.fn(async () => {}),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === `${hostBUrl}/health`) return jsonResponse({ ok: true, appVersion: "1.11.0" });
			if (url === `${hostBUrl}/api/bootstrap`) return jsonResponse({ ...bootstrap([hostBChief]), latestSeq: 5 });
			if (url === `${hostBUrl}/api/events` && init?.method === "POST") {
				return jsonResponse({ ticket: "bg-ticket-b" });
			}
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: hostAUrl, token: "tok-host-a" },
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [bot("a-chief")],
			savedRemoteHosts: savedHosts,
			hostRostersByKey: {
				"remote:host-b": {
					hostKey: "remote:host-b",
					status: "online",
					latencyMs: 12,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [hostBChief],
					groups: [],
					resolvedBaseUrl: hostBUrl,
					latestSeq: 5,
					loadedAt: Date.now(),
					error: null,
				},
			},
			sync: vi.fn(async () => {}),
		});

		// BotWindow mounted -> activates background observers.
		useBotHostStore.getState().syncBackgroundHostObservers();
		await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
		const firstBgWs = FakeWebSocket.instances[0]!;
		expect(localListeners.size).toBe(1);

		// User disconnects Host A while BotWindow stays mounted (F3-3):
		// BOTH the Local IPC listener AND unaffected background host WS observers stay alive!
		useBotHostStore.getState().disconnect();
		expect(firstBgWs.readyState).toBe(0);
		expect(localListeners.size).toBe(1);

		// Switching to local mode seamlessly reuses the live Host B background WS observer AND keeps Local IPC alive.
		await useBotHostStore.getState().switchHostMode("local");
		expect(firstBgWs.readyState).toBe(0);
		expect(FakeWebSocket.instances.filter(ws => ws.url.includes(hostBUrl.replace("http://", "")))).toHaveLength(1);
		expect(localListeners.size).toBe(1);

		// Full teardown (stopBackgroundHostObservers / BotWindow unmount) closes background WS observers cleanly.
		useBotHostStore.getState().stopBackgroundHostObservers();
		expect(firstBgWs.readyState).toBe(3);
	});

	it("cancels an in-flight switch to Host B when rapidly switching A -> B -> A without hijacking A (C-P1-1)", async () => {
		const hostAUrl = "http://100.90.1.10:18780";
		const hostBUrl = "http://100.90.1.20:18780";
		const hostABot = { ...bot("a-chief"), name: "HostAChief", isMain: true };
		const hostBBot = { ...bot("b-chief"), name: "HostBChief", isMain: true };
		const savedHosts = [
			{ id: "host-a", name: "Host A", baseUrl: hostAUrl, lastConnectedAt: 2 },
			{ id: "host-b", name: "Host B", baseUrl: hostBUrl, lastConnectedAt: 1 },
		];
		const probeBDeferred = Promise.withResolvers<Response>();
		let probeBSignalAborted = false;

		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					listSavedHosts: vi.fn(async () => savedHosts),
					selectSavedHost: vi.fn(async (id: string) => {
						const found = savedHosts.find(h => h.id === id);
						return found ? { baseUrl: found.baseUrl, token: `tok-${id}`, host: found } : null;
					}),
					getCredential: vi.fn(async () => null),
					setCredential: vi.fn(async () => {}),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === `${hostBUrl}/api/events` && init?.method === "POST") {
				init.signal?.addEventListener("abort", () => {
					probeBSignalAborted = true;
				});
				return probeBDeferred.promise;
			}
			if (url.endsWith("/messages")) {
				return Promise.resolve(jsonResponse({ messages: [] }));
			}
			return Promise.resolve(jsonResponse({}));
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: hostAUrl, token: "tok-host-a" },
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [hostABot],
			activeBotId: hostABot.id,
			activeTarget: { kind: "bot", id: hostABot.id },
			savedRemoteHosts: savedHosts,
			hostRostersByKey: {
				"remote:host-b": {
					hostKey: "remote:host-b",
					status: "online",
					latencyMs: 10,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [hostBBot],
					groups: [],
					resolvedBaseUrl: hostBUrl,
					loadedAt: Date.now(),
					error: null,
				},
			},
		});

		// Start switching A -> B (suspends inside probeEventTicket).
		const switchToB = useBotHostStore.getState().selectHostTarget("remote:host-b", { kind: "bot", id: hostBBot.id });
		await vi.waitFor(() => expect(useBotHostStore.getState().switchingHostId).toBe("host-b"));
		expect(useBotHostStore.getState().switchingToHostKey).toBe("remote:host-b");

		// Rapidly click back to A before B finishes probing -> cancels B cleanly.
		await useBotHostStore.getState().selectHostTarget("remote:host-a", { kind: "bot", id: hostABot.id });
		expect(probeBSignalAborted).toBe(true);
		expect(useBotHostStore.getState().switchingHostId).toBeNull();
		expect(useBotHostStore.getState().switchingToHostKey).toBeNull();

		// Even if B's probe resolves late, it MUST NOT hijack A!
		probeBDeferred.resolve(jsonResponse({ ticket: "late-ticket-b" }));
		await switchToB;

		expect(useBotHostStore.getState().connection?.baseUrl).toBe(hostAUrl);
		expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: hostABot.id });
		expect(useBotHostStore.getState().bots.map(b => b.id)).toEqual([hostABot.id]);
	});

	it("drops stale background WS frames (seq <= afterSeq), advances afterSeq on bootstrap, clears stale token on 401, and transitions to offline on backoff exhaustion (C-P1-2/3/4)", async () => {
		vi.useFakeTimers();
		try {
			const hostAUrl = "http://100.90.1.10:18780";
			const hostBUrl = "http://100.90.1.20:18780";
			const hostCUrl = "http://100.90.1.30:18780";
			const hostBBot = { ...bot("b-chief"), name: "HostBChief", isMain: true };
			const hostCBot = { ...bot("c-chief"), name: "HostCChief", isMain: true };
			const savedHosts = [
				{ id: "host-a", name: "Host A", baseUrl: hostAUrl, lastConnectedAt: 3 },
				{ id: "host-b", name: "Host B", baseUrl: hostBUrl, lastConnectedAt: 2 },
				{ id: "host-c", name: "Host C", baseUrl: hostCUrl, lastConnectedAt: 1 },
			];

			(globalThis as Record<string, unknown>).window = {
				omp: {
					botHost: {
						listSavedHosts: vi.fn(async () => savedHosts),
						selectSavedHost: vi.fn(async (id: string) => {
							const found = savedHosts.find(h => h.id === id);
							return found ? { baseUrl: found.baseUrl, token: `tok-${id}`, host: found } : null;
						}),
						getCredential: vi.fn(async () => null),
						setCredential: vi.fn(async () => {}),
						clearCredential: vi.fn(async () => {}),
					},
				},
			};

			let hostBTicketMode: "ok" | "fail" = "ok";
			let hostBBootstrapSeq = 12;
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === `${hostBUrl}/health`) return jsonResponse({ ok: true, appVersion: "1.11.0" });
				if (url === `${hostBUrl}/api/bootstrap`) {
					return jsonResponse({ ...bootstrap([hostBBot]), latestSeq: hostBBootstrapSeq });
				}
				if (url === `${hostBUrl}/api/events` && init?.method === "POST") {
					if (hostBTicketMode === "fail") {
						return jsonResponse({ error: { message: "Service unavailable" } }, 503);
					}
					return jsonResponse({ ticket: "bg-ticket-b" });
				}
				if (url === `${hostCUrl}/api/events` && init?.method === "POST") {
					return jsonResponse({ error: { message: "Unauthorized" } }, 401);
				}
				return jsonResponse({}, 404);
			}) as unknown as typeof fetch;

			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: hostAUrl, token: "tok-host-a" },
				connected: true,
				connectionState: "connected",
				hostBootstrapLoaded: true,
				bots: [bot("a-chief")],
				savedRemoteHosts: savedHosts,
				crossCallLinks: [
					{
						id: "call-b-stale",
						fromHostKey: "remote:host-b",
						fromBotId: hostBBot.id,
						toHostKey: "remote:host-a",
						toBotId: "a-chief",
						crossMachine: true,
						state: "active",
						startedAt: 100,
					},
				],
				hostRostersByKey: {
					"remote:host-b": {
						hostKey: "remote:host-b",
						status: "online",
						latencyMs: 15,
						appVersion: "1.11.0",
						gitCommit: null,
						hostVersion: "2",
						backend: "native",
						capabilities: [],
						canSelfUpgrade: true,
						bots: [hostBBot],
						groups: [],
						resolvedBaseUrl: hostBUrl,
						latestSeq: 12,
						loadedAt: 100,
						error: null,
					},
					"remote:host-c": {
						hostKey: "remote:host-c",
						status: "online",
						latencyMs: 18,
						appVersion: "1.11.0",
						gitCommit: null,
						hostVersion: "2",
						backend: "native",
						capabilities: [],
						canSelfUpgrade: true,
						bots: [hostCBot],
						groups: [],
						resolvedBaseUrl: hostCUrl,
						latestSeq: 1,
						loadedAt: 100,
						error: null,
					},
				},
				sync: vi.fn(async () => {}),
			});

			useBotHostStore.getState().syncBackgroundHostObservers();
			await vi.advanceTimersByTimeAsync(10);

			// 1. Host C returned 401 -> marked needs-repair and does NOT open a WS or loop.
			expect(useBotHostStore.getState().hostRostersByKey["remote:host-c"]?.status).toBe("needs-repair");
			expect(FakeWebSocket.instances).toHaveLength(1);
			const bgWs = FakeWebSocket.instances[0]!;
			expect(bgWs.url).toContain("afterSeq=12");
			bgWs.emit("open");

			// 2. Stale/replayed frame (seq <= 12) is dropped (no unread increment!).
			bgWs.emit(
				"message",
				JSON.stringify({
					seq: 12,
					type: "message.created",
					message: {
						id: "m-stale",
						botId: hostBBot.id,
						runId: "r-1",
						role: "assistant",
						content: "Replayed old message",
						createdAt: 200,
					},
				}),
			);
			expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.unreadCounts).toBeUndefined();

			// 3. Fresh bootstrap advances existing observer's afterSeq to 20 -> frame seq 19 is dropped, seq 21 applies!
			hostBBootstrapSeq = 20;
			await useBotHostStore.getState().loadAllHostRosters({ hostKey: "remote:host-b" });
			expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.latestSeq).toBe(20);
			bgWs.emit(
				"message",
				JSON.stringify({
					seq: 19,
					type: "message.created",
					message: {
						id: "m-below-boot",
						botId: hostBBot.id,
						runId: "r-2",
						role: "assistant",
						content: "Already in bootstrap",
						createdAt: 250,
					},
				}),
			);
			expect(
				useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.unreadCounts?.["bot:b-chief"],
			).toBeUndefined();

			bgWs.emit(
				"message",
				JSON.stringify({
					seq: 21,
					type: "message.created",
					message: {
						id: "m-fresh",
						botId: hostBBot.id,
						runId: "r-3",
						role: "assistant",
						content: "Brand new reply",
						createdAt: 300,
					},
				}),
			);
			expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.unreadCounts?.["bot:b-chief"]).toBe(1);

			// 4. Backoff exhaustion after 5 failed reconnect attempts marks Host B offline and clears its stale crossCallLinks!
			hostBTicketMode = "fail";
			bgWs.emit("close");
			for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000]) {
				await vi.advanceTimersByTimeAsync(delay + 10);
			}
			expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.status).toBe("offline");
			expect(useBotHostStore.getState().crossCallLinks.some(l => l.id === "call-b-stale")).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("persists dismissedFailedRunIds & unread briefings in buildActiveHostCacheEntry, skips syncWithOrigin group unread, and clears orphaned failedAttention on bootstrap (C-P2-2/3)", () => {
		const hostAUrl = "http://100.90.1.10:18780";
		const hostBUrl = "http://100.90.1.20:18780";
		const chiefA = { ...bot("a-chief"), name: "AChief", isMain: true };
		const chiefB = { ...bot("b-chief"), name: "BChief", isMain: true };
		const groupB = {
			id: "grp-b",
			name: "Sync Room",
			notice: "",
			memberIds: [chiefB.id],
			adminBotId: chiefB.id,
			mode: "admin" as const,
			workDir: null,
			createdAt: 1,
			updatedAt: 1,
		};

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: hostAUrl, token: "tok-a" },
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [chiefA],
			dismissedFailedRunIds: { "run-dismissed-1": true },
			briefings: [
				{
					id: "bf-unread-1",
					botId: chiefA.id,
					tier: "digest",
					title: "Morning brief",
					summary: "2 PRs merged",
					bodyMd: "Details",
					topicTags: [],
					deliveredAt: 500,
					readAt: null,
					rating: 0,
					createdAt: 500,
				},
				{
					id: "bf-silent",
					botId: chiefA.id,
					tier: "silent_log",
					title: "Silent",
					summary: "Quiet",
					bodyMd: "Quiet",
					topicTags: [],
					deliveredAt: 510,
					readAt: null,
					rating: 0,
					createdAt: 510,
				},
			],
			unreadCounts: {},
			savedRemoteHosts: [
				{ id: "host-a", name: "Host A", baseUrl: hostAUrl, lastConnectedAt: 2 },
				{ id: "host-b", name: "Host B", baseUrl: hostBUrl, lastConnectedAt: 1 },
			],
			hostRostersByKey: {
				"remote:host-b": {
					hostKey: "remote:host-b",
					status: "online",
					latencyMs: 15,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [chiefB],
					groups: [groupB],
					groupSessions: [
						{
							id: "gs-sync",
							groupId: groupB.id,
							groupName: groupB.name,
							initiatedByBotId: chiefB.id,
							originRunId: null,
							topic: "Sync origin",
							status: "concluded",
							currentRound: 1,
							maxRounds: 2,
							participantIds: [chiefB.id],
							activeSpeakerIds: [],
							passedByRound: {},
							conclusionSummary: "Done",
							humanIntervened: false,
							syncWithOrigin: true,
							startedAt: 100,
							endedAt: 200,
						},
					],
					failedAttention: { [`bot:${chiefB.id}`]: "run-reset-gone" },
					resolvedBaseUrl: hostBUrl,
					loadedAt: 100,
					error: null,
				},
			},
		});

		// 1. buildActiveHostCacheEntry preserves dismissedFailedRunIds and folds non-silent unread briefings.
		const cachedA = buildActiveHostCacheEntry(useBotHostStore.getState());
		expect(cachedA?.dismissedFailedRunIds).toEqual(["run-dismissed-1"]);
		expect(cachedA?.unreadCounts?.[`bot:${chiefA.id}`]).toBe(1);

		// 2. group.message.created for syncWithOrigin === true session does NOT increment unread.
		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "group.message.created",
			message: {
				id: "gm-sync-1",
				groupId: groupB.id,
				runId: "r-sync",
				sessionId: "gs-sync",
				senderKind: "bot",
				senderBotId: chiefB.id,
				content: "Mirrored synthesis",
				mentions: [],
				intent: "visible",
				createdAt: 250,
			},
		});
		expect(
			useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.unreadCounts?.[`group:${groupB.id}`],
		).toBeUndefined();

		// 3. Bootstrap with runs=[] clears orphaned failedAttention ("run-reset-gone" no longer in snap.runs).
		useBotHostStore.getState().applyBackgroundHostEvent("remote:host-b", {
			type: "bootstrap",
			bots: [chiefB],
			groups: [groupB],
			runs: [],
		});
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.failedAttention).toEqual({});
	});

	it("resets 65s watchdog on ping, reconnects half-open bg WS after 65s silence, handles resync_required, and invalidates observer on updateSavedRemoteHost endpoint change (C-P1-2/3/4)", async () => {
		vi.useFakeTimers();
		try {
			const hostAUrl = "http://100.90.1.10:18780";
			const hostBUrl = "http://100.90.1.20:18780";
			const hostBNewUrl = "http://100.90.1.25:18780";
			const hostBBot = { ...bot("b-chief"), name: "HostBChief", isMain: true };
			let savedHosts = [
				{ id: "host-a", name: "Host A", baseUrl: hostAUrl, lastConnectedAt: 2 },
				{ id: "host-b", name: "Host B", baseUrl: hostBUrl, lastConnectedAt: 1 },
			];

			(globalThis as Record<string, unknown>).window = {
				omp: {
					botHost: {
						listSavedHosts: vi.fn(async () => savedHosts),
						selectSavedHost: vi.fn(async (id: string) => {
							const found = savedHosts.find(h => h.id === id);
							return found ? { baseUrl: found.baseUrl, token: `tok-${id}`, host: found } : null;
						}),
						updateSavedHost: vi.fn(async (id: string, patch: { baseUrl?: string }) => {
							savedHosts = savedHosts.map(h => (h.id === id ? { ...h, ...patch } : h));
							return savedHosts;
						}),
						getCredential: vi.fn(async () => null),
						setCredential: vi.fn(async () => {}),
						clearCredential: vi.fn(async () => {}),
					},
				},
			};

			let ticketSeq = 0;
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === `${hostBUrl}/health` || url === `${hostBNewUrl}/health`) {
					return jsonResponse({ ok: true, appVersion: "1.11.0" });
				}
				if (url === `${hostBUrl}/api/bootstrap` || url === `${hostBNewUrl}/api/bootstrap`) {
					return jsonResponse({ ...bootstrap([hostBBot]), latestSeq: 50 });
				}
				if ((url === `${hostBUrl}/api/events` || url === `${hostBNewUrl}/api/events`) && init?.method === "POST") {
					ticketSeq += 1;
					return jsonResponse({ ticket: `bg-ticket-${ticketSeq}` });
				}
				return jsonResponse({}, 404);
			}) as unknown as typeof fetch;

			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: hostAUrl, token: "tok-host-a" },
				connected: true,
				connectionState: "connected",
				hostBootstrapLoaded: true,
				bots: [bot("a-chief")],
				savedRemoteHosts: savedHosts,
				crossCallLinks: [
					{
						id: "call-resync-drop",
						fromHostKey: "remote:host-b",
						fromBotId: hostBBot.id,
						toHostKey: "remote:host-a",
						toBotId: "a-chief",
						crossMachine: true,
						state: "active",
						startedAt: 100,
					},
				],
				hostRostersByKey: {
					"remote:host-b": {
						hostKey: "remote:host-b",
						status: "online",
						latencyMs: 10,
						appVersion: "1.11.0",
						gitCommit: null,
						hostVersion: "2",
						backend: "native",
						capabilities: [],
						canSelfUpgrade: true,
						bots: [hostBBot],
						groups: [],
						resolvedBaseUrl: hostBUrl,
						latestSeq: 10,
						loadedAt: 100,
						error: null,
					},
				},
				sync: vi.fn(async () => {}),
			});

			useBotHostStore.getState().syncBackgroundHostObservers();
			await vi.advanceTimersByTimeAsync(10);
			expect(FakeWebSocket.instances).toHaveLength(1);
			const ws1 = FakeWebSocket.instances[0]!;
			ws1.emit("open");

			// Ping at 50s resets the 65s staleness watchdog (still open at 90s!).
			await vi.advanceTimersByTimeAsync(50_000);
			ws1.emit("message", JSON.stringify({ type: "ping", ts: Date.now() }));
			await vi.advanceTimersByTimeAsync(40_000);
			expect(ws1.readyState).toBe(0);

			// resync_required clears stale crossCallLinks and triggers targeted host refresh.
			ws1.emit("message", JSON.stringify({ type: "resync_required", latestSeq: 48 }));
			await vi.advanceTimersByTimeAsync(10);
			expect(useBotHostStore.getState().crossCallLinks.some(l => l.id === "call-resync-drop")).toBe(false);
			expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.latestSeq).toBe(50);

			// Full 65s of silence trips watchdog -> closes ws1 and schedules reconnect (2s backoff -> opens ws2!).
			await vi.advanceTimersByTimeAsync(65_010);
			expect(ws1.readyState).toBe(3);
			await vi.advanceTimersByTimeAsync(2_010);
			expect(FakeWebSocket.instances).toHaveLength(2);
			const ws2 = FakeWebSocket.instances[1]!;
			ws2.emit("open");

			// Updating Host B's baseUrl closes ws2, clears resolvedBaseUrl, re-probes new URL, and opens ws3 on the new endpoint!
			await useBotHostStore.getState().updateSavedRemoteHost("host-b", { baseUrl: hostBNewUrl });
			expect(ws2.readyState).toBe(3);
			await vi.advanceTimersByTimeAsync(50);
			expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.resolvedBaseUrl).toBe(hostBNewUrl);
			expect(FakeWebSocket.instances).toHaveLength(3);
			expect(FakeWebSocket.instances[2]?.url).toContain("100.90.1.25:18780");
		} finally {
			vi.useRealTimers();
		}
	});

	it("F3-1: Coding ↔ Bots tab toggles persist latestSeq across 5 stop/sync cycles with zero duplicate unread counts even on server replay", async () => {
		const hostAUrl = "http://100.90.1.10:18780";
		const hostBUrl = "http://100.90.1.20:18780";
		const hostBChief = { ...bot("b-chief"), name: "HostBChief", isMain: true };
		const savedHosts = [
			{ id: "host-a", name: "Host A", baseUrl: hostAUrl, lastConnectedAt: 2 },
			{ id: "host-b", name: "Host B", baseUrl: hostBUrl, lastConnectedAt: 1 },
		];
		let ticketSeq = 0;

		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					listSavedHosts: vi.fn(async () => savedHosts),
					selectSavedHost: vi.fn(async (id: string) => {
						const found = savedHosts.find(h => h.id === id);
						return found ? { baseUrl: found.baseUrl, token: `tok-${id}`, host: found } : null;
					}),
					getCredential: vi.fn(async () => null),
					setCredential: vi.fn(async () => {}),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === `${hostBUrl}/api/events` && init?.method === "POST") {
				ticketSeq += 1;
				return jsonResponse({ ticket: `bg-toggle-ticket-${ticketSeq}` });
			}
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: hostAUrl, token: "tok-host-a" },
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [bot("a-chief")],
			savedRemoteHosts: savedHosts,
			hostRostersByKey: {
				"remote:host-b": {
					hostKey: "remote:host-b",
					status: "online",
					latencyMs: 12,
					appVersion: "1.12.1",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [hostBChief],
					groups: [],
					resolvedBaseUrl: hostBUrl,
					latestSeq: 10,
					loadedAt: Date.now(),
					error: null,
				},
			},
		});

		// Initial Bots tab mount -> opens background WS starting at afterSeq=10
		useBotHostStore.getState().syncBackgroundHostObservers();
		await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
		const ws0 = FakeWebSocket.instances[0]!;
		expect(ws0.url).toContain("afterSeq=10");
		ws0.emit("open");

		// Receive 1 brand-new assistant reply at seq=15 -> unread increments to 1
		ws0.emit(
			"message",
			JSON.stringify({
				seq: 15,
				type: "message.created",
				message: {
					id: "msg-f3-1-reply",
					botId: hostBChief.id,
					runId: "run-f3-1",
					role: "assistant",
					content: "Daily risk summary complete",
					createdAt: 1_700_000_001_000,
				},
			}),
		);
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.unreadCounts?.[`bot:${hostBChief.id}`]).toBe(
			1,
		);
		// Also advance seq to 16 via a non-unread ping/user event so closeBackgroundObserver must persist seq=16
		ws0.emit(
			"message",
			JSON.stringify({
				seq: 16,
				type: "message.delta",
				botId: hostBChief.id,
				runId: "run-f3-1",
				delta: "ignored",
			}),
		);

		// Simulate 5 Coding ↔ Bots tab toggles where the server aggressively replays old seqs (14, 15, 16)
		// plus a higher-seq duplicate delivery of the already-seen message id -> unread stays strictly 1 across all 5 toggles!
		let expectedAfterSeq = 16;
		for (let toggle = 1; toggle <= 5; toggle += 1) {
			useBotHostStore.getState().stopBackgroundHostObservers();
			expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.latestSeq).toBe(expectedAfterSeq);

			useBotHostStore.getState().syncBackgroundHostObservers();
			await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1 + toggle));
			const reconnectedWs = FakeWebSocket.instances[toggle]!;
			expect(reconnectedWs.url).toContain(`afterSeq=${expectedAfterSeq}`);
			reconnectedWs.emit("open");

			// Server replays old seq=14 (unseen id below afterSeq) AND seq=15 (already-seen id below afterSeq)
			reconnectedWs.emit(
				"message",
				JSON.stringify({
					seq: 14,
					type: "message.created",
					message: {
						id: `msg-old-replay-${toggle}`,
						botId: hostBChief.id,
						runId: "run-old",
						role: "assistant",
						content: "Stale replay below afterSeq",
						createdAt: 1_700_000_000_500,
					},
				}),
			);
			reconnectedWs.emit(
				"message",
				JSON.stringify({
					seq: 15,
					type: "message.created",
					message: {
						id: "msg-f3-1-reply",
						botId: hostBChief.id,
						runId: "run-f3-1",
						role: "assistant",
						content: "Daily risk summary complete",
						createdAt: 1_700_000_001_000,
					},
				}),
			);
			// Even a higher seq re-delivering the exact same message ID is deduplicated via seenBgUnreadIdsByHost
			// AND advances persisted latestSeq to expectedAfterSeq + 1 on the next close!
			expectedAfterSeq += 1;
			reconnectedWs.emit(
				"message",
				JSON.stringify({
					seq: expectedAfterSeq,
					type: "message.created",
					message: {
						id: "msg-f3-1-reply",
						botId: hostBChief.id,
						runId: "run-f3-1",
						role: "assistant",
						content: "Daily risk summary complete",
						createdAt: 1_700_000_001_000,
					},
				}),
			);
			expect(
				useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.unreadCounts?.[`bot:${hostBChief.id}`],
			).toBe(1);
		}
		useBotHostStore.getState().stopBackgroundHostObservers();
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.latestSeq).toBe(21);
		expect(useBotHostStore.getState().hostRostersByKey["remote:host-b"]?.unreadCounts?.[`bot:${hostBChief.id}`]).toBe(
			1,
		);
	});

	it("F3-2 & P1-11a/c: preserves live crossCallLinks across Local -> Remote A -> Local switches, hydrates activeCompanionCalls from bootstrap, and fades/clears bare invokeKey on incoming end", async () => {
		vi.useFakeTimers();
		try {
			const hostAUrl = "http://100.90.1.10:18780";
			const localChief = { ...bot("local-chief"), name: "LocalChief", isMain: true };
			const localBuilder = { ...bot("local-builder"), name: "Builder" };
			const remoteAChief = { ...bot("a-chief"), name: "RemoteAChief", isMain: true };
			const savedHosts = [{ id: "host-a", name: "Host A", baseUrl: hostAUrl, lastConnectedAt: 5 }];
			const localListeners = new Set<(event: BotEvent) => void>();
			const emitLocal = (event: BotEvent) => {
				for (const listener of localListeners) listener(event);
			};
			const activeCompanionCalls: BotActiveCompanionCall[] = [
				{
					callId: "invoke-boot-42",
					fromHostKey: "remote:host-a",
					fromBotId: remoteAChief.id,
					fromBotName: remoteAChief.name,
					toHostKey: "local",
					toBotId: localBuilder.id,
					toBotName: localBuilder.name,
					label: "Run iOS build",
					startedAt: Date.now() - 1_000,
				},
			];
			const remoteActiveRun = {
				id: "run-a-live",
				botId: remoteAChief.id,
				routineId: null,
				trigger: "message" as const,
				state: "running" as const,
				createdAt: Date.now() - 2_000,
				startedAt: Date.now() - 2_000,
				endedAt: null,
				error: null,
			};

			(globalThis as Record<string, unknown>).window = {
				omp: {
					bots: {
						bootstrap: vi.fn(async () => ({
							...bootstrap([localChief, localBuilder]),
							activeCompanionCalls: [],
						})),
						loadMessages: vi.fn(async () => []),
						dockerStatus: vi.fn(async () => ({
							available: false,
							running: false,
							runtime: null,
							hostUrl: null,
							pairingCode: null,
							imageReady: false,
							error: null,
						})),
						onEvent: (cb: (event: BotEvent) => void) => {
							localListeners.add(cb);
							return () => localListeners.delete(cb);
						},
					},
					botHost: {
						listSavedHosts: vi.fn(async () => savedHosts),
						selectSavedHost: vi.fn(async (id: string) => {
							const found = savedHosts.find(h => h.id === id);
							return found ? { baseUrl: found.baseUrl, token: `tok-${id}`, host: found } : null;
						}),
						getCredential: vi.fn(async () => null),
						setCredential: vi.fn(async () => {}),
						clearCredential: vi.fn(async () => {}),
					},
				},
			};

			globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === `${hostAUrl}/api/events` && init?.method === "POST") {
					return jsonResponse({ ticket: "ticket-host-a" });
				}
				if (url === `${hostAUrl}/api/bootstrap`) {
					return jsonResponse({
						...bootstrap([remoteAChief]),
						runs: [remoteActiveRun],
						activeCompanionCalls,
						latestSeq: 22,
					});
				}
				if (url.endsWith("/messages")) return jsonResponse({ messages: [] });
				if (url.endsWith("/computer")) {
					return jsonResponse({ computer: { botId: remoteAChief.id, state: "running", takeover: false } });
				}
				return jsonResponse({});
			}) as unknown as typeof fetch;

			// 1. Start on Local with an active cross-machine link from Local -> Remote A
			await useBotHostStore.getState().switchHostMode("local");
			useBotHostStore.setState({
				savedRemoteHosts: savedHosts,
				crossCallLinks: [
					{
						id: "call-local-to-a",
						fromHostKey: "local",
						fromBotId: localChief.id,
						fromBotName: localChief.name,
						toHostKey: "remote:host-a",
						toBotId: remoteAChief.id,
						toBotName: remoteAChief.name,
						crossMachine: true,
						state: "active",
						startedAt: Date.now(),
					},
				],
			});
			useBotHostStore.getState().syncBackgroundHostObservers();

			// 2. Switch active host: Local -> Remote A.
			//    - Existing live crossCallLink ("call-local-to-a") MUST survive!
			//    - Remote A's bootstrap `activeCompanionCalls` ("invoke-boot-42") MUST hydrate into crossCallLinks!
			await useBotHostStore.getState().selectHostTarget("remote:host-a", { kind: "bot", id: remoteAChief.id });
			expect(useBotHostStore.getState().hostMode).toBe("remote");
			expect(useBotHostStore.getState().crossCallLinks.some(l => l.id === "call-local-to-a")).toBe(true);
			const hydrated = useBotHostStore.getState().crossCallLinks.find(l => l.id === "invoke-boot-42");
			expect(hydrated).toMatchObject({
				id: "invoke-boot-42",
				fromHostKey: "remote:host-a",
				fromBotId: remoteAChief.id,
				toHostKey: "local",
				toBotId: localBuilder.id,
				toBotName: localBuilder.name,
				crossMachine: true,
				state: "active",
			});

			// 3. Switch active host back: Remote A -> Local.
			//    Both live crossCallLinks MUST survive switching back to Local!
			await useBotHostStore.getState().selectHostTarget("local", { kind: "bot", id: localChief.id });
			expect(useBotHostStore.getState().hostMode).toBe("local");
			expect(useBotHostStore.getState().crossCallLinks.some(l => l.id === "invoke-boot-42")).toBe(true);

			// 4. Remote "end" event is dropped; Local emits incoming companion.call "end" with `incoming:invoke-boot-42`.
			//    Store MUST match the bare `invoke-boot-42` link, transition it to "fading", and clear it after 3.5s!
			emitLocal({
				type: "companion.call",
				callId: "incoming:invoke-boot-42",
				phase: "end",
				fromRemoteUrl: hostAUrl,
				fromBotId: remoteAChief.id,
				fromBotName: remoteAChief.name,
				toHostKey: "local",
				toBotId: localBuilder.id,
				toBotName: localBuilder.name,
				ok: true,
				at: Date.now(),
			});
			const fading = useBotHostStore.getState().crossCallLinks.find(l => l.id === "invoke-boot-42");
			expect(fading?.state).toBe("fading");

			await vi.advanceTimersByTimeAsync(3_600);
			expect(useBotHostStore.getState().crossCallLinks.some(l => l.id === "invoke-boot-42")).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("F4-1: selectHostTarget to inactive Remote B specialist/group AND inactive local-docker awaits sync() and lands directly with zero Chief flash and zero Chief unread wipe", async () => {
		const prevBotsOpen = useUiStore.getState().botsOpen;
		useUiStore.setState({ botsOpen: true });
		try {
			const hostBUrl = "http://100.90.1.20:18780";
			const dockerUrl = "http://127.0.0.1:18781";
			const localChief = { ...bot("local-chief"), name: "LocalChief", isMain: true };
			const bChief = { ...bot("b-chief"), name: "BChief", isMain: true };
			const bSpec = { ...bot("b-spec"), name: "BSpecialist" };
			const bGroup = {
				id: "grp-b-ops",
				name: "B Ops Room",
				notice: "",
				memberIds: [bChief.id, bSpec.id],
				adminBotId: bChief.id,
				mode: "admin" as const,
				workDir: null,
				createdAt: 100,
				updatedAt: 200,
			};
			const dockerChief = { ...bot("docker-chief"), name: "DockerChief", isMain: true };
			const dockerSpec = { ...bot("docker-spec"), name: "DockerSpec" };
			const savedHosts = [{ id: "host-b", name: "Host B", baseUrl: hostBUrl, lastConnectedAt: 5 }];
			const dockerBootstrapDeferred = Promise.withResolvers<Response>();

			(globalThis as Record<string, unknown>).window = {
				omp: {
					bots: {
						bootstrap: vi.fn(async () => bootstrap([localChief])),
						loadMessages: vi.fn(async () => []),
						dockerStatus: vi.fn(async () => ({
							available: true,
							running: true,
							runtime: "docker",
							hostUrl: dockerUrl,
							pairingCode: "PAIR-DOCKER",
							imageReady: true,
							error: null,
						})),
						onEvent: () => () => {},
					},
					botHost: {
						listSavedHosts: vi.fn(async () => savedHosts),
						selectSavedHost: vi.fn(async (id: string) => {
							const found = savedHosts.find(h => h.id === id);
							return found ? { baseUrl: found.baseUrl, token: `tok-${id}`, host: found } : null;
						}),
						getCredential: vi.fn(async () => ({
							baseUrl: dockerUrl,
							token: "tok-docker",
							isLocalDocker: true,
						})),
						setCredential: vi.fn(async () => {}),
						clearCredential: vi.fn(async () => {}),
					},
				},
			};

			const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === `${hostBUrl}/api/events` && init?.method === "POST") {
					return Promise.resolve(jsonResponse({ ticket: "ticket-b" }));
				}
				if (url === `${hostBUrl}/api/bootstrap`) {
					return Promise.resolve(
						jsonResponse({
							...bootstrap([bChief, bSpec]),
							groups: [bGroup],
							targetSummaries: {
								[`bot:${bChief.id}`]: {
									lastMessageAt: 500,
									lastPreview: "Chief unread report",
									unreadCount: 3,
									lastReadAt: 100,
								},
								[`bot:${bSpec.id}`]: {
									lastMessageAt: 520,
									lastPreview: "Specialist note",
									unreadCount: 2,
									lastReadAt: 100,
								},
								[`group:${bGroup.id}`]: {
									lastMessageAt: 540,
									lastPreview: "Ops update",
									unreadCount: 4,
									lastReadAt: 100,
								},
							},
						}),
					);
				}
				if (url === `${dockerUrl}/api/events` && init?.method === "POST") {
					return Promise.resolve(jsonResponse({ ticket: "ticket-docker" }));
				}
				if (url === `${dockerUrl}/api/bootstrap`) {
					return dockerBootstrapDeferred.promise;
				}
				if (url.endsWith("/messages")) return Promise.resolve(jsonResponse({ messages: [] }));
				if (url.endsWith("/computer")) {
					return Promise.resolve(
						jsonResponse({ computer: { botId: bSpec.id, state: "running", takeover: false } }),
					);
				}
				return Promise.resolve(jsonResponse({}));
			});
			globalThis.fetch = fetchMock as unknown as typeof fetch;

			// Start on Local
			await useBotHostStore.getState().switchHostMode("local");
			useBotHostStore.setState({ savedRemoteHosts: savedHosts });

			// 1. Click Specialist on inactive Remote B -> track EVERY activeTarget & activeBotId transition
			const observedRemoteSpecTargets: Array<BotTarget | null> = [];
			const observedRemoteSpecBotIds: Array<string | null> = [];
			const unsub1 = useBotHostStore.subscribe(state => {
				observedRemoteSpecTargets.push(state.activeTarget);
				observedRemoteSpecBotIds.push(state.activeBotId);
			});
			try {
				await useBotHostStore.getState().selectHostTarget("remote:host-b", { kind: "bot", id: bSpec.id });
			} finally {
				unsub1();
			}
			expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: bSpec.id });
			expect(observedRemoteSpecTargets.some(t => t?.kind === "bot" && t.id === bChief.id)).toBe(false);
			expect(observedRemoteSpecBotIds.includes(bChief.id)).toBe(false);
			// Chief's 3 unread messages MUST remain untouched while clicked specialist's unread clears!
			expect(useBotHostStore.getState().unreadCounts[`bot:${bChief.id}`]).toBe(3);
			expect(useBotHostStore.getState().unreadCounts[`group:${bGroup.id}`]).toBe(4);
			expect(useBotHostStore.getState().unreadCounts[`bot:${bSpec.id}`]).toBeUndefined();

			// 2. Return to Local, then click Group on inactive Remote B -> ZERO Chief flash & ZERO Chief unread wipe!
			await useBotHostStore.getState().selectHostTarget("local", { kind: "bot", id: localChief.id });
			const observedRemoteGroupTargets: Array<BotTarget | null> = [];
			const unsub2 = useBotHostStore.subscribe(state => {
				observedRemoteGroupTargets.push(state.activeTarget);
			});
			try {
				await useBotHostStore.getState().selectHostTarget("remote:host-b", { kind: "group", id: bGroup.id });
			} finally {
				unsub2();
			}
			expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "group", id: bGroup.id });
			expect(observedRemoteGroupTargets.some(t => t?.kind === "bot" && t.id === bChief.id)).toBe(false);
			expect(useBotHostStore.getState().unreadCounts[`bot:${bChief.id}`]).toBe(3);
			expect(useBotHostStore.getState().unreadCounts[`group:${bGroup.id}`]).toBeUndefined();

			// 3. Return to Local, then click Specialist on inactive local-docker -> MUST await sync() before resolving,
			//    land directly on dockerSpec with ZERO DockerChief flash and ZERO DockerChief unread wipe!
			await useBotHostStore.getState().selectHostTarget("local", { kind: "bot", id: localChief.id });
			const observedDockerTargets: Array<BotTarget | null> = [];
			const observedDockerBotIds: Array<string | null> = [];
			const unsub3 = useBotHostStore.subscribe(state => {
				observedDockerTargets.push(state.activeTarget);
				observedDockerBotIds.push(state.activeBotId);
			});
			let dockerSwitchSettled = false;
			const dockerSwitchPromise = useBotHostStore
				.getState()
				.selectHostTarget("local-docker", { kind: "bot", id: dockerSpec.id })
				.then(() => {
					dockerSwitchSettled = true;
				});

			// Wait until local-docker /api/bootstrap request is in flight: selectHostTarget MUST still be awaiting sync()!
			await vi.waitFor(() =>
				expect(fetchMock.mock.calls.some(call => String(call[0]) === `${dockerUrl}/api/bootstrap`)).toBe(true),
			);
			await Promise.resolve();
			expect(dockerSwitchSettled).toBe(false);

			dockerBootstrapDeferred.resolve(
				jsonResponse({
					...bootstrap([dockerChief, dockerSpec]),
					targetSummaries: {
						[`bot:${dockerChief.id}`]: {
							lastMessageAt: 900,
							lastPreview: "Docker Chief unread",
							unreadCount: 5,
							lastReadAt: 100,
						},
						[`bot:${dockerSpec.id}`]: {
							lastMessageAt: 920,
							lastPreview: "Docker Spec ready",
							unreadCount: 1,
							lastReadAt: 100,
						},
					},
				}),
			);
			try {
				await dockerSwitchPromise;
			} finally {
				unsub3();
			}
			expect(dockerSwitchSettled).toBe(true);
			expect(useBotHostStore.getState().hostMode).toBe("local-docker");
			expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: dockerSpec.id });
			expect(observedDockerTargets.some(t => t?.kind === "bot" && t.id === dockerChief.id)).toBe(false);
			expect(observedDockerBotIds.includes(dockerChief.id)).toBe(false);
			expect(useBotHostStore.getState().unreadCounts[`bot:${dockerChief.id}`]).toBe(5);
			expect(useBotHostStore.getState().unreadCounts[`bot:${dockerSpec.id}`]).toBeUndefined();
		} finally {
			useUiStore.setState({ botsOpen: prevBotsOpen });
		}
	});

	it("F1-2, F2-2 & F2-3: Chief synthesis handoff increments unread & clears failedAttention, worker internal handoff does not; bot.deleted preserves settled delegations; cancelDelegation(s) routes via IPC or HTTP", async () => {
		const chief = { ...bot("chief"), name: "Chief", isMain: true };
		const worker = { ...bot("worker-1"), name: "Coder" };
		const ephem = { ...bot("ephem-uuid-1"), name: "pr-worker-alpha", ephemeral: true, parentBotId: worker.id };
		const localListeners = new Set<(event: BotEvent) => void>();
		const emitLocal = (event: BotEvent) => {
			for (const listener of localListeners) listener(event);
		};
		const cancelDelegationIpc = vi.fn(
			async (workRef: string, _reason?: string): Promise<BotCancelDelegationResult> => ({
				cancelled: true,
				workRef,
				state: "cancelled",
			}),
		);

		const delegations: BotDelegation[] = [
			{
				id: "d-done",
				workRef: "W1",
				fromBotId: chief.id,
				toBotId: ephem.id,
				toBotName: "pr-worker-alpha",
				goal: "Fix PR #1",
				state: "done",
				result: "Merged",
				createdAt: 100,
				updatedAt: 200,
			},
			{
				id: "d-failed",
				workRef: "W2",
				fromBotId: chief.id,
				toBotId: ephem.id,
				toBotName: "pr-worker-alpha",
				goal: "Fix PR #2",
				state: "failed",
				result: "CI failed",
				createdAt: 110,
				updatedAt: 210,
			},
			{
				id: "d-cancelled",
				workRef: "W3",
				fromBotId: chief.id,
				toBotId: ephem.id,
				toBotName: "pr-worker-alpha",
				goal: "Fix PR #3",
				state: "cancelled",
				result: null,
				createdAt: 120,
				updatedAt: 220,
			},
			{
				id: "d-live-ephem",
				workRef: "W4",
				fromBotId: chief.id,
				toBotId: ephem.id,
				toBotName: "pr-worker-alpha",
				goal: "Still running",
				state: "running",
				result: null,
				createdAt: 130,
				updatedAt: 230,
			},
			{
				id: "d-from-ephem",
				workRef: "W5",
				fromBotId: ephem.id,
				toBotId: worker.id,
				goal: "Sub-task from deleted sender",
				state: "done",
				result: "ok",
				createdAt: 140,
				updatedAt: 240,
			},
			{
				id: "d-live-worker-1",
				workRef: "W10",
				fromBotId: chief.id,
				toBotId: worker.id,
				toBotName: "Coder",
				goal: "Long refactor",
				state: "running",
				result: null,
				createdAt: 150,
				updatedAt: 250,
			},
			{
				id: "d-live-worker-2",
				workRef: "W11",
				fromBotId: chief.id,
				toBotId: worker.id,
				toBotName: "Coder",
				goal: "Benchmarks",
				state: "queued",
				result: null,
				createdAt: 160,
				updatedAt: 260,
			},
		];

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => ({
						...bootstrap([chief, worker, ephem]),
						delegations,
					})),
					loadMessages: vi.fn(async () => []),
					cancelDelegation: cancelDelegationIpc,
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: (cb: (event: BotEvent) => void) => {
						localListeners.add(cb);
						return () => localListeners.delete(cb);
					},
				},
				botHost: credentialStore,
			},
		};

		await useBotHostStore.getState().switchHostMode("local");
		useBotHostStore.setState({
			activeTarget: { kind: "bot", id: worker.id },
			activeBotId: worker.id,
			unreadCounts: {},
			failedAttention: {
				[`bot:${chief.id}`]: "run-chief-prior-err",
				[`bot:${worker.id}`]: "run-worker-prior-err",
			},
		});

		// F1-2a: Chief's swarm/recovery final synthesis (source: "handoff", workRef: null) increments unread & clears failedAttention
		emitLocal({
			type: "message.created",
			message: {
				id: "msg-chief-synth",
				botId: chief.id,
				runId: "run-chief-synth-1",
				role: "assistant",
				content: "All 3 PRs synthesized and verified.",
				source: "handoff",
				workRef: null,
				createdAt: 1_700_000_010_000,
			},
		});
		expect(useBotHostStore.getState().unreadCounts[`bot:${chief.id}`]).toBe(1);
		expect(useBotHostStore.getState().failedAttention[`bot:${chief.id}`]).toBeUndefined();

		// F1-2b: Worker internal handoff (source: "handoff", workRef: "W1", senderBotId: null) while viewing Chief
		// MUST NOT increment unread and MUST NOT clear worker's failedAttention!
		useBotHostStore.setState({
			activeTarget: { kind: "bot", id: chief.id },
			activeBotId: chief.id,
		});
		emitLocal({
			type: "message.created",
			message: {
				id: "msg-worker-internal-handoff",
				botId: worker.id,
				runId: "run-worker-w1",
				role: "assistant",
				content: "Internal handoff report back to Chief",
				source: "handoff",
				workRef: "W1",
				senderBotId: null,
				createdAt: 1_700_000_011_000,
			},
		});
		expect(useBotHostStore.getState().unreadCounts[`bot:${worker.id}`]).toBeUndefined();
		expect(useBotHostStore.getState().failedAttention[`bot:${worker.id}`]).toBe("run-worker-prior-err");

		// F2-2: bot.deleted preserves settled (done/failed/cancelled) delegations where toBotId === deletedId,
		// while removing live unsettled delegations to deletedId and delegations originating from deletedId!
		emitLocal({ type: "bot.deleted", botId: ephem.id });
		const remainingRefs = useBotHostStore.getState().delegations.map(d => d.workRef);
		expect(remainingRefs).toEqual(["W1", "W2", "W3", "W10", "W11"]);
		expect(useBotHostStore.getState().delegations.find(d => d.workRef === "W1")?.toBotName).toBe("pr-worker-alpha");

		// F2-3 (Local IPC): cancelDelegation strips leading '#' and optimistically cancels; cancelDelegations deduplicates!
		const localRes = await useBotHostStore.getState().cancelDelegation("#W10", "User stopped");
		expect(localRes.cancelled).toBe(true);
		expect(cancelDelegationIpc).toHaveBeenCalledWith("W10", "User stopped");
		expect(useBotHostStore.getState().delegations.find(d => d.workRef === "W10")?.state).toBe("cancelled");

		cancelDelegationIpc.mockClear();
		await useBotHostStore.getState().cancelDelegations(["#W10", "W11", "W11"], "Stop batch");
		expect(cancelDelegationIpc).toHaveBeenCalledTimes(2);
		expect(cancelDelegationIpc).toHaveBeenCalledWith("W10", "Stop batch");
		expect(cancelDelegationIpc).toHaveBeenCalledWith("W11", "Stop batch");
		expect(useBotHostStore.getState().delegations.find(d => d.workRef === "W11")?.state).toBe("cancelled");

		// F2-3 (Remote HTTP): cancelDelegation / cancelDelegations POSTs to /api/delegations/:workRef/cancel!
		const remoteFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const match = /\/api\/delegations\/([^/]+)\/cancel$/.exec(url);
			if (match && init?.method === "POST") {
				return jsonResponse({ cancelled: true, workRef: decodeURIComponent(match[1]!), state: "cancelled" });
			}
			return jsonResponse({}, 404);
		});
		globalThis.fetch = remoteFetch as unknown as typeof fetch;
		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: "https://remote-swarm.example", token: "tok-remote" },
			connected: true,
			connectionState: "connected",
			delegations: [
				{
					id: "rd-1",
					workRef: "W20",
					fromBotId: chief.id,
					toBotId: worker.id,
					goal: "Remote task 1",
					state: "running",
					result: null,
					createdAt: 300,
					updatedAt: 300,
				},
				{
					id: "rd-2",
					workRef: "W21",
					fromBotId: chief.id,
					toBotId: worker.id,
					goal: "Remote task 2",
					state: "waiting",
					result: "Need input?",
					createdAt: 310,
					updatedAt: 310,
				},
			],
		});
		await useBotHostStore.getState().cancelDelegations(["#W20", "W21", "W20"], "Abort remote wave");
		const cancelCalls = remoteFetch.mock.calls.filter(([url]) => String(url).includes("/api/delegations/"));
		expect(cancelCalls).toHaveLength(2);
		expect(String(cancelCalls[0]?.[0])).toBe("https://remote-swarm.example/api/delegations/W20/cancel");
		expect(cancelCalls[0]?.[1]?.method).toBe("POST");
		expect(cancelCalls[0]?.[1]?.body).toBe(JSON.stringify({ reason: "Abort remote wave" }));
		expect(String(cancelCalls[1]?.[0])).toBe("https://remote-swarm.example/api/delegations/W21/cancel");
		expect(useBotHostStore.getState().delegations.every(d => d.state === "cancelled")).toBe(true);
	});

	it("F4-2: batches rapid message.delta bursts on a branch threadId via RAF instead of firing 1 synchronous store write per delta", async () => {
		const chief = { ...bot("chief"), name: "Chief", isMain: true };
		const localListeners = new Set<(event: BotEvent) => void>();
		const emitLocal = (event: BotEvent) => {
			for (const listener of localListeners) listener(event);
		};
		let nextRafId = 1;
		const rafQueue = new Map<number, FrameRequestCallback>();
		const mockRaf = vi.fn((cb: FrameRequestCallback) => {
			const id = nextRafId++;
			rafQueue.set(id, cb);
			return id;
		});
		const mockCancelRaf = vi.fn((id: number) => {
			rafQueue.delete(id);
		});

		(globalThis as Record<string, unknown>).window = {
			requestAnimationFrame: mockRaf,
			cancelAnimationFrame: mockCancelRaf,
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([chief])),
					loadMessages: vi.fn(async () => []),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: (cb: (event: BotEvent) => void) => {
						localListeners.add(cb);
						return () => localListeners.delete(cb);
					},
				},
				botHost: credentialStore,
			},
		};

		await useBotHostStore.getState().switchHostMode("local");

		let threadWriteCount = 0;
		const unsub = useBotHostStore.subscribe((state, prev) => {
			if (state.streamingByThread !== prev.streamingByThread) {
				threadWriteCount += 1;
			}
		});
		try {
			// Fire 20 rapid synchronous deltas on branch threadId
			const expectedChunks: string[] = [];
			for (let i = 0; i < 20; i += 1) {
				const chunk = `tok${i}-`;
				expectedChunks.push(chunk);
				emitLocal({
					type: "message.delta",
					botId: chief.id,
					runId: "run-branch-1",
					threadId: "thread-branch-1",
					delta: chunk,
				});
			}

			// ZERO synchronous store writes before RAF executes, and only 1 RAF callback scheduled!
			expect(threadWriteCount).toBe(0);
			expect(useBotHostStore.getState().streamingByThread["thread-branch-1"]).toBeUndefined();
			expect(mockRaf).toHaveBeenCalledTimes(1);

			// Flush RAF frame at t = 10_000ms -> ALL 20 deltas commit in a SINGLE store write!
			const firstCb = [...rafQueue.values()][0];
			rafQueue.clear();
			firstCb?.(10_000);
			expect(threadWriteCount).toBe(1);
			expect(useBotHostStore.getState().streamingByThread["thread-branch-1"]).toBe(expectedChunks.join(""));

			// Second burst arriving within 10ms (< 32ms min flush interval) defers to next frame without double-writing
			emitLocal({
				type: "message.delta",
				botId: chief.id,
				runId: "run-branch-1",
				threadId: "thread-branch-1",
				delta: "tailA",
			});
			emitLocal({
				type: "message.delta",
				botId: chief.id,
				runId: "run-branch-1",
				threadId: "thread-branch-1",
				delta: "tailB",
			});
			const earlyCb = [...rafQueue.values()][0];
			rafQueue.clear();
			earlyCb?.(10_010);
			expect(threadWriteCount).toBe(1);

			const settledCb = [...rafQueue.values()][0];
			rafQueue.clear();
			settledCb?.(10_050);
			expect(threadWriteCount).toBe(2);
			expect(useBotHostStore.getState().streamingByThread["thread-branch-1"]).toBe(
				`${expectedChunks.join("")}tailAtailB`,
			);
		} finally {
			unsub();
		}
	});

	it("P1-5: clears failedAttention on active-host run.updated running/queued foreground runs while ignoring silent background runs", async () => {
		const chief = { ...bot("chief"), name: "Chief", isMain: true };
		const worker = { ...bot("worker"), name: "Worker" };
		const localListeners = new Set<(event: BotEvent) => void>();
		const emitLocal = (event: BotEvent) => {
			for (const listener of localListeners) listener(event);
		};

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([chief, worker])),
					listMessages: vi.fn(async () => []),
					onEvent: (cb: (event: BotEvent) => void) => {
						localListeners.add(cb);
						return () => localListeners.delete(cb);
					},
				},
				botHost: credentialStore,
			},
		};

		await useBotHostStore.getState().switchHostMode("local");
		useBotHostStore.setState({
			activeTarget: { kind: "bot", id: chief.id },
			activeBotId: chief.id,
			failedAttention: {
				"bot:worker": "run-fail-1",
				"group:grp-1": "run-grp-fail-1",
			},
		});

		// Silent background routine run must NOT clear failedAttention.
		emitLocal({
			type: "run.updated",
			run: {
				id: "run-silent-bg",
				botId: worker.id,
				routineId: "track:proactive_exec",
				trigger: "routine",
				state: "running",
				createdAt: 100,
				startedAt: 100,
				endedAt: null,
				error: null,
			},
		});
		expect(useBotHostStore.getState().failedAttention["bot:worker"]).toBe("run-fail-1");

		// Foreground queued run clears failedAttention for bot target.
		emitLocal({
			type: "run.updated",
			run: {
				id: "run-fg-queued",
				botId: worker.id,
				routineId: null,
				trigger: "message",
				state: "queued",
				createdAt: 200,
				startedAt: null,
				endedAt: null,
				error: null,
			},
		});
		expect(useBotHostStore.getState().failedAttention["bot:worker"]).toBeUndefined();
		expect(useBotHostStore.getState().failedAttention["group:grp-1"]).toBe("run-grp-fail-1");

		// Re-seed failure badge and verify foreground running run clears it on both bot & group targets.
		useBotHostStore.setState({
			failedAttention: {
				"bot:worker": "run-fail-2",
				"group:grp-1": "run-grp-fail-1",
			},
		});
		emitLocal({
			type: "run.updated",
			run: {
				id: "run-fg-running",
				botId: worker.id,
				routineId: null,
				trigger: "message",
				state: "running",
				createdAt: 300,
				startedAt: 300,
				endedAt: null,
				error: null,
			},
		});
		emitLocal({
			type: "run.updated",
			run: {
				id: "run-grp-running",
				botId: worker.id,
				groupId: "grp-1",
				routineId: null,
				trigger: "message",
				state: "running",
				createdAt: 310,
				startedAt: 310,
				endedAt: null,
				error: null,
			},
		});
		expect(useBotHostStore.getState().failedAttention).toEqual({});
	});

	it("P1-6: forwards fallbackModels in local-mode createBot()", async () => {
		const createdBot: BotProfile = {
			...bot("bot-fallback"),
			name: "Resilient Bot",
			model: "anthropic/claude-sonnet-4-5",
			fallbackModels: ["openai/gpt-5", "google/gemini-2.5-pro"],
		};
		const createBotIpc = vi.fn(async () => createdBot);

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => bootstrap([])),
					createBot: createBotIpc,
					listMessages: vi.fn(async () => []),
					onEvent: vi.fn(() => () => {}),
				},
				botHost: credentialStore,
			},
		};

		await useBotHostStore.getState().switchHostMode("local");

		const result = await useBotHostStore.getState().createBot({
			name: "Resilient Bot",
			model: "anthropic/claude-sonnet-4-5",
			fallbackModels: ["openai/gpt-5", "google/gemini-2.5-pro"],
		});

		expect(result.id).toBe("bot-fallback");
		expect(createBotIpc).toHaveBeenCalledTimes(1);
		expect(createBotIpc).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "Resilient Bot",
				model: "anthropic/claude-sonnet-4-5",
				fallbackModels: ["openai/gpt-5", "google/gemini-2.5-pro"],
			}),
		);
	});
});
