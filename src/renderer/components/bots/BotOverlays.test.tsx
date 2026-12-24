import { parseHTML } from "linkedom";
import { act, type ReactElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotProfile } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotComputerPanel } from "./BotComputerPanel";
import { BotSlashPopover } from "./BotSlashPopover";
import { BotWindow } from "./BotWindow";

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
globals.IntersectionObserver = class {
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
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
let container: HTMLDivElement;
let root: Root | null;

const TEST_BOT: BotProfile = {
	id: "bot-1",
	name: "Chief",
	avatar: "CH",
	avatarShape: "shield",
	avatarColor: "#4F7DF3",
	instructions: "",
	model: "fixture/model",
	engine: "omp",
	status: "ready",
	isMain: true,
	createdAt: Date.now(),
	updatedAt: Date.now(),
};

async function render(element: ReactElement): Promise<void> {
	await act(async () => root?.render(<I18nProvider>{element}</I18nProvider>));
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await render(element);
}

function SlashPopoverHarness({ botId }: { botId: string }) {
	const [open, setOpen] = useState(true);
	return (
		<div>
			<button type="button" onClick={() => setOpen(true)}>
				Outside
			</button>
			<BotSlashPopover
				open={open}
				query=""
				selectedIndex={0}
				botId={botId}
				onSelect={() => {}}
				onDismiss={() => setOpen(false)}
			/>
		</div>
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
	if (originalInnerWidth) Object.defineProperty(window, "innerWidth", originalInnerWidth);
	else Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
});

describe("Bot overlays & panels", () => {
	it.each(["Escape", "outside pointer"] as const)(
		"closes BotSlashPopover on %s and loads bot-scoped skills",
		async dismissal => {
			const listSkills = vi.fn(async () => [{ name: "deploy-check", description: "Check deploy health" }]);
			useBotHostStore.setState({
				...initialBotState,
				hostMode: "remote",
				connectionState: "connected",
				listSkills,
			});

			await mount(<SlashPopoverHarness botId="bot-42" />);
			await act(async () => {
				await Promise.resolve();
			});

			expect(listSkills).toHaveBeenCalledWith("bot-42");
			const popover = document.querySelector("[data-bot-slash-popover]");
			expect(popover).not.toBeNull();
			expect(popover?.textContent).toContain("/skill:deploy-check");

			if (dismissal === "Escape") {
				await keydown("Escape");
			} else {
				const outside = document.querySelector("button");
				await act(async () => {
					const ev = new Event("pointerdown", { bubbles: true });
					Object.defineProperty(ev, "target", { value: outside });
					document.dispatchEvent(ev);
				});
			}

			expect(document.querySelector("[data-bot-slash-popover]")).toBeNull();
		},
	);

	it("opens BotWindow narrow inspector drawer as a dialog, traps Tab focus, and closes on Escape", async () => {
		Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 800 });
		Object.defineProperty(window, "matchMedia", {
			configurable: true,
			value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
		});
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeElement = this;
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			bots: [TEST_BOT],
			activeTarget: { kind: "bot", id: TEST_BOT.id },
			messages: { [TEST_BOT.id]: [] },
			restoreConnection: vi.fn(async () => {}),
			loadMessages: vi.fn(async () => {}),
			refreshComputer: vi.fn(async () => ({
				botId: TEST_BOT.id,
				state: "running" as const,
				containerId: null,
				ip: null,
				takeover: false,
			})),
			listMemories: vi.fn(async () => []),
		});

		await mount(<BotWindow />);

		const settingsBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			btn => btn.textContent?.trim() === "Settings",
		);
		expect(settingsBtn).toBeDefined();
		settingsBtn?.focus();

		await act(async () => {
			settingsBtn?.click();
		});

		const drawer = document.querySelector('[data-bot-inspector-drawer][role="dialog"]');
		expect(drawer).not.toBeNull();
		expect(drawer?.getAttribute("data-open")).toBe("true");

		const focusables = [
			...(drawer?.querySelectorAll<HTMLElement>(
				'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
			) ?? []),
		];
		expect(focusables.length).toBeGreaterThan(1);
		focusables.at(-1)?.focus();
		await keydown("Tab");
		expect(activeElement).toBe(focusables[0]);

		await keydown("Escape");
		const closedDrawer = document.querySelector("[data-bot-inspector-drawer]");
		expect(closedDrawer?.getAttribute("data-open")).toBe("false");
		expect(activeElement).toBe(settingsBtn);
	});

	it("blocks binary and oversized (>512KB) files from opening in BotComputerPanel TextArea", async () => {
		const readFile = vi.fn(async () => "should-not-be-called");
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			bots: [TEST_BOT],
			refreshComputer: vi.fn(async () => ({
				botId: TEST_BOT.id,
				state: "running" as const,
				containerId: null,
				ip: null,
				takeover: false,
			})),
			refreshContainerStats: vi.fn(async () => null),
			listFiles: vi.fn(async () => []),
			filesCache: {
				[TEST_BOT.id]: {
					".": [
						{
							name: ".feishu_token.json",
							path: ".feishu_token.json",
							kind: "file",
							size: 7_500,
							updatedAt: Date.now(),
						},
						{ name: "preview.png", path: "preview.png", kind: "file", size: 12_000, updatedAt: Date.now() },
						{ name: "dump.log", path: "dump.log", kind: "file", size: 700_000, updatedAt: Date.now() },
					],
				},
			},
			readFile,
		});

		await mount(<BotComputerPanel bot={TEST_BOT} onOpenSettings={() => {}} />);
		await act(async () => {
			await Promise.resolve();
		});

		// Local workspace hides dotfiles, technical capability jargon (CDP/AX/Act/Mesh), and raw shell box.
		expect(document.body.textContent).not.toContain(".feishu_token.json");
		expect(document.body.textContent).not.toContain("CDP / ARIA");
		expect(document.body.textContent).not.toContain("Desktop AX");
		expect(document.querySelector('input[aria-label="Terminal"]')).toBeNull();

		const pngRow = [...document.querySelectorAll<HTMLButtonElement>("button")].find(btn =>
			btn.textContent?.includes("preview.png"),
		);
		expect(pngRow).toBeDefined();
		await act(async () => {
			pngRow?.click();
			await Promise.resolve();
		});
		expect(readFile).not.toHaveBeenCalled();
		expect(document.querySelector("textarea")).toBeNull();
		expect(document.body.textContent).toContain("Binary file cannot be edited inline");

		const largeRow = [...document.querySelectorAll<HTMLButtonElement>("button")].find(btn =>
			btn.textContent?.includes("dump.log"),
		);
		expect(largeRow).toBeDefined();
		await act(async () => {
			largeRow?.click();
			await Promise.resolve();
		});
		expect(readFile).not.toHaveBeenCalled();
		expect(document.querySelector("textarea")).toBeNull();
		expect(document.body.textContent).toContain("File is too large for inline editing");
	});
});
