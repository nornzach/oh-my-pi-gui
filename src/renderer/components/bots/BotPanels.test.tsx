import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotApproval,
	BotGroup,
	BotMemoryItem,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotWebhook,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotActivityPanel } from "./BotActivityPanel";
import { BotAutonomyMonitor } from "./BotAutonomyMonitor";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { BotComposerQuickControls } from "./BotMessageActions";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { DelegationCard } from "./DelegationCard";
import { HostSettingsModal } from "./HostSettingsModal";
import { RoutineProposalCard } from "./RoutineProposalCard";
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

const initialBotState = useBotHostStore.getState();
let container: HTMLDivElement | null = null;
let root: Root | null = null;

const BOT_A: BotProfile = {
	id: "bot-a",
	name: "Alpha",
	avatar: "AL",
	avatarShape: "squircle",
	avatarColor: "#4F7DF3",
	instructions: "Alpha instructions",
	model: "",
	engine: "omp",
	status: "ready",
	isMain: true,
	workDir: "/tmp/alpha",
	createdAt: 1000,
	updatedAt: 1000,
};

const BOT_B: BotProfile = {
	id: "bot-b",
	name: "Beta",
	avatar: "BE",
	avatarShape: "shield",
	avatarColor: "#22C55E",
	instructions: "Beta instructions",
	model: "",
	engine: "omp",
	status: "ready",
	isMain: false,
	workDir: "/tmp/beta",
	createdAt: 2000,
	updatedAt: 2000,
};

async function mount(node: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
}

async function rerender(node: ReactElement): Promise<void> {
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
}

function setReactInputValue(
	el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null,
	value: string,
): void {
	if (!el) throw new Error("Form element not found");
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value");
	descriptor?.set?.call(el, value);
	const record = el as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey
		? (record[propsKey] as { onChange?: (event: { target: { value: string } }) => void } | undefined)
		: undefined;
	props?.onChange?.({ target: { value } });
}

function triggerReactKeyDown(
	el: HTMLInputElement | HTMLTextAreaElement | null,
	event: { key: string; metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean },
): void {
	if (!el) throw new Error("Element not found");
	const record = el as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey
		? (record[propsKey] as { onKeyDown?: (ev: Record<string, unknown>) => void } | undefined)
		: undefined;
	props?.onKeyDown?.({
		key: event.key,
		metaKey: Boolean(event.metaKey),
		ctrlKey: Boolean(event.ctrlKey),
		nativeEvent: { key: event.key, isComposing: Boolean(event.isComposing) },
		preventDefault: () => {},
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
	useBotHostStore.setState(initialBotState, true);
	vi.restoreAllMocks();
});

describe("BotSettingsPanel", () => {
	it("preserves saved non-chief group adminBotId on mount without falsely marking group dirty", async () => {
		const group: BotGroup = {
			id: "grp-1",
			name: "Ops Team",
			notice: "Coordinate incidents",
			memberIds: [BOT_A.id, BOT_B.id],
			adminBotId: BOT_B.id,
			mode: "admin",
			workDir: null,
			createdAt: 1000,
			updatedAt: 1000,
		};
		const onDirtyChange = vi.fn();
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [BOT_A, BOT_B],
			groups: [group],
		});

		await mount(<BotSettingsPanel activeBot={null} activeGroup={group} onDirtyChange={onDirtyChange} />);

		const selects = Array.from(document.querySelectorAll("select"));
		const coordinatorSelect = selects.find(s => Array.from(s.options).some(o => o.value === BOT_B.id));
		expect(coordinatorSelect).toBeDefined();
		expect(coordinatorSelect?.value).toBe(BOT_B.id);
		expect(document.body.textContent).not.toContain("Unsaved");
		expect(onDirtyChange).not.toHaveBeenCalledWith(true);
	});

	it("ignores stale save completion when switching bots mid-save, closes prompt editor modal on bot switch, and hides raw instructions/presets/trust-zone on Chief", async () => {
		const saveDeferred = Promise.withResolvers<BotProfile>();
		const updateBot = vi.fn(() => saveDeferred.promise);
		const onDirtyChange = vi.fn();
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [BOT_A, BOT_B],
			updateBot,
		});

		await mount(<BotSettingsPanel activeBot={BOT_B} activeGroup={null} onDirtyChange={onDirtyChange} />);

		// Open expanded prompt editor modal on custom worker Bot B
		const expandBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Expand"),
		);
		expect(expandBtn).toBeDefined();
		await act(async () => {
			expandBtn?.click();
		});
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();

		// Double-click Save synchronously inside modal -> updateBot must be called ONLY once
		const modalSaveBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
			btn => btn.textContent?.trim() === "Save",
		);
		await act(async () => {
			modalSaveBtn?.click();
			modalSaveBtn?.click();
		});
		expect(updateBot).toHaveBeenCalledTimes(1);

		// Switch activeBot to Chief (BOT_A, isMain: true) while Bot B's save is still in flight
		await rerender(<BotSettingsPanel activeBot={BOT_A} activeGroup={null} onDirtyChange={onDirtyChange} />);
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		// Resolve Bot B's save after switching -> must NOT clobber Chief's name input!
		await act(async () => {
			saveDeferred.resolve({ ...BOT_B, name: "Beta Updated" });
			await saveDeferred.promise;
		});
		const nameInput = document.querySelector<HTMLInputElement>("input");
		expect(nameInput?.value).toBe("Alpha");

		// Chief (isMain: true) hides raw instructions textarea, role presets, and trust-zone selector, showing autonomous note instead.
		expect(document.querySelector("textarea")).toBeNull();
		expect(document.querySelector("[data-bot-role-presets]")).toBeNull();
		expect(document.querySelector("[data-bot-trust-zone]")).toBeNull();
		expect(document.querySelector("[data-chief-autonomous-note]")).not.toBeNull();
		expect(document.body.textContent).not.toContain("Unsaved");

		// Saving Chief preserves its internal instructions untouched.
		updateBot.mockClear();
		const chiefSaveBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
			btn => btn.textContent?.trim() === "Save",
		);
		await act(async () => {
			chiefSaveBtn?.click();
		});
		expect(updateBot).toHaveBeenCalledWith(
			BOT_A.id,
			expect.objectContaining({
				instructions: BOT_A.instructions,
				trustZone: "privileged",
			}),
		);
	});

	it("guards Delete Bot ConfirmDialog against rapid double-confirm and disables Save/Delete when remote disconnected", async () => {
		const deleteDeferred = Promise.withResolvers<void>();
		const deleteBot = vi.fn(() => deleteDeferred.promise);
		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "docker",
			connected: true,
			connectionState: "connected",
			bots: [BOT_A, BOT_B],
			deleteBot,
			loadRemoteModels: vi.fn(async () => []),
		});

		await mount(<BotSettingsPanel activeBot={BOT_B} activeGroup={null} />);

		// Docker controls visible on remote-docker
		expect(document.body.textContent).toContain("Container Mode");

		// Open Delete confirm dialog and double-click confirm synchronously
		const deleteTrigger = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Delete bot"),
		);
		await act(async () => {
			deleteTrigger?.click();
		});
		const confirmDeleteBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
			btn => btn.textContent?.trim() === "Delete bot",
		);
		await act(async () => {
			confirmDeleteBtn?.click();
			confirmDeleteBtn?.click();
		});
		expect(deleteBot).toHaveBeenCalledTimes(1);
		await act(async () => {
			deleteDeferred.resolve();
			await deleteDeferred.promise;
		});

		// Disconnect remote host -> Save and Delete buttons must be disabled
		await act(async () => {
			useBotHostStore.setState({ connected: false, connectionState: "disconnected" });
		});
		const saveBtn = Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.trim() === "Save") as
			| HTMLButtonElement
			| undefined;
		const deleteBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Delete bot"),
		) as HTMLButtonElement | undefined;
		expect(saveBtn?.disabled).toBe(true);
		expect(deleteBtn?.disabled).toBe(true);
	});

	it("uses local workspace delete confirmation for local/native bots and remote computer wording only for remote Docker bots", async () => {
		useBotHostStore.setState({
			hostMode: "local",
			hostBackend: "native",
			connected: true,
			connectionState: "connected",
			bots: [BOT_A, BOT_B],
		});

		await mount(<BotSettingsPanel activeBot={BOT_B} activeGroup={null} />);

		const deleteBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Delete bot"),
		);
		await act(async () => {
			deleteBtn?.click();
		});
		const localDialog = document.querySelector('[role="dialog"]');
		expect(localDialog?.textContent).toContain("Delete Beta and its workspace?");
		expect(localDialog?.textContent).not.toContain("remote computer");

		await act(async () => {
			useBotHostStore.setState({
				hostMode: "remote",
				hostBackend: "docker",
				hostCapabilities: [],
				connected: true,
				connectionState: "connected",
			});
		});
		const remoteDialog = document.querySelector('[role="dialog"]');
		expect(remoteDialog?.textContent).toContain("Delete Beta and its remote computer?");
	});
});

