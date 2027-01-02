import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotBrainCommit,
	BotBrainFileEntry,
	BotFileEntry,
	BotGroup,
	BotGroupMessage,
	BotGroupSession,
	BotMemoryItem,
	BotMessage,
	BotProfile,
	BotRoutine,
	BotRun,
	BotThread,
} from "../../../shared/bot-protocol";
import { I18nProvider, translate } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { BotBrainPanel } from "./BotBrainPanel";
import { BotChatPanel } from "./BotChatPanel";
import { BotComputerPanel } from "./BotComputerPanel";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { BotSideQuestionPanel } from "./BotSideQuestionPanel";
import { BotTeammateSplitPanel } from "./BotTeammateSplitPanel";
import { BotWindow } from "./BotWindow";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { GroupChatPanel } from "./GroupChatPanel";

const { document, window, Event, CustomEvent, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.CustomEvent = CustomEvent;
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
const initialUiState = useUiStore.getState();
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function getReactProps(el: Element | null): Record<string, unknown> {
	if (!el) return {};
	const key = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

function setReactControlValue(
	el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null,
	value: string,
): void {
	if (!el) return;
	const props = getReactProps(el) as {
		onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
	};
	if (el.tagName !== "SELECT") {
		el.value = value;
	}
	props.onChange?.({ target: { value }, currentTarget: { value } });
}

async function flush(ms = 0): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, ms);
		await promise;
	});
}

async function mount(element: ReactElement, active = true): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<BotWorkspaceActiveContext.Provider value={active}>{element}</BotWorkspaceActiveContext.Provider>
			</I18nProvider>,
		);
	});
	await flush();
}

async function click(el: Element | null): Promise<void> {
	if (!el) throw new Error("Missing element to click");
	await act(async () => {
		el.dispatchEvent(new Event("click", { bubbles: true }));
	});
	await flush();
}

