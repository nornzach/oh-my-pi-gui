import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotGroup, BotProfile } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useModelStore } from "../../stores/model";
import { MAX_REMOTE_ATTACHMENT_BYTES, readBotAttachmentsFromFiles } from "./BotAttachments";
import { BotChatPanel } from "./BotChatPanel";
import { BotComputerPanel } from "./BotComputerPanel";
import { BotComposerQuickControls } from "./BotMessageActions";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { BotSlashPopover } from "./BotSlashPopover";
import { BotWindow } from "./BotWindow";
import { CreateBotDialog } from "./CreateBotDialog";
import { GroupChatPanel } from "./GroupChatPanel";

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

const initialBotState = useBotHostStore.getState();
const initialModelState = useModelStore.getState();
let container: HTMLDivElement;
let root: Root | null;

const BASE_BOT: BotProfile = {
	id: "bot-remote-1",
	name: "Ops Bot",
	avatar: "OB",
	avatarShape: "shield",
	avatarColor: "#4F7DF3",
	instructions: "Help with ops",
	model: "",
	engine: "omp",
	status: "ready",
	computerEnabled: false,
	containerProfile: "headless",
	createdAt: Date.now(),
	updatedAt: Date.now(),
};

async function mount(node: ReactElement) {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
}

function setReactTextAreaValue(el: HTMLTextAreaElement | null, value: string) {
	if (!el) throw new Error("TextArea not found");
	const key = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	const props = key
		? ((el as unknown as Record<string, unknown>)[key] as {
				onChange?: (e: { target: { value: string } }) => void;
			})
		: undefined;
	props?.onChange?.({ target: { value } });
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	useModelStore.setState(initialModelState, true);
	vi.restoreAllMocks();
});

describe("Remote Native host & Docker settings (F-P1-4)", () => {
	it("hides Docker container profile/CPU/RAM controls and keeps Computer Use enabled on Remote Native host in BotSettingsPanel", async () => {
		const updateBot = vi.fn(async (_id: string, patch: Record<string, unknown>) => ({
			...BASE_BOT,
			...patch,
		}));
		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostCapabilities: ["smart-auto", "native-host"],
			connectionState: "connected",
			bots: [BASE_BOT],
			remoteModels: [{ id: "gpt-5", provider: "openai", name: "GPT-5" }],
			remoteModelsLoaded: true,
			loadRemoteModels: vi.fn(async () => []),
			updateBot,
		});

		await mount(<BotSettingsPanel activeBot={BASE_BOT} activeGroup={null} />);

		// Docker container profile and resource quota controls MUST be hidden on Remote Native host.
		expect(document.body.textContent).not.toContain("Container Mode");
		expect(document.body.textContent).not.toContain("Resource Quota");

		// Even though BASE_BOT has containerProfile: "headless", Computer Use switch MUST NOT be disabled on Native host.
		const computerSwitch = document.querySelector(
			'button[role="switch"][aria-label="Host desktop control"]',
		) as HTMLButtonElement | null;
		expect(computerSwitch).not.toBeNull();
		expect(computerSwitch?.disabled).toBe(false);

		await act(async () => {
			computerSwitch?.click();
		});
		expect(computerSwitch?.getAttribute("aria-checked")).toBe("true");

		const saveBtn = Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.trim() === "Save");
		await act(async () => {
			saveBtn?.click();
		});

		expect(updateBot).toHaveBeenCalledWith(BASE_BOT.id, expect.objectContaining({ computerEnabled: true }));
		const sentPatch = updateBot.mock.calls[0]?.[1] as Record<string, unknown>;
		expect(sentPatch.containerProfile).toBeUndefined();
		expect(sentPatch.containerCpus).toBeUndefined();
		expect(sentPatch.containerMemoryMb).toBeUndefined();
	});

	it("hides Docker container settings and never disables Computer Use on Remote Native host in CreateBotDialog", async () => {
		const loadRemoteModels = vi.fn(async () => []);
		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostCapabilities: ["native-host"],
			connectionState: "connected",
			remoteModels: [],
			remoteModelsLoaded: true,
			loadRemoteModels,
		});

		await mount(<CreateBotDialog open onClose={vi.fn()} />);

		expect(loadRemoteModels).toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("Docker Container");
		expect(document.querySelector('select[aria-label="Resource Quota"]')).toBeNull();

		const computerSwitch = document.querySelector(
			'button[role="switch"][aria-label="Host desktop control"]',
		) as HTMLButtonElement | null;
		expect(computerSwitch).not.toBeNull();
		expect(computerSwitch?.disabled).toBe(false);
	});
});

