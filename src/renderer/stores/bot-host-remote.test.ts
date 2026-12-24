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
});