describe("RoutinesPanel", () => {
	const ROUTINE_1: BotRoutine = {
		id: "rt-1",
		botId: BOT_A.id,
		name: "Morning Check",
		prompt: "Check health",
		schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
		enabled: true,
		nextRunAt: Date.now() + 60_000,
		consecutiveFailures: 0,
		createdAt: 1000,
		updatedAt: 1000,
	};

	const ROUTINE_2: BotRoutine = {
		id: "rt-2",
		botId: BOT_A.id,
		name: "Evening Check",
		prompt: "Summarize day",
		schedule: { kind: "interval", everyMs: 30 * 60_000, anchor: 1000 },
		enabled: true,
		nextRunAt: Date.now() + 120_000,
		createdAt: 1000,
		updatedAt: 1000,
	};

	it("validates custom cron expressions client-side before calling createRoutine", async () => {
		const createRoutine = vi.fn(async () => ROUTINE_1);
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			routines: [],
			createRoutine,
			listFileWatches: vi.fn(async () => []),
		});

		await mount(<RoutinesPanel bot={BOT_A} />);

		const newBtn = Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.includes("New"));
		await act(async () => {
			newBtn?.click();
		});

		const nameInput = document.querySelector<HTMLInputElement>("#routine-edit-name");
		const cadenceSelect = document.querySelector<HTMLSelectElement>("#routine-edit-cadence");
		const promptArea = document.querySelector<HTMLTextAreaElement>("#routine-edit-prompt");
		await act(async () => {
			setReactInputValue(nameInput, "Bad Cron Routine");
			setReactInputValue(cadenceSelect, "cron");
			setReactInputValue(promptArea, "Run check");
		});

		const cronInput = document.querySelector<HTMLInputElement>('input[aria-label="Custom cron expression"]');
		await act(async () => {
			setReactInputValue(cronInput, "not-a-valid-cron");
		});

		const form = nameInput?.closest("form");
		await act(async () => {
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});

		expect(createRoutine).not.toHaveBeenCalled();
		expect(document.querySelector('[role="dialog"] [data-bot-action-error]')?.textContent).toContain(
			"Invalid schedule",
		);
	});

	it("guards double-click on a routine while allowing independent actions on another routine, and respects explicit consecutiveFailures=0", async () => {
		const run1Deferred = Promise.withResolvers<void>();
		const runRoutine = vi.fn((id: string) => (id === ROUTINE_1.id ? run1Deferred.promise : Promise.resolve()));
		const staleFailedRun: BotRun = {
			id: "run-old-fail",
			botId: BOT_A.id,
			routineId: ROUTINE_1.id,
			trigger: "routine",
			state: "failed",
			createdAt: 100,
			startedAt: 100,
			endedAt: 150,
			error: "Old timeout",
		};

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			routines: [ROUTINE_1, ROUTINE_2],
			runs: [staleFailedRun],
			runRoutine,
			listFileWatches: vi.fn(async () => []),
		});

		await mount(<RoutinesPanel bot={BOT_A} />);

		// Explicit consecutiveFailures=0 on ROUTINE_1 must NOT display a backoff warning badge
		expect(document.body.textContent).not.toContain("Backoff");

		const runNowBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label="Run now"]'));
		expect(runNowBtns).toHaveLength(2);

		// Double-click Routine 1 Run Now -> called only once
		await act(async () => {
			runNowBtns[0]?.click();
			runNowBtns[0]?.click();
		});
		expect(runRoutine).toHaveBeenCalledTimes(1);
		expect(runRoutine).toHaveBeenCalledWith(ROUTINE_1.id);

		// While Routine 1 is still running, Routine 2 Run Now MUST still work independently!
		await act(async () => {
			runNowBtns[1]?.click();
		});
		expect(runRoutine).toHaveBeenCalledTimes(2);
		expect(runRoutine).toHaveBeenCalledWith(ROUTINE_2.id);

		await act(async () => {
			run1Deferred.resolve();
			await run1Deferred.promise;
		});
	});

	it("shows delete error only inside ConfirmDialog, disables actions when remote disconnected, and blocks stale webhook secret after bot switch", async () => {
		const deleteRoutine = vi.fn(async () => {
			throw new Error("Delete blocked");
		});
		const webhookDeferred = Promise.withResolvers<{ webhook: BotWebhook; secret: string }>();
		const createWebhook = vi.fn(() => webhookDeferred.promise);

		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://remote.example", token: "tok" },
			routines: [ROUTINE_1],
			deleteRoutine,
			createWebhook,
			listWebhooks: vi.fn(async () => []),
		});

		await mount(<RoutinesPanel bot={BOT_A} />);

		// Delete routine fails -> error shown inside ConfirmDialog warning, NOT duplicated in main BotActionError
		const deleteBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Delete"]');
		await act(async () => {
			deleteBtn?.click();
		});
		const confirmBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
			btn => btn.textContent?.trim() === "Delete",
		);
		await act(async () => {
			confirmBtn?.click();
			await Promise.resolve();
		});
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Delete blocked");
		expect(document.querySelector("[data-bot-action-error]")).toBeNull();

		// Cancel dialog clears error
		const cancelBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
			btn => btn.textContent?.trim() === "Cancel",
		);
		await act(async () => {
			cancelBtn?.click();
		});
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		// Start creating webhook on Bot A, switch to Bot B before it resolves -> secret must NOT appear on Bot B
		const addTriggerBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Add"),
		);
		await act(async () => {
			addTriggerBtn?.click();
		});
		const triggerNameInput = document.querySelector<HTMLInputElement>(
			'input[aria-label="Trigger name (e.g. Watch build logs)"]',
		);
		await act(async () => {
			setReactInputValue(triggerNameInput, "CI Hook");
		});
		const triggerForm = triggerNameInput?.closest("form");
		await act(async () => {
			triggerForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createWebhook).toHaveBeenCalledTimes(1);

		await rerender(<RoutinesPanel bot={BOT_B} />);
		await act(async () => {
			webhookDeferred.resolve({
				webhook: {
					id: "wh-1",
					botId: BOT_A.id,
					name: "CI Hook",
					promptTemplate: "",
					enabled: true,
					rateLimitPerMin: 10,
					lastFiredAt: null,
					secretPreview: "sec…",
					createdAt: 1,
					updatedAt: 1,
				},
				secret: "super-secret-token-A",
			});
			await webhookDeferred.promise;
		});
		expect(document.body.textContent).not.toContain("super-secret-token-A");

		// Disconnected remote host disables Add webhook trigger button
		await act(async () => {
			useBotHostStore.setState({ connected: false, connectionState: "disconnected" });
		});
		const addWebhookBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Add"),
		) as HTMLButtonElement | undefined;
		expect(addWebhookBtn?.disabled).toBe(true);
	});
});

