import { copilotBillingRows } from "../../lib/copilot-billing";
import { useTabRpc } from "../../lib/tab-rpc";
/**
 * Usage window: provider quota reports (limit bars with reset countdowns)
 * plus local session token/cost tallies.
 *
 * The two halves refresh on different clocks on purpose. Quotas are live calls
 * to each provider's usage endpoint, so they are read when the window opens,
 * when its tab changes, and on the explicit refresh. The session tallies are
 * local journal arithmetic, so they follow every settled turn the same way the
 * titlebar chips do.
 */

import {
	ArrowDownToLine,
	ArrowUpFromLine,
	BarChart3,
	BellRing,
	Bot,
	Coins,
	Database,
	History,
	RefreshCw,
	Sigma,
	Sparkles,
	Workflow,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { filterBotUsageRuns, statsRangeSinceMs, summarizeBotUsage } from "../../../shared/bot-stats-merge";
import { quotaPercentText } from "../../../shared/quotas";
import type {
	RpcResetCreditAccount,
	RpcResetCreditRedeemResult,
	SessionStats,
	UsageCredits,
	UsageLimit,
	UsageReport,
	UsageSessionStats,
} from "../../../shared/rpc-types";
import { useBotUsageRuns } from "../../hooks/use-bot-usage-runs";
import { describeError } from "../../lib/errors";
import { cx, formatClock, formatCost, formatDuration, formatTokens } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useNowTick } from "../../lib/now-tick";
import {
	limitRemainingFraction,
	limitUsedFraction,
	nextQuotaReset,
	QUOTA_RESET_GRACE_MS,
	remainingQuotaColor,
} from "../../lib/quota-rows";
import { useCostAlertsStore } from "../../stores/cost-alerts";
import { useMessagesStore } from "../../stores/messages";
import { useModelStore } from "../../stores/model";
import { publishQuotaReports } from "../../stores/quotas";
import { type SessionStore, useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Badge, Button, ConfirmDialog, Modal, ProgressBar, Spinner } from "../common";
import { SwitchTrack } from "../common/SwitchTrack";

/**
 * Whether the row needs a value beside its title: known counts, or the
 * unknown state when there is no percentage to display.
 */
export function limitHasDetail(limit: UsageLimit): boolean {
	if (
		typeof limit.remaining === "number" &&
		Number.isFinite(limit.remaining) &&
		limit.remaining < 0 &&
		isDollarUnit(limit.unit)
	) {
		return true;
	}
	return limitRemainingFraction(limit) === undefined || hasRemainingCount(limit) || hasUncappedUsedCount(limit);
}

function hasRemainingCount(limit: UsageLimit): boolean {
	return (
		limit.unit !== "percent" &&
		Number.isFinite(limit.used) &&
		Number.isFinite(limit.limit) &&
		(Boolean(limit.unit && limit.unit !== "unknown") ||
			(limit.usedFraction === undefined && limit.remainingFraction === undefined))
	);
}

function hasUncappedUsedCount(limit: UsageLimit): boolean {
	return (
		limit.unit !== "percent" &&
		Boolean(limit.unit && limit.unit !== "unknown") &&
		Number.isFinite(limit.used) &&
		!Number.isFinite(limit.limit)
	);
}

const STATUS_KEYS: Record<string, string> = {
	exhausted: "usage.status.exhausted",
	warning: "usage.status.warning",
};

function resetCountdown(
	resetsAt: number | undefined,
	t: (k: string, p?: Record<string, string | number>) => string,
	now: number,
): string | null {
	if (!resetsAt || !Number.isFinite(resetsAt)) return null;
	const ms = resetsAt - now;
	if (ms <= 0) return t("usage.resetting");
	return t("usage.resetsIn", { time: formatDuration(ms) });
}

function isDollarUnit(unit: string | undefined): boolean {
	if (!unit) return false;
	const lower = unit.toLowerCase();
	return lower === "$" || lower === "usd" || lower === "dollars" || lower === "dollar";
}

function resetCreditRowKey(account: RpcResetCreditAccount, index?: number): string {
	const base = `${account.provider}:${account.target.credentialId}`;
	if (account.target.creditId) return `${base}:${account.target.creditId}`;
	if (account.creditLine)
		return index !== undefined ? `${base}:${account.creditLine}:${index}` : `${base}:${account.creditLine}`;
	return index !== undefined ? `${base}:${index}` : base;
}

export function limitValueText(
	limit: UsageLimit,
	t: (k: string, p?: Record<string, string | number>) => string,
): string {
	// Overdrawn dollar balances (e.g. negative remaining balance reported by provider).
	if (
		typeof limit.remaining === "number" &&
		Number.isFinite(limit.remaining) &&
		limit.remaining < 0 &&
		isDollarUnit(limit.unit)
	) {
		return t("usage.valueDebt", { amount: `$${Math.abs(limit.remaining).toFixed(2)}` });
	}
	const formatCount = (value: number) => {
		const maxFractionDigits = limit.unit?.toLowerCase() === "kwh" ? 4 : 2;
		return new Intl.NumberFormat(undefined, { maximumFractionDigits: maxFractionDigits }).format(value);
	};
	const unit = limit.unit && limit.unit !== "unknown" ? ` ${limit.unit}` : "";
	const usedFraction = limitUsedFraction(limit);
	if (hasRemainingCount(limit) && limit.used !== undefined && limit.limit !== undefined) {
		if (usedFraction !== undefined && usedFraction > 1) {
			return t("usage.valueOverUsed", {
				percent: `${formatCount(limit.used)} / ${formatCount(limit.limit)}${unit}`,
			});
		}
		const left = limit.status === "exhausted" ? 0 : Math.max(0, limit.limit - limit.used);
		return t("usage.valueRemaining", { value: `${formatCount(left)} / ${formatCount(limit.limit)}${unit}` });
	}
	if (hasUncappedUsedCount(limit) && limit.used !== undefined) {
		return t("usage.valueUsed", { value: `${formatCount(limit.used)}${unit}` });
	}
	if (usedFraction !== undefined && usedFraction > 1) {
		return t("usage.valueOverUsed", { percent: `${Math.round(usedFraction * 100)}%` });
	}
	const remaining = limitRemainingFraction(limit);
	return remaining === undefined
		? t("usage.valueUnknown")
		: t("usage.valueRemaining", { value: quotaPercentText(remaining) });
}

