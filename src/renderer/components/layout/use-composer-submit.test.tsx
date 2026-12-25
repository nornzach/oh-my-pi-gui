/**
 * Pressing Enter before the agent is ready keeps the text and warns. That warning
 * must not outlive the wait, or it sits beside a Ready status saying the opposite.
 */
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import type { BtwStore } from "../../stores/btw";
import { type ComposerStore, useComposerStore } from "../../stores/composer";
import { type SessionStore, useSessionStore } from "../../stores/session";
import {
	deleteSessionRuntime,
	SessionRuntimeProvider,
	sessionRuntimeStore,
} from "../../stores/session-runtime-context";
import type { SettingsStore } from "../../stores/settings";
import { ensureTabRuntime } from "../../stores/tab-runtime";
import { useTabsStore } from "../../stores/tabs";
import { useToastStore } from "../../stores/toast";
import { DIRECT_DOUBLE_ENTER_MS, useComposerSubmit } from "./use-composer-submit";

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

let send: () => boolean = () => false;
let root: Root | null = null;

function Harness({ status, isStreaming = false }: { status: string; isStreaming?: boolean }) {
	const text = useComposerStore(s => s.draft);
	const images = useComposerStore(s => s.images);
	const sending = useComposerStore(s => s.sending);
	const setText = useComposerStore(s => s.setDraft);
	const setImages = useComposerStore(s => s.setImages);
	const setSending = useComposerStore(s => s.setSending);
	const submit = useComposerSubmit({
		text,
		images,
		sending,
		status,
		isStreaming,
		queuedMessageCount: 0,
		commands: [],
		emojiAutocomplete: false,
		routeReady: true,
		setText,
		setImages,
		setMenu: () => {},
		setSending,
	});
	send = () => submit();
	return null;
}

const showing = () => useToastStore.getState().toasts.filter(toast => toast.exitingAt === undefined);

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	deleteSessionRuntime("tab-1");
	useToastStore.setState({ toasts: [] });
	useTabsStore.setState({ activeTabId: null });
	useComposerStore.getState().reset();
	useSessionStore.getState().reset();
});

describe("the agent-still-connecting warning", () => {
	it("goes away once the agent is ready", async () => {
		useTabsStore.setState({ activeTabId: "tab-1" });
		useComposerStore.setState({ draft: "say hi" });
		const host = document.createElement("div");
		root = createRoot(host as unknown as globalThis.Element);
		const render = (status: string) =>
			act(async () => {
				root?.render(
					<I18nProvider>
						<Harness status={status} />
					</I18nProvider>,
				);
			});

		await render("starting");
		await act(async () => {
			send();
		});
		expect(showing().map(toast => toast.message)).toEqual(["The agent is still connecting."]);

		await render("ready");
		expect(showing()).toEqual([]);
	});
});

