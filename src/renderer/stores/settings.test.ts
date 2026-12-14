/**
 * Contract test for the settings store's display-settings sync: every path in
 * DISPLAY_BOOL_MAP must land on its store field (dotted agent paths onto
 * camelCase fields), and non-boolean/absent values must be ignored so stale
 * defaults never clobber live state.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcCommand, RpcResponse } from "../../shared/rpc-types";
import { createSettingsStore, useSettingsStore } from "./settings";

const getSettings = vi.fn<(paths?: string[]) => Promise<RpcResponse>>();

// linkedom-less store test: install a minimal omp bridge on the global scope
// (node env has no `window`; the store resolves it via globalThis).
const ompGlobal = globalThis as unknown as { window: { omp: { rpc: { getSettings: typeof getSettings } } } };
ompGlobal.window = { omp: { rpc: { getSettings } } };

function success(values: Record<string, unknown>): Promise<RpcResponse> {
	return Promise.resolve({ type: "response", command: "get_settings", success: true, data: { values } });
}

afterEach(() => {
	getSettings.mockReset();
	useSettingsStore.getState().reset();
});

describe("settings store display sync", () => {
	it("maps display.*, tui.titleState, and goal.statusInFooter onto store fields", async () => {
		getSettings.mockResolvedValueOnce(
			await success({
				hideThinkingBlock: true,
				proseOnlyThinking: false,
				omitThinking: true,
				"display.showTokenUsage": true,
				"display.collapseCompacted": false,
				"tui.titleState": false,
				"goal.statusInFooter": false,
			}),
		);
		await useSettingsStore.getState().syncDisplaySettings();
		const state = useSettingsStore.getState();
		expect(state.showTokenUsage).toBe(true);
		expect(state.collapseCompacted).toBe(false);
		expect(state.titleState).toBe(false);
		expect(state.goalStatusInFooter).toBe(false);
		expect(state.hideThinkingBlock).toBe(true);
		expect(state.proseOnlyThinking).toBe(false);
		expect(state.omitThinking).toBe(true);
	});

	it("derives showTokenUsage from Core 19.6 display.usage.enabled and display.usage.items", async () => {
		getSettings.mockResolvedValueOnce(
			await success({
				"display.usage.enabled": true,
				"display.usage.items": ["turn.time", "request.input", "request.output", "request.cost"],
			}),
		);
		await useSettingsStore.getState().syncDisplaySettings();
		let state = useSettingsStore.getState();
		expect(state.usageEnabled).toBe(true);
		expect(state.usageItems).toEqual(["turn.time", "request.input", "request.output", "request.cost"]);
		expect(state.showTokenUsage).toBe(true);

		getSettings.mockResolvedValueOnce(
			await success({
				"display.usage.enabled": false,
			}),
		);
		await useSettingsStore.getState().syncDisplaySettings();
		state = useSettingsStore.getState();
		expect(state.usageEnabled).toBe(false);
		expect(state.showTokenUsage).toBe(false);
	});

	it("ignores absent and non-boolean values instead of clobbering state", async () => {
		useSettingsStore.setState({ showTokenUsage: true, titleState: false });
		getSettings.mockResolvedValueOnce(
			await success({ "display.showTokenUsage": "yes", "goal.statusInFooter": true }),
		);
		await useSettingsStore.getState().syncDisplaySettings();
		const state = useSettingsStore.getState();
		expect(state.showTokenUsage).toBe(true);
		expect(state.titleState).toBe(false);
		expect(state.goalStatusInFooter).toBe(true);
	});

	it("reads display.pinnedAgents and ignores modes the dock does not know", async () => {
		getSettings.mockResolvedValueOnce(await success({ "display.pinnedAgents": "full" }));
		await useSettingsStore.getState().syncDisplaySettings();
		expect(useSettingsStore.getState().pinnedAgents).toBe("full");

		getSettings.mockResolvedValueOnce(await success({ "display.pinnedAgents": "sideways" }));
		await useSettingsStore.getState().syncDisplaySettings();
		expect(useSettingsStore.getState().pinnedAgents).toBe("full");
	});

	it("keeps current values when the read fails", async () => {
		useSettingsStore.setState({ collapseCompacted: false });
		getSettings.mockRejectedValueOnce(new Error("sidecar down"));
		await useSettingsStore.getState().syncDisplaySettings();
		expect(useSettingsStore.getState().collapseCompacted).toBe(false);
	});

	it("keeps the latest sync when an older sidecar reply arrives last", async () => {
		const older = Promise.withResolvers<RpcResponse>();
		const newer = Promise.withResolvers<RpcResponse>();
		getSettings.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);

		const firstSync = useSettingsStore.getState().syncDisplaySettings();
		const secondSync = useSettingsStore.getState().syncDisplaySettings();
		newer.resolve({
			type: "response",
			command: "get_settings",
			success: true,
			data: { values: { "tui.titleState": false } },
		});
		await secondSync;
		older.resolve({
			type: "response",
			command: "get_settings",
			success: true,
			data: { values: { "tui.titleState": true } },
		});
		await firstSync;

		expect(useSettingsStore.getState().titleState).toBe(false);
	});
});

describe("settings store per-session approval mode", () => {
	it("sends scope='runtime' by default and tracks approvalModeOverridden from provenance", async () => {
		const command = vi.fn(async (req: RpcCommand): Promise<RpcResponse> => {
			if (req.type === "set_setting") {
				return {
					type: "response",
					command: "set_setting",
					success: true,
					data: {
						value: req.value ?? "yolo",
						provenance: { layers: req.scope === "runtime" && req.value !== undefined ? ["runtime"] : ["global"] },
					},
				};
			}
			return { type: "response", command: req.type, success: true, data: {} };
		});
		const store = createSettingsStore(command);

		await store.getState().setApprovalMode("always-ask");
		expect(command).toHaveBeenCalledWith({
			type: "set_setting",
			path: "tools.approvalMode",
			value: "always-ask",
			scope: "runtime",
		});
		expect(store.getState().approvalMode).toBe("always-ask");
		expect(store.getState().approvalModeOverridden).toBe(true);

		await store.getState().resetApprovalModeOverride();
		expect(command).toHaveBeenLastCalledWith({
			type: "set_setting",
			path: "tools.approvalMode",
			value: undefined,
			scope: "runtime",
		});
		expect(store.getState().approvalMode).toBe("yolo");
		expect(store.getState().approvalModeOverridden).toBe(false);
	});

	it("supports explicit global scope and derives approvalModeOverridden during syncApproval", async () => {
		const command = vi.fn(async (req: RpcCommand): Promise<RpcResponse> => {
			if (req.type === "get_settings") {
				return {
					type: "response",
					command: "get_settings",
					success: true,
					data: {
						values: { "tools.approvalMode": "always-ask-cached" },
						provenance: { "tools.approvalMode": { layers: ["global", "runtime"] } },
					},
				};
			}
			if (req.type === "set_setting") {
				return {
					type: "response",
					command: "set_setting",
					success: true,
					data: { value: req.value, provenance: { layers: ["global"] } },
				};
			}
			return { type: "response", command: req.type, success: true, data: {} };
		});
		const store = createSettingsStore(command);

		await store.getState().syncApproval();
		expect(store.getState().approvalMode).toBe("always-ask-cached");
		expect(store.getState().approvalModeOverridden).toBe(true);

		await store.getState().setApprovalMode("write", "global");
		expect(command).toHaveBeenLastCalledWith({
			type: "set_setting",
			path: "tools.approvalMode",
			value: "write",
			scope: "global",
		});
		expect(store.getState().approvalMode).toBe("write");
		expect(store.getState().approvalModeOverridden).toBe(false);
	});
});
