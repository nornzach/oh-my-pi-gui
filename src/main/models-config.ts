/**
 * Read/write the agent's `models.yml` for third-party provider configuration.
 *
 * The file lives in the agent dir (models.yml preferred, models.yaml
 * fallback) and is parsed with the `yaml` package — the agent watches the
 * file and live-reloads providers on save.
 *
 * Field coverage mirrors the agent's ModelsConfigSchema
 * (coding-agent/src/config/models-config-schema-bundle.ts): every field the
 * GUI renders is written through, and every field it does NOT render
 * (compat beyond extraBody, remoteCompaction, modelOverrides, effortMap,
 * contextPromotionTarget, compactionModel…) is PRESERVED verbatim on save —
 * upserts merge over the existing entry instead of replacing it, so a rich
 * hand-written config never loses data to a GUI edit.
 */
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Document, isMap, parseDocument } from "yaml";
import { customProviderNeedsApiKey, modelApiSupportsKind } from "../shared/custom-provider";
import {
	CUSTOM_MODEL_EFFORTS,
	CUSTOM_MODEL_INPUT_MODALITIES,
	CUSTOM_PROVIDER_APIS,
	type CustomModelEffort,
	type CustomModelInputModality,
	type CustomProviderApi,
	type CustomProviderDiscovery,
	type CustomProviderInput,
	type CustomProviderModelCost,
	type CustomProviderModelInput,
	type CustomProviderModelThinking,
	type CustomProviderView,
} from "../shared/ipc-types";
import {
	BUILTIN_PROVIDER_IDS,
	CUSTOM_MODEL_APIS,
	PROVIDER_ENDPOINT_TYPES,
} from "../shared/provider-contract.generated";
import { agentDir } from "./agent-paths";

export type { CustomProviderInput, CustomProviderModelInput, CustomProviderView };

const MASK_PREVIEW_LEN = 4;

const BUILTIN_PROVIDERS: ReadonlySet<string> = new Set(BUILTIN_PROVIDER_IDS);

const DISCOVERY_TYPES: ReadonlySet<string> = new Set([
	"openrouter",
	"ollama",
	"llama.cpp",
	"lm-studio",
	"openai-models-list",
	"proxy",
	"litellm",
]);
const AUTH_MODES: ReadonlySet<string> = new Set(["apiKey", "none", "oauth"]);
const THINKING_MODES: ReadonlySet<string> = new Set([
	"effort",
	"budget",
	"google-level",
	"anthropic-adaptive",
	"anthropic-budget-effort",
]);

/** Absolute path to the agent's models file (`models.yml` preferred, `models.yaml` fallback). */
export function modelsPath(): string {
	const dir = agentDir();
	const yml = path.join(dir, "models.yml");
	if (existsSync(yml)) return yml;
	const legacy = path.join(dir, "models.yaml");
	// A fresh install writes the preferred name; only an existing `models.yaml`
	// keeps being used.
	return existsSync(legacy) ? legacy : yml;
}

