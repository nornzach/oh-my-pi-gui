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
});
