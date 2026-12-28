import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BotApproval,
	BotDelegation,
	BotGroup,
	BotGroupMessage,
	BotProfile,
	BotRun,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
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
	return 0;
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

const initialStoreState = useBotHostStore.getState();

const chief: BotProfile = {
	id: "bot-chief",
	name: "Chief",
	avatar: "CH",
	role: "Lead",
	isMain: true,
	instructions: "",
	model: "claude",
	engine: "omp",
	status: "ready",
	createdAt: 1,
	updatedAt: 1,
};

const ops: BotProfile = {
	id: "bot-ops",
	name: "Ops",
	avatar: "OP",
	role: "SRE",
	instructions: "",
	model: "claude",
	engine: "omp",
	status: "ready",
	createdAt: 1,
	updatedAt: 1,
};

const opsLead: BotProfile = {
	id: "bot-ops-lead",
	name: "OpsLead",
	avatar: "OL",
	role: "Staff SRE",
	instructions: "",
	model: "claude",
	engine: "omp",
	status: "ready",
	createdAt: 1,
	updatedAt: 1,
};

const baseGroup: BotGroup = {
	id: "grp-main",
	name: "Ops War Room",
	notice: "Coordinate incidents",
	memberIds: [chief.id, ops.id, opsLead.id],
	adminBotId: chief.id,
	mode: "everyone",
	workDir: null,
	createdAt: 1,
	updatedAt: 1,
};

const roots: Root[] = [];
const containers: HTMLElement[] = [];

function mount(node: ReactElement): HTMLElement {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(<I18nProvider>{node}</I18nProvider>);
	});
	roots.push(root);
	containers.push(container);
	return container;
}

function getReactProps<T extends object>(el: Element | null): T | undefined {
	if (!el) return undefined;
	const rec = el as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
	return key ? (rec[key] as T) : undefined;
}

function setTextareaValue(
	textarea: HTMLTextAreaElement,
	value: string,
	selectionStart = value.length,
	selectionEnd = selectionStart,
) {
	const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), "value")?.set;
	setter?.call(textarea, value);
	textarea.selectionStart = selectionStart;
	textarea.selectionEnd = selectionEnd;
	const props = getReactProps<{ onChange?: (e: object) => void }>(textarea);
	act(() => {
		props?.onChange?.({
			target: textarea,
			currentTarget: textarea,
		});
	});
}

beforeEach(() => {
	useBotHostStore.setState(initialStoreState, true);
});

afterEach(() => {
	while (roots.length > 0) {
		const root = roots.pop();
		act(() => root?.unmount());
	}
	while (containers.length > 0) {
		containers.pop()?.remove();
	}
	useBotHostStore.setState(initialStoreState, true);
});

