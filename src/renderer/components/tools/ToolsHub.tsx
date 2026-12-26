import {
	Activity,
	ArrowLeft,
	BarChart3,
	Bot,
	Brain,
	Bug,
	CalendarClock,
	ChevronRight,
	CircleGauge,
	ClipboardCheck,
	Clock3,
	Code2,
	Command,
	Cpu,
	Database,
	Download,
	Eraser,
	Files,
	FileText,
	FlaskConical,
	FolderOpen,
	FolderTree,
	GitBranch,
	GitCompareArrows,
	GitPullRequest,
	Globe,
	KeyRound,
	Layers,
	ListChecks,
	type LucideIcon,
	Maximize2,
	MessageSquareWarning,
	Mic,
	Monitor,
	Network,
	Pin,
	Puzzle,
	Radio,
	RefreshCw,
	Repeat2,
	Rocket,
	Scissors,
	Search,
	Server,
	Settings,
	Share2,
	ShieldCheck,
	Sparkles,
	SquareTerminal,
	TestTube2,
	Users,
	Video,
	Workflow,
	Wrench,
	Zap,
} from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { prefillComposer } from "../../lib/command-registry";
import { cx } from "../../lib/format";
import { translate, useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { isRecording, subscribeRecording, toggleRecording } from "../../lib/recording";
import { openHandoffDialog } from "../../stores/fork-handoff";
import { useModelStore } from "../../stores/model";
import { useSchedulerStore } from "../../stores/scheduler";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { useToolsHubStore } from "../../stores/tools-hub";
import { CHAT_PANEL_TABS, type PanelTab, useUiStore } from "../../stores/ui";

type ToolCategoryId =
	"models" | "workspace" | "collaboration" | "observability" | "automation" | "extensions" | "system";

interface ToolCategory {
	id: ToolCategoryId;
	titleKey: string;
	descriptionKey: string;
	icon: LucideIcon;
}

interface ToolFeature {
	id: string;
	titleKey: string;
	descriptionKey: string;
	icon: LucideIcon;
	category: ToolCategoryId;
	keywords?: string;
	action: () => void;
	status?: "ready" | "setup" | "active" | "off";
	command?: boolean;
}

const CATEGORIES: ToolCategory[] = [
	{ id: "models", titleKey: "toolsHub.category.models", descriptionKey: "toolsHub.category.modelsDesc", icon: Cpu },
	{
		id: "workspace",
		titleKey: "toolsHub.category.workspace",
		descriptionKey: "toolsHub.category.workspaceDesc",
		icon: FolderTree,
	},
	{
		id: "collaboration",
		titleKey: "toolsHub.category.collaboration",
		descriptionKey: "toolsHub.category.collaborationDesc",
		icon: Users,
	},
	{
		id: "observability",
		titleKey: "toolsHub.category.observability",
		descriptionKey: "toolsHub.category.observabilityDesc",
		icon: BarChart3,
	},
	{
		id: "automation",
		titleKey: "toolsHub.category.automation",
		descriptionKey: "toolsHub.category.automationDesc",
		icon: Workflow,
	},
	{
		id: "extensions",
		titleKey: "toolsHub.category.extensions",
		descriptionKey: "toolsHub.category.extensionsDesc",
		icon: Puzzle,
	},
	{ id: "system", titleKey: "toolsHub.category.system", descriptionKey: "toolsHub.category.systemDesc", icon: Wrench },
];

function activeTabSnapshot() {
	const state = useTabsStore.getState();
	return state.tabs.find(tab => tab.id === state.activeTabId) ?? null;
}

function openPanel(tab: PanelTab): void {
	const current = activeTabSnapshot();
	if (!current || (current.kind === "chat" && !CHAT_PANEL_TABS.has(tab))) {
		toast({ variant: "info", message: translate("common.notConnected") });
		return;
	}
	useUiStore.getState().returnToConversation();
	useUiStore.getState().setPanelTab(tab);
}

function openWorkspaceChanges(): void {
	const current = activeTabSnapshot();
	if (!current || current.kind === "chat") {
		toast({ variant: "info", message: translate("common.notConnected") });
		return;
	}
	useUiStore.getState().returnToConversation();
	useUiStore.getState().openChanges("repository");
}

function runCommand(command: string): () => void {
	return () => {
		if (!activeTabSnapshot()) {
			toast({ variant: "info", message: translate("common.notConnected") });
			return;
		}
		useUiStore.getState().returnToConversation();
		prefillComposer(command);
	};
}

function statusKey(status: ToolFeature["status"]): string {
	switch (status) {
		case "ready":
			return "toolsHub.status.ready";
		case "setup":
			return "toolsHub.status.setup";
		case "active":
			return "toolsHub.status.active";
		case "off":
			return "toolsHub.status.off";
		default:
			return "toolsHub.status.open";
	}
}

interface FeatureStatus {
	model: boolean;
	sidecar: boolean;
	collab: boolean;
	live: boolean;
	recording: boolean;
	paused: boolean;
}

function buildToolFeatures(status: FeatureStatus): ToolFeature[] {
	const ui = () => useUiStore.getState();
	return [
		// Models & Providers
		{
			id: "providers",
			titleKey: "cmd.providers",
			descriptionKey: "cmd.providers.desc",
			icon: Network,
			category: "models",
			keywords: "login auth api key provider",
			action: () => ui().openProviders(),
			status: status.sidecar ? "ready" : "setup",
		},
		{
			id: "add-provider",
			titleKey: "cmd.addProvider",
			descriptionKey: "cmd.addProvider.desc",
			icon: Server,
			category: "models",
			keywords: "custom endpoint openai anthropic",
			action: () => ui().openProviderConfig("new"),
		},
		{
			id: "model-picker",
			titleKey: "cmd.model",
			descriptionKey: "cmd.model.desc",
			icon: Sparkles,
			category: "models",
			keywords: "switch choose llm",
			action: () => ui().openModelPicker(),
			status: status.model ? "ready" : "setup",
		},
		{
			id: "model-roles",
			titleKey: "cmd.modelRoles",
			descriptionKey: "cmd.modelRoles.desc",
			icon: Layers,
			category: "models",
			keywords: "default slow plan smol advisor speech image web",
			action: () => ui().openModelRoles(),
		},
		{
			id: "model-presets",
			titleKey: "cmd.modelpreset",
			descriptionKey: "cmd.modelpreset.desc",
			icon: ClipboardCheck,
			category: "models",
			keywords: "save switch preset roles thinking",
			action: runCommand("/modelpreset "),
			command: true,
		},
		{
			id: "model-compare",
			titleKey: "cmd.modelCompare",
			descriptionKey: "cmd.modelCompare.desc",
			icon: GitCompareArrows,
			category: "models",
			keywords: "compare benchmark models side by side",
			action: () => ui().openModelCompare(),
		},
		{
			id: "benchmark",
			titleKey: "cmd.benchmark",
			descriptionKey: "cmd.benchmark.desc",
			icon: TestTube2,
			category: "models",
			keywords: "performance ttft prefill decode speed",
			action: () => ui().openBenchmark(),
		},
		{
			id: "usage",
			titleKey: "cmd.usage",
			descriptionKey: "cmd.usage.desc",
			icon: CircleGauge,
			category: "models",
			keywords: "quota limits tokens cost billing",
			action: () => ui().openUsage(),
		},

		// Workspace
		{
			id: "workspace-dirs",
			titleKey: "cmd.dirs",
			descriptionKey: "cmd.dirs.desc",
			icon: FolderOpen,
			category: "workspace",
			keywords: "add remove move multi root directories",
			action: () => ui().openWorkspaceDirs(),
		},
		{
			id: "worktree",
			titleKey: "cmd.wt",
			descriptionKey: "cmd.wt.desc",
			icon: GitBranch,
			category: "workspace",
			keywords: "git worktree branch isolation",
			action: () => ui().openWorktreeDialog(),
		},
		{
			id: "changes",
			titleKey: "diffPanel.title",
			descriptionKey: "toolsHub.workspace.changesDesc",
			icon: GitCompareArrows,
			category: "workspace",
			keywords: "diff review edits repository timeline",
			action: () => openWorkspaceChanges(),
		},
		{
			id: "files",
			titleKey: "panel.tabs.files",
			descriptionKey: "toolsHub.workspace.filesDesc",
			icon: Files,
			category: "workspace",
			keywords: "browse preview edit markdown files",
			action: () => openPanel("files"),
		},
		{
			id: "terminal",
			titleKey: "panel.tabs.terminal",
			descriptionKey: "toolsHub.workspace.terminalDesc",
			icon: SquareTerminal,
			category: "workspace",
			keywords: "shell bash pty console",
			action: () => openPanel("terminal"),
		},
		{
			id: "browser",
			titleKey: "panel.tabs.browser",
			descriptionKey: "toolsHub.workspace.browserDesc",
			icon: Globe,
			category: "workspace",
			keywords: "web pages devtools navigate",
			action: () => openPanel("browser"),
		},
		{
			id: "ssh",
			titleKey: "cmd.ssh",
			descriptionKey: "cmd.ssh.desc",
			icon: KeyRound,
			category: "workspace",
			keywords: "remote hosts command ssh",
			action: () => ui().openSettings("ssh"),
		},
		{
			id: "git",
			titleKey: "cmd.git",
			descriptionKey: "cmd.git.desc",
			icon: GitBranch,
			category: "workspace",
			keywords: "stage commit diff vcs",
			action: () => openWorkspaceChanges(),
		},

		// Collaboration
		{
			id: "collab",
			titleKey: "cmd.collab",
			descriptionKey: "cmd.collab.desc",
			icon: Radio,
			category: "collaboration",
			keywords: "remote control live share relay guest host",
			action: () => ui().openCollab(),
			status: status.collab ? "active" : "off",
		},
		{
			id: "join-collab",
			titleKey: "cmd.join",
			descriptionKey: "cmd.join.desc",
			icon: Users,
			category: "collaboration",
			keywords: "join guest link collaboration",
			action: () => ui().openCollab(""),
		},
		{
			id: "share",
			titleKey: "cmd.share",
			descriptionKey: "cmd.share.desc",
			icon: Share2,
			category: "collaboration",
			keywords: "encrypted snapshot link gist",
			action: () => ui().openShareSession(),
		},
		{
			id: "handoff",
			titleKey: "cmd.handoff",
			descriptionKey: "cmd.handoff.desc",
			icon: RefreshCw,
			category: "collaboration",
			keywords: "transfer session window teammate",
			action: () => openHandoffDialog(),
		},
		{
			id: "live-voice",
			titleKey: "cmd.live",
			descriptionKey: "cmd.live.desc",
			icon: Mic,
			category: "collaboration",
			keywords: "voice speech realtime talk microphone",
			action: () => ui().openLive(),
			status: status.live ? "active" : "off",
		},
		{
			id: "dictation",
			titleKey: "voice.mic.start",
			descriptionKey: "toolsHub.collaboration.dictationDesc",
			icon: Mic,
			category: "collaboration",
			keywords: "dictate stt speech to text composer",
			action: () => ui().openSettings("speech"),
		},

		// Observability
		{
			id: "stats",
			titleKey: "cmd.stats",
			descriptionKey: "cmd.stats.desc",
			icon: BarChart3,
			category: "observability",
			keywords: "analytics dashboard tokens cost cache speed",
			action: () => ui().openStatsDashboard(),
		},
		{
			id: "trace",
			titleKey: "cmd.trace",
			descriptionKey: "cmd.trace.desc",
			icon: Activity,
			category: "observability",
			keywords: "timeline spans requests session trace",
			action: runCommand("/trace"),
			command: true,
		},
		{
			id: "context",
			titleKey: "cmd.context",
			descriptionKey: "cmd.context.desc",
			icon: Database,
			category: "observability",
			keywords: "prompt context tokens breakdown",
			action: () => ui().openContextReport(),
		},
		{
			id: "logs",
			titleKey: "cmd.logs",
			descriptionKey: "cmd.logs.desc",
			icon: FileText,
			category: "observability",
			keywords: "application agent diagnostics log viewer",
			action: () => ui().openLogs(),
		},
		{
			id: "jobs",
			titleKey: "cmd.jobs",
			descriptionKey: "cmd.jobs.desc",
			icon: Clock3,
			category: "observability",
			keywords: "background async tasks processes",
			action: () => ui().openJobs(),
		},
		{
			id: "notifications",
			titleKey: "settings.gui.notifications",
			descriptionKey: "toolsHub.observability.notificationsDesc",
			icon: MessageSquareWarning,
			category: "observability",
			keywords: "alerts notices bell",
			action: () => ui().openSettings("gui"),
		},

		// Automation
		{
			id: "scheduled-tasks",
			titleKey: "cmd.scheduledTasks",
			descriptionKey: "cmd.scheduledTasks.desc",
			icon: CalendarClock,
			category: "automation",
			keywords: "cron recurring schedule tasks reports",
			action: () => useSchedulerStore.getState().openTasks(),
		},
		{
			id: "plan",
			titleKey: "cmd.plan",
			descriptionKey: "cmd.plan.desc",
			icon: ListChecks,
			category: "automation",
			keywords: "plan mode read only approve",
			action: runCommand("/plan"),
			command: true,
		},
		{
			id: "goal",
			titleKey: "cmd.goal",
			descriptionKey: "cmd.goal.desc",
			icon: Rocket,
			category: "automation",
			keywords: "persistent objective autonomous goal",
			action: () => ui().openModes("goal"),
		},
		{
			id: "loop",
			titleKey: "cmd.loop",
			descriptionKey: "cmd.loop.desc",
			icon: Repeat2,
			category: "automation",
			keywords: "iteration loop condition",
			action: () => ui().openModes("loop"),
		},
		{
			id: "vibe",
			titleKey: "cmd.vibe",
			descriptionKey: "cmd.vibe.desc",
			icon: Zap,
			category: "automation",
			keywords: "fast worker session vibe",
			action: () => ui().openModes("vibe"),
		},
		{
			id: "ratchet",
			titleKey: "cmd.ratchet",
			descriptionKey: "cmd.ratchet.desc",
			icon: FlaskConical,
			category: "automation",
			keywords: "eval hillclimb benchmark optimize",
			action: runCommand("/ratchet "),
			command: true,
		},
		{
			id: "autoresearch",
			titleKey: "toolsHub.automation.autoresearch",
			descriptionKey: "toolsHub.automation.autoresearchDesc",
			icon: Activity,
			category: "automation",
			keywords: "autoresearch experiment metric optimize loop",
			action: runCommand("/autoresearch "),
			command: true,
		},
		{
			id: "green",
			titleKey: "toolsHub.automation.green",
			descriptionKey: "toolsHub.automation.greenDesc",
			icon: Workflow,
			category: "automation",
			keywords: "ci green fix failures pipeline",
			action: runCommand("/green "),
			command: true,
		},
		{
			id: "review",
			titleKey: "toolsHub.automation.review",
			descriptionKey: "toolsHub.automation.reviewDesc",
			icon: Search,
			category: "automation",
			keywords: "code review pr mr diff findings",
			action: runCommand("/review "),
			command: true,
		},
		{
			id: "annotate",
			titleKey: "toolsHub.automation.annotate",
			descriptionKey: "toolsHub.automation.annotateDesc",
			icon: Code2,
			category: "automation",
			keywords: "annotation notes diff text review",
			action: runCommand("/annotate "),
			command: true,
		},
		{
			id: "commit",
			titleKey: "toolsHub.automation.commit",
			descriptionKey: "toolsHub.automation.commitDesc",
			icon: GitBranch,
			category: "automation",
			keywords: "commit agent changes selective",
			action: runCommand("/commit "),
			command: true,
		},
		{
			id: "cleanse",
			titleKey: "cmd.cleanse",
			descriptionKey: "cmd.cleanse.desc",
			icon: Eraser,
			category: "automation",
			keywords: "cleanup diagnostics fix project",
			action: runCommand("/cleanse "),
			command: true,
		},
		{
			id: "prewalk",
			titleKey: "cmd.prewalk",
			descriptionKey: "cmd.prewalk.desc",
			icon: GitPullRequest,
			category: "automation",
			keywords: "handoff planning model prewalk",
			action: runCommand("/prewalk "),
			command: true,
		},
		{
			id: "advisor",
			titleKey: "cmd.advisor",
			descriptionKey: "cmd.advisor.desc",
			icon: Brain,
			category: "automation",
			keywords: "second model reviewer watchdog",
			action: () => ui().openSettings("model"),
		},
		{
			id: "guided-goal",
			titleKey: "cmd.guidedGoal",
			descriptionKey: "cmd.guidedGoal.desc",
			icon: Bot,
			category: "automation",
			keywords: "guided goal interview setup",
			action: runCommand("/guided-goal "),
			command: true,
		},
		{
			id: "tan",
			titleKey: "cmd.tan",
			descriptionKey: "cmd.tan.desc",
			icon: Sparkles,
			category: "automation",
			keywords: "tangential background agent",
			action: runCommand("/tan "),
			command: true,
		},
		{
			id: "omfg",
			titleKey: "cmd.omfg",
			descriptionKey: "cmd.omfg.desc",
			icon: ShieldCheck,
			category: "automation",
			keywords: "ttsr rule recurring behavior",
			action: runCommand("/omfg "),
			command: true,
		},
		{
			id: "pause",
			titleKey: "cmd.pause",
			descriptionKey: "cmd.pause.desc",
			icon: Monitor,
			category: "automation",
			keywords: "freeze agents pause resume",
			action: runCommand("/pause"),
			command: true,
			status: status.paused ? "active" : "off",
		},

		// Extensions
		{
			id: "mcp",
			titleKey: "cmd.mcp",
			descriptionKey: "cmd.mcp.desc",
			icon: Server,
			category: "extensions",
			keywords: "mcp servers tools resources prompts",
			action: () => ui().openSettings("mcp"),
		},
		{
			id: "skills",
			titleKey: "cmd.skills",
			descriptionKey: "cmd.skills.desc",
			icon: Sparkles,
			category: "extensions",
			keywords: "skills managed learned registry",
			action: () => ui().openSettings("skills"),
		},
		{
			id: "plugins",
			titleKey: "cmd.plugins",
			descriptionKey: "cmd.plugins.desc",
			icon: Puzzle,
			category: "extensions",
			keywords: "plugins install enable disable",
			action: () => ui().openPlugins(),
		},
		{
			id: "marketplaces",
			titleKey: "cmd.marketplace",
			descriptionKey: "cmd.marketplace.desc",
			icon: Download,
			category: "extensions",
			keywords: "marketplace catalog sources",
			action: () => ui().openInventory("marketplaces"),
		},
		{
			id: "hooks",
			titleKey: "cmd.hooks",
			descriptionKey: "cmd.hooks.desc",
			icon: Workflow,
			category: "extensions",
			keywords: "hooks lifecycle automation",
			action: () => ui().openSettings("hooks"),
		},
		{
			id: "commands",
			titleKey: "cmd.commands",
			descriptionKey: "cmd.commands.desc",
			icon: Command,
			category: "extensions",
			keywords: "custom slash commands",
			action: () => ui().openSettings("commands"),
		},
		{
			id: "templates",
			titleKey: "cmd.templates",
			descriptionKey: "cmd.templates.desc",
			icon: FileText,
			category: "extensions",
			keywords: "prompt templates resources",
			action: () => ui().openInventory("templates"),
		},
		{
			id: "memory",
			titleKey: "cmd.memory",
			descriptionKey: "cmd.memory.desc",
			icon: Brain,
			category: "extensions",
			keywords: "memory knowledge sources backend",
			action: () => ui().openMemory(),
		},
		{
			id: "security",
			titleKey: "cmd.security",
			descriptionKey: "cmd.security.desc",
			icon: ShieldCheck,
			category: "extensions",
			keywords: "security scan findings disposition",
			action: () => ui().openSettings("security"),
		},

		// System & Labs
		{
			id: "settings",
			titleKey: "cmd.settings",
			descriptionKey: "cmd.settings.desc",
			icon: Settings,
			category: "system",
			keywords: "preferences configuration",
			action: () => ui().openSettings("gui"),
		},
		{
			id: "computer",
			titleKey: "cmd.computer",
			descriptionKey: "cmd.computer.desc",
			icon: Monitor,
			category: "system",
			keywords: "computer use desktop automation control",
			action: runCommand("/computer "),
			command: true,
		},
		{
			id: "debug",
			titleKey: "cmd.debug",
			descriptionKey: "cmd.debug.desc",
			icon: Bug,
			category: "system",
			keywords: "debugger dap breakpoints stack",
			action: () => ui().openDebug(),
		},
		{
			id: "record",
			titleKey: "cmd.record",
			descriptionKey: "cmd.record.desc",
			icon: Video,
			category: "system",
			keywords: "record window webm screen capture",
			action: () => void toggleRecording(),
			status: status.recording ? "active" : "off",
		},
		{
			id: "updates",
			titleKey: "settings.tabs.updates",
			descriptionKey: "toolsHub.system.updatesDesc",
			icon: Download,
			category: "system",
			keywords: "update installer version",
			action: () => ui().openSettings("updates"),
		},
		{
			id: "changelog",
			titleKey: "cmd.changelog",
			descriptionKey: "cmd.changelog.desc",
			icon: FileText,
			category: "system",
			keywords: "release notes history",
			action: () => ui().openChangelog(),
		},
		{
			id: "hotkeys",
			titleKey: "cmd.hotkeys",
			descriptionKey: "cmd.hotkeys.desc",
			icon: KeyRound,
			category: "system",
			keywords: "keyboard shortcuts remap",
			action: () => ui().openHotkeys(),
		},
		{
			id: "feedback",
			titleKey: "cmd.feedback",
			descriptionKey: "cmd.feedback.desc",
			icon: MessageSquareWarning,
			category: "system",
			keywords: "bug report feedback issue",
			action: () => ui().openFeedback(),
		},
		{
			id: "active-tools",
			titleKey: "cmd.tools",
			descriptionKey: "cmd.tools.desc",
			icon: Wrench,
			category: "system",
			keywords: "active tools visible agent",
			action: () => ui().openActiveTools(),
		},
		{
			id: "force-tool",
			titleKey: "cmd.force",
			descriptionKey: "cmd.force.desc",
			icon: Zap,
			category: "system",
			keywords: "force next tool",
			action: () => ui().openForceTool(),
		},
		{
			id: "copy",
			titleKey: "cmd.copy",
			descriptionKey: "cmd.copy.desc",
			icon: ClipboardCheck,
			category: "system",
			keywords: "copy transcript code command",
			action: () => ui().openCopySelector(),
		},
		{
			id: "fresh",
			titleKey: "cmd.fresh",
			descriptionKey: "cmd.fresh.desc",
			icon: RefreshCw,
			category: "system",
			keywords: "reset provider stream state",
			action: runCommand("/fresh"),
			command: true,
		},
		{
			id: "shake",
			titleKey: "cmd.shake",
			descriptionKey: "cmd.shake.desc",
			icon: Scissors,
			category: "system",
			keywords: "drop heavy context tool results images thinking",
			action: runCommand("/shake "),
			command: true,
		},
		{
			id: "extended-context",
			titleKey: "cmd.extendedContext",
			descriptionKey: "cmd.extendedContext.desc",
			icon: Maximize2,
			category: "system",
			keywords: "larger context window",
			action: runCommand("/extended-context "),
			command: true,
		},
		{
			id: "skillful",
			titleKey: "cmd.skillful",
			descriptionKey: "cmd.skillful.desc",
			icon: Sparkles,
			category: "system",
			keywords: "list skills system prompt",
			action: runCommand("/skillful "),
			command: true,
		},
		{
			id: "auto-compact",
			titleKey: "cmd.autoCompact",
			descriptionKey: "cmd.autoCompact.desc",
			icon: Database,
			category: "system",
			keywords: "automatic compaction context",
			action: () => ui().openSettings("context"),
		},
		{
			id: "auto-retry",
			titleKey: "cmd.autoRetry",
			descriptionKey: "cmd.autoRetry.desc",
			icon: RefreshCw,
			category: "system",
			keywords: "automatic retry failed requests",
			action: () => ui().openSettings("context"),
		},
		{
			id: "theme",
			titleKey: "cmd.theme",
			descriptionKey: "cmd.theme.desc",
			icon: Sparkles,
			category: "system",
			keywords: "theme dark light custom colors",
			action: () => ui().openThemePicker(),
		},
		{
			id: "command-center",
			titleKey: "titlebar.commands",
			descriptionKey: "toolsHub.system.commandCenterDesc",
			icon: Command,
			category: "system",
			keywords: "command palette actions search",
			action: () => ui().openCommandPalette(),
		},
		{
			id: "labs",
			titleKey: "toolsHub.system.labs",
			descriptionKey: "toolsHub.system.labsDesc",
			icon: FlaskConical,
			category: "system",
			keywords: "experimental advanced labs ratchet computer image speech",
			action: () => ui().openSettings("advanced"),
		},
	];
}

export function ToolsHub() {
	const t = useT();
	const [query, setQuery] = useState("");
	const [view, setView] = useState<"all" | "pinned" | "recent">("all");
	const hydrate = useToolsHubStore(state => state.hydrate);
	const pinnedIds = useToolsHubStore(state => state.pinnedIds);
	const recentIds = useToolsHubStore(state => state.recentIds);
	const togglePin = useToolsHubStore(state => state.togglePin);
	const recordOpen = useToolsHubStore(state => state.recordOpen);
	const sidecarReady = useSessionStore(state => state.status === "ready");
	const modelReady = useModelStore(state => state.model !== null);
	const collabActive = useSessionStore(state => state.collab?.role != null);
	const liveActive = useUiStore(state => state.liveOpen);
	const workspaceReturnSettingsTab = useUiStore(state => state.workspaceReturnSettingsTab);
	const workspaceReturnBots = useUiStore(state => state.workspaceReturnBots);
	const agentsPaused = useSessionStore(state => state.agentsPaused);
	const recording = useSyncExternalStore(subscribeRecording, isRecording);
	const backLabel = workspaceReturnSettingsTab
		? t("settings.backToSettings")
		: workspaceReturnBots
			? t("settings.backToBots")
			: t("common.back");

	useEffect(() => {
		void hydrate();
	}, [hydrate]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || isImeKeyEvent(event)) return;
			if (document.querySelector('[role="dialog"]')) return;
			event.preventDefault();
			useUiStore.getState().returnFromWorkspacePage();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const features = useMemo(
		() =>
			buildToolFeatures({
				model: modelReady,
				sidecar: sidecarReady,
				collab: collabActive,
				live: liveActive,
				recording,
				paused: agentsPaused,
			}),
		[modelReady, sidecarReady, collabActive, liveActive, recording, agentsPaused],
	);
	const featureById = useMemo(() => new Map(features.map(feature => [feature.id, feature])), [features]);
	const filtered = useMemo(() => {
		const needle = query.trim().toLowerCase();
		return features.filter(feature => {
			if (view === "pinned" && !pinnedIds.includes(feature.id)) return false;
			if (view === "recent" && !recentIds.includes(feature.id)) return false;
			if (!needle) return true;
			const haystack = [t(feature.titleKey), t(feature.descriptionKey), feature.keywords ?? "", feature.id]
				.join(" ")
				.toLowerCase();
			return haystack.includes(needle);
		});
	}, [features, pinnedIds, recentIds, query, t, view]);
	const grouped = useMemo(() => {
		const map = new Map<ToolCategoryId, ToolFeature[]>();
		for (const feature of filtered) {
			const list = map.get(feature.category) ?? [];
			list.push(feature);
			map.set(feature.category, list);
		}
		return CATEGORIES.map(category => ({ category, features: map.get(category.id) ?? [] })).filter(
			entry => entry.features.length > 0,
		);
	}, [filtered]);
	const pinnedCount = pinnedIds.filter(id => featureById.has(id)).length;
	const recentCount = recentIds.filter(id => featureById.has(id)).length;

	const openFeature = (feature: ToolFeature) => {
		recordOpen(feature.id);
		feature.action();
	};

	return (
		<div className="omp-tools-hub flex h-full min-h-0 flex-col" data-tools-hub="">
			<header className="omp-tools-hub-header shrink-0 border-b border-(--omp-border-muted) px-4 py-3 sm:px-6">
				<div className="mx-auto w-full max-w-5xl">
					<div className="flex items-center gap-3">
						<button
							type="button"
							onClick={() => useUiStore.getState().returnFromWorkspacePage()}
							aria-label={backLabel}
							title={backLabel}
							className="omp-pressable flex size-8 shrink-0 items-center justify-center rounded-lg text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							<ArrowLeft size={17} />
						</button>
						<div className="min-w-0 flex-1">
							<h1 className="truncate text-omp-xl font-semibold text-(--omp-text)">{t("toolsHub.title")}</h1>
							<p className="truncate text-omp-sm text-(--omp-muted)">{t("toolsHub.subtitle")}</p>
						</div>
					</div>
					<div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
						<label className="relative min-w-0 flex-1">
							<Search
								aria-hidden="true"
								className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-(--omp-dim)"
							/>
							<input
								type="text"
								value={query}
								onChange={event => setQuery(event.target.value)}
								placeholder={t("toolsHub.searchPlaceholder")}
								aria-label={t("toolsHub.searchPlaceholder")}
								className="h-9 w-full rounded-lg border border-(--omp-border) bg-(--omp-input-bg) pr-3 pl-9 text-omp-md text-(--omp-text) outline-none placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border)"
							/>
						</label>
						<div className="omp-segmented shrink-0" role="tablist" aria-label={t("toolsHub.views")}>
							<button
								type="button"
								role="tab"
								aria-selected={view === "all"}
								onClick={() => setView("all")}
								className="rounded px-2.5 py-1 text-omp-xs aria-selected:bg-(--omp-selected-bg)"
							>
								{t("toolsHub.all")}
							</button>
							<button
								type="button"
								role="tab"
								aria-selected={view === "pinned"}
								onClick={() => setView("pinned")}
								className="rounded px-2.5 py-1 text-omp-xs aria-selected:bg-(--omp-selected-bg)"
							>
								{t("toolsHub.pinned")} {pinnedCount}
							</button>
							<button
								type="button"
								role="tab"
								aria-selected={view === "recent"}
								onClick={() => setView("recent")}
								className="rounded px-2.5 py-1 text-omp-xs aria-selected:bg-(--omp-selected-bg)"
							>
								{t("toolsHub.recent")} {recentCount}
							</button>
						</div>
					</div>
				</div>
			</header>
			<div className="omp-tools-hub-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
				<div className="mx-auto h-full w-full max-w-5xl">
					{grouped.length === 0 ? (
						<div className="flex h-full min-h-48 flex-col items-center justify-center gap-2 text-center">
							<Search className="size-6 text-(--omp-dim)" />
							<p className="text-omp-md font-medium text-(--omp-text)">{t("toolsHub.emptyTitle")}</p>
							<p className="text-omp-sm text-(--omp-muted)">{t("toolsHub.emptyBody")}</p>
						</div>
					) : (
						<div className="space-y-5">
							{grouped.map(({ category, features: categoryFeatures }) => {
								const CategoryIcon = category.icon;
								return (
									<section
										key={category.id}
										aria-labelledby={`tools-hub-${category.id}`}
										className="space-y-2"
									>
										<div className="flex items-center gap-2 px-1">
											<CategoryIcon aria-hidden="true" size={15} className="text-(--omp-muted)" />
											<h2
												id={`tools-hub-${category.id}`}
												className="text-omp-sm font-semibold text-(--omp-text)"
											>
												{t(category.titleKey)}
											</h2>
											<span className="text-omp-xs text-(--omp-dim)">{categoryFeatures.length}</span>
										</div>
										<div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
											{categoryFeatures.map(feature => {
												const Icon = feature.icon;
												const pinned = pinnedIds.includes(feature.id);
												return (
													<div
														key={feature.id}
														data-tool-feature={feature.id}
														className={cx(
															"group relative flex min-w-0 items-stretch rounded-xl border border-(--omp-border-muted) bg-transparent transition-colors hover:border-(--omp-border-strong) hover:bg-(--omp-selected-bg)/40",
															pinned && "border-(--omp-border-accent)",
														)}
													>
														<button
															type="button"
															onClick={() => openFeature(feature)}
															className="flex min-w-0 flex-1 items-center gap-3 rounded-xl p-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--omp-accent)"
														>
															<span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-(--omp-selected-bg) text-(--omp-muted) group-hover:text-(--omp-text)">
																<Icon aria-hidden="true" size={17} />
															</span>
															<span className="min-w-0 flex-1">
																<span className="flex items-center gap-2">
																	<span className="truncate text-omp-md font-medium text-(--omp-text)">
																		{t(feature.titleKey)}
																	</span>
																	{feature.status && (
																		<span
																			className={cx(
																				"shrink-0 rounded-full border px-1.5 py-0.5 text-omp-xxs",
																				feature.status === "active"
																					? "border-(--omp-success)/40 text-(--omp-success)"
																					: feature.status === "setup"
																						? "border-(--omp-warning)/40 text-(--omp-warning)"
																						: "border-(--omp-border-muted) text-(--omp-dim)",
																			)}
																		>
																			{t(statusKey(feature.status))}
																		</span>
																	)}
																</span>
																<span className="mt-0.5 line-clamp-2 text-omp-xs leading-relaxed text-(--omp-muted)">
																	{t(feature.descriptionKey)}
																</span>
															</span>
															<ChevronRight
																aria-hidden="true"
																size={15}
																className="shrink-0 text-(--omp-dim) group-hover:text-(--omp-text)"
															/>
														</button>
														<button
															type="button"
															onClick={() => void togglePin(feature.id)}
															aria-label={t(pinned ? "toolsHub.unpin" : "toolsHub.pin")}
															title={t(pinned ? "toolsHub.unpin" : "toolsHub.pin")}
															className={cx(
																"mr-1 flex w-8 shrink-0 items-center justify-center rounded-lg text-(--omp-dim) hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text)",
																pinned && "text-(--omp-accent)",
															)}
														>
															<Pin size={14} fill={pinned ? "currentColor" : "none"} />
														</button>
													</div>
												);
											})}
										</div>
									</section>
								);
							})}
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
