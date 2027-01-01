import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotAttachment,
	BotAutonomySnapshot,
	BotBrainCommit,
	BotBrainFileEntry,
	BotDelegation,
	BotExecutiveSettings,
	BotGroup,
	BotGroupMessage,
	BotGroupSession,
	BotMessage,
	BotOpenLoop,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotThread,
	BotViewCard,
} from "../../../shared/bot-protocol";
import { defaultExecutiveSettings } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotActivityPanel } from "./BotActivityPanel";
import { extractClipboardFiles, filterAttachmentsWithinRemoteBudget } from "./BotAttachments";
import { BotAutonomyMonitor } from "./BotAutonomyMonitor";
import { BotBrainPanel } from "./BotBrainPanel";
import { BotChatPanel } from "./BotChatPanel";
import { BotComputerPanel } from "./BotComputerPanel";
import { BotConnectionBanner } from "./BotFeedback";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { BotViewCardRenderer } from "./BotViewCardRenderer";
import { BotWaitingPopover } from "./BotWaitingPopover";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { GroupChatPanel } from "./GroupChatPanel";
import { HostSettingsModal } from "./HostSettingsModal";
import { RoutinesPanel } from "./RoutinesPanel";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
	cb(0);
	return 1;
};
globals.cancelAnimationFrame = () => {};
globals.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globals.IntersectionObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const initialBotState = useBotHostStore.getState();
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function setReactControlValue(
	el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null,
	value: string,
): void {
	if (!el) return;
	const propsKey = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	const props = propsKey
		? ((el as unknown as Record<string, unknown>)[propsKey] as {
				onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
			})
		: undefined;
	if (el.tagName !== "SELECT") {
		el.value = value;
	}
	props?.onChange?.({ target: { value }, currentTarget: { value } });
}

async function mount(element: ReactElement, active = true): Promise<void> {
	if (!container) {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	}
	await act(async () => {
		root!.render(
			<I18nProvider>
				<BotWorkspaceActiveContext.Provider value={active}>{element}</BotWorkspaceActiveContext.Provider>
			</I18nProvider>,
		);
		await Promise.resolve();
		await Promise.resolve();
	});
}

