import {
	activeTabCommand,
	focusedSessionRuntime,
	sessionRuntime,
	sessionRuntimeStore,
	withSessionRuntime,
} from "../stores/session-runtime-context";
import { createTabRpc } from "./tab-rpc";

/**
 * Declarative command registry: maps every known slash command to a typed
 * UI affordance so the GUI can present them as first-class menu actions
 * instead of injecting "/command" text into the composer.
 *
 * Affordance kinds:
 * - `action`      — fire an RPC command or store action immediately
 * - `toggle`      — boolean state toggle with live on/off status
 * - `picker`      — open a picker dialog (model, thinking level)
 * - `window`      — open a dedicated window (usage, providers, settings)
 * - `submenu`     — expand into subcommands (mcp, marketplace, security…)
 * - `prompt`      — send the command text as a prompt (text-mode fallback)
 * - `unavailable` — non-text command lacking a native GUI affordance
 */

import type { SessionKind } from "../../shared/ipc-types";
import type {
	AvailableCommand,
	CopyTarget,
	RpcReloadResult,
	RpcResponse,
	RpcTerminalCliSubcommand,
	RpcTuiSurface,
} from "../../shared/rpc-types";
import { hydrateSession, hydrateTabSession } from "../hooks/use-rpc-events";
import { newSessionNow } from "../hooks/use-session-switch";
import { openHandoffDialog } from "../stores/fork-handoff";
import { useMessagesStore } from "../stores/messages";
import { useModelStore } from "../stores/model";
import { useSchedulerStore } from "../stores/scheduler";
import { type SessionStore, useSessionStore } from "../stores/session";
import { useSettingsStore } from "../stores/settings";
import { useSidebarPrefs } from "../stores/sidebar-prefs";
import { activeTabKind, useTabsStore } from "../stores/tabs";
import { toast } from "../stores/toast";
import { useTodoStore } from "../stores/todo";
import type { MemoryTabId } from "../stores/ui";
import { type DockCardId, useUiStore } from "../stores/ui";
import { isCommandAvailable } from "./command-availability";
import { copyText } from "./format";
import { translate } from "./i18n";
import { clearSessionContext, messageText, retryLastTurn as retryLastTurnShared } from "./messages";
import { openLink } from "./open-link";
import {
	capturePluginActivationOrigin,
	handlePluginActivation,
	isPluginActivationOriginActive,
} from "./plugin-activation";
import { isRecording, startRecording, stopRecording } from "./recording";
import { accessLocalDirectory } from "./session-directory";
import { findTextLinks } from "./terminal-links";

/** Split a slash-command argument string into argv tokens, honoring single/double quotes and backslash escapes. */
export function splitShellArgs(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let inToken = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < input.length) {
			inToken = true;
			current += input[++i];
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			else current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		inToken = true;
		current += ch;
	}
	if (inToken) tokens.push(current);
	return tokens;
}

import { copyTodosToClipboard, dumpTranscriptToClipboard, exportTodos, importTodosFromFile } from "./transcript-copy";
import { cycleChatWidthPreference, toggleCompactDensityPreference } from "./view-preferences";
import { addWorkspaceDirectory, pickAndMoveSession, pickWorkspaceDirectory } from "./workspace-dirs";

/**
 * `action` and `prompt` carry `argUsage` when the command needs user text
 * before it can run: the palette has no argument entry, so those rows hand the
 * command back to the composer instead of dispatching it argument-less.
 */
export type CommandAffordance =
	| { kind: "action"; run: (args?: string) => unknown; status?: string; argUsage?: string }
	| { kind: "toggle"; get: () => boolean; set: (enabled: boolean) => unknown; status?: string }
	| { kind: "picker"; open: () => void }
	| { kind: "window"; open: () => void }
	| { kind: "submenu"; items: CommandMenuItem[] }
	| { kind: "prompt"; text: string; argUsage?: string }
	| { kind: "unavailable"; reason: string };

export interface CommandMenuItem {
	name: string;
	label: string;
	description?: string;
	category: CommandCategory;
	affordance: CommandAffordance;
	shortcut?: string;
	aliases?: string[];
}

export type CommandCategory =
	"session" | "model" | "context" | "tools" | "providers" | "extensions" | "modes" | "view" | "workspace" | "other";

export interface CommandRegistryContext {
	/**
	 * Translator for built-in labels/descriptions. Components pass their
	 * reactive `useT()` so the memoized menu rebuilds on locale switch;
	 * non-component callers pass the module-scope `translate()`.
	 */
	t: (key: string, params?: Record<string, string | number>) => string;
	/**
	 * Kind of the tab this menu is built for. Required: chat tabs run without
	 * tools, and a menu that ignores it offers commands that do nothing.
	 */
	tabKind: SessionKind;
	isStreaming: boolean;
	fastModeEnabled: boolean;
	autoCompaction: boolean;
	autoRetry: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	interruptMode: "immediate" | "wait";
	steeringTarget?: "steer" | "aside";
	planModeEnabled: boolean;
	preciseModeEnabled?: boolean;
	prewalkArmed: boolean;
	availableCommands: AvailableCommand[];
	openModelPicker: () => void;
	openSettings: (tab?: string) => void;
	openUsage: () => void;
	openProviders: () => void;
	openCommandPalette: () => void;
	openModelRoles: () => void;
	openStatsDashboard: () => void;
	openFeedback: () => void;
	openRenameDialog: () => void;
	openSessionPicker: () => void;
	openBranchPicker: () => void;
	openSessionTree: () => void;
	openSessionInfo: () => void;
	openModelCompare: () => void;
	openBenchmark: () => void;
	openHandoffDialog: () => void;
	openExtensions: (tab?: "hooks" | "mcp" | "commands") => void;
	openInventory: (tab?: "plugins" | "marketplaces" | "templates" | "memory") => void;
	openThemePicker: () => void;
	openModes: (tab?: "vibe" | "precise" | "goal" | "loop") => void;
	openAgentHub: (tab?: "definitions" | "hub") => void;
	openMemory: (tab?: MemoryTabId) => void;
	openPrCenter: () => void;
	openPlugins: () => void;
	openHotkeys: () => void;
	openImportDialog: () => void;
	openProviderConfig: () => void;
	/** Deep-link a center-dock card (todo/plan/agents): expand + flash. */
	focusDockCard: (id: DockCardId) => void;
	/** Retry the last failed turn server-side (retry RPC). */
	retryTurn: () => Promise<unknown>;
	/** Re-send the most recent user message (abortAndPrompt while streaming). */
	retryLastTurn: () => Promise<unknown>;
	/** Clone the whole session at head (true /fork) into a new session. */
	forkSession: () => Promise<unknown>;
	/** Refresh session state after a mutation (compact, fork, etc). */
	hydrateSession: () => Promise<void>;
	rpc: {
		setFastMode: (enabled: boolean) => Promise<RpcResponse>;
		setAutoCompaction: (enabled: boolean) => Promise<RpcResponse>;
		setAutoRetry: (enabled: boolean) => Promise<RpcResponse>;
		setSteeringMode: (mode: "all" | "one-at-a-time") => Promise<unknown>;
		setFollowUpMode: (mode: "all" | "one-at-a-time") => Promise<unknown>;
		setInterruptMode: (mode: "immediate" | "wait") => Promise<unknown>;
		compact: (instructions?: string) => Promise<RpcResponse>;
		newSession: () => Promise<unknown>;
		handoff: () => Promise<unknown>;
		prompt: (message: string) => Promise<unknown>;
		setPlanMode: (enabled: boolean) => Promise<RpcResponse>;
		setPreciseMode?: (enabled: boolean) => Promise<RpcResponse>;
		setPrewalk: (enabled: boolean) => Promise<RpcResponse>;
		exportHtml: (path?: string) => Promise<unknown>;
		setSessionName: (name: string) => Promise<unknown>;
		cycleModel: () => Promise<unknown>;
		cycleThinkingLevel: () => Promise<unknown>;
	};
}

/**
 * Commands left as kind:"prompt" forward `/cmd` text to the agent, which
 * runs the logic agent-side and replies with TUI-rendered text. Nativizing
 * them needs a dedicated RPC per command (structured result instead of text)
 * — tracked as P1: security, session delete, session pin.
 */

/** Helper to build a prompt affordance. */
const p = (text: string, argUsage?: string): CommandAffordance => ({ kind: "prompt", text, argUsage });

