/**
 * Tests for the model comparison window: closed-state rendering plus the pure
 * row-derivation (buildModelRows) and cost-formatting contracts that drive the
 * matrix. Mounted assertions cover what a row is allowed to commit, which needs
 * a real DOM: react-dom/server renders createPortal children as empty in this
 * repo's test environment.
 */

import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	ModelInfo,
	ModelRoleEntry,
	ProviderInfo,
	RpcCommand,
	RpcResponse,
	UsageReport,
} from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { useToastStore } from "../../stores/toast";
import { buildModelRows, formatCost, ModelCompare } from "./ModelCompare";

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
(globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

function model(partial: ModelInfo): ModelInfo {
	return { ...partial };
}

function provider(partial: Partial<ProviderInfo> & { id: string }): ProviderInfo {
	return { name: partial.id, authenticated: true, loginAvailable: false, disabled: false, modelCount: 1, ...partial };
}

function role(partial: Partial<ModelRoleEntry> & { id: string }): ModelRoleEntry {
	return {
		name: partial.id,
		tag: partial.id.toUpperCase(),
		color: "default",
		source: "settings",
		section: "chat",
		candidates: [],
		...partial,
	};
}

function report(partial: Partial<UsageReport> & { provider: string }): UsageReport {
	return { fetchedAt: Date.now(), limits: [], ...partial };
}

describe("formatCost", () => {
	it("formats per-million costs and trims insignificant zeros without eating integer zeros", () => {
		expect(formatCost(0)).toBe("$0");
		expect(formatCost(0.15)).toBe("$0.15");
		expect(formatCost(0.075)).toBe("$0.075");
		expect(formatCost(2.5)).toBe("$2.5");
		expect(formatCost(3)).toBe("$3");
		expect(formatCost(10)).toBe("$10");
		expect(formatCost(100)).toBe("$100");
		expect(formatCost(250)).toBe("$250");
	});
});

describe("buildModelRows", () => {
	it("joins provider auth metadata and falls back to the provider id for the name", () => {
		const rows = buildModelRows({
			models: [model({ provider: "anthropic", id: "claude-opus" }), model({ provider: "local", id: "llama" })],
			providers: [provider({ id: "anthropic", name: "Anthropic", authenticated: true, authKind: "oauth" })],
			roles: [],
			usage: [],
		});
		expect(rows[0]).toMatchObject({
			providerName: "Anthropic",
			authKnown: true,
			authenticated: true,
			authKind: "oauth",
		});
		// Provider absent from get_providers: auth unknown, name falls back to id.
		expect(rows[1]).toMatchObject({ providerName: "local", authKnown: false, authenticated: false });
	});

	it("marks auth unknown for every row when the catalog generation carried no provider rows", () => {
		const rows = buildModelRows({
			models: [model({ provider: "openai", id: "gpt-5" })],
			providers: [],
			roles: null,
			usage: null,
		});
		expect(rows[0].authKnown).toBe(false);
		expect(rows[0].roles).toEqual([]);
		expect(rows[0].quota).toBeNull();
	});

	it("matches role assignments by exact provider/id key only", () => {
		const rows = buildModelRows({
			models: [
				model({ provider: "anthropic", id: "claude-opus" }),
				model({ provider: "openai", id: "claude-opus" }),
			],
			providers: [],
			roles: [
				role({ id: "default", model: "anthropic/claude-opus" }),
				role({ id: "smol", model: "claude-opus" }), // bare id — must not match
			],
			usage: null,
		});
		expect(rows[0].roles.map(r => r.id)).toEqual(["default"]);
		expect(rows[1].roles).toEqual([]);
	});

	it("picks the tightest usage limit per provider, preferring usedFraction then used/limit", () => {
		const usage = [
			report({
				provider: "anthropic",
				limits: [
					{ id: "weekly", label: "Weekly", usedFraction: 0.4 },
					{ id: "hourly", label: "Hourly", usedFraction: 0.9 },
				],
			}),
			report({ provider: "openai", limits: [{ id: "req", label: "Requests", used: 30, limit: 60 }] }),
		];
		const rows = buildModelRows({
			models: [model({ provider: "anthropic", id: "a" }), model({ provider: "openai", id: "b" })],
			providers: [],
			roles: null,
			usage,
		});
		expect(rows[0].quota?.limit.id).toBe("hourly");
		expect(rows[0].quota?.fraction).toBeCloseTo(0.1);
		expect(rows[1].quota?.limit.id).toBe("req");
		expect(rows[1].quota?.fraction).toBe(0.5);
	});

	it("reads optional wire metadata defensively: missing cost/context become null, name equal to id is dropped", () => {
		const rows = buildModelRows({
			models: [
				model({
					provider: "p",
					id: "rich",
					name: "Rich Model",
					contextWindow: 200_000,
					cost: { input: 3, output: 15 },
				}),
				model({ provider: "p", id: "bare", name: "bare", contextWindow: null }),
			],
			providers: [],
			roles: null,
			usage: null,
		});
		expect(rows[0]).toMatchObject({ name: "Rich Model", contextWindow: 200_000, costIn: 3, costOut: 15 });
		expect(rows[1]).toMatchObject({ name: null, contextWindow: null, costIn: null, costOut: null });
	});

	it("matches roles carrying thinking suffixes via role.selected and marks keyless custom providers authenticated", () => {
		const rows = buildModelRows({
			models: [
				model({ provider: "anthropic", id: "claude-opus" }),
				model({ provider: "local-vllm", id: "qwen-32b" }),
			],
			providers: [
				provider({ id: "anthropic", authenticated: true }),
				provider({ id: "local-vllm", authenticated: false }),
			],
			roles: [
				role({
					id: "default",
					model: "anthropic/claude-opus:high",
					selected: { provider: "anthropic", id: "claude-opus" },
				}),
				role({ id: "slow", model: "local-vllm/qwen-32b:medium" }),
			],
			usage: null,
			keylessProviders: new Set(["local-vllm"]),
		});
		expect(rows[0].roles.map(r => r.id)).toEqual(["default"]);
		expect(rows[1].roles.map(r => r.id)).toEqual(["slow"]);
		expect(rows[1]).toMatchObject({ authKnown: true, authenticated: true });
	});
});

describe("ModelCompare", () => {
	it("renders nothing when closed", () => {
		expect(
			renderToStaticMarkup(
				<I18nProvider>
					<ModelCompare onClose={() => {}} open={false} />
				</I18nProvider>,
			),
		).toBe("");
	});
});

// ---------------------------------------------------------------------------
// What a row may commit. The matrix sets the session model with a single click
// anywhere on the row, so a provider that cannot serve — switched off, or
// known to hold no credential — must not be selectable, while a row whose auth
// merely failed to load stays usable: a degraded read is not evidence of no
// access.
// ---------------------------------------------------------------------------

function providerInfo(id: string, overrides: Partial<ProviderInfo> = {}): ProviderInfo {
	return { id, name: id, authenticated: true, loginAvailable: false, disabled: false, modelCount: 1, ...overrides };
}

function ok(command: string, data?: unknown): RpcResponse {
	return { type: "response", command, success: true, data };
}

const command = vi.fn(
	async (req: RpcCommand): Promise<RpcResponse> =>
		ok(
			req.type,
			req.type === "get_providers"
				? {
						providers: [
							providerInfo("serving"),
							providerInfo("noauth", { authenticated: false }),
							providerInfo("off", { disabled: true }),
						],
						// "unlisted" is deliberately absent from the provider rows above.
						models: [
							{ provider: "serving", id: "serving-model" },
							{ provider: "noauth", id: "noauth-model" },
							{ provider: "off", id: "off-model" },
							{ provider: "unlisted", id: "unlisted-model" },
						],
						discoveryStates: [],
						refreshPending: false,
						generation: 1,
					}
				: undefined,
		),
);

const setModel = vi.fn(async (): Promise<RpcResponse> => ok("set_model"));
const setModelRole = vi.fn(
	async (_roleId: string, _modelId: string | null): Promise<RpcResponse> => ok("set_model_role"),
);
const getModelRoles = vi.fn(async (): Promise<RpcResponse> => ok("get_model_roles", { roles: [] }));
const getModelRoleMetadata = vi.fn(async (): Promise<RpcResponse> => ok("get_model_role_metadata", { roles: [] }));

Object.assign(window as unknown as Record<string, unknown>, {
	omp: {
		rpc: {
			command,
			setModel,
			setModelRole,
			getModelRoles,
			getModelRoleMetadata,
			getUsage: vi.fn(async (): Promise<RpcResponse> => ok("get_usage", { reports: [] })),
		},
	},
});

const roots: Root[] = [];

async function mountMatrix(): Promise<void> {
	useSessionStore.setState({ status: "ready" });
	const root = createRoot(document.body as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<ModelCompare onClose={() => {}} open />
			</I18nProvider>,
		);
	});
	roots.push(root);
}

