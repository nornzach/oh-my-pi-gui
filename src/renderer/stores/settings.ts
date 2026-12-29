import { createStore } from "zustand/vanilla";
import type { RpcSessionState, SettingProvenance } from "../../shared/rpc-types";
import { translate } from "../lib/i18n";
import { activeTabCommand, createScopedStoreHook, type TabCommand } from "./session-runtime-context";
import { toast } from "./toast";

export type ApprovalMode = "always-ask" | "always-ask-cached" | "write" | "yolo";
const APPROVAL_MODES = new Set<string>(["always-ask", "always-ask-cached", "write", "yolo"]);
export type PinnedAgentsMode = "off" | "collapsed" | "full";
const PINNED_AGENTS_MODES = new Set<string>(["off", "collapsed", "full"]);
export type UsageRefreshInterval = "30s" | "1m" | "5m" | "off";
const USAGE_REFRESH_INTERVALS = new Set<string>(["30s", "1m", "5m", "off"]);
export type SecretsMode = "auto" | "on" | "off";
const SECRETS_MODES = new Set<string>(["auto", "on", "off"]);
export interface SettingsStore {
	composerPredictions: boolean;
	approvalMode: ApprovalMode;
	/** True when `tools.approvalMode` has an active per-session (`runtime`) override. */
	approvalModeOverridden: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	interruptMode: "immediate" | "wait";
	/** Where messages sent while the agent works go (`steer` or `aside`). */
	steeringTarget: "steer" | "aside";
	autoCompaction: boolean;
	autoRetry: boolean;
	/** Agent `hideThinkingBlock` setting: suppress the reasoning block entirely. */
	hideThinkingBlock: boolean;
	/** Agent `proseOnlyThinking` setting: elide fenced code in thinking to `...`. */
	proseOnlyThinking: boolean;
	/**
	 * Agent `omitThinking` setting (provider-side summary omission). Read with the
	 * display settings for parity; intentionally display-neutral — the TUI gates
	 * thinking visibility on hideThinkingBlock alone.
	 */
	omitThinking: boolean;
	/** Derived per-turn usage row visibility (from `display.usage.enabled` + `display.usage.items`). */
	showTokenUsage: boolean;
	/** Agent `display.usage.enabled` setting (Core 19.6+). */
	usageEnabled: boolean;
	/** Agent `display.usage.items` setting (Core 19.6+): selected turn/request metrics. */
	usageItems: string[];
	/** Agent `display.collapseCompacted` setting: fold pre-compaction history behind an expander. */
	collapseCompacted: boolean;
	/** Agent `tui.titleState` setting: run-state marker in the window title. */
	titleState: boolean;
	/** Agent `goal.statusInFooter` setting: goal status chip in the composer. */
	goalStatusInFooter: boolean;
	/** Agent `terminal.showProgress` setting: run progress in dock/tray. */
	showProgress: boolean;
	/** Agent `speech.enabled` setting: speak assistant output. */
	speechEnabled: boolean;
	/** Agent `stt.enabled` setting: microphone input in the composer. */
	sttEnabled: boolean;
	/** Agent `paste.largeMenuThreshold` setting: line count at which a paste offers the menu (0 = never). */
	pasteMenuThreshold: number;
	/** Agent `emojiAutocomplete` setting: `:name:`/emoticon completion and expansion in the composer. */
	emojiAutocomplete: boolean;
	/** Agent `spelling.autocomplete` setting: word-completion engine (`off` disables `predict_word`). */
	spellingAutocomplete: string;
	/** Agent `display.pinnedAgents` setting: the dock Agents card is hidden, a summary, or the full list. */
	pinnedAgents: PinnedAgentsMode;
	/** Agent `usage.refreshInterval` setting: background quota poll cadence (`off` disables polling). */
	usageRefreshInterval: UsageRefreshInterval;
	/** Agent `secrets.enabled` setting: `auto`, `on`, or `off` secret obfuscation mode. */
	secretsMode: SecretsMode;
	/** Agent `input.continueShortcuts` setting: texts that submitted alone send `resume` instead of a prompt. */
	continueShortcuts: string[];
	/** Agent `magicKeywords.enabled` setting: hidden notices (and the composer glow) for magic keywords. */
	magicKeywordsEnabled: boolean;
	/** Agent `magicKeywords.<id>` settings, off for the ids in this set (each defaults on). */
	magicKeywordsOff: ReadonlySet<string>;
	/** True once `syncDisplaySettings()` has completed at least once for this runtime. */
	displaySettingsHydrated: boolean;
	setFromState: (state: RpcSessionState) => void;
	setApprovalMode: (mode: ApprovalMode, scope?: "runtime" | "global") => Promise<void>;
	/** Clear any per-session (`runtime`) override on `tools.approvalMode` and fall back to the global/project default. */
	resetApprovalModeOverride: () => Promise<void>;
	/** Re-read the live display settings via get_settings. */
	syncDisplaySettings: () => Promise<void>;
	/** Re-read the live tools.approvalMode into the store (config_update / TUI edits). */
	syncApproval: () => Promise<void>;
	update: (
		partial: Partial<
			Pick<
				SettingsStore,
				| "approvalMode"
				| "steeringMode"
				| "followUpMode"
				| "interruptMode"
				| "steeringTarget"
				| "autoCompaction"
				| "autoRetry"
			>
		>,
	) => void;
	reset: () => void;
}

