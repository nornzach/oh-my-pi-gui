import { AlertTriangle, LoaderCircle, Wifi, WifiOff, X } from "lucide-react";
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
	return <>{t(BOT_STATE_KEYS[state])}</>;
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
			className={`flex items-start gap-2 rounded-xl border border-(--omp-error) bg-(--omp-error-dim) px-3 py-2.5 text-omp-sm text-(--omp-error) ${className}`}
			data-bot-action-error=""
			role="alert"
		>
			<AlertTriangle className="mt-0.5 shrink-0" size={14} />
			<div className="min-w-0 flex-1">
				<div className="font-medium">{t("bots.actionFailed")}</div>
				<div className="mt-0.5 leading-relaxed break-words whitespace-pre-wrap [tab-size:4]">{message}</div>
			</div>
			{onDismiss && (
				<button
					aria-label={t("common.close")}
					className="shrink-0 rounded p-0.5 hover:bg-(--omp-error-dim)"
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
	const connected = useBotHostStore(state => state.connected);
	const connecting = useBotHostStore(state => state.connecting);
	const error = useBotHostStore(state => state.error);
	const label = error
		? t("bots.connection.error")
		: connecting
			? t("bots.connection.connecting")
			: connected
				? t("bots.connection.connected")
				: t("bots.connection.offline");
	const tone = error
		? "border border-(--omp-error)/30 bg-(--omp-error-dim) px-2.5 py-0.5 text-(--omp-error)"
		: connecting
			? "border border-(--omp-warning)/30 bg-(--omp-warning-dim) px-2.5 py-0.5 text-(--omp-warning)"
			: connected
				? "px-1.5 py-0.5 text-(--omp-muted)"
				: "border border-(--omp-border-muted) px-2.5 py-0.5 text-(--omp-muted)";
	const dot = error
		? "bg-(--omp-error)"
		: connecting
			? "bg-(--omp-warning)"
			: connected
				? "bg-(--omp-success)"
				: "bg-(--omp-border-strong)";
	return (
		<span
			aria-label={label}
			className={`ml-auto flex shrink-0 items-center gap-1.5 rounded-full text-omp-xxs ${tone}`}
			title={error ?? label}
		>
			<span className={`size-1.5 rounded-full ${dot}`} />
			<span className="hidden md:inline">{label}</span>
		</span>
	);
}

export function BotConnectionBanner() {
	const t = useT();
	const connected = useBotHostStore(state => state.connected);
	const connecting = useBotHostStore(state => state.connecting);
	const error = useBotHostStore(state => state.error);
	if (connected && !connecting && !error) return null;
	const failed = !!error;
	const Icon = failed ? AlertTriangle : connecting ? LoaderCircle : WifiOff;
	const message = error ?? t(connecting ? "bots.connection.connecting" : "bots.connection.offline");
	return (
		<div
			aria-live="polite"
			className={`flex shrink-0 items-center gap-2 border-b px-4 py-2 text-omp-xs sm:px-6 ${
				failed
					? "border-(--omp-error) bg-(--omp-error-dim) text-(--omp-error)"
					: "border-(--omp-border-muted) bg-(--omp-warning-dim) text-(--omp-warning)"
			}`}
			data-bot-connection-banner=""
			data-toast-clearance=""
			role={failed ? "alert" : "status"}
		>
			<Icon className={connecting && !failed ? "animate-spin shrink-0" : "shrink-0"} size={13} />
			<span className="min-w-0 flex-1 break-words">{message}</span>
			{!failed && !connecting && <Wifi className="shrink-0 opacity-60" size={13} />}
		</div>
	);
}