describe("RoutineProposalCard", () => {
	const PENDING_PROPOSAL: BotRoutineProposal = {
		id: "prop-1",
		botId: BOT_A.id,
		runId: "run-1",
		action: "create",
		routineId: null,
		name: "Daily Digest",
		prompt: "Summarize PRs",
		schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
		enabled: true,
		expectedUpdatedAt: null,
		state: "pending",
		createdAt: Date.now(),
		resolvedAt: null,
		resultRoutineId: null,
		error: null,
	};

	it("guards Confirm/Cancel against rapid double-click, surfaces failure, and clears stale error on state transition", async () => {
		const deferred = Promise.withResolvers<void>();
		const resolveRoutineProposal = vi.fn(() => deferred.promise);
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			resolveRoutineProposal,
		});

		await mount(<RoutineProposalCard proposal={PENDING_PROPOSAL} />);

		const confirmBtn = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Confirm",
		) as HTMLButtonElement;
		const cancelBtn = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Cancel",
		) as HTMLButtonElement;

		// Rapid click Confirm + Cancel in same tick -> only the first call executes
		await act(async () => {
			confirmBtn.click();
			cancelBtn.click();
			confirmBtn.click();
		});
		expect(resolveRoutineProposal).toHaveBeenCalledTimes(1);
		expect(resolveRoutineProposal).toHaveBeenCalledWith("prop-1", true);

		// Reject -> error displayed and buttons re-enabled
		await act(async () => {
			deferred.reject(new Error("Host busy"));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain("Host busy");
		expect(confirmBtn.disabled).toBe(false);

		// Proposal transitions externally to applied -> stale error clears
		await rerender(<RoutineProposalCard proposal={{ ...PENDING_PROPOSAL, state: "applied" }} />);
		expect(document.querySelector("[data-bot-action-error]")).toBeNull();
	});

	it("guards auto-applied Undo against double-click and surfaces failure cleanly", async () => {
		const undoDeferred = Promise.withResolvers<void>();
		const undoRoutineProposal = vi.fn(() => undoDeferred.promise);
		const autoProposal: BotRoutineProposal = {
			...PENDING_PROPOSAL,
			state: "applied",
			autoApplied: true,
			resultRoutineId: "rt-created",
		};
		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			undoRoutineProposal,
		});

		await mount(<RoutineProposalCard proposal={autoProposal} onDismiss={vi.fn()} />);

		const undoBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Undo"),
		) as HTMLButtonElement;
		await act(async () => {
			undoBtn.click();
			undoBtn.click();
		});
		expect(undoRoutineProposal).toHaveBeenCalledTimes(1);
		expect(undoBtn.disabled).toBe(true);

		await act(async () => {
			undoDeferred.reject(new Error("Undo failed"));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain("Undo failed");
		expect(undoBtn.disabled).toBe(false);
	});
});

