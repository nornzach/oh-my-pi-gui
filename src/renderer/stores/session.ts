import type { VirtualItem } from "@tanstack/react-virtual";
import { createStore } from "zustand/vanilla";
import type { SidecarErrorCode } from "../../shared/ipc-types";
import type { DroppedProxy } from "../../shared/proxy";
import type {
	ActiveModelPreset,
	AvailableCommand,
	CacheWarmingContext,
	CompactionBoundaries,
	ContextUsage,
	ModelPresetsState,
	PendingColdCompaction,
	RpcAdvisorStatus,
	RpcCollabState,
	RpcLoopModeState,
	RpcSamplingState,
	RpcSessionState,
	ScheduledPrompt,
	SidecarStatus,
} from "../../shared/rpc-types";
import { createScopedStoreHook } from "./session-runtime-context";

export interface TranscriptView {
	sessionId: string;
	pinned: boolean;
	preCompactionOpen: boolean;
	processExpansion: ReadonlyMap<string, boolean>;
	scrollOffset: number;
	anchorKey?: string;
	anchorOffset: number;
	measurements: VirtualItem[];
}

/** A manual compaction requested by the window or announced by Core. */
export interface ManualMaintenance {
	kind: "compact" | "handoff";
	/** Client clock when the request went out, for the elapsed time. */
	startedAt: number;
}

export interface SessionStore {
	collab: RpcCollabState | null;
	switchPending: { fromId: string; toId: string } | null;
	setSwitchPending: (pending: { fromId: string; toId: string } | null) => void;
	/** Live event revision; a delayed snapshot cannot overwrite a newer lifecycle transition. */
	eventVersion: number;
	/** Imperative event revision reader (combines non-reactive bumps + legacy eventVersion writes). */
	getEventVersion: () => number;
	/** Advance event revision without notifying React subscribers (hot-path streaming batches). */
	bumpEventVersion: (delta?: number) => void;
	transcriptView: TranscriptView | null;
	saveTranscriptView: (view: TranscriptView) => void;
	/** Bumped when the transcript must snap back to the live edge (the user just
	 * sent a message). Per-tab stores, so a tab switch can't strand another pane. */
	transcriptPinNonce: number;
	pinTranscriptToBottom: () => void;
	sessionId: string;
	sessionName: string | null;
	sessionFile: string | null;
	cwd: string;
	isStreaming: boolean;
	/** Stop reason of the most recent completed run (`stop` | `aborted` | `error` | null while running). */
	lastStopReason: string | null;
	isCompacting: boolean;
	isBackgroundCompacting: boolean;
	/** Client clock (Date.now()) of the current turn_start while no assistant
	 * message has begun streaming — drives the chat's pending-model indicator
	 * so a stalled provider request is visibly alive instead of dead air. */
	awaitingModelSince: number | null;
	/** The run is parked between turns until these advisors finish reviewing
	 * (advisor_catchup_start → advisor_catchup_end); empty names the default one. */
	advisorWait: { advisors: string[]; startedAt: number } | null;
	/** Live auto-retry window (auto_retry_start → auto_retry_end): drives the
	 * inline retry row with a live countdown. `startedAt` is the client clock
	 * at event time so the countdown survives re-renders. */
	retryInfo: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string; startedAt: number } | null;
	/** Live auto-compaction window (auto_compaction_start → auto_compaction_end):
	 * carries the TUI loader's reason/action text for the inline status row. */
	compactionInfo: { reason: "threshold" | "overflow" | "idle" | "incomplete"; action: string } | null;
	/** In flight from request to response, whichever surface started it. */
	manualMaintenance: ManualMaintenance | null;
	cacheWarming: (CacheWarmingContext & { outcome?: "hit" | "miss" | "error" | "aborted"; cost?: number }) | null;
	status: SidecarStatus;
	/** Structured error code when sidecar fails to start (e.g. "missing_workspace"; UX-B02). */
	errorCode: SidecarErrorCode | null;
	contextUsage: ContextUsage | null;
	/** Authoritative auto-compaction & speculation positions; null when off or unknown. */
	compactionBoundaries: CompactionBoundaries | null;
	/** Saved model presets and the active preset name; null when unknown or unhydrated. */
	modelPresets: ModelPresetsState | null;
	/** Number of compactions performed along the active branch. */
	compactionCount: number;
	/** Pending session-scoped scheduled prompts (`/schedule`), soonest first. */
	scheduledPrompts: ScheduledPrompt[];
	/** Bumped every time a get_state snapshot actually carries fresh context
	 * usage. Cost displays pace their refetch on this instead of on message
	 * appends, so spend that arrives without a new transcript entry (subagent
	 * billing, another window on the same session) still gets picked up. */
	statsPulse: number;
	messageCount: number;
	queuedMessageCount: number;
	planModeEnabled: boolean;
	/** Whether `/precise` mode is currently enabled. */
	preciseModeEnabled: boolean;
	/** Larger context windows are on (`/extended-context`). */
	extendedContextEnabled: boolean;
	/** Computer use is loaded in this session (`/computer`). */
	computerActive: boolean;
	/** Native speech-to-text dictation can start. */
	dictationAvailable: boolean;
	/** The advisor setting is on for this session. */
	advisorEnabled: boolean;
	/** Configured advisors and their live runtime statuses. */
	advisors: Array<{ name: string; status: string; model?: { id: string; provider: string } }>;
	/** Deferred cold-resume or model-switch compaction queued for the next turn. */
	pendingColdCompaction: PendingColdCompaction | null;
	/** Active session model preset status, if bound to a preset. */
	activeModelPreset: ActiveModelPreset | null;
	/** Configured default preset name for new sessions (`modelPreset`), if set. */
	defaultModelPreset: string | null;
	/** Whether a prewalk model switch is armed and waiting for the first edit/write. */
	prewalkArmed: boolean;
	agentsPaused: boolean;
	agentsPausedAt: number | null;
	goal: { objective?: string } | null;
	goalState: { status?: string } | null;
	/** Live loop-mode state: loop_mode_update frames, hydrated via get_loop_mode
	 * (not on the get_state wire). null = not yet fetched; chips treat as off. */
	loopMode: RpcLoopModeState | null;
	/** Vibe mode emits no event — hydrated via get_vibe_mode and mirrored when
	 * the Modes window toggles it. */
	vibeModeEnabled: boolean;
	/** Configuration problems the sidecar collected (get_config_warnings); refreshed on config_warnings_changed. */
	configWarnings: string[];
	/** Proxies the GUI kept from this sidecar because the agent can't use them; shown with configWarnings. */
	proxyWarnings: DroppedProxy[];
	/** Advisor roster + spend (get_advisor_status); null until fetched. */
	advisorStatus: RpcAdvisorStatus | null;
	/** Effective sampling values and session-scoped overrides (`/sampling`). */
	sampling: RpcSamplingState | null;
	/** Per-tab slash commands pushed via `available_commands_update` (reused by composer without double-fetching). */
	availableCommands: AvailableCommand[];
	availableCommandsLoaded: boolean;
	setAvailableCommands: (commands: AvailableCommand[]) => void;
	setFromState: (state: RpcSessionState) => void;
	setStatus: (status: SidecarStatus, cwd: string, errorCode?: SidecarErrorCode | null) => void;
	reset: () => void;
}