const initialState = {
	composerPredictions: true,
	approvalMode: "yolo" as ApprovalMode,
	approvalModeOverridden: false,
	steeringMode: "one-at-a-time" as const,
	followUpMode: "one-at-a-time" as const,
	interruptMode: "immediate" as const,
	steeringTarget: "steer" as const,
	autoCompaction: true,
	autoRetry: true,
	// Schema defaults (settings-schema.ts): blocks shown, prose-only elision on.
	hideThinkingBlock: false,
	proseOnlyThinking: true,
	omitThinking: false,
	// Schema defaults: usage row off, compaction folded, title/goal chrome on.
	showTokenUsage: false,
	usageEnabled: true,
	usageItems: ["turn.time", "turn.tokens", "turn.cost"],
	collapseCompacted: true,
	titleState: true,
	goalStatusInFooter: true,
	// Schema defaults: progress/speech/stt/tight/colorblind all off.
	showProgress: false,
	speechEnabled: false,
	sttEnabled: false,
	// Schema default (settings-schema.ts paste.largeMenuThreshold): menu at 100 lines.
	pasteMenuThreshold: 100,
	// Schema default (settings-schema.ts emojiAutocomplete): on.
	emojiAutocomplete: true,
	// Schema default (modes/settings.ts spelling.autocomplete): auto.
	spellingAutocomplete: "auto",
	// Schema default (settings.ts display.pinnedAgents): summary card.
	pinnedAgents: "collapsed" as PinnedAgentsMode,
	// Schema default (model-settings.ts usage.refreshInterval): 5 minutes.
	usageRefreshInterval: "5m" as UsageRefreshInterval,
	// Schema default (secrets.enabled): auto.
	secretsMode: "auto" as SecretsMode,
	// Schema default (input.continueShortcuts): `.` and `c`.
	continueShortcuts: [".", "c"],
	// Schema defaults (modes/settings.ts magicKeywords.*): enabled, every keyword on.
	magicKeywordsEnabled: true,
	magicKeywordsOff: new Set<string>(),
	displaySettingsHydrated: false,
};

function hasRuntimeLayer(provenance: SettingProvenance | undefined): boolean {
	return provenance?.layers?.includes("runtime") ?? false;
}

