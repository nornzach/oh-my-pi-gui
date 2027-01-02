import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotBriefing,
	BotDelegation,
	BotGroup,
	BotGroupMessage,
	BotGroupSession,
	BotMessage,
	BotRun,
} from "../../shared/bot-protocol";
import {
	countGroupUnreadMessages,
	hasMessageWindowGap,
	MODEL_SYNC_LEADER_KEY_PREFIX,
	shouldCountGroupMessageUnread,
	useBotHostStore,
} from "./bot-host";
import { useUiStore } from "./ui";

const initialState = useBotHostStore.getState();
const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	useBotHostStore.setState(initialState, true);
	vi.restoreAllMocks();
});

describe("bot-host store remote upgrade & migration flows", () => {
	it("upgradeRemoteHost handles up-to-date and failed responses without erroneously triggering SSH redeploy", async () => {
		const deploySpy = vi.fn();
		useBotHostStore.setState({
			hostMode: "remote",
			connectionState: "connected",
			connection: { baseUrl: "https://mac.example.com", token: "tok" },
			hostCapabilities: ["smart-auto", "host-upgrade"],
			savedRemoteHosts: [
				{
					id: "h1",
					name: "My Mac",
					baseUrl: "https://mac.example.com",
					sshHost: "100.64.0.5",
					sshUser: "zach",
					sshPort: 22,
					lastConnectedAt: Date.now(),
				},
			],
			deployRemoteHost: deploySpy,
		});

		// Case 1: up-to-date
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/health")) {
				return new Response(JSON.stringify({ ok: true, bootId: "boot-1" }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, status: "up-to-date", message: "Already up to date." }), {
				status: 200,
			});
		}) as unknown as typeof fetch;

		const upToDateRes = await useBotHostStore.getState().upgradeRemoteHost("h1");
		expect(upToDateRes).toEqual({ ok: true, status: "upgraded", message: "Already up to date." });
		expect(deploySpy).not.toHaveBeenCalled();

		// Case 2: explicit failure surfaces error instead of falling back to SSH
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/health")) {
				return new Response(JSON.stringify({ ok: true, bootId: "boot-1" }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: false, status: "failed", message: "Disk full" }), { status: 200 });
		}) as unknown as typeof fetch;

		const failedRes = await useBotHostStore.getState().upgradeRemoteHost("h1");
		expect(failedRes).toEqual({ ok: false, status: "failed", message: "Disk full" });
		expect(deploySpy).not.toHaveBeenCalled();
	});

	it("upgradeRemoteHost falls back to saved SSH preserving custom host name & id when remote returns 501 unsupported", async () => {
		const deploySpy = vi.fn(async () => ({
			hostUrl: "https://new-url.trycloudflare.com",
			pairingCode: "AA11BB",
			exposureMode: "cloudflare-tunnel" as const,
			backend: "docker" as const,
		}));
		useBotHostStore.setState({
			hostMode: "remote",
			connectionState: "connected",
			connection: { baseUrl: "https://old-url.trycloudflare.com", token: "tok" },
			hostCapabilities: ["smart-auto", "host-upgrade"],
			savedRemoteHosts: [
				{
					id: "h-vps",
					name: "Production VPS",
					baseUrl: "https://old-url.trycloudflare.com",
					sshHost: "203.0.113.10",
					sshUser: "ubuntu",
					sshPort: 2222,
					backend: "docker",
					lastConnectedAt: Date.now(),
				},
			],
			deployRemoteHost: deploySpy,
		});

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/health")) {
				return new Response(JSON.stringify({ ok: true, bootId: "boot-1" }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: false, status: "unsupported", message: "Docker host" }), {
				status: 501,
			});
		}) as unknown as typeof fetch;

		const res = await useBotHostStore.getState().upgradeRemoteHost("h-vps");
		expect(res.ok).toBe(true);
		expect(deploySpy).toHaveBeenCalledWith(
			expect.objectContaining({ host: "203.0.113.10", username: "ubuntu", port: 2222, backend: "docker" }),
			{ name: "Production VPS", replaceSavedHostId: "h-vps", connectAfterDeploy: true },
		);
	});

	it("syncLocalBotsToRemote checks migration-import capability and merges local export warnings with remote warnings", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const syncSpy = vi.fn(async () => {});
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					exportMigrationBundle: vi.fn(async () => ({
						version: 1,
						exportedAt: Date.now(),
						bots: [],
						groups: [],
						routines: [],
						memories: [],
						warnings: ["Local warning: external workDir skipped."],
					})),
				},
			},
		};
		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connectionState: "connected",
				connection: { baseUrl: "https://mac.example.com", token: "tok" },
				hostCapabilities: ["smart-auto"], // missing migration-import
				sync: syncSpy,
			});
			await expect(useBotHostStore.getState().syncLocalBotsToRemote()).rejects.toThrow(/older version/i);

			useBotHostStore.setState({ hostCapabilities: ["smart-auto", "migration-import"] });
			globalThis.fetch = vi.fn(async () => {
				return new Response(
					JSON.stringify({
						ok: true,
						botsCreated: 1,
						botsUpdated: 0,
						botsSkipped: 0,
						groupsSynced: 0,
						routinesSynced: 0,
						memoriesSynced: 0,
						messagesImported: 0,
						workspacesSynced: 0,
						agentSeedApplied: false,
						botIdMap: {},
						warnings: ["Remote warning: skipped duplicate."],
					}),
					{ status: 200 },
				);
			}) as unknown as typeof fetch;

			const res = await useBotHostStore.getState().syncLocalBotsToRemote();
			expect(res.warnings).toEqual([
				"Local warning: external workDir skipped.",
				"Remote warning: skipped duplicate.",
			]);
			expect(syncSpy).toHaveBeenCalledTimes(1);
		} finally {
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("guards createBot & createGroup against host switches mid-flight (R7 / Batch 1a)", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const botGate = Promise.withResolvers<{
			id: string;
			name: string;
			avatar: string;
			instructions: string;
			model: string;
			status: "ready";
			createdAt: number;
			updatedAt: number;
		}>();
		const groupGate = Promise.withResolvers<{
			id: string;
			name: string;
			memberIds: string[];
			mode: "admin";
			createdAt: number;
			updatedAt: number;
		}>();
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					createBot: vi.fn(() => botGate.promise),
					createGroup: vi.fn(() => groupGate.promise),
					onEvent: vi.fn(() => () => {}),
					bootstrap: vi.fn(async () => ({
						bots: [],
						groups: [],
						routines: [],
						routineProposals: [],
						runs: [],
						approvals: [],
						audit: [],
					})),
				},
			},
		};
		try {
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				bots: [],
				groups: [],
				activeBotId: null,
				activeTarget: null,
			});

			const createBotPromise = useBotHostStore.getState().createBot({ name: "Old Host Bot" });
			const createGroupPromise = useBotHostStore
				.getState()
				.createGroup({ name: "Old Host Group", memberIds: ["b1"] });

			// Switch host mid-flight (increments modeSwitchGeneration).
			useBotHostStore.getState().disconnect();
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://new-host.example.com", token: "tok-new" },
				activeTarget: { kind: "bot", id: "new-host-bot" },
				activeBotId: "new-host-bot",
			});

			botGate.resolve({
				id: "old-bot-1",
				name: "Old Host Bot",
				avatar: "OB",
				instructions: "",
				model: "",
				status: "ready",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});
			groupGate.resolve({
				id: "old-group-1",
				name: "Old Host Group",
				memberIds: ["b1"],
				mode: "admin",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});

			await Promise.all([createBotPromise, createGroupPromise]);
			expect(useBotHostStore.getState().bots.some(b => b.id === "old-bot-1")).toBe(false);
			expect(useBotHostStore.getState().groups.some(g => g.id === "old-group-1")).toBe(false);
			expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: "new-host-bot" });
		} finally {
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("throws localized bots.error.notConnected in loadOlderMessages & loadOlderGroupMessages when remote is disconnected (Batch 1b)", async () => {
		useBotHostStore.setState({
			hostMode: "remote",
			connection: null,
			messages: {
				b1: [
					{
						id: "m1",
						botId: "b1",
						runId: null,
						role: "user",
						source: "chat",
						content: "hi",
						createdAt: 1000,
					},
				],
			},
			groupMessages: {
				g1: [
					{
						id: "gm1",
						groupId: "g1",
						runId: null,
						senderKind: "user",
						senderBotId: null,
						content: "hi group",
						mentions: [],
						intent: "visible",
						createdAt: 1000,
					},
				],
			},
		});

		await expect(useBotHostStore.getState().loadOlderMessages("b1")).rejects.toThrow(/Not connected to a bot host/i);
		expect(useBotHostStore.getState().loadingOlderByTarget["bot:b1"]).toBeUndefined();

		await expect(useBotHostStore.getState().loadOlderGroupMessages("g1")).rejects.toThrow(
			/Not connected to a bot host/i,
		);
		expect(useBotHostStore.getState().loadingOlderByTarget["group:g1"]).toBeUndefined();
	});

	it("revokes optimistic message blob URLs on resetBotSession while preserving draft blob URLs and pruning optimisticQueuedIds (Batch 1c)", async () => {
		const revokeSpy = vi.fn();
		const origRevoke = URL.revokeObjectURL;
		URL.revokeObjectURL = revokeSpy;
		globalThis.fetch = vi.fn(
			async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
		) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://mac.example.com", token: "tok" },
				messages: {
					b1: [
						{
							id: "optimistic:cm-1",
							botId: "b1",
							runId: null,
							role: "user",
							source: "chat",
							content: "img",
							attachments: [
								{
									id: "att-1",
									kind: "image",
									name: "a.png",
									path: "a.png",
									mimeType: "image/png",
									size: 10,
									previewUrl: "blob:msg-only",
								},
								{
									id: "att-2",
									kind: "image",
									name: "b.png",
									path: "b.png",
									mimeType: "image/png",
									size: 10,
									previewUrl: "blob:in-draft",
								},
							],
							createdAt: 1000,
						},
					],
				},
				optimisticQueuedIds: { "optimistic:cm-1": true, "optimistic:other": true },
				draftsByTarget: {
					"bot:b1": {
						text: "draft",
						attachments: [
							{
								id: "att-2",
								kind: "image",
								name: "b.png",
								path: "b.png",
								mimeType: "image/png",
								size: 10,
								previewUrl: "blob:in-draft",
							},
						],
					},
				},
			});

			await useBotHostStore.getState().resetBotSession("b1");

			expect(useBotHostStore.getState().messages.b1).toEqual([]);
			expect(revokeSpy).toHaveBeenCalledWith("blob:msg-only");
			expect(revokeSpy).not.toHaveBeenCalledWith("blob:in-draft");
			expect(useBotHostStore.getState().optimisticQueuedIds).toEqual({ "optimistic:other": true });
		} finally {
			URL.revokeObjectURL = origRevoke;
		}
	});

	it("tracks remoteModelsError on failed fetch, clears it on success, and replaces stale logsByBot on loadLogs() without botId (Batch 1d + 1e)", async () => {
		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: "https://mac.example.com", token: "tok" },
			remoteModels: [],
			remoteModelsLoaded: false,
			remoteModelsError: null,
			logsByBot: {
				"stale-bot": [{ id: "l0", botId: "stale-bot", runId: null, level: "info", message: "old", createdAt: 1 }],
				"active-bot": [{ id: "l1", botId: "active-bot", runId: null, level: "info", message: "old", createdAt: 1 }],
			},
		});

		// Failed remote model fetch preserves error state instead of masking as clean empty load.
		globalThis.fetch = vi.fn(
			async () => new Response("upstream timeout", { status: 504 }),
		) as unknown as typeof fetch;
		await useBotHostStore.getState().loadRemoteModels("active-bot");
		expect(useBotHostStore.getState().remoteModelsLoaded).toBe(true);
		expect(useBotHostStore.getState().remoteModelsError).toMatch(/504/);

		// Retry succeeding clears remoteModelsError and populates models.
		globalThis.fetch = vi.fn(
			async () =>
				new Response(JSON.stringify({ models: [{ id: "claude-sonnet-4", provider: "anthropic" }] }), {
					status: 200,
				}),
		) as unknown as typeof fetch;
		const models = await useBotHostStore.getState().loadRemoteModels("active-bot");
		expect(models).toHaveLength(1);
		expect(useBotHostStore.getState().remoteModelsError).toBeNull();

		// loadLogs() without botId prunes stale-bot that now has 0 logs.
		globalThis.fetch = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						logs: [{ id: "l2", botId: "active-bot", runId: null, level: "info", message: "fresh", createdAt: 2 }],
					}),
					{ status: 200 },
				),
		) as unknown as typeof fetch;
		await useBotHostStore.getState().loadLogs();
		expect(useBotHostStore.getState().logsByBot["stale-bot"]).toBeUndefined();
		expect(useBotHostStore.getState().logsByBot["active-bot"]).toHaveLength(1);
	});

	it("deduplicates replayed WS events by seq, drops stale preflight after reset, guards concurrent deploy, and cancels active switch/upgrade on removeSavedRemoteHost", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origWebSocket = globalThis.WebSocket;
		const preflightGate = Promise.withResolvers<{
			ok: boolean;
			checkedAt: number;
			host: string;
			port: number;
			username: string;
			exposureMode: "cloudflare-tunnel";
			summary: Record<string, never>;
			checks: [];
		}>();
		const removeSavedHost = vi.fn(async () => []);
		const cancelRemoteDeploy = vi.fn(async () => {});

		const wsHandlers: Record<string, Array<(ev: unknown) => void>> = {};
		class FakeWebSocket {
			addEventListener(type: string, fn: (ev: unknown) => void) {
				wsHandlers[type] = wsHandlers[type] ?? [];
				wsHandlers[type]!.push(fn);
			}
			close() {}
		}

		(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: { removeSavedHost, clearCredential: vi.fn(async () => {}) },
				bots: {
					preflightRemote: vi.fn(() => preflightGate.promise),
					cancelRemoteDeploy,
					deployRemote: vi.fn(async () => ({
						hostUrl: "https://x.example.com",
						pairingCode: "AA11BB",
						exposureMode: "cloudflare-tunnel" as const,
					})),
				},
			},
		};

		try {
			// 1. Stale preflight dropped after resetRemoteDeploy.
			const pfPromise = useBotHostStore.getState().preflightRemoteHost({ host: "10.0.0.1", username: "root" });
			expect(useBotHostStore.getState().remotePreflighting).toBe(true);
			useBotHostStore.getState().resetRemoteDeploy();
			expect(useBotHostStore.getState().remotePreflighting).toBe(false);
			preflightGate.resolve({
				ok: true,
				checkedAt: Date.now(),
				host: "10.0.0.1",
				port: 22,
				username: "root",
				exposureMode: "cloudflare-tunnel",
				summary: {},
				checks: [],
			});
			await pfPromise;
			expect(useBotHostStore.getState().remotePreflightReport).toBeNull();

			// 2. Concurrent deployRemoteHost throws without wiping active deploy logs.
			useBotHostStore.setState({
				remoteDeploying: true,
				remoteDeployLogs: ["Step 1"],
			});
			await expect(
				useBotHostStore.getState().deployRemoteHost({ host: "10.0.0.2", username: "root" }),
			).rejects.toThrow(/already in progress/i);
			expect(useBotHostStore.getState().remoteDeployLogs).toEqual(["Step 1"]);
			useBotHostStore.setState({ remoteDeploying: false, remoteDeployLogs: [] });

			// 3. WS event deduplication by seq.
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.endsWith("/api/events")) {
					return new Response(JSON.stringify({ ticket: "t1" }), { status: 200 });
				}
				return new Response(JSON.stringify({ bots: [], latestSeq: 5 }), { status: 200 });
			}) as unknown as typeof fetch;

			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://mac.example.com", token: "tok" },
				streaming: {},
			});
			await useBotHostStore.getState().reconnectNow();
			for (const h of wsHandlers.open ?? []) h({});
			for (const h of wsHandlers.message ?? []) {
				h({ data: JSON.stringify({ type: "message.delta", botId: "b1", delta: "Hello ", seq: 10 }) });
				// Duplicate replay of seq 10 and older seq 9 must be ignored.
				h({ data: JSON.stringify({ type: "message.delta", botId: "b1", delta: "Hello ", seq: 10 }) });
				h({ data: JSON.stringify({ type: "message.delta", botId: "b1", delta: "OLD ", seq: 9 }) });
				h({ data: JSON.stringify({ type: "message.delta", botId: "b1", delta: "world", seq: 11 }) });
			}
			expect(useBotHostStore.getState().streaming.b1).toBe("Hello world");

			// 4. removeSavedRemoteHost cancels active switch/upgrade for that host.
			useBotHostStore.setState({
				savedRemoteHosts: [
					{ id: "h-del", name: "Del Host", baseUrl: "https://del.example.com", lastConnectedAt: Date.now() },
				],
				switchingHostId: "h-del",
				remoteUpgradingHostId: "h-del",
			});
			await useBotHostStore.getState().removeSavedRemoteHost("h-del");
			expect(useBotHostStore.getState().switchingHostId).toBeNull();
			expect(useBotHostStore.getState().remoteUpgradingHostId).toBeNull();
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
			globalThis.WebSocket = origWebSocket;
		}
	});

	it("switchHostMode('local-docker') immediately clears previous remote connection and reuses stored local-docker token before pairing", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origWebSocket = globalThis.WebSocket;
		const dockerGate = Promise.withResolvers<{
			available: boolean;
			running: boolean;
			runtime: "docker";
			hostUrl: string;
			pairingCode: string;
			imageReady: boolean;
			error: null;
		}>();
		class FakeWebSocket {
			addEventListener() {}
			close() {}
		}
		(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					getCredential: vi.fn(async () => ({
						baseUrl: "http://127.0.0.1:8080",
						token: "tok-docker-existing",
						saveToSavedHosts: false,
					})),
					clearCredential: vi.fn(async () => {}),
				},
				bots: {
					dockerStatus: vi.fn(() => dockerGate.promise),
				},
			},
		};
		const fetchUrls: string[] = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			fetchUrls.push(url);
			if (url === "http://127.0.0.1:8080/api/events") {
				return new Response(JSON.stringify({ ticket: "docker-ticket" }), { status: 200 });
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "https://old-remote.example.com", token: "tok-remote" },
			});

			const switchPromise = useBotHostStore.getState().switchHostMode("local-docker");
			// Previous remote connection MUST be cleared immediately while dockerStatus() is still awaiting.
			expect(useBotHostStore.getState().hostMode).toBe("local-docker");
			expect(useBotHostStore.getState().connection).toBeNull();
			expect(useBotHostStore.getState().connected).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("connecting");

			dockerGate.resolve({
				available: true,
				running: true,
				runtime: "docker",
				hostUrl: "http://127.0.0.1:8080",
				pairingCode: "EXPIRED1",
				imageReady: true,
				error: null,
			});
			await switchPromise;

			// Reused valid stored bearer token via /api/events without needing /api/pair on the expired log code.
			expect(fetchUrls).toContain("http://127.0.0.1:8080/api/events");
			expect(fetchUrls.some(u => u.endsWith("/api/pair"))).toBe(false);
			expect(useBotHostStore.getState().connection).toEqual({
				baseUrl: "http://127.0.0.1:8080",
				token: "tok-docker-existing",
			});
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
			globalThis.WebSocket = origWebSocket;
		}
	});

	it("cancelRemoteDeploy during pre-commit /api/pair clears connecting state instead of wedging", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const pairGate = Promise.withResolvers<Response>();
		const cancelRemoteDeploy = vi.fn(async () => {});
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: { clearCredential: vi.fn(async () => {}), listSavedHosts: vi.fn(async () => []) },
				bots: {
					cancelRemoteDeploy,
					deployRemote: vi.fn(async () => ({
						hostUrl: "https://new-host.example.com",
						pairingCode: "PAIR99",
						exposureMode: "cloudflare-tunnel" as const,
					})),
				},
			},
		};
		globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			const signal = init?.signal;
			if (signal) {
				signal.addEventListener("abort", () => {
					pairGate.reject(new DOMException("Aborted", "AbortError"));
				});
			}
			return pairGate.promise;
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connection: null,
				connected: false,
				connecting: false,
				connectionState: "disconnected",
			});

			const deployPromise = useBotHostStore
				.getState()
				.deployRemoteHost({ host: "10.0.0.5", username: "root" })
				.catch(() => undefined);

			// Wait until deployRemote resolved and connect() entered pre-commit /api/pair.
			await Promise.resolve();
			await Promise.resolve();
			expect(useBotHostStore.getState().connecting).toBe(true);
			expect(useBotHostStore.getState().connectionState).toBe("connecting");

			await useBotHostStore.getState().cancelRemoteDeploy();
			await deployPromise;

			expect(cancelRemoteDeploy).toHaveBeenCalledTimes(1);
			expect(useBotHostStore.getState().remoteDeploying).toBe(false);
			expect(useBotHostStore.getState().connecting).toBe(false);
			expect(useBotHostStore.getState().connectionState).toBe("disconnected");
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("switching to Local Machine during SSH deploy/upgrade cancels deploy and never yanks user back to Remote", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const sshGate = Promise.withResolvers<{
			hostUrl: string;
			pairingCode: string;
			exposureMode: "cloudflare-tunnel";
		}>();
		const cancelRemoteDeploy = vi.fn(async () => {});
		const bootstrap = vi.fn(async () => ({
			bots: [],
			groups: [],
			routines: [],
			routineProposals: [],
			runs: [],
			approvals: [],
			audit: [],
			delegations: [],
		}));
		const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ token: "tok" }), { status: 200 }));
		globalThis.fetch = fetchSpy as unknown as typeof fetch;

		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: { clearCredential: vi.fn(async () => {}), listSavedHosts: vi.fn(async () => []) },
				bots: {
					bootstrap,
					onEvent: vi.fn(() => () => {}),
					deployRemote: vi.fn(() => sshGate.promise),
					cancelRemoteDeploy,
				},
			},
		};

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://old.example.com", token: "tok-old" },
				connected: false,
				connectionState: "disconnected",
			});

			const deployPromise = useBotHostStore.getState().deployRemoteHost({ host: "10.0.0.9", username: "root" });
			expect(useBotHostStore.getState().remoteDeploying).toBe(true);

			// User clicks Local Machine escape hatch while SSH deploy is still running.
			await useBotHostStore.getState().switchHostMode("local");
			expect(cancelRemoteDeploy).toHaveBeenCalledTimes(1);
			expect(useBotHostStore.getState().hostMode).toBe("local");
			expect(useBotHostStore.getState().remoteDeploying).toBe(false);

			// Even if the SSH process finishes late, deployRemoteHost MUST NOT call /api/pair or pull back to remote.
			sshGate.resolve({
				hostUrl: "https://late-remote.example.com",
				pairingCode: "LATE01",
				exposureMode: "cloudflare-tunnel",
			});
			await expect(deployPromise).rejects.toThrow(/cancelled/i);

			expect(fetchSpy).not.toHaveBeenCalled();
			expect(useBotHostStore.getState().hostMode).toBe("local");
			expect(useBotHostStore.getState().error).toBeNull();
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("connectSavedRemoteHost and manual connect cancel in-flight SSH deploy on commit, and cancelRemoteDeploy does not clobber a newer deploy after await", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origWebSocket = globalThis.WebSocket;

		class FakeWebSocket {
			#listeners: Record<string, Array<(ev: unknown) => void>> = {};
			addEventListener(type: string, fn: (ev: unknown) => void) {
				const list = this.#listeners[type] ?? [];
				list.push(fn);
				this.#listeners[type] = list;
				if (type === "open") queueMicrotask(() => fn({}));
			}
			close() {}
		}
		(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;

		const sshGate1 = Promise.withResolvers<{
			hostUrl: string;
			pairingCode: string;
			exposureMode: "cloudflare-tunnel";
		}>();
		const sshGate2 = Promise.withResolvers<{
			hostUrl: string;
			pairingCode: string;
			exposureMode: "cloudflare-tunnel";
		}>();
		const sshGate3 = Promise.withResolvers<{
			hostUrl: string;
			pairingCode: string;
			exposureMode: "cloudflare-tunnel";
		}>();
		const sshGate4 = Promise.withResolvers<{
			hostUrl: string;
			pairingCode: string;
			exposureMode: "cloudflare-tunnel";
		}>();
		const deployQueue = [sshGate1.promise, sshGate2.promise, sshGate3.promise, sshGate4.promise];
		const slowCancelGate = Promise.withResolvers<void>();
		let cancelCount = 0;
		const cancelRemoteDeploy = vi.fn(() => {
			cancelCount += 1;
			// 3rd cancel call (part 3 below) stays in-flight to test the post-await generation guard.
			if (cancelCount === 3) return slowCancelGate.promise;
			return Promise.resolve();
		});

		const selectSavedHost = vi.fn(async (id: string) => ({
			baseUrl: `https://${id}.example.com`,
			token: `tok-${id}`,
			host: {
				id,
				name: id,
				baseUrl: `https://${id}.example.com`,
				lastConnectedAt: Date.now(),
			},
		}));

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/events")) {
				return new Response(JSON.stringify({ ticket: "ws-ticket" }), { status: 200 });
			}
			if (url.endsWith("/api/pair")) {
				return new Response(JSON.stringify({ token: "tok-manual" }), { status: 200 });
			}
			if (url.endsWith("/api/bootstrap")) {
				return new Response(
					JSON.stringify({
						bots: [],
						groups: [],
						routines: [],
						routineProposals: [],
						runs: [],
						approvals: [],
						audit: [],
						delegations: [],
						latestSeq: 1,
					}),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as unknown as typeof fetch;

		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					selectSavedHost,
					setCredential: vi.fn(async () => {}),
					clearCredential: vi.fn(async () => {}),
					listSavedHosts: vi.fn(async () => []),
				},
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [],
						groups: [],
						routines: [],
						routineProposals: [],
						runs: [],
						approvals: [],
						audit: [],
						delegations: [],
					})),
					onEvent: vi.fn(() => () => {}),
					deployRemote: vi.fn(() => deployQueue.shift()!),
					cancelRemoteDeploy,
				},
			},
		};

		try {
			// 1. connectSavedRemoteHost commits while SSH deploy #1 is active -> cancels deploy & clears state.
			const deploy1 = useBotHostStore.getState().deployRemoteHost({ host: "10.0.1.1", username: "root" });
			expect(useBotHostStore.getState().remoteDeploying).toBe(true);

			await useBotHostStore.getState().connectSavedRemoteHost("saved-a");
			expect(cancelRemoteDeploy).toHaveBeenCalledTimes(1);
			expect(useBotHostStore.getState().remoteDeploying).toBe(false);
			expect(useBotHostStore.getState().remoteDeployProgress).toBeNull();
			expect(useBotHostStore.getState().remoteDeployLogs).toEqual([]);
			expect(useBotHostStore.getState().connection?.baseUrl).toBe("https://saved-a.example.com");

			sshGate1.resolve({
				hostUrl: "https://stale-1.example.com",
				pairingCode: "STALE1",
				exposureMode: "cloudflare-tunnel",
			});
			await expect(deploy1).rejects.toThrow(/cancelled/i);

			// 2. Manual connect() (!ownedByDeploy) commits while SSH deploy #2 is active -> cancels deploy & clears state.
			const deploy2 = useBotHostStore.getState().deployRemoteHost({ host: "10.0.1.2", username: "root" });
			expect(useBotHostStore.getState().remoteDeploying).toBe(true);

			await useBotHostStore.getState().connect("https://manual.example.com", "PAIR22", "remote");
			expect(cancelRemoteDeploy).toHaveBeenCalledTimes(2);
			expect(useBotHostStore.getState().remoteDeploying).toBe(false);
			expect(useBotHostStore.getState().remoteDeployProgress).toBeNull();
			expect(useBotHostStore.getState().remoteDeployLogs).toEqual([]);
			expect(useBotHostStore.getState().connection?.baseUrl).toBe("https://manual.example.com");

			sshGate2.resolve({
				hostUrl: "https://stale-2.example.com",
				pairingCode: "STALE2",
				exposureMode: "cloudflare-tunnel",
			});
			await expect(deploy2).rejects.toThrow(/cancelled/i);

			// 3. cancelRemoteDeploy post-await guard: resolving a slow cancel must NOT clobber a newer deploy!
			const deploy3 = useBotHostStore.getState().deployRemoteHost({ host: "10.0.1.3", username: "root" });
			expect(useBotHostStore.getState().remoteDeploying).toBe(true);

			// Start cancelRemoteDeploy (its bridge call #3 stays pending on slowCancelGate).
			const cancelPromise = useBotHostStore.getState().cancelRemoteDeploy();
			// Mode switch clears remoteDeploying, allowing a new deploy #4 to begin while cancel #3 is still awaiting.
			await useBotHostStore.getState().switchHostMode("local");
			const deploy4 = useBotHostStore.getState().deployRemoteHost({ host: "10.0.1.4", username: "root" });
			useBotHostStore.setState({ remoteDeployLogs: ["Deploy 4 running"] });
			expect(useBotHostStore.getState().remoteDeploying).toBe(true);

			// Now slow cancel #3 resolves — it MUST NOT wipe deploy #4's state!
			slowCancelGate.resolve();
			await cancelPromise;

			expect(useBotHostStore.getState().remoteDeploying).toBe(true);
			expect(useBotHostStore.getState().remoteDeployProgress).not.toBeNull();
			expect(useBotHostStore.getState().remoteDeployLogs).toEqual(["Deploy 4 running"]);

			// Clean up deploy #3 and #4.
			sshGate3.resolve({
				hostUrl: "https://stale-3.example.com",
				pairingCode: "STALE3",
				exposureMode: "cloudflare-tunnel",
			});
			await expect(deploy3).rejects.toThrow(/cancelled/i);

			await useBotHostStore.getState().cancelRemoteDeploy();
			sshGate4.resolve({
				hostUrl: "https://stale-4.example.com",
				pairingCode: "STALE4",
				exposureMode: "cloudflare-tunnel",
			});
			await expect(deploy4).rejects.toThrow(/cancelled/i);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
			globalThis.WebSocket = origWebSocket;
		}
	});

	it("hydrates hostAppVersion & hostGitCommit on sync() and upgrades online non-active saved hosts in-place without disconnecting active host", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		vi.useFakeTimers();
		const updateSavedHost = vi.fn(async (id: string, patch: Record<string, unknown>) => {
			return useBotHostStore.getState().savedRemoteHosts.map(h => (h.id === id ? { ...h, ...patch } : h));
		});
		const selectSavedHost = vi.fn(async (id: string, opts?: { commit?: boolean }) => {
			if (id === "h-secondary" && opts?.commit === false) {
				return {
					baseUrl: "http://100.109.33.119:18780",
					token: "tok-secondary",
					host: {
						id: "h-secondary",
						name: "100.109.33.119",
						baseUrl: "http://100.109.33.119:18780",
						lastConnectedAt: 1,
					},
				};
			}
			return null;
		});
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					updateSavedHost,
					selectSavedHost,
				},
			},
		};

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connectionState: "connected",
				connected: true,
				connection: { baseUrl: "http://100.90.162.47:18780", token: "tok-primary" },
				savedRemoteHosts: [
					{
						id: "h-primary",
						name: "100.90.162.47",
						baseUrl: "http://100.90.162.47:18780",
						backend: "native",
						hostVersion: "2",
						appVersion: "1.10.0",
						lastConnectedAt: 2,
					},
					{
						id: "h-secondary",
						name: "100.109.33.119",
						baseUrl: "http://100.109.33.119:18780",
						backend: "native",
						hostVersion: "2",
						lastConnectedAt: 1,
					},
				],
			});

			// 1. sync() hydrates hostAppVersion & hostGitCommit and persists them to the matched saved host.
			globalThis.fetch = vi.fn(async () => {
				return new Response(
					JSON.stringify({
						bots: [],
						routines: [],
						runs: [],
						approvals: [],
						audit: [],
						hostVersion: "2",
						appVersion: "1.10.1",
						gitCommit: "2b22cd3",
						hostBackend: "native",
						capabilities: ["smart-auto", "host-upgrade"],
					}),
					{ status: 200 },
				);
			}) as unknown as typeof fetch;

			await useBotHostStore.getState().sync();
			expect(useBotHostStore.getState().hostAppVersion).toBe("1.10.1");
			expect(useBotHostStore.getState().hostGitCommit).toBe("2b22cd3");
			expect(updateSavedHost).toHaveBeenCalledWith("h-primary", {
				appVersion: "1.10.1",
				gitCommit: "2b22cd3",
			});

			// 2. Upgrading the online NON-ACTIVE saved host (h-secondary) uses in-place POST /api/host/upgrade
			//    via selectSavedHost({ commit: false }) without disconnecting h-primary!
			let secondaryHealthCalls = 0;
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "http://100.109.33.119:18780/health") {
					secondaryHealthCalls += 1;
					if (secondaryHealthCalls === 1) {
						return new Response(
							JSON.stringify({
								ok: true,
								bootId: "sec-boot-1",
								hostBackend: "native",
								hostVersion: "2",
								capabilities: ["smart-auto", "host-upgrade"],
							}),
							{ status: 200 },
						);
					}
					return new Response(
						JSON.stringify({
							ok: true,
							bootId: "sec-boot-2",
							hostBackend: "native",
							hostVersion: "2",
							appVersion: "1.10.1",
							gitCommit: "2b22cd3",
							capabilities: ["smart-auto", "host-upgrade"],
						}),
						{ status: 200 },
					);
				}
				if (url === "http://100.109.33.119:18780/api/host/upgrade") {
					expect(init?.headers).toEqual({ authorization: "Bearer tok-secondary" });
					return new Response(JSON.stringify({ ok: true, status: "restarting", message: "Restarting" }), {
						status: 200,
					});
				}
				throw new Error(`unexpected fetch ${url}`);
			}) as unknown as typeof fetch;

			const upgradePromise = useBotHostStore.getState().upgradeRemoteHost("h-secondary");
			await vi.advanceTimersByTimeAsync(5_000);
			const res = await upgradePromise;

			expect(res.ok).toBe(true);
			expect(res.status).toBe("upgraded");
			expect(selectSavedHost).toHaveBeenCalledWith("h-secondary", { commit: false });
			// Primary active connection MUST remain untouched!
			expect(useBotHostStore.getState().connection?.baseUrl).toBe("http://100.90.162.47:18780");
			expect(useBotHostStore.getState().connectionState).toBe("connected");
			expect(updateSavedHost).toHaveBeenCalledWith(
				"h-secondary",
				expect.objectContaining({
					backend: "native",
					hostVersion: "2",
					appVersion: "1.10.1",
					gitCommit: "2b22cd3",
				}),
			);
		} finally {
			vi.useRealTimers();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("supports loadRemoteModels(refresh), hash-deduped syncModelCatalogToRemote, and models.updated WS invalidation", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origWebSocket = globalThis.WebSocket;
		const storage = new Map<string, string>();
		const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
		(globalThis as Record<string, unknown>).localStorage = {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
			removeItem: (k: string) => storage.delete(k),
		};

		let currentHash = "hash-v1";
		const exportModelAuthSeed = vi.fn(async () => ({
			base64: "H4sIAAAAAAAAA0tJTQEAo0F5jAQAAAA=",
			hash: currentHash,
			warnings: [],
			skippedSealedProviders: [],
		}));
		const refreshLocalModels = vi.fn(async () => ({ refreshed: 1, deferred: 0 }));

		const wsHandlers: Record<string, Array<(ev: unknown) => void>> = {};
		class FakeWebSocket {
			addEventListener(type: string, fn: (ev: unknown) => void) {
				wsHandlers[type] = wsHandlers[type] ?? [];
				wsHandlers[type]!.push(fn);
			}
			close() {}
		}
		(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					exportModelAuthSeed,
					refreshLocalModels,
				},
			},
		};

		try {
			const fetchedUrls: string[] = [];
			const syncPayloads: Array<Record<string, unknown>> = [];
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				fetchedUrls.push(url);
				if (url.endsWith("/api/agent-seed/sync")) {
					syncPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
					return new Response(
						JSON.stringify({
							ok: true,
							applied: true,
							modelsCount: 1,
							models: [{ id: "gpt-5.4", provider: "my-proxy", name: "GPT-5.4" }],
							warnings: [],
						}),
						{ status: 200 },
					);
				}
				if (url.includes("/api/models")) {
					return new Response(
						JSON.stringify({
							models: [{ id: "refreshed-model", provider: "my-proxy", name: "Refreshed" }],
						}),
						{ status: 200 },
					);
				}
				if (url.endsWith("/api/events")) {
					return new Response(JSON.stringify({ ticket: "ws-t1" }), { status: 200 });
				}
				return new Response(
					JSON.stringify({
						bots: [],
						routines: [],
						runs: [],
						approvals: [],
						audit: [],
						capabilities: ["model-catalog-sync"],
					}),
					{ status: 200 },
				);
			}) as unknown as typeof fetch;

			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "http://100.90.162.47:18780", token: "tok" },
				hostCapabilities: ["smart-auto", "model-catalog-sync"],
			});

			// 1. loadRemoteModels with refresh: true passes ?botId=...&refresh=1.
			const refreshed = await useBotHostStore.getState().loadRemoteModels("b1", { refresh: true });
			expect(fetchedUrls).toContain("http://100.90.162.47:18780/api/models?botId=b1&refresh=1");
			expect(refreshed.map(m => m.id)).toEqual(["refreshed-model"]);

			// 2. First syncModelCatalogToRemote posts to /api/agent-seed/sync and updates remoteModels.
			const sync1 = await useBotHostStore.getState().syncModelCatalogToRemote({ silent: true });
			expect(sync1?.ok).toBe(true);
			expect(syncPayloads).toHaveLength(1);
			expect(useBotHostStore.getState().remoteModels.map(m => m.id)).toEqual(["gpt-5.4"]);

			// 3. Second silent call with unchanged hash is a 0-request no-op!
			const sync2 = await useBotHostStore.getState().syncModelCatalogToRemote({ silent: true });
			expect(sync2).toBeNull();
			expect(syncPayloads).toHaveLength(1);

			// 4. notifyLocalModelsChanged after hash change refreshes local bots AND syncs remote with removedProviders!
			currentHash = "hash-v2";
			await useBotHostStore.getState().notifyLocalModelsChanged({
				reason: "provider-deleted",
				removedProviders: ["old-proxy"],
			});
			expect(refreshLocalModels).toHaveBeenCalledTimes(1);
			expect(syncPayloads).toHaveLength(2);
			expect(syncPayloads[1]?.removedProviders).toEqual(["old-proxy"]);

			// 5. Self-triggered models.updated (reason: "seed-sync") right after syncModelCatalogToRemote is skipped
			//    to avoid double-refresh storms, whereas non-self updates still trigger /api/models?refresh=1.
			await useBotHostStore.getState().reconnectNow();
			for (const h of wsHandlers.open ?? []) h({});
			fetchedUrls.length = 0;
			for (const h of wsHandlers.message ?? []) {
				h({ data: JSON.stringify({ type: "models.updated", at: Date.now(), reason: "seed-sync", seq: 99 }) });
			}
			await Promise.resolve();
			await Promise.resolve();
			expect(fetchedUrls.some(u => u.includes("/api/models?refresh=1"))).toBe(false);

			for (const h of wsHandlers.message ?? []) {
				h({ data: JSON.stringify({ type: "models.updated", at: Date.now(), reason: "manual", seq: 100 }) });
			}
			await vi.waitFor(() => {
				expect(fetchedUrls.some(u => u.includes("/api/models?refresh=1"))).toBe(true);
			});
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
			(globalThis as Record<string, unknown>).localStorage = origLocalStorage;
			globalThis.WebSocket = origWebSocket;
		}
	});

	it("tracks manifest diffs & pending removals across offline/multi-host deletions, respects skipLocalRefresh, dedupes in-flight sync, and handles modelsDeferred", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origWebSocket = globalThis.WebSocket;
		const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
		const storage = new Map<string, string>();
		(globalThis as Record<string, unknown>).localStorage = {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
			removeItem: (k: string) => storage.delete(k),
		};

		let seedSnapshot: {
			base64: string | null;
			hash: string;
			warnings: string[];
			skippedSealedProviders: string[];
			customProviders: string[];
			credentialProviders: string[];
			authJsonProviders: string[];
		} = {
			base64: "H4sIAAAAAAAAA0tJTQEAo0F5jAQAAAA=",
			hash: "manifest-h1",
			warnings: [],
			skippedSealedProviders: [],
			customProviders: ["proxy-a", "proxy-b"],
			credentialProviders: ["anthropic", "openai"],
			authJsonProviders: ["google"],
		};
		const exportModelAuthSeed = vi.fn(async () => seedSnapshot);
		const refreshLocalModels = vi.fn(async () => ({ refreshed: 1, deferred: 0 }));

		const wsHandlers: Record<string, Array<(ev: unknown) => void>> = {};
		class FakeWebSocket {
			addEventListener(type: string, fn: (ev: unknown) => void) {
				wsHandlers[type] = wsHandlers[type] ?? [];
				wsHandlers[type]!.push(fn);
			}
			close() {}
		}
		(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					exportModelAuthSeed,
					refreshLocalModels,
				},
			},
		};

		const syncPayloads: Array<Record<string, unknown>> = [];
		const fetchedUrls: string[] = [];
		let returnDeferred = false;
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			fetchedUrls.push(url);
			if (url.endsWith("/api/agent-seed/sync")) {
				syncPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return new Response(
					JSON.stringify(
						returnDeferred
							? {
									ok: true,
									applied: true,
									modelsCount: 0,
									modelsDeferred: true,
									warnings: [],
								}
							: {
									ok: true,
									applied: true,
									modelsCount: 2,
									models: [{ id: "m1", provider: "proxy-b" }],
									warnings: [],
								},
					),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/events")) {
				return new Response(JSON.stringify({ ticket: "t-def" }), { status: 200 });
			}
			return new Response(
				JSON.stringify({
					bots: [],
					routines: [],
					runs: [],
					approvals: [],
					audit: [],
					capabilities: ["model-catalog-sync"],
				}),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;

		try {
			const hostUrl = "http://100.88.1.2:18780";
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: hostUrl, token: "tok" },
				hostCapabilities: ["smart-auto", "model-catalog-sync"],
				savedRemoteHosts: [
					{ id: "h-a", name: "Host A", baseUrl: hostUrl, lastConnectedAt: 2 },
					{ id: "h-b", name: "Host B", baseUrl: "http://100.88.1.3:18780", lastConnectedAt: 1 },
				],
			});

			// 1. Initial sync writes per-host manifest.
			await useBotHostStore.getState().syncModelCatalogToRemote({ silent: true });
			expect(syncPayloads).toHaveLength(1);
			expect(storage.get(`omp.botHost.modelSyncManifest.v1:${hostUrl}`)).toContain("proxy-a");

			// 2. While offline in local mode, delete proxy-a and logout anthropic with skipLocalRefresh: true.
			useBotHostStore.setState({
				hostMode: "local",
				connection: null,
				connected: true,
				connectionState: "connected",
			});
			await useBotHostStore.getState().notifyLocalModelsChanged({
				reason: "credentials",
				removedProviders: ["proxy-a"],
				removedCredentialProviders: ["anthropic"],
				skipLocalRefresh: true,
			});
			expect(refreshLocalModels).not.toHaveBeenCalled();
			expect(storage.get(`omp.botHost.pendingModelRemovals.v1:${hostUrl}`)).toContain("anthropic");
			expect(storage.get("omp.botHost.pendingModelRemovals.v1:http://100.88.1.3:18780")).toContain("proxy-a");

			// 3. Reconnect to Host A after auth.json google was also removed offline and base64 is null.
			seedSnapshot = {
				base64: null,
				hash: "manifest-h2",
				warnings: [],
				skippedSealedProviders: [],
				customProviders: ["proxy-b"],
				credentialProviders: ["openai"],
				authJsonProviders: [],
			};
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: hostUrl, token: "tok" },
				hostCapabilities: ["smart-auto", "model-catalog-sync"],
			});

			// Cross-window in-flight dedupe skips duplicate POST when same hash is already in flight.
			storage.set(
				`omp.botHost.modelSyncInFlight.v1:${hostUrl}`,
				JSON.stringify({ hash: "manifest-h2", at: Date.now() }),
			);
			const skipped = await useBotHostStore.getState().syncModelCatalogToRemote({ silent: true });
			expect(skipped).toBeNull();
			expect(syncPayloads).toHaveLength(1);
			storage.delete(`omp.botHost.modelSyncInFlight.v1:${hostUrl}`);

			// Now sync proceeds even with base64: null and sends all explicit + pending + manifest-diff removals.
			returnDeferred = true;
			fetchedUrls.length = 0;
			const deferredRes = await useBotHostStore.getState().syncModelCatalogToRemote({ silent: true });
			expect(deferredRes?.modelsDeferred).toBe(true);
			expect(syncPayloads).toHaveLength(2);
			expect(syncPayloads[1]?.agentSeedTarGzBase64).toBeNull();
			expect(syncPayloads[1]?.removedProviders).toEqual(["proxy-a"]);
			expect(syncPayloads[1]?.removedCredentialProviders).toEqual(["anthropic"]);
			expect(syncPayloads[1]?.removedAuthJsonProviders).toEqual(["google"]);
			expect(storage.get(`omp.botHost.pendingModelRemovals.v1:${hostUrl}`)).toBeUndefined();
			expect(storage.get(`omp.botHost.modelSyncInFlight.v1:${hostUrl}`)).toBeUndefined();

			// modelsDeferred: true keeps remoteModelsLoaded=false and does NOT hammer /api/models?refresh=1.
			expect(useBotHostStore.getState().remoteModelsLoaded).toBe(false);
			expect(fetchedUrls.some(u => u.includes("/api/models"))).toBe(false);

			// Self-echoed models.updated (seed-sync) right after deferred sync also does NOT cold-boot /api/models.
			await useBotHostStore.getState().reconnectNow();
			for (const h of wsHandlers.open ?? []) h({});
			fetchedUrls.length = 0;
			for (const h of wsHandlers.message ?? []) {
				h({ data: JSON.stringify({ type: "models.updated", at: Date.now(), reason: "seed-sync", seq: 201 }) });
			}
			await Promise.resolve();
			await Promise.resolve();
			expect(fetchedUrls.some(u => u.includes("/api/models?refresh=1"))).toBe(false);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
			(globalThis as Record<string, unknown>).localStorage = origLocalStorage;
			globalThis.WebSocket = origWebSocket;
		}
	});

	it("aborts upgrade polling immediately on upgradeStatus failed (with or without SSH fallback) and keeps active host untouched when SSH-upgrading a non-active host", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		vi.useFakeTimers();
		try {
			// Case 1: No SSH creds + upgradeStatus.status === "failed" -> fails immediately without waiting 180s.
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "http://100.77.0.1:18780", token: "tok-1" },
				hostCapabilities: ["smart-auto", "host-upgrade"],
				savedRemoteHosts: [
					{ id: "h-no-ssh", name: "No SSH", baseUrl: "http://100.77.0.1:18780", lastConnectedAt: 2 },
				],
			});
			let healthPolls = 0;
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.endsWith("/health")) {
					healthPolls += 1;
					return new Response(
						JSON.stringify({
							ok: true,
							bootId: "boot-same",
							...(healthPolls >= 2
								? { upgradeStatus: { status: "failed", error: "git pull failed: network error" } }
								: { upgradeStatus: { status: "idle" } }),
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ ok: true, status: "restarting", message: "Restarting" }), {
					status: 200,
				});
			}) as unknown as typeof fetch;

			const failPromise = useBotHostStore.getState().upgradeRemoteHost("h-no-ssh");
			await vi.advanceTimersByTimeAsync(3_000);
			const failRes = await failPromise;
			expect(failRes).toEqual({
				ok: false,
				status: "failed",
				message: "git pull failed: network error",
			});
			expect(healthPolls).toBe(2);

			// Case 2: With saved SSH creds + upgradeStatus.status === "failed" -> immediately falls back to SSH.
			const deploySpy = vi.fn(async () => ({
				hostUrl: "http://100.77.0.2:18780",
				pairingCode: "AA11BB",
				exposureMode: "direct" as const,
				backend: "native" as const,
			}));
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "http://100.77.0.2:18780", token: "tok-2" },
				hostCapabilities: ["smart-auto", "host-upgrade"],
				savedRemoteHosts: [
					{
						id: "h-with-ssh",
						name: "With SSH",
						baseUrl: "http://100.77.0.2:18780",
						sshHost: "100.77.0.2",
						sshUser: "zach",
						lastConnectedAt: 2,
					},
				],
				deployRemoteHost: deploySpy,
			});
			healthPolls = 0;
			const fallbackPromise = useBotHostStore.getState().upgradeRemoteHost("h-with-ssh");
			await vi.advanceTimersByTimeAsync(3_000);
			const fallbackRes = await fallbackPromise;
			expect(fallbackRes.ok).toBe(true);
			expect(deploySpy).toHaveBeenCalledWith(
				expect.objectContaining({ host: "100.77.0.2", username: "zach" }),
				expect.objectContaining({ replaceSavedHostId: "h-with-ssh", connectAfterDeploy: true }),
			);

			// Case 3: Non-active saved host SSH upgrade passes connectAfterDeploy: false and deployRemoteHost
			//         does NOT call connect() or hijack the active local/primary host!
			const connectSpy = vi.fn(async () => {});
			const updateSavedHost = vi.fn(async (id: string, patch: Record<string, unknown>) =>
				useBotHostStore.getState().savedRemoteHosts.map(h => (h.id === id ? { ...h, ...patch } : h)),
			);
			const deployRemote = vi.fn(async () => ({
				hostUrl: "http://100.77.0.9:18780",
				pairingCode: "ZZ99YY",
				exposureMode: "direct" as const,
				backend: "native" as const,
			}));
			(globalThis as Record<string, unknown>).window = {
				omp: {
					botHost: {
						updateSavedHost,
						selectSavedHost: vi.fn(async () => null),
					},
					bots: {
						deployRemote,
					},
				},
			};
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url === "http://100.77.0.9:18780/health") {
					return new Response(
						JSON.stringify({
							ok: true,
							hostBackend: "native",
							hostVersion: "2",
							appVersion: "1.11.0",
							gitCommit: "abc1234",
						}),
						{ status: 200 },
					);
				}
				throw new Error(`unexpected fetch ${url}`);
			}) as unknown as typeof fetch;

			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				connection: null,
				savedRemoteHosts: [
					{
						id: "h-secondary-ssh",
						name: "Secondary Box",
						baseUrl: "http://100.77.0.9:18780",
						sshHost: "100.77.0.9",
						sshUser: "zach",
						sshPort: 22,
						backend: "native",
						hostVersion: "2",
						appVersion: "1.10.0",
						lastConnectedAt: 1,
					},
				],
				deployRemoteHost: initialState.deployRemoteHost,
				connect: connectSpy,
			});

			const nonActiveRes = await useBotHostStore.getState().upgradeRemoteHost("h-secondary-ssh");
			expect(nonActiveRes.ok).toBe(true);
			expect(deployRemote).toHaveBeenCalledTimes(1);
			expect(connectSpy).not.toHaveBeenCalled();
			expect(useBotHostStore.getState().hostMode).toBe("local");
			expect(useBotHostStore.getState().connection).toBeNull();
			expect(updateSavedHost).toHaveBeenCalledWith(
				"h-secondary-ssh",
				expect.objectContaining({
					backend: "native",
					hostVersion: "2",
					appVersion: "1.11.0",
					gitCommit: "abc1234",
				}),
			);
		} finally {
			vi.useRealTimers();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("keeps group unread counts identical between live group.message.created and post-refresh loadGroupMessages (P1-21)", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origUiState = useUiStore.getState();
		const listeners = new Set<(event: unknown) => void>();
		const emitLocalEvent = (event: unknown) => {
			for (const listener of listeners) listener(event);
		};
		const markRead = vi.fn(async () => {});

		const activeGroup: BotGroup = {
			id: "grp-parity",
			name: "Parity Room",
			notice: "",
			memberIds: ["b-chief", "b-ops"],
			adminBotId: "b-chief",
			mode: "everyone",
			workDir: null,
			createdAt: 100,
			updatedAt: 100,
		};
		const archivedGroup: BotGroup = {
			...activeGroup,
			id: "grp-archived",
			name: "Archived Room",
			archived: true,
		};

		const makeMsg = (overrides: Partial<BotGroupMessage>): BotGroupMessage => ({
			id: "gm-default",
			groupId: activeGroup.id,
			runId: "run-1",
			senderKind: "bot",
			senderBotId: "b-ops",
			content: "Update ready",
			mentions: [],
			intent: "visible",
			createdAt: 1_500,
			...overrides,
		});

		const serverMessages: BotGroupMessage[] = [
			makeMsg({ id: "gm-old-read", content: "Already read reply", createdAt: 900 }),
			makeMsg({
				id: "gm-user",
				senderKind: "user",
				senderBotId: null,
				runId: null,
				content: "Status?",
				createdAt: 1_100,
			}),
			makeMsg({
				id: "gm-system",
				senderKind: "system",
				senderBotId: null,
				runId: null,
				content: "Member joined",
				createdAt: 1_200,
			}),
			makeMsg({ id: "gm-stub", content: "...", createdAt: 1_300 }),
			makeMsg({ id: "gm-bot-1", content: "First real reply", createdAt: 1_400 }),
			makeMsg({ id: "gm-bot-2", content: "Second real reply", createdAt: 1_500 }),
		];

		// 1. Pure helper unit checks.
		expect(shouldCountGroupMessageUnread(serverMessages[0]!, 1_000)).toBe(false);
		expect(shouldCountGroupMessageUnread(serverMessages[1]!, 1_000)).toBe(false);
		expect(shouldCountGroupMessageUnread(serverMessages[2]!, 1_000)).toBe(false);
		expect(shouldCountGroupMessageUnread(serverMessages[3]!, 1_000)).toBe(false);
		expect(shouldCountGroupMessageUnread(serverMessages[4]!, 1_000)).toBe(true);
		expect(countGroupUnreadMessages(serverMessages, 1_000)).toBe(2);

		let remoteMessagesResponse = serverMessages;
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [
							{
								id: "b-chief",
								name: "Chief",
								avatar: "CH",
								instructions: "",
								model: "",
								engine: "omp",
								status: "ready",
								isMain: true,
								createdAt: 1,
								updatedAt: 1,
							},
							{
								id: "b-ops",
								name: "Ops",
								avatar: "OP",
								instructions: "",
								model: "",
								engine: "omp",
								status: "ready",
								createdAt: 1,
								updatedAt: 1,
							},
						],
						groups: [activeGroup, archivedGroup],
						routines: [],
						routineProposals: [],
						runs: [],
						approvals: [],
						audit: [],
						targetSummaries: {
							"group:grp-parity": {
								lastMessageAt: 900,
								lastPreview: "Already read reply",
								unreadCount: 0,
								lastReadAt: 1_000,
							},
							"group:grp-archived": {
								lastMessageAt: 900,
								lastPreview: "Old",
								unreadCount: 0,
								lastReadAt: 1_000,
							},
						},
					})),
					loadMessages: vi.fn(async () => []),
					loadGroupMessages: vi.fn(async (gid: string) => (gid === activeGroup.id ? remoteMessagesResponse : [])),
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

		try {
			useUiStore.setState({ botsOpen: false, notifications: false });
			await useBotHostStore.getState().switchHostMode("local");

			// 2. Emit all live messages while Bots overlay is closed (even if group is activeTarget).
			useBotHostStore.setState({ activeTarget: { kind: "group", id: activeGroup.id } });
			for (const msg of serverMessages) {
				emitLocalEvent({ type: "group.message.created", message: msg });
			}
			// Also emit into archived group: must remain unread 0.
			emitLocalEvent({
				type: "group.message.created",
				message: makeMsg({ id: "gm-arch-1", groupId: archivedGroup.id, content: "Ignored", createdAt: 2_000 }),
			});

			const liveUnread = useBotHostStore.getState().unreadCounts["group:grp-parity"];
			expect(liveUnread).toBe(2);
			expect(useBotHostStore.getState().targetSummaries["group:grp-parity"]?.unreadCount).toBe(2);
			expect(useBotHostStore.getState().unreadCounts["group:grp-archived"]).toBeUndefined();

			// 3. Refresh via loadGroupMessages while still not actively viewed -> exact 100% parity (still 2).
			await useBotHostStore.getState().loadGroupMessages(activeGroup.id);
			expect(useBotHostStore.getState().unreadCounts["group:grp-parity"]).toBe(liveUnread);
			expect(useBotHostStore.getState().targetSummaries["group:grp-parity"]?.unreadCount).toBe(liveUnread);

			// 4. Async roundtable: 2 mid-session inputs + concluded session + synthesis => live unread +1 (total 3),
			//    and post-refresh loadGroupMessages ALSO computes 3 (not 5!).
			const session: BotGroupSession = {
				id: "sess-parity-1",
				groupId: activeGroup.id,
				groupName: activeGroup.name,
				topic: "Failover plan",
				status: "running",
				currentRound: 1,
				maxRounds: 2,
				participantIds: ["b-chief", "b-ops"],
				activeSpeakerIds: ["b-ops"],
				passedByRound: {},
				humanIntervened: false,
				syncWithOrigin: false,
				initiatedByBotId: "b-chief",
				originRunId: null,
				conclusionSummary: null,
				startedAt: 1_600,
				endedAt: null,
			};
			emitLocalEvent({ type: "group.session.updated", session });
			const r1Msg = makeMsg({
				id: "gm-rt-1",
				content: "Round 1 input",
				sessionId: session.id,
				round: 1,
				stance: "input",
				createdAt: 1_650,
			});
			const r2Msg = makeMsg({
				id: "gm-rt-2",
				content: "Round 2 critique",
				sessionId: session.id,
				round: 2,
				stance: "critique",
				createdAt: 1_700,
			});
			emitLocalEvent({ type: "group.message.created", message: r1Msg });
			emitLocalEvent({ type: "group.message.created", message: r2Msg });
			expect(useBotHostStore.getState().unreadCounts["group:grp-parity"]).toBe(2);

			emitLocalEvent({
				type: "group.session.updated",
				session: { ...session, status: "concluded", activeSpeakerIds: [], endedAt: 1_800 },
			});
			const synthMsg = makeMsg({
				id: "gm-rt-synth",
				senderBotId: "b-chief",
				content: "Final consensus",
				sessionId: session.id,
				round: 2,
				stance: "synthesis",
				createdAt: 1_850,
			});
			emitLocalEvent({ type: "group.message.created", message: synthMsg });
			expect(useBotHostStore.getState().unreadCounts["group:grp-parity"]).toBe(3);

			remoteMessagesResponse = [...serverMessages, r1Msg, r2Msg, synthMsg];
			await useBotHostStore.getState().loadGroupMessages(activeGroup.id);
			expect(useBotHostStore.getState().unreadCounts["group:grp-parity"]).toBe(3);
			expect(useBotHostStore.getState().targetSummaries["group:grp-parity"]?.unreadCount).toBe(3);

			// 5. Actively viewing the group clears unread, advances lastReadAt, and persists markRead
			//    symmetrically on both live messages and loadGroupMessages with remote-clock-ahead timestamps.
			useUiStore.setState({ botsOpen: true });
			markRead.mockClear();
			useBotHostStore.getState().clearActiveUnread();
			expect(useBotHostStore.getState().unreadCounts["group:grp-parity"]).toBeUndefined();
			expect(markRead).toHaveBeenCalledWith("group:grp-parity", expect.any(Number));

			const futureTs = Date.now() + 60_000;
			markRead.mockClear();
			emitLocalEvent({
				type: "group.message.created",
				message: makeMsg({ id: "gm-live-view", content: "Live while viewing", createdAt: futureTs }),
			});
			expect(useBotHostStore.getState().unreadCounts["group:grp-parity"]).toBeUndefined();
			expect(useBotHostStore.getState().targetSummaries["group:grp-parity"]?.lastReadAt).toBe(futureTs);
			expect(markRead).toHaveBeenCalledWith("group:grp-parity", futureTs);

			const furtherFutureTs = futureTs + 5_000;
			markRead.mockClear();
			remoteMessagesResponse = [
				...remoteMessagesResponse,
				makeMsg({ id: "gm-live-view", content: "Live while viewing", createdAt: futureTs }),
				makeMsg({ id: "gm-loaded-ahead", content: "Clock-ahead reply", createdAt: furtherFutureTs }),
			];
			await useBotHostStore.getState().loadGroupMessages(activeGroup.id);
			expect(useBotHostStore.getState().unreadCounts["group:grp-parity"]).toBeUndefined();
			expect(useBotHostStore.getState().targetSummaries["group:grp-parity"]?.lastReadAt).toBe(furtherFutureTs);
			expect(markRead).toHaveBeenCalledWith("group:grp-parity", furtherFutureTs);
		} finally {
			useBotHostStore.getState().disconnect();
			useUiStore.setState(origUiState, true);
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("disconnects matching companion bridge when deleting a saved remote host or disconnecting (P1-21)", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const connectCompanionBridge = vi.fn(async () => ({
			connected: false,
			remoteUrl: null,
			nodeId: "mac-local",
			lastSyncAt: null,
			error: null,
		}));
		const getCompanionStatus = vi.fn(async () => ({
			connected: false,
			remoteUrl: "wss://reconnecting.example.com/api/companion-bridge",
			nodeId: "mac-local",
			lastSyncAt: null,
			error: "Unable to connect.",
		}));
		const removeSavedHost = vi.fn(async (id: string) =>
			useBotHostStore.getState().savedRemoteHosts.filter(h => h.id !== id),
		);

		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					removeSavedHost,
					clearConnection: vi.fn(async () => {}),
				},
				bots: {
					connectCompanionBridge,
					getCompanionStatus,
				},
			},
		};

		try {
			// Case 1: Deleting a non-matching host does NOT disconnect companion bridge.
			useBotHostStore.setState({
				hostMode: "local",
				savedRemoteHosts: [
					{ id: "h-other", name: "Other Box", baseUrl: "https://other.example.com", lastConnectedAt: 1 },
					{ id: "h-linked", name: "Linked Box", baseUrl: "https://linked.example.com", lastConnectedAt: 2 },
					{
						id: "h-reconnecting",
						name: "Reconnecting Box",
						baseUrl: "https://reconnecting.example.com",
						lastConnectedAt: 3,
					},
				],
				companionLocalStatus: {
					connected: true,
					remoteUrl: "https://linked.example.com",
					nodeId: "mac-local",
					lastSyncAt: null,
					error: null,
				},
			});

			await useBotHostStore.getState().removeSavedRemoteHost("h-other");
			expect(connectCompanionBridge).not.toHaveBeenCalled();

			// Case 2: Deleting a host matching companionLocalStatus.remoteUrl disconnects bridge & clears remoteUrl.
			await useBotHostStore.getState().removeSavedRemoteHost("h-linked");
			expect(connectCompanionBridge).toHaveBeenCalledTimes(1);
			expect(connectCompanionBridge).toHaveBeenCalledWith(
				expect.objectContaining({ disconnect: true, enabled: false, remoteUrl: null }),
			);
			expect(useBotHostStore.getState().companionLocalStatus?.remoteUrl).toBeNull();

			// Case 3: Even when companionLocalStatus is null in renderer memory, removeSavedRemoteHost probes
			//         getCompanionStatus() and disconnects matching wss://.../api/companion-bridge URLs!
			connectCompanionBridge.mockClear();
			useBotHostStore.setState({ companionLocalStatus: null });
			await useBotHostStore.getState().removeSavedRemoteHost("h-reconnecting");
			expect(getCompanionStatus).toHaveBeenCalledTimes(1);
			expect(connectCompanionBridge).toHaveBeenCalledTimes(1);
			expect(connectCompanionBridge).toHaveBeenCalledWith(expect.objectContaining({ disconnect: true }));

			// Case 4: disconnect() on active remote connection matching companionLocalStatus also disconnects bridge.
			connectCompanionBridge.mockClear();
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://active.example.com", token: "tok" },
				companionLocalStatus: {
					connected: true,
					remoteUrl: "https://active.example.com",
					nodeId: "mac-local",
					lastSyncAt: null,
					error: null,
				},
			});
			useBotHostStore.getState().disconnect();
			await vi.waitFor(() => {
				expect(connectCompanionBridge).toHaveBeenCalledWith(expect.objectContaining({ disconnect: true }));
			});
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("never wipes remote credentials for skippedSealedProviders or transient undefined export arrays, and carries them forward in manifest (P0-1)", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
		const storage = new Map<string, string>();
		(globalThis as Record<string, unknown>).localStorage = {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
			removeItem: (k: string) => storage.delete(k),
		};

		let seedSnapshot: {
			base64: string | null;
			hash: string;
			warnings: string[];
			skippedSealedProviders: string[];
			customProviders?: string[];
			credentialProviders?: string[];
			authJsonProviders?: string[];
		} = {
			base64: "H4sIAAAAAAAAA0tJTQEAo0F5jAQAAAA=",
			hash: "p0-h1",
			warnings: [],
			skippedSealedProviders: [],
			customProviders: ["proxy-a", "proxy-b"],
			credentialProviders: ["anthropic", "openai"],
			authJsonProviders: ["google"],
		};
		const exportModelAuthSeed = vi.fn(async () => seedSnapshot);
		const syncPayloads: Array<Record<string, unknown>> = [];

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					exportModelAuthSeed,
				},
			},
		};
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/agent-seed/sync")) {
				syncPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return new Response(
					JSON.stringify({
						ok: true,
						applied: true,
						modelsCount: 2,
						models: [{ id: "m1", provider: "openai" }],
						warnings: [],
					}),
					{ status: 200 },
				);
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as unknown as typeof fetch;

		try {
			const hostUrl = "http://100.88.5.1:18780";
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: hostUrl, token: "tok" },
				hostCapabilities: ["smart-auto", "model-catalog-sync"],
			});

			// Pass 1: healthy sync establishes baseline manifest.
			await useBotHostStore.getState().syncModelCatalogToRemote({ silent: true });
			expect(syncPayloads).toHaveLength(1);

			// Pass 2: anthropic is temporarily sealed AND customProviders/authJsonProviders are undefined (transient read failure).
			// Also seed a stale pending credential removal for anthropic to verify sealed providers are not wiped unless explicitly requested.
			storage.set(
				`omp.botHost.pendingModelRemovals.v1:${hostUrl}`,
				JSON.stringify({ providers: [], credentialProviders: ["anthropic"] }),
			);
			seedSnapshot = {
				base64: "H4sIAAAAAAAAA0tJTQEAo0F5jAQBBBB=",
				hash: "p0-h2",
				warnings: ["Skipped sealed provider: anthropic"],
				skippedSealedProviders: ["anthropic"],
				customProviders: undefined,
				credentialProviders: ["openai"],
				authJsonProviders: undefined,
			};
			const res2 = await useBotHostStore.getState().syncModelCatalogToRemote({ silent: true });
			expect(res2?.ok).toBe(true);
			expect(syncPayloads).toHaveLength(2);
			expect(syncPayloads[1]?.removedProviders).toBeUndefined();
			expect(syncPayloads[1]?.removedCredentialProviders).toBeUndefined();
			expect(syncPayloads[1]?.removedAuthJsonProviders).toBeUndefined();

			// Saved manifest MUST carry forward customProviders, authJsonProviders, AND the sealed anthropic credential!
			const savedManifest2 = JSON.parse(storage.get(`omp.botHost.modelSyncManifest.v1:${hostUrl}`) ?? "{}") as {
				customProviders: string[];
				credentialProviders: string[];
				authJsonProviders: string[];
			};
			expect(savedManifest2.customProviders).toEqual(["proxy-a", "proxy-b"]);
			expect(savedManifest2.credentialProviders).toEqual(["openai", "anthropic"]);
			expect(savedManifest2.authJsonProviders).toEqual(["google"]);

			// Pass 3: explicit options.removedCredentialProviders STILL removes a sealed provider when explicitly requested.
			seedSnapshot = {
				...seedSnapshot,
				hash: "p0-h3",
			};
			await useBotHostStore.getState().syncModelCatalogToRemote({
				removedCredentialProviders: ["anthropic"],
				silent: true,
			});
			expect(syncPayloads).toHaveLength(3);
			expect(syncPayloads[2]?.removedCredentialProviders).toEqual(["anthropic"]);
			const savedManifest3 = JSON.parse(storage.get(`omp.botHost.modelSyncManifest.v1:${hostUrl}`) ?? "{}") as {
				credentialProviders: string[];
			};
			expect(savedManifest3.credentialProviders).toEqual(["openai"]);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
			(globalThis as Record<string, unknown>).localStorage = origLocalStorage;
		}
	});

	it("coalesces concurrent syncModelCatalogToRemote edits serially and preserves mid-flight pending removals (P1-3)", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
		const storage = new Map<string, string>();
		(globalThis as Record<string, unknown>).localStorage = {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
			removeItem: (k: string) => storage.delete(k),
		};

		let exportCount = 0;
		const exportModelAuthSeed = vi.fn(async () => {
			exportCount += 1;
			return exportCount === 1
				? {
						base64: "seed-v1",
						hash: "coal-h1",
						warnings: [],
						skippedSealedProviders: [],
						customProviders: ["keep-p", "midflight-p"],
						credentialProviders: ["openai", "cred-3"],
						authJsonProviders: [],
					}
				: {
						base64: "seed-v2",
						hash: "coal-h2",
						warnings: [],
						skippedSealedProviders: [],
						customProviders: ["keep-p"],
						credentialProviders: ["openai"],
						authJsonProviders: [],
					};
		});

		const post1Gate = Promise.withResolvers<Response>();
		const post2Gate = Promise.withResolvers<Response>();
		const syncPayloads: Array<Record<string, unknown>> = [];
		let pendingAfterPost1BeforePost2: string | undefined;

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					exportModelAuthSeed,
				},
			},
		};
		const hostUrl = "http://100.88.5.2:18780";
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/agent-seed/sync")) {
				syncPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				if (syncPayloads.length === 1) return post1Gate.promise;
				pendingAfterPost1BeforePost2 = storage.get(`omp.botHost.pendingModelRemovals.v1:${hostUrl}`);
				return post2Gate.promise;
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: hostUrl, token: "tok" },
				hostCapabilities: ["smart-auto", "model-catalog-sync"],
				savedRemoteHosts: [{ id: "h-coal", name: "Coal Host", baseUrl: hostUrl, lastConnectedAt: 1 }],
			});
			storage.set(
				`omp.botHost.pendingModelRemovals.v1:${hostUrl}`,
				JSON.stringify({ providers: ["old-p1"], credentialProviders: [] }),
			);

			// Start Pass #1.
			const p1 = useBotHostStore.getState().syncModelCatalogToRemote({ silent: true });
			await vi.waitFor(() => {
				expect(syncPayloads).toHaveLength(1);
			});
			expect(useBotHostStore.getState().syncingModelCatalog).toBe(true);
			expect(syncPayloads[0]?.removedProviders).toEqual(["old-p1"]);

			// While Pass #1 is in flight, two overlapping edits arrive (one via notifyLocalModelsChanged, one direct).
			const p2 = useBotHostStore.getState().notifyLocalModelsChanged({
				removedProviders: ["midflight-p"],
				skipLocalRefresh: true,
			});
			const p3 = useBotHostStore.getState().syncModelCatalogToRemote({
				force: true,
				removedCredentialProviders: ["cred-3"],
			});

			// Must NOT fire concurrent POST #2 out of order while POST #1 is still in flight!
			await Promise.resolve();
			await Promise.resolve();
			expect(syncPayloads).toHaveLength(1);
			expect(useBotHostStore.getState().syncingModelCatalog).toBe(true);

			// Finish Pass #1 -> Pass #2 starts serially, old-p1 was subtracted, midflight-p was preserved!
			post1Gate.resolve(
				new Response(JSON.stringify({ ok: true, applied: true, modelsCount: 1, models: [], warnings: [] }), {
					status: 200,
				}),
			);
			await p1;

			await vi.waitFor(() => {
				expect(syncPayloads).toHaveLength(2);
			});
			expect(useBotHostStore.getState().syncingModelCatalog).toBe(true);
			expect(pendingAfterPost1BeforePost2).toBeDefined();
			expect(JSON.parse(pendingAfterPost1BeforePost2!)).toEqual({
				providers: ["midflight-p"],
				credentialProviders: [],
			});
			expect(syncPayloads[1]?.agentSeedTarGzBase64).toBe("seed-v2");
			expect(syncPayloads[1]?.removedProviders).toEqual(["midflight-p"]);
			expect(syncPayloads[1]?.removedCredentialProviders).toEqual(["cred-3"]);

			// Finish Pass #2 -> both coalesced callers resolve, syncingModelCatalog resets to false, pending cleared!
			post2Gate.resolve(
				new Response(
					JSON.stringify({
						ok: true,
						applied: true,
						modelsCount: 3,
						models: [{ id: "m3", provider: "keep-p" }],
						warnings: [],
					}),
					{ status: 200 },
				),
			);
			const [, res3] = await Promise.all([p2, p3]);
			expect(res3?.modelsCount).toBe(3);
			expect(useBotHostStore.getState().syncingModelCatalog).toBe(false);
			expect(storage.get(`omp.botHost.pendingModelRemovals.v1:${hostUrl}`)).toBeUndefined();
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
			(globalThis as Record<string, unknown>).localStorage = origLocalStorage;
		}
	});

	it("persists rotated baseUrl and re-pairs needsRepair hosts during non-active SSH upgrade without switching active host (P1-5)", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const setCredential = vi.fn(async () => {});
		const getCredential = vi.fn(async () => ({
			baseUrl: "http://100.1.1.1:18780",
			token: "tok-active",
		}));
		const selectSavedHost = vi.fn(async () => null);
		const updateSavedHost = vi.fn(async (id: string, patch: Record<string, unknown>) =>
			useBotHostStore
				.getState()
				.savedRemoteHosts.map(h => (h.id === id ? { ...h, ...patch, needsRepair: undefined } : h)),
		);
		const deployRemote = vi.fn(async () => ({
			hostUrl: "https://new-tunnel.trycloudflare.com",
			pairingCode: "PAIR-99",
			exposureMode: "cloudflare-tunnel" as const,
			backend: "docker" as const,
		}));

		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					getCredential,
					setCredential,
					selectSavedHost,
					updateSavedHost,
				},
				bots: {
					deployRemote,
				},
			},
		};

		const pairedUrls: string[] = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "https://new-tunnel.trycloudflare.com/health") {
				return new Response(
					JSON.stringify({
						ok: true,
						hostBackend: "docker",
						hostVersion: "2",
						appVersion: "1.12.0",
						gitCommit: "feed123",
					}),
					{ status: 200 },
				);
			}
			if (url === "https://new-tunnel.trycloudflare.com/api/pair") {
				pairedUrls.push(url);
				expect(JSON.parse(String(init?.body ?? "{}"))).toEqual({ code: "PAIR-99" });
				return new Response(JSON.stringify({ token: "fresh-repaired-token" }), { status: 200 });
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "http://100.1.1.1:18780", token: "tok-active" },
				savedRemoteHosts: [
					{
						id: "h-active",
						name: "Active Host",
						baseUrl: "http://100.1.1.1:18780",
						lastConnectedAt: 2,
					},
					{
						id: "h-broken",
						name: "Broken Tunnel Host",
						baseUrl: "https://old-tunnel.trycloudflare.com",
						sshHost: "203.0.113.10",
						sshUser: "root",
						sshPort: 22,
						exposureMode: "cloudflare-tunnel",
						backend: "docker",
						needsRepair: true,
						lastConnectedAt: 1,
					},
				],
			});

			const res = await useBotHostStore.getState().upgradeRemoteHost("h-broken");
			expect(res.ok).toBe(true);
			expect(pairedUrls).toEqual(["https://new-tunnel.trycloudflare.com/api/pair"]);
			expect(setCredential).toHaveBeenCalledWith(
				expect.objectContaining({
					baseUrl: "https://new-tunnel.trycloudflare.com",
					token: "fresh-repaired-token",
					replaceSavedHostId: "h-broken",
					saveToSavedHosts: true,
				}),
			);
			// Restored previously active saved host in credential store without hijacking active connection.
			expect(selectSavedHost).toHaveBeenCalledWith("h-active", { commit: true });
			expect(updateSavedHost).toHaveBeenCalledWith(
				"h-broken",
				expect.objectContaining({
					baseUrl: "https://new-tunnel.trycloudflare.com",
					backend: "docker",
					appVersion: "1.12.0",
					gitCommit: "feed123",
				}),
			);
			expect(useBotHostStore.getState().connection?.baseUrl).toBe("http://100.1.1.1:18780");
			expect(useBotHostStore.getState().connectionState).toBe("connected");
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("hydrates savedRemoteHosts in notifyLocalModelsChanged when empty in local mode so offline removals are queued (P1-6)", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
		const storage = new Map<string, string>();
		(globalThis as Record<string, unknown>).localStorage = {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
			removeItem: (k: string) => storage.delete(k),
		};

		const listSavedHosts = vi.fn(async () => [
			{ id: "h-1", name: "VPS 1", baseUrl: "https://vps1.example.com", lastConnectedAt: 2 },
			{ id: "h-2", name: "VPS 2", baseUrl: "http://100.99.0.2:18780", lastConnectedAt: 1 },
		]);
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					listSavedHosts,
				},
				bots: {},
			},
		};

		try {
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				connection: null,
				savedRemoteHosts: [],
			});

			await useBotHostStore.getState().notifyLocalModelsChanged({
				removedProviders: ["offline-del-proxy"],
				removedCredentialProviders: ["openai"],
				skipLocalRefresh: true,
			});

			expect(listSavedHosts).toHaveBeenCalledTimes(1);
			expect(
				JSON.parse(storage.get("omp.botHost.pendingModelRemovals.v1:https://vps1.example.com") ?? "{}"),
			).toEqual({
				providers: ["offline-del-proxy"],
				credentialProviders: ["openai"],
			});
			expect(JSON.parse(storage.get("omp.botHost.pendingModelRemovals.v1:http://100.99.0.2:18780") ?? "{}")).toEqual(
				{
					providers: ["offline-del-proxy"],
					credentialProviders: ["openai"],
				},
			);
		} finally {
			(globalThis as Record<string, unknown>).window = origWindow;
			(globalThis as Record<string, unknown>).localStorage = origLocalStorage;
		}
	});

	it("probes getCompanionStatus() in disconnect() when companionLocalStatus is null and disconnects matching bridge (P1-7)", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const connectCompanionBridge = vi.fn(async () => ({
			connected: false,
			remoteUrl: null,
			nodeId: "mac-local",
			lastSyncAt: null,
			error: null,
		}));
		let liveCompanionUrl: string | null = "wss://tunnel-disc.example.com/api/companion-bridge";
		const getCompanionStatus = vi.fn(async () => ({
			connected: true,
			remoteUrl: liveCompanionUrl,
			nodeId: "mac-local",
			lastSyncAt: null,
			error: null,
		}));

		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					clearCredential: vi.fn(async () => {}),
				},
				bots: {
					connectCompanionBridge,
					getCompanionStatus,
				},
			},
		};

		try {
			// Active connection is via fallback direct IP while companion bridge points to the saved host's tunnel URL.
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "http://100.88.9.9:18780", token: "tok" },
				savedRemoteHosts: [
					{
						id: "h-fallback",
						name: "Fallback Box",
						baseUrl: "https://tunnel-disc.example.com",
						sshHost: "100.88.9.9",
						hostPort: 18780,
						lastConnectedAt: 1,
					},
				],
				companionLocalStatus: null,
			});

			useBotHostStore.getState().disconnect();
			await vi.waitFor(() => {
				expect(getCompanionStatus).toHaveBeenCalledTimes(1);
				expect(connectCompanionBridge).toHaveBeenCalledWith(
					expect.objectContaining({ disconnect: true, enabled: false, remoteUrl: null }),
				);
			});

			// Non-matching companion bridge URL must NOT be disconnected.
			connectCompanionBridge.mockClear();
			getCompanionStatus.mockClear();
			liveCompanionUrl = "wss://different-box.example.com/api/companion-bridge";
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://other-active.example.com", token: "tok" },
				savedRemoteHosts: [],
				companionLocalStatus: null,
			});
			useBotHostStore.getState().disconnect();
			await vi.waitFor(() => {
				expect(getCompanionStatus).toHaveBeenCalledTimes(1);
			});
			await Promise.resolve();
			expect(connectCompanionBridge).not.toHaveBeenCalled();
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("never counts syncWithOrigin synthesis as unread on refresh and uses perGroupLimit for multi-group bootstrap coversUnreadWindow (P1-8)", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origUiState = useUiStore.getState();

		const syncSession: BotGroupSession = {
			id: "sess-sync-origin",
			groupId: "g1",
			groupName: "Group 1",
			topic: "DM synchronous consult",
			status: "concluded",
			currentRound: 1,
			maxRounds: 1,
			participantIds: ["b1"],
			activeSpeakerIds: [],
			passedByRound: {},
			humanIntervened: false,
			syncWithOrigin: true,
			initiatedByBotId: "b1",
			originRunId: "run-dm-1",
			conclusionSummary: "Done",
			startedAt: 1_000,
			endedAt: 1_100,
		};
		const synthesisAfterEnd: BotGroupMessage = {
			id: "gm-sync-synth",
			groupId: "g1",
			runId: "run-synth",
			senderKind: "bot",
			senderBotId: "b1",
			content: "Synthesis emitted right after endedAt",
			mentions: [],
			intent: "visible",
			sessionId: syncSession.id,
			round: 1,
			stance: "synthesis",
			createdAt: 1_150,
		};

		// 1. Direct rule + count verification for syncWithOrigin: true synthesis message.
		expect(
			shouldCountGroupMessageUnread(synthesisAfterEnd, 900, {
				groupSessions: [syncSession],
			}),
		).toBe(false);
		expect(
			countGroupUnreadMessages([synthesisAfterEnd], 900, {
				groupSessions: [syncSession],
				groupId: "g1",
			}),
		).toBe(0);

		// 2. Multi-group bootstrap (5 groups => perGroupLimit = ceil(250 / 5) = 50):
		//    - g1 receives 50 messages (all newer than lastReadAt=100) with server unreadCount=120 -> MUST stay 120!
		//    - g2 receives 3 messages (< 50, only 2 valid bot msgs + 1 stub) with stale server unreadCount=99 -> reconciled to 2!
		const groups: BotGroup[] = ["g1", "g2", "g3", "g4", "g5"].map((id, idx) => ({
			id,
			name: `Group ${idx + 1}`,
			notice: "",
			memberIds: ["b1"],
			adminBotId: "b1",
			mode: "everyone",
			workDir: null,
			createdAt: 1,
			updatedAt: 1,
		}));
		const g1Msgs: BotGroupMessage[] = Array.from({ length: 50 }, (_, i) => ({
			id: `g1-m-${i}`,
			groupId: "g1",
			runId: `r-${i}`,
			senderKind: "bot",
			senderBotId: "b1",
			content: `Message ${i}`,
			mentions: [],
			intent: "visible",
			createdAt: 1_000 + i,
		}));
		const g2Msgs: BotGroupMessage[] = [
			{
				id: "g2-m-1",
				groupId: "g2",
				runId: "r2-1",
				senderKind: "bot",
				senderBotId: "b1",
				content: "...",
				mentions: [],
				intent: "visible",
				createdAt: 1_001,
			},
			{
				id: "g2-m-2",
				groupId: "g2",
				runId: "r2-2",
				senderKind: "bot",
				senderBotId: "b1",
				content: "Valid reply 1",
				mentions: [],
				intent: "visible",
				createdAt: 1_002,
			},
			{
				id: "g2-m-3",
				groupId: "g2",
				runId: "r2-3",
				senderKind: "bot",
				senderBotId: "b1",
				content: "Valid reply 2",
				mentions: [],
				intent: "visible",
				createdAt: 1_003,
			},
		];

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [
							{
								id: "b1",
								name: "Chief",
								avatar: "CH",
								instructions: "",
								model: "",
								engine: "omp",
								status: "ready",
								isMain: true,
								createdAt: 1,
								updatedAt: 1,
							},
						],
						groups,
						groupMessages: [...g1Msgs, ...g2Msgs],
						groupSessions: [syncSession],
						routines: [],
						routineProposals: [],
						runs: [],
						approvals: [],
						audit: [],
						targetSummaries: {
							"group:g1": { lastMessageAt: 1_049, lastPreview: "Message 49", unreadCount: 120, lastReadAt: 100 },
							"group:g2": {
								lastMessageAt: 1_003,
								lastPreview: "Valid reply 2",
								unreadCount: 99,
								lastReadAt: 100,
							},
						},
					})),
					loadMessages: vi.fn(async () => []),
					loadGroupMessages: vi.fn(async () => []),
					onEvent: () => () => {},
				},
			},
		};

		try {
			useUiStore.setState({ botsOpen: false, notifications: false });
			await useBotHostStore.getState().switchHostMode("local");

			expect(useBotHostStore.getState().unreadCounts["group:g1"]).toBe(120);
			expect(useBotHostStore.getState().targetSummaries["group:g1"]?.unreadCount).toBe(120);
			expect(useBotHostStore.getState().unreadCounts["group:g2"]).toBe(2);
			expect(useBotHostStore.getState().targetSummaries["group:g2"]?.unreadCount).toBe(2);
		} finally {
			useBotHostStore.getState().disconnect();
			useUiStore.setState(origUiState, true);
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("loadAutonomySnapshot fetches /api/autonomy/snapshot on modern remote hosts and gracefully synthesizes a partial snapshot on 404 legacy hosts", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const now = Date.now();
		let return404 = false;

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					getCompanionStatus: vi.fn(async () => ({
						connected: true,
						remoteUrl: "https://remote.example.com",
						nodeId: "mac-local",
						lastSyncAt: new Date(now).toISOString(),
						error: null,
					})),
				},
			},
		};

		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/autonomy/snapshot")) {
				if (return404) {
					return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
				}
				return new Response(
					JSON.stringify({
						snapshot: {
							collectedAt: now,
							hostMode: "remote",
							botId: null,
							executive: {
								enabled: true,
								autonomyTrack: "executive",
								quietHoursEnabled: false,
								inQuietHours: false,
								quietHoursRange: "23:00–08:00 (UTC)",
								shadowAdvisorEnabled: true,
								shadowAdvisorMaxRounds: 2,
								heartbeatIntervalMin: 60,
								sleepDreamIntervalHours: 6,
								proactiveDailyQuota: 5,
							},
							tracks: [],
							recentCalls: [],
							extensions: [],
							evolutions: [],
							labServices: [],
							labScripts: [],
							activityHealth: [],
							companionNodes: [],
							companionLocalStatus: null,
							subconscious: {
								activeLoopsCount: 1,
								overdueLoopsCount: 0,
								pendingThoughtsCount: 2,
								pendingDeferredCount: 0,
								pendingHumanRequestsCount: 0,
								openLoops: [],
								innerThoughts: [],
							},
						},
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/api/activity/health")) {
				return new Response(JSON.stringify({ sources: [{ source: "omp", enabled: true, available: true }] }), {
					status: 200,
				});
			}
			if (url.includes("/api/companion/nodes")) {
				return new Response(JSON.stringify({ nodes: [] }), { status: 200 });
			}
			if (url.includes("/api/open-loops")) {
				return new Response(JSON.stringify({ openLoops: [] }), { status: 200 });
			}
			return new Response("unexpected", { status: 500 });
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				hostBackend: "docker",
				hostBootstrapLoaded: true,
				hostCapabilities: ["autonomy-monitor"],
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "https://remote.example.com", token: "tok-auto" },
				bots: [
					{
						id: "b-chief",
						name: "Chief",
						isMain: true,
						role: "Chief",
						avatar: "bot",
						instructions: "",
						model: "",
						engine: "omp",
						approvalMode: "full-auto",
						status: "ready",
						createdAt: now,
						updatedAt: now,
					},
				],
				audit: [
					{
						id: "aud-1",
						botId: "b-chief",
						runId: "r-1",
						action: "self_extend.watchdog_quarantine",
						decision: "error",
						detail: "Quarantined bad-ext",
						createdAt: now - 1000,
					},
				],
			});

			// Modern remote Docker host returns full snapshot preserving hostMode="remote" + hostBackend="docker"
			const modern = await useBotHostStore.getState().loadAutonomySnapshot();
			expect(modern?.partial).toBeUndefined();
			expect(modern?.hostMode).toBe("remote");
			expect(modern?.hostBackend).toBe("docker");
			expect(modern?.subconscious.pendingThoughtsCount).toBe(2);
			expect(modern?.companionLocalStatus?.nodeId).toBe("mac-local");

			// Legacy remote host (404) synthesizes partial snapshot seamlessly without failing,
			// and remembers 404 so subsequent silent polls don't keep hitting /api/autonomy/snapshot.
			return404 = true;
			const fallback = await useBotHostStore.getState().loadAutonomySnapshot();
			expect(fallback?.partial).toBe(true);
			expect(fallback?.tracks).toHaveLength(4);
			expect(fallback?.recentCalls.some(c => c.name === "self_extend.watchdog_quarantine")).toBe(true);
			expect(fallback?.activityHealth).toEqual([{ source: "omp", enabled: true, available: true }]);
			expect(useBotHostStore.getState().autonomySnapshotError).toBeNull();

			const callsBeforeSilent = fetchMock.mock.calls.length;
			const silentFallback = await useBotHostStore.getState().loadAutonomySnapshot({ silent: true });
			expect(silentFallback?.partial).toBe(true);
			expect(fetchMock.mock.calls.length).toBe(callsBeforeSilent);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("probes failover candidate URLs, syncs active host, prevents stale writes after removal, and clears crossCallLinks on disconnect", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origFetch = globalThis.fetch;
		const slowGate = Promise.withResolvers<Response>();
		let syncedActive = false;

		const savedHosts = [
			{
				id: "h-failover",
				name: "Failover Host",
				baseUrl: "https://dead-tunnel.trycloudflare.com",
				sshHost: "100.64.0.9",
				hostPort: 18780,
				lastConnectedAt: 2,
			},
			{
				id: "h-deleted",
				name: "Soon Deleted",
				baseUrl: "http://100.64.0.10:18780",
				lastConnectedAt: 1,
			},
		];

		const listSavedHostsMock = vi.fn(async () => useBotHostStore.getState().savedRemoteHosts);
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					listSavedHosts: listSavedHostsMock,
					selectSavedHost: vi.fn(async (id: string) => {
						const found = savedHosts.find(h => h.id === id);
						return found ? { baseUrl: found.baseUrl, token: `tok-${id}`, host: found } : null;
					}),
					removeSavedHost: vi.fn(async (id: string) =>
						useBotHostStore.getState().savedRemoteHosts.filter(h => h.id !== id),
					),
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("https://dead-tunnel.trycloudflare.com")) {
				throw new Error("tunnel dead");
			}
			if (url === "http://100.64.0.9:18780/health") {
				return new Response(JSON.stringify({ ok: true, appVersion: "1.11.0", capabilities: ["host-upgrade"] }), {
					status: 200,
				});
			}
			if (url === "http://100.64.0.9:18780/api/bots") {
				return new Response(
					JSON.stringify({
						bots: [
							{
								id: "b-fallback",
								name: "FallbackBot",
								avatar: "FB",
								instructions: "",
								model: "",
								engine: "omp",
								status: "ready",
								createdAt: 1,
								updatedAt: 1,
							},
						],
					}),
					{ status: 200 },
				);
			}
			if (url === "http://100.64.0.9:18780/api/groups") {
				return new Response(JSON.stringify({ groups: [] }), { status: 200 });
			}
			if (url.startsWith("http://100.64.0.10:18780")) {
				return await slowGate.promise;
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				hostBootstrapLoaded: true,
				savedRemoteHosts: [...savedHosts],
				crossCallLinks: [
					{
						id: "stuck-call-1",
						fromHostKey: "local",
						fromBotId: "b1",
						toHostKey: "remote:h-deleted",
						crossMachine: true,
						state: "active",
						startedAt: Date.now(),
					},
				],
				sync: vi.fn(async () => {
					syncedActive = true;
				}),
			});

			const loadPromise = useBotHostStore.getState().loadAllHostRosters();
			// Delete h-deleted while its slow probe is still in flight.
			await useBotHostStore.getState().removeSavedRemoteHost("h-deleted");
			// Cross-call link referencing deleted host must be pruned immediately.
			expect(useBotHostStore.getState().crossCallLinks).toEqual([]);

			slowGate.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
			await loadPromise;

			// Active host sync was invoked by loadAllHostRosters.
			expect(syncedActive).toBe(true);
			// Failover host succeeded via http://100.64.0.9:18780 despite dead primary tunnel URL!
			const failoverRoster = useBotHostStore.getState().hostRostersByKey["remote:h-failover"];
			expect(failoverRoster?.status).toBe("online");
			expect(failoverRoster?.bots.map(b => b.name)).toEqual(["FallbackBot"]);
			// Deleted host was NOT resurrected into hostRostersByKey by its late-resolving fetch.
			expect(useBotHostStore.getState().hostRostersByKey["remote:h-deleted"]).toBeUndefined();

			// disconnect() clears all remaining crossCallLinks cleanly.
			useBotHostStore.setState({
				crossCallLinks: [
					{
						id: "call-before-dc",
						fromHostKey: "remote:h-failover",
						fromBotId: "b-fallback",
						toHostKey: "local",
						crossMachine: true,
						state: "active",
						startedAt: Date.now(),
					},
				],
			});
			useBotHostStore.getState().disconnect();
			expect(useBotHostStore.getState().crossCallLinks).toEqual([]);

			// P1-B: when connected to a remote host BEFORE savedRemoteHosts hydrates, loadAllHostRosters recomputes
			// liveActiveKey after loadSavedRemoteHosts() so active writeback lands on remote:h-cold without stuck "loading".
			const coldHost = {
				id: "h-cold",
				name: "Cold Remote",
				baseUrl: "http://100.64.0.9:18780",
				lastConnectedAt: 3,
			};
			listSavedHostsMock.mockImplementationOnce(async () => [coldHost]);
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				hostBootstrapLoaded: true,
				connection: { baseUrl: "http://100.64.0.9:18780", token: "tok-cold" },
				savedRemoteHosts: [],
				hostRostersByKey: {},
				bots: [
					{
						id: "b-cold-chief",
						name: "ColdChief",
						avatar: "CC",
						instructions: "",
						model: "",
						engine: "omp",
						status: "ready",
						createdAt: 1,
						updatedAt: 1,
					},
				],
				sync: vi.fn(async () => {}),
			});
			await useBotHostStore.getState().loadAllHostRosters();
			const coldEntry = useBotHostStore.getState().hostRostersByKey["remote:h-cold"];
			expect(coldEntry?.status).toBe("online");
			expect(coldEntry?.bots.map(b => b.name)).toEqual(["ColdChief"]);
		} finally {
			useBotHostStore.getState().disconnect();
			globalThis.fetch = origFetch;
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("preserves messages, branch threads, runs, delegations, group sessions, and briefings with zero loss across repeated disconnect/reconnect cycles including >200-msg offline gaps + live WS race", async () => {
		const origWebSocket = globalThis.WebSocket;
		const origFetch = globalThis.fetch;
		const hostUrl = "http://100.109.33.119:18780";
		const botId = "chief-1";
		const workerId = "scout-1";
		const threadId = "th-1";

		const makeDm = (n: number, createdAt = 10_000 + n * 10, extra: Partial<BotMessage> = {}): BotMessage => ({
			id: `m-${n}`,
			botId,
			runId: `run-${n}`,
			role: n % 2 === 0 ? "assistant" : "user",
			source: "chat",
			content: `Message ${n}`,
			createdAt,
			...extra,
		});
		const makeRun = (n: number): BotRun => ({
			id: `run-${n}`,
			botId,
			routineId: null,
			trigger: "message",
			state: "succeeded",
			createdAt: 10_000 + n * 10,
			startedAt: 10_001 + n * 10,
			endedAt: 10_005 + n * 10,
			error: null,
		});
		const makeDelegation = (n: number): BotDelegation => ({
			id: `del-${n}`,
			workRef: `W${n}`,
			fromBotId: botId,
			fromRunId: `run-${n}`,
			toBotId: workerId,
			goal: `Task ${n}`,
			state: "done",
			result: null,
			createdAt: 10_000 + n * 10,
			updatedAt: 10_005 + n * 10,
		});
		const makeSession = (n: number): BotGroupSession => ({
			id: `gs-${n}`,
			groupId: "grp-1",
			groupName: "Ops",
			initiatedByBotId: botId,
			originRunId: `run-${n}`,
			topic: `Session ${n}`,
			participantIds: [botId, workerId],
			activeSpeakerIds: [],
			passedByRound: {},
			currentRound: 1,
			maxRounds: 4,
			status: "concluded",
			conclusionSummary: null,
			humanIntervened: false,
			startedAt: 10_000 + n * 10,
			endedAt: 10_008 + n * 10,
		});
		const makeBriefing = (n: number): BotBriefing => ({
			id: `br-${n}`,
			botId,
			tier: "digest",
			title: `Briefing ${n}`,
			summary: `Summary ${n}`,
			bodyMd: `Body ${n}`,
			topicTags: [],
			deliveredAt: 10_000 + n * 10,
			readAt: null,
			rating: 0,
			createdAt: 10_000 + n * 10,
		});

		// Verify pure unit behavior of hasMessageWindowGap on the killer live-WS race!
		const preGap = Array.from({ length: 50 }, (_, i) => makeDm(i + 1));
		const liveTail = makeDm(351);
		const latest200 = Array.from({ length: 200 }, (_, i) => makeDm(152 + i));
		const raceGap = hasMessageWindowGap([...preGap, liveTail], latest200, 200);
		expect(raceGap.hasGap).toBe(true);
		expect(raceGap.olderExistingIds.size).toBe(50);
		expect(raceGap.olderExistingIds.has("m-50")).toBe(true);
		expect(raceGap.olderExistingIds.has("m-351")).toBe(false);
		// Normal contiguous overlap has NO gap!
		const fullExisting = Array.from({ length: 200 }, (_, i) => makeDm(i + 1));
		const shifted200 = Array.from({ length: 200 }, (_, i) => makeDm(101 + i));
		expect(hasMessageWindowGap(fullExisting, shifted200, 200).hasGap).toBe(false);

		interface FakeWsInstance {
			url: string;
			readyState: number;
			sent: string[];
			handlers: Record<string, Array<(ev: unknown) => void>>;
			emit: (type: string, ev?: unknown) => void;
		}
		const wsInstances: FakeWsInstance[] = [];
		class FakeWebSocket {
			static OPEN = 1;
			static CLOSED = 3;
			readyState = 1;
			url: string;
			sent: string[] = [];
			handlers: Record<string, Array<(ev: unknown) => void>> = {};
			constructor(url: string | URL) {
				this.url = String(url);
				wsInstances.push(this);
			}
			addEventListener(type: string, fn: (ev: unknown) => void) {
				const list = this.handlers[type] ?? [];
				list.push(fn);
				this.handlers[type] = list;
			}
			send(data: string) {
				this.sent.push(data);
			}
			close() {
				this.readyState = 3;
			}
			emit(type: string, ev: unknown = {}) {
				for (const fn of [...(this.handlers[type] ?? [])]) fn(ev);
			}
		}
		globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

		// Backing server DB simulated across 3 outages
		const dbMessages: BotMessage[] = Array.from({ length: 50 }, (_, i) => makeDm(i + 1));
		const dbThreadMessages: BotMessage[] = [
			makeDm(9001, 50_000, { threadId, content: "Branch msg 1" }),
			makeDm(9002, 50_010, { threadId, content: "Branch msg 2" }),
		];
		const initialRuns = Array.from({ length: 140 }, (_, i) => makeRun(i + 1));
		const initialDelegations = Array.from({ length: 140 }, (_, i) => makeDelegation(i + 1));
		const initialSessions = Array.from({ length: 40 }, (_, i) => makeSession(i + 1));
		const initialBriefings = Array.from({ length: 65 }, (_, i) => makeBriefing(i + 1));
		let serverLatestSeq = 100;
		let failBootstrapOnce = false;
		const serverBootstrapWindowRuns = initialRuns.slice(-100);
		const serverBootstrapWindowDelegations = initialDelegations.slice(-100);
		const serverBootstrapWindowSessions = initialSessions.slice(-20);
		const serverBootstrapWindowBriefings = initialBriefings.slice(-30);

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			if (url.pathname === "/api/events") {
				return new Response(JSON.stringify({ ticket: `t-${wsInstances.length + 1}` }), { status: 200 });
			}
			if (url.pathname === "/api/bootstrap") {
				if (failBootstrapOnce) {
					failBootstrapOnce = false;
					return new Response("gateway timeout", { status: 503 });
				}
				return new Response(
					JSON.stringify({
						hostVersion: "2",
						hostBackend: "native",
						latestSeq: serverLatestSeq,
						bots: [
							{
								id: botId,
								name: "Chief",
								avatar: "CH",
								instructions: "",
								model: "",
								engine: "omp",
								status: "ready",
								isMain: true,
								createdAt: 1,
								updatedAt: 1,
							},
							{
								id: workerId,
								name: "Scout",
								avatar: "SC",
								instructions: "",
								model: "",
								engine: "omp",
								status: "ready",
								createdAt: 1,
								updatedAt: 1,
							},
						],
						groups: [
							{
								id: "grp-1",
								name: "Ops",
								notice: "",
								memberIds: [botId, workerId],
								createdAt: 1,
								updatedAt: 1,
							},
						],
						runs: serverBootstrapWindowRuns,
						delegations: serverBootstrapWindowDelegations,
						groupSessions: serverBootstrapWindowSessions,
						briefings: serverBootstrapWindowBriefings,
						threads: [
							{
								id: threadId,
								botId,
								title: "Investigate",
								archived: false,
								createdAt: 100,
								updatedAt: 200,
							},
						],
						routines: [],
						approvals: [],
						audit: [],
						toolSteps: [],
						groupMessages: [],
						computers: {},
					}),
					{ status: 200 },
				);
			}
			if (url.pathname === `/api/bots/${botId}/messages`) {
				const limit = Number(url.searchParams.get("limit") ?? 200);
				const beforeRaw = url.searchParams.get("before");
				const reqThread = url.searchParams.get("threadId");
				const source = reqThread === threadId ? dbThreadMessages : dbMessages;
				let filtered = source;
				if (beforeRaw !== null) {
					const before = Number(beforeRaw);
					filtered = source.filter(m => m.createdAt < before);
				}
				return new Response(JSON.stringify({ messages: filtered.slice(-limit) }), { status: 200 });
			}
			if (url.pathname === `/api/bots/${botId}/computer`) {
				return new Response(JSON.stringify({ computer: null }), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		try {
			// Seed initial connected session with 140 runs/delegations, 40 sessions, 65 briefings, active branch thread
			useBotHostStore.setState({
				hostMode: "remote",
				hostBootstrapLoaded: true,
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: hostUrl, token: "tok" },
				activeBotId: botId,
				activeTarget: { kind: "bot", id: botId },
				bots: [
					{
						id: botId,
						name: "Chief",
						avatar: "CH",
						instructions: "",
						model: "",
						engine: "omp",
						status: "ready",
						isMain: true,
						createdAt: 1,
						updatedAt: 1,
					},
				],
				messages: { [botId]: dbMessages.slice() },
				messagesLoadedByBot: { [botId]: true },
				runs: initialRuns,
				delegations: initialDelegations,
				groupSessions: initialSessions,
				briefings: initialBriefings,
				activeThreadIdByBot: { [botId]: threadId },
				threadMessages: { [threadId]: [dbThreadMessages[0]!] },
				threadMessagesLoaded: { [threadId]: true },
			});

			// Establish initial WS and wait for its initial post-open sync to complete (threadMessages grows to 2)
			await useBotHostStore.getState().reconnectNow();
			const ws0 = wsInstances.at(-1)!;
			ws0.emit("open");
			ws0.emit("message", {
				data: JSON.stringify({ type: "log", botId, level: "info", message: "ping", seq: 100 }),
			});
			await vi.waitFor(() => expect(useBotHostStore.getState().threadMessages[threadId]).toHaveLength(2));

			// === OUTAGE #1: 30 new messages + 1 new branch message occur offline, user clicks reconnectNow() ===
			for (let n = 51; n <= 80; n += 1) dbMessages.push(makeDm(n));
			dbThreadMessages.push(makeDm(9003, 50_020, { threadId, content: "Branch msg 3" }));
			serverLatestSeq = 135;
			ws0.emit("close");
			await useBotHostStore.getState().reconnectNow();
			const ws1 = wsInstances.at(-1)!;
			// MUST preserve afterSeq=100 instead of zeroing to 0!
			expect(ws1.url).toContain("afterSeq=100");
			ws1.emit("open");
			await vi.waitFor(() => {
				const st = useBotHostStore.getState();
				expect(st.messages[botId]).toHaveLength(80);
				expect(st.threadMessages[threadId]).toHaveLength(3);
			});
			const s1 = useBotHostStore.getState();
			expect(s1.messages[botId]?.map(m => m.id)).toEqual(dbMessages.map(m => m.id));
			// Branch thread selection AND messages preserved + refreshed!
			expect(s1.activeThreadIdByBot[botId]).toBe(threadId);
			expect(s1.threadMessages[threadId]).toHaveLength(3);
			// Settled runs/delegations/groupSessions/briefings beyond server's narrow bootstrap window MUST NOT vanish!
			expect(s1.runs.length).toBe(140);
			expect(s1.delegations.length).toBe(140);
			expect(s1.groupSessions.length).toBe(40);
			expect(s1.briefings.length).toBe(65);

			// === OUTAGE #2: 260 new messages occur offline (including same-ms pair at page boundary!)
			//     AND a live WS message m-341 arrives BEFORE loadMessages finishes! ===
			const sharedBoundaryTs = 10_000 + 141 * 10;
			for (let n = 81; n <= 340; n += 1) {
				// Force m-140 and m-141 to share the exact same millisecond timestamp right at the 200-row cut!
				const ts = n === 140 || n === 141 ? sharedBoundaryTs : 10_000 + n * 10;
				dbMessages.push(makeDm(n, ts));
			}
			const liveAfterOutage2 = makeDm(341, 10_000 + 341 * 10);
			dbMessages.push(liveAfterOutage2);
			serverLatestSeq = 400;
			ws1.emit("close");
			await useBotHostStore.getState().reconnectNow();
			const ws2 = wsInstances.at(-1)!;
			expect(ws2.url).toContain("afterSeq=135");
			// Deliver live WS message m-341 right before open-triggered loadMessages finishes!
			ws2.emit("message", {
				data: JSON.stringify({ type: "message.created", message: liveAfterOutage2, seq: 400 }),
			});
			ws2.emit("open");
			await vi.waitFor(() => expect(useBotHostStore.getState().messages[botId]).toHaveLength(341));
			const s2 = useBotHostStore.getState();
			// EVERY SINGLE message from m-1 through m-341 (including same-ms m-140 & m-141!) is present with ZERO holes!
			expect(s2.messages[botId]?.map(m => m.id)).toEqual(dbMessages.map(m => m.id));

			// === OUTAGE #3: Server restarted (resync_required!), first /api/bootstrap fails transiently (503),
			//     AND >1,200 messages happened offline (unbridged gap must NOT stitch a permanent middle hole!) ===
			for (let n = 342; n <= 1700; n += 1) dbMessages.push(makeDm(n));
			serverLatestSeq = 12; // server restarted with fresh seq
			failBootstrapOnce = true;
			ws2.emit("message", {
				data: JSON.stringify({ type: "resync_required", latestSeq: 12 }),
			});
			await vi.waitFor(() => {
				const msgs = useBotHostStore.getState().messages[botId] ?? [];
				expect(msgs.at(-1)?.id).toBe("m-1700");
			});
			const s3 = useBotHostStore.getState();
			const s3Msgs = s3.messages[botId] ?? [];
			// Must contain a contiguous tail window (NO silent middle hole glued onto m-1..m-341!)
			expect(s3Msgs[0]?.id).not.toBe("m-1");
			expect(s3Msgs.length).toBeGreaterThanOrEqual(1_000);
			// Verify strict contiguity of IDs in the retained window
			const firstNum = Number(s3Msgs[0]!.id.slice(2));
			for (let i = 0; i < s3Msgs.length; i += 1) {
				expect(s3Msgs[i]!.id).toBe(`m-${firstNum + i}`);
			}
			// And hasMoreMessagesByBot MUST be true so scrolling up fetches m-1..m-(firstNum-1) seamlessly!
			expect(s3.hasMoreMessagesByBot[botId]).toBe(true);
		} finally {
			useBotHostStore.getState().disconnect();
			globalThis.WebSocket = origWebSocket;
			globalThis.fetch = origFetch;
		}
	});

	it("bridges offline group message gaps cleanly and never glues disjoint bootstrap tail slices onto older group history", async () => {
		const origFetch = globalThis.fetch;
		const hostUrl = "http://100.109.33.119:18780";
		const groupId = "grp-gap";
		const makeGrpMsg = (n: number): BotGroupMessage => ({
			id: `gm-${n}`,
			groupId,
			runId: `gr-${n}`,
			senderKind: "bot",
			senderBotId: "b1",
			content: `Group msg ${n}`,
			mentions: [],
			intent: "visible",
			createdAt: 20_000 + n * 10,
		});

		const dbGroupMsgs: BotGroupMessage[] = Array.from({ length: 371 }, (_, i) => makeGrpMsg(i + 1));
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			if (url.pathname === "/api/bootstrap") {
				return new Response(
					JSON.stringify({
						hostVersion: "2",
						hostBackend: "native",
						latestSeq: 500,
						bots: [
							{
								id: "b1",
								name: "Scout",
								avatar: "SC",
								instructions: "",
								model: "",
								engine: "omp",
								status: "ready",
								createdAt: 1,
								updatedAt: 1,
							},
						],
						groups: [
							{ id: groupId, name: "LowRisk", notice: "", memberIds: ["b1"], createdAt: 1, updatedAt: 1 },
							{ id: "grp-2", name: "Room 2", notice: "", memberIds: ["b1"], createdAt: 1, updatedAt: 1 },
							{ id: "grp-3", name: "Room 3", notice: "", memberIds: ["b1"], createdAt: 1, updatedAt: 1 },
							{ id: "grp-4", name: "Room 4", notice: "", memberIds: ["b1"], createdAt: 1, updatedAt: 1 },
							{ id: "grp-5", name: "Room 5", notice: "", memberIds: ["b1"], createdAt: 1, updatedAt: 1 },
						],
						// Bootstrap only sends a small perGroupLimit tail slice (last 50 of 371)
						groupMessages: dbGroupMsgs.slice(-50),
						runs: [],
						delegations: [],
						groupSessions: [],
						routines: [],
						approvals: [],
						audit: [],
						toolSteps: [],
						computers: {},
					}),
					{ status: 200 },
				);
			}
			if (url.pathname === `/api/groups/${groupId}/messages`) {
				const limit = Number(url.searchParams.get("limit") ?? 250);
				const beforeRaw = url.searchParams.get("before");
				const filtered =
					beforeRaw !== null ? dbGroupMsgs.filter(m => m.createdAt < Number(beforeRaw)) : dbGroupMsgs;
				return new Response(JSON.stringify({ messages: filtered.slice(-limit) }), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		try {
			// Client cached gm-1..gm-50 + stray live gm-371 before sync runs
			useBotHostStore.setState({
				hostMode: "remote",
				hostBootstrapLoaded: true,
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: hostUrl, token: "tok" },
				activeTarget: { kind: "group", id: groupId },
				groups: [
					{
						id: groupId,
						name: "LowRisk",
						notice: "",
						memberIds: ["b1"],
						adminBotId: null,
						mode: "everyone",
						workDir: null,
						createdAt: 1,
						updatedAt: 1,
					},
				],
				groupMessages: { [groupId]: [...dbGroupMsgs.slice(0, 50), dbGroupMsgs[370]!] },
				groupMessagesLoaded: { [groupId]: true },
			});

			await useBotHostStore.getState().sync();
			const finalGroupMsgs = useBotHostStore.getState().groupMessages[groupId] ?? [];
			expect(finalGroupMsgs).toHaveLength(371);
			expect(finalGroupMsgs.map(m => m.id)).toEqual(dbGroupMsgs.map(m => m.id));
		} finally {
			useBotHostStore.getState().disconnect();
			globalThis.fetch = origFetch;
		}
	});

	it("performs bidirectional WS ping/pong, 40s active probe before 70s watchdog, seq-gap reconciliation, and automatic retry for failed loadMessages + hedged multi-path failover", async () => {
		const origWebSocket = globalThis.WebSocket;
		const origFetch = globalThis.fetch;
		vi.useFakeTimers();

		const deadUrl = "https://dead-tunnel.trycloudflare.com";
		const tailscaleUrl = "http://100.109.33.119:18780";
		const botId = "chief-net";

		interface FakeWs {
			url: string;
			readyState: number;
			sent: string[];
			closed: boolean;
			handlers: Record<string, Array<(ev: unknown) => void>>;
			emit: (type: string, ev?: unknown) => void;
		}
		const wsList: FakeWs[] = [];
		class FakeWebSocket {
			static OPEN = 1;
			static CLOSED = 3;
			readyState = 1;
			url: string;
			sent: string[] = [];
			closed = false;
			handlers: Record<string, Array<(ev: unknown) => void>> = {};
			constructor(url: string | URL) {
				this.url = String(url);
				wsList.push(this);
			}
			addEventListener(type: string, fn: (ev: unknown) => void) {
				const list = this.handlers[type] ?? [];
				list.push(fn);
				this.handlers[type] = list;
			}
			send(data: string) {
				this.sent.push(data);
			}
			close() {
				this.closed = true;
				this.readyState = 3;
			}
			emit(type: string, ev: unknown = {}) {
				for (const fn of [...(this.handlers[type] ?? [])]) fn(ev);
			}
		}
		globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

		let bootstrapCount = 0;
		let msgFetchCount = 0;
		let failFirstMsgLoad = true;
		let transientGetFailures = 2;

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input));
			// Primary tunnel hangs indefinitely until aborted!
			if (url.origin === deadUrl) {
				const deferred = Promise.withResolvers<Response>();
				init?.signal?.addEventListener("abort", () => {
					deferred.reject(new DOMException("Aborted", "AbortError"));
				});
				return deferred.promise;
			}
			if (url.pathname === "/api/events") {
				return new Response(JSON.stringify({ ticket: "tok-tailscale" }), { status: 200 });
			}
			if (url.pathname === "/api/bootstrap") {
				bootstrapCount += 1;
				return new Response(
					JSON.stringify({
						hostVersion: "2",
						hostBackend: "native",
						latestSeq: 25,
						bots: [
							{
								id: botId,
								name: "Chief",
								avatar: "CH",
								instructions: "",
								model: "",
								engine: "omp",
								status: "ready",
								createdAt: 1,
								updatedAt: 1,
							},
						],
						groups: [],
						runs: [],
						delegations: [],
						groupSessions: [],
						routines: [],
						approvals: [],
						audit: [],
						toolSteps: [],
						groupMessages: [],
						computers: {},
					}),
					{ status: 200 },
				);
			}
			if (url.pathname === `/api/bots/${botId}/messages`) {
				msgFetchCount += 1;
				if (failFirstMsgLoad) {
					// Fail all 3 attempts of the first loadMessages call (initial + 2 idempotent retries) to exercise scheduleMessageLoadRetry!
					if (msgFetchCount <= 3) {
						return new Response("upstream bad gateway", { status: 502 });
					}
					failFirstMsgLoad = false;
				} else if (transientGetFailures > 0) {
					// On next call, fail twice with 502 and succeed transparently on attempt 3 via apiRequest idempotent retry!
					transientGetFailures -= 1;
					return new Response("transient 502", { status: 502 });
				}
				return new Response(
					JSON.stringify({
						messages: [
							{
								id: "m-recovered",
								botId,
								runId: "r-1",
								role: "assistant",
								source: "chat",
								content: "Recovered after retry",
								createdAt: 99_000,
							},
						],
					}),
					{ status: 200 },
				);
			}
			if (url.pathname === `/api/bots/${botId}/computer`) {
				return new Response(JSON.stringify({ computer: null }), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				hostBootstrapLoaded: true,
				connected: false,
				connectionState: "reconnecting",
				connection: { baseUrl: deadUrl, token: "tok" },
				activeBotId: botId,
				activeTarget: { kind: "bot", id: botId },
				savedRemoteHosts: [
					{
						id: "h-mac",
						name: "Mac Mini",
						baseUrl: deadUrl,
						sshHost: "100.109.33.119",
						lastConnectedAt: 10,
					},
				],
			});

			// 1. Hedged failover: dead primary hangs, fallback Tailscale URL launches at 2.5s and wins fast (< 4s vs 15s serial!)
			const reconnectPromise = useBotHostStore.getState().reconnectNow();
			await vi.advanceTimersByTimeAsync(2_600);
			await reconnectPromise;
			expect(useBotHostStore.getState().connection?.baseUrl).toBe(tailscaleUrl);
			const ws = wsList.at(-1)!;
			expect(ws.url).toContain("100.109.33.119:18780/api/events");

			// Open WS -> initial sync runs, loadMessages fails 3x -> schedules automatic message load retry!
			ws.emit("open");
			await vi.advanceTimersByTimeAsync(600);
			expect(bootstrapCount).toBe(1);
			expect(useBotHostStore.getState().messages[botId] ?? []).toHaveLength(0);

			// Advance past 1.5s retry delay -> loadMessages retries (and absorbs 2 transient 502s inside apiRequest!) -> recovers!
			await vi.advanceTimersByTimeAsync(2_200);
			expect(useBotHostStore.getState().messages[botId]?.map(m => m.id)).toEqual(["m-recovered"]);

			// 2. Client replies `{ type: "pong" }` immediately to server `{ type: "ping" }`
			ws.sent.length = 0;
			ws.emit("message", { data: JSON.stringify({ type: "ping", ts: 4242 }) });
			expect(ws.sent.map(s => JSON.parse(s))).toEqual([{ type: "pong", ts: 4242 }]);

			// 3. Seq gap detection: bootstrap left latestSeq=25; receive seq=26, then jump to seq=40 -> triggers debounced reconciliation sync at 250ms!
			const beforeGapSyncs = bootstrapCount;
			ws.emit("message", { data: JSON.stringify({ type: "log", botId, level: "info", message: "a", seq: 26 }) });
			ws.emit("message", { data: JSON.stringify({ type: "log", botId, level: "info", message: "b", seq: 40 }) });
			await vi.advanceTimersByTimeAsync(300);
			expect(bootstrapCount).toBe(beforeGapSyncs + 1);

			// 4. Periodic 20s client ping + 40s active silence probe + 70s watchdog close (and pong resets watchdog!)
			ws.sent.length = 0;
			await vi.advanceTimersByTimeAsync(20_000);
			expect(ws.sent.some(s => JSON.parse(s).type === "ping")).toBe(true);
			// Server replies pong at 20s -> watchdog resets, socket stays open at 65s!
			ws.emit("message", { data: JSON.stringify({ type: "pong", ts: 1 }) });
			await vi.advanceTimersByTimeAsync(45_000);
			expect(ws.closed).toBe(false);
			// Total silence reaches 70s (25s more after 45s) -> watchdog closes half-open socket cleanly!
			await vi.advanceTimersByTimeAsync(25_500);
			expect(ws.closed).toBe(true);
		} finally {
			useBotHostStore.getState().disconnect();
			vi.useRealTimers();
			globalThis.WebSocket = origWebSocket;
			globalThis.fetch = origFetch;
		}
	});

	it("P2-20: passes rePairOnDeploy on 401 SSH fallback during non-active upgradeRemoteHost so deployRemoteHost re-pairs with result.pairingCode", async () => {
		const activeUrl = "https://active.example.com";
		const secondaryUrl = "https://secondary.example.com";
		const setCredential = vi.fn(async () => {});
		const selectSavedHost = vi.fn(async (id: string) => {
			if (id === "h-secondary") {
				return {
					baseUrl: secondaryUrl,
					token: "stale-secondary-tok",
					host: { id: "h-secondary", name: "Secondary", baseUrl: secondaryUrl, lastConnectedAt: 1 },
				};
			}
			if (id === "h-active") {
				return {
					baseUrl: activeUrl,
					token: "active-tok",
					host: { id: "h-active", name: "Active", baseUrl: activeUrl, lastConnectedAt: 2 },
				};
			}
			return null;
		});
		const deployRemote = vi.fn(async () => ({
			hostUrl: secondaryUrl,
			pairingCode: "FRESH-PAIR-9999",
			exposureMode: "cloudflare-tunnel" as const,
			backend: "native" as const,
		}));
		const updateSavedHost = vi.fn(async () => useBotHostStore.getState().savedRemoteHosts);

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					deployRemote,
					onDeployProgress: () => () => {},
				},
				botHost: {
					getCredential: vi.fn(async () => ({ baseUrl: activeUrl, token: "active-tok" })),
					setCredential,
					clearCredential: vi.fn(async () => {}),
					listSavedHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
					selectSavedHost,
					updateSavedHost,
				},
			},
		};

		let pairCalledWithCode: string | null = null;
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === `${secondaryUrl}/health`) {
				return new Response(
					JSON.stringify({
						ok: true,
						bootId: "boot-1",
						hostBackend: "native",
						hostVersion: "2",
						appVersion: "1.14.0",
						capabilities: ["host-upgrade"],
					}),
					{ status: 200 },
				);
			}
			if (url === `${secondaryUrl}/api/host/upgrade` && init?.method === "POST") {
				return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
			}
			if (url === `${secondaryUrl}/api/pair` && init?.method === "POST") {
				const body = JSON.parse(String(init.body ?? "{}")) as { code?: string };
				pairCalledWithCode = body.code ?? null;
				return new Response(JSON.stringify({ token: "fresh-secondary-tok" }), { status: 200 });
			}
			if (url === `${secondaryUrl}/api/bootstrap`) {
				return new Response(
					JSON.stringify({ bots: [], groups: [], routines: [], runs: [], approvals: [], audit: [] }),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: activeUrl, token: "active-tok" },
				connected: true,
				connectionState: "connected",
				hostBootstrapLoaded: true,
				savedRemoteHosts: [
					{ id: "h-active", name: "Active", baseUrl: activeUrl, lastConnectedAt: 2 },
					{
						id: "h-secondary",
						name: "Secondary",
						baseUrl: secondaryUrl,
						sshHost: "10.0.0.22",
						sshPort: 22,
						sshUser: "ubuntu",
						backend: "native",
						needsRepair: false,
						lastConnectedAt: 1,
					},
				],
			});

			const res = await useBotHostStore.getState().upgradeRemoteHost("h-secondary");
			expect(res.ok).toBe(true);
			expect(res.status).toBe("upgraded");
			expect(deployRemote).toHaveBeenCalledTimes(1);
			expect(pairCalledWithCode).toBe("FRESH-PAIR-9999");
			expect(setCredential).toHaveBeenCalledWith(
				expect.objectContaining({
					baseUrl: secondaryUrl,
					token: "fresh-secondary-tok",
					replaceSavedHostId: "h-secondary",
				}),
			);
			// Active host remains untouched!
			expect(useBotHostStore.getState().connection?.baseUrl).toBe(activeUrl);
			expect(selectSavedHost).toHaveBeenCalledWith("h-active", { commit: true });
		} finally {
			useBotHostStore.getState().disconnect();
		}
	});

	it("F-08: manages remote API tokens (list, rotate peer & rotate current with credential update, revoke peer & current) and pairing codes (get & regenerate)", async () => {
		const remoteUrl = "https://tokens.example.com";
		const setCredential = vi.fn(async () => {});
		const clearCredential = vi.fn(async () => {});
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					getCredential: vi.fn(async () => ({ baseUrl: remoteUrl, token: "tok-old" })),
					setCredential,
					clearCredential,
					listSavedHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
				},
			},
		};

		let currentPairing = "PAIR-INIT-1111";
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === `${remoteUrl}/api/tokens` && (!init?.method || init.method === "GET")) {
				return new Response(
					JSON.stringify({
						tokens: [
							{ id: "tok-cur", name: "MacBook", createdAt: 10, lastUsedAt: 20, revokedAt: null },
							{ id: "tok-peer", name: "iPad", createdAt: 5, lastUsedAt: 8, revokedAt: null },
						],
						currentTokenId: "tok-cur",
					}),
					{ status: 200 },
				);
			}
			if (url === `${remoteUrl}/api/tokens/tok-peer/rotate` && init?.method === "POST") {
				return new Response(
					JSON.stringify({ id: "tok-peer", name: "iPad", token: "rotated-peer-tok", createdAt: 30 }),
					{ status: 200 },
				);
			}
			if (url === `${remoteUrl}/api/tokens/tok-cur/rotate` && init?.method === "POST") {
				return new Response(
					JSON.stringify({ id: "tok-cur", name: "MacBook", token: "rotated-cur-tok", createdAt: 40 }),
					{ status: 200 },
				);
			}
			if (url === `${remoteUrl}/api/tokens/tok-peer` && init?.method === "DELETE") {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url === `${remoteUrl}/api/tokens/tok-cur` && init?.method === "DELETE") {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url === `${remoteUrl}/api/pairing` && (!init?.method || init.method === "GET")) {
				return new Response(JSON.stringify({ pairingCode: currentPairing, expiresAt: 500_000 }), { status: 200 });
			}
			if (url === `${remoteUrl}/api/pairing/codes` && init?.method === "POST") {
				currentPairing = "PAIR-NEW-2222";
				return new Response(JSON.stringify({ pairingCode: currentPairing, expiresAt: 900_000 }), { status: 201 });
			}
			if (url === `${remoteUrl}/api/events` && init?.method === "POST") {
				return new Response(JSON.stringify({ ticket: "reconnect-ticket" }), { status: 200 });
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: remoteUrl, token: "tok-old" },
				connected: true,
				connectionState: "connected",
				savedRemoteHosts: [{ id: "h-tok", name: "Token Host", baseUrl: remoteUrl, lastConnectedAt: 1 }],
			});

			// 1. Pairing get + regenerate update activePairingCode
			const initialPair = await useBotHostStore.getState().getHostPairingCode();
			expect(initialPair).toEqual({ pairingCode: "PAIR-INIT-1111", expiresAt: 500_000 });
			expect(useBotHostStore.getState().activePairingCode).toBe("PAIR-INIT-1111");

			const regenPair = await useBotHostStore.getState().regenerateHostPairingCode();
			expect(regenPair).toEqual({ pairingCode: "PAIR-NEW-2222", expiresAt: 900_000 });
			expect(useBotHostStore.getState().activePairingCode).toBe("PAIR-NEW-2222");

			// 2. List tokens caches currentTokenId ("tok-cur")
			const listed = await useBotHostStore.getState().listHostTokens();
			expect(listed.currentTokenId).toBe("tok-cur");
			expect(listed.tokens).toHaveLength(2);

			// 3. Rotating a peer token does NOT overwrite active connection token
			const rotatedPeer = await useBotHostStore.getState().rotateHostToken("tok-peer");
			expect(rotatedPeer?.token).toBe("rotated-peer-tok");
			expect(useBotHostStore.getState().connection?.token).toBe("tok-old");
			expect(setCredential).not.toHaveBeenCalled();

			// 4. Rotating the current token auto-updates connection.token + persists via setCredential!
			const rotatedCur = await useBotHostStore.getState().rotateHostToken("tok-cur");
			expect(rotatedCur?.token).toBe("rotated-cur-tok");
			expect(useBotHostStore.getState().connection?.token).toBe("rotated-cur-tok");
			expect(setCredential).toHaveBeenCalledWith(
				expect.objectContaining({
					baseUrl: remoteUrl,
					token: "rotated-cur-tok",
					replaceSavedHostId: "h-tok",
				}),
			);

			// 5. Revoking a peer token keeps session connected; revoking current token disconnects cleanly!
			const revokedPeer = await useBotHostStore.getState().revokeHostToken("tok-peer");
			expect(revokedPeer).toBe(true);
			expect(useBotHostStore.getState().connected).toBe(true);

			const revokedCur = await useBotHostStore.getState().revokeHostToken("tok-cur");
			expect(revokedCur).toBe(true);
			expect(useBotHostStore.getState().connected).toBe(false);
			expect(useBotHostStore.getState().connection).toBeNull();
		} finally {
			useBotHostStore.getState().disconnect();
		}
	});

	it("W2-16: guards notifyLocalModelsChanged with a cross-window localStorage leader lease so concurrent windows do not race on /api/agent-seed/apply", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
		const storage = new Map<string, string>();
		(globalThis as Record<string, unknown>).localStorage = {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
			removeItem: (k: string) => storage.delete(k),
		};

		const remoteUrl = "https://multiwin.example.com";
		const leaseKey = `${MODEL_SYNC_LEADER_KEY_PREFIX}${remoteUrl}`;
		const applyCalls: number[] = [];
		let seedHash = "hash-1";

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					exportModelAuthSeed: vi.fn(async () => ({
						base64: "H4sIAAAAAAAAA0tJTQEAo0F5jAQAAAA=",
						hash: seedHash,
						warnings: [],
						skippedSealedProviders: [],
					})),
				},
			},
		};
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === `${remoteUrl}/api/agent-seed/sync` && init?.method === "POST") {
				applyCalls.push(Date.now());
				return new Response(
					JSON.stringify({
						ok: true,
						applied: true,
						modelsCount: 1,
						models: [{ id: "gpt-5.4", provider: "openai", name: "GPT-5.4" }],
						warnings: [],
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/api/models")) {
				return new Response(JSON.stringify({ models: [] }), { status: 200 });
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: remoteUrl, token: "tok-mw" },
				connected: true,
				connectionState: "connected",
				hostCapabilities: ["model-catalog-sync"],
			});

			// 1. Another window holds an active lease -> this window skips POST /api/agent-seed/apply!
			storage.set(leaseKey, JSON.stringify({ owner: "other-electron-window", expiresAt: Date.now() + 4_000 }));
			await useBotHostStore.getState().notifyLocalModelsChanged({
				reason: "models-updated",
				skipLocalRefresh: true,
			});
			expect(applyCalls).toHaveLength(0);

			// 2. Lease expires -> this window acquires leadership and syncs!
			storage.set(leaseKey, JSON.stringify({ owner: "other-electron-window", expiresAt: Date.now() - 10 }));
			await useBotHostStore.getState().notifyLocalModelsChanged({
				reason: "models-updated",
				skipLocalRefresh: true,
			});
			expect(applyCalls).toHaveLength(1);

			// 3. Same window making a second consecutive edit within 5s renews its own lease and still syncs!
			seedHash = "hash-2";
			await useBotHostStore.getState().notifyLocalModelsChanged({
				reason: "models-updated-2",
				skipLocalRefresh: true,
			});
			expect(applyCalls).toHaveLength(2);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
			(globalThis as Record<string, unknown>).localStorage = origLocalStorage;
		}
	});

	it("Wave 3 Remote HTTP: wires PTY WS ticket URL, File CRUD, War-Room, Bot/Group lifecycle, Retry Delegation, Webhook test/rotate, MCP edit/logs, symmetric Migration export/import, and Briefings mark-all-read", async () => {
		const remoteUrl = "https://w3.example.com";
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];
		const baseSession: BotGroupSession = {
			id: "sess-rem-1",
			groupId: "grp-rem",
			groupName: "Remote Room",
			initiatedByBotId: "b1",
			originRunId: null,
			topic: "Remote Sync",
			status: "running",
			currentRound: 1,
			maxRounds: 3,
			participantIds: ["b1"],
			activeSpeakerIds: ["b1"],
			passedByRound: {},
			conclusionSummary: null,
			humanIntervened: false,
			startedAt: 100,
			endedAt: null,
		};

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });

			if (url.endsWith("/api/bots/b1/computer/terminal/ticket") && method === "POST") {
				return new Response(JSON.stringify({ ticket: "pty-tok-123", expiresAt: 999999 }), { status: 200 });
			}
			if (url.includes("/api/bots/b1/files?") && method === "DELETE") {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.endsWith("/api/bots/b1/files/mkdir") && method === "POST") {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.endsWith("/api/bots/b1/files/rename") && method === "POST") {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.endsWith("/api/groups/grp-rem/sessions") && method === "POST") {
				return new Response(JSON.stringify({ session: baseSession }), { status: 200 });
			}
			if (url.endsWith("/api/groups/grp-rem/sessions/sess-rem-1/pause") && method === "POST") {
				return new Response(JSON.stringify({ session: { ...baseSession, status: "paused" } }), { status: 200 });
			}
			if (url.endsWith("/api/groups/grp-rem/sessions/sess-rem-1/resume") && method === "POST") {
				return new Response(JSON.stringify({ session: { ...baseSession, status: "running" } }), { status: 200 });
			}
			if (url.endsWith("/api/groups/grp-rem/sessions/sess-rem-1/extend") && method === "POST") {
				return new Response(JSON.stringify({ session: { ...baseSession, maxRounds: 6 } }), { status: 200 });
			}
			if (url.endsWith("/api/groups/grp-rem/clear") && method === "POST") {
				return new Response(JSON.stringify({ ok: true, clearedCount: 4 }), { status: 200 });
			}
			if (url.endsWith("/api/bots/b1/stop") && method === "POST") {
				return new Response(
					JSON.stringify({
						bot: {
							id: "b1",
							name: "Alpha",
							avatar: "AL",
							instructions: "",
							model: "",
							engine: "omp",
							status: "stopped",
							approvalMode: "smart-auto",
							createdAt: 1,
							updatedAt: 2,
						},
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/bots/b1/start") && method === "POST") {
				return new Response(
					JSON.stringify({
						bot: {
							id: "b1",
							name: "Alpha",
							avatar: "AL",
							instructions: "",
							model: "",
							engine: "omp",
							status: "ready",
							approvalMode: "smart-auto",
							createdAt: 1,
							updatedAt: 3,
						},
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/bots/b1/clone") && method === "POST") {
				return new Response(
					JSON.stringify({
						bot: {
							id: "b2",
							name: "Alpha 2",
							avatar: "AL",
							instructions: "",
							model: "",
							engine: "omp",
							status: "ready",
							approvalMode: "smart-auto",
							createdAt: 4,
							updatedAt: 4,
						},
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/bots/stop-all") && method === "POST") {
				return new Response(JSON.stringify({ ok: true, stoppedBotIds: ["b1"], cancelledRunCount: 2 }), {
					status: 200,
				});
			}
			if (url.endsWith("/api/bots/bulk-retire") && method === "POST") {
				return new Response(JSON.stringify({ ok: true, retiredBotIds: ["b2"], skippedBotIds: [] }), {
					status: 200,
				});
			}
			if (url.includes("/api/bots/b1/messages/m-1?threadId=th-1") && method === "DELETE") {
				return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
			}
			if (url.endsWith("/api/delegations/W-9/retry") && method === "POST") {
				return new Response(JSON.stringify({ ok: true, workRef: "W-10", previousWorkRef: "W-9" }), { status: 200 });
			}
			if (url.endsWith("/api/webhooks/wh-1/test") && method === "POST") {
				return new Response(JSON.stringify({ ok: true, webhookId: "wh-1", runId: "r-wh" }), { status: 200 });
			}
			if (url.endsWith("/api/webhooks/wh-1/rotate-secret") && method === "POST") {
				return new Response(
					JSON.stringify({
						ok: true,
						webhook: {
							id: "wh-1",
							botId: "b1",
							name: "CI",
							secretPreview: "wh_...99",
							promptTemplate: "",
							enabled: true,
							rateLimitPerMin: 10,
							createdAt: 1,
							updatedAt: 2,
							lastTriggeredAt: null,
						},
						secret: "new-raw-secret-xyz",
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/mcp/grants/g-rem") && method === "PATCH") {
				return new Response(
					JSON.stringify({
						grant: {
							id: "g-rem",
							name: "Updated",
							allowedBotIds: ["b1"],
							allowedActions: ["chat"],
							rateLimitPerHour: 100,
							maxConcurrent: 3,
							dailyBudgetUsd: 12,
							revokedAt: null,
							createdAt: 1,
							lastUsedAt: null,
						},
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/mcp/grants/g-rem/logs?limit=25") && method === "GET") {
				return new Response(
					JSON.stringify({
						logs: [{ id: "l-1", grantId: "g-rem", action: "chat", ok: true, createdAt: 10 }],
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/api/migration/export?") && method === "GET") {
				return new Response(
					JSON.stringify({
						bundle: {
							version: 1,
							exportedAt: 500,
							bots: [],
							groups: [],
							routines: [],
							memories: [],
						},
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/migration/import") && method === "POST") {
				return new Response(
					JSON.stringify({
						ok: true,
						botsCreated: 2,
						botsUpdated: 0,
						botsSkipped: 0,
						groupsSynced: 1,
						routinesSynced: 0,
						memoriesSynced: 0,
						messagesImported: 0,
						workspacesSynced: 0,
						agentSeedApplied: false,
						warnings: [],
						botIdMap: {},
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/briefings/mark-all-read") && method === "POST") {
				return new Response(JSON.stringify({ ok: true, count: 3 }), { status: 200 });
			}
			if (url.endsWith("/api/bootstrap")) {
				return new Response(JSON.stringify({ bots: [], groups: [], runs: [], routines: [], approvals: [] }), {
					status: 200,
				});
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: remoteUrl, token: "tok-secret-never-in-url" },
			connected: true,
			connectionState: "connected",
			bots: [
				{
					id: "b1",
					name: "Alpha",
					avatar: "AL",
					instructions: "",
					model: "",
					engine: "omp",
					status: "ready",
					approvalMode: "smart-auto",
					createdAt: 1,
					updatedAt: 1,
				},
			],
			threadMessages: {
				"th-1": [{ id: "m-1", botId: "b1", runId: null, role: "user", content: "hi", createdAt: 1 }],
			},
			mcpStatus: {
				enabled: true,
				endpointUrl: `${remoteUrl}/mcp`,
				grants: [
					{
						id: "g-rem",
						name: "Old",
						allowedBotIds: ["b1"],
						allowedActions: ["chat"],
						rateLimitPerHour: 60,
						maxConcurrent: 2,
						dailyBudgetUsd: null,
						revokedAt: null,
						createdAt: 1,
						lastUsedAt: null,
					},
				],
			},
		});

		try {
			// F-29 Remote PTY WS URL uses single-use ticket, NEVER bearer token in URL!
			const termUrl = await useBotHostStore
				.getState()
				.createTerminalWsUrl("b1", { cols: 120, rows: 40, shell: "/bin/bash" });
			expect(termUrl.wsUrl).toBe(
				"wss://w3.example.com/api/bots/b1/computer/terminal?ticket=pty-tok-123&cols=120&rows=40&shell=%2Fbin%2Fbash",
			);
			expect(termUrl.wsUrl).not.toContain("tok-secret-never-in-url");

			// F-30 File CRUD
			expect(await useBotHostStore.getState().deleteFile("b1", "tmp/dir", { recursive: true })).toBe(true);
			expect(await useBotHostStore.getState().mkdir("b1", "newdir")).toBe(true);
			expect(await useBotHostStore.getState().renameFile("b1", "a.txt", "b.txt")).toBe(true);

			// F-13 War-Room + F-20 Clear Group
			expect((await useBotHostStore.getState().startGroupSession("grp-rem", { topic: "Remote Sync" }))?.id).toBe(
				"sess-rem-1",
			);
			expect((await useBotHostStore.getState().pauseGroupSession("grp-rem", "sess-rem-1"))?.status).toBe("paused");
			expect((await useBotHostStore.getState().resumeGroupSession("grp-rem", "sess-rem-1"))?.status).toBe("running");
			expect((await useBotHostStore.getState().extendGroupSession("grp-rem", "sess-rem-1", 3))?.maxRounds).toBe(6);
			expect((await useBotHostStore.getState().clearGroupMessages("grp-rem")).clearedCount).toBe(4);

			// F-15 / F-20 / F-21 Bot lifecycle & message delete
			expect(await useBotHostStore.getState().deleteMessage("b1", "m-1", "th-1")).toBe(true);
			expect(useBotHostStore.getState().threadMessages["th-1"]).toEqual([]);
			expect((await useBotHostStore.getState().stopBot("b1"))?.status).toBe("stopped");
			expect((await useBotHostStore.getState().startBot("b1"))?.status).toBe("ready");
			expect((await useBotHostStore.getState().cloneBot("b1", "Alpha 2")).id).toBe("b2");
			expect((await useBotHostStore.getState().stopAllBots()).cancelledRunCount).toBe(2);
			expect((await useBotHostStore.getState().bulkRetireBots(["b2"])).retiredBotIds).toEqual(["b2"]);

			// F-16 / F-17 / F-19
			expect((await useBotHostStore.getState().retryDelegation("W-9")).workRef).toBe("W-10");
			expect((await useBotHostStore.getState().testWebhook("wh-1")).runId).toBe("r-wh");
			expect((await useBotHostStore.getState().rotateWebhookSecret("wh-1")).secret).toBe("new-raw-secret-xyz");
			expect((await useBotHostStore.getState().updateMcpGrant("g-rem", { name: "Updated" }))?.name).toBe("Updated");
			expect(await useBotHostStore.getState().listMcpGrantLogs("g-rem", 25)).toHaveLength(1);

			// F-25 Symmetric Remote Migration export + import
			const bundle = await useBotHostStore.getState().exportMigrationBundle({ includeMessages: true });
			expect(bundle.version).toBe(1);
			const importRes = await useBotHostStore
				.getState()
				.importMigrationBundle(bundle, { conflictStrategy: "merge" });
			expect(importRes.botsCreated).toBe(2);

			// F-32 Briefings Mark All Read
			expect((await useBotHostStore.getState().markAllBriefingsRead("b1")).count).toBe(3);
			expect(
				calls.some(
					c =>
						c.url.endsWith("/api/briefings/mark-all-read") &&
						c.method === "POST" &&
						(c.body as { botId?: string })?.botId === "b1",
				),
			).toBe(true);
		} finally {
			useBotHostStore.getState().disconnect();
		}
	});

	it("F-33: searchMessagesAllHosts aggregates active Remote host + Local host in parallel, dedupes branch hits, and sorts newest first", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					searchMessages: vi.fn(async () => [
						{
							targetKind: "bot" as const,
							targetId: "local-bot",
							threadId: "th-local",
							messageId: "m-local-1",
							runId: "r-l",
							senderName: "Local Chief",
							senderBotId: "local-bot",
							snippet: "deploy checklist local",
							createdAt: 2_000,
						},
					]),
				},
			},
		};
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("vps-1.example.com/api/search/messages")) {
				return new Response(
					JSON.stringify({
						hits: [
							{
								targetKind: "bot",
								targetId: "rem-bot",
								threadId: "th-rem",
								messageId: "m-rem-1",
								runId: "r-r",
								senderName: "Remote Ops",
								senderBotId: "rem-bot",
								snippet: "deploy checklist remote",
								createdAt: 3_000,
							},
							// Duplicate of same message in same thread should be deduped!
							{
								targetKind: "bot",
								targetId: "rem-bot",
								threadId: "th-rem",
								messageId: "m-rem-1",
								runId: "r-r",
								senderName: "Remote Ops",
								senderBotId: "rem-bot",
								snippet: "deploy checklist remote",
								createdAt: 3_000,
							},
						],
					}),
					{ status: 200 },
				);
			}
			return new Response("offline", { status: 503 });
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://vps-1.example.com", token: "tok-1" },
				connected: true,
				connectionState: "connected",
				savedRemoteHosts: [
					{ id: "h-vps1", name: "VPS 1", baseUrl: "https://vps-1.example.com", lastConnectedAt: 10 },
				],
			});

			const hits = await useBotHostStore.getState().searchMessagesAllHosts("deploy checklist", 10);
			expect(hits).toHaveLength(2);
			expect(hits[0]).toMatchObject({
				hostKey: "remote:h-vps1",
				hostName: "VPS 1",
				hostMode: "remote",
				hostId: "h-vps1",
				threadId: "th-rem",
				messageId: "m-rem-1",
			});
			expect(hits[1]).toMatchObject({
				hostKey: "local",
				hostMode: "local",
				hostId: null,
				threadId: "th-local",
				messageId: "m-local-1",
			});
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("Wave 4 Remote HTTP: wires GET /api/doctor, POST /api/doctor/heal, GET/PUT /api/vault/providers, and GET /api/memory?includeInvalidated=true&kind=...", async () => {
		const remoteUrl = "https://w4.example.com";
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });

			if (url.startsWith(`${remoteUrl}/api/memory?`) && method === "GET") {
				return new Response(JSON.stringify({ items: [] }), { status: 200 });
			}
			if (url === `${remoteUrl}/api/doctor` && method === "GET") {
				return new Response(
					JSON.stringify({
						report: {
							ok: true,
							status: "ok",
							checkedAt: 2_000,
							hostMode: "remote",
							hostBackend: "native",
							checks: [],
							summary: { ok: 6, warn: 0, error: 0 },
						},
					}),
					{ status: 200 },
				);
			}
			if (url === `${remoteUrl}/api/doctor/heal` && method === "POST") {
				return new Response(
					JSON.stringify({
						result: { ok: true, action: "prune_old_data", message: "Pruned 12 rows" },
					}),
					{ status: 200 },
				);
			}
			if (url === `${remoteUrl}/api/vault/providers` && method === "GET") {
				return new Response(
					JSON.stringify({
						providers: [
							{ id: "bitwarden", label: "Bitwarden CLI", enabled: true, available: true, configured: true },
						],
					}),
					{ status: 200 },
				);
			}
			if (url === `${remoteUrl}/api/vault/providers/bitwarden` && method === "PUT") {
				return new Response(
					JSON.stringify({
						provider: {
							id: "bitwarden",
							label: "Bitwarden CLI",
							enabled: false,
							available: true,
							configured: true,
						},
					}),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: remoteUrl, token: "tok-w4" },
			connected: true,
			connectionState: "connected",
		});

		try {
			await useBotHostStore.getState().listMemories({
				scope: "team",
				scopeId: "team-1",
				kind: "procedure",
				includeInvalidated: true,
				query: "部署流程",
				limit: 40,
			});
			const memCall = calls.find(c => c.url.includes("/api/memory?"));
			expect(memCall?.url).toContain("kind=procedure");
			expect(memCall?.url).toContain("includeInvalidated=true");

			const report = await useBotHostStore.getState().runHostDoctor();
			expect(report.ok).toBe(true);
			expect(report.summary.ok).toBe(6);

			const heal = await useBotHostStore.getState().runHostDoctorHeal("prune_old_data");
			expect(heal.ok).toBe(true);
			expect(
				calls.some(
					c => c.url.endsWith("/api/doctor/heal") && (c.body as { action?: string })?.action === "prune_old_data",
				),
			).toBe(true);

			const providers = await useBotHostStore.getState().getExternalVaultProviders();
			expect(providers[0]?.id).toBe("bitwarden");

			const updated = await useBotHostStore.getState().setExternalVaultProvider("bitwarden", { enabled: false });
			expect(updated.enabled).toBe(false);
		} finally {
			useBotHostStore.getState().disconnect();
		}
	});

	it("Wave 5 UX-A03: pushes explicit provider/credential removals in background to other saved Remote Hosts, skipping active host and retaining failed pending removals", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
		const storage = new Map<string, string>();
		(globalThis as Record<string, unknown>).localStorage = {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
			removeItem: (k: string) => storage.delete(k),
		};

		const activeUrl = "https://active-a03.example.com";
		const healthyOtherUrl = "https://peer-ok.example.com";
		const offlineOtherUrl = "https://peer-down.example.com";

		const selectSavedHost = vi.fn(async (id: string, opts?: { commit?: boolean }) => {
			expect(opts).toEqual({ commit: false });
			if (id === "h-ok") {
				return { baseUrl: healthyOtherUrl, token: "tok-peer-ok" };
			}
			if (id === "h-down") {
				return { baseUrl: offlineOtherUrl, token: "tok-peer-down" };
			}
			return null;
		});
		const exportModelAuthSeed = vi.fn(async () => ({
			base64: "seed-a03-b64",
			hash: "hash-a03",
			warnings: [],
			skippedSealedProviders: [],
			customProviders: [],
			credentialProviders: [],
			authJsonProviders: [],
		}));

		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: { exportModelAuthSeed },
				botHost: { selectSavedHost },
			},
		};

		const syncCalls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			syncCalls.push({ url, auth: headers.get("authorization"), body });

			if (url === `${activeUrl}/api/agent-seed/sync`) {
				return new Response(JSON.stringify({ ok: true, applied: true, modelsCount: 1, models: [], warnings: [] }), {
					status: 200,
				});
			}
			if (url === `${healthyOtherUrl}/api/agent-seed/sync`) {
				return new Response(JSON.stringify({ ok: true, applied: true, modelsCount: 1, models: [], warnings: [] }), {
					status: 200,
				});
			}
			if (url === `${offlineOtherUrl}/api/agent-seed/sync`) {
				throw new TypeError("Failed to fetch");
			}
			throw new Error(`Unexpected fetch ${url}`);
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: activeUrl, token: "tok-active" },
				hostCapabilities: ["model-catalog-sync"],
				savedRemoteHosts: [
					{ id: "h-active", name: "Active", baseUrl: activeUrl, lastConnectedAt: 3 },
					{ id: "h-ok", name: "Peer OK", baseUrl: healthyOtherUrl, lastConnectedAt: 2 },
					{ id: "h-down", name: "Peer Down", baseUrl: offlineOtherUrl, lastConnectedAt: 1 },
				],
			});

			await useBotHostStore.getState().notifyLocalModelsChanged({
				removedProviders: ["custom-proxy"],
				removedCredentialProviders: ["openai"],
				skipLocalRefresh: true,
			});

			// Active host synced ONCE (not duplicated by background loop), both peers attempted.
			const activeHits = syncCalls.filter(c => c.url === `${activeUrl}/api/agent-seed/sync`);
			const okPeerHits = syncCalls.filter(c => c.url === `${healthyOtherUrl}/api/agent-seed/sync`);
			const downPeerHits = syncCalls.filter(c => c.url === `${offlineOtherUrl}/api/agent-seed/sync`);
			expect(activeHits).toHaveLength(1);
			expect(okPeerHits).toHaveLength(1);
			expect(downPeerHits).toHaveLength(1);

			expect(okPeerHits[0]?.auth).toBe("Bearer tok-peer-ok");
			expect(okPeerHits[0]?.body).toMatchObject({
				agentSeedTarGzBase64: "seed-a03-b64",
				removedProviders: ["custom-proxy"],
				removedCredentialProviders: ["openai"],
				refreshModels: true,
			});

			// Pending removals cleared on succeeded hosts, retained on unreachable host!
			expect(storage.get(`omp.botHost.pendingModelRemovals.v1:${activeUrl}`)).toBeUndefined();
			expect(storage.get(`omp.botHost.pendingModelRemovals.v1:${healthyOtherUrl}`)).toBeUndefined();
			expect(JSON.parse(storage.get(`omp.botHost.pendingModelRemovals.v1:${offlineOtherUrl}`) ?? "{}")).toEqual({
				providers: ["custom-proxy"],
				credentialProviders: ["openai"],
			});
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
			(globalThis as Record<string, unknown>).localStorage = origLocalStorage;
		}
	});

	it("Wave 5 UX-C02 & UX-C11: preserves channel clear sentinels on Remote PUT /api/executive-settings and threads replaceSavedHostId cleanly through connect and saveRemoteHostCredential", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const setCredential = vi.fn(async () => {});
		const listSavedHosts = vi.fn(async () => [
			{
				id: "h-repaired",
				name: "Repaired Box",
				baseUrl: "https://new-url.example.com",
				lastConnectedAt: 20,
			},
		]);
		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					setCredential,
					listSavedHosts,
					clearCredential: vi.fn(async () => {}),
				},
			},
		};

		const sentBodies: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			sentBodies.push({ url, method, body });
			if (url.endsWith("/api/executive-settings") && method === "PUT") {
				return new Response(
					JSON.stringify({
						settings: {
							quietHours: { enabled: false, startHour: 22, endHour: 8, timezone: "UTC" },
							messagingChannels: [],
							activitySources: { enabledSources: {} },
						},
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/pair")) {
				return new Response(JSON.stringify({ token: "paired-tok-new" }), { status: 200 });
			}
			if (url.endsWith("/api/events")) {
				return new Response(JSON.stringify({ ticket: "ws-ticket-c11" }), { status: 200 });
			}
			if (url.endsWith("/api/bootstrap")) {
				return new Response(
					JSON.stringify({
						bots: [],
						groups: [],
						routines: [],
						routineProposals: [],
						runs: [],
						approvals: [],
						audit: [],
						latestSeq: 1,
					}),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify({}), { status: 200 });
		}) as unknown as typeof fetch;

		try {
			// 1. UX-C02: Remote PUT /api/executive-settings keeps explicit clear sentinels ([], null, "").
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "https://remote-c02.example.com", token: "tok-c02" },
			});
			await useBotHostStore.getState().updateExecutiveSettings({
				messagingChannels: [
					{
						id: "ch-tg",
						kind: "telegram",
						name: "Telegram Ops",
						enabled: true,
						mode: "webhook",
						allowedChatIds: [],
						botToken: null,
						webhookUrl: "",
						updatedAt: 2000,
					},
				],
			});
			const putCall = sentBodies.find(c => c.url.endsWith("/api/executive-settings") && c.method === "PUT");
			expect(putCall?.body).toEqual({
				messagingChannels: [
					{
						id: "ch-tg",
						kind: "telegram",
						name: "Telegram Ops",
						enabled: true,
						mode: "webhook",
						allowedChatIds: [],
						botToken: null,
						webhookUrl: "",
						updatedAt: 2000,
					},
				],
			});

			// 2. UX-C11: saveRemoteHostCredential clears old host roster cache, forwards replaceSavedHostId, and reloads saved hosts.
			useBotHostStore.setState({
				hostRostersByKey: {
					"remote:h-old": {
						hostKey: "remote:h-old",
						status: "offline",
						latencyMs: null,
						appVersion: null,
						gitCommit: null,
						hostVersion: null,
						backend: "native",
						capabilities: [],
						canSelfUpgrade: false,
						bots: [],
						groups: [],
						loadedAt: 1,
						error: null,
					},
				},
			});
			await useBotHostStore.getState().saveRemoteHostCredential({
				baseUrl: "https://new-url.example.com/",
				token: "tok-repaired",
				name: "Repaired Box",
				replaceSavedHostId: "h-old",
			});
			expect(setCredential).toHaveBeenCalledWith(
				expect.objectContaining({
					baseUrl: "https://new-url.example.com",
					token: "tok-repaired",
					replaceSavedHostId: "h-old",
					saveToSavedHosts: true,
				}),
			);
			expect(useBotHostStore.getState().hostRostersByKey["remote:h-old"]).toBeUndefined();
			expect(listSavedHosts).toHaveBeenCalled();

			// 3. UX-C11: connect(..., { replaceSavedHostId }) drops replaced host roster cache and forwards replaceSavedHostId.
			setCredential.mockClear();
			useBotHostStore.setState({
				hostRostersByKey: {
					"remote:h-old-2": {
						hostKey: "remote:h-old-2",
						status: "online",
						latencyMs: 12,
						appVersion: null,
						gitCommit: null,
						hostVersion: null,
						backend: "native",
						capabilities: [],
						canSelfUpgrade: false,
						bots: [],
						groups: [],
						loadedAt: 2,
						error: null,
					},
				},
			});
			await useBotHostStore.getState().connect("https://new-url.example.com", "654321", "remote", {
				replaceSavedHostId: "h-old-2",
				name: "Repaired 2",
			});
			expect(setCredential).toHaveBeenCalledWith(
				expect.objectContaining({
					baseUrl: "https://new-url.example.com",
					token: "paired-tok-new",
					replaceSavedHostId: "h-old-2",
				}),
			);
			expect(useBotHostStore.getState().hostRostersByKey["remote:h-old-2"]).toBeUndefined();
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});
});
