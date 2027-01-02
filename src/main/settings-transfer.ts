/**
 * Main-process settings export & import engine (#104).
 *
 * Reads and writes portable GUI prefs, custom GUI themes, Core credential DB
 * (`agent.db`), `models.yml`, `mcp.json`, `ssh.json`, and local environment
 * entries with cross-platform path conversion and detailed per-item reporting.
 */

import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMap, parseDocument } from "yaml";
import { CONFIG_EDITOR_PREF } from "../shared/config-editor";
import { KEYMAP_DISABLED_PREF, KEYMAP_OVERRIDES_PREF } from "../shared/hotkeys";
import { LANGUAGES } from "../shared/languages";
import { parseLaunchProfile } from "../shared/launch-profile";
import { isUnsupportedProxyUrl } from "../shared/proxy";
import {
	AGENT_PATH_SETTING_KEYS,
	countBundleItems,
	type ExportedAuthCredential,
	type ExportedCustomTheme,
	type ExportedEnvironmentSection,
	type ExportedSidebarPortable,
	emptyCategoryCounts,
	GUI_FONT_SIZE_MAX,
	GUI_FONT_SIZE_MIN,
	isSafeRecordKey,
	PORTABLE_GUI_PREF_KEYS,
	SETTINGS_BUNDLE_SCHEMA_VERSION,
	type SettingsTransferBundle,
	type SettingsTransferCategory,
	type SettingsTransferCategoryCounts,
	type SettingsTransferExportRequest,
	type SettingsTransferMainApplyResult,
	sanitizeDisplayPreferences,
	type TransferEntryReport,
	translatePathForPlatform,
} from "../shared/settings-transfer";
import { readCustomThemes, saveCustomTheme } from "./custom-themes";

const MAX_MODELS_YML_BYTES = 512 * 1024;
const MAX_JSON_CONFIG_BYTES = 512 * 1024;
const VALID_MAC_CONFIG_EDITORS = new Set(["auto", "sublime", "textedit", "system"]);
const TRUSTED_CATALOG_RE = /^[a-z0-9._-]+\/[a-z0-9._-]+$/i;

export interface PrefsStoreLike {
	get: (key: string) => unknown;
	set: (key: string, value: unknown) => void;
	store: Record<string, unknown>;
}

