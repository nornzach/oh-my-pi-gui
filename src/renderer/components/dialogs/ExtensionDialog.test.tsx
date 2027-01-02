import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ExtensionUIRequest, ExtensionUIResponse, RpcCommand, RpcResponse } from "../../../shared/rpc-types";
import * as format from "../../lib/format";
import { I18nProvider, translate } from "../../lib/i18n";
import { useAgentPagesStore } from "../../stores/agent-pages";
import { type ExtensionUiStore, readFormDraft, useExtensionUiStore } from "../../stores/extension-ui";
import {
	deleteSessionRuntime,
	sessionRuntimeStore,
	setFocusedSessionRuntime,
} from "../../stores/session-runtime-context";
import { createTabRuntime } from "../../stores/tab-runtime";
import { useTabsStore } from "../../stores/tabs";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { ExtensionActivity } from "../chat/dock/ExtensionActivity";
import { InlineApprovalCard } from "../chat/InlineApprovalCard";
import { InlineAskCard } from "../chat/InlineAskCard";
import { ExtensionDialog } from "./ExtensionDialog";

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

interface TestElement {
	textContent: string | null;
	remove(): void;
	dispatchEvent(event: object): boolean;
}

let container: TestElement;
let root: Root;
let respondExtensionUi: Mock<(response: ExtensionUIResponse) => void>;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(): Promise<void> {
	respondExtensionUi = vi.fn();
	const ompWindow = window as unknown as {
		omp: {
			ui: { respondExtensionUi: typeof respondExtensionUi };
			rpc: { commandForTab: (tabId: string, command: RpcCommand) => Promise<RpcResponse> };
		};
	};
	ompWindow.omp = {
		ui: { respondExtensionUi },
		rpc: {
			commandForTab: vi.fn(
				async (_tabId: string, command: RpcCommand): Promise<RpcResponse> => ({
					type: "response",
					command: command.type,
					success: true,
					data: {},
				}),
			),
		},
	};
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<ExtensionDialog />
				<ExtensionActivity />
			</I18nProvider>,
		);
	});
}

function buttonWithText(text: string): TestElement | undefined {
	const buttons = Array.from(document.querySelectorAll("button")) as unknown as TestElement[];
	return buttons.find(button => button.textContent?.includes(text));
}

async function click(element: TestElement): Promise<void> {
	await act(async () => {
		element.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
	});
	await flush();
}

/** Set a controlled input's value and drive its React onChange contract. */
async function typeInto(element: TestElement, value: string): Promise<void> {
	const record = element as unknown as Record<string, unknown>;
	record.value = value;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	await act(async () => props?.onChange?.({ target: element, currentTarget: element }));
}

async function submit(form: TestElement): Promise<void> {
	await act(async () => {
		form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
	await flush();
}

const PASTE_TITLE = "Paste the authorization code (or full redirect URL):";

async function push(...requests: ExtensionUIRequest[]): Promise<void> {
	await act(async () => {
		for (const request of requests) useExtensionUiStore.getState().pushRequest(request);
	});
	await flush();
}

/** What `login` sends for a paste-code provider: the browser step, then its paste prompt. */
async function showSignIn(): Promise<void> {
	await push(
		{
			type: "extension_ui_request",
			id: "url-1",
			method: "open_url",
			url: "https://claude.ai/oauth/authorize?state=s",
		},
		{
			type: "extension_ui_request",
			id: "code-1",
			method: "input",
			title: PASTE_TITLE,
			authCodeFor: "url-1",
		},
	);
}

const KEY_TITLE = "Paste your DeepSeek API key";

/** What `login` sends for an API-key provider: the page with the key, then the prompt the sign-in waits on. */
async function showKeySignIn(fields: { allowEmpty?: boolean } = {}): Promise<void> {
	await push(
		{
			type: "extension_ui_request",
			id: "url-1",
			method: "open_url",
			url: "https://platform.deepseek.com/api_keys",
			instructions: "Create or copy your API key from the DeepSeek dashboard",
		},
		{
			type: "extension_ui_request",
			id: "key-1",
			method: "input",
			title: KEY_TITLE,
			placeholder: "sk-...",
			loginPromptFor: "url-1",
			...fields,
		},
	);
}

function showAskDialog(): void {
	useExtensionUiStore.getState().pushRequest({
		type: "extension_ui_request",
		id: "ask-1",
		method: "askDialog",
		questions: [
			{
				id: "deploy",
				question: "Where should this deploy?",
				options: [
					{ label: "Staging", description: "Safe environment" },
					{ label: "Production", preview: "Deploys to **all users**." },
				],
				recommended: 0,
			},
		],
	});
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root.unmount();
		});
	}
	container?.remove();
	useExtensionUiStore.getState().clearAll();
	deleteSessionRuntime("tab-bg");
	deleteSessionRuntime("tab-fg");
	setFocusedSessionRuntime(null);
	useUiStore.setState({ askInline: false, approvalInline: false });
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
	document.title = "";
});

