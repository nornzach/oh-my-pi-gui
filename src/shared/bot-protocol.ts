import type { TaskSchedule } from "./scheduler-types";

export type BotEngine = "omp";
export type BotHostMode = "local" | "local-docker" | "remote";
export type BotApprovalMode = "ask" | "workspace-auto" | "full-auto";
export type BotActMode = "auto" | "on" | "off";
export type BotComputerTakeover = "fallback" | "foreground" | "always" | "refuse";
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
	createdAt: number;
	updatedAt: number;
}

export interface BotViewCard {
	id: string;
	title?: string;
	kind: "metrics" | "table" | "progress" | "callout" | "options" | "confirm";
	data: Record<string, unknown>;
	state?: "pending" | "answered" | "dismissed";
	answer?: string;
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

export interface BotRoutine {
	id: string;
	botId: string;
	name: string;
	prompt: string;
	schedule: TaskSchedule;
	enabled: boolean;
	nextRunAt: number | null;
	consecutiveFailures?: number;
	createdAt: number;
	updatedAt: number;
}

export type BotRoutineProposalAction = "create" | "update" | "pause" | "resume" | "delete" | "run_now";
export type BotRoutineProposalState = "pending" | "applied" | "denied" | "failed";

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
	expiresAt?: number;
	createdAt: number;
	resolvedAt: number | null;
}

export interface BotAuditEntry {
	id: string;
	botId: string;
	runId: string | null;
	action: string;
	decision: "allow" | "deny" | "info";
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
	createdAt: number;
}

export interface BotDelegation {
	id: string;
	workRef: string;
	fromBotId: string;
	toBotId: string;
	goal: string;
	state: "queued" | "running" | "waiting" | "done" | "failed" | "cancelled";
	result: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface BotFileEntry {
	name: string;
	path: string;
	kind: "file" | "dir";
	size: number;
	updatedAt: number;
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
	| { type: "group.delta"; groupId: string; botId: string; runId: string; delta: string }
	| { type: "delegation.updated"; delegation: BotDelegation }
	| { type: "memory.updated"; botId: string; count: number }
	| { type: "log"; botId: string; level: "info" | "warn" | "error"; message: string };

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
}

export interface PairingInfo {
	code: string;
	token: string;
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
	controlImage?: string;
	desktopImage?: string;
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
