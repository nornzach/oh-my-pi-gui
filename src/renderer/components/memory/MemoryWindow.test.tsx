import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcMemoryEdit, RpcMemoryOverview } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { KnowledgeView } from "./KnowledgeView";
import { OtherBackend } from "./MemoryIntro";
import { MemoryWindow } from "./MemoryWindow";
import { SourcesView } from "./SourcesView";
import { type MemoryProject, useMemoryProject } from "./use-memory-project";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, { document, window, Event, HTMLElement, Element, Node, IS_REACT_ACT_ENVIRONMENT: true });
Object.assign(window, { setInterval, clearInterval, setTimeout, clearTimeout });
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

type Handlers = Record<string, ((event: object) => unknown) | undefined>;

function reactProps(element: Element | null): Handlers {
	if (!element) return {};
	const record = element as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
	return (key ? record[key] : {}) as Handlers;
}

function makeOverview(patch: Partial<RpcMemoryOverview> = {}): RpcMemoryOverview {
	return {
		cwd: "/proj/a",
		root: "/mem/a",
		backend: "local",
		enabled: true,
		notes: [],
		lessons: [{ line: "- Remember this", text: "Remember this" }],
		summary: "Summary text",
		full: "",
		playbooks: [],
		injection: {
			tokens: { notes: 3000, summary: 3000, learned: 3000, budget: 5000 },
			notesIncluded: 1,
			lessonsIncluded: 1,
			summaryTruncated: false,
		},
		sources: [
			{
				threadId: "t1",
				state: "forgotten",
				updatedAt: Number.POSITIVE_INFINITY,
				forgottenAt: Number.NaN,
				title: "Forgotten session",
			},
		],
		consolidation: { pending: false },
		limits: { idleHours: 12, maxAgeDays: 30, perUpdate: 64 },
		models: {},
		...patch,
	};
}

let container: InstanceType<typeof HTMLElement>;
let root: Root;

async function flush(rounds = 3): Promise<void> {
	for (let i = 0; i < rounds; i++) {
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 0);
			await promise;
		});
	}
}

async function mount(node: React.ReactNode): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as never);
	await act(async () => {
		root.render(<I18nProvider>{node}</I18nProvider>);
	});
	await flush();
}

beforeEach(() => {
	useToastStore.setState({ toasts: [] });
	useSessionStore.setState({ status: "ready", cwd: "/proj/a" });
});

afterEach(async () => {
	if (root) await act(async () => root.unmount());
	container?.remove();
	document.body.innerHTML = "";
	useUiStore.setState({ memoryOpen: false, memoryTab: "knowledge" });
	vi.restoreAllMocks();
});

describe("KnowledgeView keepAsNote and BudgetMeter", () => {
	it("prevents double-click duplicate note creation and does not toast success when lesson delete fails", async () => {
		const addGate = Promise.withResolvers<{ ok: true }>();
		const edits: RpcMemoryEdit[] = [];
		const project: MemoryProject = {
			overview: makeOverview(),
			loading: false,
			error: null,
			connected: true,
			reload: async () => {},
			edit: vi.fn(async change => {
				edits.push(change);
				if (change.kind === "note") return addGate.promise;
				return { ok: false, reason: "not_found" as const };
			}),
			update: async () => true,
			setEnabled: async () => true,
		};

		await mount(<KnowledgeView onUpdate={() => {}} overview={makeOverview()} project={project} updating={false} />);

		// BudgetMeter over-budget segments scale proportionally without exceeding 100%.
		const meter = container.querySelector('[role="img"]');
		const segmentWidths = [...(meter?.querySelectorAll("span") ?? [])].map(el =>
			Number.parseFloat((el as HTMLElement).style.width),
		);
		const totalWidth = segmentWidths.reduce((sum, w) => sum + w, 0);
		expect(totalWidth).toBeCloseTo(100, 1);

		const keepBtn = container.querySelector('button[aria-label="Keep as note"]');
		expect(keepBtn).not.toBeNull();
		// Rapid double-click must only dispatch one add edit.
		await act(async () => {
			reactProps(keepBtn).onClick?.({});
			reactProps(keepBtn).onClick?.({});
		});
		expect(edits).toHaveLength(1);

		addGate.resolve({ ok: true });
		await flush();
		expect(edits).toHaveLength(2);
		// Second edit returned not_found -> warning toast, NOT success toast.
		const variants = useToastStore.getState().toasts.map(item => item.variant);
		expect(variants).toContain("warning");
		expect(variants).not.toContain("success");
	});
});

