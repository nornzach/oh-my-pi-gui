/**
 * Renderer orchestration for settings export & import (#104):
 * - Extracts global Core overrides from `get_settings_schema`
 * - Validates and converts shortcuts with live conflict checking
 * - Applies Core global settings via `set_setting`
 * - Hot-applies imported GUI preferences, themes, language, and sidebar prefs
 */

import { KEYMAP_DISABLED_PREF, KEYMAP_OVERRIDES_PREF } from "../../shared/hotkeys";
import { isLanguage, type Language } from "../../shared/languages";
import type { SettingEntry, SettingsSchemaResult } from "../../shared/rpc-types";
import {
	type ExportedSidebarPortable,
	isSafeRecordKey,
	type SettingsTransferCategory,
	type SettingsTransferImportSummary,
	type SettingsTransferMainApplyResult,
	type SettingsTransferPreview,
	sanitizeDisplayPreferences,
	type TransferEntryReport,
	translateChordForPlatform,
} from "../../shared/settings-transfer";
import { loadCustomThemes } from "../stores/custom-themes";
import { useCustomProvidersStore, useModelStore } from "../stores/model";
import { useSidebarPrefs } from "../stores/sidebar-prefs";
import { type GuiDisplayPreferences, type PanelTab, useUiStore } from "../stores/ui";
import { validComposerSize } from "./composer-size";
import { EDITABLE_SHORTCUTS, effectiveOverrides, findShortcutConflict, type KeymapOverrides } from "./keymap";
import { applyCodeLineNumbersSnapshot } from "./markdown";
import type { TabRpc } from "./tab-rpc";
import { normalizeFontFamily } from "./theme";
import { applyThemeByName, getPersistedThemeSelection, resolveThemeSelection } from "./themes";

const EDITABLE_SHORTCUT_MAP = new Map(EDITABLE_SHORTCUTS.map(entry => [entry.id, entry]));

/** Split Core global overrides into regular settings and credential settings (`entry.secret`). */
export function extractAgentGlobalSettingsForExport(schema: SettingsSchemaResult | null): {
	agentSettings: Record<string, unknown>;
	agentSecretSettings: Record<string, unknown>;
} {
	const agentSettings: Record<string, unknown> = {};
	const agentSecretSettings: Record<string, unknown> = {};
	if (!schema) return { agentSettings, agentSecretSettings };
	for (const entry of schema.entries) {
		const provenance = entry.provenance;
		if (!provenance?.layers.includes("global") || provenance.globalValue === undefined) continue;
		if (entry.secret) agentSecretSettings[entry.path] = provenance.globalValue;
		else agentSettings[entry.path] = provenance.globalValue;
	}
	return { agentSettings, agentSecretSettings };
}

/**
 * Translate, validate, conflict-check, and persist imported shortcuts.
 * Keeps existing local shortcuts for actions not mentioned in the bundle.
 */