describe("ExtensionDialog select", () => {
	it("shows positional descriptions without including them in the returned choice", async () => {
		await mount();
		await act(async () => {
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "select-details",
				method: "select",
				title: "Choose a connection",
				options: ["API key", "Subscription"],
				optionDetails: [{}, { description: "Sign in with your existing subscription" }],
			});
		});
		const apiKey = buttonWithText("API key");
		const subscription = buttonWithText("Subscription");
		if (!apiKey || !subscription) throw new Error("missing connection choices");
		expect(apiKey.textContent).not.toContain("existing subscription");
		expect(subscription.textContent).toContain("Sign in with your existing subscription");
		await click(subscription);
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "select-details",
			value: "Subscription",
		});
	});

	it("focuses the dialog panel rather than option 0 on mount so Spacebar cannot pick option 0", async () => {
		let focused: unknown = null;
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			focused = this;
		});
		await mount();
		await act(async () => {
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "select-focus",
				method: "select",
				title: "Pick an option",
				options: ["First option", "Second option"],
			});
		});
		const dialog = document.querySelector("[role='dialog']");
		expect(focused).toBe(dialog);
		expect(respondExtensionUi).not.toHaveBeenCalled();
	});

	it("focuses the dialog panel rather than Approve in ConfirmDialog on mount", async () => {
		let focused: unknown = null;
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			focused = this;
		});
		await mount();
		await act(async () => {
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "confirm-focus",
				method: "confirm",
				title: "Proceed?",
				message: "Run dangerous operation",
			});
		});
		const dialog = document.querySelector("[role='dialog']");
		expect(focused).toBe(dialog);
		expect(respondExtensionUi).not.toHaveBeenCalled();
	});
});

describe("ExtensionDialog form", () => {
	const spans = (text: string) => [{ text }];
	it("keeps malformed section payloads from crashing the dialog and lets the user cancel", async () => {
		await mount();
		await act(async () => {
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "invalid-form",
				method: "form",
				sections: [{ title: spans("Deploy"), blocks: undefined }],
			} as unknown as ExtensionUIRequest);
		});

		expect(document.querySelector('[role="alert"]')?.textContent).toContain("data was incomplete");
		const cancel = buttonWithText("Cancel");
		if (!cancel) throw new Error("invalid form has no cancel action");
		await click(cancel);
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "invalid-form",
			cancelled: true,
		});
	});

	it("accepts and renders marked spans from parsed form HTML", async () => {
		await mount();
		await act(async () => {
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "marked-form",
				method: "form",
				sections: [
					{
						title: [{ text: "Review " }, { text: "carefully", style: "mark" }],
						blocks: [],
					},
				],
			});
		});

		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(document.querySelector("mark")?.textContent).toBe("carefully");
	});

	const showForm = async () => {
		await act(async () => {
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "form-1",
				method: "form",
				sections: [
					{
						title: spans("Deploy"),
						blocks: [
							{ kind: "text", spans: spans("Where to?"), heading: false },
							{
								kind: "field",
								field: {
									kind: "choice",
									name: "target",
									multi: false,
									select: false,
									other: false,
									label: [],
									required: true,
									options: [
										{ value: "prod", label: spans("Production"), checked: false, disabled: false },
										{ value: "stage", label: spans("Staging"), checked: false, disabled: false },
									],
								},
							},
							{
								kind: "field",
								field: {
									kind: "text",
									name: "api_key",
									type: "password",
									multiline: false,
									label: spans("API key"),
									value: "prefilled",
									placeholder: "",
									required: false,
									rows: 1,
								},
							},
						],
					},
				],
			});
		});
	};
	const submitForm = async () => {
		const form = document.querySelector("form") as unknown as TestElement | null;
		if (!form) throw new Error("missing form");
		await act(async () => {
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
	};

	it("shows every question in one dialog and answers by control name", async () => {
		await mount();
		await showForm();
		const body = () => document.body.textContent ?? "";
		expect(body()).toContain("Where to?");
		expect(body()).toContain("API key");
		const staging = buttonWithText("Staging");
		if (!staging) throw new Error("missing option");
		await click(staging);
		await submitForm();
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "form-1",
			formData: { target: "stage", api_key: "prefilled" },
		});
	});

	it("warns about an unanswered required choice while still submitting the other answers", async () => {
		await mount();
		await showForm();
		expect(document.body.textContent).toContain("Required");
		await submitForm();
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "form-1",
			formData: { api_key: "prefilled" },
		});
	});
});

describe("ExtensionDialog askDialog", () => {
	it("copies the option label and description without selecting or submitting the option", async () => {
		const copy = vi.spyOn(format, "copyText").mockResolvedValue(true);
		await mount();
		await act(async () => showAskDialog());
		const copyButton = buttonWithText("Copy");
		if (!copyButton) throw new Error("missing ask option copy button");
		await click(copyButton);
		expect(copy).toHaveBeenCalledWith("Staging\nSafe environment");
		expect(document.querySelector('[aria-pressed="true"]')).toBeNull();
		expect(respondExtensionUi).not.toHaveBeenCalled();
	});

	it("returns the wire submit discriminator and renders the selected option preview", async () => {
		await mount();
		await act(async () => showAskDialog());

		const production = buttonWithText("Production");
		if (!production) throw new Error("missing Production option");
		await click(production);
		expect(document.body.textContent).toContain("Deploys to all users.");

		const form = document.querySelector("form") as unknown as TestElement | null;
		if (!form) throw new Error("missing ask form");
		await act(async () => {
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		await flush();

		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "ask-1",
			askDialog: {
				kind: "submit",
				results: [
					{
						id: "deploy",
						question: "Where should this deploy?",
						options: ["Staging", "Production"],
						multi: false,
						selectedOptions: ["Production"],
					},
				],
			},
		});
	});

	it("returns the chat redirect discriminator", async () => {
		await mount();
		await act(async () => showAskDialog());

		const chat = buttonWithText("Chat about this");
		if (!chat) throw new Error("missing Chat about this button");
		await click(chat);

		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "ask-1",
			askDialog: { kind: "chat" },
		});
	});
});