describe("GroupChatPanel audit & regression fixes", () => {
	it("prevents synchronous double-submit on rapid Enter keypresses and ignores IME/modifier Enter", async () => {
		const sendDeferred = Promise.withResolvers<void>();
		const sendGroupMessage = vi.fn(() => sendDeferred.promise);
		useBotHostStore.setState({
			bots: [chief, ops],
			groups: [baseGroup],
			groupMessagesLoaded: { [baseGroup.id]: true },
			groupMessages: { [baseGroup.id]: [] },
			sendGroupMessage,
		});

		const el = mount(<GroupChatPanel group={baseGroup} />);
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		setTextareaValue(textarea, "Deploy check");
		const props = getReactProps<{ onKeyDown?: (e: object) => void }>(textarea);

		// IME composition Enter must not send
		act(() => {
			props?.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				nativeEvent: { key: "Enter", isComposing: true },
				preventDefault: () => {},
			});
		});
		expect(sendGroupMessage).not.toHaveBeenCalled();

		// Modifier Enter (Cmd/Ctrl+Enter) must not send
		act(() => {
			props?.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				metaKey: true,
				nativeEvent: { key: "Enter", isComposing: false },
				preventDefault: () => {},
			});
		});
		expect(sendGroupMessage).not.toHaveBeenCalled();

		// Two rapid Enter presses in the same tick must send ONLY once
		act(() => {
			props?.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				nativeEvent: { key: "Enter", isComposing: false },
				preventDefault: () => {},
			});
			props?.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				nativeEvent: { key: "Enter", isComposing: false },
				preventDefault: () => {},
			});
		});
		expect(sendGroupMessage).toHaveBeenCalledTimes(1);
		expect(sendGroupMessage).toHaveBeenCalledWith(baseGroup.id, "Deploy check");

		await act(async () => {
			sendDeferred.resolve();
			await Promise.resolve();
		});
	});

	it("handles @mention click insertion without double spaces, closes on range selection, and dismisses on capture-phase Escape", () => {
		useBotHostStore.setState({
			bots: [chief, ops],
			groups: [baseGroup],
			groupMessagesLoaded: { [baseGroup.id]: true },
			groupMessages: { [baseGroup.id]: [] },
		});

		const el = mount(<GroupChatPanel group={baseGroup} />);
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;

		// Editing "@op| check logs" (note existing space before "check") must not insert a double space
		setTextareaValue(textarea, "@op check logs", 3, 3);
		const popover = el.querySelector("[data-bot-mention-popover]");
		expect(popover).toBeTruthy();
		const opsOption = Array.from(popover?.querySelectorAll('button[role="option"]') ?? []).find(btn =>
			btn.textContent?.includes("@Ops"),
		) as HTMLButtonElement | undefined;
		expect(opsOption).toBeTruthy();
		act(() => {
			opsOption?.click();
		});
		expect(useBotHostStore.getState().draftsByTarget[`group:${baseGroup.id}`]?.text).toBe("@Ops check logs");

		// Selecting a non-empty text range starting after "@" must close the mention popover
		setTextareaValue(textarea, "@op", 3, 3);
		expect(el.querySelector("[data-bot-mention-popover]")).toBeTruthy();
		textarea.selectionStart = 1;
		textarea.selectionEnd = 3;
		const taProps = getReactProps<{ onSelect?: (e: object) => void }>(textarea);
		act(() => {
			taProps?.onSelect?.({ currentTarget: textarea });
		});
		expect(el.querySelector("[data-bot-mention-popover]")).toBeNull();

		// Capture-phase Escape dismisses mention popover before bubble listeners
		setTextareaValue(textarea, "@op", 3, 3);
		expect(el.querySelector("[data-bot-mention-popover]")).toBeTruthy();
		const bubbleListener = vi.fn();
		document.addEventListener("keydown", bubbleListener);
		act(() => {
			const escEvent = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
				key: "Escape",
			});
			document.dispatchEvent(escEvent);
		});
		document.removeEventListener("keydown", bubbleListener);
		expect(el.querySelector("[data-bot-mention-popover]")).toBeNull();
	});

	it("falls back past deleted adminBotId / deleted mentioned bot for remote attachment downloads and connectors", async () => {
		const downloadFile = vi.fn(async () => new Blob(["ok"], { type: "text/plain" }));
		const groupWithDeletedAdmin: BotGroup = {
			...baseGroup,
			memberIds: ["bot-deleted-admin", ops.id],
			adminBotId: "bot-deleted-admin",
		};
		const msg: BotGroupMessage = {
			id: "gm-att",
			groupId: groupWithDeletedAdmin.id,
			runId: null,
			senderKind: "user",
			senderBotId: null,
			content: "@Deleted @Ops see file",
			mentions: ["bot-deleted-admin", ops.id],
			intent: "visible",
			attachments: [
				{
					id: "att-1",
					kind: "file",
					name: "trace.log",
					mimeType: "text/plain",
					size: 12,
					path: "/workspace/trace.log",
				},
			],
			createdAt: Date.now(),
		};

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			connectionState: "connected",
			bots: [ops],
			groups: [groupWithDeletedAdmin],
			groupMessagesLoaded: { [groupWithDeletedAdmin.id]: true },
			groupMessages: { [groupWithDeletedAdmin.id]: [msg] },
			downloadFile,
		});

		const el = mount(<GroupChatPanel group={groupWithDeletedAdmin} />);
		const fileBtn = Array.from(el.querySelectorAll("button")).find(b => b.textContent?.includes("trace.log"));
		expect(fileBtn).toBeTruthy();
		await act(async () => {
			fileBtn?.click();
			await Promise.resolve();
		});
		expect(downloadFile).toHaveBeenCalledWith(ops.id, "/workspace/trace.log");
	});

	it("surfaces localized error when group ViewCard answerViewCard fails offline and rolls back card selection", async () => {
		const answerViewCard = vi.fn(async () => false);
		const sendGroupMessage = vi.fn(async () => {});
		const cardMsg: BotGroupMessage = {
			id: "gm-vc",
			groupId: baseGroup.id,
			runId: "r-1",
			senderKind: "bot",
			senderBotId: chief.id,
			content: "Pick action",
			mentions: [],
			intent: "visible",
			viewCard: {
				id: "vc-grp-1",
				title: "Pick action",
				kind: "options",
				data: { options: ["Restart", "Skip"] },
				state: "pending",
			},
			createdAt: Date.now(),
		};

		useBotHostStore.setState({
			hostMode: "remote",
			connection: null,
			connectionState: "disconnected",
			bots: [chief, ops],
			groups: [baseGroup],
			groupMessagesLoaded: { [baseGroup.id]: true },
			groupMessages: { [baseGroup.id]: [cardMsg] },
			answerViewCard,
			sendGroupMessage,
		});

		const el = mount(<GroupChatPanel group={baseGroup} />);
		const restartBtn = Array.from(el.querySelectorAll("button")).find(b =>
			b.textContent?.includes("Restart"),
		) as HTMLButtonElement;
		expect(restartBtn).toBeTruthy();

		await act(async () => {
			restartBtn.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(answerViewCard).toHaveBeenCalledWith("group", baseGroup.id, "gm-vc", "Restart", undefined);
		expect(sendGroupMessage).not.toHaveBeenCalled();
		expect(restartBtn.disabled).toBe(false);
		expect(el.textContent).toContain("Not connected to a bot host.");
	});

	it("uses boundary-safe @mention matching on retry and does not broadcast when only a deleted bot failed", async () => {
		const sendGroupMessage = vi.fn(async () => {});
		const now = Date.now();
		const userMsg: BotGroupMessage = {
			id: "gm-u1",
			groupId: baseGroup.id,
			runId: null,
			senderKind: "user",
			senderBotId: null,
			content: "@OpsLead check cluster",
			mentions: [opsLead.id],
			intent: "visible",
			createdAt: now - 5000,
		};
		const failedOpsRun: BotRun = {
			id: "run-ops-fail",
			botId: ops.id,
			groupId: baseGroup.id,
			routineId: null,
			trigger: "message",
			state: "failed",
			createdAt: now - 4000,
			startedAt: now - 4000,
			endedAt: now - 3000,
			error: "Ops timeout",
		};
		const okLeadRun: BotRun = {
			id: "run-lead-ok",
			botId: opsLead.id,
			groupId: baseGroup.id,
			routineId: null,
			trigger: "message",
			state: "succeeded",
			createdAt: now - 4000,
			startedAt: now - 4000,
			endedAt: now - 2000,
			error: null,
		};

		useBotHostStore.setState({
			bots: [chief, ops, opsLead],
			groups: [baseGroup],
			groupMessagesLoaded: { [baseGroup.id]: true },
			groupMessages: { [baseGroup.id]: [userMsg] },
			runs: [failedOpsRun, okLeadRun],
			sendGroupMessage,
		});

		const el = mount(<GroupChatPanel group={baseGroup} />);
		const retryBtn = el.querySelector('[role="alert"] button') as HTMLButtonElement | null;
		expect(retryBtn).toBeTruthy();
		await act(async () => {
			retryBtn?.click();
			await Promise.resolve();
		});
		// "@OpsLead" must NOT suppress prepending "@Ops" when retrying Ops!
		expect(sendGroupMessage).toHaveBeenCalledWith(baseGroup.id, "@Ops @OpsLead check cluster");

		// Now test subset failure where the only failed bot was deleted -> must NOT broadcast to surviving bots
		sendGroupMessage.mockClear();
		const failedDeletedRun: BotRun = {
			...failedOpsRun,
			id: "run-del-fail",
			botId: "bot-deleted",
		};
		act(() => {
			useBotHostStore.setState({
				runs: [failedDeletedRun, okLeadRun],
			});
		});
		const retryBtn2 = el.querySelector('[role="alert"] button') as HTMLButtonElement | null;
		await act(async () => {
			retryBtn2?.click();
			await Promise.resolve();
		});
		expect(sendGroupMessage).not.toHaveBeenCalled();
	});

	it("deduplicates approval resolution across banner and inline DelegationCard and guards Stop/Cancel against double-fire", async () => {
		const resolveDeferred = Promise.withResolvers<void>();
		const resolveApproval = vi.fn(() => resolveDeferred.promise);
		const cancelDeferred = Promise.withResolvers<void>();
		const cancelRun = vi.fn(() => cancelDeferred.promise);
		const now = Date.now();

		const delegation: BotDelegation = {
			id: "del-sub",
			workRef: "W55",
			fromBotId: chief.id,
			toBotId: ops.id,
			groupId: baseGroup.id,
			goal: "Run health check",
			state: "running",
			result: null,
			createdAt: now - 1000,
			updatedAt: now - 500,
		};
		const subApproval: BotApproval = {
			id: "app-shared",
			botId: ops.id,
			runId: "r-sub",
			title: "Execute kubectl",
			body: "kubectl get pods",
			options: [],
			state: "pending",
			createdAt: now - 500,
			resolvedAt: null,
		};
		const runningRemovedMemberRun: BotRun = {
			id: "run-removed",
			botId: "bot-just-removed",
			groupId: baseGroup.id,
			routineId: null,
			trigger: "message",
			state: "running",
			createdAt: now - 500,
			startedAt: now - 500,
			endedAt: null,
			error: null,
		};

		useBotHostStore.setState({
			bots: [chief, ops],
			groups: [{ ...baseGroup, memberIds: [chief.id, ops.id] }],
			groupMessagesLoaded: { [baseGroup.id]: true },
			groupMessages: { [baseGroup.id]: [] },
			delegations: [delegation],
			approvals: [subApproval],
			runs: [runningRemovedMemberRun],
			resolveApproval,
			cancelRun,
		});

		const el = mount(<GroupChatPanel group={{ ...baseGroup, memberIds: [chief.id, ops.id] }} />);

		// Both inline DelegationCard approval and composer banner approval render for app-shared.
		// Clicking Allow on one and then the other before settlement must only fire resolveApproval ONCE!
		const allowButtons = Array.from(el.querySelectorAll("button")).filter(b =>
			b.textContent?.includes("Allow"),
		) as HTMLButtonElement[];
		expect(allowButtons.length).toBeGreaterThanOrEqual(2);
		act(() => {
			allowButtons[0]?.click();
			allowButtons[1]?.click();
		});
		expect(resolveApproval).toHaveBeenCalledTimes(1);

		// Per-bot Stop button for recently removed member still renders & guards against double click
		const perBotStop = Array.from(el.querySelectorAll("button")).find(
			b => b.textContent?.includes("Stop run") && b.getAttribute("title") === "Stop run",
		) as HTMLButtonElement | undefined;
		expect(perBotStop).toBeTruthy();
		act(() => {
			perBotStop?.click();
			perBotStop?.click();
		});
		expect(cancelRun).toHaveBeenCalledTimes(1);
		expect(cancelRun).toHaveBeenCalledWith("run-removed");

		await act(async () => {
			resolveDeferred.resolve();
			cancelDeferred.resolve();
			await Promise.resolve();
		});
	});

	it("resets slashDismissed on further typing, revokes stale attachment blob URLs on host switch, and reports offline view card while reconnecting", async () => {
		const answerViewCard = vi.fn(async () => false);
		const cardMsg: BotGroupMessage = {
			id: "gm-vc-reconn",
			groupId: baseGroup.id,
			runId: "r-vc",
			senderKind: "bot",
			senderBotId: ops.id,
			content: "Pick action",
			mentions: [],
			intent: "visible",
			viewCard: {
				id: "vc-grp-reconn",
				title: "Action",
				kind: "options",
				data: { options: ["Proceed", "Cancel"] },
				state: "pending",
			},
			createdAt: Date.now(),
		};

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: "https://remote.example.com", token: "tok" },
			connected: false,
			connectionState: "reconnecting",
			bots: [chief, ops],
			groups: [baseGroup],
			groupMessagesLoaded: { [baseGroup.id]: true },
			groupMessages: { [baseGroup.id]: [cardMsg] },
			answerViewCard,
		});

		const el = mount(<GroupChatPanel group={baseGroup} />);

		// 1. handleViewCardAction reports notConnected when connection is set but connectionState is reconnecting.
		const proceedBtn = Array.from(el.querySelectorAll("button")).find(b =>
			b.textContent?.includes("Proceed"),
		) as HTMLButtonElement;
		await act(async () => {
			proceedBtn.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(el.textContent).toContain("Not connected to a bot host.");

		// 2. Typing "/" opens slash popover, Escape dismisses it, typing "/mem" resets slashDismissed and reopens it.
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		const setTextareaValue = async (val: string) => {
			const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), "value");
			desc?.set?.call(textarea, val);
			const rec = textarea as unknown as Record<string, unknown>;
			const propsKey = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
			const props = propsKey ? (rec[propsKey] as { onChange?: (e: object) => void } | undefined) : undefined;
			await act(async () => {
				props?.onChange?.({ target: textarea, currentTarget: textarea });
			});
		};
		const triggerKeyDown = async (key: string) => {
			const rec = textarea as unknown as Record<string, unknown>;
			const propsKey = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
			const props = propsKey ? (rec[propsKey] as { onKeyDown?: (e: object) => void } | undefined) : undefined;
			await act(async () => {
				props?.onKeyDown?.({
					key,
					nativeEvent: { key, isComposing: false },
					preventDefault: () => {},
					stopPropagation: () => {},
				});
			});
		};

		await setTextareaValue("/");
		expect(el.querySelector("#bot-group-slash-listbox")).not.toBeNull();
		await triggerKeyDown("Escape");
		expect(el.querySelector("#bot-group-slash-listbox")).toBeNull();
		await setTextareaValue("/mem");
		expect(el.querySelector("#bot-group-slash-listbox")).not.toBeNull();

		// 3. attachFiles revokes blob URLs if hostMode switches while files are being read.
		const origCreate = URL.createObjectURL;
		const origRevoke = URL.revokeObjectURL;
		const revokeSpy = vi.fn();
		URL.createObjectURL = vi.fn(() => "blob:group-stale-preview");
		URL.revokeObjectURL = revokeSpy;
		const readDeferred = Promise.withResolvers<ArrayBuffer>();
		const fakeImage = {
			name: "shot.png",
			type: "image/png",
			size: 16,
			arrayBuffer: () => readDeferred.promise,
		} as unknown as File;
		try {
			const fileInput = el.querySelector<HTMLInputElement>('input[type="file"]');
			const rec = fileInput as unknown as Record<string, unknown>;
			const propsKey = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
			const props = propsKey ? (rec[propsKey] as { onChange?: (e: object) => void } | undefined) : undefined;
			await act(async () => {
				props?.onChange?.({ target: { files: [fakeImage], value: "" }, currentTarget: { value: "" } });
			});
			// Switch hostMode before file read resolves.
			await act(async () => {
				useBotHostStore.setState({ hostMode: "local" });
			});
			await act(async () => {
				readDeferred.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(revokeSpy).toHaveBeenCalledWith("blob:group-stale-preview");
		} finally {
			URL.createObjectURL = origCreate;
			URL.revokeObjectURL = origRevoke;
		}
	});

	it("mentionPopoverOpen Escape listener yields to overlying dialogs, menus, [data-owns-escape], IME, and defaultPrevented", async () => {
		useBotHostStore.setState({
			bots: [chief, ops],
			groups: [baseGroup],
			groupMessagesLoaded: { [baseGroup.id]: true },
			groupMessages: { [baseGroup.id]: [] },
		});

		const el = mount(<GroupChatPanel group={baseGroup} />);
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		const setTextareaValue = async (val: string) => {
			const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), "value");
			desc?.set?.call(textarea, val);
			textarea.selectionStart = val.length;
			textarea.selectionEnd = val.length;
			const rec = textarea as unknown as Record<string, unknown>;
			const propsKey = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
			const props = propsKey ? (rec[propsKey] as { onChange?: (e: object) => void } | undefined) : undefined;
			await act(async () => {
				props?.onChange?.({ target: textarea, currentTarget: textarea });
			});
		};

		const dispatchDocEscape = (
			target: EventTarget = document,
			extra: Record<string, unknown> = {},
		): { defaultPrevented: boolean } => {
			const ev = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
				key: "Escape",
				isComposing: false,
				...extra,
			});
			act(() => {
				target.dispatchEvent(ev);
			});
			return { defaultPrevented: ev.defaultPrevented };
		};

		await setTextareaValue("@");
		expect(el.querySelector("#bot-group-mention-listbox")).not.toBeNull();

		// 1. Overlying [role="dialog"] must NOT be stolen by mention popover.
		const fakeDialog = document.createElement("div");
		fakeDialog.setAttribute("role", "dialog");
		document.body.appendChild(fakeDialog);
		try {
			const res = dispatchDocEscape();
			expect(res.defaultPrevented).toBe(false);
			expect(el.querySelector("#bot-group-mention-listbox")).not.toBeNull();
		} finally {
			fakeDialog.remove();
		}

		// 2. Overlying [role="menu"] must NOT be stolen by mention popover.
		const fakeMenu = document.createElement("div");
		fakeMenu.setAttribute("role", "menu");
		document.body.appendChild(fakeMenu);
		try {
			const res = dispatchDocEscape();
			expect(res.defaultPrevented).toBe(false);
			expect(el.querySelector("#bot-group-mention-listbox")).not.toBeNull();
		} finally {
			fakeMenu.remove();
		}

		// 3. Target inside [data-owns-escape] keeps Escape for itself.
		const owner = document.createElement("div");
		owner.setAttribute("data-owns-escape", "true");
		const innerInput = document.createElement("input");
		owner.appendChild(innerInput);
		document.body.appendChild(owner);
		try {
			const res = dispatchDocEscape(innerInput);
			expect(res.defaultPrevented).toBe(false);
			expect(el.querySelector("#bot-group-mention-listbox")).not.toBeNull();
		} finally {
			owner.remove();
		}

		// 4. IME composition Escape does not dismiss mention popover.
		const imeRes = dispatchDocEscape(document, { isComposing: true });
		expect(imeRes.defaultPrevented).toBe(false);
		expect(el.querySelector("#bot-group-mention-listbox")).not.toBeNull();

		// 5. Plain Escape with no overlying dialog/menu/[data-owns-escape] dismisses the mention popover.
		const plainRes = dispatchDocEscape();
		expect(plainRes.defaultPrevented).toBe(true);
		expect(el.querySelector("#bot-group-mention-listbox")).toBeNull();
	});

	it("cancels pending draft debounce timer on programmatic Edit & resend even when nextText equals lastSyncedRef", async () => {
		vi.useFakeTimers();
		try {
			const originalText = "Coordinate deploy";
			const userMsg: BotGroupMessage = {
				id: "gmsg-user-edit",
				groupId: baseGroup.id,
				senderKind: "user",
				senderBotId: null,
				content: originalText,
				mentions: [],
				intent: "invite",
				runId: null,
				createdAt: Date.now() - 1000,
			};
			useBotHostStore.setState({
				bots: [chief, ops],
				groups: [baseGroup],
				groupMessagesLoaded: { [baseGroup.id]: true },
				groupMessages: { [baseGroup.id]: [userMsg] },
				draftsByTarget: { [`group:${baseGroup.id}`]: { text: originalText, attachments: [] } },
			});

			const el = mount(<GroupChatPanel group={baseGroup} />);
			const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
			expect(textarea.value).toBe(originalText);

			// User types within the 250ms debounce window while store still holds originalText.
			const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), "value");
			desc?.set?.call(textarea, "stale group typing");
			textarea.selectionStart = "stale group typing".length;
			textarea.selectionEnd = "stale group typing".length;
			const rec = textarea as unknown as Record<string, unknown>;
			const propsKey = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
			const props = propsKey ? (rec[propsKey] as { onChange?: (e: object) => void } | undefined) : undefined;
			await act(async () => {
				props?.onChange?.({ target: textarea, currentTarget: textarea });
			});
			expect(textarea.value).toBe("stale group typing");

			// Click Edit & resend on the message with originalText before debounce fires.
			const editBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Edit & resend"]');
			expect(editBtn).not.toBeNull();
			await act(async () => {
				editBtn?.click();
			});
			expect(textarea.value).toBe(originalText);

			// Advance past 250ms debounce: stale typing must NEVER overwrite originalText.
			await act(async () => {
				vi.advanceTimersByTime(350);
			});
			expect(textarea.value).toBe(originalText);
			expect(useBotHostStore.getState().draftsByTarget[`group:${baseGroup.id}`]?.text).toBe(originalText);
		} finally {
			vi.useRealTimers();
		}
	});

	it("clears auto-restored group draft and error banner on late WS confirmation only when unedited", async () => {
		const targetKey = `group:${baseGroup.id}`;
		const sendGroupMessage = vi.fn(async () => {
			throw new TypeError("Failed to fetch");
		});
		useBotHostStore.setState({
			hostMode: "remote",
			connectionState: "connected",
			connection: { baseUrl: "https://remote.example.com", token: "tok" },
			bots: [chief, ops],
			groups: [baseGroup],
			groupMessagesLoaded: { [baseGroup.id]: true },
			groupMessages: { [baseGroup.id]: [] },
			draftsByTarget: { [targetKey]: { text: "Team sync now", attachments: [] } },
			sendGroupMessage,
		});

		const el = mount(<GroupChatPanel group={baseGroup} />);
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		const setTextareaValue = async (val: string) => {
			const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), "value");
			desc?.set?.call(textarea, val);
			textarea.selectionStart = val.length;
			textarea.selectionEnd = val.length;
			const rec = textarea as unknown as Record<string, unknown>;
			const propsKey = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
			const props = propsKey ? (rec[propsKey] as { onChange?: (e: object) => void } | undefined) : undefined;
			await act(async () => {
				props?.onChange?.({ target: textarea, currentTarget: textarea });
			});
		};

		// 1. Send fails with network error -> draft restored + error banner shown.
		const sendBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
		await act(async () => {
			sendBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(textarea.value).toBe("Team sync now");
		expect(el.querySelector("[data-bot-action-error]")).not.toBeNull();

		// Late WS confirmation arrives while unedited -> clears draft and error banner.
		await act(async () => {
			useBotHostStore.setState({
				lateConfirmedSendsByTarget: {
					[targetKey]: {
						clientMessageId: "gcm-1",
						text: "Team sync now",
						attachmentIds: [],
						confirmedAt: Date.now(),
						nonce: 201,
					},
				},
			});
		});
		expect(textarea.value).toBe("");
		expect(useBotHostStore.getState().draftsByTarget[targetKey]).toBeUndefined();
		expect(el.querySelector("[data-bot-action-error]")).toBeNull();

		// 2. Second failure -> user edits draft -> late confirmation preserves edited draft while clearing error banner.
		await setTextareaValue("Second group ping");
		await act(async () => {
			sendBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(textarea.value).toBe("Second group ping");
		expect(el.querySelector("[data-bot-action-error]")).not.toBeNull();

		await setTextareaValue("Second group ping + follow-up");
		await act(async () => {
			useBotHostStore.setState({
				lateConfirmedSendsByTarget: {
					[targetKey]: {
						clientMessageId: "gcm-2",
						text: "Second group ping",
						attachmentIds: [],
						confirmedAt: Date.now(),
						nonce: 202,
					},
				},
			});
		});
		expect(textarea.value).toBe("Second group ping + follow-up");
		expect(el.querySelector("[data-bot-action-error]")).toBeNull();
	});

	it("sends /memory prompt directly in group chat instead of opening a drawer (P0-7a)", async () => {
		const sendGroupMessage = vi.fn(async () => {});
		const onOpenDrawer = vi.fn();
		useBotHostStore.setState({
			bots: [chief, ops],
			groups: [baseGroup],
			groupMessagesLoaded: { [baseGroup.id]: true },
			groupMessages: { [baseGroup.id]: [] },
			listSkills: vi.fn(async () => []),
			sendGroupMessage,
		});

		const el = mount(<GroupChatPanel group={baseGroup} onOpenDrawer={onOpenDrawer} />);
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		setTextareaValue(textarea, "/mem");

		const memoryOpt = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(opt =>
			opt.textContent?.includes("/memory"),
		);
		expect(memoryOpt).toBeDefined();

		await act(async () => {
			memoryOpt?.click();
			await Promise.resolve();
		});

		expect(onOpenDrawer).not.toHaveBeenCalled();
		expect(sendGroupMessage).toHaveBeenCalledWith(
			baseGroup.id,
			"What do you currently remember about me and my preferences?",
		);
	});
});