afterEach(async () => {
	vi.useRealTimers();
	if (root) {
		await act(async () => {
			root!.unmount();
			await Promise.resolve();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
});

const CHIEF: BotProfile = {
	id: "bot-chief",
	name: "Chief",
	avatar: "CH",
	avatarShape: "squircle",
	avatarColor: "#4F7DF3",
	instructions: "",
	model: "",
	engine: "omp",
	status: "ready",
	isMain: true,
	workDir: "/tmp/chief",
	createdAt: 1000,
	updatedAt: 1000,
};

const WORKER: BotProfile = {
	id: "bot-ops",
	name: "Ops",
	avatar: "OP",
	avatarShape: "circle",
	avatarColor: "#10B981",
	instructions: "Ops instructions",
	model: "",
	engine: "omp",
	status: "ready",
	isMain: false,
	workDir: "/tmp/ops",
	createdAt: 1000,
	updatedAt: 1000,
};

describe("Wave 1 Frontend UI Audit Fixes", () => {
	it("P0-17 / P2-22 / F-30 / F-31: BotComputerPanel refreshes VNC ticket on workspaceActive, blocks >25MiB uploads before arrayBuffer, toggles dotfiles, and exposes VNC modal clipboard & screenshot", async () => {
		let ticketSeq = 0;
		const createWatchVncUrl = vi.fn(async () => `https://remote.example.com/vnc?t=${++ticketSeq}`);
		const writeFile = vi.fn(async () => {});
		const runTerminal = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
		const readClipboard = vi.fn(async () => "remote clip text");
		const listFiles = vi.fn(async () => []);

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "docker",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://remote.example.com", token: "tok" },
			bots: [CHIEF],
			computers: {
				[CHIEF.id]: {
					botId: CHIEF.id,
					state: "running",
					containerId: "c-1",
					ip: "127.0.0.1",
					takeover: false,
					profile: "desktop",
				},
			},
			filesCache: {
				[CHIEF.id]: {
					".": [
						{ name: ".env", path: ".env", kind: "file", size: 32, updatedAt: 1 },
						{ name: "notes.txt", path: "notes.txt", kind: "file", size: 12, updatedAt: 1 },
					],
				},
			},
			createWatchVncUrl,
			writeFile,
			runTerminal,
			readClipboard,
			listFiles,
			downloadFile: vi.fn(async () => new Blob(["png"], { type: "image/png" })),
			refreshContainerStats: vi.fn(async () => null),
		});

		await mount(<BotComputerPanel bot={CHIEF} onOpenSettings={vi.fn()} />, true);
		expect(createWatchVncUrl).toHaveBeenCalledTimes(1);
		expect(document.querySelector("iframe")?.getAttribute("src")).toBe("https://remote.example.com/vnc?t=1");

		// Switch workspace inactive -> clears VNC ticket; switch active again -> mints fresh one-time ticket (P0-17)
		await mount(<BotComputerPanel bot={CHIEF} onOpenSettings={vi.fn()} />, false);
		expect(document.querySelector("iframe")).toBeNull();
		await mount(<BotComputerPanel bot={CHIEF} onOpenSettings={vi.fn()} />, true);
		expect(createWatchVncUrl).toHaveBeenCalledTimes(2);
		expect(document.querySelector("iframe")?.getAttribute("src")).toBe("https://remote.example.com/vnc?t=2");

		// Dotfiles hidden by default, revealed by toggle (F-30)
		expect(document.body.textContent).toContain("notes.txt");
		expect(document.body.textContent).not.toContain(".env");
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-files-toggle-hidden]")?.click();
		});
		expect(document.body.textContent).toContain(".env");

		// >25 MiB upload rejected BEFORE file.arrayBuffer() is called (P2-22)
		const bigFile = new File(["x"], "huge.bin", { type: "application/octet-stream" });
		Object.defineProperty(bigFile, "size", { value: 25 * 1024 * 1024 + 1 });
		const arrayBufferSpy = vi.spyOn(bigFile, "arrayBuffer");
		const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
		expect(fileInput?.multiple).toBe(true);
		const inputPropsKey = fileInput
			? Object.getOwnPropertyNames(fileInput).find(k => k.startsWith("__reactProps$"))
			: undefined;
		const inputProps =
			fileInput && inputPropsKey
				? ((fileInput as unknown as Record<string, unknown>)[inputPropsKey] as {
						onChange?: (e: { target: { files: File[] }; currentTarget: { value: string } }) => void;
					})
				: undefined;
		await act(async () => {
			inputProps?.onChange?.({ target: { files: [bigFile] }, currentTarget: { value: "" } });
			await Promise.resolve();
		});
		expect(arrayBufferSpy).not.toHaveBeenCalled();
		expect(writeFile).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("huge.bin");

		// Expand VNC modal -> Clipboard & Screenshot controls live inside modal toolbar (F-31)
		const expandBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Expand desktop view"]');
		await act(async () => {
			expandBtn?.click();
			await Promise.resolve();
		});
		const clipToggle = document.querySelector<HTMLButtonElement>("[data-vnc-modal-clipboard-toggle]");
		expect(clipToggle).not.toBeNull();
		await act(async () => {
			clipToggle?.click();
		});
		expect(document.querySelector("[data-vnc-modal-clipboard]")).not.toBeNull();

		const shotBtn = document.querySelector<HTMLButtonElement>("[data-vnc-modal-screenshot]");
		expect(shotBtn).not.toBeNull();
		await act(async () => {
			shotBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(runTerminal).toHaveBeenCalledWith(CHIEF.id, expect.stringContaining("DISPLAY=:99 scrot -z -o"));
		expect(document.querySelector("[data-vnc-screenshot-notice]")?.textContent).toContain("Screenshot saved");
	});

	it("P1-09: BotMemoryPanel still refreshes on wildcard memoryRevByScope['*'] updates even after scoped rev is non-zero", async () => {
		const listMemories = vi.fn(async () => []);
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			memoryRevByScope: { [`bot:${CHIEF.id}`]: 2, "*": 1 },
			listMemories,
		});

		await mount(<BotMemoryPanel botId={CHIEF.id} />);
		expect(listMemories).toHaveBeenCalledTimes(1);

		await act(async () => {
			useBotHostStore.setState({
				memoryRevByScope: { [`bot:${CHIEF.id}`]: 2, "*": 2 },
			});
			await Promise.resolve();
		});
		expect(listMemories).toHaveBeenCalledTimes(2);
	});

	it("F-03: BotBrainPanel browses files, protects SOUL.md/ADVISOR.md with unlock confirmation, saves, diffs, and reverts commits", async () => {
		const files: BotBrainFileEntry[] = [
			{ path: "SOUL.md", size: 120, updatedAt: 1000, protected: true },
			{ path: "USER.md", size: 80, updatedAt: 1000 },
		];
		const commits: BotBrainCommit[] = [
			{
				sha: "abcdef123456",
				shortSha: "abcdef1",
				message: "Update USER.md",
				author: "Chief",
				date: "2027-01-01",
				files: ["USER.md"],
			},
		];
		const loadBrainFiles = vi.fn(async () => files);
		const readBrainFile = vi.fn(async (p: string) => `# Content of ${p}`);
		const writeBrainFile = vi.fn(async (relPath: string) => ({ ok: true, path: relPath }));
		const loadBrainCommits = vi.fn(async () => commits);
		const diffBrainCommit = vi.fn(async () => "+Added preference line");
		const revertBrainCommit = vi.fn(async () => ({ ok: true, commitSha: "9999999" }));

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			loadBrainFiles,
			readBrainFile,
			writeBrainFile,
			loadBrainCommits,
			diffBrainCommit,
			revertBrainCommit,
		});

		await mount(<BotBrainPanel />);
		expect(loadBrainFiles).toHaveBeenCalled();

		// Select protected SOUL.md -> must require explicit Unlock dialog before editing
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-brain-file="SOUL.md"]')?.click();
			await Promise.resolve();
		});
		expect(readBrainFile).toHaveBeenCalledWith("SOUL.md");
		expect(document.querySelector("[data-brain-editor]")).toBeNull();
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-brain-unlock]")?.click();
		});
		const confirmUnlockBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
			b => b.textContent?.includes("Unlock SOUL.md"),
		);
		await act(async () => {
			confirmUnlockBtn?.click();
		});
		const editor = document.querySelector<HTMLTextAreaElement>("[data-brain-editor]");
		expect(editor).not.toBeNull();
		await act(async () => {
			setReactControlValue(editor, "# Updated SOUL");
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-brain-commit-msg]"), "Refine rules");
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-brain-save]")?.click();
			await Promise.resolve();
		});
		expect(writeBrainFile).toHaveBeenCalledWith("SOUL.md", "# Updated SOUL", {
			commitMessage: "Refine rules",
			allowProtectedSoul: true,
			allowSoulEdit: true,
		});

		// Switch to History tab -> inspect diff and revert commit
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-brain-tab="history"]')?.click();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-brain-diff-btn="abcdef123456"]')?.click();
			await Promise.resolve();
		});
		expect(diffBrainCommit).toHaveBeenCalledWith("abcdef123456");
		expect(document.querySelector('[data-brain-diff-view="abcdef123456"]')?.textContent).toContain(
			"+Added preference line",
		);

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-brain-revert-btn="abcdef123456"]')?.click();
		});
		const confirmRevertBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
			b => b.textContent?.includes("Revert checkpoint"),
		);
		await act(async () => {
			confirmRevertBtn?.click();
			await Promise.resolve();
		});
		expect(revertBrainCommit).toHaveBeenCalledWith("abcdef123456");
	});

	it("F-04 / F-05 / F-11 / P2-13: BotAutonomyMonitor wires Executive Settings, interactive Open Loops CRUD, circuit-broken track Reset & Resume, and cache tokens in usage", async () => {
		const loop1: BotOpenLoop = {
			id: "loop-1",
			botId: CHIEF.id,
			topic: "Track release readiness",
			kind: "project_followup",
			summary: "Waiting on CI",
			whyItMatters: "Blocks v1.14",
			status: "active",
			checkIntervalMin: 120,
			nextCheckAt: Date.now() + 60_000,
			lastCheckedAt: null,
			lastNotifiedAt: null,
			lastSnapshot: null,
			ownerBotId: null,
			sourceRef: null,
			salience: 0.8,
			createdAt: 1000,
			updatedAt: 1000,
		};
		const snapshot: BotAutonomySnapshot = {
			botId: CHIEF.id,
			collectedAt: Date.now(),
			hostMode: "local",
			hostBackend: "native",
			executive: {
				enabled: true,
				autonomyTrack: "executive",
				shadowAdvisorEnabled: true,
				shadowAdvisorMaxRounds: 2,
				quietHoursEnabled: false,
				inQuietHours: false,
				quietHoursRange: "23:00–08:00",
				heartbeatIntervalMin: 60,
				sleepDreamIntervalHours: 6,
				proactiveDailyQuota: 5,
			},
			tracks: [
				{
					track: "heartbeat",
					routineId: "rt-hb",
					botId: CHIEF.id,
					botName: CHIEF.name,
					name: "T1 Heartbeat",
					enabled: false,
					running: false,
					activeRunId: null,
					nextRunAt: null,
					consecutiveFailures: 5,
					circuitBroken: true,
					lastRun: {
						id: "run-hb-1",
						state: "failed",
						trigger: "routine",
						createdAt: Date.now() - 5000,
						startedAt: Date.now() - 5000,
						endedAt: Date.now() - 4000,
						durationMs: 1000,
						error: "Timeout",
						model: "claude",
						inputTokens: 200,
						outputTokens: 100,
						cacheReadTokens: 1200,
						cacheWriteTokens: 500,
						costUsd: 0.02,
						turns: 1,
					},
				},
			],
			recentCalls: [],
			extensions: [],
			evolutions: [],
			labServices: [],
			labScripts: [],
			activityHealth: [],
			companionNodes: [],
			companionLocalStatus: null,
			subconscious: {
				activeLoopsCount: 1,
				overdueLoopsCount: 0,
				pendingThoughtsCount: 0,
				pendingDeferredCount: 0,
				pendingHumanRequestsCount: 0,
				openLoops: [loop1],
				innerThoughts: [],
				pendingDeferred: [],
				pendingHumanRequests: [],
			},
			activeWaits: [],
		};

		const execSettings: BotExecutiveSettings = defaultExecutiveSettings();
		const updateExecutiveSettings = vi.fn(async () => execSettings);
		const createOpenLoop = vi.fn(async input => ({ ...loop1, id: "loop-2", topic: input.topic }));
		const updateOpenLoop = vi.fn(async (id, patch) => ({ ...loop1, id, ...patch }));
		const updateRoutine = vi.fn(async () => null);

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF],
			autonomySnapshot: snapshot,
			executiveSettings: execSettings,
			openLoops: [loop1],
			loadAutonomySnapshot: vi.fn(async () => snapshot),
			loadExecutiveSettings: vi.fn(async () => execSettings),
			loadOpenLoops: vi.fn(async () => [loop1]),
			updateExecutiveSettings,
			createOpenLoop,
			updateOpenLoop,
			updateRoutine,
		});

		await mount(<BotAutonomyMonitor botId={CHIEF.id} />);

		// P2-13: 200 + 100 + 1200 + 500 = 2000 -> "2.0k tok"
		expect(document.querySelector('[data-autonomy-track="heartbeat"]')?.textContent).toContain("2.0k tok");

		// F-11: Reset & resume circuit-broken track
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-autonomy-track-reset="heartbeat"]')?.click();
			await Promise.resolve();
		});
		expect(updateRoutine).toHaveBeenCalledWith("rt-hb", { enabled: true });

		// F-04: Executive & Autonomy Settings
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-autonomy-settings-toggle]")?.click();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-exec-master-toggle]")?.click();
			document.querySelector<HTMLButtonElement>("[data-exec-quiet-toggle]")?.click();
			document.querySelector<HTMLButtonElement>("[data-exec-speculative-toggle]")?.click();
		});
		await act(async () => {
			const form = document.querySelector<HTMLFormElement>("[data-autonomy-settings-form]");
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(updateExecutiveSettings).toHaveBeenCalledWith(
			expect.objectContaining({
				enabled: false,
				allowSpeculativeWorktrees: false,
				quietHours: expect.objectContaining({ enabled: true }),
				shadowAdvisorEnabled: true,
				shadowAdvisorMaxRounds: 2,
			}),
		);

		// F-05: Interactive Open Loops create & resolve
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-open-loops-toggle]")?.click();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-open-loop-add-toggle]")?.click();
		});
		await act(async () => {
			setReactControlValue(
				document.querySelector<HTMLInputElement>("[data-open-loop-topic-input]"),
				"Monitor GPU cluster",
			);
		});
		await act(async () => {
			const form = document.querySelector<HTMLFormElement>("[data-open-loop-create-form]");
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(createOpenLoop).toHaveBeenCalledWith(expect.objectContaining({ topic: "Monitor GPU cluster" }));

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-open-loop-resolve="loop-1"]')?.click();
			await Promise.resolve();
		});
		expect(updateOpenLoop).toHaveBeenCalledWith("loop-1", { status: "resolved" });
	});

	it("F-09 / F-22 / F-23: HostSettingsModal wires Companion Sync Now, displays Telegram res.message, and renders channel capability badges", async () => {
		const syncCompanionNow = vi.fn(async () => ({
			ok: true,
			memoriesSynced: 4,
			openLoopsSynced: 2,
		}));
		const testMessagingChannel = vi.fn(async () => ({
			ok: true,
			message: "Verified @chief_bot (142ms) — delivered to 1 chat",
		}));
		const execSettings: BotExecutiveSettings = {
			...defaultExecutiveSettings(),
			messagingChannels: [
				{
					id: "ch-tg-1",
					kind: "telegram",
					name: "My Telegram",
					enabled: true,
					botTokenConfigured: true,
					chatId: "12345",
					updatedAt: 1000,
				},
				{
					id: "ch-feishu-1",
					kind: "feishu",
					name: "Team Feishu",
					enabled: true,
					webhookUrl: "https://open.feishu.cn/hook/abc",
					updatedAt: 1000,
				},
			],
		};

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			savedRemoteHosts: [{ id: "h1", name: "VPS", baseUrl: "https://vps.example.com", lastConnectedAt: 1 }],
			companionLocalStatus: {
				connected: true,
				remoteUrl: "https://vps.example.com",
				nodeId: "mac-1",
				lastSyncAt: null,
				error: null,
			},
			executiveSettings: execSettings,
			loadExecutiveSettings: vi.fn(async () => execSettings),
			loadChannelStatuses: vi.fn(async () => []),
			loadSavedRemoteHosts: vi.fn(async () => []),
			loadCompanionNodes: vi.fn(async () => []),
			refreshCompanionLocalStatus: vi.fn(async () => useBotHostStore.getState().companionLocalStatus),
			refreshDockerStatus: vi.fn(async () => null),
			syncCompanionNow,
			testMessagingChannel,
		});

		await mount(<HostSettingsModal open={true} onClose={vi.fn()} />);

		// F-09: Sync now button
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-companion-sync-btn]")?.click();
			await Promise.resolve();
		});
		expect(syncCompanionNow).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-companion-feedback]")?.textContent).toContain("4 memories, 2 open loops");

		// F-22 / F-23: Expand channels -> capability badges & Telegram res.message
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-channels-toggle]")?.click();
			await Promise.resolve();
		});
		const tgCard = document.querySelector('[data-executive-channel="ch-tg-1"]');
		const feishuCard = document.querySelector('[data-executive-channel="ch-feishu-1"]');
		expect(tgCard?.querySelector('[data-channel-capability="two-way"]')?.textContent).toContain(
			"Two-way interactive",
		);
		expect(feishuCard?.querySelector('[data-channel-capability="outbound-only"]')?.textContent).toContain(
			"Outbound notifications only",
		);

		const tgTestBtn = Array.from(tgCard?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(b =>
			b.textContent?.includes("Test delivery"),
		);
		await act(async () => {
			tgTestBtn?.click();
			await Promise.resolve();
		});
		expect(tgCard?.textContent).toContain("Verified @chief_bot (142ms) — delivered to 1 chat");
	});

	it("P1-15 / P1-52 / P2-37: BotSettingsPanel clears isDirty when external update catches up, syncs ownerBotId & adminBotId, and excludes chief preset for workers", async () => {
		const updateGroup = vi.fn(async (_id, patch) => ({
			...group,
			...patch,
		}));
		const group: BotGroup = {
			id: "grp-1",
			name: "Core Room",
			notice: "",
			memberIds: [CHIEF.id, WORKER.id],
			adminBotId: CHIEF.id,
			ownerBotId: WORKER.id,
			mode: "admin",
			workDir: null,
			createdAt: 1000,
			updatedAt: 1000,
		};

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF, WORKER],
			groups: [group],
			updateGroup,
		});

		const dirtySpy = vi.fn();
		// 1. Worker preset picker excludes "chief" (P2-37) and isDirty clears when external update matches draft (P1-15)
		await mount(<BotSettingsPanel activeBot={WORKER} activeGroup={null} onDirtyChange={dirtySpy} />);
		const presetTexts = Array.from(document.querySelectorAll("[data-bot-role-presets] button")).map(
			b => b.textContent ?? "",
		);
		expect(presetTexts.some(label => /Chief of Staff/i.test(label))).toBe(false);

		const nameInput = document.querySelector<HTMLInputElement>("input");
		await act(async () => {
			setReactControlValue(nameInput, "OpsRenamed");
		});
		expect(dirtySpy).toHaveBeenLastCalledWith(true);

		// External update sets name to "OpsRenamed" -> isDirty must immediately flip back to false!
		await mount(
			<BotSettingsPanel activeBot={{ ...WORKER, name: "OpsRenamed" }} activeGroup={null} onDirtyChange={dirtySpy} />,
		);
		expect(dirtySpy).toHaveBeenLastCalledWith(false);

		// 2. Group coordinator prefers ownerBotId and saves both adminBotId & ownerBotId (P1-52)
		await mount(<BotSettingsPanel activeBot={null} activeGroup={group} />);
		const selects = document.querySelectorAll<HTMLSelectElement>("select");
		const coordSelect = Array.from(selects).find(sel => sel.value === WORKER.id);
		expect(coordSelect).toBeDefined();
		await act(async () => {
			setReactControlValue(coordSelect ?? null, CHIEF.id);
		});
		const saveBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Save",
		);
		await act(async () => {
			saveBtn?.click();
			await Promise.resolve();
		});
		expect(updateGroup).toHaveBeenCalledWith(
			group.id,
			expect.objectContaining({ adminBotId: CHIEF.id, ownerBotId: CHIEF.id }),
		);
	});

	it("P2-05 / P1-50 / P1-51 / P1-55 / P1-65 / P2-01 / P2-04: BotViewCardRenderer safe fallback + BotChatPanel slash dispatch, remote payload budget, Chief cross-bot proposals, roundtable filtering, branch origin guard, and steer gating", async () => {
		// P2-05: Unknown ViewCard kind renders read-only fallback with ZERO action buttons
		const unknownCard = {
			id: "vc-unknown",
			kind: "future_widget" as BotViewCard["kind"],
			title: "Future Widget",
			state: "pending" as const,
			data: { description: "Read-only preview" },
		};
		await mount(<BotViewCardRenderer card={unknownCard} />);
		expect(document.querySelector('[data-view-card-unsupported="future_widget"]')).not.toBeNull();
		expect(document.querySelectorAll("button")).toHaveLength(0);

		// P1-50: Cumulative remote base64 budget (< 15 MiB)
		const attA: BotAttachment = {
			id: "a1",
			kind: "file",
			name: "a.bin",
			mimeType: "application/octet-stream",
			size: 7 * 1024 * 1024,
			data: "x".repeat(9 * 1024 * 1024),
		};
		const attB: BotAttachment = {
			id: "a2",
			kind: "file",
			name: "b.bin",
			mimeType: "application/octet-stream",
			size: 7 * 1024 * 1024,
			data: "y".repeat(9 * 1024 * 1024),
		};
		const budgeted = filterAttachmentsWithinRemoteBudget([attA], [attB]);
		expect(budgeted.accepted).toHaveLength(0);
		expect(budgeted.rejected).toEqual([attB]);

		// P1-51, P1-55, P1-65, P2-01, P2-04 in BotChatPanel
		const sendMessage = vi.fn(async () => {});
		const onOpenDrawer = vi.fn();
		const loadGroupMessages = vi.fn(async () => {});
		const selectThread = vi.fn(async () => {});
		const proposalForWorker: BotRoutineProposal = {
			id: "prop-worker",
			botId: WORKER.id,
			runId: "run-prop-1",
			action: "create",
			routineId: null,
			name: "Nightly check",
			prompt: "Check alerts",
			schedule: { kind: "interval", everyMs: 3_600_000, anchor: 1000 },
			enabled: true,
			expectedUpdatedAt: null,
			state: "pending",
			createdAt: Date.now(),
			resolvedAt: null,
			resultRoutineId: null,
			error: null,
		};
		const groupOriginatedRun: BotRun = {
			id: "run-grp-origin",
			botId: CHIEF.id,
			groupId: "grp-1",
			routineId: null,
			trigger: "message",
			state: "succeeded",
			createdAt: Date.now() - 2000,
			startedAt: Date.now() - 2000,
			endedAt: Date.now() - 1000,
			error: null,
		};
		const dmOriginatedRun: BotRun = {
			id: "run-dm-origin",
			botId: CHIEF.id,
			groupId: null,
			routineId: null,
			trigger: "message",
			state: "succeeded",
			createdAt: Date.now() - 1500,
			startedAt: Date.now() - 1500,
			endedAt: Date.now() - 500,
			error: null,
		};
		const groupSession: BotGroupSession = {
			id: "gs-from-grp",
			groupId: "grp-1",
			groupName: "Ops Room",
			initiatedByBotId: CHIEF.id,
			originRunId: groupOriginatedRun.id,
			topic: "Should NOT leak to Chief DM",
			status: "running",
			currentRound: 1,
			maxRounds: 2,
			participantIds: [CHIEF.id, WORKER.id],
			activeSpeakerIds: [],
			passedByRound: {},
			conclusionSummary: null,
			humanIntervened: false,
			startedAt: Date.now() - 1900,
			endedAt: null,
		};
		const dmSession: BotGroupSession = {
			...groupSession,
			id: "gs-from-dm",
			originRunId: dmOriginatedRun.id,
			topic: "Valid DM Roundtable",
		};
		const routineActiveRun: BotRun = {
			id: "run-routine-active",
			botId: CHIEF.id,
			routineId: "rt-1",
			trigger: "routine",
			state: "running",
			createdAt: Date.now() - 500,
			startedAt: Date.now() - 500,
			endedAt: null,
			error: null,
		};
		const queuedRun: BotRun = {
			id: "run-q-1",
			botId: CHIEF.id,
			routineId: null,
			trigger: "message",
			state: "queued",
			createdAt: Date.now() - 100,
			startedAt: null,
			endedAt: null,
			error: null,
		};
		const queuedMsg: BotMessage = {
			id: "msg-q-1",
			botId: CHIEF.id,
			runId: queuedRun.id,
			role: "user",
			content: "Queued follow-up",
			createdAt: Date.now() - 100,
		};

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF, WORKER],
			messagesLoadedByBot: { [CHIEF.id]: true },
			messages: { [CHIEF.id]: [queuedMsg] },
			runs: [groupOriginatedRun, dmOriginatedRun, routineActiveRun, queuedRun],
			routineProposals: [proposalForWorker],
			groupSessions: [groupSession, dmSession],
			groupMessagesLoaded: { "grp-1": true },
			groupMessages: { "grp-1": [] },
			sendMessage,
			loadGroupMessages,
			selectThread,
			loadMessages: vi.fn(async () => {}),
		});

		await mount(<BotChatPanel bot={CHIEF} onOpenDrawer={onOpenDrawer} />);

		// P1-65: Chief surfaces cross-bot proposal belonging to WORKER
		expect(document.body.textContent).toContain("Nightly check");

		// P1-55: Group-originated roundtable excluded from Chief DM; DM roundtable included
		expect(document.body.textContent).not.toContain("Should NOT leak to Chief DM");
		expect(document.body.textContent).toContain("Valid DM Roundtable");

		// P2-04: Steer button hidden while activeRun is a non-steerable routine run
		expect(document.querySelector('[data-bot-queued-steer="run-q-1"]')).toBeNull();

		// P1-51: Submitting exact "/memory " via Send button opens memory drawer instead of sending to LLM
		const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
		await act(async () => {
			setReactControlValue(textarea, "/memory ");
		});
		const sendBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
		await act(async () => {
			sendBtn?.click();
			await Promise.resolve();
		});
		expect(onOpenDrawer).toHaveBeenCalledWith("memory");
		expect(sendMessage).not.toHaveBeenCalled();

		// P2-01: Jumping to deleted parentThreadId falls back to main thread (null)
		const orphanBranch: BotThread = {
			id: "th-child",
			botId: CHIEF.id,
			title: "Child branch",
			parentThreadId: "th-deleted-parent",
			branchMessageId: "msg-orig",
			archived: false,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		await act(async () => {
			useBotHostStore.setState({
				threadsByBot: { [CHIEF.id]: [orphanBranch] },
				activeThreadIdByBot: { [CHIEF.id]: orphanBranch.id },
				threadMessagesLoaded: { [orphanBranch.id]: true },
				threadMessages: { [orphanBranch.id]: [] },
			});
		});
		const jumpOriginBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(b =>
			b.textContent?.includes("Jump to origin"),
		);
		await act(async () => {
			jumpOriginBtn?.click();
			await Promise.resolve();
		});
		expect(selectThread).toHaveBeenCalledWith(CHIEF.id, null);
	});

	it("P1-60 / P2-07 / P2-08 / P2-09: GroupChatPanel strips @everyone on retry, prefixes @senderName on specialist ViewCard, clears localOwnerOverride on catch-up, and extracts clipboard items", async () => {
		// P2-09: extractClipboardFiles falls back to clipboardData.items
		const pastedFile = new File(["img"], "shot.png", { type: "image/png" });
		const mockClipboard = {
			files: [] as unknown as FileList,
			items: [{ kind: "file", getAsFile: () => pastedFile }] as unknown as DataTransferItemList,
		} as unknown as DataTransfer;
		expect(extractClipboardFiles(mockClipboard)).toEqual([pastedFile]);

		const group: BotGroup = {
			id: "grp-2",
			name: "Squad",
			notice: "",
			memberIds: [CHIEF.id, WORKER.id],
			adminBotId: CHIEF.id,
			ownerBotId: CHIEF.id,
			mode: "admin",
			workDir: null,
			createdAt: 1000,
			updatedAt: 1000,
		};
		const sendGroupMessage = vi.fn(async () => {});
		const answerViewCard = vi.fn(async () => true);
		const broadcastPrompt: BotGroupMessage = {
			id: "gm-u-bc",
			groupId: group.id,
			runId: null,
			senderKind: "user",
			senderBotId: null,
			content: "@everyone @Chief inspect logs",
			mentions: [CHIEF.id, WORKER.id],
			intent: "visible",
			createdAt: 1000,
		};
		const opsReply: BotGroupMessage = {
			id: "gm-ops-card",
			groupId: group.id,
			runId: "r-ops",
			senderKind: "bot",
			senderBotId: WORKER.id,
			content: "Should I restart?",
			mentions: [],
			intent: "visible",
			viewCard: {
				id: "vc-ops-1",
				kind: "options",
				title: "Restart pod?",
				state: "pending",
				data: { options: ["Restart now"] },
			},
			createdAt: 2000,
		};

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF, WORKER],
			groups: [group],
			groupMessagesLoaded: { [group.id]: true },
			groupMessages: { [group.id]: [broadcastPrompt, opsReply] },
			sendGroupMessage,
			answerViewCard,
		});

		await mount(<GroupChatPanel group={group} />);

		// P2-07: Answering non-owner specialist's ViewCard prefixes @Ops
		const optBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Restart now",
		);
		await act(async () => {
			optBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(sendGroupMessage).toHaveBeenCalledWith(group.id, "@Ops Restart now");
		expect(answerViewCard).toHaveBeenCalledWith("group", group.id, opsReply.id, "Restart now", undefined);

		// P1-60: Regenerating Ops's reply strips @everyone and non-target @Chief
		sendGroupMessage.mockClear();
		const retryBtn = document
			.querySelector('[data-bot-message-id="gm-ops-card"]')
			?.querySelector<HTMLButtonElement>('button[aria-label="Regenerate reply"]');
		await act(async () => {
			retryBtn?.click();
			await Promise.resolve();
		});
		expect(sendGroupMessage).toHaveBeenCalledWith(group.id, "@Ops inspect logs");
	});

	it("P2-33 / P2-36 / F-15: BotRosterSidebar shows offline for disconnected local-docker, keeps depth-3+ swarm workers in cluster, and renders stopped badge", async () => {
		const stoppedBot: BotProfile = { ...WORKER, id: "bot-stopped", name: "PausedBot", status: "stopped" };
		const lead: BotProfile = { ...WORKER, id: "lead", name: "Lead", parentBotId: CHIEF.id };
		const depth1: BotProfile = { ...WORKER, id: "d1", name: "D1", parentBotId: lead.id };
		const ephA: BotProfile = { ...WORKER, id: "e1", name: "E1", parentBotId: depth1.id, ephemeral: true };
		const ephB: BotProfile = { ...WORKER, id: "e2", name: "E2", parentBotId: depth1.id, ephemeral: true };
		const ephC: BotProfile = { ...WORKER, id: "e3", name: "E3", parentBotId: depth1.id, ephemeral: true };
		const ephD: BotProfile = { ...WORKER, id: "e4", name: "E4", parentBotId: depth1.id, ephemeral: true };
		const depth3Child: BotProfile = {
			...WORKER,
			id: "e1-sub",
			name: "DeepSubWorker",
			parentBotId: ephA.id,
			ephemeral: true,
		};

		useBotHostStore.setState({
			hostMode: "local-docker",
			connected: false,
			connecting: false,
			connectionState: "disconnected",
			error: null,
			bots: [CHIEF, stoppedBot, lead, depth1, ephA, ephB, ephC, ephD, depth3Child],
			activeBotId: CHIEF.id,
			activeTarget: { kind: "bot", id: CHIEF.id },
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		// F-15: Stopped bot badge rendered clearly
		expect(document.querySelector('[data-bot-stopped-badge="bot-stopped"]')?.textContent).toContain("Stopped");

		// P2-36: Depth-3+ descendant DeepSubWorker stays collapsed inside swarm cluster instead of leaking outside
		expect(document.body.textContent).not.toContain("DeepSubWorker");

		// P2-33: Active local-docker disconnected without error shows "offline" (never stuck "connecting")
		const dockerNode = document.querySelector('[data-host-node="local-docker"]');
		expect(dockerNode?.getAttribute("data-host-status")).toBe("offline");
	});

	it("P1-63 / P2-12 / P2-13 / P2-35: RoutinesPanel excludes heartbeat from daily cap, BotWaitingPopover shows full ask_back question, BotActivityPanel handles retired names/track:*/cache tokens, and BotConnectionBanner grace timer recovers", async () => {
		// P1-63: RoutinesPanel excludes heartbeat from localCount daily cap
		const hbRoutine: BotRoutine = {
			id: "rt-hb",
			botId: CHIEF.id,
			name: "Heartbeat",
			prompt: "ping",
			schedule: { kind: "interval", everyMs: 600_000, anchor: 1000 },
			enabled: true,
			nextRunAt: Date.now() + 600_000,
			track: "heartbeat",
			createdAt: 1000,
			updatedAt: 1000,
		};
		const customRoutine: BotRoutine = {
			...hbRoutine,
			id: "rt-custom",
			name: "Custom",
			track: "custom",
		};
		const now = Date.now();
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF],
			routines: [hbRoutine, customRoutine],
			runs: [
				{
					id: "r-hb-1",
					botId: CHIEF.id,
					routineId: "rt-hb",
					trigger: "routine",
					state: "succeeded",
					createdAt: now - 1000,
					startedAt: now - 1000,
					endedAt: now - 500,
					error: null,
				},
				{
					id: "r-cust-1",
					botId: CHIEF.id,
					routineId: "rt-custom",
					trigger: "routine",
					state: "succeeded",
					createdAt: now - 1000,
					startedAt: now - 1000,
					endedAt: now - 500,
					error: null,
				},
			],
		});
		await mount(<RoutinesPanel bot={CHIEF} />);
		expect(document.body.textContent).toContain("1 / 24");

		// P2-12: BotWaitingPopover displays full ask_back question + #workRef + toBotName when expanded
		const waitingDelegation: BotDelegation = {
			id: "del-ask",
			workRef: "W7",
			fromBotId: CHIEF.id,
			toBotId: WORKER.id,
			toBotName: "Ops Specialist",
			goal: "Check DB",
			state: "waiting",
			result: "Which production database replica should I inspect before applying the migration?",
			createdAt: now,
			updatedAt: now,
		};
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF],
			delegations: [waitingDelegation],
		});
		await mount(
			<BotWaitingPopover
				bots={[CHIEF]}
				groups={[]}
				approvals={[]}
				deferredApprovals={[]}
				humanRequests={[]}
				routineProposals={[]}
				delegations={[waitingDelegation]}
				onSelectTarget={vi.fn()}
			/>,
		);
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-bot-waiting-trigger]")?.click();
		});
		expect(document.querySelector('[data-waiting-delegation-meta="del:del-ask"]')?.textContent).toContain("#W7");
		expect(document.querySelector('[data-waiting-delegation-meta="del:del-ask"]')?.textContent).toContain(
			"Ops Specialist",
		);
		expect(document.querySelector('[data-waiting-delegation-question="del:del-ask"]')?.textContent).toContain(
			"Which production database replica should I inspect before applying the migration?",
		);

		// P2-12 & P2-13: BotActivityPanel uses fromBotName/toBotName fallback, hides retry for track:* & deleted routines, and includes cache tokens
		const retiredDelegation: BotDelegation = {
			id: "del-ret",
			workRef: "W9",
			fromBotId: "uuid-from-deleted",
			fromBotName: "RetiredLead",
			toBotId: "uuid-to-deleted",
			toBotName: "RetiredWorker",
			goal: "Done task",
			state: "done",
			result: "ok",
			createdAt: now,
			updatedAt: now,
		};
		const syntheticTrackRun: BotRun = {
			id: "run-track-fail",
			botId: CHIEF.id,
			routineId: "track:heartbeat",
			trigger: "routine",
			state: "failed",
			createdAt: now,
			startedAt: now,
			endedAt: now + 500,
			error: "Track err",
			inputTokens: 100,
			outputTokens: 50,
			cacheReadTokens: 1850,
			cacheWriteTokens: 0,
			costUsd: 0.01,
		};
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF],
			routines: [],
			delegations: [retiredDelegation],
			runs: [syntheticTrackRun],
		});
		await mount(<BotActivityPanel />);
		expect(document.body.textContent).toContain("RetiredLead → RetiredWorker");
		expect(document.body.textContent).toContain("2.0k tok");
		expect(document.querySelector('button[aria-label="Retry"]')).toBeNull();

		// P2-35: BotConnectionBanner appears after 5s grace period even with early wake jitter
		vi.useFakeTimers();
		vi.setSystemTime(10_000);
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connected: false,
			connectionState: "reconnecting",
			reconnectingSince: 10_000,
			hostBootstrapLoaded: true,
			error: null,
		});
		await mount(<BotConnectionBanner />);
		expect(document.querySelector("[data-bot-connection-banner]")).toBeNull();
		await act(async () => {
			vi.advanceTimersByTime(5_050);
		});
		expect(document.querySelector("[data-bot-connection-banner]")).not.toBeNull();
	});

	it("verifier regression #19: preserves unsaved Executive Settings edits across background snapshot refreshes, localizes invalid timezone errors, and preserves unsaved BrainFS edits across transient WS reconnect", async () => {
		// 1. BotAutonomyMonitor preserves dirty Executive Settings across snapshot refreshes & shows localized invalid timezone error
		const execSettings: BotExecutiveSettings = defaultExecutiveSettings();
		const baseSnapshot: BotAutonomySnapshot = {
			botId: CHIEF.id,
			collectedAt: 1000,
			hostMode: "local",
			hostBackend: "native",
			executive: {
				enabled: true,
				autonomyTrack: "executive",
				shadowAdvisorEnabled: true,
				shadowAdvisorMaxRounds: 2,
				quietHoursEnabled: false,
				inQuietHours: false,
				quietHoursRange: "23:00–08:00",
				heartbeatIntervalMin: 60,
				sleepDreamIntervalHours: 6,
				proactiveDailyQuota: 5,
			},
			tracks: [],
			recentCalls: [],
			extensions: [],
			evolutions: [],
			labServices: [],
			labScripts: [],
			activityHealth: [],
			companionNodes: [],
			companionLocalStatus: null,
			subconscious: {
				activeLoopsCount: 0,
				overdueLoopsCount: 0,
				pendingThoughtsCount: 0,
				pendingDeferredCount: 0,
				pendingHumanRequestsCount: 0,
				openLoops: [],
				innerThoughts: [],
				pendingDeferred: [],
				pendingHumanRequests: [],
			},
			activeWaits: [],
		};
		const updateExecutiveSettings = vi.fn(async () => execSettings);
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF],
			autonomySnapshot: baseSnapshot,
			executiveSettings: execSettings,
			loadAutonomySnapshot: vi.fn(async () => baseSnapshot),
			loadExecutiveSettings: vi.fn(async () => execSettings),
			updateExecutiveSettings,
		});

		await mount(<BotAutonomyMonitor botId={CHIEF.id} />);
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-autonomy-settings-toggle]")?.click();
		});
		// User edits Master Pause + enables Quiet Hours + types custom timezone
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-exec-master-toggle]")?.click();
			document.querySelector<HTMLButtonElement>("[data-exec-quiet-toggle]")?.click();
		});
		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-exec-quiet-tz]"), "Not/A_Zone");
		});
		// Simulate background live refresh updating `autonomySnapshot` (must NOT overwrite dirty user edits!)
		await act(async () => {
			useBotHostStore.setState({
				autonomySnapshot: { ...baseSnapshot, collectedAt: 2000 },
			});
			await Promise.resolve();
		});
		expect(document.querySelector<HTMLButtonElement>("[data-exec-master-toggle]")?.getAttribute("aria-checked")).toBe(
			"false",
		);
		expect(document.querySelector<HTMLInputElement>("[data-exec-quiet-tz]")?.value).toBe("Not/A_Zone");

		// Submitting invalid timezone shows localized error and does NOT call updateExecutiveSettings
		await act(async () => {
			const form = document.querySelector<HTMLFormElement>("[data-autonomy-settings-form]");
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(updateExecutiveSettings).not.toHaveBeenCalled();
		expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain(
			"Invalid IANA time zone: Not/A_Zone",
		);

		// 2. BotBrainPanel preserves selectedPath, editing mode, and unsaved draftContent across transient WS disconnect -> reconnect
		const files: BotBrainFileEntry[] = [{ path: "USER.md", size: 40, updatedAt: 1000 }];
		const loadBrainFiles = vi.fn(async () => files);
		const loadBrainCommits = vi.fn(async () => []);
		const readBrainFile = vi.fn(async () => "Initial user notes");
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://remote-a.example.com", token: "tok" },
			loadBrainFiles,
			loadBrainCommits,
			readBrainFile,
		});

		await mount(<BotBrainPanel />);
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-brain-file="USER.md"]')?.click();
			await Promise.resolve();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-brain-edit]")?.click();
		});
		await act(async () => {
			setReactControlValue(
				document.querySelector<HTMLTextAreaElement>("[data-brain-editor]"),
				"Unsaved important edits",
			);
		});
		expect(document.querySelector<HTMLTextAreaElement>("[data-brain-editor]")?.value).toBe("Unsaved important edits");

		// Transient WS disconnect -> reconnect on the SAME host must NOT discard unsaved edits!
		await act(async () => {
			useBotHostStore.setState({ connected: false, connectionState: "reconnecting" });
			await Promise.resolve();
		});
		await act(async () => {
			useBotHostStore.setState({ connected: true, connectionState: "connected" });
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(document.querySelector<HTMLTextAreaElement>("[data-brain-editor]")?.value).toBe("Unsaved important edits");
		expect(loadBrainFiles).toHaveBeenCalledTimes(2);
	});
});
