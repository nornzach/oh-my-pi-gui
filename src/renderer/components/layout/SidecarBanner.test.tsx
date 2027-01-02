/**
 * SidecarBanner contract: the crash loop is reported as progress (amber,
 * "attempt N/M" from main's structured restart field, never by parsing English),
 * an exhausted loop as an error, and the close button actually hides the banner
 * for the diagnostic it was clicked on.
 */
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { useUiStore } from "../../stores/ui";
import { SidecarBanner } from "./SidecarBanner";

const { document, window, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, { document, window, HTMLElement, Element, Node, IS_REACT_ACT_ENVIRONMENT: true });
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

const restart = vi.fn(() => Promise.resolve());
const setProject = vi.fn(async () => true);
const showOpenDialog = vi.fn(async () => null as string[] | null);
Object.assign(window, { omp: { sidecar: { restart, setProject }, system: { showOpenDialog } } });

interface TestElement {
	textContent: string | null;
	className: string;
	click: () => void;
	remove: () => void;
	querySelectorAll: (selector: string) => TestElement[];
}

let container: TestElement;
let root: Root;

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
}

function bannerDiv(): TestElement {
	return container.querySelectorAll("div")[0] as unknown as TestElement;
}

async function click(index: number): Promise<void> {
	const button = container.querySelectorAll("button")[index] as unknown as TestElement;
	await act(async () => {
		button.click();
	});
}

afterEach(async () => {
	await act(async () => {
		root.unmount();
	});
	container.remove();
	useSessionStore.getState().reset();
	useTabsStore.setState({ tabs: [], activeTabId: null });
	useUiStore.setState({
		sidecarError: null,
		sidecarRestart: null,
		sidecarDismissed: false,
		sidecarBannerByTab: {},
	});
	restart.mockClear();
	setProject.mockClear();
	showOpenDialog.mockReset();
	showOpenDialog.mockResolvedValue(null);
});