describe("ExtensionDialog non-dialog mutations", () => {
	it("shows status in the activity surface and renders widget ANSI without control codes", async () => {
		await mount();
		await act(async () => {
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "status-ansi",
				method: "setStatus",
				statusKey: "mode",
				statusText: "\x1b[38;5;39m●\x1b[39m ponytail: \x1b[1mFULL\x1b[0m",
			});
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "widget-ansi",
				method: "setWidget",
				widgetKey: "progress",
				widgetLines: ["\x1b[32mPASS\x1b[0m"],
			});
		});

		expect(document.body.textContent).toContain("ponytail");
		expect(document.body.textContent).toContain("PASS");
		expect(document.body.textContent).not.toContain("[32m");
	});

	it("fills the composer for set_editor_text and applies extension window titles", async () => {
		await mount();
		let editorDetail: { text?: string; images?: unknown[]; prepend?: boolean } | undefined;
		window.addEventListener(
			"omp:fill-composer",
			(event: Event) => {
				editorDetail = (event as CustomEvent<{ text?: string; images?: unknown[]; prepend?: boolean }>).detail;
			},
			{ once: true },
		);

		await act(async () => {
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "editor-1",
				method: "set_editor_text",
				text: "restored draft",
				images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
				prepend: true,
			});
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "title-1",
				method: "setTitle",
				title: "Extension task",
			});
		});
		await flush();

		expect(editorDetail).toEqual({
			text: "restored draft",
			images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
			prepend: true,
		});
		expect(document.title).toBe("Extension task");
		expect(useExtensionUiStore.getState().pendingRequests).toEqual([]);
	});
});

describe("ExtensionDialog cross-tab requests", () => {
	it("surfaces a blocking request queued in a background tab and clears it from the owning store", async () => {
		createTabRuntime("tab-fg");
		createTabRuntime("tab-bg");
		setFocusedSessionRuntime("tab-fg");
		const bgStore = sessionRuntimeStore<ExtensionUiStore>("tab-bg", "extensionUi");
		if (!bgStore) throw new Error("missing background extensionUi store");

		await mount();
		await act(async () => {
			bgStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "bg-confirm",
				method: "confirm",
				title: "Background approval",
				message: "Allow the background agent?",
			});
		});
		await flush();

		// The dialog renders globally even though the request lives in the
		// non-focused tab's store.
		expect(document.body.textContent).toContain("Allow the background agent?");
		const approve = buttonWithText("Approve");
		if (!approve) throw new Error("missing Approve button");
		await click(approve);

		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "bg-confirm",
			confirmed: true,
		});
		expect(bgStore.getState().pendingRequests).toEqual([]);
	});

	it("does not fill the focused composer for a background tab's set_editor_text", async () => {
		createTabRuntime("tab-fg");
		createTabRuntime("tab-bg");
		setFocusedSessionRuntime("tab-fg");
		const bgStore = sessionRuntimeStore<ExtensionUiStore>("tab-bg", "extensionUi");
		if (!bgStore) throw new Error("missing background extensionUi store");

		await mount();
		let editorFired = false;
		window.addEventListener("omp:fill-composer", () => {
			editorFired = true;
		});

		await act(async () => {
			bgStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "bg-editor",
				method: "set_editor_text",
				text: "dropped prompt from background tab",
			});
		});
		await flush();

		// The request stays queued in its own tab until that tab is focused —
		// consuming it here would drop the text into the wrong composer.
		expect(editorFired).toBe(false);
		expect(bgStore.getState().pendingRequests.map(request => request.id)).toEqual(["bg-editor"]);
	});
});

