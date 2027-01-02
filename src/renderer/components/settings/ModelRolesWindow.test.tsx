/**
 * ModelRolesWindow contract tests for the omp 18.2.7 model-roles migration: the
 * backend now owns role metadata AND the eligible candidate pool per role
 * (get_model_roles returns candidates inline). Defends the observable contract —
 * the window requests roles once, filters backend-hidden roles, groups visible
 * roles by section, groups each role's candidates by provider in the picker,
 * and switching a role's model issues set_model_role with the canonical
 * provider/id selector. linkedom harness per AGENTS.md; stores reset in
 * afterEach (never mock.module).
 */
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	requestAnimationFrame: (callback: () => void) => {
		callback();
		return 0;
	},
	IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const { ModelRolesWindow } = await import("./ModelRolesWindow");

let root: Root;

const ROLES = [
	{
		id: "default",
		name: "Default",
		tag: "DEFAULT",
		color: "success",
		section: "chat",
		source: "settings",
		model: "anthropic/claude",
		candidates: [
			{ provider: "anthropic", id: "claude", name: "Claude", kind: "chat" },
			{ provider: "openai", id: "gpt", name: "GPT", kind: "chat" },
			{ provider: "openai-codex", id: "gpt", name: "GPT", kind: "chat" },
		],
	},
	{
		id: "image",
		name: "Image generation",
		tag: "IMAGE",
		color: "accent",
		section: "kind",
		source: "default",
		candidates: [{ provider: "openai", id: "dalle", name: "DALL·E", kind: "image" }],
	},
	{ id: "secret", name: "Hidden role", section: "chat", source: "settings", hidden: true, candidates: [] },
];

async function mount(element: ReactElement): Promise<void> {
	root = createRoot(document.body as unknown as Element);
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
	// Flush the async getModelRoles() promise + re-render.
	await act(async () => {});
}

function installRpc(getModelRoles?: (...args: unknown[]) => Promise<unknown>) {
	const rpc = {
		getModelRoles: vi.fn(getModelRoles ?? (async () => ({ success: true, data: { roles: ROLES } }))),
		setModelRole: vi.fn(async () => ({ success: true })),
	};
	(window as unknown as { omp?: unknown }).omp = { rpc };
	return rpc;
}

function bodyText(): string {
	return document.body.textContent ?? "";
}

function buttonWithLabel(label: string): HTMLButtonElement | undefined {
	return [...document.body.querySelectorAll("button")].find(button => (button.textContent ?? "").trim() === label) as
		| HTMLButtonElement
		| undefined;
}

afterEach(async () => {
	await act(async () => root?.unmount());
	delete (window as unknown as { omp?: unknown }).omp;
	useUiStore.getState().closeModelRoles();
	useSessionStore.getState().reset();
	vi.restoreAllMocks();
});

