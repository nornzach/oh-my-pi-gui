import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CustomProviderView } from "../../../shared/ipc-types";
import type { ModelCatalogUpdateFrame, ProviderInfo, ProvidersResult, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { ProviderRow, ProvidersWindow, providerDiscoveryErrors, resolveProviderEditAction } from "./ProvidersWindow";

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

function provider(id: string, loginAvailable: boolean, authenticated = true): ProviderInfo {
	return {
		id,
		name: id,
		authenticated,
		loginAvailable,
		disabled: false,
		modelCount: 0,
	};
}

function config(id: string, builtin = false): CustomProviderView {
	return {
		id,
		api: "openai-completions",
		baseUrl: `https://${id}.example/v1`,
		hasApiKey: true,
		models: [],
		builtin,
	};
}

const t = (key: string) => key;

describe("resolveProviderEditAction", () => {
	it("updates credentials for registered Tavily and built-in DeepSeek providers", () => {
		expect(resolveProviderEditAction(provider("tavily", true), [])).toEqual({ kind: "login" });
		expect(resolveProviderEditAction(provider("deepseek", true), [config("deepseek", true)])).toEqual({
			kind: "login",
		});
	});

	it("opens the exact editable models.yml entry for a custom model provider", () => {
		const custom = config("infronai");
		expect(resolveProviderEditAction(provider("infronai", false), [custom])).toEqual({
			kind: "config",
			provider: custom,
		});
	});

	it("does not invent an editor when neither a custom config nor credential flow exists", () => {
		expect(resolveProviderEditAction(provider("catalog-only", false), [])).toBeNull();
	});
});

describe("providerDiscoveryErrors", () => {
	it("reports failures only for providers in use, never for optional local probes", () => {
		expect(
			providerDiscoveryErrors(
				[
					{
						provider: "custom-openai",
						status: "unavailable",
						optional: false,
						stale: false,
						models: [],
						error: "HTTP 401",
					},
					{
						provider: "ollama",
						status: "unavailable",
						optional: true,
						stale: false,
						models: [],
						error: "connection refused",
					},
					{
						provider: "ollama-cloud",
						status: "unavailable",
						optional: false,
						stale: false,
						models: [],
						error: "upstream model list unavailable",
					},
				],
				"Discovery unavailable",
				new Set(["custom-openai", "ollama"]),
			),
		).toEqual([
			"custom-openai: The server rejected your credentials (401). Check the API key in the provider's settings, or sign in again.",
		]);
	});
});

describe("ProviderRow", () => {
	const noop = () => {};

	it("shows a login button for an unauthenticated provider with a login flow", () => {
		const html = renderToStaticMarkup(
			<ProviderRow
				busy={false}
				customConfigs={[]}
				onApiKey={noop}
				onEdit={noop}
				onLogin={noop}
				onLogout={noop}
				provider={provider("tavily", true, false)}
				t={t}
			/>,
		);
		expect(html).toContain("providers.login");
		expect(html).not.toContain("providers.edit");
	});

	it("shows credential editing for an authenticated provider with a login flow", () => {
		const html = renderToStaticMarkup(
			<ProviderRow
				busy={false}
				customConfigs={[]}
				onApiKey={noop}
				onEdit={noop}
				onLogin={noop}
				onLogout={noop}
				provider={provider("tavily", true)}
				t={t}
			/>,
		);
		expect(html).toContain("providers.updateCredentials");
		expect(html).not.toContain(">providers.login<");
	});

	it("shows an edit button for a custom provider config and no login button for an authenticated provider", () => {
		const custom = config("infronai");
		const html = renderToStaticMarkup(
			<ProviderRow
				busy={false}
				customConfigs={[custom]}
				onApiKey={noop}
				onEdit={noop}
				onLogin={noop}
				onLogout={noop}
				provider={provider("infronai", false)}
				t={t}
			/>,
		);
		expect(html).toContain("providers.edit");
		expect(html).not.toContain("providers.login");
	});

	it("renders neither edit nor login for a provider with no config and no login flow", () => {
		const html = renderToStaticMarkup(
			<ProviderRow
				busy={false}
				customConfigs={[]}
				onApiKey={noop}
				onEdit={noop}
				onLogin={noop}
				onLogout={noop}
				provider={provider("catalog-only", false, false)}
				t={t}
			/>,
		);
		expect(html).not.toContain("providers.edit");
		expect(html).not.toContain("providers.login");
	});

	it("offers editing rather than logout when models.yml supplies the key", () => {
		// Signing out clears the credential store, but the reload re-installs the
		// key written in models.yml — a logout button there can never change the row.
		const html = renderToStaticMarkup(
			<ProviderRow
				busy={false}
				customConfigs={[config("infronai")]}
				onApiKey={noop}
				onEdit={noop}
				onLogin={noop}
				onLogout={noop}
				provider={provider("infronai", false)}
				t={t}
			/>,
		);
		expect(html).toContain("providers.edit");
		expect(html).not.toContain("providers.logout");
	});

	it("offers an API key sign-in only for a signed-out provider that accepts a key", () => {
		const render = (info: ProviderInfo) =>
			renderToStaticMarkup(
				<ProviderRow
					busy={false}
					customConfigs={[]}
					onApiKey={noop}
					onEdit={noop}
					onLogin={noop}
					onLogout={noop}
					provider={info}
					t={t}
				/>,
			);
		const keyed = { ...provider("anthropic", true, false), apiKeyLogin: true };

		expect(render(keyed)).toContain("providers.apiKey.use");
		// A login that only works through its flow (an account sign-in) has no key to paste.
		expect(render({ ...keyed, apiKeyLogin: false })).not.toContain("providers.apiKey.use");
		// Once signed in there is nothing left to enter.
		expect(render({ ...keyed, authenticated: true })).not.toContain("providers.apiKey.use");
	});

	it("locks sidecar login actions and explains a disconnected provider list", () => {
		const html = renderToStaticMarkup(
			<ProviderRow
				busy={false}
				customConfigs={[]}
				onApiKey={noop}
				onEdit={noop}
				onLogin={noop}
				onLogout={noop}
				provider={provider("tavily", true, false)}
				sidecarReady={false}
				t={t}
			/>,
		);
		expect(html).toContain("disabled");
		expect(html).toContain('title="providers.notConnected"');
	});

	it("renders distinct accented SF brand marks for all StepFun provider variants", () => {
		for (const id of ["stepfun", "stepfun-cn", "stepfun-plan", "stepfun-plan-cn"]) {
			const html = renderToStaticMarkup(
				<ProviderRow
					busy={false}
					customConfigs={[]}
					onApiKey={noop}
					onEdit={noop}
					onLogin={noop}
					onLogout={noop}
					provider={{ ...provider(id, true, false), name: `StepFun (${id})` }}
					t={t}
				/>,
			);
			expect(html).toContain(">SF</span>");
			expect(html).toContain("color:#2563eb");
			expect(html).not.toContain(">ST</span>");
		}
	});

	it("renders login expiry warning pill and Renew button only when expired or within 3 days", () => {
		const renderWithExpiry = (loginExpiry: ProviderInfo["loginExpiry"]) =>
			renderToStaticMarkup(
				<ProviderRow
					busy={false}
					customConfigs={[]}
					onApiKey={noop}
					onEdit={noop}
					onLogin={noop}
					onLogout={noop}
					provider={{
						...provider("anthropic", true, true),
						authKind: "oauth",
						loginExpiry,
					}}
					t={(key, params) => translate(key, params)}
				/>,
			);

		const soonHtml = renderWithExpiry({
			endsAtMs: Date.now() + 51 * 3_600_000,
			remainingMs: 51 * 3_600_000,
			daysLeft: 3,
			tokenBound: false,
			stated: true,
			loginId: "anthropic",
		});
		expect(soonHtml).toContain("Expires in 2d 3h");
		expect(soonHtml).toContain("Renew login");

		const expiredHtml = renderWithExpiry({
			endsAtMs: Date.now() - 60_000,
			remainingMs: 0,
			daysLeft: 0,
			tokenBound: false,
			stated: true,
			loginId: "anthropic",
		});
		expect(expiredHtml).toContain("Login expired");
		expect(expiredHtml).toContain("Renew login");

		const farHtml = renderWithExpiry({
			endsAtMs: Date.now() + 10 * 24 * 3_600_000,
			remainingMs: 10 * 24 * 3_600_000,
			daysLeft: 10,
			tokenBound: false,
			stated: true,
			loginId: "anthropic",
		});
		expect(farHtml).not.toContain("Expires in");
		expect(farHtml).not.toContain("Login expired");
		expect(farHtml).not.toContain("Renew login");
	});
});

// ---------------------------------------------------------------------------
// Window data flow. The provider list is shared catalog state: a tab-scoped
// `model_catalog_update` push (what useRpcEvents reduces) and a
// `get_providers` read both describe the same catalog generation, so whichever
// lands last must be the one the window shows. Failure modes these defend:
// a push that never reaches the list (sidecar finished discovery after the
// window read it), a mutation that re-reads an unchanged cache, and a toast
// that names the provider id instead of the provider.
// ---------------------------------------------------------------------------

function row(id: string, overrides: Partial<ProviderInfo> = {}): ProviderInfo {
	return { id, name: id, authenticated: true, loginAvailable: false, disabled: false, modelCount: 0, ...overrides };
}

function snapshot(
	providers: ProviderInfo[],
	overrides: Partial<Omit<ProvidersResult, "providers">> = {},
): ProvidersResult {
	return { providers, models: [], discoveryStates: [], refreshPending: false, generation: 1, ...overrides };
}

function providersResponse(data: ProvidersResult): RpcResponse {
	return { type: "response", command: "get_providers", success: true, data };
}

const getProviders = vi.fn(async () => providersResponse(snapshot([row("anthropic")])));
const getLogoutAccounts = vi.fn(
	async (): Promise<RpcResponse> => ({
		type: "response",
		command: "get_logout_accounts",
		success: true,
		data: {
			accounts: [{ credentialId: 1, provider: "anthropic", label: "a", detail: "", type: "oauth", active: true }],
		},
	}),
);
const logout = vi.fn(async (): Promise<RpcResponse> => ({ type: "response", command: "logout", success: true }));
const listProviders = vi.fn(async (): Promise<CustomProviderView[]> => []);
const login = vi.fn(
	async (_providerId: string): Promise<RpcResponse> => ({ type: "response", command: "login", success: true }),
);

Object.assign(window as unknown as Record<string, unknown>, {
	omp: {
		rpc: { getProviders, getLogoutAccounts, logout, login },
		models: { listProviders },
	},
});

function text(): string {
	return document.body.textContent ?? "";
}

function buttonWithLabel(label: string): HTMLButtonElement | undefined {
	return Array.from(document.body.querySelectorAll("button")).find(
		button => (button.textContent ?? "").trim() === label,
	) as HTMLButtonElement | undefined;
}

async function mountWindow(pollMs?: number): Promise<void> {
	const root = createRoot(document.body as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<ProvidersWindow pollMs={pollMs} />
			</I18nProvider>,
		);
	});
	afterEachRoots.push(root);
}