function rowFor(modelId: string): HTMLElement | undefined {
	return Array.from(document.body.querySelectorAll("tr")).find(tr => (tr.textContent ?? "").includes(modelId)) as
		| HTMLElement
		| undefined;
}

function buttonOfRow(row: HTMLElement): HTMLButtonElement | undefined {
	return Array.from(row.querySelectorAll("button")).find(
		button => (button.textContent ?? "").trim() === translate("modelCompare.use"),
	) as HTMLButtonElement | undefined;
}

afterEach(async () => {
	for (const root of roots) {
		await act(async () => {
			root.unmount();
		});
	}
	roots.length = 0;
	while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
	useModelStore.getState().reset();
	useSessionStore.getState().reset();
	useToastStore.setState({ toasts: [] });
	command.mockClear();
	setModel.mockClear();
	setModelRole.mockReset();
	setModelRole.mockResolvedValue(ok("set_model_role"));
	getModelRoles.mockReset();
	getModelRoles.mockResolvedValue(ok("get_model_roles", { roles: [] }));
	getModelRoleMetadata.mockReset();
	getModelRoleMetadata.mockResolvedValue(ok("get_model_role_metadata", { roles: [] }));
});

describe("ModelCompare row availability", () => {
	it("will not point the session at a provider that is off or signed out", async () => {
		await mountMatrix();

		for (const [modelId, reason] of [
			["noauth-model", "modelCompare.blockedNoAuth"],
			["off-model", "modelCompare.blockedDisabled"],
		] as const) {
			const row = rowFor(modelId);
			if (!row) throw new Error(`no row for ${modelId}`);
			expect(buttonOfRow(row)?.hasAttribute("disabled"), `${modelId} Use`).toBe(true);
			expect(row.getAttribute("title")).toBe(translate(reason));
			await act(async () => {
				row.click();
			});
		}

		expect(setModel).not.toHaveBeenCalled();
	});

	it("switches the session model when the row itself is clicked", async () => {
		await mountMatrix();
		const row = rowFor("serving-model");
		if (!row) throw new Error("no row for serving-model");

		await act(async () => {
			row.click();
		});

		expect(row.getAttribute("title")).toBe(translate("modelCompare.useHint"));
		expect(setModel).toHaveBeenCalledWith("serving", "serving-model");
	});

	it("keeps a row usable when the provider list simply did not describe it", async () => {
		await mountMatrix();
		const row = rowFor("unlisted-model");
		if (!row) throw new Error("no row for unlisted-model");

		expect(buttonOfRow(row)?.hasAttribute("disabled")).toBe(false);
		await act(async () => {
			row.click();
		});

		expect(setModel).toHaveBeenCalledWith("unlisted", "unlisted-model");
	});

	it("renders omp pass included models with struck-through list prices and (included) label", async () => {
		await mountMatrix();
		await act(async () => {
			useModelStore.setState({
				availableModels: [
					model({
						provider: "stencil",
						id: "neon",
						name: "Neon",
						cost: { input: 4, output: 20 },
						pricingStatus: "included",
					}),
				],
			});
		});
		const row = rowFor("neon");
		expect(row).toBeTruthy();
		expect(row?.textContent).toContain("$4 / $20");
		expect(row?.textContent).toContain("(included)");
		expect(row?.querySelector(".line-through")?.textContent).toContain("$4 / $20");

		// Models with unknown/variable pricing must not render $0/$0 as "free".
		await act(async () => {
			useModelStore.setState({
				availableModels: [
					model({
						provider: "custom",
						id: "mystery-zero",
						cost: { input: 0, output: 0 },
						pricingStatus: "unknown",
					}),
				],
			});
		});
		const mysteryRow = rowFor("mystery-zero");
		expect(mysteryRow?.textContent).not.toContain("free");
		expect(mysteryRow?.textContent).toContain("—");
	});

	it("assigns a second role alongside default, shows both checked, and toggles each independently", async () => {
		let currentRoles: ModelRoleEntry[] = [
			role({ id: "default", name: "Default", tag: "DEFAULT", model: "serving/serving-model" }),
			role({ id: "smol", name: "Fast", tag: "SMOL", model: undefined }),
			role({ id: "slow", name: "Deep", tag: "SLOW", model: undefined }),
		];
		getModelRoles.mockImplementation(async () => ok("get_model_roles", { roles: currentRoles }));
		setModelRole.mockImplementation(async (roleId: string, modelId: string | null) => {
			currentRoles = currentRoles.map(entry =>
				entry.id === roleId ? { ...entry, model: modelId ?? undefined } : entry,
			);
			return ok("set_model_role");
		});

		await mountMatrix();
		const row = rowFor("serving-model");
		if (!row) throw new Error("no row for serving-model");

		const roleTrigger = row.querySelector(
			`button[aria-label="${translate("modelCompare.assignRole")}"]`,
		) as HTMLButtonElement | null;
		expect(roleTrigger).not.toBeNull();
		expect(roleTrigger?.textContent?.trim()).toBe("Default");

		await act(async () => {
			roleTrigger?.click();
		});

		const findRoleOption = (label: string) =>
			Array.from(document.body.querySelectorAll('[role="menuitemcheckbox"]')).find(item =>
				(item.textContent ?? "").includes(label),
			) as HTMLButtonElement | undefined;

		expect(findRoleOption("Default")?.getAttribute("aria-checked")).toBe("true");
		expect(findRoleOption("Fast")?.getAttribute("aria-checked")).toBe("false");

		// Assign a second role ("smol") alongside "default".
		await act(async () => {
			findRoleOption("Fast")?.click();
		});
		expect(setModelRole).toHaveBeenCalledWith("smol", "serving/serving-model");
		// Clicking inside the portaled role menu must not bubble into row session-model selection.
		expect(setModel).not.toHaveBeenCalled();

		// Both roles now show checked, and the trigger reflects multi-role assignment.
		expect(findRoleOption("Default")?.getAttribute("aria-checked")).toBe("true");
		expect(findRoleOption("Fast")?.getAttribute("aria-checked")).toBe("true");
		expect(roleTrigger?.textContent?.trim()).toBe("Default +1");

		// Toggle "default" off independently while keeping "smol" checked.
		await act(async () => {
			findRoleOption("Default")?.click();
		});
		expect(setModelRole).toHaveBeenCalledWith("default", null);
		expect(findRoleOption("Default")?.getAttribute("aria-checked")).toBe("false");
		expect(findRoleOption("Fast")?.getAttribute("aria-checked")).toBe("true");
		expect(roleTrigger?.textContent?.trim()).toBe("Fast");

		// Clear remaining roles from the menu footer.
		const clearBtn = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
			item => (item.textContent ?? "").trim() === translate("common.clear"),
		) as HTMLButtonElement | undefined;
		expect(clearBtn).toBeDefined();
		await act(async () => {
			clearBtn?.click();
		});
		expect(setModelRole).toHaveBeenCalledWith("smol", null);
		expect(roleTrigger?.textContent?.trim()).toBe(translate("modelCompare.noRole"));
		expect(document.body.querySelector('[role="menu"]')).toBeNull();
	});
});