/** Read the live tools.approvalMode config setting into the store. */
async function syncApprovalMode(
	set: (partial: Partial<SettingsStore>) => void,
	command: TabCommand,
	isCurrent: () => boolean,
): Promise<void> {
	try {
		let res = await command({ type: "get_settings", paths: ["tools.approvalMode"] });
		if (!isCurrent() || !res.success) return;
		const provenance = (res.data as { provenance?: Record<string, SettingProvenance> } | undefined)?.provenance?.[
			"tools.approvalMode"
		];
		// Only migrate when the core proves that no global, project, or runtime override exists.
		if (provenance?.layers.length === 0) {
			const pref = await window.omp.prefs.get("approvalMode");
			if (!isCurrent()) return;
			if (typeof pref === "string" && APPROVAL_MODES.has(pref)) {
				const migrated = await command({ type: "set_setting", path: "tools.approvalMode", value: pref });
				if (!migrated.success) return;
				await window.omp.prefs.set("approvalMode", null);
				res = await command({ type: "get_settings", paths: ["tools.approvalMode"] });
			}
		}
		if (!isCurrent()) return;
		if (res.success) {
			const data = res.data as
				| { values?: Record<string, unknown>; provenance?: Record<string, SettingProvenance> }
				| undefined;
			const value = data?.values?.["tools.approvalMode"];
			const finalProvenance = data?.provenance?.["tools.approvalMode"];
			const partial: Partial<SettingsStore> = {
				approvalModeOverridden: hasRuntimeLayer(finalProvenance),
			};
			if (typeof value === "string" && APPROVAL_MODES.has(value)) partial.approvalMode = value as ApprovalMode;
			set(partial);
		}
	} catch {
		// Settings unreadable - keep the current value.
	}
}

/** Setting path → store field for the boolean display keys synced below. */
const DISPLAY_BOOL_MAP: Record<
	string,
	| "hideThinkingBlock"
	| "proseOnlyThinking"
	| "omitThinking"
	| "usageEnabled"
	| "collapseCompacted"
	| "titleState"
	| "goalStatusInFooter"
	| "showProgress"
	| "speechEnabled"
	| "sttEnabled"
	| "emojiAutocomplete"
	| "composerPredictions"
> = {
	"composer.predictions": "composerPredictions",
	hideThinkingBlock: "hideThinkingBlock",
	proseOnlyThinking: "proseOnlyThinking",
	omitThinking: "omitThinking",
	"display.usage.enabled": "usageEnabled",
	"display.collapseCompacted": "collapseCompacted",
	"tui.titleState": "titleState",
	"goal.statusInFooter": "goalStatusInFooter",
	"terminal.showProgress": "showProgress",
	"speech.enabled": "speechEnabled",
	"stt.enabled": "sttEnabled",
	emojiAutocomplete: "emojiAutocomplete",
};
const DISPLAY_SYNC_KEYS = Object.keys(DISPLAY_BOOL_MAP);
/** Agent `magicKeywords.<id>` toggle paths (mirrors Core `modes/magic-keywords.ts` registration). */
const MAGIC_KEYWORD_IDS = ["ultrathink", "chillax", "orchestrate", "workflow", "jevify"] as const;
const MAGIC_KEYWORD_SYNC_KEYS = MAGIC_KEYWORD_IDS.map(id => `magicKeywords.${id}`);

/** Setting path → store field for numeric display keys. */
const DISPLAY_NUM_MAP: Record<string, "pasteMenuThreshold"> = {
	"paste.largeMenuThreshold": "pasteMenuThreshold",
};
const DISPLAY_NUM_KEYS = Object.keys(DISPLAY_NUM_MAP);
const PINNED_AGENTS_PATH = "display.pinnedAgents";
const RUNTIME_MODE_SYNC_PATHS = [
	"display.usage.items",
	// Kept for backward compatibility with pre-19.6 sidecars; Core 19.6+ safely ignores unknown paths.
	"display.showTokenUsage",
	"compaction.enabled",
	"compaction.methodOrder",
	"retry.enabled",
	"steeringMode",
	"followUpMode",
	"interruptMode",
	"steeringTarget",
	"usage.refreshInterval",
	"secrets.enabled",
	"input.continueShortcuts",
	"spelling.autocomplete",
] as const;

/**
 * Read the live display & session-mode config settings into the store. Re-run on
 * session hydration and on every config_update push so edits from the TUI,
 * ContextStrategyBar, ComposerModes, or SettingsWindow stay in sync immediately.
 */
