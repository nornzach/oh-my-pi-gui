/**
 * Tests for the extensions window: closed-state rendering plus the pure
 * filtering, path-shortening, hook-grouping, and status-variant contracts
 * that drive the Hooks/MCP/Commands tabs. (Open-state SSR assertions are not
 * viable: react-dom/server renders createPortal children as empty in this
 * repo's test environment.)
 */

import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AvailableCommand, RpcHookInfo, RpcMcpServerInfo, RpcSkillInfo } from "../../../shared/rpc-types";
import { shortenPath } from "../../lib/format";
import { I18nProvider } from "../../lib/i18n";
import { resetTabRoute } from "../../lib/tab-routing";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import {
	ExtensionSettingsPage,
	ExtensionsPanel,
	filterList,
	groupCommandsBySource,
	groupHooksByTool,
	hookPhase,
	hookTool,
	isCustomCommand,
} from "./ExtensionsPanel";
import { MCP_STATUS_VARIANT } from "./mcp/McpServerCard";

const { document, window, Event, HTMLElement, Node, Element } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, { document, window, Event, HTMLElement, Node, Element, IS_REACT_ACT_ENVIRONMENT: true });
(window as unknown as Record<string, unknown>).setTimeout = setTimeout;
(window as unknown as Record<string, unknown>).clearTimeout = clearTimeout;

function skill(partial: Partial<RpcSkillInfo> & { name: string }): RpcSkillInfo {
	return {
		description: "",
		source: "native:project",
		enabled: true,
		location: "/tmp/x",
		provider: "native",
		providerName: "OMP",
		level: "project",
		managed: false,
		hidden: false,
		...partial,
	};
}

function hook(partial: Partial<RpcHookInfo> & { id: string; event: string }): RpcHookInfo {
	return { name: partial.id, enabled: true, source: "claude", path: "/tmp/hook.sh", ...partial };
}

function command(partial: Partial<AvailableCommand> & { name: string }): AvailableCommand {
	return { description: "", ...partial };
}

describe("ExtensionsPanel closed state", () => {
	it("renders nothing while closed", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<ExtensionsPanel onClose={() => {}} open={false} />
			</I18nProvider>,
		);
		expect(html).toBe("");
	});
});

describe("filterList", () => {
	const skills = [
		skill({ name: "agent-reach", description: "Research the internet", source: "native:project" }),
		skill({ name: "hatch-pet", description: "Create pixel pets", source: "claude:user" }),
	];

	it("returns the input untouched for blank queries", () => {
		expect(filterList(skills, "  ", s => [s.name])).toBe(skills);
	});

	it("matches case-insensitively across any of the row's fields", () => {
		expect(filterList(skills, "REACH", s => [s.name]).map(s => s.name)).toEqual(["agent-reach"]);
		expect(filterList(skills, "pixel", s => [s.name, s.description]).map(s => s.name)).toEqual(["hatch-pet"]);
		expect(filterList(skills, "claude:", s => [s.name, s.source]).map(s => s.name)).toEqual(["hatch-pet"]);
	});

	it("drops every row when nothing matches", () => {
		expect(filterList(skills, "zzz", s => [s.name, s.description, s.source])).toEqual([]);
	});

	it("treats null data as no rows", () => {
		expect(filterList(null, "x", (s: RpcSkillInfo) => [s.name])).toEqual([]);
	});
});

describe("shortenPath", () => {
	it("collapses macOS and Linux home prefixes to ~", () => {
		expect(shortenPath("/Users/zach/.omp/skills/foo/SKILL.md")).toBe("~/.omp/skills/foo/SKILL.md");
		expect(shortenPath("/home/zach/.config/hook.sh")).toBe("~/.config/hook.sh");
	});

	it("leaves non-home paths untouched", () => {
		expect(shortenPath("/tmp/hook.sh")).toBe("/tmp/hook.sh");
	});

	it("middle-truncates very long paths", () => {
		const long = `/Users/zach/${"deep/".repeat(20)}SKILL.md`;
		const out = shortenPath(long);
		expect(out.length).toBeLessThanOrEqual(56);
		expect(out).toContain("…");
		expect(out.startsWith("~/deep/")).toBe(true);
		expect(out.endsWith("SKILL.md")).toBe(true);
	});
});