describe("ExtensionDialog sign-in browser step", () => {
	it("takes a pasted code inside the browser dialog instead of a second dialog after it", async () => {
		await mount();
		await showSignIn();

		// One dialog, nothing to confirm: the paste prompt is not queued behind a Done.
		expect(document.body.textContent).not.toContain(PASTE_TITLE);
		expect(buttonWithText("Done")).toBeUndefined();

		const toggle = buttonWithText("Paste the code");
		if (!toggle) throw new Error("paste toggle missing");
		await click(toggle);
		await typeInto(document.querySelector("input") as unknown as TestElement, " pasted-code#s ");
		await submit(document.querySelector("form") as unknown as TestElement);

		expect(respondExtensionUi.mock.calls).toEqual([
			[{ type: "extension_ui_response", id: "code-1", value: "pasted-code#s" }],
		]);
		expect(buttonWithText("Checking")).toBeDefined();

		// The agent could not use the value and asks again in the same dialog.
		await push({
			type: "extension_ui_request",
			id: "code-2",
			method: "input",
			title: PASTE_TITLE,
			authCodeFor: "url-1",
		});
		expect(document.body.textContent).toContain("That code didn't work");
		expect(buttonWithText("Use Code")).toBeDefined();

		// Signed in: the agent closes both requests and the dialog goes away.
		await push(
			{ type: "extension_ui_request", id: "close-1", method: "cancel", targetId: "code-2" },
			{ type: "extension_ui_request", id: "close-2", method: "cancel", targetId: "url-1" },
		);
		expect(document.querySelector("form")).toBeNull();
		expect(buttonWithText("Open in Browser")).toBeUndefined();
	});

	it("cancels the paste prompt with the browser step so it never opens on its own", async () => {
		await mount();
		await showSignIn();

		const cancel = buttonWithText("Cancel");
		if (!cancel) throw new Error("cancel button missing");
		await click(cancel);

		expect(
			respondExtensionUi.mock.calls.map(([response]) => response).sort((a, b) => a.id.localeCompare(b.id)),
		).toEqual([
			{ type: "extension_ui_response", id: "code-1", cancelled: true },
			{ type: "extension_ui_response", id: "url-1", cancelled: true },
		]);
		expect(document.body.textContent).not.toContain(PASTE_TITLE);
	});

	it("shows a paste prompt on its own once its browser dialog is gone", async () => {
		await mount();
		await push({
			type: "extension_ui_request",
			id: "code-1",
			method: "input",
			title: PASTE_TITLE,
			authCodeFor: "url-gone",
		});

		expect(document.body.textContent).toContain(PASTE_TITLE);
	});

	it("asks for an API key inside the sign-in dialog instead of queueing it behind that dialog", async () => {
		await mount();
		await showKeySignIn();

		// Open from the start and masked: nothing in the browser can finish this sign-in.
		expect(document.body.textContent).toContain(KEY_TITLE);
		expect(document.querySelector("input")?.getAttribute("type")).toBe("password");
		await click(document.querySelector('button[aria-label="Reveal value"]') as unknown as TestElement);
		expect(document.querySelector("input")?.getAttribute("type")).toBe("text");

		await typeInto(document.querySelector("input") as unknown as TestElement, " sk-test ");
		await submit(document.querySelector("form") as unknown as TestElement);

		expect(respondExtensionUi.mock.calls).toEqual([
			[{ type: "extension_ui_response", id: "key-1", value: "sk-test" }],
		]);
		expect(buttonWithText("Checking")).toBeDefined();

		// Signed in: the agent closes the browser step and the dialog goes away.
		await push({ type: "extension_ui_request", id: "close-1", method: "cancel", targetId: "url-1" });
		expect(document.querySelector("form")).toBeNull();
	});

	it("moves on to the sign-in's next question without calling the last answer wrong", async () => {
		await mount();
		await showKeySignIn();
		await typeInto(document.querySelector("input") as unknown as TestElement, "token");
		await submit(document.querySelector("form") as unknown as TestElement);

		await push({
			type: "extension_ui_request",
			id: "account-1",
			method: "input",
			title: "Enter your Cloudflare account ID",
			loginPromptFor: "url-1",
		});

		expect(document.body.textContent).toContain("Enter your Cloudflare account ID");
		expect(document.body.textContent).not.toContain("didn't work");
		expect(buttonWithText("Continue")).toBeDefined();
	});

	it.each([
		["refuses a blank key", false, []],
		["sends a blank answer the sign-in allows", true, [[{ type: "extension_ui_response", id: "key-1", value: "" }]]],
	])("%s", async (_name, allowEmpty, expected) => {
		await mount();
		await showKeySignIn({ allowEmpty });

		await submit(document.querySelector("form") as unknown as TestElement);

		expect(respondExtensionUi.mock.calls).toEqual(expected);
	});
});

