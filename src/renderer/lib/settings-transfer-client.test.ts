import { afterEach, describe, expect, it, vi } from "vitest";
import { KEYMAP_DISABLED_PREF, KEYMAP_OVERRIDES_PREF } from "../../shared/hotkeys";
import type { SettingsSchemaResult } from "../../shared/rpc-types";
import type { SettingsTransferMainApplyResult, SettingsTransferPreview } from "../../shared/settings-transfer";
import { useUiStore } from "../stores/ui";
import {
	applyImportedKeymaps,
	extractAgentGlobalSettingsForExport,
	runSettingsImport,
} from "./settings-transfer-client";

const SCHEMA: SettingsSchemaResult = {
	tabs: [{ id: "tasks", label: "Tasks", groups: ["Subagents"] }],
	entries: [
		{
			path: "task.steps",
			type: "boolean",
			value: true,
			default: false,
			provenance: { layers: ["global"], globalValue: true },
		},
		{
			path: "live.apiKey",
			type: "string",
			value: "secret-key",
			default: "",
			secret: true,
			provenance: { layers: ["global"], globalValue: "secret-key" },
		},
		{
			path: "project.only",
			type: "boolean",
			value: true,
			default: false,
			provenance: { layers: ["project"] },
		},
		{
			path: "shell.restartMe",
			type: "boolean",
			value: false,
			default: false,
			restartRequired: true,
		},
	],
};

afterEach(() => {
	delete (globalThis as Record<string, unknown>).window;
	useUiStore.setState({
		keymapOverrides: {},
		keymapDisabled: [],
		keymapHydrated: false,
		sidebarSessionModel: true,
		notificationBadges: true,
		displayPreferences: {},
	});
	vi.restoreAllMocks();
});

describe("extractAgentGlobalSettingsForExport", () => {
	it("splits global overrides into regular and secret settings and excludes non-global entries", () => {
		expect(extractAgentGlobalSettingsForExport(SCHEMA)).toEqual({
			agentSettings: { "task.steps": true },
			agentSecretSettings: { "live.apiKey": "secret-key" },
		});
	});
});

describe("applyImportedKeymaps", () => {
	it("converts macOS Cmd bindings for Windows and reports unknown or unmappable shortcuts", async () => {
		const saved = new Map<string, unknown>();
		(globalThis as Record<string, unknown>).window = {
			omp: {
				prefs: {
					get: vi.fn(async (key: string) => saved.get(key)),
					set: vi.fn(async (key: string, value: unknown) => {
						saved.set(key, value);
					}),
				},
			},
		};

		const result = await applyImportedKeymaps({
			sourcePlatform: "darwin",
			targetPlatform: "win32",
			overrides: {
				palette: ["⌘K"],
				"sidebar.toggle": ["⌃⌘B"],
				"nonexistent.action": ["⌘J"],
			},
			disabled: ["model.cycleForward", "missing.action"],
		});

		expect(result.converted).toContainEqual(
			expect.objectContaining({
				item: "shortcut:palette",
				from: "⌘K",
				to: "⌃K",
				reasonCode: "shortcut_converted",
			}),
		);
		expect(result.skipped).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ item: "shortcut:sidebar.toggle", reasonCode: "shortcut_meta_ctrl_unsupported" }),
				expect.objectContaining({ item: "shortcut:nonexistent.action", reasonCode: "shortcut_unknown_action" }),
				expect.objectContaining({ item: "shortcut:missing.action", reasonCode: "shortcut_unknown_action" }),
			]),
		);
		expect(saved.get(KEYMAP_OVERRIDES_PREF)).toEqual({ palette: ["⌃K"] });
		expect(saved.get(KEYMAP_DISABLED_PREF)).toEqual(["model.cycleForward"]);
	});

	it("persists un-disabling a re-bound shortcut, allows swapped chords, and frees disabled chords before conflict checks", async () => {
		const saved = new Map<string, unknown>();
		(globalThis as Record<string, unknown>).window = {
			omp: {
				prefs: {
					get: vi.fn(async (key: string) => saved.get(key)),
					set: vi.fn(async (key: string, value: unknown) => {
						saved.set(key, value);
					}),
				},
			},
		};
		// Start with `palette` disabled locally and `retry` / `agents.hub` bound to swapped user chords.
		useUiStore.setState({
			keymapDisabled: ["palette"],
			keymapOverrides: {
				retry: ["⌥⇧1"],
				"agents.hub": ["⌥⇧2"],
			},
		});

		const result = await applyImportedKeymaps({
			sourcePlatform: "darwin",
			targetPlatform: "darwin",
			disabled: ["sidebar.toggle"],
			overrides: {
				// Re-enables previously disabled `palette` and claims the chord freed by disabling `sidebar.toggle` (⌘B)
				palette: ["⌘B"],
				// Swaps `retry` and `agents.hub` within the same bundle
				retry: ["⌥⇧2"],
				"agents.hub": ["⌥⇧1"],
			},
		});

		expect(result.skipped).toEqual([]);
		expect(saved.get(KEYMAP_OVERRIDES_PREF)).toEqual({
			palette: ["⌘B"],
			retry: ["⌥⇧2"],
			"agents.hub": ["⌥⇧1"],
		});
		// `palette` was removed from disabled AND persisted, while `sidebar.toggle` was added
		expect(saved.get(KEYMAP_DISABLED_PREF)).toEqual(["sidebar.toggle"]);
	});
});

