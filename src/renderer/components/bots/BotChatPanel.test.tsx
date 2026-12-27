import { parseHTML } from "linkedom";
import { act, type ReactElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { BotAttachment, BotMessage, BotProfile, BotRun } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useModelStore } from "../../stores/model";
import { useSettingsStore } from "../../stores/settings";
import { useToastStore } from "../../stores/toast";
import { BotMessageAttachments, MAX_REMOTE_ATTACHMENT_BYTES, readBotAttachmentsFromFiles } from "./BotAttachments";
import { BotChatPanel } from "./BotChatPanel";
import { BotComposerQuickControls, BotMessageActionBar } from "./BotMessageActions";
import { BotSlashPopover } from "./BotSlashPopover";
import { handleTablistArrowKey, UserMessageText, useBotDictation } from "./bot-chat-helpers";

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

let activeElement: HTMLElement | null = null;
Object.defineProperty(document, "activeElement", {
	configurable: true,
	get: () => activeElement,
});

const initialBotState = useBotHostStore.getState();
const initialModelState = useModelStore.getState();
const initialSettingsState = useSettingsStore.getState();
const initialToastState = useToastStore.getState();
const originalClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator ?? {}, "clipboard");
const originalSpeechSynthesis = Object.getOwnPropertyDescriptor(window, "speechSynthesis");
const originalSpeechRecognition = Object.getOwnPropertyDescriptor(window, "SpeechRecognition");
const originalOmp = Object.getOwnPropertyDescriptor(window, "omp");
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const BASE_BOT: BotProfile = {
	id: "bot-dm-1",
	name: "Alpha Bot",
	avatar: "AB",
	avatarShape: "shield",
	avatarColor: "#4F7DF3",
	instructions: "Assist with DM tasks",
	model: "",
	engine: "omp",
	status: "ready",
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_000_000,
};

function getReactProps(el: Element | null): Record<string, unknown> | undefined {
	if (!el) return undefined;
	const key = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

async function mount(node: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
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
	activeElement = null;
	useBotHostStore.setState(initialBotState, true);
	useModelStore.setState(initialModelState, true);
	useSettingsStore.setState(initialSettingsState, true);
	useToastStore.setState(initialToastState, true);
	if (originalClipboard) Object.defineProperty(globalThis.navigator, "clipboard", originalClipboard);
	else Reflect.deleteProperty(globalThis.navigator, "clipboard");
	if (originalSpeechSynthesis) Object.defineProperty(window, "speechSynthesis", originalSpeechSynthesis);
	else Reflect.deleteProperty(window, "speechSynthesis");
	if (originalSpeechRecognition) Object.defineProperty(window, "SpeechRecognition", originalSpeechRecognition);
	else Reflect.deleteProperty(window, "SpeechRecognition");
	if (originalOmp) Object.defineProperty(window, "omp", originalOmp);
	else Reflect.deleteProperty(window, "omp");
	URL.createObjectURL = originalCreateObjectURL;
	URL.revokeObjectURL = originalRevokeObjectURL;
	vi.restoreAllMocks();
});

