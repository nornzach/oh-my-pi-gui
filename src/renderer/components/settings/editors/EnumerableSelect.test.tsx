import { parseHTML } from "linkedom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcPluginDetail, RpcPluginInfo, SettingEntry } from "../../../../shared/rpc-types";
import { I18nProvider } from "../../../lib/i18n";
import { useSessionStore } from "../../../stores/session";
import { useUiStore } from "../../../stores/ui";
import { Modal } from "../../common/Modal";
import { PluginDetailDrawer } from "../../panels/inventory/PluginDetailDrawer";
import { SettingsWindow } from "../SettingsWindow";
import { EnumerableSelect } from "./EnumerableSelect";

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

let root: Root | null = null;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

/**
 * Tracks `window` and `document` capture keydown listeners in true browser
 * FIFO registration order (window capture -> document capture), respecting
 * `stopPropagation()` and `stopImmediatePropagation()`, because linkedom does
 * not replicate browser window->document capture ordering.
 */
function installCaptureKeydownHarness() {
	const windowCapture: EventListener[] = [];
	const documentCapture: EventListener[] = [];

	const winRecord = window as unknown as Record<string, unknown>;
	const hadWinAdd = Object.getOwnPropertyDescriptor(window, "addEventListener");
	const hadWinRemove = Object.getOwnPropertyDescriptor(window, "removeEventListener");
	const origWinAdd = typeof window.addEventListener === "function" ? window.addEventListener.bind(window) : null;
	const origWinRemove =
		typeof window.removeEventListener === "function" ? window.removeEventListener.bind(window) : null;
	const origDocAdd = document.addEventListener.bind(document);
	const origDocRemove = document.removeEventListener.bind(document);

	const isCapture = (options?: boolean | AddEventListenerOptions): boolean =>
		options === true || (typeof options === "object" && options !== null && options.capture === true);

	winRecord.addEventListener = (
		type: string,
		listener: EventListener,
		options?: boolean | AddEventListenerOptions,
	) => {
		if (type === "keydown" && isCapture(options)) windowCapture.push(listener);
		origWinAdd?.(type, listener, options);
	};
	winRecord.removeEventListener = (
		type: string,
		listener: EventListener,
		options?: boolean | AddEventListenerOptions,
	) => {
		if (type === "keydown" && isCapture(options)) {
			const idx = windowCapture.indexOf(listener);
			if (idx >= 0) windowCapture.splice(idx, 1);
		}
		origWinRemove?.(type, listener, options);
	};
	const docAddSpy = vi.spyOn(document, "addEventListener").mockImplementation(((
		type: string,
		listener: EventListener,
		options?: boolean | AddEventListenerOptions,
	) => {
		if (type === "keydown" && isCapture(options)) documentCapture.push(listener);
		origDocAdd(type, listener, options);
	}) as typeof document.addEventListener);
	const docRemoveSpy = vi.spyOn(document, "removeEventListener").mockImplementation(((
		type: string,
		listener: EventListener,
		options?: boolean | AddEventListenerOptions,
	) => {
		if (type === "keydown" && isCapture(options)) {
			const idx = documentCapture.indexOf(listener);
			if (idx >= 0) documentCapture.splice(idx, 1);
		}
		origDocRemove(type, listener, options);
	}) as typeof document.removeEventListener);

	const dispatchCaptureKeydown = async (init: {
		key: string;
		keyCode?: number;
		metaKey?: boolean;
		ctrlKey?: boolean;
		shiftKey?: boolean;
		isComposing?: boolean;
		target: EventTarget | null;
	}) => {
		let prevented = false;
		let propagationStopped = false;
		let immediateStopped = false;
		const event = {
			key: init.key,
			keyCode: init.keyCode ?? (init.key === "Escape" ? 27 : 0),
			metaKey: init.metaKey ?? false,
			ctrlKey: init.ctrlKey ?? false,
			shiftKey: init.shiftKey ?? false,
			isComposing: init.isComposing ?? false,
			target: init.target,
			get defaultPrevented() {
				return prevented;
			},
			preventDefault() {
				prevented = true;
			},
			stopPropagation() {
				propagationStopped = true;
			},
			stopImmediatePropagation() {
				propagationStopped = true;
				immediateStopped = true;
			},
		} as unknown as Event;

		await act(async () => {
			for (const listener of [...windowCapture]) {
				listener(event);
				if (immediateStopped) break;
			}
			if (!propagationStopped) {
				immediateStopped = false;
				for (const listener of [...documentCapture]) {
					listener(event);
					if (immediateStopped) break;
				}
			}
		});
		await flush();
		return { prevented, propagationStopped };
	};

	const restore = () => {
		if (hadWinAdd) Object.defineProperty(window, "addEventListener", hadWinAdd);
		else delete winRecord.addEventListener;
		if (hadWinRemove) Object.defineProperty(window, "removeEventListener", hadWinRemove);
		else delete winRecord.removeEventListener;
		docAddSpy.mockRestore();
		docRemoveSpy.mockRestore();
	};

	return { dispatchCaptureKeydown, restore };
}