function LimitRow({
	limit,
	t,
	now,
}: {
	limit: UsageLimit;
	t: (k: string, p?: Record<string, string | number>) => string;
	now: number;
}) {
	const remaining = limitRemainingFraction(limit);
	const usedFraction = limitUsedFraction(limit);
	const overLimit = usedFraction !== undefined && usedFraction > 1;
	const overdrawnDebt =
		typeof limit.remaining === "number" &&
		Number.isFinite(limit.remaining) &&
		limit.remaining < 0 &&
		isDollarUnit(limit.unit);
	const countdown = resetCountdown(limit.resetsAt, t, now);
	return (
		<div className="flex flex-col gap-1 py-1.5">
			<div className="flex items-center justify-between gap-2">
				<span className="text-omp-md font-medium text-[var(--omp-text)]">{limit.label}</span>
				<div className="flex items-center gap-2">
					{limit.status && limit.status !== "ok" && (
						<Badge variant={limit.status === "exhausted" ? "error" : "warning"}>
							{STATUS_KEYS[limit.status] ? t(STATUS_KEYS[limit.status]) : limit.status}
						</Badge>
					)}
					{limitHasDetail(limit) && (
						<span
							className={cx(
								"font-mono text-omp-sm tabular-nums",
								overLimit || overdrawnDebt ? "font-medium text-[var(--omp-error)]" : "text-[var(--omp-muted)]",
							)}
						>
							{limitValueText(limit, t)}
						</span>
					)}
				</div>
			</div>
			{remaining !== undefined && (
				<ProgressBar
					value={overLimit ? 1 : remaining}
					height={5}
					valueText={
						overLimit
							? t("usage.valueOverUsed", { percent: `${Math.round(usedFraction * 100)}%` })
							: t("usage.valueRemaining", { value: quotaPercentText(remaining) })
					}
					color={overLimit ? "var(--omp-error)" : remainingQuotaColor(remaining)}
				/>
			)}
			{(() => {
				const validShares = (limit.modelUsages ?? [])
					.filter(
						share =>
							typeof share.usedPercentage === "number" &&
							Number.isFinite(share.usedPercentage) &&
							share.usedPercentage >= 0,
					)
					.sort((a, b) => b.usedPercentage - a.usedPercentage);
				const totalPct = validShares.reduce((sum, share) => sum + share.usedPercentage, 0);
				if (validShares.length === 0 || totalPct <= 0) return null;
				return (
					<div className="mt-1 flex flex-col gap-1 rounded-md border border-[var(--omp-border-muted)] bg-[var(--omp-bg-elevated)]/60 px-2.5 py-1.5">
						<span className="text-omp-xxs font-medium text-[var(--omp-dim)]">{t("usage.modelSharesTitle")}</span>
						{validShares.map((share, idx) => (
							<div
								key={`${share.modelId}-${idx}`}
								className="flex items-center justify-between gap-2 text-omp-xs"
							>
								<span className="min-w-0 truncate font-mono text-[var(--omp-muted)]">{share.modelId}</span>
								<span className="shrink-0 font-mono tabular-nums text-[var(--omp-text)]">
									{Number(share.usedPercentage.toFixed(1))}%
								</span>
							</div>
						))}
					</div>
				);
			})()}
			{countdown && <span className="text-omp-xs text-[var(--omp-dim)]">{countdown}</span>}
			{limit.notes && limit.notes.length > 0 && (
				<div className="flex flex-col gap-0.5">
					{limit.notes.map(note => (
						<span key={note} className="text-omp-xs text-[var(--omp-dim)]">
							{note}
						</span>
					))}
				</div>
			)}
		</div>
	);
}

interface CreditsPresentation {
	balanceText: string;
	showBalanceBesideLabel: boolean;
	status: { variant: "warning" | "error"; label: string } | null;
}

function creditsPresentation(
	credits: UsageCredits | undefined,
	t: (k: string, p?: Record<string, string | number>) => string,
): CreditsPresentation | null {
	if (!credits) return null;
	const parsedBalance = credits.balance?.trim() ? Number(credits.balance) : Number.NaN;
	const hasPositiveBalance = Number.isFinite(parsedBalance) && parsedBalance > 0;
	const noteworthyStatus =
		credits.spendCapReached === true ||
		credits.overageLimitReached === true ||
		credits.funding === "blocked" ||
		credits.funding === "credits";
	if (credits.hasCredits === false && !credits.unlimited && !hasPositiveBalance && !noteworthyStatus) {
		return null;
	}
	const balanceText = credits.unlimited
		? t("usage.credits.unlimited")
		: credits.balance !== null
			? t("usage.credits.balance", { balance: credits.balance })
			: t("usage.credits.label");
	const showBalanceBesideLabel = credits.unlimited === true || credits.balance !== null;
	let status: CreditsPresentation["status"] = null;
	if (credits.spendCapReached) {
		status = { variant: "error", label: t("usage.credits.spendCap") };
	} else if (credits.overageLimitReached) {
		status = { variant: "error", label: t("usage.credits.overageCap") };
	} else if (credits.funding === "blocked") {
		status = { variant: "error", label: t("usage.credits.blocked") };
	} else if (credits.funding === "credits") {
		status = { variant: "warning", label: t("usage.credits.paying") };
	}
	return { balanceText, showBalanceBesideLabel, status };
}