describe("ExtensionDialog inline ask (#74)", () => {
	const spans = (text: string) => [{ text }];
	const formRequest = (id: string, name = "api_key", label = "API key", value = ""): ExtensionUIRequest => ({
		type: "extension_ui_request",
		id,
		method: "form",
		sections: [
			{
				title: spans("Deploy"),
				blocks: [
					{
						kind: "field",
						field: {
							kind: "text",
							name,
							type: "text",
							multiline: false,
							label: spans(label),
							value,
							placeholder: "",
							required: false,
							rows: 1,
						},
					},
				],
			},
		],
	});
	let inlineRoot: Root | null = null;
	let inlineHost: TestElement | null = null;
	const mountInlineCard = async () => {
		inlineHost = document.createElement("div") as unknown as TestElement;
		document.body.appendChild(inlineHost as never);
		const cardRoot = createRoot(inlineHost as unknown as Element);
		inlineRoot = cardRoot;
		await act(async () => {
			cardRoot.render(
				<I18nProvider>
					<InlineAskCard />
				</I18nProvider>,
			);
		});
		await flush();
	};
	const unmountInlineCard = async () => {
		if (inlineRoot) await act(async () => inlineRoot?.unmount());
		inlineHost?.remove();
		inlineRoot = null;
		inlineHost = null;
	};
	const apiKeyInput = () => document.querySelector("form input") as unknown as TestElement | null;
	afterEach(async () => {
		await unmountInlineCard();
		await act(async () => {
			useUiStore.getState().returnToConversation();
			useAgentPagesStore.getState().reset();
			useTabsStore.setState({ activeTabId: null });
		});
	});

	it("renders the focused tab's form in the transcript card instead of a modal", async () => {
		await mount();
		await mountInlineCard();
		await act(async () => {
			useUiStore.setState({ askInline: true });
		});
		await push(formRequest("form-inline"));

		expect(document.querySelector("[data-inline-ask]")).not.toBeNull();
		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();
		expect(document.body.textContent).toContain("API key");
	});

	it("answers from the inline card and closes it", async () => {
		await mount();
		await mountInlineCard();
		await act(async () => {
			useUiStore.setState({ askInline: true });
		});
		await push(formRequest("form-inline"));

		const input = apiKeyInput();
		if (!input) throw new Error("missing inline input");
		await typeInto(input, "sk-inline");
		await submit(document.querySelector("[data-inline-ask] form") as unknown as TestElement);

		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "form-inline",
			formData: { api_key: "sk-inline" },
		});
		expect(document.querySelector("[data-inline-ask]")).toBeNull();
	});

	it("submits each queued request with its own draft and defaults", async () => {
		await mount();
		await mountInlineCard();
		await act(async () => useUiStore.setState({ askInline: true }));
		await push(formRequest("region", "region", "Region"), formRequest("branch", "branch", "Branch", "main"));

		const firstInput = apiKeyInput();
		if (!firstInput) throw new Error("missing first form");
		await typeInto(firstInput, "singapore");
		await submit(document.querySelector("[data-inline-ask] form") as unknown as TestElement);
		await submit(document.querySelector("[data-inline-ask] form") as unknown as TestElement);

		expect(respondExtensionUi.mock.calls).toEqual([
			[{ type: "extension_ui_response", id: "region", formData: { region: "singapore" } }],
			[{ type: "extension_ui_response", id: "branch", formData: { branch: "main" } }],
		]);
	});

	it("keeps a follow-up ask inline after answering the first ask (#78)", async () => {
		await mount();
		await mountInlineCard();
		await act(async () => useUiStore.setState({ askInline: true }));
		await push(formRequest("ask-1", "step1", "First question"));

		expect(document.querySelector("[data-inline-ask]")).not.toBeNull();
		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();
		const firstInput = apiKeyInput();
		if (!firstInput) throw new Error("missing first inline input");
		await typeInto(firstInput, "one");
		await submit(document.querySelector("[data-inline-ask] form") as unknown as TestElement);

		// A derived second ask arrives right after the first completes: must stay inline, never pop a modal.
		await push(formRequest("ask-2", "step2", "Follow-up question"));
		expect(document.querySelector("[data-inline-ask]")).not.toBeNull();
		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();
		expect(document.body.textContent).toContain("Follow-up question");

		const secondInput = apiKeyInput();
		if (!secondInput) throw new Error("missing second inline input");
		await typeInto(secondInput, "two");
		await submit(document.querySelector("[data-inline-ask] form") as unknown as TestElement);

		expect(respondExtensionUi.mock.calls).toEqual([
			[{ type: "extension_ui_response", id: "ask-1", formData: { step1: "one" } }],
			[{ type: "extension_ui_response", id: "ask-2", formData: { step2: "two" } }],
		]);
	});

	it("keeps ask and askDialog requests inline when askInline is enabled (#78)", async () => {
		await mount();
		await mountInlineCard();
		await act(async () => useUiStore.setState({ askInline: true }));
		await push({
			type: "extension_ui_request",
			id: "ask-q1",
			method: "ask",
			questions: [
				{ id: "env", question: "Target environment?", options: [{ label: "Staging" }, { label: "Prod" }] },
			],
		});

		expect(document.querySelector("[data-inline-ask]")).not.toBeNull();
		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();
		expect(document.body.textContent).toContain("Target environment?");
	});

	it("keeps a background tab's ask parked inline without popping a modal over another session (#78)", async () => {
		createTabRuntime("tab-fg");
		createTabRuntime("tab-bg");
		setFocusedSessionRuntime("tab-fg");
		await mount();
		await mountInlineCard();
		await act(async () => {
			useUiStore.setState({ askInline: true });
			sessionRuntimeStore<ExtensionUiStore>("tab-bg", "extensionUi")?.getState().pushRequest(formRequest("form-bg"));
		});
		await flush();

		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();
		expect(document.querySelector("[data-inline-ask]")).toBeNull();
		// A non-ask blocking request in the background tab still surfaces as a modal without being blocked by the inline ask.
		await act(async () => {
			sessionRuntimeStore<ExtensionUiStore>("tab-bg", "extensionUi")?.getState().pushRequest({
				type: "extension_ui_request",
				id: "confirm-bg",
				method: "confirm",
				title: "Delete file?",
				message: "Confirm delete",
			});
		});
		await flush();
		expect(document.querySelector(".omp-dialog-overlay")).not.toBeNull();
	});

	it.each([
		["an agent page", () => useAgentPagesStore.getState().open("tab-fg", "agent-1")],
		["a workspace page", () => useUiStore.getState().openTasksPage()],
	])("does not pop a modal while %s is open when askInline is enabled (#78)", async (_name, openPage) => {
		await mount();
		await mountInlineCard();
		await act(async () => {
			useTabsStore.setState({ activeTabId: "tab-fg" });
			useUiStore.setState({ askInline: true });
			openPage();
		});
		await push(formRequest("hidden-conversation"));

		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();
	});

	it("keeps typed answers when the surface switches between modal and inline", async () => {
		await mount();
		await mountInlineCard();
		await push(formRequest("form-draft"));

		const modalInput = apiKeyInput();
		if (!modalInput) throw new Error("missing modal input");
		await typeInto(modalInput, "sk-kept");

		await act(async () => {
			useUiStore.setState({ askInline: true });
		});
		await flush();
		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();
		expect((apiKeyInput() as unknown as { value: string } | null)?.value).toBe("sk-kept");

		await act(async () => {
			useUiStore.setState({ askInline: false, approvalInline: false });
		});
		await flush();
		expect((apiKeyInput() as unknown as { value: string } | null)?.value).toBe("sk-kept");
	});

	it("renders multi-line select titles as heading plus full body so text-tool-call consent warnings are visible", async () => {
		await mount();
		await push({
			type: "extension_ui_request",
			id: "select-multiline",
			method: "select",
			title: "Dangerously enable in-band text tool calls?\n\nollama/qwen tried to run:\n  bash\n    command: rm -rf /tmp/demo",
			options: ["Keep off (recommended)", "Dangerously enable for this model (saved)"],
		});
		const text = document.body.textContent ?? "";
		expect(text).toContain("Dangerously enable in-band text tool calls?");
		expect(text).toContain("ollama/qwen tried to run:");
		expect(text).toContain("command: rm -rf /tmp/demo");
		const keepOffBtn = buttonWithText("Keep off (recommended)");
		expect(keepOffBtn).toBeDefined();
		await click(keepOffBtn!);
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "select-multiline",
			value: "Keep off (recommended)",
		});
	});
});

