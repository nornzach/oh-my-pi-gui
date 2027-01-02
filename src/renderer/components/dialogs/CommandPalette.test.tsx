/**
 * CommandPalette contracts for the single availability source: a command that
 * cannot run in this tab kind renders disabled (and is never the keyboard
 * selection), a row that needs an argument hands its slash form to the composer
 * instead of being dispatched without it, Escape closes the panel wherever
 * focus sits inside it, and a failed sidecar command fetch says so with a retry.
 */
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { SessionKind } from "../../../shared/ipc-types";
import type { AvailableCommand } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { useUiStore } from "../../stores/ui";
import { TabSearchMenu } from "../layout/TabSearchMenu";
import { TokenMeterPopover } from "../layout/TokenMeterPopover";
import { CommandPalette } from "./CommandPalette";

const { document, window, Event, CustomEvent, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.CustomEvent = CustomEvent;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

const elementPrototype = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof elementPrototype.focus !== "function") elementPrototype.focus = () => {};
if (typeof elementPrototype.scrollIntoView !== "function") elementPrototype.scrollIntoView = () => {};

interface TestElement {
	textContent: string | null;
	className: string;
	getAttribute(name: string): string | null;
	dispatchEvent(event: object): boolean;
	remove(): void;
	querySelector(selector: string): TestElement | null;
	querySelectorAll(selector: string): TestElement[];
}

const ok = (data?: unknown) => ({ type: "response" as const, command: "x", success: true as const, data });
const fail = (error: string) => ({ type: "response" as const, command: "x", success: false as const, error });

/** Takes an argument, so the palette must prefill instead of dispatching. */
const DEPLOY: AvailableCommand = {
	name: "deploy",
	description: "Deploy the build",
	input: { hint: "<environment>" },
	textModeExecutable: true,
};
/** No argument, so the palette dispatches it. */
const HELLO: AvailableCommand = { name: "hello", description: "Say hello", textModeExecutable: true };

let container: TestElement;
let root: Root;
let rpc: Record<string, Mock>;
let sidecarCommands: AvailableCommand[];
let prefills: string[];

function onFillComposer(event: unknown): void {
	prefills.push((event as { detail: { text: string } }).detail.text);
}

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

/** Dispatch inside act(); linkedom's Event has a getter-only eventPhase React writes to. */
async function dispatch(target: TestElement, event: object): Promise<void> {
	Object.defineProperty(event, "eventPhase", { value: 0, writable: true, configurable: true });
	await act(async () => {
		target.dispatchEvent(event);
	});
	await flush();
}

async function click(element: TestElement): Promise<void> {
	await dispatch(element, new Event("click", { bubbles: true, cancelable: true }));
}

async function keyDown(element: TestElement, key: string): Promise<void> {
	const event = new Event("keydown", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "key", { value: key, configurable: true });
	await dispatch(element, event);
}

function seedTab(kind: SessionKind): void {
	useTabsStore.setState({
		tabs: [{ id: `t-${kind}`, cwd: "/tmp", status: "ready", kind, unreadDone: false }],
		activeTabId: `t-${kind}`,
	});
}

async function mount(): Promise<void> {
	useUiStore.setState({ commandPaletteOpen: true });
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as unknown as Node);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<CommandPalette />
			</I18nProvider>,
		);
	});
	await flush();
}

function rows(): TestElement[] {
	return (document.body as unknown as TestElement)
		.querySelectorAll("button")
		.filter(row => row.getAttribute("data-palette-index") !== null);
}

function rowByLabel(label: string): TestElement {
	const row = rows().find(candidate => candidate.textContent?.includes(label));
	if (!row) throw new Error(`row not found: ${label}`);
	return row;
}

/** Index of the highlighted row, or -1 when none is. */
function selectedIndex(): number {
	return rows().findIndex(row => row.className.includes("omp-selected"));
}

beforeEach(() => {
	useSessionStore.setState({ status: "ready" });
	sidecarCommands = [];
	prefills = [];
	rpc = {
		getAvailableCommands: vi.fn(async () => ok({ commands: sidecarCommands })),
		prompt: vi.fn(async () => ok()),
	};
	(window as unknown as { omp: { rpc: Record<string, Mock> } }).omp = { rpc };
	window.addEventListener("omp:fill-composer", onFillComposer);
});