describe("Remote model pickers never fall back to local availableModels (F-P2-2)", () => {
	it("shows loading then empty state in BotSettingsPanel, CreateBotDialog, and BotComposerQuickControls without leaking local models", async () => {
		useModelStore.setState({
			availableModels: [
				{
					id: "local-only-model",
					provider: "local-provider",
					name: "Local Only Model",
					reasoning: false,
					input: ["text"],
					contextWindow: 128000,
					maxTokens: 4096,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			connectionState: "connected",
			remoteModels: [],
			remoteModelsLoaded: false,
			loadRemoteModels: vi.fn(async () => []),
		});

		await mount(
			<>
				<BotSettingsPanel activeBot={BASE_BOT} activeGroup={null} />
				<CreateBotDialog open onClose={vi.fn()} />
				<BotComposerQuickControls bot={BASE_BOT} onError={vi.fn()} />
			</>,
		);

		// Open quick model popover too.
		const quickModelBtn = document.querySelector("[data-bot-quick-model]") as HTMLButtonElement | null;
		await act(async () => {
			quickModelBtn?.click();
		});

		// While remote models are loading: must show loading state and MUST NOT show local-only-model.
		expect(document.body.textContent).toContain("Loading remote models…");
		expect(document.body.textContent).not.toContain("local-only-model");
		expect(document.body.textContent).not.toContain("Local Only Model");

		// Once remote models finish loading with empty array: must show honest empty state, still no local fallback.
		await act(async () => {
			useBotHostStore.setState({ remoteModelsLoaded: true, remoteModels: [] });
		});
		expect(document.body.textContent).toContain("No remote models available");
		expect(document.body.textContent).not.toContain("local-only-model");
	});
});

describe("BotComputerPanel guards (F-P1-7)", () => {
	it("hides Clipboard in Headless mode, disables Takeover when stopped, exits spinner in fullscreen VNC on stop, and guards dirty file on subfolder click", async () => {
		const listFiles = vi.fn(async () => []);
		const readFile = vi.fn(async () => "initial file text");
		const createWatchVncUrl = vi.fn(async () => "https://vnc.example.com/watch");

		// 1. Headless container: hides Clipboard UI under Advanced tools.
		const headlessBot: BotProfile = { ...BASE_BOT, containerProfile: "headless" };
		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "docker",
			connectionState: "connected",
			computers: {
				[headlessBot.id]: {
					botId: headlessBot.id,
					state: "running",
					profile: "headless",
					containerId: "cid-1",
					ip: "172.18.0.2",
					takeover: false,
				},
			},
			filesCache: { [headlessBot.id]: { ".": [] } },
			listFiles,
			readFile,
			refreshContainerStats: vi.fn(async () => null),
			createWatchVncUrl,
		});

		await mount(<BotComputerPanel bot={headlessBot} onOpenSettings={vi.fn()} />);
		const advancedBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Advanced"),
		);
		expect(advancedBtn).toBeDefined();
		await act(async () => {
			advancedBtn?.click();
		});
		expect(document.body.textContent).not.toContain("Clipboard");
		expect(document.body.textContent).toContain("Terminal");

		// Unmount before desktop container checks.
		await act(async () => {
			root?.unmount();
		});
		container.remove();

		// 2. Desktop container: stopped disables Takeover; running -> fullscreen VNC -> stopped shows offline state instead of spinner; dirty file guards subfolder click.
		const desktopBot: BotProfile = { ...BASE_BOT, id: "bot-desk", containerProfile: "desktop" };
		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "docker",
			connectionState: "connected",
			computers: {
				[desktopBot.id]: {
					botId: desktopBot.id,
					state: "stopped",
					profile: "desktop",
					containerId: "cid-2",
					ip: null,
					takeover: false,
				},
			},
			filesCache: {
				[desktopBot.id]: {
					".": [
						{ name: "notes.txt", path: "notes.txt", kind: "file", size: 17, updatedAt: Date.now() },
						{ name: "subdir", path: "subdir", kind: "dir", size: 0, updatedAt: Date.now() },
					],
				},
			},
			listFiles,
			readFile,
			refreshContainerStats: vi.fn(async () => null),
			createWatchVncUrl,
		});

		await mount(<BotComputerPanel bot={desktopBot} onOpenSettings={vi.fn()} />);

		// Takeover button MUST be disabled when container is stopped.
		const takeoverStopped = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Take control"),
		) as HTMLButtonElement | undefined;
		expect(takeoverStopped).toBeDefined();
		expect(takeoverStopped?.disabled).toBe(true);

		// Transition container to running, open fullscreen VNC, then stop container: must NOT hang on Spinner.
		await act(async () => {
			useBotHostStore.setState({
				computers: {
					[desktopBot.id]: {
						botId: desktopBot.id,
						state: "running",
						profile: "desktop",
						containerId: "cid-2",
						ip: "172.18.0.3",
						takeover: false,
					},
				},
			});
		});

		const expandBtn = document.querySelector('button[aria-label="Expand desktop view"]') as HTMLButtonElement | null;
		expect(expandBtn).not.toBeNull();
		await act(async () => {
			expandBtn?.click();
		});
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();

		// Now container stops while fullscreen VNC modal is open.
		await act(async () => {
			useBotHostStore.setState({
				computers: {
					[desktopBot.id]: {
						botId: desktopBot.id,
						state: "stopped",
						profile: "desktop",
						containerId: "cid-2",
						ip: null,
						takeover: false,
					},
				},
			});
		});
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("The bot computer is not ready.");
		expect(dialog?.textContent).toContain("Start");
		// Close the fullscreen modal before testing the file tree.
		const closeModalBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find(
			btn => btn.textContent?.trim() === "Close",
		);
		await act(async () => {
			closeModalBtn?.click();
		});

		// Open notes.txt, dirty it, then click subdir: MUST show unsaved-changes guard dialog and NOT navigate yet!
		const fileBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("notes.txt"),
		);
		await act(async () => {
			fileBtn?.click();
			await Promise.resolve();
		});
		const textArea = document.querySelector('textarea[aria-label="notes.txt"]') as HTMLTextAreaElement | null;
		expect(textArea).not.toBeNull();
		await act(async () => {
			setReactTextAreaValue(textArea, "modified unsaved content");
		});

		const dirBtn = Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.includes("subdir"));
		listFiles.mockClear();
		await act(async () => {
			dirBtn?.click();
		});

		// Unsaved changes ConfirmDialog is shown; subdir was NOT opened yet.
		expect(document.body.textContent).toContain("Unsaved changes");
		expect(listFiles).not.toHaveBeenCalledWith(desktopBot.id, "subdir");

		// Confirm discard -> now navigates to subdir.
		const discardBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Discard changes"),
		);
		await act(async () => {
			discardBtn?.click();
		});
		expect(listFiles).toHaveBeenCalledWith(desktopBot.id, "subdir");
	});
});