/** [label](href) links in assistant text; bare URLs come from findTextLinks. */
const MARKDOWN_LINK_RE = /\[[^\]\n]*\]\(\s*(https?:\/\/[^)\s"']+)/g;

/** Last web link in a message's text, whichever kind sits furthest right. */
function lastMessageLink(text: string): string | null {
	let best: { index: number; url: string } | null = null;
	for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
		const url = match[1];
		if (url) best = { index: match.index, url };
	}
	for (const link of findTextLinks(text)) {
		if (!best || link.start > best.index) best = { index: link.start, url: link.url };
	}
	return best?.url ?? null;
}

/**
 * Locale key stem for a command name: hyphens camelCase, spaces become dots
 * ("model cycle" → "cmd.model.cycle", "mcp reconnect" → "cmd.mcp.reconnect").
 */
const keyOf = (name: string): string =>
	name.replace(/-(\w)/g, (_hyphen, ch: string) => ch.toUpperCase()).replace(/ /g, ".");

/**
 * Runtime toggle applier (mirrors SettingsWindow's apply* pattern): toast on
 * RPC failure, otherwise apply the returned state to the owning store so the
 * UI reflects the server truth immediately instead of waiting for a push.
 */
export async function runSessionCommand(
	promise: Promise<RpcResponse>,
	title: string,
	apply?: (data: unknown) => void,
): Promise<void> {
	const runtime = focusedSessionRuntime();
	const sessionId = useSessionStore.getState().sessionId;
	try {
		const res = await promise;
		if (!res.success) {
			toast({ variant: "error", title, message: res.error });
			return;
		}
		if (!apply) return;
		if (runtime) {
			if (
				sessionRuntime(runtime.tabId) !== runtime ||
				sessionRuntimeStore<SessionStore>(runtime.tabId, "session")?.getState().sessionId !== sessionId
			)
				return;
			withSessionRuntime(runtime.tabId, () => apply(res.data));
		} else if (useSessionStore.getState().sessionId === sessionId) apply(res.data);
	} catch (cause) {
		toast({ variant: "error", title, message: String(cause) });
	}
}

/** Restart the focused tab's sidecar without interrupting an active turn. */
export async function restartSidecarFromGui(): Promise<void> {
	const runtime = focusedSessionRuntime();
	const session = runtime
		? sessionRuntimeStore<SessionStore>(runtime.tabId, "session")?.getState()
		: useSessionStore.getState();
	if (session?.isStreaming || session?.isCompacting) {
		toast({ variant: "warning", message: translate("sessionSwitch.busyBlocked") });
		return;
	}
	try {
		await window.omp.sidecar.restart({ tabId: runtime?.tabId, sessionPath: session?.sessionFile ?? undefined });
		toast({ variant: "info", message: translate("settings.launch.restarting") });
	} catch (cause) {
		toast({ variant: "error", title: translate("app.actionFailed"), message: String(cause) });
	}
}

export function buildCommandMenu(ctx: CommandRegistryContext): CommandMenuItem[] {
	const { t } = ctx;
	const runtime = focusedSessionRuntime();
	const boundRpc = runtime
		? createTabRpc(runtime.command)
		: typeof window === "undefined"
			? createTabRpc(activeTabCommand)
			: window.omp.rpc;
	const items: CommandMenuItem[] = [];
	/** Every name the menu claims: item names plus their aliases. */
	const claimed = new Set<string>();

	/**
	 * Single insertion point. A command that cannot run in this tab kind is
	 * downgraded to a disabled row carrying the reason, so no surface can
	 * offer (or execute) a silent no-op.
	 */
	const add = (item: CommandMenuItem) => {
		if (claimed.has(item.name)) return;
		claimed.add(item.name);
		for (const alias of item.aliases ?? []) claimed.add(alias);
		items.push(
			isCommandAvailable(ctx.tabKind, item.name)
				? item
				: { ...item, affordance: { kind: "unavailable", reason: t("unavailable.chatSession") } },
		);
	};

	/** Helper to build a submenu item; the label resolves through the ctx translator. */
	const sub = (name: string, text: string, argUsage?: string): CommandMenuItem => ({
		name,
		label: t(`cmd.${keyOf(name)}`),
		category: "extensions",
		affordance: p(text, argUsage),
	});

	/** Helper to build a submenu item executing a native action (RPC/store) instead of prompt text. */
	const subAction = (name: string, run: (args?: string) => unknown): CommandMenuItem => ({
		name,
		label: t(`cmd.${keyOf(name)}`),
		category: "extensions",
		affordance: { kind: "action", run },
	});

	/** Helper to build a submenu item opening a native surface (panel/tab/dialog). */
	const subWindow = (name: string, open: () => void): CommandMenuItem => ({
		name,
		label: t(`cmd.${keyOf(name)}`),
		category: "extensions",
		affordance: { kind: "window", open },
	});

	/** Read a single setting for status toasts; RPC failures throw for the palette to surface. */
	const readSetting = async (path: string): Promise<unknown> => {
		const res = await boundRpc.getSettings([path]);
		if (!res.success) throw new Error(res.error);
		return (res.data as { values?: Record<string, unknown> } | undefined)?.values?.[path];
	};

	/**
	 * Apply a settings mutation via set_setting RPC and toast the result.
	 * Pass `scope = "runtime"` for session-scoped quick toggles so they never
	 * silently mutate global `config.yml`.
	 */
	const writeSetting = async (
		path: string,
		value: unknown,
		message: string,
		scope?: "global" | "runtime",
	): Promise<void> => {
		const res = scope ? await boundRpc.setSetting(path, value, scope) : await boundRpc.setSetting(path, value);
		if (!res.success) throw new Error(res.error);
		toast({ variant: "success", message });
	};

	const restartSidecar = restartSidecarFromGui;

	/** /advisor on|off — session-scoped runtime override matching Core TUI behavior. */
	const setAdvisor = async (enabled: boolean): Promise<void> => {
		const res = await boundRpc.setSetting("advisor.enabled", enabled, "runtime");
		if (!res.success) throw new Error(res.error);
		const data = res.data as { advisorEnabled?: boolean; advisorActive?: boolean } | undefined;
		if (enabled && data?.advisorEnabled === true && data.advisorActive !== true) {
			toast({ variant: "info", message: t("advisor.noModel") });
			return;
		}
		toast({ variant: "success", message: t(enabled ? "advisor.enabled" : "advisor.disabled") });
	};

	/** Launch an omp CLI surface (`omp git`, `omp cleanse`) in a revealed terminal of this tab. */
	const runCliInTerminal = async (subcommand: RpcTerminalCliSubcommand, args?: string[]): Promise<void> => {
		const res = await boundRpc.command({
			type: "terminal_run_cli",
			subcommand,
			...(args?.length ? { args } : {}),
		});
		if (!res.success) throw new Error(res.error);
	};

	/** Host a TUI-only screen (advisor configuration) in a revealed terminal overlay. */
	const openTuiSurface = async (surface: RpcTuiSurface): Promise<void> => {
		const res = await boundRpc.command({ type: "tui_open", surface });
		if (!res.success) throw new Error(res.error);
	};

	/** /pin: the sidebar pin — local prefs plus the sidecar's resume-list sync. */
	const pinCurrentSession = async (pinned: boolean): Promise<void> => {
		const { sessionId, sessionFile } = useSessionStore.getState();
		if (!sessionId || !sessionFile) {
			toast({ variant: "info", message: t("cmd.pin.noFile") });
			return;
		}
		if (useSidebarPrefs.getState().pinnedSessions.includes(sessionFile) !== pinned) {
			await useSidebarPrefs.getState().toggleSessionPin(sessionFile);
		}
		const res = await boundRpc.setSessionPinned(sessionId, pinned);
		if (!res.success) toast({ variant: "warning", message: t("sidebar.pinSyncFailed") });
	};

	/** /open: last link in the newest assistant message (TUI extractLastLink parity). */
	const openLastLink = (): void => {
		const { messages } = useMessagesStore.getState();
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message?.role !== "assistant") continue;
			const url = lastMessageLink(messageText(message));
			if (url) {
				openLink(url);
				return;
			}
		}
		toast({ variant: "info", message: t("cmd.open.none") });
	};

	/** /trace: this session's trace page in the bundled stats dashboard. */
	const openSessionTrace = async (): Promise<void> => {
		const { sessionFile } = useSessionStore.getState();
		if (!sessionFile) {
			toast({ variant: "info", message: t("cmd.trace.noSession") });
			return;
		}
		const stats = await window.omp.stats.url();
		if (!stats.url) {
			toast({
				variant: stats.unavailable ? "info" : "warning",
				message: t(stats.unavailable ? "cmd.trace.notReady" : "cmd.trace.unavailable"),
			});
			return;
		}
		openLink(`${stats.url}/#/traces?s=${encodeURIComponent(sessionFile)}`);
	};

	/** /mcp enable|disable|remove|reconnect <name>; a bare invocation opens the native MCP tab. */
	const runMcpAction = async (verb: "enable" | "disable" | "reconnect" | "remove", args?: string): Promise<void> => {
		const name = args?.trim();
		if (!name) {
			ctx.openSettings("mcp");
			return;
		}
		const res = await boundRpc.mcpAction(name, verb);
		if (!res.success) throw new Error(res.error);
		await ctx.hydrateSession();
		toast({ variant: "success", message: t(`mcpAction.${verb}`, { name }) });
	};

	/**
	 * /marketplace mutations via marketplace_action. Install intentionally opens
	 * the Plugins page so its trust confirmation is the executable-code entry.
	 */
	const runMarketplaceAction = async (
		verb: "add" | "remove" | "update" | "uninstall" | "upgrade",
		args?: string,
	): Promise<void> => {
		const input = args?.trim() ?? "";
		if (!input && verb !== "update") {
			ctx.openSettings(verb === "uninstall" ? "resources:plugins" : "resources:marketplaces");
			return;
		}
		const origin = verb === "uninstall" || verb === "upgrade" ? capturePluginActivationOrigin() : null;
		if ((verb === "uninstall" || verb === "upgrade") && !origin) {
			throw new Error(t("pluginActivation.routePending"));
		}
		const payload: { action: typeof verb; marketplace?: string; plugin?: string; source?: string } = {
			action: verb,
		};
		if (verb === "add") payload.source = input;
		else if (verb === "remove" || verb === "update") {
			if (input) payload.marketplace = input;
		} else {
			// uninstall/upgrade address plugins as name@marketplace (TUI arg form).
			const at = input.lastIndexOf("@");
			if (at <= 0 || at === input.length - 1) throw new Error(t("marketplaceAction.badId", { id: input }));
			payload.plugin = input.slice(0, at);
			payload.marketplace = input.slice(at + 1);
		}
		const res = await boundRpc.marketplaceAction(payload);
		if (!res.success) throw new Error(res.error);
		const data = res.data as { ok?: boolean; error?: string; activation?: string } | undefined;
		if (data?.ok === false) throw new Error(data.error ?? t("marketplaceAction.failed"));
		if (origin) {
			await handlePluginActivation(
				data?.activation,
				{ pluginId: input, expected: verb === "uninstall" ? "disabled" : "enabled" },
				origin,
			);
			if (!isPluginActivationOriginActive(origin)) return;
		}
		await ctx.hydrateSession();
		toast({ variant: "success", message: t(`marketplaceAction.${verb}`, { name: input }) });
	};

	/** /plugins enable|disable <name@marketplace>; a bare invocation opens the installed-plugins tab. */
	const runPluginEnabled = async (enabled: boolean, args?: string): Promise<void> => {
		const id = args?.trim();
		if (!id) {
			ctx.openSettings("resources:plugins");
			return;
		}
		const origin = capturePluginActivationOrigin();
		if (!origin) throw new Error(t("pluginActivation.routePending"));
		const res = await boundRpc.setPluginEnabled(id, enabled);
		if (!res.success) throw new Error(res.error);
		const data = res.data as { activation?: string } | undefined;
		await handlePluginActivation(
			data?.activation,
			{ pluginId: id, expected: enabled ? "enabled" : "disabled" },
			origin,
		);
		if (isPluginActivationOriginActive(origin)) {
			await ctx.hydrateSession();
			toast({
				variant: "success",
				message: t(enabled ? "pluginAction.enabled" : "pluginAction.disabled", { name: id }),
			});
		}
	};

	// ═══════════════════════════════════════════════════════════════════
	// SESSION
	// ═══════════════════════════════════════════════════════════════════
	// /new and /clear replace the session server-side and would silently abort
	// an in-flight run — block while busy, same guard as the menu/deep-link
	// paths and the WorkspaceDialog actions.
	const newSessionGuarded = (): Promise<unknown> | undefined => {
		const { isStreaming, isCompacting } = useSessionStore.getState();
		if (isStreaming || isCompacting) {
			toast({ variant: "warning", message: t("sessionSwitch.busyBlocked") });
			return undefined;
		}
		return ctx.rpc.newSession();
	};
	// /clear drops context in place (clear_context RPC) — the server refuses
	// while streaming; guard client-side with the same busy toast.
	const clearContextGuarded = (): Promise<boolean> | undefined => {
		const { isStreaming, isCompacting } = useSessionStore.getState();
		if (isStreaming || isCompacting) {
			toast({ variant: "warning", message: t("sessionSwitch.busyBlocked") });
			return undefined;
		}
		return clearSessionContext(boundRpc, ctx.hydrateSession);
	};
	// /fresh rotates provider stream state (fresh RPC) — same busy boundary as
	// /clear, so it gets the same client-side guard.
	const freshGuarded = (): Promise<void> | undefined => {
		const { isStreaming, isCompacting } = useSessionStore.getState();
		if (isStreaming || isCompacting) {
			toast({ variant: "warning", message: t("sessionSwitch.busyBlocked") });
			return undefined;
		}
		return freshProviderStateFromGui();
	};
	add({
		name: "new",
		label: t("cmd.new"),
		description: t("cmd.new.desc"),
		category: "session",
		shortcut: "⌘N",
		affordance: { kind: "action", run: () => newSessionGuarded() },
	});
	add({
		name: "new-tab",
		label: t("cmd.newTab"),
		description: t("cmd.newTab.desc"),
		category: "session",
		shortcut: "⌘T",
		affordance: { kind: "action", run: () => useTabsStore.getState().openTab() },
	});
	add({
		name: "new-chat-tab",
		label: t("cmd.newChatTab"),
		description: t("cmd.newChatTab.desc"),
		category: "session",
		shortcut: "⇧⌘T",
		affordance: { kind: "action", run: () => useTabsStore.getState().openTab({ kind: "chat" }) },
	});
	add({
		name: "clear",
		label: t("cmd.clear"),
		description: t("cmd.clear.desc"),
		category: "session",
		affordance: { kind: "action", run: () => clearContextGuarded() },
	});
	add({
		name: "resume",
		label: t("cmd.resume"),
		description: t("cmd.resume.desc"),
		category: "session",
		affordance: { kind: "picker", open: ctx.openSessionPicker },
	});
	add({
		name: "search",
		label: t("cmd.search"),
		description: t("cmd.search.desc"),
		category: "session",
		shortcut: "⇧⌘F",
		aliases: ["find", "conversations"],
		affordance: { kind: "window", open: () => useUiStore.getState().openConversationSearch() },
	});
	add({
		name: "import",
		label: t("cmd.import"),
		description: t("cmd.import.desc"),
		category: "session",
		affordance: { kind: "window", open: () => ctx.openImportDialog() },
	});
	add({
		name: "local",
		label: t("parity.directory"),
		category: "session",
		affordance: { kind: "action", run: () => accessLocalDirectory("open") },
	});
	add({
		name: "session",
		label: t("cmd.session"),
		description: t("cmd.session.desc"),
		category: "session",
		affordance: {
			kind: "submenu",
			items: [
				{
					name: "session info",
					label: t("cmd.session.info"),
					category: "extensions",
					affordance: { kind: "window", open: ctx.openSessionInfo },
				},
				subAction("session delete", () => dropSessionFromGui()),
				subWindow("session pin", ctx.openSessionInfo),
				subAction("session unpin", () =>
					runSessionCommand(boundRpc.setSessionOAuthAccount(null), t("cmd.session.unpin"), data => {
						const changed = (data as { changed?: boolean } | undefined)?.changed;
						toast({
							variant: changed ? "success" : "info",
							message: changed ? t("sessionInfo.accountUnpinned") : t("sessionInfo.accountNotPinned"),
						});
					}),
				),
			],
		},
	});
	// `/seance` was removed from Core; omit from Command Palette so it never leaks as a raw user prompt.
	add({
		name: "rename",
		label: t("cmd.rename"),
		description: t("cmd.rename.desc"),
		category: "session",
		affordance: { kind: "picker", open: ctx.openRenameDialog },
	});
	// /pin: the sidebar pin, mirrored to the sidecar's resume list.
	add({
		name: "pin",
		label: t("cmd.pin"),
		description: t("cmd.pin.desc"),
		category: "session",
		affordance: {
			kind: "toggle",
			get: () => {
				const file = useSessionStore.getState().sessionFile;
				return file !== null && useSidebarPrefs.getState().pinnedSessions.includes(file);
			},
			set: pinned => pinCurrentSession(pinned),
		},
	});
	add({
		name: "handoff",
		label: t("cmd.handoff"),
		description: t("cmd.handoff.desc"),
		category: "session",
		affordance: { kind: "picker", open: ctx.openHandoffDialog },
	});
	add({
		name: "export",
		label: t("cmd.export"),
		description: t("cmd.export.desc"),
		category: "session",
		affordance: { kind: "window", open: () => useUiStore.getState().openExportSession() },
	});
	add({
		name: "share",
		label: t("cmd.share"),
		description: t("cmd.share.desc"),
		category: "session",
		affordance: { kind: "window", open: () => useUiStore.getState().openShareSession() },
	});
	add({
		name: "dump",
		label: t("cmd.dump"),
		description: t("cmd.dump.desc"),
		category: "session",
		affordance: { kind: "action", run: () => dumpTranscriptToClipboard() },
	});
	add({
		name: "branch",
		aliases: ["rewind"],
		label: t("cmd.branch"),
		description: t("cmd.branch.desc"),
		category: "session",
		affordance: { kind: "picker", open: ctx.openBranchPicker },
	});
	add({
		name: "fork",
		label: t("cmd.fork"),
		description: t("cmd.fork.desc"),
		category: "session",
		affordance: { kind: "action", run: () => ctx.forkSession() },
	});
	add({
		name: "tree",
		label: t("cmd.tree"),
		description: t("cmd.tree.desc"),
		category: "session",
		affordance: { kind: "window", open: ctx.openSessionTree },
	});
	add({
		name: "delete",
		aliases: ["drop"],
		label: t("cmd.delete"),
		description: t("cmd.drop.desc"),
		category: "session",
		affordance: { kind: "action", run: dropSessionFromGui },
	});
	add({
		name: "close",
		label: t("cmd.close"),
		description: t("cmd.close.desc"),
		category: "session",
		affordance: { kind: "action", run: () => window.close() },
	});
	add({
		name: "restart",
		label: t("cmd.restart"),
		description: t("cmd.restart.desc"),
		category: "other",
		affordance: { kind: "action", run: restartSidecar },
	});
	add({
		// `window.close()` used to hide behind this name, which left every other
		// window (and its running agents) open while reporting the app as quit.
		name: "quit",
		aliases: ["exit", "q"],
		label: t("cmd.quit"),
		description: t("cmd.quit.desc"),
		category: "session",
		affordance: { kind: "action", run: () => window.omp.app.quit() },
	});
	add({
		name: "retry",
		label: t("cmd.retry"),
		description: t("cmd.retry.desc"),
		category: "session",
		shortcut: "⌥R",
		affordance: { kind: "action", run: () => ctx.retryTurn() },
	});
	add({
		name: "resend",
		label: t("cmd.resend"),
		description: t("cmd.resend.desc"),
		category: "session",
		affordance: { kind: "action", run: () => ctx.retryLastTurn() },
	});
	// /queue focuses the composer prefilled with the yield-queue shorthand
	// ("-> ") via the same omp:fill-composer channel the starter cards and the
	// session-tree draft restore use — the composer submits the queue over RPC.
	add({
		name: "queue",
		label: t("cmd.queue"),
		description: t("cmd.queue.desc"),
		category: "session",
		affordance: { kind: "action", run: () => prefillQueueShorthand() },
	});

	// ═══════════════════════════════════════════════════════════════════
	// MODEL
	// ═══════════════════════════════════════════════════════════════════
	add({
		name: "model",
		label: t("cmd.model"),
		description: t("cmd.model.desc"),
		category: "model",
		affordance: { kind: "picker", open: ctx.openModelPicker },
	});
	add({
		name: "switch",
		label: t("cmd.switch"),
		description: t("cmd.switch.desc"),
		category: "model",
		affordance: { kind: "picker", open: ctx.openModelPicker },
	});
	add({
		name: "model cycle",
		label: t("cmd.model.cycle"),
		description: t("cmd.model.cycle.desc"),
		category: "model",
		shortcut: "⌃P",
		affordance: { kind: "action", run: () => ctx.rpc.cycleModel() },
	});
	add({
		name: "thinking cycle",
		label: t("cmd.thinking.cycle"),
		description: t("cmd.thinking.cycle.desc"),
		category: "model",
		shortcut: "⇧Tab",
		affordance: { kind: "action", run: () => ctx.rpc.cycleThinkingLevel() },
	});
	// /effort <level>: prefill hands off to the composer's slash-arg completion,
	// which lists only the levels the active model supports.
	add({
		name: "sampling",
		label: t("cmd.sampling"),
		description: t("cmd.sampling.desc"),
		category: "model",
		affordance: { kind: "window", open: ctx.openSessionInfo },
	});
	add({
		name: "effort",
		label: t("cmd.effort"),
		description: t("cmd.effort.desc"),
		category: "model",
		affordance: p("/effort ", "[level]"),
	});
	add({
		name: "fast",
		label: t("cmd.fast"),
		description: t("cmd.fast.desc"),
		category: "model",
		affordance: {
			kind: "toggle",
			get: () => ctx.fastModeEnabled,
			set: e =>
				runSessionCommand(ctx.rpc.setFastMode(e), "Fast mode", data => {
					const d = data as { enabled?: boolean; active?: boolean; ultrafast?: boolean } | undefined;
					useModelStore.setState({
						fastModeEnabled: d?.enabled ?? e,
						fastModeActive: d?.active ?? false,
						fastModeUltrafast: d?.ultrafast === true,
					});
				}),
		},
	});
	add({
		name: "slow",
		label: t("cmd.slow"),
		description: t("cmd.slow.desc"),
		category: "model",
		affordance: {
			kind: "toggle",
			get: () => useModelStore.getState().slowModeEnabled,
			set: e =>
				runSessionCommand(boundRpc.setSlowMode(e), t("cmd.slow"), data => {
					const d = data as { enabled?: boolean } | undefined;
					useModelStore.setState({ slowModeEnabled: d?.enabled ?? e });
				}),
		},
	});
	add({
		name: "prewalk",
		label: t("cmd.prewalk"),
		description: t("cmd.prewalk.desc"),
		category: "model",
		affordance: {
			kind: "toggle",
			get: () => ctx.prewalkArmed,
			set: e =>
				runSessionCommand(ctx.rpc.setPrewalk(e), t("cmd.prewalk"), data => {
					const d = data as { enabled?: boolean } | undefined;
					useSessionStore.setState({ prewalkArmed: d?.enabled ?? e });
				}),
		},
	});
	add({
		name: "advisor",
		label: t("cmd.advisor"),
		description: t("cmd.advisor.desc"),
		category: "model",
		affordance: {
			kind: "submenu",
			items: [
				subAction("advisor on", () => setAdvisor(true)),
				subAction("advisor off", () => setAdvisor(false)),
				// The TUI advisor-config overlay hosted in a terminal (rpc tui_open) —
				// chat tabs hide the terminal panel, so the surface has nowhere to show.
				...(ctx.tabKind === "chat" ? [] : [subAction("advisor configure", () => openTuiSurface("advisor_config"))]),
				// Text reports stay forwarded until a structured RPC exists (contract).
				sub("advisor status", "/advisor status"),
				sub("advisor dump", "/advisor dump"),
			],
		},
	});
	// /modelpreset: preset save/switch/delete go through the sidecar's text
	// handler (list prints into the transcript); arg rows prefill the composer.
	add({
		name: "modelpreset",
		label: t("cmd.modelpreset"),
		description: t("cmd.modelpreset.desc"),
		category: "model",
		affordance: {
			kind: "submenu",
			items: [
				sub("modelpreset list", "/modelpreset list"),
				sub("modelpreset save", "/modelpreset save ", "<name>"),
				sub("modelpreset switch", "/modelpreset switch ", "<name>"),
				sub("modelpreset delete", "/modelpreset delete ", "<name>"),
			],
		},
	});
	add({
		name: "model-roles",
		label: t("cmd.modelRoles"),
		description: t("cmd.modelRoles.desc"),
		category: "model",
		aliases: ["models", "roles"],
		affordance: { kind: "window", open: ctx.openModelRoles },
	});
	add({
		name: "model-compare",
		label: t("cmd.modelCompare"),
		description: t("cmd.modelCompare.desc"),
		category: "model",
		aliases: ["compare"],
		affordance: { kind: "window", open: ctx.openModelCompare },
	});
	add({
		name: "benchmark",
		label: t("cmd.benchmark"),
		description: t("cmd.benchmark.desc"),
		category: "model",
		aliases: ["bench", "performance"],
		affordance: { kind: "window", open: ctx.openBenchmark },
	});

	// ═══════════════════════════════════════════════════════════════════
	// CONTEXT
	// ═══════════════════════════════════════════════════════════════════
	add({
		name: "compact",
		label: t("cmd.compact"),
		description: t("cmd.compact.desc"),
		category: "context",
		affordance: {
			kind: "action",
			run: async () => {
				const res = await ctx.rpc.compact();
				if (!res.success) throw new Error(res.error);
				await ctx.hydrateSession();
				toast({ variant: "success", title: t("command.compactedTitle"), message: t("command.compactedMessage") });
			},
		},
	});
	add({
		name: "shake",
		label: t("cmd.shake"),
		description: t("cmd.shake.desc"),
		category: "context",
		affordance: {
			kind: "submenu",
			items: [
				{
					name: "shake elide",
					label: t("cmd.shake.elide"),
					category: "extensions",
					affordance: { kind: "action", run: () => shakeContextFromGui("elide") },
				},
				{
					name: "shake images",
					label: t("cmd.shake.images"),
					category: "extensions",
					affordance: { kind: "action", run: () => shakeContextFromGui("images") },
				},
				{
					name: "shake thinking",
					label: t("cmd.shake.thinking"),
					category: "extensions",
					affordance: { kind: "action", run: () => shakeContextFromGui("thinking") },
				},
			],
		},
	});
	add({
		name: "context",
		label: t("cmd.context"),
		description: t("cmd.context.desc"),
		category: "context",
		affordance: { kind: "window", open: () => useUiStore.getState().openContextReport() },
	});
	add({
		name: "auto-compact",
		label: t("cmd.autoCompact"),
		description: t("cmd.autoCompact.desc"),
		category: "context",
		affordance: {
			kind: "toggle",
			get: () => ctx.autoCompaction,
			set: e =>
				runSessionCommand(boundRpc.setSetting("compaction.enabled", e, "runtime"), "Auto-compaction", data =>
					useSettingsStore
						.getState()
						.update({ autoCompaction: (data as { value?: boolean } | undefined)?.value ?? e }),
				),
		},
	});
	add({
		name: "auto-retry",
		label: t("cmd.autoRetry"),
		description: t("cmd.autoRetry.desc"),
		category: "context",
		affordance: {
			kind: "toggle",
			get: () => ctx.autoRetry,
			set: e =>
				runSessionCommand(boundRpc.setSetting("retry.enabled", e, "runtime"), "Auto-retry", data =>
					useSettingsStore.getState().update({ autoRetry: (data as { value?: boolean } | undefined)?.value ?? e }),
				),
		},
	});
	add({
		name: "aside",
		label: t("cmd.aside"),
		description: t("cmd.aside.desc"),
		category: "context",
		aliases: ["steering-target"],
		affordance: {
			kind: "toggle",
			get: () => ctx.steeringTarget === "aside",
			set: e => {
				const next = e ? "aside" : "steer";
				return runSessionCommand(boundRpc.setSetting("steeringTarget", next, "runtime"), t("cmd.aside"), data =>
					useSettingsStore
						.getState()
						.update({ steeringTarget: (data as { value?: "steer" | "aside" } | undefined)?.value ?? next }),
				);
			},
		},
	});
	add({
		name: "fresh",
		label: t("cmd.fresh"),
		description: t("cmd.fresh.desc"),
		category: "context",
		affordance: { kind: "action", run: () => freshGuarded() },
	});
	// Session-scoped text toggles: bare invocation flips and the sidecar prints
	// the resulting state into the transcript (status also readable via
	// `/skillful status`, `/extended-context status`).
	add({
		name: "skillful",
		label: t("cmd.skillful"),
		description: t("cmd.skillful.desc"),
		category: "context",
		affordance: p("/skillful"),
	});
	add({
		name: "extended-context",
		label: t("cmd.extendedContext"),
		description: t("cmd.extendedContext.desc"),
		category: "context",
		affordance: {
			kind: "action",
			run: args => {
				const arg = (args ?? "").trim().toLowerCase();
				const targetSessionStore =
					(runtime ? sessionRuntimeStore<SessionStore>(runtime.tabId, "session") : null) ?? useSessionStore;
				const session = targetSessionStore.getState();
				if (arg === "status") {
					toast({
						variant: "info",
						message: t(
							session.extendedContextEnabled ? "cmd.extendedContext.statusOn" : "cmd.extendedContext.statusOff",
						),
					});
					return;
				}
				const next = arg === "on" ? true : arg === "off" ? false : !session.extendedContextEnabled;
				return runSessionCommand(
					boundRpc.setSetting("extendedContext", next, "runtime"),
					t("cmd.extendedContext"),
					() => {
						targetSessionStore.setState({ extendedContextEnabled: next });
						toast({
							variant: "success",
							message: t(next ? "cmd.extendedContext.statusOn" : "cmd.extendedContext.statusOff"),
						});
					},
				);
			},
		},
	});

	// ═══════════════════════════════════════════════════════════════════
	// TOOLS
	// ═══════════════════════════════════════════════════════════════════
	add({
		name: "tools",
		label: t("cmd.tools"),
		description: t("cmd.tools.desc"),
		category: "tools",
		affordance: { kind: "window", open: () => useUiStore.getState().openActiveTools() },
	});
	add({
		name: "computer",
		label: t("cmd.computer"),
		description: t("cmd.computer.desc"),
		category: "tools",
		affordance: {
			kind: "submenu",
			items: [
				// Session-scoped runtime override matching Core TUI's `/computer`.
				subAction("computer on", () => writeSetting("computer.enabled", true, t("computer.on"), "runtime")),
				subAction("computer off", () => writeSetting("computer.enabled", false, t("computer.off"), "runtime")),
				subAction("computer status", async () => {
					const value = await readSetting("computer.enabled");
					toast({
						variant: "info",
						title: t("cmd.computer"),
						message: t(value === true ? "computer.on" : "computer.off"),
					});
				}),
			],
		},
	});
	add({
		name: "browser",
		label: t("cmd.browser"),
		description: t("cmd.browser.desc"),
		category: "tools",
		affordance: {
			kind: "submenu",
			// Same set_setting mutation the SettingsWindow browser.headless toggle uses.
			items: [
				subAction("browser headless", () => writeSetting("browser.headless", true, t("browser.headlessOn"))),
				subAction("browser visible", () => writeSetting("browser.headless", false, t("browser.visibleOn"))),
			],
		},
	});
	add({
		name: "force",
		label: t("cmd.force"),
		description: t("cmd.force.desc"),
		category: "tools",
		affordance: { kind: "picker", open: () => useUiStore.getState().openForceTool() },
	});
	add({
		name: "secrets",
		label: t("cmd.secrets"),
		description: t("cmd.secrets.desc"),
		category: "providers",
		affordance: { kind: "window", open: () => useUiStore.getState().openSecrets() },
	});
	add({
		name: "todo",
		label: t("cmd.todo"),
		description: t("cmd.todo.desc"),
		category: "tools",
		affordance: {
			kind: "submenu",
			items: [
				subAction("todo edit", () => {
					// The dock card self-hides with no todos — say so instead of no-oping.
					const hasTodos = useTodoStore.getState().phases.some(phase => phase.tasks.length > 0);
					if (!hasTodos) {
						toast({ variant: "info", message: translate("todoPanel.empty") });
						return;
					}
					ctx.focusDockCard("todo");
				}),
				subAction("todo copy", () => copyTodosToClipboard()),
				subAction("todo export", () => exportTodos()),
				subAction("todo import", () => importTodosFromFile()),
			],
		},
	});
	// /cleanse: the parallel-fix diagnostic runner is a full-screen TUI flow —
	// the bundled `omp cleanse` runs it inside a revealed terminal.
	add({
		name: "cleanse",
		label: t("cmd.cleanse"),
		description: t("cmd.cleanse.desc"),
		category: "tools",
		affordance: {
			kind: "action",
			run: args => {
				const parsed = args?.trim() ? splitShellArgs(args.trim()) : [];
				return runCliInTerminal("cleanse", parsed.length > 0 ? parsed : undefined);
			},
		},
	});

	// ═══════════════════════════════════════════════════════════════════
	// PROVIDERS
	// ═══════════════════════════════════════════════════════════════════
	add({
		name: "providers",
		label: t("cmd.providers"),
		description: t("cmd.providers.desc"),
		category: "providers",
		aliases: ["setup"],
		affordance: { kind: "window", open: ctx.openProviders },
	});
	add({
		name: "add-provider",
		label: t("cmd.addProvider"),
		description: t("cmd.addProvider.desc"),
		category: "providers",
		aliases: ["provider-config", "custom-provider"],
		affordance: { kind: "window", open: ctx.openProviderConfig },
	});
	add({
		name: "usage",
		label: t("cmd.usage"),
		description: t("cmd.usage.desc"),
		category: "providers",
		affordance: { kind: "window", open: ctx.openUsage },
	});
	add({
		name: "login",
		label: t("cmd.openLogin"),
		description: t("cmd.openLogin.desc"),
		category: "providers",
		affordance: { kind: "window", open: ctx.openProviders },
	});
	add({
		name: "logout",
		label: t("cmd.openLogout"),
		description: t("cmd.openLogout.desc"),
		category: "providers",
		affordance: { kind: "window", open: ctx.openProviders },
	});

	// ═══════════════════════════════════════════════════════════════════
	// EXTENSIONS
	// ═══════════════════════════════════════════════════════════════════
	add({
		name: "skills",
		label: t("cmd.skills"),
		description: t("cmd.skills.desc"),
		category: "extensions",
		affordance: { kind: "window", open: () => ctx.openSettings("skills") },
	});
	add({
		name: "hooks",
		label: t("cmd.hooks"),
		description: t("cmd.hooks.desc"),
		category: "extensions",
		affordance: { kind: "window", open: () => ctx.openSettings("hooks") },
	});
	add({
		name: "commands",
		label: t("cmd.commands"),
		description: t("cmd.commands.desc"),
		category: "extensions",
		affordance: { kind: "window", open: () => ctx.openSettings("commands") },
	});
	add({
		name: "mcp",
		label: t("cmd.mcp"),
		description: t("cmd.mcp.desc"),
		category: "extensions",
		affordance: {
			kind: "submenu",
			items: [
				{
					name: "mcp panel",
					label: t("cmd.mcp.panel"),
					description: t("cmd.mcp.panel.desc"),
					category: "extensions",
					affordance: { kind: "window", open: () => ctx.openSettings("mcp") },
				},
				{
					name: "mcp list",
					label: t("cmd.mcp.list"),
					description: t("cmd.mcp.list.desc"),
					category: "extensions",
					affordance: { kind: "window", open: () => ctx.openSettings("mcp") },
				},
				// add/test/reauth are covered natively by the MCP tab (wizard + cards).
				subWindow("mcp add", () => ctx.openSettings("mcp")),
				subAction("mcp remove", args => runMcpAction("remove", args)),
				subWindow("mcp test", () => ctx.openSettings("mcp")),
				subAction("mcp enable", args => runMcpAction("enable", args)),
				subAction("mcp disable", args => runMcpAction("disable", args)),
				subWindow("mcp reauth", () => ctx.openSettings("mcp")),
				sub("mcp unauth", "/mcp unauth ", "<name>"),
				subAction("mcp reconnect", args => runMcpAction("reconnect", args)),
				sub("mcp reload", "/mcp reload"),
				sub("mcp resources", "/mcp resources"),
				sub("mcp prompts", "/mcp prompts"),
				sub("mcp notifications", "/mcp notifications"),
				sub("mcp help", "/mcp help"),
			],
		},
	});
	add({
		name: "marketplace",
		label: t("cmd.marketplace"),
		description: t("cmd.marketplace.desc"),
		category: "extensions",
		affordance: {
			kind: "submenu",
			items: [
				{
					name: "marketplace panel",
					label: t("cmd.marketplace.panel"),
					description: t("cmd.marketplace.panel.desc"),
					category: "extensions",
					affordance: { kind: "window", open: () => ctx.openSettings("resources:marketplaces") },
				},
				{
					name: "marketplace list",
					label: t("cmd.marketplace.list"),
					description: t("cmd.marketplace.list.desc"),
					category: "extensions",
					affordance: { kind: "window", open: () => ctx.openSettings("resources:marketplaces") },
				},
				subAction("marketplace add", args => runMarketplaceAction("add", args)),
				subAction("marketplace remove", args => runMarketplaceAction("remove", args)),
				subAction("marketplace update", args => runMarketplaceAction("update", args)),
				subWindow("marketplace discover", () => ctx.openPlugins()),
				subWindow("marketplace install", () => ctx.openPlugins()),
				subAction("marketplace uninstall", args => runMarketplaceAction("uninstall", args)),
				{
					name: "marketplace installed",
					label: t("cmd.marketplace.installed"),
					description: t("cmd.marketplace.installed.desc"),
					category: "extensions",
					affordance: { kind: "window", open: () => ctx.openSettings("resources:plugins") },
				},
				subAction("marketplace upgrade", args => runMarketplaceAction("upgrade", args)),
				sub("marketplace help", "/marketplace help"),
			],
		},
	});
	add({
		name: "plugins",
		label: t("cmd.plugins"),
		description: t("cmd.plugins.desc"),
		category: "extensions",
		affordance: {
			kind: "submenu",
			items: [
				{
					name: "plugins browse",
					label: t("cmd.plugins.browse"),
					description: t("cmd.plugins.browse.desc"),
					category: "extensions",
					affordance: { kind: "window", open: () => ctx.openPlugins() },
				},
				{
					name: "plugins panel",
					label: t("cmd.plugins.panel"),
					description: t("cmd.plugins.panel.desc"),
					category: "extensions",
					affordance: { kind: "window", open: () => ctx.openSettings("resources:plugins") },
				},
				subWindow("plugins list", () => ctx.openSettings("resources:plugins")),
				subAction("plugins enable", args => runPluginEnabled(true, args)),
				subAction("plugins disable", args => runPluginEnabled(false, args)),
			],
		},
	});
	add({
		name: "reload",
		aliases: ["refresh", "reload-plugins"],
		label: t("cmd.reload"),
		description: t("cmd.reload.desc"),
		category: "extensions",
		affordance: {
			kind: "submenu",
			items: [
				{
					name: "reload now",
					label: t("cmd.reload.now"),
					description: t("cmd.reload.now.desc"),
					category: "extensions",
					affordance: { kind: "action", run: () => reloadFromGui(ctx.hydrateSession) },
				},
				{
					name: "reload keep",
					label: t("cmd.reload.keep"),
					description: t("cmd.reload.keep.desc"),
					category: "extensions",
					affordance: { kind: "action", run: () => reloadFromGui(ctx.hydrateSession, { keep: true }) },
				},
				{
					name: "reload tree",
					label: t("cmd.reload.tree"),
					description: t("cmd.reload.tree.desc"),
					category: "extensions",
					affordance: { kind: "action", run: () => reloadFromGui(ctx.hydrateSession, { tree: true }) },
				},
			],
		},
	});
	add({
		name: "memory",
		label: t("cmd.memory"),
		description: t("cmd.memory.desc"),
		category: "extensions",
		affordance: {
			kind: "submenu",
			items: [
				{
					name: "memory panel",
					label: t("cmd.memory.panel"),
					description: t("cmd.memory.panel.desc"),
					category: "extensions",
					affordance: { kind: "window", open: () => ctx.openMemory() },
				},
				subWindow("memory view", () => ctx.openMemory("knowledge")),
				// The Inventory memory tab covers backend stats/diagnose natively.
				subWindow("memory stats", () => ctx.openSettings("resources:memory")),
				subWindow("memory diagnose", () => ctx.openSettings("resources:memory")),
				sub("memory clear", "/memory clear"),
				sub("memory enqueue", "/memory enqueue"),
			],
		},
	});
	add({
		name: "security",
		label: t("cmd.security"),
		description: t("cmd.security.desc"),
		category: "extensions",
		affordance: {
			kind: "submenu",
			items: [
				subWindow("security dashboard", () => ctx.openSettings("security")),
				subWindow("security scan", () => ctx.openSettings("security")),
				subWindow("security cancel", () => ctx.openSettings("security")),
				subWindow("security status", () => ctx.openSettings("security")),
				subWindow("security scans", () => ctx.openSettings("security")),
				sub("security plan", "/security plan"),
				sub("security show", "/security show ", "<id>"),
				sub("security import", "/security import ", "<path>"),
				sub("security export", "/security export"),
				sub("security validate", "/security validate ", "<id>"),
				sub("security compare", "/security compare"),
				subWindow("security disposition", () => ctx.openSettings("security")),
			],
		},
	});
	add({
		name: "templates",
		label: t("cmd.templates"),
		description: t("cmd.templates.desc"),
		category: "extensions",
		aliases: ["prompt-templates"],
		affordance: { kind: "window", open: () => ctx.openSettings("resources:templates") },
	});
	add({
		name: "ssh",
		label: t("cmd.ssh"),
		description: t("cmd.ssh.desc"),
		category: "extensions",
		affordance: {
			kind: "submenu",
			items: [
				// The native page owns host selection, validation, and confirmation.
				subWindow("ssh list", () => ctx.openSettings("ssh")),
				subWindow("ssh add", () => ctx.openSettings("ssh")),
				subWindow("ssh remove", () => ctx.openSettings("ssh")),
				sub("ssh help", "/ssh help"),
			],
		},
	});

	// ═══════════════════════════════════════════════════════════════════
	// MODES
	// ═══════════════════════════════════════════════════════════════════
	add({
		name: "plan",
		label: t("cmd.plan"),
		description: t("cmd.plan.desc"),
		category: "modes",
		shortcut: "⌥⇧P",
		affordance: {
			kind: "toggle",
			get: () => ctx.planModeEnabled,
			set: e =>
				runSessionCommand(ctx.rpc.setPlanMode(e), "Plan mode", data => {
					const d = data as { enabled?: boolean } | undefined;
					useSessionStore.setState({ planModeEnabled: d?.enabled ?? e });
				}),
		},
	});
	add({
		name: "vibe",
		label: t("cmd.vibe"),
		description: t("cmd.vibe.desc"),
		category: "modes",
		affordance: { kind: "window", open: () => ctx.openModes("vibe") },
	});
	add({
		name: "precise",
		label: t("input.modes.precise"),
		description: t("input.modes.preciseDesc"),
		category: "modes",
		affordance: {
			kind: "toggle",
			get: () => ctx.preciseModeEnabled === true,
			set: e => {
				if (!ctx.rpc.setPreciseMode) {
					ctx.openModes("precise");
					return;
				}
				return runSessionCommand(ctx.rpc.setPreciseMode(e), "Precise mode", data => {
					const d = data as { enabled?: boolean } | undefined;
					useSessionStore.setState({ preciseModeEnabled: d?.enabled ?? e });
				});
			},
		},
	});
	add({
		name: "goal",
		label: t("cmd.goal"),
		description: t("cmd.goal.desc"),
		category: "modes",
		affordance: { kind: "window", open: () => ctx.openModes("goal") },
	});
	add({
		name: "loop",
		label: t("cmd.loop"),
		description: t("cmd.loop.desc"),
		category: "modes",
		affordance: { kind: "window", open: () => ctx.openModes("loop") },
	});
	// The Modes window is the native form of TUI /modes; without this row the
	// sidecar-advertised command merges in as a dead "TUI-only" entry.
	add({
		name: "modes",
		label: t("cmd.modes"),
		description: t("cmd.modes.desc"),
		category: "modes",
		affordance: { kind: "window", open: () => ctx.openModes() },
	});

	// ═══════════════════════════════════════════════════════════════════
	// WORKSPACE
	// ═══════════════════════════════════════════════════════════════════
	// /dirs and /remove-dir open the workspace-directories dialog (it lists the
	// roots and confirms removals inline); /add-dir and /move go straight to
	// the native directory picker + RPC, with the same client-side busy guard
	// as /new and /clear (the server also refuses with the "busy" code).
	const workspaceMutationBusy = (): boolean => {
		const { isStreaming, isCompacting } = useSessionStore.getState();
		if (isStreaming || isCompacting) {
			toast({ variant: "warning", message: t("sessionSwitch.busyBlocked") });
			return true;
		}
		return false;
	};
	const pickAndAdd = async (): Promise<void> => {
		if (workspaceMutationBusy()) return;
		const originTabId = runtime?.tabId;
		const path = await pickWorkspaceDirectory();
		if (path) await addWorkspaceDirectory(path, originTabId);
	};
	const pickAndMove = async (): Promise<void> => {
		if (workspaceMutationBusy()) return;
		await pickAndMoveSession(runtime?.tabId);
	};
	add({
		name: "move",
		label: t("cmd.move"),
		description: t("cmd.move.desc"),
		category: "workspace",
		affordance: { kind: "picker", open: () => void pickAndMove() },
	});
	add({
		name: "add-dir",
		label: t("cmd.addDir"),
		description: t("cmd.addDir.desc"),
		category: "workspace",
		affordance: { kind: "picker", open: () => void pickAndAdd() },
	});
	add({
		name: "remove-dir",
		label: t("cmd.removeDir"),
		description: t("cmd.removeDir.desc"),
		category: "workspace",
		affordance: { kind: "window", open: () => useUiStore.getState().openWorkspaceDirs() },
	});
	add({
		name: "dirs",
		label: t("cmd.dirs"),
		description: t("cmd.dirs.desc"),
		category: "workspace",
		affordance: { kind: "window", open: () => useUiStore.getState().openWorkspaceDirs() },
	});
	add({
		name: "git",
		label: t("cmd.git"),
		description: t("cmd.git.desc"),
		category: "workspace",
		affordance: {
			kind: "submenu",
			items: [
				{
					name: "git panel",
					label: t("cmd.git.panel"),
					description: t("cmd.git.panel.desc"),
					category: "workspace",
					affordance: { kind: "window", open: () => useUiStore.getState().setPanelTab("diff") },
				},
				// The real `/git`: staging + commit composer — the bundled `omp git`
				// runs the full TUI in a revealed terminal.
				{
					name: "git tui",
					label: t("cmd.git.tui"),
					description: t("cmd.git.tui.desc"),
					category: "workspace",
					affordance: {
						kind: "action",
						run: args => {
							const parsed = args?.trim() ? splitShellArgs(args.trim()) : [];
							return runCliInTerminal("git", parsed.length > 0 ? parsed : undefined);
						},
					},
				},
			],
		},
	});
	// /wt relocates this session into a fresh worktree (optional branch arg);
	// the sidecar's text handler prints the outcome summary.
	add({
		name: "wt",
		label: t("cmd.wt"),
		description: t("cmd.wt.desc"),
		category: "workspace",
		aliases: ["worktree"],
		affordance: {
			kind: "submenu",
			items: [sub("wt default", "/wt"), sub("wt branch", "/wt ", "[<branch>]")],
		},
	});

	// ═══════════════════════════════════════════════════════════════════
	// VIEW
	// ═══════════════════════════════════════════════════════════════════
	add({
		name: "theme",
		label: t("cmd.theme"),
		description: t("cmd.theme.desc"),
		category: "view",
		affordance: { kind: "picker", open: ctx.openThemePicker },
	});
	add({
		name: "width",
		label: t("cmd.chatWidth"),
		description: t("cmd.chatWidth.desc"),
		category: "view",
		shortcut: "⌥W",
		affordance: {
			kind: "action",
			run: () => {
				const next = cycleChatWidthPreference();
				toast({
					variant: "info",
					message: t("chat.quickView.widthChanged", { width: t(`settings.gui.chatWidth.${next}`) }),
				});
			},
		},
	});
	add({
		name: "density",
		label: t("cmd.density"),
		description: t("cmd.density.desc"),
		category: "view",
		affordance: {
			kind: "action",
			run: () => {
				const compact = toggleCompactDensityPreference();
				toast({
					variant: "info",
					message: t(compact ? "chat.quickView.densityCompact" : "chat.quickView.densityComfortable"),
				});
			},
		},
	});
	add({
		name: "settings",
		aliases: ["config"],
		label: t("cmd.settings"),
		description: t("cmd.settings.desc"),
		category: "view",
		shortcut: "⌘,",
		affordance: { kind: "window", open: ctx.openSettings },
	});
	add({
		name: "tools-hub",
		label: t("toolsHub.title"),
		description: t("toolsHub.subtitle"),
		category: "view",
		affordance: { kind: "window", open: () => useUiStore.getState().openTools() },
	});
	add({
		name: "bots",
		label: t("bots.title"),
		description: t("bots.subtitle"),
		category: "view",
		affordance: { kind: "window", open: () => useUiStore.getState().openBots() },
	});
	add({
		name: "stats",
		label: t("cmd.stats"),
		description: t("cmd.stats.desc"),
		category: "view",
		affordance: { kind: "window", open: ctx.openStatsDashboard },
	});
	// /trace: this session's trace route in the bundled stats web dashboard.
	add({
		name: "trace",
		label: t("cmd.trace"),
		description: t("cmd.trace.desc"),
		category: "view",
		affordance: { kind: "action", run: () => openSessionTrace() },
	});
	add({
		name: "feedback",
		label: t("cmd.feedback"),
		description: t("cmd.feedback.desc"),
		category: "view",
		affordance: { kind: "window", open: ctx.openFeedback },
	});
	add({
		name: "jobs",
		label: t("cmd.jobs"),
		description: t("cmd.jobs.desc"),
		category: "view",
		affordance: { kind: "window", open: () => useUiStore.getState().openJobs() },
	});
	add({
		name: "changelog",
		label: t("cmd.changelog"),
		description: t("cmd.changelog.desc"),
		category: "view",
		affordance: { kind: "window", open: () => useUiStore.getState().openChangelog() },
	});
	add({
		name: "copy",
		label: t("cmd.copy"),
		description: t("cmd.copy.desc"),
		category: "view",
		affordance: { kind: "action", run: args => copyFromChat(args) },
	});
	// /open: last link from the newest assistant message into the panel browser.
	add({
		name: "open",
		label: t("cmd.open"),
		description: t("cmd.open.desc"),
		category: "view",
		affordance: { kind: "action", run: () => openLastLink() },
	});
	add({
		name: "hotkeys",
		aliases: ["keybindings"],
		label: t("cmd.hotkeys"),
		description: t("cmd.hotkeys.desc"),
		category: "view",
		affordance: { kind: "window", open: () => ctx.openHotkeys() },
	});
	add({
		name: "extensions",
		label: t("cmd.extensions"),
		description: t("cmd.extensions.desc"),
		category: "view",
		aliases: ["status"],
		affordance: { kind: "window", open: () => ctx.openSettings("skills") },
	});
	add({
		name: "agents",
		label: t("cmd.agents"),
		description: t("cmd.agents.desc"),
		category: "view",
		affordance: { kind: "window", open: () => ctx.openAgentHub() },
	});
	add({
		name: "hub",
		aliases: ["subagents"],
		label: t("cmd.hub"),
		description: t("cmd.hub.desc"),
		category: "view",
		affordance: { kind: "window", open: () => ctx.openAgentHub("hub") },
	});
	add({
		name: "schedule",
		label: t("schedule.title"),
		description: t("schedule.whenPlaceholder"),
		category: "session",
		affordance: { kind: "window", open: () => useSchedulerStore.getState().openTasks() },
	});
	add({
		name: "prs",
		label: t("cmd.prCenter"),
		description: t("cmd.prCenter.desc"),
		category: "view",
		affordance: { kind: "window", open: () => ctx.openPrCenter() },
	});
	add({
		name: "scheduled-tasks",
		label: t("cmd.scheduledTasks"),
		description: t("cmd.scheduledTasks.desc"),
		category: "view",
		affordance: { kind: "window", open: () => useSchedulerStore.getState().openTasks() },
	});
	add({
		name: "quick-launcher",
		aliases: ["quick"],
		label: t("cmd.quickLauncher"),
		description: t("cmd.quickLauncher.desc"),
		category: "view",
		affordance: { kind: "action", run: () => void window.omp?.quickLauncher?.toggle() },
	});

	// ═══════════════════════════════════════════════════════════════════
	// LIVE COLLABORATION
	// ═══════════════════════════════════════════════════════════════════
	add({
		name: "collab",
		label: t("cmd.collab"),
		description: t("cmd.collab.desc"),
		category: "other",
		affordance: { kind: "action", run: args => runCollabCommand(args) },
	});
	add({
		name: "join",
		label: t("cmd.join"),
		description: t("cmd.join.desc"),
		category: "other",
		affordance: { kind: "action", argUsage: "<collab-link>", run: link => joinCollab(link) },
	});
	add({
		name: "leave",
		label: t("cmd.leave"),
		description: t("cmd.leave.desc"),
		category: "other",
		affordance: { kind: "action", run: () => leaveCollab() },
	});

	// ═══════════════════════════════════════════════════════════════════
	// NATIVE INTERACTIVE SURFACES
	// ═══════════════════════════════════════════════════════════════════
	add({
		name: "btw",
		label: t("cmd.btw"),
		description: t("cmd.btw.desc"),
		category: "other",
		affordance: {
			kind: "action",
			argUsage: "<question>",
			run: question => {
				const trimmed = question?.trim();
				if (!trimmed) {
					useUiStore.getState().setPanelTab("btw");
					return;
				}
				useUiStore.getState().openBtw(trimmed);
			},
		},
	});
	add({
		name: "tan",
		label: t("cmd.tan"),
		description: t("cmd.tan.desc"),
		category: "other",
		affordance: { kind: "action", argUsage: "<work>", run: work => dispatchTan(work) },
	});
	add({
		name: "omfg",
		label: t("cmd.omfg"),
		description: t("cmd.omfg.desc"),
		category: "other",
		affordance: { kind: "action", argUsage: "<complaint>", run: complaint => forgeTtsrRule(complaint) },
	});
	// /ratchet: arms the eval hillclimb and kicks it off as a hidden developer
	// message; the composer prefill carries the optional "[flow and goal]" arg.
	add({
		name: "ratchet",
		label: t("cmd.ratchet"),
		description: t("cmd.ratchet.desc"),
		category: "other",
		affordance: p("/ratchet ", "[flow and goal]"),
	});
	// /record: window capture to a WebM file (the TUI records terminal frames;
	// the GUI records the window the command ran from).
	add({
		name: "record",
		label: t("cmd.record"),
		description: t("cmd.record.desc"),
		category: "other",
		affordance: {
			kind: "toggle",
			get: () => isRecording(),
			set: on => (on ? startRecording() : stopRecording()),
		},
	});
	add({
		name: "debug",
		label: t("cmd.debug"),
		description: t("cmd.debug.desc"),
		category: "other",
		affordance: { kind: "window", open: () => useUiStore.getState().openDebug() },
	});
	add({
		name: "logs",
		label: t("cmd.logs"),
		description: t("cmd.logs.desc"),
		category: "other",
		affordance: { kind: "window", open: () => useUiStore.getState().openLogs() },
	});
	add({
		name: "live",
		label: t("cmd.live"),
		description: t("cmd.live.desc"),
		category: "other",
		affordance: { kind: "window", open: () => useUiStore.getState().openLive() },
	});
	add({
		name: "pause",
		label: t("cmd.pause"),
		description: t("cmd.pause.desc"),
		category: "other",
		affordance: {
			kind: "toggle",
			get: () => useSessionStore.getState().agentsPaused,
			set: async enabled => {
				await runSessionCommand(boundRpc.setAgentsPaused(enabled), t("cmd.pause"), data => {
					const state = data as { paused: boolean; pausedAt?: number };
					useSessionStore.setState({ agentsPaused: state.paused, agentsPausedAt: state.pausedAt ?? null });
				});
			},
		},
	});
	add({
		name: "plan-review",
		label: t("cmd.planReview"),
		description: t("cmd.planReview.desc"),
		category: "other",
		affordance: {
			kind: "action",
			run: () => {
				// The dock card only renders while plan mode is on — point at the toggle otherwise.
				if (!useSessionStore.getState().planModeEnabled) {
					toast({ variant: "info", message: translate("planPanel.statusOff") });
					return;
				}
				ctx.focusDockCard("plan");
			},
		},
	});
	add({
		name: "guided-goal",
		label: t("cmd.guidedGoal"),
		description: t("cmd.guidedGoal.desc"),
		category: "other",
		affordance: {
			kind: "action",
			run: async initial => {
				const response = await boundRpc.guidedGoal(initial);
				if (!response.success) throw new Error(response.error);
			},
		},
	});

	// Merge sidecar-advertised commands not already covered. A name claimed by
	// a native item — as its name OR one of its aliases — is dropped: `/models`
	// and `/modes` must not appear as dead rows next to the working picker.
	for (const cmd of ctx.availableCommands) {
		if (claimed.has(cmd.name)) continue;
		// Keep terminal-only commands visible as disabled rows. The palette is
		// the GUI's command index; hiding a command makes its client limitation opaque.
		if (cmd.textModeExecutable === false) {
			add({
				name: cmd.name,
				label: `/${cmd.name}`,
				description: cmd.description,
				category: "other",
				affordance: { kind: "unavailable", reason: t("palette.tuiOnly") },
			});
			continue;
		}
		add({
			name: cmd.name,
			label: `/${cmd.name}`,
			description: cmd.description,
			category: "other",
			affordance: p(`/${cmd.name}${cmd.input?.hint ? " " : ""}`, cmd.input?.hint),
		});
	}

	return items;
}