export function ProviderReportCard({
	report,
	providerName,
	t,
	now,
	onOpenResets,
}: {
	report: UsageReport;
	providerName: string;
	t: (k: string, p?: Record<string, string | number>) => string;
	now: number;
	onOpenResets?: () => void;
}) {
	const plan = report.metadata?.subscriptionPlan;
	const subscriptionPlan = typeof plan === "string" ? plan.trim() : "";
	const creditsInfo = creditsPresentation(report.credits, t);
	return (
		<div className="rounded-lg border border-[var(--omp-border-muted)] p-3">
			<div className="mb-2 flex items-center justify-between">
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<span className="text-omp-lg font-semibold text-[var(--omp-text)]">{providerName}</span>
					{subscriptionPlan && <Badge variant="muted">{subscriptionPlan}</Badge>}
					{report.account && <span className="text-omp-sm text-[var(--omp-muted)]">{report.account}</span>}
				</div>
				{report.resetCreditsAvailable !== undefined && report.resetCreditsAvailable > 0 && (
					<button
						type="button"
						onClick={onOpenResets}
						disabled={!onOpenResets}
						title={t("usage.redeemReset")}
						className="omp-pressable rounded-full disabled:cursor-default"
					>
						<Badge variant="info">
							{t("usage.resetsAvailable", {
								count: report.resetCreditsAvailable,
								plural: report.resetCreditsAvailable === 1 ? "" : "s",
							})}
						</Badge>
					</button>
				)}
			</div>
			{report.notes && report.notes.length > 0 && (
				<div className="mb-2 flex flex-col gap-0.5">
					{report.notes.map(note => (
						<span key={note} className="text-omp-xs text-[var(--omp-dim)]">
							{note}
						</span>
					))}
				</div>
			)}
			{creditsInfo && (
				<div
					data-credits-row=""
					className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--omp-border-muted)] px-2.5 py-1.5"
				>
					<span className="flex items-center gap-1.5 text-omp-sm font-medium text-[var(--omp-text)]">
						<Coins size={12} className="shrink-0 text-[var(--omp-dim)]" />
						<span>{t("usage.credits.label")}</span>
					</span>
					<div className="flex flex-wrap items-center gap-2">
						{creditsInfo.status && (
							<Badge variant={creditsInfo.status.variant} dot>
								{creditsInfo.status.label}
							</Badge>
						)}
						{creditsInfo.showBalanceBesideLabel && (
							<span className="font-mono text-omp-sm tabular-nums text-[var(--omp-muted)]">
								{creditsInfo.balanceText}
							</span>
						)}
					</div>
				</div>
			)}
			<div className="divide-y divide-[var(--omp-border-muted)]">
				{(Array.isArray(report.limits) ? report.limits : []).map(limit => (
					<LimitRow key={limit.id} limit={limit} t={t} now={now} />
				))}
			</div>
		</div>
	);
}

/** One redeemable-reset account row in the usage window's reset picker. */
function ResetCreditRow({
	account,
	t,
	now,
	busy,
	onRedeem,
}: {
	account: RpcResetCreditAccount;
	t: (k: string, p?: Record<string, string | number>) => string;
	now: number;
	busy: boolean;
	onRedeem: () => void;
}) {
	const expiresMs = account.expiresAt ? Date.parse(account.expiresAt) - now : Number.NaN;
	const expires = Number.isFinite(expiresMs) && expiresMs > 0 ? formatDuration(expiresMs) : null;
	const redeemable = account.redeemableCount > 0;
	return (
		<div className="flex items-center justify-between gap-2 py-1.5">
			<div className="flex min-w-0 flex-col">
				<span className="truncate text-omp-md font-medium text-[var(--omp-text)]">
					{account.providerLabel} · {account.label}
					{account.active && <Badge variant="muted">{t("usage.resetActive")}</Badge>}
				</span>
				<span className="text-omp-xs text-[var(--omp-dim)]">
					{account.unavailableReason ??
						account.error ??
						t("usage.resetCounts", { redeemable: account.redeemableCount, available: account.availableCount })}
					{expires ? ` · ${t("usage.resetExpires", { time: expires })}` : ""}
				</span>
				{account.creditLine ? (
					<span className="truncate font-mono text-omp-xxs text-[var(--omp-muted)]">{account.creditLine}</span>
				) : account.creditLines?.length ? (
					<div className="mt-0.5 flex flex-col gap-0.5">
						{account.creditLines.map((line, idx) => (
							<span key={`${idx}:${line}`} className="truncate font-mono text-omp-xxs text-[var(--omp-muted)]">
								{line}
							</span>
						))}
					</div>
				) : null}
			</div>
			<Button size="sm" variant="secondary" disabled={!redeemable || busy} loading={busy} onClick={onRedeem}>
				{t("usage.redeem")}
			</Button>
		</div>
	);
}

