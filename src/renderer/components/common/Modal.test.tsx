import { parseHTML } from "linkedom";
import { act, type ReactElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isApprovalRequest } from "../../../shared/approval-prompt";
import { OVERLAY_EXIT_MS } from "../../hooks/use-overlay-presence";
import { I18nProvider } from "../../lib/i18n";
import { useUiStore } from "../../stores/ui";
import { ApprovalDialog } from "../dialogs/ApprovalDialog";
import { ContextMenu } from "./ContextMenu";
import { DIALOG_OVERLAY_Z } from "./dialog-layer";
import { Modal, WorkspacePageContext } from "./Modal";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");

const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

let activeElement: HTMLElement | null = null;
Object.defineProperty(document, "activeElement", {
	configurable: true,
	get: () => activeElement,
});

let container: HTMLElement;
let root: Root;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await render(element);
}

async function render(element: ReactElement): Promise<void> {
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
	await flush();
}

async function pressEscape({ isComposing = false, keyCode = 27 } = {}): Promise<void> {
	const event = new Event("keydown", { bubbles: true, cancelable: true });
	Object.defineProperties(event, {
		isComposing: { value: isComposing },
		key: { value: "Escape" },
		keyCode: { value: keyCode },
	});
	await act(async () => {
		document.dispatchEvent(event);
	});
	await flush();
}

function StackedDialogs({ closeBottom, closeTop }: { closeBottom: () => void; closeTop: () => void }) {
	const [bottomOpen, setBottomOpen] = useState(true);
	const [topOpen, setTopOpen] = useState(true);
	return (
		<>
			<Modal
				onClose={() => {
					closeBottom();
					setBottomOpen(false);
				}}
				open={bottomOpen}
				title="Bottom"
			>
				<button type="button">Bottom action</button>
			</Modal>
			<Modal
				onClose={() => {
					closeTop();
					setTopOpen(false);
				}}
				open={topOpen}
				title="Top"
			>
				<button type="button">Top action</button>
			</Modal>
		</>
	);
}

function ModalWithContextMenu({ closeModal, closeMenu }: { closeModal: () => void; closeMenu: () => void }) {
	const [modalOpen, setModalOpen] = useState(true);
	const [menuOpen, setMenuOpen] = useState(true);
	return (
		<Modal
			open={modalOpen}
			onClose={() => {
				closeModal();
				setModalOpen(false);
			}}
			title="Modal with menu"
		>
			<button type="button">Inside</button>
			{menuOpen && (
				<ContextMenu
					items={[{ id: "a", label: "Item A", onSelect: () => {} }]}
					x={10}
					y={10}
					onClose={() => {
						closeMenu();
						setMenuOpen(false);
					}}
				/>
			)}
		</Modal>
	);
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root.unmount();
		});
	}
	container?.remove();
	document.body.innerHTML = "";
	activeElement = null;
	useUiStore.setState({
		workspacePage: null,
		workspaceReturnSettingsTab: null,
		workspaceReturnBots: false,
		settingsOpen: false,
		settingsTab: "gui",
		botsOpen: false,
		providersOpen: false,
	});
	vi.restoreAllMocks();
});