export async function applyImportedKeymaps(
	payload: NonNullable<SettingsTransferMainApplyResult["keymapsToApply"]>,
): Promise<{
	imported: number;
	converted: TransferEntryReport[];
	skipped: TransferEntryReport[];
}> {
	const converted: TransferEntryReport[] = [];
	const skipped: TransferEntryReport[] = [];
	let imported = 0;

	const targetIsMac = payload.targetPlatform === "darwin";
	const state = useUiStore.getState();
	const nextOverrides: KeymapOverrides = { ...state.keymapOverrides };
	const nextDisabled = new Set<string>(state.keymapDisabled);
	const bundleDisabledSet = new Set<string>();
	let overridesChanged = false;
	let disabledChanged = false;

	// Apply disabled actions first so they free up their chords for overrides in the same bundle.
	if (payload.disabled) {
		for (const actionId of payload.disabled) {
			if (typeof actionId !== "string" || !EDITABLE_SHORTCUT_MAP.has(actionId)) {
				skipped.push({
					category: "keymapsAndThemes",
					item: `shortcut:${String(actionId)}`,
					reasonCode: "shortcut_unknown_action",
				});
				continue;
			}
			bundleDisabledSet.add(actionId);
			if (!nextDisabled.has(actionId)) {
				nextDisabled.add(actionId);
				disabledChanged = true;
			}
			imported += 1;
		}
	}

	if (payload.overrides) {
		interface TranslatedCandidate {
			raw: string;
			value: string;
			converted: boolean;
		}
		const pending = new Map<string, TranslatedCandidate[]>();
		for (const [actionId, rawChords] of Object.entries(payload.overrides)) {
			if (!isSafeRecordKey(actionId)) continue;
			const entry = EDITABLE_SHORTCUT_MAP.get(actionId);
			if (!entry) {
				skipped.push({
					category: "keymapsAndThemes",
					item: `shortcut:${actionId}`,
					reasonCode: "shortcut_unknown_action",
				});
				continue;
			}
			if (!Array.isArray(rawChords)) {
				skipped.push({
					category: "keymapsAndThemes",
					item: `shortcut:${actionId}`,
					reasonCode: "shortcut_invalid",
				});
				continue;
			}
			const preferMetaOnMac = entry.defaults.some(chord => chord.includes("⌘"));
			const candidates: TranslatedCandidate[] = [];
			for (const rawChord of rawChords) {
				if (typeof rawChord !== "string") continue;
				const translated = translateChordForPlatform(rawChord, payload.sourcePlatform, payload.targetPlatform, {
					preferMetaOnMac,
				});
				if (translated.status === "skipped") {
					skipped.push({
						category: "keymapsAndThemes",
						item: `shortcut:${actionId}`,
						reasonCode: translated.reasonCode,
						from: rawChord,
					});
					continue;
				}
				if (!candidates.some(candidate => candidate.value === translated.value)) {
					candidates.push({
						raw: rawChord,
						value: translated.value,
						converted: translated.status === "converted",
					});
				}
			}
			if (candidates.length > 0) pending.set(actionId, candidates);
		}

		// Provisionally release old bindings for batch actions that have at least one viable chord
		// so swapping shortcuts within the same bundle (A ↔ B) does not false-conflict.
		const untouchedBase: KeymapOverrides = { ...nextOverrides };
		for (const actionId of pending.keys()) untouchedBase[actionId] = [];
		const untouchedEffective = effectiveOverrides(untouchedBase, [...nextDisabled]);

		const conflictOverrides: KeymapOverrides = { ...nextOverrides };
		for (const [actionId, candidates] of pending) {
			const hasViableChord = candidates.some(
				candidate =>
					findShortcutConflict(actionId, candidate.value, untouchedEffective, targetIsMac)?.kind !== "error",
			);
			if (hasViableChord) conflictOverrides[actionId] = [];
		}

		for (const [actionId, candidates] of pending) {
			const activeDisabled = bundleDisabledSet.has(actionId)
				? [...nextDisabled]
				: [...nextDisabled].filter(id => id !== actionId);
			const effectiveTable = effectiveOverrides(conflictOverrides, activeDisabled);
			const accepted: string[] = [];
			for (const candidate of candidates) {
				const conflict = findShortcutConflict(actionId, candidate.value, effectiveTable, targetIsMac);
				if (conflict?.kind === "error") {
					skipped.push({
						category: "keymapsAndThemes",
						item: `shortcut:${actionId}`,
						reasonCode: "shortcut_conflict",
						from: candidate.raw,
						to: candidate.value,
						detail: conflict.otherId,
					});
					continue;
				}
				accepted.push(candidate.value);
				if (candidate.converted) {
					converted.push({
						category: "keymapsAndThemes",
						item: `shortcut:${actionId}`,
						reasonCode: "shortcut_converted",
						from: candidate.raw,
						to: candidate.value,
					});
				}
			}
			if (accepted.length > 0) {
				nextOverrides[actionId] = accepted;
				conflictOverrides[actionId] = accepted;
				overridesChanged = true;
				if (!bundleDisabledSet.has(actionId) && nextDisabled.delete(actionId)) {
					disabledChanged = true;
				}
				imported += 1;
			} else if (conflictOverrides[actionId]?.length === 0) {
				if (state.keymapOverrides[actionId]) conflictOverrides[actionId] = state.keymapOverrides[actionId];
				else delete conflictOverrides[actionId];
			}
		}
	}

	if (overridesChanged) {
		await window.omp.prefs.set(KEYMAP_OVERRIDES_PREF, nextOverrides);
	}
	if (disabledChanged) {
		await window.omp.prefs.set(KEYMAP_DISABLED_PREF, [...nextDisabled]);
	}
	if (overridesChanged || disabledChanged) {
		await useUiStore.getState().hydrateKeymap(true);
	}

	return { imported, converted, skipped };
}

