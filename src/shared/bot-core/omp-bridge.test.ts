import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcCommand, RpcResponse } from "../rpc-types";
import { normalizePluginToolActionInput, OmpEcosystemBridge } from "./omp-bridge";

function ok(command: RpcCommand["type"], data: unknown): RpcResponse {
	return { type: "response", success: true, command, data };
}

describe("OmpEcosystemBridge", () => {
	let tempDir: string | null = null;

	afterEach(async () => {
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = null;
		}
	});

	it("normalizes omp_plugins tool arguments including add_mcp and inferred MCP itemType", () => {
		expect(
			normalizePluginToolActionInput({
				action: "add_mcp",
				id: "notion",
				transport: "http",
				url: "https://mcp.notion.com/mcp",
			}),
		).toEqual({
			itemType: "mcp",
			action: "add_mcp",
			id: "notion",
			mcpConfig: {
				type: "http",
				url: "https://mcp.notion.com/mcp",
			},
		});

		expect(
			normalizePluginToolActionInput({
				action: "reauth",
				id: "slack",
			}),
		).toEqual({
			itemType: "mcp",
			action: "reauth",
			id: "slack",
		});

		expect(
			normalizePluginToolActionInput({
				action: "install",
				id: "linear@claude-plugins-official",
			}),
		).toEqual({
			itemType: "plugin",
			action: "install",
			id: "linear@claude-plugins-official",
		});
	});

	it("aggregates, deduplicates, and ranks MCP connectors, installed plugins, and marketplace plugins", async () => {
		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "get_mcp_servers") {
				return ok(cmd.type, {
					servers: [
						{
							name: "slack",
							transport: "http",
							status: "connected",
							toolCount: 14,
							enabled: true,
							authed: true,
							authState: "authorized",
							url: "https://mcp.slack.com/mcp",
							scope: "user",
						},
					],
				});
			}
			if (cmd.type === "get_plugins") {
				return ok(cmd.type, {
					plugins: [
						{
							id: "github@claude-plugins-official",
							name: "github",
							marketplace: "claude-plugins-official",
							enabled: true,
							version: "1.2.0",
							scope: "user",
						},
					],
				});
			}
			if (cmd.type === "get_marketplaces") {
				return ok(cmd.type, {
					marketplaces: [{ name: "claude-plugins-official", source: "anthropics/claude-plugins-official" }],
				});
			}
			if (cmd.type === "marketplace_action" && cmd.action === "list_available") {
				return ok(cmd.type, {
					ok: true,
					plugins: [
						{
							name: "github",
							displayName: "GitHub",
							description: "GitHub PRs, issues, and actions",
							installed: true,
							category: "dev",
						},
						{
							name: "linear",
							displayName: "Linear",
							description: "Track Linear issues and cycles",
							installed: false,
							category: "productivity",
						},
					],
				});
			}
			return ok(cmd.type, {});
		});

		const bridge = new OmpEcosystemBridge({ runRpc });
		const all = await bridge.searchConnectors("");
		expect(all.connectedCount).toBe(1);
		expect(all.installedPluginCount).toBe(1);
		expect(all.items.map(i => `${i.itemType}:${i.id}`)).toEqual([
			"mcp:slack",
			"plugin:github@claude-plugins-official",
			"plugin:linear@claude-plugins-official",
		]);

		const linearSearch = await bridge.searchConnectors("linear");
		expect(linearSearch.items).toHaveLength(1);
		expect(linearSearch.items[0]?.id).toBe("linear@claude-plugins-official");
		expect(linearSearch.items[0]?.installed).toBe(false);
	});

	it("installs plugins, binds MCP servers, triggers reauth, and reloads all sidecars", async () => {
		const commands: RpcCommand[] = [];
		const reloadAllSidecars = vi.fn(async () => {});
		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			commands.push(cmd);
			if (cmd.type === "get_mcp_servers") return ok(cmd.type, { servers: [] });
			if (cmd.type === "get_plugins") return ok(cmd.type, { plugins: [] });
			if (cmd.type === "get_marketplaces") return ok(cmd.type, { marketplaces: [] });
			return ok(cmd.type, { ok: true, toolCount: 5 });
		});

		const bridge = new OmpEcosystemBridge({ runRpc, reloadAllSidecars });

		const installRes = await bridge.runConnectorAction({
			itemType: "plugin",
			action: "install",
			id: "linear@claude-plugins-official",
		});
		expect(installRes.ok).toBe(true);
		expect(commands).toContainEqual({
			type: "marketplace_action",
			action: "install",
			plugin: "linear",
			marketplace: "claude-plugins-official",
		});
		expect(reloadAllSidecars).toHaveBeenCalledTimes(1);

		const addRes = await bridge.runConnectorAction({
			itemType: "mcp",
			action: "add_mcp",
			id: "notion",
			mcpConfig: { type: "http", url: "https://mcp.notion.com/mcp" },
		});
		expect(addRes.ok).toBe(true);
		expect(commands).toContainEqual({
			type: "mcp_add",
			name: "notion",
			config: { transport: "http", url: "https://mcp.notion.com/mcp" },
			scope: "user",
		});

		const reauthRes = await bridge.runConnectorAction({
			itemType: "mcp",
			action: "reauth",
			id: "notion",
		});
		expect(reauthRes.ok).toBe(true);
		expect(commands).toContainEqual({ type: "mcp_reauth", name: "notion" });
	});

	it("queries OMP stats, models, global memory, and reads session transcripts safely inside sessionsDir", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bridge-test-"));
		const sessionFile = path.join(tempDir, "demo.jsonl");
		await fs.writeFile(
			sessionFile,
			[
				JSON.stringify({ type: "session", id: "s1", cwd: "/repo" }),
				JSON.stringify({ type: "message", message: { role: "user", content: "Fix the auth bug" } }),
				JSON.stringify({
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: "Patched token refresh." }] },
				}),
			].join("\n"),
			"utf8",
		);

		const fetchStats = vi.fn(async (endpoint: string, params?: Record<string, string>) => ({ endpoint, params }));
		const bridge = new OmpEcosystemBridge({
			runRpc: async cmd => ok(cmd.type, { kind: cmd.type }),
			fetchStats,
			listSessions: async () => [
				{
					id: "s1",
					path: sessionFile,
					cwd: "/repo",
					title: "Fix auth",
					messageCount: 2,
					created: "2026-12-03T00:00:00Z",
					modified: "2026-12-03T00:05:00Z",
					size: 256,
					status: "complete",
					model: "anthropic/claude-sonnet-4-5",
					firstMessage: "Fix the auth bug",
				},
			],
			sessionsDir: tempDir,
		});

		const stats = await bridge.queryUsageStats("costs", 7);
		expect(stats).toEqual({ endpoint: "/api/stats/costs", params: { days: "7" } });

		const sessions = (await bridge.querySessions("list")) as { total: number; sessions: Array<{ id: string }> };
		expect(sessions.total).toBe(1);
		expect(sessions.sessions[0]?.id).toBe("s1");

		const transcript = (await bridge.querySessions("read", { sessionPath: sessionFile })) as {
			turns: Array<{ role: string; text: string }>;
		};
		expect(transcript.turns).toEqual([
			{ role: "user", text: "Fix the auth bug", timestamp: undefined },
			{ role: "assistant", text: "Patched token refresh.", timestamp: undefined },
		]);

		await expect(bridge.querySessions("read", { sessionPath: "/etc/passwd" })).rejects.toThrow(
			/inside the OMP sessions directory/i,
		);
	});
});