describe("hook event parsing", () => {
	it("splits phase and tool on the first colon", () => {
		expect(hookPhase("pre:bash")).toBe("pre");
		expect(hookTool("pre:bash")).toBe("bash");
		expect(hookPhase("post:*")).toBe("post");
		expect(hookTool("post:*")).toBe("*");
	});

	it("handles events with no separator", () => {
		expect(hookPhase("sessionStart")).toBe("sessionStart");
		expect(hookTool("sessionStart")).toBe("");
	});
});

describe("groupHooksByTool", () => {
	it("buckets by event tool, sorts groups A–Z, and preserves row order within a group", () => {
		const groups = groupHooksByTool([
			hook({ id: "h1", event: "pre:bash" }),
			hook({ id: "h2", event: "post:read" }),
			hook({ id: "h3", event: "post:bash" }),
			hook({ id: "h4", event: "pre:*" }),
		]);
		expect(groups.map(([tool]) => tool)).toEqual(["*", "bash", "read"]);
		const bash = groups.find(([tool]) => tool === "bash");
		expect(bash?.[1].map(h => h.id)).toEqual(["h1", "h3"]);
	});

	it("falls back to the * bucket for events with no tool part", () => {
		const groups = groupHooksByTool([hook({ id: "h1", event: "sessionStart" })]);
		expect(groups.map(([tool]) => tool)).toEqual(["*"]);
	});
});

describe("MCP_STATUS_VARIANT", () => {
	it("maps every connection status to the spec'd badge color", () => {
		expect(MCP_STATUS_VARIANT.connected).toBe("success");
		expect(MCP_STATUS_VARIANT.connecting).toBe("info");
		expect(MCP_STATUS_VARIANT.disconnected).toBe("muted");
	});
});

describe("isCustomCommand", () => {
	it("excludes only builtin commands", () => {
		expect(isCustomCommand(command({ name: "mcp", source: "builtin" }))).toBe(false);
		expect(isCustomCommand(command({ name: "review", source: "file" }))).toBe(true);
		expect(isCustomCommand(command({ name: "deploy", source: "custom" }))).toBe(true);
		expect(isCustomCommand(command({ name: "mcp:docs", source: "mcp_prompt" }))).toBe(true);
	});

	it("treats a missing source as custom (the sidecar always sets it; unknowns stay visible)", () => {
		expect(isCustomCommand(command({ name: "mystery" }))).toBe(true);
	});
});

describe("groupCommandsBySource", () => {
	it("buckets by source, sorts groups A–Z, and preserves row order within a group", () => {
		const groups = groupCommandsBySource([
			command({ name: "review", source: "file" }),
			command({ name: "deploy", source: "custom" }),
			command({ name: "lint", source: "file" }),
			command({ name: "skill:test", source: "skill" }),
		]);
		expect(groups.map(([source]) => source)).toEqual(["custom", "file", "skill"]);
		const file = groups.find(([source]) => source === "file");
		expect(file?.[1].map(c => c.name)).toEqual(["review", "lint"]);
	});

	it("falls back to the other bucket when the source is missing", () => {
		const groups = groupCommandsBySource([command({ name: "mystery" })]);
		expect(groups.map(([source]) => source)).toEqual(["other"]);
	});
});

