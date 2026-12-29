import { AlertTriangle, LoaderCircle, Wifi, WifiOff, X } from "lucide-react";
import { findMatchingSavedRemoteHost } from "../../../shared/bot-host-url";
import type { BotComputer, BotProfile } from "../../../shared/bot-protocol";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";

const BOT_STATE_KEYS = {
	provisioning: "bots.status.provisioning",
	ready: "bots.status.ready",
	missing: "bots.computerState.missing",
	stopped: "bots.computerState.stopped",
	running: "bots.computerState.running",
	error: "bots.computerState.error",
} satisfies Record<BotProfile["status"] | BotComputer["state"], string>;

export function BotStateLabel({ state }: { state: BotProfile["status"] | BotComputer["state"] }) {
	const t = useT();
	const key = BOT_STATE_KEYS[state];
	return <>{key ? t(key) : state}</>;
}

export function botErrorMessage(cause: unknown): string {
	return describeError(cause);
}

export function BotActionError({
	message,
	onDismiss,
	className = "",
}: {
	message: string | null;
	onDismiss?: () => void;
	className?: string;
}) {
	const t = useT();
	if (!message) return null;
	return (
		<div
			className={`flex items-start gap-2 rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) px-3 py-2.5 text-omp-xs text-(--omp-text) ${className}`}
			data-bot-action-error=""
			role="alert"
		>
			<AlertTriangle className="mt-0.5 shrink-0 text-(--omp-error)" size={14} />
			<div className="min-w-0 flex-1">
				<div className="font-medium text-(--omp-error)">{t("bots.actionFailed")}</div>
				<div className="mt-0.5 leading-relaxed break-words whitespace-pre-wrap text-(--omp-text-secondary) [tab-size:4]">
					{message}
				</div>
			</div>
			{onDismiss && (
				<button
					aria-label={t("common.close")}
					className="shrink-0 rounded p-0.5 text-(--omp-muted) hover:bg-(--omp-error-dim) hover:text-(--omp-text)"
					onClick={onDismiss}
					type="button"
				>
					<X size={13} />
				</button>
			)}
		</div>
	);
}

export function BotConnectionBadge() {
	const t = useT();
	const hostMode = useBotHostStore(state => state.hostMode);
	const connection = useBotHostStore(state => state.connection);
	const savedRemoteHosts = useBotHostStore(state => state.savedRemoteHosts);
	const localHostProfile = useBotHostStore(state => state.localHostProfile);
	const connected = useBotHostStore(state => state.connected);
	const connecting = useBotHostStore(state => state.connecting);
	const connectionState = useBotHostStore(state => state.connectionState);
	const error = useBotHostStore(state => state.error);
	const isConnecting = connecting || connectionState === "connecting";
	const reconnecting = connectionState === "reconnecting";
	const activeRemoteLabel = (() => {
		if (hostMode !== "remote" || !connection?.baseUrl) return null;
		const matched = findMatchingSavedRemoteHost(savedRemoteHosts, connection.baseUrl);
		if (matched?.name) return matched.name;
		const clean = connection.baseUrl.replace(/\/+$/, "");
		try {
			return new URL(clean).hostname;
		} catch {
			return clean;
		}
	})();
	const activeLocalLabel = hostMode === "local" ? localHostProfile.name.trim() || null : null;
	const statusLabel =
		error && !reconnecting
			? t("bots.connection.error")
			: isConnecting || reconnecting
				? t("bots.connection.connecting")
				: connected
					? t("bots.connection.connected")
					: t("bots.connection.offline");
	const displayLabel =
		connected && !isConnecting && !reconnecting && !error && (activeRemoteLabel || activeLocalLabel)
			? (activeRemoteLabel ?? activeLocalLabel ?? statusLabel)
			: statusLabel;
	const quietLocalHealthy =
		hostMode === "local" && !activeLocalLabel && connected && !isConnecting && !reconnecting && !error;
	const tone =
		error && !reconnecting
			? "border border-(--omp-error)/30 bg-(--omp-error-dim) px-2.5 py-0.5 text-(--omp-error)"
			: isConnecting || reconnecting
				? "border border-(--omp-warning)/30 bg-(--omp-warning-dim) px-2.5 py-0.5 text-(--omp-warning)"
				: connected
					? "px-1.5 py-0.5 text-(--omp-muted)"
					: "border border-(--omp-border-muted) px-2.5 py-0.5 text-(--omp-muted)";
	const dot =
		error && !reconnecting
			? "bg-(--omp-error)"
			: isConnecting || reconnecting
				? "bg-(--omp-warning)"
				: connected
					? "bg-(--omp-success)"
					: "bg-(--omp-border-strong)";
	return (
		<span
			aria-label={statusLabel}
			className={`flex shrink-0 items-center gap-1.5 rounded-full text-omp-xxs ${tone}`}
			title={
				error ??
				((activeRemoteLabel || activeLocalLabel) && connected
					? `${statusLabel} · ${activeRemoteLabel ?? activeLocalLabel}`
					: statusLabel)
			}
		>
			<span className={`size-1.5 rounded-full ${dot}`} />
			{!quietLocalHealthy && <span className="hidden max-w-32 truncate md:inline">{displayLabel}</span>}
		</span>
	);
}

