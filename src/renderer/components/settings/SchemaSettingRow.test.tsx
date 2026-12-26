/**
 * A settings row must say whether a save is actually in effect: "Saved" only
 * when the session now runs the new value; a notice when a higher config layer
 * kept the old one or the agent applies it only after a restart; and nothing
 * like success when the write failed.
 */
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingEntry, SidecarStatusPayload } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useModelStore } from "../../stores/model";
import { setFocusedSessionRuntime } from "../../stores/session-runtime-context";
import { useSettingsRestartStore } from "../../stores/settings-restart";
import { SchemaSettingRow } from "./SchemaSettingRow";
import { isSettingVisibleInGui } from "./settings-schema-utils";

const { document, window, Event, CustomEvent, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.CustomEvent = CustomEvent;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

interface TestElement {
	textContent: string | null;
	querySelector(selector: string): TestElement | null;
	remove(): void;
}

const TAB = "tab-1";
let container: TestElement;
let root: Root;
let statusListener: ((payload: SidecarStatusPayload, tabId: string) => void) | null = null;
const setSetting = vi.fn();

function entry(partial: Partial<SettingEntry> = {}): SettingEntry {
	return {
		path: "includeWorkspaceTree",
		label: "Include Workspace Tree",
		type: "boolean",
		value: false,
		default: false,
		...partial,
	};
}

async function mount(setting: SettingEntry, value: unknown): Promise<void> {
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<SchemaSettingRow entry={setting} onCommitted={() => {}} value={value} />
			</I18nProvider>,
		);
	});
}

async function pressSwitch(): Promise<void> {
	const button = container.querySelector('[role="switch"]') as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(button).find(name => name.startsWith("__reactProps$"));
	const props = (key ? button[key] : {}) as { onClick?: () => void };
	await act(async () => props.onClick?.());
}

/** The Toggle's transient confirmation, distinct from any notice text. */
function savedChip(): string | null | undefined {
	return container.querySelector('button [role="status"]')?.textContent;
}

beforeEach(() => {
	setFocusedSessionRuntime(TAB);
	(window as unknown as Record<string, unknown>).omp = {
		rpc: { setSetting },
		events: {
			onTabSidecarStatus: (listener: typeof statusListener) => {
				statusListener = listener;
				return () => {};
			},
		},
	};
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
	setSetting.mockReset();
	useModelStore.getState().reset();
	setFocusedSessionRuntime(null);
	useSettingsRestartStore.setState({ byTab: {} });
});

