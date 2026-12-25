import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotComputer, BotProfile } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotComputerPanel } from "./BotComputerPanel";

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
globals.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const initialBotState = useBotHostStore.getState();
let container: HTMLDivElement | null = null;
let root: Root | null = null;

const BOT_A: BotProfile = {
	id: "bot-comp-a",
	name: "Alpha Desk",
	avatar: "AD",
	avatarShape: "shield",
	avatarColor: "#4F7DF3",
	instructions: "Desktop ops",
	model: "",
	engine: "omp",
	status: "ready",
	workDir: "/Users/alice/workspace/alpha",
	containerProfile: "desktop",
	createdAt: 1000,
	updatedAt: 1000,
};

const BOT_B: BotProfile = {
	...BOT_A,
	id: "bot-comp-b",
	name: "Beta Desk",
	workDir: "/Users/alice/workspace/beta",
};

function makeComputer(botId: string, overrides: Partial<BotComputer> = {}): BotComputer {
	return {
		botId,
		state: "running",
		profile: "desktop",
		containerId: `cid-${botId}`,
		ip: "172.18.0.10",
		takeover: false,
		...overrides,
	};
}

async function mount(node: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
}

async function rerender(node: ReactElement): Promise<void> {
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
}

function setReactValue(el: HTMLInputElement | HTMLTextAreaElement | null, value: string): void {
	if (!el) throw new Error("Form element not found");
	const record = el as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(k => k.startsWith("__reactProps$"));
	const props = propsKey
		? (record[propsKey] as { onChange?: (e: { target: { value: string } }) => void } | undefined)
		: undefined;
	props?.onChange?.({ target: { value } });
}

function triggerReactKeyDown(
	el: HTMLInputElement | HTMLTextAreaElement | null,
	event: { key: string; isComposing?: boolean },
): void {
	if (!el) throw new Error("Element not found");
	const record = el as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(k => k.startsWith("__reactProps$"));
	const props = propsKey
		? (record[propsKey] as { onKeyDown?: (ev: Record<string, unknown>) => void } | undefined)
		: undefined;
	props?.onKeyDown?.({
		key: event.key,
		nativeEvent: { key: event.key, isComposing: Boolean(event.isComposing) },
		preventDefault: () => {},
	});
}

function triggerFileInput(el: HTMLInputElement | null, file: File): void {
	if (!el) throw new Error("File input not found");
	const record = el as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(k => k.startsWith("__reactProps$"));
	const props = propsKey
		? (record[propsKey] as { onChange?: (ev: Record<string, unknown>) => void } | undefined)
		: undefined;
	props?.onChange?.({
		target: { files: [file] },
		currentTarget: { value: "fakepath" },
	});
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	vi.restoreAllMocks();
});