const initialState = {
	collab: null as RpcCollabState | null,
	switchPending: null as { fromId: string; toId: string } | null,
	eventVersion: 0,
	transcriptView: null as TranscriptView | null,
	transcriptPinNonce: 0,
	sessionId: "",
	sessionName: null,
	sessionFile: null,
	cwd: "",
	isStreaming: false,
	lastStopReason: null as string | null,
	isCompacting: false,
	isBackgroundCompacting: false,
	awaitingModelSince: null,
	advisorWait: null,
	retryInfo: null,
	compactionInfo: null,
	manualMaintenance: null,
	cacheWarming: null,
	status: "starting" as SidecarStatus,
	errorCode: null as SidecarErrorCode | null,
	contextUsage: null,
	compactionBoundaries: null as CompactionBoundaries | null,
	modelPresets: null as ModelPresetsState | null,
	compactionCount: 0,
	scheduledPrompts: [] as ScheduledPrompt[],
	statsPulse: 0,
	messageCount: 0,
	queuedMessageCount: 0,
	planModeEnabled: false,
	preciseModeEnabled: false,
	extendedContextEnabled: false,
	computerActive: false,
	dictationAvailable: false,
	advisorEnabled: false,
	advisors: [] as Array<{ name: string; status: string; model?: { id: string; provider: string } }>,
	pendingColdCompaction: null as PendingColdCompaction | null,
	activeModelPreset: null as ActiveModelPreset | null,
	defaultModelPreset: null as string | null,
	prewalkArmed: false,
	agentsPaused: false,
	agentsPausedAt: null,
	goal: null,
	goalState: null,
	loopMode: null,
	vibeModeEnabled: false,
	configWarnings: [] as string[],
	proxyWarnings: [] as DroppedProxy[],
	advisorStatus: null as RpcAdvisorStatus | null,
	sampling: null as RpcSamplingState | null,
	availableCommands: [] as AvailableCommand[],
	availableCommandsLoaded: false,
};