describe("runSettingsImport", () => {
	it("applies Core settings via RPC, reports unknown/rejected entries, and hot-applies GUI prefs", async () => {
		const mainResult: SettingsTransferMainApplyResult = {
			importedCounts: { gui: 2, keymapsAndThemes: 0, agentSettings: 0, credentials: 0, environment: 0 },
			converted: [],
			skipped: [],
			warnings: [],
			restartRequired: false,
			appliedGuiPrefs: {
				sidebarSessionModel: false,
				notificationBadges: false,
				displayPreferences: { hideThinkingBlock: true },
			},
			appliedWorkspaces: false,
			appliedCustomThemes: false,
			agentSettingsToApply: {
				"shell.restartMe": true,
				"future.unknownSetting": "abc",
				"task.steps": "bad-type",
			},
			agentSecretSettingsToApply: {
				"live.apiKey": "imported-secret",
			},
		};
		// Pre-populate an existing opposite display preference in the live store to verify hot-apply overwrites it.
		useUiStore.setState({ displayPreferences: { hideThinkingBlock: false, showProgress: true } });

		(globalThis as Record<string, unknown>).window = {
			omp: {
				settingsTransfer: {
					applyImport: vi.fn(async () => mainResult),
				},
			},
		};

		const setSetting = vi.fn(async (settingPath: string, value: unknown) => {
			if (settingPath === "task.steps" && typeof value !== "boolean") {
				return {
					type: "response" as const,
					command: "set_setting",
					success: false as const,
					error: "Expected boolean",
				};
			}
			return { type: "response" as const, command: "set_setting", success: true as const, data: {} };
		});

		const preview: SettingsTransferPreview = {
			previewId: "p-1",
			filePath: "/tmp/omp-settings.json",
			fileName: "omp-settings.json",
			schemaVersion: 1,
			exportedAt: "2026-12-06T00:00:00.000Z",
			appVersion: "1.4.0",
			sourcePlatform: "darwin",
			targetPlatform: "win32",
			crossPlatform: true,
			counts: { gui: 1, keymapsAndThemes: 0, agentSettings: 3, credentials: 1, environment: 0 },
			sealedCredentialsCount: 0,
		};

		const { summary } = await runSettingsImport(preview, ["gui", "agentSettings", "credentials"], {
			rpc: { setSetting, getSettingsSchema: vi.fn() },
			schema: SCHEMA,
		});

		expect(useUiStore.getState().sidebarSessionModel).toBe(false);
		expect(useUiStore.getState().notificationBadges).toBe(false);
		expect(useUiStore.getState().displayPreferences).toEqual({
			hideThinkingBlock: true,
			showProgress: true,
		});
		expect(summary.restartRequired).toBe(true);
		expect(summary.importedCounts.agentSettings).toBe(1);
		expect(summary.importedCounts.credentials).toBe(1);
		expect(summary.skipped).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ item: "future.unknownSetting", reasonCode: "setting_unknown" }),
				expect.objectContaining({ item: "task.steps", reasonCode: "setting_rejected", detail: "Expected boolean" }),
			]),
		);
	});
});
