import type { TaskSchedule } from "./scheduler-types";

export type BotEngine = "omp";
export type BotHostMode = "local" | "local-docker" | "remote";
export type BotGlobalApprovalPolicy = "smart-auto" | "executive-auto" | "full-auto" | "ask";
export type BotApprovalMode = "inherit" | "smart-auto" | "executive-auto" | "workspace-auto" | "full-auto" | "ask";
export type BotTrustZone = "privileged" | "quarantined";
export type BotAutonomyTrack = "standard" | "executive";
export interface BotQuietHours {
	enabled: boolean;
	startHour: number;
	endHour: number;
	timezone?: string;
}
export type BotDelegationDisplayMode = "compact" | "detailed" | "hidden";
export interface BotWorkspaceSettings {
	defaultApprovalMode: BotGlobalApprovalPolicy;
	/** Warm-cache next-message Tab ghost prompt suggestions in Bot DM composer (default: true). */
	promptSuggestionsEnabled?: boolean;
	/** Optional host-wide daily USD spend cap across all bots (null/undefined = unlimited; F-26). */
	dailySpendCapUsd?: number | null;
	/** Optional host-wide monthly USD spend cap across all bots (null/undefined = unlimited; F-26). */
	monthlySpendCapUsd?: number | null;
	/** Percentage thresholds (1..100, e.g. [50, 80, 100]) emitting `budget.alert` events (F-26). */
	budgetAlertThresholds?: number[];
}

export interface BotContextUsageSnapshot {
	botId: string;
	tokensUsed: number;
	contextWindow: number;
	percent: number;
	breakdown?: {
		systemPrompt?: number;
		memory?: number;
		tools?: number;
		messages?: number;
	};
	compacting?: boolean;
	lastCompactedAt?: number | null;
	lastSavedTokens?: number | null;
	updatedAt: number;
}
export type BotActMode = "auto" | "on" | "off";
export type BotComputerTakeover = "fallback" | "foreground" | "always" | "refuse";
export type BotContainerProfile = "desktop" | "headless";
export type BotRunState = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "skipped_overlap";
export type BotApprovalState = "pending" | "approved" | "denied" | "timed_out";

export interface BotProfile {
	id: string;
	name: string;
	avatar: string;
	role?: string;
	isMain?: boolean;
	avatarShape?: string;
	avatarColor?: string;
	instructions: string;
	model: string;
	/** Ordered backup models used automatically if the primary model fails/times out. */
	fallbackModels?: string[];
	/** Optional per-bot reasoning/thinking effort override ("off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"auto"; F-10). */
	thinkingLevel?: string | null;
	engine: BotEngine;
	status: "provisioning" | "ready" | "stopped" | "error";
	section?: string | null;
	pinned?: boolean;
	approvalMode?: BotApprovalMode;
	workDir?: string | null;
	actMode?: BotActMode;
	computerEnabled?: boolean;
	computerTakeover?: BotComputerTakeover;
	crossInstance?: boolean;
	approvalTimeoutSec?: number;
	containerProfile?: BotContainerProfile;
	containerCpus?: number;
	containerMemoryMb?: number;
	dailyBudgetUsd?: number | null;
	maxRunCostUsd?: number | null;
	trustZone?: BotTrustZone;
	quietHours?: BotQuietHours;
	autonomyTrack?: BotAutonomyTrack;
	/** Optional spawning parent bot ID for fractal sub-bot lineage and ownership checks. */
	parentBotId?: string | null;
	/** True when this bot is a temporary ephemeral swarm worker eligible for automatic retirement & reclamation. */
	ephemeral?: boolean;
	createdAt: number;
	updatedAt: number;
}

/** Alias matching executive architecture naming while remaining identical to `BotProfile`. */
export type BotRecord = BotProfile;

export interface BotConnectorMcpOAuthConfig {
	clientId?: string;
	clientSecret?: string;
	redirectUri?: string;
	callbackPort?: number;
	scopes?: string[];
}

export interface BotConnectorItem {
	/** Unified connector kind: OMP marketplace/installed plugin or MCP server connector. */
	itemType: "plugin" | "mcp";
	id: string;
	name: string;
	description?: string;
	/** For plugins: marketplace name (e.g. "claude-plugins-official"). */
	marketplace?: string;
	/** For plugins: installation channel / origin so UI can guard marketplace-only actions. */
	sourceType?: "marketplace" | "npm" | "git" | "builtin";
	/** For plugins: raw source / GitHub repo ref for logo lookup. */
	source?: string;
	/** GitHub org owner for organization avatar logo lookup. */
	logoOwner?: string;
	category?: string;
	version?: string;
	installed?: boolean;
	enabled?: boolean;
	/** For MCP connectors: live connection status. */
	status?: "connected" | "connecting" | "disconnected";
	/** For MCP connectors: OAuth / credential status. */
	authState?: "none" | "authorized" | "expired" | "required";
	/** For MCP connectors: last reported connection or auth error message. */
	lastError?: string;
	/** For MCP connectors: true when skipped because a built-in OMP capability covers it (e.g. Exa, browser). */
	builtinSkipped?: boolean;
	/** For MCP connectors: human-readable reason when skipped by a built-in capability. */
	builtinReason?: string;
	/** For MCP connectors: true when skipped because its `platforms` list omits the host OS. */
	platformSkipped?: boolean;
	/** For MCP connectors: human-readable reason when skipped by platform filter. */
	platformReason?: string;
	/** For MCP connectors: unset `${VAR}` environment variables referenced by the server config. */
	missingEnvVars?: string[];
	transport?: "stdio" | "http" | "sse";
	/** Command or URL target for MCP connectors. */
	target?: string;
	toolCount?: number;
	scope?: "user" | "project";
	/** Optional proposed MCP server config for one-click bind-in-chat cards. */
	proposedMcp?: {
		name: string;
		transport: "stdio" | "http" | "sse";
		url?: string;
		command?: string;
		args?: string[];
		headers?: Record<string, string>;
		env?: Record<string, string>;
		scope?: "user" | "project";
		timeout?: number;
		platforms?: string[];
		oauth?: BotConnectorMcpOAuthConfig;
	};
}

export interface BotConnectorSnapshot {
	query: string;
	items: BotConnectorItem[];
	connectedCount: number;
	installedPluginCount: number;
	marketplaceCount: number;
	unavailableReason?: string;
}

export type BotConnectorActionKind =
	| "install"
	| "uninstall"
	| "upgrade"
	| "enable"
	| "disable"
	| "connect"
	| "disconnect"
	| "reconnect"
	| "reauth"
	| "cancel_reauth"
	| "test"
	| "add_mcp"
	| "update_mcp"
	| "remove_mcp";

export interface BotConnectorActionInput {
	itemType: "plugin" | "mcp";
	action: BotConnectorActionKind;
	/** Plugin id/name or MCP server name. */
	id: string;
	/** Optional new server name when renaming via `update_mcp`. */
	targetId?: string;
	marketplace?: string;
	scope?: "user" | "project";
	mcpConfig?: {
		type?: "stdio" | "http" | "sse";
		url?: string;
		command?: string;
		args?: string[];
		headers?: Record<string, string>;
		env?: Record<string, string>;
		oauth?: BotConnectorMcpOAuthConfig;
		platforms?: string[];
		timeout?: number;
	};
}

export interface BotConnectorActionResult {
	ok: boolean;
	message: string;
	/** Resolved connector kind (e.g. "mcp" when a bare plugin id resolved to an MCP server). */
	itemType?: "plugin" | "mcp";
	item?: BotConnectorItem;
	error?: string;
	/** Tool names discovered during an MCP connection test (`action: "test"`). */
	toolNames?: string[];
	/** Round-trip probe latency in milliseconds (`action: "test"`). */
	durationMs?: number;
	/** Whether a plugin mutation took effect live or requires a sidecar restart. */
	activation?: "live" | "restart-required";
	/** Convenience flag set when `activation === "restart-required"`. */
	restartRequired?: boolean;
	/** True when an MCP connector requires OAuth or credential authorization. */
	authRequired?: boolean;
	/** Live MCP connection status after the action. */
	status?: "connected" | "connecting" | "disconnected";
	/** Optional machine-readable error/status code (e.g. "oauth_busy", "npm_plugin_unsupported"). */
	code?: string;
}

export interface BotConnectorOAuthPrompt {
	requestId: string;
	botId: string;
	connectorId?: string;
	url?: string;
	title: string;
	placeholder?: string;
}

export interface BotViewCard {
	id: string;
	title?: string;
	kind: "metrics" | "table" | "progress" | "callout" | "options" | "confirm" | "connectors";
	data: Record<string, unknown>;
	state?: "pending" | "answered" | "dismissed";
	answer?: string;
}

export type BotAttachmentKind = "image" | "video" | "file";