describe("ModelRolesWindow", () => {
	it("requests roles and renders visible ones, filtering backend-hidden roles", async () => {
		const { getModelRoles } = installRpc();
		useSessionStore.getState().setStatus("ready", "/repo");
		useUiStore.getState().openModelRoles();

		await mount(<ModelRolesWindow />);

		expect(getModelRoles).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toContain("Default");
		expect(document.body.textContent).toContain("Image generation");
		expect(document.body.textContent).not.toContain("Hidden role");
	});

	it("groups visible roles by backend section (chat vs kind)", async () => {
		installRpc();
		useSessionStore.getState().setStatus("ready", "/repo");
		useUiStore.getState().openModelRoles();

		await mount(<ModelRolesWindow />);

		expect(document.body.textContent).toContain("Chat roles");
		expect(document.body.textContent).toContain("Specialized roles");
	});

	it("groups each role's candidates by provider, keeping same-id models separate", async () => {
		installRpc();
		useSessionStore.getState().setStatus("ready", "/repo");
		useUiStore.getState().openModelRoles();

		await mount(<ModelRolesWindow />);

		const trigger = [...document.body.querySelectorAll("button")].find(
			button => button.getAttribute("aria-label") === "Model for Default",
		);
		expect(trigger?.textContent).toContain("Claude — anthropic/claude");
		await act(async () => trigger?.click());

		const listbox = document.body.querySelector('[role="listbox"]');
		expect(listbox).not.toBeNull();
		const groups = [...(listbox?.querySelectorAll('[role="group"]') ?? [])];
		expect(groups.map(group => group.getAttribute("aria-label"))).toEqual(["anthropic", "openai", "openai-codex"]);
		expect(groups[0]?.querySelector('[aria-selected="true"]')?.textContent).toContain("anthropic/claude");
		expect(groups[1]?.querySelector('[role="option"]')?.textContent).toContain("openai/gpt");
		expect(groups[2]?.querySelector('[role="option"]')?.textContent).toContain("openai-codex/gpt");
	});

	it("says why the list cannot refresh instead of claiming no roles are configured", async () => {
		const { getModelRoles } = installRpc();
		// No ready sidecar: the read never happens, which is a different answer
		// from an empty one.
		useUiStore.getState().openModelRoles();

		await mount(<ModelRolesWindow />);

		expect(getModelRoles).not.toHaveBeenCalled();
		expect(bodyText()).toContain("Agent not connected");
		expect(bodyText()).not.toContain("No model roles configured.");
	});

	it("shows the load failure with a retry instead of an empty role list", async () => {
		const { getModelRoles } = installRpc(async () => ({ success: false, error: "roles are unavailable" }));
		useSessionStore.getState().setStatus("ready", "/repo");
		useUiStore.getState().openModelRoles();

		await mount(<ModelRolesWindow />);

		expect(bodyText()).toContain("Could not load model roles.");
		expect(bodyText()).toContain("roles are unavailable");
		expect(bodyText()).not.toContain("No model roles configured.");

		const retry = buttonWithLabel("Retry");
		expect(retry).toBeDefined();
		await act(async () => {
			retry?.click();
		});
		expect(getModelRoles).toHaveBeenCalledTimes(2);
	});

	it("keeps the last good roles on screen under a failed refresh", async () => {
		installRpc()
			.getModelRoles.mockResolvedValueOnce({ success: true, data: { roles: ROLES } })
			.mockResolvedValue({ success: false, error: "timeout" });
		useSessionStore.getState().setStatus("ready", "/repo");
		useUiStore.getState().openModelRoles();

		await mount(<ModelRolesWindow />);
		expect(bodyText()).toContain("Default");

		// Re-opening the window re-reads; the second read fails and must degrade to
		// a banner over the rows the user is already looking at.
		await act(async () => {
			useUiStore.getState().closeModelRoles();
		});
		await act(async () => {
			useUiStore.getState().openModelRoles();
		});
		await act(async () => {});

		expect(bodyText()).toContain("Default");
		expect(bodyText()).toContain("Showing the last roles that loaded successfully.");
		expect(bodyText()).toContain("took too long");
	});

	it("locks role changes when the sidecar disconnects after a successful load", async () => {
		const { getModelRoles, setModelRole } = installRpc();
		useSessionStore.getState().setStatus("ready", "/repo");
		useUiStore.getState().openModelRoles();

		await mount(<ModelRolesWindow />);
		await act(async () => {
			useSessionStore.getState().setStatus("exited", "/repo");
		});

		const trigger = [...document.body.querySelectorAll("button")].find(
			button => button.getAttribute("aria-label") === "Model for Default",
		) as HTMLButtonElement | undefined;
		expect(trigger?.disabled).toBe(true);
		expect(trigger?.getAttribute("title")).toBe("Agent not connected");
		expect(getModelRoles).toHaveBeenCalledTimes(1);
		await act(async () => trigger?.click());
		expect(setModelRole).not.toHaveBeenCalled();
	});

	it("issues set_model_role with the canonical selector when a role's model is switched", async () => {
		const { setModelRole } = installRpc();
		useSessionStore.getState().setStatus("ready", "/repo");
		useUiStore.getState().openModelRoles();

		await mount(<ModelRolesWindow />);

		const trigger = [...document.body.querySelectorAll("button")].find(
			button => button.getAttribute("aria-label") === "Model for Default",
		);
		await act(async () => trigger?.click());
		const option = [...document.body.querySelectorAll('[role="option"]')].find(button =>
			(button.textContent ?? "").includes("openai/gpt"),
		);
		expect(option).toBeDefined();
		await act(async () => option?.dispatchEvent(new Event("click", { bubbles: true })));

		// The saved selector carries no level, so none is sent.
		expect(setModelRole).toHaveBeenCalledWith("default", "openai/gpt", undefined);
	});
});

// Issue #34: saved selectors carry a `:level` suffix. The backend parses it into
// `selected` and lists each candidate's role levels; the window must keep,
// offer and save levels without dropping them on a model change.
const ROLE_LEVELS = ["inherit", "off", "auto", "low", "high"];
const LEVEL_ROLES = [
	{
		id: "smol",
		name: "Fast",
		section: "chat",
		source: "settings",
		model: "acme/thinker:high",
		selected: { provider: "acme", id: "thinker", thinkingLevel: "high" },
		candidates: [
			{ provider: "acme", id: "thinker", name: "Thinker", kind: "chat", thinkingLevels: ROLE_LEVELS },
			{ provider: "acme", id: "deep", name: "Deep", kind: "chat", thinkingLevels: [...ROLE_LEVELS, "max"] },
			{
				provider: "acme",
				id: "lite",
				name: "Lite",
				kind: "chat",
				thinkingLevels: ["inherit", "off", "auto", "low"],
			},
		],
	},
];