describe("useComposerSubmit error recovery", () => {
	it("does not duplicate attached images when /schedule validation fails", async () => {
		const commandForTab = vi.fn(async () => ({
			type: "response" as const,
			command: "schedule_prompt",
			success: false as const,
			error: "bad",
		}));
		Object.assign(window, { omp: { rpc: { commandForTab } } });
		const runtime = ensureTabRuntime("tab-1");
		sessionRuntimeStore<SessionStore>("tab-1", "session")?.setState({
			sessionId: "s-1",
			status: "ready",
			cwd: "/work",
		});
		const composer = sessionRuntimeStore<ComposerStore>("tab-1", "composer");
		const image = {
			content: { type: "image" as const, data: "AAA=", mimeType: "image/png" },
			preview: "data:image/png;base64,AAA=",
		};
		composer?.setState({ draft: "/schedule 5m", images: [image] });
		useTabsStore.setState({ activeTabId: "tab-1" });

		const host = document.createElement("div");
		root = createRoot(host as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime}>
						<Harness status="ready" />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		await act(async () => {
			send();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(composer?.getState().draft).toBe("/schedule 5m");
		expect(composer?.getState().images).toHaveLength(1);
	});

	it("restores files and audios alongside images when bash execution fails", async () => {
		const commandForTab = vi.fn(async () => ({
			type: "response" as const,
			command: "bash",
			success: false as const,
			error: "failed",
		}));
		Object.assign(window, { omp: { rpc: { commandForTab } } });
		const runtime = ensureTabRuntime("tab-1");
		sessionRuntimeStore<SessionStore>("tab-1", "session")?.setState({
			sessionId: "s-1",
			status: "ready",
			cwd: "/work",
		});
		const composer = sessionRuntimeStore<ComposerStore>("tab-1", "composer");
		const file = { name: "notes.md", mention: "@notes.md", path: "/work/notes.md" };
		const audio = {
			name: "clip.wav",
			content: { type: "audio" as const, data: "AAA=", mimeType: "audio/wav" as const },
		};
		composer?.setState({ draft: "!ls", files: [file], audios: [audio] });
		useTabsStore.setState({ activeTabId: "tab-1" });

		const host = document.createElement("div");
		root = createRoot(host as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime}>
						<Harness status="ready" />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		await act(async () => {
			send();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(composer?.getState().draft).toBe("!ls");
		expect(composer?.getState().files).toEqual([file]);
		expect(composer?.getState().audios).toEqual([audio]);
	});
});

describe("double-Enter aside staging", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("promotes a staged aside straight to steer on a second empty Enter within 400ms", async () => {
		vi.useFakeTimers();
		const commandForTab = vi.fn(async (_tabId: string, cmd: { type: string }) => ({
			type: "response" as const,
			command: cmd.type,
			success: true as const,
			data: cmd.type === "btw_aside" ? { accepted: true } : {},
		}));
		Object.assign(window, { omp: { rpc: { commandForTab } } });
		const runtime = ensureTabRuntime("tab-1");
		sessionRuntimeStore<SessionStore>("tab-1", "session")?.setState({
			sessionId: "s-1",
			status: "ready",
			cwd: "/work",
			isStreaming: true,
			lastStopReason: null,
		});
		sessionRuntimeStore<SettingsStore>("tab-1", "settings")?.setState({ steeringTarget: "aside" });
		const composer = sessionRuntimeStore<ComposerStore>("tab-1", "composer");
		const btw = sessionRuntimeStore<BtwStore>("tab-1", "btw");
		composer?.setState({ draft: "Switch to sqlite" });
		useTabsStore.setState({
			activeTabId: "tab-1",
			tabs: [{ id: "tab-1", kind: "session", cwd: "/work", title: "work" } as never],
		});

		const host = document.createElement("div");
		root = createRoot(host as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime}>
						<Harness status="ready" isStreaming />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		await act(async () => {
			expect(send()).toBe(true);
		});
		expect(btw?.getState().asides).toHaveLength(1);
		expect(btw?.getState().asides[0]?.staged).toBe(true);
		expect(commandForTab).not.toHaveBeenCalled();

		// Second empty Enter within 400ms promotes straight to steer without calling btw_aside.
		await act(async () => {
			vi.advanceTimersByTime(100);
			expect(send()).toBe(true);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(btw?.getState().asides).toHaveLength(0);
		expect(commandForTab).toHaveBeenCalledTimes(1);
		expect(commandForTab).toHaveBeenCalledWith(
			"tab-1",
			expect.objectContaining({ type: "steer", message: "Switch to sqlite" }),
			undefined,
		);
	});

	it("restores draft instead of starting a new turn when main aborts during the 400ms staging window", async () => {
		vi.useFakeTimers();
		const commandForTab = vi.fn(async (_tabId: string, cmd: { type: string }) => ({
			type: "response" as const,
			command: cmd.type,
			success: true as const,
			data: {},
		}));
		Object.assign(window, { omp: { rpc: { commandForTab } } });
		const runtime = ensureTabRuntime("tab-1");
		const session = sessionRuntimeStore<SessionStore>("tab-1", "session");
		session?.setState({
			sessionId: "s-1",
			status: "ready",
			cwd: "/work",
			isStreaming: true,
			lastStopReason: null,
		});
		sessionRuntimeStore<SettingsStore>("tab-1", "settings")?.setState({ steeringTarget: "aside" });
		const composer = sessionRuntimeStore<ComposerStore>("tab-1", "composer");
		composer?.setState({ draft: "Hold on" });
		useTabsStore.setState({
			activeTabId: "tab-1",
			tabs: [{ id: "tab-1", kind: "session", cwd: "/work", title: "work" } as never],
		});

		const host = document.createElement("div");
		root = createRoot(host as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime}>
						<Harness status="ready" isStreaming />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		await act(async () => {
			send();
		});
		// User clicks Stop during the 400ms hold.
		session?.setState({ isStreaming: false, lastStopReason: "aborted" });
		await act(async () => {
			vi.advanceTimersByTime(DIRECT_DOUBLE_ENTER_MS + 20);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(commandForTab).not.toHaveBeenCalled();
		expect(composer?.getState().draft).toBe("Hold on");
	});
});