describe("BotWindow promise rejection handling (F-P2-4)", () => {
	it("catches rejected restoreConnection and switchHostMode promises without leaking unhandled rejections", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const restoreConnection = vi.fn(async () => {
				throw new Error("restore failed");
			});
			const switchHostMode = vi.fn(async () => {
				throw new Error("switch failed");
			});
			useBotHostStore.setState({
				hostMode: "remote",
				connectionState: "connecting",
				connecting: true,
				bots: [],
				restoreConnection,
				switchHostMode,
			});

			await mount(<BotWindow />);
			const localBtn = Array.from(document.querySelectorAll("button")).find(btn =>
				btn.textContent?.includes("Local (Zero-Docker)"),
			);
			expect(localBtn).toBeDefined();
			await act(async () => {
				localBtn?.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(restoreConnection).toHaveBeenCalled();
			expect(switchHostMode).toHaveBeenCalledWith("local");
			expect(unhandled).toHaveLength(0);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

describe("Sweep Round 2 UI fixes (SF-P1-3, SF-P1-4, SF-P1-5, SF-P2-1, SF-P2-5, SF-P2-6, SF-P2-7)", () => {
	it("SF-P1-4: rejects oversized (>10MB) remote attachments without staging phantom data:undefined entries", async () => {
		const bigFile = new File(["x"], "huge.zip", { type: "application/zip" });
		Object.defineProperty(bigFile, "size", { value: MAX_REMOTE_ATTACHMENT_BYTES + 1 });
		const oversized: Array<{ name: string; size: number }> = [];

		const parsed = await readBotAttachmentsFromFiles([bigFile], true, {
			onOversized: items => oversized.push(...items),
		});
		expect(parsed).toHaveLength(0);
		expect(oversized).toEqual([{ name: "huge.zip", size: MAX_REMOTE_ATTACHMENT_BYTES + 1 }]);

		await expect(readBotAttachmentsFromFiles([bigFile], true)).rejects.toThrow(/huge\.zip/);
	});

	it("SF-P1-3, SF-P2-5, SF-P2-6: resets view card on failed answerViewCard, guards approval double-click + explicit denyLabel, and does not restore aborted draft after host switch", async () => {
		const answerViewCard = vi.fn(async () => false);
		const sendMessageDeferred = Promise.withResolvers<void>();
		let sendCallCount = 0;
		const sendMessage = vi.fn(() => {
			sendCallCount += 1;
			// First call is ViewCard follow-up (fails -> must NOT lock ViewCard); second call is SF-P2-6 composer send.
			if (sendCallCount === 1) return Promise.reject(new Error("Send failed"));
			return sendMessageDeferred.promise;
		});
		const resolveDeferred = Promise.withResolvers<void>();
		const resolveApproval = vi.fn(() => resolveDeferred.promise);

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			connectionState: "connected",
			connection: { baseUrl: "https://host-a.example.com", token: "tok" },
			bots: [BASE_BOT],
			messagesLoadedByBot: { [BASE_BOT.id]: true },
			messages: {
				[BASE_BOT.id]: [
					{
						id: "msg-card-1",
						botId: BASE_BOT.id,
						runId: null,
						role: "assistant",
						content: "Pick an option",
						createdAt: Date.now(),
						viewCard: {
							id: "card-1",
							kind: "options",
							title: "Choose environment",
							state: "pending",
							data: { options: ["Staging", "Production"] },
						},
					},
				],
			},
			approvals: [
				{
					id: "appr-1",
					botId: BASE_BOT.id,
					runId: "run-1",
					title: "Deploy release?",
					body: "Confirm deployment",
					options: ["Deploy now", "Deny"],
					state: "pending",
					createdAt: Date.now(),
					resolvedAt: null,
				},
			],
			draftsByTarget: { [`bot:${BASE_BOT.id}`]: { text: "Host A draft", attachments: [] } },
			answerViewCard,
			sendMessage,
			resolveApproval,
			loadMessages: vi.fn(async () => {}),
			refreshComputer: vi.fn(async () => ({
				botId: BASE_BOT.id,
				state: "running" as const,
				containerId: null,
				ip: null,
				takeover: false,
			})),
		});

		await mount(<BotChatPanel bot={BASE_BOT} />);

		// P1-46 / SF-P1-3: Clicking option sends follow-up BEFORE answerViewCard so send failure does NOT lock the card and re-enables the button.
		const stagingBtn = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Staging",
		) as HTMLButtonElement | undefined;
		expect(stagingBtn).toBeDefined();
		await act(async () => {
			stagingBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(answerViewCard).not.toHaveBeenCalled();
		expect(stagingBtn?.disabled).toBe(false);
		expect(document.body.textContent).not.toContain("Selected: Staging");
		sendMessage.mockClear();

		// SF-P2-5: Double-clicking Deny fires resolveApproval once with explicit denyLabel ("Deny") and disables while busy.
		const denyBtn = Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.trim() === "Deny") as
			| HTMLButtonElement
			| undefined;
		expect(denyBtn).toBeDefined();
		await act(async () => {
			denyBtn?.click();
			denyBtn?.click();
		});
		expect(resolveApproval).toHaveBeenCalledTimes(1);
		expect(resolveApproval).toHaveBeenCalledWith("appr-1", false, "Deny");
		expect(denyBtn?.disabled).toBe(true);
		await act(async () => {
			resolveDeferred.resolve();
			await resolveDeferred.promise;
		});

		// SF-P2-6: Sending a composer draft, switching host mid-send, then rejecting must NOT restore Host A's draft into Host B.
		const sendBtn = document.querySelector('button[aria-label="Send message"]') as HTMLButtonElement | null;
		expect(sendBtn).not.toBeNull();
		await act(async () => {
			sendBtn?.click();
		});
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(useBotHostStore.getState().draftsByTarget[`bot:${BASE_BOT.id}`]).toBeUndefined();

		await act(async () => {
			useBotHostStore.setState({
				hostMode: "local",
				connection: null,
			});
			sendMessageDeferred.reject(new Error("Aborted by host switch"));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(useBotHostStore.getState().draftsByTarget[`bot:${BASE_BOT.id}`]).toBeUndefined();
	});

	it("SF-P1-5: GroupChatPanel resolves user attachment downloads using the @mentioned bot instead of adminBotId", async () => {
		const botA: BotProfile = { ...BASE_BOT, id: "bot-admin", name: "AdminBot" };
		const botB: BotProfile = { ...BASE_BOT, id: "bot-mentioned", name: "WorkerBot" };
		const group: BotGroup = {
			id: "grp-1",
			name: "Ops Room",
			notice: "",
			memberIds: [botA.id, botB.id],
			adminBotId: botA.id,
			mode: "admin",
			workDir: null,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		const downloadFile = vi.fn(async () => new Blob(["hello"], { type: "text/plain" }));

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			connectionState: "connected",
			bots: [botA, botB],
			groups: [group],
			groupMessagesLoaded: { [group.id]: true },
			groupMessages: {
				[group.id]: [
					{
						id: "gmsg-1",
						groupId: group.id,
						runId: null,
						senderKind: "user",
						senderBotId: null,
						content: "@WorkerBot check this report",
						mentions: [botB.id],
						intent: "visible",
						attachments: [
							{
								id: "att-1",
								kind: "file",
								name: "report.txt",
								mimeType: "text/plain",
								size: 5,
								path: "/data/workspace/attachments/report.txt",
							},
						],
						createdAt: Date.now(),
					},
				],
			},
			downloadFile,
			loadGroupMessages: vi.fn(async () => {}),
		});

		await mount(<GroupChatPanel group={group} />);

		const filePill = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("report.txt"),
		);
		expect(filePill).toBeDefined();
		await act(async () => {
			filePill?.click();
			await Promise.resolve();
		});
		expect(downloadFile).toHaveBeenCalledWith(botB.id, "/data/workspace/attachments/report.txt");
	});

	it("SF-P2-1 & SF-P2-7: BotComputerPanel uses native copy & retries listFiles on reconnect; BotSlashPopover clears stale skills on empty remote list", async () => {
		const listFiles = vi.fn(async () => []);
		const listSkills = vi
			.fn<() => Promise<Array<{ name: string; description: string }>>>()
			.mockResolvedValueOnce([{ name: "old-skill", description: "Stale" }])
			.mockResolvedValueOnce([]);

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostCapabilities: ["native-host"],
			connectionState: "reconnecting",
			listFiles,
			listSkills,
			filesCache: { [BASE_BOT.id]: { ".": [] } },
			refreshContainerStats: vi.fn(async () => null),
		});

		await mount(
			<>
				<BotComputerPanel bot={BASE_BOT} onOpenSettings={vi.fn()} />
				<BotSlashPopover open query="" selectedIndex={0} botId={BASE_BOT.id} onSelect={vi.fn()} />
			</>,
		);

		// While reconnecting: listFiles is deferred, and Remote Native card avoids Docker wording.
		expect(listFiles).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("Docker host");
		expect(document.body.textContent).toContain("Runs natively on your remote host");

		// Expand Advanced -> Remote Native terminal placeholder does not mention "bot container".
		const advBtn = Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.includes("Advanced"));
		await act(async () => {
			advBtn?.click();
		});
		const terminalInput = document.querySelector('input[aria-label="Terminal"]') as HTMLInputElement | null;
		expect(terminalInput?.placeholder).not.toContain("container");

		// Reconnecting -> connected triggers listFiles automatically.
		await act(async () => {
			useBotHostStore.setState({ connectionState: "connected" });
		});
		expect(listFiles).toHaveBeenCalledWith(BASE_BOT.id, ".");

		// Slash popover first loaded "old-skill", now switch botId -> empty remote list MUST clear stale skill!
		await act(async () => {
			await Promise.resolve();
		});
		expect(document.body.textContent).toContain("/skill:old-skill");

		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotSlashPopover open query="" selectedIndex={0} botId="bot-empty" onSelect={vi.fn()} />
				</I18nProvider>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(document.body.textContent).not.toContain("/skill:old-skill");
	});
});