describe("InlineApprovalCard (#125)", () => {
	async function mountInlineApproval(): Promise<void> {
		const inlineHost = document.createElement("div") as unknown as TestElement;
		document.body.appendChild(inlineHost as never);
		const inlineRoot = createRoot(inlineHost as unknown as Element);
		const previousRoot = root;
		const previousContainer = container;
		// Keep cleanup automatic by wrapping both roots inside the main mount.
		await act(async () => {
			previousRoot.unmount();
		});
		previousContainer.remove();
		container = inlineHost;
		root = inlineRoot;
		await act(async () => {
			root.render(
				<I18nProvider>
					<ExtensionDialog />
					<InlineApprovalCard />
				</I18nProvider>,
			);
		});
	}

	function bashApprovalRequest(id: string): ExtensionUIRequest {
		return {
			type: "extension_ui_request",
			id,
			method: "select",
			title: "Allow tool: bash\ncommand: git status",
			options: ["Approve", "Deny"],
		};
	}

	it("renders tool and Bash pattern approvals inline in chat without popping a blocking modal (#125)", async () => {
		await mount();
		await mountInlineApproval();
		await act(async () => useUiStore.setState({ approvalInline: true }));
		await push(bashApprovalRequest("appr-inline-1"));

		expect(document.querySelector("[data-inline-approval]")).not.toBeNull();
		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();
		expect(document.body.textContent).toContain("git status");

		const approveBtn = buttonWithText("Approve");
		expect(approveBtn).toBeDefined();
		await click(approveBtn!);
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "appr-inline-1",
			value: "Approve",
		});
	});

	it("does not pop a blocking approval modal over Settings or background tabs when approvalInline is enabled (#125)", async () => {
		createTabRuntime("tab-fg");
		createTabRuntime("tab-bg");
		setFocusedSessionRuntime("tab-fg");
		await mount();
		await mountInlineApproval();
		await act(async () => {
			useUiStore.setState({ approvalInline: true });
			useUiStore.getState().openSettings();
			sessionRuntimeStore<ExtensionUiStore>("tab-bg", "extensionUi")
				?.getState()
				.pushRequest(bashApprovalRequest("appr-bg-1"));
		});
		await flush();

		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();
		expect(document.querySelector("[data-inline-approval]")).toBeNull();

		// Switching approvalInline off surfaces the pending approval as a modal immediately.
		await act(async () => {
			useUiStore.setState({ approvalInline: false });
		});
		await flush();
		expect(document.querySelector(".omp-dialog-overlay")).not.toBeNull();
		useUiStore.getState().closeSettings();
	});

	it("resets savingRule on the next inline approval so Escape-to-deny keeps working after saving a Bash rule (#125)", async () => {
		await mount();
		const rpcObj = (window as unknown as { omp: { rpc: Record<string, unknown> } }).omp.rpc;
		rpcObj.getSettings = vi.fn(async () => ({ type: "response", command: "get_settings", success: true, data: {} }));
		rpcObj.setSetting = vi.fn(async () => ({ type: "response", command: "set_setting", success: true, data: {} }));
		await mountInlineApproval();
		await act(async () => useUiStore.setState({ approvalInline: true }));
		await push(bashApprovalRequest("appr-rule-1"), bashApprovalRequest("appr-rule-2"));
		await flush();

		const alwaysAllowBtn = buttonWithText("Always allow");
		expect(alwaysAllowBtn).toBeDefined();
		await click(alwaysAllowBtn!);
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "appr-rule-1",
			value: "Approve",
		});

		// Second approval is now active; focusing inside it and pressing Escape must deny it.
		const card = document.querySelector("[data-inline-approval]") as unknown as HTMLElement | null;
		expect(card).not.toBeNull();
		const denyBtn = buttonWithText("Deny");
		expect(denyBtn).toBeDefined();
		Object.defineProperty(document, "activeElement", { configurable: true, value: denyBtn });
		await act(async () => {
			const esc = new Event("keydown", { bubbles: true, cancelable: true }) as unknown as { key: string };
			esc.key = "Escape";
			document.dispatchEvent(esc as unknown as Event);
		});
		await flush();
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "appr-rule-2",
			value: "Deny",
		});
	});
});