/** Hand text to the composer and focus it (the omp:fill-composer channel also
 *  serves starter cards, dequeue restore, and session-tree restore). */
export function prefillComposer(text: string): void {
	window.dispatchEvent(new CustomEvent("omp:fill-composer", { detail: { text } }));
}

/** /queue prefill: focus the composer with the yield-queue shorthand ("-> "). */
function prefillQueueShorthand(): void {
	prefillComposer("-> ");
}

/**
 * The composer text a palette row needs from the user, or null when the row can
 * run as-is. The palette has no argument entry, so a parameterized command
 * returns its own slash form for the composer instead of being dispatched
 * without its argument (which only ever produced a `Usage:` reply).
 */
export function commandArgPrefill(item: CommandMenuItem): string | null {
	const affordance = item.affordance;
	if (affordance.kind === "prompt") return affordance.argUsage === undefined ? null : affordance.text;
	if (affordance.kind === "action") return affordance.argUsage === undefined ? null : `/${item.name} `;
	return null;
}

/** /shake elide|images|thinking: confirm, then drop context via shake_context RPC;
 *  the toast carries the agent's removed summary. */
async function shakeContextFromGui(mode: "elide" | "images" | "thinking"): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const confirmKey =
		mode === "images" ? "shake.confirmImages" : mode === "thinking" ? "shake.confirmThinking" : "shake.confirmElide";
	if (!window.confirm(translate(confirmKey))) return;
	const response = await rpc.shakeContext(mode);
	if (!response.success) {
		toast({ variant: "error", title: translate("cmd.shake"), message: response.error });
		return;
	}
	const removed = (response.data as { removed?: string } | undefined)?.removed;
	toast({ variant: "success", title: translate("cmd.shake"), message: removed ?? translate("shake.success") });
}

