import { GUI_DISPLAY_LEGACY_PATHS } from "../../lib/display-preferences";
/**
 * Settings schema helpers: condition-gated visibility and tab/group
 * bucketing, mirroring the TUI's settings-defs.ts. Extracted verbatim from
 * SettingsWindow.tsx.
 */

import type { SettingEntry } from "../../../shared/rpc-types";
import { settingSearchText } from "./schema-localization";

const IS_MACOS = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

const isNotProjectOwned = (entry: SettingEntry, scope?: "global" | "project"): boolean =>
	scope !== "project" && entry.provenance?.layers.at(-1) !== "project";

/**
 * Client-evaluable visibility gates, mirroring the TUI's CONDITIONS table
 * (settings-defs.ts). Each key is a `condition` name carried on the schema
 * entry; the predicate reads the current settings values (and optional scope/entry).
 */
const CONDITION_EVALUATORS: Record<
	string,
	(values: Record<string, unknown>, scope: "global" | "project" | undefined, entry: SettingEntry) => boolean
> = {
	composerPredictionsEnabled: values => values["composer.predictions"] === true,
	advisorEnabled: values => values["advisor.enabled"] === true,
	hindsightActive: values => values["memory.backend"] === "hindsight",
	mnemopiActive: values => values["memory.backend"] === "mnemopi",
	autolearnActive: values => values["autolearn.enabled"] === true,
	autoThinkingActive: values => values.defaultThinkingLevel === "auto",
	usageAwareFallbackEnabled: values => values["retry.usageAwareFallback"] === true,
	planModeEnabled: values => values["plan.enabled"] === true,
	vimModeEnabled: values => values["tui.vimMode"] === true,
	planAutosaveEnabled: values => values["plan.enabled"] === true && values["plan.autosave"] === true,
	unexpectedStopDetection: values => values["features.unexpectedStopDetection"] === true,
	usageLinesShown: values => values["display.usage.enabled"] !== false,
	requestUsageShown: values =>
		values["display.usage.enabled"] !== false &&
		Array.isArray(values["display.usage.items"]) &&
		values["display.usage.items"].some(item => typeof item === "string" && item.startsWith("request.")),
	macOS: () => IS_MACOS,
	nativeRendering: () => false,
	hasImageProtocol: () => false,
	contextFilesExtraNotProject: (_values, scope, entry) => isNotProjectOwned(entry, scope),
	lspLocalBinariesNotProject: (_values, scope, entry) => isNotProjectOwned(entry, scope),
	lspProjectConfigNotProject: (_values, scope, entry) => isNotProjectOwned(entry, scope),
	lspWorkspaceDiagnosticsNotProject: (_values, scope, entry) => isNotProjectOwned(entry, scope),
	perCallModelAllowNotProject: (_values, scope, entry) => isNotProjectOwned(entry, scope),
	restrictedFoldersNotProject: (_values, scope, entry) => isNotProjectOwned(entry, scope),
	textToolCallsNotProject: (_values, scope, entry) => isNotProjectOwned(entry, scope),
	unpausedProvidersNotProject: (_values, scope, entry) => isNotProjectOwned(entry, scope),
	spotlightEnabled: values => values["spotlight.experiment.enabled"] === true,
};

/**
 * Condition-gated visibility (TUI #defToItem parity): an entry is hidden only
 * when its condition names a known, client-evaluable gate that currently
 * resolves false. Unknown gates fail open (visible).
 */
function isSettingVisible(entry: SettingEntry, values: Record<string, unknown>, scope?: "global" | "project"): boolean {
	if (entry.condition === undefined) return true;
	const evaluate = CONDITION_EVALUATORS[entry.condition];
	return evaluate === undefined ? true : evaluate(values, scope, entry);
}