/** Project the local journal stats onto the tallies block. `history` covers the
 * whole journal (pre-compaction and sibling branches included), which is what
 * the usage window has always reported; without it the live-context figures are
 * the closest available. */
function sessionTallies(stats: SessionStats): UsageSessionStats {
	const history = stats.history;
	if (!history) {
		return {
			input: stats.tokens.input,
			output: stats.tokens.output,
			cacheRead: stats.tokens.cacheRead,
			cacheWrite: stats.tokens.cacheWrite,
			totalTokens: stats.tokens.total,
			orchestrationTokens: 0,
			premiumRequests: stats.premiumRequests,
			aiu: stats.aiu,
			cost: stats.cost,
		};
	}
	return {
		input: history.input,
		output: history.output,
		cacheRead: history.cacheRead,
		cacheWrite: history.cacheWrite,
		totalTokens: history.totalTokens,
		orchestrationTokens: history.orchestrationInput + history.orchestrationOutput + history.orchestrationCacheRead,
		premiumRequests: history.premiumRequests,
		aiu: stats.aiu,
		cost: history.cost,
	};
}

export function UsageWindow() {
	const tabRpc = useTabRpc();
	const tabId = useRuntimeTabId();
	const open = useUiStore(s => s.usageOpen);
	const close = useUiStore(s => s.closeUsage);
	const t = useT();
	const sidecarReady = useSessionStore(s => s.status) === "ready";
	const sessionId = useSessionStore(s => s.sessionId);
	const isStreaming = useSessionStore(s => s.isStreaming);
	const isCompacting = useSessionStore(s => s.isCompacting);
	const statsPulse = useSessionStore(s => s.statsPulse);
	const messageCount = useMessagesStore(s => s.messages.length);

	const [reports, setReports] = useState<UsageReport[] | null>(null);
	const [session, setSession] = useState<UsageSessionStats | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [resets, setResets] = useState<RpcResetCreditAccount[] | null>(null);
	const [resetsOpen, setResetsOpen] = useState(false);
	const [resetsLoading, setResetsLoading] = useState(false);
	const [redeemingKey, setRedeemingKey] = useState<string | null>(null);
	const [pendingRedeem, setPendingRedeem] = useState<{ account: RpcResetCreditAccount; key: string } | null>(null);
	const now = useNowTick(open);
	const catalogProviders = useModelStore(s => s.providers);
	const refreshProviders = useModelStore(s => s.refreshProviders);
	const modelPricingStatus = useModelStore(s => s.model?.pricingStatus);
	const resetsSectionRef = useRef<HTMLDivElement | null>(null);
	const resetsSeqRef = useRef(0);
	// Reports name providers by id ("openai-codex"); the rest of the app shows names.
	const providerName = (id: string) => catalogProviders.find(provider => provider.id === id)?.name ?? id;

	/** The tab/session and sequence number a quota read was issued for. A late
	 * response from a superseded request or a tab that is no longer frontmost
	 * must not overwrite the newer numbers. */
	const quotaOwnerRef = useRef<string | null>(null);
	const quotaSeqRef = useRef(0);

	const loadQuotas = useCallback(
		async (force = false) => {
			const seq = ++quotaSeqRef.current;
			setLoading(true);
			setError(null);
			if (!sidecarReady) {
				setError(t("usage.notConnected"));
				setLoading(false);
				return;
			}
			const owner = `${tabId}/${sessionId}`;
			quotaOwnerRef.current = owner;
			const originSession = sessionRuntimeStore<SessionStore>(tabId, "session") ?? useSessionStore;
			try {
				const res = await tabRpc.getUsage(force ? true : undefined);
				if (
					quotaSeqRef.current !== seq ||
					quotaOwnerRef.current !== owner ||
					originSession.getState().sessionId !== sessionId
				)
					return;
				if (res.success) {
					const next = (res.data as { reports?: UsageReport[] })?.reports ?? [];
					setReports(next);
					publishQuotaReports(next);
				} else setError(describeError(res.error));
			} catch (cause) {
				if (quotaSeqRef.current === seq && quotaOwnerRef.current === owner) setError(describeError(cause));
			} finally {
				if (quotaSeqRef.current === seq && quotaOwnerRef.current === owner) setLoading(false);
			}
		},
		[sidecarReady, t, tabId, sessionId, tabRpc.getUsage],
	);

	/** Banked usage resets across provider accounts (TUI /usage reset selector). */
	const loadResets = useCallback(async () => {
		if (!sidecarReady) return;
		const seq = ++resetsSeqRef.current;
		setResetsLoading(true);
		try {
			const res = await tabRpc.command({ type: "list_reset_credits" });
			if (resetsSeqRef.current !== seq) return;
			if (res.success) {
				setResets((res.data as { accounts?: RpcResetCreditAccount[] } | undefined)?.accounts ?? []);
			} else {
				toast({ variant: "error", title: t("usage.redeemReset"), message: res.error });
			}
		} catch (cause) {
			if (resetsSeqRef.current === seq) {
				toast({ variant: "error", title: t("usage.redeemReset"), message: String(cause) });
			}
		} finally {
			if (resetsSeqRef.current === seq) setResetsLoading(false);
		}
	}, [sidecarReady, tabRpc, t]);

	/** Spend one banked reset on an account, then re-read quotas and credits. */
	const redeemReset = useCallback(
		async (account: RpcResetCreditAccount, rowKey: string) => {
			if (redeemingKey !== null) return;
			setPendingRedeem(null);
			setRedeemingKey(rowKey);
			try {
				const res = await tabRpc.command({
					type: "redeem_reset_credit",
					target: account.target,
					label: account.label,
				});
				if (!res.success) {
					toast({ variant: "error", title: t("usage.redeemReset"), message: res.error });
					return;
				}
				const outcome = res.data as RpcResetCreditRedeemResult | undefined;
				toast({
					variant: outcome?.ok ? "success" : "warning",
					title: t("usage.redeemReset"),
					message: outcome?.message ?? "",
				});
				void loadQuotas(true);
				void loadResets();
			} catch (cause) {
				toast({ variant: "error", title: t("usage.redeemReset"), message: String(cause) });
			} finally {
				setRedeemingKey(null);
			}
		},
		[tabRpc, t, loadQuotas, loadResets, redeemingKey],
	);

	// Quota reports carry resetCreditsAvailable; the picker opens only when some
	// provider actually banks resets, so the extra provider calls stay lazy.
	const resetsAvailable = (reports ?? []).some(report => (report.resetCreditsAvailable ?? 0) > 0);

	// The window is global UI state, so it survives tab switches. Anything from
	// the previous tab has to leave before the new tab's read lands.
	const shownOwnerRef = useRef<string | null>(null);
	useEffect(() => {
		const owner = `${tabId}/${sessionId}`;
		if (shownOwnerRef.current === owner) return;
		shownOwnerRef.current = owner;
		resetsSeqRef.current += 1;
		setReports(null);
		setSession(null);
		setError(null);
		setResets(null);
		setResetsOpen(false);
		setResetsLoading(false);
		setRedeemingKey(null);
		setPendingRedeem(null);
	}, [tabId, sessionId]);

	// Opening the window and moving to another tab behind it are the two moments
	// that need a fresh quota read; the refresh button covers the rest. `loadQuotas`
	// identity already tracks the tab, its session, and the sidecar being ready.
	useEffect(() => {
		if (!open) return;
		void loadQuotas();
	}, [open, loadQuotas]);

	// Without this a passed window kept its old bar and "resetting…" until the
	// user pressed Refresh. One re-read just after the earliest upcoming reset.
	const nextResetAt = useMemo(() => nextQuotaReset(reports, Date.now()), [reports]);
	useEffect(() => {
		if (!open || nextResetAt === undefined) return;
		const timer = setTimeout(() => void loadQuotas(), Math.max(0, nextResetAt - Date.now()) + QUOTA_RESET_GRACE_MS);
		return () => clearTimeout(timer);
	}, [open, nextResetAt, loadQuotas]);

	// Provider names come from the catalog, which may not be loaded yet if the
	// Providers window was never opened; a cache-aware read fills it.
	const catalogEmpty = catalogProviders.length === 0;
	useEffect(() => {
		if (open && sidecarReady && catalogEmpty) void refreshProviders().catch(() => {});
	}, [open, sidecarReady, catalogEmpty, refreshProviders]);
	const fetchedAt = (reports ?? []).reduce((latest, report) => Math.max(latest, report.fetchedAt ?? 0), 0);

	// A settled transcript append and a fresh sidecar snapshot both move the
	// session figures. Mid-run appends come several times a turn, so only the
	// pulse may re-queue a command there — the serial queue stays free for the
	// agent's own traffic.
	const statsTrigger = isStreaming ? `streaming:${statsPulse}` : `idle:${messageCount}:${statsPulse}`;

	// biome-ignore lint/correctness/useExhaustiveDependencies: statsTrigger paces the refetch; the transcript append and snapshot pulse move the figures even with a stable session id.
	useEffect(() => {
		if (!open || !sidecarReady || isCompacting) return;
		let cancelled = false;
		void tabRpc
			.getSessionStats()
			.then(res => {
				if (!cancelled && res.success) setSession(sessionTallies(res.data as SessionStats));
			})
			.catch(() => {
				/* the last good reading stays; the next pulse retries */
			});
		return () => {
			cancelled = true;
		};
	}, [open, sidecarReady, isCompacting, statsTrigger, tabRpc.getSessionStats]);

	const botUsage24h = useBotUsageRuns("24h", open);
	const botSummaryMinute = Math.floor(now / 60_000);
	// biome-ignore lint/correctness/useExhaustiveDependencies: open and minute bucket re-anchor the 24h cutoff when reopening a warm-mounted dialog
	const botSummary = useMemo(
		() => summarizeBotUsage(filterBotUsageRuns(botUsage24h.runs, "all", statsRangeSinceMs("24h"))),
		[botUsage24h.runs, open, botSummaryMinute],
	);
	const openStatsDashboard = useUiStore(s => s.openStatsDashboard);

	const sessionRows = session
		? [
				{ icon: ArrowDownToLine, label: t("usage.inputTokens"), value: formatTokens(session.input) },
				{ icon: ArrowUpFromLine, label: t("usage.outputTokens"), value: formatTokens(session.output) },
				{ icon: Database, label: t("usage.cacheRead"), value: formatTokens(session.cacheRead) },
				{ icon: Database, label: t("usage.cacheWrite"), value: formatTokens(session.cacheWrite) },
				{ icon: Sigma, label: t("usage.totalTokens"), value: formatTokens(session.totalTokens) },
				...(session.orchestrationTokens > 0
					? [{ icon: Workflow, label: t("usage.orchestration"), value: formatTokens(session.orchestrationTokens) }]
					: []),
				// Premium requests only exist on multiplier-billed providers (Copilot);
				// a permanent "0" everywhere else reads as a broken counter.
				...copilotBillingRows(session.premiumRequests, session.aiu).map(row => ({ icon: Sparkles, ...row })),
				{
					icon: Coins,
					label: t("usage.cost"),
					value:
						modelPricingStatus === "included"
							? t("modelCompare.included")
							: formatCost(session.cost, session.cost === 0 || session.cost >= 1 ? 2 : 4),
				},
			]
		: [];

	return (
		<>
			<Modal dockable open={open} onClose={close} title={t("usage.title")} size="lg">
				<div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
					<div className="flex items-center justify-between">
						<span className="text-omp-sm font-semibold text-[var(--omp-muted)]">
							{t("usage.providerQuotas")}
							{fetchedAt > 0 && (
								<span className="ml-2 font-normal text-[var(--omp-dim)]">
									{t("usage.asOf", { time: formatClock(fetchedAt) })}
								</span>
							)}
						</span>
						<div className="flex items-center gap-1">
							{resetsAvailable && (
								<Button
									size="sm"
									variant={resetsOpen ? "secondary" : "ghost"}
									icon={<History size={12} />}
									onClick={() => {
										const next = !resetsOpen;
										setResetsOpen(next);
										if (next && resets === null && !resetsLoading) void loadResets();
									}}
									disabled={!sidecarReady}
								>
									{t("usage.redeemReset")}
								</Button>
							)}
							<Button
								size="sm"
								variant="ghost"
								icon={<RefreshCw size={12} />}
								onClick={() => {
									void loadQuotas(true);
									botUsage24h.refetch();
								}}
								disabled={!sidecarReady}
								loading={loading}
								title={!sidecarReady ? t("usage.notConnected") : t("usage.refresh")}
							>
								{t("usage.refresh")}
							</Button>
						</div>
					</div>

					{resetsOpen && resetsAvailable && (
						<div
							ref={resetsSectionRef}
							className="rounded-lg border border-[var(--omp-border-muted)] px-3 py-1.5"
						>
							{resetsLoading && resets === null ? (
								<div className="flex items-center justify-center py-3">
									<Spinner />
								</div>
							) : (resets ?? []).length === 0 ? (
								<span className="block py-2 text-center text-omp-md text-[var(--omp-dim)]">
									{t("usage.noResets")}
								</span>
							) : (
								<div className="divide-y divide-[var(--omp-border-muted)]">
									{(resets ?? []).map((account, index) => {
										const key = resetCreditRowKey(account, index);
										return (
											<ResetCreditRow
												key={key}
												account={account}
												t={t}
												now={now}
												busy={redeemingKey === key}
												onRedeem={() => setPendingRedeem({ account, key })}
											/>
										);
									})}
								</div>
							)}
						</div>
					)}

					{error && (
						<div className="rounded-md bg-[var(--omp-tool-error-bg)] px-3 py-2 text-omp-md text-[var(--omp-error)]">
							{error}
						</div>
					)}
					{loading && reports === null && (
						<div className="flex items-center justify-center py-8">
							<Spinner />
						</div>
					)}

					{reports && reports.length === 0 && !loading && (
						<div className="rounded-md border border-[var(--omp-border-muted)] px-3 py-4 text-center text-omp-md text-[var(--omp-dim)]">
							{t("usage.noApi")}
						</div>
					)}

					{reports && reports.length > 0 && (
						<div className="flex flex-col gap-3">
							{reports.map((report, index) => (
								<ProviderReportCard
									key={`${report.provider}-${report.account ?? ""}-${typeof report.metadata?.organization === "string" ? report.metadata.organization : index}`}
									report={report}
									providerName={providerName(report.provider)}
									t={t}
									now={now}
									onOpenResets={
										sidecarReady
											? () => {
													const wasOpen = resetsOpen;
													setResetsOpen(true);
													if (resets === null && !resetsLoading) void loadResets();
													if (wasOpen) {
														resetsSectionRef.current?.scrollIntoView?.({
															behavior: "smooth",
															block: "nearest",
														});
													} else {
														requestAnimationFrame(() =>
															resetsSectionRef.current?.scrollIntoView?.({
																behavior: "smooth",
																block: "nearest",
															}),
														);
													}
												}
											: undefined
									}
								/>
							))}
						</div>
					)}

					{session && (
						<>
							<span className="text-omp-sm font-semibold text-[var(--omp-muted)]">
								{t("usage.sessionTallies")}
							</span>
							<div className="grid grid-cols-2 gap-2">
								{sessionRows.map(({ icon: Icon, label, value }) => (
									<div
										key={label}
										className="flex items-center gap-2 rounded-md border border-[var(--omp-border-muted)] px-3 py-2"
									>
										<Icon size={13} className="text-[var(--omp-dim)]" />
										<span className="flex-1 text-omp-md text-[var(--omp-muted)]">{label}</span>
										<span className="font-mono text-omp-md font-medium tabular-nums text-[var(--omp-text)]">
											{value}
										</span>
									</div>
								))}
							</div>
						</>
					)}

					{botSummary.totalRuns > 0 && (
						<div className="flex flex-col gap-2">
							<div className="flex items-center justify-between gap-2">
								<span className="flex items-center gap-1.5 text-omp-sm font-semibold text-[var(--omp-muted)]">
									<Bot size={13} className="text-[var(--omp-dim)]" />
									{t("usage.botUsage.title")}
								</span>
								<Button
									size="sm"
									variant="ghost"
									icon={<BarChart3 size={12} />}
									onClick={() => openStatsDashboard()}
								>
									{t("usage.botUsage.openStats")}
								</Button>
							</div>
							<div className="grid grid-cols-2 gap-2">
								<div className="flex items-center gap-2 rounded-md border border-[var(--omp-border-muted)] px-3 py-2">
									<Sigma size={13} className="text-[var(--omp-dim)]" />
									<span className="flex-1 text-omp-md text-[var(--omp-muted)]">{t("usage.totalTokens")}</span>
									<span className="font-mono text-omp-md font-medium tabular-nums text-[var(--omp-text)]">
										{formatTokens(botSummary.totalTokens)}
									</span>
								</div>
								<div className="flex items-center gap-2 rounded-md border border-[var(--omp-border-muted)] px-3 py-2">
									<Coins size={13} className="text-[var(--omp-dim)]" />
									<span className="flex-1 text-omp-md text-[var(--omp-muted)]">{t("usage.cost")}</span>
									<span className="font-mono text-omp-md font-medium tabular-nums text-[var(--omp-text)]">
										{formatCost(
											botSummary.costUsd,
											botSummary.costUsd === 0 || botSummary.costUsd >= 1 ? 2 : 4,
										)}
									</span>
								</div>
								{botSummary.localRuns > 0 && (
									<div className="flex items-center gap-2 rounded-md border border-[var(--omp-border-muted)] px-3 py-2">
										<Bot size={13} className="text-[var(--omp-dim)]" />
										<span className="flex-1 text-omp-md text-[var(--omp-muted)]">
											{t("usage.botUsage.localShare")}
										</span>
										<span className="font-mono text-omp-sm font-medium tabular-nums text-[var(--omp-text)]">
											{formatTokens(botSummary.localTokens)} ·{" "}
											{formatCost(
												botSummary.localCostUsd,
												botSummary.localCostUsd === 0 || botSummary.localCostUsd >= 1 ? 2 : 4,
											)}
										</span>
									</div>
								)}
								{botSummary.remoteRuns > 0 && (
									<div className="flex items-center gap-2 rounded-md border border-[var(--omp-border-muted)] px-3 py-2">
										<Bot size={13} className="text-[var(--omp-dim)]" />
										<span className="flex-1 text-omp-md text-[var(--omp-muted)]">
											{t("usage.botUsage.remoteShare")}
										</span>
										<span className="font-mono text-omp-sm font-medium tabular-nums text-[var(--omp-text)]">
											{formatTokens(botSummary.remoteTokens)} ·{" "}
											{formatCost(
												botSummary.remoteCostUsd,
												botSummary.remoteCostUsd === 0 || botSummary.remoteCostUsd >= 1 ? 2 : 4,
											)}
										</span>
									</div>
								)}
							</div>
							<span className="text-omp-xs text-[var(--omp-dim)]">
								{t("usage.botUsage.runs", {
									runs: botSummary.totalRuns,
									bots: botSummary.byBot.length,
								})}
							</span>
						</div>
					)}

					<CostAlertsSection />
				</div>
			</Modal>
			<ConfirmDialog
				open={pendingRedeem !== null}
				title={t("usage.redeemReset")}
				message={
					pendingRedeem
						? t("usage.redeemConfirm", {
								account: [
									pendingRedeem.account.providerLabel,
									pendingRedeem.account.label,
									pendingRedeem.account.creditLine,
								]
									.filter(Boolean)
									.join(" · "),
							})
						: ""
				}
				confirmLabel={t("usage.redeem")}
				onCancel={() => setPendingRedeem(null)}
				onConfirm={() => {
					if (pendingRedeem) void redeemReset(pendingRedeem.account, pendingRedeem.key);
				}}
			/>
		</>
	);
}

