import {
	AlertTriangle,
	ArrowUpCircle,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Download,
	ExternalLink,
	FlaskConical,
	KeyRound,
	Link2,
	Plug,
	Power,
	Puzzle,
	RefreshCw,
	RotateCw,
	Trash2,
	Unplug,
	X,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type {
	BotConnectorActionInput,
	BotConnectorActionResult,
	BotConnectorItem,
	BotConnectorOAuthPrompt,
	BotHostMode,
	RemoteHostBackend,
} from "../../../shared/bot-protocol";
import { isMcpAuthRequired, isMcpNoOAuthError, mergeAuthoritativeConnectorItem } from "../../../shared/connector-utils";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { connectorItemKey, deriveConnectorItemAfterAction, useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Spinner } from "../common";
import { CopyButton } from "../common/CopyButton";
import { useBotWorkspaceActive } from "./bot-workspace-context";

const CONNECTOR_TEST_TOOLS_LIMIT = 8;
const TRUSTED_CATALOGS_PREF = "pluginCatalogsTrusted";

const trustedCatalogsMemory = new Set<string>();
const discoveredToolNamesByKey = new Map<string, string[]>();

type BotConnectorItemWithTools = BotConnectorItem & { toolNames?: string[] };

export type ConnectorScopeKind = "per-bot-container" | "shared-on-host";

export function resolveConnectorScope(
	hostMode: BotHostMode,
	hostBackend: RemoteHostBackend | "local" | null | undefined,
	hostCapabilities: readonly string[],
): ConnectorScopeKind {
	const isNativeRemote =
		hostMode === "remote" && (hostBackend === "native" || hostCapabilities.includes("native-host"));
	const isDockerHost = hostMode === "local-docker" || (hostMode === "remote" && !isNativeRemote);
	return isDockerHost ? "per-bot-container" : "shared-on-host";
}

function connectorToolsCacheKey(botId: string | undefined, itemId: string): string {
	return `${botId ?? ""}:${itemId}`;
}

export function resetTrustedCatalogCacheForTests(): void {
	trustedCatalogsMemory.clear();
	discoveredToolNamesByKey.clear();
}

async function readTrustedCatalogs(): Promise<Set<string>> {
	const result = new Set<string>(trustedCatalogsMemory);
	try {
		const stored = await window.omp?.prefs?.get(TRUSTED_CATALOGS_PREF);
		if (Array.isArray(stored)) {
			for (const entry of stored) {
				if (typeof entry === "string" && entry.trim()) result.add(entry.trim());
			}
		}
	} catch {
		// fall back to in-memory cache
	}
	return result;
}

async function rememberTrustedCatalogs(sources: readonly string[]): Promise<void> {
	const clean = sources.map(s => s.trim()).filter(Boolean);
	if (clean.length === 0) return;
	for (const src of clean) trustedCatalogsMemory.add(src);
	try {
		const existing = await readTrustedCatalogs();
		for (const src of clean) existing.add(src);
		await window.omp?.prefs?.set(TRUSTED_CATALOGS_PREF, [...existing]);
	} catch {
		// best-effort persistence
	}
}

interface ConnectorFeedbackState {
	ok: boolean;
	text: string;
	/** Raw server message, surfaced as a tooltip while `text` stays localized. */
	title?: string;
	toolNames?: string[];
	durationMs?: number;
	checkedAt?: string;
	restartRequired?: boolean;
}

function formatCheckTime(timestamp: number): string {
	const date = new Date(timestamp);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function connectorSyncKey(item: BotConnectorItem): string {
	return JSON.stringify([
		item.itemType,
		item.id,
		item.name,
		item.description,
		item.marketplace,
		item.sourceType,
		item.source,
		item.logoOwner,
		item.category,
		item.version,
		item.status,
		item.authState,
		item.lastError,
		item.builtinSkipped,
		item.builtinReason,
		item.platformSkipped,
		item.platformReason,
		item.missingEnvVars,
		item.installed,
		item.enabled,
		item.toolCount,
		item.transport,
		item.target,
		item.scope,
		item.proposedMcp,
	]);
}

export interface BotConnectorOAuthBarProps {
	prompt: BotConnectorOAuthPrompt;
	compact?: boolean;
}

export function BotConnectorOAuthBar({ prompt, compact = false }: BotConnectorOAuthBarProps) {
	const t = useT();
	const [code, setCode] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [cancelling, setCancelling] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const mountedRef = useRef(true);
	const submittingRef = useRef(false);
	const cancellingRef = useRef(false);
	const activeRequestIdRef = useRef(prompt.requestId);
	const cancelledRequestIdRef = useRef<string | null>(null);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		activeRequestIdRef.current = prompt.requestId;
		cancelledRequestIdRef.current = null;
		submittingRef.current = false;
		cancellingRef.current = false;
		setCode("");
		setError(null);
		setSubmitting(false);
		setCancelling(false);
	}, [prompt.requestId]);

	const safeUrl = prompt.url && /^https?:\/\//i.test(prompt.url.trim()) ? prompt.url.trim() : null;

	const handleOpenUrl = () => {
		if (!safeUrl) return;
		if (window.omp?.system?.openExternal) {
			void window.omp.system.openExternal(safeUrl);
		} else {
			window.open(safeUrl, "_blank", "noopener,noreferrer");
		}
	};

	const handleSubmit = async () => {
		const trimmed = code.trim();
		const reqId = prompt.requestId;
		if (!trimmed || submittingRef.current || cancellingRef.current) return;
		submittingRef.current = true;
		setSubmitting(true);
		setError(null);
		try {
			const res = await useBotHostStore.getState().submitConnectorOAuthCode(reqId, trimmed, prompt.botId);
			if (!mountedRef.current || activeRequestIdRef.current !== reqId) return;
			if (cancelledRequestIdRef.current === reqId) return;
			if (!res.ok) {
				setError(res.error || t("bots.connectors.oauthError"));
			} else {
				setCode("");
			}
		} catch (err) {
			if (!mountedRef.current || activeRequestIdRef.current !== reqId) return;
			if (cancelledRequestIdRef.current === reqId) return;
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (activeRequestIdRef.current === reqId) {
				submittingRef.current = false;
				if (mountedRef.current) setSubmitting(false);
			}
		}
	};

	const handleCancel = async () => {
		const reqId = prompt.requestId;
		if (cancellingRef.current) return;
		cancellingRef.current = true;
		cancelledRequestIdRef.current = reqId;
		setCancelling(true);
		setError(null);
		try {
			const res = await useBotHostStore.getState().cancelConnectorOAuth(prompt.botId, prompt.connectorId, reqId);
			if (!mountedRef.current || activeRequestIdRef.current !== reqId) return;
			if (!res.ok) {
				cancelledRequestIdRef.current = null;
				setError(res.error || t("bots.connectors.oauthError"));
			}
		} catch (err) {
			if (!mountedRef.current || activeRequestIdRef.current !== reqId) return;
			cancelledRequestIdRef.current = null;
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (activeRequestIdRef.current === reqId) {
				cancellingRef.current = false;
				if (mountedRef.current) setCancelling(false);
			}
		}
	};

	return (
		<div
			data-bot-connector-oauth=""
			className={cx(
				"flex flex-col gap-1.5 rounded-lg border border-(--omp-warning)/35 bg-(--omp-warning-dim)",
				compact ? "px-2.5 py-2" : "px-3 py-2.5",
			)}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<Spinner size="sm" />
					<span className="truncate text-omp-xs font-medium text-(--omp-text)">
						{prompt.title || t("bots.connectors.oauthTitle")}
					</span>
					{prompt.connectorId && (
						<span className="rounded bg-(--omp-badge-bg) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted)">
							{prompt.connectorId}
						</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					{safeUrl && (
						<Button type="button" size="sm" variant="secondary" onClick={handleOpenUrl}>
							<ExternalLink size={11} className="mr-1" />
							{t("bots.connectors.oauthOpenBrowser")}
						</Button>
					)}
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={cancelling}
						onClick={() => void handleCancel()}
					>
						{cancelling ? <Spinner size="sm" /> : <X size={11} className="mr-1" />}
						{t("bots.connectors.oauthCancel")}
					</Button>
				</div>
			</div>
			<div className="flex items-center gap-1.5">
				<input
					type="text"
					value={code}
					disabled={submitting || cancelling}
					onChange={event => setCode(event.target.value)}
					onKeyDown={event => {
						if (isImeKeyEvent(event)) return;
						if (event.key === "Enter") {
							event.preventDefault();
							void handleSubmit();
						}
					}}
					placeholder={prompt.placeholder || t("bots.connectors.oauthCodePlaceholder")}
					aria-label={prompt.placeholder || t("bots.connectors.oauthCodePlaceholder")}
					className="h-7 min-w-0 flex-1 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 font-mono text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none"
				/>
				<Button
					type="button"
					size="sm"
					variant="primary"
					disabled={!code.trim() || submitting || cancelling}
					onClick={() => void handleSubmit()}
				>
					{submitting ? <Spinner size="sm" /> : t("bots.connectors.oauthSubmit")}
				</Button>
			</div>
			{error && (
				<div className="flex items-start gap-1.5 text-omp-xxs text-(--omp-error)">
					<span className="min-w-0 flex-1 break-words">{error}</span>
					<CopyButton text={error} />
				</div>
			)}
		</div>
	);
}

export interface BotConnectorRowProps {
	item: BotConnectorItem;
	botId?: string;
	compact?: boolean;
	/** Vestigial: the OAuth bar renders once per card/popover, never per row. */
	hideInlineOAuth?: boolean;
	onMutated?: (updated: BotConnectorItem | null, action: BotConnectorActionInput["action"]) => void;
}

const logoCache = new Map<string, string | null>();

function ConnectorAvatar({ item, compact }: { item: BotConnectorItem; compact?: boolean }) {
	const [logoUrl, setLogoUrl] = useState<string | null>(() =>
		item.logoOwner ? (logoCache.get(item.logoOwner.toLowerCase()) ?? null) : null,
	);

	useEffect(() => {
		const owner = item.logoOwner?.trim();
		if (!owner) {
			setLogoUrl(null);
			return;
		}
		const key = owner.toLowerCase();
		if (logoCache.has(key)) {
			setLogoUrl(logoCache.get(key) ?? null);
			return;
		}
		setLogoUrl(null);
		let cancelled = false;
		void window.omp?.pluginCatalog
			?.logo(owner)
			.then(url => {
				logoCache.set(key, url ?? null);
				if (!cancelled) setLogoUrl(url ?? null);
			})
			.catch(() => {
				if (!cancelled) setLogoUrl(null);
			});
		return () => {
			cancelled = true;
		};
	}, [item.logoOwner]);

	const sizeClass = compact ? "size-7 rounded-lg" : "size-8 rounded-lg";
	if (logoUrl) {
		return (
			<img
				src={logoUrl}
				alt=""
				onError={() => setLogoUrl(null)}
				className={cx(sizeClass, "shrink-0 border border-(--omp-border-muted) object-cover")}
			/>
		);
	}
	const isMcp = item.itemType === "mcp";
	return (
		<div
			className={cx(
				sizeClass,
				"flex shrink-0 items-center justify-center border border-(--omp-border-muted) bg-(--omp-input-bg) text-(--omp-muted)",
				isMcp && item.status === "connected" && "border-(--omp-success)/35 text-(--omp-success)",
				!isMcp && item.installed && item.enabled && "border-(--omp-accent)/35 text-(--omp-accent)",
			)}
		>
			{isMcp ? <Plug size={compact ? 13 : 14} /> : <Puzzle size={compact ? 13 : 14} />}
		</div>
	);
}

export function parseConnectorItems(data: Record<string, unknown>): BotConnectorItem[] {
	if (!Array.isArray(data.items)) return [];
	const result: BotConnectorItem[] = [];
	for (const raw of data.items) {
		if (!raw || typeof raw !== "object") continue;
		const rec = raw as Record<string, unknown>;
		const itemType = rec.itemType === "mcp" ? "mcp" : "plugin";
		const id = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : "";
		if (!id) continue;
		const name = typeof rec.name === "string" && rec.name ? rec.name : id;
		const sourceType =
			rec.sourceType === "marketplace" ||
			rec.sourceType === "npm" ||
			rec.sourceType === "git" ||
			rec.sourceType === "builtin"
				? rec.sourceType
				: undefined;
		result.push({
			itemType,
			id,
			name,
			description: typeof rec.description === "string" ? rec.description : undefined,
			marketplace: typeof rec.marketplace === "string" ? rec.marketplace : undefined,
			sourceType,
			source: typeof rec.source === "string" ? rec.source : undefined,
			logoOwner: typeof rec.logoOwner === "string" ? rec.logoOwner : undefined,
			category: typeof rec.category === "string" ? rec.category : undefined,
			version: typeof rec.version === "string" ? rec.version : undefined,
			installed: typeof rec.installed === "boolean" ? rec.installed : undefined,
			enabled: typeof rec.enabled === "boolean" ? rec.enabled : undefined,
			status:
				rec.status === "connected" || rec.status === "connecting" || rec.status === "disconnected"
					? rec.status
					: undefined,
			authState:
				rec.authState === "none" ||
				rec.authState === "authorized" ||
				rec.authState === "expired" ||
				rec.authState === "required"
					? rec.authState
					: undefined,
			lastError: typeof rec.lastError === "string" ? rec.lastError : undefined,
			builtinSkipped: typeof rec.builtinSkipped === "boolean" ? rec.builtinSkipped : undefined,
			builtinReason: typeof rec.builtinReason === "string" ? rec.builtinReason : undefined,
			platformSkipped: typeof rec.platformSkipped === "boolean" ? rec.platformSkipped : undefined,
			platformReason: typeof rec.platformReason === "string" ? rec.platformReason : undefined,
			missingEnvVars: Array.isArray(rec.missingEnvVars)
				? rec.missingEnvVars.filter((v): v is string => typeof v === "string" && v.length > 0)
				: undefined,
			transport:
				rec.transport === "stdio" || rec.transport === "http" || rec.transport === "sse"
					? rec.transport
					: undefined,
			target: typeof rec.target === "string" ? rec.target : undefined,
			toolCount: typeof rec.toolCount === "number" ? rec.toolCount : undefined,
			...(Array.isArray(rec.toolNames)
				? { toolNames: rec.toolNames.filter((v): v is string => typeof v === "string" && v.length > 0) }
				: {}),
			scope: rec.scope === "user" || rec.scope === "project" ? rec.scope : undefined,
			proposedMcp:
				rec.proposedMcp && typeof rec.proposedMcp === "object" && !Array.isArray(rec.proposedMcp)
					? (rec.proposedMcp as BotConnectorItem["proposedMcp"])
					: undefined,
		});
	}
	return result;
}

export const BotConnectorRow = memo(function BotConnectorRow({
	item: initialItem,
	botId,
	compact = false,
	onMutated,
}: BotConnectorRowProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const rowKey = connectorItemKey(initialItem.itemType, initialItem.id);
	const liveStoreItem = useBotHostStore(s =>
		!botId || s.connectorSnapshotBotId === botId ? s.connectorItemsByKey[rowKey] : undefined,
	);
	const removedInStore = useBotHostStore(
		s => (!botId || s.connectorSnapshotBotId === botId) && Boolean(s.removedConnectorKeys[rowKey]),
	);
	const busy = useBotHostStore(s => s.busyConnectorKey !== null);

	const [localItem, setLocalItem] = useState<BotConnectorItem>(initialItem);
	const [busyAction, setBusyAction] = useState<BotConnectorActionInput["action"] | null>(null);
	const [feedback, setFeedback] = useState<ConnectorFeedbackState | null>(null);
	const [removed, setRemoved] = useState(false);
	const [confirmUninstallOpen, setConfirmUninstallOpen] = useState(false);
	const [confirmRemoveMcpOpen, setConfirmRemoveMcpOpen] = useState(false);
	const [confirmTrustOpen, setConfirmTrustOpen] = useState(false);
	const [showProposedConfig, setShowProposedConfig] = useState(false);
	const [toolsExpanded, setToolsExpanded] = useState(false);
	const [discoveredToolNames, setDiscoveredToolNames] = useState<string[] | undefined>(() =>
		discoveredToolNamesByKey.get(connectorToolsCacheKey(botId, initialItem.id)),
	);

	const incomingKey = useMemo(() => connectorSyncKey(initialItem), [initialItem]);
	const lastSyncedKeyRef = useRef<string>(incomingKey);
	const busyRef = useRef(false);
	const checkingTrustRef = useRef(false);
	const mountedRef = useRef(true);
	const botIdRef = useRef(botId);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (botIdRef.current === botId) return;
		botIdRef.current = botId;
		setFeedback(null);
		setRemoved(false);
		setConfirmUninstallOpen(false);
		setConfirmRemoveMcpOpen(false);
		setConfirmTrustOpen(false);
		setShowProposedConfig(false);
		setToolsExpanded(false);
		setDiscoveredToolNames(discoveredToolNamesByKey.get(connectorToolsCacheKey(botId, initialItem.id)));
		setBusyAction(null);
		busyRef.current = false;
		checkingTrustRef.current = false;
	}, [botId, initialItem.id]);

	useEffect(() => {
		if (incomingKey === lastSyncedKeyRef.current) return;
		lastSyncedKeyRef.current = incomingKey;
		setLocalItem(initialItem);
		setDiscoveredToolNames(discoveredToolNamesByKey.get(connectorToolsCacheKey(botId, initialItem.id)));
	}, [incomingKey, initialItem, botId]);

	// Reconcile against live store snapshot so historical chat cards stay up-to-date
	// and cleared diagnostic fields never resurrect from stale initial snapshots.
	const item: BotConnectorItem = liveStoreItem ? mergeAuthoritativeConnectorItem(localItem, liveStoreItem) : localItem;

	const isMcp = item.itemType === "mcp";
	const isAnyBusy = busy || busyAction !== null;

	const runAction = async (
		action: BotConnectorActionInput["action"],
		extra?: Partial<BotConnectorActionInput>,
	): Promise<void> => {
		if (busyRef.current || useBotHostStore.getState().busyConnectorKey !== null) return;
		const actionBotId = botId;
		busyRef.current = true;
		const startedAt = Date.now();
		setBusyAction(action);
		// Keep the feedback container mounted while testing so repeated clicks never
		// collapse and re-expand the row height (which caused the chat scroll jump).
		if (action !== "test") setFeedback(null);
		try {
			const actionPayload: BotConnectorActionInput = {
				itemType: item.itemType,
				action,
				id: item.id,
				marketplace: item.marketplace,
				scope: item.scope,
				...extra,
			};
			const runActionStore = useBotHostStore.getState().runConnectorAction;
			const res: BotConnectorActionResult = actionBotId
				? await runActionStore(actionPayload, actionBotId)
				: await runActionStore(actionPayload);
			if (!mountedRef.current || botIdRef.current !== actionBotId) return;
			const elapsedMs = res.durationMs ?? Math.max(0, Date.now() - startedAt);
			const checkedAt = action === "test" || action === "reauth" ? formatCheckTime(Date.now()) : undefined;
			if (!res.ok) {
				if (res.item) {
					setLocalItem(mergeAuthoritativeConnectorItem(item, res.item));
				}
				const rawError = res.error || res.message;
				const noOAuth = res.code === "oauth_not_required" || (action === "reauth" && isMcpNoOAuthError(rawError));
				const shadowedExa = res.code === "native_exa_shadowed";
				const localizedText = noOAuth
					? t("bots.connectors.reauthNotRequired")
					: shadowedExa
						? t("bots.connectors.nativeExaShadowed")
						: rawError;
				setFeedback({
					ok: false,
					text: localizedText,
					title: rawError,
					...(action === "test" ? { durationMs: elapsedMs, checkedAt } : checkedAt ? { checkedAt } : {}),
				});
				return;
			}
			if (action === "remove_mcp") {
				setRemoved(true);
				onMutated?.(null, action);
				return;
			}
			const nextItem = deriveConnectorItemAfterAction(item, actionPayload, res) ?? item;
			setLocalItem(nextItem);
			if (isMcp && Array.isArray(res.toolNames) && res.toolNames.length > 0) {
				discoveredToolNamesByKey.set(connectorToolsCacheKey(actionBotId, item.id), res.toolNames);
				setDiscoveredToolNames(res.toolNames);
			} else if (isMcp && action === "disconnect") {
				discoveredToolNamesByKey.delete(connectorToolsCacheKey(actionBotId, item.id));
				setDiscoveredToolNames(undefined);
				setToolsExpanded(false);
			}
			// Do not show a misleading green "Connected" banner when a connect/enable/reconnect
			// ended still disconnected with auth/env/error diagnostics — let those diagnostics stay visible.
			const isUnsettledConnect =
				isMcp &&
				(action === "connect" || action === "enable" || action === "reconnect") &&
				nextItem.status !== "connected" &&
				Boolean(res.authRequired || nextItem.lastError || nextItem.missingEnvVars?.length);
			if (!isUnsettledConnect) {
				setFeedback({
					ok: true,
					text: t(`bots.connectors.ok.${action}`, { name: item.name }),
					title: res.message,
					toolNames: res.toolNames,
					restartRequired: Boolean(res.restartRequired || res.activation === "restart-required"),
					...(action === "test" ? { durationMs: elapsedMs, checkedAt } : {}),
				});
			}
			onMutated?.(nextItem, action);
		} catch (error) {
			if (!mountedRef.current || botIdRef.current !== actionBotId) return;
			const elapsedMs = Math.max(0, Date.now() - startedAt);
			setFeedback({
				ok: false,
				text: error instanceof Error ? error.message : String(error),
				...(action === "test" ? { durationMs: elapsedMs, checkedAt: formatCheckTime(Date.now()) } : {}),
			});
		} finally {
			if (botIdRef.current === actionBotId) {
				busyRef.current = false;
				if (mountedRef.current) setBusyAction(null);
			}
		}
	};

	const trustSource = item.source?.trim() || item.marketplace?.trim() || "";
	// Fail-closed: a non-builtin item without any source must still be trusted explicitly,
	// keyed by its id so the decision persists across sessions.
	const trustKey = trustSource || item.id.trim();

	const handleRequestInstall = async (): Promise<void> => {
		if (isAnyBusy || busyRef.current || checkingTrustRef.current) return;
		const requestBotId = botId;
		if (item.sourceType !== "builtin") {
			checkingTrustRef.current = true;
			let alreadyTrusted = false;
			try {
				const trusted = await readTrustedCatalogs();
				alreadyTrusted = trusted.has(trustKey) || (item.marketplace ? trusted.has(item.marketplace.trim()) : false);
			} finally {
				checkingTrustRef.current = false;
			}
			if (!mountedRef.current || botIdRef.current !== requestBotId) return;
			if (!alreadyTrusted) {
				setConfirmTrustOpen(true);
				return;
			}
		}
		await runAction("install");
	};

	if (removed && !liveStoreItem) return null;

	const isRemovedInStore = removedInStore && !liveStoreItem;
	const isMcpEnabled = item.enabled !== false;
	const isConnecting = !isRemovedInStore && isMcp && isMcpEnabled && item.status === "connecting";
	const isConnected = !isRemovedInStore && isMcp && isMcpEnabled && item.status === "connected";
	const isBuiltinSkipped = !isRemovedInStore && isMcp && Boolean(item.builtinSkipped) && !isConnected;
	const isPlatformSkipped = !isRemovedInStore && isMcp && Boolean(item.platformSkipped) && !isConnected;
	const missingEnvVars =
		!isRemovedInStore && isMcp && !isConnected && item.missingEnvVars && item.missingEnvVars.length > 0
			? item.missingEnvVars
			: null;
	const isHttpOrSse = isMcp && (item.transport === "http" || item.transport === "sse");
	const needsAuth =
		!isRemovedInStore &&
		isMcpEnabled &&
		isHttpOrSse &&
		!isBuiltinSkipped &&
		!isPlatformSkipped &&
		!missingEnvVars &&
		(item.authState === "required" || item.authState === "expired" || (!isConnected && isMcpAuthRequired(item)));
	const canReauthorize = isMcpEnabled && isHttpOrSse && item.authState === "authorized";
	const isProposedMcp = !isRemovedInStore && isMcp && Boolean(item.proposedMcp) && !item.installed;
	const isPluginEnabled = !isRemovedInStore && !isMcp && Boolean(item.installed) && item.enabled !== false;
	const isNpmPlugin = !isMcp && item.sourceType === "npm";
	const isBuiltinPlugin = !isMcp && item.sourceType === "builtin";
	const canMarketplaceMutate = !isMcp && !isNpmPlugin && !isBuiltinPlugin;

	const statusDotClass = isRemovedInStore
		? "bg-(--omp-dim)"
		: isConnected || isPluginEnabled
			? "bg-(--omp-success)"
			: isConnecting
				? "animate-pulse bg-(--omp-accent)"
				: needsAuth || missingEnvVars
					? "bg-(--omp-warning)"
					: isBuiltinSkipped
						? "bg-(--omp-accent)"
						: isProposedMcp
							? "bg-(--omp-accent)"
							: "bg-(--omp-dim)";

	const statusLabel = isRemovedInStore
		? t("bots.connectors.removed")
		: isProposedMcp
			? t("bots.connectors.readyToBind")
			: isMcp
				? isConnecting
					? t("bots.connectors.connecting")
					: isBuiltinSkipped
						? t("bots.connectors.builtinCovered")
						: needsAuth
							? t("bots.connectors.authRequired")
							: isConnected
								? item.toolCount !== undefined && item.toolCount > 0
									? t("bots.connectors.connectedTools", { count: item.toolCount })
									: t("bots.connectors.connected")
								: t("bots.connectors.disconnected")
				: item.installed
					? isPluginEnabled
						? t("bots.connectors.enabled")
						: t("bots.connectors.disabled")
					: t("bots.connectors.available");

	const showTargetLine = isMcp && Boolean(item.target) && item.target !== item.description;
	const itemToolNames = (item as BotConnectorItemWithTools).toolNames;
	const persistentToolNames: string[] =
		!isMcp || isRemovedInStore
			? []
			: Array.isArray(itemToolNames) && itemToolNames.length > 0
				? itemToolNames
				: Array.isArray(discoveredToolNames) && discoveredToolNames.length > 0
					? discoveredToolNames
					: [];

	return (
		<div
			data-bot-connector-id={item.id}
			data-bot-connector-type={item.itemType}
			{...(isRemovedInStore ? { "data-bot-connector-removed": "" } : {})}
			className={cx(
				"flex flex-col gap-1.5 rounded-xl border border-(--omp-border-muted)/80 bg-transparent transition-colors hover:border-(--omp-border)",
				compact ? "px-2.5 py-2" : "px-3 py-2.5",
			)}
		>
			<div className="flex items-center gap-2.5">
				<ConnectorAvatar item={item} compact={compact} />
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="truncate text-omp-xs font-semibold text-(--omp-text)">{item.name}</span>
						<span className="rounded bg-(--omp-badge-bg) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-muted)">
							{isMcp
								? `MCP${item.transport ? ` · ${item.transport.toUpperCase()}` : ""}`
								: isNpmPlugin
									? t("bots.connectors.npmManaged")
									: item.marketplace || "OMP"}
						</span>
						{item.scope && (
							<span className="rounded bg-(--omp-badge-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-dim)">
								{item.scope}
							</span>
						)}
						<span className="inline-flex items-center gap-1 text-omp-xxs text-(--omp-muted)">
							<span className={cx("size-1.5 rounded-full", statusDotClass)} />
							{statusLabel}
						</span>
					</div>
					{item.description && (
						<div className="mt-0.5 truncate text-omp-xxs text-(--omp-muted)" title={item.description}>
							{item.description}
						</div>
					)}
					{showTargetLine && (
						<div
							className="mt-0.5 truncate font-mono text-omp-xxs text-(--omp-dim)"
							title={item.target}
							data-bot-connector-target=""
						>
							{item.target}
						</div>
					)}
				</div>

				{/* Inline one-click actions */}
				<div className="flex shrink-0 items-center gap-1">
					{isRemovedInStore ? null : isProposedMcp && item.proposedMcp ? (
						<Button
							type="button"
							size="sm"
							variant="primary"
							disabled={isAnyBusy}
							onClick={() =>
								void runAction("add_mcp", {
									scope: item.proposedMcp?.scope ?? item.scope ?? "user",
									mcpConfig: {
										type: item.proposedMcp?.transport,
										url: item.proposedMcp?.url,
										command: item.proposedMcp?.command,
										args: item.proposedMcp?.args,
										headers: item.proposedMcp?.headers,
										env: item.proposedMcp?.env,
										platforms: item.proposedMcp?.platforms,
										timeout: item.proposedMcp?.timeout,
										oauth: item.proposedMcp?.oauth,
									},
								})
							}
						>
							{busyAction === "add_mcp" ? <Spinner size="sm" /> : <Link2 size={12} className="mr-1" />}
							{t("bots.connectors.bindAndConnect")}
						</Button>
					) : isMcp ? (
						<>
							{isConnecting ? (
								<span className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-(--omp-badge-bg) px-2 text-omp-xxs text-(--omp-muted)">
									<Spinner size="sm" />
									{t("bots.connectors.connecting")}
								</span>
							) : needsAuth ? (
								<Button
									type="button"
									size="sm"
									variant="primary"
									disabled={isAnyBusy}
									onClick={() => void runAction("reauth")}
								>
									{busyAction === "reauth" ? <Spinner size="sm" /> : <KeyRound size={12} className="mr-1" />}
									{t("bots.connectors.authorize")}
								</Button>
							) : isConnected ? (
								<>
									<button
										type="button"
										disabled={isAnyBusy}
										title={t("bots.connectors.test")}
										aria-label={t("bots.connectors.test")}
										onClick={() => void runAction("test")}
										className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
									>
										{busyAction === "test" ? <Spinner size="sm" /> : <FlaskConical size={13} />}
									</button>
									<button
										type="button"
										disabled={isAnyBusy}
										title={t("bots.connectors.reconnect")}
										aria-label={t("bots.connectors.reconnect")}
										onClick={() => void runAction("reconnect")}
										className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
									>
										{busyAction === "reconnect" ? <Spinner size="sm" /> : <RotateCw size={13} />}
									</button>
									{canReauthorize && (
										<button
											type="button"
											disabled={isAnyBusy}
											title={t("bots.connectors.reauthorize")}
											aria-label={t("bots.connectors.reauthorize")}
											onClick={() => void runAction("reauth")}
											className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
										>
											{busyAction === "reauth" ? <Spinner size="sm" /> : <KeyRound size={13} />}
										</button>
									)}
									<Button
										type="button"
										size="sm"
										variant="secondary"
										disabled={isAnyBusy}
										onClick={() => void runAction("disconnect")}
									>
										{busyAction === "disconnect" ? (
											<Spinner size="sm" />
										) : (
											<Unplug size={12} className="mr-1" />
										)}
										{t("bots.connectors.disconnect")}
									</Button>
								</>
							) : (
								<>
									{isMcpEnabled && !isBuiltinSkipped && !isPlatformSkipped && (
										<button
											type="button"
											disabled={isAnyBusy}
											title={t("bots.connectors.reconnect")}
											aria-label={t("bots.connectors.reconnect")}
											onClick={() => void runAction("reconnect")}
											className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
										>
											{busyAction === "reconnect" ? <Spinner size="sm" /> : <RotateCw size={13} />}
										</button>
									)}
									{canReauthorize && (
										<button
											type="button"
											disabled={isAnyBusy}
											title={t("bots.connectors.reauthorize")}
											aria-label={t("bots.connectors.reauthorize")}
											onClick={() => void runAction("reauth")}
											className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
										>
											{busyAction === "reauth" ? <Spinner size="sm" /> : <KeyRound size={13} />}
										</button>
									)}
									<Button
										type="button"
										size="sm"
										variant="primary"
										disabled={isAnyBusy}
										onClick={() => void runAction("connect")}
									>
										{busyAction === "connect" ? <Spinner size="sm" /> : <Plug size={12} className="mr-1" />}
										{t("bots.connectors.connect")}
									</Button>
								</>
							)}
							<button
								type="button"
								disabled={isAnyBusy}
								title={t("bots.connectors.removeMcp")}
								aria-label={t("bots.connectors.removeMcp")}
								onClick={() => setConfirmRemoveMcpOpen(true)}
								className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-error) disabled:opacity-40"
							>
								{busyAction === "remove_mcp" ? <Spinner size="sm" /> : <Trash2 size={13} />}
							</button>
						</>
					) : item.installed ? (
						<>
							{canMarketplaceMutate && (
								<button
									type="button"
									disabled={isAnyBusy}
									title={t("bots.connectors.upgrade")}
									aria-label={t("bots.connectors.upgrade")}
									onClick={() => void runAction("upgrade")}
									className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
								>
									{busyAction === "upgrade" ? <Spinner size="sm" /> : <ArrowUpCircle size={13} />}
								</button>
							)}
							<Button
								type="button"
								size="sm"
								variant={isPluginEnabled ? "secondary" : "primary"}
								disabled={isAnyBusy}
								onClick={() => void runAction(isPluginEnabled ? "disable" : "enable")}
							>
								{busyAction === "enable" || busyAction === "disable" ? (
									<Spinner size="sm" />
								) : (
									<Power size={12} className="mr-1" />
								)}
								{isPluginEnabled ? t("bots.connectors.disable") : t("bots.connectors.enable")}
							</Button>
							{canMarketplaceMutate && (
								<button
									type="button"
									disabled={isAnyBusy}
									title={t("bots.connectors.uninstall")}
									aria-label={t("bots.connectors.uninstall")}
									onClick={() => setConfirmUninstallOpen(true)}
									className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-error) disabled:opacity-40"
								>
									{busyAction === "uninstall" ? <Spinner size="sm" /> : <Trash2 size={13} />}
								</button>
							)}
						</>
					) : (
						<Button
							type="button"
							size="sm"
							variant="primary"
							disabled={isAnyBusy}
							onClick={() => void handleRequestInstall()}
						>
							{busyAction === "install" ? <Spinner size="sm" /> : <Download size={12} className="mr-1" />}
							{t("bots.connectors.install")}
						</Button>
					)}
				</div>
			</div>

			{/* Expandable proposed MCP config preview */}
			{isProposedMcp && item.proposedMcp && (
				<div className="flex flex-col gap-1">
					<button
						type="button"
						aria-expanded={showProposedConfig}
						onClick={() => setShowProposedConfig(prev => !prev)}
						className="inline-flex w-fit items-center gap-1 text-omp-xxs font-medium text-(--omp-muted) hover:text-(--omp-text)"
					>
						{showProposedConfig ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
						{showProposedConfig ? t("bots.connectors.hideConfig") : t("bots.connectors.inspectConfig")}
					</button>
					{showProposedConfig && (
						<div
							data-bot-proposed-mcp-preview=""
							className="flex flex-col gap-1 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 font-mono text-omp-xxs text-(--omp-text-secondary)"
						>
							<div>
								<span className="text-(--omp-dim)">transport: </span>
								{item.proposedMcp.transport}
								{item.proposedMcp.scope ? ` (${item.proposedMcp.scope})` : ""}
							</div>
							{item.proposedMcp.url && (
								<div className="break-all">
									<span className="text-(--omp-dim)">url: </span>
									{item.proposedMcp.url}
								</div>
							)}
							{item.proposedMcp.command && (
								<div className="break-all">
									<span className="text-(--omp-dim)">command: </span>
									{[item.proposedMcp.command, ...(item.proposedMcp.args ?? [])].join(" ")}
								</div>
							)}
							{item.proposedMcp.headers && Object.keys(item.proposedMcp.headers).length > 0 && (
								<div className="break-all">
									<span className="text-(--omp-dim)">headers: </span>
									{Object.keys(item.proposedMcp.headers)
										.map(k => `${k}=••••`)
										.join(", ")}
								</div>
							)}
							{item.proposedMcp.env && Object.keys(item.proposedMcp.env).length > 0 && (
								<div className="break-all">
									<span className="text-(--omp-dim)">env: </span>
									{Object.keys(item.proposedMcp.env)
										.map(k => `${k}=••••`)
										.join(", ")}
								</div>
							)}
							{item.proposedMcp.platforms && item.proposedMcp.platforms.length > 0 && (
								<div>
									<span className="text-(--omp-dim)">platforms: </span>
									{item.proposedMcp.platforms.join(", ")}
								</div>
							)}
							{item.proposedMcp.timeout !== undefined && (
								<div>
									<span className="text-(--omp-dim)">timeout: </span>
									{item.proposedMcp.timeout}ms
								</div>
							)}
						</div>
					)}
				</div>
			)}

			{/* Expandable persistent MCP tool list (F-27) */}
			{persistentToolNames.length > 0 && (
				<div className="flex flex-col gap-1">
					<button
						type="button"
						aria-expanded={toolsExpanded}
						data-bot-connector-tools-toggle={item.id}
						onClick={() => setToolsExpanded(prev => !prev)}
						className="inline-flex w-fit items-center gap-1 text-omp-xxs font-medium text-(--omp-muted) hover:text-(--omp-text)"
					>
						{toolsExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
						<span>{t("bots.connectors.toolsToggle", { count: persistentToolNames.length })}</span>
					</button>
					{toolsExpanded && (
						<div
							data-bot-connector-tools-list={item.id}
							className="flex max-h-32 flex-wrap items-center gap-1 overflow-y-auto rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) p-2"
						>
							{persistentToolNames.map(toolName => (
								<code
									key={toolName}
									className="rounded bg-(--omp-code-bg)/70 px-1.5 py-px font-mono text-omp-xxs text-(--omp-text-secondary)"
								>
									{toolName}
								</code>
							))}
						</div>
					)}
				</div>
			)}

			{/* Built-in capability notice (e.g. native Exa / browser covers this MCP) */}
			{isBuiltinSkipped && item.builtinReason && !feedback && busyAction !== "test" && busyAction !== "reauth" && (
				<div
					data-bot-connector-builtin-reason=""
					className="flex items-start gap-1.5 rounded-lg bg-(--omp-badge-bg) px-2 py-1 text-omp-xxs text-(--omp-muted)"
				>
					<span className="min-w-0 flex-1 break-words">{item.builtinReason}</span>
				</div>
			)}

			{/* Platform mismatch notice (e.g. win32-only server on darwin) */}
			{isPlatformSkipped && item.platformReason && !feedback && busyAction !== "test" && busyAction !== "reauth" && (
				<div
					data-bot-connector-platform-reason=""
					className="flex items-start gap-1.5 rounded-lg bg-(--omp-badge-bg) px-2 py-1 text-omp-xxs text-(--omp-muted)"
				>
					<span className="min-w-0 flex-1 break-words">{item.platformReason}</span>
				</div>
			)}

			{/* Missing environment variables diagnostic */}
			{missingEnvVars && !feedback && busyAction !== "test" && busyAction !== "reauth" && (
				<div
					data-bot-connector-missing-env=""
					className="flex items-start gap-1.5 rounded-lg bg-(--omp-warning-dim) px-2 py-1 text-omp-xxs text-(--omp-warning)"
				>
					<AlertTriangle size={12} className="mt-0.5 shrink-0" />
					<span className="min-w-0 flex-1 break-words">
						{t("bots.connectors.missingEnvVars", { vars: missingEnvVars.join(", ") })}
					</span>
				</div>
			)}

			{/* Server-reported persistent lastError (shown alongside missingEnvVars when disconnected) */}
			{!isRemovedInStore &&
				isMcp &&
				!isConnected &&
				item.lastError &&
				!feedback &&
				busyAction !== "test" &&
				busyAction !== "reauth" && (
					<div
						data-bot-connector-last-error=""
						className="flex items-start gap-1.5 rounded-lg bg-(--omp-error-dim) px-2 py-1 text-omp-xxs text-(--omp-error)"
					>
						<AlertTriangle size={12} className="mt-0.5 shrink-0" />
						<span className="min-w-0 flex-1 break-words">{item.lastError}</span>
						<CopyButton text={item.lastError} />
					</div>
				)}

			{busyAction === "test" || busyAction === "reauth" ? (
				<div
					data-bot-connector-feedback={busyAction === "test" ? "testing" : "reauthorizing"}
					className="flex items-center gap-1.5 rounded-lg bg-(--omp-badge-bg) px-2 py-1 text-omp-xxs text-(--omp-muted)"
				>
					<Spinner size="sm" />
					<span className="min-w-0 flex-1 truncate">
						{busyAction === "test" ? t("mcp.wizard.testing") : t("bots.connectors.reauthorizing")}
					</span>
				</div>
			) : (
				feedback && (
					<div
						data-bot-connector-feedback={feedback.ok ? "ok" : "error"}
						className={cx(
							"flex flex-col gap-1 rounded-lg px-2 py-1 text-omp-xxs",
							feedback.ok
								? "bg-(--omp-success-dim) text-(--omp-success)"
								: "bg-(--omp-error-dim) text-(--omp-error)",
						)}
					>
						<div className="flex items-start gap-1.5">
							{feedback.ok ? (
								<CheckCircle2 size={12} className="mt-0.5 shrink-0" />
							) : (
								<AlertTriangle size={12} className="mt-0.5 shrink-0" />
							)}
							<span className="min-w-0 flex-1 break-words" title={feedback.title ?? feedback.text}>
								{feedback.text}
							</span>
							{(feedback.durationMs !== undefined || feedback.checkedAt) && (
								<span className="shrink-0 font-mono text-omp-xxs opacity-80">
									{[
										feedback.durationMs !== undefined ? `${feedback.durationMs}ms` : null,
										feedback.checkedAt ?? null,
									]
										.filter(Boolean)
										.join(" · ")}
								</span>
							)}
							{!feedback.ok && <CopyButton text={feedback.text} />}
							<button
								type="button"
								aria-label={t("common.close")}
								title={t("common.close")}
								onClick={() => setFeedback(null)}
								className="shrink-0 opacity-75 transition-opacity hover:opacity-100"
							>
								<X size={11} />
							</button>
						</div>
						{feedback.restartRequired && (
							<div
								data-bot-connector-restart-notice=""
								className="flex items-center gap-1.5 rounded bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs text-(--omp-warning)"
							>
								<AlertTriangle size={11} className="shrink-0" />
								<span className="font-medium">{t("bots.connectors.restartRequired")}</span>
								<span className="opacity-85">· {t("bots.connectors.restartRequiredHint")}</span>
							</div>
						)}
						{feedback.ok && feedback.toolNames && feedback.toolNames.length > 0 && (
							<div className="flex flex-wrap items-center gap-1">
								{feedback.toolNames.slice(0, CONNECTOR_TEST_TOOLS_LIMIT).map(toolName => (
									<code
										key={toolName}
										className="rounded bg-(--omp-code-bg)/70 px-1.5 py-px font-mono text-omp-xxs text-(--omp-text-secondary)"
									>
										{toolName}
									</code>
								))}
								{feedback.toolNames.length > CONNECTOR_TEST_TOOLS_LIMIT && (
									<span className="text-omp-xxs opacity-80">
										+{feedback.toolNames.length - CONNECTOR_TEST_TOOLS_LIMIT}
									</span>
								)}
							</div>
						)}
					</div>
				)
			)}

			<ConfirmDialog
				open={workspaceActive && confirmUninstallOpen}
				confirmDisabled={isAnyBusy}
				onCancel={() => setConfirmUninstallOpen(false)}
				onConfirm={() => {
					if (busyRef.current || useBotHostStore.getState().busyConnectorKey !== null) return;
					setConfirmUninstallOpen(false);
					void runAction("uninstall");
				}}
				title={t("bots.connectors.uninstall")}
				message={t("bots.connectors.uninstallConfirm", { name: item.name })}
				confirmLabel={t("bots.connectors.uninstall")}
				cancelLabel={t("common.cancel")}
			/>
			<ConfirmDialog
				open={workspaceActive && confirmRemoveMcpOpen}
				confirmDisabled={isAnyBusy}
				onCancel={() => setConfirmRemoveMcpOpen(false)}
				onConfirm={() => {
					if (busyRef.current || useBotHostStore.getState().busyConnectorKey !== null) return;
					setConfirmRemoveMcpOpen(false);
					void runAction("remove_mcp");
				}}
				title={t("bots.connectors.removeMcp")}
				message={t("bots.connectors.removeMcpConfirm", { name: item.name })}
				confirmLabel={t("bots.connectors.removeMcp")}
				cancelLabel={t("common.cancel")}
			/>
			<ConfirmDialog
				open={workspaceActive && confirmTrustOpen}
				confirmDisabled={isAnyBusy}
				onCancel={() => setConfirmTrustOpen(false)}
				onConfirm={() => {
					if (busyRef.current || useBotHostStore.getState().busyConnectorKey !== null) return;
					setConfirmTrustOpen(false);
					void rememberTrustedCatalogs([trustKey, item.marketplace ?? ""]).then(() => runAction("install"));
				}}
				title={t("plugins.trust.title", { name: item.name })}
				message={t("plugins.trust.message", { catalog: item.marketplace || trustKey })}
				warning={t("plugins.trust.warning")}
				confirmLabel={t("plugins.trust.confirm")}
				cancelLabel={t("common.cancel")}
			/>
		</div>
	);
});