export const createSessionStore = () => {
	let liveEventVersion = 0;
	return createStore<SessionStore>()((set, get) => ({
		...initialState,
		getEventVersion: () => liveEventVersion + get().eventVersion,
		bumpEventVersion: (delta = 1) => {
			liveEventVersion += delta;
		},
		setSwitchPending: switchPending => set({ switchPending }),
		saveTranscriptView: transcriptView => set({ transcriptView }),
		pinTranscriptToBottom: () => set(state => ({ transcriptPinNonce: state.transcriptPinNonce + 1 })),
		setAvailableCommands: commands =>
			set(state =>
				state.availableCommands === commands && state.availableCommandsLoaded
					? state
					: { availableCommands: commands, availableCommandsLoaded: true },
			),
		setFromState: state =>
			set(current => {
				const sessionChanged = current.sessionId !== "" && current.sessionId !== state.sessionId;
				return {
					sessionId: state.sessionId,
					collab: state.collab ?? null,
					// Sessions whose auto-title never ran carry an empty title slot on
					// disk; normalize "" to null so the TitleBar falls through to the
					// session-list title/first message instead of rendering blank.
					sessionName: state.sessionName || null,
					sessionFile: state.sessionFile ?? null,
					cwd: state.cwd,
					isStreaming: state.isStreaming,
					...(state.isStreaming ? { lastStopReason: null } : {}),
					isCompacting: state.isCompacting,
					isBackgroundCompacting: state.isBackgroundCompacting === true,
					...(state.isBackgroundCompacting && !current.manualMaintenance
						? { manualMaintenance: { kind: "handoff", startedAt: Date.now() } }
						: current.isBackgroundCompacting && !state.isBackgroundCompacting
							? { manualMaintenance: null }
							: {}),
					// The status row keys off compactionInfo alone; a missed
					// auto_compaction_end must not leave it up once the agent reports idle.
					...(state.isCompacting ? {} : { compactionInfo: null }),
					contextUsage: state.contextUsage ?? null,
					...(state.compactionBoundaries !== undefined
						? {
								compactionBoundaries: state.compactionBoundaries
									? {
											thresholdPercent: state.compactionBoundaries.thresholdPercent,
											speculationPercent: state.compactionBoundaries.speculationPercent,
										}
									: null,
							}
						: sessionChanged
							? { compactionBoundaries: null }
							: {}),
					...(state.modelPresets !== undefined
						? {
								modelPresets: state.modelPresets
									? {
											names: [...state.modelPresets.names],
											active: state.modelPresets.active,
										}
									: null,
							}
						: sessionChanged
							? { modelPresets: null }
							: {}),
					compactionCount: state.compactionCount ?? (sessionChanged ? 0 : current.compactionCount),
					...(state.scheduledPrompts !== undefined
						? { scheduledPrompts: [...state.scheduledPrompts] }
						: sessionChanged
							? { scheduledPrompts: [] }
							: {}),
					messageCount: state.messageCount,
					queuedMessageCount: state.queuedMessageCount,
					planModeEnabled: state.planModeEnabled ?? false,
					preciseModeEnabled: state.preciseModeEnabled ?? false,
					extendedContextEnabled: state.extendedContextEnabled ?? false,
					computerActive: state.computerActive ?? false,
					dictationAvailable: state.dictationAvailable ?? false,
					advisorEnabled: state.advisorEnabled ?? false,
					advisors: state.advisors ? [...state.advisors] : sessionChanged ? [] : current.advisors,
					...(state.pendingColdCompaction !== undefined
						? { pendingColdCompaction: state.pendingColdCompaction }
						: sessionChanged
							? { pendingColdCompaction: null }
							: {}),
					...(state.activeModelPreset !== undefined
						? { activeModelPreset: state.activeModelPreset }
						: sessionChanged
							? { activeModelPreset: null }
							: {}),
					...(state.defaultModelPreset !== undefined
						? { defaultModelPreset: state.defaultModelPreset }
						: sessionChanged
							? { defaultModelPreset: null }
							: {}),
					prewalkArmed: state.prewalkArmed ?? false,
					agentsPaused: state.agentsPaused ?? false,
					agentsPausedAt: state.agentsPausedAt ?? null,
					...(state.sampling !== undefined
						? { sampling: state.sampling }
						: sessionChanged
							? { sampling: null }
							: {}),
				};
			}),
		setStatus: (status, cwd, errorCode) =>
			set(current => ({
				status,
				cwd,
				errorCode: errorCode !== undefined ? errorCode : status === "error" ? current.errorCode : null,
				...(status === "error" || status === "exited" || status === "restarting"
					? { isStreaming: false, awaitingModelSince: null, isCompacting: false, compactionInfo: null }
					: {}),
			})),
		reset: () => {
			liveEventVersion = 0;
			set(initialState);
		},
	}));
};

const defaultSessionStore = createSessionStore();
export const useSessionStore = createScopedStoreHook("session", defaultSessionStore);
