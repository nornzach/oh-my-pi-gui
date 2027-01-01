import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";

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

class FakeImage {
	naturalWidth = 800;
	naturalHeight = 600;
	onload: (() => void) | null = null;
	onerror: (() => void) | null = null;
	#src = "";

	get src(): string {
		return this.#src;
	}

	set src(val: string) {
		this.#src = val;
		queueMicrotask(() => {
			this.onload?.();
		});
	}
}
globals.Image = FakeImage;

vi.mock("../../lib/theme", async importOriginal => {
	const actual = await importOriginal<typeof import("../../lib/theme")>();
	return {
		...actual,
		watchSystemTheme: () => () => {},
	};
});

vi.mock("../../lib/themes", () => ({
	applyThemeByName: vi.fn(),
	getPersistedThemeSelection: vi.fn(async () => "light"),
}));

vi.mock("../../stores/custom-themes", () => ({
	initCustomThemes: () => () => {},
}));

vi.mock("./ScreenCanvasEditor", () => ({
	ScreenCanvasEditor: () => null,
}));

vi.mock("./screen-ask-canvas", async importOriginal => {
	const actual = await importOriginal<typeof import("./screen-ask-canvas")>();
	return {
		...actual,
		renderScreenAskToDataUrl: vi.fn(() => "data:image/png;base64,iVBORw0KGgo="),
	};
});

import { ScreenAskOverlay } from "./ScreenAskOverlay";

class FakeWebSocket {
	static readonly OPEN = 1;
	static readonly CLOSED = 3;
	static instances: FakeWebSocket[] = [];

