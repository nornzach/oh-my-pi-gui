/**
 * Tests for the model/provider-referencing setting dropdown: path
 * classification (which string settings become dropdowns), the closed-state
 * trigger contract (current value shown, unset placeholder, listbox
 * semantics), and the open panel's rule that a provider the catalog reports as
 * disabled cannot be chosen.
 */

import { parseHTML } from "linkedom";
import { act, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderInfo, ProvidersResult, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useModelStore } from "../../stores/model";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { Modal } from "../common/Modal";
import { ModelValueSelect, settingRefKind } from "./ModelValueSelect";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

function provider(id: string, disabled: boolean): ProviderInfo {
	return { id, name: id, authenticated: true, loginAvailable: false, disabled, modelCount: 1 };
}

const command = vi.fn(
	async (_payload?: unknown, _tabId?: unknown): Promise<RpcResponse> => ({
		type: "response",
		command: "get_providers",
		success: true,
		data: {
			providers: [provider("live-one", false), provider("off-one", true)],
			models: [],
			discoveryStates: [],
			refreshPending: false,
			generation: 1,
		} satisfies ProvidersResult,
	}),
);

Object.assign(window as unknown as Record<string, unknown>, { omp: { rpc: { command } } });

function optionRows(): HTMLButtonElement[] {
	return Array.from(document.body.querySelectorAll("button[role='option']")) as HTMLButtonElement[];
}

function rowFor(value: string): HTMLButtonElement {
	const row = optionRows().find(button => (button.textContent ?? "").includes(value));
	expect(row, `no row for ${value}`).toBeDefined();
	return row as HTMLButtonElement;
}

let root: Root | null = null;

function LayeredSelectModalHarness({
	confirmOpen,
	onCloseParent,
	onCancelConfirm,
}: {
	confirmOpen: boolean;
	onCloseParent: () => void;
	onCancelConfirm: () => void;
}) {
	const [parentOpen, setParentOpen] = useState(true);
	return (
		<I18nProvider>
			<Modal
				open={parentOpen}
				onClose={() => {
					onCloseParent();
					setParentOpen(false);
				}}
				title="Edit Bot"
			>
				<ModelValueSelect
					candidates={[
						{ provider: "openai", id: "gpt-5.4" },
						{ provider: "anthropic", id: "claude-opus-4-6" },
					]}
					kind="model"
					onCommit={() => {}}
					value=""
				/>
			</Modal>
			<ConfirmDialog
				message="Are you sure?"
				onCancel={onCancelConfirm}
				onConfirm={() => {}}
				open={confirmOpen}
				title="Confirm Delete"
			/>
		</I18nProvider>
	);
}

/** Mount the dropdown and open its panel, letting the fetch-on-open settle. */
async function openDropdown(): Promise<void> {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<ModelValueSelect kind="provider" onCommit={() => {}} value="" />
			</I18nProvider>,
		);
	});
	await act(async () => {
		(container.querySelector("button") as HTMLButtonElement).click();
	});
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0));
	});
}

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	root = null;
	while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
	useModelStore.getState().reset();
	command.mockClear();
});

describe("settingRefKind", () => {
	it("classifies the string-typed model settings from the real schema", () => {
		expect(settingRefKind("providers.webSearchGeminiModel")).toBe("model");
		expect(settingRefKind("mnemopi.llmModel")).toBe("model");
		expect(settingRefKind("mnemopi.embeddingModel")).toBe("model");
	});

	it("matches a bare .model suffix and explicit prewalk model targets (#141)", () => {
		expect(settingRefKind("services.image.model")).toBe("model");
		expect(settingRefKind("prewalk.from")).toBe("model");
		expect(settingRefKind("prewalk.into")).toBe("model");
		expect(settingRefKind("prewalk.autoTarget")).toBe("model");
	});

	it("classifies provider id settings", () => {
		expect(settingRefKind("services.searchProvider")).toBe("provider");
	});

	it("leaves unrelated strings and namespaces alone", () => {
		// Plain strings that merely live near models/providers.
		expect(settingRefKind("theme.dark")).toBeNull();
		expect(settingRefKind("stt.language")).toBeNull();
		expect(settingRefKind("searxng.endpoint")).toBeNull();
		expect(settingRefKind("hindsight.bankId")).toBeNull();
		// Plural/nested segments must not match (model.loopGuard.* is a namespace).
		expect(settingRefKind("images.describeForTextModels")).toBeNull();
		expect(settingRefKind("model.loopGuard.enabled")).toBeNull();
		expect(settingRefKind("providers.maxInFlightRequests")).toBeNull();
		// "modelName" ends in Name, not Model.
		expect(settingRefKind("stt.modelName")).toBeNull();
	});
});