const afterEachRoots: Root[] = [];

afterEach(async () => {
	for (const root of afterEachRoots) {
		await act(async () => {
			root.unmount();
		});
	}
	afterEachRoots.length = 0;
	while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
	useUiStore.getState().closeProviders();
	useUiStore.getState().closeProviderConfig();
	useModelStore.getState().reset();
	useSessionStore.getState().reset();
	useToastStore.setState({ toasts: [] });
	getProviders.mockReset();
	getProviders.mockResolvedValue(providersResponse(snapshot([row("anthropic")])));
	listProviders.mockReset();
	listProviders.mockResolvedValue([]);
	logout.mockResolvedValue({ type: "response", command: "logout", success: true });
	logout.mockClear();
	login.mockReset();
	login.mockResolvedValue({ type: "response", command: "login", success: true });
});

function loginButtons(): HTMLButtonElement[] {
	return Array.from(document.body.querySelectorAll("button")).filter(
		button => (button.textContent ?? "").trim() === translate("providers.login"),
	) as HTMLButtonElement[];
}

describe("ProvidersWindow", () => {
	it("shows a provider list that a catalog push replaces, not just the read it made on open", async () => {
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		expect(text()).toContain("anthropic");

		// The sidecar finished discovery for a configured provider and pushed the
		// new generation; the window must render it. Before, the push was dropped
		// (the frame's `providers` never reached a store) and the list stayed on
		// whatever the window had read when it opened.
		await act(async () => {
			useModelStore.getState().applyCatalogUpdate({
				type: "model_catalog_update",
				...snapshot([row("anthropic"), row("my-proxy", { name: "My Proxy", modelCount: 7 })], {
					generation: 2,
				}),
			} as ModelCatalogUpdateFrame);
		});

		expect(text()).toContain("My Proxy");
		expect(text()).toContain(translate("providers.models", { count: 7, plural: "s" }));
	});

	it("does not revert a same-generation settled catalog push back to refreshPending=true or stale providers from an in-flight read", async () => {
		const inFlight = Promise.withResolvers<RpcResponse>();
		getProviders.mockReturnValueOnce(inFlight.promise);
		useSessionStore.setState({ status: "ready" });
		const pendingRead = useModelStore.getState().refreshProviders(false);

		useModelStore.getState().applyCatalogUpdate({
			type: "model_catalog_update",
			...snapshot([row("anthropic"), row("ollama", { name: "Ollama", modelCount: 4 })], {
				generation: 5,
				refreshPending: false,
			}),
		} as ModelCatalogUpdateFrame);
		expect(useModelStore.getState().catalogRefreshPending).toBe(false);

		inFlight.resolve(
			providersResponse(
				snapshot([row("anthropic"), row("ollama", { name: "Ollama", modelCount: 0 })], {
					generation: 5,
					refreshPending: true,
				}),
			),
		);
		const result = await pendingRead;
		expect(result.refreshPending).toBe(false);
		expect(result.providers.find(p => p.id === "ollama")?.modelCount).toBe(4);
		expect(useModelStore.getState().catalogRefreshPending).toBe(false);
		expect(useModelStore.getState().providers.find(p => p.id === "ollama")?.modelCount).toBe(4);
	});

	it("re-reads while discovery is still running and drops the waiting banner once it lands", async () => {
		const discovered = Promise.withResolvers<RpcResponse>();
		getProviders
			.mockResolvedValueOnce(
				providersResponse(snapshot([row("my-proxy", { name: "My Proxy" })], { refreshPending: true })),
			)
			.mockReturnValue(discovered.promise);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow(25);
		expect(text()).toContain(translate("providers.refreshPending"));

		discovered.resolve(
			providersResponse(snapshot([row("my-proxy", { name: "My Proxy", modelCount: 12 })], { generation: 2 })),
		);
		// No push arrives for this tab (the discovery finished while the frame
		// routing was busy elsewhere), so the only way the list updates is the
		// window asking again.
		const deadline = Date.now() + 2_000;
		const landed = translate("providers.models", { count: 12, plural: "s" });
		while (!text().includes(landed) && Date.now() < deadline) {
			await act(async () => {
				await new Promise(resolve => setTimeout(resolve, 25));
			});
		}

		expect(text()).toContain(landed);
		expect(getProviders.mock.calls.length).toBeGreaterThan(1);
		expect(text()).not.toContain(translate("providers.refreshPending"));
	});

	it("forces a fresh read after logout and names the provider in the toast", async () => {
		getProviders.mockResolvedValue(
			providersResponse(snapshot([row("my-proxy", { name: "My Proxy" })], { generation: 3 })),
		);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();
		getProviders.mockClear();

		const logoutButton = buttonWithLabel(translate("providers.logout"));
		expect(logoutButton).toBeDefined();
		await act(async () => {
			logoutButton?.click();
		});
		// Destroying a credential is never a one-click action (deleting the
		// provider itself has confirmed for the same reason).
		await act(async () => {
			buttonWithLabel(translate("providers.logoutConfirm"))?.click();
		});

		expect(getLogoutAccounts).toHaveBeenCalledWith("my-proxy");
		expect(logout).toHaveBeenCalledWith("my-proxy", 1);
		expect(logout).toHaveBeenCalledOnce();
		// A non-forced read is answered from a cache row that is still fresh, which
		// is why the row kept showing the logged-in provider after logout.
		expect(getProviders).toHaveBeenCalledWith(true);
		const message = useToastStore
			.getState()
			.toasts.map(entry => entry.message)
			.join("\n");
		expect(message).toContain("My Proxy");
		expect(message).not.toContain("my-proxy");
	});

	it("keeps the credential until the sign-out is confirmed", async () => {
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		await act(async () => {
			buttonWithLabel(translate("providers.logout"))?.click();
		});
		expect(logout).not.toHaveBeenCalled();
		expect(text()).toContain(translate("providers.logoutTitle", { provider: "anthropic" }));
		expect(text()).toContain(translate("providers.logoutWarning", { provider: "anthropic" }));

		// Backing out of the prompt leaves the provider signed in.
		await act(async () => {
			buttonWithLabel(translate("common.cancel"))?.click();
		});
		expect(logout).not.toHaveBeenCalled();
	});

	it("does not tell the user to log in when the catalog read failed", async () => {
		// A read that never answered is not evidence that no provider is
		// authenticated; the window used to say both at once.
		getProviders.mockRejectedValueOnce(new Error("socket hang up"));
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		expect(text()).toContain("The connection closed before the server answered");
		expect(text()).toContain(translate("providers.loadFailed"));
		expect(text()).not.toContain(translate("providers.noAuth"));
	});

	it("counts a keyless models.yml provider as ready instead of asking the user to sign in", async () => {
		// The session ran on this provider while the window said no provider was
		// authenticated and listed it under "Available" with a "no auth" badge.
		listProviders.mockResolvedValue([
			{ ...config("mock"), hasApiKey: false, auth: "none", models: [{ id: "mock-1" }] },
		]);
		getProviders.mockResolvedValue(
			providersResponse(
				snapshot([
					row("mock", { authenticated: false, modelCount: 1 }),
					row("openrouter", { authenticated: false, loginAvailable: true }),
				]),
			),
		);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		expect(text()).not.toContain(translate("providers.noAuth"));
		const ready = text().indexOf(translate("providers.authenticated"));
		const available = text().indexOf(translate("providers.available"));
		const mock = text().indexOf("mock");
		expect(ready).toBeLessThan(mock);
		expect(mock).toBeLessThan(available);
		expect(text()).toContain(translate("providers.badge.keyless"));
	});

	it("names the models.yml entry that makes the agent drop every custom provider", async () => {
		listProviders.mockResolvedValue([
			{ ...config("mock"), hasApiKey: false, auth: "none", models: [{ id: "mock-1" }] },
			{ ...config("local-llm"), hasApiKey: false, models: [{ id: "m1" }] },
		]);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		expect(text()).toContain(translate("providers.modelsYmlRejected", { id: "local-llm" }));
	});

	it("locks the other sign-ins while one waits for the browser", async () => {
		const pending = Promise.withResolvers<RpcResponse>();
		login.mockReturnValueOnce(pending.promise);
		getProviders.mockResolvedValue(
			providersResponse(
				snapshot([
					row("anthropic", { authenticated: false, loginAvailable: true }),
					row("openrouter", { authenticated: false, loginAvailable: true }),
				]),
			),
		);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		await act(async () => {
			loginButtons()[0]?.click();
		});
		// A second flow would overwrite the first one's waiting row and result toast.
		expect(loginButtons().every(button => button.disabled)).toBe(true);
		await act(async () => {
			loginButtons()[1]?.click();
		});
		expect(login).toHaveBeenCalledOnce();

		await act(async () => {
			pending.resolve({ type: "response", command: "login", success: false, error: "cancelled" });
			await pending.promise;
		});
		expect(loginButtons().some(button => !button.disabled)).toBe(true);
	});

	it("reports a failed sign-in but not one the user cancelled", async () => {
		login
			.mockResolvedValueOnce({
				type: "response",
				command: "login",
				success: false,
				error: "Login cancelled",
				code: "login_cancelled",
			})
			.mockResolvedValueOnce({ type: "response", command: "login", success: false, error: "Token exchange failed" });
		getProviders.mockResolvedValue(
			providersResponse(snapshot([row("anthropic", { authenticated: false, loginAvailable: true })])),
		);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();
		const failureTitles = () =>
			useToastStore
				.getState()
				.toasts.filter(entry => entry.title === translate("providers.loginFailed"))
				.map(entry => entry.message);

		await act(async () => {
			loginButtons()[0]?.click();
		});
		expect(failureTitles()).toEqual([]);

		await act(async () => {
			loginButtons()[0]?.click();
		});
		expect(failureTitles()).toEqual(["Token exchange failed"]);
	});

	it("opens the add form directly from Add provider", async () => {
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		await act(async () => {
			buttonWithLabel(translate("providerCfg.list.add"))?.click();
		});
		expect(useUiStore.getState().providerConfigEdit).toBe("new");
	});

	it("narrows a long provider list to what the search matches", async () => {
		const names = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel", "India", "Zeta Cloud"];
		getProviders.mockResolvedValue(
			providersResponse(
				snapshot(
					names.map(name =>
						row(name.toLowerCase().replace(/ /g, "-"), { name, authenticated: false, loginAvailable: true }),
					),
				),
			),
		);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		const search = document.body.querySelector(`input[aria-label="${translate("providers.search")}"]`);
		if (!search) throw new Error("no search box");
		const record = search as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
		const props = propsKey ? (record[propsKey] as { onChange: (event: object) => void }) : undefined;
		await act(async () => props?.onChange({ target: { value: "zeta" } }));

		expect(text()).toContain("Zeta Cloud");
		expect(text()).not.toContain("Foxtrot");
		expect(loginButtons()).toHaveLength(1);
	});

	it("explains a models.yml provider the sidecar lists no models for", async () => {
		// The row is absent because the catalog has no model, no login flow, and no
		// stored credential for it — the only honest surface is naming it.
		listProviders.mockResolvedValueOnce([config("my-proxy")]);
		getProviders.mockResolvedValueOnce(
			providersResponse(snapshot([row("anthropic", { modelCount: 4 })], { generation: 5 })),
		);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		expect(text()).toContain(translate("providers.customWithoutModels", { ids: "my-proxy" }));
	});

	it("never flashes Logout on a custom models.yml provider before listProviders settles or on reopen (#132)", async () => {
		const deferred = Promise.withResolvers<CustomProviderView[]>();
		listProviders.mockReturnValueOnce(deferred.promise);
		const customProvider = row("my-proxy", { name: "My Proxy", authenticated: true, modelCount: 3 });
		const oauthProvider = row("anthropic", { name: "Anthropic", authenticated: true, modelCount: 5 });
		// Seed cached catalog providers before opening ProvidersWindow (simulating navigating from another page).
		useModelStore.getState().applyCatalogUpdate({
			type: "model_catalog_update",
			...snapshot([customProvider, oauthProvider], { generation: 2 }),
		});
		getProviders.mockResolvedValue(providersResponse(snapshot([customProvider, oauthProvider], { generation: 2 })));
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();

		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host as unknown as Element);
		afterEachRoots.push(root);
		await act(async () => {
			root.render(
				<I18nProvider>
					<ProvidersWindow />
				</I18nProvider>,
			);
		});

		const logoutButtons = () =>
			Array.from(document.body.querySelectorAll("button")).filter(
				button => (button.textContent ?? "").trim() === translate("providers.logout"),
			);

		// Frame 0 while listProviders() is still pending: custom provider must NOT flash Logout.
		expect(logoutButtons()).toHaveLength(0);

		// Once listProviders() resolves, only the non-models.yml OAuth provider shows Logout.
		await act(async () => {
			deferred.resolve([config("my-proxy")]);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(logoutButtons()).toHaveLength(1);
		expect(document.body.querySelector(`button[aria-label="${translate("providers.edit")}"]`)).not.toBeNull();

		// Navigating away and reopening keeps cached customProviders on frame 0 without flashing Logout.
		const secondDeferred = Promise.withResolvers<CustomProviderView[]>();
		listProviders.mockReturnValueOnce(secondDeferred.promise);
		await act(async () => {
			useUiStore.getState().closeProviders();
		});
		await act(async () => {
			useUiStore.getState().openProviders();
		});
		expect(logoutButtons()).toHaveLength(1);
		expect(document.body.querySelector(`button[aria-label="${translate("providers.edit")}"]`)).not.toBeNull();
		await act(async () => {
			secondDeferred.resolve([config("my-proxy")]);
			await Promise.resolve();
		});
		expect(logoutButtons()).toHaveLength(1);
	});

	it("keeps Logout available for OAuth providers even when listProviders fails on cold open (#132)", async () => {
		listProviders.mockRejectedValueOnce(new Error("malformed models.yml"));
		const oauthProvider = row("anthropic", {
			name: "Anthropic",
			authenticated: true,
			authKind: "oauth",
			modelCount: 5,
		});
		const customProvider = row("my-proxy", {
			name: "My Proxy",
			authenticated: true,
			authKind: "apikey",
			modelCount: 3,
		});
		getProviders.mockResolvedValueOnce(
			providersResponse(snapshot([oauthProvider, customProvider], { generation: 3 })),
		);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		const logoutButtons = Array.from(document.body.querySelectorAll("button")).filter(
			button => (button.textContent ?? "").trim() === translate("providers.logout"),
		);
		expect(logoutButtons).toHaveLength(1);
	});

	it("triggers OAuth login with loginExpiry.loginId (or provider.id) when Renew login is clicked", async () => {
		const expiring = row("anthropic", {
			name: "Anthropic (Claude)",
			authenticated: true,
			authKind: "oauth",
			loginAvailable: true,
			loginExpiry: {
				endsAtMs: Date.now() + 36 * 3_600_000,
				remainingMs: 36 * 3_600_000,
				daysLeft: 2,
				tokenBound: false,
				stated: true,
				loginId: "anthropic-claude",
			},
		});
		getProviders.mockResolvedValue(providersResponse(snapshot([expiring], { generation: 4 })));
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		expect(text()).toContain(translate("providers.loginExpiry.soon", { time: "1d 12h" }));
		const renewButton = buttonWithLabel(translate("providers.loginExpiry.renew"));
		expect(renewButton).toBeDefined();

		await act(async () => {
			renewButton?.click();
		});

		expect(login).toHaveBeenCalledWith("anthropic-claude");
		const toastMessages = useToastStore
			.getState()
			.toasts.map(entry => entry.message)
			.join("\n");
		expect(toastMessages).toContain("Anthropic (Claude)");
	});

	it("UX-A01: shows Override badge, Edit override, and Reset override with confirmation for built-in models.yml overrides", async () => {
		const builtinOverride = config("openai", true);
		listProviders.mockResolvedValue([builtinOverride]);
		const deleteProvider = vi.fn(async () => {});
		const notifyCredentialsChanged = vi.fn(async () => {});
		const omp = (window as unknown as { omp: { models: Record<string, unknown> } }).omp;
		omp.models.deleteProvider = deleteProvider;
		omp.models.notifyCredentialsChanged = notifyCredentialsChanged;
		getProviders.mockResolvedValue(
			providersResponse(
				snapshot(
					[row("openai", { name: "OpenAI", authenticated: true, authKind: "apikey", loginAvailable: false })],
					{
						generation: 10,
					},
				),
			),
		);
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		try {
			await mountWindow();
			expect(document.body.querySelector("[data-provider-override-badge]")).not.toBeNull();
			expect(document.body.querySelector('[data-provider-edit-override="openai"]')).not.toBeNull();
			const resetBtn = document.body.querySelector<HTMLButtonElement>('[data-provider-reset-override="openai"]');
			expect(resetBtn).not.toBeNull();

			await act(async () => {
				resetBtn?.click();
			});
			expect(text()).toContain(translate("providers.resetOverrideTitle", { provider: "OpenAI" }));
			const resetConfirmButtons = Array.from(document.body.querySelectorAll("button")).filter(
				button => (button.textContent ?? "").trim() === translate("providers.resetOverride"),
			) as HTMLButtonElement[];
			const confirmBtn = resetConfirmButtons[resetConfirmButtons.length - 1];
			await act(async () => {
				confirmBtn?.click();
				await Promise.resolve();
			});
			expect(deleteProvider).toHaveBeenCalledWith("openai");
		} finally {
			delete omp.models.deleteProvider;
			delete omp.models.notifyCredentialsChanged;
		}
	});

	it("UX-A03 & UX-A05: resolves apiKey edit action for built-in API-key providers and hides Logout on env-managed auth", () => {
		const apiKeyBuiltIn = row("deepseek", {
			authenticated: true,
			loginAvailable: false,
			apiKeyLogin: true,
			authKind: "apikey",
		});
		expect(resolveProviderEditAction(apiKeyBuiltIn, [])).toEqual({ kind: "apiKey" });

		const envHtml = renderToStaticMarkup(
			<ProviderRow
				busy={false}
				customConfigs={[]}
				onApiKey={() => {}}
				onEdit={() => {}}
				onLogin={() => {}}
				onLogout={() => {}}
				provider={row("openai", { authenticated: true, authKind: "env", loginAvailable: false })}
				t={t}
			/>,
		);
		expect(envHtml).toContain("data-provider-env-hint");
		expect(envHtml).not.toContain("providers.logout");
	});

	it("UX-A04: reports no-stored-accounts toast when logout has 0 accounts and coalesces multi-account logout broadcasts", async () => {
		getProviders.mockResolvedValue(
			providersResponse(
				snapshot([row("anthropic", { name: "Anthropic", authenticated: true, authKind: "oauth" })], {
					generation: 11,
				}),
			),
		);
		getLogoutAccounts.mockResolvedValueOnce({
			type: "response",
			command: "get_logout_accounts",
			success: true,
			data: { accounts: [] },
		});
		useSessionStore.setState({ status: "ready" });
		useUiStore.getState().openProviders();
		await mountWindow();

		const logoutBtn = buttonWithLabel(translate("providers.logout"));
		expect(logoutBtn).toBeDefined();
		const confirmLogoutBtn = () => buttonWithLabel(translate("providers.logoutConfirm"));
		await act(async () => {
			logoutBtn?.click();
		});
		await act(async () => {
			confirmLogoutBtn()?.click();
			await Promise.resolve();
		});
		expect(logout).not.toHaveBeenCalled();
		expect(
			useToastStore
				.getState()
				.toasts.some(
					entry => entry.message === translate("providers.logoutNoStoredAccounts", { provider: "Anthropic" }),
				),
		).toBe(true);

		// Multi-account logout suppresses per-account broadcast and emits a single notifyCredentialsChanged call.
		const commandWithOptions = vi.fn(async (_cmd: unknown, _opts?: Record<string, unknown>) => ({
			type: "response",
			command: "logout",
			success: true,
		}));
		const notifyCredentialsChanged = vi.fn(async (_payload?: Record<string, unknown>) => {});
		const omp = (window as unknown as { omp: { rpc: Record<string, unknown>; models: Record<string, unknown> } }).omp;
		omp.rpc.commandWithOptions = commandWithOptions;
		omp.models.notifyCredentialsChanged = notifyCredentialsChanged;
		getLogoutAccounts.mockResolvedValueOnce({
			type: "response",
			command: "get_logout_accounts",
			success: true,
			data: {
				accounts: [
					{ credentialId: 1, provider: "anthropic", label: "a1", detail: "", type: "oauth", active: true },
					{ credentialId: 2, provider: "anthropic", label: "a2", detail: "", type: "oauth", active: false },
				],
			},
		});
		try {
			await act(async () => {
				buttonWithLabel(translate("providers.logout"))?.click();
			});
			await act(async () => {
				confirmLogoutBtn()?.click();
				await Promise.resolve();
			});
			expect(commandWithOptions).toHaveBeenCalledTimes(2);
			for (const call of commandWithOptions.mock.calls) {
				expect(call[1]).toMatchObject({ suppressBroadcast: true });
			}
			expect(notifyCredentialsChanged).toHaveBeenCalledTimes(1);
			expect(notifyCredentialsChanged).toHaveBeenCalledWith(
				expect.objectContaining({ removedCredentialProviders: ["anthropic"] }),
			);

			// Partial multi-account logout failure (account 1 succeeds, account 2 fails) still refreshes
			// local providers and emits credentials sync WITHOUT removedCredentialProviders (#214).
			commandWithOptions.mockReset();
			notifyCredentialsChanged.mockReset();
			getProviders.mockClear();
			commandWithOptions
				.mockResolvedValueOnce({ type: "response", command: "logout", success: true })
				.mockResolvedValueOnce({
					type: "response",
					command: "logout",
					success: false,
					error: "locked",
				} as unknown as {
					type: string;
					command: string;
					success: boolean;
				});
			getLogoutAccounts.mockResolvedValueOnce({
				type: "response",
				command: "get_logout_accounts",
				success: true,
				data: {
					accounts: [
						{ credentialId: 1, provider: "anthropic", label: "a1", detail: "", type: "oauth", active: true },
						{ credentialId: 2, provider: "anthropic", label: "a2", detail: "", type: "oauth", active: false },
					],
				},
			});
			await act(async () => {
				buttonWithLabel(translate("providers.logout"))?.click();
			});
			await act(async () => {
				confirmLogoutBtn()?.click();
				await Promise.resolve();
			});
			expect(notifyCredentialsChanged).toHaveBeenCalledTimes(1);
			expect(notifyCredentialsChanged).toHaveBeenCalledWith({ reason: "credentials" });
			expect(getProviders).toHaveBeenCalled();
		} finally {
			delete omp.rpc.commandWithOptions;
			delete omp.models.notifyCredentialsChanged;
		}
	});
});