	readonly url: string;
	readyState = FakeWebSocket.OPEN;
	readonly sent: string[] = [];
	closed = false;
	onopen: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: ((ev: { reason?: string }) => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;

	constructor(url: string) {
		this.url = url;
		FakeWebSocket.instances.push(this);
		queueMicrotask(() => {
			if (!this.closed) this.onopen?.();
		});
	}

	send(data: string): void {
		this.sent.push(data);
	}

	close(): void {
		this.closed = true;
		this.readyState = FakeWebSocket.CLOSED;
	}
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
const origFetch = globalThis.fetch;
const origWebSocket = globalThis.WebSocket;

function setReactInputValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
	const propsKey = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	const props = propsKey
		? ((el as unknown as Record<string, unknown>)[propsKey] as {
				onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
			})
		: undefined;
	if (el.tagName !== "SELECT") {
		el.value = value;
	}
	props?.onChange?.({ target: { value }, currentTarget: { value } });
}

describe("ScreenAskOverlay remote WS heartbeat & POST timeout (W2-20)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		FakeWebSocket.instances = [];
		// Bind linkedom window timer methods to vitest fake timers.
		(window as unknown as Record<string, unknown>).setInterval = globalThis.setInterval.bind(globalThis);
		(window as unknown as Record<string, unknown>).clearInterval = globalThis.clearInterval.bind(globalThis);
		globals.WebSocket = FakeWebSocket;
	});

	afterEach(async () => {
		if (root) {
			await act(async () => {
				root?.unmount();
			});
			root = null;
		}
		if (container) {
			container.remove();
			container = null;
		}
		globals.fetch = origFetch;
		globals.WebSocket = origWebSocket;
		vi.useRealTimers();
	});

	it("sends 20s client ping heartbeats, replies pong to server ping, and passes AbortSignal timeout to remote POST", async () => {
		const fetchCalls: Array<{ url: string; method: string; signal?: AbortSignal | null }> = [];
		globals.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			fetchCalls.push({ url, method: init?.method ?? "GET", signal: init?.signal });
			if (url.endsWith("/api/bots")) {
				return new Response(
					JSON.stringify({ bots: [{ id: "bot-remote-1", name: "Chief Remote", isMain: true }] }),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/events")) {
				return new Response(JSON.stringify({ ticket: "ticket-123" }), { status: 200 });
			}
			if (url.endsWith("/api/bots/bot-remote-1/messages")) {
				return new Response(JSON.stringify({ run: { id: "run-99", state: "running" } }), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		});

		let captureReadyCb: ((payload: { token: string }) => void) | null = null;
		(window as unknown as Record<string, unknown>).omp = {
			platform: "darwin",
			bots: {
				bootstrap: vi.fn(async () => ({ bots: [] })),
				onEvent: vi.fn(() => () => {}),
				sendMessage: vi.fn(),
			},
			botHost: {
				listSavedHosts: vi.fn(async () => [
					{ id: "host-1", name: "Prod Host", baseUrl: "https://bot.example.com", lastConnectedAt: 100 },
				]),
				selectSavedHost: vi.fn(async () => ({
					baseUrl: "https://bot.example.com",
					token: "tok-secret",
					host: { id: "host-1", name: "Prod Host", baseUrl: "https://bot.example.com" },
				})),
				getCredential: vi.fn(async () => null),
			},
			screenAsk: {
				onCaptureReady: vi.fn((cb: (payload: { token: string }) => void) => {
					captureReadyCb = cb;
					return () => {};
				}),
				onReset: vi.fn(() => () => {}),
				claimPendingToken: vi.fn(async () => null),
				claimCapture: vi.fn(async () => ({
					token: "cap-1",
					dataUrl: "data:image/png;base64,iVBORw0KGgo=",
					displayWidth: 800,
					displayHeight: 600,
					scaleFactor: 1,
					permissionDenied: false,
					createdAt: Date.now(),
				})),
				dock: vi.fn(async () => {}),
				dismiss: vi.fn(async () => {}),
			},
		};

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		await act(async () => {
			root!.render(
				<I18nProvider>
					<ScreenAskOverlay />
				</I18nProvider>,
			);
		});

		await act(async () => {
			captureReadyCb?.({ token: "cap-1" });
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		// Select the discovered remote bot and submit a question.
		const select = container.querySelector("select") as HTMLSelectElement | null;
		const input = container.querySelector("input[type='text']") as HTMLInputElement | null;
		expect(select).not.toBeNull();
		expect(input).not.toBeNull();
		await act(async () => {
			setReactInputValue(select!, "remote:host-1:bot-remote-1");
			setReactInputValue(input!, "Summarize this screen");
		});

		const buttons = Array.from(container.querySelectorAll("button"));
		const submitBtn = buttons.find(btn => btn.textContent?.trim().length);
		expect(submitBtn).toBeDefined();
		await act(async () => {
			submitBtn!.click();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(FakeWebSocket.instances).toHaveLength(1);
		const ws = FakeWebSocket.instances[0]!;
		expect(ws.url).toBe("wss://bot.example.com/api/events?ticket=ticket-123");

		// 1) Remote POST /api/bots/:id/messages MUST include an AbortSignal timeout.
		const postCall = fetchCalls.find(c => c.url.endsWith("/api/bots/bot-remote-1/messages"));
		expect(postCall).toBeDefined();
		expect(postCall?.method).toBe("POST");
		expect(postCall?.signal).toBeInstanceOf(AbortSignal);

		// 2) Client sends { type: "ping", ts } heartbeat every 20 seconds while streaming.
		expect(ws.sent).toHaveLength(0);
		await act(async () => {
			vi.advanceTimersByTime(20_000);
		});
		expect(ws.sent.length).toBe(1);
		expect(JSON.parse(ws.sent[0]!)).toMatchObject({ type: "ping" });

		// 3) Server ping receives a matching pong reply without corrupting streamed answer.
		await act(async () => {
			ws.onmessage?.({ data: JSON.stringify({ type: "ping", ts: 12345 }) });
		});
		expect(JSON.parse(ws.sent[1]!)).toEqual({ type: "pong", ts: 12345 });

		// 4) Run completion closes WS and stops future 20s ping timers cleanly.
		await act(async () => {
			ws.onmessage?.({
				data: JSON.stringify({
					event: { type: "run.updated", run: { id: "run-99", botId: "bot-remote-1", state: "succeeded" } },
				}),
			});
		});
		expect(ws.closed).toBe(true);
		const sentCountAfterClose = ws.sent.length;
		await act(async () => {
			vi.advanceTimersByTime(60_000);
		});
		expect(ws.sent.length).toBe(sentCountAfterClose);
	});

	it("closes WebSocket and stops heartbeat timer if remote POST aborts/times out", async () => {
		let capturedPostSignal: AbortSignal | null | undefined;
		globals.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/bots")) {
				return new Response(
					JSON.stringify({ bots: [{ id: "bot-remote-2", name: "Chief Timeout", isMain: true }] }),
					{ status: 200 },
				);
			}
			if (url.endsWith("/api/events")) {
				return new Response(JSON.stringify({ ticket: "ticket-timeout" }), { status: 200 });
			}
			if (url.endsWith("/api/bots/bot-remote-2/messages")) {
				capturedPostSignal = init?.signal;
				throw new DOMException("The operation timed out.", "TimeoutError");
			}
			return new Response("not found", { status: 404 });
		});

		let captureReadyCb: ((payload: { token: string }) => void) | null = null;
		(window as unknown as Record<string, unknown>).omp = {
			platform: "darwin",
			bots: {
				bootstrap: vi.fn(async () => ({ bots: [] })),
				onEvent: vi.fn(() => () => {}),
				sendMessage: vi.fn(),
			},
			botHost: {
				listSavedHosts: vi.fn(async () => [
					{ id: "host-2", name: "Slow Host", baseUrl: "https://slow.example.com", lastConnectedAt: 100 },
				]),
				selectSavedHost: vi.fn(async () => ({
					baseUrl: "https://slow.example.com",
					token: "tok-secret",
					host: { id: "host-2", name: "Slow Host", baseUrl: "https://slow.example.com" },
				})),
				getCredential: vi.fn(async () => null),
			},
			screenAsk: {
				onCaptureReady: vi.fn((cb: (payload: { token: string }) => void) => {
					captureReadyCb = cb;
					return () => {};
				}),
				onReset: vi.fn(() => () => {}),
				claimPendingToken: vi.fn(async () => null),
				claimCapture: vi.fn(async () => ({
					token: "cap-2",
					dataUrl: "data:image/png;base64,iVBORw0KGgo=",
					displayWidth: 800,
					displayHeight: 600,
					scaleFactor: 1,
					permissionDenied: false,
					createdAt: Date.now(),
				})),
				dock: vi.fn(async () => {}),
				dismiss: vi.fn(async () => {}),
			},
		};

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		await act(async () => {
			root!.render(
				<I18nProvider>
					<ScreenAskOverlay />
				</I18nProvider>,
			);
		});

		await act(async () => {
			captureReadyCb?.({ token: "cap-2" });
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		const select = container.querySelector("select") as HTMLSelectElement;
		const input = container.querySelector("input[type='text']") as HTMLInputElement;
		await act(async () => {
			setReactInputValue(select, "remote:host-2:bot-remote-2");
			setReactInputValue(input, "Check slow host");
		});
		const submitBtn = Array.from(container.querySelectorAll("button")).find(btn => btn.textContent?.trim().length)!;
		await act(async () => {
			submitBtn.click();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(capturedPostSignal).toBeInstanceOf(AbortSignal);
		expect(FakeWebSocket.instances).toHaveLength(1);
		const ws = FakeWebSocket.instances[0]!;
		expect(ws.closed).toBe(true);
		await act(async () => {
			vi.advanceTimersByTime(40_000);
		});
		expect(ws.sent).toHaveLength(0);
	});
});
