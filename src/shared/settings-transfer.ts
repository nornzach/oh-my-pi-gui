/**
 * Portable settings transfer bundle schema and pure cross-platform conversion
 * helpers (#104). Shared by Electron main (filesystem/SQLite I/O) and renderer
 * (preview/result UI and Core RPC application).
 */

import { parseChord, serializeChord } from "./chord";

export const SETTINGS_BUNDLE_SCHEMA_VERSION = 1;
export const MAX_SETTINGS_BUNDLE_BYTES = 4 * 1024 * 1024;

export type SettingsTransferCategory = "gui" | "keymapsAndThemes" | "agentSettings" | "credentials" | "environment";

export const SETTINGS_TRANSFER_CATEGORIES: readonly SettingsTransferCategory[] = [
	"gui",
	"keymapsAndThemes",
	"agentSettings",
	"credentials",
	"environment",
];

/** Portable electron-store keys that move cleanly across devices. */
export const PORTABLE_GUI_PREF_KEYS = [
	"themeName",
	"theme",
	"language",
	"fontSize",
	"interfaceFont",
	"codeFont",
	"compactDensity",
	"colorBlindMode",
	"followAgentTheme",
	"chatWidth",
	"composerRows",
	"composerFontScale",
	"codeLineNumbers",
	"transcriptDetail",
	"thinkingExpanded",
	"autoCollapseProcess",
	"collapseLargePastes",
	"askInline",
	"approvalInline",
	"chatImagePopup",
	"shiftEnterToSend",
	"externalTextFiles",
	"linkOpenMode",
	"notifications",
	"notificationsWhenFocused",
	"notificationBadges",
	"confirmSessionDelete",
	"closeToTray",
	"defaultPanelTab",
	"tabWidth",
	"tabRows",
	"tabProjectName",
	"singleTabMode",
	"sidebarQuotas",
	"sidebarSessionModel",
	"displayPreferences",
	"proxyUrl",
	"proxyDirect",
] as const;

export type PortableGuiPrefKey = (typeof PORTABLE_GUI_PREF_KEYS)[number];

/** Core global settings whose values are filesystem paths needing cross-platform validation. */
export const AGENT_PATH_SETTING_KEYS: ReadonlySet<string> = new Set(["shell.path", "ovnfs.path"]);

export interface ExportedAuthCredential {
	provider: string;
	credentialType: string;
	data: string;
	identityKey?: string | null;
}

export interface ExportedCustomTheme {
	id: string;
	fileName: string;
	theme: Record<string, unknown>;
}

export interface ExportedSidebarPortable {
	workspaceSort?: "recent" | "name";
	pinnedNavIds?: string[] | null;
}

export interface ExportedEnvironmentSection {
	workspaces?: {
		registered?: string[];
		pinned?: string[];
		aliases?: Record<string, string>;
	};
	launchProfiles?: Record<string, Record<string, unknown>>;
	configEditor?: string;
	pluginCatalogsTrusted?: string[];
	mcp?: Record<string, unknown>;
	ssh?: Record<string, unknown>;
}

export interface ExportedCredentialsSection {
	authCredentials?: ExportedAuthCredential[];
	/** Number of OS-keychain-encrypted credentials on the source machine that could not be exported. */
	sealedCount?: number;
	modelsYaml?: string;
}

export interface SettingsTransferBundle {
	schemaVersion: number;
	exportedAt: string;
	appVersion: string;
	sourcePlatform: string;
	sourceHomeDir?: string;
	gui?: Record<string, unknown>;
	sidebarPortable?: ExportedSidebarPortable;
	keymaps?: {
		overrides?: Record<string, string[]>;
		disabled?: string[];
	};
	customThemes?: ExportedCustomTheme[];
	agentSettings?: Record<string, unknown>;
	agentSecretSettings?: Record<string, unknown>;
	credentials?: ExportedCredentialsSection;
	environment?: ExportedEnvironmentSection;
}

export type TransferReasonCode =
	| "path_missing"
	| "path_platform_incompatible"
	| "path_relocated"
	| "shortcut_converted"
	| "shortcut_invalid"
	| "shortcut_meta_ctrl_unsupported"
	| "shortcut_unknown_action"
	| "shortcut_conflict"
	| "setting_unknown"
	| "setting_rejected"
	| "invalid_value"
	| "proxy_unsupported"
	| "credentials_sealed"
	| "models_invalid_yaml"
	| "ssh_key_missing"
	| "mcp_command_missing"
	| "theme_invalid";