/** /fresh: rotate provider stream state via the fresh RPC; the server's busy
 *  refusal (mid-stream) rides a warning toast instead of failing hard. */
async function freshProviderStateFromGui(): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const response = await rpc.fresh();
	if (!response.success) {
		toast({ variant: "warning", message: response.error });
		return;
	}
	toast({ variant: "success", message: translate("fresh.success") });
}

/** /reload [keep] [tree]: reload extensions, skills, prompts, themes, and
 *  context via the reload RPC (falling back to reload_plugins on pre-19.7.0
 *  sidecars), toast the post-reload summary, and rehydrate inventory. */
export async function reloadFromGui(
	hydrate: () => Promise<void>,
	options?: { keep?: boolean; tree?: boolean },
): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	let response = typeof rpc.reload === "function" ? await rpc.reload(options) : await rpc.reloadPlugins();
	if (
		!response.success &&
		typeof rpc.reload === "function" &&
		typeof rpc.reloadPlugins === "function" &&
		/unknown command/i.test(response.error ?? "")
	) {
		response = await rpc.reloadPlugins();
	}
	if (!response.success) {
		toast({ variant: "error", title: translate("cmd.reload"), message: response.error });
		return;
	}
	const data = (response.data as Partial<RpcReloadResult> | undefined) ?? {};
	const parts: string[] = [
		translate("reloadPlugins.success", {
			plugins: data.plugins ?? 0,
			skills: data.skills ?? 0,
			commands: data.commands ?? 0,
		}),
	];
	if (options?.keep) {
		parts.push(translate(data.headChangeHeld ? "reload.headPending" : "reload.headKept"));
	} else if (data.headChangeHeld) {
		parts.push(translate("reload.headPending"));
	}
	if (data.subagents && (data.subagents.reloaded > 0 || data.subagents.failed.length > 0)) {
		parts.push(
			translate("reload.subagents", {
				reloaded: data.subagents.reloaded,
				skipped: data.subagents.failed.length,
			}),
		);
	}
	toast({
		variant: data.subagents && data.subagents.failed.length > 0 ? "warning" : "success",
		title: translate("cmd.reload"),
		message: parts.join(" "),
	});
	await hydrate();
}