describe("ModelValueSelect", () => {
	it("renders the current value on a listbox trigger, not a text input", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<ModelValueSelect kind="model" onCommit={() => {}} value="google/gemini-2.5-flash" />
			</I18nProvider>,
		);
		expect(html).toContain("google/gemini-2.5-flash");
		expect(html).toContain('aria-haspopup="listbox"');
		expect(html).not.toContain("<input");
	});

	it("renders an unset placeholder when the value is empty", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<ModelValueSelect kind="provider" onCommit={() => {}} value="" />
			</I18nProvider>,
		);
		expect(html).toContain("(unset)");
	});

	it("renders the dropdown closed without touching window.omp", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<ModelValueSelect kind="model" onCommit={() => {}} value="" />
			</I18nProvider>,
		);
		expect(html).not.toContain('role="listbox"');
	});

	it("will not offer a provider the catalog reports as disabled", async () => {
		await openDropdown();

		expect(rowFor("live-one").hasAttribute("disabled")).toBe(false);
		// A disabled provider is listed for recognition only: committing it as a
		// `*Provider` setting value fails at call time, far from this row.
		expect(rowFor("off-one").hasAttribute("disabled")).toBe(true);
		expect(rowFor("off-one").textContent).toContain("(disabled)");
	});

	it("stays open while its own list scrolls, and closes when the page under the trigger scrolls", async () => {
		await openDropdown();
		const listbox = () => document.body.querySelector("[role='listbox']");
		const scroll = async (target: Element) => {
			await act(async () => {
				target.dispatchEvent(new Event("scroll", { bubbles: true }));
			});
		};

		await scroll(listbox() as Element);
		expect(listbox()).not.toBeNull();

		await scroll(document.body.firstElementChild as Element);
		expect(listbox()).toBeNull();
	});

	it("revalidates without forcing online discovery on open, and forces refresh on Retry (#142)", async () => {
		command.mockRejectedValueOnce(new Error("transient catalog failure"));
		await openDropdown();
		expect(command.mock.calls[0]?.[0]).toMatchObject({ type: "get_providers", forceRefresh: false });

		const retry = [...document.body.querySelectorAll("button")].find(
			button => button.textContent?.trim() === "Retry",
		) as HTMLButtonElement | undefined;
		expect(retry).toBeDefined();
		await act(async () => {
			retry?.click();
		});
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0));
		});
		expect(command.mock.calls[1]?.[0]).toMatchObject({ type: "get_providers", forceRefresh: true });
	});

	it("allows selecting disabled providers when allowDisabledOptions is set (e.g. enabledProviders)", async () => {
		const onCommit = vi.fn();
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ModelValueSelect allowDisabledOptions kind="provider" onCommit={onCommit} value="" />
				</I18nProvider>,
			);
		});
		await act(async () => {
			(container.querySelector("button") as HTMLButtonElement).click();
		});
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0));
		});

		const offRow = rowFor("off-one");
		expect(offRow.hasAttribute("disabled")).toBe(false);
		await act(async () => {
			offRow.click();
		});
		expect(onCommit).toHaveBeenCalledWith("off-one");
	});

	it("supports ArrowDown/Enter navigation, never commits partial query when multiple options match, and closes on Escape or disabled", async () => {
		const onCommit = vi.fn();
		const candidates = [
			{ provider: "openai", id: "gpt-5" },
			{ provider: "openai", id: "gpt-5-mini" },
		];
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container as unknown as Element);
		const renderSelect = (disabled = false) =>
			act(async () => {
				root?.render(
					<I18nProvider>
						<ModelValueSelect
							allowCustom
							candidates={candidates}
							disabled={disabled}
							kind="model"
							onCommit={onCommit}
							value=""
						/>
					</I18nProvider>,
				);
			});

		await renderSelect(false);
		const trigger = container.querySelector("button") as HTMLButtonElement;
		await act(async () => trigger.click());

		const input = document.body.querySelector("input") as HTMLInputElement;
		const getInputProps = () => {
			const record = input as unknown as Record<string, unknown>;
			const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
			return (key ? record[key] : {}) as {
				onChange?: (e: object) => void;
				onKeyDown?: (e: object) => void;
			};
		};

		// Typing "gpt-5" matches 2 options; pressing Enter must NOT commit raw "gpt-5" as a custom model.
		await act(async () => getInputProps().onChange?.({ target: { value: "gpt-5" } }));
		await act(async () =>
			getInputProps().onKeyDown?.({
				key: "Enter",
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Enter", isComposing: false },
			}),
		);
		expect(onCommit).not.toHaveBeenCalled();

		// ArrowDown highlights the first match and Enter commits it.
		await act(async () =>
			getInputProps().onKeyDown?.({
				key: "ArrowDown",
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "ArrowDown", isComposing: false },
			}),
		);
		await act(async () =>
			getInputProps().onKeyDown?.({
				key: "Enter",
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Enter", isComposing: false },
			}),
		);
		expect(onCommit).toHaveBeenCalledWith("openai/gpt-5");
		expect(document.body.querySelector('[role="listbox"]')).toBeNull();

		// Reopen and press global Escape (even when focus isn't on the search input).
		await act(async () => trigger.click());
		expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
		await act(async () => {
			const esc = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(esc, "key", { value: "Escape" });
			document.dispatchEvent(esc);
		});
		expect(document.body.querySelector('[role="listbox"]')).toBeNull();

		// Reopen and flip disabled=true: dropdown must close automatically.
		await act(async () => trigger.click());
		expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
		await renderSelect(true);
		expect(document.body.querySelector('[role="listbox"]')).toBeNull();
	});

	it("renders cached models synchronously on open before background refresh settles (#142)", async () => {
		const pending = Promise.withResolvers<RpcResponse>();
		command.mockImplementationOnce(() => pending.promise);
		useModelStore.setState({
			availableModels: [{ provider: "openai", id: "gpt-5.4", name: "GPT 5.4" }],
		});

		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ModelValueSelect kind="model" onCommit={() => {}} value="" />
				</I18nProvider>,
			);
		});
		await act(async () => {
			(container.querySelector("button") as HTMLButtonElement).click();
		});

		// Cached model must already be visible with zero loading spinner while refresh is still pending.
		expect(rowFor("openai/gpt-5.4")).toBeDefined();
		expect(document.body.textContent).not.toContain("Loading models");

		pending.resolve({
			type: "response",
			command: "get_available_models",
			success: true,
			data: {
				models: [
					{ provider: "openai", id: "gpt-5.4", name: "GPT 5.4" },
					{ provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6" },
				],
				discoveryStates: [],
				refreshPending: false,
				generation: 2,
			},
		});
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0));
		});
		expect(rowFor("anthropic/claude-opus-4-6")).toBeDefined();
	});

	it("uses explicit candidates exclusively even when empty without querying local sidecar (#141)", async () => {
		useModelStore.setState({
			availableModels: [{ provider: "local", id: "leaked", name: "Leaked" }],
		});
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ModelValueSelect candidates={[]} kind="model" onCommit={() => {}} value="" />
				</I18nProvider>,
			);
		});
		await act(async () => {
			(container.querySelector("button") as HTMLButtonElement).click();
		});

		expect(command).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("local/leaked");
		expect(document.body.textContent).toContain("No models available");
	});

	it("fires onOpenChange pure once per transition even under React StrictMode and repositions on window resize", async () => {
		const onOpenChange = vi.fn();
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<StrictMode>
					<I18nProvider>
						<ModelValueSelect
							candidates={[{ provider: "openai", id: "gpt-5.4" }]}
							kind="model"
							onCommit={() => {}}
							onOpenChange={onOpenChange}
							value=""
						/>
					</I18nProvider>
				</StrictMode>,
			);
		});

		const trigger = container.querySelector("button") as HTMLButtonElement;
		let rectTop = 40;
		let rectLeft = 24;
		Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
		Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 });
		vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(
			() =>
				({
					top: rectTop,
					bottom: rectTop + 30,
					left: rectLeft,
					right: rectLeft + 200,
					width: 200,
					height: 30,
					x: rectLeft,
					y: rectTop,
					toJSON: () => ({}),
				}) as DOMRect,
		);

		await act(async () => {
			trigger.click();
		});
		expect(onOpenChange).toHaveBeenCalledTimes(1);
		expect(onOpenChange).toHaveBeenLastCalledWith(true);

		const portal = document.body.querySelector<HTMLElement>("[data-floating-portal]");
		expect(portal).not.toBeNull();
		expect(portal?.style.top).toBe("74px");
		expect(portal?.style.left).toBe("24px");
		// Outside a Modal overlay, dropdown uses z-[110] (below Modal z-[120]).
		expect(portal?.className).toContain("z-[110]");

		rectTop = 120;
		rectLeft = 88;
		await act(async () => {
			window.dispatchEvent(new Event("resize"));
		});
		expect(portal?.style.top).toBe("154px");
		expect(portal?.style.left).toBe("88px");

		await act(async () => {
			trigger.click();
		});
		expect(onOpenChange).toHaveBeenCalledTimes(2);
		expect(onOpenChange).toHaveBeenLastCalledWith(false);
	});

	it("layers Escape & Tab cleanly inside a Modal and auto-dismisses when a ConfirmDialog opens above it", async () => {
		let activeEl: HTMLElement | null = null;
		const origActiveDesc = Object.getOwnPropertyDescriptor(document, "activeElement");
		Object.defineProperty(document, "activeElement", {
			configurable: true,
			get: () => activeEl,
		});
		const focusSpy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			activeEl = this;
		});

		const closeParentModal = vi.fn();
		const cancelConfirm = vi.fn();

		try {
			const container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container as unknown as Element);
			await act(async () => {
				root?.render(
					<LayeredSelectModalHarness
						confirmOpen={false}
						onCancelConfirm={cancelConfirm}
						onCloseParent={closeParentModal}
					/>,
				);
			});
			await act(async () => {
				const timer = Promise.withResolvers<void>();
				setTimeout(timer.resolve, 0);
				await timer.promise;
			});

			const trigger = document.body.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
			expect(trigger).not.toBeNull();
			await act(async () => {
				trigger.click();
			});
			await act(async () => {
				const timer = Promise.withResolvers<void>();
				setTimeout(timer.resolve, 10);
				await timer.promise;
			});

			const portal = document.body.querySelector<HTMLElement>("[data-floating-portal]");
			expect(portal).not.toBeNull();
			// Inside a Modal overlay, dropdown renders at z-[130] above its parent z-[120] Modal.
			expect(portal?.className).toContain("z-[130]");

			const searchInput = portal!.querySelector<HTMLInputElement>("input")!;
			activeEl = searchInput;

			// Pressing Tab inside the portaled search input must NOT be yanked to the Modal's Close button!
			const tabEvent = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(tabEvent, "key", { value: "Tab" });
			Object.defineProperty(tabEvent, "shiftKey", { value: false });
			await act(async () => {
				searchInput.dispatchEvent(tabEvent);
			});
			const closeBtn = document.body.querySelector<HTMLElement>('.omp-dialog-panel button[aria-label="Close"]');
			expect(activeEl).not.toBe(closeBtn);
			expect(tabEvent.defaultPrevented).toBe(false);

			// Pressing Escape once closes ONLY the dropdown while keeping the parent Modal open.
			const esc1 = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(esc1, "key", { value: "Escape" });
			await act(async () => {
				document.dispatchEvent(esc1);
			});
			expect(document.body.querySelector("[data-floating-portal]")).toBeNull();
			expect(closeParentModal).not.toHaveBeenCalled();

			// Re-open the dropdown, then open a ConfirmDialog on top: underlying dropdown must auto-dismiss!
			await act(async () => {
				trigger.click();
			});
			expect(document.body.querySelector("[data-floating-portal]")).not.toBeNull();

			await act(async () => {
				root?.render(
					<LayeredSelectModalHarness
						confirmOpen
						onCancelConfirm={cancelConfirm}
						onCloseParent={closeParentModal}
					/>,
				);
			});
			await act(async () => {
				const timer = Promise.withResolvers<void>();
				setTimeout(timer.resolve, 0);
				await timer.promise;
			});
			expect(document.body.querySelector("[data-floating-portal]")).toBeNull();

			// Escape now cancels the topmost ConfirmDialog.
			const esc2 = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(esc2, "key", { value: "Escape" });
			await act(async () => {
				document.dispatchEvent(esc2);
			});
			expect(cancelConfirm).toHaveBeenCalledTimes(1);
			expect(closeParentModal).not.toHaveBeenCalled();
		} finally {
			focusSpy.mockRestore();
			if (origActiveDesc) Object.defineProperty(document, "activeElement", origActiveDesc);
			else delete (document as unknown as Record<string, unknown>).activeElement;
		}
	});
});
