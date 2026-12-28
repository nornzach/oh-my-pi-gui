import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotProfile } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { type CreateBotPayload, useBotHostStore } from "../../stores/bot-host";
import { useModelStore } from "../../stores/model";
import { CreateBotDialog } from "./CreateBotDialog";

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
const initialModelState = useModelStore.getState();
let container: HTMLDivElement;
let root: Root | null = null;

function makeBot(id = "bot-created"): BotProfile {
	const now = Date.now();
	return {
		id,
		name: "Created",
		avatar: "CR",
		instructions: "",
		model: "",
		engine: "omp",
		status: "ready",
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

async function click(element: Element | null): Promise<void> {
	if (!element) throw new Error("Expected clickable element");
	await act(async () => element.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
}

async function setControlValue(
	element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null,
	value: string,
): Promise<void> {
	if (!element) throw new Error("Expected form control");
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	if (element.tagName === "SELECT") {
		for (const option of element.querySelectorAll("option")) {
			(option as HTMLOptionElement).selected = (option as HTMLOptionElement).value === value;
		}
		await act(async () => props?.onChange?.({ target: { value }, currentTarget: { value } }));
		return;
	}
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
	descriptor?.set?.call(element, value);
	await act(async () => props?.onChange?.({ target: element, currentTarget: element }));
}

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	container?.remove();
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	useModelStore.setState(initialModelState, true);
	vi.restoreAllMocks();
});

describe("CreateBotDialog", () => {
	it("prevents rapid double-submit and ignores stale async completion after close and reopen", async () => {
		const pending = Promise.withResolvers<BotProfile>();
		const createBot = vi.fn(() => pending.promise);
		const onClose = vi.fn();

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			createBot,
		});

		await mount(<CreateBotDialog open onClose={onClose} />);

		const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Research assistant"]');
		await setControlValue(nameInput, "Scout");

		const form = nameInput?.closest("form");
		expect(form).not.toBeNull();
		// Fire two synchronous submits before React re-renders.
		await act(async () => {
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createBot).toHaveBeenCalledTimes(1);

		// Close and reopen while the first createBot call is still in-flight.
		await rerender(<CreateBotDialog open={false} onClose={onClose} />);
		await rerender(<CreateBotDialog open onClose={onClose} />);

		// Reopened dialog must not be stuck submitting and must NOT be closed when the stale request settles.
		await act(async () => {
			pending.resolve(makeBot("stale-bot"));
			await pending.promise;
		});
		expect(onClose).not.toHaveBeenCalled();

		const freshInput = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Research assistant"]');
		expect(freshInput?.value).toBe("");
		await setControlValue(freshInput, "FreshBot");
		const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]');
		expect(submitBtn?.disabled).toBe(false);
	});

	it("supports ModelValueSelect custom model IDs without leaking local models on remote hosts and updates preset names", async () => {
		const createBot = vi.fn(async () => makeBot());
		const onClose = vi.fn();

		useModelStore.setState({
			availableModels: [{ provider: "local-only", id: "should-not-leak", name: "Local Only" }],
		});
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			hostBackend: "native",
			connectionState: "connected",
			connected: true,
			remoteModels: [],
			remoteModelsLoaded: true,
			loadRemoteModels: vi.fn(async () => []),
			createBot,
		});

		await mount(<CreateBotDialog open onClose={onClose} />);

		// Switching between presets replaces default preset name ("Pulse" -> "Forge") but preserves custom user name.
		const analystBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b =>
			b.textContent?.includes("Intelligence Analyst"),
		);
		const engineerBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b =>
			b.textContent?.includes("Engineering Specialist"),
		);
		await click(analystBtn ?? null);
		const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Research assistant"]')!;
		expect(nameInput.value).toBe("Pulse");

		await click(engineerBtn ?? null);
		expect(nameInput.value).toBe("Forge");

		await setControlValue(nameInput, "CustomBot");
		await click(analystBtn ?? null);
		expect(nameInput.value).toBe("CustomBot");

		// Open ModelValueSelect dropdown: remote empty candidates must NOT leak local sidecar models.
		const modelTrigger = document.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
		expect(modelTrigger).not.toBeNull();
		await click(modelTrigger);
		const listbox = document.querySelector('[role="listbox"]');
		expect(listbox).not.toBeNull();
		expect(listbox?.textContent).not.toContain("local-only/should-not-leak");

		// Typing a custom model ID into the searchable dropdown lets the user commit it cleanly.
		const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]');
		expect(searchInput).not.toBeNull();
		await setControlValue(searchInput, "anthropic/claude-sonnet-4");
		const useCustomBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"] button')].find(b =>
			b.textContent?.includes("anthropic/claude-sonnet-4"),
		);
		expect(useCustomBtn).toBeDefined();
		await click(useCustomBtn ?? null);
		expect(modelTrigger?.textContent).toContain("anthropic/claude-sonnet-4");

		const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		expect(submitBtn.disabled).toBe(false);

		await act(async () => {
			nameInput.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createBot).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "CustomBot",
				model: "anthropic/claude-sonnet-4",
			}),
		);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("blocks submit with an alert when remote host disconnects and omits Docker/crossInstance fields appropriately", async () => {
		const createBot = vi.fn(async (_payload: CreateBotPayload) => makeBot());

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			hostBackend: "docker",
			connectionState: "disconnected",
			connected: false,
			createBot,
		});

		await mount(<CreateBotDialog open onClose={vi.fn()} />);

		const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Research assistant"]');
		await setControlValue(nameInput, "DockerBot");

		const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		expect(submitBtn.disabled).toBe(true);
		expect(document.querySelector('[role="alert"]')?.textContent).toContain("Not connected");

		// Reconnect in local mode -> Docker fields disappear, crossInstance is sent.
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "local",
				hostBackend: "local",
				connectionState: "connected",
				connected: true,
			});
		});
		expect(document.querySelector('select[aria-label="Resource Quota"]')).toBeNull();
		expect(submitBtn.disabled).toBe(false);
		await act(async () => {
			nameInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		const payload = createBot.mock.calls[0]?.[0];
		expect(payload).toBeDefined();
		expect(payload?.crossInstance).toBe(false);
		expect(payload?.containerProfile).toBeUndefined();
		expect(payload?.containerCpus).toBeUndefined();
	});

	it("displays remoteModelsError instead of modelsEmpty and supports retrying loadRemoteModels", async () => {
		const loadRemoteModels = vi.fn(async () => []);
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			hostBackend: "native",
			connectionState: "connected",
			connected: true,
			remoteModels: [],
			remoteModelsLoaded: true,
			remoteModelsError: "HTTP 502: Upstream model catalog timeout",
			loadRemoteModels,
		});

		await mount(<CreateBotDialog open onClose={vi.fn()} />);

		const alertEl = document.querySelector('[role="alert"]');
		expect(alertEl?.textContent).toContain("HTTP 502: Upstream model catalog timeout");
		const retryBtn = [...(alertEl?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			b => b.textContent?.trim() === "Retry",
		);
		expect(retryBtn).toBeDefined();
		loadRemoteModels.mockClear();
		await click(retryBtn ?? null);
		expect(loadRemoteModels).toHaveBeenCalledTimes(1);

		// Opening the model picker also surfaces the error and retry button inside the listbox.
		const modelTrigger = document.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
		await click(modelTrigger);
		const listbox = document.querySelector('[role="listbox"]');
		expect(listbox?.textContent).toContain("HTTP 502: Upstream model catalog timeout");
		expect(listbox?.textContent).not.toContain("No models available");
	});

	it("includes the 4 executive specialist presets and defaults researcher to quarantined trustZone", async () => {
		const createBot = vi.fn(async () => ({ ...makeBot("bot-scout"), trustZone: "quarantined" as const }));
		const onClose = vi.fn();

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			createBot,
		});

		await mount(<CreateBotDialog open onClose={onClose} />);

		expect(document.querySelector('[data-bot-preset="researcher"]')).not.toBeNull();
		expect(document.querySelector('[data-bot-preset="prototyper"]')).not.toBeNull();
		expect(document.querySelector('[data-bot-preset="code_watcher"]')).not.toBeNull();
		expect(document.querySelector('[data-bot-preset="archivist"]')).not.toBeNull();

		const researcherBtn = document.querySelector<HTMLButtonElement>('[data-bot-preset="researcher"]');
		await click(researcherBtn);

		const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Research assistant"]')!;
		expect(nameInput.value).toBe("Scout");

		const trustZoneSelect = document.querySelector<HTMLSelectElement>("[data-bot-create-trust-zone]");
		expect(trustZoneSelect?.value).toBe("quarantined");

		await act(async () => {
			nameInput.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createBot).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "Scout",
				trustZone: "quarantined",
			}),
		);
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
