import { useTabRpc } from "../../lib/tab-rpc";
/**
 * Providers window: lists all configured providers with auth status,
 * login/logout for OAuth providers, model counts, and base URL overrides.
 * Login triggers the existing extension_ui open_url flow via rpc.login().
 */

import { Edit, ExternalLink, Globe, KeyRound, LogIn, LogOut, Plus, RefreshCw, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { customProviderNeedsApiKey } from "../../../shared/custom-provider";
import type { CustomProviderView } from "../../../shared/ipc-types";
import type { LogoutAccount, ProviderDiscoveryState, ProviderInfo, ProvidersResult } from "../../../shared/rpc-types";
import { describeError, describeProviderError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { watchSignInRequests } from "../../stores/extension-ui";
import { type CustomProvidersLoadStatus, useCustomProvidersStore, useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Badge, Button, ConfirmDialog, Input, LongTaskStatus, Modal, Spinner } from "../common";
import { ApiKeyDialog } from "./ApiKeyDialog";

/** Lists past this length get a filter box: the bundled catalog alone is ~80 rows. */
const SEARCH_THRESHOLD = 8;

interface BrandMarkSpec {
	monogram: string;
	accent: string;
}

const BRAND_MARK_RULES: ReadonlyArray<{ match: readonly string[]; mark: BrandMarkSpec }> = [
	{ match: ["stencil"], mark: { monogram: "ST", accent: "#0ea5e9" } },
	{ match: ["anthropic", "claude"], mark: { monogram: "A", accent: "#d97706" } },
	{ match: ["openai", "codex"], mark: { monogram: "O", accent: "#10b981" } },
	{ match: ["google", "gemini", "vertex"], mark: { monogram: "G", accent: "#3b82f6" } },
	{ match: ["kimi", "moonshot"], mark: { monogram: "K", accent: "#6366f1" } },
	{ match: ["deepseek"], mark: { monogram: "D", accent: "#06b6d4" } },
	{ match: ["xai", "grok"], mark: { monogram: "X", accent: "#64748b" } },
	{ match: ["github-copilot", "copilot", "github"], mark: { monogram: "GH", accent: "#8b5cf6" } },
	{ match: ["mistral"], mark: { monogram: "M", accent: "#f97316" } },
	{ match: ["qwen", "alibaba", "dashscope"], mark: { monogram: "Q", accent: "#7c3aed" } },
	{ match: ["openrouter"], mark: { monogram: "OR", accent: "#ec4899" } },
	{ match: ["groq"], mark: { monogram: "GR", accent: "#ef4444" } },
	{ match: ["perplexity"], mark: { monogram: "P", accent: "#14b8a6" } },
	{ match: ["cohere"], mark: { monogram: "CO", accent: "#059669" } },
	{ match: ["minimax"], mark: { monogram: "MM", accent: "#e11d48" } },
	{ match: ["zai", "zhipu", "glm"], mark: { monogram: "Z", accent: "#2563eb" } },
	{ match: ["ollama"], mark: { monogram: "OL", accent: "#71717a" } },
	{ match: ["bedrock", "aws"], mark: { monogram: "AW", accent: "#ea580c" } },
	{ match: ["azure"], mark: { monogram: "AZ", accent: "#0284c7" } },
	{ match: ["cloudflare"], mark: { monogram: "CF", accent: "#f59e0b" } },
	{ match: ["together"], mark: { monogram: "TG", accent: "#0ea5e9" } },
	{ match: ["fireworks"], mark: { monogram: "FW", accent: "#a855f7" } },
	{ match: ["cerebras"], mark: { monogram: "CB", accent: "#d946ef" } },
	{ match: ["vercel"], mark: { monogram: "V", accent: "#64748b" } },
	{ match: ["cursor"], mark: { monogram: "CU", accent: "#475569" } },
	{ match: ["tavily"], mark: { monogram: "TV", accent: "#2563eb" } },
	{ match: ["exa"], mark: { monogram: "EX", accent: "#4f46e5" } },
	{ match: ["sarvam"], mark: { monogram: "SA", accent: "#ea580c" } },
	{ match: ["neuralwatt"], mark: { monogram: "NW", accent: "#16a34a" } },
	{ match: ["subq"], mark: { monogram: "SQ", accent: "#0284c7" } },
	{ match: ["devin"], mark: { monogram: "DV", accent: "#14b8a6" } },
	{ match: ["stepfun"], mark: { monogram: "SF", accent: "#2563eb" } },
];

function formatShortDuration(ms: number, t: (k: string, p?: Record<string, string | number>) => string): string {
	const safeMs = Math.max(0, ms);
	const totalMinutes = Math.max(1, Math.ceil(safeMs / 60_000));
	if (totalMinutes < 60) return t("time.minutesShort", { count: totalMinutes });
	const totalHours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (totalHours < 24) {
		return minutes > 0
			? t("time.hoursMinutesShort", { hours: totalHours, minutes })
			: t("time.hoursShort", { count: totalHours });
	}
	const days = Math.floor(totalHours / 24);
	const hours = totalHours % 24;
	return hours > 0 ? t("time.daysHoursShort", { days, hours }) : t("time.daysShort", { count: days });
}

function fallbackMonogram(label: string): string {
	const words = label
		.replace(/[^a-zA-Z0-9]+/g, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
	const first = words[0] ?? "";
	return first.slice(0, 2).toUpperCase() || "?";
}

function resolveBrandMark(provider: ProviderInfo): { monogram: string; accent?: string } {
	const key = (provider.logo ?? provider.id).toLowerCase();
	for (const rule of BRAND_MARK_RULES) {
		if (rule.match.some(token => key === token || key.includes(token))) {
			return rule.mark;
		}
	}
	return { monogram: fallbackMonogram(provider.name || provider.id) };
}

function ProviderMark({ provider }: { provider: ProviderInfo }) {
	const { monogram, accent } = resolveBrandMark(provider);
	return (
		<span
			aria-hidden="true"
			className="omp-provider-mark"
			style={
				accent
					? {
							background: `color-mix(in srgb, ${accent} 14%, var(--omp-bg-secondary))`,
							borderColor: `color-mix(in srgb, ${accent} 32%, var(--omp-border))`,
							color: accent,
						}
					: undefined
			}
		>
			{monogram}
		</span>
	);
}

function credentialKey(provider: ProviderInfo): string {
	return provider.storeCredentialsAs ?? provider.id;
}

function deduplicateAuthenticatedProviders(readyProviders: readonly ProviderInfo[]): ProviderInfo[] {
	const chosen = new Map<string, ProviderInfo>();
	const order: string[] = [];
	for (const provider of readyProviders) {
		const key = credentialKey(provider);
		const existing = chosen.get(key);
		if (!existing) {
			chosen.set(key, provider);
			order.push(key);
			continue;
		}
		const existingIsOwner = existing.id === key;
		const candidateIsOwner = provider.id === key;
		if (
			(candidateIsOwner && !existingIsOwner) ||
			(candidateIsOwner === existingIsOwner && provider.modelCount > existing.modelCount)
		) {
			chosen.set(key, provider);
		}
	}
	return order.map(key => chosen.get(key)!);
}

type AvailableProviderEntry =
	| { kind: "single"; provider: ProviderInfo }
	| { kind: "group"; title: string; label?: string; providers: ProviderInfo[]; connectedCount: number };

function groupAvailableProviders(
	unauthenticated: readonly ProviderInfo[],
	allProviders: readonly ProviderInfo[],
	isReady: (provider: ProviderInfo) => boolean,
): AvailableProviderEntry[] {
	const totalByGroup = new Map<string, number>();
	const connectedKeysByGroup = new Map<string, Set<string>>();
	for (const provider of allProviders) {
		const title = provider.loginGroup?.title;
		if (!title) continue;
		totalByGroup.set(title, (totalByGroup.get(title) ?? 0) + 1);
		if (isReady(provider)) {
			const keys = connectedKeysByGroup.get(title) ?? new Set<string>();
			keys.add(credentialKey(provider));
			connectedKeysByGroup.set(title, keys);
		}
	}
	const membersByGroup = new Map<string, ProviderInfo[]>();
	for (const provider of unauthenticated) {
		const title = provider.loginGroup?.title;
		if (!title) continue;
		const list = membersByGroup.get(title) ?? [];
		list.push(provider);
		membersByGroup.set(title, list);
	}
	const entries: AvailableProviderEntry[] = [];
	const emittedGroups = new Set<string>();
	for (const provider of unauthenticated) {
		const title = provider.loginGroup?.title;
		const groupMembers = title ? membersByGroup.get(title) : undefined;
		const totalInGroup = title ? (totalByGroup.get(title) ?? 0) : 0;
		const connectedCount = title ? (connectedKeysByGroup.get(title)?.size ?? 0) : 0;
		if (title && groupMembers && (groupMembers.length > 1 || (totalInGroup > 1 && connectedCount > 0))) {
			if (emittedGroups.has(title)) continue;
			emittedGroups.add(title);
			const sorted = [...groupMembers].sort((a, b) => (a.loginGroup?.order ?? 0) - (b.loginGroup?.order ?? 0));
			const groupLabel = sorted.find(member => member.loginGroup?.label)?.loginGroup?.label;
			entries.push({ kind: "group", title, label: groupLabel, providers: sorted, connectedCount });
		} else {
			entries.push({ kind: "single", provider });
		}
	}
	return entries;
}

/** models.yml entries that declare `auth: none`: usable with no credential at all (including built-in overrides). */
function keylessProviderIds(customConfigs: CustomProviderView[]): Set<string> {
	return new Set(customConfigs.filter(config => config.auth === "none").map(config => config.id));
}

function AuthBadge({ provider, keyless, t }: { provider: ProviderInfo; keyless: boolean; t: (k: string) => string }) {
	if (!provider.authenticated) {
		if (keyless) return <Badge variant="info">{t("providers.badge.keyless")}</Badge>;
		// The row's Login button already says it; a badge on every catalog row is noise.
		if (provider.loginAvailable) return null;
		return <Badge variant="muted">{t("providers.badge.noAuth")}</Badge>;
	}
	if (provider.authKind === "oauth")
		return (
			<Badge variant="success" dot>
				{t("providers.badge.oauth")}
			</Badge>
		);
	if (provider.authKind === "env")
		return (
			<span title={t("providers.envManagedHint")}>
				<Badge variant="info">{t("providers.badge.env")}</Badge>
			</span>
		);
	return (
		<Badge variant="success" dot>
			{t("providers.badge.apikey")}
		</Badge>
	);
}

type ProviderEditAction =
	{ kind: "login" } | { kind: "apiKey" } | { kind: "config"; provider: CustomProviderView } | null;

/**
 * Resolve the provider's editable resource:
 * - API-key-authenticated built-in providers without a models.yml override edit via ApiKeyDialog (UX-A04).
 * - Registered credential flows open interactive login.
 * - models.yml entries (both custom providers and built-in overrides) open ProviderConfigDialog (UX-A01).
 */
export function resolveProviderEditAction(
	provider: ProviderInfo,
	customConfigs: CustomProviderView[],
): ProviderEditAction {
	const config = customConfigs.find(candidate => candidate.id === provider.id);
	if (!config && provider.authenticated && provider.authKind !== "oauth" && provider.apiKeyLogin) {
		return { kind: "apiKey" };
	}
	if (provider.loginAvailable) return { kind: "login" };
	return config ? { kind: "config", provider: config } : null;
}

/** Only user-required discovery failures should become settings errors. */
/**
 * Discovery failures worth surfacing: only providers the user has signed in to
 * or configured. A fresh install probes every bundled catalog, and a refresh
 * failure for a provider nobody uses is noise, not a problem to fix.
 */
export function providerDiscoveryErrors(
	states: readonly ProviderDiscoveryState[],
	fallbackMessage: string,
	inUse: ReadonlySet<string>,
): string[] {
	return states
		.filter(state => state.status === "unavailable" && !state.optional && inUse.has(state.provider))
		.map(state => `${state.provider}: ${describeProviderError(state.error ?? fallbackMessage)}`);
}
export function ProviderRow({
	provider,
	displayName,
	customConfigs,
	customConfigsStatus = "loaded",
	onLogin,
	onApiKey,
	onLogout,
	onEdit,
	onEditOverride,
	onResetOverride,
	busy,
	signInStartedAt,
	sidecarReady = true,
	t,
}: {
	provider: ProviderInfo;
	/** Optional override label when rendered inside a grouped vendor card. */
	displayName?: string;
	customConfigs: CustomProviderView[];
	/** Hydration status of global `models.yml` custom configs; prevents Logout flash on first paint (#132). */
	customConfigsStatus?: CustomProvidersLoadStatus;
	onLogin: (id: string) => void;
	onApiKey: (id: string) => void;
	onLogout: (id: string) => void;
	onEdit: (id: string) => void;
	onEditOverride?: (config: CustomProviderView) => void;
	onResetOverride?: (config: CustomProviderView, displayName: string) => void;
	busy: boolean;
	/** When this row's login started; set while the user signs in in the browser. */
	signInStartedAt?: number;
	sidecarReady?: boolean;
	t: (k: string, p?: Record<string, string | number>) => string;
}) {
	const label = displayName || provider.name;
	const editAction = resolveProviderEditAction(provider, customConfigs);
	const overrideConfig = customConfigs.find(config => config.id === provider.id) ?? null;
	const isBuiltinOverride = Boolean(overrideConfig?.builtin);
	const custom = Boolean(overrideConfig && !overrideConfig.builtin);
	const keyless = keylessProviderIds(customConfigs).has(provider.id);
	const isEnvManaged = provider.authenticated && provider.authKind === "env";
	const showEdit =
		editAction?.kind === "apiKey" ||
		(editAction?.kind === "config" && !isBuiltinOverride) ||
		(editAction?.kind === "login" && provider.authenticated && !(isBuiltinOverride && overrideConfig?.hasApiKey));
	// A key written in models.yml is reinstalled by every catalog reload, so
	// signing out clears a credential the provider never used: the row would stay
	// authenticated and the button would look broken. Editing/resetting the entry is the
	// action that actually removes it. Env-var credentials also cannot be signed out in-app (UX-A05).
	const canEvaluateLogout = provider.authKind === "oauth" || customConfigsStatus === "loaded";
	const showLogout = canEvaluateLogout && provider.authenticated && !isEnvManaged && !overrideConfig?.hasApiKey;
	const loginExpiry = provider.loginExpiry;
	const loginExpired = loginExpiry !== undefined && loginExpiry.remainingMs <= 0;
	const showLoginExpiry = loginExpiry !== undefined && (loginExpired || loginExpiry.daysLeft <= 3);
	const renewLoginId = loginExpiry?.loginId ?? provider.id;
	return (
		<div
			className="omp-list-row flex items-center gap-3 rounded-lg border border-[var(--omp-border-muted)] px-3 py-2.5"
			data-ready={provider.authenticated ? "true" : undefined}
		>
			<ProviderMark provider={provider} />
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<div className="flex flex-wrap items-center gap-2">
					<span className="text-omp-lg font-semibold text-[var(--omp-text)]">{label}</span>
					<AuthBadge provider={provider} keyless={keyless} t={t} />
					{isBuiltinOverride && (
						<span data-provider-override-badge="">
							<Badge variant="warning">{t("providers.badge.override")}</Badge>
						</span>
					)}
					{provider.disabled && <Badge variant="warning">{t("providers.badge.disabled")}</Badge>}
					{showLoginExpiry && loginExpiry && (
						<Badge variant={loginExpired ? "error" : "warning"} dot>
							{loginExpired
								? t("providers.loginExpiry.expired")
								: t("providers.loginExpiry.soon", {
										time: formatShortDuration(loginExpiry.remainingMs, t),
									})}
						</Badge>
					)}
				</div>
				<div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-omp-sm text-[var(--omp-dim)]">
					{provider.account && <span>{provider.account}</span>}
					{provider.modelCount > 0 && (
						<span>
							{t("providers.models", {
								count: provider.modelCount,
								plural: provider.modelCount === 1 ? "" : "s",
							})}
						</span>
					)}
					{/* A catalog endpoint says nothing until the provider is in use. */}
					{provider.baseUrl && (provider.authenticated || custom || isBuiltinOverride) && (
						<span className="flex items-center gap-1">
							<Globe size={10} />
							{provider.baseUrl}
						</span>
					)}
					{isEnvManaged && (
						<span data-provider-env-hint="" className="text-omp-xs text-[var(--omp-muted)]">
							{t("providers.envManagedHint")}
						</span>
					)}
				</div>
				{signInStartedAt !== undefined && (
					<LongTaskStatus
						className="mt-1"
						label={t("providers.waitingSignIn")}
						slowHint={t("providers.waitingSignInHint")}
						startedAt={signInStartedAt}
					/>
				)}
			</div>
			<div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
				{isBuiltinOverride && overrideConfig && (
					<>
						<Button
							size="sm"
							variant="ghost"
							icon={<Edit size={12} />}
							data-provider-edit-override={provider.id}
							disabled={busy}
							onClick={() => (onEditOverride ? onEditOverride(overrideConfig) : onEdit(provider.id))}
						>
							{t("providers.editOverride")}
						</Button>
						{onResetOverride && (
							<Button
								size="sm"
								variant="ghost"
								icon={<RotateCcw size={12} />}
								data-provider-reset-override={provider.id}
								disabled={busy}
								onClick={() => onResetOverride(overrideConfig, label)}
							>
								{t("providers.resetOverride")}
							</Button>
						)}
					</>
				)}
				{showEdit && editAction && (
					<Button
						size="sm"
						variant="ghost"
						icon={<Edit size={12} />}
						onClick={() => onEdit(provider.id)}
						aria-label={
							editAction.kind === "apiKey"
								? t("providers.updateApiKey", { provider: provider.name })
								: editAction.kind === "login"
									? t("providers.updateCredentials", { provider: provider.name })
									: t("providers.edit")
						}
						disabled={busy || ((editAction.kind === "login" || editAction.kind === "apiKey") && !sidecarReady)}
						title={
							!sidecarReady && (editAction.kind === "login" || editAction.kind === "apiKey")
								? t("providers.notConnected")
								: undefined
						}
					/>
				)}
				{showLoginExpiry && (
					<Button
						size="sm"
						variant={loginExpired ? "primary" : "secondary"}
						icon={<RefreshCw size={12} />}
						loading={signInStartedAt !== undefined}
						disabled={busy || !sidecarReady}
						onClick={() => onLogin(renewLoginId)}
						title={!sidecarReady ? t("providers.notConnected") : undefined}
					>
						{t("providers.loginExpiry.renew")}
					</Button>
				)}
				{/* Login: any unauthenticated provider with a registered credential flow. */}
				{provider.loginAvailable && !provider.authenticated && !showLoginExpiry && (
					<Button
						size="sm"
						variant="primary"
						icon={<LogIn size={12} />}
						loading={signInStartedAt !== undefined}
						disabled={busy || !sidecarReady}
						onClick={() => onLogin(provider.id)}
						title={!sidecarReady ? t("providers.notConnected") : undefined}
					>
						{t("providers.login")}
					</Button>
				)}
				{provider.apiKeyLogin && !provider.authenticated && (
					<Button
						size="sm"
						variant="ghost"
						icon={<KeyRound size={12} />}
						disabled={busy || !sidecarReady}
						onClick={() => onApiKey(provider.id)}
						title={!sidecarReady ? t("providers.notConnected") : undefined}
					>
						{t("providers.apiKey.use")}
					</Button>
				)}
				{showLogout && (
					<Button
						size="sm"
						variant="ghost"
						icon={<LogOut size={12} />}
						disabled={busy || !sidecarReady}
						onClick={() => onLogout(provider.id)}
						title={!sidecarReady ? t("providers.notConnected") : undefined}
					>
						{t("providers.logout")}
					</Button>
				)}
			</div>
		</div>
	);
}

export interface ProvidersCatalogBodyProps {
	active: boolean;
	embedded?: boolean;
	pollMs?: number;
}

function notifyLocalCredentialsChanged(options?: {
	removedProviders?: string[];
	removedCredentialProviders?: string[];
}): void {
	try {
		if (
			typeof window !== "undefined" &&
			typeof window.dispatchEvent === "function" &&
			typeof CustomEvent === "function"
		) {
			const removedProviders = options?.removedProviders?.map(provider => provider.trim()).filter(Boolean);
			const removedCredentialProviders = options?.removedCredentialProviders
				?.map(provider => provider.trim())
				.filter(Boolean);
			window.dispatchEvent(
				new CustomEvent("omp:local-models-changed", {
					detail: {
						reason: removedProviders && removedProviders.length > 0 ? "provider-deleted" : "credentials",
						...(removedProviders && removedProviders.length > 0 ? { removedProviders } : {}),
						...(removedCredentialProviders && removedCredentialProviders.length > 0
							? { removedCredentialProviders }
							: {}),
					},
				}),
			);
		}
	} catch {
		// best-effort cross-store notification
	}
}

export function ProvidersCatalogBody({ active, embedded = false, pollMs = 10_000 }: ProvidersCatalogBodyProps) {
	const tabRpc = useTabRpc();
	const runtimeTabId = useRuntimeTabId();
	const t = useT();
	const openProviderConfig = useUiStore(s => s.openProviderConfig);
	const providerConfigOpen = useUiStore(s => s.providerConfigOpen);
	const sidecarReady = useSessionStore(s => s.status) === "ready";
	const providers = useModelStore(s => s.providers);
	const customConfigs = useCustomProvidersStore(s => s.configs);
	const customConfigsStatus = useCustomProvidersStore(s => s.status);
	const setCustomConfigs = useCustomProvidersStore(s => s.setConfigs);
	const markCustomConfigsError = useCustomProvidersStore(s => s.markError);
	const customConfigsSettled = customConfigsStatus !== "idle";
	const discoveryStates = useModelStore(s => s.discoveryStates);
	const refreshPending = useModelStore(s => s.catalogRefreshPending);
	const refreshProviders = useModelStore(s => s.refreshProviders);
	const [configError, setConfigError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [busyProvider, setBusyProvider] = useState<string | null>(null);
	const [signIn, setSignIn] = useState<{ providerId: string; startedAt: number } | null>(null);
	const [pendingLogout, setPendingLogout] = useState<{ id: string; name: string } | null>(null);
	const [pendingResetOverride, setPendingResetOverride] = useState<{ id: string; name: string } | null>(null);
	const [query, setQuery] = useState("");
	const requestVersion = useRef(0);
	const loadingRef = useRef(false);

	// The provider list is catalog state, not window state: a `get_providers` read
	// and a tab-routed `model_catalog_update` push describe the same catalog
	// generation, so only the store's guard may decide which one wins. What stays
	// here is what no read carries — the editable models.yml entries — plus this
	// window's own transient flags.
	const load = useCallback(
		async (forceRefresh = false): Promise<ProvidersResult | undefined> => {
			const version = ++requestVersion.current;
			loadingRef.current = true;
			setLoading(true);
			setError(null);
			if (!sidecarReady) {
				if (embedded) {
					// SettingsWindow renders its own connection notice; keep local models.yml editable offline.
					try {
						const configs = await window.omp.models.listProviders();
						if (version === requestVersion.current) {
							setCustomConfigs(configs);
							setConfigError(null);
						}
					} catch (reason) {
						if (version === requestVersion.current) {
							markCustomConfigsError();
							setConfigError(t("providers.configFailed", { details: describeError(reason) }));
						}
					} finally {
						if (version === requestVersion.current) {
							loadingRef.current = false;
							setLoading(false);
						}
					}
					return undefined;
				}
				setError(t("providers.notConnected"));
				loadingRef.current = false;
				setLoading(false);
				return undefined;
			}
			try {
				const providerPromise = refreshProviders(forceRefresh);
				const configsPromise = window.omp.models.listProviders();
				// Commit local models.yml immediately instead of blocking behind RPC discovery.
				void configsPromise
					.then(configs => {
						if (version !== requestVersion.current) return;
						setCustomConfigs(configs);
						setConfigError(null);
					})
					.catch(reason => {
						if (version !== requestVersion.current) return;
						markCustomConfigsError();
						setConfigError(t("providers.configFailed", { details: describeError(reason) }));
					});
				const [providerResult] = await Promise.allSettled([providerPromise, configsPromise]);
				if (version !== requestVersion.current) return undefined;
				if (providerResult.status === "rejected") {
					const cause = providerResult.reason;
					setError(describeError(cause));
				}
				return providerResult.status === "fulfilled" ? providerResult.value : undefined;
			} finally {
				if (version === requestVersion.current) {
					loadingRef.current = false;
					setLoading(false);
				}
			}
		},
		[embedded, markCustomConfigsError, refreshProviders, setCustomConfigs, sidecarReady, t],
	);

	// A read can be superseded by a tab switch; the store guard replaces the list,
	// so the flags this window owns have to be released the same way.
	// biome-ignore lint/correctness/useExhaustiveDependencies: tabRpc is the only signal that the task these responses belong to changed.
	useEffect(() => {
		requestVersion.current++;
		loadingRef.current = false;
		setLoading(false);
		setError(null);
	}, [tabRpc]);

	useEffect(() => {
		// ProviderConfigDialog is an independent overlay. Reload when it closes so
		// the still-open provider list reflects add/edit/delete immediately.
		if (active && !providerConfigOpen) void load();
	}, [active, providerConfigOpen, load]);

	useEffect(() => {
		// `refreshPending` means background discovery is still running. Core pushes
		// `model_catalog_update` when it settles, so keep only a gentle fallback poll
		// (default 10s, never overlapping an in-flight read) in case a push was missed.
		if (!active || !refreshPending) return;
		const timer = setInterval(() => {
			if (!loadingRef.current) void load();
		}, pollMs);
		return () => clearInterval(timer);
	}, [active, refreshPending, load, pollMs]);

	// Belt-and-suspenders sync for external CLI logins (`omp login ...`): if the
	// user returns to this window while Providers is open, re-read with forceRefresh.
	useEffect(() => {
		if (!active || !sidecarReady) return;
		const onFocus = () => {
			if (!loadingRef.current && busyProvider === null) void load(true);
		};
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [active, busyProvider, load, sidecarReady]);

	const handleLogin = async (providerId: string) => {
		if (busyProvider !== null) return;
		const name =
			providers.find(p => p.id === providerId || p.loginExpiry?.loginId === providerId)?.name ?? providerId;
		setBusyProvider(providerId);
		setSignIn({ providerId, startedAt: Date.now() });
		const dismissLeftoverSignIn = watchSignInRequests();
		try {
			const res = await tabRpc.login(providerId);
			if (!res.success) {
				// The user dismissed the sign-in page themselves; nothing failed.
				if (res.code === "login_cancelled") return;
				toast({ variant: "error", title: t("providers.loginFailed"), message: res.error });
				return;
			}
			await load(true);
			notifyLocalCredentialsChanged();
			toast({ variant: "success", message: t("providers.loginSuccess", { provider: name }) });
		} catch (cause) {
			toast({ variant: "error", title: t("providers.loginFailed"), message: String(cause) });
		} finally {
			// The sign-in is over whichever way it ended; drop any of its dialogs the agent did not close.
			dismissLeftoverSignIn();
			setBusyProvider(null);
			setSignIn(null);
		}
	};

	const [apiKeyFor, setApiKeyFor] = useState<string | null>(null);

	/** Returns the failure message, or null once the key is stored and the list is fresh. */
	const handleSaveApiKey = async (providerId: string, apiKey: string): Promise<string | null> => {
		const target = providers.find(p => p.id === providerId);
		const name = target?.name ?? providerId;
		const credentialTarget = target?.storeCredentialsAs ?? providerId;
		setBusyProvider(providerId);
		try {
			const res = await tabRpc.setApiKey(providerId, apiKey);
			if (!res.success) return res.error;
			await load(true);
			notifyLocalCredentialsChanged(
				!apiKey.trim()
					? { removedCredentialProviders: Array.from(new Set([credentialTarget, providerId].filter(Boolean))) }
					: undefined,
			);
			toast({ variant: "success", message: t("providers.apiKey.saved", { provider: name }) });
			return null;
		} catch (cause) {
			return describeError(cause);
		} finally {
			setBusyProvider(null);
		}
	};

	const handleLogout = async (providerId: string) => {
		if (busyProvider !== null) return;
		setPendingLogout(null);
		const target = providers.find(p => p.id === providerId);
		const name = target?.name ?? providerId;
		const credentialTarget = target?.storeCredentialsAs ?? providerId;
		const removedCredentialProviders = Array.from(new Set([credentialTarget, providerId].filter(Boolean)));
		setBusyProvider(providerId);
		let loggedOutCount = 0;
		let shouldCoalesce = false;
		const syncPartialLogout = async () => {
			if (loggedOutCount <= 0) return;
			if (shouldCoalesce) {
				await window.omp?.models?.notifyCredentialsChanged?.({ reason: "credentials" }).catch(() => {});
			}
			await load(true).catch(() => {});
			notifyLocalCredentialsChanged();
		};
		try {
			// Upstream logout is credential-scoped: sign out every stored
			// credential for the provider to preserve the row's "log out"
			// semantics.
			const accountsRes = await tabRpc.getLogoutAccounts(providerId);
			if (!accountsRes.success) {
				toast({ variant: "error", title: t("providers.logoutFailed"), message: accountsRes.error });
				return;
			}
			const accounts = (accountsRes.data as { accounts?: LogoutAccount[] } | undefined)?.accounts ?? [];
			// UX-A05: If no stored credentials exist (e.g. env-var or models.yml-only auth),
			// do not emit removal broadcasts or falsely claim logout succeeded.
			if (accounts.length === 0) {
				toast({ variant: "info", message: t("providers.logoutNoStoredAccounts", { provider: name }) });
				return;
			}
			const rpcApi = typeof window !== "undefined" ? window.omp?.rpc : undefined;
			const canSuppressBroadcast =
				typeof rpcApi?.commandWithOptions === "function" ||
				(Boolean(runtimeTabId) && typeof rpcApi?.commandForTab === "function");
			shouldCoalesce = accounts.length > 1 && canSuppressBroadcast;
			for (const account of accounts) {
				const cmd = { type: "logout" as const, providerId, credentialId: account.credentialId };
				const dispatchOpts = {
					credentialTarget,
					removedCredentialProviders,
					...(shouldCoalesce ? { suppressBroadcast: true } : {}),
				};
				const res =
					canSuppressBroadcast && runtimeTabId && typeof rpcApi?.commandForTab === "function"
						? await rpcApi.commandForTab(runtimeTabId, cmd, undefined, dispatchOpts)
						: canSuppressBroadcast && typeof rpcApi?.commandWithOptions === "function"
							? await rpcApi.commandWithOptions(cmd, dispatchOpts)
							: await tabRpc.logout(providerId, account.credentialId);
				if (!res.success) {
					toast({ variant: "error", title: t("providers.logoutFailed"), message: res.error });
					await syncPartialLogout();
					return;
				}
				loggedOutCount += 1;
				const signOutError = (res.data as { signOutError?: string } | undefined)?.signOutError;
				if (signOutError) {
					toast({ variant: "warning", message: t("providers.signOutWarning", { error: signOutError }) });
				}
			}
			if (shouldCoalesce) {
				await window.omp?.models
					?.notifyCredentialsChanged?.({ reason: "credentials", removedCredentialProviders })
					.catch(() => {});
			}
			// Non-forced is answered from a cache row that is still fresh, which is
			// how a signed-out provider used to keep showing as authenticated.
			const fresh = await load(true);
			notifyLocalCredentialsChanged({ removedCredentialProviders });
			toast({ variant: "success", message: t("providers.logoutSuccess", { provider: name }) });
			if (
				fresh?.providers.some(
					provider => (provider.storeCredentialsAs ?? provider.id) === credentialTarget && provider.authenticated,
				)
			) {
				toast({ variant: "warning", message: t("providers.logoutKept", { provider: name }) });
			}
		} catch (cause) {
			toast({ variant: "error", title: t("providers.logoutFailed"), message: String(cause) });
			await syncPartialLogout();
		} finally {
			setBusyProvider(null);
		}
	};

	const handleResetOverride = async (providerId: string, name: string) => {
		if (busyProvider !== null) return;
		setPendingResetOverride(null);
		setBusyProvider(providerId);
		try {
			await window.omp.models.deleteProvider(providerId);
			await window.omp.models
				.listProviders()
				.then(list => setCustomConfigs(list))
				.catch(() => {});
			await load(true);
			notifyLocalCredentialsChanged({ removedProviders: [providerId] });
			toast({ variant: "success", message: t("providers.resetOverrideDone", { provider: name }) });
		} catch (cause) {
			toast({ variant: "error", title: t("providerCfg.toast.deleteFailed"), message: describeError(cause) });
		} finally {
			setBusyProvider(null);
		}
	};

	const requestLogout = (providerId: string) => {
		// Signing out destroys a credential that only an interactive re-login can
		// restore, so the row asks first — the same distance deleting the whole
		// provider already has.
		const provider = providers.find(candidate => candidate.id === providerId);
		setPendingLogout({ id: providerId, name: provider?.name ?? providerId });
	};

	const handleEdit = async (providerId: string) => {
		if (busyProvider !== null) return;
		const provider = providers.find(p => p.id === providerId);
		if (!provider) return;
		const action = resolveProviderEditAction(provider, customConfigs);
		if (!action) return;
		if (action.kind === "config") {
			openProviderConfig(action.provider);
			return;
		}
		if (action.kind === "apiKey") {
			setApiKeyFor(providerId);
			return;
		}
		await handleLogin(providerId);
	};

	// "Ready" is what the model picker can use now: a stored credential, or a
	// models.yml entry that needs none. Listing a keyless local server under
	// "sign in" while the session runs on it contradicts the composer.
	const keyless = keylessProviderIds(customConfigs);
	const isReady = (provider: ProviderInfo) => provider.authenticated || keyless.has(provider.id);
	const needle = query.trim().toLowerCase();
	const matches = (provider: ProviderInfo) =>
		!needle ||
		provider.name.toLowerCase().includes(needle) ||
		provider.id.toLowerCase().includes(needle) ||
		(provider.loginGroup?.title.toLowerCase().includes(needle) ?? false) ||
		(provider.loginGroup?.label.toLowerCase().includes(needle) ?? false);
	const authenticated = deduplicateAuthenticatedProviders(providers.filter(p => isReady(p) && matches(p)));
	const unauthenticated = providers.filter(p => !isReady(p) && matches(p));
	const availableEntries = groupAvailableProviders(unauthenticated, providers, isReady);
	const readyCount = deduplicateAuthenticatedProviders(providers.filter(isReady)).length;
	// The agent drops all of models.yml over one invalid entry, so every custom
	// provider (including built-in overrides) vanishes at once. Name the entry; nothing else on screen can.
	const rejectedConfig = customConfigs.find(config =>
		customProviderNeedsApiKey({
			auth: config.auth,
			hasApiKey: config.hasApiKey,
			modelCount: config.models.length,
		}),
	);
	const providersInUse = new Set([
		...authenticated.map(provider => provider.id),
		...customConfigs.map(config => config.id),
	]);
	const discoveryErrors = providerDiscoveryErrors(
		discoveryStates,
		t("providers.discoveryUnavailable"),
		providersInUse,
	);
	const unlistedConfigs = customConfigs.filter(
		config => !config.builtin && !providers.some(provider => provider.id === config.id),
	);
	const signInStartedAtFor = (p: ProviderInfo): number | undefined => {
		if (!signIn) return undefined;
		if (signIn.providerId === p.id) return signIn.startedAt;
		if (p.loginExpiry?.loginId !== undefined && signIn.providerId === p.loginExpiry.loginId) return signIn.startedAt;
		return undefined;
	};

	return (
		<>
			{apiKeyFor !== null && (
				<ApiKeyDialog
					onClose={() => setApiKeyFor(null)}
					onSave={apiKey => handleSaveApiKey(apiKeyFor, apiKey)}
					open
					providerName={providers.find(p => p.id === apiKeyFor)?.name ?? apiKeyFor}
				/>
			)}
			<div className={embedded ? "flex flex-col gap-4" : "mx-auto flex w-full max-w-5xl flex-col gap-4"}>
				<div
					className={
						embedded
							? "sticky top-0 z-10 -mt-1 flex flex-col gap-3 bg-(--omp-bg-primary) pt-1 pb-2.5" /* surface-ok: sticky providers toolbar covers scrolling rows */
							: "sticky top-0 z-10 flex flex-col gap-3 bg-(--omp-bg-primary) pt-3 pb-2.5" /* surface-ok: sticky providers toolbar covers scrolling rows */
					}
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<span className="omp-section-label">
							{t("providers.authenticated")}
							<span className="omp-section-count">{authenticated.length}</span>
						</span>
						<div className="flex items-center gap-1.5">
							<Button
								size="sm"
								variant="primary"
								icon={<Plus size={12} />}
								onClick={() => openProviderConfig("new")}
							>
								{t("providerCfg.list.add")}
							</Button>
							<Button
								size="sm"
								variant="ghost"
								icon={<ExternalLink size={12} />}
								onClick={() => {
									void window.omp.models.openConfig().catch(cause => {
										toast({ variant: "error", title: t("providers.editConfig"), message: String(cause) });
									});
								}}
							>
								{t("providers.editConfig")}
							</Button>
							<Button
								size="sm"
								variant="ghost"
								icon={<RefreshCw size={12} />}
								onClick={() => void load(true)}
								disabled={!sidecarReady}
								loading={loading}
								title={!sidecarReady ? t("providers.notConnected") : t("providers.refresh")}
							>
								{t("providers.refresh")}
							</Button>
						</div>
					</div>

					{providers.length > SEARCH_THRESHOLD && (
						<Input
							type="search"
							value={query}
							onChange={event => setQuery(event.target.value)}
							placeholder={t("providers.search")}
							aria-label={t("providers.search")}
						/>
					)}
				</div>

				{rejectedConfig && (
					<div
						role="alert"
						className="flex items-center gap-2 rounded-md bg-[var(--omp-tool-error-bg)] px-3 py-2 text-omp-md text-[var(--omp-error)]"
					>
						<span className="min-w-0 flex-1">{t("providers.modelsYmlRejected", { id: rejectedConfig.id })}</span>
						<Button size="sm" variant="secondary" onClick={() => openProviderConfig(rejectedConfig)}>
							{t("providers.fixProvider")}
						</Button>
					</div>
				)}

				{configError && (
					<div
						role="alert"
						className="rounded-md bg-[var(--omp-tool-error-bg)] px-3 py-2 text-omp-md text-[var(--omp-error)]"
					>
						{configError}
					</div>
				)}
				{/* Whether rows are on screen decides the claim: stale catalog, or nothing loaded. */}
				{error && (
					<div
						role="alert"
						className="rounded-md bg-[var(--omp-tool-error-bg)] px-3 py-2 text-omp-md text-[var(--omp-error)]"
					>
						<span className="font-semibold">
							{providers.length > 0 ? t("providers.stale") : t("providers.loadFailed")}
						</span>{" "}
						{error}
					</div>
				)}
				{discoveryErrors.length > 0 && (
					<div className="rounded-md border border-[var(--omp-warning)]/35 bg-[var(--omp-warning)]/10 px-3 py-2 text-omp-md text-[var(--omp-text-secondary)]">
						{t("providers.discoveryFailed", { details: discoveryErrors.join("; ") })}
					</div>
				)}
				{refreshPending && (
					<div
						className="flex items-center gap-2 rounded-md bg-[var(--omp-bg-tertiary)] px-3 py-2 text-omp-md text-[var(--omp-muted)]" // surface-ok: transient discovery status banner
					>
						<Spinner size="sm" />
						{t("providers.refreshPending")}
					</div>
				)}
				{loading && providers.length === 0 && (
					<div className="flex items-center justify-center py-8">
						<Spinner />
					</div>
				)}

				{!loading && customConfigsSettled && !error && readyCount === 0 && (
					<div className="omp-empty-hint rounded-md border border-[var(--omp-border-muted)] px-3 py-4 text-center text-omp-md text-[var(--omp-muted)]">
						{t("providers.noAuth")}
					</div>
				)}

				{authenticated.length > 0 && (
					<div className="flex flex-col gap-2">
						{authenticated.map(p => (
							<ProviderRow
								key={p.id}
								provider={p}
								customConfigs={customConfigs}
								customConfigsStatus={customConfigsStatus}
								onLogin={handleLogin}
								onApiKey={setApiKeyFor}
								onLogout={requestLogout}
								onEdit={handleEdit}
								onEditOverride={cfg => openProviderConfig(cfg)}
								onResetOverride={(cfg, displayLabel) =>
									setPendingResetOverride({ id: cfg.id, name: displayLabel })
								}
								// One credential flow at a time: a second Login would overwrite the
								// first one's waiting state and its result toast.
								busy={busyProvider !== null}
								signInStartedAt={signInStartedAtFor(p)}
								sidecarReady={sidecarReady}
								t={t}
							/>
						))}
					</div>
				)}

				{customConfigsSettled && unauthenticated.length > 0 && (
					<>
						<span className="omp-section-label">
							{t("providers.available")}
							<span className="omp-section-count">{unauthenticated.length}</span>
						</span>
						<div className="flex flex-col gap-2">
							{availableEntries.map(entry => {
								const renderRow = (p: ProviderInfo) => (
									<ProviderRow
										key={p.id}
										provider={p}
										customConfigs={customConfigs}
										customConfigsStatus={customConfigsStatus}
										onLogin={handleLogin}
										onApiKey={setApiKeyFor}
										onLogout={requestLogout}
										onEdit={handleEdit}
										// One credential flow at a time: a second Login would overwrite the
										// first one's waiting state and its result toast.
										busy={busyProvider !== null}
										signInStartedAt={signInStartedAtFor(p)}
										sidecarReady={sidecarReady}
										t={t}
									/>
								);
								if (entry.kind === "single") return renderRow(entry.provider);
								return (
									<div
										className="flex flex-col gap-2 rounded-xl border border-[var(--omp-border-muted)] p-2.5"
										key={`group:${entry.title}`}
									>
										<div className="flex items-center justify-between gap-2 px-1">
											<div className="flex min-w-0 items-baseline gap-2">
												<span className="shrink-0 text-omp-sm font-semibold text-[var(--omp-text-secondary)]">
													{entry.title}
												</span>
												{entry.label && entry.label !== entry.title && (
													<span className="truncate text-omp-xs text-[var(--omp-dim)]">{entry.label}</span>
												)}
											</div>
											{entry.connectedCount > 0 && (
												<Badge variant="success" dot>
													{t("providers.groupConnected", { count: entry.connectedCount })}
												</Badge>
											)}
										</div>
										<div className="flex flex-col gap-1.5">{entry.providers.map(p => renderRow(p))}</div>
									</div>
								);
							})}
						</div>
					</>
				)}

				{needle && authenticated.length === 0 && unauthenticated.length === 0 && (
					<div className="px-3 py-4 text-center text-omp-md text-[var(--omp-dim)]">
						{t("providers.noMatch", { query: query.trim() })}
					</div>
				)}

				<div className="omp-note rounded-md border border-[var(--omp-border-muted)] px-3 py-2.5">
					<div className="mb-1 text-omp-sm font-semibold text-[var(--omp-text)]">{t("providers.customTitle")}</div>
					<div className="text-omp-xs leading-[1.5] text-[var(--omp-muted)]">
						{t("providers.customHelp", {
							file: "~/.omp/agent/models.yml",
							baseUrl: "baseUrl",
							apiKey: "apiKey",
							models: "models",
						})}
					</div>
					<div className="mt-1 text-omp-xs leading-[1.5] text-[var(--omp-dim)]">
						{t("providers.customRouteHint")}
					</div>
					{/* A provider the session lists no models for is absent from the rows above,
						which reads as "the add did nothing". Name it and say why. */}
					{!loading && providers.length > 0 && unlistedConfigs.length > 0 && !rejectedConfig && (
						<div className="mt-2 text-omp-xs leading-[1.5] text-[var(--omp-warning)]">
							{t("providers.customWithoutModels", {
								ids: unlistedConfigs.map(config => config.id).join(", "),
							})}
						</div>
					)}
				</div>
			</div>
			<ConfirmDialog
				open={pendingLogout !== null}
				title={t("providers.logoutTitle", { provider: pendingLogout?.name ?? "" })}
				message={t("providers.logoutBody", { provider: pendingLogout?.name ?? "" })}
				warning={t("providers.logoutWarning", { provider: pendingLogout?.name ?? "" })}
				confirmLabel={t("providers.logoutConfirm")}
				busy={pendingLogout !== null && busyProvider === pendingLogout.id}
				onCancel={() => setPendingLogout(null)}
				onConfirm={() => {
					if (pendingLogout) void handleLogout(pendingLogout.id);
				}}
			/>
			<ConfirmDialog
				open={pendingResetOverride !== null}
				title={t("providers.resetOverrideTitle", { provider: pendingResetOverride?.name ?? "" })}
				message={t("providers.resetOverrideBody", { provider: pendingResetOverride?.name ?? "" })}
				confirmLabel={t("providers.resetOverride")}
				busy={pendingResetOverride !== null && busyProvider === pendingResetOverride.id}
				onCancel={() => setPendingResetOverride(null)}
				onConfirm={() => {
					if (pendingResetOverride) void handleResetOverride(pendingResetOverride.id, pendingResetOverride.name);
				}}
			/>
		</>
	);
}

export function ProvidersWindow({ pollMs = 10_000 }: { pollMs?: number }) {
	const t = useT();
	const open = useUiStore(s => s.providersOpen);
	const close = useUiStore(s => s.closeProviders);
	const [openSeq, setOpenSeq] = useState(0);
	const [wasOpen, setWasOpen] = useState(false);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) setOpenSeq(seq => seq + 1);
	}
	return (
		<Modal bodyClassName="px-4 pb-4 pt-0" dockable open={open} onClose={close} title={t("providers.title")} size="lg">
			<ProvidersCatalogBody key={openSeq} active={open} pollMs={pollMs} />
		</Modal>
	);
}