describe("BotComputerPanel comprehensive audit", () => {
	it("treats local-docker as Docker desktop even if stale hostBackend='native' or native-host capability lingers", async () => {
		const createWatchVncUrl = vi.fn(async () => "https://local-docker/vnc/watch");
		useBotHostStore.setState({
			hostMode: "local-docker",
			hostBackend: "native",
			hostCapabilities: ["native-host"],
			connectionState: "connected",
			computers: { [BOT_A.id]: makeComputer(BOT_A.id) },
			filesCache: { [BOT_A.id]: { ".": [] } },
			listFiles: vi.fn(async () => []),
			refreshContainerStats: vi.fn(async () => null),
			createWatchVncUrl,
		});

		await mount(<BotComputerPanel bot={BOT_A} onOpenSettings={vi.fn()} />);
		await act(async () => {
			await Promise.resolve();
		});

		expect(createWatchVncUrl).toHaveBeenCalledWith(BOT_A.id);
		expect(document.querySelector("iframe")?.getAttribute("src")).toBe("https://local-docker/vnc/watch");
	});

	it("retries VNC ticket on error, reconnects VNC after restart/recreate, guards container double-click, and skips stats on stop", async () => {
		let vncAttempt = 0;
		const createWatchVncUrl = vi.fn(async () => {
			vncAttempt += 1;
			if (vncAttempt === 1) throw new Error("Xvnc starting");
			return `https://vnc.example.com/watch?attempt=${vncAttempt}`;
		});
		const restartDeferred = Promise.withResolvers<BotComputer>();
		const restartComputer = vi.fn(() => restartDeferred.promise);
		const stopComputer = vi.fn(async () => makeComputer(BOT_A.id, { state: "stopped" }));
		const refreshContainerStats = vi.fn(async () => null);

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "docker",
			connectionState: "connected",
			computers: { [BOT_A.id]: makeComputer(BOT_A.id) },
			filesCache: { [BOT_A.id]: { ".": [] } },
			listFiles: vi.fn(async () => []),
			refreshContainerStats,
			createWatchVncUrl,
			restartComputer,
			stopComputer,
		});

		await mount(<BotComputerPanel bot={BOT_A} onOpenSettings={vi.fn()} />);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		// First VNC ticket failed -> Retry button is rendered and recovers VNC cleanly.
		expect(document.body.textContent).toContain("Xvnc starting");
		const retryBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === "Retry");
		expect(retryBtn).toBeDefined();
		await act(async () => {
			retryBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(document.querySelector("iframe")?.getAttribute("src")).toBe("https://vnc.example.com/watch?attempt=2");

		// Open container details and double-click Restart synchronously -> only ONE restartComputer call fires.
		const detailsToggle = document.querySelector('button[aria-expanded="false"]') as HTMLButtonElement | null;
		await act(async () => {
			detailsToggle?.click();
		});
		const restartBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("Restart"));
		expect(restartBtn).toBeDefined();
		await act(async () => {
			restartBtn?.click();
			restartBtn?.click();
		});
		expect(restartComputer).toHaveBeenCalledTimes(1);

		// Resolving restart refreshes VNC ticket automatically (attempt 3).
		await act(async () => {
			restartDeferred.resolve(makeComputer(BOT_A.id));
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(createWatchVncUrl).toHaveBeenCalledTimes(3);
		expect(document.querySelector("iframe")?.getAttribute("src")).toBe("https://vnc.example.com/watch?attempt=3");

		// Stopping container must NOT trigger refreshContainerStats.
		refreshContainerStats.mockClear();
		const stopBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("Stop"));
		await act(async () => {
			stopBtn?.click();
			await Promise.resolve();
		});
		expect(stopComputer).toHaveBeenCalledTimes(1);
		expect(refreshContainerStats).not.toHaveBeenCalled();
	});

	it("preserves dirty state when typing during an in-flight save, blocks editing during readFile, and guards upload overwrite + breadcrumbs", async () => {
		const readDeferred = Promise.withResolvers<string>();
		const saveDeferred = Promise.withResolvers<void>();
		const readFile = vi.fn(() => readDeferred.promise);
		const writeFile = vi.fn(() => saveDeferred.promise);
		const listFiles = vi.fn(async () => []);

		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			filesCache: {
				[BOT_A.id]: {
					".": [
						{ name: "app.ts", path: "app.ts", kind: "file", size: 20, updatedAt: Date.now() },
						{ name: "sub", path: "sub/deep/", kind: "dir", size: 0, updatedAt: Date.now() },
					],
					"sub/deep/": [
						{ name: "nested.txt", path: "sub/deep/nested.txt", kind: "file", size: 5, updatedAt: Date.now() },
					],
				},
			},
			listFiles,
			readFile,
			writeFile,
		});

		await mount(<BotComputerPanel bot={BOT_A} onOpenSettings={vi.fn()} />);

		// Click app.ts -> while readFile is in flight, textarea must NOT be rendered editable yet.
		const appBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("app.ts"));
		await act(async () => {
			appBtn?.click();
		});
		expect(document.querySelector('textarea[aria-label="app.ts"]')).toBeNull();

		// Resolve readFile -> textarea appears.
		await act(async () => {
			readDeferred.resolve("const a = 1;");
			await Promise.resolve();
		});
		const editor = document.querySelector('textarea[aria-label="app.ts"]') as HTMLTextAreaElement | null;
		expect(editor).not.toBeNull();

		// Dirty file and double-click Save synchronously -> writeFile called ONLY once.
		await act(async () => {
			setReactValue(editor, "const a = 2;");
		});
		const saveBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Write",
		);
		expect(saveBtn?.disabled).toBe(false);
		await act(async () => {
			saveBtn?.click();
			saveBtn?.click();
		});
		expect(writeFile).toHaveBeenCalledTimes(1);

		// Type NEW unsaved edit while save is still in flight -> resolving save must KEEP fileDirty=true!
		await act(async () => {
			setReactValue(editor, "const a = 3;");
		});
		await act(async () => {
			saveDeferred.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(saveBtn?.disabled).toBe(false);
		expect(document.body.textContent).toContain("app.ts *");

		// Uploading a file with the SAME name ("app.ts") while dirty must prompt discard BEFORE calling writeFile!
		const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement | null;
		const collidingFile = new File(["uploaded"], "app.ts", { type: "text/plain" });
		await act(async () => {
			triggerFileInput(fileInput, collidingFile);
		});
		expect(writeFile).toHaveBeenCalledTimes(1); // Not written yet!
		expect(document.body.textContent).toContain("Unsaved changes");

		// Cancel discard -> still not written.
		const cancelBtn = Array.from(document.querySelectorAll('[role="dialog"] button')).find(
			b => b.textContent?.trim() === "Cancel",
		) as HTMLButtonElement | undefined;
		await act(async () => {
			cancelBtn?.click();
		});
		expect(writeFile).toHaveBeenCalledTimes(1);

		// Navigate into trailing-slash dir ("sub/deep/") after discarding dirty edits, then Up goes to "sub" (not "sub/deep") and breadcrumb "." navigates to root.
		const subBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("sub"));
		await act(async () => {
			subBtn?.click();
		});
		const discardBtn = Array.from(document.querySelectorAll('[role="dialog"] button')).find(b =>
			b.textContent?.includes("Discard changes"),
		) as HTMLButtonElement | undefined;
		await act(async () => {
			discardBtn?.click();
			await Promise.resolve();
		});
		const upBtn = document.querySelector('button[aria-label="Up one folder"]') as HTMLButtonElement | null;
		listFiles.mockClear();
		await act(async () => {
			upBtn?.click();
			await Promise.resolve();
		});
		expect(listFiles).toHaveBeenCalledWith(BOT_A.id, "sub");

		const rootCrumb = Array.from(document.querySelectorAll<HTMLButtonElement>("nav button")).find(
			b => b.textContent?.trim() === ".",
		);
		expect(rootCrumb).toBeDefined();
		listFiles.mockClear();
		await act(async () => {
			rootCrumb?.click();
			await Promise.resolve();
		});
		expect(listFiles).toHaveBeenCalledWith(BOT_A.id, ".");
	});

	it("renders ANSI terminal output cleanly, preserves draft across Up/Down history, deduplicates history, guards double-submit & IME, and resets state on bot switch", async () => {
		const runDeferred = Promise.withResolvers<{ exitCode: number; stdout: string; stderr: string }>();
		const runTerminal = vi
			.fn<(botId: string, cmd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>>()
			.mockImplementationOnce(() => runDeferred.promise)
			.mockResolvedValue({ exitCode: 0, stdout: "\x1b[32mPASS\x1b[0m all checks\n", stderr: "" });
		const writeText = vi.fn(async () => {});
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: { clipboard: { writeText } },
		});

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostCapabilities: ["native-host"],
			connectionState: "connected",
			filesCache: { [BOT_A.id]: { ".": [] }, [BOT_B.id]: { ".": [] } },
			listFiles: vi.fn(async () => []),
			runTerminal,
		});

		await mount(<BotComputerPanel bot={BOT_A} onOpenSettings={vi.fn()} />);

		// Expand Advanced -> Remote Shell
		const advBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("Advanced"));
		await act(async () => {
			advBtn?.click();
		});
		const input = document.querySelector('input[aria-label="Terminal"]') as HTMLInputElement | null;
		expect(input).not.toBeNull();

		// Whitespace-only Enter does nothing; IME composing Enter does nothing.
		await act(async () => {
			setReactValue(input, "   ");
			triggerReactKeyDown(input, { key: "Enter" });
		});
		expect(runTerminal).not.toHaveBeenCalled();

		await act(async () => {
			setReactValue(input, "echo hi");
			triggerReactKeyDown(input, { key: "Enter", isComposing: true });
		});
		expect(runTerminal).not.toHaveBeenCalled();

		// Synchronous double Enter fires runTerminal ONLY once.
		await act(async () => {
			triggerReactKeyDown(input, { key: "Enter" });
			triggerReactKeyDown(input, { key: "Enter" });
		});
		expect(runTerminal).toHaveBeenCalledTimes(1);

		await act(async () => {
			runDeferred.resolve({ exitCode: 0, stdout: "\x1b[32mGREEN\x1b[0m ok\n", stderr: "" });
			await Promise.resolve();
		});

		// ANSI escape sequences must NOT appear literally in rendered terminal output.
		const pre = document.querySelector("pre");
		expect(pre?.textContent).toContain("GREEN ok");
		expect(pre?.textContent).not.toContain("\x1b[");

		// Copy output button copies terminal text.
		const copyBtn = document.querySelector('button[aria-label="Copy"]') as HTMLButtonElement | null;
		expect(copyBtn).not.toBeNull();
		await act(async () => {
			copyBtn?.click();
			await Promise.resolve();
		});
		expect(writeText).toHaveBeenCalledWith(expect.stringContaining("GREEN ok"));

		// Draft preserved across ArrowUp -> ArrowDown!
		await act(async () => {
			setReactValue(input, "git sta");
		});
		await act(async () => {
			triggerReactKeyDown(input, { key: "ArrowUp" });
		});
		expect((document.querySelector('input[aria-label="Terminal"]') as HTMLInputElement).value).toBe("echo hi");
		await act(async () => {
			triggerReactKeyDown(input, { key: "ArrowDown" });
		});
		expect((document.querySelector('input[aria-label="Terminal"]') as HTMLInputElement).value).toBe("git sta");

		// Switching bot prop resets terminal output and command draft cleanly.
		await rerender(<BotComputerPanel bot={BOT_B} onOpenSettings={vi.fn()} />);
		expect(document.querySelector("pre")).toBeNull();
		expect((document.querySelector('input[aria-label="Terminal"]') as HTMLInputElement).value).toBe("");
	});

	it("catches rejected local openPath IPC without unhandled rejections", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		const prevOmp = (window as unknown as Record<string, unknown>).omp;
		(window as unknown as Record<string, unknown>).omp = {
			system: {
				openPath: vi.fn(async () => {
					throw new Error("Finder unavailable");
				}),
			},
		};
		try {
			useBotHostStore.setState({
				hostMode: "local",
				connectionState: "connected",
				filesCache: { [BOT_A.id]: { ".": [] } },
				listFiles: vi.fn(async () => []),
			});

			await mount(<BotComputerPanel bot={BOT_A} onOpenSettings={vi.fn()} />);
			const openBtn = Array.from(document.querySelectorAll("button")).find(b =>
				b.textContent?.includes("Open folder"),
			);
			expect(openBtn).toBeDefined();
			await act(async () => {
				openBtn?.click();
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(document.body.textContent).toContain("Finder unavailable");
			expect(unhandled).toHaveLength(0);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			(window as unknown as Record<string, unknown>).omp = prevOmp;
		}
	});

	it("reports fileDirty state via onDirtyChange on edit, save, and unmount", async () => {
		const onDirtyChange = vi.fn();
		const readFile = vi.fn(async () => "initial text");
		const writeFile = vi.fn(async () => {});
		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			filesCache: {
				[BOT_A.id]: {
					".": [{ name: "notes.txt", path: "notes.txt", kind: "file", size: 12, updatedAt: 1 }],
				},
			},
			listFiles: vi.fn(async () => []),
			readFile,
			writeFile,
		});

		await mount(<BotComputerPanel bot={BOT_A} onOpenSettings={vi.fn()} onDirtyChange={onDirtyChange} />);
		expect(onDirtyChange).toHaveBeenLastCalledWith(false);

		const fileBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("notes.txt"));
		await act(async () => {
			fileBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});

		const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="notes.txt"]');
		expect(editor).not.toBeNull();
		await act(async () => {
			setReactValue(editor, "edited text");
		});
		expect(onDirtyChange).toHaveBeenLastCalledWith(true);

		const saveBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === "Write");
		expect(saveBtn).toBeDefined();
		await act(async () => {
			saveBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(writeFile).toHaveBeenCalledWith(BOT_A.id, "notes.txt", "edited text");
		expect(onDirtyChange).toHaveBeenLastCalledWith(false);

		await act(async () => {
			setReactValue(editor, "unsaved again");
		});
		expect(onDirtyChange).toHaveBeenLastCalledWith(true);

		await act(async () => {
			root?.unmount();
			root = null;
		});
		expect(onDirtyChange).toHaveBeenLastCalledWith(false);
	});

	it("uses monotonic scopeSeqRef across A->B->A bounce and preserves new unsaved edits during uploadFileNow", async () => {
		const cmdDeferred1 = Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>();
		const cmdDeferred2 = Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>();
		let cmdCall = 0;
		const runTerminal = vi.fn(() => {
			cmdCall += 1;
			return cmdCall === 1 ? cmdDeferred1.promise : cmdDeferred2.promise;
		});
		const uploadDeferred = Promise.withResolvers<void>();
		const writeFile = vi.fn(() => uploadDeferred.promise);
		const readFile = vi.fn(async () => "clean original");

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			connection: { baseUrl: "https://host-1.example.com", token: "tok" },
			connectionState: "connected",
			connected: true,
			filesCache: {
				[BOT_A.id]: {
					".": [{ name: "a.txt", path: "a.txt", kind: "file", size: 14, updatedAt: 1 }],
				},
				[BOT_B.id]: { ".": [] },
			},
			listFiles: vi.fn(async () => []),
			readFile,
			writeFile,
			runTerminal,
		});

		await mount(<BotComputerPanel bot={BOT_A} onOpenSettings={vi.fn()} />);

		// Expand Advanced -> Remote Shell
		const advBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("Advanced"));
		await act(async () => {
			advBtn?.click();
		});

		// 1. Start slow terminal command in scope A, bounce A -> B -> A, start command 2.
		const termInput = document.querySelector<HTMLInputElement>('input[aria-label="Terminal"]')!;
		await act(async () => {
			setReactValue(termInput, "sleep 30");
		});
		await act(async () => {
			triggerReactKeyDown(termInput, { key: "Enter" });
		});
		expect(runTerminal).toHaveBeenCalledTimes(1);

		await rerender(<BotComputerPanel bot={BOT_B} onOpenSettings={vi.fn()} />);
		await rerender(<BotComputerPanel bot={BOT_A} onOpenSettings={vi.fn()} />);

		const termInput2 = document.querySelector<HTMLInputElement>('input[aria-label="Terminal"]')!;
		await act(async () => {
			setReactValue(termInput2, "echo second");
		});
		await act(async () => {
			triggerReactKeyDown(termInput2, { key: "Enter" });
		});
		expect(runTerminal).toHaveBeenCalledTimes(2);

		// Stale command 1 resolves: MUST NOT clear command 2's running lock!
		await act(async () => {
			cmdDeferred1.resolve({ stdout: "stale output", stderr: "", exitCode: 0 });
			await Promise.resolve();
			await Promise.resolve();
		});
		await act(async () => {
			setReactValue(termInput2, "echo blocked");
		});
		await act(async () => {
			triggerReactKeyDown(termInput2, { key: "Enter" });
		});
		expect(runTerminal).toHaveBeenCalledTimes(2);
		expect(document.body.textContent).not.toContain("stale output");

		await act(async () => {
			cmdDeferred2.resolve({ stdout: "fresh output", stderr: "", exitCode: 0 });
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(document.body.textContent).toContain("fresh output");

		// 2. Open clean a.txt, start uploading b.txt, type unsaved edits into a.txt while upload is in-flight.
		const fileBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("a.txt"));
		await act(async () => {
			fileBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="a.txt"]');
		expect(editor).not.toBeNull();

		const uploadInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
		const uploadedBytes = new TextEncoder().encode("uploaded b content");
		const fakeFile = {
			name: "b.txt",
			type: "text/plain",
			size: uploadedBytes.byteLength,
			arrayBuffer: async () => uploadedBytes.buffer,
		} as unknown as File;
		const rec = uploadInput as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
		const props = propsKey ? (rec[propsKey] as { onChange?: (e: object) => void } | undefined) : undefined;
		await act(async () => {
			props?.onChange?.({ target: { files: [fakeFile], value: "" }, currentTarget: { value: "" } });
			await Promise.resolve();
		});

		// User edits a.txt while b.txt upload is still awaiting writeFile.
		await act(async () => {
			setReactValue(editor, "my precious unsaved edits");
		});
		await act(async () => {
			uploadDeferred.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		// Editor MUST stay on a.txt (not overwritten by b.txt) with the user's unsaved edits intact!
		expect(document.querySelector('textarea[aria-label="a.txt"]')).not.toBeNull();
		expect(document.querySelector('textarea[aria-label="b.txt"]')).toBeNull();
		expect(document.body.textContent).toContain("a.txt *");
		writeFile.mockResolvedValueOnce(undefined);
		const saveBtn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === "Write");
		await act(async () => {
			saveBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(writeFile).toHaveBeenLastCalledWith(BOT_A.id, "a.txt", "my precious unsaved edits");
	});
});