describe("SourcesView double-click guard and non-finite timestamp safety", () => {
	it("guards restore against duplicate clicks while in-flight and tolerates non-finite timestamps", async () => {
		const restoreGate = Promise.withResolvers<{ ok: true }>();
		const edit = vi.fn(async () => restoreGate.promise);
		const project: MemoryProject = {
			overview: makeOverview(),
			loading: false,
			error: null,
			connected: true,
			reload: async () => {},
			edit,
			update: async () => true,
			setEnabled: async () => true,
		};
		(window as unknown as { omp: unknown }).omp = {
			sessions: { list: vi.fn(async () => []) },
			events: { onSessionsChanged: () => () => {} },
		};

		await mount(<SourcesView onOpenSession={() => {}} overview={makeOverview()} project={project} />);
		const restoreBtn = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Restore"));
		expect(restoreBtn).not.toBeUndefined();

		await act(async () => {
			reactProps(restoreBtn ?? null).onClick?.({});
			reactProps(restoreBtn ?? null).onClick?.({});
		});
		expect(edit).toHaveBeenCalledTimes(1);
		restoreGate.resolve({ ok: true });
		await flush();
	});
});

describe("OtherBackend double-submit guard", () => {
	it("ignores duplicate clicks on Switch while async switch is in-flight", async () => {
		const gate = Promise.withResolvers<boolean>();
		const onSwitch = vi.fn(() => gate.promise);
		await mount(<OtherBackend backend="hindsight" onSwitch={onSwitch} />);
		const switchBtn = [...container.querySelectorAll("button")].find(b =>
			b.textContent?.includes("Use local memory"),
		);
		await act(async () => {
			reactProps(switchBtn ?? null).onClick?.({});
			reactProps(switchBtn ?? null).onClick?.({});
		});
		expect(onSwitch).toHaveBeenCalledTimes(1);
		gate.resolve(true);
		await flush();
	});
});

function MemoryProjectHarness({ cwd, onHandle }: { cwd: string | null; onHandle: (project: MemoryProject) => void }) {
	const project = useMemoryProject(true, cwd);
	onHandle(project);
	return <div>{project.overview?.summary ?? "none"}</div>;
}

describe("useMemoryProject race guards", () => {
	it("prevents an older in-flight reload from overwriting a newer edit response", async () => {
		const staleReload = Promise.withResolvers<unknown>();
		const ok = (data: unknown) => ({ type: "response" as const, command: "x", success: true as const, data });
		const editedOverview = makeOverview({ summary: "Fresh post-edit summary" });

		(window as unknown as { omp: unknown }).omp = {
			events: { onMemoryChanged: () => () => {} },
			rpc: {
				getMemoryOverview: vi.fn(() => staleReload.promise),
				editMemory: vi.fn(async () => ok({ result: { ok: true }, overview: editedOverview })),
			},
		};

		let handle: MemoryProject | null = null;
		await mount(
			<MemoryProjectHarness
				cwd="/proj/a"
				onHandle={project => {
					handle = project;
				}}
			/>,
		);
		await act(async () => {
			await handle?.edit({ kind: "note", action: "add", text: "keep" });
		});
		await flush();
		expect(container.textContent).toBe("Fresh post-edit summary");

		// Now resolve the older reload with stale data -> must NOT overwrite the post-edit overview!
		staleReload.resolve(ok(makeOverview({ summary: "Stale pre-edit summary" })));
		await flush();
		expect(container.textContent).toBe("Fresh post-edit summary");
	});
});