export interface BotConnectorCardProps {
	title?: string;
	botId?: string;
	items: BotConnectorItem[];
	unavailableReason?: string;
	/** Suppress the inline OAuth bar when an enclosing chat panel renders a single shared bar. */
	hideOAuthBar?: boolean;
}

export function BotConnectorCard({
	title,
	botId,
	items,
	unavailableReason,
	hideOAuthBar = false,
}: BotConnectorCardProps) {
	const t = useT();
	const [refreshing, setRefreshing] = useState(false);
	const [refreshError, setRefreshError] = useState<string | null>(null);
	const refreshingRef = useRef(false);
	const mountedRef = useRef(true);
	const prevBotIdRef = useRef(botId);
	const hostMode = useBotHostStore(s => s.hostMode);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const pendingOAuth = useBotHostStore(s => s.pendingOAuth);
	const connectorScope = resolveConnectorScope(hostMode, hostBackend, hostCapabilities);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (prevBotIdRef.current === botId) return;
		prevBotIdRef.current = botId;
		setRefreshError(null);
	}, [botId]);

	if (items.length === 0 && !unavailableReason) return null;

	// One bar per card (suppressed when the host chat surface renders the canonical OAuth bar).
	const matchingPendingOAuth =
		!hideOAuthBar && pendingOAuth && (!pendingOAuth.botId || !botId || pendingOAuth.botId === botId)
			? pendingOAuth
			: null;

	const handleRefresh = async () => {
		if (refreshingRef.current) return;
		refreshingRef.current = true;
		setRefreshing(true);
		setRefreshError(null);
		try {
			// State re-read only — a chat-card refresh must not force a full catalog reseed.
			await useBotHostStore
				.getState()
				.searchConnectors("", { refresh: false, botId, bootIfNeeded: true, limit: 500 });
		} catch (error) {
			if (mountedRef.current) {
				setRefreshError(error instanceof Error ? error.message : String(error));
			}
		} finally {
			refreshingRef.current = false;
			if (mountedRef.current) setRefreshing(false);
		}
	};

	return (
		<div data-bot-connector-card="" className="omp-bot-card mt-2 p-3">
			<div className="mb-2.5 flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<Plug size={13} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate text-omp-xs font-semibold text-(--omp-text)">
						{title || t("bots.connectors.cardTitle")}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					<span
						data-connector-scope={connectorScope}
						className="rounded-full bg-(--omp-badge-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-dim)"
					>
						{connectorScope === "per-bot-container"
							? t("bots.connectors.scopePerBotContainer")
							: t("bots.connectors.scopeSharedOnHost")}
					</span>
					<button
						type="button"
						disabled={refreshing}
						aria-label={t("bots.connectors.refreshCard")}
						title={t("bots.connectors.refreshCard")}
						onClick={() => void handleRefresh()}
						className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
					>
						<RefreshCw size={11} className={cx(refreshing && "animate-spin")} />
					</button>
				</div>
			</div>
			{refreshError && (
				<div
					data-bot-connector-refresh-error=""
					className="mb-2 flex items-start gap-1.5 rounded-lg bg-(--omp-error-dim) px-2.5 py-1.5 text-omp-xxs text-(--omp-error)"
				>
					<AlertTriangle size={12} className="mt-0.5 shrink-0" />
					<span className="min-w-0 flex-1 break-words">{refreshError}</span>
					<CopyButton text={refreshError} />
					<button
						type="button"
						aria-label={t("common.close")}
						onClick={() => setRefreshError(null)}
						className="shrink-0 opacity-75 hover:opacity-100"
					>
						<X size={11} />
					</button>
				</div>
			)}
			{unavailableReason && (
				<div className="mb-2 flex items-start gap-1.5 rounded-lg bg-(--omp-warning-dim) px-2.5 py-1.5 text-omp-xxs text-(--omp-warning)">
					<AlertTriangle size={12} className="mt-0.5 shrink-0" />
					<span className="min-w-0 flex-1 break-words">{unavailableReason}</span>
				</div>
			)}
			{matchingPendingOAuth && (
				<div className="mb-2">
					<BotConnectorOAuthBar prompt={matchingPendingOAuth} compact />
				</div>
			)}
			{items.length > 0 && (
				<div className="flex flex-col gap-2">
					{items.map(item => (
						<BotConnectorRow
							key={`${botId ?? ""}:${item.itemType}:${item.id}`}
							item={item}
							botId={botId}
							hideInlineOAuth
						/>
					))}
				</div>
			)}
		</div>
	);
}
