import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcCommand, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { type SessionRuntime, SessionRuntimeProvider } from "../../stores/session-runtime-context";
import { useTabsStore } from "../../stores/tabs";
import { useUiStore } from "../../stores/ui";
import { ImportForeignDialog } from "./ImportForeignDialog";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.focus !== "function") proto.focus = () => {};

let container: HTMLElement | null = null;
let root: Root | null = null;
let rpc: Record<string, Mock>;
let openTab: Mock;

function reactProps(element: unknown): Record<string, ((event: object) => unknown) | undefined> {
	const record = element as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
	return (key ? record[key] : {}) as Record<string, ((event: object) => unknown) | undefined>;
}

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as unknown as Node);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<ImportForeignDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	useSessionStore.setState({ status: "ready" });
	useUiStore.setState({ importDialogOpen: true });
	openTab = vi.fn(async () => null);
	useTabsStore.setState({ openTab });
	rpc = {
		listForeignSessions: vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "list_foreign_sessions",
				success: true,
				data: {
					sessions: [
						{
							id: "s1",
							title: "Imported Session",
							firstMessage: "Hello",
							cwd: "/work",
							modified: new Date().toISOString(),
						},
					],
				},
			}),
		),
		importForeignSession: vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "import_foreign_session",
				success: true,
				data: { sessionPath: "/tmp/s1.jsonl", sessionId: "s1", cwd: "/work" },
			}),
		),
	};
	(window as unknown as { omp: unknown }).omp = { rpc };
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	container = null;
	root = null;
	document.body.innerHTML = "";
	useUiStore.setState({ importDialogOpen: false });
	useSessionStore.getState().reset();
});

function ReactiveImportHost({ runtimeA, runtimeB }: { runtimeA: SessionRuntime; runtimeB: SessionRuntime }) {
	const activeTabId = useTabsStore(state => state.activeTabId);
	return (
		<I18nProvider>
			<SessionRuntimeProvider runtime={activeTabId === "tab-b" ? runtimeB : runtimeA}>
				<ImportForeignDialog />
			</SessionRuntimeProvider>
		</I18nProvider>
	);
}

