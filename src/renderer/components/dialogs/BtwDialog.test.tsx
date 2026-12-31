/**
 * /btw dialog against the upstream streaming protocol: the `btw` response
 * carries the running record, `btw_delta` frames stream the answer, and
 * `btw_record` frames settle it. Same linkedom harness as the other dialogs.
 */

import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BtwHistoryRecord, RpcBtwFrame, RpcCommand, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useBtwStore } from "../../stores/btw";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { BtwDialog } from "./BtwDialog";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");

const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

const elementPrototype = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof elementPrototype.scrollIntoView !== "function") elementPrototype.scrollIntoView = () => {};
if (typeof elementPrototype.focus !== "function") elementPrototype.focus = () => {};

function record(overrides: Partial<BtwHistoryRecord> = {}): BtwHistoryRecord {
	return {
		id: "topic-1",
		leafId: "leaf-1",
		question: "why?",
		answer: "",
		status: "running",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

const command = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
	if (cmd.type === "btw") return { type: "response", command: "btw", success: true, data: { record: record() } };
	if (cmd.type === "get_btw_history")
		return { type: "response", command: "get_btw_history", success: true, data: { records: [] } };
	return { type: "response", command: cmd.type, success: true };
});

Object.assign(window as unknown as Record<string, unknown>, { omp: { rpc: { command } } });

let container: InstanceType<typeof HTMLElement> | null = null;
let root: Root | null = null;

async function mount(): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<BtwDialog />
			</I18nProvider>,
		);
	});
}

function button(label: string): HTMLButtonElement | undefined {
	return [...document.querySelectorAll("button")].find(node => node.textContent?.includes(label)) as
		| HTMLButtonElement
		| undefined;
}

async function frame(next: RpcBtwFrame): Promise<void> {
	await act(async () => {
		useBtwStore.getState().applyFrame(next);
	});
}

beforeEach(() => {
	command.mockClear();
});

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	container?.remove();
	container = null;
	root = null;
	useUiStore.getState().closeBtw();
	useUiStore.setState({ panelTab: "diff", panelVisible: false, shiftEnterToSend: false });
	useBtwStore.getState().reset();
	useToastStore.setState({ toasts: [] });
	vi.unstubAllGlobals();
});