function PluginDrawerModalHost({
	plugin,
	onCloseDrawer,
	onCloseModal,
}: {
	plugin: RpcPluginInfo;
	onCloseDrawer: () => void;
	onCloseModal: () => void;
}) {
	const [modalOpen, setModalOpen] = useState(true);
	const [drawerOpen, setDrawerOpen] = useState(true);
	return (
		<I18nProvider>
			<Modal
				open={modalOpen}
				onClose={() => {
					onCloseModal();
					setModalOpen(false);
				}}
				title="Inventory"
			>
				{drawerOpen ? (
					<PluginDetailDrawer
						onChanged={async () => {}}
						onClose={() => {
							onCloseDrawer();
							setDrawerOpen(false);
						}}
						plugin={plugin}
					/>
				) : (
					<div data-testid="inventory-list">List</div>
				)}
			</Modal>
		</I18nProvider>
	);
}

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	root = null;
	document.body.innerHTML = "";
	useUiStore.setState({ settingsOpen: false, settingsTab: "capabilities" });
	useSessionStore.getState().reset();
	delete (window as unknown as { omp?: unknown }).omp;
});

describe("EnumerableSelect", () => {
	it("ignores Enter while IME composition is active in the search input", async () => {
		const onCommit = vi.fn();
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<EnumerableSelect
						fetchOptions={async () => [{ value: "nord" }, { value: "dark" }]}
						onCommit={onCommit}
						value=""
					/>
				</I18nProvider>,
			);
		});

		await act(async () => {
			(container.querySelector("button") as HTMLButtonElement).click();
		});
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0));
		});

		const search = document.body.querySelector("input") as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(search).find(k => k.startsWith("__reactProps$"));
		const props = propsKey ? (search[propsKey] as { onKeyDown?: (event: object) => void }) : undefined;

		await act(async () => {
			props?.onKeyDown?.({
				key: "Enter",
				isComposing: true,
				nativeEvent: { isComposing: true, keyCode: 229 },
				preventDefault: () => {},
			});
		});
		expect(onCommit).not.toHaveBeenCalled();

		await act(async () => {
			props?.onKeyDown?.({
				key: "Enter",
				isComposing: false,
				nativeEvent: { isComposing: false, keyCode: 13 },
				preventDefault: () => {},
			});
		});
		expect(onCommit).toHaveBeenCalledExactlyOnceWith("nord");
	});

	it("marks the open dropdown data-owns-escape and closes only the dropdown on Escape inside a Modal (even with 0 matches)", async () => {
		// Mirror real browser capture order on document (FIFO: Modal first, EnumerableSelect second);
		// linkedom runs bubble before document-capture so Modal's bubble handler would otherwise intercept first.
		const captureListeners: EventListener[] = [];
		const origAdd = document.addEventListener.bind(document);
		const origRemove = document.removeEventListener.bind(document);
		const addSpy = vi.spyOn(document, "addEventListener").mockImplementation(((
			type: string,
			listener: EventListener,
			options?: boolean | AddEventListenerOptions,
		) => {
			if (type === "keydown" && options === true) captureListeners.push(listener);
			origAdd(type, listener, options);
		}) as typeof document.addEventListener);
		const removeSpy = vi.spyOn(document, "removeEventListener").mockImplementation(((
			type: string,
			listener: EventListener,
			options?: boolean | EventListenerOptions,
		) => {
			if (type === "keydown" && options === true) {
				const idx = captureListeners.indexOf(listener);
				if (idx >= 0) captureListeners.splice(idx, 1);
			}
			origRemove(type, listener, options);
		}) as typeof document.removeEventListener);

		try {
			const onCloseModal = vi.fn();
			const container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container as unknown as Element);
			await act(async () => {
				root?.render(
					<I18nProvider>
						<Modal open onClose={onCloseModal} title="Plugin detail">
							<EnumerableSelect fetchOptions={async () => []} onCommit={() => {}} value="" />
						</Modal>
					</I18nProvider>,
				);
			});
			await act(async () => {
				await new Promise(resolve => setTimeout(resolve, 0));
			});

			const trigger = document.body.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement;
			expect(trigger).not.toBeNull();
			await act(async () => {
				trigger.click();
			});
			await act(async () => {
				await new Promise(resolve => setTimeout(resolve, 0));
			});

			const searchInput = document.body.querySelector("input") as HTMLInputElement;
			expect(searchInput).not.toBeNull();
			expect(searchInput.closest("[data-owns-escape]")).not.toBeNull();
			// Even with 0 options (no role="listbox"), Escape must close only the dropdown.
			expect(document.body.querySelector('[role="listbox"]')).toBeNull();

			let prevented = false;
			let stopped = false;
			const fakeEscape = {
				key: "Escape",
				keyCode: 27,
				isComposing: false,
				target: searchInput,
				get defaultPrevented() {
					return prevented;
				},
				preventDefault() {
					prevented = true;
				},
				stopPropagation() {
					stopped = true;
				},
				stopImmediatePropagation() {
					stopped = true;
				},
			} as unknown as Event;
			await act(async () => {
				for (const listener of [...captureListeners]) {
					listener(fakeEscape);
				}
			});
			await act(async () => {
				await new Promise(resolve => setTimeout(resolve, 0));
			});

			expect(prevented).toBe(true);
			expect(stopped).toBe(true);
			expect(document.body.querySelector("input")).toBeNull();
			expect(onCloseModal).not.toHaveBeenCalled();

			// Second Escape closes the parent Modal.
			const esc2 = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(esc2, "key", { value: "Escape" });
			await act(async () => {
				document.dispatchEvent(esc2);
			});
			expect(onCloseModal).toHaveBeenCalledTimes(1);
		} finally {
			addSpy.mockRestore();
			removeSpy.mockRestore();
		}
	});

	it("unwinds Modal -> PluginDetailDrawer -> EnumerableSelect one layer per Escape even after focus leaves the dropdown", async () => {
		const harness = installCaptureKeydownHarness();
		try {
			const plugin: RpcPluginInfo = {
				id: "demo-plugin",
				name: "demo-plugin",
				marketplace: "local",
				enabled: true,
				version: "1.0.0",
				scope: "user",
			};
			const detail: RpcPluginDetail = {
				id: "demo-plugin",
				enabled: true,
				features: [],
				settingsSchema: {
					mode: { type: "enum", values: ["fast", "deep"], description: "Run mode" },
				},
				values: { mode: "fast" },
				configuredKeys: ["mode"],
			};
			const mockOmp = {
				platform: "darwin",
				rpc: new Proxy(
					{
						getPluginDetail: vi.fn(async () => ({ success: true, data: detail })),
					} as Record<string, unknown>,
					{
						get: (target, prop) => {
							if (!(prop in target)) {
								target[prop as string] = vi.fn(async () => ({ success: true, data: {} }));
							}
							return target[prop as string];
						},
					},
				),
				events: { onConfigUpdate: vi.fn(() => () => {}) },
			};
			(window as unknown as { omp: typeof mockOmp }).omp = mockOmp;
			useSessionStore.setState({ status: "ready", cwd: "/work/alpha" });

			const onCloseDrawer = vi.fn();
			const onCloseModal = vi.fn();

			const container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container as unknown as Element);
			await act(async () => {
				root?.render(
					<PluginDrawerModalHost onCloseDrawer={onCloseDrawer} onCloseModal={onCloseModal} plugin={plugin} />,
				);
			});
			await flush();

			// Open EnumerableSelect inside PluginDetailDrawer.
			const trigger = document.body.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement | null;
			expect(trigger).not.toBeNull();
			await act(async () => {
				trigger!.click();
			});
			await flush();

			expect(document.body.querySelector("[data-escape-popup]")).not.toBeNull();
			expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();

			// Simulate Tab/Shift+Tab moving focus to another control inside PluginDetailDrawer
			// (outside [data-owns-escape]) while EnumerableSelect remains open.
			const outsideControl = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
				button => !button.closest("[data-owns-escape]"),
			);
			expect(outsideControl).toBeDefined();
			outsideControl!.focus();
			expect(outsideControl!.closest("[data-owns-escape]")).toBeNull();

			// 1st Escape closes ONLY EnumerableSelect (not PluginDetailDrawer, not Modal).
			await harness.dispatchCaptureKeydown({ key: "Escape", target: outsideControl! });
			expect(document.body.querySelector("[data-escape-popup]")).toBeNull();
			expect(onCloseDrawer).not.toHaveBeenCalled();
			expect(onCloseModal).not.toHaveBeenCalled();

			// 2nd Escape closes ONLY PluginDetailDrawer (Modal stays open).
			await harness.dispatchCaptureKeydown({ key: "Escape", target: outsideControl! });
			expect(onCloseDrawer).toHaveBeenCalledTimes(1);
			expect(onCloseModal).not.toHaveBeenCalled();
			expect(document.body.querySelector('[data-testid="inventory-list"]')).not.toBeNull();

			// 3rd Escape closes the Modal.
			const dialogPanel = document.body.querySelector('[role="dialog"]');
			expect(dialogPanel).not.toBeNull();
			await harness.dispatchCaptureKeydown({ key: "Escape", target: dialogPanel });
			expect(onCloseModal).toHaveBeenCalledTimes(1);
		} finally {
			harness.restore();
		}
	});

	it("SettingsWindow -> open EnumerableSelect (loading / 0 matches) -> Cmd+K focus move -> 1st Escape closes ONLY EnumerableSelect", async () => {
		const harness = installCaptureKeydownHarness();
		let embeddedRoot: Root | null = null;
		try {
			const shellEntry: SettingEntry = {
				path: "shellPath",
				tab: "shell",
				label: "Shell Path",
				type: "string",
				value: "",
				default: "",
			};
			const schemaData = {
				tabs: [{ id: "shell", label: "Shell" }],
				entries: [shellEntry],
			};

			const mockOmp = {
				platform: "darwin",
				rpc: new Proxy(
					{
						getSettingsSchema: vi.fn(async () => ({ success: true, data: schemaData })),
						getSettings: vi.fn(async () => ({ success: true, data: { values: {} } })),
						reviewForeignConfig: vi.fn(async () => ({
							success: true,
							data: { sources: [], kept: 0, skipped: [] },
						})),
					} as Record<string, unknown>,
					{
						get: (target, prop) => {
							if (!(prop in target)) {
								target[prop as string] = vi.fn(async () => ({ success: true, data: {} }));
							}
							return target[prop as string];
						},
					},
				),
				events: { onConfigUpdate: vi.fn(() => () => {}) },
				prefs: {
					get: vi.fn(async () => null),
					set: vi.fn(async () => {}),
					updateLaunchProfile: vi.fn(async () => ({})),
				},
				system: { gpuStatus: vi.fn(async () => null) },
				sidecar: { restart: vi.fn(async () => {}) },
			};
			(window as unknown as { omp: typeof mockOmp }).omp = mockOmp;
			useSessionStore.setState({ status: "ready", cwd: "/work/alpha" });
			useUiStore.setState({ settingsOpen: false, settingsTab: "gui" });

			const container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container as unknown as Element);
			await act(async () => {
				root?.render(
					<I18nProvider>
						<SettingsWindow />
					</I18nProvider>,
				);
			});
			await flush();

			await act(async () => {
				useUiStore.getState().openSettings();
			});
			await flush();

			// Navigate to the Shell tab so SettingsWindow renders its real shellPath EnumerableSelect.
			const shellNav = [...document.body.querySelectorAll(".settings-nav-item")].find(
				el => (el.textContent ?? "").trim() === "Shell",
			);
			expect(shellNav).toBeDefined();
			await act(async () => {
				(shellNav as HTMLButtonElement).click();
			});
			await flush();

			const settingsDialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
			expect(settingsDialog).not.toBeNull();
			const searchInput = document.body.querySelector('input[aria-label^="Search"]') as HTMLInputElement | null;
			expect(searchInput).not.toBeNull();
			expect(searchInput!.closest("[data-owns-escape]")).toBeNull();
			// linkedom's HTMLInputElement omits .select(), which SettingsWindow's Cmd+K handler invokes after .focus().
			const selectSpy = vi.fn();
			(searchInput as unknown as { select: () => void }).select = selectSpy;

			// Verify real shellPath EnumerableSelect inside SettingsWindow yields on Cmd+K + Escape.
			const shellTrigger = settingsDialog!.querySelector(
				'button[aria-haspopup="listbox"]',
			) as HTMLButtonElement | null;
			expect(shellTrigger).not.toBeNull();
			await act(async () => {
				shellTrigger!.click();
			});
			await flush();
			expect(settingsDialog!.querySelector("[data-escape-popup]")).not.toBeNull();

			const focusSpy = vi.spyOn(searchInput!, "focus");
			await harness.dispatchCaptureKeydown({ key: "k", metaKey: true, target: document.body });
			expect(focusSpy).toHaveBeenCalledTimes(1);
			await harness.dispatchCaptureKeydown({ key: "Escape", target: searchInput });
			expect(settingsDialog!.querySelector("[data-escape-popup]")).toBeNull();
			expect(useUiStore.getState().settingsOpen).toBe(true);

			// Mount an EnumerableSelect inside SettingsWindow's [role="dialog"] whose fetcher
			// starts pending (loading) on 1st open and returns [] (0 matches) on 2nd open,
			// so NO role="listbox" exists in the DOM in either state.
			const pendingFetch = Promise.withResolvers<Array<{ value: string }>>();
			let fetchCalls = 0;
			const fetchOptions = () => {
				fetchCalls += 1;
				return fetchCalls === 1 ? pendingFetch.promise : Promise.resolve([]);
			};
			const slot = document.createElement("div");
			settingsDialog!.appendChild(slot);
			embeddedRoot = createRoot(slot as unknown as Element);
			await act(async () => {
				embeddedRoot?.render(
					<I18nProvider>
						<EnumerableSelect fetchOptions={fetchOptions} onCommit={() => {}} value="" />
					</I18nProvider>,
				);
			});
			await flush();

			const embeddedTrigger = slot.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement | null;
			expect(embeddedTrigger).not.toBeNull();

			// Case 1: Loading state (no role="listbox" in DOM).
			await act(async () => {
				embeddedTrigger!.click();
			});
			await flush();
			expect(slot.querySelector("[data-escape-popup]")).not.toBeNull();
			expect(document.body.querySelector('[role="listbox"]')).toBeNull();

			await harness.dispatchCaptureKeydown({ key: "k", metaKey: true, target: document.body });
			expect(focusSpy).toHaveBeenCalledTimes(2);
			await harness.dispatchCaptureKeydown({ key: "Escape", target: searchInput });
			expect(slot.querySelector("[data-escape-popup]")).toBeNull();
			expect(useUiStore.getState().settingsOpen).toBe(true);

			// Resolve the initial pending request so the next open triggers a fresh 0-match fetch.
			pendingFetch.resolve([]);
			await flush();

			// Case 2: 0-matches state (still no role="listbox" in DOM).
			await act(async () => {
				embeddedTrigger!.click();
			});
			await flush();
			expect(slot.querySelector("[data-escape-popup]")).not.toBeNull();
			expect(document.body.querySelector('[role="listbox"]')).toBeNull();

			await harness.dispatchCaptureKeydown({ key: "k", metaKey: true, target: document.body });
			expect(focusSpy).toHaveBeenCalledTimes(3);
			expect(selectSpy).toHaveBeenCalledTimes(3);
			await harness.dispatchCaptureKeydown({ key: "Escape", target: searchInput });
			expect(slot.querySelector("[data-escape-popup]")).toBeNull();
			expect(useUiStore.getState().settingsOpen).toBe(true);
			focusSpy.mockRestore();

			// Next Escape (with dropdown closed) closes SettingsWindow normally.
			await harness.dispatchCaptureKeydown({ key: "Escape", target: searchInput });
			expect(useUiStore.getState().settingsOpen).toBe(false);
		} finally {
			if (embeddedRoot) {
				await act(async () => {
					embeddedRoot!.unmount();
				});
			}
			harness.restore();
		}
	});
});
