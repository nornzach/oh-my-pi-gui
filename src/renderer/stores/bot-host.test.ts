import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BotConnectorActionResult,
	BotConnectorItem,
	BotGroupMessage,
	BotMessage,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
} from "../../shared/bot-protocol";
import {
	buildCandidateHostUrls,
	connectorItemKey,
	deriveConnectorItemAfterAction,
	getHostSwitchGeneration,
	mergeGroupMessages,
	mergeMessages,
	useBotHostStore,
} from "./bot-host";
import { useToastStore } from "./toast";
import { useUiStore } from "./ui";

const connection = { baseUrl: "https://bot.example", token: "test-token" };
const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;
const originalWindow = globalThis.window;
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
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
	useBotHostStore.getState().disconnect();
	useBotHostStore.setState({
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
