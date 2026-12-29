import { copilotBillingRows } from "../../lib/copilot-billing";
import { getFormattingLocale } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
/**
 * Session info panel: native rendering of rpc.getSessionStats() — identity,
 * message/tool counts, token breakdown, whether the next message reads the
 * prompt cache, premium requests, cost, and context window usage. Replaces the
 * forwarded "/session info" text command.
 */

import { Copy, FolderOpen, Gauge, Link2, Pin, PinOff, RotateCcw, Sliders } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
	ContextCategoryBreakdown,
	RpcSamplingState,
	RpcSessionOAuthAccountsResult,
	RpcSessionState,
	SessionStats,
} from "../../../shared/rpc-types";
import { fetchContextBreakdown } from "../../hooks/use-context-report";
import { contextCategorySegments, contextUsageView, isContextCategoryBreakdown } from "../../lib/context-usage";
import { describeError } from "../../lib/errors";
import { basename, cx, formatCost, formatPercent, formatTokens } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { promptCacheRows } from "../../lib/prompt-cache";
import { accessLocalDirectory } from "../../lib/session-directory";
import { copySessionFilePath, copySessionId, copySessionLink } from "../../lib/session-reference";
import { type ModelStore, useModelStore } from "../../stores/model";
import { type SessionStore, useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { AsyncSection, Badge, Button, Modal, ProgressBar } from "../common";
import { ContextBreakdown } from "../layout/ContextBreakdown";

interface Row {
	label: string;
	value: string;
	tone?: "warning";
}

function Section({ title, rows }: { title: string; rows: Row[] }) {
	return (
		<section>
			<h3 className="mb-1 text-omp-xxs font-semibold text-(--omp-dim)">{title}</h3>
			<div className="overflow-hidden rounded-md border border-(--omp-border-muted)">
				{rows.map(row => (
					<div
						className="flex items-center gap-2 border-b border-(--omp-border-muted) px-2.5 py-1.5 last:border-b-0"
						key={row.label}
					>
						<span className="flex-1 text-omp-sm text-(--omp-muted)">{row.label}</span>
						<span
							className={cx(
								"font-mono text-omp-sm font-medium tabular-nums",
								row.tone === "warning" ? "text-(--omp-warning)" : "text-(--omp-text)",
							)}
						>
							{row.value}
						</span>
					</div>
				))}
			</div>
		</section>
	);
}

function formatCredit(value: number): string {
	return value.toLocaleString(getFormattingLocale(), { maximumFractionDigits: 4 });
}

export function SessionInfoDialog() {
	const tabRpc = useTabRpc();
	const tabId = useRuntimeTabId();
	const t = useT();
	const sidecarReady = useSessionStore(state => state.status) === "ready";
	const sessionId = useSessionStore(state => state.sessionId);
	const isStreaming = useSessionStore(state => state.isStreaming);
	const cacheWarming = useSessionStore(state => state.cacheWarming);
	const compactionBoundaries = useSessionStore(state => state.compactionBoundaries);
	const sampling = useSessionStore(state => state.sampling);
	const slowModeSupported = useModelStore(state => state.slowModeSupported);
	const slowModeEnabled = useModelStore(state => state.slowModeEnabled);
	const slowModeScope = useModelStore(state => state.slowModeScope);
	const open = useUiStore(state => state.sessionInfoOpen);
	const close = useUiStore(state => state.closeSessionInfo);

	const [stats, setStats] = useState<SessionStats | null>(null);
	const [contextBreakdown, setContextBreakdown] = useState<ContextCategoryBreakdown | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [oauthAccounts, setOauthAccounts] = useState<RpcSessionOAuthAccountsResult | null>(null);
	const [pinBusy, setPinBusy] = useState(false);
	const [slowBusy, setSlowBusy] = useState(false);
	const [warmingMode, setWarmingMode] = useState<"" | "off" | "streaming" | "idle">("");
	const [warmingBusy, setWarmingBusy] = useState(false);
	const [samplingDraft, setSamplingDraft] = useState<{ temperature: string; topP: string; topK: string }>({
		temperature: "",
		topP: "",
		topK: "",
	});
	const [samplingBusy, setSamplingBusy] = useState<"temperature" | "topP" | "topK" | null>(null);
	const reloadGenRef = useRef(0);
	const slowBusyRef = useRef(false);
	const pinBusyRef = useRef(false);
	const warmingBusyRef = useRef(false);
	const samplingBusyRef = useRef(false);
	const activeTabRef = useRef(tabId);
	activeTabRef.current = tabId;
	const prevSamplingRef = useRef<RpcSamplingState | null | undefined>(undefined);

	useEffect(() => {
		if (!open) return;
		const nextDraft = {
			temperature: sampling?.temperature !== undefined ? String(sampling.temperature) : "",
			topP: sampling?.topP !== undefined ? String(sampling.topP) : "",
			topK: sampling?.topK !== undefined ? String(sampling.topK) : "",
		};
		const prev = prevSamplingRef.current;
		prevSamplingRef.current = sampling;
		setSamplingDraft(current => {
			// On first sync after open, populate all three fields; thereafter only
			// overwrite fields whose underlying effective value actually changed so
			// unsaved edits in sibling inputs aren't wiped.
			if (!prev) return nextDraft;
			return {
				temperature: sampling?.temperature !== prev.temperature ? nextDraft.temperature : current.temperature,
				topP: sampling?.topP !== prev.topP ? nextDraft.topP : current.topP,
				topK: sampling?.topK !== prev.topK ? nextDraft.topK : current.topK,
			};
		});
	}, [open, sampling]);

	useEffect(() => {
		if (!open) prevSamplingRef.current = undefined;
	}, [open]);

	const reload = useCallback(async () => {
		const gen = ++reloadGenRef.current;
		const originTabId = tabId;
		if (!sidecarReady) {
			setStats(null);
			setContextBreakdown(null);
			setOauthAccounts(null);
			setWarmingMode("");
			setLoading(false);
			setError(t("common.notConnected"));
			return;
		}
		setLoading(true);
		setError(null);
		setWarmingMode("");
		try {
			const [response, accountsResponse, stateResponse, settingsResponse, breakdownResponse] = await Promise.all([
				tabRpc.getSessionStats(),
				tabRpc.getSessionOAuthAccounts().catch(() => null),
				tabRpc.getState().catch(() => null),
				tabRpc.getSettings(["providers.cacheWarming"]).catch(() => null),
				fetchContextBreakdown(tabRpc).catch(() => null),
			]);
			if (reloadGenRef.current !== gen) return;
			if (response.success) setStats(response.data as SessionStats);
			else setError(describeError(response.error));
			setContextBreakdown(
				breakdownResponse?.success && isContextCategoryBreakdown(breakdownResponse.data)
					? breakdownResponse.data
					: null,
			);
			setOauthAccounts(
				accountsResponse?.success
					? ((accountsResponse.data as RpcSessionOAuthAccountsResult | null) ?? null)
					: null,
			);
			if (stateResponse?.success && stateResponse.data) {
				const liveState = stateResponse.data as RpcSessionState;
				const originSession = sessionRuntimeStore<SessionStore>(originTabId, "session");
				if (originSession) {
					if (liveState.sampling !== undefined) originSession.setState({ sampling: liveState.sampling });
					if (liveState.compactionBoundaries !== undefined) {
						originSession.setState({ compactionBoundaries: liveState.compactionBoundaries });
					}
					if (liveState.modelPresets !== undefined) {
						originSession.setState({ modelPresets: liveState.modelPresets });
					}
				}
			}
			const rawWarming = settingsResponse?.success
				? (settingsResponse.data as { values?: Record<string, unknown> } | undefined)?.values?.[
						"providers.cacheWarming"
					]
				: undefined;
			if (rawWarming === "off" || rawWarming === "streaming" || rawWarming === "idle") {
				setWarmingMode(rawWarming);
			} else {
				setWarmingMode("");
			}
		} catch (cause) {
			if (reloadGenRef.current === gen) setError(describeError(cause));
		} finally {
			if (reloadGenRef.current === gen) setLoading(false);
		}
	}, [sidecarReady, t, tabId, tabRpc]);

	const toggleSlowMode = async () => {
		if (!sidecarReady || slowBusyRef.current || slowBusy || !slowModeSupported) return;
		const originTabId = tabId;
		const originSessionId = sessionId;
		slowBusyRef.current = true;
		setSlowBusy(true);
		try {
			const next = !slowModeEnabled;
			const res = await tabRpc.setSlowMode(next);
			if (!res.success) {
				toast({ variant: "error", title: t("cmd.slow"), message: describeError(res.error) });
				return;
			}
			const enabled = (res.data as { enabled?: boolean } | undefined)?.enabled ?? next;
			const originSession = sessionRuntimeStore<SessionStore>(originTabId, "session");
			const originModel = sessionRuntimeStore<ModelStore>(originTabId, "model");
			if (originModel && (!originSession || originSession.getState().sessionId === originSessionId)) {
				originModel.setState({ slowModeEnabled: enabled });
			}
		} catch (cause) {
			toast({ variant: "error", title: t("cmd.slow"), message: describeError(cause) });
		} finally {
			slowBusyRef.current = false;
			setSlowBusy(false);
		}
	};

	const updateAccountPin = async (credentialId: number | null) => {
		if (!sidecarReady || pinBusyRef.current || pinBusy || isStreaming) return;
		const gen = reloadGenRef.current;
		pinBusyRef.current = true;
		setPinBusy(true);
		try {
			const res = await tabRpc.setSessionOAuthAccount(credentialId);
			if (!res.success) {
				toast({ variant: "error", title: t("sessionInfo.accountPin"), message: describeError(res.error) });
				return;
			}
			const changed = (res.data as { changed?: boolean } | undefined)?.changed;
			const refreshed = await tabRpc.getSessionOAuthAccounts().catch(() => null);
			if (reloadGenRef.current === gen && refreshed?.success) {
				setOauthAccounts((refreshed.data as RpcSessionOAuthAccountsResult | null) ?? null);
			}
			toast({
				variant: changed === false ? "info" : "success",
				message:
					credentialId === null
						? changed === false
							? t("sessionInfo.accountNotPinned")
							: t("sessionInfo.accountUnpinned")
						: t("sessionInfo.accountPinned"),
			});
		} catch (cause) {
			toast({ variant: "error", title: t("sessionInfo.accountPin"), message: describeError(cause) });
		} finally {
			pinBusyRef.current = false;
			setPinBusy(false);
		}
	};

	const commitSampling = async (parameter: "temperature" | "topP" | "topK", raw: string | null) => {
		if (!sidecarReady || samplingBusyRef.current || samplingBusy) return;
		let parsed: number | null = null;
		if (raw !== null && raw.trim() !== "") {
			const num = Number(raw.trim());
			if (!Number.isFinite(num)) {
				toast({
					variant: "error",
					title: t("sessionInfo.sampling.title"),
					message: t("sessionInfo.sampling.invalid"),
				});
				return;
			}
			parsed = num;
		}
		const originTabId = tabId;
		const originSessionId = sessionId;
		samplingBusyRef.current = true;
		setSamplingBusy(parameter);
		try {
			const res = await tabRpc.setSamplingOverride(parameter, parsed);
			if (!res.success) {
				toast({ variant: "error", title: t("sessionInfo.sampling.title"), message: describeError(res.error) });
				return;
			}
			const nextState = res.data as RpcSamplingState | undefined;
			const originSession = sessionRuntimeStore<SessionStore>(originTabId, "session");
			if (nextState && originSession && originSession.getState().sessionId === originSessionId) {
				const existingDoses = originSession.getState().sampling?.doses;
				originSession.setState({
					sampling:
						nextState.doses === undefined && existingDoses !== undefined
							? { ...nextState, doses: existingDoses }
							: nextState,
				});
				if (activeTabRef.current === originTabId) {
					const nextValue = nextState[parameter];
					setSamplingDraft(prev => ({
						...prev,
						[parameter]: nextValue !== undefined ? String(nextValue) : "",
					}));
				}
			}
		} catch (cause) {
			toast({ variant: "error", title: t("sessionInfo.sampling.title"), message: describeError(cause) });
		} finally {
			samplingBusyRef.current = false;
			setSamplingBusy(null);
		}
	};

	useEffect(() => {
		if (!open) return;
		setStats(null);
		setContextBreakdown(null);
		setOauthAccounts(null);
		setWarmingMode("");
		setError(null);
		// Reset and reload whenever the active session or tab changes.
		void sessionId;
		void tabId;
		void reload();
		return () => {
			reloadGenRef.current += 1;
		};
	}, [open, reload, sessionId, tabId]);

	const updateCacheWarming = async (mode: "off" | "streaming" | "idle") => {
		if (warmingBusyRef.current || warmingBusy || !sidecarReady) return;
		const originTabId = tabId;
		const originSessionId = sessionId;
		warmingBusyRef.current = true;
		setWarmingBusy(true);
		try {
			const res = await tabRpc.setCacheWarming(mode);
			if (!res.success) {
				toast({ variant: "error", message: res.error });
				return;
			}
			const applied = (res.data as { mode?: "off" | "streaming" | "idle" } | undefined)?.mode ?? mode;
			const originSession = sessionRuntimeStore<SessionStore>(originTabId, "session");
			if (
				activeTabRef.current === originTabId &&
				(!originSession || originSession.getState().sessionId === originSessionId)
			) {
				setWarmingMode(applied);
			}
			toast({ variant: "success", message: t("sessionInfo.cacheWarming.updated", { mode: applied }) });
		} catch (cause) {
			toast({ variant: "error", message: describeError(cause) });
		} finally {
			warmingBusyRef.current = false;
			setWarmingBusy(false);
		}
	};

	const contextView =
		contextBreakdown || stats?.contextUsage ? contextUsageView(stats?.contextUsage, contextBreakdown) : null;
	const handleArtifactFolder = async (action: "open" | "copy") => {
		try {
			await accessLocalDirectory(action, tabRpc);
			if (action === "copy") toast({ variant: "success", message: t("copySelector.copied") });
		} catch (cause) {
			toast({ variant: "error", message: describeError(cause) });
		}
	};
	const cacheRows: Row[] = stats?.promptCache ? promptCacheRows(stats.promptCache, t) : [];
	if (cacheWarming) {
		const status = t(`sessionInfo.cache.warming.${cacheWarming.outcome ?? "active"}`);
		const method = t(`sessionInfo.cache.warming.${cacheWarming.method}`);
		const cost = typeof cacheWarming.cost === "number" ? formatCost(cacheWarming.cost) : null;
		cacheRows.push({ label: method, value: cost ? `${status} · ${cost}` : status });
	}

	return (
		<Modal dockable open={open} onClose={close} title={t("sessionInfo.title")} size="md">
			<AsyncSection
				className="py-8"
				error={error}
				hasData={stats !== null}
				loading={loading}
				loadingLabel={t("sessionInfo.loading")}
				onRetry={() => void reload()}
			>
				{stats && (
					<div className="flex flex-col gap-4">
						{stats.history && (
							<Section
								title={t("sessionInfo.history")}
								rows={[
									{ label: t("sessionInfo.total"), value: formatTokens(stats.history.totalTokens) },
									{ label: t("sessionInfo.cost"), value: formatCost(stats.history.cost) },
									...copilotBillingRows(stats.history.premiumRequests),
									{
										label: t("sessionInfo.sampledAt"),
										value: Number.isNaN(Date.parse(String(stats.history.sampledAt)))
											? String(stats.history.sampledAt)
											: new Date(stats.history.sampledAt).toLocaleTimeString(getFormattingLocale()),
									},
								]}
							/>
						)}
						<p className="text-omp-xs text-(--omp-dim)">{t("sessionInfo.scope")}</p>
						{stats.localDirectory && (
							<section>
								<h3 className="mb-1 text-omp-xxs font-semibold text-(--omp-dim)">
									{t("parity.sessionFolder")}
								</h3>
								<div className="flex items-center gap-2 rounded-md border border-(--omp-border-muted) px-2.5 py-1.5">
									<code className="min-w-0 flex-1 truncate text-omp-sm" title={stats.localDirectory}>
										{stats.localDirectory}
									</code>
									<Button
										size="sm"
										variant="ghost"
										aria-label={t("parity.directory")}
										title={t("parity.directory")}
										icon={<FolderOpen size={14} />}
										onClick={() => void handleArtifactFolder("open")}
									/>
									<Button
										size="sm"
										variant="ghost"
										aria-label={t("parity.copyFolder")}
										title={t("parity.copyFolder")}
										icon={<Copy size={14} />}
										onClick={() => void handleArtifactFolder("copy")}
									/>
								</div>
							</section>
						)}
						<section>
							<h3 className="mb-1 text-omp-xxs font-semibold text-(--omp-dim)">
								{t("sessionInfo.section.session")}
							</h3>
							<div className="overflow-hidden rounded-md border border-(--omp-border-muted)">
								<div className="flex items-center gap-2 border-b border-(--omp-border-muted) px-2.5 py-1.5 last:border-b-0">
									<span className="shrink-0 text-omp-sm text-(--omp-muted)">{t("sessionInfo.sessionId")}</span>
									<span
										className="min-w-0 flex-1 truncate text-right font-mono text-omp-sm font-medium tabular-nums text-(--omp-text)"
										title={stats.sessionId}
									>
										{stats.sessionId}
									</span>
									{stats.sessionId && (
										<div className="flex shrink-0 items-center gap-0.5">
											<Button
												size="sm"
												variant="ghost"
												aria-label={t("sessionRef.copyId")}
												title={t("sessionRef.copyId")}
												icon={<Copy size={13} />}
												onClick={() => void copySessionId(stats.sessionId)}
											/>
											<Button
												size="sm"
												variant="ghost"
												aria-label={t("sessionRef.copyLink")}
												title={t("sessionRef.copyLink")}
												icon={<Link2 size={13} />}
												onClick={() => void copySessionLink(stats.sessionId)}
											/>
										</div>
									)}
								</div>
								{stats.sessionFile && (
									<div className="flex items-center gap-2 border-b border-(--omp-border-muted) px-2.5 py-1.5 last:border-b-0">
										<span className="shrink-0 text-omp-sm text-(--omp-muted)">{t("sessionInfo.file")}</span>
										<span
											className="min-w-0 flex-1 truncate text-right font-mono text-omp-sm font-medium tabular-nums text-(--omp-text)"
											title={stats.sessionFile}
										>
											{basename(stats.sessionFile)}
										</span>
										<Button
											size="sm"
											variant="ghost"
											aria-label={t("sessionRef.copyFilePath")}
											title={t("sessionRef.copyFilePath")}
											icon={<Copy size={13} />}
											onClick={() => void copySessionFilePath(stats.sessionFile!)}
										/>
									</div>
								)}
							</div>
						</section>
						{(sidecarReady || slowModeSupported || (oauthAccounts && oauthAccounts.accounts.length > 0)) && (
							<section>
								<h3 className="mb-1 text-omp-xxs font-semibold text-(--omp-dim)">
									{t("sessionInfo.section.runtime")}
								</h3>
								<div className="divide-y divide-(--omp-border-muted) overflow-hidden rounded-md border border-(--omp-border-muted)">
									{slowModeSupported && (
										<div className="flex items-center justify-between gap-2 px-2.5 py-2">
											<div className="flex min-w-0 items-center gap-2">
												<Gauge size={13} className="shrink-0 text-(--omp-dim)" />
												<div className="min-w-0">
													<div className="flex items-center gap-1.5 text-omp-sm text-(--omp-text)">
														<span>{t("cmd.slow")}</span>
														{slowModeScope && (
															<Badge variant="muted">
																{t(`sessionInfo.slowScope.${slowModeScope}`)}
															</Badge>
														)}
													</div>
													<p className="text-omp-xs text-(--omp-dim)">{t("cmd.slow.desc")}</p>
												</div>
											</div>
											<Button
												size="sm"
												variant={slowModeEnabled ? "primary" : "secondary"}
												loading={slowBusy}
												disabled={!sidecarReady}
												onClick={() => void toggleSlowMode()}
											>
												{slowModeEnabled ? t("common.on") : t("common.off")}
											</Button>
										</div>
									)}
									{sidecarReady && (
										<div className="flex items-center justify-between gap-2 px-2.5 py-2">
											<div className="min-w-0">
												<div className="text-omp-sm text-(--omp-text)">
													{t("sessionInfo.cacheWarming.label")}
												</div>
												<p className="text-omp-xs text-(--omp-dim)">{t("sessionInfo.cacheWarming.desc")}</p>
											</div>
											<select
												aria-label={t("sessionInfo.cacheWarming.label")}
												disabled={warmingBusy}
												value={warmingMode}
												onChange={event => {
													const next = event.target.value;
													if (next === "off" || next === "streaming" || next === "idle") {
														void updateCacheWarming(next);
													}
												}}
												className="h-7 rounded-md border border-(--omp-input-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
											>
												<option value="" disabled>
													{t("sessionInfo.cacheWarming.default")}
												</option>
												<option value="off">{t("common.off")}</option>
												<option value="streaming">{t("sessionInfo.cacheWarming.streaming")}</option>
												<option value="idle">{t("sessionInfo.cacheWarming.idle")}</option>
											</select>
										</div>
									)}
									{oauthAccounts && oauthAccounts.accounts.length > 0 && (
										<div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2">
											<div className="flex min-w-0 items-center gap-2">
												<Pin size={13} className="shrink-0 text-(--omp-dim)" />
												<div className="min-w-0">
													<div className="flex items-center gap-1.5 text-omp-sm text-(--omp-text)">
														<span>{t("sessionInfo.accountPin")}</span>
														<Badge variant={oauthAccounts.pinned ? "info" : "muted"}>
															{oauthAccounts.pinned
																? t("sessionInfo.accountStatusPinned")
																: t("sessionInfo.accountStatusAuto")}
														</Badge>
													</div>
													<p className="truncate text-omp-xs text-(--omp-dim)">
														{oauthAccounts.providerName} ·{" "}
														{oauthAccounts.accounts.find(a => a.active)?.label ??
															oauthAccounts.accounts[0]?.label}
													</p>
												</div>
											</div>
											<div className="flex shrink-0 items-center gap-1.5">
												{oauthAccounts.accounts.length > 1 && (
													<select
														aria-label={t("sessionInfo.accountPin")}
														disabled={!sidecarReady || pinBusy || isStreaming}
														value={
															oauthAccounts.pinned
																? String(oauthAccounts.accounts.find(a => a.active)?.credentialId ?? "")
																: ""
														}
														onChange={event => {
															const raw = event.target.value;
															if (raw === "") {
																void updateAccountPin(null);
																return;
															}
															const id = Number(raw);
															if (Number.isFinite(id)) void updateAccountPin(id);
														}}
														className="h-7 max-w-[220px] truncate rounded-md border border-(--omp-input-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
													>
														<option value="">{t("sessionInfo.accountAutoOption")}</option>
														{oauthAccounts.accounts.map(account => (
															<option key={account.credentialId} value={String(account.credentialId)}>
																{account.label}
															</option>
														))}
													</select>
												)}
												{oauthAccounts.pinned && (
													<Button
														size="sm"
														variant="ghost"
														icon={<PinOff size={12} />}
														disabled={!sidecarReady || pinBusy || isStreaming}
														onClick={() => void updateAccountPin(null)}
													>
														{t("sessionInfo.unpinAccount")}
													</Button>
												)}
											</div>
										</div>
									)}
								</div>
							</section>
						)}
						<section>
							<div className="mb-1 flex items-center justify-between gap-2">
								<h3 className="flex items-center gap-1.5 text-omp-xxs font-semibold text-(--omp-dim)">
									<Sliders size={11} />
									{t("sessionInfo.sampling.title")}
								</h3>
								<span className="text-omp-xxs text-(--omp-dim)">{t("sessionInfo.sampling.hint")}</span>
							</div>
							<div className="divide-y divide-(--omp-border-muted) overflow-hidden rounded-md border border-(--omp-border-muted)">
								{(
									[
										{
											key: "temperature",
											label: "temperature",
											step: "0.1",
											min: "0",
											max: "2",
											placeholder: t("sessionInfo.sampling.modelDefault"),
										},
										{
											key: "topP",
											label: "top_p",
											step: "0.05",
											min: "0",
											max: "1",
											placeholder: t("sessionInfo.sampling.modelDefault"),
										},
										{
											key: "topK",
											label: "top_k",
											step: "1",
											min: "0",
											placeholder: t("sessionInfo.sampling.modelDefault"),
										},
									] as const
								).map(param => {
									const overridden = sampling?.overrides?.[param.key] !== undefined;
									return (
										<div key={param.key} className="flex items-center gap-2 px-2.5 py-1.5">
											<span className="w-24 shrink-0 font-mono text-omp-xs text-(--omp-muted)">
												{param.label}
											</span>
											{overridden && <Badge variant="info">{t("sessionInfo.sampling.overridden")}</Badge>}
											<div className="ml-auto flex items-center gap-1.5">
												<input
													type="number"
													step={param.step}
													min={param.min}
													max={"max" in param ? param.max : undefined}
													value={samplingDraft[param.key]}
													placeholder={param.placeholder}
													aria-label={param.label}
													disabled={!sidecarReady || samplingBusy !== null}
													className="h-7 w-24 rounded-md border border-(--omp-input-border) bg-(--omp-input-bg) px-2 font-mono text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
													onChange={e =>
														setSamplingDraft(prev => ({ ...prev, [param.key]: e.target.value }))
													}
													onKeyDown={e => {
														if (isImeKeyEvent(e)) return;
														if (e.key === "Enter") {
															e.preventDefault();
															void commitSampling(param.key, samplingDraft[param.key]);
														}
													}}
												/>
												<Button
													size="sm"
													variant="secondary"
													loading={samplingBusy === param.key}
													disabled={!sidecarReady || samplingBusy !== null}
													onClick={() => void commitSampling(param.key, samplingDraft[param.key])}
												>
													{t("common.apply")}
												</Button>
												<Button
													size="sm"
													variant="ghost"
													icon={<RotateCcw size={11} />}
													disabled={!sidecarReady || !overridden || samplingBusy !== null}
													title={t("sessionInfo.sampling.reset")}
													aria-label={t("sessionInfo.sampling.reset")}
													onClick={() => void commitSampling(param.key, null)}
												/>
											</div>
										</div>
									);
								})}
							</div>
						</section>
						<Section
							title={t("sessionInfo.section.messages")}
							rows={[
								{ label: t("sessionInfo.totalMessages"), value: String(stats.totalMessages) },
								{ label: t("sessionInfo.userTurns"), value: String(stats.userMessages) },
								{ label: t("sessionInfo.assistantTurns"), value: String(stats.assistantMessages) },
							]}
						/>
						<Section
							title={t("sessionInfo.section.tools")}
							rows={[
								{ label: t("sessionInfo.toolCalls"), value: String(stats.toolCalls) },
								{ label: t("sessionInfo.toolResults"), value: String(stats.toolResults) },
							]}
						/>
						<Section
							title={t("sessionInfo.section.tokens")}
							rows={[
								{ label: t("sessionInfo.input"), value: formatTokens(stats.tokens.input) },
								{ label: t("sessionInfo.output"), value: formatTokens(stats.tokens.output) },
								{ label: t("sessionInfo.reasoning"), value: formatTokens(stats.tokens.reasoning) },
								{ label: t("sessionInfo.cacheRead"), value: formatTokens(stats.tokens.cacheRead) },
								{ label: t("sessionInfo.cacheWrite"), value: formatTokens(stats.tokens.cacheWrite) },
								{ label: t("sessionInfo.total"), value: formatTokens(stats.tokens.total) },
								...(stats.tokensMissingCalls
									? [
											{
												label: t("sessionInfo.tokensMissingCalls"),
												value: stats.tokensMissingCalls.toLocaleString(getFormattingLocale()),
												tone: "warning" as const,
											},
										]
									: []),
							]}
						/>
						{cacheRows.length > 0 && <Section title={t("sessionInfo.section.promptCache")} rows={cacheRows} />}
						<Section
							title={t("sessionInfo.section.usage")}
							rows={[
								...copilotBillingRows(stats.premiumRequests, stats.aiu),
								{ label: t("sessionInfo.cost"), value: formatCost(stats.cost) },
								...(stats.credits
									? [
											{ label: t("sessionInfo.credits"), value: formatCredit(stats.credits.cost) },
											{
												label: t("sessionInfo.committedCredits"),
												value: formatCredit(stats.credits.committedCost),
											},
											{ label: t("sessionInfo.committedAcu"), value: formatCredit(stats.credits.acuCost) },
										]
									: []),
							]}
						/>
						{stats.routedModels && Object.keys(stats.routedModels).length > 0 && (
							<Section
								title={t("sessionInfo.section.routedModels")}
								rows={Object.entries(stats.routedModels)
									.sort(([aId, aCount], [bId, bCount]) => bCount - aCount || aId.localeCompare(bId))
									.map(([id, count]) => ({ label: id, value: String(count) }))}
							/>
						)}
						{(stats.contextUsage || contextBreakdown) && contextView && (
							<section>
								<h3 className="mb-1 text-omp-xxs font-semibold text-(--omp-dim)">
									{t("sessionInfo.contextWindow")}
								</h3>
								<div className="rounded-md border border-(--omp-border-muted) px-2.5 py-2">
									{contextBreakdown ? (
										<>
											<div className="mb-2 flex items-center justify-between text-omp-xs text-(--omp-muted)">
												<span>
													{contextView.capacityKnown
														? `${formatTokens(contextView.usedTokens)} / ${formatTokens(contextView.contextWindow)}`
														: formatTokens(contextView.usedTokens)}{" "}
													{t("sessionInfo.tokens")}
												</span>
												<span className="font-mono tabular-nums">
													{contextView.capacityKnown
														? formatPercent(contextView.percent, 1)
														: formatTokens(null)}
												</span>
											</div>
											<ContextBreakdown
												approximate
												boundaries={compactionBoundaries}
												segments={contextCategorySegments(contextBreakdown, { compact: true })}
												view={contextView}
											/>
										</>
									) : (
										<>
											<ProgressBar
												value={contextView.capacityKnown ? contextView.percent / 100 : 0}
												valueText={
													contextView.capacityKnown
														? formatPercent(contextView.percent, 1)
														: t("contextUsage.windowUnknown")
												}
											/>
											<div className="mt-1.5 flex items-center justify-between text-omp-xs text-(--omp-muted)">
												<span>
													{contextView.capacityKnown
														? `${formatTokens(contextView.usedTokens)} / ${formatTokens(contextView.contextWindow)}`
														: formatTokens(contextView.usedTokens)}{" "}
													{t("sessionInfo.tokens")}
												</span>
												<span className="font-mono tabular-nums">
													{contextView.capacityKnown
														? formatPercent(contextView.percent, 1)
														: formatTokens(null)}
												</span>
											</div>
										</>
									)}
								</div>
							</section>
						)}
					</div>
				)}
			</AsyncSection>
		</Modal>
	);
}
