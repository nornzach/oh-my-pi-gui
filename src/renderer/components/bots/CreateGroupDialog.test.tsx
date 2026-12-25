import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotGroup, BotProfile } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { CreateGroupDialog } from "./CreateGroupDialog";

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

const initialBotState = useBotHostStore.getState();
let container: HTMLDivElement;
let root: Root | null = null;

function makeBot(id: string, name: string, overrides: Partial<BotProfile> = {}): BotProfile {
	const now = Date.now();
	return {
		id,
		name,
		avatar: name.slice(0, 2).toUpperCase(),
		instructions: "",
		model: "",
		engine: "omp",
		status: "ready",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeGroup(id = "grp-created"): BotGroup {
	const now = Date.now();
	return {
		id,
		name: "Squad",
		notice: "",
		memberIds: ["bot-1"],
		adminBotId: "bot-1",
		mode: "admin",
		workDir: null,
		createdAt: now,
		updatedAt: now,
	};
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => root?.render(<I18nProvider>{element}</I18nProvider>));
}

async function rerender(element: ReactElement): Promise<void> {
	await act(async () => root?.render(<I18nProvider>{element}</I18nProvider>));
}

async function setControlValue(element: HTMLInputElement | null, value: string): Promise<void> {
	if (!element) throw new Error("Expected input element");
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
	descriptor?.set?.call(element, value);
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	await act(async () => props?.onChange?.({ target: element, currentTarget: element }));
}

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	container?.remove();
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	vi.restoreAllMocks();
});

describe("CreateGroupDialog", () => {
	it("prunes deleted bots from memberIds while open and blocks submitting deleted bot IDs", async () => {
		const botA = makeBot("bot-a", "Alpha");
		const botB = makeBot("bot-b", "Beta");
		const createGroup = vi.fn(async () => makeGroup());

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [botA, botB],
			createGroup,
		});

		await mount(<CreateGroupDialog open onClose={vi.fn()} />);

		const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Release squad"]');
		await setControlValue(nameInput, "Release Team");
		expect(document.body.textContent).toContain("2 members");

		// Delete bot-a remotely while dialog is open.
		await act(async () => {
			useBotHostStore.setState({ bots: [botB] });
		});
		expect(document.body.textContent).toContain("1 members");

		await act(async () => {
			nameInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createGroup).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "Release Team",
				memberIds: ["bot-b"],
				adminBotId: "bot-b",
			}),
		);

		// Delete last remaining bot -> shows empty members message and disables submit.
		await act(async () => {
			useBotHostStore.setState({ bots: [] });
		});
		expect(document.body.textContent).toContain("No member bots yet");
		const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		expect(submitBtn.disabled).toBe(true);
	});

	it("prevents rapid double-submit and ignores stale async completion after close/reopen", async () => {
		const pending = Promise.withResolvers<BotGroup>();
		const createGroup = vi.fn(() => pending.promise);
		const onClose = vi.fn();

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [makeBot("bot-1", "Chief", { isMain: true })],
			createGroup,
		});

		await mount(<CreateGroupDialog open onClose={onClose} />);
		const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Release squad"]');
		await setControlValue(nameInput, "War Room");
		const form = nameInput?.closest("form");

		await act(async () => {
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createGroup).toHaveBeenCalledTimes(1);

		await rerender(<CreateGroupDialog open={false} onClose={onClose} />);
		await rerender(<CreateGroupDialog open onClose={onClose} />);

		await act(async () => {
			pending.resolve(makeGroup());
			await pending.promise;
		});
		expect(onClose).not.toHaveBeenCalled();
	});

	it("prioritizes Chief in default members and blocks submit when remote host is disconnected", async () => {
		const bots = [
			makeBot("b1", "One"),
			makeBot("b2", "Two"),
			makeBot("b3", "Three"),
			makeBot("chief", "Chief", { isMain: true }),
		];

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connectionState: "disconnected",
			connected: false,
			bots,
		});

		await mount(<CreateGroupDialog open onClose={vi.fn()} />);

		const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Release squad"]');
		await setControlValue(nameInput, "Squad");

		// Chief button should be selected (aria-pressed="true") even though it was index 3.
		const chiefBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b =>
			b.textContent?.includes("Chief"),
		);
		expect(chiefBtn?.getAttribute("aria-pressed")).toBe("true");

		// Disconnected remote host disables submit and shows alert.
		expect(document.querySelector('[role="alert"]')?.textContent).toContain("Not connected");
		expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
	});

	it("keeps submitting lock and sessionSeqRef intact when live bot.updated events arrive mid-submit", async () => {
		const pending = Promise.withResolvers<BotGroup>();
		const createGroup = vi.fn(() => pending.promise);
		const onClose = vi.fn();
		const botA = makeBot("bot-1", "Chief", { isMain: true, status: "provisioning" });
		const botB = makeBot("bot-2", "Helper", { status: "ready" });

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [botA, botB],
			createGroup,
		});

		await mount(<CreateGroupDialog open onClose={onClose} />);
		const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Release squad"]');
		await setControlValue(nameInput, "Live Squad");
		const form = nameInput?.closest("form");

		await act(async () => {
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createGroup).toHaveBeenCalledTimes(1);
		const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		expect(submitBtn.disabled).toBe(true);

		// Simulate a live bot.updated event arriving while createGroup() is still in flight.
		await act(async () => {
			useBotHostStore.setState({
				bots: [{ ...botA, status: "ready", updatedAt: Date.now() + 1000 }, botB],
			});
		});

		// Submitting lock must stay engaged so duplicate submits remain blocked.
		expect(submitBtn.disabled).toBe(true);
		await act(async () => {
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createGroup).toHaveBeenCalledTimes(1);

		// Resolving createGroup() must still match sessionSeqRef and invoke onClose().
		await act(async () => {
			pending.resolve(makeGroup("grp-live"));
			await pending.promise;
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