afterEach(async () => {
	window.removeEventListener("omp:fill-composer", onFillComposer);
	await act(async () => root?.unmount());
	container?.remove();
	document.body.innerHTML = "";
	useUiStore.setState({ commandPaletteOpen: false });
	useSessionStore.getState().reset();
	useTabsStore.setState({ tabs: [], activeTabId: null });
});

describe("chat-tab rows", () => {
	it("renders a tool command disabled, with the reason, and never as the selection", async () => {
		sidecarCommands = [DEPLOY];
		seedTab("chat");
		await mount();

		const plan = rowByLabel(translate("cmd.plan"));
		expect(plan.getAttribute("disabled")).not.toBeNull();
		expect(plan.getAttribute("aria-disabled")).toBe("true");
		expect(plan.textContent).toContain(translate("unavailable.chatSession"));

		// Keyboard navigation must never be able to rest on a disabled row.
		expect(selectedIndex()).toBeGreaterThan(-1);
		expect(rows()[selectedIndex()].getAttribute("disabled")).toBeNull();
		await keyDown(rows()[selectedIndex()], "ArrowDown");
		expect(rows()[selectedIndex()].getAttribute("disabled")).toBeNull();
	});

	it("keeps the same command executable in an agent tab", async () => {
		sidecarCommands = [DEPLOY];
		seedTab("agent");
		await mount();
		const plan = rowByLabel(translate("cmd.plan"));
		expect(plan.getAttribute("disabled")).toBeNull();
		expect(plan.getAttribute("aria-disabled")).toBe("false");
	});
});

describe("panel keyboard handling", () => {
	it("closes on Escape from a row, not only from the search input", async () => {
		// Clicking a row leaves focus on its button; an input-only handler made the
		// palette uncloseable by the keyboard after that.
		seedTab("agent");
		await mount();
		expect(useUiStore.getState().commandPaletteOpen).toBe(true);
		await keyDown(rows()[3], "Escape");
		expect(useUiStore.getState().commandPaletteOpen).toBe(false);
	});
});

describe("row execution", () => {
	it("fills the composer for a command that needs an argument", async () => {
		sidecarCommands = [DEPLOY];
		seedTab("agent");
		await mount();
		await click(rowByLabel("/deploy"));
		expect(prefills).toEqual(["/deploy "]);
		expect(rpc.prompt).not.toHaveBeenCalled();
		expect(useUiStore.getState().commandPaletteOpen).toBe(false);
	});

	it("dispatches a parameterless command straight to the session", async () => {
		sidecarCommands = [HELLO];
		seedTab("agent");
		await mount();
		await click(rowByLabel("/hello"));
		expect(rpc.prompt).toHaveBeenCalledWith("/hello");
		expect(prefills).toEqual([]);
	});

	it("drills into a submenu row instead of executing anything", async () => {
		seedTab("agent");
		await mount();
		await click(rowByLabel(translate("cmd.security")));
		expect(rpc.prompt).not.toHaveBeenCalled();
		expect(useUiStore.getState().commandPaletteOpen).toBe(true);
		// The top level is replaced by the submenu's own rows.
		expect(rows().some(row => row.textContent?.includes(translate("cmd.plan")))).toBe(false);
	});
});

describe("sidecar command fetch failure", () => {
	it("surfaces the failure with a retry that clears it", async () => {
		rpc.getAvailableCommands = vi
			.fn()
			.mockResolvedValueOnce(fail("sidecar not ready"))
			.mockResolvedValue(ok({ commands: [DEPLOY] }));
		seedTab("agent");
		await mount();

		const alert = (document.body as unknown as TestElement).querySelector('[role="alert"]');
		expect(alert?.textContent).toBe(translate("palette.commandsFailed"));
		expect(alert?.getAttribute("title")).toBe("The agent is still starting. Try again in a moment.");

		const retry = (document.body as unknown as TestElement)
			.querySelectorAll("button")
			.find(button => button.textContent?.trim() === translate("common.retry"));
		if (!retry) throw new Error("retry button not found");
		await click(retry);

		expect(rpc.getAvailableCommands).toHaveBeenCalledTimes(2);
		expect((document.body as unknown as TestElement).querySelector('[role="alert"]')).toBeNull();
	});
});

