import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelRolesResult, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { useUiStore } from "../../stores/ui";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
	IS_REACT_ACT_ENVIRONMENT: true,
});

const ok = (command: string, data?: unknown): RpcResponse => ({ type: "response", command, success: true, data });

let currentDefaultModel: string | null = "openai/gpt-5.4";
let currentThinkingLevel: "high" | "inherit" = "high";
const getModelRoles = vi.fn(async () =>
	ok("get_model_roles", {
		roles: [
			{
				id: "default",
				name: "Default",
				source: "user",
				section: "chat",
				candidates: [
					{
						provider: "openai",
						id: "gpt-5.4",
						name: "GPT-5.4",
						kind: "chat",
						thinkingLevels: ["low", "medium", "high"],
					},
					{
						provider: "anthropic",
						id: "claude-sonnet-4-5",
						name: "Claude Sonnet 4.5",
						kind: "chat",
						thinkingLevels: ["low", "high"],
					},
				],
				model: currentDefaultModel ?? undefined,
				selected: currentDefaultModel
					? {
							provider: currentDefaultModel.split("/")[0]!,
							id: currentDefaultModel.split("/")[1]!,
							thinkingLevel: currentThinkingLevel,
						}
					: undefined,
			},
		],
	} satisfies ModelRolesResult),
);
const setModelRole = vi.fn(async (_role: string, model: string | null, thinkingLevel?: string) => {
	currentDefaultModel = model;
	if (thinkingLevel === "high" || thinkingLevel === "inherit") {
		currentThinkingLevel = thinkingLevel;
	}
	return ok("set_model_role", { role: "default", model });
});
const getAvailableModels = vi.fn(async () =>
	ok("get_available_models", {
		models: [
			{ provider: "openai", id: "gpt-5.4", name: "GPT-5.4" },
			{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
		],
	}),
);

(window as unknown as { omp: unknown }).omp = {
	rpc: { getModelRoles, setModelRole, getAvailableModels },
	events: { onConfigUpdate: () => () => {} },
};

const { createRoot } = await import("react-dom/client");
const { DefaultModelSetting } = await import("./DefaultModelSetting");

let container: HTMLElement;
let root: Root;

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	for (const node of [...document.querySelectorAll("[role='listbox']")]) node.remove();
	currentDefaultModel = "openai/gpt-5.4";
	currentThinkingLevel = "high";
	vi.clearAllMocks();
	useSessionStore.getState().reset();
	useModelStore.getState().reset();
	useUiStore.setState({ modelRolesOpen: false });
});

describe("DefaultModelSetting (#101)", () => {
	it("loads the default model role, commits changes via set_model_role, and opens Model Roles", async () => {
		useSessionStore.setState({ status: "ready", sessionId: "s1" });
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<DefaultModelSetting />
				</I18nProvider>,
			);
		});

		expect(getModelRoles).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("openai/gpt-5.4");

		// Open the model dropdown and choose anthropic/claude-sonnet-4-5
		const trigger = container.querySelector("button[aria-haspopup='listbox']") as unknown as HTMLElement;
		await act(async () => trigger.click());
		const option = [...document.querySelectorAll("button")].find(btn =>
			btn.textContent?.includes("anthropic/claude-sonnet-4-5"),
		) as unknown as HTMLElement | undefined;
		expect(option).toBeDefined();
		await act(async () => option?.click());

		expect(setModelRole).toHaveBeenCalledWith("default", "anthropic/claude-sonnet-4-5", "high");
		expect(container.textContent).toContain("anthropic/claude-sonnet-4-5");

		// Clicking "Configure model roles" opens the full Model Roles window
		const rolesBtn = [...container.querySelectorAll("button")].find(btn =>
			btn.textContent?.includes("Configure model roles"),
		) as unknown as HTMLElement | undefined;
		expect(rolesBtn).toBeDefined();
		await act(async () => rolesBtn?.click());
		expect(useUiStore.getState().modelRolesOpen).toBe(true);
	});

	it("deduplicates inherit when Core roleThinkingLevels includes it and avoids missing i18n keys", async () => {
		getModelRoles.mockResolvedValueOnce(
			ok("get_model_roles", {
				roles: [
					{
						id: "default",
						name: "Default",
						source: "global",
						section: "chat",
						candidates: [
							{
								provider: "openai",
								id: "gpt-5.4",
								name: "GPT-5.4",
								kind: "chat",
								thinkingLevels: ["inherit", "off", "low", "high"],
							},
						],
						model: "openai/gpt-5.4",
						selected: { provider: "openai", id: "gpt-5.4", thinkingLevel: "high" },
					},
				],
			} satisfies ModelRolesResult),
		);
		useSessionStore.setState({ status: "ready", sessionId: "s-inherit" });
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<DefaultModelSetting />
				</I18nProvider>,
			);
		});

		const options = [...container.querySelectorAll("select option")];
		const inheritOptions = options.filter(option => option.getAttribute("value") === "inherit");
		expect(inheritOptions).toHaveLength(1);
		expect(inheritOptions[0]?.textContent).not.toContain("input.thinking.name.inherit");
	});

	it("UX-A07b: restricts default model dropdown strictly to role candidates without free-text custom value option", async () => {
		useSessionStore.setState({ status: "ready", sessionId: "s-strict" });
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<DefaultModelSetting />
				</I18nProvider>,
			);
		});

		const trigger = container.querySelector("button[aria-haspopup='listbox']") as unknown as HTMLElement;
		await act(async () => trigger.click());
		const search = document.querySelector("input") as HTMLInputElement | null;
		expect(search).not.toBeNull();
		await act(async () => {
			if (search) {
				const reactPropsKey = Object.getOwnPropertyNames(search).find(k => k.startsWith("__reactProps$"));
				const props = reactPropsKey
					? ((search as unknown as Record<string, unknown>)[reactPropsKey] as {
							onChange?: (e: { target: { value: string } }) => void;
						})
					: undefined;
				search.value = "made-up/custom-model";
				props?.onChange?.({ target: { value: "made-up/custom-model" } });
			}
		});
		const listbox = document.querySelector("[role='listbox']");
		expect(listbox?.querySelectorAll("[role='option']")).toHaveLength(0);
		expect(listbox?.textContent ?? "").toContain("No models match");
	});
});
