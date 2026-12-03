import { Check, ChevronDown, ChevronRight, Cloud, Copy, Server, Shield, Terminal } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import type { RemoteExposureMode } from "../../../shared/bot-protocol";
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

export function RemoteDeployModal({ open, onClose, onDeployed }: RemoteDeployModalProps) {
	const t = useT();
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
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [showLogs, setShowLogs] = useState(true);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) {
			setError(null);
			setCopied(false);
			resetRemoteDeploy();
		}
	}, [open, resetRemoteDeploy]);

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (!host.trim() || !username.trim() || remoteDeploying) return;
		setError(null);
		try {
			const parsedPort = Number.parseInt(port.trim() || "22", 10);
			if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
				setError("SSH port must be between 1 and 65535.");
				return;
			}
			const result = await deployRemoteHost({
				host: host.trim(),
				port: parsedPort,
				username: username.trim(),
				identityFile: identityFile.trim() || undefined,
				exposureMode,
				tunnelToken: exposureMode === "cloudflare-tunnel" ? tunnelToken.trim() || undefined : undefined,
				publicUrl: publicUrl.trim() || undefined,
			});
			onDeployed?.(result.hostUrl);
			onClose();
		} catch (cause) {
			setError(botErrorMessage(cause));
		}
	};

	const handleCopyManual = () => {
		const cmd = `curl -fsSL ${MANUAL_INSTALL_URL} | bash -s -- --mode ${exposureMode}`;
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			void navigator.clipboard.writeText(cmd).then(() => {
				setCopied(true);
				setTimeout(() => setCopied(false), 1800);
			});
		}
	};

	return (
		<Modal
			open={open}
			onClose={() => {
				if (!remoteDeploying) onClose();
			}}
			title={t("bots.remoteDeploy.title")}
			size="md"
		>
			<form className="flex flex-col gap-3.5" onSubmit={event => void handleSubmit(event)}>
				<p className="text-omp-xs leading-relaxed text-(--omp-muted)">{t("bots.remoteDeploy.subtitle")}</p>

				<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
					<label className="flex flex-col gap-1 text-omp-xxs sm:col-span-2">
						<span className="font-medium text-(--omp-text-secondary)">{t("bots.remoteDeploy.host")}</span>
						<Input
							autoFocus
							disabled={remoteDeploying}
							value={host}
							onChange={event => setHost(event.target.value)}
							placeholder="203.0.113.10 or vps.example.com"
						/>
					</label>
					<label className="flex flex-col gap-1 text-omp-xxs">
						<span className="font-medium text-(--omp-text-secondary)">{t("bots.remoteDeploy.port")}</span>
						<Input
							disabled={remoteDeploying}
							value={port}
							onChange={event => setPort(event.target.value)}
							placeholder="22"
						/>
					</label>
				</div>

				<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
					<label className="flex flex-col gap-1 text-omp-xxs">
						<span className="font-medium text-(--omp-text-secondary)">{t("bots.remoteDeploy.username")}</span>
						<Input
							disabled={remoteDeploying}
							value={username}
							onChange={event => setUsername(event.target.value)}
							placeholder="root"
						/>
					</label>
					<label className="flex flex-col gap-1 text-omp-xxs">
						<span className="font-medium text-(--omp-text-secondary)">{t("bots.remoteDeploy.identityFile")}</span>
						<Input
							disabled={remoteDeploying}
							value={identityFile}
							onChange={event => setIdentityFile(event.target.value)}
							placeholder={t("bots.remoteDeploy.identityPlaceholder")}
						/>
					</label>
				</div>

				{/* Exposure mode selection */}
				<div className="flex flex-col gap-1.5">
					<span className="text-omp-xxs font-medium text-(--omp-text-secondary)">
						{t("bots.remoteDeploy.exposure")}
					</span>
					<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
						<button
							type="button"
							disabled={remoteDeploying}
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
							disabled={remoteDeploying}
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

				{/* Optional advanced settings */}
				<div>
					<button
						type="button"
						onClick={() => setShowAdvanced(prev => !prev)}
						className="inline-flex items-center gap-1 text-omp-xxs font-medium text-(--omp-muted) hover:text-(--omp-text)"
					>
						{showAdvanced ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
						{t("bots.remoteDeploy.advanced")}
					</button>
					{showAdvanced && (
						<div className="omp-bot-surface-subtle mt-2 flex flex-col gap-2 p-2.5">
							{exposureMode === "cloudflare-tunnel" && (
								<label className="flex flex-col gap-1 text-omp-xxs">
									<span className="text-(--omp-muted)">{t("bots.remoteDeploy.tunnelToken")}</span>
									<Input
										disabled={remoteDeploying}
										value={tunnelToken}
										onChange={event => setTunnelToken(event.target.value)}
										placeholder={t("bots.remoteDeploy.tunnelTokenPlaceholder")}
									/>
								</label>
							)}
							<label className="flex flex-col gap-1 text-omp-xxs">
								<span className="text-(--omp-muted)">{t("bots.remoteDeploy.publicUrl")}</span>
								<Input
									disabled={remoteDeploying}
									value={publicUrl}
									onChange={event => setPublicUrl(event.target.value)}
									placeholder="https://bots.example.com"
								/>
							</label>
						</div>
					)}
				</div>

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

				<div className="flex items-center justify-end gap-2 pt-1">
					{remoteDeploying ? (
						<Button type="button" size="sm" variant="danger" onClick={() => void cancelRemoteDeploy()}>
							{t("common.cancel")}
						</Button>
					) : (
						<>
							<Button type="button" size="sm" variant="ghost" onClick={onClose}>
								{t("common.cancel")}
							</Button>
							<Button type="submit" size="sm" variant="primary" disabled={!host.trim() || !username.trim()}>
								{t("bots.remoteDeploy.start")}
							</Button>
						</>
					)}
				</div>
			</form>
		</Modal>
	);
}