/** Hot-apply imported GUI prefs, themes, language, and sidebar preferences without restarting. */
export async function hotApplyImportedGuiPrefs(
	appliedGuiPrefs: Record<string, unknown>,
	appliedSidebarPortable: ExportedSidebarPortable | undefined,
	appliedWorkspaces: boolean,
	appliedCustomThemes: boolean,
	setLang?: (language: Language) => void,
): Promise<void> {
	// Reload custom themes before applying `themeName` so a freshly imported custom theme resolves.
	if (appliedCustomThemes && typeof window.omp?.themes?.list === "function") {
		try {
			loadCustomThemes(await window.omp.themes.list());
		} catch {
			// Best-effort refresh; file watcher also picks up changes.
		}
	}

	if ("displayPreferences" in appliedGuiPrefs) {
		const sanitized = sanitizeDisplayPreferences(appliedGuiPrefs.displayPreferences);
		if (sanitized && Object.keys(sanitized.valid).length > 0) {
			useUiStore.setState(state => ({
				displayPreferences: {
					...state.displayPreferences,
					...(sanitized.valid as GuiDisplayPreferences),
				},
			}));
		}
	}

	if ("themeName" in appliedGuiPrefs || "theme" in appliedGuiPrefs) {
		const selection = await getPersistedThemeSelection(appliedGuiPrefs);
		applyThemeByName(selection, { persist: false, remember: true });
		useUiStore.setState({
			theme: selection === "system" ? "system" : resolveThemeSelection(selection).scheme,
		});
	}

	if (setLang && isLanguage(appliedGuiPrefs.language)) {
		setLang(appliedGuiPrefs.language);
	}

	const uiPatch: Record<string, unknown> = {};
	for (const key of [
		"compactDensity",
		"colorBlindMode",
		"followAgentTheme",
		"notifications",
		"notificationsWhenFocused",
		"notificationBadges",
		"thinkingExpanded",
		"autoCollapseProcess",
		"sidebarQuotas",
		"sidebarSessionModel",
		"confirmSessionDelete",
		"closeToTray",
		"singleTabMode",
		"tabProjectName",
		"collapseLargePastes",
		"askInline",
		"approvalInline",
		"chatImagePopup",
		"shiftEnterToSend",
		"externalTextFiles",
	] as const) {
		if (typeof appliedGuiPrefs[key] === "boolean") uiPatch[key] = appliedGuiPrefs[key];
	}
	if (typeof appliedGuiPrefs.fontSize === "number") uiPatch.fontSize = appliedGuiPrefs.fontSize;
	for (const key of ["composerRows", "composerFontScale"] as const) {
		if (validComposerSize(key, appliedGuiPrefs[key])) uiPatch[key] = appliedGuiPrefs[key];
	}
	if (typeof appliedGuiPrefs.interfaceFont === "string") {
		uiPatch.interfaceFont = normalizeFontFamily(appliedGuiPrefs.interfaceFont);
	}
	if (typeof appliedGuiPrefs.codeFont === "string") {
		uiPatch.codeFont = normalizeFontFamily(appliedGuiPrefs.codeFont);
	}
	if (appliedGuiPrefs.transcriptDetail === "compact" || appliedGuiPrefs.transcriptDetail === "full") {
		uiPatch.transcriptDetail = appliedGuiPrefs.transcriptDetail;
	}
	if (
		appliedGuiPrefs.chatWidth === "standard" ||
		appliedGuiPrefs.chatWidth === "wide" ||
		appliedGuiPrefs.chatWidth === "full"
	) {
		uiPatch.chatWidth = appliedGuiPrefs.chatWidth;
	}
	if (
		appliedGuiPrefs.tabWidth === "compact" ||
		appliedGuiPrefs.tabWidth === "default" ||
		appliedGuiPrefs.tabWidth === "wide"
	) {
		uiPatch.tabWidth = appliedGuiPrefs.tabWidth;
	}
	if (appliedGuiPrefs.tabRows === "single" || appliedGuiPrefs.tabRows === "multi") {
		uiPatch.tabRows = appliedGuiPrefs.tabRows;
	}
	if (typeof appliedGuiPrefs.tabProjectName === "boolean") {
		uiPatch.tabProjectName = appliedGuiPrefs.tabProjectName;
	}
	if (appliedGuiPrefs.linkOpenMode === "panel" || appliedGuiPrefs.linkOpenMode === "external") {
		uiPatch.linkOpenMode = appliedGuiPrefs.linkOpenMode;
	}
	if (
		typeof appliedGuiPrefs.defaultPanelTab === "string" &&
		["overview", "diff", "files"].includes(appliedGuiPrefs.defaultPanelTab)
	) {
		uiPatch.panelTab = appliedGuiPrefs.defaultPanelTab as PanelTab;
	}
	if (typeof appliedGuiPrefs.codeLineNumbers === "boolean") {
		applyCodeLineNumbersSnapshot(appliedGuiPrefs.codeLineNumbers);
	}
	if (Object.keys(uiPatch).length > 0) {
		useUiStore.setState(uiPatch);
	}

	if (appliedSidebarPortable || appliedWorkspaces) {
		useSidebarPrefs.setState({ hydrated: false });
		await useSidebarPrefs.getState().hydrate();
	}
}

