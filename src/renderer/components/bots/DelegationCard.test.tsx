import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotDelegation, BotProfile, BotViewCard } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { inferBotAvatarState } from "./avatar/BotAvatar";
import { BotTeamTopologyGraph, DelegationChainCard } from "./BotDelegationTopology";
import { BotViewCardRenderer } from "./BotViewCardRenderer";
import { DelegationCard } from "./DelegationCard";
import { ToolRunGroup } from "./ToolRunGroup";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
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

const chief: BotProfile = {
	id: "bot-chief",
	name: "Chief",
	avatar: "CH",
	instructions: "",
	model: "claude",
	engine: "omp",
	status: "ready",
	createdAt: 1,
	updatedAt: 1,
};

const reviewer: BotProfile = {
	id: "bot-rev",
	name: "Reviewer",
	avatar: "RV",
	instructions: "",
	model: "claude",
	engine: "omp",
	status: "ready",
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

afterEach(() => {
	while (roots.length > 0) {
		const root = roots.pop();
		act(() => root?.unmount());
	}
	while (containers.length > 0) {
		containers.pop()?.remove();
	}
});

describe("DelegationCard & BotViewCardRenderer", () => {
	it("renders compact human-friendly delegation capsule by default and hides raw jargon", () => {
		const onSelect = vi.fn();
		const delegation: BotDelegation = {
			id: "del-compact",
			workRef: "W1",
			fromBotId: chief.id,
			toBotId: reviewer.id,
			goal: "用 bot_routine 工具为自己创建一个 recurring routine，参数如下 (action=create): - name: 系统时间汇报 - schedule_type: interval",
			state: "done",
			result: "确认卡片已弹出 - routineId: r-1 - nextRunAt: 12345",
			createdAt: 1,
			updatedAt: 2,
		};
		const el = mount(
			<DelegationCard delegation={delegation} fromBot={chief} toBot={reviewer} onSelectBot={onSelect} />,
		);
		expect(el.querySelector('[data-delegation-mode="compact"]')).toBeTruthy();
		expect(el.textContent).toContain("Reviewer");
		expect(el.textContent).toContain("系统时间汇报");
		expect(el.textContent).not.toContain("#W1");
		expect(el.textContent).not.toContain("bot_routine");
		expect(el.textContent).not.toContain("schedule_type");
		expect(el.textContent).not.toContain("nextRunAt");
		const viewBtn = el.querySelector("button");
		expect(viewBtn).toBeTruthy();
		act(() => {
			viewBtn?.click();
		});
		expect(onSelect).toHaveBeenCalledWith("bot-rev");
	});

	it("hides delegation card completely when mode is hidden", () => {
		const delegation: BotDelegation = {
			id: "del-hidden",
			workRef: "W2",
			fromBotId: chief.id,
			toBotId: reviewer.id,
			goal: "Audit PR #42",
			state: "done",
			result: "LGTM",
			createdAt: 1,
			updatedAt: 2,
		};
		const el = mount(<DelegationCard delegation={delegation} fromBot={chief} toBot={reviewer} mode="hidden" />);
		expect(el.textContent).toBe("");
	});

	it("renders detailed #W1 delegation card when mode is detailed and navigates to target bot", () => {
		const onSelect = vi.fn();
		const delegation: BotDelegation = {
			id: "del-1",
			workRef: "W1",
			fromBotId: chief.id,
			toBotId: reviewer.id,
			goal: "Audit PR #42",
			state: "done",
			result: "LGTM with 0 blockers",
			createdAt: 1,
			updatedAt: 2,
		};
		const el = mount(
			<DelegationCard
				delegation={delegation}
				fromBot={chief}
				toBot={reviewer}
				mode="detailed"
				onSelectBot={onSelect}
			/>,
		);
		expect(el.textContent).toContain("#W1");
		expect(el.textContent).toContain("Audit PR #42");
		expect(el.textContent).toContain("LGTM with 0 blockers");
		const targetBtn = Array.from(el.querySelectorAll("button")).find(b => b.textContent?.includes("Reviewer"));
		expect(targetBtn).toBeTruthy();
		act(() => {
			targetBtn?.click();
		});
		expect(onSelect).toHaveBeenCalledWith("bot-rev");
	});

	it("settles options view card after one selection and prevents double submit", () => {
		const onAction = vi.fn();
		const card: BotViewCard = {
			id: "card-1",
			title: "Choose region",
			kind: "options",
			data: { options: ["us-east", "eu-west"] },
			state: "pending",
		};
		const el = mount(<BotViewCardRenderer card={card} onAction={onAction} />);
		const buttons = Array.from(el.querySelectorAll("button"));
		const usBtn = buttons.find(b => b.textContent?.includes("us-east")) as HTMLButtonElement;
		const euBtn = buttons.find(b => b.textContent?.includes("eu-west")) as HTMLButtonElement;
		expect(usBtn).toBeTruthy();
		act(() => {
			usBtn.click();
		});
		expect(onAction).toHaveBeenCalledTimes(1);
		expect(onAction).toHaveBeenCalledWith("us-east");
		expect(usBtn.disabled).toBe(true);
		act(() => {
			euBtn.click();
		});
		expect(onAction).toHaveBeenCalledTimes(1);
	});

	it("maps tool activity semantics to BotAvatar states and renders live ToolRunGroup telemetry", () => {
		expect(inferBotAvatarState({ isWorking: true, activeToolName: "computer_click" })).toBe("working");
		expect(inferBotAvatarState({ isWorking: true, activeToolName: "grep" })).toBe("thinking");
		expect(inferBotAvatarState({ isWorking: true, hasPendingApproval: true })).toBe("waiting");
		expect(inferBotAvatarState({ isWorking: false, justFinished: true })).toBe("done");
		expect(inferBotAvatarState({ isWorking: false, hasError: true })).toBe("error");
		expect(inferBotAvatarState({ isWorking: false })).toBe("idle");

		const el = mount(
			<ToolRunGroup
				defaultExpanded
				steps={[
					{
						id: "step-1",
						botId: chief.id,
						runId: "run-1",
						toolName: "computer_screenshot",
						args: {},
						state: "succeeded",
						outputPreview: "Screenshot captured",
						startedAt: 1000,
						endedAt: 1450,
					},
				]}
			/>,
		);
		expect(el.textContent).toContain("computer_screenshot");
		expect(el.textContent).toContain("450ms");
	});

	it("renders inline ask_back reply bar, grouped animated DelegationChainCard, and BotTeamTopologyGraph", async () => {
		const onAnswer = vi.fn();
		const waitingDel: BotDelegation = {
			id: "del-wait",
			workRef: "W7",
			fromBotId: chief.id,
			toBotId: reviewer.id,
			goal: "Verify prod rollout",
			state: "waiting",
			result: "Should I proceed with canary 25%?",
			createdAt: 1000,
			updatedAt: 1005,
		};
		const childDel: BotDelegation = {
			id: "del-child",
			workRef: "W8",
			fromBotId: reviewer.id,
			toBotId: chief.id,
			parentWorkRef: "W7",
			goal: "Double-check metrics",
			state: "running",
			result: null,
			createdAt: 1010,
			updatedAt: 1015,
		};

		const el = mount(
			<DelegationCard delegation={waitingDel} fromBot={chief} toBot={reviewer} onAnswerDelegation={onAnswer} />,
		);
		const askForm = el.querySelector('[data-bot-ask-back="W7"]') as HTMLFormElement;
		expect(askForm).toBeTruthy();
		expect(askForm.textContent).toContain("Should I proceed with canary 25%?");
		const input = askForm.querySelector("input") as HTMLInputElement;
		const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
		setter?.call(input, "Yes, roll out 25%");
		const inputRecord = input as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(inputRecord).find(key => key.startsWith("__reactProps$"));
		const reactProps = propsKey
			? (inputRecord[propsKey] as { onChange?: (event: object) => void } | undefined)
			: undefined;
		await act(async () => {
			reactProps?.onChange?.({ target: input, currentTarget: input });
		});
		await act(async () => {
			askForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(onAnswer).toHaveBeenCalledWith("W7", "Yes, roll out 25%");

		const botsById = new Map([
			[chief.id, chief],
			[reviewer.id, reviewer],
		]);
		const chainEl = mount(
			<DelegationChainCard
				delegations={[waitingDel, childDel]}
				botsById={botsById}
				mode="compact"
				approvals={[]}
				onAnswerDelegation={onAnswer}
			/>,
		);
		expect(chainEl.querySelector('[data-bot-delegation-chain][data-live="true"]')).toBeTruthy();
		expect(chainEl.querySelector('[data-bot-delegation="W7"]')).toBeTruthy();
		expect(chainEl.querySelector('[data-bot-delegation="W8"]')).toBeTruthy();

		const topoEl = mount(<BotTeamTopologyGraph delegations={[waitingDel, childDel]} bots={[chief, reviewer]} />);
		expect(topoEl.querySelector("[data-bot-topology-graph] svg")).toBeTruthy();
		expect(topoEl.textContent).toContain("#W7");
	});

	it("survives cyclic/duplicate parentWorkRef, allows collapsing detailed chains, preserves failed ask_back drafts, and highlights topology nodes on single click", async () => {
		const cjkChief: BotProfile = { ...chief, id: "b-chief", name: "首席总控" };
		const cjkReviewer: BotProfile = { ...reviewer, id: "b-rev", name: "代码审查专家" };
		const cyc1: BotDelegation = {
			id: "d-c1",
			workRef: "W10",
			fromBotId: cjkChief.id,
			toBotId: cjkReviewer.id,
			parentWorkRef: "W11",
			goal: "Step A",
			state: "done",
			result: "ok",
			createdAt: 1000,
			updatedAt: 1001,
		};
		const cyc2: BotDelegation = {
			id: "d-c2",
			workRef: "W11",
			fromBotId: cjkReviewer.id,
			toBotId: cjkChief.id,
			parentWorkRef: "W10",
			goal: "Step B",
			state: "waiting",
			result: "Need confirm",
			createdAt: 1002,
			updatedAt: 1003,
		};
		const dupRef: BotDelegation = { ...cyc1, id: "d-c3" };
		const botsById = new Map([
			[cjkChief.id, cjkChief],
			[cjkReviewer.id, cjkReviewer],
		]);
		const failingAnswer = vi.fn(async () => ({ ok: false, error: "Delegation already ended" }));

		const chainEl = mount(
			<DelegationChainCard
				delegations={[cyc1, cyc2, dupRef]}
				botsById={botsById}
				mode="detailed"
				approvals={[]}
				onAnswerDelegation={failingAnswer}
			/>,
		);
		// Cycle & duplicate workRef must neither drop items nor stack-overflow.
		expect(chainEl.querySelectorAll("[data-bot-delegation]")).toHaveLength(3);

		// Failed ask_back preserves user draft and shows inline error message.
		const askForm = chainEl.querySelector('[data-bot-ask-back="W11"]') as HTMLFormElement;
		const input = askForm.querySelector("input") as HTMLInputElement;
		const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
		setter?.call(input, "Keep my text");
		const rec = input as unknown as Record<string, unknown>;
		const pKey = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
		const rProps = pKey ? (rec[pKey] as { onChange?: (e: object) => void } | undefined) : undefined;
		await act(async () => {
			rProps?.onChange?.({ target: input, currentTarget: input });
		});
		await act(async () => {
			askForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(failingAnswer).toHaveBeenCalledWith("W11", "Keep my text");
		expect(input.value).toBe("Keep my text");
		expect(chainEl.querySelector("[data-bot-ask-error]")?.textContent).toContain("Delegation already ended");

		// Detailed chain header button can genuinely collapse the body.
		const toggleBtn = chainEl.querySelector("[data-bot-delegation-chain] > button") as HTMLButtonElement;
		expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
		await act(async () => {
			toggleBtn.click();
		});
		expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
		expect(chainEl.querySelectorAll("[data-bot-delegation]")).toHaveLength(0);

		// Topology renders scoped markers + clipPath, and single-click highlights without closing via onSelectBot.
		const onSelectBot = vi.fn();
		const topoEl = mount(
			<BotTeamTopologyGraph delegations={[cyc1, cyc2]} bots={[cjkChief, cjkReviewer]} onSelectBot={onSelectBot} />,
		);
		expect(topoEl.querySelectorAll("defs marker").length).toBeGreaterThanOrEqual(6);
		expect(topoEl.querySelector("defs clipPath")).toBeTruthy();
		const nodeGroup = topoEl.querySelector('g[role="button"]') as SVGGElement;
		expect(nodeGroup).toBeTruthy();
		await act(async () => {
			nodeGroup.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(onSelectBot).not.toHaveBeenCalled();
		const openBtn = topoEl.querySelector("[data-bot-topology-graph] button") as HTMLButtonElement;
		expect(openBtn).toBeTruthy();
		await act(async () => {
			openBtn.click();
		});
		expect(onSelectBot).toHaveBeenCalledTimes(1);
	});

	it("adds keyboard focus ring on SVG topology nodes, offsets bidirectional same-column edge labels, and keeps live avatar halo inline-flex", () => {
		const workerA: BotProfile = { ...reviewer, id: "bot-a", name: "Alpha" };
		const workerB: BotProfile = { ...reviewer, id: "bot-b", name: "Beta" };
		const d1: BotDelegation = {
			id: "d-1",
			workRef: "W21",
			fromBotId: chief.id,
			toBotId: workerA.id,
			goal: "Task A",
			state: "running",
			result: null,
			createdAt: 1000,
			updatedAt: 1001,
		};
		const d2: BotDelegation = {
			id: "d-2",
			workRef: "W22",
			fromBotId: chief.id,
			toBotId: workerB.id,
			goal: "Task B",
			state: "done",
			result: "ok",
			createdAt: 1002,
			updatedAt: 1003,
		};
		// Alpha and Beta are both in column 1 (sameCol) with bidirectional edges.
		const d3: BotDelegation = {
			id: "d-3",
			workRef: "W23",
			fromBotId: workerA.id,
			toBotId: workerB.id,
			parentWorkRef: "W21",
			goal: "A to B",
			state: "done",
			result: "ok",
			createdAt: 1004,
			updatedAt: 1005,
		};
		const d4: BotDelegation = {
			id: "d-4",
			workRef: "W24",
			fromBotId: workerB.id,
			toBotId: workerA.id,
			parentWorkRef: "W22",
			goal: "B to A",
			state: "done",
			result: "ok",
			createdAt: 1006,
			updatedAt: 1007,
		};

		const topoEl = mount(<BotTeamTopologyGraph delegations={[d1, d2, d3, d4]} bots={[chief, workerA, workerB]} />);
		const nodeGroup = topoEl.querySelector('g[role="button"]') as SVGGElement | null;
		expect(nodeGroup?.getAttribute("class")).toContain("group");
		expect(nodeGroup?.querySelector('rect[class*="group-focus-visible:opacity-100"]')).toBeTruthy();

		const texts = Array.from(topoEl.querySelectorAll("svg text"));
		const w23 = texts.find(t => t.textContent?.trim() === "#W23");
		const w24 = texts.find(t => t.textContent?.trim() === "#W24");
		expect(w23).toBeTruthy();
		expect(w24).toBeTruthy();
		expect(w23?.getAttribute("y")).not.toBe(w24?.getAttribute("y"));

		const botsById = new Map([
			[chief.id, chief],
			[workerA.id, workerA],
		]);
		const chainEl = mount(
			<DelegationChainCard delegations={[d1]} botsById={botsById} mode="compact" approvals={[]} />,
		);
		const halo = chainEl.querySelector(".omp-bot-node-live");
		expect(halo?.getAttribute("class")).toContain("inline-flex");
		expect(halo?.getAttribute("class")).not.toContain(" block");
	});
});
