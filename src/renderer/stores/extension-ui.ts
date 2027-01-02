import { useSyncExternalStore } from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
	BLOCKING_UI_METHODS,
	type ExtensionUIRequest,
	type RpcCommand,
	type RpcResponse,
} from "../../shared/rpc-types";
import type { FormFieldDraft } from "../components/dialogs/FormDialog";
import {
	allSessionRuntimes,
	createScopedStoreHook,
	focusedRuntimeTabId,
	onFocusedSessionRuntimeChange,
	onSessionRuntimeListChange,
} from "./session-runtime-context";
import { type ToolsStore, useToolsStore } from "./tools";

export interface FormDraftState {
	fields?: FormFieldDraft[];
	cards?: Record<string, boolean | "skipped">;
	cardIndex?: number;
}

export type FormDraft = FormFieldDraft[] | FormDraftState;

function normalizeFormDraft(draft: FormDraft | undefined): FormDraftState | undefined {
	if (!draft) return undefined;
	return Array.isArray(draft) ? { fields: draft } : draft;
}

export type QueuedExtensionUIRequest = ExtensionUIRequest & {
	/** Client clock (Date.now()) when the request entered the renderer queue (UX-B06). */
	receivedAt?: number;
};

export interface ExtensionUiSnapshot {
	pendingRequests: QueuedExtensionUIRequest[];
	statusWidgets: Record<string, string>;
	widgetPanels: Record<string, string[]>;
	widgetPlacement: Record<string, string>;
	workingMessage?: string;
	panels?: Partial<Record<"header" | "footer", string[]>>;
	/** Typed answers of a pending form, kept with its request so switching between
	 *  the modal and the inline card (or across tabs) never retypes them. */
	formDrafts: Record<string, FormDraft>;
}

export interface ExtensionUiStore extends ExtensionUiSnapshot {
	pushRequest: (request: QueuedExtensionUIRequest) => void;
	removeRequest: (id: string) => void;
	forgetFormDraft: (id: string) => void;
	setStatus: (key: string, text: string | undefined) => void;
	setWidget: (key: string, lines: string[] | undefined) => void;
	clearAll: () => void;
}

/** Pure request reducer shared by the visible store and parked tab bundles. */
export function applyExtensionUiRequest(
	snapshot: ExtensionUiSnapshot,
	request: QueuedExtensionUIRequest,
): ExtensionUiSnapshot {
	if (request.method === "setWorkingMessage") return { ...snapshot, workingMessage: request.message };
	if (request.method === "customView" && snapshot.pendingRequests.some(item => item.id === request.id)) {
		return {
			...snapshot,
			pendingRequests: snapshot.pendingRequests.map(item =>
				item.id === request.id
					? { ...request, receivedAt: item.receivedAt ?? request.receivedAt ?? Date.now() }
					: item,
			),
		};
	}
	if (request.method === "setPanel") {
		return { ...snapshot, panels: { ...snapshot.panels, [request.position]: request.lines } };
	}
	if (request.method === "setStatus") {
		const statusWidgets = { ...snapshot.statusWidgets };
		if (request.statusText) statusWidgets[request.statusKey] = request.statusText;
		else delete statusWidgets[request.statusKey];
		return { ...snapshot, statusWidgets };
	}
	if (request.method === "setWidget") {
		const widgetPanels = { ...snapshot.widgetPanels };
		if (request.widgetLines && request.widgetLines.length > 0) widgetPanels[request.widgetKey] = request.widgetLines;
		else delete widgetPanels[request.widgetKey];
		const widgetPlacement = { ...snapshot.widgetPlacement };
		if (widgetPanels[request.widgetKey] && request.widgetPlacement)
			widgetPlacement[request.widgetKey] = request.widgetPlacement;
		else delete widgetPlacement[request.widgetKey];
		return { ...snapshot, widgetPanels, widgetPlacement };
	}
	if (request.method === "cancel") {
		const formDrafts = { ...snapshot.formDrafts };
		delete formDrafts[request.targetId];
		return {
			...snapshot,
			formDrafts,
			pendingRequests: snapshot.pendingRequests.filter(item => item.id !== request.targetId),
		};
	}
	const queued: QueuedExtensionUIRequest = { ...request, receivedAt: request.receivedAt ?? Date.now() };
	return { ...snapshot, pendingRequests: [...snapshot.pendingRequests, queued] };
}

