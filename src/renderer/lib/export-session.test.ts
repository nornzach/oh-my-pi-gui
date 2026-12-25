import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionStore } from "../stores/session";
import { deleteSessionRuntime, sessionRuntimeStore, setFocusedSessionRuntime } from "../stores/session-runtime-context";
import { createTabRuntime } from "../stores/tab-runtime";
import { useTabsStore } from "../stores/tabs";
import { useToastStore } from "../stores/toast";
import { exportSessionHtml, exportSessionJson } from "./export-session";

afterEach(() => {
	setFocusedSessionRuntime(null);
	deleteSessionRuntime("tab-a");
	deleteSessionRuntime("tab-b");
	useTabsStore.setState({ tabs: [], activeTabId: null, bundles: new Map() });
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("export-session cross-tab safety", () => {
	it("exports HTML from the origin tab even if activeTabId changes while the save dialog is open", async () => {
		const dialogGate = Promise.withResolvers<string | null>();
		const commandForTab = vi.fn(async () => ({ success: true }));
		(globalThis as unknown as Record<string, unknown>).window = {
			omp: {
				system: {
					showSaveDialog: vi.fn(() => dialogGate.promise),
				},
				rpc: { commandForTab },
			},
		};

		createTabRuntime("tab-a");
		createTabRuntime("tab-b");
		setFocusedSessionRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "sess-a",
			sessionName: "Alpha Session",
		});
		sessionRuntimeStore<SessionStore>("tab-b", "session")?.setState({
			sessionId: "sess-b",
			sessionName: "Beta Session",
		});
		useTabsStore.setState({
			tabs: [
				{ id: "tab-a", cwd: "/a", status: "ready", kind: "agent", unreadDone: false },
				{ id: "tab-b", cwd: "/b", status: "ready", kind: "agent", unreadDone: false },
			],
			activeTabId: "tab-a",
			bundles: new Map(),
		});

		const pending = exportSessionHtml();
		// User switches active tab while save dialog is open.
		useTabsStore.setState({ activeTabId: "tab-b" });
		setFocusedSessionRuntime("tab-b");
		dialogGate.resolve("/tmp/alpha.html");

		expect(await pending).toBe(true);
		expect(commandForTab).toHaveBeenCalledWith(
			"tab-a",
			{ type: "export_html", outputPath: "/tmp/alpha.html" },
			120_000,
		);
	});

	it("preserves origin tab metadata when exporting JSON across a tab switch during getTranscript", async () => {
		const transcriptGate = Promise.withResolvers<{ success: true; data: { messages: unknown[] } }>();
		const saveTextFile = vi.fn(async (_opts: { defaultPath: string; content: string }) => ({
			saved: true,
			path: "/tmp/alpha.json",
		}));
		(globalThis as unknown as Record<string, unknown>).window = {
			omp: {
				system: { saveTextFile },
				rpc: {
					commandForTab: vi.fn(() => transcriptGate.promise),
				},
			},
		};

		createTabRuntime("tab-a");
		createTabRuntime("tab-b");
		setFocusedSessionRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "sess-a",
			sessionName: "Alpha Session",
			cwd: "/repo-a",
		});
		sessionRuntimeStore<SessionStore>("tab-b", "session")?.setState({
			sessionId: "sess-b",
			sessionName: "Beta Session",
			cwd: "/repo-b",
		});
		useTabsStore.setState({
			tabs: [
				{ id: "tab-a", cwd: "/repo-a", status: "ready", kind: "agent", unreadDone: false },
				{ id: "tab-b", cwd: "/repo-b", status: "ready", kind: "agent", unreadDone: false },
			],
			activeTabId: "tab-a",
			bundles: new Map(),
		});

		const pending = exportSessionJson();
		useTabsStore.setState({ activeTabId: "tab-b" });
		setFocusedSessionRuntime("tab-b");
		transcriptGate.resolve({
			success: true,
			data: { messages: [{ role: "user", content: "hello from alpha" }] },
		});

		expect(await pending).toBe(true);
		const call = saveTextFile.mock.calls[0]?.[0];
		expect(call?.defaultPath).toBe("alpha-session.json");
		const parsed = JSON.parse(call?.content ?? "{}") as { sessionId: string; sessionName: string; cwd: string };
		expect(parsed.sessionId).toBe("sess-a");
		expect(parsed.sessionName).toBe("Alpha Session");
		expect(parsed.cwd).toBe("/repo-a");
	});
});