/** Terminal display settings and equivalents owned by GUI preferences. */
const TERMINAL_DISPLAY_SETTINGS = new Set([
	"tui.screen",
	"tui.exitTranscript",
	"tui.fullscreenMouse",
	"tui.copyOnSelect",
	"tui.scrollbar",
	"tui.wheelLines",
	...GUI_DISPLAY_LEGACY_PATHS,
	"tui.resizeScrollback",
	"statusLine.preset",
	"display.showTurnTime",
	"theme.dark",
	"theme.light",
	"tui.tight",
	"tui.spinnerInterval",
	"colorBlindMode",
	"spelling.typoDetection",
	"spelling.autocorrect",
	// Vim mode's indicator is rendered only by the TUI status line. Keeping the
	// schema row out of the GUI prevents a control that can never affect this
	// renderer from being advertised under a conditional gate.
	"tui.vimModeDisplay",
	"tui.mouse",
	"tui.maxInlineImageColumns",
	"tui.maxInlineImageRows",
	"tui.maxInlineImages",
	"statusLine.leftSegments",
	"statusLine.rightSegments",
	"statusLine.segmentOptions",
	"extensionRenderers.assistantText",
	"extensionRenderers.transcriptPresenters",
	// OSC 7501 status goes to the hosting terminal, which the GUI is not.
	"terminal.programStatus",
	// Consumed only by the TUI input controller; GUI submission goes through RPC.
	"input.bareExitOnEmptySession",
	"input.bareSlashCommands",
	// Rendered only by TUI transcript widgets; the GUI renders its own
	// thinking blocks and subagent rows, and captions no steps.
	"expandThinkingBlocks",
	"display.stepSummaries",
	"display.subagentLivePreview",
	// These invite the agent to emit terminal-graphics output (sixels/inline
	// images and auto-drawn charts) that the GUI does not render.
	"tui.renderSvg",
	"tui.autoGraph",
	// Rows pushed off a TUI viewport reaching its scrollback — the GUI renders
	// its own transcript, which has no displaced-rows concept.
	"tui.completeScrollback",
	// Vim modal editing needs a terminal text buffer; the DOM composer cannot
	// host it, so the toggle can never take effect here.
	"tui.vimMode",
	// Tags read results text/markdown for the TUI's formatted preview; the GUI
	// renderer never reads contentType, so the flag changes nothing here.
	"read.renderMarkdown",
	// `omp stream` is a CLI subcommand with no RPC surface — its server and
	// redaction settings can never be exercised from this app.
	"stream.serverUrl",
	"stream.redactPatterns",
	// Only the TUI editor implements cleared-draft recall (Ctrl+C → Up/Down);
	// the GUI composer keeps its own history and never reads this flag.
	"composer.recallClearedDrafts",
	// Tern-specific native composer status bar segments; the GUI renders its own composer controls.
	"composer.bar",
	// Terminal title prefix and TUI-specific keyboard confirmation/approval guards
	// have no effect in the Electron desktop window.
	"tui.titlePrefix",
	"input.confirmExit",
	"input.confirmClear",
	"input.confirmInterrupt",
	"tools.approvalKeys",
	// TUI-only stalled request status line delay and terminal large-paste auto-file
	// threshold (neither is consumed by the Electron GUI renderer).
	"display.requestStatusDelaySeconds",
	"paste.autoFileThreshold",
	// Requires Tern (`btw.ternActions`) or `tuiTranscript` (`features.yieldToAsk`);
	// inert in the Electron GUI renderer.
	"btw.ternActions",
	"features.yieldToAsk",
]);

export function isSettingSupportedInGui(entry: { path?: string; tuiOnly?: boolean }): boolean {
	return entry.tuiOnly !== true && !TERMINAL_DISPLAY_SETTINGS.has(entry.path ?? "");
}

export function isSettingVisibleInGui(
	entry: SettingEntry,
	values: Record<string, unknown>,
	scope?: "global" | "project",
): boolean {
	return isSettingSupportedInGui(entry) && isSettingVisible(entry, values, scope);
}

/**
 * Bucket one tab's entries for rendering: ungrouped settings first (no
 * heading), then groups in the schema-declared order, with groups missing
 * from the declared order appended defensively at the end.
 */
export function groupSchemaEntries(
	entries: SettingEntry[],
	tabId: string,
	groups: string[],
): {
	tabEntries: SettingEntry[];
	ungrouped: SettingEntry[];
	orderedGroups: { name: string; entries: SettingEntry[] }[];
} {
	const tabEntries = entries.filter(entry => entry.tab === tabId);
	const byGroup = new Map<string, SettingEntry[]>();
	const ungrouped: SettingEntry[] = [];
	for (const entry of tabEntries) {
		if (entry.group === undefined) {
			ungrouped.push(entry);
			continue;
		}
		const list = byGroup.get(entry.group) ?? [];
		list.push(entry);
		byGroup.set(entry.group, list);
	}
	const ordered = groups.filter(group => byGroup.has(group));
	for (const name of byGroup.keys()) {
		if (!ordered.includes(name)) ordered.push(name);
	}
	return {
		tabEntries,
		ungrouped,
		orderedGroups: ordered.map(name => ({ name, entries: byGroup.get(name) ?? [] })),
	};
}

const CAPABILITIES_TAB_ID = "capabilities";
const RESOURCES_TAB_ID = "resources";
export const GUI_TAB_ID = "gui";
export const GENERAL_SCHEMA_TABS: ReadonlySet<string> = new Set(["appearance", "interaction"]);

export function resolveSettingsTarget(target: string | null | undefined): {
	tab: string;
	resourceTab?: "plugins" | "marketplaces" | "templates" | "memory";
} {
	const requested = target || CAPABILITIES_TAB_ID;
	if (GENERAL_SCHEMA_TABS.has(requested)) return { tab: GUI_TAB_ID };
	if (!requested.startsWith(`${RESOURCES_TAB_ID}:`)) return { tab: requested };
	const resource = requested.slice(RESOURCES_TAB_ID.length + 1);
	const resourceTab: "plugins" | "marketplaces" | "templates" | "memory" =
		resource === "marketplaces" || resource === "templates" || resource === "memory" ? resource : "plugins";
	return { tab: RESOURCES_TAB_ID, resourceTab };
}

export function matchesSettingSearch(entry: SettingEntry, query: string): boolean {
	const haystack = [entry.path, entry.label, entry.description, settingSearchText(entry.path)]
		.join(" ")
		.normalize("NFKC")
		.toLowerCase();
	return query
		.normalize("NFKC")
		.toLowerCase()
		.trim()
		.split(/\s+/)
		.every(word => haystack.includes(word));
}
