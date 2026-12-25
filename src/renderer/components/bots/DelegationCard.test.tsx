import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotApproval, BotDelegation, BotProfile, BotViewCard } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { inferBotAvatarState } from "./avatar/BotAvatar";
import { BotTeamTopologyGraph, DelegationChainCard } from "./BotDelegationTopology";
import { BotViewCardRenderer } from "./BotViewCardRenderer";
import { DelegationCard } from "./DelegationCard";
import { formatDelegationSummary, friendlyToolProgressLabel } from "./delegation-format";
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

	it("guards DelegationCard ask_back & inline approval against synchronous double-submit, IME Enter, rejection leaks, and delegation switches", async () => {
		const deferredAnswer = Promise.withResolvers<{ ok: boolean; error?: string }>();
		const onAnswer = vi.fn(() => deferredAnswer.promise);
		const onResolve = vi
			.fn<() => Promise<void>>()
			.mockRejectedValueOnce(new Error("Host offline"))
			.mockResolvedValueOnce(undefined);

		const waiting1: BotDelegation = {
			id: "del-w1",
			workRef: "W31",
			fromBotId: chief.id,
			toBotId: reviewer.id,
			goal: "Need approval",
			state: "waiting",
			result: "Continue?",
			createdAt: 100,
			updatedAt: 101,
		};
		const waiting2: BotDelegation = {
			...waiting1,
			id: "del-w2",
			workRef: "W32",
			result: "Second question?",
		};
		const approval: BotApproval = {
			id: "app-1",
			botId: reviewer.id,
			runId: "run-1",
			title: "Run migration",
			body: "prisma migrate",
			options: [],
			state: "pending",
			createdAt: 100,
			resolvedAt: null,
		};

		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		roots.push(root);
		containers.push(container);
		act(() => {
			root.render(
				<I18nProvider>
					<DelegationCard
						delegation={waiting1}
						fromBot={chief}
						toBot={reviewer}
						pendingApproval={approval}
						onAnswerDelegation={onAnswer}
						onResolveApproval={onResolve}
					/>
				</I18nProvider>,
			);
		});

		const askForm = container.querySelector('[data-bot-ask-back="W31"]') as HTMLFormElement;
		const input = askForm.querySelector("input") as HTMLInputElement;
		const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
		setter?.call(input, "Yes");
		const inputRec = input as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(inputRec).find(k => k.startsWith("__reactProps$"));
		const inputProps = propsKey
			? (inputRec[propsKey] as {
					onChange?: (e: object) => void;
					onKeyDown?: (e: object) => void;
				})
			: undefined;
		act(() => {
			inputProps?.onChange?.({ target: input, currentTarget: input });
		});

		// IME Enter must preventDefault so composition commit doesn't submit form prematurely
		const imePrevent = vi.fn();
		act(() => {
			inputProps?.onKeyDown?.({
				key: "Enter",
				preventDefault: imePrevent,
				nativeEvent: { key: "Enter", isComposing: true },
			});
		});
		expect(imePrevent).toHaveBeenCalledTimes(1);

		// Synchronous double submit fires onAnswerDelegation only once
		await act(async () => {
			askForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			askForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(onAnswer).toHaveBeenCalledTimes(1);

		// Switching delegation while waiting resets draft/error & ignores stale resolution
		act(() => {
			root.render(
				<I18nProvider>
					<DelegationCard
						delegation={waiting2}
						fromBot={chief}
						toBot={reviewer}
						pendingApproval={approval}
						onAnswerDelegation={onAnswer}
						onResolveApproval={onResolve}
					/>
				</I18nProvider>,
			);
		});
		await act(async () => {
			deferredAnswer.resolve({ ok: false, error: "Stale error" });
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.querySelector("[data-bot-ask-error]")).toBeNull();
		expect((container.querySelector('[data-bot-ask-back="W32"] input') as HTMLInputElement).value).toBe("");

		// Rejected approval does not leave buttons permanently disabled and does not leak unhandled rejection
		const allowBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.includes("Allow")) as
			| HTMLButtonElement
			| undefined;
		expect(allowBtn).toBeTruthy();
		await act(async () => {
			allowBtn?.click();
			allowBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(onResolve).toHaveBeenCalledTimes(1);
		expect(allowBtn?.disabled).toBe(false);
		await act(async () => {
			allowBtn?.click();
			await Promise.resolve();
		});
		expect(onResolve).toHaveBeenCalledTimes(2);
	});

	it("guards BotTeamTopologyGraph against deleted-bot double-click, stale selection dimming, and Escape clear; guards InlineApprovalStrip double-click/rejection", async () => {
		const onSelectBot = vi.fn();
		const onResolve = vi.fn().mockRejectedValueOnce(new Error("Network error"));
		const deletedDel: BotDelegation = {
			id: "d-orphan",
			workRef: "W40",
			fromBotId: chief.id,
			toBotId: "bot-deleted",
			goal: "Old task",
			state: "running",
			result: null,
			createdAt: 100,
			updatedAt: 101,
		};
		const approval: BotApproval = {
			id: "app-chain",
			botId: "bot-deleted",
			runId: "r-1",
			title: "Approve step",
			body: "",
			options: [],
			state: "pending",
			createdAt: 100,
			resolvedAt: null,
		};

		// InlineApprovalStrip in DelegationChainCard handles double-click + rejection safely
		const chainEl = mount(
			<DelegationChainCard
				delegations={[deletedDel]}
				botsById={new Map([[chief.id, chief]])}
				mode="detailed"
				approvals={[approval]}
				onResolveApproval={onResolve}
			/>,
		);
		const allowBtn = Array.from(chainEl.querySelectorAll("button")).find(b =>
			b.textContent?.includes("Allow"),
		) as HTMLButtonElement;
		await act(async () => {
			allowBtn.click();
			allowBtn.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(onResolve).toHaveBeenCalledTimes(1);
		expect(allowBtn.disabled).toBe(false);

		// Topology graph: double-click on orphaned bot does NOT call onSelectBot; existing bot DOES
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		roots.push(root);
		containers.push(container);
		act(() => {
			root.render(
				<I18nProvider>
					<BotTeamTopologyGraph delegations={[deletedDel]} bots={[chief]} onSelectBot={onSelectBot} />
				</I18nProvider>,
			);
		});
		const orphanNode = container.querySelector('g[aria-label="bot-deleted"]') as SVGGElement;
		const chiefNode = container.querySelector('g[aria-label="Chief"]') as SVGGElement;
		expect(orphanNode).toBeTruthy();
		expect(chiefNode).toBeTruthy();

		const orphanRec = orphanNode as unknown as Record<string, unknown>;
		const orphanKey = Object.getOwnPropertyNames(orphanRec).find(k => k.startsWith("__reactProps$"));
		const orphanProps = orphanKey
			? (orphanRec[orphanKey] as { onDoubleClick?: () => void; onClick?: () => void })
			: undefined;
		act(() => {
			orphanProps?.onDoubleClick?.();
		});
		expect(onSelectBot).not.toHaveBeenCalled();

		const chiefRec = chiefNode as unknown as Record<string, unknown>;
		const chiefKey = Object.getOwnPropertyNames(chiefRec).find(k => k.startsWith("__reactProps$"));
		const chiefProps = chiefKey
			? (chiefRec[chiefKey] as { onDoubleClick?: () => void; onKeyDown?: (e: object) => void })
			: undefined;
		act(() => {
			chiefProps?.onDoubleClick?.();
		});
		expect(onSelectBot).toHaveBeenCalledWith(chief.id);

		// Select bot-deleted, then age it out of delegations — remaining edges must NOT stay dimmed (opacity=0.22)
		act(() => {
			orphanProps?.onClick?.();
		});
		expect(orphanNode.getAttribute("aria-pressed")).toBe("true");
		const freshDel: BotDelegation = {
			id: "d-fresh",
			workRef: "W41",
			fromBotId: chief.id,
			toBotId: reviewer.id,
			goal: "Fresh task",
			state: "done",
			result: "ok",
			createdAt: 200,
			updatedAt: 201,
		};
		act(() => {
			root.render(
				<I18nProvider>
					<BotTeamTopologyGraph delegations={[freshDel]} bots={[chief, reviewer]} onSelectBot={onSelectBot} />
				</I18nProvider>,
			);
		});
		const edgeGroups = Array.from(container.querySelectorAll("svg > g:not([role='button'])"));
		expect(edgeGroups.length).toBeGreaterThan(0);
		expect(edgeGroups.every(g => g.getAttribute("opacity") === "1")).toBe(true);
	});

	it("renders ToolRunGroup ANSI output cleanly, provides CopyButton + bottom CollapseButton, and survives nullish args", async () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: { clipboard: { writeText } },
		});
		const el = mount(
			<ToolRunGroup
				defaultExpanded
				steps={[
					{
						id: "step-ansi",
						botId: chief.id,
						runId: "run-ansi",
						toolName: "bash",
						args: null as unknown as Record<string, unknown>,
						state: "succeeded",
						outputPreview: "\x1b[32mPASS\x1b[0m all tests",
						startedAt: 1000,
						endedAt: 1200,
					},
				]}
			/>,
		);
		// ANSI escapes must not appear literally in output
		expect(el.textContent).toContain("PASS all tests");
		expect(el.textContent).not.toContain("\x1b[32m");
		expect(el.textContent).not.toContain("[32m");

		// Copy button copies ANSI-stripped text
		const copyBtn = Array.from(el.querySelectorAll("button")).find(b => b.textContent?.includes("Copy"));
		expect(copyBtn).toBeTruthy();
		await act(async () => {
			copyBtn?.click();
			await Promise.resolve();
		});
		expect(writeText).toHaveBeenCalledWith("PASS all tests");

		// Bottom CollapseButton collapses the expanded ToolRunGroup
		const collapseBtn = el.querySelector(".omp-collapse-button") as HTMLButtonElement | null;
		expect(collapseBtn).toBeTruthy();
		act(() => {
			collapseBtn?.click();
		});
		const headerBtn = el.querySelector("button[aria-expanded]") as HTMLButtonElement | null;
		expect(headerBtn?.getAttribute("aria-expanded")).toBe("false");
	});

	it("preserves confirm ViewCard friendly label/checkmark on store value echo, prevents synchronous double-click, handles string percent & stale rollback, and hardens delegation-format", async () => {
		const deferred = Promise.withResolvers<boolean>();
		const onAction = vi.fn(() => deferred.promise);
		const confirmCard: BotViewCard = {
			id: "vc-1",
			title: "Deploy release",
			kind: "confirm",
			data: {
				confirmLabel: "Deploy now",
				confirmValue: "deploy_prod",
				cancelLabel: "Abort",
				cancelValue: "abort_prod",
			},
			state: "pending",
		};
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		roots.push(root);
		containers.push(container);
		act(() => {
			root.render(
				<I18nProvider>
					<BotViewCardRenderer card={confirmCard} onAction={onAction} />
				</I18nProvider>,
			);
		});
		const deployBtn = Array.from(container.querySelectorAll("button")).find(b =>
			b.textContent?.includes("Deploy now"),
		) as HTMLButtonElement;
		// Synchronous double click must call onAction only once
		act(() => {
			deployBtn.click();
			deployBtn.click();
		});
		expect(onAction).toHaveBeenCalledTimes(1);
		expect(onAction).toHaveBeenCalledWith("deploy_prod");

		// Store echoes back machine value; UI must still display friendly label "Deploy now"
		act(() => {
			root.render(
				<I18nProvider>
					<BotViewCardRenderer
						card={{ ...confirmCard, state: "answered", answer: "deploy_prod" }}
						onAction={onAction}
					/>
				</I18nProvider>,
			);
		});
		expect(container.textContent).toContain("Selected: Deploy now");
		expect(container.textContent).not.toContain("deploy_prod");

		// Switching card while previous promise rejects must NOT clobber new card state
		const nextCard: BotViewCard = {
			id: "vc-2",
			title: "Next choice",
			kind: "options",
			data: { options: [{ label: "Alpha", value: "alpha" }] },
			state: "answered",
			answer: "alpha",
		};
		act(() => {
			root.render(
				<I18nProvider>
					<BotViewCardRenderer card={nextCard} onAction={onAction} />
				</I18nProvider>,
			);
		});
		await act(async () => {
			deferred.resolve(false);
			await Promise.resolve();
		});
		expect(container.textContent).toContain("Selected: Alpha");

		// Progress card parses numeric string percent
		const progressEl = mount(
			<BotViewCardRenderer card={{ id: "vc-prog", title: "Syncing", kind: "progress", data: { percent: "75" } }} />,
		);
		expect(progressEl.textContent).toContain("75%");

		// delegation-format nullish safety + namespaced delegate_work
		const t = (key: string, params?: Record<string, string | number>) =>
			params ? `${key}:${JSON.stringify(params)}` : key;
		expect(
			formatDelegationSummary(
				{
					id: "d-null",
					workRef: "W99",
					fromBotId: chief.id,
					toBotId: reviewer.id,
					goal: undefined as unknown as string,
					state: "running",
					result: null,
					createdAt: 1,
					updatedAt: 1,
				},
				t,
			),
		).toBe("bots.delegation.summaryFallback");
		expect(
			friendlyToolProgressLabel(
				{
					id: "s-ns",
					botId: chief.id,
					runId: "r-1",
					toolName: "bot__delegate_work",
					args: { to: reviewer.id },
					state: "running",
					startedAt: 1,
					endedAt: null,
				},
				new Map([[reviewer.id, reviewer]]),
				t,
			),
		).toContain("Reviewer");
		expect(
			friendlyToolProgressLabel(
				{
					id: "s-null",
					botId: chief.id,
					runId: "r-1",
					toolName: "delegate_work",
					args: null as unknown as Record<string, unknown>,
					state: "running",
					startedAt: 1,
					endedAt: null,
				},
				new Map(),
				t,
			),
		).toBe("bots.progress.coordinating");
	});
});