function makeBot(overrides: Partial<BotProfile> = {}): BotProfile {
	return {
		id: "bot-chief",
		name: "Chief",
		avatar: "🤖",
		role: "Lead",
		instructions: "",
		model: "anthropic/claude-sonnet-4-6",
		engine: "omp",
		thinkingLevel: "off",
		avatarColor: "#3b82f6",
		avatarShape: "orb",
		status: "ready",
		isMain: true,
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function makeGroup(overrides: Partial<BotGroup> = {}): BotGroup {
	return {
		id: "grp-1",
		name: "War Room",
		notice: "",
		memberIds: ["bot-chief"],
		ownerBotId: "bot-chief",
		adminBotId: "bot-chief",
		mode: "admin",
		workDir: null,
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function makeThread(overrides: Partial<BotThread> = {}): BotThread {
	return {
		id: "th-1",
		botId: "bot-chief",
		title: "Side Exploration",
		parentThreadId: null,
		branchMessageId: null,
		archived: false,
		createdAt: 100,
		updatedAt: 200,
		...overrides,
	};
}

function makeMessage(overrides: Partial<BotMessage> = {}): BotMessage {
	return {
		id: "msg-1",
		botId: "bot-chief",
		runId: null,
		role: "user",
		content: "Hello",
		createdAt: 1000,
		...overrides,
	};
}

function makeRun(overrides: Partial<BotRun> = {}): BotRun {
	return {
		id: "run-1",
		botId: "bot-chief",
		routineId: null,
		state: "failed",
		trigger: "message",
		createdAt: 1000,
		startedAt: 1100,
		endedAt: 2000,
		error: "Boom",
		...overrides,
	};
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	useUiStore.setState(initialUiState, true);
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("Wave 5 Flow D Audit UI Fixes (UX-D01..UX-D14)", () => {
	it("UX-D01: BotSideQuestionPanel promotes with groupId and preserves aside with inline error on failure", async () => {
		const bot = makeBot();
		const promoteAsideToChat = vi.fn(async () => ({ ok: false, error: "Network failed" }));
		useBotHostStore.setState({
			bots: [bot],
			asideByBot: {
				[bot.id]: {
					id: "aside-1",
					botId: bot.id,
					question: "What is the SLA?",
					answer: "99.9%",
					status: "complete",
					createdAt: 1,
					updatedAt: 2,
				},
			},
			promoteAsideToChat,
		});
		const onClose = vi.fn();
		await mount(<BotSideQuestionPanel bot={bot} groupId="grp-ops" onClose={onClose} />);

		await click(document.querySelector("[data-bot-aside-promote]"));
		expect(promoteAsideToChat).toHaveBeenCalledWith(bot.id, { groupId: "grp-ops" });
		expect(onClose).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Network failed");
		expect(document.querySelector("[data-bot-aside-answer]")).not.toBeNull();
	});

	it("UX-D02: BotChatPanel and BotTeammateSplitPanel show paused-bot banner with 1-click Start button", async () => {
		const stopped = makeBot({ id: "bot-paused", name: "PausedBot", status: "stopped" });
		const startBot = vi.fn(async () => stopped);
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [stopped],
			messages: { [stopped.id]: [] },
			messagesLoadedByBot: { [stopped.id]: true },
			startBot,
		});

		await mount(<BotChatPanel bot={stopped} />);
		expect(document.querySelector("[data-bot-paused-banner]")).not.toBeNull();
		await click(document.querySelector("[data-bot-paused-start]"));
		expect(startBot).toHaveBeenCalledWith(stopped.id);

		// Also verify BotTeammateSplitPanel
		await act(async () => {
			root?.unmount();
			root = null;
		});
		container?.remove();
		container = null;

		startBot.mockClear();
		await mount(<BotTeammateSplitPanel bot={stopped} onOpenInMain={() => {}} />);
		expect(document.querySelector("[data-bot-paused-banner]")).not.toBeNull();
		await click(document.querySelector("[data-bot-paused-start]"));
		expect(startBot).toHaveBeenCalledWith(stopped.id);
	});

	it("UX-D03: BotChatPanel edit-fork cleans up orphaned branch on sendMessage failure and falls back to branch draft if delete fails", async () => {
		const bot = makeBot();
		const msg0 = makeMessage({ id: "msg-0", role: "assistant", content: "Welcome", createdAt: 900 });
		const msg = makeMessage({ id: "msg-orig", role: "user", content: "Original prompt", createdAt: 1000 });
		const msgReply = makeMessage({ id: "msg-reply", role: "assistant", content: "Old reply", createdAt: 1100 });
		const createdThread = makeThread({ id: "th-orphan", branchMessageId: "msg-0" });
		const createBranch = vi.fn(async () => {
			useBotHostStore.setState(s => ({
				activeThreadIdByBot: { ...s.activeThreadIdByBot, [bot.id]: createdThread.id },
				threadsByBot: { ...s.threadsByBot, [bot.id]: [createdThread] },
			}));
			return createdThread;
		});
		const deleteThread = vi.fn(async () => {});
		const selectThread = vi.fn(async () => {});
		const sendMessage = vi.fn(async () => {
			throw new Error("Send failed 500");
		});
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [bot],
			messages: { [bot.id]: [msg0, msg, msgReply] },
			messagesLoadedByBot: { [bot.id]: true },
			createBranch,
			deleteThread,
			selectThread,
			sendMessage,
		});

		await mount(<BotChatPanel bot={bot} />);
		const editBtn = document.querySelector<HTMLButtonElement>(
			`button[aria-label="${translate("bots.action.editResend")}"]`,
		);
		await click(editBtn);
		const composer = document.querySelector<HTMLTextAreaElement>("textarea");
		setReactControlValue(composer, "Edited fork prompt");
		await flush();
		await click(document.querySelector(`button[aria-label="${translate("bots.send")}"]`));
		await flush();

		expect(createBranch).toHaveBeenCalledWith(bot.id, "msg-0");
		expect(deleteThread).toHaveBeenCalledWith("th-orphan");
		expect(selectThread).toHaveBeenCalledWith(bot.id, null);

		// Case 2: if deleteThread also fails, restore draft on branch targetKey without re-arming editForkOrigin.
		deleteThread.mockRejectedValueOnce(new Error("Delete forbidden"));
		await click(document.querySelector(`button[aria-label="${translate("bots.send")}"]`));
		await flush();
		expect(useBotHostStore.getState().draftsByTarget[`bot:${bot.id}:thread:th-orphan`]?.text).toBe(
			"Edited fork prompt",
		);
	});

	it("UX-D04: BotChatPanel shows archived-branch jump banner and both Bot/Group panels auto-page boundedly on jump", async () => {
		const bot = makeBot();
		const unarchiveThread = vi.fn(async () => makeThread({ id: "th-arch", title: "Old Branch", archived: false }));
		const selectThread = vi.fn(async () => {});
		const requestJumpToRun = vi.fn();
		const loadOlderMessages = vi.fn(async () => 1);
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [bot],
			messages: { [bot.id]: [makeMessage({ id: "msg-latest" })] },
			messagesLoadedByBot: { [bot.id]: true },
			hasMoreMessagesByBot: { [bot.id]: true },
			jumpToRunRequest: {
				target: { kind: "bot", id: bot.id },
				runId: "run-arch",
				messageId: "msg-arch",
				threadId: "th-arch",
				archivedThreadId: "th-arch",
				archivedThreadTitle: "Old Branch",
				nonce: 1,
			},
			unarchiveThread,
			selectThread,
			requestJumpToRun,
			loadOlderMessages,
		});

		await mount(<BotChatPanel bot={bot} />);
		const banner = document.querySelector("[data-bot-archived-jump-banner]");
		expect(banner).not.toBeNull();
		expect(banner?.textContent).toContain("Old Branch");
		await click(document.querySelector("[data-bot-archived-jump-unarchive]"));
		expect(unarchiveThread).toHaveBeenCalledWith(bot.id, "th-arch");
		expect(selectThread).toHaveBeenCalledWith(bot.id, "th-arch");
		expect(requestJumpToRun).toHaveBeenCalledWith({ kind: "bot", id: bot.id }, "run-arch", "msg-arch", "th-arch");

		// When archivedThreadTitle arrives null (not preloaded), BotChatPanel hydrates title via listArchivedThreads (#214).
		const listArchivedThreads = vi.fn(async () => [
			makeThread({ id: "th-lazy", title: "Lazy Archived Branch", archived: true }),
		]);
		await act(async () => {
			useBotHostStore.setState({
				listArchivedThreads,
				jumpToRunRequest: {
					target: { kind: "bot", id: bot.id },
					runId: "run-lazy",
					messageId: "msg-lazy",
					threadId: "th-lazy",
					archivedThreadId: "th-lazy",
					archivedThreadTitle: null,
					nonce: 99,
				},
			});
		});
		await flush();
		expect(listArchivedThreads).toHaveBeenCalledWith(bot.id);
		expect(document.querySelector("[data-bot-archived-jump-banner]")?.textContent).toContain("Lazy Archived Branch");

		// Normal jump to missing message exhausts pagination cleanly and pushes info toast.
		loadOlderMessages.mockResolvedValue(0);
		await act(async () => {
			useBotHostStore.setState({
				hasMoreMessagesByBot: { [bot.id]: true },
				jumpToRunRequest: {
					target: { kind: "bot", id: bot.id },
					runId: "run-missing",
					messageId: "msg-missing",
					nonce: 2,
				},
			});
		});
		await flush(120);
		expect(loadOlderMessages).toHaveBeenCalledTimes(1);
		expect(useToastStore.getState().toasts.some(t => t.message === translate("bots.jump.messageNotFound"))).toBe(
			true,
		);
	});

	it("UX-D05 & UX-D06: BotComputerPanel surfaces actionError inside fullscreen VNC modal and guards unsaved edits on New File", async () => {
		const bot = makeBot();
		const entries: BotFileEntry[] = [{ name: "a.txt", path: "a.txt", kind: "file", size: 5, updatedAt: 1 }];
		const listFiles = vi.fn(async () => entries);
		const readFile = vi.fn(async () => "hello");
		const writeFile = vi.fn(async () => {});
		const runTerminal = vi.fn(async () => {
			throw new Error("Screenshot daemon failed");
		});
		useBotHostStore.setState({
			hostMode: "local-docker",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "http://127.0.0.1:9999", token: "tok" },
			bots: [bot],
			computers: {
				[bot.id]: {
					botId: bot.id,
					state: "running",
					takeover: false,
					containerId: "cid",
					ip: "127.0.0.1",
				},
			},
			filesCache: { [bot.id]: { ".": entries } },
			listFiles,
			readFile,
			writeFile,
			runTerminal,
			refreshContainerStats: vi.fn(async () => null),
			createWatchVncUrl: vi.fn(async () => "http://127.0.0.1:9999/vnc?ticket=1"),
			createVncUrl: vi.fn(async () => "http://127.0.0.1:9999/vnc?ticket=2"),
		});

		await mount(<BotComputerPanel bot={bot} onOpenSettings={() => {}} />);
		// Open existing file and modify it so fileDirty is true.
		const fileBtn = [...document.querySelectorAll("button")].find(el => (el.textContent ?? "").includes("a.txt"));
		await click(fileBtn ?? null);
		const editor = document.querySelector<HTMLTextAreaElement>("textarea");
		expect(editor).not.toBeNull();
		setReactControlValue(editor, "unsaved edit");
		await flush();

		// Create a new file while dirty -> must open unsaved-changes ConfirmDialog instead of clobbering.
		const newFileBtn = [...document.querySelectorAll("button")].find(
			el => el.getAttribute("aria-label") === translate("bots.files.newFile"),
		);
		await click(newFileBtn ?? null);
		const createInput = document.querySelector<HTMLInputElement>("[data-files-create-input]");
		setReactControlValue(createInput, "b.txt");
		await flush();
		const createForm = document.querySelector<HTMLFormElement>('[data-files-create-form="file"]');
		expect(createForm).not.toBeNull();
		await act(async () => {
			const props = getReactProps(createForm) as { onSubmit?: (e: { preventDefault: () => void }) => void };
			props.onSubmit?.({ preventDefault: () => {} });
		});
		await flush();
		expect(writeFile).toHaveBeenCalledWith(bot.id, "b.txt", "");
		expect(document.body.textContent).toContain(translate("bots.unsavedChangesTitle"));

		// Cancel discard -> keeps unsaved edit intact.
		const cancelBtn = [...document.querySelectorAll("button")].find(
			el => (el.textContent ?? "").trim() === translate("common.cancel"),
		);
		await click(cancelBtn ?? null);
		expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("unsaved edit");

		// Expand VNC modal & trigger failing screenshot -> error appears INSIDE the modal.
		const expandBtn = [...document.querySelectorAll("button")].find(
			el => el.getAttribute("aria-label") === translate("bots.expandDesktop"),
		);
		await click(expandBtn ?? null);
		await click(document.querySelector("[data-vnc-modal-screenshot]"));
		const modal = document.querySelector('[role="dialog"]');
		expect(modal?.textContent).toContain("Screenshot daemon failed");
	});

	it("UX-D07 & UX-D12: BotWindow export menu Escape stops propagation and Reset confirm warns about active branches", async () => {
		const bot = makeBot();
		const thread = makeThread({ id: "th-branch-1" });
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			restoreAttempted: true,
			bots: [bot],
			activeBotId: bot.id,
			activeTarget: { kind: "bot", id: bot.id },
			threadsByBot: { [bot.id]: [thread] },
			activeThreadIdByBot: { [bot.id]: thread.id },
			messages: { [bot.id]: [makeMessage()] },
			threadMessages: { [thread.id]: [makeMessage({ id: "m-th" })] },
			messagesLoadedByBot: { [bot.id]: true },
			threadMessagesLoaded: { [thread.id]: true },
			loadMessages: vi.fn(async () => {}),
			loadThreadMessages: vi.fn(async () => {}),
			loadBriefings: vi.fn(async () => []),
			loadDeferredApprovals: vi.fn(async () => []),
			loadHumanRequests: vi.fn(async () => []),
			listArchivedThreads: vi.fn(async () => []),
		});

		await mount(<BotWindow active={true} />);

		// Open export menu, press Escape -> closes menu without leaking to window handlers.
		const exportBtn = document.querySelector<HTMLButtonElement>("[data-bots-export-menu-btn]");
		if (exportBtn) {
			await click(exportBtn);
			const esc = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
			const stopSpy = vi.spyOn(esc, "stopPropagation");
			await act(async () => {
				document.dispatchEvent(esc);
			});
			expect(stopSpy).toHaveBeenCalled();
		}

		// Open Reset confirmation dialog -> shows branch warning and in-branch hint (UX-D12).
		const resetBtn = [...document.querySelectorAll("button")].find(
			el => el.getAttribute("title") === translate("bots.resetConversation"),
		);
		await click(resetBtn ?? null);
		expect(document.querySelector("[data-bot-reset-branches-warning]")).not.toBeNull();
		expect(document.querySelector("[data-bot-reset-in-branch-hint]")).not.toBeNull();
	});

	it("UX-D08: BotChatPanel hides Retry CTA for synthetic track:* and deleted routines, while showing it for existing routines", async () => {
		const bot = makeBot();
		const activeRoutine: BotRoutine = {
			id: "rtn-live",
			botId: bot.id,
			name: "Daily",
			prompt: "Check status",
			schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
			enabled: true,
			nextRunAt: null,
			createdAt: 1,
			updatedAt: 1,
		};
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [bot],
			routines: [activeRoutine],
			messages: { [bot.id]: [makeMessage()] },
			messagesLoadedByBot: { [bot.id]: true },
			runs: [makeRun({ id: "run-track", routineId: "track:t1-monitor", trigger: "routine" })],
		});

		await mount(<BotChatPanel bot={bot} />);
		const retryButtons = () =>
			[...document.querySelectorAll('[role="alert"] button')].filter(
				el => (el.textContent ?? "").trim() === translate("bots.retry"),
			);
		expect(retryButtons()).toHaveLength(0);

		// Deleted routine ID -> still no Retry CTA.
		await act(async () => {
			useBotHostStore.setState({
				runs: [makeRun({ id: "run-del", routineId: "rtn-deleted", trigger: "routine" })],
			});
		});
		await flush();
		expect(retryButtons()).toHaveLength(0);

		// Existing routine ID -> Retry CTA appears.
		await act(async () => {
			useBotHostStore.setState({
				runs: [makeRun({ id: "run-live", routineId: "rtn-live", trigger: "routine" })],
			});
		});
		await flush();
		expect(retryButtons()).toHaveLength(1);
	});

	it("UX-D09, UX-D10, UX-D13: GroupChatPanel locks archived groups, expands /compact, and disables Clear History during active roundtable", async () => {
		const bot = makeBot();
		const archivedGroup = makeGroup({ id: "grp-arch", name: "Archived Room", archived: true });
		const sendGroupMessage = vi.fn(async () => {});
		const cardMsg: BotGroupMessage = {
			id: "gm-card",
			groupId: archivedGroup.id,
			runId: null,
			senderKind: "bot",
			senderBotId: bot.id,
			content: "Pick one",
			mentions: [],
			intent: "visible",
			createdAt: 1000,
			viewCard: {
				id: "vc-1",
				kind: "options",
				title: "Choose",
				data: { options: [{ label: "Yes", value: "yes" }] },
			},
		};
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [bot],
			groups: [archivedGroup],
			groupMessages: { [archivedGroup.id]: [cardMsg] },
			groupMessagesLoaded: { [archivedGroup.id]: true },
			sendGroupMessage,
			loadGroupMessages: vi.fn(async () => {}),
		});

		await mount(<GroupChatPanel group={archivedGroup} />);
		const archivedTextarea = document.querySelector<HTMLTextAreaElement>("textarea");
		expect(archivedTextarea?.disabled).toBe(true);
		expect(document.querySelector("[data-group-archived-composer-hint]")).not.toBeNull();
		const optionBtn = [...document.querySelectorAll("button")].find(el => (el.textContent ?? "").trim() === "Yes");
		await click(optionBtn ?? null);
		expect(sendGroupMessage).not.toHaveBeenCalled();

		// Switch to an active group with running roundtable: Clear History is disabled (UX-D13), /compact expands (UX-D10).
		await act(async () => {
			root?.unmount();
			root = null;
		});
		container?.remove();
		container = null;

		const liveGroup = makeGroup({ id: "grp-live", name: "Live Room", archived: false });
		const liveSession: BotGroupSession = {
			id: "gs-1",
			groupId: liveGroup.id,
			groupName: liveGroup.name,
			initiatedByBotId: bot.id,
			originRunId: null,
			topic: "Sprint Review",
			status: "running",
			currentRound: 1,
			maxRounds: 3,
			participantIds: [bot.id],
			activeSpeakerIds: [],
			passedByRound: {},
			conclusionSummary: null,
			humanIntervened: false,
			startedAt: 100,
			endedAt: null,
		};
		useBotHostStore.setState({
			groups: [liveGroup],
			groupSessions: [liveSession],
			groupMessages: { [liveGroup.id]: [{ ...cardMsg, id: "gm-1", groupId: liveGroup.id, viewCard: undefined }] },
			groupMessagesLoaded: { [liveGroup.id]: true },
			sendGroupMessage,
		});
		await mount(<GroupChatPanel group={liveGroup} />);

		const clearBtn = document.querySelector<HTMLButtonElement>("[data-group-clear-history]");
		expect(clearBtn?.disabled).toBe(true);
		expect(clearBtn?.getAttribute("title")).toBe(translate("bots.group.clearHistoryBusyHint"));

		const liveTextarea = document.querySelector<HTMLTextAreaElement>("textarea");
		setReactControlValue(liveTextarea, "/compact focus on blockers");
		await flush();
		await click(document.querySelector(`button[aria-label="${translate("bots.send")}"]`));
		expect(sendGroupMessage).toHaveBeenCalledWith(
			liveGroup.id,
			`${translate("bots.slash.compactPrompt")}\nfocus on blockers`,
		);
	});

	it("UX-D11: BotMemoryPanel clears search query on reference jump and displays refNotFound notice if still missing", async () => {
		const itemA: BotMemoryItem = {
			id: "mem-a",
			scope: "bot",
			scopeId: "bot-chief",
			kind: "fact",
			content: "Alpha fact",
			pinned: false,
			author: "bot",
			createdAt: 100,
			updatedAt: 100,
			supersedesId: "mem-missing",
		};
		const listMemories = vi.fn(async () => [itemA]);
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			listMemories,
		});

		await mount(<BotMemoryPanel botId="bot-chief" />);
		const searchInput = document.querySelector<HTMLInputElement>(
			`input[aria-label="${translate("bots.memory.searchPlaceholder")}"]`,
		);
		setReactControlValue(searchInput, "Alpha");
		await flush(150);

		const refBtn = document.querySelector<HTMLButtonElement>('[data-memory-supersedes="mem-missing"]');
		expect(refBtn).not.toBeNull();
		await click(refBtn);
		await flush(50);

		expect(searchInput?.value).toBe("");
		const notice = document.querySelector("[data-memory-ref-notice]");
		expect(notice?.textContent).toContain(translate("bots.memory.refNotFound"));
	});

	it("UX-D14: BotBrainPanel guards switching to the History tab when file editor has unsaved edits", async () => {
		const files: BotBrainFileEntry[] = [{ path: "USER.md", size: 20, updatedAt: 100 }];
		const commits: BotBrainCommit[] = [
			{ sha: "abcdef123456", shortSha: "abcdef1", message: "init", author: "bot", date: "2027-01-01T00:00:00Z" },
		];
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			loadBrainFiles: vi.fn(async () => files),
			readBrainFile: vi.fn(async () => "initial content"),
			loadBrainCommits: vi.fn(async () => commits),
		});

		await mount(<BotBrainPanel />);
		await click(document.querySelector('[data-brain-file="USER.md"]'));
		const editBtn = [...document.querySelectorAll("button")].find(
			el => (el.textContent ?? "").trim() === translate("common.edit"),
		);
		await click(editBtn ?? null);
		const editor = document.querySelector<HTMLTextAreaElement>("textarea");
		setReactControlValue(editor, "modified unsaved draft");
		await flush();

		await click(document.querySelector('[data-brain-tab="history"]'));
		expect(document.body.textContent).toContain(translate("bots.unsavedChangesTitle"));
		// Still on Files tab until user explicitly discards.
		expect(document.querySelector('[data-brain-tab="files"]')?.getAttribute("aria-pressed")).toBe("true");
	});
});