describe("SidecarBanner", () => {
	it("reports an in-progress restart attempt instead of hiding it", async () => {
		useSessionStore.getState().setStatus("restarting", "/tmp/project");
		useUiStore.getState().setSidecarError("Exit code 3 — dyld: Library not loaded", {
			attempt: 2,
			maxAttempts: 3,
		});
		await mount(<SidecarBanner />);

		expect(container.textContent).toContain("Agent restarting");
		expect(container.textContent).toContain("Restart attempt 2/3");
		expect(container.textContent).toContain("The agent stopped unexpectedly.");
		expect(container.textContent).not.toContain("dyld");
		expect((container as unknown as Element).querySelector("[title]")?.getAttribute("title")).toBe(
			"Exit code 3 — dyld: Library not loaded",
		);
		// Progress is not a failure: amber, and not the "Agent unavailable" error card.
		expect(bannerDiv().className).toContain("--omp-warning");
		expect(container.textContent).not.toContain("Agent unavailable");
	});

	it("marks an exhausted crash loop as a failure with the last reason", async () => {
		useSessionStore.getState().setStatus("error", "/tmp/project");
		useUiStore.getState().setSidecarError("Exit code 1 — omp: command not found", {
			attempt: 3,
			maxAttempts: 3,
		});
		await mount(<SidecarBanner />);

		expect(container.textContent).toContain("Agent unavailable");
		expect(container.textContent).toContain("Gave up after 3 restart attempts");
		expect((container as unknown as Element).querySelector("[title]")?.getAttribute("title")).toContain(
			"omp: command not found",
		);
		expect(bannerDiv().className).toContain("--omp-error");
	});

	it("hides the banner on close even while the status itself is the error", async () => {
		useSessionStore.getState().setStatus("error", "/tmp/project");
		useUiStore.getState().setSidecarError("Exit code 1", null);
		await mount(<SidecarBanner />);
		expect(container.textContent).toContain("Agent unavailable");

		// Close is the second button (the first is Restart).
		await click(1);
		expect(container.textContent).toBe("");
	});

	it("shows the next diagnostic after a dismissal", async () => {
		useSessionStore.getState().setStatus("restarting", "/tmp/project");
		useUiStore.getState().setSidecarError("Exit code 3", { attempt: 1, maxAttempts: 3 });
		await mount(<SidecarBanner />);
		await click(1);
		expect(container.textContent).toBe("");

		await act(async () => {
			useUiStore.getState().setSidecarError("Exit code 4", { attempt: 2, maxAttempts: 3 });
		});
		expect(container.textContent).toContain("Restart attempt 2/3");
		expect((container as unknown as Element).querySelector("[title]")?.getAttribute("title")).toBe("Exit code 4");
	});

	it("stays out of the way while the agent is healthy", async () => {
		useSessionStore.getState().setStatus("ready", "/tmp/project");
		await mount(<SidecarBanner />);
		expect(container.textContent).toBe("");
	});

	it("surfaces an error instead of failing silently when restart rejects", async () => {
		restart.mockRejectedValueOnce(new Error("spawn ENOENT"));
		useSessionStore.getState().setStatus("error", "/tmp/project");
		useUiStore.getState().setSidecarError("Exit code 1", null);
		await mount(<SidecarBanner />);

		await click(0);
		await act(async () => {
			await Promise.resolve();
		});
		expect(restart).toHaveBeenCalledOnce();
		expect(useUiStore.getState().sidecarError).toBeTruthy();
		expect(container.textContent).toContain("Agent unavailable");
	});

	it("isolates sidecar banner errors per tab and switches cleanly across healthy/crashed tabs", async () => {
		useTabsStore.setState({ activeTabId: "tab-a" });
		useSessionStore.getState().setStatus("error", "/tmp/a");
		useUiStore.getState().setSidecarError("Tab A crashed", null, "tab-a");
		await mount(<SidecarBanner />);
		expect(container.textContent).toContain("Agent unavailable");

		// Switching to healthy tab-b clears visible banner without deleting tab-a's entry.
		await act(async () => {
			useTabsStore.setState({ activeTabId: "tab-b" });
			useSessionStore.getState().setStatus("ready", "/tmp/b");
			useUiStore.getState().syncSidecarBannerForTab("tab-b");
		});
		expect(container.textContent).toBe("");

		// Switching back to tab-a restores its banner.
		await act(async () => {
			useTabsStore.setState({ activeTabId: "tab-a" });
			useSessionStore.getState().setStatus("error", "/tmp/a");
			useUiStore.getState().syncSidecarBannerForTab("tab-a");
		});
		expect(container.textContent).toContain("Agent unavailable");
		expect((container as unknown as Element).querySelector("[title]")?.getAttribute("title")).toBe("Tab A crashed");
	});

	it("shows missing-workspace hint and Choose Folder CTA that relocates the tab cwd (UX-B02)", async () => {
		const relocateTabCwd = vi.fn(async () => true);
		showOpenDialog.mockResolvedValueOnce(["/Users/test/recovered-project"]);
		useTabsStore.setState({
			activeTabId: "tab-missing",
			tabs: [
				{
					id: "tab-missing",
					cwd: "/Users/test/deleted-project",
					status: "error",
					errorCode: "missing_workspace",
					kind: "agent",
					unreadDone: false,
				},
			],
			relocateTabCwd,
		});
		useSessionStore.getState().setStatus("error", "/Users/test/deleted-project", "missing_workspace");
		useUiStore.getState().setSidecarError("Workspace directory does not exist", null, "tab-missing");
		await mount(<SidecarBanner />);

		expect(container.textContent).toContain(
			"This folder no longer exists on disk. Choose a replacement folder to recover this tab.",
		);
		const buttons = container.querySelectorAll("button");
		const chooseBtn = buttons.find(btn => (btn.textContent ?? "").includes("Choose Folder"));
		const restartBtn = buttons.find(btn => (btn.textContent ?? "").includes("Restart"));
		expect(chooseBtn).toBeDefined();
		expect(restartBtn).toBeDefined();

		await act(async () => {
			chooseBtn?.click();
			await Promise.resolve();
		});
		expect(showOpenDialog).toHaveBeenCalledWith(undefined, { directory: true });
		expect(relocateTabCwd).toHaveBeenCalledWith("tab-missing", "/Users/test/recovered-project");
	});

	it("does nothing when Choose Folder dialog is cancelled (UX-B02)", async () => {
		const relocateTabCwd = vi.fn(async () => true);
		showOpenDialog.mockResolvedValueOnce(null);
		useTabsStore.setState({
			activeTabId: "tab-missing-cancel",
			tabs: [
				{
					id: "tab-missing-cancel",
					cwd: "/Users/test/deleted-project",
					status: "error",
					errorCode: "missing_workspace",
					kind: "agent",
					unreadDone: false,
				},
			],
			relocateTabCwd,
		});
		useSessionStore.getState().setStatus("error", "/Users/test/deleted-project", "missing_workspace");
		await mount(<SidecarBanner />);

		const chooseBtn = container
			.querySelectorAll("button")
			.find(btn => (btn.textContent ?? "").includes("Choose Folder"));
		expect(chooseBtn).toBeDefined();
		await act(async () => {
			chooseBtn?.click();
			await Promise.resolve();
		});
		expect(showOpenDialog).toHaveBeenCalledOnce();
		expect(relocateTabCwd).not.toHaveBeenCalled();
	});
});