describe("MemoryWindow context menu trigger toggles", () => {
	it("toggles ProjectPicker and ProjectActions menus closed when clicking their trigger buttons while open", async () => {
		const ok = (data: unknown) => ({ type: "response" as const, command: "x", success: true as const, data });
		(window as unknown as { omp: unknown }).omp = {
			events: {
				onMemoryChanged: () => () => {},
				onSessionsChanged: () => () => {},
			},
			sessions: {
				list: vi.fn(async () => [
					{ id: "s1", path: "/s1.jsonl", cwd: "/proj/a", modified: new Date().toISOString() },
				]),
			},
			sidecar: {
				defaultWorkspace: vi.fn(async () => "/work"),
			},
			rpc: {
				getMemoryOverview: vi.fn(async () => ok(makeOverview())),
				editMemory: vi.fn(async () => ok({ result: { ok: true }, overview: makeOverview() })),
			},
		};
		useUiStore.setState({ memoryOpen: true, memoryTab: "knowledge" });

		await mount(<MemoryWindow />);
		await flush();

		const dispatchTriggerPressAndClick = async (btn: HTMLElement) => {
			const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true });
			Object.defineProperty(pointerDown, "eventPhase", { value: 0, writable: true, configurable: true });
			await act(async () => {
				btn.dispatchEvent(pointerDown);
			});
			const clickEvent = new Event("click", { bubbles: true, cancelable: true });
			Object.defineProperty(clickEvent, "eventPhase", { value: 0, writable: true, configurable: true });
			await act(async () => {
				btn.dispatchEvent(clickEvent);
			});
			await flush();
		};

		// 1. ProjectPicker toggle
		const pickerBtn = [...document.querySelectorAll('button[aria-haspopup="menu"]')].find(
			b => b.getAttribute("aria-label") !== "More memory actions",
		) as unknown as HTMLElement | undefined;
		expect(pickerBtn).toBeDefined();
		await dispatchTriggerPressAndClick(pickerBtn!);
		expect(document.querySelector('[role="menu"]')).not.toBeNull();
		expect(pickerBtn?.getAttribute("aria-expanded")).toBe("true");

		// Clicking trigger while open (pointerdown + click) must toggle closed rather than close & reopen.
		await dispatchTriggerPressAndClick(pickerBtn!);
		expect(document.querySelector('[role="menu"]')).toBeNull();
		expect(pickerBtn?.getAttribute("aria-expanded")).toBe("false");

		// Open ProjectPicker and pick "/proj/a" so ProjectActions renders.
		await dispatchTriggerPressAndClick(pickerBtn!);
		const projectItem = [...document.querySelectorAll('[role="menuitem"]')].find(item =>
			item.textContent?.includes("/proj/a"),
		) as unknown as HTMLElement | undefined;
		expect(projectItem).toBeDefined();
		await act(async () => {
			const clickEvent = new Event("click", { bubbles: true, cancelable: true });
			Object.defineProperty(clickEvent, "eventPhase", { value: 0, writable: true, configurable: true });
			projectItem?.dispatchEvent(clickEvent);
		});
		await flush();

		// 2. ProjectActions toggle
		const actionsBtn = document.querySelector(
			'button[aria-label="More memory actions"]',
		) as unknown as HTMLElement | null;
		expect(actionsBtn).not.toBeNull();
		await dispatchTriggerPressAndClick(actionsBtn!);
		expect(document.querySelector('[role="menu"]')).not.toBeNull();
		expect(actionsBtn?.getAttribute("aria-expanded")).toBe("true");

		await dispatchTriggerPressAndClick(actionsBtn!);
		expect(document.querySelector('[role="menu"]')).toBeNull();
		expect(actionsBtn?.getAttribute("aria-expanded")).toBe("false");
	});

	it("shows an error state with a Restart button instead of an infinite spinner when the sidecar errors or exits", async () => {
		const restart = vi.fn(async () => {});
		(window as unknown as { omp: unknown }).omp = {
			events: {
				onMemoryChanged: () => () => {},
				onSessionsChanged: () => () => {},
			},
			sessions: { list: vi.fn(async () => []) },
			sidecar: {
				defaultWorkspace: vi.fn(async () => "/work"),
				restart,
			},
			rpc: {
				getMemoryOverview: vi.fn(),
			},
		};
		useSessionStore.setState({ status: "error", cwd: "/proj/a" });
		useUiStore.setState({ memoryOpen: true, memoryTab: "knowledge", sidecarError: "Agent failed to start" });

		await mount(<MemoryWindow />);
		await flush();

		expect(document.body.textContent).toContain("Agent failed to start");
		expect(document.body.textContent).not.toContain("Waiting for omp to start");
		const restartBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Restart"));
		expect(restartBtn).toBeDefined();
		await act(async () => {
			reactProps(restartBtn ?? null).onClick?.({});
		});
		await flush();
		expect(restart).toHaveBeenCalledTimes(1);

		// Also covers exited status on the skills tab.
		useSessionStore.setState({ status: "exited" });
		useUiStore.setState({ memoryTab: "skills", sidecarError: null });
		await flush();
		expect(document.body.textContent).not.toContain("Waiting for omp to start");
		expect([...document.querySelectorAll("button")].some(b => b.textContent?.includes("Restart"))).toBe(true);
	});
});
