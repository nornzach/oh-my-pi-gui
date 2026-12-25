import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcCommand, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { type SessionRuntime, SessionRuntimeProvider } from "../../stores/session-runtime-context";
import { useToastStore } from "../../stores/toast";
import { ForeignConfigReview } from "./ForeignConfigReview";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
});

let container: HTMLElement | null = null;
let root: Root | null = null;

function reactProps(element: Element | null): Record<string, ((event?: object) => unknown) | undefined> {
	if (!element) return {};
	const record = element as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
	return (key ? record[key] : {}) as Record<string, ((event?: object) => unknown) | undefined>;
}

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

beforeEach(() => {
	useToastStore.setState({ toasts: [] });
});

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("ForeignConfigReview", () => {
	it("resets busy when rpc changes mid-apply so controls on the new client remain interactive", async () => {
		const pendingApply = Promise.withResolvers<RpcResponse>();
		const commandA = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "review_foreign_config" && cmd.choices) return pendingApply.promise;
			return {
				type: "response",
				command: cmd.type,
				success: true,
				data: {
					sources: [{ name: "claude", items: [{ name: "mcp.json", kind: "mcp" }], notes: [] }],
					kept: 0,
					skipped: [],
				},
			};
		});
		const commandB = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "review_foreign_config" && cmd.choices) {
				return {
					type: "response",
					command: cmd.type,
					success: true,
					data: { sources: [], kept: 1, skipped: [] },
				};
			}
			return {
				type: "response",
				command: cmd.type,
				success: true,
				data: {
					sources: [{ name: "codex", items: [{ name: "config.toml", kind: "config" }], notes: [] }],
					kept: 0,
					skipped: [],
				},
			};
		});
		const runtimeA: SessionRuntime = { tabId: "tab-a", command: commandA, stores: new Map() };
		const runtimeB: SessionRuntime = { tabId: "tab-b", command: commandB, stores: new Map() };

		const renderWith = async (runtime: SessionRuntime) => {
			await act(async () => {
				root?.render(
					<I18nProvider>
						<SessionRuntimeProvider runtime={runtime}>
							<ForeignConfigReview />
						</SessionRuntimeProvider>
					</I18nProvider>,
				);
			});
			await flush();
		};

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as globalThis.Element);
		await renderWith(runtimeA);

		const selectA = document.querySelector('select[aria-label="claude"]') as unknown as HTMLSelectElement | null;
		expect(selectA).not.toBeNull();
		await act(async () => reactProps(selectA).onChange?.({ target: { value: "copy" } }));
		const applyBtnA = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Apply");
		await act(async () => reactProps(applyBtnA ?? null).onClick?.({}));
		expect(selectA?.hasAttribute("disabled")).toBe(true);

		// Switch RPC client while apply() on runtimeA is still pending.
		await renderWith(runtimeB);

		const selectB = document.querySelector('select[aria-label="codex"]') as unknown as HTMLSelectElement | null;
		expect(selectB).not.toBeNull();
		expect(selectB?.hasAttribute("disabled")).toBe(false);
		await act(async () => reactProps(selectB).onChange?.({ target: { value: "symlink" } }));
		const applyBtnB = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Apply");
		expect(applyBtnB?.hasAttribute("disabled")).toBe(false);
		await act(async () => reactProps(applyBtnB ?? null).onClick?.({}));
		await flush();

		expect(commandB).toHaveBeenCalledWith(
			{ type: "review_foreign_config", choices: { codex: "symlink" } },
			undefined,
		);

		// Resolving stale runtimeA apply must not break anything.
		pendingApply.resolve({
			type: "response",
			command: "review_foreign_config",
			success: true,
			data: { sources: [], kept: 0, skipped: [] },
		});
		await flush();
	});
});