function parseOptionalPositiveNumber(raw: string): number | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function CostAlertsSection() {
	const t = useT();
	const enabled = useCostAlertsStore(s => s.enabled);
	const sessionUsdLimit = useCostAlertsStore(s => s.sessionUsdLimit);
	const dailyUsdLimit = useCostAlertsStore(s => s.dailyUsdLimit);
	const lowQuotaPercent = useCostAlertsStore(s => s.lowQuotaPercent);
	const dailySpendUsd = useCostAlertsStore(s => s.dailySpendUsd);
	const setConfig = useCostAlertsStore(s => s.setConfig);

	const [sessionDraft, setSessionDraft] = useState(sessionUsdLimit === null ? "" : String(sessionUsdLimit));
	const [dailyDraft, setDailyDraft] = useState(dailyUsdLimit === null ? "" : String(dailyUsdLimit));
	const [quotaDraft, setQuotaDraft] = useState(lowQuotaPercent === null ? "" : String(lowQuotaPercent));
	const dirtyRef = useRef({ session: false, daily: false, quota: false });
	const draftsRef = useRef({ session: sessionDraft, daily: dailyDraft, quota: quotaDraft });
	draftsRef.current = { session: sessionDraft, daily: dailyDraft, quota: quotaDraft };

	useEffect(() => {
		const refresh = () => useCostAlertsStore.getState().refreshDailySpend();
		refresh();
		window.addEventListener("focus", refresh);
		return () => {
			window.removeEventListener("focus", refresh);
			const dirty = dirtyRef.current;
			if (!dirty.session && !dirty.daily && !dirty.quota) return;
			const patch: Partial<{
				sessionUsdLimit: number | null;
				dailyUsdLimit: number | null;
				lowQuotaPercent: number | null;
			}> = {};
			if (dirty.session) patch.sessionUsdLimit = parseOptionalPositiveNumber(draftsRef.current.session);
			if (dirty.daily) patch.dailyUsdLimit = parseOptionalPositiveNumber(draftsRef.current.daily);
			if (dirty.quota) {
				const parsed = parseOptionalPositiveNumber(draftsRef.current.quota);
				patch.lowQuotaPercent = parsed === null ? null : Math.min(100, Math.max(1, parsed));
			}
			useCostAlertsStore.getState().setConfig(patch);
		};
	}, []);
	useEffect(() => {
		dirtyRef.current.session = false;
		setSessionDraft(sessionUsdLimit === null ? "" : String(sessionUsdLimit));
	}, [sessionUsdLimit]);
	useEffect(() => {
		dirtyRef.current.daily = false;
		setDailyDraft(dailyUsdLimit === null ? "" : String(dailyUsdLimit));
	}, [dailyUsdLimit]);
	useEffect(() => {
		dirtyRef.current.quota = false;
		setQuotaDraft(lowQuotaPercent === null ? "" : String(lowQuotaPercent));
	}, [lowQuotaPercent]);

	const commitSession = () => {
		dirtyRef.current.session = false;
		const next = parseOptionalPositiveNumber(sessionDraft);
		setConfig({ sessionUsdLimit: next });
		setSessionDraft(next === null ? "" : String(next));
	};
	const commitDaily = () => {
		dirtyRef.current.daily = false;
		const next = parseOptionalPositiveNumber(dailyDraft);
		setConfig({ dailyUsdLimit: next });
		setDailyDraft(next === null ? "" : String(next));
	};
	const commitQuota = () => {
		dirtyRef.current.quota = false;
		const parsed = parseOptionalPositiveNumber(quotaDraft);
		const next = parsed === null ? null : Math.min(100, Math.max(1, parsed));
		setConfig({ lowQuotaPercent: next });
		setQuotaDraft(next === null ? "" : String(next));
	};

	return (
		<div className="rounded-lg border border-[var(--omp-border-muted)] p-3">
			<div className="mb-2 flex items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<BellRing size={13} className="text-[var(--omp-dim)]" />
					<span className="text-omp-sm font-semibold text-[var(--omp-text)]">{t("usage.alerts.title")}</span>
				</div>
				<button
					aria-checked={enabled}
					className="omp-pressable flex items-center gap-2 text-omp-xs text-[var(--omp-muted)]"
					onClick={() => setConfig({ enabled: !enabled })}
					role="switch"
					type="button"
				>
					<span>{t(enabled ? "usage.alerts.enabled" : "usage.alerts.disabled")}</span>
					<SwitchTrack on={enabled} className="scale-90" />
				</button>
			</div>
			<p className="mb-2.5 text-omp-xs text-[var(--omp-dim)]">
				{t("usage.alerts.todaySpend", { spent: formatCost(dailySpendUsd) })} · {t("usage.alerts.sessionsOnlyNote")}
			</p>
			<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
				<label className="flex flex-col gap-1 text-omp-xs text-[var(--omp-muted)]">
					<span>{t("usage.alerts.sessionLimit")}</span>
					<input
						className="rounded border border-[var(--omp-border)] bg-transparent px-2 py-1 font-mono text-omp-sm text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)] disabled:opacity-50"
						disabled={!enabled}
						min="0"
						onBlur={commitSession}
						onChange={e => {
							dirtyRef.current.session = true;
							setSessionDraft(e.target.value);
						}}
						onKeyDown={e => {
							if (isImeKeyEvent(e)) return;
							if (e.key === "Enter") {
								e.preventDefault();
								commitSession();
							}
						}}
						placeholder="5.00"
						step="0.5"
						type="number"
						value={sessionDraft}
					/>
				</label>
				<label className="flex flex-col gap-1 text-omp-xs text-[var(--omp-muted)]">
					<span>{t("usage.alerts.dailyLimit")}</span>
					<input
						className="rounded border border-[var(--omp-border)] bg-transparent px-2 py-1 font-mono text-omp-sm text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)] disabled:opacity-50"
						disabled={!enabled}
						min="0"
						onBlur={commitDaily}
						onChange={e => {
							dirtyRef.current.daily = true;
							setDailyDraft(e.target.value);
						}}
						onKeyDown={e => {
							if (isImeKeyEvent(e)) return;
							if (e.key === "Enter") {
								e.preventDefault();
								commitDaily();
							}
						}}
						placeholder="20.00"
						step="1"
						type="number"
						value={dailyDraft}
					/>
				</label>
				<label className="flex flex-col gap-1 text-omp-xs text-[var(--omp-muted)]">
					<span>{t("usage.alerts.lowQuotaPercent")}</span>
					<input
						className="rounded border border-[var(--omp-border)] bg-transparent px-2 py-1 font-mono text-omp-sm text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)] disabled:opacity-50"
						disabled={!enabled}
						max="100"
						min="1"
						onBlur={commitQuota}
						onChange={e => {
							dirtyRef.current.quota = true;
							setQuotaDraft(e.target.value);
						}}
						onKeyDown={e => {
							if (isImeKeyEvent(e)) return;
							if (e.key === "Enter") {
								e.preventDefault();
								commitQuota();
							}
						}}
						placeholder="15"
						step="5"
						type="number"
						value={quotaDraft}
					/>
				</label>
			</div>
		</div>
	);
}