export const createExtensionUiStore = () =>
	createStore<ExtensionUiStore>()((set, get) => ({
		pendingRequests: [],
		statusWidgets: {},
		widgetPanels: {},
		widgetPlacement: {},
		formDrafts: {},
		pushRequest: request => set(state => applyExtensionUiRequest(state, request)),
		removeRequest: id =>
			set(state => {
				const formDrafts = { ...state.formDrafts };
				delete formDrafts[id];
				return { pendingRequests: state.pendingRequests.filter(r => r.id !== id), formDrafts };
			}),
		forgetFormDraft: id =>
			set(state => {
				if (!(id in state.formDrafts)) return state;
				const formDrafts = { ...state.formDrafts };
				delete formDrafts[id];
				return { formDrafts };
			}),
		setStatus: (key, text) => {
			const next = { ...get().statusWidgets };
			if (text) {
				next[key] = text;
			} else {
				delete next[key];
			}
			set({ statusWidgets: next });
		},
		setWidget: (key, lines) => {
			const next = { ...get().widgetPanels };
			if (lines && lines.length > 0) {
				next[key] = lines;
			} else {
				delete next[key];
			}
			set({ widgetPanels: next });
		},
		clearAll: () =>
			set({
				pendingRequests: [],
				statusWidgets: {},
				widgetPanels: {},
				widgetPlacement: {},
				formDrafts: {},
				workingMessage: undefined,
				panels: undefined,
			}),
	}));

const defaultExtensionUiStore = createExtensionUiStore();
export const useExtensionUiStore = createScopedStoreHook("extensionUi", defaultExtensionUiStore);

/**
 * Cross-tab view of pendingRequests. Requests live in per-tab stores, but the
 * dialog surface is global — a request parked in a background tab's store was
 * previously invisible (and the agent behind it blocked forever). Responses
 * already route back by request id to the owning sidecar, so the queue can be
 * shown from anywhere: focused tab's items first, then the others.
 */

function runtimeExtensionStores(): { tabId: string | null; store: StoreApi<ExtensionUiStore> }[] {
	const entries = allSessionRuntimes().map(runtime => ({
		tabId: runtime.tabId,
		store: runtime.stores.get("extensionUi") as StoreApi<ExtensionUiStore> | undefined,
	}));
	return entries.filter((entry): entry is { tabId: string; store: StoreApi<ExtensionUiStore> } =>
		Boolean(entry.store),
	);
}

let pendingCache: QueuedExtensionUIRequest[] = [];
let pendingBlockingTabsCache: ReadonlySet<string> = new Set();
const aggregateListeners = new Set<() => void>();
const perStoreUnsubs = new Map<StoreApi<ExtensionUiStore>, () => void>();
let globalFocusUnsub: (() => void) | null = null;
let globalRuntimeListUnsub: (() => void) | null = null;

function recomputePendingCache(): boolean {
	const focusedTab = focusedRuntimeTabId();
	const stores = runtimeExtensionStores();
	stores.sort((a, b) => (a.tabId === focusedTab ? -1 : b.tabId === focusedTab ? 1 : 0));
	const next: QueuedExtensionUIRequest[] = [];
	const nextBlockingTabs = new Set<string>();
	for (const { tabId, store } of stores) {
		const requests = store.getState().pendingRequests;
		next.push(...requests);
		if (tabId && requests.some(request => BLOCKING_UI_METHODS[request.method] === true)) {
			nextBlockingTabs.add(tabId);
		}
	}
	next.push(...defaultExtensionUiStore.getState().pendingRequests);
	const samePending =
		next.length === pendingCache.length && next.every((request, index) => request === pendingCache[index]);
	if (!samePending) pendingCache = next;
	const sameBlockingTabs =
		nextBlockingTabs.size === pendingBlockingTabsCache.size &&
		Array.from(nextBlockingTabs).every(id => pendingBlockingTabsCache.has(id));
	if (!sameBlockingTabs) pendingBlockingTabsCache = nextBlockingTabs;
	return !samePending || !sameBlockingTabs;
}

function notifyAggregate(): void {
	if (!recomputePendingCache()) return;
	for (const listener of aggregateListeners) listener();
}

function attachStoreSubscriptions(): void {
	const wanted = new Set<StoreApi<ExtensionUiStore>>([defaultExtensionUiStore]);
	for (const { store } of runtimeExtensionStores()) wanted.add(store);
	for (const [store, unsubscribe] of perStoreUnsubs) {
		if (!wanted.has(store)) {
			unsubscribe();
			perStoreUnsubs.delete(store);
		}
	}
	for (const store of wanted) {
		if (!perStoreUnsubs.has(store)) perStoreUnsubs.set(store, store.subscribe(notifyAggregate));
	}
}

function subscribeAggregate(onChange: () => void): () => void {
	const first = aggregateListeners.size === 0;
	aggregateListeners.add(onChange);
	attachStoreSubscriptions();
	recomputePendingCache();
	if (first) {
		globalFocusUnsub = onFocusedSessionRuntimeChange(notifyAggregate);
		globalRuntimeListUnsub = onSessionRuntimeListChange(() => {
			attachStoreSubscriptions();
			notifyAggregate();
		});
	}
	return () => {
		aggregateListeners.delete(onChange);
		if (aggregateListeners.size === 0) {
			globalFocusUnsub?.();
			globalFocusUnsub = null;
			globalRuntimeListUnsub?.();
			globalRuntimeListUnsub = null;
			for (const unsubscribe of perStoreUnsubs.values()) unsubscribe();
			perStoreUnsubs.clear();
		}
	};
}