interface ModelsFile {
	/** The live document: an edit mutates this, and a save writes it back. */
	doc: Document;
	providers: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidProviderId(id: string): boolean {
	return (
		typeof id === "string" &&
		id.trim().length > 0 &&
		id.trim() === id &&
		id !== "__proto__" &&
		id !== "constructor" &&
		id !== "prototype"
	);
}

async function fileExists(target: string): Promise<boolean> {
	try {
		await fsp.access(target);
		return true;
	} catch {
		return false;
	}
}

function canonicalModelsYmlPath(): string {
	return path.join(agentDir(), "models.yml");
}

function legacyModelsYamlPath(): string {
	return path.join(agentDir(), "models.yaml");
}

function extractProvidersRecord(doc: Document): Record<string, unknown> {
	const contents = doc.toJS();
	const providers = isPlainRecord(contents) ? contents.providers : undefined;
	return isPlainRecord(providers) ? providers : {};
}

async function readModelsFile(): Promise<ModelsFile> {
	const ymlPath = canonicalModelsYmlPath();
	const yamlPath = legacyModelsYamlPath();
	const [ymlExists, yamlExists] = await Promise.all([fileExists(ymlPath), fileExists(yamlPath)]);

	if (!ymlExists && !yamlExists) {
		return { doc: parseDocument(""), providers: {} };
	}

	const primaryPath = ymlExists ? ymlPath : yamlPath;
	let raw: string;
	try {
		raw = await fsp.readFile(primaryPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return { doc: parseDocument(""), providers: {} };
		}
		throw error;
	}
	const doc: Document = parseDocument(raw);
	const issue = doc.errors[0] ?? doc.warnings[0];
	if (doc.errors.length > 0) throw new Error(`${primaryPath}: ${issue?.message ?? "invalid YAML"}`);
	const providers = extractProvidersRecord(doc);

	// UX-A02: When both models.yml and legacy models.yaml coexist, fold missing keys
	// from legacy models.yaml under canonical models.yml so the next canonical write
	// preserves unrelated providers while unlinking legacy models.yaml cleanly.
	if (ymlExists && yamlExists) {
		try {
			const legacyRaw = await fsp.readFile(yamlPath, "utf8");
			const legacyDoc = parseDocument(legacyRaw);
			if (legacyDoc.errors.length === 0) {
				const legacyJs = legacyDoc.toJS();
				if (isPlainRecord(legacyJs)) {
					if (isPlainRecord(legacyJs.providers)) {
						for (const [legacyId, legacyEntry] of Object.entries(legacyJs.providers)) {
							if (!isValidProviderId(legacyId)) continue;
							if (Object.hasOwn(providers, legacyId)) continue;
							if (!isMap(doc.get("providers", true))) {
								doc.set("providers", doc.createNode({}));
							}
							doc.setIn(["providers", legacyId], legacyEntry);
							providers[legacyId] = legacyEntry;
						}
					}
					if (!doc.has("fallbackImageCountBudget") && "fallbackImageCountBudget" in legacyJs) {
						if (!isMap(doc.contents)) doc.contents = doc.createNode({});
						doc.set("fallbackImageCountBudget", legacyJs.fallbackImageCountBudget);
					}
				}
			}
		} catch {
			// Best-effort legacy merge; never block valid canonical models.yml.
		}
	}

	return { doc, providers };
}

let tmpCounter = 0;
let writeQueue: Promise<void> = Promise.resolve();

function withWriteLock<R>(fn: () => Promise<R>): Promise<R> {
	const run = writeQueue.then(fn, fn);
	writeQueue = run.then(
		() => {},
		() => {},
	);
	return run;
}

/**
 * Swap the canonical `models.yml` in one step and remove any legacy `models.yaml`
 * sibling so deleted providers can never resurrect from stale `models.yaml` (UX-A02).
 */
async function writeModelsFile(doc: Document): Promise<void> {
	const file = canonicalModelsYmlPath();
	const legacy = legacyModelsYamlPath();
	await fsp.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${tmpCounter++}`;
	try {
		// models.yml holds plaintext custom provider apiKey values: enforce 0o600 permissions.
		await fsp.writeFile(tmp, String(doc), { encoding: "utf8", mode: 0o600 });
		await fsp.chmod(tmp, 0o600);
		await fsp.rename(tmp, file);
	} catch (error) {
		await fsp.rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
	if (await fileExists(legacy)) {
		await fsp.rm(legacy, { force: true }).catch(() => {});
	}
}

function maskApiKey(key: unknown): { hasApiKey: boolean; apiKeyPreview?: string } {
	if (typeof key !== "string" || key.length === 0) return { hasApiKey: false };
	// Short keys would be disclosed in full (or nearly full) by a 4-char suffix preview.
	const apiKeyPreview = key.length <= MASK_PREVIEW_LEN + 2 ? "••••" : `•••${key.slice(-MASK_PREVIEW_LEN)}`;
	return { hasApiKey: true, apiKeyPreview };
}

// ============================================================================
// Wire ← file parsing (toView): surface every GUI-editable field, tolerate
// free-form file content (unknown shapes degrade to undefined, never throw).
// ============================================================================

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
	if (!isPlainRecord(value)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(value)) {
		if (typeof v === "string") out[k] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function asApi(value: unknown): CustomProviderApi | undefined {
	return typeof value === "string" && (CUSTOM_PROVIDER_APIS as readonly string[]).includes(value)
		? (value as CustomProviderApi)
		: undefined;
}

function asCost(value: unknown): CustomProviderModelCost | undefined {
	if (!isPlainRecord(value)) return undefined;
	const rec = value;
	const cost: CustomProviderModelCost = {};
	if (asNumber(rec.input) !== undefined) cost.input = asNumber(rec.input);
	if (asNumber(rec.output) !== undefined) cost.output = asNumber(rec.output);
	if (asNumber(rec.cacheRead) !== undefined) cost.cacheRead = asNumber(rec.cacheRead);
	if (asNumber(rec.cacheWrite) !== undefined) cost.cacheWrite = asNumber(rec.cacheWrite);
	return Object.keys(cost).length > 0 ? cost : undefined;
}

/**
 * Effort ladder as the agent's ModelThinkingSchema resolves it: `efforts` wins,
 * then the legacy `levels` list, then the `minLevel`..`maxLevel` range. Without
 * this a hand-written range config reads back as "no thinking" and the next save
 * deletes the block.
 */
function thinkingEfforts(rec: Record<string, unknown>): CustomModelEffort[] {
	const isEffort = (value: unknown): value is CustomModelEffort =>
		typeof value === "string" && (CUSTOM_MODEL_EFFORTS as readonly string[]).includes(value);
	const fromList = (value: unknown): CustomModelEffort[] => (Array.isArray(value) ? value.filter(isEffort) : []);
	const explicit = fromList(rec.efforts);
	if (explicit.length > 0) return explicit;
	const levels = fromList(rec.levels);
	if (levels.length > 0) return levels;
	if (!isEffort(rec.minLevel) || !isEffort(rec.maxLevel)) return [];
	const min = CUSTOM_MODEL_EFFORTS.indexOf(rec.minLevel);
	const max = CUSTOM_MODEL_EFFORTS.indexOf(rec.maxLevel);
	return CUSTOM_MODEL_EFFORTS.slice(min, Math.max(min, max) + 1);
}

function asThinking(value: unknown): CustomProviderModelThinking | undefined {
	if (!isPlainRecord(value)) return undefined;
	const rec = value;
	if (typeof rec.mode !== "string" || !THINKING_MODES.has(rec.mode)) return undefined;
	const efforts = thinkingEfforts(rec);
	if (efforts.length === 0) return undefined;
	const thinking: CustomProviderModelThinking = {
		mode: rec.mode as CustomProviderModelThinking["mode"],
		efforts,
	};
	const defaultLevel = asString(rec.defaultLevel);
	if (defaultLevel && (CUSTOM_MODEL_EFFORTS as readonly string[]).includes(defaultLevel)) {
		thinking.defaultLevel = defaultLevel as CustomProviderModelThinking["defaultLevel"];
	}
	if (typeof rec.supportsDisplay === "boolean") thinking.supportsDisplay = rec.supportsDisplay;
	return thinking;
}

const VALID_INPUT_MODALITIES: ReadonlySet<string> = new Set(CUSTOM_MODEL_INPUT_MODALITIES);

function asInput(value: unknown): CustomModelInputModality[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const seen = new Set<CustomModelInputModality>();
	for (const entry of value) {
		if (typeof entry === "string" && VALID_INPUT_MODALITIES.has(entry)) {
			seen.add(entry as CustomModelInputModality);
		}
	}
	return seen.size > 0 ? [...seen] : undefined;
}

function asDiscovery(value: unknown): CustomProviderDiscovery | undefined {
	if (!isPlainRecord(value)) return undefined;
	const rec = value;
	if (typeof rec.type !== "string" || !DISCOVERY_TYPES.has(rec.type)) return undefined;
	const discovery: CustomProviderDiscovery = { type: rec.type as CustomProviderDiscovery["type"] };
	const timeoutMs = asNumber(rec.timeoutMs);
	if (timeoutMs !== undefined) discovery.timeoutMs = timeoutMs;
	return discovery;
}

function modelToView(raw: unknown): CustomProviderModelInput | null {
	if (!isPlainRecord(raw)) return null;
	const m = raw;
	const id = asString(m.id);
	if (!id) return null;
	const view: CustomProviderModelInput = { id };
	const compat = m.compat && typeof m.compat === "object" ? (m.compat as Record<string, unknown>) : undefined;
	const fields: Array<[keyof CustomProviderModelInput, unknown]> = [
		["name", asString(m.name)],
		["kind", asString(m.kind)],
		["api", asString(m.api)],
		["baseUrl", asString(m.baseUrl)],
		["reasoning", asBoolean(m.reasoning)],
		["thinking", asThinking(m.thinking)],
		["input", asInput(m.input)],
		["supportsTools", asBoolean(m.supportsTools)],
		["cost", asCost(m.cost)],
		["premiumMultiplier", asNumber(m.premiumMultiplier)],
		["contextWindow", asNumber(m.contextWindow)],
		["maxTokens", asNumber(m.maxTokens)],
		["omitMaxOutputTokens", asBoolean(m.omitMaxOutputTokens)],
		["supportsNoneToolChoice", asBoolean(compat?.supportsNoneToolChoice)],
		["headers", asStringRecord(m.headers)],
	];
	for (const [key, value] of fields) {
		if (value !== undefined) {
			view[key] = value as never;
		}
	}
	return view;
}

function toView(id: string, raw: unknown): CustomProviderView & { apiKey?: string } {
	const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const models: CustomProviderModelInput[] = [];
	if (Array.isArray(rec.models)) {
		for (const m of rec.models) {
			const view = modelToView(m);
			if (view) models.push(view);
		}
	}
	const { hasApiKey, apiKeyPreview } = maskApiKey(rec.apiKey);
	const compat = rec.compat && typeof rec.compat === "object" ? (rec.compat as Record<string, unknown>) : undefined;
	const extraBody =
		compat?.extraBody && typeof compat.extraBody === "object"
			? (compat.extraBody as Record<string, unknown>)
			: undefined;
	const auth = asString(rec.auth);
	const discovery = asDiscovery(rec.discovery);
	return {
		id,
		api: typeof rec.api === "string" ? rec.api : "openai-completions",
		type: asString(rec.type),
		baseUrl: asString(rec.baseUrl) ?? "",
		hasApiKey,
		apiKeyPreview,
		auth: auth && AUTH_MODES.has(auth) ? (auth as CustomProviderView["auth"]) : undefined,
		authHeader: asBoolean(rec.authHeader),
		headers: asStringRecord(rec.headers),
		discovery,
		hasUnrecognizedDiscovery:
			discovery === undefined && typeof (rec.discovery as { type?: unknown } | null)?.type === "string"
				? true
				: undefined,
		disableStrictTools: asBoolean(rec.disableStrictTools),
		transport: rec.transport === "pi-native" ? "pi-native" : undefined,
		extraBody: extraBody && Object.keys(extraBody).length > 0 ? extraBody : undefined,
		models,
		builtin: BUILTIN_PROVIDERS.has(id),
		apiKey: typeof rec.apiKey === "string" ? rec.apiKey : undefined,
	};
}

/** List configured providers (custom + user overrides), apiKey masked. */
export async function listModelsProviders(): Promise<CustomProviderView[]> {
	const { providers } = await readModelsFile();
	return Object.entries(providers).map(([id, raw]) => {
		const { apiKey: _secret, ...view } = toView(id, raw);
		return view;
	});
}

// ============================================================================
// File ← wire writing (upsert): merge over the existing entry. Rendered
// fields are set-or-deleted from the input; unrendered fields (compat minus
// extraBody, remoteCompaction, modelOverrides, effortMap,
// contextPromotionTarget, compactionModel) survive verbatim.
// ============================================================================

function setOrDelete(entry: Record<string, unknown>, key: string, value: unknown): void {
	if (value === undefined || value === "") delete entry[key];
	else entry[key] = value;
}

function mergeModel(existingModels: unknown, input: CustomProviderModelInput): Record<string, unknown> {
	const existing = Array.isArray(existingModels)
		? (existingModels.find(m => m && typeof m === "object" && (m as Record<string, unknown>).id === input.id) as
				| Record<string, unknown>
				| undefined)
		: undefined;
	const merged: Record<string, unknown> = { ...existing };
	if (existing && isDeepStrictEqual(input, modelToView(existing))) return merged;
	setOrDelete(merged, "name", input.name);
	if (input.kind !== undefined) merged.kind = input.kind;
	setOrDelete(merged, "api", input.api);
	setOrDelete(merged, "baseUrl", input.baseUrl);
	setOrDelete(merged, "reasoning", input.reasoning);
	// thinking: merge over the existing object so unrendered keys (effortMap,
	// requiresEffort) survive a GUI edit of the efforts list.
	if (input.thinking) {
		const base =
			existing?.thinking && typeof existing.thinking === "object"
				? (existing.thinking as Record<string, unknown>)
				: {};
		// The legacy range keys are the ladder this view already renders as
		// `efforts`, so they are a second source of truth rather than an
		// unrendered field: a later edit that shortens the ladder would leave a
		// stale `levels`/`minLevel`+`maxLevel` claiming the old range.
		const unrendered = { ...base };
		delete unrendered.levels;
		delete unrendered.minLevel;
		delete unrendered.maxLevel;
		merged.thinking = { ...unrendered, ...input.thinking };
	} else {
		delete merged.thinking;
	}
	setOrDelete(merged, "input", asInput(input.input));
	setOrDelete(merged, "supportsTools", input.supportsTools);
	setOrDelete(merged, "cost", input.cost && Object.keys(input.cost).length > 0 ? input.cost : undefined);
	setOrDelete(merged, "premiumMultiplier", input.premiumMultiplier);
	setOrDelete(merged, "contextWindow", input.contextWindow);
	setOrDelete(merged, "maxTokens", input.maxTokens);
	setOrDelete(merged, "omitMaxOutputTokens", input.omitMaxOutputTokens);
	const modelCompat =
		existing?.compat && typeof existing.compat === "object"
			? { ...(existing.compat as Record<string, unknown>) }
			: {};
	setOrDelete(modelCompat, "supportsNoneToolChoice", input.supportsNoneToolChoice);
	if (Object.keys(modelCompat).length > 0) merged.compat = modelCompat;
	else delete merged.compat;
	setOrDelete(merged, "headers", input.headers && Object.keys(input.headers).length > 0 ? input.headers : undefined);
	return { id: input.id, ...merged };
}

function validateModelNumbers(model: CustomProviderModelInput): void {
	if (model.contextWindow !== undefined && (!Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1)) {
		throw new Error(`${model.id}: contextWindow must be a positive integer`);
	}
	if (model.maxTokens !== undefined && (!Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1)) {
		throw new Error(`${model.id}: maxTokens must be a positive integer`);
	}
	if (
		model.premiumMultiplier !== undefined &&
		(!Number.isFinite(model.premiumMultiplier) || model.premiumMultiplier < 0)
	) {
		throw new Error(`${model.id}: premiumMultiplier must be a non-negative number`);
	}
	if (model.cost) {
		for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
			const val = model.cost[field];
			if (val !== undefined && (!Number.isFinite(val) || val < 0)) {
				throw new Error(`${model.id}: cost.${field} must be a non-negative number`);
			}
		}
	}
}

/** Insert or update a custom provider. Keeps the stored apiKey unless the input
 * re-supplies one or sets `clearApiKey`. */
export async function upsertModelsProvider(input: CustomProviderInput): Promise<void> {
	if (!isValidProviderId(input.id)) {
		throw new Error(`Invalid provider id: "${input.id}"`);
	}
	if (!asApi(input.api)) throw new Error(`Unsupported provider protocol: ${input.api}`);
	if (
		input.discovery?.timeoutMs !== undefined &&
		(!Number.isSafeInteger(input.discovery.timeoutMs) || input.discovery.timeoutMs < 1)
	) {
		throw new Error("discovery.timeoutMs must be a positive integer");
	}
	for (const model of input.models) {
		if (model.api && !(CUSTOM_MODEL_APIS as readonly string[]).includes(model.api))
			throw new Error(`Unsupported model protocol: ${model.api}`);
		validateModelNumbers(model);
	}
	await withWriteLock(async () => {
		const data = await readModelsFile();
		const existsInFile = Object.hasOwn(data.providers, input.id);
		const isBuiltin = BUILTIN_PROVIDERS.has(input.id);
		// UX-A01: Reject creating a NEW entry colliding with a built-in provider ID,
		// while allowing users to edit/rotate/clear an EXISTING legacy models.yml override.
		if (isBuiltin && !existsInFile) {
			throw new Error(`"${input.id}" is a built-in provider id; choose a distinct custom id.`);
		}
		const existingRaw = existsInFile ? data.providers[input.id] : undefined;
		const existing = toView(input.id, existingRaw);
		if (
			input.type !== undefined &&
			input.type !== "" &&
			!(PROVIDER_ENDPOINT_TYPES as readonly string[]).includes(input.type) &&
			input.type !== existing.type
		) {
			throw new Error(`Unsupported provider endpoint type: ${input.type}`);
		}
		const apiKey = input.clearApiKey
			? undefined
			: input.apiKey && input.apiKey.trim().length > 0
				? input.apiKey.trim()
				: existing.apiKey;
		const entry: Record<string, unknown> =
			existingRaw && typeof existingRaw === "object" ? { ...(existingRaw as Record<string, unknown>) } : {};
		entry.baseUrl = input.baseUrl;
		entry.api = input.api;
		setOrDelete(entry, "type", input.type);
		setOrDelete(entry, "apiKey", apiKey);
		setOrDelete(entry, "auth", input.auth);
		setOrDelete(entry, "authHeader", input.authHeader);
		setOrDelete(entry, "headers", input.headers && Object.keys(input.headers).length > 0 ? input.headers : undefined);
		if (input.clearDiscovery) delete entry.discovery;
		else if (input.discovery) {
			const previous =
				entry.discovery && typeof entry.discovery === "object" ? (entry.discovery as Record<string, unknown>) : {};
			const next =
				previous.type === input.discovery.type ? { ...previous, ...input.discovery } : { ...input.discovery };
			setOrDelete(next, "timeoutMs", input.discovery.timeoutMs);
			entry.discovery = next;
		}
		setOrDelete(entry, "disableStrictTools", input.disableStrictTools);
		setOrDelete(entry, "transport", input.transport);
		// compat: merge extraBody into the existing compat object (other flags survive).
		const compat =
			entry.compat && typeof entry.compat === "object" ? { ...(entry.compat as Record<string, unknown>) } : {};
		setOrDelete(
			compat,
			"extraBody",
			input.extraBody && Object.keys(input.extraBody).length > 0 ? input.extraBody : undefined,
		);
		if (Object.keys(compat).length > 0) entry.compat = compat;
		else delete entry.compat;
		if (
			customProviderNeedsApiKey({
				auth: input.auth,
				hasApiKey: apiKey !== undefined,
				modelCount: input.models.length,
			})
		) {
			throw new Error(
				`"${input.id}" lists models but has no API key. Add a key, or set the auth mode to none for a server that needs no key.`,
			);
		}
		const mergedModels = input.models.map(m => mergeModel(entry.models, m));
		const checkKind = (id: string, api: string | undefined, kind: unknown) => {
			if (api && typeof kind === "string" && !modelApiSupportsKind(api, kind))
				throw new Error(`${id}: protocol ${api} does not support model kind ${kind}`);
		};
		for (const model of mergedModels) checkKind(String(model.id), asString(model.api) ?? input.api, model.kind);
		if (entry.modelOverrides && typeof entry.modelOverrides === "object") {
			for (const [id, override] of Object.entries(entry.modelOverrides)) {
				if (!override || typeof override !== "object") continue;
				const model = mergedModels.find(model => model.id === id);
				checkKind(id, asString(override.api) ?? (model && (asString(model.api) ?? input.api)), override.kind);
			}
		}
		entry.models = mergedModels;
		if (existingRaw && typeof existingRaw === "object" && !Array.isArray(existingRaw)) {
			const raw = existingRaw as Record<string, unknown>;
			const view = toView(input.id, entry);
			for (const key of new Set([...Object.keys(raw), ...Object.keys(entry)])) {
				if (
					key !== "discovery" &&
					key !== "models" &&
					key !== "compat" &&
					key in existing &&
					isDeepStrictEqual(Reflect.get(existing, key), Reflect.get(view, key))
				)
					continue;
				if (isDeepStrictEqual(raw[key], entry[key])) continue;
				if (key in entry) data.doc.setIn(["providers", input.id, key], entry[key]);
				else data.doc.deleteIn(["providers", input.id, key]);
			}
		} else {
			// Ensure root `providers` is a YAML map (handles empty `providers:`, `providers: null`, or non-map).
			if (!isMap(data.doc.get("providers", true))) {
				data.doc.set("providers", data.doc.createNode({}));
			}
			data.doc.setIn(["providers", input.id], entry);
		}
		await writeModelsFile(data.doc);
	});
}

/**
 * Delete a custom provider entry or reset an existing legacy built-in override from `models.yml` (UX-A01).
 * Still throws for built-in provider IDs that do NOT have an override entry in `models.yml`.
 */
export async function deleteModelsProvider(id: string): Promise<void> {
	if (!isValidProviderId(id)) {
		throw new Error(`Invalid provider id: "${id}"`);
	}
	await withWriteLock(async () => {
		const data = await readModelsFile();
		const existsInFile = Object.hasOwn(data.providers, id);
		if (BUILTIN_PROVIDERS.has(id) && !existsInFile) {
			throw new Error(`"${id}" is a built-in provider and cannot be removed from the GUI.`);
		}
		if (!existsInFile) {
			// Still canonicalize & unlink stale legacy models.yaml if one exists.
			if (await fileExists(legacyModelsYamlPath())) {
				await writeModelsFile(data.doc);
			}
			return;
		}
		data.doc.deleteIn(["providers", id]);
		await writeModelsFile(data.doc);
	});
}

/** Read root `fallbackImageCountBudget` from models.yml (`null` = unset / Core default 5). */
export async function getFallbackImageCountBudget(): Promise<number | "off" | null> {
	const { doc } = await readModelsFile();
	const raw = doc.get("fallbackImageCountBudget");
	if (raw === "off") return "off";
	if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1) return raw;
	return null;
}

/** Write or clear root `fallbackImageCountBudget` in models.yml without disturbing providers. */
export async function setFallbackImageCountBudget(value: number | "off" | null): Promise<void> {
	if (value !== null && value !== "off" && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)) {
		throw new Error("fallbackImageCountBudget must be 'off', a positive integer, or null.");
	}
	await withWriteLock(async () => {
		const { doc } = await readModelsFile();
		if (value === null) {
			if (!isMap(doc.contents)) return;
			doc.delete("fallbackImageCountBudget");
		} else {
			if (!isMap(doc.contents)) doc.contents = doc.createNode({});
			doc.set("fallbackImageCountBudget", value);
		}
		await writeModelsFile(doc);
	});
}

/** Protocol options for the add-provider form (ApiSchema in models-config-schema). */
export const PROVIDER_PROTOCOLS = CUSTOM_PROVIDER_APIS;
