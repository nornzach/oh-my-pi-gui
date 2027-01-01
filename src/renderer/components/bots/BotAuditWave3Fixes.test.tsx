import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotAttachment,
	BotFileEntry,
	BotGroup,
	BotGroupMessage,
	BotGroupSession,
	BotMessage,
	BotProfile,
	BotRun,
	BotTerminalEvent,
} from "../../../shared/bot-protocol";
import * as botExport from "../../lib/bot-export";
import { I18nProvider } from "../../lib/i18n";
import { type BotMultiHostSearchHit, useBotHostStore } from "../../stores/bot-host";
import { useUiStore } from "../../stores/ui";
import { BotMessageAttachments } from "./BotAttachments";
import { BotChatPanel } from "./BotChatPanel";
import { BotComputerPanel } from "./BotComputerPanel";
import { BotGroupSessionCard } from "./BotGroupSessionCard";
import { findBotMessageRanges } from "./BotMessageActions";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotSideQuestionPanel } from "./BotSideQuestionPanel";
import { BotSlashPopover } from "./BotSlashPopover";
import { BotTerminalPane } from "./BotTerminalPane";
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

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<BotWorkspaceActiveContext.Provider value={true}>{element}</BotWorkspaceActiveContext.Provider>
			</I18nProvider>,
		);
		await Promise.resolve();
	});
}

async function click(el: Element | null): Promise<void> {
	expect(el).not.toBeNull();
	await act(async () => {
		const props = getReactProps(el) as {
			onClick?: (e: { preventDefault: () => void; stopPropagation: () => void }) => void;
		};
		if (props.onClick) {
			props.onClick({ preventDefault() {}, stopPropagation() {} });
		} else {
			(el as HTMLElement).click();
		}
		await Promise.resolve();
	});
}

async function submitForm(form: HTMLFormElement | null): Promise<void> {
	expect(form).not.toBeNull();
	await act(async () => {
		const props = getReactProps(form) as {
			onSubmit?: (e: { preventDefault: () => void; stopPropagation: () => void }) => void;
		};
		props.onSubmit?.({ preventDefault() {}, stopPropagation() {} });
		await Promise.resolve();
	});
}