describe("ImportForeignDialog", () => {
	it("ignores stale listForeignSessions responses when refreshed rapidly", async () => {
		const stale = Promise.withResolvers<RpcResponse>();
		rpc.listForeignSessions.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({
			type: "response",
			command: "list_foreign_sessions",
			success: true,
			data: {
				sessions: [{ id: "fresh", title: "Fresh Session", cwd: "/work", modified: new Date().toISOString() }],
			},
		});

		await mount();
		// Switch to Codex then back to Claude to trigger a second request while first is pending.
		const codexBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Codex");
		const claudeBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Claude");
		await act(async () => codexBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
		await act(async () => claudeBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
		await flush();

		await act(async () => {
			stale.resolve({
				type: "response",
				command: "list_foreign_sessions",
				success: true,
				data: {
					sessions: [{ id: "stale", title: "Stale Session", cwd: "/work", modified: new Date().toISOString() }],
				},
			});
		});
		await flush();
		expect(document.body.textContent).not.toContain("Stale Session");
	});

	it("deselects a single imported session when openTab fails and clears importError on source switch", async () => {
		await mount();
		const checkbox = document.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement;
		expect(checkbox).not.toBeNull();
		await act(async () => reactProps(checkbox).onChange?.({ target: { checked: true } }));

		const importBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.includes("Import"));
		expect(importBtn).toBeDefined();
		await act(async () => importBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
		await flush();

		expect(rpc.importForeignSession).toHaveBeenCalledTimes(1);
		expect(document.querySelector('[role="alert"]')).not.toBeNull();
		// Already-imported session must be deselected so Import button is disabled.
		expect((importBtn as unknown as HTMLButtonElement).disabled).toBe(true);

		const codexBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Codex");
		await act(async () => codexBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
		await flush();
		expect(document.querySelector('[role="alert"]')).toBeNull();
	});

	it("closes cleanly after a single-session import even when openTab switches tabs and replaces tabRpc", async () => {
		const command = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "list_foreign_sessions") {
				return {
					type: "response",
					command: cmd.type,
					success: true,
					data: {
						sessions: [
							{
								id: "s1",
								title: "Imported Session",
								firstMessage: "Hello",
								cwd: "/work",
								modified: new Date().toISOString(),
							},
						],
					},
				};
			}
			if (cmd.type === "import_foreign_session") {
				return {
					type: "response",
					command: cmd.type,
					success: true,
					data: { sessionPath: "/tmp/s1.jsonl", sessionId: "s1", cwd: "/work" },
				};
			}
			return { type: "response", command: cmd.type, success: true, data: {} };
		});
		const runtimeA: SessionRuntime = { tabId: "tab-a", command, stores: new Map() };
		const runtimeB: SessionRuntime = { tabId: "tab-b", command, stores: new Map() };

		useTabsStore.setState({ activeTabId: "tab-a" });
		openTab.mockImplementationOnce(async () => {
			// Simulate openTab activating the newly created tab before resolving,
			// which causes SessionRuntimeProvider to pass a new tabRpc.
			useTabsStore.setState({ activeTabId: "tab-b" });
			await Promise.resolve();
			return "tab-b";
		});

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as unknown as Node);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(<ReactiveImportHost runtimeA={runtimeA} runtimeB={runtimeB} />);
		});
		await flush();

		const checkbox = document.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement;
		await act(async () => reactProps(checkbox).onChange?.({ target: { checked: true } }));

		const importBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.includes("Import"));
		await act(async () => importBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
		await flush();

		expect(openTab).toHaveBeenCalledWith({ cwd: "/work", sessionPath: "/tmp/s1.jsonl" });
		expect(useUiStore.getState().importDialogOpen).toBe(false);
	});

	it("clears importing state when tabRpc changes mid-import so the modal does not deadlock", async () => {
		const pendingImport = Promise.withResolvers<RpcResponse>();
		const command = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "list_foreign_sessions") {
				return {
					type: "response",
					command: cmd.type,
					success: true,
					data: {
						sessions: [
							{ id: "s1", title: "One", cwd: "/work", modified: new Date().toISOString() },
							{ id: "s2", title: "Two", cwd: "/work", modified: new Date().toISOString() },
						],
					},
				};
			}
			if (cmd.type === "import_foreign_session") return pendingImport.promise;
			return { type: "response", command: cmd.type, success: true, data: {} };
		});
		const runtimeA: SessionRuntime = { tabId: "tab-a", command, stores: new Map() };
		const runtimeB: SessionRuntime = { tabId: "tab-b", command, stores: new Map() };

		const renderWithRuntime = async (runtime: SessionRuntime) => {
			await act(async () => {
				root?.render(
					<I18nProvider>
						<SessionRuntimeProvider runtime={runtime}>
							<ImportForeignDialog />
						</SessionRuntimeProvider>
					</I18nProvider>,
				);
			});
		};

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as unknown as Node);
		root = createRoot(container as unknown as Element);
		await renderWithRuntime(runtimeA);
		await flush();

		const checkboxes = [...document.querySelectorAll('input[type="checkbox"]')];
		for (const cb of checkboxes) {
			await act(async () => reactProps(cb).onChange?.({ target: { checked: true } }));
		}
		const importBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.includes("Import"));
		await act(async () => importBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));

		// Switch tabRpc while import is in flight.
		await renderWithRuntime(runtimeB);
		await flush();

		// Escape must close the dialog cleanly (importing must have been cleared).
		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(esc, { key: { value: "Escape" }, isComposing: { value: false } });
		await act(async () => {
			document.dispatchEvent(esc);
		});
		expect(useUiStore.getState().importDialogOpen).toBe(false);

		pendingImport.resolve({
			type: "response",
			command: "import_foreign_session",
			success: true,
			data: { sessionPath: "/tmp/s1.jsonl", sessionId: "s1", cwd: "/work" },
		});
		await flush();
	});
});
