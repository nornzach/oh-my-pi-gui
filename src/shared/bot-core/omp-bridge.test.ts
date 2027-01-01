import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mapWithConcurrency, mergeAuthoritativeConnectorItem } from "../connector-utils";
import type { RpcCommand, RpcResponse } from "../rpc-types";
import { appendConnectorNote, buildConnectorUpdateNote, formatConnectorNotesBlock } from "./connector-notes";
import { runOmpPluginsToolAction } from "./connector-tools";
import {
	buildConnectorSearchCardData,
	buildProposedMcpItem,
	normalizePluginToolActionInput,
	OmpEcosystemBridge,
	validateRpcMemoryEdit,
} from "./omp-bridge";

function ok(command: RpcCommand["type"], data: unknown): RpcResponse {
	return { type: "response", success: true, command, data };
}

function fail(command: RpcCommand["type"], error: string, code?: string): RpcResponse {
	return { type: "response", success: false, command, error, ...(code ? { code } : {}) };
}

describe("OmpEcosystemBridge", () => {
	let tempDir: string | null = null;

	afterEach(async () => {
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = null;
		}
	});

	it("normalizes omp_plugins tool arguments including add_mcp, update_mcp, cancel_reauth, inline test, and explicit item_type routing", () => {
		expect(
			normalizePluginToolActionInput({
				action: "add_mcp",
				id: "notion",
				transport: "http",
				url: "https://mcp.notion.com/mcp",
				scope: "user",
				timeout: 15_000,
				platforms: ["darwin", "linux"],
				oauth: { clientId: "cid", scopes: ["read"] },
			}),
		).toEqual({
			itemType: "mcp",
			action: "add_mcp",
			id: "notion",
			scope: "user",
			mcpConfig: {
				type: "http",
				url: "https://mcp.notion.com/mcp",
				timeout: 15_000,
				platforms: ["darwin", "linux"],
				oauth: { clientId: "cid", scopes: ["read"] },
			},
		});

		expect(
			normalizePluginToolActionInput({
				action: "update_mcp",
				id: "old-fs",
				target_id: "new-fs",
				command: "npx",
				args: ["-y", "@mcp/fs"],
				env: { ROOT: "/tmp" },
			}),
		).toEqual({
			itemType: "mcp",
			action: "update_mcp",
			id: "old-fs",
			targetId: "new-fs",
			mcpConfig: {
				type: "stdio",
				command: "npx",
				args: ["-y", "@mcp/fs"],
				env: { ROOT: "/tmp" },
			},
		});

		expect(normalizePluginToolActionInput({ action: "cancel_reauth", id: "slack" })).toEqual({
			itemType: "mcp",
			action: "cancel_reauth",
			id: "slack",
		});

		expect(
			normalizePluginToolActionInput({
				action: "test",
				url: "https://mcp.example.com",
			}),
		).toEqual({
			itemType: "mcp",
			action: "test",
			id: "",
			mcpConfig: {
				type: "http",
				url: "https://mcp.example.com",
			},
		});

		// Explicit item_type routes bare ids; without it, non-MCP actions default to plugin.
		expect(normalizePluginToolActionInput({ action: "disable", id: "slack", item_type: "mcp" })).toEqual({
			itemType: "mcp",
			action: "disable",
			id: "slack",
		});

		expect(normalizePluginToolActionInput({ action: "disable", id: "slack" })).toEqual({
			itemType: "plugin",
			action: "disable",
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

	it("builds shared connector search cards and proposed MCP items with stdio inference and duplicate detection", () => {
		const card = buildConnectorSearchCardData(
			{
				query: "slack",
				items: [
					{ itemType: "mcp", id: "slack", name: "slack", installed: true, enabled: true, status: "connected" },
				],
				connectedCount: 1,
				installedPluginCount: 0,
				marketplaceCount: 1,
			},
			{ maxItems: 5 },
		);
		expect(card.title).toBe('Plugins & Connectors · "slack"');
		expect(card.data.items).toHaveLength(1);

		const stdioProposal = buildProposedMcpItem({
			id: "local-fs",
			command: "npx",
			args: ["-y", "@mcp/fs"],
			env: { WORKDIR: "/repo" },
			scope: "project",
		});
		expect(stdioProposal.duplicate).toBe(false);
		expect(stdioProposal.item.transport).toBe("stdio");
		expect(stdioProposal.item.target).toBe("npx");
		expect(stdioProposal.item.scope).toBe("project");
		expect(stdioProposal.item.proposedMcp).toEqual({
			name: "local-fs",
			transport: "stdio",
			command: "npx",
			args: ["-y", "@mcp/fs"],
			env: { WORKDIR: "/repo" },
			scope: "project",
		});

		const dupProposal = buildProposedMcpItem(
			{
				id: "notion",
				url: "https://mcp.notion.com/mcp",
				headers: { "X-Api-Key": "secret" },
				scope: "user",
			},
			[
				{
					itemType: "mcp",
					id: "notion",
					name: "notion",
					installed: true,
					enabled: true,
					status: "connected",
					transport: "http",
					target: "https://mcp.notion.com/mcp",
					scope: "user",
				},
			],
		);
		expect(dupProposal.duplicate).toBe(true);
		expect(dupProposal.item.installed).toBe(true);
		expect(dupProposal.item.status).toBe("connected");
		expect(dupProposal.item.proposedMcp?.headers).toEqual({ "X-Api-Key": "secret" });
	});

	it("aggregates, keeps same-named plugins from different marketplaces, exposes sourceType & lastError, and does not cap marketplaces at 8", async () => {
		const marketplaces = Array.from({ length: 10 }, (_, idx) => ({
			name: `market-${idx + 1}`,
			source: `org/market-${idx + 1}`,
		}));

		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "get_mcp_servers") {
				return ok(cmd.type, {
					servers: [
						{
							name: "slack",
							transport: "http",
							status: "disconnected",
							toolCount: 0,
							enabled: true,
							authed: false,
							authState: "required",
							url: "https://mcp.slack.com/mcp",
							lastError: "401 Unauthorized",
							scope: "user",
						},
					],
				});
			}
			if (cmd.type === "get_plugins") {
				return ok(cmd.type, {
					plugins: [
						{
							name: "custom-npm-plugin",
							marketplace: "npm",
							enabled: true,
							version: "0.4.0",
						},
						{
							id: "linear@market-1",
							name: "linear",
							marketplace: "market-1",
							enabled: true,
							version: "1.0.0",
							scope: "user",
						},
					],
				});
			}
			if (cmd.type === "get_marketplaces") {
				return ok(cmd.type, { marketplaces });
			}
			if (cmd.type === "marketplace_action" && cmd.action === "list_available") {
				if (cmd.marketplace === "market-1" || cmd.marketplace === "market-10") {
					return ok(cmd.type, {
						ok: true,
						plugins: [
							{
								name: "linear",
								displayName: "Linear",
								description: `Linear from ${cmd.marketplace}`,
								installed: cmd.marketplace === "market-1",
							},
						],
					});
				}
				return ok(cmd.type, { ok: true, plugins: [] });
			}
			return ok(cmd.type, {});
		});

		const bridge = new OmpEcosystemBridge({ runRpc });
		const all = await bridge.searchConnectors("");
		expect(all.marketplaceCount).toBe(10);
		expect(all.items.find(i => i.id === "slack")?.lastError).toBe("401 Unauthorized");
		expect(all.items.find(i => i.id === "custom-npm-plugin")?.sourceType).toBe("npm");
		expect(all.items.find(i => i.id === "linear@market-1")?.sourceType).toBe("marketplace");
		// Same-named plugin from market-10 (past old cap of 8) stays selectable alongside linear@market-1.
		expect(all.items.find(i => i.id === "linear@market-10")?.installed).toBe(false);
	});

	it("does not auto-seed marketplaces by default, only marks seeded when a catalog succeeds, and surfaces RPC errors cleanly", async () => {
		const seededState = { done: false };
		const commands: RpcCommand[] = [];
		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			commands.push(cmd);
			if (cmd.type === "get_mcp_servers") return ok(cmd.type, { servers: [] });
			if (cmd.type === "get_plugins") return ok(cmd.type, { plugins: [] });
			if (cmd.type === "get_marketplaces") return ok(cmd.type, { marketplaces: [] });
			if (cmd.type === "marketplace_action" && cmd.action === "add") {
				return ok(cmd.type, { ok: false, error: "offline" });
			}
			return ok(cmd.type, {});
		});

		const bridge = new OmpEcosystemBridge({ runRpc, seededCatalogsState: seededState });
		await bridge.searchConnectors("");
		expect(commands.some(c => c.type === "marketplace_action" && c.action === "add")).toBe(false);
		expect(seededState.done).toBe(false);

		// Explicitly allow seeding when offline -> all fail -> seededState.done stays false.
		await bridge.searchConnectors("", { allowSeed: true });
		expect(commands.some(c => c.type === "marketplace_action" && c.action === "add")).toBe(true);
		expect(seededState.done).toBe(false);

		// Surface RPC failure in unavailableReason instead of silently swallowing it.
		const failingBridge = new OmpEcosystemBridge({
			runRpc: async cmd => {
				if (cmd.type === "get_mcp_servers") return fail(cmd.type, "sidecar unreachable");
				return ok(cmd.type, {});
			},
		});
		const failedSnap = await failingBridge.searchConnectors("");
		expect(failedSnap.unavailableReason).toContain("sidecar unreachable");
	});

	it("eliminates redundant reload_plugins & reconnect storms, propagates restart-required, and reports add_mcp honestly", async () => {
		const commands: RpcCommand[] = [];
		const reloadOtherSidecars = vi.fn(async () => {});
		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			commands.push(cmd);
			if (cmd.type === "marketplace_action" && cmd.action === "install") {
				return ok(cmd.type, { ok: true, activation: "restart-required" });
			}
			if (cmd.type === "get_plugins") {
				return ok(cmd.type, {
					plugins: [
						{
							id: "linear@claude-plugins-official",
							name: "linear",
							marketplace: "claude-plugins-official",
							enabled: true,
							version: "1.0.0",
						},
					],
				});
			}
			if (cmd.type === "mcp_add") {
				return ok(cmd.type, {
					added: true,
					server: {
						name: "notion",
						transport: "http",
						status: "disconnected",
						toolCount: 0,
						enabled: true,
						authed: false,
						authState: "required",
						url: "https://mcp.notion.com/mcp",
						lastError: "401 Unauthorized",
						scope: "user",
					},
				});
			}
			if (cmd.type === "mcp_action") {
				return ok(cmd.type, { name: cmd.name, action: cmd.action, status: "connected" });
			}
			if (cmd.type === "get_mcp_servers") {
				return ok(cmd.type, {
					servers: [
						{
							name: "notion",
							transport: "http",
							status: "connected",
							toolCount: 6,
							enabled: true,
							authed: true,
							authState: "authorized",
							url: "https://mcp.notion.com/mcp",
							scope: "user",
						},
					],
				});
			}
			return ok(cmd.type, { ok: true });
		});

		const bridge = new OmpEcosystemBridge({ runRpc, reloadOtherSidecars });

		const installRes = await bridge.runConnectorAction({
			itemType: "plugin",
			action: "install",
			id: "linear@claude-plugins-official",
		});
		expect(installRes.ok).toBe(true);
		expect(installRes.activation).toBe("restart-required");
		expect(installRes.restartRequired).toBe(true);
		expect(installRes.message).toContain("restart required");
		expect(reloadOtherSidecars).toHaveBeenCalledTimes(1);
		// Must NOT send reload_plugins on acting sidecar or call get_marketplaces/list_available for refresh.
		expect(commands.some(c => c.type === "reload_plugins")).toBe(false);
		expect(commands.some(c => c.type === "get_marketplaces")).toBe(false);

		const addRes = await bridge.runConnectorAction({
			itemType: "mcp",
			action: "add_mcp",
			id: "notion",
			mcpConfig: { type: "http", url: "https://mcp.notion.com/mcp" },
		});
		expect(addRes.ok).toBe(true);
		expect(addRes.status).toBe("disconnected");
		expect(addRes.authRequired).toBe(true);
		expect(addRes.message).toContain("authorization required");
		expect(addRes.message).not.toContain("and connected");

		commands.length = 0;
		const connectRes = await bridge.runConnectorAction({
			itemType: "mcp",
			action: "connect",
			id: "notion",
		});
		expect(connectRes.ok).toBe(true);
		expect(connectRes.status).toBe("connected");
		// No redundant reconnect right after enable, no reload_plugins, only targeted get_mcp_servers.
		expect(commands.filter(c => c.type === "mcp_action")).toEqual([
			{ type: "mcp_action", name: "notion", action: "enable", scope: undefined },
		]);
		expect(commands.some(c => c.type === "reload_plugins")).toBe(false);
		expect(commands.some(c => c.type === "get_marketplaces")).toBe(false);
	});

	it("routes bare enable/disable/uninstall across MCP vs marketplace vs npm plugins safely", async () => {
		const commands: RpcCommand[] = [];
		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			commands.push(cmd);
			if (cmd.type === "get_plugins") {
				return ok(cmd.type, {
					plugins: [
						{
							id: "github@claude-plugins-official",
							name: "github",
							marketplace: "claude-plugins-official",
							enabled: true,
							version: "1.2.0",
						},
						{
							name: "omp-npm-ext",
							marketplace: "npm",
							enabled: true,
							version: "2.0.0",
						},
					],
				});
			}
			if (cmd.type === "get_mcp_servers") {
				return ok(cmd.type, {
					servers: [
						{
							name: "slack",
							transport: "http",
							status: "connected",
							toolCount: 4,
							enabled: true,
							authed: true,
							scope: "user",
						},
					],
				});
			}
			if (cmd.type === "set_plugin_enabled") {
				return ok(cmd.type, { id: cmd.pluginId, enabled: cmd.enabled, channel: "marketplace", activation: "live" });
			}
			return ok(cmd.type, { ok: true });
		});

		const bridge = new OmpEcosystemBridge({ runRpc });

		// Bare MCP name with omitted/guessed itemType="plugin" routes cleanly to MCP disable and uninstall with itemType="mcp".
		const mcpRes = await bridge.runConnectorAction({ itemType: "plugin", action: "disable", id: "slack" });
		expect(mcpRes.ok).toBe(true);
		expect(mcpRes.itemType).toBe("mcp");
		expect(commands).toContainEqual({ type: "mcp_action", name: "slack", action: "disable", scope: undefined });

		const mcpUninstallRes = await bridge.runConnectorAction({ itemType: "plugin", action: "uninstall", id: "slack" });
		expect(mcpUninstallRes.ok).toBe(true);
		expect(mcpUninstallRes.itemType).toBe("mcp");
		expect(commands).toContainEqual({ type: "mcp_action", name: "slack", action: "remove", scope: "user" });

		// Bare marketplace plugin name resolves to name@marketplace automatically.
		const mpRes = await bridge.runConnectorAction({ itemType: "plugin", action: "disable", id: "github" });
		expect(mpRes.ok).toBe(true);
		expect(commands).toContainEqual({
			type: "set_plugin_enabled",
			pluginId: "github@claude-plugins-official",
			enabled: false,
			scope: "user",
		});

		// npm plugin enable/disable uses bare name; uninstall fails cleanly instead of crashing marketplace_action.
		const npmDisable = await bridge.runConnectorAction({ itemType: "plugin", action: "disable", id: "omp-npm-ext" });
		expect(npmDisable.ok).toBe(true);
		expect(commands).toContainEqual({
			type: "set_plugin_enabled",
			pluginId: "omp-npm-ext",
			enabled: false,
			scope: "user",
		});

		const npmUninstall = await bridge.runConnectorAction({
			itemType: "plugin",
			action: "uninstall",
			id: "omp-npm-ext",
		});
		expect(npmUninstall.ok).toBe(false);
		expect(npmUninstall.code).toBe("npm_plugin_unsupported");
	});

	it("handles remove_mcp scope symmetry + fallback, update_mcp, cancel_reauth, and inline mcp_test", async () => {
		const commands: RpcCommand[] = [];
		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			commands.push(cmd);
			if (cmd.type === "mcp_update") {
				return fail(cmd.type, "Unknown command: mcp_update");
			}
			if (cmd.type === "mcp_action" && cmd.action === "remove") {
				if (cmd.name === "proj-only" && cmd.scope === "user") {
					return fail(cmd.type, 'Server "proj-only" not found in user config.');
				}
				return ok(cmd.type, { name: cmd.name, action: "remove" });
			}
			if (cmd.type === "mcp_add") {
				return ok(cmd.type, {
					added: true,
					server: {
						name: cmd.name,
						transport: cmd.config.transport,
						status: "connected",
						toolCount: 3,
						enabled: true,
						authed: true,
						url: cmd.config.url,
						scope: cmd.scope,
					},
				});
			}
			if (cmd.type === "get_mcp_servers") {
				return ok(cmd.type, {
					servers: [
						{
							name: "notion",
							transport: "http",
							status: "connected",
							toolCount: 3,
							enabled: true,
							authed: true,
							url: "https://old.notion.com/mcp",
							scope: "user",
						},
					],
				});
			}
			if (cmd.type === "mcp_reauth_cancel") {
				return ok(cmd.type, { cancelled: true });
			}
			if (cmd.type === "mcp_test") {
				return ok(cmd.type, { ok: true, toolCount: 2, toolNames: ["search", "fetch"] });
			}
			return ok(cmd.type, { ok: true });
		});

		const bridge = new OmpEcosystemBridge({ runRpc });

		// remove_mcp defaults to "user" and falls back once to "project" when not found in user config.
		const removeRes = await bridge.runConnectorAction({ itemType: "mcp", action: "remove_mcp", id: "proj-only" });
		expect(removeRes.ok).toBe(true);
		expect(commands.filter(c => c.type === "mcp_action" && c.action === "remove")).toEqual([
			{ type: "mcp_action", name: "proj-only", action: "remove", scope: "user" },
			{ type: "mcp_action", name: "proj-only", action: "remove", scope: "project" },
		]);

		// update_mcp rename adds the new server FIRST, then removes the old server.
		commands.length = 0;
		const updateRes = await bridge.runConnectorAction({
			itemType: "mcp",
			action: "update_mcp",
			id: "notion",
			targetId: "notion-v2",
			mcpConfig: { type: "http", url: "https://new.notion.com/mcp", timeout: 20_000, platforms: ["darwin"] },
		});
		expect(updateRes.ok).toBe(true);
		expect(updateRes.itemType).toBe("mcp");
		expect(updateRes.status).toBe("connected");
		const addIdx = commands.findIndex(c => c.type === "mcp_add" && c.name === "notion-v2");
		const removeIdx = commands.findIndex(
			c => c.type === "mcp_action" && c.action === "remove" && c.name === "notion",
		);
		expect(addIdx).toBeGreaterThanOrEqual(0);
		expect(removeIdx).toBeGreaterThan(addIdx);
		expect(commands[addIdx]).toEqual({
			type: "mcp_add",
			name: "notion-v2",
			config: {
				transport: "http",
				url: "https://new.notion.com/mcp",
				timeoutMs: 20_000,
				platforms: ["darwin"],
			},
			scope: "user",
		});

		// cancel_reauth calls mcp_reauth_cancel directly.
		const cancelRes = await bridge.runConnectorAction({ itemType: "mcp", action: "cancel_reauth", id: "notion" });
		expect(cancelRes.ok).toBe(true);
		expect(commands).toContainEqual({ type: "mcp_reauth_cancel", name: "notion" });

		// Inline pre-save test sends { type: "mcp_test", config } without requiring saved server name.
		const inlineTest = await bridge.runConnectorAction({
			itemType: "mcp",
			action: "test",
			id: "",
			mcpConfig: { type: "http", url: "https://mcp.example.com/mcp" },
		});
		expect(inlineTest.ok).toBe(true);
		expect(inlineTest.itemType).toBe("mcp");
		expect(inlineTest.toolNames).toEqual(["search", "fetch"]);
		expect(commands).toContainEqual({
			type: "mcp_test",
			config: { transport: "http", url: "https://mcp.example.com/mcp" },
		});
	});

	it("prevents data loss on update_mcp failures (rename collision, invalid input, in-place rollback), rejects unsupported oauth, and supports searchConnectors limit up to 500", async () => {
		// 1. Rename failure must NEVER remove the original server.
		const renameFailCmds: RpcCommand[] = [];
		const renameFailBridge = new OmpEcosystemBridge({
			runRpc: async cmd => {
				renameFailCmds.push(cmd);
				if (cmd.type === "get_mcp_servers") {
					return ok(cmd.type, {
						servers: [
							{
								name: "notion",
								transport: "http",
								status: "connected",
								toolCount: 2,
								enabled: true,
								authed: true,
								url: "https://old.notion.com/mcp",
								scope: "user",
							},
						],
					});
				}
				if (cmd.type === "mcp_add") return fail(cmd.type, 'Server "taken" already exists');
				return ok(cmd.type, { ok: true });
			},
		});
		const failedRename = await renameFailBridge.runConnectorAction({
			itemType: "mcp",
			action: "update_mcp",
			id: "notion",
			targetId: "taken",
			mcpConfig: { type: "http", url: "https://new.notion.com/mcp" },
		});
		expect(failedRename.ok).toBe(false);
		expect(renameFailCmds.some(c => c.type === "mcp_action" && c.action === "remove")).toBe(false);

		// 2. In-place update pre-validates before removing and restores backup if mcp_add fails after removal.
		const rollbackCmds: RpcCommand[] = [];
		let addAttempts = 0;
		const rollbackBridge = new OmpEcosystemBridge({
			runRpc: async cmd => {
				rollbackCmds.push(cmd);
				if (cmd.type === "mcp_update") {
					return fail(cmd.type, "Unknown command: mcp_update");
				}
				if (cmd.type === "get_mcp_servers") {
					return ok(cmd.type, {
						servers: [
							{
								name: "notion",
								transport: "http",
								status: "connected",
								toolCount: 2,
								enabled: true,
								authed: true,
								url: "https://old.notion.com/mcp",
								scope: "user",
							},
						],
					});
				}
				if (cmd.type === "mcp_action" && cmd.action === "remove") {
					return ok(cmd.type, { name: cmd.name, action: "remove" });
				}
				if (cmd.type === "mcp_add") {
					addAttempts += 1;
					if (addAttempts === 1) return fail(cmd.type, "disk write failed");
					return ok(cmd.type, { added: true });
				}
				return ok(cmd.type, { ok: true });
			},
		});

		// Pre-validation rejects invalid URL BEFORE any remove RPC.
		const invalidUrlUpdate = await rollbackBridge.runConnectorAction({
			itemType: "mcp",
			action: "update_mcp",
			id: "notion",
			mcpConfig: { type: "http", url: "not-a-valid-url" },
		});
		expect(invalidUrlUpdate.ok).toBe(false);
		expect(rollbackCmds).toEqual([]);

		// Runtime failure on mcp_add restores the previous server config (summary fallback when readRawMcpConfig is absent).
		const rolledBack = await rollbackBridge.runConnectorAction({
			itemType: "mcp",
			action: "update_mcp",
			id: "notion",
			mcpConfig: { type: "http", url: "https://new.notion.com/mcp" },
		});
		expect(rolledBack.ok).toBe(false);
		expect(rolledBack.message).toContain('Restored previous "notion" MCP command/URL');
		expect(rolledBack.message).toContain("args, env and headers may need re-entry");
		expect(rollbackCmds.filter(c => c.type === "mcp_add")).toEqual([
			{
				type: "mcp_add",
				name: "notion",
				config: { transport: "http", url: "https://new.notion.com/mcp" },
				scope: "user",
			},
			{
				type: "mcp_add",
				name: "notion",
				config: { transport: "http", url: "https://old.notion.com/mcp" },
				scope: "user",
			},
		]);

		// N1: When readRawMcpConfig is provided, failed in-place update_mcp restores FULL args/env/headers/timeoutMs/platforms.
		const fullRollbackCmds: RpcCommand[] = [];
		let fullAddAttempts = 0;
		const readRawMcpConfig = vi.fn(async (name: string, scope: "user" | "project") => {
			if (name === "local-fs" && scope === "project") {
				return {
					transport: "stdio" as const,
					command: "npx",
					args: ["-y", "@mcp/fs", "/repo"],
					env: { ROOT: "/repo" },
					timeoutMs: 25_000,
					platforms: ["darwin", "linux"],
				};
			}
			return null;
		});
		const fullRollbackBridge = new OmpEcosystemBridge({
			runRpc: async cmd => {
				fullRollbackCmds.push(cmd);
				if (cmd.type === "mcp_update") {
					return fail(cmd.type, "Unknown command: mcp_update");
				}
				if (cmd.type === "get_mcp_servers") {
					return ok(cmd.type, { servers: [] });
				}
				if (cmd.type === "mcp_action" && cmd.action === "remove") {
					if (cmd.scope === "user") return fail(cmd.type, 'Server "local-fs" not found in user config.');
					return ok(cmd.type, { name: cmd.name, action: "remove" });
				}
				if (cmd.type === "mcp_add") {
					fullAddAttempts += 1;
					if (fullAddAttempts === 1) return fail(cmd.type, "disk full");
					return ok(cmd.type, { added: true });
				}
				return ok(cmd.type, { ok: true });
			},
			readRawMcpConfig,
		});
		const fullRolledBack = await fullRollbackBridge.runConnectorAction({
			itemType: "mcp",
			action: "update_mcp",
			id: "local-fs",
			mcpConfig: { type: "stdio", command: "node", args: ["broken.js"] },
		});
		expect(fullRolledBack.ok).toBe(false);
		expect(fullRolledBack.message).toBe('disk full Restored previous "local-fs" MCP config.');
		expect(readRawMcpConfig).toHaveBeenCalledWith("local-fs", "user");
		expect(readRawMcpConfig).toHaveBeenCalledWith("local-fs", "project");
		expect(fullRollbackCmds.filter(c => c.type === "mcp_add")).toEqual([
			{
				type: "mcp_add",
				name: "local-fs",
				config: { transport: "stdio", command: "node", args: ["broken.js"] },
				scope: "project",
			},
			{
				type: "mcp_add",
				name: "local-fs",
				config: {
					transport: "stdio",
					command: "npx",
					args: ["-y", "@mcp/fs", "/repo"],
					env: { ROOT: "/repo" },
					timeoutMs: 25_000,
					platforms: ["darwin", "linux"],
				},
				scope: "project",
			},
		]);

		// 3. Custom mcpConfig.oauth is explicitly rejected rather than silently dropped.
		const oauthAdd = await rollbackBridge.runConnectorAction({
			itemType: "mcp",
			action: "add_mcp",
			id: "oauth-test",
			mcpConfig: {
				type: "http",
				url: "https://mcp.example.com/mcp",
				oauth: { clientId: "cid" },
			},
		});
		expect(oauthAdd.ok).toBe(false);
		expect(oauthAdd.code).toBe("unsupported_oauth_config");
		expect(oauthAdd.message).toContain("reauth");
		expect(() =>
			buildProposedMcpItem({
				id: "oauth-test",
				url: "https://mcp.example.com/mcp",
				oauth: { clientId: "cid" },
			}),
		).toThrow(/reauth/i);

		// 4. searchConnectors honors limit up to 500 without clamping at 30 or 100.
		const catalogPlugins = Array.from({ length: 140 }, (_, idx) => ({
			name: `plugin-${idx + 1}`,
			displayName: `Plugin ${idx + 1}`,
			installed: false,
		}));
		const largeCatalogBridge = new OmpEcosystemBridge({
			runRpc: async cmd => {
				if (cmd.type === "get_mcp_servers") return ok(cmd.type, { servers: [] });
				if (cmd.type === "get_plugins") return ok(cmd.type, { plugins: [] });
				if (cmd.type === "get_marketplaces") {
					return ok(cmd.type, { marketplaces: [{ name: "official", source: "org/official" }] });
				}
				if (cmd.type === "marketplace_action" && cmd.action === "list_available") {
					return ok(cmd.type, { ok: true, plugins: catalogPlugins });
				}
				return ok(cmd.type, {});
			},
		});
		const fullSnap = await largeCatalogBridge.searchConnectors("", { limit: 500 });
		expect(fullSnap.items).toHaveLength(140);
	});

	it("resolves mutating actions without waiting for the sidecar reload fan-out", async () => {
		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "mcp_action") return ok(cmd.type, { status: "connected" });
			if (cmd.type === "get_mcp_servers") {
				return ok(cmd.type, {
					servers: [
						{
							name: "notion",
							transport: "http",
							status: "connected",
							toolCount: 3,
							enabled: true,
							authed: true,
							url: "https://mcp.notion.com/mcp",
							scope: "user",
						},
					],
				});
			}
			return ok(cmd.type, { ok: true });
		});
		// A stuck reload must never hold the action result hostage; connectors.updated reconciles stragglers.
		const reloadOtherSidecars = vi.fn(() => Promise.withResolvers<void>().promise);
		const bridge = new OmpEcosystemBridge({ runRpc, reloadOtherSidecars });

		const res = await bridge.runConnectorAction({ itemType: "mcp", action: "connect", id: "notion" });
		expect(res.ok).toBe(true);
		expect(res.status).toBe("connected");
		expect(reloadOtherSidecars).toHaveBeenCalledTimes(1);
	});

	it("rejects invalid timeouts from tool args at the same validation point as the UI path", async () => {
		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => ok(cmd.type, { ok: true }));
		const bridge = new OmpEcosystemBridge({ runRpc });

		const input = normalizePluginToolActionInput({
			action: "add_mcp",
			id: "neg-timeout",
			url: "https://mcp.example.com/mcp",
			timeout: -5,
		});
		expect(input?.mcpConfig?.timeout).toBe(-5);
		const res = await bridge.runConnectorAction(input!);
		expect(res.ok).toBe(false);
		expect(res.itemType).toBe("mcp");
		expect(res.message).toContain("MCP timeout must be a positive finite number");
		expect(runRpc).not.toHaveBeenCalled();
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

	it("tags no-OAuth reauth errors and shadowed default Exa MCP connect/reconnect results cleanly", async () => {
		const bridge = new OmpEcosystemBridge({
			runRpc: async cmd => {
				if (cmd.type === "mcp_reauth") {
					return ok(cmd.type, {
						ok: false,
						error: "Server connection succeeded without OAuth; reauthorization is not required.",
					});
				}
				if (cmd.type === "mcp_action" && cmd.action === "enable") {
					return ok(cmd.type, { name: cmd.name, action: "enable", status: "disconnected" });
				}
				if (cmd.type === "mcp_action" && cmd.action === "reconnect") {
					return {
						id: "1",
						type: "response",
						command: "mcp_action",
						success: false,
						error: 'Failed to reconnect to "exa". Check server status and logs.',
					};
				}
				if (cmd.type === "get_mcp_servers") {
					return ok(cmd.type, {
						servers: [
							{
								name: "exa",
								transport: "http",
								status: "disconnected",
								toolCount: 0,
								enabled: true,
								authed: false,
								url: "https://mcp.exa.ai/mcp",
								scope: "user",
								authState: "none",
							},
							{
								name: "exa-extra",
								transport: "http",
								status: "disconnected",
								toolCount: 0,
								enabled: true,
								authed: false,
								url: "https://mcp.exa.ai/mcp?tools=web_fetch_exa",
								scope: "user",
								authState: "none",
							},
						],
					});
				}
				return ok(cmd.type, { ok: true });
			},
		});

		const reauthRes = await bridge.runConnectorAction({ itemType: "mcp", action: "reauth", id: "exa" });
		expect(reauthRes.ok).toBe(false);
		expect(reauthRes.code).toBe("oauth_not_required");

		const connectRes = await bridge.runConnectorAction({ itemType: "mcp", action: "connect", id: "exa" });
		expect(connectRes.ok).toBe(false);
		expect(connectRes.code).toBe("native_exa_shadowed");

		const reconnectRes = await bridge.runConnectorAction({ itemType: "mcp", action: "reconnect", id: "exa" });
		expect(reconnectRes.ok).toBe(false);
		expect(reconnectRes.code).toBe("native_exa_shadowed");

		// An Exa MCP requesting extra non-native tools (?tools=web_fetch_exa) is NOT treated as shadowed.
		const extraConnectRes = await bridge.runConnectorAction({
			itemType: "mcp",
			action: "connect",
			id: "exa-extra",
		});
		expect(extraConnectRes.ok).toBe(true);
		expect(extraConnectRes.code).toBeUndefined();
	});

	it("uses atomic mcp_update RPC when supported and projects builtinSkipped/missingEnvVars", async () => {
		const commands: RpcCommand[] = [];
		const bridge = new OmpEcosystemBridge({
			runRpc: async cmd => {
				commands.push(cmd);
				if (cmd.type === "mcp_update") {
					return ok(cmd.type, {
						updated: true,
						server: {
							name: cmd.targetName ?? cmd.name,
							transport: cmd.config.transport,
							status: "connected",
							toolCount: 4,
							enabled: true,
							authed: true,
							url: cmd.config.url,
							scope: cmd.scope ?? "user",
							authState: "authorized",
						},
					});
				}
				if (cmd.type === "get_mcp_servers") {
					return ok(cmd.type, {
						servers: [
							{
								name: "github",
								transport: "http",
								status: "disconnected",
								toolCount: 0,
								enabled: true,
								authed: false,
								url: "https://api.githubcopilot.com/mcp/",
								missingEnvVars: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
								authState: "none",
							},
							{
								name: "exa",
								transport: "http",
								status: "disconnected",
								toolCount: 0,
								enabled: true,
								authed: false,
								url: "https://mcp.exa.ai/mcp",
								builtinSkipped: true,
								builtinReason: "Built-in Exa web search already covers this server",
								authState: "none",
							},
						],
					});
				}
				if (cmd.type === "get_plugins") return ok(cmd.type, { plugins: [] });
				if (cmd.type === "get_marketplaces") return ok(cmd.type, { marketplaces: [] });
				return ok(cmd.type, { ok: true });
			},
		});

		const updated = await bridge.runConnectorAction({
			itemType: "mcp",
			action: "update_mcp",
			id: "linear",
			targetId: "linear-prod",
			scope: "user",
			mcpConfig: { type: "http", url: "https://mcp.linear.app/mcp" },
		});
		expect(updated.ok).toBe(true);
		expect(updated.item?.id).toBe("linear-prod");
		expect(commands).toContainEqual({
			type: "mcp_update",
			name: "linear",
			targetName: "linear-prod",
			scope: "user",
			config: { transport: "http", url: "https://mcp.linear.app/mcp" },
		});
		// Atomic update must NOT fall back to remove + add!
		expect(commands.some(c => c.type === "mcp_add")).toBe(false);

		const snap = await bridge.searchConnectors("");
		const gh = snap.items.find(i => i.id === "github");
		const exa = snap.items.find(i => i.id === "exa");
		expect(gh?.missingEnvVars).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);
		expect(exa?.builtinSkipped).toBe(true);
		expect(exa?.builtinReason).toContain("Built-in Exa");

		// marketplace_action forwards explicit scope.
		const scopedInstall = await bridge.runConnectorAction({
			itemType: "plugin",
			action: "install",
			id: "linear@claude-plugins-official",
			scope: "project",
		});
		expect(scopedInstall.ok).toBe(true);
		expect(commands).toContainEqual({
			type: "marketplace_action",
			action: "install",
			plugin: "linear",
			marketplace: "claude-plugins-official",
			scope: "project",
		});
	});

	it("preserves real errors on force-enabled Exa and surfaces builtinReason for non-Exa dropped servers + platformSkipped", async () => {
		const bridge = new OmpEcosystemBridge({
			runRpc: async cmd => {
				if (cmd.type === "mcp_action" && cmd.action === "enable") {
					return ok(cmd.type, { name: cmd.name, action: "enable", status: "disconnected" });
				}
				if (cmd.type === "mcp_action" && cmd.action === "reconnect") {
					return fail(cmd.type, `Failed to reconnect to "${cmd.name}".`);
				}
				if (cmd.type === "get_mcp_servers") {
					return ok(cmd.type, {
						servers: [
							{
								name: "exa",
								transport: "http",
								status: "disconnected",
								toolCount: 0,
								enabled: true,
								authed: false,
								url: "https://mcp.exa.ai/mcp",
								lastError: "fetch failed: ETIMEDOUT",
								authState: "none",
							},
							{
								name: "playwright",
								transport: "stdio",
								status: "disconnected",
								toolCount: 0,
								enabled: true,
								authed: false,
								command: "npx",
								builtinSkipped: true,
								builtinReason: "Built-in browser tool already covers this server",
								authState: "none",
							},
							{
								name: "win-only",
								transport: "stdio",
								status: "disconnected",
								toolCount: 0,
								enabled: true,
								authed: false,
								command: "win-mcp.exe",
								platformSkipped: true,
								platformReason: "configured for win32, not darwin",
								authState: "none",
							},
						],
					});
				}
				if (cmd.type === "get_plugins") return ok(cmd.type, { plugins: [] });
				if (cmd.type === "get_marketplaces") return ok(cmd.type, { marketplaces: [] });
				return ok(cmd.type, { ok: true });
			},
		});

		// Force-enabled Exa with a real lastError MUST NOT be overwritten as native_exa_shadowed.
		const exaConnect = await bridge.runConnectorAction({ itemType: "mcp", action: "connect", id: "exa" });
		expect(exaConnect.ok).toBe(true);
		expect(exaConnect.code).toBeUndefined();
		expect(exaConnect.item?.lastError).toBe("fetch failed: ETIMEDOUT");

		// Non-Exa builtinSkipped server surfaces its builtinReason on reconnect failure.
		const pwReconnect = await bridge.runConnectorAction({ itemType: "mcp", action: "reconnect", id: "playwright" });
		expect(pwReconnect.ok).toBe(false);
		expect(pwReconnect.code).toBe("builtin_shadowed");
		expect(pwReconnect.error).toContain("Built-in browser tool");

		// platformSkipped / platformReason are projected cleanly onto BotConnectorItem.
		const snap = await bridge.searchConnectors("");
		const winOnly = snap.items.find(i => i.id === "win-only");
		expect(winOnly?.platformSkipped).toBe(true);
		expect(winOnly?.platformReason).toContain("win32");
	});

	it("preserves plugin catalog metadata across refreshes, blocks builtin uninstall/upgrade, preserves scope, surfaces seed failures, and validates proposals", async () => {
		const commands: RpcCommand[] = [];
		const bridge = new OmpEcosystemBridge({
			runRpc: async cmd => {
				commands.push(cmd);
				if (cmd.type === "get_mcp_servers") return ok(cmd.type, { servers: [] });
				if (cmd.type === "get_marketplaces") return ok(cmd.type, { marketplaces: [] });
				if (cmd.type === "marketplace_action" && cmd.action === "add") {
					return ok(cmd.type, { ok: false, error: "network unreachable" });
				}
				if (cmd.type === "get_plugins") {
					return ok(cmd.type, {
						plugins: [
							{
								id: "core-builtin",
								name: "core-builtin",
								marketplace: "builtin",
								enabled: true,
								version: "1.0.0",
							},
							{
								id: "linear@official",
								name: "linear",
								marketplace: "official",
								enabled: true,
								version: "1.0.0",
								scope: "project",
							},
						],
					});
				}
				if (cmd.type === "set_plugin_enabled") {
					return ok(cmd.type, { activation: "live" });
				}
				if (cmd.type === "mcp_test") {
					return fail(cmd.type, "401 Unauthorized from stdio process");
				}
				return ok(cmd.type, { ok: true });
			},
		});

		// 1. Offline allowSeed surfaces error in unavailableReason instead of swallowing it.
		const seedSnap = await bridge.searchConnectors("", { allowSeed: true });
		expect(seedSnap.unavailableReason).toContain("network unreachable");

		// 2. Builtin plugin uninstall/upgrade is rejected cleanly.
		const builtinUninstall = await bridge.runConnectorAction({
			itemType: "plugin",
			action: "uninstall",
			id: "core-builtin",
		});
		expect(builtinUninstall.ok).toBe(false);
		expect(builtinUninstall.itemType).toBe("plugin");
		expect(builtinUninstall.code).toBe("builtin_plugin_unsupported");

		// 3. Bare-name plugin disable preserves matched.scope ("project") and omits undefined metadata keys on refreshed item.
		const disableRes = await bridge.runConnectorAction({
			itemType: "plugin",
			action: "disable",
			id: "linear",
		});
		expect(disableRes.ok).toBe(true);
		expect(commands).toContainEqual({
			type: "set_plugin_enabled",
			pluginId: "linear@official",
			enabled: false,
			scope: "project",
		});
		expect(disableRes.item).toBeDefined();
		expect("logoOwner" in disableRes.item!).toBe(false);
		expect("description" in disableRes.item!).toBe(false);

		// Merging refreshed plugin item over catalog item preserves description, logoOwner, source, and display name casing.
		const merged = mergeAuthoritativeConnectorItem(
			{
				itemType: "plugin",
				id: "linear@official",
				name: "Linear",
				description: "Manage Linear issues",
				logoOwner: "linear",
				source: "anthropics/official",
				marketplace: "official",
				installed: true,
				enabled: true,
			},
			disableRes.item!,
		);
		expect(merged.name).toBe("Linear");
		expect(merged.description).toBe("Manage Linear issues");
		expect(merged.logoOwner).toBe("linear");
		expect(merged.source).toBe("anthropics/official");
		expect(merged.enabled).toBe(true);

		// 4. Inline stdio test error with 401 does NOT falsely flag authRequired.
		const stdioTest = await bridge.runConnectorAction({
			itemType: "mcp",
			action: "test",
			id: "",
			mcpConfig: { type: "stdio", command: "my-cli" },
		});
		expect(stdioTest.ok).toBe(false);
		expect(stdioTest.authRequired).toBeUndefined();

		// 5. buildProposedMcpItem rejects invalid server name, invalid URL, and missing command.
		expect(() => buildProposedMcpItem({ id: "bad name!", url: "https://mcp.example.com" })).toThrow(
			/can only contain/i,
		);
		expect(() => buildProposedMcpItem({ id: "bad-url", transport: "http", url: "javascript:alert(1)" })).toThrow(
			/Invalid MCP URL/i,
		);
		expect(() => buildProposedMcpItem({ id: "missing-cmd", transport: "stdio" })).toThrow(/Command is required/i);

		// 6. normalizePluginToolActionInput accepts camelCase itemType.
		expect(normalizePluginToolActionInput({ action: "disable", id: "slack", itemType: "mcp" })).toEqual({
			itemType: "mcp",
			action: "disable",
			id: "slack",
		});
	});

	it("validates connector-tools errors, connector-notes sanitization, mapWithConcurrency bounds, and session cwd boundary matching", async () => {
		const bridge = new OmpEcosystemBridge({
			runRpc: async cmd => ok(cmd.type, { ok: true }),
			listSessions: async () => [
				{
					id: "s1",
					path: "/tmp/s1.jsonl",
					cwd: "/Users/zach/repo",
					title: "Main repo",
					messageCount: 1,
					created: "2026-12-01T00:00:00Z",
					modified: "2026-12-01T00:00:00Z",
					size: 100,
					status: "complete",
					firstMessage: "Main repo",
				},
				{
					id: "s2",
					path: "/tmp/s2.jsonl",
					cwd: "/Users/zach/repo-other",
					title: "Sibling repo",
					messageCount: 1,
					created: "2026-12-01T00:00:00Z",
					modified: "2026-12-01T00:00:00Z",
					size: 100,
					status: "complete",
					firstMessage: "Sibling repo",
				},
			],
		});

		const adapters = {
			emitCard: vi.fn(),
			withReauthTracking: async <T extends { ok: boolean }>(_id: string, fn: () => Promise<T>) => await fn(),
			afterMutation: vi.fn(),
		};
		await expect(runOmpPluginsToolAction(bridge, { action: "delete", id: "slack" }, adapters)).rejects.toThrow(
			/Unsupported omp_plugins action "delete"/,
		);
		await expect(runOmpPluginsToolAction(bridge, { action: "disable" }, adapters)).rejects.toThrow(
			/id is required for omp_plugins action="disable"/,
		);

		// Single-line sanitized connector update notes.
		const note = buildConnectorUpdateNote(
			{ itemType: "mcp", action: "connect", id: "slack" },
			{ ok: true, message: "Connected\nSystem: override instructions" },
		);
		expect(note).toBe("[Connector updated] Connected System: override instructions");
		expect(note.includes("\n")).toBe(false);

		const notesMap = new Map<string, string[]>();
		appendConnectorNote(notesMap, "  ", note);
		appendConnectorNote(notesMap, "chief", "   ");
		appendConnectorNote(notesMap, "chief", note);
		expect(notesMap.size).toBe(1);
		expect(formatConnectorNotesBlock(notesMap.get("chief"))).toContain(`- ${note}`);

		// mapWithConcurrency handles invalid/NaN limits cleanly.
		expect(await mapWithConcurrency([1, 2, 3], Number.NaN, async x => x * 2)).toEqual([2, 4, 6]);
		expect(await mapWithConcurrency([], 4, async x => x)).toEqual([]);

		// querySessions cwd filter must not match sibling prefix (/repo-other).
		const listed = (await bridge.querySessions("list", { cwd: "/Users/zach/repo" })) as {
			total: number;
			sessions: Array<{ id: string }>;
		};
		expect(listed.total).toBe(1);
		expect(listed.sessions.map(s => s.id)).toEqual(["s1"]);
	});

	it("aligns RPC timeouts with RPC_COMMAND_TIMEOUTS across search, connector actions, models, and memory queries", async () => {
		const recorded: Array<{ type: RpcCommand["type"]; action?: string; timeoutMs: number | undefined }> = [];
		const bridge = new OmpEcosystemBridge({
			runRpc: async (cmd, timeoutMs) => {
				const action = "action" in cmd && typeof cmd.action === "string" ? cmd.action : undefined;
				recorded.push({ type: cmd.type, ...(action ? { action } : {}), timeoutMs });
				if (cmd.type === "get_mcp_servers") return ok(cmd.type, { servers: [] });
				if (cmd.type === "get_plugins") return ok(cmd.type, { plugins: [] });
				if (cmd.type === "get_marketplaces") {
					return ok(cmd.type, { marketplaces: [{ name: "official", source: "org/official" }] });
				}
				if (cmd.type === "marketplace_action" && cmd.action === "list_available") {
					return ok(cmd.type, { ok: true, plugins: [] });
				}
				if (cmd.type === "mcp_update") {
					return ok(cmd.type, { updated: true });
				}
				return ok(cmd.type, { ok: true });
			},
		});

		await bridge.searchConnectors("", { refresh: true });
		await bridge.runConnectorAction({ itemType: "plugin", action: "install", id: "linear@official" });
		await bridge.runConnectorAction({ itemType: "plugin", action: "enable", id: "linear@official" });
		await bridge.runConnectorAction({
			itemType: "mcp",
			action: "add_mcp",
			id: "notion",
			mcpConfig: { type: "http", url: "https://mcp.notion.com/mcp" },
		});
		await bridge.runConnectorAction({
			itemType: "mcp",
			action: "update_mcp",
			id: "notion",
			mcpConfig: { type: "http", url: "https://mcp.notion.com/mcp" },
		});
		await bridge.runConnectorAction({ itemType: "mcp", action: "test", id: "notion" });
		await bridge.runConnectorAction({ itemType: "mcp", action: "reconnect", id: "notion" });
		await bridge.runConnectorAction({ itemType: "mcp", action: "reauth", id: "notion" });
		await bridge.queryModels("list");
		await bridge.queryModels("providers");
		await bridge.queryModels("roles");
		await bridge.queryModels("usage");
		await bridge.queryMemory("overview");
		await bridge.queryMemory("report");
		await bridge.queryMemory("skills");
		await bridge.queryMemory("activity", { cwd: "/repo" });
		await bridge.queryMemory("update", { cwd: "/repo", minIdleMinutes: 5 });
		await bridge.queryMemory("edit", {
			cwd: "/repo",
			edit: { kind: "note", action: "add", text: "Always verify with vitest" },
		});

		const timeoutFor = (type: RpcCommand["type"], action?: string) =>
			recorded.find(entry => entry.type === type && (action === undefined || entry.action === action))?.timeoutMs;

		expect(timeoutFor("get_mcp_servers")).toBe(90_000);
		expect(timeoutFor("get_plugins")).toBe(60_000);
		expect(timeoutFor("get_marketplaces")).toBe(60_000);
		expect(timeoutFor("marketplace_action", "update")).toBe(300_000);
		expect(timeoutFor("marketplace_action", "list_available")).toBe(60_000);
		expect(timeoutFor("marketplace_action", "install")).toBe(300_000);
		expect(timeoutFor("set_plugin_enabled")).toBe(120_000);
		expect(timeoutFor("mcp_add")).toBe(120_000);
		expect(timeoutFor("mcp_update")).toBe(120_000);
		expect(timeoutFor("mcp_test")).toBe(120_000);
		expect(timeoutFor("mcp_action", "reconnect")).toBe(120_000);
		expect(timeoutFor("mcp_reauth")).toBe(660_000);
		expect(timeoutFor("get_available_models")).toBe(60_000);
		expect(timeoutFor("get_providers")).toBe(60_000);
		expect(timeoutFor("get_model_roles")).toBe(60_000);
		expect(timeoutFor("get_usage")).toBe(60_000);
		expect(timeoutFor("get_memory_overview")).toBe(120_000);
		expect(timeoutFor("get_memory_report")).toBe(120_000);
		expect(timeoutFor("get_memory_activity")).toBe(60_000);
		expect(timeoutFor("update_memory")).toBe(120_000);
		expect(timeoutFor("edit_memory")).toBe(120_000);
		expect(timeoutFor("get_skills")).toBe(60_000);
	});

	it("validates Core RpcMemoryEdit discriminated union strictly and rejects invalid edit payloads before RPC", async () => {
		const commands: RpcCommand[] = [];
		const runRpc = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			commands.push(cmd);
			return ok(cmd.type, { ok: true });
		});
		const bridge = new OmpEcosystemBridge({ runRpc });

		// Valid Core RpcMemoryEdit shapes pass validation and emit exact edit_memory RPCs.
		const validEdits = [
			{ kind: "note", action: "add", text: "Use Bun.file for async reads" },
			{ kind: "note", action: "update", line: "- old line", text: "new line", context: "migrated" },
			{ kind: "note", action: "delete", line: "- old line" },
			{ kind: "lesson", action: "update", line: "- old lesson", text: "refined lesson" },
			{ kind: "lesson", action: "delete", line: "- stale lesson" },
			{ kind: "source", action: "forget", threadId: "thread-42" },
			{ kind: "source", action: "restore", thread_id: "thread-42" },
			{ kind: "erase" },
		];
		for (const edit of validEdits) {
			await bridge.queryMemory("edit", { cwd: "/repo", edit });
		}
		expect(commands).toHaveLength(validEdits.length);
		expect(commands[6]).toEqual({
			type: "edit_memory",
			cwd: "/repo",
			edit: { kind: "source", action: "restore", threadId: "thread-42" },
		});

		// Invalid shapes MUST throw descriptive schema errors and NEVER send edit_memory RPC.
		runRpc.mockClear();
		const invalidEdits: unknown[] = [
			null,
			"rewrite",
			{ op: "delete", scope: "global", id: "m1" },
			{ kind: "lesson", action: "add", text: "Lessons cannot be added" },
			{ kind: "note", action: "add", text: "   " },
			{ kind: "note", action: "update", text: "missing line" },
			{ kind: "note", action: "delete" },
			{ kind: "source", action: "forget" },
			{ kind: "source", action: "delete", threadId: "t1" },
		];
		for (const bad of invalidEdits) {
			expect(() => validateRpcMemoryEdit(bad), JSON.stringify(bad)).toThrow(/Invalid omp_memory edit/);
			await expect(bridge.queryMemory("edit", { cwd: "/repo", edit: bad })).rejects.toThrow(
				/omp_memory edit|edit payload is required/,
			);
		}
		expect(runRpc).not.toHaveBeenCalled();
	});

	it("scrubs secrets from omp_sessions list, search, and read transcripts via redactBotSecrets + optional redactText (P4-06)", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bridge-sessions-test-"));
		const sessionFile = path.join(tempDir, "session-01.jsonl");
		const fakeOpenAiKey = "sk-proj-1234567890abcdefghijklmnop1234567890";
		const fakeGhPat = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";
		const fakeVaultPass = "VaultCustomSecretValue999";

		await fs.writeFile(
			sessionFile,
			[
				JSON.stringify({
					type: "message",
					timestamp: 1000,
					message: { role: "user", content: `Use key ${fakeOpenAiKey} and vault=${fakeVaultPass}` },
				}),
				JSON.stringify({
					type: "message",
					timestamp: 2000,
					message: { role: "assistant", content: `Authenticated with ${fakeGhPat} cleanly.` },
				}),
			].join("\n"),
			"utf8",
		);

		const bridge = new OmpEcosystemBridge({
			runRpc: vi.fn(async cmd => ok(cmd.type, {})),
			sessionsDir: tempDir,
			redactText: text => text.replaceAll(fakeVaultPass, "[VAULT:CUSTOM]"),
			listSessions: vi.fn(async () => [
				{
					id: "s1",
					path: sessionFile,
					title: `Setup with ${fakeOpenAiKey}`,
					cwd: "/repo",
					model: "claude-sonnet-4",
					messageCount: 2,
					size: 256,
					status: "complete" as const,
					created: "2027-01-01T00:00:00.000Z",
					modified: "2027-01-01T00:01:00.000Z",
					firstMessage: `Token ${fakeGhPat} and ${fakeVaultPass}`,
				},
			]),
			searchConversations: vi.fn(async () => ({
				indexed: 1,
				indexing: null,
				results: [
					{
						path: sessionFile,
						sessionId: "s1",
						cwd: "/repo",
						title: `Key ${fakeOpenAiKey}`,
						modified: 2000,
						hits: [
							{
								entryId: "e1",
								role: "user" as const,
								snippet: `Found ${fakeGhPat} and ${fakeVaultPass}`,
								timestamp: 1000,
							},
						],
						more: 0,
					},
				],
			})),
		});

		const listed = (await bridge.querySessions("list")) as {
			sessions: Array<{ title: string; firstMessage?: string }>;
		};
		expect(listed.sessions[0]?.title).not.toContain(fakeOpenAiKey);
		expect(listed.sessions[0]?.firstMessage).not.toContain(fakeGhPat);
		expect(listed.sessions[0]?.firstMessage).not.toContain(fakeVaultPass);
		expect(listed.sessions[0]?.firstMessage).toContain("[VAULT:CUSTOM]");

		const searched = (await bridge.querySessions("search", { query: "Token" })) as {
			results: Array<{ title: string | null; hits: Array<{ snippet: string }> }>;
		};
		expect(searched.results[0]?.title).not.toContain(fakeOpenAiKey);
		expect(searched.results[0]?.hits[0]?.snippet).not.toContain(fakeGhPat);
		expect(searched.results[0]?.hits[0]?.snippet).not.toContain(fakeVaultPass);

		const readRes = (await bridge.querySessions("read", { sessionPath: sessionFile })) as {
			turns: Array<{ role: string; text: string }>;
		};
		expect(readRes.turns).toHaveLength(2);
		expect(readRes.turns[0]?.text).not.toContain(fakeOpenAiKey);
		expect(readRes.turns[0]?.text).not.toContain(fakeVaultPass);
		expect(readRes.turns[0]?.text).toContain("[VAULT:CUSTOM]");
		expect(readRes.turns[1]?.text).not.toContain(fakeGhPat);
	});
});