/** Pending extension-UI requests across every tab (focused tab first). */
export function useAllPendingRequests(): QueuedExtensionUIRequest[] {
	return useSyncExternalStore(subscribeAggregate, () => pendingCache);
}

/** Tab IDs currently blocked on a user confirmation (inline ask, tool approval, confirm, etc.). */
export function usePendingBlockingTabIds(): ReadonlySet<string> {
	return useSyncExternalStore(subscribeAggregate, () => pendingBlockingTabsCache);
}

/**
 * Drop a request from whichever store holds it — required now that the dialog
 * renders the cross-tab aggregate: the focused store may not own the request.
 */
export function removeExtensionRequest(id: string): void {
	defaultExtensionUiStore.getState().removeRequest(id);
	for (const { store } of runtimeExtensionStores()) store.getState().removeRequest(id);
}

/** Return the owning tab's RPC command sender for a pending extension request, if any. */
export function commandForExtensionRequest(id: string): ((command: RpcCommand) => Promise<RpcResponse>) | undefined {
	for (const runtime of allSessionRuntimes()) {
		const store = runtime.stores.get("extensionUi") as StoreApi<ExtensionUiStore> | undefined;
		if (store?.getState().pendingRequests.some(request => request.id === id)) {
			return runtime.command;
		}
	}
	return undefined;
}

/** Return the live tool arguments for a pending approval request's tool call, scoped strictly to its owning tab. */
export function toolArgsForExtensionRequest(
	requestId: string,
	toolCallId?: string,
	expectedToolName?: string,
): Record<string, unknown> | undefined {
	if (!toolCallId) return undefined;
	for (const runtime of allSessionRuntimes()) {
		const extStore = runtime.stores.get("extensionUi") as StoreApi<ExtensionUiStore> | undefined;
		if (!extStore?.getState().pendingRequests.some(request => request.id === requestId)) continue;
		const toolsStore = runtime.stores.get("tools") as StoreApi<ToolsStore> | undefined;
		const entry = toolsStore?.getState().latestToolEntry(toolCallId);
		return entry && (!expectedToolName || entry.toolName === expectedToolName) ? entry.args : undefined;
	}
	const entry = useToolsStore.getState().latestToolEntry(toolCallId);
	return entry && (!expectedToolName || entry.toolName === expectedToolName) ? entry.args : undefined;
}

/** Drafts of a pending form, from whichever tab store owns the request. */
export function readFormDraft(id: string | undefined): FormDraftState | undefined {
	if (!id) return undefined;
	for (const { store } of runtimeExtensionStores()) {
		const draft = store.getState().formDrafts[id];
		if (draft) return normalizeFormDraft(draft);
	}
	return normalizeFormDraft(defaultExtensionUiStore.getState().formDrafts[id]);
}

export function writeFormDraft(id: string, draft: FormDraftState): void {
	const merge = (existing: FormDraft | undefined): FormDraftState => ({
		...normalizeFormDraft(existing),
		...draft,
	});
	for (const { store } of runtimeExtensionStores()) {
		if (store.getState().pendingRequests.some(request => request.id === id)) {
			store.setState(state => ({ formDrafts: { ...state.formDrafts, [id]: merge(state.formDrafts[id]) } }));
			return;
		}
	}
	defaultExtensionUiStore.setState(state => ({
		formDrafts: { ...state.formDrafts, [id]: merge(state.formDrafts[id]) },
	}));
}

export function forgetFormDraft(id: string): void {
	for (const { store } of runtimeExtensionStores()) store.getState().forgetFormDraft(id);
	defaultExtensionUiStore.getState().forgetFormDraft(id);
}

/** A sign-in's browser step, or a prompt it is waiting on (a pasted code, an API key). */
function isSignInRequest(request: ExtensionUIRequest): boolean {
	if (request.method === "open_url") return true;
	return request.method === "input" && (request.authCodeFor !== undefined || request.loginPromptFor !== undefined);
}

function pendingSignInIds(): Set<string> {
	const stores = [defaultExtensionUiStore, ...runtimeExtensionStores().map(entry => entry.store)];
	const ids = new Set<string>();
	for (const store of stores) {
		for (const request of store.getState().pendingRequests) if (isSignInRequest(request)) ids.add(request.id);
	}
	return ids;
}

/**
 * Safety net for a sign-in the GUI started: the agent normally closes the
 * browser step itself when the login ends, but if its close never reaches this
 * window the dialog would sit there until Cancel. Call this when the sign-in
 * starts and the returned function when it settles; it removes only the
 * sign-in dialogs that appeared in between, so a dialog that was already open
 * (an MCP re-authorization, say, which shares `open_url`) is left alone.
 */
export function watchSignInRequests(): () => void {
	const before = pendingSignInIds();
	return () => {
		const stores = [defaultExtensionUiStore, ...runtimeExtensionStores().map(entry => entry.store)];
		for (const store of stores) {
			for (const request of store.getState().pendingRequests) {
				if (isSignInRequest(request) && !before.has(request.id)) store.getState().removeRequest(request.id);
			}
		}
	};
}
