/**
 * Recent-model persistence & merging for the Model Picker.
 *
 * Primary source is Core's `get_model_picker` RPC (which shares SQLite MRU and
 * role assignments across CLI, TUI, and GUI). When running against an older
 * sidecar without `get_model_picker`, a bounded localStorage fallback keeps
 * recently picked models at the top of the picker.
 */

import type { ModelInfo, RpcModelPickerResult, RpcModelPickerRole, RpcModelPickerRow } from "../../shared/rpc-types";

const RECENT_MODELS_KEY = "omp.modelPicker.recent";
export const MAX_RECENT_MODELS = 8;

export interface RecentModelRef {
	provider: string;
	id: string;
}

export interface ResolvedRecentModel {
	model: ModelInfo;
	roles?: RpcModelPickerRole[];
}

export function loadRecentModels(): RecentModelRef[] {
	try {
		const raw = localStorage.getItem(RECENT_MODELS_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		const out: RecentModelRef[] = [];
		const seen = new Set<string>();
		for (const item of parsed) {
			if (!item || typeof item !== "object") continue;
			const provider = (item as { provider?: unknown }).provider;
			const id = (item as { id?: unknown }).id;
			if (typeof provider !== "string" || typeof id !== "string" || !provider || !id) continue;
			const key = `${provider}/${id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ provider, id });
			if (out.length >= MAX_RECENT_MODELS) break;
		}
		return out;
	} catch {
		return [];
	}
}

export function rememberRecentModel(provider: string, id: string): RecentModelRef[] {
	if (!provider || !id) return loadRecentModels();
	const next: RecentModelRef[] = [
		{ provider, id },
		...loadRecentModels().filter(item => !(item.provider === provider && item.id === id)),
	].slice(0, MAX_RECENT_MODELS);
	try {
		localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(next));
	} catch {
		// Storage unavailable — fall back to Core MRU only.
	}
	return next;
}

/**
 * Extract the leading Recent rows from Core's `get_model_picker` browse result.
 *
 * Core's `recentBlockLength` returns `0` in two distinct situations:
 *  1. Nothing is recent and nothing holds a role (genuinely empty).
 *  2. Every model in the catalog is recent or role-held (TUI omits the divider).
 *
 * When `recent === 0` and `rows` is non-empty, the presence of any row carrying
 * a role or matching `fallbackRefs` mathematically distinguishes case (2) from
 * case (1) (since even a single non-recent model would make `recent >= 1`).
 */
export function extractPickerRecentRows(
	result: RpcModelPickerResult,
	fallbackRefs: readonly RecentModelRef[] = [],
	limit = MAX_RECENT_MODELS,
): RpcModelPickerRow[] {
	if (!Array.isArray(result.rows) || result.rows.length === 0 || limit <= 0) return [];
	if (typeof result.recent === "number" && result.recent > 0) {
		return result.rows.slice(0, Math.min(result.recent, limit));
	}
	const fallbackKeys = new Set(fallbackRefs.map(ref => `${ref.provider}/${ref.id}`));
	const allRowsAreRecent = result.rows.some(
		row => (row.roles && row.roles.length > 0) || fallbackKeys.has(`${row.provider}/${row.id}`),
	);
	return allRowsAreRecent ? result.rows.slice(0, limit) : [];
}

/**
 * Resolve the top Recent block from Core's `get_model_picker` response (preferred)
 * or localStorage fallback, preserving full `ModelInfo` metadata (INT/TPS/tiers)
 * and dropping models that are no longer in `availableModels`.
 */
export function resolveRecentModels(
	availableModels: readonly ModelInfo[],
	pickerRecentRows: readonly RpcModelPickerRow[] | null,
	fallbackRefs: readonly RecentModelRef[],
	limit = MAX_RECENT_MODELS,
): ResolvedRecentModel[] {
	if (availableModels.length === 0 || limit <= 0) return [];
	const byKey = new Map<string, ModelInfo>();
	for (const model of availableModels) {
		byKey.set(`${model.provider}/${model.id}`, model);
	}
	const out: ResolvedRecentModel[] = [];
	const seen = new Set<string>();

	const push = (provider: string, id: string, roles?: RpcModelPickerRole[]) => {
		if (out.length >= limit) return;
		const key = `${provider}/${id}`;
		if (seen.has(key)) return;
		const model = byKey.get(key);
		if (!model) return;
		seen.add(key);
		out.push({ model, ...(roles && roles.length > 0 ? { roles } : {}) });
	};

	if (pickerRecentRows !== null) {
		for (const row of pickerRecentRows) {
			push(row.provider, row.id, row.roles);
		}
		return out;
	}

	for (const ref of fallbackRefs) {
		push(ref.provider, ref.id);
	}
	return out;
}

/** True when `roles` contains an explicit (non-auto-selected) `default` role assignment. */
export function hasExplicitDefaultRole(roles: readonly RpcModelPickerRole[] | undefined): boolean {
	return Boolean(roles?.some(entry => entry.role === "default" && !entry.auto));
}