function makeBot(overrides: Partial<BotProfile> = {}): BotProfile {
	const now = Date.now();
	return {
		id: "bot-chief",
		name: "Chief",
		avatar: "🤖",
		role: "Coordinator",
		instructions: "",
		model: "claude-sonnet-4-5",
		engine: "omp",
		avatarColor: "#6366f1",
		avatarShape: "orb",
		status: "ready",
		isMain: true,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeGroup(overrides: Partial<BotGroup> = {}): BotGroup {
	const now = Date.now();
	return {
		id: "grp-1",
		name: "Core Team",
		notice: "Daily engineering sync",
		memberIds: ["bot-chief", "bot-worker"],
		adminBotId: "bot-chief",
		ownerBotId: "bot-chief",
		mode: "admin",
		workDir: null,
		kind: "persistent",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeSession(overrides: Partial<BotGroupSession> = {}): BotGroupSession {
	const now = Date.now();
	return {
		id: "sess-1",
		groupId: "grp-1",
		groupName: "Core Team",
		topic: "Ship Wave 3",
		status: "running",
		currentRound: 1,
		maxRounds: 3,
		participantIds: ["bot-chief", "bot-worker"],
		activeSpeakerIds: ["bot-worker"],
		passedByRound: {},
		conclusionSummary: null,
		humanIntervened: false,
		initiatedByBotId: "bot-chief",
		originRunId: "run-origin-1",
		startedAt: now,
		endedAt: null,
		...overrides,
	};
}

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	if (root) {
		await act(async () => {
			root?.unmount();
			await Promise.resolve();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	useUiStore.setState(initialUiState, true);
});

describe("Wave 3 Audit UI Closures (frontend-ui)", () => {
	it("F-29: BotTerminalPane runs Local IPC PTY lifecycle (open, stream output, Ctrl+C, clear, exit, close)", async () => {
		let terminalEventCb: ((evt: BotTerminalEvent) => void) | null = null;
		const openTerminal = vi.fn(async () => ({ sessionId: "pty-local-1", botId: "bot-chief", cols: 80, rows: 22 }));
		const writeTerminal = vi.fn(async () => ({ ok: true }));
		const resizeTerminal = vi.fn(async () => ({ ok: true }));
		const closeTerminal = vi.fn(async () => ({ ok: true }));
		const onTerminalEvent = vi.fn((cb: (evt: BotTerminalEvent) => void) => {
			terminalEventCb = cb;
			return () => {
				terminalEventCb = null;
			};
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			openTerminal,
			writeTerminal,
			resizeTerminal,
			closeTerminal,
			onTerminalEvent,
		});

		await mount(<BotTerminalPane botId="bot-chief" />);
		expect(openTerminal).toHaveBeenCalledWith("bot-chief", { cols: 80, rows: 22 });
		expect(document.querySelector('[data-bot-terminal-status="connected"]')).not.toBeNull();

		await act(async () => {
			terminalEventCb?.({
				type: "output",
				sessionId: "pty-local-1",
				botId: "bot-chief",
				data: "hello from pty\r\n",
			});
			await Promise.resolve();
		});
		expect(document.querySelector("[data-bot-terminal-fallback]")?.textContent).toContain("hello from pty");

		await click(document.querySelector("[data-bot-terminal-ctrlc]"));
		expect(writeTerminal).toHaveBeenCalledWith("pty-local-1", "\x03");

		await click(document.querySelector("[data-bot-terminal-clear]"));
		expect(document.querySelector("[data-bot-terminal-fallback]")?.textContent).toBe("");

		await act(async () => {
			terminalEventCb?.({ type: "exit", sessionId: "pty-local-1", botId: "bot-chief", exitCode: 0 });
			await Promise.resolve();
		});
		expect(document.querySelector('[data-bot-terminal-status="exited"]')?.textContent).toContain("0");

		await act(async () => {
			root?.unmount();
			root = null;
			await Promise.resolve();
		});
		expect(closeTerminal).toHaveBeenCalledWith("pty-local-1");
	});

	it("F-29: BotTerminalPane subscribes before openTerminal resolves and replays early buffered local prompt frames", async () => {
		let terminalEventCb: ((evt: BotTerminalEvent) => void) | null = null;
		const openDeferred = Promise.withResolvers<{ sessionId: string; botId: string; cols: number; rows: number }>();
		const callOrder: string[] = [];
		const onTerminalEvent = vi.fn((cb: (evt: BotTerminalEvent) => void) => {
			callOrder.push("subscribe");
			terminalEventCb = cb;
			return () => {
				terminalEventCb = null;
			};
		});
		const openTerminal = vi.fn(() => {
			callOrder.push("open");
			// Simulate LocalBotRuntime replaying early shell prompt synchronously before openTerminal resolves.
			terminalEventCb?.({ type: "output", sessionId: "pty-other", botId: "bot-other", data: "WRONG_SESSION" });
			terminalEventCb?.({ type: "output", sessionId: "pty-early-1", botId: "bot-chief", data: "zsh% " });
			return openDeferred.promise;
		});
		const closeTerminal = vi.fn(async () => ({ ok: true }));

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			openTerminal,
			closeTerminal,
			onTerminalEvent,
		});

		await mount(<BotTerminalPane botId="bot-chief" />);
		expect(callOrder).toEqual(["subscribe", "open"]);
		expect(document.querySelector('[data-bot-terminal-status="connecting"]')).not.toBeNull();

		await act(async () => {
			openDeferred.resolve({ sessionId: "pty-early-1", botId: "bot-chief", cols: 80, rows: 22 });
			await Promise.resolve();
		});
		expect(document.querySelector('[data-bot-terminal-status="connected"]')).not.toBeNull();
		const text = document.querySelector("[data-bot-terminal-fallback]")?.textContent ?? "";
		expect(text).toContain("zsh% ");
		expect(text).not.toContain("WRONG_SESSION");
	});

	it("F-29: BotTerminalPane connects via Remote/Docker WS ticket, streams output, and sends JSON input", async () => {
		const sentPayloads: string[] = [];
		const closedSockets: number[] = [];
		let lastSocket: MockWs | null = null;

		class MockWs {
			static OPEN = 1;
			readyState = 1;
			url: string;
			onopen: (() => void) | null = null;
			onmessage: ((event: { data: string }) => void) | null = null;
			onerror: (() => void) | null = null;
			onclose: (() => void) | null = null;
			constructor(url: string) {
				this.url = url;
				lastSocket = this;
			}
			send(data: string) {
				sentPayloads.push(data);
			}
			close() {
				this.readyState = 3;
				closedSockets.push(1);
				this.onclose?.();
			}
		}

		const prevWs = globals.WebSocket;
		globals.WebSocket = MockWs;
		try {
			const createTerminalWsUrl = vi.fn(async () => ({
				wsUrl: "wss://remote.example/api/bots/bot-chief/terminal/ws?ticket=tkt-123",
				expiresAt: Date.now() + 60_000,
			}));
			useBotHostStore.setState({
				...initialBotState,
				hostMode: "remote",
				connection: { baseUrl: "https://remote.example", token: "secret-tok" },
				connected: true,
				connectionState: "connected",
				createTerminalWsUrl,
			});

			await mount(<BotTerminalPane botId="bot-chief" />);
			expect(createTerminalWsUrl).toHaveBeenCalledWith("bot-chief", { cols: 80, rows: 22 });
			expect(lastSocket).not.toBeNull();
			expect((lastSocket as unknown as MockWs).url).toContain("ticket=tkt-123");
			expect((lastSocket as unknown as MockWs).url).not.toContain("secret-tok");

			await act(async () => {
				(lastSocket as unknown as MockWs).onopen?.();
				(lastSocket as unknown as MockWs).onmessage?.({
					data: JSON.stringify({ type: "output", data: "remote-shell$ " }),
				});
				await Promise.resolve();
			});
			expect(document.querySelector('[data-bot-terminal-status="connected"]')).not.toBeNull();
			expect(document.querySelector("[data-bot-terminal-fallback]")?.textContent).toContain("remote-shell$ ");

			await click(document.querySelector("[data-bot-terminal-ctrlc]"));
			expect(sentPayloads).toContain(JSON.stringify({ type: "input", data: "\x03" }));

			await act(async () => {
				root?.unmount();
				root = null;
				await Promise.resolve();
			});
			expect(closedSockets.length).toBeGreaterThan(0);
		} finally {
			globals.WebSocket = prevWs;
		}
	});

	it("F-29 & F-30: BotComputerPanel exposes Interactive PTY toggle + File CRUD (New File, New Folder, Rename, Delete with confirmation, Copy Path)", async () => {
		const bot = makeBot({ id: "bot-fs", name: "FileBot" });
		const entries: BotFileEntry[] = [
			{ name: "notes.md", path: "notes.md", kind: "file", size: 42, updatedAt: Date.now() },
			{ name: "docs", path: "docs", kind: "dir", size: 0, updatedAt: Date.now() },
		];
		const listFiles = vi.fn(async () => entries);
		const writeFile = vi.fn(async () => {});
		const mkdir = vi.fn(async () => true);
		const renameFile = vi.fn(async () => true);
		const deleteFile = vi.fn(async () => true);
		const openTerminal = vi.fn(async () => ({ sessionId: "pty-panel-1", botId: "bot-fs", cols: 80, rows: 22 }));
		const onTerminalEvent = vi.fn(() => () => {});
		const closeTerminal = vi.fn(async () => ({ ok: true }));
		const writeText = vi.fn(async () => {});
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: { clipboard: { writeText } },
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [bot],
			filesCache: { [bot.id]: { ".": entries } },
			listFiles,
			writeFile,
			mkdir,
			renameFile,
			deleteFile,
			openTerminal,
			onTerminalEvent,
			closeTerminal,
		});

		await mount(<BotComputerPanel bot={bot} onOpenSettings={vi.fn()} />);
		expect(document.body.textContent).toContain("notes.md");

		// F-29: Open Interactive PTY toggle on Local host
		await click(document.querySelector("[data-bot-pty-toggle]"));
		expect(document.querySelector('[data-bot-terminal-pane="bot-fs"]')).not.toBeNull();

		// F-30: Copy Path
		await click(document.querySelector('[data-file-copy-path="notes.md"]'));
		expect(writeText).toHaveBeenCalledWith("notes.md");

		// F-30: New File
		await click(document.querySelector("[data-files-new-file]"));
		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-files-create-input]"), "draft.txt");
			await Promise.resolve();
		});
		await submitForm(document.querySelector<HTMLFormElement>("[data-files-create-form]"));
		expect(writeFile).toHaveBeenCalledWith("bot-fs", "draft.txt", "");

		// F-30: New Folder
		await click(document.querySelector("[data-files-new-folder]"));
		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-files-create-input]"), "assets");
			await Promise.resolve();
		});
		await submitForm(document.querySelector<HTMLFormElement>("[data-files-create-form]"));
		expect(mkdir).toHaveBeenCalledWith("bot-fs", "assets");

		// F-30: Inline Rename
		await click(document.querySelector('[data-file-rename="notes.md"]'));
		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-file-rename-input]"), "readme.md");
			await Promise.resolve();
		});
		await submitForm(document.querySelector<HTMLFormElement>("[data-file-rename-form]"));
		expect(renameFile).toHaveBeenCalledWith("bot-fs", "notes.md", "readme.md");

		// F-30: Delete folder with confirmation (recursive: true)
		await click(document.querySelector('[data-file-delete="docs"]'));
		const confirmDeleteBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			b => b.textContent?.trim() === "Delete",
		);
		expect(confirmDeleteBtn).toBeDefined();
		await click(confirmDeleteBtn ?? null);
		expect(deleteFile).toHaveBeenCalledWith("bot-fs", "docs", { recursive: true });
	});

	it("F-13 & F-20 & F-34: GroupChatPanel renders dispatch pill, Start Roundtable modal, Pause/Resume/Extend controls, Clear History, and slash commands", async () => {
		const chief = makeBot({ id: "bot-chief", name: "Chief", isMain: true });
		const worker = makeBot({ id: "bot-worker", name: "Worker", isMain: false });
		const group = makeGroup({ mode: "everyone" });
		const msg: BotGroupMessage = {
			id: "gm-1",
			groupId: group.id,
			senderKind: "user",
			senderBotId: null,
			runId: null,
			mentions: [],
			intent: "visible",
			content: "Kick off design review",
			createdAt: Date.now() - 5_000,
		};
		const startGroupSession = vi.fn(async () => makeSession({ topic: "Architecture Debate", maxRounds: 4 }));
		const pauseGroupSession = vi.fn(async () => makeSession({ status: "paused" }));
		const resumeGroupSession = vi.fn(async () => makeSession({ status: "running" }));
		const extendGroupSession = vi.fn(async () => makeSession({ maxRounds: 4 }));
		const clearGroupMessages = vi.fn(async () => ({ ok: true, clearedCount: 1 }));
		const onOpenSideQuestion = vi.fn();
		const onOpenDrawer = vi.fn();

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief, worker],
			groups: [group],
			groupMessages: { [group.id]: [msg] },
			groupMessagesLoaded: { [group.id]: true },
			groupSessions: [],
			startGroupSession,
			pauseGroupSession,
			resumeGroupSession,
			extendGroupSession,
			clearGroupMessages,
		});

		await mount(<GroupChatPanel group={group} onOpenDrawer={onOpenDrawer} onOpenSideQuestion={onOpenSideQuestion} />);

		// F-20: Dispatch mode pill
		expect(document.querySelector('[data-group-dispatch-mode="everyone"]')).not.toBeNull();

		// F-13: Start Roundtable modal
		await click(document.querySelector("[data-group-start-roundtable]"));
		expect(document.querySelector("[data-group-roundtable-modal]")).not.toBeNull();
		await act(async () => {
			setReactControlValue(
				document.querySelector<HTMLInputElement>("[data-roundtable-topic]"),
				"Architecture Debate",
			);
			setReactControlValue(
				document.querySelector<HTMLTextAreaElement>("[data-roundtable-opening]"),
				"Compare SQLite vs Postgres",
			);
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-roundtable-max-rounds]"), "4");
			await Promise.resolve();
		});
		await submitForm(document.querySelector<HTMLFormElement>("[data-group-roundtable-modal]"));
		expect(startGroupSession).toHaveBeenCalledWith(group.id, {
			topic: "Architecture Debate",
			openingMessage: "Compare SQLite vs Postgres",
			maxRounds: 4,
			participantIds: ["bot-chief", "bot-worker"],
		});

		// F-20: Clear History with confirmation
		await click(document.querySelector("[data-group-clear-history]"));
		const clearConfirmBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			b => b.textContent?.trim() === "Clear history",
		);
		await click(clearConfirmBtn ?? null);
		expect(clearGroupMessages).toHaveBeenCalledWith(group.id);

		// F-13: Running roundtable banner -> Pause & +1 Round
		await act(async () => {
			useBotHostStore.setState({ groupSessions: [makeSession({ status: "running" })] });
			await Promise.resolve();
		});
		await click(document.querySelector("[data-group-session-pause]"));
		expect(pauseGroupSession).toHaveBeenCalledWith(group.id, "sess-1");
		await click(document.querySelector("[data-group-session-extend]"));
		expect(extendGroupSession).toHaveBeenCalledWith(group.id, "sess-1", 1);

		// F-13: Paused roundtable banner -> Guidance + Resume
		await act(async () => {
			useBotHostStore.setState({ groupSessions: [makeSession({ status: "paused" })] });
			await Promise.resolve();
		});
		expect(document.querySelector("[data-group-session-paused-badge]")).not.toBeNull();
		await act(async () => {
			setReactControlValue(
				document.querySelector<HTMLInputElement>("[data-group-session-resume-guidance]"),
				"Focus on security tradeoffs",
			);
			await Promise.resolve();
		});
		await click(document.querySelector("[data-group-session-resume]"));
		expect(resumeGroupSession).toHaveBeenCalledWith(group.id, "sess-1", "Focus on security tradeoffs");

		// F-34: Group /btw and /export slash commands via composer submit
		const exportedEvents: string[] = [];
		const onExport = (e: Event) => {
			exportedEvents.push((e as CustomEvent<{ format: string }>).detail.format);
		};
		window.addEventListener("omp:bots-export", onExport);
		try {
			const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
			await act(async () => {
				setReactControlValue(textarea, "/btw What is the SLA?");
				await Promise.resolve();
			});
			await click(document.querySelector('button[aria-label="Send message"]'));
			expect(onOpenSideQuestion).toHaveBeenCalledWith("What is the SLA?");

			await act(async () => {
				setReactControlValue(textarea, "/export html");
				await Promise.resolve();
			});
			await click(document.querySelector('button[aria-label="Send message"]'));
			expect(exportedEvents).toEqual(["html"]);
		} finally {
			window.removeEventListener("omp:bots-export", onExport);
		}
	});

	it("F-13 & F-20 & F-34: BotGroupSessionCard + BotChatPanel single-message delete and /stop + /export slash commands", async () => {
		const chief = makeBot({ id: "bot-chief", name: "Chief", isMain: true });
		const msg: BotMessage = {
			id: "msg-del-1",
			botId: chief.id,
			role: "user",
			content: "Temporary note",
			runId: null,
			createdAt: Date.now() - 10_000,
		};
		const activeRun: BotRun = {
			id: "run-live-1",
			botId: chief.id,
			routineId: null,
			trigger: "message",
			state: "running",
			startedAt: Date.now() - 1_000,
			endedAt: null,
			error: null,
			createdAt: Date.now() - 1_000,
		};
		const deleteMessage = vi.fn(async () => true);
		const cancelRun = vi.fn(async () => {});
		const pauseGroupSession = vi.fn(async () => makeSession({ status: "paused" }));
		const resumeGroupSession = vi.fn(async () => makeSession({ status: "running" }));
		const extendGroupSession = vi.fn(async () => makeSession({ maxRounds: 4 }));

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief],
			messages: { [chief.id]: [msg] },
			messagesLoadedByBot: { [chief.id]: true },
			runs: [activeRun],
			deleteMessage,
			cancelRun,
			pauseGroupSession,
			resumeGroupSession,
			extendGroupSession,
		});

		await mount(<BotChatPanel bot={chief} />);

		// F-20: Single-message delete confirmation
		await click(document.querySelector("[data-bot-message-delete]"));
		const confirmDelBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			b => b.textContent?.trim() === "Delete",
		);
		await click(confirmDelBtn ?? null);
		expect(deleteMessage).toHaveBeenCalledWith(chief.id, "msg-del-1", null);

		// F-34: /stop cancels active run
		const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
		await act(async () => {
			setReactControlValue(textarea, "/stop");
			await Promise.resolve();
		});
		await click(document.querySelector('button[aria-label="Send message"]'));
		expect(cancelRun).toHaveBeenCalledWith("run-live-1");

		// F-13: BotGroupSessionCard standalone controls (Pause, +1 Round, Resume)
		await act(async () => {
			root?.unmount();
			root = null;
			await Promise.resolve();
		});
		const onPause = vi.fn(async () => {});
		const onResume = vi.fn(async () => {});
		const onExtend = vi.fn(async () => {});
		await mount(
			<BotGroupSessionCard
				session={makeSession({ status: "running" })}
				botsById={new Map([[chief.id, chief]])}
				onOpenGroup={vi.fn()}
				onPause={onPause}
				onResume={onResume}
				onExtend={onExtend}
			/>,
		);
		await click(document.querySelector("[data-session-pause]"));
		expect(onPause).toHaveBeenCalledWith("grp-1", "sess-1");
		await click(document.querySelector("[data-session-extend]"));
		expect(onExtend).toHaveBeenCalledWith("grp-1", "sess-1", 1);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotWorkspaceActiveContext.Provider value={true}>
						<BotGroupSessionCard
							session={makeSession({ status: "paused" })}
							botsById={new Map([[chief.id, chief]])}
							onOpenGroup={vi.fn()}
							onPause={onPause}
							onResume={onResume}
							onExtend={onExtend}
						/>
					</BotWorkspaceActiveContext.Provider>
				</I18nProvider>,
			);
			await Promise.resolve();
		});
		await click(document.querySelector("[data-session-resume]"));
		expect(onResume).toHaveBeenCalledWith("grp-1", "sess-1");
	});

	it("F-15 & F-20 & F-21 & F-33: BotRosterSidebar supports Stop/Start, Clone, Stop All, Swarm Bulk Retire, Persistent Group Archive, and Multi-Host Branch Search", async () => {
		vi.useFakeTimers();
		const chief = makeBot({ id: "bot-chief", name: "Chief", isMain: true, status: "ready" });
		const stoppedWorker = makeBot({ id: "bot-stopped", name: "Dormant", isMain: false, status: "stopped" });
		const swarmWorkers: BotProfile[] = Array.from({ length: 4 }, (_, i) =>
			makeBot({
				id: `ephem-${i + 1}`,
				name: `Worker ${i + 1}`,
				isMain: false,
				ephemeral: true,
				parentBotId: "bot-chief",
			}),
		);
		const persistentGroup = makeGroup({ id: "grp-persist", name: "Eng Room", kind: "persistent" });
		const activeRun: BotRun = {
			id: "run-active-1",
			botId: chief.id,
			routineId: null,
			trigger: "message",
			state: "running",
			startedAt: Date.now(),
			endedAt: null,
			error: null,
			createdAt: Date.now(),
		};

		const stopBot = vi.fn(async () => ({ ...chief, status: "stopped" as const }));
		const startBot = vi.fn(async () => ({ ...stoppedWorker, status: "ready" as const }));
		const cloneBot = vi.fn(async () => makeBot({ id: "bot-clone", name: "Chief (copy)", isMain: false }));
		const stopAllBots = vi.fn(async () => ({ ok: true, stoppedBotIds: [chief.id], cancelledRunCount: 1 }));
		const bulkRetireBots = vi.fn(async () => ({
			ok: true,
			retiredBotIds: swarmWorkers.map(w => w.id),
			skippedBotIds: [],
		}));
		const archiveGroup = vi.fn(async () => {});
		const selectHostTarget = vi.fn(async () => {});
		const requestJumpToRun = vi.fn();

		const hits: BotMultiHostSearchHit[] = [
			{
				hostKey: "local",
				hostName: "Local",
				hostMode: "local",
				hostId: null,
				targetKind: "bot",
				targetId: "bot-chief",
				messageId: "m-same",
				runId: "r-1",
				threadId: "thread-branch-a",
				senderName: "Chief",
				senderBotId: "bot-chief",
				snippet: "Branch A hit",
				createdAt: Date.now() - 2_000,
			},
			{
				hostKey: "remote:srv-1",
				hostName: "Prod Box",
				hostMode: "remote",
				hostId: "srv-1",
				targetKind: "bot",
				targetId: "remote-bot-1",
				messageId: "m-remote",
				runId: "r-remote",
				threadId: "thread-remote-1",
				senderName: "ProdBot",
				senderBotId: "remote-bot-1",
				snippet: "Cross-host deployment note",
				createdAt: Date.now() - 1_000,
			},
		];
		const searchMessagesAllHosts = vi.fn(async () => hits);

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief, stoppedWorker, ...swarmWorkers],
			groups: [persistentGroup],
			runs: [activeRun],
			savedRemoteHosts: [
				{
					id: "srv-1",
					name: "Prod Box",
					baseUrl: "https://prod.example",
					lastConnectedAt: Date.now(),
				},
			],
			hostRostersByKey: {
				"remote:srv-1": {
					hostKey: "remote:srv-1",
					status: "online",
					latencyMs: 12,
					appVersion: null,
					gitCommit: null,
					hostVersion: null,
					backend: "native",
					capabilities: [],
					canSelfUpgrade: false,
					bots: [makeBot({ id: "remote-bot-1", name: "ProdBot", isMain: true })],
					groups: [],
					loadedAt: Date.now(),
					error: null,
				},
			},
			stopBot,
			startBot,
			cloneBot,
			stopAllBots,
			bulkRetireBots,
			archiveGroup,
			selectHostTarget,
			requestJumpToRun,
			searchMessagesAllHosts,
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		// F-15: Stop ready bot & Start stopped bot
		await click(document.querySelector('[data-bot-row-stop-start="bot-chief"]'));
		expect(stopBot).toHaveBeenCalledWith("bot-chief");
		await click(document.querySelector('[data-bot-row-stop-start="bot-stopped"]'));
		expect(startBot).toHaveBeenCalledWith("bot-stopped");

		// F-21: Clone bot
		await click(document.querySelector('[data-bot-row-clone="bot-chief"]'));
		expect(cloneBot).toHaveBeenCalledWith("bot-chief");

		// F-20: Archive persistent group
		await click(document.querySelector('[data-group-row-archive="grp-persist"]'));
		expect(archiveGroup).toHaveBeenCalledWith("grp-persist", true);

		// F-21: Stop All with confirmation
		await click(document.querySelector("[data-bot-stop-all]"));
		const confirmStopAll = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			b => b.textContent?.trim() === "Stop all",
		);
		await click(confirmStopAll ?? null);
		expect(stopAllBots).toHaveBeenCalledTimes(1);

		// F-21: Swarm Cluster Bulk Retire with confirmation
		await click(document.querySelector("[data-swarm-bulk-retire]"));
		const confirmRetire = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			b => b.textContent?.trim() === "Retire all",
		);
		await click(confirmRetire ?? null);
		expect(bulkRetireBots).toHaveBeenCalledWith(["ephem-1", "ephem-2", "ephem-3", "ephem-4"]);

		// F-33: Multi-host search with host badge, branch badge, and cross-host threadId jump
		const searchInput = document.querySelector<HTMLInputElement>("input[data-bot-roster-search]");
		await act(async () => {
			setReactControlValue(searchInput, "deployment");
			await Promise.resolve();
		});
		await act(async () => {
			vi.advanceTimersByTime(220);
			await Promise.resolve();
		});
		expect(searchMessagesAllHosts).toHaveBeenCalledWith("deployment", 24);
		expect(document.querySelector("[data-bot-search-all-hosts]")).not.toBeNull();
		expect(document.querySelector('[data-search-hit-branch="thread-branch-a"]')).not.toBeNull();
		expect(document.querySelector('[data-search-hit-host="remote:srv-1"]')?.textContent).toContain("Prod Box");

		await click(document.querySelector('[data-bot-search-hit="m-remote"]'));
		expect(selectHostTarget).toHaveBeenCalledWith("remote:srv-1", { kind: "bot", id: "remote-bot-1" });
		expect(requestJumpToRun).toHaveBeenCalledWith(
			{ kind: "bot", id: "remote-bot-1" },
			"r-remote",
			"m-remote",
			"thread-remote-1",
		);
	});

	it("F-21 & F-34 & W2-09: BotWindow exposes Export menu + Cmd+E event, Group Routines & Group /btw, and isolates streaming deltas", async () => {
		const exportSpy = vi.spyOn(botExport, "exportActiveBotTarget").mockResolvedValue(true);
		const chief = makeBot({ id: "bot-chief", name: "Chief", isMain: true });
		const group = makeGroup({ id: "grp-1", name: "Core Team", ownerBotId: chief.id, memberIds: [chief.id] });

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			restoreAttempted: true,
			bots: [chief],
			groups: [group],
			activeTarget: { kind: "group", id: group.id },
			activeBotId: chief.id,
			groupMessages: { [group.id]: [] },
			groupMessagesLoaded: { [group.id]: true },
			restoreConnection: vi.fn(async () => {}),
			loadBriefings: vi.fn(async () => []),
			loadDeferredApprovals: vi.fn(async () => []),
			loadHumanRequests: vi.fn(async () => []),
			syncBackgroundHostObservers: vi.fn(),
			stopBackgroundHostObservers: vi.fn(),
		});

		await mount(<BotWindow active />);

		// F-21: Header export menu
		await click(document.querySelector("[data-bot-export-btn]"));
		expect(document.querySelector("[data-bot-export-menu]")).not.toBeNull();
		await click(document.querySelector('[data-bot-export-format="json"]'));
		expect(exportSpy).toHaveBeenCalledWith("json");

		// F-21: Cmd+E custom event bridge
		await act(async () => {
			window.dispatchEvent(new CustomEvent("omp:bots-export", { detail: { format: "html" } }));
			await Promise.resolve();
		});
		expect(exportSpy).toHaveBeenCalledWith("html");

		// Group view: open drawer -> Routines tab is available in Group views
		await click(document.querySelector("[data-bot-drawer-toggle]"));
		const routinesTab = [...document.querySelectorAll<HTMLButtonElement>("[data-bot-drawer-tabs] button")].find(
			b => b.getAttribute("aria-label") === "Routines",
		);
		expect(routinesTab).toBeDefined();
		expect(routinesTab?.disabled).toBe(false);

		// W2-09: Streaming deltas for active bot update store without crashing or churning shell DOM
		await act(async () => {
			useBotHostStore.setState({
				streaming: { [chief.id]: "Streaming chunk 1" },
				workingPhrases: { [chief.id]: "Checking files…" },
			});
			await Promise.resolve();
		});
		expect(document.querySelector("[data-bot-export-btn]")).not.toBeNull();
	});

	it("F-33 & F-34: BotAttachments download, BotSideQuestionPanel copy, BotSlashPopover uncapped skills, and findBotMessageRanges", async () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: { clipboard: { writeText } },
		});

		// F-34: BotImageAttachment download button
		const imgAtt: BotAttachment = {
			id: "att-img-1",
			kind: "image",
			name: "diagram.png",
			mimeType: "image/png",
			size: 128,
			data: "iVBORw0KGgo=",
		};
		await mount(<BotMessageAttachments attachments={[imgAtt]} />);
		expect(document.querySelector('[data-bot-image-download="att-img-1"]')).not.toBeNull();

		// F-34: BotSideQuestionPanel copy button
		await act(async () => {
			root?.unmount();
			root = null;
			await Promise.resolve();
		});
		const chief = makeBot({ id: "bot-chief", name: "Chief" });
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief],
			asideByBot: {
				[chief.id]: {
					id: "aside-1",
					botId: chief.id,
					question: "How fast?",
					status: "complete",
					answer: "Sub-10ms latency.",
					createdAt: Date.now(),
					updatedAt: Date.now(),
				},
			},
		});
		await mount(<BotSideQuestionPanel bot={chief} onClose={vi.fn()} />);
		await click(document.querySelector("[data-bot-aside-copy]"));
		expect(writeText).toHaveBeenCalledWith("Sub-10ms latency.");

		// F-34: BotSlashPopover shows >14 installed skills + /stop + /export + /roundtable + /btw on group
		await act(async () => {
			root?.unmount();
			root = null;
			await Promise.resolve();
		});
		const manySkills = Array.from({ length: 18 }, (_, i) => ({
			name: `skill-${String(i + 1).padStart(2, "0")}`,
			description: `Installed skill ${i + 1}`,
			source: "user" as const,
		}));
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			listSkills: vi.fn(async () => manySkills),
		});
		const onItemsChange = vi.fn();
		await mount(
			<BotSlashPopover
				open
				query=""
				selectedIndex={0}
				scope="group"
				botId={chief.id}
				onSelect={vi.fn()}
				onItemsChange={onItemsChange}
				onDismiss={vi.fn()}
			/>,
		);
		const options = document.querySelectorAll('[role="option"]');
		expect(options.length).toBeGreaterThan(20);
		const labels = [...options].map(el => el.textContent ?? "");
		expect(labels.some(l => l.includes("/stop"))).toBe(true);
		expect(labels.some(l => l.includes("/export"))).toBe(true);
		expect(labels.some(l => l.includes("/roundtable"))).toBe(true);
		expect(labels.some(l => l.includes("/btw"))).toBe(true);
		expect(labels.some(l => l.includes("/routine"))).toBe(true);
		expect(labels.some(l => l.includes("/skill:skill-18"))).toBe(true);

		// F-33: findBotMessageRanges collects spans across both .markdown-body and [data-bot-find-text]
		const origCreateRange = document.createRange;
		const createdRanges: Array<{ startNode: Node; startOffset: number; endNode: Node; endOffset: number }> = [];
		document.createRange = (() => {
			const stub = {
				startNode: null as Node | null,
				startOffset: 0,
				endNode: null as Node | null,
				endOffset: 0,
				setStart(n: Node, o: number) {
					this.startNode = n;
					this.startOffset = o;
				},
				setEnd(n: Node, o: number) {
					this.endNode = n;
					this.endOffset = o;
					createdRanges.push({
						startNode: this.startNode!,
						startOffset: this.startOffset,
						endNode: this.endNode!,
						endOffset: this.endOffset,
					});
				},
			};
			return stub as unknown as Range;
		}) as typeof document.createRange;
		try {
			const row = document.createElement("div");
			row.innerHTML = `<div class="markdown-body"><p>Alpha needle here</p></div><div data-bot-find-text=""><span>Beta needle too</span></div>`;
			const found = findBotMessageRanges(row, "needle");
			expect(found.length).toBe(2);
			expect(createdRanges.length).toBe(2);
		} finally {
			document.createRange = origCreateRange;
		}
	});
});