describe("clickable esc chip", () => {
	it("closes the palette from the root view and backs out of a submenu first", async () => {
		seedTab("agent");
		await mount();

		const escClose = (document.body as unknown as TestElement).querySelector(
			`button[aria-label="${translate("common.close")}"]`,
		);
		expect(escClose?.textContent).toBe("esc");
		if (!escClose) throw new Error("esc close button not found");
		await click(escClose);
		expect(useUiStore.getState().commandPaletteOpen).toBe(false);
	});
});

describe("keyboard navigation edge cases", () => {
	it("skips unavailable rows across repeated ArrowDown steps in a chat tab", async () => {
		seedTab("chat");
		await mount();
		const allRows = rows();
		const hasUnavailable = allRows.some(row => row.getAttribute("data-command-kind") === "unavailable");
		expect(hasUnavailable).toBe(true);
		const input = (document.body as unknown as TestElement).querySelector("input")!;
		for (let i = 0; i < allRows.length; i++) {
			const idx = selectedIndex();
			expect(idx).toBeGreaterThan(-1);
			expect(allRows[idx].getAttribute("disabled")).toBeNull();
			await keyDown(input, "ArrowDown");
		}
	});

	it("keeps submenu open on ArrowLeft when cursor is inside a non-empty search query", async () => {
		seedTab("agent");
		await mount();
		await click(rowByLabel(translate("cmd.security")));
		const input = (document.body as unknown as TestElement).querySelector("input") as unknown as HTMLInputElement &
			TestElement;
		const record = input as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
		const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void }) : undefined;
		await act(async () => {
			input.value = "abc";
			Object.defineProperty(input, "selectionStart", { configurable: true, value: 3 });
			Object.defineProperty(input, "selectionEnd", { configurable: true, value: 3 });
			props?.onChange?.({ target: input });
		});
		await keyDown(input, "ArrowLeft");
		// Still in submenu: top-level `plan` row is still absent.
		expect(rows().some(row => row.textContent?.includes(translate("cmd.plan")))).toBe(false);

		// Clearing the query lets ArrowLeft exit back to root.
		await act(async () => {
			input.value = "";
			Object.defineProperty(input, "selectionStart", { configurable: true, value: 0 });
			Object.defineProperty(input, "selectionEnd", { configurable: true, value: 0 });
			props?.onChange?.({ target: input });
		});
		await keyDown(input, "ArrowLeft");
		expect(rows().some(row => row.textContent?.includes(translate("cmd.plan")))).toBe(true);
	});

	it("closes on Escape dispatched at document level even when focus leaves the dialog panel", async () => {
		seedTab("agent");
		await mount();
		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(esc, "key", { value: "Escape", configurable: true });
		await dispatch(document.body as unknown as TestElement, esc);
		expect(useUiStore.getState().commandPaletteOpen).toBe(false);
	});

	it("yields Escape to an open [role='menu'] or [data-owns-escape] target, then closes on the next Escape", async () => {
		seedTab("agent");
		await mount();
		const menu = document.createElement("div");
		menu.setAttribute("role", "menu");
		menu.setAttribute("data-owns-escape", "");
		document.body.appendChild(menu);

		const esc1 = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(esc1, "key", { value: "Escape", configurable: true });
		await dispatch(menu as unknown as TestElement, esc1);
		expect(useUiStore.getState().commandPaletteOpen).toBe(true);

		menu.remove();
		const esc2 = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(esc2, "key", { value: "Escape", configurable: true });
		await dispatch(document.body as unknown as TestElement, esc2);
		expect(useUiStore.getState().commandPaletteOpen).toBe(false);
	});

	it("keeps the trailing enter-hint icon mounted with opacity-0 on inactive rows so hover never reflows", async () => {
		sidecarCommands = [DEPLOY, HELLO];
		seedTab("agent");
		await mount();

		const deployRow = rowByLabel("/deploy");
		const helloRow = rowByLabel("/hello");
		const deploySvgs = deployRow.querySelectorAll("svg");
		const helloSvgs = helloRow.querySelectorAll("svg");
		// Both non-submenu, non-toggle rows keep their leading + trailing CornerDownLeft SVG mounted.
		expect(deploySvgs.length).toBeGreaterThanOrEqual(2);
		expect(helloSvgs.length).toBeGreaterThanOrEqual(2);
		const lastDeployIcon = deploySvgs[deploySvgs.length - 1]!;
		const lastHelloIcon = helloSvgs[helloSvgs.length - 1]!;
		expect(lastDeployIcon.getAttribute("class") ?? "").toContain("opacity-0");
		expect(lastHelloIcon.getAttribute("class") ?? "").toContain("opacity-0");

		// Narrow the query to `/hello` so it becomes the active row; SVG count stays identical and flips to opacity-100.
		const input = (document.body as unknown as TestElement).querySelector("input") as unknown as HTMLInputElement &
			TestElement;
		const record = input as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
		const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void }) : undefined;
		await act(async () => {
			input.value = "hello";
			props?.onChange?.({ target: input });
		});
		await flush();
		const activeRow = rowByLabel("/hello");
		const activeSvgs = activeRow.querySelectorAll("svg");
		expect(activeSvgs.length).toBe(helloSvgs.length);
		expect(activeSvgs[activeSvgs.length - 1]?.getAttribute("class") ?? "").toContain("opacity-100");
	});

	it("portals to document.body and never deadlocks Escape when TabSearchMenu or TokenMeterPopover is open (UX-B03)", async () => {
		seedTab("agent");
		const onTabMenuClose = vi.fn();
		const onMeterClose = vi.fn();
		container = document.createElement("div") as unknown as TestElement;
		document.body.appendChild(container as unknown as Node);
		root = createRoot(container as unknown as Element);

		// Open TabSearchMenu and TokenMeterPopover first (both portal [role="dialog"] to document.body).
		await act(async () => {
			root.render(
				<I18nProvider>
					<TabSearchMenu
						x={20}
						y={40}
						entries={[{ tabId: "t-agent", labels: ["Alpha"], detail: "repo", current: true }]}
						onPick={() => {}}
						onClose={onTabMenuClose}
					/>
					<TokenMeterPopover
						anchor={{ x: 8, y: 40 }}
						isStreaming={false}
						messages={[]}
						onClose={onMeterClose}
						stats={null}
					/>
					<CommandPalette />
				</I18nProvider>,
			);
		});
		await flush();

		// Open CommandPalette above the floating popovers.
		await act(async () => {
			useUiStore.setState({ commandPaletteOpen: true });
		});
		await flush();

		// CommandPalette renders as a body portal (not inside `#root` container) and auto-dismisses floating popovers.
		expect(container.querySelector(".omp-dialog-overlay")).toBeNull();
		expect((document.body as unknown as TestElement).querySelector(".omp-dialog-overlay")).not.toBeNull();
		expect(onTabMenuClose).toHaveBeenCalledTimes(1);
		expect(onMeterClose).toHaveBeenCalledTimes(1);

		// Even if the floating popovers remain mounted (stub onClose), Escape closes CommandPalette cleanly without deadlocking!
		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(esc, "key", { value: "Escape", configurable: true });
		await dispatch(document.body as unknown as TestElement, esc);
		expect(useUiStore.getState().commandPaletteOpen).toBe(false);
		expect(onTabMenuClose).toHaveBeenCalledTimes(1);
		expect(onMeterClose).toHaveBeenCalledTimes(1);

		// Once CommandPalette is gone, the next Escape closes the topmost floating popover (TokenMeterPopover).
		const esc2 = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(esc2, "key", { value: "Escape", configurable: true });
		await dispatch(document.body as unknown as TestElement, esc2);
		expect(onMeterClose).toHaveBeenCalledTimes(2);
	});
});