async function runCollabCommand(args?: string): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const input = args?.trim() ?? "";
	if (!input) {
		useUiStore.getState().openCollab();
		return;
	}
	const [verb, ...rest] = input.split(/\s+/);
	if (verb === "stop") {
		await leaveCollab();
		return;
	}
	if (verb === "status") {
		useUiStore.getState().openCollab();
		return;
	}
	const knownVerb = verb === "start" || verb === "view";
	const relayUrl = knownVerb ? rest.join(" ").trim() : input;
	const response = await rpc.collabStart(relayUrl || undefined, verb === "view");
	if (!response.success) throw new Error(response.error);
	useUiStore.getState().openCollab();
}

async function joinCollab(link?: string): Promise<void> {
	const trimmed = link?.trim();
	if (!trimmed) {
		toast({ variant: "info", message: translate("collab.joinUsage") });
		return;
	}
	useUiStore.getState().openCollab(trimmed);
}

async function leaveCollab(): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const response = await rpc.collabLeave();
	if (!response.success) throw new Error(response.error);
	if (runtime) await hydrateTabSession(runtime.tabId);
	else await hydrateSession();
	toast({ variant: "success", message: translate("collab.left") });
}

async function copyFromChat(args?: string): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const kind = args?.trim().toLowerCase();
	if (kind === "local") {
		await accessLocalDirectory("copy", rpc);
		toast({ variant: "success", message: translate("copySelector.copied") });
		return;
	}
	if (!kind) {
		useUiStore.getState().openCopySelector();
		return;
	}
	if (kind !== "code" && kind !== "cmd" && kind !== "command") {
		toast({ variant: "info", message: translate("copySelector.usage") });
		return;
	}
	const response = await rpc.getCopyTargets();
	if (!response.success) throw new Error(response.error);
	const targets = (response.data as { targets?: CopyTarget[] } | undefined)?.targets ?? [];
	let target: CopyTarget | undefined;
	if (kind === "code") {
		for (const root of targets) {
			const blocks = root.children?.filter(child => child.id.includes(":code:"));
			if (blocks?.length) {
				target = blocks[blocks.length - 1];
				break;
			}
		}
	} else {
		target = targets.find(candidate => candidate.id.startsWith("cmd:"));
	}
	if (target?.content === undefined) {
		toast({
			variant: "info",
			message: translate(kind === "code" ? "copySelector.noCode" : "copySelector.noCommand"),
		});
		return;
	}
	if (!(await copyText(target.content))) throw new Error(translate("copySelector.failed"));
	toast({ variant: "success", message: target.copyMessage ?? translate("copySelector.copied") });
}