/** Run the complete import pipeline (main fs/SQLite apply + keymaps + Core RPC settings + live hot-reload). */
export async function runSettingsImport(
	preview: SettingsTransferPreview,
	categories: SettingsTransferCategory[],
	options: {
		rpc: Pick<TabRpc, "setSetting" | "getSettingsSchema">;
		schema: SettingsSchemaResult | null;
		setLang?: (language: Language) => void;
	},
): Promise<{ summary: SettingsTransferImportSummary; appliedGuiPrefs: Record<string, unknown> }> {
	const mainResult = await window.omp.settingsTransfer.applyImport({
		previewId: preview.previewId,
		categories,
	});

	const importedCounts = { ...mainResult.importedCounts };
	const converted = [...mainResult.converted];
	const skipped = [...mainResult.skipped];
	const warnings = [...mainResult.warnings];
	let restartRequired = mainResult.restartRequired;

	// 1. Keymaps (with action & conflict validation)
	if (mainResult.keymapsToApply) {
		const keymapResult = await applyImportedKeymaps(mainResult.keymapsToApply);
		importedCounts.keymapsAndThemes += keymapResult.imported;
		converted.push(...keymapResult.converted);
		skipped.push(...keymapResult.skipped);
	}

	// 2. Core global settings & secret settings via RPC `set_setting`
	const hasAgentEntries =
		Object.keys(mainResult.agentSettingsToApply).length > 0 ||
		Object.keys(mainResult.agentSecretSettingsToApply).length > 0;
	let schema = options.schema;
	if (hasAgentEntries && !schema) {
		try {
			const res = await options.rpc.getSettingsSchema();
			if (res.success && res.data) schema = res.data as SettingsSchemaResult;
		} catch {
			// Fall back to sending directly; Core validates every setting path.
		}
	}
	const schemaByPath = new Map<string, SettingEntry>((schema?.entries ?? []).map(entry => [entry.path, entry]));

	const applyCoreEntries = async (
		entries: Record<string, unknown>,
		category: "agentSettings" | "credentials",
	): Promise<void> => {
		for (const [settingPath, value] of Object.entries(entries)) {
			const schemaEntry = schemaByPath.get(settingPath);
			if (schema && !schemaEntry) {
				skipped.push({
					category,
					item: settingPath,
					reasonCode: "setting_unknown",
				});
				continue;
			}
			try {
				const res = await options.rpc.setSetting(settingPath, value, "global");
				if (!res.success) {
					skipped.push({
						category,
						item: settingPath,
						reasonCode: "setting_rejected",
						detail: res.error,
					});
					continue;
				}
				importedCounts[category] += 1;
				if (schemaEntry?.restartRequired) restartRequired = true;
			} catch (cause) {
				skipped.push({
					category,
					item: settingPath,
					reasonCode: "setting_rejected",
					detail: cause instanceof Error ? cause.message : String(cause),
				});
			}
		}
	};

	await applyCoreEntries(mainResult.agentSettingsToApply, "agentSettings");
	await applyCoreEntries(mainResult.agentSecretSettingsToApply, "credentials");

	// 3. Hot-apply GUI prefs, themes, language, and sidebar preferences
	await hotApplyImportedGuiPrefs(
		mainResult.appliedGuiPrefs,
		mainResult.appliedSidebarPortable,
		mainResult.appliedWorkspaces,
		mainResult.appliedCustomThemes,
		options.setLang,
	);

	// 4. Refresh live custom provider configs & provider auth state when credentials were imported
	if (categories.includes("credentials") && importedCounts.credentials > 0) {
		if (typeof window !== "undefined" && typeof window.omp?.models?.listProviders === "function") {
			try {
				const providers = await window.omp.models.listProviders();
				useCustomProvidersStore.getState().setConfigs(providers);
			} catch {
				// Best-effort refresh; Providers window reloads on open.
			}
		}
		void useModelStore
			.getState()
			.refreshProviders(true)
			.catch(() => {});
	}

	return {
		summary: {
			sourcePlatform: preview.sourcePlatform,
			targetPlatform: preview.targetPlatform,
			crossPlatform: preview.crossPlatform,
			importedCounts,
			converted,
			skipped,
			warnings,
			restartRequired,
		},
		appliedGuiPrefs: mainResult.appliedGuiPrefs,
	};
}