async function mountLevelRoles() {
	const rpc = installRpc(async () => ({ success: true, data: { roles: LEVEL_ROLES } }));
	useSessionStore.getState().setStatus("ready", "/repo");
	useUiStore.getState().openModelRoles();
	await mount(<ModelRolesWindow />);
	return rpc;
}

function byLabel(label: string): HTMLElement | undefined {
	return [...document.body.querySelectorAll("[aria-label]")].find(
		element => element.getAttribute("aria-label") === label,
	) as HTMLElement | undefined;
}

async function pickModel(selector: string): Promise<void> {
	await act(async () => byLabel("Model for Fast")?.click());
	const option = [...document.body.querySelectorAll('[role="option"]')].find(button =>
		(button.textContent ?? "").includes(selector),
	);
	expect(option).toBeDefined();
	await act(async () => option?.dispatchEvent(new Event("click", { bubbles: true })));
	await act(async () => {});
}

describe("ModelRolesWindow thinking levels", () => {
	afterEach(() => {
		useToastStore.setState({ toasts: [] });
	});

	it("shows a saved model as selected when its selector carries a level", async () => {
		await mountLevelRoles();

		expect(byLabel("Model for Fast")?.textContent).toContain("Thinker — acme/thinker");
		expect((byLabel("Thinking level for Fast") as HTMLSelectElement | undefined)?.value).toBe("high");
		await act(async () => byLabel("Model for Fast")?.click());
		const selected = document.body.querySelector('[role="option"][aria-selected="true"]');
		expect(selected?.textContent).toContain("acme/thinker");
		expect(document.body.querySelector('[role="listbox"]')?.textContent).not.toContain("(saved)");
	});

	it("keeps the role's level when the newly picked model offers it", async () => {
		const { setModelRole } = await mountLevelRoles();

		await pickModel("acme/deep");

		expect(setModelRole).toHaveBeenCalledWith("smol", "acme/deep", "high");
	});

	it("drops a level the newly picked model does not offer and says so", async () => {
		const { setModelRole } = await mountLevelRoles();

		await pickModel("acme/lite");

		expect(setModelRole).toHaveBeenCalledWith("smol", "acme/lite", undefined);
		const warning = useToastStore.getState().toasts.find(toast => toast.variant === "warning");
		expect(warning?.message).toBe("acme/lite has no High thinking level, so the role's level was reset to Inherit.");
	});

	it("saves the level chosen for the role's model", async () => {
		const { setModelRole } = await mountLevelRoles();
		const select = byLabel("Thinking level for Fast") as HTMLSelectElement | undefined;
		const off = [...(select?.querySelectorAll("option") ?? [])].find(option => option.value === "off");
		expect(off).toBeDefined();

		await act(async () => {
			if (off) off.selected = true;
			select?.dispatchEvent(new Event("change", { bubbles: true }));
		});

		expect(setModelRole).toHaveBeenCalledWith("smol", "acme/thinker", "off");
	});

	it("marks the role dropdown listbox with data-owns-escape so Escape closes only the dropdown", async () => {
		await mountLevelRoles();
		await act(async () => byLabel("Model for Fast")?.click());
		const listbox = document.body.querySelector('[role="listbox"]');
		expect(listbox).not.toBeNull();
		expect(listbox?.hasAttribute("data-owns-escape")).toBe(true);
		expect(useUiStore.getState().modelRolesOpen).toBe(true);
	});

	it("UX-A07c: flags unavailable saved models with a badge and keeps the thinking selector visible to reset level", async () => {
		const { setModelRole } = installRpc(async () => ({
			success: true,
			data: {
				roles: [
					{
						id: "smol",
						name: "Fast",
						section: "chat",
						source: "settings",
						model: "removed-provider/ghost:high",
						selected: { provider: "removed-provider", id: "ghost", thinkingLevel: "high" },
						candidates: [
							{ provider: "acme", id: "lite", name: "Lite", kind: "chat", thinkingLevels: ["inherit", "off"] },
						],
					},
				],
			},
		}));
		useSessionStore.getState().setStatus("ready", "/repo");
		useUiStore.getState().openModelRoles();
		await mount(<ModelRolesWindow />);

		expect(document.body.querySelector("[data-role-unavailable]")).not.toBeNull();
		const select = byLabel("Thinking level for Fast") as HTMLSelectElement | undefined;
		expect(select).toBeDefined();
		expect(select?.value).toBe("high");

		const inherit = [...(select?.querySelectorAll("option") ?? [])].find(option => option.value === "inherit");
		expect(inherit).toBeDefined();
		await act(async () => {
			if (inherit) inherit.selected = true;
			select?.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(setModelRole).toHaveBeenCalledWith("smol", "removed-provider/ghost", "inherit");
	});
});
