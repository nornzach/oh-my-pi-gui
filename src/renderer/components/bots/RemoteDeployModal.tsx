import {
	AlertTriangle,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Cloud,
	Copy,
	RefreshCw,
	Server,
	Shield,
	ShieldCheck,
	Terminal,
	XCircle,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { RemoteDeployRequest, RemoteExposureMode, RemotePreflightCheckId } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, Input, Modal, Spinner } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";

export interface RemoteDeployModalProps {
	open: boolean;
	onClose: () => void;
	onDeployed?: (hostUrl: string) => void;
}

const MANUAL_INSTALL_URL = "https://raw.githubusercontent.com/nornzach/oh-my-pi-gui/main/scripts/install-bot-host.sh";

const CHECK_TITLE_KEYS: Record<
	RemotePreflightCheckId,
	| "bots.remoteDeploy.check.ssh"
	| "bots.remoteDeploy.check.os"
	| "bots.remoteDeploy.check.docker"
	| "bots.remoteDeploy.check.permissions"
	| "bots.remoteDeploy.check.resources"
	| "bots.remoteDeploy.check.port"
	| "bots.remoteDeploy.check.network"
> = {
	ssh: "bots.remoteDeploy.check.ssh",
	os: "bots.remoteDeploy.check.os",
	docker: "bots.remoteDeploy.check.docker",
	permissions: "bots.remoteDeploy.check.permissions",
	resources: "bots.remoteDeploy.check.resources",
	port: "bots.remoteDeploy.check.port",
	network: "bots.remoteDeploy.check.network",
};