async function dispatchTan(work?: string): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const trimmed = work?.trim();
	if (!trimmed) {
		toast({ variant: "info", message: translate("tan.usage") });
		return;
	}
	const response = await rpc.tan(trimmed);
	if (!response.success) throw new Error(response.error);
	const data = response.data as { jobId?: string } | undefined;
	toast({ variant: "success", message: translate("tan.dispatched", { id: data?.jobId ?? "" }) });
	if (runtime) await hydrateTabSession(runtime.tabId);
	else await hydrateSession();
}

async function forgeTtsrRule(complaint?: string): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const trimmed = complaint?.trim();
	if (!trimmed) {
		toast({ variant: "info", message: translate("omfg.usage") });
		return;
	}
	const response = await rpc.omfg(trimmed);
	if (!response.success) throw new Error(response.error);
	const data = response.data as { state?: "saved" | "rejected" | "aborted"; savedPath?: string } | undefined;
	if (data?.state === "saved") {
		toast({ variant: "success", message: translate("omfg.saved", { path: data.savedPath ?? "" }) });
	} else {
		toast({ variant: "info", message: translate(data?.state === "rejected" ? "omfg.rejected" : "omfg.aborted") });
	}
}

export async function retryFailedTurn(): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const response = await rpc.retry();
	if (!response.success) throw new Error(response.error);
	const data = response.data as { retried?: boolean } | undefined;
	if (!data?.retried) {
		toast({
			variant: "warning",
			title: translate("palette.retryNothing"),
			message: translate("palette.retryNothingDesc"),
		});
	}
}

