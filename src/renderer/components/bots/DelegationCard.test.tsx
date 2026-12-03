import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotDelegation, BotProfile, BotViewCard } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { inferBotAvatarState } from "./avatar/BotAvatar";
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
});
