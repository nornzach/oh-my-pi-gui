import { AlertTriangle, Check, Cloud, Container, Copy, Cpu, PlugZap, RefreshCw, Rocket, Trash2 } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type { BotHostMode } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, Spinner } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { RemoteDeployModal } from "./RemoteDeployModal";

export interface HostSettingsModalProps {
	open: boolean;
	onClose: () => void;
}

function extractPort(hostUrl: string | null): string {
	if (!hostUrl) return "4195";
	try {
		return new URL(hostUrl).port || "4195";
	} catch {
		return "4195";
	}
}

export function HostSettingsModal({ open, onClose }: HostSettingsModalProps) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const connection = useBotHostStore(s => s.connection);
	const hostVersion = useBotHostStore(s => s.hostVersion);
	const hasHostCapability = useBotHostStore(s => s.hasHostCapability);
	const savedRemoteHosts = useBotHostStore(s => s.savedRemoteHosts);
	const activePairingCode = useBotHostStore(s => s.activePairingCode);
	const connectionState = useBotHostStore(s => s.connectionState);
	const dockerStatus = useBotHostStore(s => s.dockerStatus);
	const dockerStarting = useBotHostStore(s => s.dockerStarting);
	const switchHostMode = useBotHostStore(s => s.switchHostMode);
	const connect = useBotHostStore(s => s.connect);
	const loadSavedRemoteHosts = useBotHostStore(s => s.loadSavedRemoteHosts);
	const connectSavedRemoteHost = useBotHostStore(s => s.connectSavedRemoteHost);
	const removeSavedRemoteHost = useBotHostStore(s => s.removeSavedRemoteHost);
	const disconnect = useBotHostStore(s => s.disconnect);
	const refreshDockerStatus = useBotHostStore(s => s.refreshDockerStatus);
	const startLocalDocker = useBotHostStore(s => s.startLocalDocker);
	const stopLocalDocker = useBotHostStore(s => s.stopLocalDocker);

	const [remoteUrl, setRemoteUrl] = useState(connection?.baseUrl ?? "");
	const [pairingCode, setPairingCode] = useState("");
	const [pairingError, setPairingError] = useState<string | null>(null);
	const [pairingBusy, setPairingBusy] = useState(false);
	const [copiedPairingCode, setCopiedPairingCode] = useState(false);
	const [deployModalOpen, setDeployModalOpen] = useState(false);
	const [removeHostTarget, setRemoveHostTarget] = useState<{ id: string; name: string } | null>(null);
	const [removingHost, setRemovingHost] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [dockerChecking, setDockerChecking] = useState(false);
	const [dockerStopping, setDockerStopping] = useState(false);
	const [dockerCheckFailed, setDockerCheckFailed] = useState(false);
	const copiedTimerRef = useRef<number | null>(null);
	const dockerCheckGenRef = useRef(0);

	useEffect(() => {
		return () => {
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
		};
	}, []);

	const runDockerCheck = useCallback(async () => {
		const gen = ++dockerCheckGenRef.current;
		setDockerChecking(true);
		setDockerCheckFailed(false);
		try {
			const status = await refreshDockerStatus();
			if (gen !== dockerCheckGenRef.current) return;
			if (!status) setDockerCheckFailed(true);
		} catch {
			if (gen !== dockerCheckGenRef.current) return;
			setDockerCheckFailed(true);
		} finally {
			if (gen === dockerCheckGenRef.current) setDockerChecking(false);
		}
	}, [refreshDockerStatus]);

	useEffect(() => {
		if (!open) {
			dockerCheckGenRef.current += 1;
			setDockerChecking(false);
			setDockerCheckFailed(false);
			setError(null);
			setPairingError(null);
			setPairingCode("");
			setRemoveHostTarget(null);
			return;
		}
		if (hostMode !== "local-docker") {
			dockerCheckGenRef.current += 1;
			setDockerChecking(false);
			setDockerCheckFailed(false);
		}
		if (hostMode === "remote") {
			void loadSavedRemoteHosts();
		} else if (hostMode === "local-docker") {
			void runDockerCheck();
		}
	}, [open, hostMode, loadSavedRemoteHosts, runDockerCheck]);

	useEffect(() => {
		if (connection?.baseUrl) setRemoteUrl(connection.baseUrl);
	}, [connection?.baseUrl]);

	const handleRemoteConnect = async (event: FormEvent) => {
		event.preventDefault();
		if (!remoteUrl.trim() || !pairingCode.trim() || pairingBusy) return;
		setPairingBusy(true);
		setPairingError(null);
		try {
			await connect(remoteUrl, pairingCode, "remote");
			setPairingCode("");
		} catch (err) {
			setPairingError(err instanceof Error ? err.message : String(err));
		} finally {
			setPairingBusy(false);
		}
	};

	const modeCards: Array<{ mode: BotHostMode; label: string; desc: string; icon: typeof Cpu }> = [
		{ mode: "local", label: t("bots.mode.local"), desc: t("bots.mode.localDesc"), icon: Cpu },
		{ mode: "local-docker", label: t("bots.mode.docker"), desc: t("bots.mode.dockerDesc"), icon: Container },
		{ mode: "remote", label: t("bots.mode.remote"), desc: t("bots.mode.remoteDesc"), icon: Cloud },
	];

	const modalBusy = pairingBusy || dockerStarting || dockerStopping || removingHost;

	const showLegacyHostBanner =
		hostMode !== "local" && connectionState === "connected" && !hasHostCapability("smart-auto");

	return (
		<>
			<Modal open={open} onClose={onClose} title={t("bots.hostSettings")} size="md">
				<div className="flex flex-col gap-3">
					{error && <BotActionError message={error} onDismiss={() => setError(null)} />}

					<div className="flex flex-col gap-1.5">
						{modeCards.map(item => {
							const Icon = item.icon;
							const active = hostMode === item.mode;
							return (
								<button
									key={item.mode}
									type="button"
									aria-pressed={active}
									disabled={modalBusy}
									onClick={() => {
										setError(null);
										setPairingError(null);
										void switchHostMode(item.mode).catch(err => setError(botErrorMessage(err)));
									}}
									className={cx(
										"flex items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-55",
										active
											? "border-(--omp-accent) bg-(--omp-accent-dim)"
											: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
									)}
								>
									<Icon
										size={15}
										className={cx("mt-0.5 shrink-0", active ? "text-(--omp-accent)" : "text-(--omp-muted)")}
									/>
									<div className="min-w-0 flex-1">
										<div className="text-omp-xs font-medium text-(--omp-text)">{item.label}</div>
										<div className="text-omp-xxs text-(--omp-muted)">{item.desc}</div>
									</div>
								</button>
							);
						})}
					</div>

					{showLegacyHostBanner && (
						<div className="flex items-start gap-2 rounded-xl border border-(--omp-warning)/40 bg-(--omp-warning-dim) p-2.5 text-omp-xxs">
							<AlertTriangle size={14} className="mt-0.5 shrink-0 text-(--omp-warning)" />
							<div className="min-w-0 flex-1 space-y-1.5">
								<div className="font-medium text-(--omp-text)">
									{t("bots.legacyHost.title", { version: hostVersion || "1" })}
								</div>
								<p className="leading-snug text-(--omp-text-secondary)">{t("bots.legacyHost.desc")}</p>
								{hostMode === "remote" && (
									<Button type="button" size="sm" variant="secondary" onClick={() => setDeployModalOpen(true)}>
										<Rocket size={11} className="mr-1" />
										{t("bots.legacyHost.upgrade")}
									</Button>
								)}
							</div>
						</div>
					)}

					{hostMode === "local-docker" && (
						<div className="omp-bot-surface-subtle p-3 text-omp-xs">
							<div className="flex items-center justify-between gap-2">
								<span className="font-medium text-(--omp-text)">{t("bots.dockerStatusTitle")}</span>
								<button
									type="button"
									aria-label={t("common.refresh")}
									title={t("common.refresh")}
									disabled={dockerChecking || modalBusy}
									onClick={() => void runDockerCheck()}
									className="text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
								>
									<RefreshCw size={12} className={dockerChecking ? "animate-spin" : undefined} />
								</button>
							</div>
							<div className="mt-1.5 text-omp-xxs text-(--omp-muted)">
								{dockerChecking && !dockerStatus
									? t("bots.dockerChecking")
									: dockerCheckFailed
										? t("bots.dockerMissing")
										: dockerStatus
											? dockerStatus.available
												? dockerStatus.running
													? t("bots.dockerRunning", { port: extractPort(dockerStatus.hostUrl) })
													: t("bots.dockerStopped")
												: dockerStatus.error || t("bots.dockerMissing")
											: t("bots.dockerChecking")}
							</div>
							{dockerStatus?.pairingCode && !dockerCheckFailed && (
								<div className="mt-1 font-mono text-omp-xxs text-(--omp-text)">
									{t("bots.pairingCode")}: {dockerStatus.pairingCode}
								</div>
							)}
							<div className="mt-2.5 flex items-center gap-2">
								{dockerStatus?.running && !dockerCheckFailed ? (
									<Button
										size="sm"
										variant="secondary"
										disabled={modalBusy}
										onClick={() => {
											setError(null);
											setDockerStopping(true);
											void stopLocalDocker()
												.catch(err => setError(botErrorMessage(err)))
												.finally(() => setDockerStopping(false));
										}}
									>
										{dockerStopping && <Spinner size="sm" className="mr-1.5" />}
										{t("bots.dockerStop")}
									</Button>
								) : (
									<Button
										size="sm"
										variant="primary"
										disabled={modalBusy || dockerChecking || dockerCheckFailed || !dockerStatus?.available}
										onClick={() => {
											setError(null);
											void startLocalDocker().catch(err => setError(botErrorMessage(err)));
										}}
									>
										{dockerStarting && <Spinner size="sm" className="mr-1.5" />}
										{t("bots.dockerStart")}
									</Button>
								)}
							</div>
						</div>
					)}

					{hostMode === "remote" && (
						<div className="flex flex-col gap-3">
							<div className="omp-bot-surface-subtle flex flex-wrap items-center justify-between gap-2 p-2.5">
								<div className="min-w-0 flex-1">
									<div className="text-omp-xs font-medium text-(--omp-text)">
										{t("bots.remoteDeploy.ctaTitle")}
									</div>
									<div className="text-omp-xxs text-(--omp-muted)">{t("bots.remoteDeploy.ctaDesc")}</div>
								</div>
								<Button
									type="button"
									size="sm"
									variant="secondary"
									className="shrink-0"
									onClick={() => setDeployModalOpen(true)}
								>
									<Rocket size={12} className="mr-1" />
									{t("bots.remoteDeploy.openWizard")}
								</Button>
							</div>

							{savedRemoteHosts.length > 0 && (
								<div className="omp-bot-surface-subtle flex flex-col gap-1.5 p-2.5">
									<div className="text-omp-xxs font-medium text-(--omp-text-secondary)">
										{t("bots.savedHostsTitle")}
									</div>
									<div className="flex flex-col gap-1.5">
										{savedRemoteHosts.map(item => {
											const isActive =
												connectionState === "connected" &&
												connection?.baseUrl.replace(/\/+$/, "") === item.baseUrl.replace(/\/+$/, "");
											return (
												<div
													key={item.id}
													className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1.5"
												>
													<div className="min-w-0 flex-1">
														<div className="flex items-center gap-1.5 text-omp-xs font-medium text-(--omp-text)">
															<span
																aria-hidden="true"
																className={cx(
																	"size-1.5 shrink-0 rounded-full",
																	isActive ? "bg-(--omp-success)" : "bg-(--omp-dim)",
																)}
															/>
															<span className="truncate">{item.name}</span>
														</div>
														<div className="truncate font-mono text-omp-xxs text-(--omp-muted)">
															{item.baseUrl}
														</div>
													</div>
													<div className="flex shrink-0 items-center gap-1">
														{!isActive && (
															<Button
																type="button"
																size="sm"
																variant="secondary"
																disabled={pairingBusy}
																onClick={() => {
																	setRemoteUrl(item.baseUrl);
																	if (item.needsRepair) {
																		setPairingError(t("bots.savedHostRepairHint"));
																		return;
																	}
																	setPairingBusy(true);
																	setPairingError(null);
																	void connectSavedRemoteHost(item.id)
																		.catch(err => setPairingError(botErrorMessage(err)))
																		.finally(() => setPairingBusy(false));
																}}
															>
																{item.needsRepair ? t("bots.savedHostRepair") : t("bots.connect")}
															</Button>
														)}
														<button
															type="button"
															aria-label={t("common.delete")}
															title={t("common.delete")}
															disabled={pairingBusy}
															onClick={() => setRemoveHostTarget({ id: item.id, name: item.name })}
															className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-error)"
														>
															<Trash2 size={12} />
														</button>
													</div>
												</div>
											);
										})}
									</div>
								</div>
							)}

							{connection && connectionState === "connected" && (
								<div className="omp-bot-surface-subtle flex flex-col gap-2 p-2.5">
									<div className="flex items-center justify-between gap-2 text-omp-xs">
										<span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-(--omp-text)">
											<span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-(--omp-success)" />
											<span className="truncate">{t("bots.remotePaired")}</span>
										</span>
										<span className="truncate font-mono text-omp-xxs text-(--omp-muted)">
											{connection.baseUrl}
										</span>
									</div>
									{activePairingCode && (
										<div className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1.5">
											<div className="min-w-0">
												<div className="text-omp-xxs text-(--omp-muted)">
													{t("bots.currentPairingCode")}
												</div>
												<div className="font-mono text-omp-sm font-semibold tracking-widest text-(--omp-text)">
													{activePairingCode}
												</div>
											</div>
											<Button
												type="button"
												size="sm"
												variant="ghost"
												onClick={() => {
													if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
														void navigator.clipboard.writeText(activePairingCode).then(() => {
															setCopiedPairingCode(true);
															if (copiedTimerRef.current !== null) {
																window.clearTimeout(copiedTimerRef.current);
															}
															copiedTimerRef.current = window.setTimeout(
																() => setCopiedPairingCode(false),
																1800,
															);
														});
													}
												}}
											>
												{copiedPairingCode ? (
													<Check size={12} className="mr-1 text-(--omp-success)" />
												) : (
													<Copy size={12} className="mr-1" />
												)}
												{copiedPairingCode ? t("bots.remoteDeploy.copied") : t("bots.copyPairingCode")}
											</Button>
										</div>
									)}
								</div>
							)}

							<form className="flex flex-col gap-2" onSubmit={event => void handleRemoteConnect(event)}>
								<Input
									compact
									label={t("bots.hostUrl")}
									value={remoteUrl}
									onChange={event => setRemoteUrl(event.target.value)}
									placeholder="https://bots.example.com"
								/>
								<Input
									compact
									label={t("bots.pairingCode")}
									value={pairingCode}
									onChange={event => setPairingCode(event.target.value)}
									placeholder="ABCD-1234"
								/>
								{pairingError && <div className="text-omp-xxs text-(--omp-error)">{pairingError}</div>}
								<div className="flex items-center justify-between gap-2 pt-1">
									{connection && (
										<Button type="button" size="sm" variant="ghost" disabled={modalBusy} onClick={disconnect}>
											{t("bots.disconnect")}
										</Button>
									)}
									<Button
										type="submit"
										size="sm"
										variant="primary"
										className="ml-auto"
										disabled={modalBusy || !remoteUrl.trim() || !pairingCode.trim()}
									>
										<PlugZap size={12} className="mr-1" />
										{connectionState === "connected" ? t("bots.reconnect") : t("bots.connect")}
									</Button>
								</div>
							</form>
						</div>
					)}
				</div>
			</Modal>

			{removeHostTarget && (
				<ConfirmDialog
					open
					busy={removingHost}
					onCancel={() => {
						if (!removingHost) setRemoveHostTarget(null);
					}}
					onConfirm={() => {
						const targetId = removeHostTarget.id;
						setRemovingHost(true);
						setError(null);
						void removeSavedRemoteHost(targetId)
							.then(() => setRemoveHostTarget(null))
							.catch(err => {
								setRemoveHostTarget(null);
								setError(botErrorMessage(err));
							})
							.finally(() => setRemovingHost(false));
					}}
					title={t("common.delete")}
					message={t("bots.removeSavedHostConfirm", { name: removeHostTarget.name })}
					confirmLabel={t("common.delete")}
					cancelLabel={t("common.cancel")}
				/>
			)}

			<RemoteDeployModal
				open={deployModalOpen}
				onClose={() => setDeployModalOpen(false)}
				onDeployed={deployedUrl => setRemoteUrl(deployedUrl)}
			/>
		</>
	);
}