export interface SettingsTransferEnv {
	prefsStore: PrefsStoreLike;
	agentDir: string;
	customThemesDir: string;
	platform: string;
	homeDir: string;
	appVersion: string;
	pathExists?: (candidate: string) => boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function modelsFilePath(agentDir: string): string {
	const yml = path.join(agentDir, "models.yml");
	if (existsSync(yml)) return yml;
	const yaml = path.join(agentDir, "models.yaml");
	return existsSync(yaml) ? yaml : yml;
}

function mcpFilePath(agentDir: string): string {
	const primary = path.join(agentDir, "mcp.json");
	if (existsSync(primary)) return primary;
	const dot = path.join(agentDir, ".mcp.json");
	return existsSync(dot) ? dot : primary;
}

function sshFilePath(agentDir: string): string {
	return path.join(agentDir, "ssh.json");
}

export async function writeTextAtomically(filePath: string, content: string, mode = 0o600): Promise<void> {
	const dir = path.dirname(filePath);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	try {
		await fs.writeFile(tmp, content, { encoding: "utf8", mode });
		await fs.rename(tmp, filePath);
	} catch (cause) {
		await fs.rm(tmp, { force: true }).catch(() => {});
		throw cause;
	}
}

async function readOptionalText(filePath: string, maxBytes: number): Promise<string | null> {
	try {
		const stats = await fs.stat(filePath);
		if (!stats.isFile() || stats.size === 0 || stats.size > maxBytes) return null;
		return await fs.readFile(filePath, "utf8");
	} catch {
		return null;
	}
}

async function readOptionalJsonObject(filePath: string, maxBytes: number): Promise<Record<string, unknown> | null> {
	const text = await readOptionalText(filePath, maxBytes);
	if (!text) return null;
	try {
		const parsed = JSON.parse(text);
		return isPlainObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function readExportableAuthCredentials(agentDir: string): {
	credentials: ExportedAuthCredential[];
	sealedCount: number;
} {
	const dbPath = path.join(agentDir, "agent.db");
	if (!existsSync(dbPath)) return { credentials: [], sealedCount: 0 };
	let db: DatabaseSync | null = null;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 5000;");
		const table = db
			.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'auth_credentials'")
			.get() as { present?: number } | undefined;
		if (!table?.present) return { credentials: [], sealedCount: 0 };

		const cols = db.prepare("PRAGMA table_info(auth_credentials)").all() as Array<{ name: string }>;
		const colNames = new Set(cols.map(col => col.name));
		const hasSalt = colNames.has("salt");
		const hasDisabled = colNames.has("disabled_cause");
		const hasIdentity = colNames.has("identity_key");

		const activeFilter = hasDisabled ? "disabled_cause IS NULL" : "1 = 1";
		const unsealedFilter = hasSalt ? `${activeFilter} AND salt IS NULL` : activeFilter;
		const identityExpr = hasIdentity ? "identity_key" : "NULL AS identity_key";

		const rows = db
			.prepare(
				`SELECT provider, credential_type, data, ${identityExpr} FROM auth_credentials WHERE ${unsealedFilter} ORDER BY id ASC`,
			)
			.all() as Array<{
			provider: string;
			credential_type: string;
			data: string;
			identity_key: string | null;
		}>;

		let sealedCount = 0;
		if (hasSalt) {
			const sealedRow = db
				.prepare(`SELECT COUNT(*) AS count FROM auth_credentials WHERE ${activeFilter} AND salt IS NOT NULL`)
				.get() as { count?: number } | undefined;
			sealedCount = typeof sealedRow?.count === "number" ? sealedRow.count : 0;
		}

		return {
			credentials: rows.map(row => ({
				provider: row.provider,
				credentialType: row.credential_type,
				data: row.data,
				...(row.identity_key ? { identityKey: row.identity_key } : {}),
			})),
			sealedCount,
		};
	} catch {
		return { credentials: [], sealedCount: 0 };
	} finally {
		db?.close();
	}
}

async function importAuthCredentials(
	agentDir: string,
	credentials: readonly ExportedAuthCredential[],
	skipped: TransferEntryReport[],
): Promise<number> {
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const dbPath = path.join(agentDir, "agent.db");
	const db = new DatabaseSync(dbPath);
	let imported = 0;
	let inTransaction = false;
	try {
		db.exec("PRAGMA busy_timeout = 5000;");
		try {
			db.exec("PRAGMA journal_mode = WAL;");
		} catch {
			// ignore WAL pragma failure on restricted filesystems
		}
		db.exec(`
			CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
			CREATE TABLE IF NOT EXISTS auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				salt TEXT DEFAULT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL DEFAULT (unixepoch()),
				updated_at INTEGER NOT NULL DEFAULT (unixepoch())
			);
			CREATE INDEX IF NOT EXISTS idx_auth_provider ON auth_credentials(provider);
		`);
		const existingCols = new Set(
			(db.prepare("PRAGMA table_info(auth_credentials)").all() as Array<{ name: string }>).map(col => col.name),
		);
		if (!existingCols.has("salt")) {
			db.exec("ALTER TABLE auth_credentials ADD COLUMN salt TEXT DEFAULT NULL;");
		}
		if (!existingCols.has("disabled_cause")) {
			db.exec("ALTER TABLE auth_credentials ADD COLUMN disabled_cause TEXT DEFAULT NULL;");
		}
		if (!existingCols.has("identity_key")) {
			db.exec("ALTER TABLE auth_credentials ADD COLUMN identity_key TEXT DEFAULT NULL;");
		}
		db.exec(`
			CREATE INDEX IF NOT EXISTS idx_auth_provider_identity
				ON auth_credentials(provider, identity_key) WHERE identity_key IS NOT NULL;
		`);

		const selectExisting = db.prepare(
			"SELECT id, data, identity_key FROM auth_credentials WHERE provider = ? AND credential_type = ? AND disabled_cause IS NULL",
		);
		const updateExisting = db.prepare(
			"UPDATE auth_credentials SET data = ?, salt = NULL, updated_at = unixepoch() WHERE id = ?",
		);
		const insertRow = db.prepare(
			"INSERT INTO auth_credentials (provider, credential_type, data, salt, disabled_cause, identity_key, created_at, updated_at) VALUES (?, ?, ?, NULL, NULL, ?, unixepoch(), unixepoch())",
		);

		db.exec("BEGIN IMMEDIATE;");
		inTransaction = true;

		for (const cred of credentials) {
			if (
				!cred ||
				typeof cred.provider !== "string" ||
				!cred.provider.trim() ||
				typeof cred.credentialType !== "string" ||
				!cred.credentialType.trim() ||
				typeof cred.data !== "string" ||
				!cred.data.trim()
			) {
				skipped.push({
					category: "credentials",
					item: `auth:${cred?.provider || "unknown"}`,
					reasonCode: "invalid_value",
					detail: "Malformed credential entry",
				});
				continue;
			}
			try {
				const parsed = JSON.parse(cred.data);
				if (!isPlainObject(parsed)) throw new Error("Credential payload must be an object");
			} catch (cause) {
				skipped.push({
					category: "credentials",
					item: `auth:${cred.provider}`,
					reasonCode: "invalid_value",
					detail: cause instanceof Error ? cause.message : String(cause),
				});
				continue;
			}

			const existingRows = selectExisting.all(cred.provider, cred.credentialType) as Array<{
				id: number;
				data: string;
				identity_key: string | null;
			}>;
			const exactMatch = existingRows.find(row => row.data === cred.data);
			if (exactMatch) {
				imported += 1;
				continue;
			}
			const identityKey = typeof cred.identityKey === "string" && cred.identityKey ? cred.identityKey : null;
			const sameIdentity = identityKey ? existingRows.find(row => row.identity_key === identityKey) : undefined;
			if (sameIdentity) {
				updateExisting.run(cred.data, sameIdentity.id);
				imported += 1;
				continue;
			}
			// UX-A06: Match bot-host/agent-seed's anonymous same-type update rule so importing a
			// rotated API key updates the existing anonymous (`identity_key IS NULL`) row in place
			// instead of inserting a duplicate active row alongside the dead key.
			if (!identityKey) {
				const anonymousSameType = existingRows.find(row => row.identity_key === null);
				if (anonymousSameType) {
					updateExisting.run(cred.data, anonymousSameType.id);
					imported += 1;
					continue;
				}
			}
			insertRow.run(cred.provider, cred.credentialType, cred.data, identityKey);
			imported += 1;
		}
		db.exec("COMMIT;");
		inTransaction = false;
	} catch (cause) {
		if (inTransaction) {
			try {
				db.exec("ROLLBACK;");
			} catch {
				// Best-effort rollback before surfacing the original SQLite error.
			}
		}
		throw cause;
	} finally {
		db.close();
	}
	return imported;
}

async function mergeModelsYaml(agentDir: string, rawYaml: string, skipped: TransferEntryReport[]): Promise<boolean> {
	const incomingDoc = parseDocument(rawYaml);
	if (incomingDoc.errors.length > 0) {
		skipped.push({
			category: "credentials",
			item: "models.yml",
			reasonCode: "models_invalid_yaml",
			detail: incomingDoc.errors[0]?.message ?? "Invalid YAML",
		});
		return false;
	}
	const incomingJs = incomingDoc.toJS();
	if (!isPlainObject(incomingJs)) {
		skipped.push({
			category: "credentials",
			item: "models.yml",
			reasonCode: "models_invalid_yaml",
			detail: "Expected YAML object",
		});
		return false;
	}

	const canonicalFile = path.join(agentDir, "models.yml");
	const legacyFile = path.join(agentDir, "models.yaml");
	const [canonicalText, legacyText] = await Promise.all([
		readOptionalText(canonicalFile, MAX_MODELS_YML_BYTES),
		readOptionalText(legacyFile, MAX_MODELS_YML_BYTES),
	]);
	const primaryText = canonicalText ?? legacyText;
	const cleanupLegacy = async (): Promise<void> => {
		if (existsSync(legacyFile)) {
			await fs.rm(legacyFile, { force: true }).catch(() => {});
		}
	};

	if (!primaryText) {
		await writeTextAtomically(canonicalFile, `${rawYaml.trimEnd()}\n`, 0o600);
		await cleanupLegacy();
		return true;
	}

	const existingDoc = parseDocument(primaryText);
	if (existingDoc.errors.length > 0 || !isMap(existingDoc.contents)) {
		await writeTextAtomically(canonicalFile, `${rawYaml.trimEnd()}\n`, 0o600);
		await cleanupLegacy();
		return true;
	}

	// UX-A06 / UX-A02: Fold missing entries from legacy models.yaml under canonical models.yml before merging incoming bundle.
	if (canonicalText && legacyText) {
		const legacyDoc = parseDocument(legacyText);
		if (legacyDoc.errors.length === 0) {
			const legacyJs = legacyDoc.toJS();
			if (isPlainObject(legacyJs) && isPlainObject(legacyJs.providers)) {
				let providersNode = existingDoc.get("providers", true);
				if (!isMap(providersNode)) {
					existingDoc.set("providers", existingDoc.createNode({}));
					providersNode = existingDoc.get("providers", true);
				}
				if (isMap(providersNode)) {
					for (const [providerId, providerConfig] of Object.entries(legacyJs.providers)) {
						if (!isSafeRecordKey(providerId) || providersNode.has(providerId)) continue;
						providersNode.set(providerId, existingDoc.createNode(providerConfig));
					}
				}
			}
		}
	}

	// Merge providers map while preserving existing providers not present in the imported file.
	if (isPlainObject(incomingJs.providers)) {
		let providersNode = existingDoc.get("providers", true);
		if (!isMap(providersNode)) {
			existingDoc.set("providers", existingDoc.createNode({}));
			providersNode = existingDoc.get("providers", true);
		}
		if (isMap(providersNode)) {
			for (const [providerId, providerConfig] of Object.entries(incomingJs.providers)) {
				if (!isSafeRecordKey(providerId)) continue;
				providersNode.set(providerId, existingDoc.createNode(providerConfig));
			}
		}
	}
	for (const [key, value] of Object.entries(incomingJs)) {
		if (key === "providers" || !isSafeRecordKey(key)) continue;
		existingDoc.set(key, existingDoc.createNode(value));
	}

	await writeTextAtomically(canonicalFile, existingDoc.toString(), 0o600);
	await cleanupLegacy();
	return true;
}

/** Build a portable JSON settings bundle from local prefs, files, and Core global settings. */
export async function buildSettingsTransferBundle(
	env: SettingsTransferEnv,
	request: SettingsTransferExportRequest,
): Promise<{ bundle: SettingsTransferBundle; counts: SettingsTransferCategoryCounts; sealedCredentialsCount: number }> {
	const selected = new Set<SettingsTransferCategory>(request.categories);
	const store = env.prefsStore.store ?? {};
	const bundle: SettingsTransferBundle = {
		schemaVersion: SETTINGS_BUNDLE_SCHEMA_VERSION,
		exportedAt: new Date().toISOString(),
		appVersion: env.appVersion,
		sourcePlatform: env.platform,
		sourceHomeDir: env.homeDir,
	};

	if (selected.has("gui")) {
		const gui: Record<string, unknown> = {};
		for (const key of PORTABLE_GUI_PREF_KEYS) {
			if (key in store && store[key] !== undefined) {
				gui[key] = store[key];
			}
		}
		if (Object.keys(gui).length > 0) bundle.gui = gui;

		const sidebar = store.sidebar;
		if (isPlainObject(sidebar)) {
			const sidebarPortable: ExportedSidebarPortable = {};
			if (sidebar.workspaceSort === "recent" || sidebar.workspaceSort === "name") {
				sidebarPortable.workspaceSort = sidebar.workspaceSort;
			}
			if (Array.isArray(sidebar.pinnedNavIds)) {
				sidebarPortable.pinnedNavIds = sidebar.pinnedNavIds.filter((id): id is string => typeof id === "string");
			}
			if (Object.keys(sidebarPortable).length > 0) bundle.sidebarPortable = sidebarPortable;
		}
	}

	if (selected.has("keymapsAndThemes")) {
		const overrides = store[KEYMAP_OVERRIDES_PREF];
		const disabled = store[KEYMAP_DISABLED_PREF];
		const keymaps: NonNullable<SettingsTransferBundle["keymaps"]> = {};
		if (isPlainObject(overrides) && Object.keys(overrides).length > 0) {
			keymaps.overrides = overrides as Record<string, string[]>;
		}
		if (Array.isArray(disabled) && disabled.length > 0) {
			keymaps.disabled = disabled.filter((id): id is string => typeof id === "string");
		}
		if (keymaps.overrides || keymaps.disabled) bundle.keymaps = keymaps;

		const themes = await readCustomThemes(env.customThemesDir);
		const exportedThemes: ExportedCustomTheme[] = [];
		for (const entry of themes.files) {
			if (entry.error || !isPlainObject(entry.data)) continue;
			exportedThemes.push({
				id: entry.id,
				fileName: entry.fileName,
				theme: entry.data,
			});
		}
		if (exportedThemes.length > 0) bundle.customThemes = exportedThemes;
	}

	if (selected.has("agentSettings") && isPlainObject(request.agentSettings)) {
		if (Object.keys(request.agentSettings).length > 0) {
			bundle.agentSettings = { ...request.agentSettings };
		}
	}

	let sealedCredentialsCount = 0;
	if (selected.has("credentials")) {
		if (isPlainObject(request.agentSecretSettings) && Object.keys(request.agentSecretSettings).length > 0) {
			bundle.agentSecretSettings = { ...request.agentSecretSettings };
		}
		const { credentials, sealedCount } = readExportableAuthCredentials(env.agentDir);
		sealedCredentialsCount = sealedCount;
		const modelsYaml = await readOptionalText(modelsFilePath(env.agentDir), MAX_MODELS_YML_BYTES);
		if (credentials.length > 0 || sealedCount > 0 || modelsYaml) {
			bundle.credentials = {
				...(credentials.length > 0 ? { authCredentials: credentials } : {}),
				...(sealedCount > 0 ? { sealedCount } : {}),
				...(modelsYaml ? { modelsYaml } : {}),
			};
		}
	}

	if (selected.has("environment")) {
		const environment: ExportedEnvironmentSection = {};
		const sidebar = store.sidebar;
		if (isPlainObject(sidebar)) {
			const registered = Array.isArray(sidebar.registeredWorkspaces)
				? sidebar.registeredWorkspaces.filter((p): p is string => typeof p === "string" && p.length > 0)
				: [];
			const pinned = Array.isArray(sidebar.pinnedGroups)
				? sidebar.pinnedGroups.filter((p): p is string => typeof p === "string" && p.length > 0)
				: [];
			const aliases = isPlainObject(sidebar.groupAliases)
				? Object.fromEntries(
						Object.entries(sidebar.groupAliases).filter(
							(pair): pair is [string, string] => typeof pair[1] === "string" && pair[1].trim().length > 0,
						),
					)
				: {};
			if (registered.length > 0 || pinned.length > 0 || Object.keys(aliases).length > 0) {
				environment.workspaces = {
					...(registered.length > 0 ? { registered } : {}),
					...(pinned.length > 0 ? { pinned } : {}),
					...(Object.keys(aliases).length > 0 ? { aliases } : {}),
				};
			}
		}
		if (isPlainObject(store.launchProfiles) && Object.keys(store.launchProfiles).length > 0) {
			environment.launchProfiles = store.launchProfiles as Record<string, Record<string, unknown>>;
		}
		if (typeof store[CONFIG_EDITOR_PREF] === "string" && store[CONFIG_EDITOR_PREF]) {
			environment.configEditor = store[CONFIG_EDITOR_PREF] as string;
		}
		if (Array.isArray(store.pluginCatalogsTrusted) && store.pluginCatalogsTrusted.length > 0) {
			const trusted = store.pluginCatalogsTrusted.filter(
				(item): item is string => typeof item === "string" && TRUSTED_CATALOG_RE.test(item),
			);
			if (trusted.length > 0) environment.pluginCatalogsTrusted = trusted;
		}
		const mcp = await readOptionalJsonObject(mcpFilePath(env.agentDir), MAX_JSON_CONFIG_BYTES);
		if (mcp && isPlainObject(mcp.mcpServers) && Object.keys(mcp.mcpServers).length > 0) {
			environment.mcp = mcp;
		}
		const ssh = await readOptionalJsonObject(sshFilePath(env.agentDir), MAX_JSON_CONFIG_BYTES);
		if (ssh && isPlainObject(ssh.hosts) && Object.keys(ssh.hosts).length > 0) {
			environment.ssh = ssh;
		}
		if (Object.keys(environment).length > 0) bundle.environment = environment;
	}

	return {
		bundle,
		counts: countBundleItems(bundle),
		sealedCredentialsCount,
	};
}

const GUI_BOOLEAN_KEYS: ReadonlySet<string> = new Set([
	"compactDensity",
	"colorBlindMode",
	"followAgentTheme",
	"codeLineNumbers",
	"thinkingExpanded",
	"autoCollapseProcess",
	"collapseLargePastes",
	"askInline",
	"approvalInline",
	"chatImagePopup",
	"shiftEnterToSend",
	"externalTextFiles",
	"notifications",
	"notificationsWhenFocused",
	"notificationBadges",
	"confirmSessionDelete",
	"closeToTray",
	"singleTabMode",
	"tabProjectName",
	"sidebarQuotas",
	"sidebarSessionModel",
	"proxyDirect",
]);

const GUI_ENUM_KEYS: Record<string, ReadonlySet<string>> = {
	theme: new Set(["light", "dark", "system"]),
	language: new Set(LANGUAGES.map(language => language.id)),
	chatWidth: new Set(["standard", "wide", "full"]),
	transcriptDetail: new Set(["compact", "full"]),
	linkOpenMode: new Set(["panel", "external"]),
	defaultPanelTab: new Set(["overview", "diff", "files"]),
	tabWidth: new Set(["compact", "default", "wide"]),
	tabRows: new Set(["single", "multi"]),
};

const GUI_NUMBER_KEYS: ReadonlySet<string> = new Set(["fontSize", "composerRows", "composerFontScale"]);
const GUI_STRING_KEYS: ReadonlySet<string> = new Set(["themeName", "interfaceFont", "codeFont"]);

function isValidGuiNumberPref(key: string, value: unknown): value is number {
	if (typeof value !== "number" || !Number.isFinite(value)) return false;
	if (key === "fontSize") {
		return Number.isInteger(value) && value >= GUI_FONT_SIZE_MIN && value <= GUI_FONT_SIZE_MAX;
	}
	if (key === "composerRows") {
		return Number.isInteger(value) && value >= 1 && value <= 6;
	}
	if (key === "composerFontScale") {
		return Number.isInteger(value) && value >= 80 && value <= 160 && (value - 80) % 10 === 0;
	}
	return false;
}

function isRelativeFilesystemPath(command: string): boolean {
	if (
		command.startsWith("/") ||
		command.startsWith("~") ||
		/^[a-zA-Z]:[\\/]/.test(command) ||
		command.startsWith("\\\\")
	) {
		return false;
	}
	return (
		command.startsWith("./") ||
		command.startsWith("../") ||
		command.startsWith(".\\") ||
		command.startsWith("..\\") ||
		command.includes("/") ||
		command.includes("\\")
	);
}

function looksLikeFilesystemPath(command: string): boolean {
	return (
		command.startsWith("/") ||
		command.startsWith("~") ||
		/^[a-zA-Z]:[\\/]/.test(command) ||
		command.startsWith("\\\\") ||
		isRelativeFilesystemPath(command)
	);
}

/** Apply selected categories of a parsed settings transfer bundle onto the local machine. */
export async function applySettingsTransferBundle(
	env: SettingsTransferEnv,
	bundle: SettingsTransferBundle,
	selectedCategories: readonly SettingsTransferCategory[],
): Promise<SettingsTransferMainApplyResult> {
	const selected = new Set<SettingsTransferCategory>(selectedCategories);
	const importedCounts = emptyCategoryCounts();
	const converted: TransferEntryReport[] = [];
	const skipped: TransferEntryReport[] = [];
	const warnings: TransferEntryReport[] = [];
	let restartRequired = false;
	const appliedGuiPrefs: Record<string, unknown> = {};
	let appliedSidebarPortable: ExportedSidebarPortable | undefined;
	let appliedWorkspaces = false;
	let appliedCustomThemes = false;
	let keymapsToApply: SettingsTransferMainApplyResult["keymapsToApply"];
	const agentSettingsToApply: Record<string, unknown> = {};
	const agentSecretSettingsToApply: Record<string, unknown> = {};

	const pathExists = env.pathExists ?? existsSync;
	const pathOpts = {
		sourcePlatform: bundle.sourcePlatform,
		targetPlatform: env.platform,
		sourceHomeDir: bundle.sourceHomeDir,
		targetHomeDir: env.homeDir,
		pathExists,
	};

	// 1. GUI preferences
	if (selected.has("gui")) {
		if (isPlainObject(bundle.gui)) {
			for (const [key, value] of Object.entries(bundle.gui)) {
				if (!isSafeRecordKey(key)) continue;
				if (GUI_BOOLEAN_KEYS.has(key)) {
					if (typeof value !== "boolean") {
						skipped.push({ category: "gui", item: key, reasonCode: "invalid_value", detail: "Expected boolean" });
						continue;
					}
					env.prefsStore.set(key, value);
					appliedGuiPrefs[key] = value;
					importedCounts.gui += 1;
					if (key === "proxyDirect") restartRequired = true;
					continue;
				}
				if (key in GUI_ENUM_KEYS) {
					if (typeof value !== "string" || !GUI_ENUM_KEYS[key]!.has(value)) {
						skipped.push({ category: "gui", item: key, reasonCode: "invalid_value", detail: String(value) });
						continue;
					}
					env.prefsStore.set(key, value);
					appliedGuiPrefs[key] = value;
					importedCounts.gui += 1;
					continue;
				}
				if (GUI_NUMBER_KEYS.has(key)) {
					if (!isValidGuiNumberPref(key, value)) {
						skipped.push({
							category: "gui",
							item: key,
							reasonCode: "invalid_value",
							detail: `Out-of-range value: ${String(value)}`,
						});
						continue;
					}
					env.prefsStore.set(key, value);
					appliedGuiPrefs[key] = value;
					importedCounts.gui += 1;
					continue;
				}
				if (GUI_STRING_KEYS.has(key)) {
					if (typeof value !== "string") {
						skipped.push({ category: "gui", item: key, reasonCode: "invalid_value", detail: "Expected string" });
						continue;
					}
					env.prefsStore.set(key, value);
					appliedGuiPrefs[key] = value;
					importedCounts.gui += 1;
					continue;
				}
				if (key === "displayPreferences") {
					const sanitized = sanitizeDisplayPreferences(value);
					if (!sanitized) {
						skipped.push({ category: "gui", item: key, reasonCode: "invalid_value", detail: "Expected object" });
						continue;
					}
					for (const invalidKey of sanitized.invalidKeys) {
						skipped.push({
							category: "gui",
							item: `displayPreferences.${invalidKey}`,
							reasonCode: "invalid_value",
						});
					}
					if (Object.keys(sanitized.valid).length === 0) continue;
					const existingSanitized =
						sanitizeDisplayPreferences(env.prefsStore.get("displayPreferences"))?.valid ?? {};
					const merged = { ...existingSanitized, ...sanitized.valid };
					env.prefsStore.set("displayPreferences", merged);
					appliedGuiPrefs.displayPreferences = sanitized.valid;
					importedCounts.gui += 1;
					continue;
				}
				if (key === "proxyUrl") {
					if (typeof value !== "string") {
						skipped.push({ category: "gui", item: key, reasonCode: "invalid_value", detail: "Expected string" });
						continue;
					}
					if (value.trim() && isUnsupportedProxyUrl(value)) {
						skipped.push({ category: "gui", item: key, reasonCode: "proxy_unsupported", detail: value });
						continue;
					}
					env.prefsStore.set("proxyUrl", value.trim());
					appliedGuiPrefs.proxyUrl = value.trim();
					importedCounts.gui += 1;
					restartRequired = true;
					continue;
				}
				skipped.push({ category: "gui", item: key, reasonCode: "setting_unknown" });
			}
		}

		if (isPlainObject(bundle.sidebarPortable)) {
			const existingSidebar = isPlainObject(env.prefsStore.get("sidebar"))
				? { ...(env.prefsStore.get("sidebar") as Record<string, unknown>) }
				: {};
			const nextPortable: ExportedSidebarPortable = {};
			if (bundle.sidebarPortable.workspaceSort === "recent" || bundle.sidebarPortable.workspaceSort === "name") {
				existingSidebar.workspaceSort = bundle.sidebarPortable.workspaceSort;
				nextPortable.workspaceSort = bundle.sidebarPortable.workspaceSort;
				importedCounts.gui += 1;
			}
			if (Array.isArray(bundle.sidebarPortable.pinnedNavIds)) {
				const cleanIds = [
					...new Set(
						bundle.sidebarPortable.pinnedNavIds.filter(
							(id): id is string => typeof id === "string" && id.length > 0,
						),
					),
				];
				existingSidebar.pinnedNavIds = cleanIds;
				nextPortable.pinnedNavIds = cleanIds;
				importedCounts.gui += 1;
			}
			if (Object.keys(nextPortable).length > 0) {
				env.prefsStore.set("sidebar", existingSidebar);
				appliedSidebarPortable = nextPortable;
			}
		}
	}

	// 2. Keymaps & Custom Themes
	if (selected.has("keymapsAndThemes")) {
		if (isPlainObject(bundle.keymaps)) {
			keymapsToApply = {
				sourcePlatform: bundle.sourcePlatform,
				targetPlatform: env.platform,
				...(isPlainObject(bundle.keymaps.overrides) ? { overrides: bundle.keymaps.overrides } : {}),
				...(Array.isArray(bundle.keymaps.disabled) ? { disabled: bundle.keymaps.disabled } : {}),
			};
		}
		if (Array.isArray(bundle.customThemes)) {
			for (const entry of bundle.customThemes) {
				if (!entry || !isPlainObject(entry.theme)) {
					skipped.push({
						category: "keymapsAndThemes",
						item: `theme:${entry?.id || "unknown"}`,
						reasonCode: "theme_invalid",
						detail: "Theme must be a JSON object",
					});
					continue;
				}
				try {
					const safeFileName =
						typeof entry.fileName === "string" && entry.fileName.toLowerCase().endsWith(".json")
							? path.basename(entry.fileName)
							: undefined;
					await saveCustomTheme(env.customThemesDir, {
						...(safeFileName ? { fileName: safeFileName } : {}),
						theme: entry.theme,
					});
					importedCounts.keymapsAndThemes += 1;
					appliedCustomThemes = true;
				} catch (cause) {
					skipped.push({
						category: "keymapsAndThemes",
						item: `theme:${entry.id || entry.fileName || "unknown"}`,
						reasonCode: "theme_invalid",
						detail: cause instanceof Error ? cause.message : String(cause),
					});
				}
			}
		}
	}

	// 3. Agent global settings (validate path settings here; Core RPC applies the rest in renderer)
	if (selected.has("agentSettings") && isPlainObject(bundle.agentSettings)) {
		for (const [key, value] of Object.entries(bundle.agentSettings)) {
			if (!isSafeRecordKey(key)) continue;
			if (AGENT_PATH_SETTING_KEYS.has(key) && typeof value === "string" && value.trim()) {
				const translated = translatePathForPlatform(value, pathOpts);
				if (translated.status === "skipped") {
					skipped.push({
						category: "agentSettings",
						item: key,
						reasonCode: translated.reasonCode,
						from: value,
						detail: translated.candidate ?? value,
					});
					continue;
				}
				if (translated.status === "converted") {
					converted.push({
						category: "agentSettings",
						item: key,
						reasonCode: translated.reasonCode,
						from: value,
						to: translated.value,
					});
				}
				agentSettingsToApply[key] = translated.value;
				continue;
			}
			agentSettingsToApply[key] = value;
		}
	}

	// 4. Credentials & Custom Providers
	if (selected.has("credentials")) {
		if (isPlainObject(bundle.agentSecretSettings)) {
			for (const [key, value] of Object.entries(bundle.agentSecretSettings)) {
				if (!isSafeRecordKey(key)) continue;
				agentSecretSettingsToApply[key] = value;
			}
		}
		if (bundle.credentials?.sealedCount && bundle.credentials.sealedCount > 0) {
			warnings.push({
				category: "credentials",
				item: "agent.db",
				reasonCode: "credentials_sealed",
				detail: String(bundle.credentials.sealedCount),
			});
		}
		if (Array.isArray(bundle.credentials?.authCredentials) && bundle.credentials.authCredentials.length > 0) {
			const count = await importAuthCredentials(env.agentDir, bundle.credentials.authCredentials, skipped);
			importedCounts.credentials += count;
		}
		if (typeof bundle.credentials?.modelsYaml === "string" && bundle.credentials.modelsYaml.trim()) {
			const merged = await mergeModelsYaml(env.agentDir, bundle.credentials.modelsYaml, skipped);
			if (merged) importedCounts.credentials += 1;
		}
	}

	// 5. Environment (workspaces, launchProfiles, configEditor, MCP, SSH, trusted plugin catalogs)
	if (
		selected.has("environment") &&
		bundle.environment &&
		typeof bundle.environment === "object" &&
		!Array.isArray(bundle.environment)
	) {
		const envSection = bundle.environment;

		// Workspaces & aliases
		if (envSection.workspaces && typeof envSection.workspaces === "object" && !Array.isArray(envSection.workspaces)) {
			const workspaces = envSection.workspaces;
			const existingSidebar = isPlainObject(env.prefsStore.get("sidebar"))
				? { ...(env.prefsStore.get("sidebar") as Record<string, unknown>) }
				: {};
			const existingRegistered = Array.isArray(existingSidebar.registeredWorkspaces)
				? (existingSidebar.registeredWorkspaces as string[])
				: [];
			const existingPinned = Array.isArray(existingSidebar.pinnedGroups)
				? (existingSidebar.pinnedGroups as string[])
				: [];
			const existingAliases = isPlainObject(existingSidebar.groupAliases)
				? { ...(existingSidebar.groupAliases as Record<string, string>) }
				: {};

			const pathMap = new Map<string, string>();
			const failedPaths = new Set<string>();
			const countedWorkspaces = new Set<string>();
			const nextRegistered = new Set(existingRegistered);
			const nextPinned = new Set(existingPinned);

			const resolveWorkspacePath = (wsPath: string): string | null => {
				const cached = pathMap.get(wsPath);
				if (cached) return cached;
				if (failedPaths.has(wsPath)) return null;
				const translated = translatePathForPlatform(wsPath, pathOpts);
				if (translated.status === "skipped") {
					failedPaths.add(wsPath);
					skipped.push({
						category: "environment",
						item: `workspace:${wsPath}`,
						reasonCode: translated.reasonCode,
						from: wsPath,
						detail: translated.candidate ?? wsPath,
					});
					return null;
				}
				if (translated.status === "converted") {
					converted.push({
						category: "environment",
						item: "workspace",
						reasonCode: translated.reasonCode,
						from: wsPath,
						to: translated.value,
					});
				}
				pathMap.set(wsPath, translated.value);
				return translated.value;
			};

			for (const wsPath of Array.isArray(workspaces.registered) ? workspaces.registered : []) {
				if (typeof wsPath !== "string") continue;
				const resolved = resolveWorkspacePath(wsPath);
				if (!resolved) continue;
				nextRegistered.add(resolved);
				if (!countedWorkspaces.has(resolved)) {
					countedWorkspaces.add(resolved);
					importedCounts.environment += 1;
				}
				appliedWorkspaces = true;
			}
			for (const pinnedPath of Array.isArray(workspaces.pinned) ? workspaces.pinned : []) {
				if (typeof pinnedPath !== "string") continue;
				const resolved = resolveWorkspacePath(pinnedPath);
				if (!resolved) continue;
				nextPinned.add(resolved);
				if (!countedWorkspaces.has(resolved)) {
					countedWorkspaces.add(resolved);
					importedCounts.environment += 1;
				}
				appliedWorkspaces = true;
			}
			if (isPlainObject(workspaces.aliases)) {
				for (const [wsPath, alias] of Object.entries(workspaces.aliases)) {
					if (!isSafeRecordKey(wsPath) || typeof alias !== "string" || !alias.trim()) continue;
					const resolved = resolveWorkspacePath(wsPath);
					if (!resolved) continue;
					existingAliases[resolved] = alias.trim();
					if (!countedWorkspaces.has(resolved)) {
						countedWorkspaces.add(resolved);
						importedCounts.environment += 1;
					}
					appliedWorkspaces = true;
				}
			}
			if (appliedWorkspaces) {
				existingSidebar.registeredWorkspaces = [...nextRegistered];
				existingSidebar.pinnedGroups = [...nextPinned];
				existingSidebar.groupAliases = existingAliases;
				env.prefsStore.set("sidebar", existingSidebar);
			}
		}

		// Launch profiles
		if (isPlainObject(envSection.launchProfiles)) {
			const existingRaw = env.prefsStore.get("launchProfiles");
			const nextProfiles: Record<string, unknown> = isPlainObject(existingRaw) ? { ...existingRaw } : {};
			let changed = false;
			for (const [cwd, rawProfile] of Object.entries(envSection.launchProfiles)) {
				if (!isSafeRecordKey(cwd)) continue;
				const translatedCwd = translatePathForPlatform(cwd, pathOpts);
				if (translatedCwd.status === "skipped") {
					skipped.push({
						category: "environment",
						item: `launchProfile:${cwd}`,
						reasonCode: translatedCwd.reasonCode,
						from: cwd,
						detail: translatedCwd.candidate ?? cwd,
					});
					continue;
				}
				if (translatedCwd.status === "converted") {
					converted.push({
						category: "environment",
						item: "launchProfile",
						reasonCode: translatedCwd.reasonCode,
						from: cwd,
						to: translatedCwd.value,
					});
				}
				const parsed = parseLaunchProfile(rawProfile);
				if (parsed.sessionDir) {
					const t = translatePathForPlatform(parsed.sessionDir, pathOpts);
					if (t.status === "skipped") {
						warnings.push({
							category: "environment",
							item: `launchProfile.sessionDir:${translatedCwd.value}`,
							reasonCode: t.reasonCode,
							from: parsed.sessionDir,
							detail: t.candidate ?? parsed.sessionDir,
						});
						delete parsed.sessionDir;
					} else {
						if (t.status === "converted") {
							converted.push({
								category: "environment",
								item: "launchProfile.sessionDir",
								reasonCode: t.reasonCode,
								from: parsed.sessionDir,
								to: t.value,
							});
						}
						parsed.sessionDir = t.value;
					}
				}
				if (parsed.config) {
					const t = translatePathForPlatform(parsed.config, pathOpts);
					if (t.status === "skipped") {
						warnings.push({
							category: "environment",
							item: `launchProfile.config:${translatedCwd.value}`,
							reasonCode: t.reasonCode,
							from: parsed.config,
							detail: t.candidate ?? parsed.config,
						});
						delete parsed.config;
					} else {
						if (t.status === "converted") {
							converted.push({
								category: "environment",
								item: "launchProfile.config",
								reasonCode: t.reasonCode,
								from: parsed.config,
								to: t.value,
							});
						}
						parsed.config = t.value;
					}
				}
				if (Array.isArray(parsed.addDirs) && parsed.addDirs.length > 0) {
					const validDirs: string[] = [];
					for (const dir of parsed.addDirs) {
						const t = translatePathForPlatform(dir, pathOpts);
						if (t.status === "skipped") {
							warnings.push({
								category: "environment",
								item: `launchProfile.addDir:${dir}`,
								reasonCode: t.reasonCode,
								from: dir,
								detail: t.candidate ?? dir,
							});
						} else {
							if (t.status === "converted") {
								converted.push({
									category: "environment",
									item: "launchProfile.addDir",
									reasonCode: t.reasonCode,
									from: dir,
									to: t.value,
								});
							}
							validDirs.push(t.value);
						}
					}
					if (validDirs.length > 0) parsed.addDirs = validDirs;
					else delete parsed.addDirs;
				}
				if (Object.keys(parsed).length > 0) {
					nextProfiles[translatedCwd.value] = parsed;
					importedCounts.environment += 1;
					changed = true;
				}
			}
			if (changed) {
				env.prefsStore.set("launchProfiles", nextProfiles);
				restartRequired = true;
			}
		}

		// macOS-only configEditor
		if (typeof envSection.configEditor === "string" && envSection.configEditor.trim()) {
			if (env.platform !== "darwin") {
				skipped.push({
					category: "environment",
					item: "configEditor",
					reasonCode: "path_platform_incompatible",
					from: envSection.configEditor,
					detail: "macOS-only setting",
				});
			} else if (!VALID_MAC_CONFIG_EDITORS.has(envSection.configEditor)) {
				skipped.push({
					category: "environment",
					item: "configEditor",
					reasonCode: "invalid_value",
					detail: envSection.configEditor,
				});
			} else {
				env.prefsStore.set(CONFIG_EDITOR_PREF, envSection.configEditor);
				importedCounts.environment += 1;
			}
		}

		// Trusted plugin catalogs
		if (Array.isArray(envSection.pluginCatalogsTrusted)) {
			const existing = Array.isArray(env.prefsStore.get("pluginCatalogsTrusted"))
				? (env.prefsStore.get("pluginCatalogsTrusted") as string[])
				: [];
			const merged = new Set(existing);
			let added = 0;
			for (const source of envSection.pluginCatalogsTrusted) {
				if (typeof source !== "string" || !TRUSTED_CATALOG_RE.test(source)) {
					skipped.push({
						category: "environment",
						item: `pluginCatalog:${String(source)}`,
						reasonCode: "invalid_value",
					});
					continue;
				}
				merged.add(source);
				added += 1;
			}
			if (added > 0) {
				env.prefsStore.set("pluginCatalogsTrusted", [...merged]);
				importedCounts.environment += added;
			}
		}

		// MCP servers (~/.omp/agent/mcp.json)
		if (isPlainObject(envSection.mcp) && isPlainObject(envSection.mcp.mcpServers)) {
			const targetPath = mcpFilePath(env.agentDir);
			const existing = (await readOptionalJsonObject(targetPath, MAX_JSON_CONFIG_BYTES)) ?? {};
			const targetServers: Record<string, unknown> = isPlainObject(existing.mcpServers)
				? { ...existing.mcpServers }
				: {};
			let changed = false;

			for (const [name, rawServer] of Object.entries(envSection.mcp.mcpServers)) {
				if (!isSafeRecordKey(name)) continue;
				if (!isPlainObject(rawServer)) {
					skipped.push({ category: "environment", item: `mcp:${name}`, reasonCode: "invalid_value" });
					continue;
				}
				const server = { ...rawServer };
				let serverFailed = false;
				let resolvedCwd: string | null = null;

				// Resolve cwd first so relative command paths validate against the server's cwd rather than Electron's CWD.
				if (typeof server.cwd === "string" && server.cwd.trim()) {
					const t = translatePathForPlatform(server.cwd, pathOpts);
					if (t.status === "skipped") {
						skipped.push({
							category: "environment",
							item: `mcp:${name} (cwd)`,
							reasonCode: t.reasonCode,
							from: server.cwd,
							detail: t.candidate ?? server.cwd,
						});
						serverFailed = true;
					} else {
						if (t.status === "converted") {
							converted.push({
								category: "environment",
								item: `mcp:${name} (cwd)`,
								reasonCode: t.reasonCode,
								from: server.cwd,
								to: t.value,
							});
						}
						server.cwd = t.value;
						resolvedCwd = t.value;
					}
				}
				if (!serverFailed && typeof server.command === "string" && looksLikeFilesystemPath(server.command)) {
					if (isRelativeFilesystemPath(server.command)) {
						const trimmedCmd = server.command.trim();
						const targetCmd =
							env.platform === "win32" ? trimmedCmd.replaceAll("/", "\\") : trimmedCmd.replaceAll("\\", "/");
						const resolvedTarget = resolvedCwd
							? env.platform === "win32"
								? path.win32.resolve(resolvedCwd, targetCmd)
								: path.posix.resolve(resolvedCwd, targetCmd)
							: null;
						if (!resolvedTarget || !pathExists(resolvedTarget)) {
							skipped.push({
								category: "environment",
								item: `mcp:${name}`,
								reasonCode: "mcp_command_missing",
								from: server.command,
								detail: resolvedTarget ?? server.command,
							});
							serverFailed = true;
						} else {
							if (targetCmd !== server.command) {
								converted.push({
									category: "environment",
									item: `mcp:${name} (command)`,
									reasonCode: "path_relocated",
									from: server.command,
									to: targetCmd,
								});
							}
							server.command = targetCmd;
						}
					} else {
						const t = translatePathForPlatform(server.command, pathOpts);
						if (t.status === "skipped") {
							skipped.push({
								category: "environment",
								item: `mcp:${name}`,
								reasonCode:
									t.reasonCode === "path_platform_incompatible"
										? "path_platform_incompatible"
										: "mcp_command_missing",
								from: server.command,
								detail: t.candidate ?? server.command,
							});
							serverFailed = true;
						} else {
							if (t.status === "converted") {
								converted.push({
									category: "environment",
									item: `mcp:${name} (command)`,
									reasonCode: t.reasonCode,
									from: server.command,
									to: t.value,
								});
							}
							server.command = t.value;
						}
					}
				}
				if (serverFailed) continue;
				targetServers[name] = server;
				importedCounts.environment += 1;
				changed = true;
			}

			if (changed) {
				await writeTextAtomically(
					targetPath,
					`${JSON.stringify({ ...existing, mcpServers: targetServers }, null, 2)}\n`,
					0o600,
				);
				restartRequired = true;
			}
		}

		// SSH hosts (~/.omp/agent/ssh.json)
		if (isPlainObject(envSection.ssh) && isPlainObject(envSection.ssh.hosts)) {
			const targetPath = sshFilePath(env.agentDir);
			const existing = (await readOptionalJsonObject(targetPath, MAX_JSON_CONFIG_BYTES)) ?? {};
			const targetHosts: Record<string, unknown> = isPlainObject(existing.hosts) ? { ...existing.hosts } : {};
			let changed = false;

			for (const [name, rawHost] of Object.entries(envSection.ssh.hosts)) {
				if (!isSafeRecordKey(name)) continue;
				if (!isPlainObject(rawHost) || typeof rawHost.host !== "string" || !rawHost.host.trim()) {
					skipped.push({ category: "environment", item: `ssh:${name}`, reasonCode: "invalid_value" });
					continue;
				}
				const hostEntry: Record<string, unknown> = { ...rawHost };
				if (typeof hostEntry.keyPath === "string" && hostEntry.keyPath.trim()) {
					const t = translatePathForPlatform(hostEntry.keyPath, pathOpts);
					if (t.status === "skipped") {
						// Still keep the host definition, drop broken keyPath and warn the user.
						warnings.push({
							category: "environment",
							item: `ssh:${name}`,
							reasonCode: "ssh_key_missing",
							from: hostEntry.keyPath,
							detail: t.candidate ?? hostEntry.keyPath,
						});
						delete hostEntry.keyPath;
					} else {
						if (t.status === "converted") {
							converted.push({
								category: "environment",
								item: `ssh:${name} (keyPath)`,
								reasonCode: t.reasonCode,
								from: hostEntry.keyPath,
								to: t.value,
							});
						}
						hostEntry.keyPath = t.value;
					}
				}
				targetHosts[name] = hostEntry;
				importedCounts.environment += 1;
				changed = true;
			}

			if (changed) {
				await writeTextAtomically(
					targetPath,
					`${JSON.stringify({ ...existing, hosts: targetHosts }, null, 2)}\n`,
					0o600,
				);
			}
		}
	}

	return {
		importedCounts,
		converted,
		skipped,
		warnings,
		restartRequired,
		appliedGuiPrefs,
		appliedSidebarPortable,
		appliedWorkspaces,
		appliedCustomThemes,
		keymapsToApply,
		agentSettingsToApply,
		agentSecretSettingsToApply,
	};
}
