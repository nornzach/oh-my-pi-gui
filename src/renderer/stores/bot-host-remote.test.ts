import { afterEach, describe, expect, it, vi } from "vitest";
import { useBotHostStore } from "./bot-host";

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
			{ name: "Production VPS", replaceSavedHostId: "h-vps" },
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
});