export function RemoteDeployModal({ open, onClose, onDeployed }: RemoteDeployModalProps) {
	const t = useT();
	const fieldId = useId();
	const remotePreflighting = useBotHostStore(s => s.remotePreflighting);
	const remotePreflightReport = useBotHostStore(s => s.remotePreflightReport);
	const preflightRemoteHost = useBotHostStore(s => s.preflightRemoteHost);
	const remoteDeploying = useBotHostStore(s => s.remoteDeploying);
	const progress = useBotHostStore(s => s.remoteDeployProgress);
	const logs = useBotHostStore(s => s.remoteDeployLogs);
	const deployRemoteHost = useBotHostStore(s => s.deployRemoteHost);
	const cancelRemoteDeploy = useBotHostStore(s => s.cancelRemoteDeploy);
	const resetRemoteDeploy = useBotHostStore(s => s.resetRemoteDeploy);

	const [host, setHost] = useState("");
	const [port, setPort] = useState("22");
	const [username, setUsername] = useState("root");
	const [identityFile, setIdentityFile] = useState("");
	const [exposureMode, setExposureMode] = useState<RemoteExposureMode>("cloudflare-tunnel");
	const [tunnelToken, setTunnelToken] = useState("");
	const [publicUrl, setPublicUrl] = useState("");
	const [hostPort, setHostPort] = useState("");
	const [syncAuth, setSyncAuth] = useState(true);
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [showLogs, setShowLogs] = useState(true);
	const [copied, setCopied] = useState(false);
	const [copiedFixId, setCopiedFixId] = useState<string | null>(null);
	const copiedTimerRef = useRef<number | null>(null);
	const copiedFixTimerRef = useRef<number | null>(null);

	useEffect(() => {
		return () => {
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
			if (copiedFixTimerRef.current !== null) window.clearTimeout(copiedFixTimerRef.current);
		};
	}, []);
	const [checkedFingerprint, setCheckedFingerprint] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const busy = remoteDeploying || remotePreflighting;

	const currentFingerprint = JSON.stringify({
		host: host.trim(),
		port: port.trim() || "22",
		username: username.trim(),
		identityFile: identityFile.trim(),
		exposureMode,
		tunnelToken: exposureMode === "cloudflare-tunnel" ? tunnelToken.trim() : "",
		publicUrl: publicUrl.trim(),
		hostPort: hostPort.trim(),
	});

	const preflightIsCurrent =
		remotePreflightReport !== null && (checkedFingerprint === null || checkedFingerprint === currentFingerprint);
	const preflightStale =
		remotePreflightReport !== null && checkedFingerprint !== null && checkedFingerprint !== currentFingerprint;
	const blockedByPreflight = preflightIsCurrent && remotePreflightReport !== null && !remotePreflightReport.ok;

	useEffect(() => {
		if (!open) {
			setError(null);
			setCopied(false);
			setCopiedFixId(null);
			setCheckedFingerprint(null);
			resetRemoteDeploy();
		}
	}, [open, resetRemoteDeploy]);

	const buildRequest = (): RemoteDeployRequest | null => {
		const parsedPort = Number.parseInt(port.trim() || "22", 10);
		if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
			setError(t("bots.remoteDeploy.invalidSshPort"));
			return null;
		}
		let parsedHostPort: number | undefined;
		if (hostPort.trim()) {
			const candidate = Number.parseInt(hostPort.trim(), 10);
			if (!Number.isInteger(candidate) || candidate < 1 || candidate > 65535) {
				setError(t("bots.remoteDeploy.invalidHostPort"));
				return null;
			}
			parsedHostPort = candidate;
		}
		return {
			host: host.trim(),
			port: parsedPort,
			username: username.trim(),
			identityFile: identityFile.trim() || undefined,
			exposureMode,
			tunnelToken: exposureMode === "cloudflare-tunnel" ? tunnelToken.trim() || undefined : undefined,
			publicUrl: publicUrl.trim() || undefined,
			hostPort: parsedHostPort,
			syncAuth,
		};
	};

	const handlePreflight = async () => {
		if (!host.trim() || !username.trim() || busy) return;
		setError(null);
		const request = buildRequest();
		if (!request) return;
		try {
			await preflightRemoteHost(request);
			setCheckedFingerprint(currentFingerprint);
		} catch (cause) {
			setError(botErrorMessage(cause));
		}
	};

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (!host.trim() || !username.trim() || busy || blockedByPreflight) return;
		setError(null);
		const request = buildRequest();
		if (!request) return;
		try {
			const result = await deployRemoteHost(request);
			onDeployed?.(result.hostUrl);
			onClose();
		} catch (cause) {
			setError(botErrorMessage(cause));
		}
	};

	const handleCopyManual = () => {
		const bindArg = hostPort.trim()
			? ` --bind ${exposureMode === "direct" ? "0.0.0.0" : "127.0.0.1"}:${hostPort.trim()}`
			: "";
		const cmd = `curl -fsSL ${MANUAL_INSTALL_URL} | bash -s -- --mode ${exposureMode}${bindArg}`;
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			void navigator.clipboard.writeText(cmd).then(() => {
				setCopied(true);
				if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
				copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
			});
		}
	};

	const handleCopyFix = (id: string, text: string) => {
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			void navigator.clipboard.writeText(text).then(() => {
				setCopiedFixId(id);
				if (copiedFixTimerRef.current !== null) window.clearTimeout(copiedFixTimerRef.current);
				copiedFixTimerRef.current = window.setTimeout(
					() => setCopiedFixId(prev => (prev === id ? null : prev)),
					1800,
				);
			});
		}
	};

	return (
		<Modal
			open={open}
			onClose={() => {
				if (!busy) onClose();
			}}
			title={t("bots.remoteDeploy.title")}
			size="md"
		>
			<form className="flex flex-col gap-3.5" onSubmit={event => void handleSubmit(event)}>
				<p className="text-omp-xs leading-relaxed text-(--omp-muted)">{t("bots.remoteDeploy.subtitle")}</p>

				<div className="omp-bot-surface-subtle flex items-center gap-2 px-3 py-2 text-omp-xxs text-(--omp-text-secondary)">
					<ShieldCheck size={13} className="shrink-0 text-(--omp-accent)" />
					<span>{t("bots.remoteDeploy.dockerRequirement")}</span>
				</div>

				<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
					<div className="flex flex-col gap-1 text-omp-xxs sm:col-span-2">
						<label htmlFor={`${fieldId}-host`} className="font-medium text-(--omp-text-secondary)">
							{t("bots.remoteDeploy.host")}
						</label>
						<Input
							id={`${fieldId}-host`}
							autoFocus
							disabled={busy}
							value={host}
							onChange={event => setHost(event.target.value)}
							placeholder="203.0.113.10 or vps.example.com"
						/>
					</div>
					<div className="flex flex-col gap-1 text-omp-xxs">
						<label htmlFor={`${fieldId}-port`} className="font-medium text-(--omp-text-secondary)">
							{t("bots.remoteDeploy.port")}
						</label>
						<Input
							id={`${fieldId}-port`}
							disabled={busy}
							value={port}
							onChange={event => setPort(event.target.value)}
							placeholder="22"
						/>
					</div>
				</div>

				<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
					<div className="flex flex-col gap-1 text-omp-xxs">
						<label htmlFor={`${fieldId}-username`} className="font-medium text-(--omp-text-secondary)">
							{t("bots.remoteDeploy.username")}
						</label>
						<Input
							id={`${fieldId}-username`}
							disabled={busy}
							value={username}
							onChange={event => setUsername(event.target.value)}
							placeholder="root"
						/>
					</div>
					<div className="flex flex-col gap-1 text-omp-xxs">
						<label htmlFor={`${fieldId}-identity`} className="font-medium text-(--omp-text-secondary)">
							{t("bots.remoteDeploy.identityFile")}
						</label>
						<Input
							id={`${fieldId}-identity`}
							disabled={busy}
							value={identityFile}
							onChange={event => setIdentityFile(event.target.value)}
							placeholder={t("bots.remoteDeploy.identityPlaceholder")}
						/>
					</div>
				</div>

				{/* Exposure mode selection */}
				<div className="flex flex-col gap-1.5">
					<span className="text-omp-xxs font-medium text-(--omp-text-secondary)">
						{t("bots.remoteDeploy.exposure")}
					</span>
					<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
						<button
							type="button"
							disabled={busy}
							aria-pressed={exposureMode === "cloudflare-tunnel"}
							onClick={() => setExposureMode("cloudflare-tunnel")}
							className={cx(
								"flex items-start gap-2 rounded-xl border p-2.5 text-left transition-colors",
								exposureMode === "cloudflare-tunnel"
									? "border-(--omp-accent) bg-(--omp-accent-dim)"
									: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
							)}
						>
							<Cloud
								size={14}
								className={cx(
									"mt-0.5 shrink-0",
									exposureMode === "cloudflare-tunnel" ? "text-(--omp-accent)" : "text-(--omp-muted)",
								)}
							/>
							<div className="min-w-0">
								<div className="text-omp-xs font-medium text-(--omp-text)">
									{t("bots.remoteDeploy.tunnelMode")}
								</div>
								<div className="mt-0.5 text-omp-xxs text-(--omp-muted)">
									{t("bots.remoteDeploy.tunnelDesc")}
								</div>
							</div>
						</button>

						<button
							type="button"
							disabled={busy}
							aria-pressed={exposureMode === "direct"}
							onClick={() => setExposureMode("direct")}
							className={cx(
								"flex items-start gap-2 rounded-xl border p-2.5 text-left transition-colors",
								exposureMode === "direct"
									? "border-(--omp-accent) bg-(--omp-accent-dim)"
									: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
							)}
						>
							<Server
								size={14}
								className={cx(
									"mt-0.5 shrink-0",
									exposureMode === "direct" ? "text-(--omp-accent)" : "text-(--omp-muted)",
								)}
							/>
							<div className="min-w-0">
								<div className="text-omp-xs font-medium text-(--omp-text)">
									{t("bots.remoteDeploy.directMode")}
								</div>
								<div className="mt-0.5 text-omp-xxs text-(--omp-muted)">
									{t("bots.remoteDeploy.directDesc")}
								</div>
							</div>
						</button>
					</div>
				</div>

				{/* Model auth sync option */}
				<label className="omp-bot-surface-subtle flex cursor-pointer items-start gap-2.5 px-3 py-2 text-omp-xxs">
					<input
						type="checkbox"
						checked={syncAuth}
						disabled={busy}
						onChange={event => setSyncAuth(event.target.checked)}
						className="mt-0.5 accent-(--omp-accent)"
					/>
					<div className="min-w-0">
						<div className="font-medium text-(--omp-text)">{t("bots.remoteDeploy.syncAuth")}</div>
						<div className="text-(--omp-muted)">{t("bots.remoteDeploy.syncAuthHint")}</div>
					</div>
				</label>

				{/* Optional advanced settings */}
				<div>
					<button
						type="button"
						aria-expanded={showAdvanced}
						onClick={() => setShowAdvanced(prev => !prev)}
						className="inline-flex items-center gap-1 text-omp-xxs font-medium text-(--omp-muted) hover:text-(--omp-text)"
					>
						{showAdvanced ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
						{t("bots.remoteDeploy.advanced")}
					</button>
					{showAdvanced && (
						<div className="omp-bot-surface-subtle mt-2 flex flex-col gap-2 p-2.5">
							{exposureMode === "cloudflare-tunnel" && (
								<div className="flex flex-col gap-1 text-omp-xxs">
									<label htmlFor={`${fieldId}-tunnel-token`} className="text-(--omp-muted)">
										{t("bots.remoteDeploy.tunnelToken")}
									</label>
									<Input
										id={`${fieldId}-tunnel-token`}
										disabled={busy}
										value={tunnelToken}
										onChange={event => setTunnelToken(event.target.value)}
										placeholder={t("bots.remoteDeploy.tunnelTokenPlaceholder")}
									/>
								</div>
							)}
							<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
								<div className="flex flex-col gap-1 text-omp-xxs sm:col-span-2">
									<label htmlFor={`${fieldId}-public-url`} className="text-(--omp-muted)">
										{t("bots.remoteDeploy.publicUrl")}
									</label>
									<Input
										id={`${fieldId}-public-url`}
										disabled={busy}
										value={publicUrl}
										onChange={event => setPublicUrl(event.target.value)}
										placeholder="https://bots.example.com"
									/>
								</div>
								<div className="flex flex-col gap-1 text-omp-xxs">
									<label htmlFor={`${fieldId}-host-port`} className="text-(--omp-muted)">
										{t("bots.remoteDeploy.hostPort")}
									</label>
									<Input
										id={`${fieldId}-host-port`}
										disabled={busy}
										value={hostPort}
										onChange={event => setHostPort(event.target.value)}
										placeholder="8080"
									/>
								</div>
							</div>
						</div>
					)}
				</div>

				{/* Preflight checklist report */}
				{(remotePreflighting || remotePreflightReport) && (
					<div className="omp-bot-surface-subtle flex flex-col gap-2 p-3">
						{remotePreflighting ? (
							<div className="flex items-center gap-2 text-omp-xs font-medium text-(--omp-text)">
								<Spinner size="sm" />
								<span>{t("bots.remoteDeploy.checkingEnv")}</span>
							</div>
						) : (
							remotePreflightReport && (
								<>
									<div className="flex items-center justify-between gap-2">
										<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-medium">
											{remotePreflightReport.ok ? (
												<CheckCircle2 size={14} className="shrink-0 text-(--omp-success)" />
											) : (
												<XCircle size={14} className="shrink-0 text-(--omp-error)" />
											)}
											<span
												className={cx(
													"truncate",
													remotePreflightReport.ok ? "text-(--omp-text)" : "text-(--omp-error)",
												)}
											>
												{remotePreflightReport.ok
													? t("bots.remoteDeploy.preflightReady")
													: t("bots.remoteDeploy.preflightBlocked")}
											</span>
										</div>
										<Button
											type="button"
											size="sm"
											variant="ghost"
											disabled={busy || !host.trim() || !username.trim()}
											onClick={() => void handlePreflight()}
										>
											<RefreshCw size={11} className="mr-1" />
											{t("bots.remoteDeploy.recheckEnv")}
										</Button>
									</div>

									{preflightStale && (
										<div className="flex items-center gap-1.5 text-omp-xxs text-(--omp-warning)">
											<AlertTriangle size={12} className="shrink-0" />
											<span>{t("bots.remoteDeploy.preflightStale")}</span>
										</div>
									)}

									<div className="flex flex-col gap-1.5">
										{remotePreflightReport.checks.map(check => (
											<div
												key={check.id}
												className="flex flex-col gap-1 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2"
											>
												<div className="flex items-start gap-2">
													{check.status === "pass" ? (
														<CheckCircle2 size={13} className="mt-0.5 shrink-0 text-(--omp-success)" />
													) : check.status === "warn" ? (
														<AlertTriangle size={13} className="mt-0.5 shrink-0 text-(--omp-warning)" />
													) : (
														<XCircle size={13} className="mt-0.5 shrink-0 text-(--omp-error)" />
													)}
													<div className="min-w-0 flex-1">
														<div className="text-omp-xxs font-medium text-(--omp-text)">
															{t(CHECK_TITLE_KEYS[check.id])}
														</div>
														<div className="text-omp-xxs leading-relaxed text-(--omp-muted)">
															{check.detail}
														</div>
													</div>
												</div>
												{check.remediation && (
													<div className="ml-5 flex items-center justify-between gap-2 rounded-md border border-(--omp-border-muted) px-2 py-1 text-omp-xxs text-(--omp-text-secondary)">
														<span className="min-w-0 break-all font-mono">{check.remediation}</span>
														<button
															type="button"
															onClick={() => handleCopyFix(check.id, check.remediation ?? "")}
															className="inline-flex shrink-0 items-center gap-1 text-omp-xxs text-(--omp-accent) hover:underline"
														>
															{copiedFixId === check.id ? <Check size={11} /> : <Copy size={11} />}
															<span>
																{copiedFixId === check.id
																	? t("bots.remoteDeploy.copied")
																	: t("bots.remoteDeploy.copyFix")}
															</span>
														</button>
													</div>
												)}
											</div>
										))}
									</div>
								</>
							)
						)}
					</div>
				)}

				{/* Live progress + logs */}
				{(remoteDeploying || progress) && (
					<div className="omp-bot-surface-subtle flex flex-col gap-2 p-3">
						<div className="flex items-center justify-between gap-2 text-omp-xs">
							<span className="inline-flex items-center gap-1.5 font-medium text-(--omp-text)">
								{remoteDeploying && <Spinner size="sm" />}
								<span>{progress?.message ?? t("bots.remoteDeploy.running")}</span>
							</span>
							<span className="tabular-nums text-omp-xxs text-(--omp-muted)">{progress?.percent ?? 0}%</span>
						</div>
						<div className="h-1.5 w-full overflow-hidden rounded-full bg-(--omp-input-bg)">
							<div
								className="h-full rounded-full bg-(--omp-accent) transition-all duration-300"
								style={{ width: `${progress?.percent ?? 5}%` }}
							/>
						</div>
						{logs.length > 0 && (
							<div>
								<button
									type="button"
									aria-expanded={showLogs}
									onClick={() => setShowLogs(prev => !prev)}
									className="inline-flex items-center gap-1 text-omp-xxs text-(--omp-muted) hover:text-(--omp-text)"
								>
									<Terminal size={11} />
									<span>{t("bots.remoteDeploy.logs")}</span>
								</button>
								{showLogs && (
									<pre className="mt-1.5 max-h-36 overflow-auto rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) p-2 font-mono text-omp-xxs leading-relaxed text-(--omp-text-secondary)">
										{logs.join("\n")}
									</pre>
								)}
							</div>
						)}
					</div>
				)}

				<BotActionError message={error} onDismiss={() => setError(null)} />

				{/* Manual one-liner fallback */}
				<div className="omp-bot-surface-subtle flex items-center justify-between gap-2 px-3 py-2 text-omp-xxs text-(--omp-muted)">
					<span className="inline-flex items-center gap-1.5 truncate">
						<Shield size={12} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate">{t("bots.remoteDeploy.manualHint")}</span>
					</span>
					<Button type="button" size="sm" variant="ghost" onClick={handleCopyManual}>
						{copied ? (
							<Check size={12} className="mr-1 text-(--omp-success)" />
						) : (
							<Copy size={12} className="mr-1" />
						)}
						{copied ? t("bots.remoteDeploy.copied") : t("bots.remoteDeploy.copyCommand")}
					</Button>
				</div>

				<div className="flex items-center justify-between gap-2 pt-1">
					<Button
						type="button"
						size="sm"
						variant="secondary"
						disabled={busy || !host.trim() || !username.trim()}
						onClick={() => void handlePreflight()}
					>
						{remotePreflighting ? <Spinner size="sm" /> : <ShieldCheck size={12} className="mr-1" />}
						<span>{t("bots.remoteDeploy.checkEnv")}</span>
					</Button>

					<div className="flex items-center gap-2">
						{remoteDeploying ? (
							<Button type="button" size="sm" variant="danger" onClick={() => void cancelRemoteDeploy()}>
								{t("common.cancel")}
							</Button>
						) : (
							<>
								<Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={remotePreflighting}>
									{t("common.cancel")}
								</Button>
								<Button
									type="submit"
									size="sm"
									variant="primary"
									disabled={busy || !host.trim() || !username.trim() || blockedByPreflight}
								>
									{t("bots.remoteDeploy.start")}
								</Button>
							</>
						)}
					</div>
				</div>
			</form>
		</Modal>
	);
}