describe("Modal", () => {
	it("registers focus and Escape when an initially closed dialog opens", async () => {
		const close = vi.fn();
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeElement = this;
		});
		await mount(
			<Modal open={false} onClose={close} title="Later">
				<input />
			</Modal>,
		);
		await render(
			<Modal open onClose={close} title="Later">
				<input />
			</Modal>,
		);
		expect(document.querySelector("[role='dialog']")?.contains(activeElement)).toBe(true);
		await pressEscape();
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("focuses the panel itself when initialFocus='panel' so Spacebar cannot trigger Close or actions", async () => {
		const close = vi.fn();
		const action = vi.fn();
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeElement = this;
		});
		await mount(
			<Modal initialFocus="panel" open onClose={close} title="Confirm">
				<button onClick={action} type="button">
					Approve
				</button>
			</Modal>,
		);
		const dialog = document.querySelector<HTMLElement>("[role='dialog']");
		expect(activeElement).toBe(dialog);
		expect(activeElement?.tagName).toBe("DIV");
		const space = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(space, { key: { value: " " }, code: { value: "Space" } });
		await act(async () => {
			activeElement?.dispatchEvent(space);
		});
		expect(close).not.toHaveBeenCalled();
		expect(action).not.toHaveBeenCalled();
	});

	it("keeps the full approval operation visible and focuses the dialog panel (not Close or Approve)", async () => {
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeElement = this;
		});
		const operation = `${"x".repeat(2200)}\ncritical final argument`;
		const respond = vi.fn();
		await mount(
			<ApprovalDialog
				request={{
					type: "extension_ui_request",
					id: "approval",
					method: "select",
					title: `Allow tool: bash\n${operation}`,
					options: ["Approve", "Deny"],
				}}
				onRespond={respond}
			/>,
		);
		const dialog = document.querySelector<HTMLElement>("[role='dialog']");
		expect(document.querySelector("pre")?.textContent).toBe(operation);
		expect(activeElement).toBe(dialog);
		expect(activeElement?.getAttribute("aria-label")).not.toBe("Close");
		expect(activeElement?.textContent).not.toBe("Approve");
		const space = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(space, { key: { value: " " }, code: { value: "Space" } });
		await act(async () => {
			activeElement?.dispatchEvent(space);
		});
		expect(respond).not.toHaveBeenCalled();
		await pressEscape();
		expect(respond).toHaveBeenCalledWith({ value: "Deny" });
	});

	it("answers a session-approvable prompt with the agent's exact session option", async () => {
		const request = {
			type: "extension_ui_request" as const,
			id: "approval",
			method: "select" as const,
			title: "Allow tool: bash\ngit status",
			options: ["Approve", "Approve `git status` for this session", "Deny"],
		};
		expect(isApprovalRequest(request)).toBe(true);
		// A select titled like an approval but missing "Approve" or "Deny" is not one.
		expect(isApprovalRequest({ ...request, options: ["Maybe", "Deny"] })).toBe(false);
		expect(isApprovalRequest({ ...request, options: ["Approve", "Maybe"] })).toBe(false);
		// Without the "Allow tool:" title an Approve/Deny select is a plain extension dialog.
		expect(isApprovalRequest({ ...request, title: "Pick one" })).toBe(false);
		const respond = vi.fn();
		await mount(<ApprovalDialog request={request} onRespond={respond} />);
		const button = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("for this session"));
		await act(async () => {
			button?.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(respond).toHaveBeenCalledWith({ value: "Approve `git status` for this session" });
	});

	it("renders always-ask-cached grant options and answers with the picked label", async () => {
		const request = {
			type: "extension_ui_request" as const,
			id: "approval",
			method: "select" as const,
			title: "Allow tool: read\ncat secret.txt",
			options: ["Allow reads in /tmp/work for this session", "Always allow reads in /tmp/work", "Approve", "Deny"],
		};
		expect(isApprovalRequest(request)).toBe(true);
		const respond = vi.fn();
		await mount(<ApprovalDialog request={request} onRespond={respond} />);
		const grant = [...document.querySelectorAll("button")].find(b =>
			b.textContent?.includes("Always allow reads in /tmp/work"),
		);
		expect(grant).toBeTruthy();
		await act(async () => {
			grant?.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(respond).toHaveBeenCalledWith({ value: "Always allow reads in /tmp/work" });
	});

	it("responds with 'Approve Once' on always-ask-cached Approve click and does not duplicate it in grant chips", async () => {
		const request = {
			type: "extension_ui_request" as const,
			id: "approval-cached",
			method: "select" as const,
			title: "Allow tool: bash\nls /tmp",
			options: ["Approve Once", "Approve for Session", "Approve Directory: /tmp", "Deny"],
		};
		expect(isApprovalRequest(request)).toBe(true);
		const respond = vi.fn();
		await mount(<ApprovalDialog request={request} onRespond={respond} />);

		const allButtons = [...document.querySelectorAll("button")];
		expect(allButtons.some(b => b.textContent?.trim() === "Approve Once")).toBe(false);
		expect(allButtons.some(b => b.textContent?.trim() === "Approve for Session")).toBe(true);
		expect(allButtons.some(b => b.textContent?.trim() === "Approve Directory: /tmp")).toBe(true);

		const approveBtn = allButtons.find(b => b.textContent?.trim() === "Approve");
		expect(approveBtn).toBeTruthy();
		await act(async () => {
			approveBtn?.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(respond).toHaveBeenCalledWith({ value: "Approve Once" });
	});
	it("focuses the dialog on open and restores the trigger on close", async () => {
		const trigger = document.createElement("button");
		document.body.appendChild(trigger);
		activeElement = trigger;
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeElement = this;
		});

		await mount(
			<Modal open onClose={() => {}} title="Dialog">
				<button type="button">Action</button>
			</Modal>,
		);

		expect(document.querySelector("[role='dialog']")?.contains(activeElement)).toBe(true);
		await render(
			<Modal open={false} onClose={() => {}} title="Dialog">
				<button type="button">Action</button>
			</Modal>,
		);
		expect(activeElement).toBe(trigger);
		trigger.remove();
	});

	it("returns focus to the first trigger after dialogs hand over to each other", async () => {
		const trigger = document.createElement("button");
		document.body.appendChild(trigger);
		activeElement = trigger;
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeElement = this;
		});
		const handOff = (shown: "picker" | "editor" | null) => (
			<>
				<Modal open={shown === "picker"} onClose={() => {}} title="Picker">
					<button type="button">New theme</button>
				</Modal>
				<Modal open={shown === "editor"} onClose={() => {}} title="Editor">
					<button type="button">Cancel</button>
				</Modal>
			</>
		);

		// Picker → editor → picker, each swap in one commit, then the picker closes.
		await mount(handOff("picker"));
		expect(document.querySelector("[aria-label='Picker']")?.contains(activeElement)).toBe(true);
		await render(handOff("editor"));
		expect(document.querySelector("[aria-label='Editor']")?.contains(activeElement)).toBe(true);
		await render(handOff("picker"));
		await render(handOff(null));
		expect(activeElement).toBe(trigger);
		trigger.remove();
	});

	it("closes only the topmost dialog for each Escape press", async () => {
		const closeBottom = vi.fn();
		const closeTop = vi.fn();

		await mount(<StackedDialogs closeBottom={closeBottom} closeTop={closeTop} />);
		await pressEscape();
		expect(closeTop).toHaveBeenCalledTimes(1);
		expect(closeBottom).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Bottom action");

		await pressEscape();
		expect(closeBottom).toHaveBeenCalledTimes(1);
	});

	it("ignores live IME composition but closes on a resolved Escape with legacy keyCode 229", async () => {
		const onClose = vi.fn();
		await mount(
			<Modal open onClose={onClose} title="Dialog">
				<input defaultValue="输入" />
			</Modal>,
		);

		await pressEscape({ isComposing: true, keyCode: 229 });
		expect(onClose).not.toHaveBeenCalled();

		await pressEscape({ keyCode: 229 });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("leaves Escape to an inline editor that owns it, then closes on the next one", async () => {
		// A browser runs the dialog's document capture listener before the editor
		// sees the key; linkedom runs capture after bubbling, so call it directly.
		const captured: EventListener[] = [];
		const add = document.addEventListener.bind(document);
		vi.spyOn(document, "addEventListener").mockImplementation(((
			type: string,
			listener: EventListener,
			options?: boolean | AddEventListenerOptions,
		) => {
			if (type === "keydown" && options === true) captured.push(listener);
			add(type, listener, options);
		}) as typeof document.addEventListener);
		const onClose = vi.fn();
		await mount(
			<Modal open onClose={onClose} title="Dialog">
				<input data-owns-escape="" />
			</Modal>,
		);
		const escapeFrom = (target: unknown) =>
			({
				key: "Escape",
				keyCode: 27,
				isComposing: false,
				target,
				preventDefault() {},
				stopPropagation() {},
				stopImmediatePropagation() {},
			}) as unknown as Event;
		const onKeyDown = captured.at(-1);
		onKeyDown?.(escapeFrom(document.querySelector("input")));
		expect(onClose).not.toHaveBeenCalled();

		onKeyDown?.(escapeFrom(document.querySelector("[role='dialog']")));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("ignores Escape while a custom fullscreen dialog covers it", async () => {
		const onClose = vi.fn();
		await mount(
			<Modal open onClose={onClose} title="Underlay">
				<button type="button">Action</button>
			</Modal>,
		);
		const fullscreen = document.createElement("div");
		fullscreen.setAttribute("role", "dialog");
		document.body.appendChild(fullscreen);

		await pressEscape();
		expect(onClose).not.toHaveBeenCalled();

		fullscreen.remove();
		await pressEscape();
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("renders its overlay on the shared dialog tier above app surfaces and floaters", async () => {
		await mount(
			<Modal onClose={() => {}} open title="Layered">
				<span>body</span>
			</Modal>,
		);
		// Fullscreen windows (z-50) and composer menus (z-[100]) must never paint
		// over a pending prompt — the overlay carries the shared DIALOG_OVERLAY_Z.
		expect(document.querySelector(".omp-dialog-overlay")?.className).toContain(DIALOG_OVERLAY_Z);
	});

	it("fades out with the content it had while open, then unmounts", async () => {
		const close = vi.fn();
		await mount(
			<Modal onClose={close} open title="Delete group">
				<span>3 sessions</span>
			</Modal>,
		);
		// The payload that built this body clears on close, so the tree the parent
		// re-renders is empty. An exit that paints it would flash a blank panel.
		await render(
			<Modal onClose={close} open={false} title="Delete group">
				{null}
			</Modal>,
		);
		const panel = document.querySelector<HTMLElement>(".omp-dialog-panel");
		expect(panel?.textContent).toContain("3 sessions");
		expect(panel?.getAttribute("role")).toBe("presentation");

		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, OVERLAY_EXIT_MS + 20));
		});
		expect(document.querySelector(".omp-dialog-panel")).toBeNull();
	});

	it("closes only an open ContextMenu on first Escape and closes the Modal on second Escape", async () => {
		const closeModal = vi.fn();
		const closeMenu = vi.fn();

		await mount(<ModalWithContextMenu closeMenu={closeMenu} closeModal={closeModal} />);
		expect(document.querySelector('[role="menu"]')).not.toBeNull();
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();

		// First Escape closes ONLY the ContextMenu.
		await pressEscape();
		expect(closeMenu).toHaveBeenCalledTimes(1);
		expect(closeModal).not.toHaveBeenCalled();
		expect(document.querySelector('[role="menu"]')).toBeNull();

		// Second Escape closes the Modal.
		await pressEscape();
		expect(closeModal).toHaveBeenCalledTimes(1);
	});

	it("renders a compact h-10 docked header with context-aware Back to settings / Back to bots / Back to chat", async () => {
		const onClose = vi.fn();
		// Opened from Settings while Bots was underneath.
		useUiStore.setState({
			settingsOpen: true,
			settingsTab: "capabilities",
			botsOpen: true,
		});
		useUiStore.getState().openProviders();
		expect(useUiStore.getState()).toMatchObject({
			providersOpen: true,
			settingsOpen: false,
			botsOpen: false,
			workspaceReturnSettingsTab: "capabilities",
			workspaceReturnBots: true,
		});

		await mount(
			<WorkspacePageContext.Provider value>
				<Modal dockable open onClose={onClose} title="Providers">
					<span>Body</span>
				</Modal>
			</WorkspacePageContext.Provider>,
		);

		const header = document.querySelector(".omp-workspace-page-header");
		expect(header?.className).toContain("h-10");
		expect(header?.className).not.toContain("drag-region");

		const backToSettingsBtn = header?.querySelector(
			'button[aria-label="Back to settings"]',
		) as HTMLButtonElement | null;
		expect(backToSettingsBtn).not.toBeNull();
		expect(backToSettingsBtn?.textContent).toContain("Back to settings");

		await act(async () => {
			backToSettingsBtn?.click();
		});
		expect(onClose).not.toHaveBeenCalled();
		expect(useUiStore.getState()).toMatchObject({
			providersOpen: false,
			workspacePage: null,
			settingsOpen: true,
			settingsTab: "capabilities",
			botsOpen: true,
			workspaceReturnSettingsTab: null,
			workspaceReturnBots: false,
		});

		// Opened directly from Bots.
		await act(async () => {
			useUiStore.setState({ settingsOpen: false, botsOpen: true });
			useUiStore.getState().openProviders();
		});
		await render(
			<WorkspacePageContext.Provider value>
				<Modal dockable open onClose={onClose} title="Providers">
					<span>Body</span>
				</Modal>
			</WorkspacePageContext.Provider>,
		);

		const backToBotsBtn = document.querySelector('button[aria-label="Back to bots"]') as HTMLButtonElement | null;
		expect(backToBotsBtn).not.toBeNull();
		await act(async () => {
			backToBotsBtn?.click();
		});
		expect(useUiStore.getState()).toMatchObject({
			providersOpen: false,
			workspacePage: null,
			botsOpen: true,
			workspaceReturnBots: false,
		});

		// Opened from normal chat: falls back to Back to chat + onClose.
		await act(async () => {
			useUiStore.setState({ settingsOpen: false, botsOpen: false });
			useUiStore.getState().openProviders();
		});
		await render(
			<WorkspacePageContext.Provider value>
				<Modal dockable open onClose={onClose} title="Providers">
					<span>Body</span>
				</Modal>
			</WorkspacePageContext.Provider>,
		);
		const backToChatBtn = document.querySelector('button[aria-label="Back to chat"]') as HTMLButtonElement | null;
		expect(backToChatBtn).not.toBeNull();
		await act(async () => {
			backToChatBtn?.click();
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
