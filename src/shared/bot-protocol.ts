import type { TaskSchedule } from "./scheduler-types";

export type BotEngine = "omp";
export type BotHostMode = "local" | "local-docker" | "remote";
export type BotGlobalApprovalPolicy = "smart-auto" | "full-auto" | "ask";
export type BotApprovalMode = "inherit" | "smart-auto" | "workspace-auto" | "full-auto" | "ask";
export type BotDelegationDisplayMode = "compact" | "detailed" | "hidden";
export interface BotWorkspaceSettings {
	defaultApprovalMode: BotGlobalApprovalPolicy;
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
	createdAt: number;
	updatedAt: number;
}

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

export interface BotMessage {
	id: string;
	botId: string;
	runId: string | null;
	role: "user" | "assistant" | "system";
	content: string;
	source?: "chat" | "routine" | "manual" | "handoff";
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
	gateModel?: string | null;
	suppressNoop?: boolean;
	misfirePolicy?: BotRoutineMisfirePolicy;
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
	createdAt: number;
	resolvedAt: number | null;
	resultRoutineId: string | null;
	error: string | null;
}

export interface BotRun {
	id: string;
	botId: string;
	groupId?: string | null;
	routineId: string | null;
	trigger: "message" | "routine" | "manual";
	state: BotRunState;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	error: string | null;
	retryAttempt?: number | null;
	retryMaxAttempts?: number | null;
	retryReason?: string | null;
	model?: string | null;
	provider?: string | null;
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	costUsd?: number;
	turns?: number;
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

export interface BotMemoryItem {
	id: string;
	scope: BotMemoryScope;
	scopeId: string;
	content: string;
	kind: BotMemoryKind;
	pinned: boolean;
	author: string;
	sourceRunId?: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface CreateBotMemoryInput {
	scope: BotMemoryScope;
	scopeId: string;
	content: string;
	kind?: BotMemoryKind;
	pinned?: boolean;
	author?: string;
	sourceRunId?: string | null;
}

export interface UpdateBotMemoryInput {
	content?: string;
	kind?: BotMemoryKind;
	pinned?: boolean;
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

export interface BotGroup {
	id: string;
	name: string;
	notice: string;
	memberIds: string[];
	adminBotId: string | null;
	mode: "admin" | "everyone";
	workDir: string | null;
	section?: string | null;
	pinned?: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface BotGroupMessage {
	id: string;
	groupId: string;
	runId: string | null;
	senderKind: "user" | "bot" | "system";
	senderBotId: string | null;
	content: string;
	mentions: string[];
	intent: "visible" | "invite" | "call" | "result";
	viewCard?: BotViewCard | null;
	attachments?: BotAttachment[];
	clientMessageId?: string | null;
	createdAt: number;
}

export interface BotDelegation {
	id: string;
	workRef: string;
	fromBotId: string;
	toBotId: string;
	goal: string;
	summary?: string | null;
	groupId?: string | null;
	fromRunId?: string | null;
	parentWorkRef?: string | null;
	state: "queued" | "running" | "waiting" | "done" | "failed" | "cancelled";
	result: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface BotMessageSearchHit {
	targetKind: "bot" | "group";
	targetId: string;
	messageId: string;
	runId: string | null;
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
	| { type: "message.created"; message: BotMessage }
	| { type: "message.updated"; message: BotMessage }
	| { type: "message.delta"; botId: string; runId: string; delta: string }
	| {
			type: "tool.started";
			botId: string;
			runId: string;
			toolId?: string;
			toolName: string;
			args: Record<string, unknown>;
			groupId?: string | null;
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
	  }
	| { type: "run.updated"; run: BotRun }
	| { type: "routine.updated"; routine: BotRoutine }
	| { type: "routine.deleted"; botId: string; routineId: string }
	| { type: "routineProposal.updated"; proposal: BotRoutineProposal }
	| { type: "approval.requested"; approval: BotApproval }
	| { type: "approval.resolved"; approval: BotApproval }
	| { type: "computer.updated"; computer: BotComputer }
	| { type: "audit.created"; entry: BotAuditEntry }
	| { type: "group.created"; group: BotGroup }
	| { type: "group.updated"; group: BotGroup }
	| { type: "group.deleted"; groupId: string }
	| { type: "group.message.created"; message: BotGroupMessage }
	| { type: "group.message.updated"; message: BotGroupMessage }
	| { type: "group.delta"; groupId: string; botId: string; runId: string; delta: string }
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
	>
>;

export interface CreateGroupInput {
	name: string;
	notice?: string;
	memberIds: string[];
	adminBotId?: string | null;
	mode?: "admin" | "everyone";
	workDir?: string | null;
	section?: string | null;
	pinned?: boolean;
}

export type UpdateGroupInput = Partial<
	Pick<BotGroup, "name" | "notice" | "memberIds" | "adminBotId" | "mode" | "workDir" | "section" | "pinned">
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
	gateModel?: string | null;
	suppressNoop?: boolean;
	misfirePolicy?: BotRoutineMisfirePolicy;
}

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
	toolSteps?: BotToolStep[];
	delegations?: BotDelegation[];
	computers?: Record<string, BotComputer>;
	targetSummaries?: Record<string, BotTargetSummary>;
	workspaceSettings?: BotWorkspaceSettings;
	pairingCode?: string;
	latestSeq?: number;
	hostVersion?: string;
	capabilities?: string[];
	dailyRoutineRunsByBot?: Record<string, number>;
	dailyCostByBot?: Record<string, number>;
}

export type RemoteExposureMode = "cloudflare-tunnel" | "direct";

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
	baseUrl: string;
	lastPairingCode?: string | null;
	sshHost?: string | null;
	sshPort?: number | null;
	sshUser?: string | null;
	exposureMode?: RemoteExposureMode | null;
	lastConnectedAt: number;
	/** True when stored credentials were encrypted by an older/unavailable backend and must be re-paired once. */
	needsRepair?: boolean;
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
}