export function BotConnectionBanner({ onOpenSettings }: { onOpenSettings?: () => void }) {
	const t = useT();
	const hostMode = useBotHostStore(state => state.hostMode);
	const connection = useBotHostStore(state => state.connection);
	const localHostProfile = useBotHostStore(state => state.localHostProfile);
	const connected = useBotHostStore(state => state.connected);
	const connecting = useBotHostStore(state => state.connecting);
	const connectionState = useBotHostStore(state => state.connectionState);
	const error = useBotHostStore(state => state.error);
	const reconnectNow = useBotHostStore(state => state.reconnectNow);
	const switchHostMode = useBotHostStore(state => state.switchHostMode);
	const clearError = useBotHostStore(state => state.clearError);
	const isConnecting = connecting || connectionState === "connecting";
	const reconnecting = connectionState === "reconnecting";
	if (connected && !isConnecting && !reconnecting && !error) return null;
	const canRetryConnection = hostMode === "local" || connection !== null;
	const localLabel = localHostProfile.name.trim() || t("bots.mode.local");
	const failed = !!error && !reconnecting;
	const Icon = failed ? AlertTriangle : isConnecting || reconnecting ? LoaderCircle : WifiOff;
	const message = error
		? describeError(error)
		: t(isConnecting || reconnecting ? "bots.connection.connecting" : "bots.connection.offline");
	return (
		<div
			aria-live="polite"
			className={`flex shrink-0 items-center gap-2 border-b px-4 py-2 text-omp-xs sm:px-6 ${
				failed
					? "border-(--omp-error)/30 bg-(--omp-error-dim) text-(--omp-text)"
					: "border-(--omp-border-muted) bg-(--omp-warning-dim) text-(--omp-text)"
			}`}
			data-bot-connection-banner=""
			data-toast-clearance=""
			role={failed ? "alert" : "status"}
		>
			<Icon
				className={
					(isConnecting || reconnecting) && !failed
						? "animate-spin shrink-0 text-(--omp-warning)"
						: failed
							? "shrink-0 text-(--omp-error)"
							: "shrink-0 text-(--omp-warning)"
				}
				size={13}
			/>
			<span className="line-clamp-3 min-w-0 flex-1 break-words" title={message}>
				{message}
			</span>
			{!isConnecting && canRetryConnection && (
				<button
					type="button"
					onClick={() => void reconnectNow().catch(() => undefined)}
					className="shrink-0 rounded-md border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-text) hover:bg-(--omp-selected-bg)"
				>
					{t("bots.retry")}
				</button>
			)}
			{hostMode !== "local" && (
				<button
					type="button"
					onClick={() => void switchHostMode("local").catch(() => undefined)}
					className="shrink-0 rounded-md border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-text) hover:bg-(--omp-selected-bg)"
				>
					{localLabel}
				</button>
			)}
			{onOpenSettings && (
				<button
					type="button"
					onClick={onOpenSettings}
					className="shrink-0 rounded-md px-2 py-0.5 text-omp-xxs font-medium text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
				>
					{t("bots.settings")}
				</button>
			)}
			{failed && connected && (
				<button
					type="button"
					aria-label={t("common.close")}
					onClick={clearError}
					className="shrink-0 rounded p-0.5 text-(--omp-muted) hover:bg-(--omp-error-dim) hover:text-(--omp-text)"
				>
					<X size={13} />
				</button>
			)}
			{!failed && !isConnecting && !reconnecting && <Wifi className="shrink-0 opacity-60" size={13} />}
		</div>
	);
}
