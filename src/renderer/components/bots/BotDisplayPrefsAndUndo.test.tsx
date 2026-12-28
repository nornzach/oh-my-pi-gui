import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotApproval,
	BotDelegation,
	BotMessage,
	BotProfile,
	BotRoutineProposal,
	BotRun,
	BotToolStep,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { DEFAULT_BOT_CHAT_DISPLAY_PREFS, useBotHostStore } from "../../stores/bot-host";
import { BotChatPanel } from "./BotChatPanel";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotSettingsPanel } from "./BotSettingsPanel";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

const initialBotState = useBotHostStore.getState();
const roots: Root[] = [];
const containers: HTMLElement[] = [];

const chief: BotProfile = {
	id: "bot-chief",
	name: "Chief",
	avatar: "CH",
	instructions: "",
	model: "fixture/model",
	engine: "omp",
	status: "ready",
	approvalMode: "inherit",
	createdAt: 1,
	updatedAt: 1,
};

const ticker: BotProfile = {
	id: "bot-ticker",
	name: "Ticker",
	avatar: "TK",
	instructions: "",
	model: "fixture/model",
	engine: "omp",
	status: "ready",
	approvalMode: "inherit",
	createdAt: 1,
	updatedAt: 1,
};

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

afterEach(() => {
	while (roots.length > 0) {
		const root = roots.pop();
		act(() => root?.unmount());
	}
	while (containers.length > 0) {
		containers.pop()?.remove();
	}
	useBotHostStore.setState({
		...initialBotState,
		displayPrefs: { ...DEFAULT_BOT_CHAT_DISPLAY_PREFS },
	});
});