describe("BtwDialog", () => {
	it("streams the answer, offers stop while running, and branches only once complete", async () => {
		useUiStore.getState().openBtw("why?");
		await mount();
		await act(async () => {
			button(translate("btw.ask"))?.click();
		});
		expect(command).toHaveBeenCalledWith({ type: "btw", question: "why?" }, undefined);

		await frame({ type: "btw_delta", recordId: "topic-1", delta: "Because " });
		await frame({ type: "btw_delta", recordId: "topic-1", delta: "reasons." });
		expect(document.body.textContent).toContain("Because reasons.");
		// One question at a time: the ask button is replaced by stop while streaming.
		expect(button(translate("btw.ask"))).toBeUndefined();
		expect(button(translate("btw.branch"))?.disabled).toBe(true);

		await frame({ type: "btw_record", record: record({ status: "complete", answer: "Because reasons." }) });
		expect(button(translate("btw.cancel"))).toBeUndefined();
		expect(button(translate("btw.branch"))?.disabled).toBe(false);
	});

	it("ignores frames for other topics", async () => {
		useUiStore.getState().openBtw("why?");
		await mount();
		await act(async () => {
			button(translate("btw.ask"))?.click();
		});
		await frame({ type: "btw_delta", recordId: "someone-else", delta: "leak" });
		expect(document.body.textContent).not.toContain("leak");
	});

	it("keeps a still-streaming answer running when the dialog closes", async () => {
		useUiStore.getState().openBtw("why?");
		await mount();
		await act(async () => {
			button(translate("btw.ask"))?.click();
		});
		await act(async () => {
			useUiStore.getState().closeBtw();
		});
		expect(command.mock.calls.map(([cmd]) => cmd)).not.toContainEqual({
			type: "btw_cancel",
			recordId: "topic-1",
		});
	});

	it("does not cancel after the answer settled", async () => {
		useUiStore.getState().openBtw("why?");
		await mount();
		await act(async () => {
			button(translate("btw.ask"))?.click();
		});
		await frame({ type: "btw_record", record: record({ status: "complete", answer: "done" }) });
		await act(async () => {
			useUiStore.getState().closeBtw();
		});
		expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: "btw_cancel" }));
	});

	it("moves a running answer into the side-questions drawer when the dialog closes", async () => {
		useUiStore.getState().openBtw("why?");
		await mount();
		await act(async () => {
			button(translate("btw.ask"))?.click();
		});

		const closeButton = [...document.querySelectorAll("button")].find(
			node => node.getAttribute("aria-label") === translate("common.close"),
		);
		await act(async () => {
			closeButton?.click();
		});

		expect(useUiStore.getState().btwRequest).toBeNull();
		expect(useUiStore.getState().panelTab).toBe("btw");
		expect(useUiStore.getState().panelVisible).toBe(true);
		expect(command.mock.calls.map(([cmd]) => cmd)).not.toContainEqual({
			type: "btw_cancel",
			recordId: "topic-1",
		});
	});

	it("shows the failure instead of a thinking spinner when a turn ends with no text", async () => {
		useUiStore.getState().openBtw("why?");
		await mount();
		await act(async () => {
			button(translate("btw.ask"))?.click();
		});
		await frame({ type: "btw_record", record: record({ status: "error", error: "provider down" }) });
		expect(document.body.textContent).toContain("provider down");
		expect(document.body.textContent).not.toContain(translate("btw.thinking"));
	});

	it("ignores Cmd/Ctrl+Enter while IME composition is active", async () => {
		useUiStore.getState().openBtw("why?");
		await mount();
		const textarea = document.querySelector("textarea") as unknown as Record<string, unknown> | null;
		expect(textarea).not.toBeNull();
		const propsKey = Object.getOwnPropertyNames(textarea!).find(key => key.startsWith("__reactProps$"));
		const props = propsKey ? (textarea![propsKey] as { onKeyDown?: (event: object) => void }) : undefined;
		await act(async () => {
			props?.onKeyDown?.({
				key: "Enter",
				metaKey: true,
				nativeEvent: { isComposing: true },
				preventDefault: () => {},
			});
		});
		expect(command.mock.calls.map(([cmd]) => cmd.type)).not.toContain("btw");
	});

	it("fires the overflow warning toast when concurrent image pastes exceed the 8-image limit", async () => {
		const pendingReaders: Array<{ finish: () => void }> = [];
		class DeferredFileReader {
			result: string | null = null;
			onload: (() => void) | null = null;
			onerror: (() => void) | null = null;
			readAsDataURL(file: { name?: string }) {
				pendingReaders.push({
					finish: () => {
						this.result = `data:image/png;base64,${btoa(file.name ?? "img")}`;
						this.onload?.();
					},
				});
			}
		}
		vi.stubGlobal("FileReader", DeferredFileReader);
		useUiStore.getState().openBtw("why?");
		await mount();

		const textarea = document.querySelector("textarea") as unknown as Record<string, unknown> | null;
		expect(textarea).not.toBeNull();
		const propsKey = Object.getOwnPropertyNames(textarea!).find(key => key.startsWith("__reactProps$"));
		const props = propsKey ? (textarea![propsKey] as { onPaste?: (event: object) => void }) : undefined;

		const makeFiles = (prefix: string, count: number) =>
			Array.from({ length: count }, (_, idx) => ({
				name: `${prefix}-${idx}.png`,
				type: "image/png",
				size: 128,
			}));

		// Kick off two concurrent pastes (6 + 5 = 11 > 8) before FileReaders resolve.
		await act(async () => {
			props?.onPaste?.({
				clipboardData: { files: makeFiles("a", 6) },
				preventDefault: () => {},
			});
			props?.onPaste?.({
				clipboardData: { files: makeFiles("b", 5) },
				preventDefault: () => {},
			});
		});

		// Complete all reads in sequence (batch A starts, then batch B overlaps).
		await act(async () => {
			while (pendingReaders.length > 0) {
				const batch = pendingReaders.splice(0, pendingReaders.length);
				for (const reader of batch) reader.finish();
				await Promise.resolve();
			}
		});

		expect(document.querySelectorAll("img")).toHaveLength(8);
		expect(
			useToastStore
				.getState()
				.toasts.some(item => item.variant === "warning" && item.message === translate("btw.imageRejected")),
		).toBe(true);
	});

	it("sends on Enter by default, keeps Shift+Enter as newline, supports Ctrl/Cmd+Enter, and respects shiftEnterToSend (#156)", async () => {
		useUiStore.getState().openBtw("why?");
		await mount();

		const getKeyDown = () => {
			const textarea = document.querySelector("textarea") as unknown as Record<string, unknown> | null;
			expect(textarea).not.toBeNull();
			const propsKey = Object.getOwnPropertyNames(textarea!).find(key => key.startsWith("__reactProps$"));
			return propsKey ? (textarea![propsKey] as { onKeyDown?: (event: object) => void }).onKeyDown : undefined;
		};

		// Shift+Enter does not submit when shiftEnterToSend is false.
		const shiftPrevent = vi.fn();
		await act(async () => {
			getKeyDown()?.({
				key: "Enter",
				shiftKey: true,
				ctrlKey: false,
				metaKey: false,
				altKey: false,
				preventDefault: shiftPrevent,
			});
		});
		expect(shiftPrevent).not.toHaveBeenCalled();
		expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: "btw" }), undefined);

		// IME composition Enter is ignored.
		const imePrevent = vi.fn();
		await act(async () => {
			getKeyDown()?.({
				key: "Enter",
				shiftKey: false,
				ctrlKey: false,
				metaKey: false,
				altKey: false,
				nativeEvent: { isComposing: true },
				preventDefault: imePrevent,
			});
		});
		expect(imePrevent).not.toHaveBeenCalled();
		expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: "btw" }), undefined);

		// Bare Enter sends by default.
		const enterPrevent = vi.fn();
		await act(async () => {
			getKeyDown()?.({
				key: "Enter",
				shiftKey: false,
				ctrlKey: false,
				metaKey: false,
				altKey: false,
				preventDefault: enterPrevent,
			});
		});
		expect(enterPrevent).toHaveBeenCalledTimes(1);
		expect(command).toHaveBeenCalledWith({ type: "btw", question: "why?" }, undefined);

		// Settle the first question, flip shiftEnterToSend to true, and verify Shift+Enter and Ctrl+Enter send while bare Enter does not.
		await frame({ type: "btw_record", record: record({ status: "complete", answer: "ok" }) });
		command.mockClear();
		await act(async () => {
			useUiStore.setState({ shiftEnterToSend: true });
			useUiStore.getState().openBtw("follow up");
		});
		const barePrevent = vi.fn();
		await act(async () => {
			getKeyDown()?.({
				key: "Enter",
				shiftKey: false,
				ctrlKey: false,
				metaKey: false,
				altKey: false,
				preventDefault: barePrevent,
			});
		});
		expect(barePrevent).not.toHaveBeenCalled();
		expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: "btw" }), undefined);

		const ctrlPrevent = vi.fn();
		await act(async () => {
			getKeyDown()?.({
				key: "Enter",
				shiftKey: false,
				ctrlKey: true,
				metaKey: false,
				altKey: false,
				preventDefault: ctrlPrevent,
			});
		});
		expect(ctrlPrevent).toHaveBeenCalledTimes(1);
		expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: "btw", question: "follow up" }), undefined);
	});
});