describe("ExtensionDialog safety & double-submit guards", () => {
	it("answers a confirm dialog only once when Approve is clicked twice rapidly", async () => {
		await mount();
		await push({
			type: "extension_ui_request",
			id: "confirm-once",
			method: "confirm",
			title: "Confirm?",
			message: "Run action",
		});
		const approve = buttonWithText("Approve")!;
		await act(async () => {
			approve.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			approve.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		await flush();
		expect(respondExtensionUi).toHaveBeenCalledTimes(1);
	});

	it("disables Open in Browser for non-http(s) URLs and catches openExternal rejection", async () => {
		const openExternal = vi.fn(async () => {
			throw new Error("browser launch failed");
		});
		await mount();
		(window as unknown as { omp: { system?: { openExternal: typeof openExternal } } }).omp.system = {
			openExternal,
		};

		await push({
			type: "extension_ui_request",
			id: "unsafe-url",
			method: "open_url",
			url: "javascript:alert(1)",
		});
		const unsafeBtn = buttonWithText("Open in Browser") as unknown as HTMLButtonElement | undefined;
		expect(unsafeBtn?.disabled).toBe(true);
		await click(unsafeBtn as unknown as TestElement);
		expect(openExternal).not.toHaveBeenCalled();

		await push({ type: "extension_ui_request", id: "cancel-unsafe", method: "cancel", targetId: "unsafe-url" });
		await push({
			type: "extension_ui_request",
			id: "safe-url",
			method: "open_url",
			url: "https://example.com/auth",
		});
		const safeBtn = buttonWithText("Open in Browser")!;
		await click(safeBtn);
		expect(openExternal).toHaveBeenCalledWith("https://example.com/auth");
		expect(useToastStore.getState().toasts.some(item => item.message?.includes("browser launch failed"))).toBe(true);
	});

	it("forgets saved FormDialog draft when closed via the Modal close button", async () => {
		await mount();
		await push({
			type: "extension_ui_request",
			id: "form-close-draft",
			method: "form",
			sections: [
				{
					title: [{ text: "Setup" }],
					blocks: [
						{
							kind: "field",
							field: {
								kind: "text",
								name: "token",
								type: "text",
								multiline: false,
								label: [{ text: "Token" }],
								value: "",
								placeholder: "",
								required: false,
								rows: 1,
							},
						},
					],
				},
			],
		});
		const input = document.querySelector("form input") as unknown as TestElement;
		await typeInto(input, "secret-draft");
		expect(readFormDraft("form-close-draft")).toBeDefined();

		const closeBtn = document.querySelector('button[aria-label="Close"]') as unknown as TestElement;
		await click(closeBtn);
		expect(readFormDraft("form-close-draft")).toBeUndefined();
	});

	it("masks secret input dialogs and supports reveal toggle (#155)", async () => {
		await mount();
		await push({
			type: "extension_ui_request",
			id: "secret-input-1",
			method: "input",
			title: "Paste your API key",
			placeholder: "ksk_...",
			secret: true,
		});

		const inputEl = document.querySelector("form input") as HTMLInputElement;
		expect(inputEl.getAttribute("type")).toBe("password");

		const revealBtn = document.querySelector(
			`button[aria-label="${translate("common.revealValue")}"]`,
		) as unknown as TestElement | null;
		expect(revealBtn).not.toBeNull();
		await click(revealBtn!);
		expect(inputEl.getAttribute("type")).toBe("text");

		await typeInto(inputEl as unknown as TestElement, "ksk_secret_123");
		await submit(document.querySelector("form") as unknown as TestElement);
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "secret-input-1",
			value: "ksk_secret_123",
		});
	});
});

