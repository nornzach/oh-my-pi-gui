export type ActivitySourceId =
	"omp" | "claude" | "codex" | "orca" | "gemini" | "github" | "local_git" | "screenpipe" | "activitywatch";

export const ALL_ACTIVITY_SOURCES: readonly ActivitySourceId[] = [
	"omp",
	"claude",
	"codex",
	"orca",
	"gemini",
	"github",
	"local_git",
	"screenpipe",
	"activitywatch",
];

export interface ActivityItem {
	source: ActivitySourceId;
	id: string;
	title: string;
	summary: string;
	cwd?: string;
	project?: string;
	timestamp: string;
	updatedAt: string;
	metadata?: Record<string, unknown>;
}

export interface ActivityDetailEntry {
	role: string;
	text: string;
	timestamp?: string;
}

export interface ActivityDetail extends ActivityItem {
	content: string;
	entries?: ActivityDetailEntry[];
}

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
	registeredWorkspaces?: string[];
	screenpipeUrl?: string;
	activityWatchUrl?: string;
	orcaRoot?: string;
	claudeRoot?: string;
	codexRoot?: string;
	geminiRoot?: string;
	ompAgentDir?: string;
	ompStatsDbPath?: string;
}

export type ActivitySourcesConfigPatch = Partial<Omit<ActivitySourcesConfig, "enabledSources">> & {
	enabledSources?: Partial<Record<ActivitySourceId, boolean>>;
};

export interface ActivityStatsSummary {
	totalSessions?: number;
	totalMessages?: number;
	topModels?: Array<{ model: string; count: number }>;
	errorCount?: number;
}

export interface ActivityDigest {
	generatedAt: string;
	since?: string;
	items: ActivityItem[];
	bySource: Partial<Record<ActivitySourceId, number>>;
	succeededSources?: ActivitySourceId[];
	failedSources?: ActivitySourceId[];
	statsSummary?: ActivityStatsSummary;
	warnings: string[];
}

export interface ActivityReadOptions {
	sinceMs?: number;
	limit?: number;
}

export interface ActivityDigestOptions {
	since?: string;
	sources?: ActivitySourceId[];
	limitPerSource?: number;
	maxTotalItems?: number;
}

export interface ActivityReaderResult {
	items: ActivityItem[];
	warnings: string[];
	statsSummary?: ActivityStatsSummary;
	health: ActivitySourceHealth;
}

export const DEFAULT_ENABLED_SOURCES: Readonly<Record<ActivitySourceId, boolean>> = {
	omp: true,
	claude: true,
	codex: true,
	orca: true,
	gemini: true,
	github: true,
	local_git: true,
	screenpipe: false,
	activitywatch: false,
};

export function createDefaultActivitySourcesConfig(patch?: ActivitySourcesConfigPatch): ActivitySourcesConfig {
	return {
		enabledSources: {
			...DEFAULT_ENABLED_SOURCES,
			...(patch?.enabledSources ?? {}),
		},
		excludedPaths: [...(patch?.excludedPaths ?? [])],
		...(patch?.registeredWorkspaces !== undefined ? { registeredWorkspaces: [...patch.registeredWorkspaces] } : {}),
		...(patch?.screenpipeUrl !== undefined ? { screenpipeUrl: patch.screenpipeUrl } : {}),
		...(patch?.activityWatchUrl !== undefined ? { activityWatchUrl: patch.activityWatchUrl } : {}),
		...(patch?.orcaRoot !== undefined ? { orcaRoot: patch.orcaRoot } : {}),
		...(patch?.claudeRoot !== undefined ? { claudeRoot: patch.claudeRoot } : {}),
		...(patch?.codexRoot !== undefined ? { codexRoot: patch.codexRoot } : {}),
		...(patch?.geminiRoot !== undefined ? { geminiRoot: patch.geminiRoot } : {}),
		...(patch?.ompAgentDir !== undefined ? { ompAgentDir: patch.ompAgentDir } : {}),
		...(patch?.ompStatsDbPath !== undefined ? { ompStatsDbPath: patch.ompStatsDbPath } : {}),
	};
}