describe("BotMessageActions hardening", () => {
	it("handles clipboard writeText rejection without unhandled rejection and shows error toast", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			Object.defineProperty(globalThis.navigator, "clipboard", {
				configurable: true,
				value: { writeText: vi.fn(async () => Promise.reject(new Error("Clipboard blocked"))) },
			});
			await mount(<BotMessageActionBar content="Secret answer" />);
			const copyBtn = document.querySelector('button[aria-label="Copy message text"]') as HTMLButtonElement | null;
			expect(copyBtn).not.toBeNull();
			await act(async () => {
				copyBtn?.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(unhandled).toHaveLength(0);
			expect(useToastStore.getState().toasts.some(item => item.variant === "error")).toBe(true);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("returns null when content is empty and no retry handler is provided, and stops TTS on content change", async () => {
		const cancel = vi.fn();
		const speak = vi.fn();
		Object.defineProperty(window, "speechSynthesis", {
			configurable: true,
			value: { speak, cancel },
		});
		globals.SpeechSynthesisUtterance = class {
			text: string;
			onend: (() => void) | null = null;
			onerror: (() => void) | null = null;
			constructor(text: string) {
				this.text = text;
			}
		};

		await mount(<BotMessageActionBar content="" />);
		expect(container?.innerHTML).toBe("");

		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotMessageActionBar content="Hello world" />
				</I18nProvider>,
			);
		});
		const speakBtn = document.querySelector('button[aria-label="Read aloud"]') as HTMLButtonElement | null;
		expect(speakBtn).not.toBeNull();
		await act(async () => {
			speakBtn?.click();
			await Promise.resolve();
		});
		expect(speakBtn?.getAttribute("aria-pressed")).toBe("true");

		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotMessageActionBar content="Updated content" />
				</I18nProvider>,
			);
		});
		expect(cancel).toHaveBeenCalled();
	});

	it("supports model popover keyboard nav, IME guard, focus restore, filter reset, approval double-click guard, and reconnect auto-load", async () => {
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeElement = this;
		});
		const updateDeferred = Promise.withResolvers<BotProfile>();
		const updateBot = vi.fn(() => updateDeferred.promise);
		const loadRemoteModels = vi.fn(async () => []);

		useModelStore.setState({
			availableModels: [
				{
					id: "gpt-5",
					provider: "openai",
					name: "GPT-5",
					reasoning: false,
					input: ["text"],
					contextWindow: 128000,
					maxTokens: 4096,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
				{
					id: "gpt-5",
					provider: "openai",
					name: "GPT-5 Duplicate",
					reasoning: false,
					input: ["text"],
					contextWindow: 128000,
					maxTokens: 4096,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			updateBot,
			loadRemoteModels,
		});

		await mount(<BotComposerQuickControls bot={BASE_BOT} onError={vi.fn()} />);

		// Open model menu, search, verify Escape closes + clears filter + restores focus
		const trigger = document.querySelector("[data-bot-quick-model]") as HTMLButtonElement | null;
		await act(async () => {
			trigger?.click();
		});
		const search = document.querySelector('input[aria-label="Filter models…"]') as HTMLInputElement | null;
		expect(search).not.toBeNull();
		// Duplicate model deduplicated: Default + 1 unique openai/gpt-5
		expect(document.querySelectorAll('[role="option"]')).toHaveLength(2);

		await act(async () => {
			const props = getReactProps(search) as { onChange?: (e: { target: { value: string } }) => void } | undefined;
			props?.onChange?.({ target: { value: "gpt" } });
		});

		// IME Enter must NOT select
		await act(async () => {
			const props = getReactProps(search) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "Enter",
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Enter", isComposing: true },
			});
		});
		expect(updateBot).not.toHaveBeenCalled();

		// Escape closes menu, clears filter, and restores focus to trigger
		await act(async () => {
			const props = getReactProps(search) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "Escape",
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Escape", isComposing: false },
			});
		});
		expect(document.querySelector('input[aria-label="Filter models…"]')).toBeNull();
		expect(activeElement).toBe(trigger);

		// Reopen: filter is empty, ArrowDown + Enter selects openai/gpt-5
		await act(async () => {
			trigger?.click();
		});
		const reopenedSearch = document.querySelector('input[aria-label="Filter models…"]') as HTMLInputElement | null;
		expect(reopenedSearch?.value).toBe("");
		await act(async () => {
			const props = getReactProps(reopenedSearch) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "ArrowDown",
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "ArrowDown", isComposing: false },
			});
		});
		await act(async () => {
			const props = getReactProps(reopenedSearch) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "Enter",
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Enter", isComposing: false },
			});
		});
		expect(updateBot).toHaveBeenCalledTimes(1);
		expect(updateBot).toHaveBeenCalledWith(BASE_BOT.id, { model: "openai/gpt-5" });

		// Clicking approval cycle while updateBot is in flight is ignored (savingRef guard)
		const approvalBtn = [...document.querySelectorAll("button")].find(b => b.title === "Approval mode");
		await act(async () => {
			approvalBtn?.click();
		});
		expect(updateBot).toHaveBeenCalledTimes(1);

		await act(async () => {
			updateDeferred.resolve({ ...BASE_BOT, model: "openai/gpt-5" });
			await updateDeferred.promise;
		});

		// Remote mode reconnect while menu is open triggers loadRemoteModels
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "remote",
				connectionState: "reconnecting",
				remoteModels: [],
				remoteModelsLoaded: false,
			});
		});
		await act(async () => {
			trigger?.click();
		});
		loadRemoteModels.mockClear();
		await act(async () => {
			useBotHostStore.setState({ connectionState: "connected" });
		});
		expect(loadRemoteModels).toHaveBeenCalledWith(BASE_BOT.id);
	});
});