describe("BotChatPanel display preferences, auto-applied routine undo, and high-risk badge", () => {
	it("hides completed ToolRunGroup bars by default and shows them when showToolSteps is enabled", () => {
		const msg: BotMessage = {
			id: "m-1",
			botId: chief.id,
			runId: "run-1",
			role: "assistant",
			content: "All set.",
			createdAt: 100,
		};
		const steps: BotToolStep[] = [
			{
				id: "s-1",
				botId: chief.id,
				runId: "run-1",
				toolName: "bot_routine",
				args: { action: "create" },
				state: "failed",
				outputPreview: "boom",
				startedAt: 90,
				endedAt: 95,
			},
		];
		useBotHostStore.setState({
			...initialBotState,
			bots: [chief, ticker],
			messages: { [chief.id]: [msg] },
			toolSteps: { "run-1": steps },
			displayPrefs: { showToolSteps: false, delegationDisplay: "compact" },
		});

		const el = mount(<BotChatPanel bot={chief} />);
		expect(el.textContent).toContain("All set.");
		expect(el.textContent).not.toContain("1 steps");
		expect(el.textContent).not.toContain("tool call(s) failed");

		act(() => {
			useBotHostStore.getState().setDisplayPrefs({ showToolSteps: true });
		});
		expect(el.textContent).toContain("1 steps");
		expect(el.textContent).toContain("1 tool call(s) failed");
	});

	it("shows friendly colloquial live progress when showToolSteps is off", () => {
		const activeRun: BotRun = {
			id: "run-live",
			botId: chief.id,
			routineId: null,
			trigger: "message",
			state: "running",
			createdAt: Date.now(),
			startedAt: Date.now(),
			endedAt: null,
			error: null,
		};
		const runningStep: BotToolStep = {
			id: "step-live",
			botId: chief.id,
			runId: "run-live",
			toolName: "delegate_work",
			args: { to: "Ticker", goal: "bot_routine action=create" },
			state: "running",
			startedAt: Date.now(),
			endedAt: null,
		};
		useBotHostStore.setState({
			...initialBotState,
			bots: [chief, ticker],
			runs: [activeRun],
			toolSteps: { "run-live": [runningStep] },
			workingPhrases: { [chief.id]: "delegate_work: Ticker" },
			displayPrefs: { showToolSteps: false, delegationDisplay: "compact" },
		});

		const el = mount(<BotChatPanel bot={chief} />);
		const pill = el.querySelector("[data-bot-thinking]");
		expect(pill).toBeTruthy();
		expect(pill?.textContent).toContain("Ticker");
		expect(pill?.textContent).not.toContain("delegate_work");
	});

	it("renders auto-applied routine receipt with working Undo button and high-risk approval badge", () => {
		const undoSpy = vi.fn(async () => null);
		const now = Date.now();
		const autoProposal: BotRoutineProposal = {
			id: "prop-auto",
			botId: chief.id,
			runId: "run-1",
			action: "create",
			routineId: null,
			name: "System Time",
			prompt: "Report system time",
			schedule: { kind: "interval", everyMs: 300_000, anchor: now },
			enabled: true,
			expectedUpdatedAt: null,
			state: "applied",
			autoApplied: true,
			createdAt: now,
			resolvedAt: now,
			resultRoutineId: "rt-1",
			error: null,
		};
		const highRiskApproval: BotApproval = {
			id: "appr-1",
			botId: chief.id,
			runId: "run-2",
			title: "bash",
			body: "rm -rf /etc/important",
			options: ["Approve Once", "Deny"],
			state: "pending",
			riskReason: "destructive_delete",
			createdAt: now,
			resolvedAt: null,
		};
		const delegation: BotDelegation = {
			id: "del-1",
			workRef: "W1",
			fromBotId: chief.id,
			toBotId: ticker.id,
			goal: "bot_routine action=create name: System Time",
			summary: "Set up system time routine",
			state: "done",
			result: "Done",
			createdAt: now,
			updatedAt: now,
		};
		useBotHostStore.setState({
			...initialBotState,
			bots: [chief, ticker],
			routineProposals: [autoProposal],
			approvals: [highRiskApproval],
			delegations: [delegation],
			undoRoutineProposal: undoSpy,
			displayPrefs: { showToolSteps: false, delegationDisplay: "compact" },
		});

		const el = mount(<BotChatPanel bot={chief} />);
		const receipt = el.querySelector('[data-auto-applied="true"]');
		expect(receipt).toBeTruthy();
		expect(receipt?.textContent).toContain("System Time");
		const undoBtn = Array.from(receipt?.querySelectorAll("button") ?? []).find(b =>
			b.textContent?.toLowerCase().includes("undo"),
		);
		expect(undoBtn).toBeTruthy();
		act(() => {
			undoBtn?.click();
		});
		expect(undoSpy).toHaveBeenCalledWith("prop-auto");

		// High-risk badge rendered on approval card
		expect(el.textContent).toContain("Destructive delete");

		// Delegation rendered in compact mode with explicit summary
		const delEl = el.querySelector('[data-delegation-mode="compact"]');
		expect(delEl?.textContent).toContain("Set up system time routine");
		expect(delEl?.textContent).not.toContain("#W1");
	});

	it("interleaves delegations chronologically with messages and deduplicates ToolRunGroup per runId", () => {
		const m1: BotMessage = {
			id: "m-user-1",
			botId: chief.id,
			runId: "run-1",
			role: "user",
			content: "Create a timer bot",
			createdAt: 100,
		};
		const del1: BotDelegation = {
			id: "del-1",
			workRef: "W1",
			fromBotId: chief.id,
			toBotId: ticker.id,
			goal: "bot_routine action=create name: Clock",
			summary: "Set up Clock routine",
			state: "done",
			result: "Done",
			createdAt: 150,
			updatedAt: 160,
		};
		const m2a: BotMessage = {
			id: "m-asst-1a",
			botId: chief.id,
			runId: "run-1",
			role: "assistant",
			content: "Working on it",
			createdAt: 180,
		};
		const m2b: BotMessage = {
			id: "m-asst-1b",
			botId: chief.id,
			runId: "run-1",
			role: "assistant",
			content: "Created Ticker.",
			createdAt: 200,
		};
		const m3: BotMessage = {
			id: "m-user-2",
			botId: chief.id,
			runId: "run-2",
			role: "user",
			content: "Stop that timer bot now",
			createdAt: 300,
		};
		const steps: BotToolStep[] = [
			{
				id: "s-1",
				botId: chief.id,
				runId: "run-1",
				toolName: "create_bot",
				args: { name: "Ticker" },
				state: "succeeded",
				startedAt: 110,
				endedAt: 120,
			},
		];
		useBotHostStore.setState({
			...initialBotState,
			bots: [chief, ticker],
			messages: { [chief.id]: [m1, m2a, m2b, m3] },
			delegations: [del1],
			toolSteps: { "run-1": steps },
			displayPrefs: { showToolSteps: true, delegationDisplay: "compact" },
		});

		const el = mount(<BotChatPanel bot={chief} />);
		const fullText = el.textContent ?? "";
		const w1Index = fullText.indexOf("Set up Clock routine");
		const m3Index = fullText.indexOf("Stop that timer bot now");
		expect(w1Index).toBeGreaterThan(-1);
		expect(m3Index).toBeGreaterThan(w1Index);

		// ToolRunGroup must appear only ONCE for run-1 even though run-1 has two assistant messages
		const stepMatches = fullText.match(/1 steps/g) ?? [];
		expect(stepMatches).toHaveLength(1);
	});

	it("preserves backend run-grouped message order while interleaving delegations", () => {
		// Queued turn 2 user message has createdAt=110 (before turn 1 assistant at 180),
		// but backend orders messages by run: [m1(100), a1(180), m2(110), a2(220)].
		const m1: BotMessage = {
			id: "u1",
			botId: chief.id,
			runId: "r1",
			role: "user",
			content: "First ask",
			createdAt: 100,
		};
		const a1: BotMessage = {
			id: "a1",
			botId: chief.id,
			runId: "r1",
			role: "assistant",
			content: "First answer",
			createdAt: 180,
		};
		const m2: BotMessage = {
			id: "u2",
			botId: chief.id,
			runId: "r2",
			role: "user",
			content: "Second ask",
			createdAt: 110,
		};
		const a2: BotMessage = {
			id: "a2",
			botId: chief.id,
			runId: "r2",
			role: "assistant",
			content: "Second answer",
			createdAt: 220,
		};
		useBotHostStore.setState({
			...initialBotState,
			bots: [chief],
			messages: { [chief.id]: [m1, a1, m2, a2] },
			delegations: [],
		});

		const el = mount(<BotChatPanel bot={chief} />);
		const fullText = el.textContent ?? "";
		expect(fullText.indexOf("First ask")).toBeLessThan(fullText.indexOf("First answer"));
		expect(fullText.indexOf("First answer")).toBeLessThan(fullText.indexOf("Second ask"));
		expect(fullText.indexOf("Second ask")).toBeLessThan(fullText.indexOf("Second answer"));
	});

	it("toggles global preferences in BotSettingsPanel and disables global approval when disconnected in remote mode", () => {
		const updateWorkspaceSpy = vi.fn(async patch => ({
			defaultApprovalMode: patch.defaultApprovalMode ?? "smart-auto",
		}));
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connectionState: "disconnected",
			bots: [chief],
			workspaceSettings: { defaultApprovalMode: "smart-auto" },
			displayPrefs: { showToolSteps: false, delegationDisplay: "compact" },
			updateWorkspaceSettings: updateWorkspaceSpy,
		});

		const el = mount(<BotSettingsPanel activeBot={chief} activeGroup={null} />);
		const select = el.querySelector("[data-bot-global-approval]") as HTMLSelectElement;
		expect(select?.disabled).toBe(true);
		const toggle = el.querySelector("[data-bot-toggle-tool-steps]") as HTMLButtonElement;
		expect(toggle).toBeTruthy();
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		act(() => {
			toggle.click();
		});
		expect(useBotHostStore.getState().displayPrefs.showToolSteps).toBe(true);
	});

	it("renders image, video, and file attachments in user messages and incoming handoff task cards", () => {
		const userWithAttachments: BotMessage = {
			id: "m-att",
			botId: ticker.id,
			runId: "r-att",
			role: "user",
			content: "Inspect these files",
			attachments: [
				{
					id: "a-img",
					kind: "image",
					name: "screen.png",
					mimeType: "image/png",
					size: 2048,
					previewUrl: "data:image/png;base64,iVBORw0KGgo=",
				},
				{
					id: "a-vid",
					kind: "video",
					name: "demo.mp4",
					mimeType: "video/mp4",
					size: 1024 * 1024 * 3,
				},
				{
					id: "a-pdf",
					kind: "file",
					name: "brief.pdf",
					mimeType: "application/pdf",
					size: 51200,
				},
			],
			createdAt: 100,
		};
		const handoffTask: BotMessage = {
			id: "m-handoff",
			botId: ticker.id,
			runId: null,
			role: "system",
			source: "handoff",
			senderBotId: chief.id,
			workRef: "W7",
			content: "Check Slack #releases for regressions",
			createdAt: 150,
		};
		useBotHostStore.setState({
			...initialBotState,
			bots: [{ ...chief, isMain: true }, ticker],
			messages: { [ticker.id]: [userWithAttachments, handoffTask] },
		});

		const el = mount(<BotChatPanel bot={ticker} />);
		expect(el.querySelector("[data-bot-message-attachments]")).toBeTruthy();
		expect(el.textContent).toContain("demo.mp4");
		expect(el.textContent).toContain("brief.pdf");
		expect(el.textContent).toContain("Assigned by Chief");
		expect(el.textContent).toContain("#W7");
		expect(el.textContent).toContain("Check Slack #releases for regressions");
		// Attach button present in composer
		expect(el.querySelector('button[aria-label="Attach image, video, or file"]')).toBeTruthy();
	});

	it("separates Chief orchestrator from subordinate sub-bots in BotRosterSidebar and strips Markdown from previews", () => {
		const mainChief: BotProfile = { ...chief, isMain: true };
		useBotHostStore.setState({
			...initialBotState,
			bots: [mainChief, ticker],
			messages: {
				[mainChief.id]: [
					{
						id: "m-md",
						botId: mainChief.id,
						runId: "r-1",
						role: "assistant",
						content: "Created **Ticker** (`sub-bot`) cleanly.",
						createdAt: Date.now(),
					},
				],
			},
		});

		const el = mount(
			<BotRosterSidebar onOpenCreateBot={() => {}} onOpenCreateGroup={() => {}} onOpenSettings={() => {}} />,
		);
		expect(el.textContent).toContain("Orchestrator");
		expect(el.textContent).toContain("Specialist Sub-Bots");
		expect(el.textContent).toContain("Created Ticker (sub-bot) cleanly.");
		expect(el.textContent).not.toContain("**Ticker**");
	});

	it("renders a subtle collapsed Shadow Advisor pill even when showToolSteps is false, while keeping regular tools hidden", () => {
		const msg: BotMessage = {
			id: "m-adv",
			botId: chief.id,
			runId: "run-adv",
			role: "assistant",
			content: "Refined architecture recommendation with concurrency safeguards.",
			createdAt: 200,
		};
		const steps: BotToolStep[] = [
			{
				id: "s-read",
				botId: chief.id,
				runId: "run-adv",
				toolName: "read",
				args: { path: "store.ts" },
				state: "succeeded",
				outputPreview: "ok",
				startedAt: 150,
				endedAt: 160,
			},
			{
				id: "s-adv",
				botId: chief.id,
				runId: "run-adv",
				toolName: "shadow_advisor",
				args: {
					action: "critique_refine",
					scopeAssessment: "unverified_assumptions",
					summary: "Checked concurrency lock assumptions",
					round: 1,
				},
				state: "succeeded",
				outputPreview: "Verify the write lock path in store.ts before recommending batching.",
				startedAt: 170,
				endedAt: 175,
			},
		];
		useBotHostStore.setState({
			...initialBotState,
			bots: [chief, ticker],
			messages: { [chief.id]: [msg] },
			toolSteps: { "run-adv": steps },
			displayPrefs: { showToolSteps: false, delegationDisplay: "compact" },
		});

		const el = mount(<BotChatPanel bot={chief} />);
		expect(el.textContent).toContain("Refined architecture recommendation with concurrency safeguards.");
		expect(el.textContent).toContain("Advisor intervened · Checked concurrency lock assumptions");
		// Option A collapsed pill must NOT expose tool plumbing ("1 steps") or regular tools.
		expect(el.textContent).not.toContain("1 steps");
		expect(el.textContent).not.toContain("Completed 2 tool calls");

		// Expanding the subtle advisor pill reveals its localized action label, scope badge, and prose guidance.
		const toggleBtn = el.querySelector('button[aria-expanded="false"]') as HTMLButtonElement | null;
		expect(toggleBtn).toBeTruthy();
		act(() => {
			toggleBtn?.click();
		});
		expect(el.textContent).toContain("Advisor · Refined & verified");
		expect(el.textContent).toContain("Unverified assumptions");
		expect(el.textContent).toContain("Verify the write lock path in store.ts");
		expect(el.textContent).not.toContain('store.ts"');

		// When showToolSteps is enabled, mixed runs count only real tools (1) while keeping an Advisor tag.
		act(() => {
			useBotHostStore.getState().setDisplayPrefs({ showToolSteps: true });
		});
		expect(el.textContent).toContain("Completed 1 tool calls");
		expect(el.textContent).toContain("Advisor");
	});
});