async function syncDisplaySettings(
	set: (partial: Partial<SettingsStore>) => void,
	get: () => SettingsStore,
	command: TabCommand,
	isCurrent: () => boolean,
): Promise<void> {
	try {
		const res = await command({
			type: "get_settings",
			paths: [
				...DISPLAY_SYNC_KEYS,
				...DISPLAY_NUM_KEYS,
				"magicKeywords.enabled",
				...MAGIC_KEYWORD_SYNC_KEYS,
				PINNED_AGENTS_PATH,
				...RUNTIME_MODE_SYNC_PATHS,
			],
		});
		if (!isCurrent()) return;
		if (res.success) {
			const values = (res.data as { values?: Record<string, unknown> } | undefined)?.values;
			const partial: Partial<SettingsStore> = {};
			for (const [path, field] of Object.entries(DISPLAY_BOOL_MAP)) {
				const value = values?.[path];
				if (typeof value === "boolean") partial[field] = value;
			}
			for (const [path, field] of Object.entries(DISPLAY_NUM_MAP)) {
				const value = values?.[path];
				if (typeof value === "number") partial[field] = value;
			}
			const pinnedAgents = values?.[PINNED_AGENTS_PATH];
			if (typeof pinnedAgents === "string" && PINNED_AGENTS_MODES.has(pinnedAgents))
				partial.pinnedAgents = pinnedAgents as PinnedAgentsMode;
			const rawUsageItems = values?.["display.usage.items"];
			if (Array.isArray(rawUsageItems)) {
				partial.usageItems = rawUsageItems.filter((item): item is string => typeof item === "string");
			}
			const effectiveUsageEnabled = typeof partial.usageEnabled === "boolean" ? partial.usageEnabled : undefined;
			const effectiveUsageItems = partial.usageItems;
			if (effectiveUsageEnabled !== undefined || effectiveUsageItems !== undefined) {
				const current = get();
				const enabled = effectiveUsageEnabled ?? current.usageEnabled;
				const items = effectiveUsageItems ?? current.usageItems;
				partial.showTokenUsage = enabled && items.some(item => item.startsWith("request."));
			} else if (typeof values?.["display.showTokenUsage"] === "boolean") {
				// Backward compatibility for older sidecars that still emit legacy `display.showTokenUsage`.
				partial.showTokenUsage = values["display.showTokenUsage"];
			}
			const compactionEnabled = values?.["compaction.enabled"];
			const compactionMethods = values?.["compaction.methodOrder"];
			if (typeof compactionEnabled === "boolean") {
				const hasMethods = !Array.isArray(compactionMethods) || compactionMethods.length > 0;
				partial.autoCompaction = compactionEnabled && hasMethods;
			}
			const retryEnabled = values?.["retry.enabled"];
			if (typeof retryEnabled === "boolean") partial.autoRetry = retryEnabled;
			const steeringMode = values?.steeringMode;
			if (steeringMode === "all" || steeringMode === "one-at-a-time") partial.steeringMode = steeringMode;
			const followUpMode = values?.followUpMode;
			if (followUpMode === "all" || followUpMode === "one-at-a-time") partial.followUpMode = followUpMode;
			const interruptMode = values?.interruptMode;
			if (interruptMode === "immediate" || interruptMode === "wait") partial.interruptMode = interruptMode;
			const steeringTarget = values?.steeringTarget;
			if (steeringTarget === "steer" || steeringTarget === "aside") partial.steeringTarget = steeringTarget;
			const usageRefreshInterval = values?.["usage.refreshInterval"];
			if (typeof usageRefreshInterval === "string" && USAGE_REFRESH_INTERVALS.has(usageRefreshInterval)) {
				partial.usageRefreshInterval = usageRefreshInterval as UsageRefreshInterval;
			}
			const secretsEnabled = values?.["secrets.enabled"];
			if (typeof secretsEnabled === "string" && SECRETS_MODES.has(secretsEnabled)) {
				partial.secretsMode = secretsEnabled as SecretsMode;
			} else if (typeof secretsEnabled === "boolean") {
				partial.secretsMode = secretsEnabled ? "on" : "off";
			}
			const magicKeywordsEnabled = values?.["magicKeywords.enabled"];
			if (typeof magicKeywordsEnabled === "boolean") partial.magicKeywordsEnabled = magicKeywordsEnabled;
			const hasMagicKeywordValue = MAGIC_KEYWORD_IDS.some(
				id => typeof values?.[`magicKeywords.${id}`] === "boolean",
			);
			if (hasMagicKeywordValue) {
				partial.magicKeywordsOff = new Set(
					MAGIC_KEYWORD_IDS.filter(id => values?.[`magicKeywords.${id}`] === false),
				);
			}
			const continueShortcuts = values?.["input.continueShortcuts"];
			if (Array.isArray(continueShortcuts) && continueShortcuts.every(item => typeof item === "string")) {
				partial.continueShortcuts = continueShortcuts;
			}
			const spellingAutocomplete = values?.["spelling.autocomplete"];
			if (typeof spellingAutocomplete === "string") {
				partial.spellingAutocomplete = spellingAutocomplete;
			} else if (typeof spellingAutocomplete === "boolean") {
				partial.spellingAutocomplete = spellingAutocomplete ? "auto" : "off";
			}
			if (Object.keys(partial).length > 0) set({ ...partial, displaySettingsHydrated: true });
			else set({ displaySettingsHydrated: true });
		} else {
			set({ displaySettingsHydrated: true });
		}
	} catch {
		// Settings unreadable - keep the current values, but unblock polling.
		if (isCurrent()) set({ displaySettingsHydrated: true });
	}
}