describe("BotAttachments hardening", () => {
	it("revokes previously created blob URLs on oversized throw and rejects local in-memory files >10MB without localPath", async () => {
		let seq = 0;
		const created: string[] = [];
		const revoked: string[] = [];
		URL.createObjectURL = vi.fn(() => {
			const url = `blob:test-${++seq}`;
			created.push(url);
			return url;
		});
		URL.revokeObjectURL = vi.fn((url: string) => {
			revoked.push(url);
		});

		const smallImg = new File(["img"], "ok.png", { type: "image/png" });
		const hugeMem = new File(["x"], "huge.bin", { type: "application/octet-stream" });
		Object.defineProperty(hugeMem, "size", { value: MAX_REMOTE_ATTACHMENT_BYTES + 1 });

		// Local mode (requireInlineData=false) with no window.omp.app.pathForFile -> huge in-memory file MUST be rejected and ok.png blob URL revoked
		await expect(readBotAttachmentsFromFiles([smallImg, hugeMem], false)).rejects.toThrow(/huge\.bin/);
		expect(created).toEqual(["blob:test-1"]);
		expect(revoked).toEqual(["blob:test-1"]);
	});

	it("renders inline data fallback, recovers broken blob image preview via remote download, and guards video Open button", async () => {
		const downloadDeferred = Promise.withResolvers<Blob>();
		const downloadFile = vi.fn(() => downloadDeferred.promise);
		URL.createObjectURL = vi.fn(() => "blob:downloaded-img");
		URL.revokeObjectURL = vi.fn();

		useBotHostStore.setState({
			hostMode: "remote",
			connectionState: "connected",
			downloadFile,
		});

		const attachments: BotAttachment[] = [
			{
				id: "att-data",
				kind: "image",
				name: "inline.png",
				mimeType: "image/png",
				size: 12,
				data: "AAAA",
			},
			{
				id: "att-broken-blob",
				kind: "image",
				name: "stale.png",
				mimeType: "image/png",
				size: 120,
				path: "/workspace/stale.png",
				previewUrl: "blob:revoked-old",
			},
			{
				id: "att-vid",
				kind: "video",
				name: "clip.mp4",
				mimeType: "video/mp4",
				size: 500,
				path: "/workspace/clip.mp4",
			},
		];

		await mount(<BotMessageAttachments attachments={attachments} botId={BASE_BOT.id} />);

		// Inline base64 data renders directly
		const inlineImg = document.querySelector('img[alt="inline.png"]') as HTMLImageElement | null;
		expect(inlineImg?.getAttribute("src")).toBe("data:image/png;base64,AAAA");

		// Trigger onError on stale blob preview -> should fall back to downloadFile
		const staleImg = document.querySelector('img[alt="stale.png"]') as HTMLImageElement | null;
		expect(staleImg?.getAttribute("src")).toBe("blob:revoked-old");
		downloadFile.mockClear();
		await act(async () => {
			const props = getReactProps(staleImg) as { onError?: () => void } | undefined;
			props?.onError?.();
		});
		expect(downloadFile).toHaveBeenCalledWith(BASE_BOT.id, "/workspace/stale.png");

		await act(async () => {
			downloadDeferred.resolve(new Blob(["pngbytes"], { type: "image/png" }));
			await downloadDeferred.promise;
			await Promise.resolve();
		});
		const recoveredImg = document.querySelector('img[alt="stale.png"]') as HTMLImageElement | null;
		expect(recoveredImg?.getAttribute("src")).toBe("blob:downloaded-img");

		// In local mode without window.omp.system.openPath, video Open button MUST NOT render (no dead click)
		await act(async () => {
			useBotHostStore.setState({ hostMode: "local" });
		});
		expect(document.querySelector('button[aria-label="Open file"]')).toBeNull();
	});
});