describe("BotMemoryPanel", () => {
	const MEM_1: BotMemoryItem = {
		id: "mem-1",
		scope: "bot",
		scopeId: BOT_A.id,
		content: "Deploy only on weekdays",
		kind: "procedure",
		pinned: false,
		author: "user",
		createdAt: 1000,
		updatedAt: 1000,
	};

	it("guards Pin/Edit/Delete against double-click, supports Enter/Escape in inline edit, shows delete error in ConfirmDialog, and blocks Enter-submit when disconnected", async () => {
		vi.useFakeTimers();
		try {
			const listMemories = vi.fn(async () => [MEM_1]);
			const addMemory = vi.fn(async () => MEM_1);
			const pinDeferred = Promise.withResolvers<BotMemoryItem | null>();
			const updateMemory = vi.fn(() => pinDeferred.promise);
			const deleteMemory = vi.fn(async () => {
				throw new Error("Delete failed");
			});

			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				listMemories,
				addMemory,
				updateMemory,
				deleteMemory,
			});

			await mount(<BotMemoryPanel botId={BOT_A.id} />);
			await act(async () => {
				vi.advanceTimersByTime(150);
				await Promise.resolve();
			});
			expect(document.body.textContent).toContain("Deploy only on weekdays");

			// Double-click Pin synchronously -> updateMemory called only once
			const pinBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label="Pin"]')).at(-1)!;
			await act(async () => {
				pinBtn.click();
				pinBtn.click();
			});
			expect(updateMemory).toHaveBeenCalledTimes(1);
			expect(updateMemory).toHaveBeenCalledWith(MEM_1.id, { pinned: true });
			await act(async () => {
				pinDeferred.resolve({ ...MEM_1, pinned: true });
				await pinDeferred.promise;
				await Promise.resolve();
			});

			// Open inline edit, press Escape -> cancels edit
			const editBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Edit"]');
			await act(async () => {
				editBtn?.click();
			});
			const editInput = document.querySelector<HTMLInputElement>('input[aria-label="Memory"]');
			expect(editInput?.value).toBe("Deploy only on weekdays");
			await act(async () => {
				triggerReactKeyDown(editInput, { key: "Escape" });
			});
			expect(document.querySelector('input[aria-label="Memory"]')).toBeNull();

			// Open Delete ConfirmDialog, fail delete -> error shown inside dialog
			const delBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Delete"]');
			await act(async () => {
				delBtn?.click();
			});
			const confirmDel = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
				btn => btn.textContent?.trim() === "Delete",
			);
			await act(async () => {
				confirmDel?.click();
				await Promise.resolve();
			});
			expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Delete failed");

			// Switch scope -> closes ConfirmDialog & clears error
			const teamTab = Array.from(document.querySelectorAll("button")).find(
				btn => btn.textContent?.trim() === "Team",
			);
			await act(async () => {
				teamTab?.click();
			});
			expect(document.querySelector('[role="dialog"]')).toBeNull();

			// Disconnect remote host -> submitting Add form directly must NOT call addMemory
			await act(async () => {
				useBotHostStore.setState({ connected: false, connectionState: "disconnected" });
			});
			const addInput = document.querySelector<HTMLInputElement>(
				'input[aria-label="Add a fact, preference, or rule..."]',
			);
			await act(async () => {
				setReactInputValue(addInput, "Offline note");
			});
			const addForm = addInput?.closest("form");
			await act(async () => {
				addForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			});
			expect(addMemory).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("BotActivityPanel", () => {
	it("guards Approve/Deny double-click, sends exact deny option only when explicit, and prioritizes pending approvals over >20 historical ones", async () => {
		const deferred = Promise.withResolvers<void>();
		const resolveApproval = vi.fn(() => deferred.promise);

		const oldApproved: BotApproval[] = Array.from({ length: 22 }, (_, i) => ({
			id: `appr-old-${i}`,
			botId: BOT_A.id,
			runId: `run-old-${i}`,
			title: `Old action ${i}`,
			body: "",
			options: ["Approve", "Deny"],
			state: "approved",
			createdAt: 10_000 + i,
			resolvedAt: 10_500 + i,
		}));
		const pendingWithExplicitDeny: BotApproval = {
			id: "appr-pending-1",
			botId: BOT_A.id,
			runId: "run-p1",
			title: "Run migration",
			body: "db migrate",
			options: ["Approve Once", "Deny"],
			state: "pending",
			createdAt: 100, // older timestamp than resolved ones!
			resolvedAt: null,
		};
		const pendingNoDenyOpt: BotApproval = {
			id: "appr-pending-2",
			botId: BOT_A.id,
			runId: "run-p2",
			title: "Approve custom",
			body: "",
			options: ["Allow Once"],
			state: "pending",
			createdAt: 99,
			resolvedAt: null,
		};

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [BOT_A],
			approvals: [...oldApproved, pendingWithExplicitDeny, pendingNoDenyOpt],
			resolveApproval,
		});

		await mount(<BotActivityPanel botId={BOT_A.id} />);

		// Both pending approvals must be visible even though 22 newer resolved approvals exist!
		expect(document.body.textContent).toContain("Run migration");
		expect(document.body.textContent).toContain("Approve custom");

		// Double-click Deny on first pending approval -> called once with explicit "Deny"
		const denyBtns = Array.from(document.querySelectorAll("button")).filter(
			btn => btn.textContent?.trim() === "Deny",
		);
		expect(denyBtns.length).toBe(2);
		await act(async () => {
			denyBtns[0]?.click();
			denyBtns[0]?.click();
		});
		expect(resolveApproval).toHaveBeenCalledTimes(1);
		expect(resolveApproval).toHaveBeenCalledWith("appr-pending-1", false, "Deny");

		await act(async () => {
			deferred.resolve();
			await deferred.promise;
		});

		// Clicking Deny on approval without a Deny option in options[] passes undefined (not localized fallback)
		resolveApproval.mockResolvedValueOnce(undefined);
		await act(async () => {
			denyBtns[1]?.click();
			await Promise.resolve();
		});
		expect(resolveApproval).toHaveBeenCalledWith("appr-pending-2", false, undefined);
	});

	it("reloads logs on reconnect, surfaces loadLogs errors, and disables Stop/Retry/Approve when remote disconnected", async () => {
		const loadLogs = vi.fn(async () => {
			throw new Error("Logs endpoint unreachable");
		});
		const activeRun: BotRun = {
			id: "run-active",
			botId: BOT_A.id,
			routineId: null,
			trigger: "message",
			state: "running",
			createdAt: Date.now(),
			startedAt: Date.now(),
			endedAt: null,
			error: null,
		};
		const failedRun: BotRun = {
			id: "run-failed",
			botId: BOT_A.id,
			routineId: "rt-1",
			trigger: "routine",
			state: "failed",
			createdAt: Date.now() - 1000,
			startedAt: Date.now() - 1000,
			endedAt: Date.now() - 500,
			error: "Boom",
		};

		useBotHostStore.setState({
			hostMode: "remote",
			connected: false,
			connectionState: "reconnecting",
			bots: [BOT_A],
			routines: [
				{
					id: "rt-1",
					botId: BOT_A.id,
					name: "Daily check",
					prompt: "Check status",
					schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
					enabled: true,
					nextRunAt: Date.now() + 3_600_000,
					createdAt: Date.now(),
					updatedAt: Date.now(),
				},
			],
			runs: [activeRun, failedRun],
			loadLogs,
		});

		await mount(<BotActivityPanel botId={BOT_A.id} />);

		// While disconnected: Stop and Retry buttons must be disabled
		const stopBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Stop run"]');
		const retryBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Retry"]');
		expect(stopBtn?.disabled).toBe(true);
		expect(retryBtn?.disabled).toBe(true);

		// Switch to Logs tab while disconnected -> loadLogs deferred
		const logsTab = document.querySelector<HTMLButtonElement>('[data-activity-tab="logs"]');
		await act(async () => {
			logsTab?.click();
		});
		expect(loadLogs).not.toHaveBeenCalled();

		// Reconnect -> automatically loads logs and surfaces failure via BotActionError
		await act(async () => {
			useBotHostStore.setState({ connected: true, connectionState: "connected" });
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(loadLogs).toHaveBeenCalledWith(BOT_A.id, 200);
		expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain("Logs endpoint unreachable");
	});

	it("BotAutonomyMonitor renders alert banner, 4 tracks with in-place step expansion, live jump gating, BotLab logs, pending items, and scope switch", async () => {
		const now = Date.now();
		const snapshot = {
			collectedAt: now,
			hostMode: "remote" as const,
			hostBackend: "docker" as const,
			botId: null,
			executive: {
				enabled: true,
				autonomyTrack: "executive" as const,
				quietHoursEnabled: true,
				inQuietHours: false,
				quietHoursRange: "23:00–08:00 (UTC)",
				shadowAdvisorEnabled: true,
				shadowAdvisorMaxRounds: 2,
				heartbeatIntervalMin: 60,
				sleepDreamIntervalHours: 6,
				proactiveDailyQuota: 5,
			},
			tracks: [
				{
					track: "heartbeat" as const,
					routineId: "rt-t1",
					botId: BOT_A.id,
					botName: BOT_A.name,
					name: "T1 Heartbeat",
					enabled: true,
					running: false,
					activeRunId: null,
					nextRunAt: now + 600_000,
					consecutiveFailures: 0,
					circuitBroken: false,
					lastRun: {
						id: "run-t1-silent",
						state: "succeeded" as const,
						trigger: "routine" as const,
						createdAt: now - 30_000,
						startedAt: now - 30_000,
						endedAt: now - 25_000,
						durationMs: 5_000,
						error: null,
						model: "anthropic/claude-sonnet-4",
						inputTokens: 1_500,
						outputTokens: 250,
						costUsd: 0.015,
						turns: 2,
					},
					lastRunSteps: [
						{
							id: "step-t1-1",
							botId: BOT_A.id,
							runId: "run-t1-silent",
							toolName: "user_activity_digest",
							args: { since: "1h" },
							state: "succeeded" as const,
							outputPreview: "3 commits scanned",
							startedAt: now - 29_000,
							endedAt: now - 27_000,
						},
					],
				},
				{
					track: "sleep_dream" as const,
					routineId: "rt-t2",
					botId: BOT_A.id,
					botName: BOT_A.name,
					name: "T2 Sleep-Dream",
					enabled: true,
					running: false,
					activeRunId: null,
					nextRunAt: null,
					consecutiveFailures: 3,
					circuitBroken: true,
					lastRun: {
						id: "run-t2-err",
						state: "failed" as const,
						trigger: "routine" as const,
						createdAt: now - 120_000,
						startedAt: now - 120_000,
						endedAt: now - 115_000,
						durationMs: 5_000,
						error: "Detailed rate-limit error 429 on model upstream",
						model: "anthropic/claude-sonnet-4",
						inputTokens: 100,
						outputTokens: 0,
						costUsd: 0,
						turns: 1,
					},
				},
				{
					track: "proactive_exec" as const,
					routineId: "rt-t3",
					botId: BOT_A.id,
					botName: BOT_A.name,
					name: "T3 Proactive",
					enabled: true,
					running: true,
					activeRunId: "run-t3-live",
					nextRunAt: null,
					consecutiveFailures: 0,
					circuitBroken: false,
					lastRun: null,
				},
				{
					track: "weekly_evolution" as const,
					routineId: null,
					botId: BOT_A.id,
					botName: BOT_A.name,
					name: "T4 Weekly Evolution",
					enabled: true,
					running: false,
					activeRunId: null,
					nextRunAt: null,
					consecutiveFailures: 0,
					circuitBroken: false,
					lastRun: null,
				},
			],
			recentCalls: [
				{
					id: "call-adv",
					category: "advisor" as const,
					source: "tool" as const,
					botId: BOT_A.id,
					botName: BOT_A.name,
					runId: "run-with-msg",
					groupId: null,
					name: "shadow_advisor",
					summary: "refine · broadened scope",
					detail: "Full advisor critique detail",
					status: "succeeded" as const,
					startedAt: now - 10_000,
					endedAt: now - 9_000,
					durationMs: 1_000,
					tokens: null,
					costUsd: null,
				},
				{
					id: "call-ext",
					category: "self_extend" as const,
					source: "audit" as const,
					botId: BOT_A.id,
					botName: BOT_A.name,
					runId: "run-t1-silent",
					groupId: null,
					name: "self_extend.watchdog_quarantine",
					summary: "Quarantined flaky-ext",
					detail: null,
					status: "failed" as const,
					startedAt: now - 5_000,
					endedAt: now - 5_000,
					durationMs: null,
					tokens: null,
					costUsd: null,
				},
			],
			extensions: [
				{
					slug: "flaky-ext",
					kind: "extension" as const,
					enabled: false,
					quarantined: true,
					quarantineReason: "Crashed 2x on boot",
					filePath: "/tmp/flaky-ext.ts",
					updatedAt: now - 5_000,
				},
			],
			evolutions: [
				{
					id: "evo-1",
					botId: BOT_A.id,
					kind: "extension" as const,
					target: "flaky-ext",
					hypothesis: "Auto-sync PR comments",
					commitSha: "deadbeef1234",
					status: "rolled_back" as const,
					outcomeNote: "Quarantined by watchdog",
					createdAt: now - 6_000,
					reviewedAt: now - 5_000,
				},
			],
			brainCommits: [
				{
					sha: "1234567890abcdef",
					shortSha: "12345678",
					message: "Update MEMORY.md after T2",
					author: "Chief",
					date: new Date(now - 60_000).toISOString(),
					files: ["MEMORY.md"],
				},
			],
			labServices: [
				{
					name: "watcher-daemon",
					scriptPath: "services/watcher.ts",
					running: true,
					pid: 8888,
					restartCount: 1,
					startedAt: now - 60_000,
					lastExitCode: null,
					lastError: null,
					botId: null,
					recentLogs: ["[ready] polling started", "[ok] token={{VAULT:API_KEY}}"],
				},
			],
			labScripts: [
				{
					name: "watcher.ts",
					relPath: "services/watcher.ts",
					description: "Background watcher",
					size: 1024,
					updatedAt: now - 60_000,
				},
			],
			activityHealth: [{ source: "omp" as const, enabled: true, available: true, itemCount: 14 }],
			companionNodes: [
				{
					deviceId: "dev-1",
					hostname: "MacBook-Pro",
					platform: "darwin",
					online: true,
					capabilities: ["activity-digest"],
					lastSeenAt: now,
				},
			],
			companionLocalStatus: null,
			subconscious: {
				activeLoopsCount: 1,
				overdueLoopsCount: 1,
				pendingThoughtsCount: 1,
				pendingDeferredCount: 1,
				pendingHumanRequestsCount: 0,
				openLoops: [],
				innerThoughts: [],
				pendingDeferred: [
					{
						id: "def-1",
						botId: BOT_A.id,
						title: "Push hotfix branch",
						actionSummary: "git push origin fix/auth",
						toolName: "bash",
						argsJson: "{}",
						riskCategory: "external_write",
						tainted: false,
						status: "pending" as const,
						createdAt: now - 15_000,
					},
				],
				pendingHumanRequests: [],
			},
		};

		const loadAutonomySnapshot = vi.fn(async () => {
			useBotHostStore.setState({ autonomySnapshot: snapshot, autonomySnapshotLoading: false });
			return snapshot;
		});
		const triggerBackgroundTrack = vi.fn(async () => ({ ok: true, runId: "run-triggered" }));

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "docker",
			connected: true,
			connectionState: "connected",
			bots: [BOT_A],
			messages: {
				[BOT_A.id]: [
					{
						id: "msg-visible",
						botId: BOT_A.id,
						runId: "run-with-msg",
						role: "assistant",
						content: "Visible response",
						createdAt: now - 8_000,
					},
				],
			},
			autonomySnapshot: snapshot,
			autonomySnapshotLoading: false,
			loadAutonomySnapshot,
			triggerBackgroundTrack,
		});

		// BotActivityPanel stays cleanly at 5 tabs (no horizontal crowding)
		await mount(<BotActivityPanel botId={BOT_A.id} />);
		expect(document.querySelectorAll("[data-activity-tab]")).toHaveLength(5);
		expect(document.querySelector('[data-activity-tab="autonomy"]')).toBeNull();

		// Mount standalone top-level BotAutonomyMonitor
		await mount(<BotAutonomyMonitor botId={BOT_A.id} />);

		expect(loadAutonomySnapshot).toHaveBeenCalledWith({ silent: false });
		expect(document.querySelector('[data-testid="bot-autonomy-monitor"]')).not.toBeNull();
		// Top alert banner surfaces Watchdog quarantine + circuit-broken track immediately
		const alertBanner = document.querySelector('[data-testid="autonomy-alert-banner"]');
		expect(alertBanner?.textContent).toContain("flaky-ext");
		expect(alertBanner?.textContent).toContain("Crashed 2x on boot");
		expect(document.body.textContent).toContain("Remote · Docker");
		expect(document.body.textContent).toContain("Full autonomy");
		expect(document.body.textContent).toContain("Update MEMORY.md after T2");
		expect(document.body.textContent).toContain("Push hotfix branch");
		expect(document.querySelectorAll("[data-autonomy-track]")).toHaveLength(4);

		// Silent track T1 has NO dead "Jump to chat" arrow, while expanding it reveals its tool steps in-place
		const t1Card = document.querySelector<HTMLElement>('[data-autonomy-track="heartbeat"]');
		expect(t1Card?.querySelector('button[aria-label="Jump to chat"]')).toBeNull();
		const t1ExpandBtn = t1Card?.querySelector<HTMLButtonElement>("button[aria-expanded]");
		expect(t1ExpandBtn).not.toBeNull();
		await act(async () => {
			t1ExpandBtn?.click();
		});
		expect(t1Card?.textContent).toContain("user_activity_digest");

		// Running track T3 disables its Run-now button to prevent duplicate queuing
		const runT3Btn = document.querySelector<HTMLButtonElement>('button[aria-label="Run track now: proactive_exec"]');
		expect(runT3Btn?.disabled).toBe(true);

		// Trigger idle T1 track manually -> calls store & displays inline Queued feedback
		const runT1Btn = document.querySelector<HTMLButtonElement>('button[aria-label="Run track now: heartbeat"]');
		expect(runT1Btn?.disabled).toBe(false);
		await act(async () => {
			runT1Btn?.click();
			await Promise.resolve();
		});
		expect(triggerBackgroundTrack).toHaveBeenCalledWith(BOT_A.id, "heartbeat");
		expect(t1Card?.textContent).toContain("Queued");

		// Expand BotLab redacted logs
		const logsBtn = document.querySelector<HTMLButtonElement>('button[title="Toggle redacted logs"]');
		expect(logsBtn).not.toBeNull();
		await act(async () => {
			logsBtn?.click();
		});
		expect(document.body.textContent).toContain("[ready] polling started");

		// Perception section is collapsed by default; expanding shows Companion node MacBook-Pro
		const perceptionBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).find(b =>
			b.textContent?.includes("Perception & Companion Mesh"),
		);
		expect(perceptionBtn).not.toBeNull();
		await act(async () => {
			perceptionBtn?.click();
		});
		expect(document.body.textContent).toContain("MacBook-Pro");

		// Switch scope to Current bot -> re-queries with botId
		const currentScopeBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Current",
		);
		expect(currentScopeBtn).not.toBeNull();
		await act(async () => {
			currentScopeBtn?.click();
			await Promise.resolve();
		});
		expect(loadAutonomySnapshot).toHaveBeenCalledWith({ botId: BOT_A.id, silent: false });
	});
});