export const createSettingsStore = (command: TabCommand = activeTabCommand) => {
	let approvalSyncVersion = 0;
	let displaySyncVersion = 0;
	return createStore<SettingsStore>()((set, get) => {
		const syncApproval = (): Promise<void> => {
			const version = ++approvalSyncVersion;
			return syncApprovalMode(set, command, () => version === approvalSyncVersion);
		};
		const syncDisplay = (): Promise<void> => {
			const version = ++displaySyncVersion;
			return syncDisplaySettings(set, get, command, () => version === displaySyncVersion);
		};
		const applyApprovalSetting = async (
			value: ApprovalMode | undefined,
			scope: "runtime" | "global",
		): Promise<void> => {
			const version = ++approvalSyncVersion;
			try {
				const res = await command({ type: "set_setting", path: "tools.approvalMode", value, scope });
				if (version !== approvalSyncVersion) return;
				if (!res.success) throw new Error(res.error);
				const data = res.data as { value?: unknown; provenance?: SettingProvenance } | undefined;
				if (data?.provenance && typeof data.value === "string" && APPROVAL_MODES.has(data.value)) {
					set({
						approvalMode: data.value as ApprovalMode,
						approvalModeOverridden: hasRuntimeLayer(data.provenance),
					});
				} else {
					await syncApproval();
				}
			} catch (error) {
				if (version === approvalSyncVersion)
					toast({ variant: "error", title: translate("settings.saveFailed"), message: String(error) });
			}
		};
		return {
			...initialState,
			setFromState: state => {
				set({
					steeringMode: state.steeringMode,
					followUpMode: state.followUpMode,
					interruptMode: state.interruptMode,
					...(state.steeringTarget === "steer" || state.steeringTarget === "aside"
						? { steeringTarget: state.steeringTarget }
						: undefined),
					autoCompaction: state.autoCompactionEnabled,
					autoRetry: state.autoRetryEnabled,
					...(Array.isArray(state.continueShortcuts)
						? { continueShortcuts: [...state.continueShortcuts] }
						: undefined),
				});
				void syncApproval();
				void syncDisplay();
			},
			setApprovalMode: (mode, scope = "runtime") => applyApprovalSetting(mode, scope),
			resetApprovalModeOverride: () => applyApprovalSetting(undefined, "runtime"),
			syncDisplaySettings: syncDisplay,
			syncApproval,
			update: partial => set(partial),
			reset: () => {
				approvalSyncVersion++;
				displaySyncVersion++;
				set(initialState);
			},
		};
	});
};

const defaultSettingsStore = createSettingsStore();
export const useSettingsStore = createScopedStoreHook("settings", defaultSettingsStore);