describe("BotSlashPopover hardening", () => {
	it("does not swallow Escape when no items match or when a dialog is open, and supports .click() selection", async () => {
		const onDismiss = vi.fn();
		const onSelect = vi.fn();
		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			listSkills: vi.fn(async () => []),
		});

		await mount(
			<BotSlashPopover
				open
				query="definitely-no-matching-command"
				selectedIndex={0}
				botId={BASE_BOT.id}
				onSelect={onSelect}
				onDismiss={onDismiss}
			/>,
		);
		expect(document.querySelector("[data-bot-slash-popover]")).toBeNull();

		const escWhenEmpty = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(escWhenEmpty, { key: { value: "Escape" }, isComposing: { value: false } });
		await act(async () => document.dispatchEvent(escWhenEmpty));
		expect(onDismiss).not.toHaveBeenCalled();
		expect(escWhenEmpty.defaultPrevented).toBe(false);

		// Render with matching items + a dialog open -> Escape must NOT dismiss popover over dialog
		await act(async () => {
			root?.render(
				<I18nProvider>
					<div role="dialog">Modal</div>
					<BotSlashPopover
						open
						query="reset"
						selectedIndex={0}
						botId={BASE_BOT.id}
						onSelect={onSelect}
						onDismiss={onDismiss}
					/>
				</I18nProvider>,
			);
		});
		const escWithDialog = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(escWithDialog, { key: { value: "Escape" }, isComposing: { value: false } });
		await act(async () => document.dispatchEvent(escWithDialog));
		expect(onDismiss).not.toHaveBeenCalled();

		// Clicking option button via .click() triggers onSelect
		const opt = document.querySelector('[role="option"]') as HTMLButtonElement | null;
		expect(opt).not.toBeNull();
		await act(async () => {
			opt?.click();
		});
		expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "reset" }));
	});
});

const TAB_KEYS = ["all", "chat", "routines"] as const;

function TabsHarness({ onSelect }: { onSelect: (next: (typeof TAB_KEYS)[number]) => void }) {
	const [active, setActive] = useState<(typeof TAB_KEYS)[number]>("all");
	return (
		<div>
			<div
				role="tablist"
				onKeyDown={e =>
					handleTablistArrowKey(e, TAB_KEYS, active, next => {
						setActive(next);
						onSelect(next);
					})
				}
			>
				{TAB_KEYS.map(k => (
					<button key={k} type="button" role="tab" aria-selected={active === k}>
						{k}
					</button>
				))}
			</div>
			<UserMessageText content={"> quoted line\r\nreply line"} />
		</div>
	);
}

function DictationHarness() {
	const ref = useRef<HTMLTextAreaElement>(null);
	const [draft, setDraft] = useState("");
	const { dictation, canDictate } = useBotDictation({
		rpc: {} as never,
		tabId: null,
		textareaRef: ref,
		send: vi.fn(),
		getDraft: () => draft,
		setDraft,
	});
	return (
		<div>
			<textarea ref={ref} value={draft} onChange={e => setDraft(e.target.value)} />
			<button
				type="button"
				data-mic=""
				data-can={String(canDictate)}
				data-recording={String(dictation.view !== null)}
				onClick={dictation.toggle}
			>
				Mic
			</button>
		</div>
	);
}

describe("bot-chat-helpers hardening", () => {
	it("moves DOM focus on handleTablistArrowKey and strips CRLF in UserMessageText", async () => {
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeElement = this;
		});
		const onSelect = vi.fn();

		await mount(<TabsHarness onSelect={onSelect} />);
		const tablist = document.querySelector('[role="tablist"]');
		const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
		await act(async () => {
			const props = getReactProps(tablist) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "ArrowRight",
				currentTarget: tablist,
				preventDefault: vi.fn(),
				nativeEvent: { key: "ArrowRight", isComposing: false },
			});
		});
		expect(onSelect).toHaveBeenCalledWith("chat");
		expect(activeElement).toBe(tabs[1]);

		const quote = document.querySelector("blockquote");
		expect(quote?.textContent).toBe("quoted line");
	});

	it("cancels browser fallback dictation on Escape and ignores stale onend from prior instance", async () => {
		const instances: Array<{
			onresult: ((e: unknown) => void) | null;
			onend: (() => void) | null;
			onerror: (() => void) | null;
			start: Mock;
			stop: Mock;
			abort: Mock;
		}> = [];

		Object.defineProperty(window, "SpeechRecognition", {
			configurable: true,
			value: class {
				continuous = false;
				interimResults = false;
				lang = "";
				onresult: ((e: unknown) => void) | null = null;
				onend: (() => void) | null = null;
				onerror: (() => void) | null = null;
				start = vi.fn();
				stop = vi.fn();
				abort = vi.fn();
				constructor() {
					instances.push(this);
				}
			},
		});
		useSettingsStore.setState({ sttEnabled: true });

		await mount(<DictationHarness />);
		const mic = document.querySelector("[data-mic]") as HTMLButtonElement | null;
		expect(mic?.getAttribute("data-can")).toBe("true");

		await act(async () => {
			mic?.click();
		});
		expect(mic?.getAttribute("data-recording")).toBe("true");
		expect(instances).toHaveLength(1);

		// Stop instance 1 and immediately start instance 2; stale onend from instance 1 must NOT stop instance 2
		await act(async () => {
			mic?.click();
		});
		await act(async () => {
			mic?.click();
		});
		expect(instances).toHaveLength(2);
		expect(mic?.getAttribute("data-recording")).toBe("true");

		await act(async () => {
			instances[0]?.onend?.();
		});
		expect(mic?.getAttribute("data-recording")).toBe("true");

		// Escape cancels active browser dictation and consumes the event
		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(esc, { key: { value: "Escape" }, isComposing: { value: false } });
		await act(async () => document.dispatchEvent(esc));
		expect(esc.defaultPrevented).toBe(true);
		expect(instances[1]?.abort).toHaveBeenCalledTimes(1);
		expect(mic?.getAttribute("data-recording")).toBe("false");
	});
});