describe("ExtensionDialog global deadline enforcement & persistent inline countdown (UX-B06)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("auto-cancels background-tab timed inline approval and inline form requests even when inline cards are unmounted", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		createTabRuntime("tab-fg");
		createTabRuntime("tab-bg");
		setFocusedSessionRuntime("tab-fg");
		const bgStore = sessionRuntimeStore<ExtensionUiStore>("tab-bg", "extensionUi");
		if (!bgStore) throw new Error("missing background store");

		respondExtensionUi = vi.fn();
		const ompWindow = window as unknown as {
			omp: {
				ui: { respondExtensionUi: typeof respondExtensionUi };
				rpc: { commandForTab: (tabId: string, command: RpcCommand) => Promise<RpcResponse> };
			};
		};
		ompWindow.omp = {
			ui: { respondExtensionUi },
			rpc: {
				commandForTab: vi.fn(
					async (_tabId: string, command: RpcCommand): Promise<RpcResponse> => ({
						type: "response",
						command: command.type,
						success: true,
						data: {},
					}),
				),
			},
		};

		container = document.createElement("div") as unknown as TestElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			useUiStore.setState({ askInline: true, approvalInline: true });
			root.render(
				<I18nProvider>
					<ExtensionDialog />
				</I18nProvider>,
			);
		});

		await act(async () => {
			bgStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "bg-inline-form",
				method: "form",
				sections: [{ title: [{ text: "Setup" }], blocks: [] }],
				timeout: 3000,
			});
			bgStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "bg-inline-approval",
				method: "select",
				title: "Allow tool: bash\ncommand: ls",
				options: ["Approve", "Deny"],
				timeout: 5000,
			});
		});

		// Inline-suppressed requests never open a modal, yet ExtensionDialog still enforces their deadlines.
		expect(document.querySelector(".omp-dialog-overlay")).toBeNull();

		await act(async () => {
			vi.advanceTimersByTime(3000);
		});
		expect(respondExtensionUi).toHaveBeenCalledTimes(1);
		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "bg-inline-form",
			cancelled: true,
			timedOut: true,
		});

		await act(async () => {
			vi.advanceTimersByTime(2000);
		});
		expect(respondExtensionUi).toHaveBeenCalledTimes(2);
		expect(respondExtensionUi).toHaveBeenLastCalledWith({
			type: "extension_ui_response",
			id: "bg-inline-approval",
			cancelled: true,
			timedOut: true,
		});
		expect(bgStore.getState().pendingRequests).toEqual([]);
	});

	it("preserves remaining countdown from receivedAt across InlineApprovalCard / InlineAskCard remounts and avoids duplicate timeout responses", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		respondExtensionUi = vi.fn();
		const ompWindow = window as unknown as {
			omp: {
				ui: { respondExtensionUi: typeof respondExtensionUi };
				rpc: { commandForTab: (tabId: string, command: RpcCommand) => Promise<RpcResponse> };
			};
		};
		ompWindow.omp = {
			ui: { respondExtensionUi },
			rpc: {
				commandForTab: vi.fn(
					async (_tabId: string, command: RpcCommand): Promise<RpcResponse> => ({
						type: "response",
						command: command.type,
						success: true,
						data: {},
					}),
				),
			},
		};

		container = document.createElement("div") as unknown as TestElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		const renderTree = async (showInlineCards: boolean) => {
			await act(async () => {
				root.render(
					<I18nProvider>
						<ExtensionDialog />
						{showInlineCards && (
							<>
								<InlineApprovalCard />
								<InlineAskCard />
							</>
						)}
					</I18nProvider>,
				);
			});
		};

		await act(async () => {
			useUiStore.setState({ askInline: true, approvalInline: true });
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "remount-approval",
				method: "select",
				title: "Allow tool: bash\ncommand: pwd",
				options: ["Approve", "Deny"],
				timeout: 10_000,
			});
			useExtensionUiStore.getState().pushRequest({
				type: "extension_ui_request",
				id: "remount-ask",
				method: "form",
				sections: [{ title: [{ text: "Q" }], blocks: [] }],
				timeout: 10_000,
			});
		});

		await renderTree(true);
		expect(document.querySelector("[data-inline-approval]")?.textContent).toContain("10s");
		expect(document.querySelector("[data-inline-ask]")?.textContent).toContain("10s");

		// Simulate switching tabs away (inline cards unmount) for 4 seconds, then returning.
		await renderTree(false);
		await act(async () => {
			vi.advanceTimersByTime(4_000);
		});
		await renderTree(true);

		expect(document.querySelector("[data-inline-approval]")?.textContent).toContain("6s");
		expect(document.querySelector("[data-inline-ask]")?.textContent).toContain("6s");
		expect(respondExtensionUi).not.toHaveBeenCalled();

		// Advance past remaining 6 seconds: each request must auto-cancel ONCE (never double-sent).
		await act(async () => {
			vi.advanceTimersByTime(6_500);
		});
		expect(respondExtensionUi).toHaveBeenCalledTimes(2);
		expect(respondExtensionUi.mock.calls.map(([res]) => res).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
			{ type: "extension_ui_response", id: "remount-approval", cancelled: true, timedOut: true },
			{ type: "extension_ui_response", id: "remount-ask", cancelled: true, timedOut: true },
		]);
	});
});