export async function dropSessionFromGui(): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	if (useUiStore.getState().confirmSessionDelete && !window.confirm(translate("drop.confirm"))) return;
	const response = await rpc.dropSession();
	if (!response.success) throw new Error(response.error);
	const data = response.data as { cancelled?: boolean } | undefined;
	if (data?.cancelled) {
		toast({ variant: "info", message: translate("drop.cancelled") });
		return;
	}
	if (runtime) await hydrateTabSession(runtime.tabId);
	else await hydrateSession();
	toast({ variant: "success", message: translate("drop.success") });
}

export async function forkSessionFromGui(): Promise<void> {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const response = await rpc.fork();
	if (!response.success) throw new Error(response.error);
	const data = response.data as { cancelled?: boolean } | undefined;
	if (data?.cancelled) {
		toast({ variant: "info", message: translate("fork.cancelled") });
		return;
	}
	if (runtime) await hydrateTabSession(runtime.tabId);
	else await hydrateSession();
	toast({ variant: "success", message: translate("fork.success") });
}

/**
 * Build the same canonical affordance list used by CommandPalette from the
 * live stores. Non-component submit paths use this to execute GUI-native
 * builtins instead of forwarding TUI-only command text to the model.
 */
export function buildCurrentCommandMenu(availableCommands: AvailableCommand[]): CommandMenuItem[] {
	const runtime = focusedSessionRuntime();
	const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
	const session = useSessionStore.getState();
	const model = useModelStore.getState();
	const settings = useSettingsStore.getState();
	const ui = useUiStore.getState();
	return buildCommandMenu({
		t: translate,
		tabKind: activeTabKind(),
		isStreaming: session.isStreaming,
		fastModeEnabled: model.fastModeEnabled,
		autoCompaction: settings.autoCompaction,
		autoRetry: settings.autoRetry,
		steeringMode: settings.steeringMode,
		followUpMode: settings.followUpMode,
		interruptMode: settings.interruptMode,
		steeringTarget: settings.steeringTarget,
		planModeEnabled: session.planModeEnabled,
		preciseModeEnabled: session.preciseModeEnabled,
		prewalkArmed: session.prewalkArmed,
		availableCommands,
		openModelPicker: ui.openModelPicker,
		openSettings: ui.openSettings,
		openUsage: ui.openUsage,
		openProviders: ui.openProviders,
		openCommandPalette: ui.openCommandPalette,
		openModelRoles: ui.openModelRoles,
		openStatsDashboard: ui.openStatsDashboard,
		openFeedback: ui.openFeedback,
		openRenameDialog: ui.openRenameDialog,
		openSessionPicker: ui.openSessionPicker,
		openBranchPicker: ui.openBranchPicker,
		openSessionTree: ui.openSessionTree,
		openSessionInfo: ui.openSessionInfo,
		openModelCompare: ui.openModelCompare,
		openBenchmark: ui.openBenchmark,
		openHandoffDialog,
		openExtensions: ui.openExtensions,
		openInventory: ui.openInventory,
		openThemePicker: ui.openThemePicker,
		openModes: ui.openModes,
		openAgentHub: ui.openAgentHub,
		openMemory: ui.openMemory,
		openPrCenter: ui.openPrCenter,
		openPlugins: ui.openPlugins,
		openHotkeys: ui.openHotkeys,
		openImportDialog: ui.openImportDialog,
		openProviderConfig: ui.openProviderConfig,
		focusDockCard: ui.focusDockCard,
		retryTurn: retryFailedTurn,
		retryLastTurn: () =>
			retryLastTurnShared(() =>
				toast({
					variant: "warning",
					title: translate("palette.retryNothing"),
					message: translate("palette.retryNothingDesc"),
				}),
			),
		forkSession: forkSessionFromGui,
		hydrateSession: () => (runtime ? hydrateTabSession(runtime.tabId) : hydrateSession()),
		rpc: {
			setFastMode: enabled => rpc.setFastMode(enabled),
			setAutoCompaction: enabled => rpc.setAutoCompaction(enabled),
			setAutoRetry: enabled => rpc.setAutoRetry(enabled),
			setSteeringMode: mode => rpc.setSteeringMode(mode),
			setFollowUpMode: mode => rpc.setFollowUpMode(mode),
			setInterruptMode: mode => rpc.setInterruptMode(mode),
			compact: instructions => rpc.compact(instructions),
			newSession: async () => {
				return newSessionNow();
			},
			handoff: () => rpc.handoff(),
			prompt: message => rpc.prompt(message),
			setPlanMode: enabled => rpc.setPlanMode(enabled),
			setPreciseMode: enabled => rpc.setPreciseMode(enabled),
			setPrewalk: enabled => rpc.setPrewalk(enabled),
			exportHtml: path => rpc.exportHtml(path),
			setSessionName: name => rpc.setSessionName(name),
			cycleModel: () => rpc.cycleModel(),
			cycleThinkingLevel: () => rpc.cycleThinkingLevel(),
		},
	});
}

export function groupByCategory(items: CommandMenuItem[]): Map<CommandCategory, CommandMenuItem[]> {
	const groups = new Map<CommandCategory, CommandMenuItem[]>();
	for (const item of items) {
		const list = groups.get(item.category) ?? [];
		list.push(item);
		groups.set(item.category, list);
	}
	return groups;
}
