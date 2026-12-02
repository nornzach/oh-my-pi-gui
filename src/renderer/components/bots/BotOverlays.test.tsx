import { parseHTML } from "linkedom";
import { act, type ReactElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotPicker } from "./BotPicker";
import { BotSidePanel } from "./BotSidePanel";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

let activeElement: HTMLElement | null = null;
Object.defineProperty(document, "activeElement", {
	configurable: true,
	get: () => activeElement,
});

const initialBotState = useBotHostStore.getState();
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
let container: HTMLDivElement;
let root: Root | null;

async function render(element: ReactElement): Promise<void> {
	await act(async () => root?.render(<I18nProvider>{element}</I18nProvider>));
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await render(element);
}

function PickerHarness() {
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	return (
		<>
			<button ref={triggerRef} type="button">
				Picker trigger
			</button>
			<BotPicker
				onClose={() => setOpen(false)}
				onCreate={() => {}}
				onDelete={() => {}}
				open={open}
				triggerRef={triggerRef}
			/>
			<button onClick={() => setOpen(true)} type="button">
				Open picker
			</button>
		</>
	);
}

function DrawerHarness() {
	const [open, setOpen] = useState(true);
	const triggerRef = useRef<HTMLButtonElement>(null);
	return (
		<>
			<button ref={triggerRef} type="button">
				Drawer trigger
			</button>
			{open && (
				<BotSidePanel onClose={() => setOpen(false)} returnFocusRef={triggerRef} title="Routines">
					<button type="button">First action</button>
					<button type="button">Last action</button>
				</BotSidePanel>
			)}
		</>
	);
}

async function keydown(key: string): Promise<void> {
	const event = new Event("keydown", { bubbles: true, cancelable: true });
	Object.defineProperties(event, {
		key: { value: key },
		isComposing: { value: false },
	});
	await act(async () => document.dispatchEvent(event));
}

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	container?.remove();
	document.body.innerHTML = "";
	activeElement = null;
	useBotHostStore.setState(initialBotState, true);
	vi.restoreAllMocks();
	if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
	else Reflect.deleteProperty(window, "matchMedia");
});

describe("Bot overlays", () => {
	it.each(["Escape", "outside pointer"] as const)(
		"closes BotPicker on %s and restores trigger focus",
		async dismissal => {
			vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
				activeElement = this;
			});
			useBotHostStore.setState({
				bots: [
					{
						id: "bot-1",
						name: "Picker Bot",
						avatar: "PB",
						instructions: "",
						model: "fixture/model",
						engine: "omp",
						status: "ready",
						createdAt: Date.now(),
						updatedAt: Date.now(),
					},
				],
			});
			await mount(<PickerHarness />);
			const trigger = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
				item => item.textContent === "Picker trigger",
			);
			trigger?.focus();
			await act(async () => {
				[...document.querySelectorAll<HTMLButtonElement>("button")]
					.find(item => item.textContent === "Open picker")
					?.click();
			});
			expect(document.querySelector("[data-bot-picker]")).not.toBeNull();
			expect(document.querySelector("[data-bot-picker]")?.contains(activeElement)).toBe(true);

			if (dismissal === "Escape") await keydown("Escape");
			else {
				await act(async () => document.dispatchEvent(new Event("pointerdown", { bubbles: true })));
			}
			expect(document.querySelector("[data-bot-picker]")).toBeNull();
			expect(activeElement).toBe(trigger);
		},
	);

	it("contains focus in the narrow drawer and closes it on Escape", async () => {
		Object.defineProperty(window, "matchMedia", {
			configurable: true,
			value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
		});
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeElement = this;
		});
		await mount(<DrawerHarness />);
		const trigger = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			item => item.textContent === "Drawer trigger",
		);
		const dialog = document.querySelector('[role="dialog"]');
		const buttons = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
		expect(buttons).toHaveLength(3);
		buttons.at(-1)?.focus();
		await keydown("Tab");
		expect(activeElement).toBe(buttons[0]);
		await keydown("Escape");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(activeElement).toBe(trigger);
	});
});