export interface TransferEntryReport {
	category: SettingsTransferCategory;
	item: string;
	reasonCode: TransferReasonCode;
	from?: string;
	to?: string;
	detail?: string;
}

export interface SettingsTransferCategoryCounts {
	gui: number;
	keymapsAndThemes: number;
	agentSettings: number;
	credentials: number;
	environment: number;
}

export interface SettingsTransferPreview {
	previewId: string;
	filePath: string;
	fileName: string;
	schemaVersion: number;
	exportedAt: string;
	appVersion: string;
	sourcePlatform: string;
	targetPlatform: string;
	crossPlatform: boolean;
	counts: SettingsTransferCategoryCounts;
	sealedCredentialsCount: number;
}

export interface SettingsTransferExportRequest {
	categories: SettingsTransferCategory[];
	agentSettings?: Record<string, unknown>;
	agentSecretSettings?: Record<string, unknown>;
}

export interface SettingsTransferExportResult {
	cancelled?: boolean;
	filePath?: string;
	counts: SettingsTransferCategoryCounts;
	sealedCredentialsCount: number;
}

export interface SettingsTransferImportApplyRequest {
	previewId: string;
	categories: SettingsTransferCategory[];
}

export interface SettingsTransferMainApplyResult {
	importedCounts: SettingsTransferCategoryCounts;
	converted: TransferEntryReport[];
	skipped: TransferEntryReport[];
	warnings: TransferEntryReport[];
	restartRequired: boolean;
	appliedGuiPrefs: Record<string, unknown>;
	appliedSidebarPortable?: ExportedSidebarPortable;
	appliedWorkspaces: boolean;
	appliedCustomThemes: boolean;
	/** Raw keymaps from the bundle (still needs renderer-side action & conflict validation). */
	keymapsToApply?: {
		sourcePlatform: string;
		targetPlatform: string;
		overrides?: Record<string, string[]>;
		disabled?: string[];
	};
	/** Path-validated global Core settings ready for renderer `rpc.setSetting`. */
	agentSettingsToApply: Record<string, unknown>;
	agentSecretSettingsToApply: Record<string, unknown>;
}

export interface SettingsTransferImportSummary {
	sourcePlatform: string;
	targetPlatform: string;
	crossPlatform: boolean;
	importedCounts: SettingsTransferCategoryCounts;
	converted: TransferEntryReport[];
	skipped: TransferEntryReport[];
	warnings: TransferEntryReport[];
	restartRequired: boolean;
}

export const GUI_FONT_SIZE_MIN = 10;
export const GUI_FONT_SIZE_MAX = 20;

/** Whitelisted boolean keys under `displayPreferences` (mirrors renderer/lib/display-preferences.ts). */
export const DISPLAY_PREF_BOOL_KEYS = [
	"hideThinkingBlock",
	"proseOnlyThinking",
	"showTokenUsage",
	"collapseCompacted",
	"titleState",
	"goalStatusInFooter",
	"showProgress",
	"emojiAutocomplete",
] as const;

const DISPLAY_PREF_BOOL_KEY_SET: ReadonlySet<string> = new Set(DISPLAY_PREF_BOOL_KEYS);