describe("SchemaSettingRow save outcome", () => {
	it("offers a text setting's listed choices, keeping a configured value that is not among them", async () => {
		await mount(
			entry({
				path: "wait.idleTimeout",
				type: "string",
				default: "ladder",
				options: [
					{ value: "ladder", label: "Ladder" },
					{ value: "1m", label: "1 minute" },
				],
			}),
			"2m",
		);

		const options = [...(container as unknown as Element).querySelectorAll("select option")];
		expect(options.map(option => [option.getAttribute("value"), option.textContent])).toEqual([
			["2m", "2m"],
			["ladder", "Ladder"],
			["1m", "1 minute"],
		]);
	});

	it("says a save outranked by the project's settings is not in effect, instead of Saved", async () => {
		setSetting.mockResolvedValue({
			success: true,
			data: { value: false, provenance: { layers: ["global", "project"], globalValue: true } },
		});
		await mount(entry({ path: "includeModelInPrompt", label: "Include Model in Prompt" }), false);

		await pressSwitch();

		expect(setSetting).toHaveBeenCalledWith("includeModelInPrompt", true);
		expect(container.textContent).toContain("not in effect here: this project's config keeps it at Off");
		expect(savedChip()).toBeUndefined();
	});

	it("holds a restart-required save as pending until this tab's agent restarts", async () => {
		setSetting.mockResolvedValue({ success: true, data: { value: true, provenance: { layers: ["global"] } } });
		await mount(entry({ restartRequired: true }), false);

		await pressSwitch();

		expect(container.textContent).toContain("takes effect when this session restarts");
		expect(savedChip()).toBeUndefined();
		expect(useSettingsRestartStore.getState().byTab[TAB]?.map(item => item.path)).toEqual(["includeWorkspaceTree"]);

		await act(async () => statusListener?.({ status: "restarting", cwd: "/p" }, "other-tab"));
		expect(container.textContent).toContain("takes effect when this session restarts");

		await act(async () => statusListener?.({ status: "restarting", cwd: "/p" }, TAB));
		expect(container.textContent).not.toContain("takes effect when this session restarts");
	});

	it("confirms a save that is in effect immediately", async () => {
		setSetting.mockResolvedValue({ success: true, data: { value: true, provenance: { layers: ["global"] } } });
		await mount(entry(), false);

		await pressSwitch();

		expect(savedChip()).toContain("Saved");
	});

	it("never confirms a save the agent refused", async () => {
		setSetting.mockResolvedValue({ success: false, error: "settings file is read-only" });
		await mount(entry(), false);

		await pressSwitch();

		expect(savedChip()).toBeUndefined();
		expect(container.textContent).toContain("settings file is read-only");
	});

	it("evaluates textToolCallsNotProject and *NotProject gates using entry provenance", () => {
		const globalEntry = entry({
			path: "tools.textToolCalls",
			condition: "textToolCallsNotProject",
			provenance: { layers: ["global"] },
		});
		const projectEntry = entry({
			path: "tools.textToolCalls",
			condition: "textToolCallsNotProject",
			provenance: { layers: ["global", "project"] },
		});
		expect(isSettingVisibleInGui(globalEntry, {}, "global")).toBe(true);
		expect(isSettingVisibleInGui(projectEntry, {}, "global")).toBe(false);
		expect(isSettingVisibleInGui(globalEntry, {}, "project")).toBe(false);
	});

	it("cancels an edited text/number draft on Escape instead of committing it on blur", async () => {
		setSetting.mockResolvedValue({ success: true, data: { value: 42, provenance: { layers: ["global"] } } });
		await mount(entry({ path: "retry.maxRetries", label: "Max Retries", type: "number", value: 3, default: 3 }), 3);

		const input = (container as unknown as Element).querySelector("input") as unknown as HTMLInputElement & {
			blur: () => void;
		};
		const record = input as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
		const getProps = () =>
			(propsKey ? record[propsKey] : {}) as {
				onChange?: (event: object) => void;
				onKeyDown?: (event: object) => void;
				onBlur?: (event: object) => void;
			};

		// Simulate typing a new draft "42"
		input.value = "42";
		await act(async () => getProps().onChange?.({ target: input, currentTarget: input }));
		expect(input.hasAttribute("data-owns-escape")).toBe(true);

		// Simulate real browser Escape -> synchronous blur() firing onBlur immediately
		const stopped = vi.fn();
		const prevented = vi.fn();
		const currentTarget = {
			blur: () => {
				getProps().onBlur?.({ target: input, currentTarget: input });
			},
		};
		await act(async () => {
			getProps().onKeyDown?.({
				key: "Escape",
				isComposing: false,
				keyCode: 27,
				preventDefault: prevented,
				stopPropagation: stopped,
				currentTarget,
			});
		});

		expect(stopped).toHaveBeenCalledOnce();
		expect(setSetting).not.toHaveBeenCalled();
	});

	it("uses the JSON textarea editor instead of flat RecordKvEditor for empty nested record paths", async () => {
		await mount(
			entry({
				path: "retry.fallbackChains",
				label: "Fallback Chains",
				type: "record",
				value: {},
				default: {},
			}),
			{},
		);

		expect((container as unknown as Element).querySelector("textarea")).not.toBeNull();
	});

	it("renders ModelValueSelect for spotlight.model with both schema presets and live catalog models, and clears RecordKvEditor keys (#141)", async () => {
		const liveModels = [
			{ provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6" },
			{ provider: "openai", id: "gpt-5.4", name: "GPT 5.4" },
		];
		(window as unknown as { omp: { rpc: Record<string, unknown> } }).omp.rpc.command = vi.fn(async () => ({
			type: "response",
			command: "get_available_models",
			success: true,
			data: {
				models: liveModels,
				discoveryStates: [],
				refreshPending: false,
				generation: 1,
			},
		}));
		useModelStore.setState({ availableModels: liveModels, catalogGeneration: 1 });

		// 1. spotlight.model has both static schema options (`default`) and a `.model` suffix:
		// opening its ModelValueSelect must display BOTH `default` AND the live catalog models!
		await mount(
			entry({
				path: "spotlight.model",
				label: "Spotlight Model",
				type: "string",
				value: "",
				default: "",
				options: [{ value: "default", label: "Default" }],
			}),
			"",
		);
		const spotlightTrigger = (container as unknown as Element).querySelector(
			'button[aria-haspopup="listbox"]',
		) as HTMLButtonElement | null;
		expect(spotlightTrigger).not.toBeNull();
		expect((container as unknown as Element).querySelector("select")).toBeNull();

		await act(async () => {
			spotlightTrigger?.click();
		});
		const optionTexts = [...document.body.querySelectorAll('button[role="option"]')].map(el => el.textContent ?? "");
		expect(optionTexts.some(text => text.includes("default"))).toBe(true);
		expect(optionTexts.some(text => text.includes("anthropic/claude-opus-4-6"))).toBe(true);
		expect(optionTexts.some(text => text.includes("openai/gpt-5.4"))).toBe(true);

		// 2. compaction.modelThresholds is a model-keyed record: clicking Clear inside an existing key's
		// ModelValueSelect must delete that key and commit the updated record `{}`!
		setSetting.mockResolvedValue({ success: true, data: { value: {}, provenance: { layers: ["global"] } } });
		await act(async () => root.unmount());
		container.remove();
		await mount(
			entry({
				path: "compaction.modelThresholds",
				label: "Model Thresholds",
				type: "record",
				value: { "openai/gpt-5": 120000 },
				default: {},
			}),
			{ "openai/gpt-5": 120000 },
		);
		const keyTrigger = (container as unknown as Element).querySelector(
			'button[aria-haspopup="listbox"]',
		) as HTMLButtonElement | null;
		expect(keyTrigger).not.toBeNull();
		await act(async () => {
			keyTrigger?.click();
		});
		const clearBtn = [...document.body.querySelectorAll("[data-floating-portal] button")].find(el =>
			(el.textContent ?? "").includes("Clear"),
		) as HTMLButtonElement | undefined;
		expect(clearBtn).toBeDefined();
		await act(async () => {
			clearBtn?.click();
		});
		expect(setSetting).toHaveBeenCalledWith("compaction.modelThresholds", {});
	});
});