describe("ExtensionSettingsPage interactions", () => {
	let root: Root | null = null;
	let container: HTMLElement | null = null;

	const flush = async (): Promise<void> => {
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 0);
			await promise;
		});
	};

	const reactProps = (el: object): Record<string, (event?: unknown) => void> => {
		const record = el as Record<string, unknown>;
		const key = Object.getOwnPropertyNames(record).find(k => k.startsWith("__reactProps$"));
		return (key ? record[key] : {}) as Record<string, (event?: unknown) => void>;
	};

	afterEach(async () => {
		if (root) await act(async () => root?.unmount());
		container?.remove();
		document.body.replaceChildren();
		root = null;
		container = null;
		useSessionStore.getState().reset();
		useTabsStore.getState().reset();
		resetTabRoute();
		vi.restoreAllMocks();
	});

	it("waits for sidecar ready before loading hooks and guards double-click toggles", async () => {
		const toggleGate = Promise.withResolvers<{ success: true; data: Record<string, unknown> }>();
		const getHooks = vi.fn(async () => ({
			success: true as const,
			data: { hooks: [hook({ id: "h1", event: "pre:bash", enabled: true })] },
		}));
		const setHookEnabled = vi.fn(() => toggleGate.promise);
		(window as unknown as { omp: unknown }).omp = { rpc: { getHooks, setHookEnabled } };

		useTabsStore.setState({
			activeTabId: "t1",
			tabs: [{ id: "t1", cwd: "/w", status: "ready", kind: "agent", unreadDone: false }],
			bundles: new Map(),
		});
		useSessionStore.setState({ status: "starting", cwd: "/w" });

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ExtensionSettingsPage query="" tabId="hooks" />
				</I18nProvider>,
			);
		});
		await flush();
		expect(getHooks).not.toHaveBeenCalled();

		// Sidecar finishes connecting: tab loads automatically without manual Retry.
		await act(async () => {
			useSessionStore.setState({ status: "ready" });
		});
		await flush();
		expect(getHooks).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toContain("h1");

		// Rapid double-click on toggle fires only one setHookEnabled RPC.
		const toggle = document.body.querySelector('button[role="switch"]');
		if (!toggle) throw new Error("no hook toggle");
		await act(async () => {
			reactProps(toggle).onClick?.();
			reactProps(toggle).onClick?.();
		});
		toggleGate.resolve({ success: true, data: {} });
		await flush();
		expect(setHookEnabled).toHaveBeenCalledTimes(1);
	});

	it("drops a late mcpTest result when the server was removed while the test was running", async () => {
		const testGate = Promise.withResolvers<{ success: true; data: { ok: true; toolCount: 3 } }>();
		let servers: RpcMcpServerInfo[] = [
			{
				name: "srv",
				transport: "http",
				url: "https://mcp.test",
				status: "connected",
				enabled: true,
				authed: false,
				toolCount: 2,
				scope: "user",
			},
		];
		const getMcpServers = vi.fn(async () => ({ success: true as const, data: { servers } }));
		const mcpTest = vi.fn(() => testGate.promise);
		const mcpAction = vi.fn(async () => {
			servers = [];
			return { success: true as const, data: { ok: true } };
		});
		(window as unknown as { omp: unknown }).omp = { rpc: { getMcpServers, mcpTest, mcpAction } };

		useTabsStore.setState({
			activeTabId: "t1",
			tabs: [{ id: "t1", cwd: "/w", status: "ready", kind: "agent", unreadDone: false }],
			bundles: new Map(),
		});
		useSessionStore.setState({ status: "ready", cwd: "/w" });

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ExtensionSettingsPage query="" tabId="mcp" />
				</I18nProvider>,
			);
		});
		await flush();

		// Open menu and start Test connection.
		const menuBtn = document.body.querySelector('button[aria-haspopup="menu"]');
		if (!menuBtn) throw new Error("no menu button");
		await act(async () => reactProps(menuBtn).onClick?.());
		const testBtn = [...document.body.querySelectorAll('button[role="menuitem"]')].find(b =>
			b.textContent?.includes("Test"),
		);
		if (!testBtn) throw new Error("no test menuitem");
		await act(async () => reactProps(testBtn).onClick?.());
		expect(mcpTest).toHaveBeenCalledTimes(1);

		// Remove server while test is still in flight.
		await act(async () => reactProps(menuBtn).onClick?.());
		const removeBtn = [...document.body.querySelectorAll('button[role="menuitem"]')].find(b =>
			b.textContent?.includes("Remove"),
		);
		if (!removeBtn) throw new Error("no remove menuitem");
		await act(async () => reactProps(removeBtn).onClick?.());
		const confirmRemoveBtn = [...document.body.querySelectorAll("button")].find(
			b => b.textContent?.trim() === "Remove" && b.getAttribute("role") !== "menuitem",
		);
		if (!confirmRemoveBtn) throw new Error("no confirm remove button");
		await act(async () => reactProps(confirmRemoveBtn).onClick?.());
		await flush();

		// Late test resolves after removal; server stays gone and no stale test view appears.
		testGate.resolve({ success: true, data: { ok: true, toolCount: 3 } });
		await flush();
		expect(document.body.textContent).not.toContain("3 tools");
	});

	it("resets in-flight mcpTest and mcpReauth state on tab switch even when the next tab shares the same global server name", async () => {
		const testGateA = Promise.withResolvers<{ success: true; data: { ok: true; toolCount: 4 } }>();
		const reauthGateA = Promise.withResolvers<{ success: true; data: { ok: true } }>();
		const sharedServer: RpcMcpServerInfo = {
			name: "github",
			transport: "http",
			url: "https://mcp.github.test",
			status: "connected",
			enabled: true,
			authed: true,
			authState: "authorized",
			toolCount: 4,
			scope: "user",
		};
		const getMcpServers = vi.fn(async () => ({ success: true as const, data: { servers: [sharedServer] } }));
		const mcpTest = vi
			.fn()
			.mockImplementationOnce(() => testGateA.promise)
			.mockResolvedValue({ success: true as const, data: { ok: true, toolCount: 4 } });
		const mcpReauth = vi
			.fn()
			.mockImplementationOnce(() => reauthGateA.promise)
			.mockResolvedValue({ success: true as const, data: { ok: true } });
		(window as unknown as { omp: unknown }).omp = {
			rpc: { getMcpServers, mcpTest, mcpReauth },
		};

		useTabsStore.setState({
			activeTabId: "t1",
			tabs: [
				{ id: "t1", cwd: "/a", status: "ready", kind: "agent", unreadDone: false },
				{ id: "t2", cwd: "/b", status: "ready", kind: "agent", unreadDone: false },
			],
			bundles: new Map(),
		});
		useSessionStore.setState({ status: "ready", cwd: "/a" });

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ExtensionSettingsPage query="" tabId="mcp" />
				</I18nProvider>,
			);
		});
		await flush();

		const openMenu = async () => {
			const menuBtn = document.body.querySelector('button[aria-haspopup="menu"]');
			if (!menuBtn) throw new Error("no menu button");
			await act(async () => reactProps(menuBtn).onClick?.());
		};
		const menuItems = () => [...document.body.querySelectorAll('button[role="menuitem"]')] as HTMLButtonElement[];

		// Start Test and Reauth on Tab A.
		await openMenu();
		await act(async () => reactProps(menuItems().find(b => b.textContent?.includes("Test"))!).onClick?.());
		await openMenu();
		await act(async () => reactProps(menuItems().find(b => b.textContent?.includes("Re-authorize"))!).onClick?.());
		expect(mcpTest).toHaveBeenCalledTimes(1);
		expect(mcpReauth).toHaveBeenCalledTimes(1);

		// Switch to Tab B (which also lists global server "github").
		await act(async () => {
			useTabsStore.setState({ activeTabId: "t2" });
			useSessionStore.setState({ status: "ready", cwd: "/b" });
		});
		await flush();

		// Tab A's old promises settle after the switch.
		testGateA.resolve({ success: true, data: { ok: true, toolCount: 4 } });
		reauthGateA.resolve({ success: true, data: { ok: true } });
		await flush();

		// Tab B must NOT be wedged: Test and Re-authorize menu items are enabled and work.
		await openMenu();
		const testItemB = menuItems().find(b => b.textContent?.includes("Test"));
		const reauthItemB = menuItems().find(b => b.textContent?.includes("Re-authorize"));
		expect(testItemB?.disabled).toBe(false);
		expect(reauthItemB?.disabled).toBe(false);

		// connectors-updated refresh is NOT blocked by a stuck localActionInFlight.
		const callsBeforeEvent = getMcpServers.mock.calls.length;
		await act(async () => {
			window.dispatchEvent(new Event("omp:connectors-updated"));
		});
		await flush();
		expect(getMcpServers.mock.calls.length).toBeGreaterThan(callsBeforeEvent);

		// Triggering Test and Reauth on Tab B works cleanly.
		await act(async () => reactProps(testItemB!).onClick?.());
		await flush();
		expect(mcpTest).toHaveBeenCalledTimes(2);
		await openMenu();
		const reauthItemB2 = menuItems().find(b => b.textContent?.includes("Re-authorize"));
		await act(async () => reactProps(reauthItemB2!).onClick?.());
		await flush();
		expect(mcpReauth).toHaveBeenCalledTimes(2);
	});
});