describe("BotChatPanel hardening", () => {
	it("guards double-Enter send, double Stop click, host-switch blob leak, and preserves new draft on send error", async () => {
		const revoked: string[] = [];
		URL.revokeObjectURL = vi.fn((url: string) => revoked.push(url));

		const sendDeferred = Promise.withResolvers<void>();
		const sendMessage = vi.fn(() => sendDeferred.promise);
		const cancelDeferred = Promise.withResolvers<void>();
		const cancelRun = vi.fn(() => cancelDeferred.promise);
		const activeRun: BotRun = {
			id: "run-active-1",
			botId: BASE_BOT.id,
			routineId: null,
			trigger: "message",
			state: "running",
			createdAt: Date.now(),
			startedAt: Date.now(),
			endedAt: null,
			error: null,
		};

		useBotHostStore.setState({
			hostMode: "remote",
			connectionState: "connected",
			connection: { baseUrl: "https://host-a.example.com", token: "tok" },
			bots: [BASE_BOT],
			runs: [activeRun],
			messagesLoadedByBot: { [BASE_BOT.id]: true },
			messages: { [BASE_BOT.id]: [] },
			draftsByTarget: {
				[`bot:${BASE_BOT.id}`]: {
					text: "First prompt",
					attachments: [
						{
							id: "att-blob-1",
							kind: "image",
							name: "pic.png",
							mimeType: "image/png",
							size: 100,
							previewUrl: "blob:draft-pic",
						},
					],
				},
			},
			sendMessage,
			cancelRun,
		});

		await mount(<BotChatPanel bot={BASE_BOT} />);

		// Rapid double-Enter sends only ONCE
		const textarea = document.querySelector("textarea") as HTMLTextAreaElement | null;
		expect(textarea).not.toBeNull();
		await act(async () => {
			const props = getReactProps(textarea) as { onKeyDown?: (e: object) => void } | undefined;
			const enterEvent = {
				key: "Enter",
				shiftKey: false,
				repeat: false,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Enter", isComposing: false },
			};
			props?.onKeyDown?.(enterEvent);
			props?.onKeyDown?.(enterEvent);
		});
		expect(sendMessage).toHaveBeenCalledTimes(1);

		// Double-clicking Stop run invokes cancelRun only ONCE while in flight
		const stopBtn = document.querySelector('button[aria-label="Stop run"]') as HTMLButtonElement | null;
		expect(stopBtn).not.toBeNull();
		await act(async () => {
			stopBtn?.click();
			stopBtn?.click();
		});
		expect(cancelRun).toHaveBeenCalledTimes(1);
		expect(stopBtn?.disabled).toBe(true);
		await act(async () => {
			cancelDeferred.resolve();
			await cancelDeferred.promise;
		});

		// Switching host mid-send and rejecting revokes blob URLs without restoring draft
		await act(async () => {
			useBotHostStore.setState({ hostMode: "local", connection: null });
			sendDeferred.reject(new Error("Host switched"));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(revoked).toContain("blob:draft-pic");
		expect(useBotHostStore.getState().draftsByTarget[`bot:${BASE_BOT.id}`]).toBeUndefined();

		// Failed send WITHOUT host switch preserves newly typed text instead of clobbering it
		const sendDeferred2 = Promise.withResolvers<void>();
		await act(async () => {
			useBotHostStore.setState({
				sendMessage: vi.fn(() => sendDeferred2.promise),
				draftsByTarget: { [`bot:${BASE_BOT.id}`]: { text: "Original message", attachments: [] } },
			});
		});
		await act(async () => {
			const sendBtn = document.querySelector('button[aria-label="Send message"]') as HTMLButtonElement | null;
			sendBtn?.click();
		});
		await act(async () => {
			useBotHostStore.getState().setTargetDraft(`bot:${BASE_BOT.id}`, { text: "New typing while sending" });
			sendDeferred2.reject(new Error("Network error"));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(useBotHostStore.getState().draftsByTarget[`bot:${BASE_BOT.id}`]?.text).toBe("New typing while sending");
	});

	it("clears drag overlay on empty drop, pastes files from clipboardData.items, and handles Find with special message IDs", async () => {
		const weirdId = 'msg:"special"[1]';
		const msg: BotMessage = {
			id: weirdId,
			botId: BASE_BOT.id,
			runId: null,
			role: "assistant",
			content: "Needle phrase here",
			createdAt: Date.now(),
		};
		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			bots: [BASE_BOT],
			messagesLoadedByBot: { [BASE_BOT.id]: true },
			messages: { [BASE_BOT.id]: [msg] },
		});

		await mount(<BotChatPanel bot={BASE_BOT} />);

		// Drag enter -> drop with empty files clears drag overlay
		const section = document.querySelector("section");
		await act(async () => {
			const props = getReactProps(section) as { onDragEnter?: (e: object) => void } | undefined;
			props?.onDragEnter?.({
				dataTransfer: { types: ["Files"] },
				preventDefault: vi.fn(),
			});
		});
		expect(document.querySelector(".omp-drop-overlay")).not.toBeNull();
		await act(async () => {
			const props = getReactProps(section) as { onDrop?: (e: object) => void } | undefined;
			props?.onDrop?.({
				dataTransfer: { files: [] },
				preventDefault: vi.fn(),
			});
		});
		expect(document.querySelector(".omp-drop-overlay")).toBeNull();

		// Paste image exposed only via clipboardData.items (clipboardData.files empty)
		URL.createObjectURL = vi.fn(() => "blob:pasted-shot");
		const shot = new File(["png"], "shot.png", { type: "image/png" });
		const textarea = document.querySelector("textarea");
		await act(async () => {
			const props = getReactProps(textarea) as { onPaste?: (e: object) => void } | undefined;
			props?.onPaste?.({
				preventDefault: vi.fn(),
				clipboardData: {
					files: [],
					items: [{ kind: "file", getAsFile: () => shot }],
				},
			});
			await new Promise(resolve => setTimeout(resolve, 20));
		});
		expect(useBotHostStore.getState().draftsByTarget[`bot:${BASE_BOT.id}`]?.attachments[0]?.name).toBe("shot.png");

		// Open inline Find and search for "Needle" with special chars in message ID (no selector crash or scrollIntoView TypeError)
		await act(async () => {
			const findEv = new Event("omp:bots-find");
			Object.defineProperty(findEv, "detail", { value: "find" });
			window.dispatchEvent(findEv);
		});
		const findInput = document.querySelector('input[aria-label="Find in chat…"]') as HTMLInputElement | null;
		expect(findInput).not.toBeNull();
		await act(async () => {
			const props = getReactProps(findInput) as
				| { onChange?: (e: { target: { value: string } }) => void }
				| undefined;
			props?.onChange?.({ target: { value: "Needle" } });
		});
		expect(document.querySelector("[data-bot-find-bar]")?.textContent).toContain("1/1");

		// Switching bot prop without remounting resets transient find bar & error state
		const secondBot: BotProfile = { ...BASE_BOT, id: "bot-dm-2", name: "Beta Bot" };
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotChatPanel bot={secondBot} />
				</I18nProvider>,
			);
		});
		expect(document.querySelector("[data-bot-find-bar]")).toBeNull();
	});

	it("reopens slash popover after Escape when user edits slash text and keeps scroll anchor on Load older", async () => {
		const loadOlderDeferred = Promise.withResolvers<void>();
		const loadOlderMessages = vi.fn(() => loadOlderDeferred.promise);
		const msg: BotMessage = {
			id: "msg-1",
			botId: BASE_BOT.id,
			runId: null,
			role: "assistant",
			content: "Latest message",
			createdAt: Date.now(),
		};
		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			bots: [BASE_BOT],
			messagesLoadedByBot: { [BASE_BOT.id]: true },
			hasMoreMessagesByBot: { [BASE_BOT.id]: true },
			messages: { [BASE_BOT.id]: [msg] },
			listSkills: vi.fn(async () => []),
			loadOlderMessages,
		});

		await mount(<BotChatPanel bot={BASE_BOT} />);

		// Type "/res" -> slash popover opens -> Escape dismisses -> editing to "/mem" reopens it
		const textarea = document.querySelector("textarea") as HTMLTextAreaElement | null;
		await act(async () => {
			const props = getReactProps(textarea) as { onChange?: (e: { target: { value: string } }) => void } | undefined;
			props?.onChange?.({ target: { value: "/res" } });
		});
		expect(document.querySelector("[data-bot-slash-popover]")).not.toBeNull();

		await act(async () => {
			const esc = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperties(esc, { key: { value: "Escape" }, isComposing: { value: false } });
			document.dispatchEvent(esc);
		});
		expect(document.querySelector("[data-bot-slash-popover]")).toBeNull();

		await act(async () => {
			const props = getReactProps(textarea) as { onChange?: (e: { target: { value: string } }) => void } | undefined;
			props?.onChange?.({ target: { value: "/mem" } });
		});
		expect(document.querySelector("[data-bot-slash-popover]")).not.toBeNull();

		// Load older messages preserves scroll offset (prevTop + delta) instead of snapping to bottom
		const scroller = document.querySelector(".omp-bot-transcript-scroll") as HTMLDivElement | null;
		expect(scroller).not.toBeNull();
		let mockScrollHeight = 500;
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
		if (scroller) scroller.scrollTop = 100;

		const loadOlderBtn = [...document.querySelectorAll("button")].find(b =>
			b.textContent?.includes("Load older messages"),
		);
		expect(loadOlderBtn).toBeDefined();
		await act(async () => {
			loadOlderBtn?.click();
		});
		expect(loadOlderMessages).toHaveBeenCalledWith(BASE_BOT.id);

		await act(async () => {
			mockScrollHeight = 900;
			useBotHostStore.setState({
				messages: {
					[BASE_BOT.id]: [
						{ ...msg, id: "msg-0", content: "Older message", createdAt: msg.createdAt - 10_000 },
						msg,
					],
				},
			});
			loadOlderDeferred.resolve();
			await loadOlderDeferred.promise;
		});
		// Scroll position should be prevTop (100) + delta (400) = 500, NOT snapped to scrollHeight (900)
		expect(scroller?.scrollTop).toBe(500);
	});

	it("surfaces localized notConnected / generic error banner when view card answer returns false", async () => {
		const answerViewCard = vi.fn(async () => false);
		const msg: BotMessage = {
			id: "msg-vc-1",
			botId: BASE_BOT.id,
			runId: null,
			role: "assistant",
			content: "Confirm?",
			createdAt: Date.now(),
			viewCard: {
				id: "vc-1",
				kind: "options",
				title: "Pick target",
				state: "pending",
				data: { options: ["Alpha"] },
			},
		};
		useBotHostStore.setState({
			hostMode: "remote",
			connectionState: "disconnected",
			connection: null,
			bots: [BASE_BOT],
			messagesLoadedByBot: { [BASE_BOT.id]: true },
			messages: { [BASE_BOT.id]: [msg] },
			answerViewCard,
		});

		await mount(<BotChatPanel bot={BASE_BOT} />);
		const optBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Alpha");
		await act(async () => {
			optBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain("Not connected to a bot host.");
	});

	it("cancels pending draft debounce timer on programmatic Edit & resend even when nextText equals lastSyncedRef", async () => {
		vi.useFakeTimers();
		try {
			const originalText = "Ship release v1";
			const userMsg: BotMessage = {
				id: "msg-user-edit",
				botId: BASE_BOT.id,
				runId: "run-1",
				role: "user",
				content: originalText,
				createdAt: Date.now() - 1000,
			};
			useBotHostStore.setState({
				hostMode: "local",
				connectionState: "connected",
				bots: [BASE_BOT],
				messagesLoadedByBot: { [BASE_BOT.id]: true },
				messages: { [BASE_BOT.id]: [userMsg] },
				draftsByTarget: { [`bot:${BASE_BOT.id}`]: { text: originalText, attachments: [] } },
			});

			await mount(<BotChatPanel bot={BASE_BOT} />);
			const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
			expect(textarea.value).toBe(originalText);

			// User types a debounced edit within the 250ms window (store still holds originalText === lastSyncedRef).
			await act(async () => {
				const props = getReactProps(textarea) as
					| { onChange?: (e: { target: { value: string } }) => void }
					| undefined;
				props?.onChange?.({ target: { value: "stale debounced typing" } });
			});
			expect(textarea.value).toBe("stale debounced typing");

			// Programmatically click Edit & resend with originalText (equals lastSyncedRef.current!) before 250ms elapses.
			const editBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Edit & resend"]');
			expect(editBtn).not.toBeNull();
			await act(async () => {
				editBtn?.click();
			});
			expect(textarea.value).toBe(originalText);

			// Advance past the 250ms debounce window: cancelled timer must NOT overwrite the programmatic draft.
			await act(async () => {
				vi.advanceTimersByTime(350);
			});
			expect(textarea.value).toBe(originalText);
			expect(useBotHostStore.getState().draftsByTarget[`bot:${BASE_BOT.id}`]?.text).toBe(originalText);
		} finally {
			vi.useRealTimers();
		}
	});

	it("clears auto-restored draft and error banner on late WS confirmation only when the user has not edited the draft", async () => {
		const targetKey = `bot:${BASE_BOT.id}`;
		const sendMessage = vi.fn(async () => {
			const err = new Error("The operation was aborted due to timeout");
			err.name = "TimeoutError";
			throw err;
		});
		useBotHostStore.setState({
			hostMode: "remote",
			connectionState: "connected",
			connection: { baseUrl: "https://remote.example.com", token: "tok" },
			bots: [BASE_BOT],
			messagesLoadedByBot: { [BASE_BOT.id]: true },
			messages: { [BASE_BOT.id]: [] },
			draftsByTarget: { [targetKey]: { text: "Deploy check", attachments: [] } },
			sendMessage,
		});

		await mount(<BotChatPanel bot={BASE_BOT} />);
		const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
		expect(textarea.value).toBe("Deploy check");

		// 1. Send times out -> draft restored and error banner shown.
		const sendBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
		await act(async () => {
			sendBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(textarea.value).toBe("Deploy check");
		expect(document.querySelector("[data-bot-action-error]")).not.toBeNull();

		// Late confirmation arrives while draft is UNEDITED -> both draft and error banner clear.
		await act(async () => {
			useBotHostStore.setState({
				lateConfirmedSendsByTarget: {
					[targetKey]: {
						clientMessageId: "cm-1",
						text: "Deploy check",
						attachmentIds: [],
						confirmedAt: Date.now(),
						nonce: 101,
					},
				},
			});
		});
		expect(textarea.value).toBe("");
		expect(useBotHostStore.getState().draftsByTarget[targetKey]).toBeUndefined();
		expect(document.querySelector("[data-bot-action-error]")).toBeNull();
		expect(useBotHostStore.getState().lateConfirmedSendsByTarget[targetKey]).toBeUndefined();

		// 2. Second send times out -> user edits restored draft -> late confirmation preserves edit while clearing error banner.
		await act(async () => {
			const props = getReactProps(textarea) as { onChange?: (e: { target: { value: string } }) => void } | undefined;
			props?.onChange?.({ target: { value: "Second attempt" } });
		});
		await act(async () => {
			sendBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(textarea.value).toBe("Second attempt");
		expect(document.querySelector("[data-bot-action-error]")).not.toBeNull();

		// User edits the restored draft within the debounce window.
		await act(async () => {
			const props = getReactProps(textarea) as { onChange?: (e: { target: { value: string } }) => void } | undefined;
			props?.onChange?.({ target: { value: "Second attempt with extra details" } });
		});

		await act(async () => {
			useBotHostStore.setState({
				lateConfirmedSendsByTarget: {
					[targetKey]: {
						clientMessageId: "cm-2",
						text: "Second attempt",
						attachmentIds: [],
						confirmedAt: Date.now(),
						nonce: 102,
					},
				},
			});
		});
		expect(textarea.value).toBe("Second attempt with extra details");
		expect(document.querySelector("[data-bot-action-error]")).toBeNull();
	});
});