/** Guard against prototype-pollution keys when iterating untrusted JSON objects. */
export function isSafeRecordKey(key: string): boolean {
	return key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

/** Validate and pick whitelisted fields from an imported `displayPreferences` object. */
export function sanitizeDisplayPreferences(
	raw: unknown,
): { valid: Record<string, boolean | number>; invalidKeys: string[] } | null {
	if (!isPlainObject(raw)) return null;
	const valid: Record<string, boolean | number> = {};
	const invalidKeys: string[] = [];
	for (const [key, value] of Object.entries(raw)) {
		if (!isSafeRecordKey(key)) continue;
		if (DISPLAY_PREF_BOOL_KEY_SET.has(key)) {
			if (typeof value === "boolean") valid[key] = value;
			else invalidKeys.push(key);
			continue;
		}
		if (key === "pasteMenuThreshold") {
			if (typeof value === "number" && Number.isInteger(value) && value >= 0) valid[key] = value;
			else invalidKeys.push(key);
			continue;
		}
		invalidKeys.push(key);
	}
	return { valid, invalidKeys };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function emptyCategoryCounts(): SettingsTransferCategoryCounts {
	return { gui: 0, keymapsAndThemes: 0, agentSettings: 0, credentials: 0, environment: 0 };
}

/** Summarize how many items each category holds in a parsed bundle. */
export function countBundleItems(bundle: SettingsTransferBundle): SettingsTransferCategoryCounts {
	const counts = emptyCategoryCounts();
	if (isPlainObject(bundle.gui)) counts.gui += Object.keys(bundle.gui).length;
	if (isPlainObject(bundle.sidebarPortable)) {
		if (bundle.sidebarPortable.workspaceSort !== undefined) counts.gui += 1;
		if (bundle.sidebarPortable.pinnedNavIds !== undefined) counts.gui += 1;
	}
	if (isPlainObject(bundle.keymaps)) {
		if (isPlainObject(bundle.keymaps.overrides)) {
			counts.keymapsAndThemes += Object.keys(bundle.keymaps.overrides).length;
		}
		if (Array.isArray(bundle.keymaps.disabled)) {
			counts.keymapsAndThemes += bundle.keymaps.disabled.length;
		}
	}
	if (Array.isArray(bundle.customThemes)) {
		counts.keymapsAndThemes += bundle.customThemes.length;
	}
	if (isPlainObject(bundle.agentSettings)) {
		counts.agentSettings += Object.keys(bundle.agentSettings).length;
	}
	if (isPlainObject(bundle.agentSecretSettings)) {
		counts.credentials += Object.keys(bundle.agentSecretSettings).length;
	}
	if (isPlainObject(bundle.credentials)) {
		if (Array.isArray(bundle.credentials.authCredentials)) {
			counts.credentials += bundle.credentials.authCredentials.length;
		}
		if (typeof bundle.credentials.modelsYaml === "string" && bundle.credentials.modelsYaml.trim().length > 0) {
			counts.credentials += 1;
		}
	}
	if (bundle.environment && typeof bundle.environment === "object" && !Array.isArray(bundle.environment)) {
		const env = bundle.environment;
		if (env.workspaces && typeof env.workspaces === "object" && !Array.isArray(env.workspaces)) {
			const uniqueWorkspaces = new Set<string>();
			if (Array.isArray(env.workspaces.registered)) {
				for (const item of env.workspaces.registered)
					if (typeof item === "string" && item) uniqueWorkspaces.add(item);
			}
			if (Array.isArray(env.workspaces.pinned)) {
				for (const item of env.workspaces.pinned) if (typeof item === "string" && item) uniqueWorkspaces.add(item);
			}
			if (isPlainObject(env.workspaces.aliases)) {
				for (const [key, value] of Object.entries(env.workspaces.aliases)) {
					if (isSafeRecordKey(key) && key && typeof value === "string" && value.trim()) uniqueWorkspaces.add(key);
				}
			}
			counts.environment += uniqueWorkspaces.size;
		}
		if (isPlainObject(env.launchProfiles)) counts.environment += Object.keys(env.launchProfiles).length;
		if (typeof env.configEditor === "string" && env.configEditor.trim()) counts.environment += 1;
		if (Array.isArray(env.pluginCatalogsTrusted)) counts.environment += env.pluginCatalogsTrusted.length;
		if (isPlainObject(env.mcp) && isPlainObject(env.mcp.mcpServers)) {
			counts.environment += Object.keys(env.mcp.mcpServers).length;
		}
		if (isPlainObject(env.ssh) && isPlainObject(env.ssh.hosts)) {
			counts.environment += Object.keys(env.ssh.hosts).length;
		}
	}
	return counts;
}

/** Parse and structurally validate a raw JSON settings transfer bundle. */
export function parseSettingsTransferBundle(rawText: string): SettingsTransferBundle {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (cause) {
		throw new Error(`Invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
	}
	if (!isPlainObject(parsed)) {
		throw new Error("Settings file must be a JSON object");
	}
	const version = parsed.schemaVersion;
	if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
		throw new Error("Not a valid OMP settings export file (missing schemaVersion)");
	}
	if (version > SETTINGS_BUNDLE_SCHEMA_VERSION) {
		throw new Error(
			`Unsupported settings export schemaVersion ${version} (max supported: ${SETTINGS_BUNDLE_SCHEMA_VERSION})`,
		);
	}
	return {
		schemaVersion: version,
		exportedAt: typeof parsed.exportedAt === "string" ? parsed.exportedAt : "",
		appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : "",
		sourcePlatform: typeof parsed.sourcePlatform === "string" ? parsed.sourcePlatform : "unknown",
		...(typeof parsed.sourceHomeDir === "string" && parsed.sourceHomeDir
			? { sourceHomeDir: parsed.sourceHomeDir }
			: {}),
		...(isPlainObject(parsed.gui) ? { gui: parsed.gui } : {}),
		...(isPlainObject(parsed.sidebarPortable)
			? { sidebarPortable: parsed.sidebarPortable as ExportedSidebarPortable }
			: {}),
		...(isPlainObject(parsed.keymaps) ? { keymaps: parsed.keymaps as SettingsTransferBundle["keymaps"] } : {}),
		...(Array.isArray(parsed.customThemes) ? { customThemes: parsed.customThemes as ExportedCustomTheme[] } : {}),
		...(isPlainObject(parsed.agentSettings) ? { agentSettings: parsed.agentSettings } : {}),
		...(isPlainObject(parsed.agentSecretSettings) ? { agentSecretSettings: parsed.agentSecretSettings } : {}),
		...(isPlainObject(parsed.credentials) ? { credentials: parsed.credentials as ExportedCredentialsSection } : {}),
		...(isPlainObject(parsed.environment) ? { environment: parsed.environment as ExportedEnvironmentSection } : {}),
	};
}

// ============================================================================
// Cross-platform path & shortcut translation
// ============================================================================

export interface PathTranslationOptions {
	sourcePlatform: string;
	targetPlatform: string;
	sourceHomeDir?: string;
	targetHomeDir: string;
	pathExists: (candidate: string) => boolean;
}

export type PathTranslationResult =
	| { status: "same"; value: string }
	| { status: "converted"; value: string; reasonCode: "path_relocated" }
	| {
			status: "skipped";
			candidate?: string;
			reasonCode: "path_missing" | "path_platform_incompatible" | "invalid_value";
	  };

function isWindowsPath(value: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function isPosixAbsolutePath(value: string): boolean {
	return value.startsWith("/");
}

function isMacAppBundlePath(value: string): boolean {
	return /\.app(?:[\\/]|$)/i.test(value) || value.startsWith("/Applications/") || value.startsWith("~/Applications/");
}

function trimTrailingSlashes(value: string): string {
	return value.replace(/[\\/]+$/, "");
}

function stripHomePrefix(rawPath: string, sourceHomeDir: string | undefined, sourceIsWin: boolean): string | null {
	if (rawPath === "~") return "";
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return rawPath.slice(2);
	if (!sourceHomeDir) return null;
	const home = trimTrailingSlashes(sourceHomeDir);
	if (!home) return null;
	const normalizedRaw = sourceIsWin ? rawPath.replaceAll("/", "\\").toLowerCase() : rawPath;
	const normalizedHome = sourceIsWin ? home.replaceAll("/", "\\").toLowerCase() : home;
	if (normalizedRaw === normalizedHome) return "";
	const sep = sourceIsWin ? "\\" : "/";
	if (normalizedRaw.startsWith(`${normalizedHome}${sep}`)) {
		return rawPath.slice(home.length + 1);
	}
	return null;
}

function joinForTarget(base: string, relative: string, targetIsWin: boolean): string {
	const sep = targetIsWin ? "\\" : "/";
	const cleanBase = trimTrailingSlashes(targetIsWin ? base.replaceAll("/", "\\") : base.replaceAll("\\", "/"));
	const segments = relative.split(/[\\/]+/).filter(Boolean);
	return segments.length > 0 ? `${cleanBase}${sep}${segments.join(sep)}` : cleanBase;
}

/**
 * Adapt a filesystem path across machines and operating systems:
 * - Relocates paths under `sourceHomeDir` (or `~/`) onto `targetHomeDir`
 * - Rejects macOS `.app` bundles on non-macOS and incompatible drive/root paths across Win ↔ POSIX
 * - Verifies that the final candidate exists on the target machine
 */
export function translatePathForPlatform(rawPath: string, options: PathTranslationOptions): PathTranslationResult {
	const trimmed = rawPath.trim();
	if (!trimmed) return { status: "skipped", reasonCode: "invalid_value" };

	const sourceIsWin = options.sourcePlatform === "win32" || isWindowsPath(trimmed);
	const targetIsWin = options.targetPlatform === "win32";

	if (options.targetPlatform !== "darwin" && isMacAppBundlePath(trimmed)) {
		return { status: "skipped", reasonCode: "path_platform_incompatible" };
	}

	const relativeToHome = stripHomePrefix(trimmed, options.sourceHomeDir, sourceIsWin);
	if (relativeToHome !== null) {
		const candidate = joinForTarget(options.targetHomeDir, relativeToHome, targetIsWin);
		if (!options.pathExists(candidate)) {
			return { status: "skipped", candidate, reasonCode: "path_missing" };
		}
		return candidate === trimmed
			? { status: "same", value: candidate }
			: { status: "converted", value: candidate, reasonCode: "path_relocated" };
	}

	if (targetIsWin && isPosixAbsolutePath(trimmed)) {
		return { status: "skipped", reasonCode: "path_platform_incompatible" };
	}
	if (!targetIsWin && isWindowsPath(trimmed)) {
		return { status: "skipped", reasonCode: "path_platform_incompatible" };
	}

	const candidate = targetIsWin ? trimmed.replaceAll("/", "\\") : trimmed;
	if (!options.pathExists(candidate)) {
		return { status: "skipped", candidate, reasonCode: "path_missing" };
	}
	return candidate === trimmed
		? { status: "same", value: candidate }
		: { status: "converted", value: candidate, reasonCode: "path_relocated" };
}

export type ChordTranslationResult =
	| { status: "same"; value: string }
	| { status: "converted"; value: string; reasonCode: "shortcut_converted" }
	| { status: "skipped"; reasonCode: "shortcut_invalid" | "shortcut_meta_ctrl_unsupported" };

/**
 * Adapt a canonical GUI shortcut chord across macOS ↔ Windows/Linux:
 * - macOS → Windows/Linux: converts single-`⌘` chords to `⌃`; rejects combined `⌃+⌘` chords
 * - Windows/Linux → macOS: converts `⌃` to `⌘` when the action's macOS default uses `⌘`
 */
export function translateChordForPlatform(
	rawChord: string,
	sourcePlatform: string,
	targetPlatform: string,
	options?: { preferMetaOnMac?: boolean },
): ChordTranslationResult {
	const parsed = parseChord(rawChord);
	if (!parsed) return { status: "skipped", reasonCode: "shortcut_invalid" };
	const canonical = serializeChord(parsed);

	if (sourcePlatform === "darwin" && targetPlatform !== "darwin") {
		if (parsed.meta && parsed.ctrl) {
			return { status: "skipped", reasonCode: "shortcut_meta_ctrl_unsupported" };
		}
		if (parsed.meta && !parsed.ctrl) {
			const converted = serializeChord({ ...parsed, meta: false, ctrl: true });
			return { status: "converted", value: converted, reasonCode: "shortcut_converted" };
		}
		return { status: "same", value: canonical };
	}

	if (sourcePlatform !== "darwin" && targetPlatform === "darwin") {
		if (parsed.ctrl && !parsed.meta && options?.preferMetaOnMac) {
			const converted = serializeChord({ ...parsed, ctrl: false, meta: true });
			return { status: "converted", value: converted, reasonCode: "shortcut_converted" };
		}
		return { status: "same", value: canonical };
	}

	return { status: "same", value: canonical };
}

export function platformDisplayName(platform: string): string {
	switch (platform) {
		case "darwin":
			return "macOS";
		case "win32":
			return "Windows";
		case "linux":
			return "Linux";
		default:
			return platform || "Unknown";
	}
}
