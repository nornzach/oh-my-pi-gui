import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcCommand, RpcLiveFrame, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { LiveVoiceDialog } from "./LiveVoiceDialog";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
(HTMLElement.prototype as { focus?: () => void }).focus = () => {};
(HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView = () => {};

let container: HTMLElement;
let root: Root;
let commandMock: Mock<(cmd: RpcCommand, timeoutMs?: number) => Promise<RpcResponse>>;
let liveListener: ((frame: RpcLiveFrame) => void) | null = null;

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

function buttonWithText(text: string): HTMLButtonElement | undefined {
	return [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes(text));
}

beforeEach(() => {
	liveListener = null;
	commandMock = vi.fn(async (cmd: RpcCommand) => {
		if (cmd.type === "get_settings_schema") {
			return {
				type: "response",
				command: cmd.type,
				success: true,
				data: { entries: [{ path: "live.voice", value: "nova", options: [] }] },
			};
		}
		if (cmd.type === "live_start") {
			return { type: "response", command: cmd.type, success: true, data: { voice: "nova" } };
		}
		return { type: "response", command: cmd.type, success: true, data: {} };
	});
	(window as unknown as { omp: unknown }).omp = {
		rpc: { command: commandMock },
		events: {
			onLiveFrame: (cb: (frame: RpcLiveFrame) => void) => {
				liveListener = cb;
				return () => {
					liveListener = null;
				};
			},
		},
	};
	useUiStore.setState({ liveOpen: true });
	useToastStore.setState({ toasts: [] });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ liveOpen: false });
	useToastStore.setState({ toasts: [] });
});

async function mountDialog(): Promise<void> {
	await act(async () => {
		root.render(
			<I18nProvider>
				<LiveVoiceDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

describe("LiveVoiceDialog", () => {
	it("guards End call against double-submit so a failed live_stop does not prematurely close the modal", async () => {
		const stopDeferred = Promise.withResolvers<RpcResponse>();
		commandMock.mockImplementation(async cmd => {
			if (cmd.type === "get_settings_schema") {
				return { type: "response", command: cmd.type, success: true, data: { entries: [] } };
			}
			if (cmd.type === "live_start") {
				return { type: "response", command: cmd.type, success: true, data: { voice: "eve" } };
			}
			if (cmd.type === "live_stop") return stopDeferred.promise;
			return { type: "response", command: cmd.type, success: true, data: {} };
		});
		await mountDialog();

		await act(async () => reactProps(buttonWithText("Start") ?? null).onClick?.());
		await flush();
		const endBtn = buttonWithText("End") ?? buttonWithText("Close");
		expect(endBtn).toBeTruthy();

		// Double-clicking End must send only one live_stop and stay open when it fails.
		await act(async () => {
			reactProps(endBtn ?? null).onClick?.();
			reactProps(endBtn ?? null).onClick?.();
		});
		expect(commandMock.mock.calls.filter(([c]) => c.type === "live_stop")).toHaveLength(1);

		await act(async () => {
			stopDeferred.resolve({ type: "response", command: "live_stop", success: false, error: "stop failed" });
			await Promise.resolve();
		});
		await flush();
		expect(useUiStore.getState().liveOpen).toBe(true);

		// A subsequent close click after a failed live_stop must force-close instead of trapping the user.
		await act(async () => {
			reactProps(endBtn ?? null).onClick?.();
		});
		await flush();
		expect(useUiStore.getState().liveOpen).toBe(false);
	});

	it("resets busy on reopen after an abandoned live_start and sends live_stop on external close while active", async () => {
		const startDeferred = Promise.withResolvers<RpcResponse>();
		commandMock.mockImplementation(async cmd => {
			if (cmd.type === "get_settings_schema") {
				return { type: "response", command: cmd.type, success: true, data: { entries: [] } };
			}
			if (cmd.type === "live_start") return startDeferred.promise;
			return { type: "response", command: cmd.type, success: true, data: {} };
		});
		await mountDialog();

		await act(async () => reactProps(buttonWithText("Start") ?? null).onClick?.());
		// Externally close the dialog while connecting/active.
		await act(async () => useUiStore.setState({ liveOpen: false }));
		await flush();
		expect(commandMock.mock.calls.some(([c]) => c.type === "live_stop")).toBe(true);

		// Reopen: busy must have reset so Start is enabled again.
		await act(async () => useUiStore.setState({ liveOpen: true }));
		await flush();
		expect(buttonWithText("Start")?.disabled).toBe(false);
	});

	it("skips no-op voice blur saves, reverts free-text voice on failure, and guards NaN audio levels", async () => {
		await mountDialog();
		const voiceInput = document.body.querySelector("input[placeholder]") as HTMLInputElement | null;
		expect(voiceInput).not.toBeNull();
		expect(voiceInput?.value).toBe("nova");

		// Blur without changes should not call set_setting.
		await act(async () => reactProps(voiceInput).onBlur?.());
		expect(commandMock.mock.calls.some(([c]) => c.type === "set_setting")).toBe(false);

		// Failed save reverts to "nova".
		commandMock.mockImplementation(async cmd =>
			cmd.type === "set_setting"
				? { type: "response", command: cmd.type, success: false, error: "invalid voice" }
				: { type: "response", command: cmd.type, success: true, data: {} },
		);
		await act(async () => reactProps(voiceInput).onChange?.({ target: { value: "badvoice" } }));
		await act(async () => reactProps(voiceInput).onBlur?.());
		await flush();
		expect(voiceInput?.value).toBe("nova");

		// NaN audio level must clamp to 0%, never NaN%.
		await act(async () => {
			liveListener?.({ type: "live_phase", phase: "listening" });
			liveListener?.({ type: "live_levels", input: Number.NaN, output: Number.POSITIVE_INFINITY });
		});
		expect(document.body.textContent ?? "").not.toContain("NaN");
	});
});
