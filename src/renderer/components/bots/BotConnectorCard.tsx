import {
	CheckCircle2,
	Download,
	FlaskConical,
	KeyRound,
	Link2,
	Plug,
	Power,
	Puzzle,
	Trash2,
	Unplug,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { BotConnectorActionInput, BotConnectorActionResult, BotConnectorItem } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Spinner } from "../common";

const CONNECTOR_TEST_TOOLS_LIMIT = 8;

interface ConnectorFeedbackState {
	ok: boolean;
	text: string;
	toolNames?: string[];
	durationMs?: number;
	checkedAt?: string;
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
		item.source,
		item.logoOwner,
		item.category,
		item.version,
		item.status,
		item.authState,
		item.installed,
		item.enabled,
		item.toolCount,
		item.transport,
		item.target,
		item.scope,
		item.proposedMcp,
	]);
}

export interface BotConnectorRowProps {
	item: BotConnectorItem;
	botId?: string;
	compact?: boolean;
	onMutated?: (updated: BotConnectorItem | null, action: BotConnectorActionInput["action"]) => void;
}

const logoCache = new Map<string, string | null>();

function ConnectorAvatar({ item, compact }: { item: BotConnectorItem; compact?: boolean }) {
	const [logoUrl, setLogoUrl] = useState<string | null>(() =>
		item.logoOwner ? (logoCache.get(item.logoOwner.toLowerCase()) ?? null) : null,
	);

	useEffect(() => {
		const owner = item.logoOwner?.trim();
		if (!owner) return;
		const key = owner.toLowerCase();
		if (logoCache.has(key)) {
			setLogoUrl(logoCache.get(key) ?? null);
			return;
		}
		let cancelled = false;
		void window.omp?.pluginCatalog
			?.logo(owner)
			.then(url => {
				logoCache.set(key, url ?? null);
				if (!cancelled) setLogoUrl(url ?? null);
			})
			.catch(() => {
				logoCache.set(key, null);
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
		result.push({
			itemType,
			id,
			name,
			description: typeof rec.description === "string" ? rec.description : undefined,
			marketplace: typeof rec.marketplace === "string" ? rec.marketplace : undefined,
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
			transport:
				rec.transport === "stdio" || rec.transport === "http" || rec.transport === "sse"
					? rec.transport
					: undefined,
			target: typeof rec.target === "string" ? rec.target : undefined,
			toolCount: typeof rec.toolCount === "number" ? rec.toolCount : undefined,
			scope: rec.scope === "user" || rec.scope === "project" ? rec.scope : undefined,
			proposedMcp:
				rec.proposedMcp && typeof rec.proposedMcp === "object"
					? (rec.proposedMcp as BotConnectorItem["proposedMcp"])
					: undefined,
		});
	}
	return result;
}

export function BotConnectorRow({ item: initialItem, botId, compact = false, onMutated }: BotConnectorRowProps) {
	const t = useT();
	const [item, setItem] = useState<BotConnectorItem>(initialItem);
	const [busyAction, setBusyAction] = useState<BotConnectorActionInput["action"] | null>(null);
	const [feedback, setFeedback] = useState<ConnectorFeedbackState | null>(null);
	const [removed, setRemoved] = useState(false);
	const [confirmUninstallOpen, setConfirmUninstallOpen] = useState(false);
	const lastSyncedKeyRef = useRef<string>(connectorSyncKey(initialItem));
	const busyRef = useRef(false);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const incomingKey = connectorSyncKey(initialItem);
	useEffect(() => {
		if (incomingKey === lastSyncedKeyRef.current) return;
		lastSyncedKeyRef.current = incomingKey;
		setItem(initialItem);
	}, [incomingKey, initialItem]);

	const runAction = async (
		action: BotConnectorActionInput["action"],
		extra?: Partial<BotConnectorActionInput>,
	): Promise<void> => {
		if (busyRef.current) return;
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
			const res: BotConnectorActionResult = botId
				? await runActionStore(actionPayload, botId)
				: await runActionStore(actionPayload);
			if (!mountedRef.current) return;
			const elapsedMs = res.durationMs ?? Math.max(0, Date.now() - startedAt);
			const checkedAt = action === "test" ? formatCheckTime(Date.now()) : undefined;
			if (!res.ok) {
				setFeedback({
					ok: false,
					text: res.error || res.message,
					...(action === "test" ? { durationMs: elapsedMs, checkedAt } : {}),
				});
				return;
			}
			if (action === "remove_mcp") {
				setRemoved(true);
				onMutated?.(null, action);
				return;
			}
			const nextItem: BotConnectorItem = res.item
				? { ...item, ...res.item, proposedMcp: undefined }
				: {
						...item,
						proposedMcp: action === "add_mcp" ? undefined : item.proposedMcp,
						installed:
							action === "install" || action === "add_mcp"
								? true
								: action === "uninstall"
									? false
									: item.installed,
						enabled:
							action === "enable" || action === "install" || action === "connect" || action === "add_mcp"
								? true
								: action === "disable" || action === "disconnect" || action === "uninstall"
									? false
									: item.enabled,
						status:
							item.itemType === "mcp"
								? action === "connect" || action === "reconnect" || action === "reauth" || action === "add_mcp"
									? "connected"
									: action === "disconnect" || action === "disable"
										? "disconnected"
										: item.status
								: item.status,
						authState: action === "reauth" ? "authorized" : item.authState,
						...(action === "test" && res.toolNames ? { toolCount: res.toolNames.length } : {}),
					};
			setItem(nextItem);
			setFeedback({
				ok: true,
				text: res.message,
				toolNames: res.toolNames,
				...(action === "test" ? { durationMs: elapsedMs, checkedAt } : {}),
			});
			onMutated?.(nextItem, action);
		} catch (error) {
			if (!mountedRef.current) return;
			const elapsedMs = Math.max(0, Date.now() - startedAt);
			setFeedback({
				ok: false,
				text: error instanceof Error ? error.message : String(error),
				...(action === "test" ? { durationMs: elapsedMs, checkedAt: formatCheckTime(Date.now()) } : {}),
			});
		} finally {
			busyRef.current = false;
			if (mountedRef.current) setBusyAction(null);
		}
	};

	if (removed) return null;

	const isMcp = item.itemType === "mcp";
	const needsAuth = isMcp && (item.authState === "required" || item.authState === "expired");
	const isConnected = isMcp && item.enabled !== false && item.status === "connected";
	const isProposedMcp = isMcp && Boolean(item.proposedMcp) && !item.installed;
	const isPluginEnabled = !isMcp && Boolean(item.installed) && item.enabled !== false;

	const statusDotClass =
		isConnected || isPluginEnabled
			? "bg-(--omp-success)"
			: needsAuth
				? "bg-(--omp-warning)"
				: isProposedMcp
					? "bg-(--omp-accent)"
					: "bg-(--omp-dim)";

	const statusLabel = isProposedMcp
		? t("bots.connectors.readyToBind")
		: isMcp
			? needsAuth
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

	return (
		<div
			data-bot-connector-id={item.id}
			data-bot-connector-type={item.itemType}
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
								: item.marketplace || "OMP"}
						</span>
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
				</div>

				{/* Inline one-click actions */}
				<div className="flex shrink-0 items-center gap-1">
					{isProposedMcp && item.proposedMcp ? (
						<Button
							type="button"
							size="sm"
							variant="primary"
							disabled={busyAction !== null}
							onClick={() =>
								void runAction("add_mcp", {
									mcpConfig: {
										type: item.proposedMcp?.transport,
										url: item.proposedMcp?.url,
										command: item.proposedMcp?.command,
										args: item.proposedMcp?.args,
										headers: item.proposedMcp?.headers,
										env: item.proposedMcp?.env,
									},
								})
							}
						>
							{busyAction === "add_mcp" ? <Spinner size="sm" /> : <Link2 size={12} className="mr-1" />}
							{t("bots.connectors.bindAndConnect")}
						</Button>
					) : isMcp ? (
						needsAuth ? (
							<Button
								type="button"
								size="sm"
								variant="primary"
								disabled={busyAction !== null}
								onClick={() => void runAction("reauth")}
							>
								{busyAction === "reauth" ? <Spinner size="sm" /> : <KeyRound size={12} className="mr-1" />}
								{t("bots.connectors.authorize")}
							</Button>
						) : isConnected ? (
							<>
								<button
									type="button"
									disabled={busyAction !== null}
									title={t("bots.connectors.test")}
									aria-label={t("bots.connectors.test")}
									onClick={() => void runAction("test")}
									className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
								>
									{busyAction === "test" ? <Spinner size="sm" /> : <FlaskConical size={13} />}
								</button>
								<Button
									type="button"
									size="sm"
									variant="secondary"
									disabled={busyAction !== null}
									onClick={() => void runAction("disconnect")}
								>
									{busyAction === "disconnect" ? <Spinner size="sm" /> : <Unplug size={12} className="mr-1" />}
									{t("bots.connectors.disconnect")}
								</Button>
							</>
						) : (
							<Button
								type="button"
								size="sm"
								variant="primary"
								disabled={busyAction !== null}
								onClick={() => void runAction("connect")}
							>
								{busyAction === "connect" ? <Spinner size="sm" /> : <Plug size={12} className="mr-1" />}
								{t("bots.connectors.connect")}
							</Button>
						)
					) : item.installed ? (
						<>
							<Button
								type="button"
								size="sm"
								variant={isPluginEnabled ? "secondary" : "primary"}
								disabled={busyAction !== null}
								onClick={() => void runAction(isPluginEnabled ? "disable" : "enable")}
							>
								{busyAction === "enable" || busyAction === "disable" ? (
									<Spinner size="sm" />
								) : (
									<Power size={12} className="mr-1" />
								)}
								{isPluginEnabled ? t("bots.connectors.disable") : t("bots.connectors.enable")}
							</Button>
							<button
								type="button"
								disabled={busyAction !== null}
								title={t("bots.connectors.uninstall")}
								aria-label={t("bots.connectors.uninstall")}
								onClick={() => setConfirmUninstallOpen(true)}
								className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-error) disabled:opacity-40"
							>
								{busyAction === "uninstall" ? <Spinner size="sm" /> : <Trash2 size={13} />}
							</button>
						</>
					) : (
						<Button
							type="button"
							size="sm"
							variant="primary"
							disabled={busyAction !== null}
							onClick={() => void runAction("install")}
						>
							{busyAction === "install" ? <Spinner size="sm" /> : <Download size={12} className="mr-1" />}
							{t("bots.connectors.install")}
						</Button>
					)}
				</div>
			</div>

			{busyAction === "test" ? (
				<div
					data-bot-connector-feedback="testing"
					className="flex items-center gap-1.5 rounded-lg bg-(--omp-badge-bg) px-2 py-1 text-omp-xxs text-(--omp-muted)"
				>
					<Spinner size="sm" />
					<span className="min-w-0 flex-1 truncate">{t("mcp.wizard.testing")}</span>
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
						<div className="flex items-center gap-1.5">
							{feedback.ok && <CheckCircle2 size={12} className="shrink-0" />}
							<span className="min-w-0 flex-1 truncate" title={feedback.text}>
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
						</div>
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
				open={confirmUninstallOpen}
				onCancel={() => setConfirmUninstallOpen(false)}
				onConfirm={() => {
					setConfirmUninstallOpen(false);
					void runAction("uninstall");
				}}
				title={t("bots.connectors.uninstall")}
				message={t("bots.connectors.uninstallConfirm", { name: item.name })}
				confirmLabel={t("bots.connectors.uninstall")}
				cancelLabel={t("common.cancel")}
			/>
		</div>
	);
}

export interface BotConnectorCardProps {
	title?: string;
	botId?: string;
	items: BotConnectorItem[];
}

export function BotConnectorCard({ title, botId, items }: BotConnectorCardProps) {
	const t = useT();
	if (items.length === 0) return null;

	return (
		<div data-bot-connector-card="" className="omp-bot-card mt-2 p-3">
			<div className="mb-2.5 flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<Plug size={13} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate text-omp-xs font-semibold text-(--omp-text)">
						{title || t("bots.connectors.cardTitle")}
					</span>
				</div>
				<span className="shrink-0 text-omp-xxs text-(--omp-dim)">{t("bots.connectors.sharedBadge")}</span>
			</div>
			<div className="flex flex-col gap-2">
				{items.map(item => (
					<BotConnectorRow key={`${item.itemType}:${item.id}`} item={item} botId={botId} />
				))}
			</div>
		</div>
	);
}