describe("Cycle 1 remote model error & disconnected gate regressions", () => {
	it("BotSettingsPanel uses ModelValueSelect, displays remoteModelsError with Retry, and gates open delete ConfirmDialog when disconnected", async () => {
		const loadRemoteModels = vi.fn(async () => []);
		const deleteBot = vi.fn(async () => {});
		const nonMainBot: BotProfile = { ...BOT_A, id: "bot-worker", name: "Worker", isMain: false };
		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			connected: true,
			connectionState: "connected",
			bots: [nonMainBot],
			remoteModels: [],
			remoteModelsLoaded: true,
			remoteModelsError: "Model catalog HTTP 503",
			loadRemoteModels,
			deleteBot,
		});

		await mount(<BotSettingsPanel activeBot={nonMainBot} activeGroup={null} />);

		// ModelValueSelect trigger opens listbox surfacing the remote catalog error and Retry action.
		const modelTrigger = document.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
		expect(modelTrigger).not.toBeNull();
		await act(async () => {
			modelTrigger?.click();
		});
		const listbox = document.querySelector('[role="listbox"]');
		expect(listbox?.textContent).toContain("Model catalog HTTP 503");
		expect(listbox?.textContent).not.toContain("No models available");
		const refreshModelsBtn = document.querySelector<HTMLButtonElement>("[data-mv-refresh]");
		expect(refreshModelsBtn).not.toBeNull();
		loadRemoteModels.mockClear();
		await act(async () => {
			refreshModelsBtn?.click();
		});
		expect(loadRemoteModels).toHaveBeenCalledWith(nonMainBot.id, { refresh: true });
		await act(async () => {
			modelTrigger?.click();
		});

		const retryBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alert"] button')).find(
			b => b.textContent?.trim() === "Retry",
		);
		expect(retryBtn).toBeDefined();
		loadRemoteModels.mockClear();
		await act(async () => {
			retryBtn?.click();
		});
		expect(loadRemoteModels).toHaveBeenCalledWith(nonMainBot.id);

		// Open Delete Bot ConfirmDialog, then disconnect remote host -> Confirm disables & shows offline message while Cancel works.
		const deleteTrigger = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Delete bot",
		);
		expect(deleteTrigger).toBeDefined();
		await act(async () => {
			deleteTrigger?.click();
		});
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();

		await act(async () => {
			useBotHostStore.setState({ connected: false, connectionState: "disconnected" });
		});
		const dialog = document.querySelector('[role="dialog"]')!;
		expect(dialog.textContent).toContain("Not connected to a bot host.");
		const confirmDelBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Delete bot",
		)!;
		const cancelDelBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Cancel",
		)!;
		expect(confirmDelBtn.disabled).toBe(true);
		expect(cancelDelBtn.disabled).toBe(false);
		await act(async () => {
			cancelDelBtn.click();
		});
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(deleteBot).not.toHaveBeenCalled();
	});

	it("BotComposerQuickControls shows remoteModelsError with Retry instead of modelsEmpty", async () => {
		const loadRemoteModels = vi.fn(async () => []);
		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			remoteModels: [],
			remoteModelsLoaded: true,
			remoteModelsError: "Models endpoint 500",
			loadRemoteModels,
		});

		await mount(<BotComposerQuickControls bot={BOT_A} onError={vi.fn()} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-bot-quick-model]");
		await act(async () => {
			trigger?.click();
		});

		const alertEl = document.querySelector('[role="alert"]');
		expect(alertEl?.textContent).toContain("Models endpoint 500");
		expect(document.body.textContent).not.toContain("No remote models available");

		const retryBtn = Array.from(alertEl?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
			b => b.textContent?.trim() === "Retry",
		);
		expect(retryBtn).toBeDefined();
		loadRemoteModels.mockClear();
		await act(async () => {
			retryBtn?.click();
		});
		expect(loadRemoteModels).toHaveBeenCalledWith(BOT_A.id);
	});

	it("BotMemoryPanel disables Confirm and surfaces offline message when remote disconnects while delete ConfirmDialog is open", async () => {
		vi.useFakeTimers();
		try {
			const mem: BotMemoryItem = {
				id: "mem-offline",
				scope: "bot",
				scopeId: BOT_A.id,
				content: "Keep prod stable",
				kind: "fact",
				pinned: false,
				author: "user",
				createdAt: 1000,
				updatedAt: 1000,
			};
			const deleteMemory = vi.fn(async () => true);
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				listMemories: vi.fn(async () => [mem]),
				deleteMemory,
			});

			await mount(<BotMemoryPanel botId={BOT_A.id} />);
			await act(async () => {
				vi.advanceTimersByTime(150);
				await Promise.resolve();
			});

			const delBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Delete"]');
			await act(async () => {
				delBtn?.click();
			});
			expect(document.querySelector('[role="dialog"]')).not.toBeNull();

			await act(async () => {
				useBotHostStore.setState({ connected: false, connectionState: "disconnected" });
			});
			const dialog = document.querySelector('[role="dialog"]')!;
			expect(dialog.textContent).toContain("Not connected to a bot host.");
			const confirmBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
				b => b.textContent?.trim() === "Delete",
			)!;
			expect(confirmBtn.disabled).toBe(true);
			expect(deleteMemory).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("RoutinesPanel gates routine mutation controls and open delete ConfirmDialog when remote is disconnected", async () => {
		const routine: BotRoutine = {
			id: "rt-offline",
			botId: BOT_A.id,
			name: "Daily Digest",
			prompt: "Summarize PRs",
			schedule: { kind: "interval", everyMs: 3_600_000, anchor: 1000 },
			enabled: true,
			nextRunAt: Date.now() + 60_000,
			createdAt: 1000,
			updatedAt: 1000,
		};
		const deleteRoutine = vi.fn(async () => {});
		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			routines: [routine],
			runs: [],
			listWebhooks: vi.fn(async () => []),
			deleteRoutine,
		});

		await mount(<RoutinesPanel bot={BOT_A} />);

		// Open delete dialog while connected, then disconnect.
		const delBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Delete"]');
		await act(async () => {
			delBtn?.click();
		});
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();

		await act(async () => {
			useBotHostStore.setState({ connected: false, connectionState: "disconnected" });
		});

		const dialog = document.querySelector('[role="dialog"]')!;
		expect(dialog.textContent).toContain("Not connected to a bot host.");
		const confirmDelBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Delete",
		)!;
		expect(confirmDelBtn.disabled).toBe(true);

		const cancelBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Cancel",
		)!;
		await act(async () => {
			cancelBtn.click();
		});

		// All routine mutation buttons must be disabled while remote is disconnected.
		expect(document.querySelector<HTMLButtonElement>('button[title="Create routine with form"]')?.disabled).toBe(
			true,
		);
		expect(document.querySelector<HTMLButtonElement>('button[aria-label="Run now"]')?.disabled).toBe(true);
		expect(document.querySelector<HTMLButtonElement>('button[aria-label="Edit routine"]')?.disabled).toBe(true);
		expect(document.querySelector<HTMLButtonElement>('button[aria-label="Pause routine"]')?.disabled).toBe(true);
		expect(document.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')?.disabled).toBe(true);
		expect(deleteRoutine).not.toHaveBeenCalled();
	});

	it("mounts zero DOM when HostSettingsModal is closed and pauses minute ticks in DelegationCard / RoutineProposalCard when workspace is inactive", async () => {
		const loadSavedRemoteHosts = vi.fn(async () => []);
		useBotHostStore.setState({ loadSavedRemoteHosts });

		await mount(<HostSettingsModal open={false} onClose={vi.fn()} />);
		expect(container?.innerHTML).toBe("");
		expect(loadSavedRemoteHosts).not.toHaveBeenCalled();

		const setIntervalSpy = vi.spyOn(window, "setInterval");
		const clearIntervalSpy = vi.spyOn(window, "clearInterval");

		const delegation = {
			id: "del-1",
			workRef: "w-1",
			fromBotId: BOT_A.id,
			toBotId: BOT_B.id,
			goal: "Audit metrics",
			state: "running" as const,
			result: null,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		const proposal: BotRoutineProposal = {
			id: "prop-tick-1",
			botId: BOT_A.id,
			runId: "run-1",
			action: "create",
			routineId: null,
			name: "Hourly Check",
			prompt: "Check health",
			schedule: { kind: "interval", everyMs: 3_600_000, anchor: 1000 },
			enabled: true,
			expectedUpdatedAt: null,
			state: "pending",
			createdAt: Date.now(),
			resolvedAt: null,
			resultRoutineId: null,
			error: null,
		};

		// Mount active: shared 60s clock starts once
		await rerender(
			<BotWorkspaceActiveContext.Provider value={true}>
				<DelegationCard delegation={delegation} fromBot={BOT_A} toBot={BOT_B} />
				<RoutineProposalCard proposal={proposal} />
			</BotWorkspaceActiveContext.Provider>,
		);
		expect(setIntervalSpy.mock.calls.some(([, ms]) => ms === 60_000)).toBe(true);

		// Transition to inactive: shared 60s clock unsubscribes all listeners and clears its interval
		clearIntervalSpy.mockClear();
		await rerender(
			<BotWorkspaceActiveContext.Provider value={false}>
				<DelegationCard delegation={delegation} fromBot={BOT_A} toBot={BOT_B} />
				<RoutineProposalCard proposal={proposal} />
			</BotWorkspaceActiveContext.Provider>,
		);
		expect(clearIntervalSpy).toHaveBeenCalled();
	});
});