export interface BotAttachment {
	id: string;
	kind: BotAttachmentKind;
	name: string;
	mimeType: string;
	size: number;
	/** Absolute local path (on client or saved inside bot workspace attachments/). */
	path?: string;
	/** Base64 payload without data: prefix (used for inline image/file transfer). */
	data?: string;
	/** Data URL for UI thumbnail/video rendering. */
	previewUrl?: string;
}

export interface BotSkillItem {
	name: string;
	description?: string;
	source?: string;
	path?: string;
}

export interface BotThread {
	id: string;
	botId: string;
	title: string;
	parentThreadId: string | null;
	branchMessageId: string | null;
	archived: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface BotAsideSnapshot {
	id: string;
	botId: string;
	question: string;
	answer: string;
	status: "running" | "complete" | "error" | "cancelled";
	error?: string | null;
	createdAt: number;
	updatedAt: number;
}

export type BotMessageSource = "chat" | "routine" | "manual" | "handoff";

export interface BotMessage {
	id: string;
	botId: string;
	threadId?: string | null;
	runId: string | null;
	role: "user" | "assistant" | "system";
	content: string;
	source?: BotMessageSource;
	routineName?: string | null;
	senderBotId?: string | null;
	workRef?: string | null;
	viewCard?: BotViewCard | null;
	attachments?: BotAttachment[];
	clientMessageId?: string | null;
	createdAt: number;
}

export interface BotToolStep {
	id: string;
	botId: string;
	groupId?: string | null;
	threadId?: string | null;
	runId: string;
	toolName: string;
	args: Record<string, unknown>;
	state: "running" | "succeeded" | "failed";
	outputPreview?: string | null;
	startedAt: number;
	endedAt: number | null;
}

export type BotRoutineMode = "full" | "heartbeat";
export type BotRoutineMisfirePolicy = "skip" | "fire_once";
export type BotRoutineTrack = "heartbeat" | "sleep_dream" | "proactive_exec" | "weekly_evolution" | "custom";

export interface BotRoutine {
	id: string;
	botId: string;
	name: string;
	prompt: string;
	schedule: TaskSchedule;
	enabled: boolean;
	nextRunAt: number | null;
	consecutiveFailures?: number;
	mode?: BotRoutineMode;
	model?: string | null;
	precheckCommand?: string | null;
	/** Optional no-shell argv vector for direct process precheck execution (M8). */
	precheckArgv?: string[] | null;
	gateModel?: string | null;
	suppressNoop?: boolean;
	misfirePolicy?: BotRoutineMisfirePolicy;
	track?: BotRoutineTrack;
	ownerBotId?: string;
	/** Optional target group ID when this routine triggers a standing group check-in or roundtable. */
	targetGroupId?: string | null;
	createdAt: number;
	updatedAt: number;
}

export type BotRoutineProposalAction = "create" | "update" | "pause" | "resume" | "delete" | "run_now";
export type BotRoutineProposalState = "pending" | "applied" | "denied" | "failed" | "reverted";

export interface BotRoutineProposal {
	id: string;
	botId: string;
	runId: string;
	action: BotRoutineProposalAction;
	routineId: string | null;
	name: string | null;
	prompt: string | null;
	schedule: TaskSchedule | null;
	enabled: boolean | null;
	expectedUpdatedAt: number | null;
	state: BotRoutineProposalState;
	autoApplied?: boolean;
	previousRoutine?: BotRoutine | null;
	mode?: BotRoutineMode | null;
	suppressNoop?: boolean | null;
	precheckCommand?: string | null;
	precheckArgv?: string[] | null;
	model?: string | null;
	gateModel?: string | null;
	misfirePolicy?: BotRoutineMisfirePolicy | null;
	track?: BotRoutineTrack | null;
	targetBotId?: string | null;
	targetGroupId?: string | null;
	createdAt: number;
	resolvedAt: number | null;
	resultRoutineId: string | null;
	error: string | null;
}

export interface BotSpeculativeWorktreeConfig {
	repoCwd: string;
	branchPrefix?: string;
}

export interface BotExecutionMode {
	strategy: "standard" | "goal" | "loop";
	goalObjective?: string;
	goalTokenBudget?: number | null;
	loopArgs?: string;
	advisor?: boolean;
	advisorReviewMode?: "turn" | "agent-end";
	advisorSeverity?: "nit" | "concern" | "blocker";
	speculativeWorktree?: BotSpeculativeWorktreeConfig;
}

export interface BotResourceLockWaitInfo {
	kind: "workspace" | "browser";
	target: string;
	holderBotId: string;
	holderBotName: string;
}

export interface BotRun {
	id: string;
	botId: string;
	groupId?: string | null;
	threadId?: string | null;
	routineId: string | null;
	trigger: "message" | "routine" | "manual";
	source?: BotMessageSource;
	state: BotRunState;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	error: string | null;
	retryAttempt?: number | null;
	retryMaxAttempts?: number | null;
	retryReason?: string | null;
	waitingOnResource?: BotResourceLockWaitInfo | null;
	/** Explicit foreground queue position when reordered (M13). */
	queueOrder?: number | null;
	model?: string | null;
	provider?: string | null;
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	costUsd?: number;
	turns?: number;
}

export interface BotUsageRunRecord {
	id: string;
	botId: string;
	botName: string;
	botIsMain?: boolean;
	source: "local" | "remote";
	trigger: BotRun["trigger"];
	state: BotRunState;
	routineName?: string | null;
	routineTrack?: BotRoutineTrack | null;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	error: string | null;
	model: string | null;
	provider: string | null;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
	turns: number;
}

export interface BotLogEntry {
	id: string;
	botId: string;
	runId: string | null;
	level: "info" | "warn" | "error";
	message: string;
	createdAt: number;
}

export type BotMemoryScope = "user" | "team" | "group" | "bot";
export type BotMemoryKind = "fact" | "preference" | "procedure" | "decision" | "note";
export type BotMemorySourceKind =
	| "chat"
	| "omp"
	| "orca"
	| "claude"
	| "codex"
	| "gemini"
	| "github"
	| "local_git"
	| "norn-m"
	| "web"
	| "sleep_compute"
	| "screenpipe"
	| "activitywatch"
	| "system";
export type BotMemoryTrustLevel = "trusted_user" | "trusted_local" | "untrusted_external";

export interface BotMemoryItem {
	id: string;
	scope: BotMemoryScope;
	scopeId: string;
	content: string;
	kind: BotMemoryKind;
	pinned: boolean;
	author: string;
	sourceRunId?: string | null;
	validFrom?: string;
	invalidatedAt?: string | null;
	supersedesId?: string | null;
	sourceKind?: BotMemorySourceKind;
	sourceRef?: string | null;
	trustLevel?: BotMemoryTrustLevel;
	confidence?: number;
	keywords?: string[];
	links?: string[];
	createdAt: number;
	updatedAt: number;
}

export interface BotMemoryFilter {
	scope?: BotMemoryScope;
	scopeId?: string;
	kind?: BotMemoryKind;
	query?: string;
	includeInvalidated?: boolean;
	limit?: number;
}

export interface CreateBotMemoryInput {
	scope: BotMemoryScope;
	scopeId: string;
	content: string;
	kind?: BotMemoryKind;
	pinned?: boolean;
	author?: string;
	sourceRunId?: string | null;
	validFrom?: string;
	invalidatedAt?: string | null;
	supersedesId?: string | null;
	sourceKind?: BotMemorySourceKind;
	sourceRef?: string | null;
	trustLevel?: BotMemoryTrustLevel;
	confidence?: number;
	keywords?: string[];
	links?: string[];
}

export interface UpdateBotMemoryInput {
	content?: string;
	kind?: BotMemoryKind;
	pinned?: boolean;
	validFrom?: string;
	invalidatedAt?: string | null;
	supersedesId?: string | null;
	sourceKind?: BotMemorySourceKind;
	sourceRef?: string | null;
	trustLevel?: BotMemoryTrustLevel;
	confidence?: number;
	keywords?: string[];
	links?: string[];
}

export type BotOpenLoopKind = "interest_watch" | "project_followup" | "research_idea" | "commitment" | "waiting_on";
export type BotOpenLoopStatus = "active" | "snoozed" | "resolved" | "dismissed";

export interface BotOpenLoop {
	id: string;
	botId: string;
	topic: string;
	kind: BotOpenLoopKind;
	summary: string;
	whyItMatters: string;
	status: BotOpenLoopStatus;
	checkIntervalMin: number;
	nextCheckAt: number | null;
	lastCheckedAt: number | null;
	lastNotifiedAt: number | null;
	lastSnapshot: string | null;
	ownerBotId: string | null;
	sourceRef: string | null;
	salience: number;
	createdAt: number;
	updatedAt: number;
}

export type BotInnerThoughtCategory = "insight" | "follow_up" | "speculative_idea" | "risk" | "mirror";
export type BotInnerThoughtStatus = "pending" | "acted" | "surfaced" | "decayed";

export interface BotInnerThought {
	id: string;
	botId: string;
	thought: string;
	category: BotInnerThoughtCategory;
	salience: number;
	novelty: number;
	interruptCost: number;
	linkedLoopId: string | null;
	status: BotInnerThoughtStatus;
	expiresAt: number | null;
	createdAt: number;
}

export type BotBriefingTier = "silent_log" | "digest" | "proactive" | "urgent";
export type BotBriefingRating = -1 | 0 | 1;

export interface BotBriefing {
	id: string;
	botId: string;
	tier: BotBriefingTier;
	title: string;
	summary: string;
	bodyMd: string;
	artifactHtml?: string | null;
	speculativeBranch?: string | null;
	speculativeRepoCwd?: string | null;
	speculativeDiffSummary?: string | null;
	speculativeTestsPassed?: boolean | null;
	speculativeResolution?: "merged" | "discarded" | null;
	audioBase64?: string | null;
	audioMimeType?: string | null;
	openLoopId?: string | null;
	topicTags: string[];
	deliveredAt: number | null;
	readAt: number | null;
	rating: BotBriefingRating;
	curatedFollowup?: string | null;
	createdAt: number;
}

export type BotFeedbackSignal =
	"thumbs_up" | "thumbs_down" | "opened" | "replied" | "merged_pr" | "discarded_pr" | "dismissed" | "ignored_24h";

export interface BotFeedbackEvent {
	id: string;
	briefingId?: string | null;
	topicTags: string[];
	signal: BotFeedbackSignal;
	weight: number;
	createdAt: number;
}

export type BotDeferredApprovalStatus = "pending" | "approved" | "rejected" | "expired";

export interface BotDeferredApproval {
	id: string;
	botId: string;
	runId?: string | null;
	title: string;
	actionSummary: string;
	toolName: string;
	argsJson: string;
	riskCategory: string;
	tainted: boolean;
	provenance?: string | null;
	speculativeBranch?: string | null;
	status: BotDeferredApprovalStatus;
	createdAt: number;
	resolvedAt?: number | null;
	resolutionNote?: string | null;
}

export type BotHumanRequestKind = "secret" | "account_login" | "payment_budget" | "permission" | "decision";
export type BotHumanRequestStatus = "pending" | "fulfilled" | "declined" | "expired";

export interface BotHumanRequest {
	id: string;
	botId: string;
	runId?: string | null;
	kind: BotHumanRequestKind;
	title: string;
	reason: string;
	minimalScope?: string | null;
	estimatedCost?: string | null;
	alternativesTried?: string[];
	secretKeyName?: string | null;
	actionUrl?: string | null;
	parkedTaskPrompt?: string | null;
	status: BotHumanRequestStatus;
	responseNote?: string | null;
	createdAt: number;
	resolvedAt?: number | null;
}

export type BotEvolutionKind =
	"extension" | "mcp" | "prompt" | "soul" | "schedule" | "script" | "service" | "core_patch";
export type BotEvolutionStatus = "active" | "verified_kept" | "rolled_back";

export interface BotEvolutionEntry {
	id: string;
	botId: string;
	kind: BotEvolutionKind;
	target: string;
	hypothesis: string;
	commitSha?: string | null;
	status: BotEvolutionStatus;
	outcomeNote?: string | null;
	createdAt: number;
	reviewedAt?: number | null;
}

export type BotVaultSecretKind = "api_key" | "login" | "totp" | "env";

export interface BotVaultSecretMeta {
	keyName: string;
	description: string;
	scope: string;
	kind?: BotVaultSecretKind;
	username?: string | null;
	allowedOrigins?: string[];
	hasTotp?: boolean;
	maskedHint: string;
	createdAt: number;
	updatedAt: number;
}

export interface BotSecretMetaInput {
	description?: string;
	scope?: string;
	kind?: BotVaultSecretKind;
	username?: string | null;
	allowedOrigins?: string[];
	/** Optional Base32 TOTP seed stored encrypted alongside login credentials. */
	totpSecret?: string | null;
}

/** Backwards-compatible alias for `BotVaultSecretMeta` used by Wave-2 Vault metadata APIs (F-18). */
export type BotVaultEntry = BotVaultSecretMeta;

/** Partial metadata patch for `PATCH /api/vault/:keyName` and `BOTS_LOCAL_VAULT_UPDATE_META` (F-18). */
export interface BotVaultSecretMetaPatch {
	label?: string;
	description?: string;
	scope?: string;
	kind?: BotVaultSecretKind;
	username?: string | null;
	allowedOrigins?: string[];
	/** Optional Base32 TOTP seed; pass `null` to remove existing TOTP, omit to preserve. */
	totpSecret?: string | null;
}

/** Structured diff preview returned by `GET /api/briefings/:id/speculative/diff` and `BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF` (F-06). */
export interface BotSpeculativeDiffResult {
	branch: string;
	baseBranch?: string | null;
	commits: string[];
	stat: string;
	diff: string;
	truncated?: boolean;
}

/** Result returned by `POST /api/waits/:id/wake` and `BOTS_LOCAL_WAKE_AGENT_WAIT` (F-12). */
export interface BotWakeAgentWaitResult {
	ok: boolean;
	wait?: BotAgentWait | null;
	runId?: string | null;
	error?: string;
}

export type BotSelfExtensionAction = "enable" | "disable" | "rollback" | "remove";

/** Result returned by `POST /api/extensions/:slug/action` and `BOTS_LOCAL_MANAGE_EXTENSION` (F-07). */
export interface BotManageExtensionResult {
	ok: boolean;
	message?: string;
	error?: string;
}

export type BotLabServiceAction = "stop" | "restart" | "logs";

export interface BotManageLabServiceOptions {
	botId?: string;
	lines?: number;
}

/** Result returned by `POST /api/lab/services/:name/action` and `BOTS_LOCAL_MANAGE_LAB_SERVICE` (F-07). */
export interface BotManageLabServiceResult {
	ok: boolean;
	logs?: string;
	message?: string;
	error?: string;
}

export type BotExternalVaultProviderId = "1password" | "bitwarden";

export interface BotExternalVaultProviderConfig {
	enabled: boolean;
	/** Optional CLI binary path override (defaults to `op` or `bw` on PATH). */
	binaryPath?: string | null;
	/** Optional vault filter (e.g. 1Password vault name/ID). */
	vault?: string | null;
	/** Optional Bitwarden session token (stored encrypted; never returned in status reads). */
	sessionToken?: string | null;
	/** Optional 1Password service account token (stored encrypted; never returned in status reads). */
	serviceAccountToken?: string | null;
	/** Optional CLI timeout in ms (default 5000ms). */
	timeoutMs?: number;
}

export interface BotExternalVaultProviderStatus {
	id: BotExternalVaultProviderId;
	label: string;
	enabled: boolean;
	available: boolean;
	configured: boolean;
	binaryPath?: string | null;
	vault?: string | null;
	hasToken?: boolean;
	lastCheckedAt?: number | null;
	error?: string | null;
}

export type BotDoctorCheckStatus = "ok" | "warn" | "error";

export type BotDoctorHealAction = "wal_checkpoint" | "prune_old_data" | "sweep_orphan_files" | "clear_stale_locks";

export interface BotDoctorCheck {
	id: string;
	category: "database" | "disk" | "runtime" | "channels" | "extensions" | "network";
	status: BotDoctorCheckStatus;
	title: string;
	detail: string;
	metric?: string | null;
	healAction?: BotDoctorHealAction | null;
	healLabel?: string | null;
}

export interface BotDoctorReport {
	ok: boolean;
	status: BotDoctorCheckStatus;
	checkedAt: number;
	hostMode: BotHostMode;
	hostBackend?: RemoteHostBackend | "local" | null;
	checks: BotDoctorCheck[];
	summary: {
		ok: number;
		warn: number;
		error: number;
	};
}

export interface BotDoctorHealResult {
	ok: boolean;
	action: BotDoctorHealAction;
	message: string;
	details?: Record<string, string | number | boolean | null>;
	report?: BotDoctorReport;
	error?: string;
}

export type BotOpenDrawer = "inbox" | "briefings" | "brain";

/** Deep-link target used when opening Bots from OS notifications or Screen Ask (W2-14 / W2-15). */
export interface BotOpenTarget {
	kind: "bot" | "group";
	id: string;
	drawer?: BotOpenDrawer;
	hostMode?: BotHostMode;
	hostId?: string | null;
}

export interface BotManagedExtensionInfo {
	slug: string;
	kind: "extension" | "mcp";
	enabled: boolean;
	quarantined?: boolean;
	quarantineReason?: string | null;
	filePath: string;
	description?: string;
	updatedAt: number;
}

export interface BotLabServiceStatus {
	name: string;
	scriptPath: string;
	running: boolean;
	pid: number | null;
	restartCount: number;
	startedAt: number | null;
	lastExitCode: number | null;
	lastError: string | null;
}

export interface BotSkillStat {
	skillName: string;
	invocations: number;
	successes: number;
	failures: number;
	lastUsedAt: number | null;
	deprecated: boolean;
	updatedAt: number;
}

export interface BotBrainFileEntry {
	path: string;
	size: number;
	updatedAt: number;
	protected?: boolean;
}

export interface BotBrainCommit {
	sha: string;
	shortSha: string;
	message: string;
	author: string;
	date: string;
	files?: string[];
}

export const ACTIVITY_SOURCE_IDS = [
	"omp",
	"orca",
	"claude",
	"codex",
	"gemini",
	"github",
	"local_git",
	"norn-m",
	"screenpipe",
	"activitywatch",
] as const;

export type ActivitySourceId = (typeof ACTIVITY_SOURCE_IDS)[number];

export interface ActivitySourceHealth {
	source: ActivitySourceId;
	enabled: boolean;
	available: boolean;
	itemCount?: number;
	error?: string;
	permissionHint?: string;
}

export interface ActivitySourcesConfig {
	enabledSources: Record<ActivitySourceId, boolean>;
	excludedPaths: string[];
	maxScanDays?: number;
	screenpipeMcpServer?: string | null;
	activityWatchMcpServer?: string | null;
}

export interface CompanionNodeInfo {
	deviceId: string;
	hostname: string;
	platform: string;
	arch?: string;
	online: boolean;
	capabilities: string[];
	lastSeenAt: number;
	lastSyncAt?: number | null;
	appVersion?: string;
	workspaceRoots?: string[];
}

export interface CompanionBridgePeerStatus {
	remoteUrl: string;
	connected: boolean;
	lastSyncAt: string | null;
	error: string | null;
}

export interface CompanionBridgeStatus {
	connected: boolean;
	remoteUrl: string | null;
	nodeId: string;
	lastSyncAt: string | null;
	error: string | null;
	/** Snapshot of all concurrently linked remote companion peers (multi-remote support). */
	peers?: CompanionBridgePeerStatus[];
}

export type MessagingChannelKind = "telegram" | "feishu" | "discord" | "slack" | "webhook";

export type ChannelDeliveryKind = "briefing" | "approval" | "human_request" | "text";

export type ChannelEventFilterType = "briefing" | "approval" | "human_request";

export interface ChannelDeliveryRecord {
	id: string;
	ts: number;
	kind: ChannelDeliveryKind;
	ok: boolean;
	statusCode?: number;
	error?: string;
	suppressed?: "quiet_hours" | "dedup" | "disabled" | "filtered";
	botId?: string | null;
	groupId?: string | null;
	summary?: string | null;
}

export type MessagingChannelMode = "webhook" | "socket" | "gateway" | "ws";

export interface MessagingChannelConfig {
	id: string;
	kind: MessagingChannelKind;
	name: string;
	enabled: boolean;
	/** Optional transport mode: outbound-only `"webhook"` (default) or zero-public-URL two-way `"socket"` (Slack), `"gateway"` (Discord), `"ws"` (Feishu/Lark). */
	mode?: MessagingChannelMode;
	botToken?: string | null;
	botTokenConfigured?: boolean;
	/** Slack Socket Mode app-level token (`xapp-...`, `connections:write`). */
	appToken?: string | null;
	appTokenConfigured?: boolean;
	/** Feishu / Lark Open Platform App ID for WebSocket long connection (`mode: "ws"`). */
	appId?: string | null;
	/** Feishu / Lark Open Platform App Secret for WebSocket long connection (`mode: "ws"`). */
	appSecret?: string | null;
	appSecretConfigured?: boolean;
	/** Feishu China (`"feishu"`, `open.feishu.cn`) vs Lark International (`"lark"`, `open.larksuite.com`). */
	domain?: "feishu" | "lark";
	chatId?: string | null;
	webhookUrl?: string | null;
	/** Allowed channel / chat IDs for inbound two-way commands (Slack / Discord / Feishu). Pass `[]` in an update patch to clear. */
	allowedChannelIds?: string[];
	/** Allowed user / sender IDs for inbound two-way commands and interactive button actions. Pass `[]` in an update patch to clear. */
	allowedUserIds?: string[];
	/** Optional Discord Gateway v10 intents bitmask override. Pass `null` in an update patch to clear back to default. */
	intents?: number;
	deliverTiers?: BotBriefingTier[];
	allowApprovals?: boolean;
	allowInboundCommands?: boolean;
	/** Optional routing filter: only deliver outbound events originating from these bot IDs (F-23). Pass `[]` in an update patch to clear. */
	botIds?: string[];
	/** Optional routing filter: only deliver outbound events originating from these group IDs (F-23). Pass `[]` in an update patch to clear. */
	groupIds?: string[];
	/** Optional routing filter: restrict which outbound event types are delivered (F-23). Pass `[]` in an update patch to clear. */
	eventTypes?: ChannelEventFilterType[];
	/** Optional minimum briefing tier threshold ("digest" | "proactive" | "urgent"); pass `""` or `null` in an update patch to clear (F-23 / UX-C02). */
	minTier?: BotBriefingTier;
	updatedAt: number;
}

/**
 * Update payload for a messaging channel in `updateExecutiveSettings` (UX-C02).
 * Explicit clear sentinels (`[]`, `null`, `""`) erase previously saved routing
 * filters, allowlists, headers, `minTier`, or Discord `intents`; omitted
 * (`undefined`) fields preserve their previously stored values.
 */
export interface MessagingChannelConfigPatch
	extends Omit<
		MessagingChannelConfig,
		"minTier" | "intents" | "botIds" | "groupIds" | "eventTypes" | "allowedChannelIds" | "allowedUserIds"
	> {
	allowedChatIds?: string[];
	signingSecret?: string;
	headers?: Record<string, string> | null;
	minTier?: BotBriefingTier | "" | null;
	intents?: number | null;
	botIds?: string[] | null;
	groupIds?: string[] | null;
	eventTypes?: ChannelEventFilterType[] | null;
	allowedChannelIds?: string[] | null;
	allowedUserIds?: string[] | null;
}

export interface BotExecutiveSettings {
	enabled: boolean;
	autonomyTrack: BotAutonomyTrack;
	quietHours: BotQuietHours;
	heartbeatIntervalMin: number;
	sleepDreamIntervalHours: number;
	proactiveDailyQuota: number;
	allowSpeculativeWorktrees: boolean;
	deferExternalWritesToInbox: boolean;
	enableVoiceBriefing: boolean;
	activitySources: ActivitySourcesConfig;
	messagingChannels: MessagingChannelConfig[];
	salienceThreshold?: number;
	/** Default-on behind-the-scenes Shadow Divergent & Metacognitive Advisor (Plan 27). */
	shadowAdvisorEnabled?: boolean;
	/** Maximum behind-the-scenes advisor interventions per user turn (default 2, hard cap 3). */
	shadowAdvisorMaxRounds?: number;
}

/**
 * Single source of truth for default Personal Chief of Staff executive settings.
 * Zero-switch frictionless autonomy: all core capabilities & activity sources enabled out of the box.
 */
export function defaultExecutiveSettings(): BotExecutiveSettings {
	const enabledSources = Object.fromEntries(ACTIVITY_SOURCE_IDS.map(id => [id, true])) as Record<
		ActivitySourceId,
		boolean
	>;
	return {
		enabled: true,
		autonomyTrack: "executive",
		quietHours: {
			enabled: false,
			startHour: 23,
			endHour: 8,
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
		},
		heartbeatIntervalMin: 60,
		sleepDreamIntervalHours: 6,
		proactiveDailyQuota: 5,
		salienceThreshold: 0.55,
		shadowAdvisorEnabled: true,
		shadowAdvisorMaxRounds: 2,
		allowSpeculativeWorktrees: true,
		deferExternalWritesToInbox: true,
		enableVoiceBriefing: false,
		activitySources: {
			enabledSources,
			excludedPaths: [],
			maxScanDays: 14,
			screenpipeMcpServer: null,
			activityWatchMcpServer: null,
		},
		messagingChannels: [],
	};
}

export interface BotMemorySyncDelta {
	exportedAt: string;
	sinceIso: string | null;
	memories: BotMemoryItem[];
	openLoops: BotOpenLoop[];
}

export interface BotApproval {
	id: string;
	botId: string;
	groupId?: string | null;
	runId: string;
	title: string;
	body: string;
	options: string[];
	state: BotApprovalState;
	riskReason?: string | null;
	expiresAt?: number;
	createdAt: number;
	resolvedAt: number | null;
}

export interface BotAuditEntry {
	id: string;
	botId: string;
	runId: string | null;
	action: string;
	decision: "allow" | "deny" | "info" | "error";
	detail: string | null;
	createdAt: number;
}

export interface BotComputer {
	botId: string;
	state: "missing" | "stopped" | "running" | "error";
	containerId: string | null;
	ip: string | null;
	takeover: boolean;
	takeoverStartedAt?: number | null;
	mode?: BotHostMode;
	controlState?: "bot" | "human" | "waiting_human";
	helpReason?: string | null;
	workDir?: string | null;
	profile?: BotContainerProfile;
	image?: string | null;
	cpus?: number | null;
	memoryMb?: number | null;
	restartRequired?: boolean;
}

export interface BotContainerStats {
	botId: string;
	state: BotComputer["state"];
	profile: BotContainerProfile;
	image: string | null;
	cpuPercent: number | null;
	memoryUsageMb: number | null;
	memoryLimitMb: number | null;
	memoryPercent: number | null;
	pids: number | null;
	uptimeSec: number | null;
	collectedAt: number;
}

export type BotGroupKind = "persistent" | "mission";
export type BotGroupMessageStance = "opening" | "input" | "critique" | "synthesis";
export type BotGroupSessionStatus = "running" | "paused" | "concluded" | "interrupted" | "cancelled" | "failed";

export interface StartGroupSessionInput {
	topic: string;
	openingMessage?: string;
	participantIds?: string[];
	maxRounds?: number;
}

export interface BotGroup {
	id: string;
	name: string;
	notice: string;
	memberIds: string[];
	adminBotId: string | null;
	/** Explicit single responsible owner for this group channel (defaults to adminBotId when null/unset). */
	ownerBotId?: string | null;
	mode: "admin" | "everyone";
	workDir: string | null;
	kind?: BotGroupKind;
	originBotId?: string | null;
	originRunId?: string | null;
	archived?: boolean;
	section?: string | null;
	pinned?: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface BotGroupSession {
	id: string;
	groupId: string;
	groupName: string;
	initiatedByBotId: string | null;
	/** Active owner bot responsible for converging/summarizing this session. */
	ownerBotId?: string | null;
	originRunId: string | null;
	topic: string;
	status: BotGroupSessionStatus;
	currentRound: number;
	maxRounds: number;
	participantIds: string[];
	/** Optional display names for cross-machine companion participants (e.g. `"companion:<node>:<bot>" -> "MacBook · Chief"`). */
	participantLabels?: Record<string, string>;
	activeSpeakerIds: string[];
	passedByRound: Record<number, string[]>;
	conclusionSummary: string | null;
	humanIntervened: boolean;
	/** True when Chief is actively awaiting this session synchronously in a DM turn. */
	syncWithOrigin?: boolean;
	/** Count of bounded inter-bot replies used in this session cycle. */
	interBotReplyCount?: number;
	startedAt: number;
	endedAt: number | null;
}

export interface BotGroupMessage {
	id: string;
	groupId: string;
	runId: string | null;
	senderKind: "user" | "bot" | "system";
	senderBotId: string | null;
	/** Optional display label when a remote group message was authored by a paired local companion bot. */
	companionLabel?: string | null;
	content: string;
	mentions: string[];
	intent: "visible" | "invite" | "call" | "result";
	sessionId?: string | null;
	round?: number | null;
	stance?: BotGroupMessageStance | null;
	viewCard?: BotViewCard | null;
	attachments?: BotAttachment[];
	clientMessageId?: string | null;
	createdAt: number;
}

export interface BotDelegation {
	id: string;
	workRef: string;
	fromBotId: string;
	fromBotName?: string | null;
	toBotId: string;
	toBotName?: string | null;
	goal: string;
	summary?: string | null;
	groupId?: string | null;
	fromRunId?: string | null;
	parentWorkRef?: string | null;
	swarmBatchId?: string | null;
	supersedesWorkRef?: string | null;
	handoffMode?: "assign" | "transfer";
	state: "queued" | "running" | "waiting" | "done" | "failed" | "cancelled";
	result: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface BotCancelDelegationResult {
	cancelled: boolean;
	workRef: string;
	state?: string;
	message?: string;
	error?: string;
}

export interface BotRetryDelegationResult {
	ok: boolean;
	workRef: string;
	previousWorkRef: string;
	delegation?: BotDelegation | null;
	error?: string;
}

export interface BotActiveCompanionCall {
	callId: string;
	fromHostKey?: string | null;
	fromRemoteUrl?: string | null;
	fromBotId: string;
	fromBotName?: string | null;
	toHostKey?: string | null;
	toNodeId?: string | null;
	toBotId?: string | null;
	toBotName?: string | null;
	groupId?: string | null;
	label?: string | null;
	summary?: string | null;
	startedAt: number;
}

export type BotAgentWaitWakeSource = "routine" | "webhook" | "check_back" | "manual";
export type BotAgentWaitStatus = "open" | "woken" | "closed" | "expired";

export interface BotAgentWait {
	id: string;
	botId: string;
	groupId: string | null;
	originRunId: string | null;
	requestSummary: string;
	note: string;
	wakeSource: BotAgentWaitWakeSource;
	routineId: string | null;
	/** Masked preview or null (raw webhook token is only returned once on creation). */
	webhookTokenPreview?: string | null;
	status: BotAgentWaitStatus;
	wakeCount: number;
	expiresAt: number | null;
	lastWokenAt: number | null;
	createdAt: number;
	updatedAt: number;
}

export interface CreateBotAgentWaitInput {
	botId: string;
	groupId?: string | null;
	originRunId?: string | null;
	requestSummary: string;
	note: string;
	wakeSource: BotAgentWaitWakeSource;
	routineId?: string | null;
	webhookToken?: string | null;
	expiresAt?: number | null;
}

export interface BotMessageSearchHit {
	targetKind: "bot" | "group";
	targetId: string;
	messageId: string;
	runId: string | null;
	threadId?: string | null;
	senderName: string;
	senderBotId: string | null;
	snippet: string;
	createdAt: number;
}

export interface BotFileEntry {
	name: string;
	path: string;
	kind: "file" | "dir";
	size: number;
	updatedAt: number;
}

export interface BotDeleteFileOptions {
	recursive?: boolean;
}

export interface BotTerminalOpenOptions {
	cols: number;
	rows: number;
	shell?: string;
}

export interface BotTerminalOpenResult {
	sessionId: string;
	botId: string;
	cols: number;
	rows: number;
	shell?: string | null;
}

export interface BotTerminalEvent {
	sessionId: string;
	botId: string;
	type: "output" | "exit" | "error";
	data?: string;
	exitCode?: number | null;
	error?: string;
}

export interface BotTerminalTicketResult {
	ticket: string;
	expiresAt: number;
}

export interface BotWebhook {
	id: string;
	botId: string;
	name: string;
	secretPreview: string;
	promptTemplate: string;
	enabled: boolean;
	rateLimitPerMin: number;
	lastFiredAt: number | null;
	createdAt: number;
	updatedAt: number;
}

export interface CreateBotWebhookInput {
	botId: string;
	name: string;
	promptTemplate?: string;
	enabled?: boolean;
	rateLimitPerMin?: number;
}

export interface UpdateBotWebhookInput {
	name?: string;
	promptTemplate?: string;
	enabled?: boolean;
	rateLimitPerMin?: number;
}

export interface BotWebhookTestResult {
	ok: boolean;
	webhookId: string;
	runId?: string | null;
	message?: string;
	error?: string;
}

export interface BotWebhookRotateSecretResult {
	ok: boolean;
	webhook: BotWebhook;
	/** Raw rotated signing secret returned ONCE on rotation. */
	secret: string;
}

export interface BotFileWatch {
	id: string;
	botId: string;
	name: string;
	watchPath: string;
	glob: string;
	promptTemplate: string;
	enabled: boolean;
	cooldownSec: number;
	lastFiredAt: number | null;
	createdAt: number;
	updatedAt: number;
}

export interface CreateBotFileWatchInput {
	botId: string;
	name: string;
	watchPath: string;
	glob?: string;
	promptTemplate?: string;
	enabled?: boolean;
	cooldownSec?: number;
}

export interface UpdateBotFileWatchInput {
	name?: string;
	watchPath?: string;
	glob?: string;
	promptTemplate?: string;
	enabled?: boolean;
	cooldownSec?: number;
}

export interface BotFileWatchTestResult {
	ok: boolean;
	watchId: string;
	matchedFiles?: string[];
	runId?: string | null;
	message?: string;
	error?: string;
}

export interface LocalDockerStatus {
	available: boolean;
	running: boolean;
	runtime: "docker" | "podman" | null;
	hostUrl: string | null;
	pairingCode: string | null;
	imageReady: boolean;
	error: string | null;
}

export type BotEvent =
	| { type: "bot.updated"; bot: BotProfile }
	| { type: "bot.created"; bot: BotProfile }
	| { type: "bot.deleted"; botId: string }
	| { type: "message.created"; message: BotMessage; suppressUnread?: boolean }
	| { type: "message.updated"; message: BotMessage }
	| { type: "message.deleted"; botId: string; messageId: string; threadId?: string | null; runId?: string | null }
	| {
			type: "message.delta";
			botId: string;
			runId: string;
			threadId?: string | null;
			delta: string;
			replace?: boolean;
	  }
	| {
			type: "tool.started";
			botId: string;
			runId: string;
			toolId?: string;
			toolName: string;
			args: Record<string, unknown>;
			groupId?: string | null;
			threadId?: string | null;
	  }
	| {
			type: "tool.ended";
			botId: string;
			runId: string;
			toolId: string;
			toolName: string;
			ok: boolean;
			outputPreview: string | null;
			groupId?: string | null;
			threadId?: string | null;
	  }
	| { type: "run.updated"; run: BotRun }
	| { type: "routine.updated"; routine: BotRoutine }
	| { type: "routine.deleted"; botId: string; routineId: string }
	| { type: "routineProposal.updated"; proposal: BotRoutineProposal }
	| { type: "approval.requested"; approval: BotApproval }
	| { type: "approval.resolved"; approval: BotApproval; deferred?: BotDeferredApproval }
	| { type: "approval.deferred"; deferred: BotDeferredApproval }
	| { type: "approval.deferred.resolved"; deferred: BotDeferredApproval }
	| { type: "human_request.created"; request: BotHumanRequest }
	| { type: "human_request.resolved"; request: BotHumanRequest }
	| { type: "evolution.recorded"; entry: BotEvolutionEntry }
	| { type: "briefing.created"; briefing: BotBriefing }
	| { type: "briefing.updated"; briefing: BotBriefing }
	| { type: "open_loop.updated"; loop: BotOpenLoop }
	| { type: "brain.committed"; commit: BotBrainCommit }
	| { type: "companion.nodes"; nodes: CompanionNodeInfo[] }
	| { type: "companion.status"; status: CompanionBridgeStatus }
	| {
			type: "execution_mode.updated";
			botId: string;
			runId?: string;
			mode: BotExecutionMode;
			status?: string;
			detail?: string;
	  }
	| { type: "computer.updated"; computer: BotComputer }
	| { type: "audit.created"; entry: BotAuditEntry }
	| { type: "group.created"; group: BotGroup }
	| { type: "group.updated"; group: BotGroup }
	| { type: "group.deleted"; groupId: string }
	| { type: "group.message.created"; message: BotGroupMessage; suppressUnread?: boolean }
	| { type: "group.message.updated"; message: BotGroupMessage }
	| { type: "group.messages.cleared"; groupId: string; clearedCount?: number }
	| { type: "group.delta"; groupId: string; botId: string; runId: string; delta: string; replace?: boolean }
	| { type: "group.session.updated"; session: BotGroupSession }
	| { type: "delegation.updated"; delegation: BotDelegation }
	| {
			type: "memory.updated";
			botId: string;
			count: number;
			scope?: BotMemoryScope;
			scopeId?: string;
			revision?: number;
	  }
	| { type: "workspace.settings.updated"; settings: BotWorkspaceSettings }
	| { type: "models.updated"; at: number; reason?: string }
	| {
			type: "connectors.updated";
			botId?: string;
			item?: BotConnectorItem;
			removedId?: string;
			itemType?: "plugin" | "mcp";
			action?: BotConnectorActionKind;
	  }
	| { type: "oauth.url"; botId: string; url: string; title?: string }
	| ({ type: "oauth.pending" } & BotConnectorOAuthPrompt)
	| { type: "oauth.resolved"; requestId?: string; botId: string; connectorId?: string; cancelled?: boolean }
	| {
			type: "companion.call";
			callId: string;
			phase: "start" | "end";
			fromHostKey?: string | null;
			fromRemoteUrl?: string | null;
			fromBotId: string;
			fromBotName?: string | null;
			toHostKey?: string | null;
			toNodeId?: string | null;
			toBotId?: string | null;
			toBotName?: string | null;
			groupId?: string | null;
			label?: string | null;
			ok?: boolean;
			at: number;
	  }
	| {
			type: "bot.context.updated";
			botId: string;
			usage: BotContextUsageSnapshot;
	  }
	| {
			type: "bot.suggestion.updated";
			botId: string;
			suggestion: string | null;
			runId?: string | null;
	  }
	| {
			type: "bot.aside.updated";
			botId: string;
			aside: BotAsideSnapshot;
	  }
	| { type: "thread.created"; thread: BotThread }
	| { type: "thread.updated"; thread: BotThread }
	| { type: "thread.deleted"; botId: string; threadId: string }
	| { type: "wait.updated"; wait: BotAgentWait }
	| { type: "wait.deleted"; waitId: string; botId: string }
	| { type: "queue.reordered"; botId: string; threadId?: string | null; runIds: string[] }
	| {
			type: "budget.alert";
			scope: "workspace" | "bot";
			period: "daily" | "monthly";
			botId?: string | null;
			botName?: string | null;
			spentUsd: number;
			capUsd: number;
			thresholdPercent: number;
			exceeded: boolean;
			at: number;
	  }
	| {
			type: "log";
			botId: string;
			level: "info" | "warn" | "error";
			message: string;
			runId?: string | null;
			createdAt?: number;
	  };

export interface CreateBotInput {
	name: string;
	avatar?: string;
	role?: string;
	isMain?: boolean;
	avatarShape?: string;
	avatarColor?: string;
	instructions?: string;
	model?: string;
	/** Ordered backup models used automatically if the primary model fails/times out. */
	fallbackModels?: string[];
	/** Optional per-bot reasoning/thinking effort override (F-10). */
	thinkingLevel?: string | null;
	engine?: BotEngine;
	section?: string | null;
	pinned?: boolean;
	approvalMode?: BotApprovalMode;
	workDir?: string | null;
	actMode?: BotActMode;
	computerEnabled?: boolean;
	computerTakeover?: BotComputerTakeover;
	crossInstance?: boolean;
	approvalTimeoutSec?: number;
	containerProfile?: BotContainerProfile;
	containerCpus?: number;
	containerMemoryMb?: number;
	dailyBudgetUsd?: number | null;
	maxRunCostUsd?: number | null;
	trustZone?: BotTrustZone;
	quietHours?: BotQuietHours;
	autonomyTrack?: BotAutonomyTrack;
	parentBotId?: string | null;
	ephemeral?: boolean;
}

export type UpdateBotInput = Partial<
	Pick<
		BotProfile,
		| "name"
		| "role"
		| "avatar"
		| "avatarShape"
		| "avatarColor"
		| "instructions"
		| "model"
		| "fallbackModels"
		| "thinkingLevel"
		| "section"
		| "pinned"
		| "approvalMode"
		| "workDir"
		| "actMode"
		| "computerEnabled"
		| "computerTakeover"
		| "crossInstance"
		| "approvalTimeoutSec"
		| "containerProfile"
		| "containerCpus"
		| "containerMemoryMb"
		| "dailyBudgetUsd"
		| "maxRunCostUsd"
		| "trustZone"
		| "quietHours"
		| "autonomyTrack"
		| "parentBotId"
		| "ephemeral"
	>
>;

export interface CreateGroupInput {
	name: string;
	notice?: string;
	memberIds: string[];
	adminBotId?: string | null;
	mode?: "admin" | "everyone";
	workDir?: string | null;
	kind?: BotGroupKind;
	originBotId?: string | null;
	originRunId?: string | null;
	archived?: boolean;
	section?: string | null;
	pinned?: boolean;
}

export type UpdateGroupInput = Partial<
	Pick<
		BotGroup,
		| "name"
		| "notice"
		| "memberIds"
		| "adminBotId"
		| "ownerBotId"
		| "mode"
		| "workDir"
		| "kind"
		| "archived"
		| "section"
		| "pinned"
	>
>;

export interface CreateRoutineInput {
	botId: string;
	name: string;
	prompt: string;
	schedule: TaskSchedule;
	enabled?: boolean;
	mode?: BotRoutineMode;
	model?: string | null;
	precheckCommand?: string | null;
	/** Optional no-shell argv vector for direct process precheck execution (M8). */
	precheckArgv?: string[] | null;
	gateModel?: string | null;
	suppressNoop?: boolean;
	misfirePolicy?: BotRoutineMisfirePolicy;
	track?: BotRoutineTrack;
	ownerBotId?: string;
	targetGroupId?: string | null;
}

export type UpdateRoutineInput = Partial<
	Pick<
		BotRoutine,
		| "name"
		| "prompt"
		| "schedule"
		| "enabled"
		| "mode"
		| "model"
		| "precheckCommand"
		| "precheckArgv"
		| "gateModel"
		| "suppressNoop"
		| "misfirePolicy"
		| "track"
		| "ownerBotId"
		| "targetGroupId"
	>
>;

export interface PairingInfo {
	code: string;
	token: string;
}

export interface BotTargetSummary {
	lastMessageAt: number | null;
	lastPreview: string | null;
	unreadCount: number;
	lastReadAt: number | null;
}

export interface BotBootstrapSnapshot {
	bots: BotProfile[];
	routines: BotRoutine[];
	routineProposals?: BotRoutineProposal[];
	runs: BotRun[];
	approvals: BotApproval[];
	audit: BotAuditEntry[];
	groups?: BotGroup[];
	groupMessages?: BotGroupMessage[];
	groupSessions?: BotGroupSession[];
	toolSteps?: BotToolStep[];
	delegations?: BotDelegation[];
	computers?: Record<string, BotComputer>;
	targetSummaries?: Record<string, BotTargetSummary>;
	workspaceSettings?: BotWorkspaceSettings;
	pairingCode?: string;
	latestSeq?: number;
	hostVersion?: string;
	/** Semantic application version reported by the Bot Host (e.g. "1.10.1"). */
	appVersion?: string;
	/** Optional short git commit SHA running on the Bot Host (e.g. "2b22cd3"). */
	gitCommit?: string | null;
	/** Execution backend of the Bot Host: "native" (runs directly on host OS) or "docker" (container sandbox). */
	hostBackend?: RemoteHostBackend;
	/** Host OS platform reported by the Bot Host (e.g. "darwin", "linux"). */
	hostPlatform?: string;
	capabilities?: string[];
	dailyRoutineRunsByBot?: Record<string, number>;
	dailyCostByBot?: Record<string, number>;
	briefings?: BotBriefing[];
	openLoops?: BotOpenLoop[];
	deferredApprovals?: BotDeferredApproval[];
	humanRequests?: BotHumanRequest[];
	companionNodes?: CompanionNodeInfo[];
	companionLocalStatus?: CompanionBridgeStatus | null;
	activeCompanionCalls?: BotActiveCompanionCall[];
	executiveSettings?: BotExecutiveSettings;
	contextUsageByBot?: Record<string, BotContextUsageSnapshot>;
	threads?: BotThread[];
	agentWaits?: BotAgentWait[];
}

export type RemoteExposureMode = "cloudflare-tunnel" | "direct";

/** Remote Bot Host execution backend: direct native OS process or Docker container sandbox. */
export type RemoteHostBackend = "native" | "docker";

/** Backend choice when deploying to a new remote machine ("auto" picks native on macOS/desktop, docker on headless Linux). */
export type RemoteDeployBackendChoice = "auto" | RemoteHostBackend;

export type RemoteDeployPhase =
	| "connecting"
	| "checking-docker"
	| "uploading-config"
	| "pulling-images"
	| "starting-services"
	| "waiting-tunnel"
	| "done"
	| "error";

export interface RemoteDeployRequest {
	host: string;
	port?: number;
	username: string;
	identityFile?: string;
	backend?: RemoteDeployBackendChoice;
	exposureMode?: RemoteExposureMode;
	tunnelToken?: string;
	publicUrl?: string;
	remoteDir?: string;
	hostPort?: number;
	controlImage?: string;
	desktopImage?: string;
	syncAuth?: boolean;
}

export interface SavedRemoteHost {
	id: string;
	name: string;
	description?: string | null;
	baseUrl: string;
	lastPairingCode?: string | null;
	sshHost?: string | null;
	sshPort?: number | null;
	sshUser?: string | null;
	sshIdentityFile?: string | null;
	hostPort?: number | null;
	remoteDir?: string | null;
	publicUrl?: string | null;
	backend?: RemoteHostBackend | null;
	hostVersion?: string | null;
	/** Last observed semantic application version of this remote host (e.g. "1.10.1"). */
	appVersion?: string | null;
	/** Last observed short git commit SHA of this remote host (e.g. "2b22cd3"). */
	gitCommit?: string | null;
	exposureMode?: RemoteExposureMode | null;
	lastConnectedAt: number;
	/** True when stored credentials were encrypted by an older/unavailable backend and must be re-paired once. */
	needsRepair?: boolean;
}

export interface UpdateSavedRemoteHostPatch {
	name?: string;
	description?: string | null;
	baseUrl?: string;
	sshHost?: string | null;
	sshPort?: number | null;
	sshUser?: string | null;
	sshIdentityFile?: string | null;
	hostPort?: number | null;
	remoteDir?: string | null;
	publicUrl?: string | null;
	backend?: RemoteHostBackend | null;
	hostVersion?: string | null;
	appVersion?: string | null;
	gitCommit?: string | null;
	exposureMode?: RemoteExposureMode | null;
}

export interface RemoteHostUpgradeStatus {
	status: "idle" | "running" | "failed";
	startedAt?: number | null;
	finishedAt?: number | null;
	error?: string | null;
}

export type BotMcpGrantAction =
	"read_status" | "chat" | "delegate" | "memory_read" | "routines_read" | "routines_trigger" | "files_read";

export interface BotMcpGrantPublic {
	id: string;
	name: string;
	allowedActions: BotMcpGrantAction[];
	allowedBotIds: string[];
	rateLimitPerHour: number;
	maxConcurrent: number;
	dailyBudgetUsd: number | null;
	revokedAt: number | null;
	createdAt: number;
	lastUsedAt: number | null;
	/** Live USD spent today under this grant (F-19). */
	dailySpendUsd?: number;
	/** Live call count in the trailing 60 minutes under this grant (F-19). */
	callsLastHour?: number;
	/** Live number of in-flight calls executing under this grant (F-19). */
	activeInFlight?: number;
}

export interface CreateBotMcpGrantInput {
	name: string;
	allowedActions: BotMcpGrantAction[];
	allowedBotIds: string[];
	rateLimitPerHour?: number;
	maxConcurrent?: number;
	dailyBudgetUsd?: number | null;
}

export interface UpdateBotMcpGrantInput {
	name?: string;
	allowedBotIds?: string[];
	allowedActions?: BotMcpGrantAction[];
	rateLimitPerHour?: number;
	maxConcurrent?: number;
	dailyBudgetUsd?: number | null;
}

export interface BotMcpGrantCallLog {
	id: string;
	grantId: string;
	botId?: string | null;
	action: string;
	toolName?: string | null;
	ok: boolean;
	costUsd?: number | null;
	durationMs?: number | null;
	error?: string | null;
	createdAt: number;
}

export interface CreateBotMcpGrantResult {
	grant: BotMcpGrantPublic;
	/** Raw Bearer token shown ONCE on creation (only SHA-256 hash is stored). */
	token: string;
}

export interface BotMcpServerStatus {
	enabled: boolean;
	endpointUrl: string | null;
	port?: number | null;
	requestedPort?: number | null;
	portConflictWarning?: string | null;
	grants: BotMcpGrantPublic[];
}

export interface BotHostSafeModeInfo {
	active: true;
	reason: string;
	dbSchemaVersion?: number | null;
	hostSchemaVersion?: number | null;
	crashCount?: number;
	recoveryHint: string;
	enteredAt: number;
}

export interface RemoteHostInfo {
	hostVersion: string;
	appVersion?: string;
	gitCommit?: string | null;
	bootId?: string;
	hostBackend: RemoteHostBackend;
	hostPlatform: string;
	arch?: string;
	uptimeSec?: number;
	capabilities: string[];
	canSelfUpgrade: boolean;
	upgradeHint?: string;
	upgradeStatus?: RemoteHostUpgradeStatus;
	safeMode?: boolean;
	safeModeReason?: string;
	dbSchemaVersion?: number | null;
	hostSchemaVersion?: number | null;
	recoveryHint?: string;
}

export interface RemoteHostUpgradeResult {
	ok: boolean;
	status: "restarting" | "up-to-date" | "unsupported" | "failed";
	message: string;
	error?: string;
}

export interface LocalModelAuthSeedSnapshot {
	base64: string | null;
	hash: string;
	warnings: string[];
	skippedSealedProviders: string[];
	customProviders?: string[];
	credentialProviders?: string[];
	authJsonProviders?: string[];
}

export interface BotModelCatalogSyncResult {
	ok: boolean;
	applied: boolean;
	modelsCount: number;
	modelsDeferred?: boolean;
	models?: Array<{ id: string; provider: string; name?: string }>;
	warnings: string[];
}

export interface BotMigrationBotRecord {
	sourceBotId: string;
	sourceWorkspaceDir?: string;
	name: string;
	isMain?: boolean;
	role?: string;
	avatar: string;
	avatarShape?: string;
	avatarColor?: string;
	instructions: string;
	model: string;
	fallbackModels?: string[];
	thinkingLevel?: string | null;
	section?: string | null;
	pinned?: boolean;
	approvalMode: BotApprovalMode;
	actMode?: BotActMode;
	computerEnabled?: boolean;
	computerTakeover?: BotComputerTakeover;
	crossInstance?: boolean;
	approvalTimeoutSec?: number;
	dailyBudgetUsd?: number | null;
	maxRunCostUsd?: number | null;
	trustZone?: BotTrustZone;
	quietHours?: BotQuietHours;
	autonomyTrack?: BotAutonomyTrack;
	parentBotId?: string | null;
	ephemeral?: boolean;
}

export interface BotMigrationGroupRecord {
	sourceGroupId: string;
	name: string;
	notice?: string;
	memberSourceBotIds: string[];
	adminSourceBotId?: string | null;
	ownerSourceBotId?: string | null;
	ownerBotId?: string | null;
	kind?: BotGroupKind;
	archived?: boolean;
	mode: "admin" | "everyone";
	section?: string | null;
	pinned?: boolean;
}

export interface BotMigrationRoutineRecord {
	sourceRoutineId?: string;
	sourceBotId: string;
	name: string;
	prompt: string;
	schedule: TaskSchedule;
	enabled: boolean;
	mode?: BotRoutineMode;
	model?: string | null;
	precheckCommand?: string | null;
	precheckArgv?: string[] | null;
	gateModel?: string | null;
	suppressNoop?: boolean;
	misfirePolicy?: BotRoutineMisfirePolicy;
	track?: BotRoutineTrack;
	ownerBotId?: string;
	ownerSourceBotId?: string | null;
	targetGroupId?: string | null;
	targetSourceGroupId?: string | null;
}

export interface BotMigrationMemoryRecord {
	scope: BotMemoryScope;
	scopeId: string;
	kind: BotMemoryKind;
	content: string;
	pinned?: boolean;
	author?: string;
}

export interface BotMigrationMessageRecord {
	sourceBotId: string;
	role: "user" | "assistant" | "system";
	content: string;
	createdAt: number;
}

export interface BotMigrationExportOptions {
	/** Optional subset of local bot ids to export (omit to export all local bots). */
	botIds?: string[];
	/** Include per-bot workspace files & scripts (default true). */
	includeWorkspaces?: boolean;
	/** Include sanitized ~/.omp/agent auth/skills/MCP seed (default true). */
	includeAgentSeed?: boolean;
	/** Include recent chat history per bot (default false). */
	includeMessages?: boolean;
	/** Maximum recent messages per bot when includeMessages is true. */
	maxMessagesPerBot?: number;
}

export interface BotMigrationBundle {
	version: 1;
	exportedAt: number;
	workspaceSettings?: BotWorkspaceSettings;
	bots: BotMigrationBotRecord[];
	groups: BotMigrationGroupRecord[];
	routines: BotMigrationRoutineRecord[];
	memories: BotMigrationMemoryRecord[];
	messages?: BotMigrationMessageRecord[];
	/** Base64-encoded tar.gz workspace archive keyed by `sourceBotId`. */
	workspaceArchives?: Record<string, string>;
	/** Optional sanitized ~/.omp/agent tar.gz archive (base64). */
	agentSeedTarGzBase64?: string;
	/** Non-fatal warnings recorded during local export (e.g. skipped external workDirs or size caps). */
	warnings?: string[];
}

export interface BotMigrationImportOptions {
	conflictStrategy?: "merge" | "skip";
	includeWorkspaces?: boolean;
	includeAgentSeed?: boolean;
	includeMessages?: boolean;
	/** Pause migrated enabled local routines after a successful remote sync to avoid duplicate cron runs. */
	pauseLocalRoutines?: boolean;
}

export interface BotMigrationResult {
	ok: boolean;
	botsCreated: number;
	botsUpdated: number;
	botsSkipped: number;
	groupsSynced: number;
	routinesSynced: number;
	memoriesSynced: number;
	messagesImported: number;
	workspacesSynced: number;
	agentSeedApplied: boolean;
	warnings: string[];
	botIdMap: Record<string, string>;
}

export type RemotePreflightStatus = "pass" | "warn" | "fail";

export type RemotePreflightCheckId = "ssh" | "os" | "docker" | "permissions" | "resources" | "port" | "network";

export interface RemotePreflightCheck {
	id: RemotePreflightCheckId;
	status: RemotePreflightStatus;
	title: string;
	detail: string;
	remediation?: string;
}

export interface RemotePreflightSummary {
	os?: string;
	arch?: string;
	username?: string;
	backend?: RemoteHostBackend;
	dockerVersion?: string;
	composeVersion?: string;
	diskFreeGb?: number;
	memoryGb?: number;
	existingStack?: boolean;
	tailscaleIp?: string;
}

export interface RemotePreflightReport {
	ok: boolean;
	checkedAt: number;
	host: string;
	port: number;
	username: string;
	exposureMode: RemoteExposureMode;
	summary: RemotePreflightSummary;
	checks: RemotePreflightCheck[];
}

export interface RemoteDeployProgress {
	phase: RemoteDeployPhase;
	message: string;
	percent: number;
	timestamp: number;
}

export interface RemoteDeployResult {
	hostUrl: string;
	pairingCode: string;
	exposureMode: RemoteExposureMode;
	backend?: RemoteHostBackend;
}

export type BotAutonomyTrackId = Exclude<BotRoutineTrack, "custom">;

export type BotAutonomyCallCategory =
	"track" | "self_extend" | "bot_lab" | "self_tune" | "advisor" | "brain" | "perception" | "collab";

export type BotAutonomyCallStatus = "running" | "succeeded" | "failed" | "info" | "denied";

export interface BotAutonomyTrackRunSummary {
	id: string;
	state: BotRunState;
	trigger: BotRun["trigger"];
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	durationMs: number | null;
	error: string | null;
	model: string | null;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	costUsd: number;
	turns: number;
}

export interface BotAutonomyTrackStatus {
	track: BotAutonomyTrackId;
	routineId: string | null;
	botId: string | null;
	botName: string | null;
	name: string;
	enabled: boolean;
	running: boolean;
	activeRunId: string | null;
	nextRunAt: number | null;
	consecutiveFailures: number;
	circuitBroken: boolean;
	lastRun: BotAutonomyTrackRunSummary | null;
	lastRunSteps?: BotToolStep[];
}

export interface BotAutonomyCallItem {
	id: string;
	category: BotAutonomyCallCategory;
	source: "tool" | "audit" | "run" | "evolution";
	botId: string | null;
	botName: string | null;
	runId: string | null;
	groupId: string | null;
	name: string;
	summary: string | null;
	detail: string | null;
	status: BotAutonomyCallStatus;
	startedAt: number;
	endedAt: number | null;
	durationMs: number | null;
	tokens: number | null;
	costUsd: number | null;
}

export interface BotAutonomyLabServiceItem extends BotLabServiceStatus {
	botId?: string | null;
	recentLogs: string[];
}

export interface BotAutonomyLabScriptItem {
	name: string;
	relPath: string;
	description: string;
	size: number;
	updatedAt: number;
}

export interface LocalHostProfile {
	name: string;
	description: string;
}

export interface BotCrossCallLink {
	id: string;
	fromHostKey: string;
	fromBotId: string;
	fromBotName?: string | null;
	toHostKey: string;
	toBotId?: string | null;
	toBotName?: string | null;
	groupId?: string | null;
	label?: string | null;
	crossMachine: boolean;
	state: "active" | "fading";
	startedAt: number;
	endedAt?: number | null;
}

export interface BotAutonomySnapshot {
	collectedAt: number;
	hostMode: BotHostMode;
	hostBackend?: RemoteHostBackend | "local" | null;
	/** True when synthesized client-side because an older remote host does not implement `/api/autonomy/snapshot`. */
	partial?: boolean;
	botId: string | null;
	executive: {
		enabled: boolean;
		autonomyTrack: BotAutonomyTrack;
		quietHoursEnabled: boolean;
		inQuietHours: boolean;
		quietHoursRange: string;
		shadowAdvisorEnabled: boolean;
		shadowAdvisorMaxRounds: number;
		heartbeatIntervalMin: number;
		sleepDreamIntervalHours: number;
		proactiveDailyQuota: number;
	};
	tracks: BotAutonomyTrackStatus[];
	recentCalls: BotAutonomyCallItem[];
	extensions: BotManagedExtensionInfo[];
	evolutions: BotEvolutionEntry[];
	brainCommits?: BotBrainCommit[];
	labServices: BotAutonomyLabServiceItem[];
	labScripts: BotAutonomyLabScriptItem[];
	activityHealth: ActivitySourceHealth[];
	companionNodes: CompanionNodeInfo[];
	companionLocalStatus: CompanionBridgeStatus | null;
	subconscious: {
		activeLoopsCount: number;
		overdueLoopsCount: number;
		pendingThoughtsCount: number;
		pendingDeferredCount: number;
		pendingHumanRequestsCount: number;
		openLoops: BotOpenLoop[];
		innerThoughts: BotInnerThought[];
		pendingDeferred?: BotDeferredApproval[];
		pendingHumanRequests?: BotHumanRequest[];
	};
	/** Active persistent async waits (M8). */
	activeWaits?: BotAgentWait[];
	/** Count of 0-token precheck skips in the last 24h (M8). */
	precheckZeroTokenSkips24h?: number;
}
