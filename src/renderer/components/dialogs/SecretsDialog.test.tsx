import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcResponse, RpcSecretsResult } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { SecretsDialog } from "./SecretsDialog";

const { document, window, Event, CustomEvent, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	CustomEvent,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
(HTMLElement.prototype as { focus?: () => void }).focus = () => {};

let container: HTMLElement;
let root: Root;
let getSecrets: Mock<() => Promise<RpcResponse>>;
let saveSecret: Mock<(params: unknown) => Promise<RpcResponse>>;
let deleteSecret: Mock<(id: string) => Promise<RpcResponse>>;

function reactProps(el: Element | null): Record<string, ((event?: object) => unknown) | undefined> {
	const rec = el as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
	return (key ? rec[key] : {}) as Record<string, ((event?: object) => unknown) | undefined>;
}

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

const SECRETS_OK: RpcSecretsResult = {
	enabled: true,
	encrypted: true,
	mode: "on",
	saved: [{ id: "api_key", active: false, createdAt: 1, updatedAt: 1 }],
	ephemeral: [],
};

beforeEach(() => {
	getSecrets = vi.fn(async () => ({ type: "response", command: "get_secrets", success: true, data: SECRETS_OK }));
	saveSecret = vi.fn(async () => ({
		type: "response",
		command: "save_secret",
		success: true,
		data: { ref: "@s:tok", ephemeral: false },
	}));
	deleteSecret = vi.fn(async () => ({ type: "response", command: "delete_secret", success: true, data: {} }));
	(window as unknown as { omp: unknown }).omp = {
		rpc: { getSecrets, saveSecret, deleteSecret },
	};
	useSessionStore.setState({ status: "ready", sessionId: "s1" });
	useUiStore.setState({ secretsOpen: true });
	useToastStore.setState({ toasts: [] });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ secretsOpen: false });
	useSessionStore.getState().reset();
	useToastStore.setState({ toasts: [] });
});

async function mountDialog(): Promise<void> {
	await act(async () => {
		root.render(
			<I18nProvider>
				<SecretsDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

describe("SecretsDialog", () => {
	it("ignores Enter during IME composition on the secret value input", async () => {
		await mountDialog();
		const nameInput = document.body.querySelector('input[aria-label="Secret name"]');
		const valInput = document.body.querySelector('input[type="password"]');
		await act(async () => reactProps(nameInput).onChange?.({ target: { value: "token" } }));
		await act(async () => reactProps(valInput).onChange?.({ target: { value: "secret123" } }));
		await act(async () =>
			reactProps(valInput).onKeyDown?.({ key: "Enter", isComposing: true, preventDefault: () => {} }),
		);
		expect(saveSecret).not.toHaveBeenCalled();

		await act(async () =>
			reactProps(valInput).onKeyDown?.({ key: "Enter", isComposing: false, preventDefault: () => {} }),
		);
		await flush();
		expect(saveSecret).toHaveBeenCalledTimes(1);
	});

	it("skips refresh when closed while saveSecret is in flight and exposes Retry on error", async () => {
		getSecrets.mockResolvedValueOnce({ type: "response", command: "get_secrets", success: false, error: "boom" });
		await mountDialog();
		expect(document.body.textContent ?? "").toContain("boom");
		const retryBtn = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("Retry"));
		expect(retryBtn).toBeTruthy();

		await act(async () => reactProps(retryBtn ?? null).onClick?.());
		await flush();
		expect(document.body.textContent ?? "").toContain("@s:api_key");

		const deferredSave = Promise.withResolvers<RpcResponse>();
		saveSecret.mockReturnValueOnce(deferredSave.promise);
		const nameInput = document.body.querySelector('input[aria-label="Secret name"]');
		const valInput = document.body.querySelector('input[type="password"]');
		await act(async () => reactProps(nameInput).onChange?.({ target: { value: "tok" } }));
		await act(async () => reactProps(valInput).onChange?.({ target: { value: "val" } }));
		const saveBtn = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("Save secret"));
		const getCallsBefore = getSecrets.mock.calls.length;
		await act(async () => reactProps(saveBtn ?? null).onClick?.());
		// Close externally before save resolves.
		await act(async () => useUiStore.setState({ secretsOpen: false }));
		await act(async () => {
			deferredSave.resolve({
				type: "response",
				command: "save_secret",
				success: true,
				data: { ref: "@s:tok", ephemeral: false },
			});
			await Promise.resolve();
		});
		await flush();
		expect(getSecrets).toHaveBeenCalledTimes(getCallsBefore);
	});

	it("clears saving state after saving a secret so the dialog can be closed instead of deadlocking", async () => {
		await mountDialog();
		const nameInput = document.body.querySelector('input[aria-label="Secret name"]') as unknown as HTMLInputElement;
		const valInput = document.body.querySelector('input[type="password"]') as unknown as HTMLInputElement;
		await act(async () => reactProps(nameInput).onChange?.({ target: { value: "new_tok" } }));
		await act(async () => reactProps(valInput).onChange?.({ target: { value: "super-secret" } }));
		const saveBtn = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("Save secret"));
		await act(async () => reactProps(saveBtn ?? null).onClick?.());
		await flush();
		await flush();

		expect(saveSecret).toHaveBeenCalledTimes(1);
		expect(getSecrets).toHaveBeenCalledTimes(2);
		expect(nameInput.hasAttribute("disabled")).toBe(false);
		expect(valInput.hasAttribute("disabled")).toBe(false);

		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(esc, { key: { value: "Escape" }, isComposing: { value: false } });
		await act(async () => {
			document.dispatchEvent(esc);
		});
		expect(useUiStore.getState().secretsOpen).toBe(false);
	});

	it("clears deleting state after deleting a secret so the dialog can be closed instead of deadlocking", async () => {
		await mountDialog();
		const deleteIconBtn = [...document.body.querySelectorAll("button")].find(
			b => b.getAttribute("aria-label") === "Delete",
		);
		expect(deleteIconBtn).toBeTruthy();
		await act(async () => reactProps(deleteIconBtn ?? null).onClick?.());
		await flush();

		// Confirm inside the nested ConfirmDialog.
		const confirmDeleteBtn = [...document.body.querySelectorAll("button")].find(
			b => b.textContent?.trim() === "Delete",
		);
		expect(confirmDeleteBtn).toBeTruthy();
		await act(async () => reactProps(confirmDeleteBtn ?? null).onClick?.());
		await flush();
		await flush();

		expect(deleteSecret).toHaveBeenCalledWith("api_key");
		expect(getSecrets).toHaveBeenCalledTimes(2);

		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(esc, { key: { value: "Escape" }, isComposing: { value: false } });
		await act(async () => {
			document.dispatchEvent(esc);
		});
		expect(useUiStore.getState().secretsOpen).toBe(false);
	});
});
