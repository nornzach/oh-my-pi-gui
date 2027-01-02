/**
 * A subagent's page (plan/24 §5.4): the conversation's own column and
 * components over the agent's transcript, with a targeted agent bar where
 * the composer sits.
 *
 * The transcript renders under the page runtime, so its tool cards read a
 * private tools store. The live tail, agent bar and status line render under
 * the session's runtime: their actions (stop, revive) go to the session's
 * sidecar, which the page runtime refuses.
 */

import { Bot, Check, CornerDownRight, MoreHorizontal, RefreshCw, ShieldAlert, Square, X } from "lucide-react";
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	type AgentMessage,
	type RpcAgentDefinitionsResult,
	type SubagentSnapshot,
	THINKING_LEVEL_VALUES,
} from "../../../shared/rpc-types";
import { copyText, cx, formatCost, formatTokens, sanitizeToolText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { isNarrationThinkingBlock } from "../../lib/messages";
import { useNowTick } from "../../lib/now-tick";
import { useTabRpc } from "../../lib/tab-rpc";
import { markFailuresSeen, useAgentPagesStore } from "../../stores/agent-pages";
import { usePendingBlockingTabIds } from "../../stores/extension-ui";
import type { MessagesStore } from "../../stores/messages";
import { useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { SessionRuntimeProvider } from "../../stores/session-runtime-context";
import { useSubagentsStore } from "../../stores/subagents";
import { ensureTabRuntime } from "../../stores/tab-runtime";
import { useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { ChatStream } from "../chat/ChatStream";
import { ReadOnlyTranscriptContext } from "../chat/transcript-mode";
import { Spinner } from "../common";
import { ContextMenu, type ContextMenuItem } from "../common/ContextMenu";
import { formatElapsed, subagentElapsedMs, subagentPrimaryLabel } from "../panels/subagent-graph";
import { agentNowLine, type SubagentActivity, subagentActivity } from "./agent-activity";
import { agentPageRuntime, useAgentTranscript } from "./agent-page-runtime";

const UNFOCUSED_PANE_POLL_MS = 3000;

export const ACTIVITY_TONE: Record<SubagentActivity, string> = {
	working: "var(--omp-accent)",
	waiting: "var(--omp-dim)",
	failed: "var(--omp-error)",
	done: "var(--omp-success)",
	stopped: "var(--omp-dim)",
};

/** The 6 px signal dot; waiting is a ring, so state never rests on colour alone. */
export function AgentSignal({ activity, className }: { activity: SubagentActivity; className?: string }) {
	if (activity === "done" || activity === "stopped") {
		return <span aria-hidden className={cx("inline-block h-1.5 w-1.5 shrink-0", className)} />;
	}
	return (
		<span
			aria-hidden
			className={cx("inline-block h-1.5 w-1.5 shrink-0 rounded-full", className)}
			style={
				activity === "waiting"
					? { boxShadow: `inset 0 0 0 1.25px ${ACTIVITY_TONE.waiting}` }
					: { background: ACTIVITY_TONE[activity] }
			}
		/>
	);
}

export function useActivityLabel(): (agent: SubagentSnapshot) => string {
	const t = useT();
	return useCallback(
		(agent: SubagentSnapshot) => {
			const activity = subagentActivity(agent);
			if (activity === "stopped" && (agent.status === "cancelled" || agent.status === "aborted")) {
				return t("agents.activity.cancelled");
			}
			return t(`agents.activity.${activity}`);
		},
		[t],
	);
}

/** Who an agent takes instructions from: its parent agent, or the conversation. */
export function useParentAgent(agent: SubagentSnapshot | undefined): SubagentSnapshot | undefined {
	return useSubagentsStore(state =>
		agent?.parentSubagentId ? state.subagents.get(agent.parentSubagentId) : undefined,
	);
}

function transcriptText(messages: readonly AgentMessage[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role !== "user" && message.role !== "assistant" && message.role !== "custom") continue;
		if (message.role === "custom" && message.display === false) continue;
		const content = message.content;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.map(block =>
								block.type === "text"
									? block.text
									: isNarrationThinkingBlock(block)
										? block.thinking
										: block.type === "toolCall"
											? `[${block.name}]`
											: "",
							)
							.filter(Boolean)
							.join("\n")
					: "";
		if (text.trim()) {
			const heading = message.role === "custom" ? (message.customType ?? message.role) : message.role;
			parts.push(`## ${heading}\n\n${text.trim()}`);
		}
	}
	return parts.join("\n\n");
}

export function AgentPage({ tabId, agentId, beside = false }: { tabId: string; agentId: string; beside?: boolean }) {
	const t = useT();
	const parent = ensureTabRuntime(tabId);
	const runtime = agentPageRuntime(parent, agentId);
	const live = useSubagentsStore(state => state.subagents.get(agentId));
	// An agent that leaves the roster keeps its page as it was (plan/24 §5.6),
	// scoped to this (tabId, agentId) so switching to another gone agent never shows stale data.
	const pageKey = `${tabId}\u0000${agentId}`;
	const lastSeen = useRef<{ key: string; snapshot: SubagentSnapshot | undefined }>({ key: pageKey, snapshot: live });
	if (lastSeen.current.key !== pageKey) lastSeen.current = { key: pageKey, snapshot: live };
	else if (live) lastSeen.current.snapshot = live;
	const agent = live ?? lastSeen.current.snapshot;
	const gone = live === undefined;
	const parentAgent = useParentAgent(agent);
	const parentLabel = parentAgent ? subagentPrimaryLabel(parentAgent) : null;
	const transcript = useAgentTranscript(runtime, gone ? undefined : agent);
	const readOnly = useMemo(
		() => ({
			authorLabel: parentLabel ? t("agents.page.from", { parent: parentLabel }) : t("agents.page.fromConversation"),
		}),
		[parentLabel, t],
	);

	// Opening a failed agent's page is seeing the failure.
	const failed = agent?.status === "failed";
	useEffect(() => {
		if (failed) markFailuresSeen([agentId]);
	}, [agentId, failed]);

	// `useSubagentStreamPoll` polls only the focused tab; keep a lightweight
	// fallback poll for unfocused split panes so parked/idle transitions still
	// update without double-polling the focused tab.
	const isUnfocusedPane = useTabsStore(state => state.activeTabId !== null && state.activeTabId !== tabId);
	const botsOpen = useUiStore(state => state.botsOpen);
	const pendingBlockingTabs = usePendingBlockingTabIds();
	const parentAwaitingApproval = !beside && pendingBlockingTabs.has(tabId);
	const refreshSubagents = useSubagentsStore(state => state.refresh);
	const activity = agent ? subagentActivity(agent) : null;
	const needsUnfocusedPoll =
		isUnfocusedPane && !botsOpen && !gone && (activity === "working" || activity === "waiting");
	useEffect(() => {
		if (!needsUnfocusedPoll) return;
		const timer = setInterval(() => {
			if (typeof document !== "undefined" && document.hidden) return;
			void refreshSubagents();
		}, UNFOCUSED_PANE_POLL_MS);
		return () => clearInterval(timer);
	}, [needsUnfocusedPoll, refreshSubagents]);

	const parentAwaitingBanner = parentAwaitingApproval ? (
		<div
			role="status"
			data-parent-awaiting-approval=""
			className="sticky top-0 z-20 flex shrink-0 items-center justify-between gap-2 border-b border-(--omp-warning)/40 bg-(--omp-warning-dim) px-3 py-1.5 text-omp-xs text-(--omp-text)"
		>
			<span className="flex min-w-0 items-center gap-1.5">
				<ShieldAlert aria-hidden className="shrink-0 text-(--omp-warning)" size={14} />
				<span className="truncate font-medium">{t("agent.parentAwaitingApproval")}</span>
			</span>
			<button
				type="button"
				data-return-to-parent=""
				onClick={() => useAgentPagesStore.getState().show(tabId, null)}
				className="omp-pressable shrink-0 rounded-md border border-(--omp-warning)/50 bg-(--omp-bg-elevated) px-2 py-0.5 text-omp-xs font-medium text-(--omp-text) hover:bg-(--omp-selected-bg)"
			>
				{t("agent.returnToParent")}
			</button>
		</div>
	) : null;

	if (!agent || !activity) {
		return (
			<div className="relative flex min-h-0 flex-1 flex-col">
				{parentAwaitingBanner}
				<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-omp-md text-[var(--omp-muted)]">
					{t("agents.page.gone")}
					<button
						className="omp-pressable rounded-full border border-[var(--omp-border)] px-3 py-1 text-omp-sm text-[var(--omp-text)] hover:bg-[var(--omp-selected-bg)]"
						onClick={() => useAgentPagesStore.getState().close(tabId, agentId)}
						type="button"
					>
						{t("agents.page.closePage")}
					</button>
				</div>
			</div>
		);
	}

	return (
		<div className="omp-agent-page relative flex min-h-0 flex-1 flex-col" data-activity={activity}>
			{parentAwaitingBanner}
			{beside && <AgentPaneHeader agent={agent} tabId={tabId} />}
			<SessionRuntimeProvider runtime={runtime}>
				<ReadOnlyTranscriptContext.Provider value={readOnly}>
					<ChatStream />
				</ReadOnlyTranscriptContext.Provider>
			</SessionRuntimeProvider>
			<div className="omp-composer-region relative shrink-0 bg-transparent pb-1 pt-2">
				<div className="omp-composer-shell relative w-full">
					{transcript.error && (
						<div
							className="mb-2 flex items-center gap-2 rounded-xl border border-[var(--omp-border-muted)] px-3 py-2 text-omp-sm text-[var(--omp-muted)]"
							role="alert"
						>
							<span className="min-w-0 flex-1 truncate" title={transcript.error}>
								{t("agents.page.loadFailed")}
							</span>
							<button
								className="omp-pressable shrink-0 font-medium text-[var(--omp-link)] hover:underline"
								onClick={transcript.retry}
								type="button"
							>
								{t("common.retry")}
							</button>
						</div>
					)}
					{gone && (
						<div className="mb-2 px-1 text-omp-sm text-[var(--omp-dim)]" role="status">
							{t("agents.page.gone")}
						</div>
					)}
					{!gone && activity === "working" && <AgentLiveTail agent={agent} />}
					<AgentBar
						key={`${tabId}:${agent.id}`}
						agent={agent}
						beside={beside}
						disabled={gone}
						messages={() =>
							(runtime.stores.get("messages")?.getState() as MessagesStore | undefined)?.messages ?? []
						}
						onRefreshTranscript={transcript.refresh}
						parentLabel={parentLabel}
						tabId={tabId}
					/>
					<AgentStatusLine agent={agent} />
				</div>
			</div>
		</div>
	);
}

/**
 * The page's only "now": the transcript file holds committed messages, so the
 * running tool and the intent come from the progress frame.
 */
function AgentLiveTail({ agent }: { agent: SubagentSnapshot }) {
	const t = useT();
	const now = useNowTick(true);
	const line = agentNowLine(agent);
	const progress = agent.progress;
	const intent = progress?.lastIntent?.trim();
	if (!line && !intent) return null;
	const toolElapsed =
		line?.kind === "tool" && progress?.currentToolStartMs ? formatElapsed(now - progress.currentToolStartMs) : null;
	return (
		<div aria-live="off" className="omp-agent-live-tail mb-2 flex min-w-0 flex-col gap-0.5 px-3">
			{line?.kind === "retry" ? (
				<div className="truncate text-omp-sm text-[var(--omp-warning)]">
					{t("agents.now.retrying", {
						attempt: line.attempt,
						max: line.maxAttempts,
						error: sanitizeToolText(line.error),
					})}
				</div>
			) : line?.kind === "tool" ? (
				<div className="flex min-w-0 items-center gap-2 text-omp-sm">
					<Spinner size="sm" />
					<span className="shrink-0 font-mono text-[var(--omp-text-secondary)]">{line.tool}</span>
					<span className="min-w-0 flex-1 truncate font-mono text-[var(--omp-dim)]">
						{sanitizeToolText(line.args)}
					</span>
					{toolElapsed && (
						<span className="shrink-0 text-omp-xs tabular-nums text-[var(--omp-dim)]">{toolElapsed}</span>
					)}
				</div>
			) : null}
			{intent && line?.kind !== "intent" ? (
				<div className="omp-shimmer-text truncate text-omp-sm">{sanitizeToolText(intent)}</div>
			) : line?.kind === "intent" ? (
				<div className="flex min-w-0 items-center gap-2 text-omp-sm">
					<Spinner size="sm" />
					<span className="omp-shimmer-text min-w-0 truncate">{sanitizeToolText(line.text)}</span>
				</div>
			) : null}
		</div>
	);
}

const SUBAGENT_QUICK_COMMANDS = [
	{ cmd: "/tools", labelKey: "agents.quick.tools" },
	{ cmd: "/context", labelKey: "agents.quick.context" },
	{ cmd: "/stats", labelKey: "agents.quick.stats" },
	{ cmd: "/fast", labelKey: "agents.quick.fast" },
] as const;

function reasonKey(reason: string | undefined): string {
	switch (reason) {
		case "advisor_readonly":
			return "agentHub.hub.reason.advisorReadonly";
		case "main_agent":
			return "agentHub.hub.reason.mainAgent";
		case "not_found":
			return "agentHub.hub.reason.notFound";
		case "not_parked":
			return "agentHub.hub.reason.notParked";
		default:
			return "agentHub.hub.reason.abortFailed";
	}
}

function AgentBar({
	agent,
	beside,
	disabled,
	messages,
	onRefreshTranscript,
	parentLabel,
	tabId,
}: {
	agent: SubagentSnapshot;
	beside: boolean;
	disabled: boolean;
	messages: () => AgentMessage[];
	onRefreshTranscript: () => void;
	parentLabel: string | null;
	tabId: string;
}) {
	const t = useT();
	const rpc = useTabRpc();
	const ready = useSessionStore(state => state.status === "ready");
	const readOnly = useSessionStore(state => state.collab?.readOnly === true);
	const guest = useSessionStore(state => state.collab?.role === "guest");
	const refresh = useSubagentsStore(state => state.refresh);
	const pages = useAgentPagesStore(state => state.pages[tabId]);
	const splitWindow = useTabsStore(state => state.split !== null);
	const [confirming, setConfirming] = useState(false);
	const [message, setMessage] = useState("");
	const [working, setWorking] = useState(false);
	const workingRef = useRef(false);
	const modelLoadSeq = useRef(0);
	const [selection, setSelection] = useState<{ model: string; effort?: string }>();
	const [selectedKind, setSelectedKind] = useState<string>("");
	const [modelKinds, setModelKinds] = useState<RpcAgentDefinitionsResult["agents"]>([]);
	const availableModels = useModelStore(state => state.availableModels);
	const [changingModel, setChangingModel] = useState(false);
	const moreButtonRef = useRef<HTMLButtonElement>(null);
	const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
	const activity = subagentActivity(agent);
	const ended = activity === "done" || activity === "failed" || activity === "stopped";
	const live = activity === "working" || activity === "waiting";
	const isLiveStatus = agent.status === "running" || agent.status === "pending";
	const advisor = agent.kind === "advisor";
	const showQuickCommands = isLiveStatus && !advisor && !disabled && !readOnly;
	// The Hub's conditions (plan/24 §5.4).
	const abortable = (live || agent.status === "stale") && !advisor && !disabled;
	const revivable = agent.status === "parked" && !advisor && !disabled;
	const pinned = pages?.some(page => page.agentId === agent.id && page.pinned) ?? false;
	const progress = agent.progress;
	const model = selection?.model ?? progress?.resolvedModel;
	const canChangeSelection = live && ready && !advisor && !disabled && !readOnly && !guest && !agent.parentSubagentId;

	const sendQuickCommand = async (cmd: string) => {
		if (!showQuickCommands || workingRef.current || !ready) return;
		workingRef.current = true;
		setWorking(true);
		try {
			const response = await rpc.command({
				type: "steer_subagent",
				subagentId: agent.id,
				message: cmd,
			});
			if (!response.success) throw new Error(response.error);
			onRefreshTranscript();
			toast({ variant: "info", message: t("agents.quick.sent", { command: cmd }) });
		} catch (cause) {
			toast({ variant: "error", message: String(cause) });
		} finally {
			workingRef.current = false;
			setWorking(false);
		}
	};

	const changeSelection = async (field: "model" | "effort", value: string) => {
		if (!canChangeSelection || !value || workingRef.current) return;
		workingRef.current = true;
		setWorking(true);
		try {
			const response = await rpc.command({ type: "set_subagent_selection", subagentId: agent.id, field, value });
			if (!response.success) throw new Error(response.error);
			if (field === "model") setSelectedKind(value);
			setSelection(response.data as { model: string; effort?: string });
			await refresh({ force: true });
		} catch (cause) {
			toast({ variant: "error", message: String(cause) });
		} finally {
			workingRef.current = false;
			setWorking(false);
		}
	};

	useEffect(() => {
		if (!abortable) setConfirming(false);
	}, [abortable]);

	const run = async (action: "abort" | "revive") => {
		if (workingRef.current || !ready) return;
		workingRef.current = true;
		setWorking(true);
		const failedKey = action === "abort" ? "agentHub.hub.abortAgentFailed" : "agentHub.hub.reviveFailed";
		try {
			const response = action === "abort" ? await rpc.abortSubagent(agent.id) : await rpc.reviveSubagent(agent.id);
			if (!response.success) {
				toast({ variant: "error", title: t(failedKey), message: response.error });
				return;
			}
			const data = response.data as { ok?: boolean; reason?: string } | undefined;
			if (!data?.ok) {
				toast({ variant: "error", title: t(failedKey), message: t(reasonKey(data?.reason)) });
				return;
			}
			await refresh({ force: true });
		} catch (cause) {
			toast({ variant: "error", title: t(failedKey), message: String(cause) });
		} finally {
			workingRef.current = false;
			setWorking(false);
			setConfirming(false);
		}
	};

	const menuItems: ContextMenuItem[] = [
		beside
			? {
					id: "tab",
					label: t("agents.page.openInTab"),
					onSelect: () => {
						setMenu(null);
						useAgentPagesStore.getState().open(tabId, agent.id);
					},
				}
			: {
					id: "beside",
					label: t("agents.page.openBeside"),
					disabled: splitWindow,
					disabledReason: t("agents.page.besideSplit"),
					onSelect: () => {
						setMenu(null);
						useAgentPagesStore.getState().open(tabId, agent.id, { beside: true });
					},
				},
		{
			id: "keep",
			label: t("agents.page.keepOpen"),
			disabled: pinned,
			onSelect: () => {
				setMenu(null);
				useAgentPagesStore.getState().pin(tabId, agent.id);
			},
		},
		{
			id: "copy",
			label: t("agents.page.copyTranscript"),
			onSelect: () => {
				setMenu(null);
				void copyText(transcriptText(messages()));
			},
		},
		{
			id: "roster",
			label: t("agents.page.showInAgents"),
			onSelect: () => {
				setMenu(null);
				useUiStore.getState().setPanelTab("agents");
			},
		},
	];
	const openMenu = (event: MouseEvent<HTMLButtonElement>) => {
		if (menu) {
			setMenu(null);
			return;
		}
		const bounds = event.currentTarget.getBoundingClientRect();
		setMenu({ x: bounds.left, y: bounds.top - 4 });
	};

	const instruction = ended
		? parentLabel
			? t("agents.page.reportedTo", { parent: parentLabel })
			: t("agents.page.reportedToConversation")
		: parentLabel
			? t("agents.page.takesInstructions", { parent: parentLabel })
			: t("agents.page.takesInstructionsConversation");

	return (
		<div aria-label={instruction} className="omp-composer-box omp-agent-bar overflow-hidden" role="group">
			<div className="flex min-w-0 items-center gap-1.5 px-4 pb-1 pt-3 text-omp-md text-[var(--omp-dim)]">
				<CornerDownRight aria-hidden className="shrink-0" size={14} />
				{(live || revivable) && !advisor && !disabled && !readOnly ? (
					<form
						className="flex min-w-0 flex-1 gap-2"
						onSubmit={async event => {
							event.preventDefault();
							if (!message.trim() || workingRef.current || !ready) return;
							workingRef.current = true;
							setWorking(true);
							try {
								const response = await rpc.command({
									type: "steer_subagent",
									subagentId: agent.id,
									message: message.trim(),
								});
								if (!response.success) throw new Error(response.error);
								setMessage("");
								onRefreshTranscript();
							} catch (cause) {
								toast({ variant: "error", message: String(cause) });
							} finally {
								workingRef.current = false;
								setWorking(false);
							}
						}}
					>
						<input
							className="min-w-0 flex-1 bg-transparent text-(--omp-text)"
							disabled={working || !ready}
							value={message}
							onChange={event => setMessage(event.target.value)}
							onKeyDown={event => {
								if (isImeKeyEvent(event) && event.key === "Enter") event.preventDefault();
							}}
							aria-label={t("parity.steer", { agent: agent.agent })}
							placeholder={t("parity.steer", { agent: agent.agent })}
						/>
						<button
							disabled={working || !ready || !message.trim()}
							type="submit"
							aria-label={t("input.send", { sendKey: "Enter" })}
						>
							↵
						</button>
					</form>
				) : (
					<span className="min-w-0 truncate">{instruction}</span>
				)}
			</div>
			{showQuickCommands && (
				<div className="flex flex-wrap items-center gap-1 px-4 pb-1" role="group" aria-label={t("input.commands")}>
					{SUBAGENT_QUICK_COMMANDS.map(({ cmd, labelKey }) => (
						<button
							key={cmd}
							type="button"
							disabled={working || !ready}
							onClick={() => void sendQuickCommand(cmd)}
							title={t(labelKey)}
							className="omp-pressable rounded-full border border-[var(--omp-border-muted)] px-2 py-0.5 font-mono text-omp-xxs font-medium text-[var(--omp-muted)] transition-colors hover:border-[var(--omp-border)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)] disabled:opacity-40"
						>
							{cmd}
						</button>
					))}
				</div>
			)}
			<div className="omp-composer-toolbar flex h-11 min-w-0 items-center gap-1 px-2 pb-2 pt-1">
				<span className="flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-omp-md font-medium text-[var(--omp-muted)]">
					<Bot aria-hidden size={14} />
					{agent.agent}
				</span>
				{model && (
					<span
						className={cx(
							"min-w-0 truncate px-1 font-mono text-omp-sm",
							progress?.resolvedModelIsFallback ? "text-[var(--omp-warning)]" : "text-[var(--omp-dim)]",
						)}
						title={progress?.resolvedModelIsFallback ? t("agents.page.fallbackModel", { model }) : model}
					>
						{model}
					</span>
				)}
				<div className="ml-auto flex shrink-0 items-center gap-1">
					{canChangeSelection && (
						<button
							type="button"
							className="omp-pressable rounded-full border border-(--omp-border) px-2 py-1 text-omp-xs"
							aria-expanded={changingModel}
							onClick={async () => {
								const opening = !changingModel;
								const seq = ++modelLoadSeq.current;
								setChangingModel(opening);
								if (!opening) return;
								try {
									const response = await rpc.getAgentDefinitions();
									if (seq !== modelLoadSeq.current) return;
									if (!response.success) throw new Error(response.error);
									const agents = (response.data as Partial<RpcAgentDefinitionsResult> | undefined)?.agents;
									setModelKinds(Array.isArray(agents) ? agents.filter(kind => kind.effectiveResolved) : []);
								} catch (cause) {
									if (seq === modelLoadSeq.current) toast({ variant: "error", message: String(cause) });
								}
							}}
						>
							{t("agents.page.modelControls")}
						</button>
					)}
					{abortable && !confirming && (
						<button
							className="omp-pressable flex h-8 items-center gap-1.5 rounded-full border border-[var(--omp-border)] px-3 text-omp-sm font-medium text-[var(--omp-text)] hover:border-[color-mix(in_srgb,var(--omp-error)_40%,transparent)] hover:text-[var(--omp-error)] disabled:opacity-50"
							disabled={working || !ready}
							onClick={() => setConfirming(true)}
							title={ready ? undefined : t("agentHub.notConnected")}
							type="button"
						>
							<Square aria-hidden fill="currentColor" size={10} />
							{t("agents.page.stop")}
						</button>
					)}
					{abortable && confirming && (
						<span className="flex items-center gap-1">
							<button
								className="omp-pressable flex h-8 items-center gap-1.5 rounded-full border border-[color-mix(in_srgb,var(--omp-error)_40%,transparent)] px-3 text-omp-sm font-medium text-[var(--omp-error)] disabled:opacity-50"
								disabled={working || !ready}
								onClick={() => void run("abort")}
								type="button"
							>
								<Check aria-hidden size={12} />
								{t("agents.page.confirmStop")}
							</button>
							<button
								aria-label={t("common.cancel")}
								className="omp-pressable flex h-8 w-8 items-center justify-center rounded-full text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)]"
								onClick={() => setConfirming(false)}
								title={t("common.cancel")}
								type="button"
							>
								<X size={13} />
							</button>
						</span>
					)}
					{revivable && (
						<button
							className="omp-pressable flex h-8 items-center gap-1.5 rounded-full border border-[var(--omp-border)] px-3 text-omp-sm font-medium text-[var(--omp-text)] hover:bg-[var(--omp-selected-bg)] disabled:opacity-50"
							disabled={working || !ready}
							onClick={() => void run("revive")}
							type="button"
						>
							<RefreshCw aria-hidden size={12} />
							{t("agents.page.revive")}
						</button>
					)}
					<button
						ref={moreButtonRef}
						aria-expanded={menu !== null}
						aria-haspopup="menu"
						aria-label={t("agents.page.more")}
						className="omp-pressable flex h-8 w-8 items-center justify-center rounded-full text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
						onClick={openMenu}
						title={t("agents.page.more")}
						type="button"
					>
						<MoreHorizontal size={15} />
					</button>
				</div>
			</div>
			{canChangeSelection &&
				changingModel &&
				(() => {
					const resolvedModelId = selection?.model ?? progress?.resolvedModel ?? "";
					const activeKind =
						selectedKind ||
						modelKinds.find(k => k.name === agent.agent)?.name ||
						modelKinds.find(k => k.effectiveResolved === resolvedModelId)?.name ||
						"";
					const matchedModel = availableModels.find(
						candidate =>
							`${candidate.provider}/${candidate.id}` === resolvedModelId || candidate.id === resolvedModelId,
					);
					const supportedEfforts =
						matchedModel?.reasoning === false
							? ["off"]
							: Array.from(
									new Set([
										...(matchedModel?.thinking?.requiresEffort ? [] : ["off"]),
										...(matchedModel?.thinking?.efforts && matchedModel.thinking.efforts.length > 0
											? matchedModel.thinking.efforts
											: THINKING_LEVEL_VALUES
										).filter(level => level !== "inherit" && level !== "persistent"),
										"auto",
									]),
								);
					const activeEffort =
						selection?.effort && supportedEfforts.includes(selection.effort) ? selection.effort : "";
					return (
						<div className="flex flex-wrap gap-2 border-t border-(--omp-border-muted) px-4 py-2 text-omp-xs">
							<select
								aria-label={t("agents.page.modelKind")}
								className="min-w-0 max-w-full rounded border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-1"
								disabled={working || !modelKinds.length}
								onChange={event => void changeSelection("model", event.target.value)}
								value={activeKind}
							>
								<option value="" disabled>
									{t("agents.page.modelKind")}
								</option>
								{modelKinds.map(kind => (
									<option key={kind.name} value={kind.name}>
										{kind.name} · {kind.effectiveResolved}
									</option>
								))}
							</select>
							<select
								aria-label={t("agents.page.thinkingLevel")}
								className="rounded border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-1"
								disabled={working}
								onChange={event => void changeSelection("effort", event.target.value)}
								value={activeEffort}
							>
								<option value="" disabled>
									{t("agents.page.thinkingLevel")}
								</option>
								{supportedEfforts.map(level => (
									<option key={level} value={level}>
										{t(`input.thinking.name.${level}`)}
									</option>
								))}
							</select>
						</div>
					);
				})()}
			{menu && (
				<ContextMenu
					items={menuItems}
					onClose={() => setMenu(null)}
					placement="above"
					trigger={moreButtonRef.current}
					x={menu.x}
					y={menu.y}
				/>
			)}
		</div>
	);
}

/** Steps on the left; the context bar where the session shows its own. */
function AgentStatusLine({ agent }: { agent: SubagentSnapshot }) {
	const t = useT();
	const progress = agent.progress;
	const steps = progress?.toolCount ?? 0;
	const contextWindow = progress?.contextWindow;
	const used = progress?.contextTokens;
	const share = contextWindow && used !== undefined ? Math.min(1, used / contextWindow) : null;
	return (
		<div className="omp-context-bar flex h-6 min-w-0 items-center justify-between gap-2 px-2.5 text-omp-xs text-[var(--omp-dim)]">
			<span className="tabular-nums">
				{t("agents.page.steps", { count: steps, plural: steps === 1 ? "" : "s" })}
			</span>
			{share !== null && contextWindow && (
				<span className="flex items-center gap-2 tabular-nums">
					<span aria-hidden className="h-1 w-16 overflow-hidden rounded-full bg-[var(--omp-border-muted)]">
						<span
							className="block h-full rounded-full bg-[var(--omp-accent)]"
							style={{ width: `${Math.round(share * 100)}%` }}
						/>
					</span>
					{t("agents.page.contextShare", {
						percent: Math.round(share * 100),
						window: formatTokens(contextWindow),
					})}
				</span>
			)}
		</div>
	);
}

/** Beside the conversation, the page pane carries the split view's 32 px header. */
function AgentPaneHeader({ agent, tabId }: { agent: SubagentSnapshot; tabId: string }) {
	const t = useT();
	return (
		<header className="relative flex h-8 shrink-0 items-center gap-2 border-b border-[var(--omp-border-muted)] px-3 text-omp-sm">
			<CornerDownRight aria-hidden className="shrink-0 text-[var(--omp-dim)]" size={13} />
			<AgentSignal activity={subagentActivity(agent)} />
			<span className="min-w-0 flex-1 truncate font-medium text-[var(--omp-text)]">
				{subagentPrimaryLabel(agent)}
			</span>
			<AgentFacts agent={agent} />
			<button
				aria-label={t("agents.page.closePage")}
				className="omp-pressable flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
				onClick={() => useAgentPagesStore.getState().close(tabId, agent.id)}
				title={t("agents.page.closePage")}
				type="button"
			>
				<X size={13} />
			</button>
		</header>
	);
}

/** Tokens, cost and time, in the session's mono figures. */
export function AgentFacts({ agent }: { agent: SubagentSnapshot }) {
	const activity = subagentActivity(agent);
	const now = useNowTick(activity === "working");
	const elapsed = subagentElapsedMs(agent, now);
	const progress = agent.progress;
	return (
		<span className="flex shrink-0 items-center gap-2 font-mono text-omp-xs tabular-nums text-[var(--omp-dim)]">
			{progress?.tokens ? <span>{formatTokens(progress.tokens)}</span> : null}
			{progress?.cost ? <span>{formatCost(progress.cost, progress.cost < 1 ? 3 : 2)}</span> : null}
			{elapsed !== null && <span>{formatElapsed(elapsed)}</span>}
		</span>
	);
}
