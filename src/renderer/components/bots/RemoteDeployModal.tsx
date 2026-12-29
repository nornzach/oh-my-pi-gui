import {
	AlertTriangle,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Cloud,
	Container,
	Copy,
	Cpu,
	RefreshCw,
	Save,
	Server,
	Shield,
	Sparkles,
	Terminal,
	XCircle,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type {
	RemoteDeployBackendChoice,
	RemoteDeployRequest,
	RemoteExposureMode,
	RemotePreflightCheckId,
	SavedRemoteHost,
} from "../../../shared/bot-protocol";
import { formatSshTarget, parseSshTarget } from "../../../shared/ssh-target";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { type SavedHostClearableField, useBotHostStore } from "../../stores/bot-host";
import { Button, Input, Modal, Spinner } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";

export interface RemoteDeployModalProps {
	open: boolean;
	onClose: () => void;
	onDeployed?: (hostUrl: string) => void;
	initialHost?: SavedRemoteHost | null;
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

function shellSingleQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function RemoteDeployModal({ open, onClose, onDeployed, initialHost }: RemoteDeployModalProps) {
	const t = useT();
	const fieldId = useId();
	const remotePreflighting = useBotHostStore(s => s.remotePreflighting);
	const remotePreflightReport = useBotHostStore(s => s.remotePreflightReport);
	const preflightRemoteHost = useBotHostStore(s => s.preflightRemoteHost);
	const remoteDeploying = useBotHostStore(s => s.remoteDeploying);
	const progress = useBotHostStore(s => s.remoteDeployProgress);
	const logs = useBotHostStore(s => s.remoteDeployLogs);
	const deployRemoteHost = useBotHostStore(s => s.deployRemoteHost);
	const updateSavedRemoteHost = useBotHostStore(s => s.updateSavedRemoteHost);
	const cancelRemoteDeploy = useBotHostStore(s => s.cancelRemoteDeploy);
	const resetRemoteDeploy = useBotHostStore(s => s.resetRemoteDeploy);

	const [sshTarget, setSshTarget] = useState("");
	const [hostName, setHostName] = useState("");
	const [hostDescription, setHostDescription] = useState("");
	const [backend, setBackend] = useState<RemoteDeployBackendChoice>("auto");
	const [identityFile, setIdentityFile] = useState("");
	const [exposureMode, setExposureMode] = useState<RemoteExposureMode>("cloudflare-tunnel");
	const [tunnelToken, setTunnelToken] = useState("");
	const [publicUrl, setPublicUrl] = useState("");
	const [hostPort, setHostPort] = useState("");
	const [remoteDir, setRemoteDir] = useState("");
	const [syncAuth, setSyncAuth] = useState(true);
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [showLogs, setShowLogs] = useState(true);
	const [deploySubmitting, setDeploySubmitting] = useState(false);
	const [savingSshOnly, setSavingSshOnly] = useState(false);
	const [copied, setCopied] = useState(false);
	const [copiedFixId, setCopiedFixId] = useState<string | null>(null);
	const [checkedFingerprint, setCheckedFingerprint] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const copiedTimerRef = useRef<number | null>(null);
	const copiedFixTimerRef = useRef<number | null>(null);
	const logPreRef = useRef<HTMLPreElement | null>(null);
	const wasOpenRef = useRef(false);
	const modalSessionRef = useRef(0);
	const submitGenRef = useRef(0);
	const deployCancelledRef = useRef(false);

	useEffect(() => {
		return () => {
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
			if (copiedFixTimerRef.current !== null) window.clearTimeout(copiedFixTimerRef.current);
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: auto-scroll logs container whenever log lines append
	useEffect(() => {
		if (logPreRef.current) {
			logPreRef.current.scrollTop = logPreRef.current.scrollHeight;
		}
	}, [logs.length]);

	useEffect(() => {
		const becameOpen = open && !wasOpenRef.current;
		wasOpenRef.current = open;
		modalSessionRef.current += 1;
		if (!open) {
			deployCancelledRef.current = false;
			setError(null);
			setCopied(false);
			setCopiedFixId(null);
			setCheckedFingerprint(null);
			setTunnelToken("");
			setSyncAuth(true);
			setShowAdvanced(false);
			setDeploySubmitting(false);
			resetRemoteDeploy();
			return;
		}
		// Always reset sensitive transient fields and stale preflight/deploy state when opening or switching target host.
		if (becameOpen && !useBotHostStore.getState().remoteDeploying) {
			resetRemoteDeploy();
		}
		setTunnelToken("");
		setSyncAuth(true);
		setShowAdvanced(false);
		setError(null);
		setCheckedFingerprint(null);
		if (initialHost) {
			setSshTarget(formatSshTarget(initialHost.sshUser, initialHost.sshHost, initialHost.sshPort));
			setHostName(initialHost.name ?? "");
			setHostDescription(initialHost.description ?? "");
			setBackend(initialHost.backend ?? "auto");
			setIdentityFile(initialHost.sshIdentityFile ?? "");
			setExposureMode(initialHost.exposureMode ?? "cloudflare-tunnel");
			setPublicUrl(initialHost.publicUrl ?? "");
			setHostPort(initialHost.hostPort ? String(initialHost.hostPort) : "");
			setRemoteDir(initialHost.remoteDir ?? "");
		} else {
			setSshTarget("");
			setHostName("");
			setHostDescription("");
			setBackend("auto");
			setIdentityFile("");
			setExposureMode("cloudflare-tunnel");
			setPublicUrl("");
			setHostPort("");
			setRemoteDir("");
		}
	}, [open, initialHost, resetRemoteDeploy]);

	const busy = remoteDeploying || deploySubmitting || remotePreflighting || savingSshOnly;
	const parsedTarget = parseSshTarget(sshTarget, "root");

	const currentFingerprint = JSON.stringify({
		sshTarget: sshTarget.trim(),
		backend,
		identityFile: identityFile.trim(),
		exposureMode,
		tunnelToken: exposureMode === "cloudflare-tunnel" ? tunnelToken.trim() : "",
		publicUrl: publicUrl.trim(),
		hostPort: hostPort.trim(),
		remoteDir: remoteDir.trim(),
	});

	const preflightIsCurrent =
		remotePreflightReport !== null && checkedFingerprint !== null && checkedFingerprint === currentFingerprint;
	const preflightStale =
		remotePreflightReport !== null && checkedFingerprint !== null && checkedFingerprint !== currentFingerprint;
	const blockedByPreflight = preflightIsCurrent && remotePreflightReport !== null && !remotePreflightReport.ok;

	const buildRequest = (): { request: RemoteDeployRequest; clearFields: SavedHostClearableField[] } | null => {
		const target = parseSshTarget(sshTarget, "root");
		if (!target.host || !target.username) {
			setError(t("bots.remoteDeploy.targetHint"));
			return null;
		}
		if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
			setError(t("bots.remoteDeploy.invalidSshPort"));
			return null;
		}
		let parsedHostPort: number | undefined;
		const trimmedHostPort = hostPort.trim();
		if (trimmedHostPort) {
			if (!/^\d{1,5}$/.test(trimmedHostPort)) {
				setError(t("bots.remoteDeploy.invalidHostPort"));
				return null;
			}
			const candidate = Number.parseInt(trimmedHostPort, 10);
			if (!Number.isInteger(candidate) || candidate < 1 || candidate > 65535) {
				setError(t("bots.remoteDeploy.invalidHostPort"));
				return null;
			}
			parsedHostPort = candidate;
		}
		const resolvedIdentityFile = identityFile.trim() || target.identityFile || undefined;
		const trimmedPublicUrl = publicUrl.trim();
		let resolvedPublicUrl: string | undefined;
		if (trimmedPublicUrl) {
			if (/[\r\n\t\s]/.test(trimmedPublicUrl)) {
				setError(t("bots.remoteDeploy.invalidPublicUrl"));
				return null;
			}
			try {
				const parsedUrl = new URL(trimmedPublicUrl);
				if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
					setError(t("bots.remoteDeploy.invalidPublicUrl"));
					return null;
				}
				resolvedPublicUrl = parsedUrl.toString().replace(/\/+$/, "");
			} catch {
				setError(t("bots.remoteDeploy.invalidPublicUrl"));
				return null;
			}
		}
		const resolvedRemoteDir = remoteDir.trim() || undefined;
		const clearFields: SavedHostClearableField[] = [];
		if (initialHost) {
			if (initialHost.publicUrl && !resolvedPublicUrl) clearFields.push("publicUrl");
			if (initialHost.remoteDir && !resolvedRemoteDir) clearFields.push("remoteDir");
			if (initialHost.sshIdentityFile && !resolvedIdentityFile) clearFields.push("sshIdentityFile");
			if (initialHost.hostPort != null && parsedHostPort === undefined) clearFields.push("hostPort");
		}
		return {
			request: {
				host: target.host,
				port: target.port,
				username: target.username,
				identityFile: resolvedIdentityFile,
				backend,
				exposureMode,
				tunnelToken: exposureMode === "cloudflare-tunnel" ? tunnelToken.trim() || undefined : undefined,
				publicUrl: resolvedPublicUrl,
				remoteDir: resolvedRemoteDir,
				hostPort: parsedHostPort,
				syncAuth,
			},
			clearFields,
		};
	};

	const handlePreflight = async () => {
		if (!parsedTarget.host || busy) return;
		setError(null);
		const built = buildRequest();
		if (!built) return;
		const sessionId = modalSessionRef.current;
		try {
			await preflightRemoteHost(built.request);
			if (sessionId === modalSessionRef.current) {
				setCheckedFingerprint(currentFingerprint);
			}
		} catch (cause) {
			if (sessionId === modalSessionRef.current) {
				setError(botErrorMessage(cause));
			}
		}
	};

	const handleSaveSshOnly = async () => {
		if (!initialHost || !parsedTarget.host || busy) return;
		setError(null);
		const built = buildRequest();
		if (!built) return;
		const { request } = built;
		const sessionId = modalSessionRef.current;
		setSavingSshOnly(true);
		try {
			const trimmedName = hostName.trim();
			const trimmedDesc = hostDescription.trim();
			await updateSavedRemoteHost(initialHost.id, {
				...(trimmedName ? { name: trimmedName } : {}),
				description: trimmedDesc || null,
				sshHost: request.host,
				sshPort: request.port ?? 22,
				sshUser: request.username,
				sshIdentityFile: request.identityFile ?? null,
				backend:
					request.backend === "native" || request.backend === "docker"
						? request.backend
						: (initialHost.backend ?? null),
				exposureMode: request.exposureMode ?? null,
				publicUrl: request.publicUrl ?? null,
				remoteDir: request.remoteDir ?? null,
				hostPort: request.hostPort ?? null,
			});
			if (sessionId === modalSessionRef.current) {
				onClose();
			}
		} catch (cause) {
			if (sessionId === modalSessionRef.current) {
				setError(botErrorMessage(cause));
			}
		} finally {
			setSavingSshOnly(false);
		}
	};

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (!parsedTarget.host || busy || blockedByPreflight) return;
		setError(null);
		const built = buildRequest();
		if (!built) return;
		const { request, clearFields } = built;
		const sessionId = modalSessionRef.current;
		const submitGen = ++submitGenRef.current;
		deployCancelledRef.current = false;
		setDeploySubmitting(true);
		try {
			const trimmedName = hostName.trim();
			const trimmedDesc = hostDescription.trim();
			const meta = initialHost
				? {
						name: trimmedName || initialHost.name,
						description: trimmedDesc || null,
						replaceSavedHostId: initialHost.id,
						...(clearFields.length > 0 ? { clearFields } : {}),
					}
				: trimmedName || trimmedDesc
					? {
							...(trimmedName ? { name: trimmedName } : {}),
							...(trimmedDesc ? { description: trimmedDesc } : {}),
						}
					: undefined;
			const result = meta ? await deployRemoteHost(request, meta) : await deployRemoteHost(request);
			onDeployed?.(result.hostUrl);
			if (sessionId === modalSessionRef.current) {
				onClose();
			}
		} catch (cause) {
			if (sessionId === modalSessionRef.current && !deployCancelledRef.current) {
				setError(botErrorMessage(cause));
			}
		} finally {
			if (submitGen === submitGenRef.current) {
				setDeploySubmitting(false);
			}
		}
	};

	const handleCopyManual = () => {
		const args = [`--mode ${exposureMode}`];
		if (backend !== "auto") args.push(`--backend ${backend}`);
		if (remoteDir.trim()) args.push(`--dir ${shellSingleQuote(remoteDir.trim())}`);
		if (publicUrl.trim()) args.push(`--public-url ${shellSingleQuote(publicUrl.trim())}`);
		const trimmedPort = hostPort.trim();
		if (/^\d{1,5}$/.test(trimmedPort)) {
			const portNum = Number.parseInt(trimmedPort, 10);
			if (portNum >= 1 && portNum <= 65535) {
				args.push(
					`--bind ${shellSingleQuote(`${exposureMode === "direct" ? "0.0.0.0" : "127.0.0.1"}:${portNum}`)}`,
				);
			}
		}
		const cmd = `curl -fsSL ${MANUAL_INSTALL_URL} | bash -s -- ${args.join(" ")}`;
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			void navigator.clipboard
				.writeText(cmd)
				.then(() => {
					setCopied(true);
					if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
					copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
				})
				.catch(() => undefined);
		}
	};

	const handleCopyFix = (id: string, text: string) => {
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			void navigator.clipboard
				.writeText(text)
				.then(() => {
					setCopiedFixId(id);
					if (copiedFixTimerRef.current !== null) window.clearTimeout(copiedFixTimerRef.current);
					copiedFixTimerRef.current = window.setTimeout(
						() => setCopiedFixId(prev => (prev === id ? null : prev)),
						1800,
					);
				})
				.catch(() => undefined);
		}
	};

	const backendOptions: Array<{
		id: RemoteDeployBackendChoice;
		label: string;
		desc: string;
		icon: typeof Sparkles;
	}> = [
		{
			id: "auto",
			label: t("bots.remoteDeploy.backendAuto"),
			desc: t("bots.remoteDeploy.backendAutoDesc"),
			icon: Sparkles,
		},
		{
			id: "native",
			label: t("bots.remoteDeploy.backendNative"),
			desc: t("bots.remoteDeploy.backendNativeDesc"),
			icon: Cpu,
		},
		{
			id: "docker",
			label: t("bots.remoteDeploy.backendDocker"),
			desc: t("bots.remoteDeploy.backendDockerDesc"),
			icon: Container,
		},
	];
	const activeBackend = backendOptions.find(opt => opt.id === backend) ?? backendOptions[0]!;

	return (
		<Modal
			open={open}
			onClose={() => {
				if (!savingSshOnly) onClose();
			}}
			title={t("bots.remoteDeploy.title")}
			size="md"
		>
			<form className="flex flex-col gap-3.5" onSubmit={event => void handleSubmit(event)}>
				<p className="text-omp-xs leading-relaxed text-(--omp-muted)">{t("bots.remoteDeploy.subtitle")}</p>

				{/* Single SSH target input */}
				<div className="flex flex-col gap-1 text-omp-xxs">
					<label htmlFor={`${fieldId}-target`} className="font-medium text-(--omp-text-secondary)">
						{t("bots.remoteDeploy.target")}
					</label>
					<Input
						id={`${fieldId}-target`}
						autoFocus
						disabled={busy}
						value={sshTarget}
						onChange={event => setSshTarget(event.target.value)}
						placeholder={t("bots.remoteDeploy.targetPlaceholder")}
					/>
					<span className="text-(--omp-muted)">{t("bots.remoteDeploy.targetHint")}</span>
				</div>

				{/* Optional Machine Name & Description */}
				<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
					<Input
						compact
						label={t("bots.hostTree.nameOptional")}
						maxLength={120}
						disabled={busy}
						value={hostName}
						onChange={event => setHostName(event.target.value)}
						placeholder={t("bots.hostTree.namePlaceholder")}
					/>
					<Input
						compact
						label={t("bots.hostTree.descOptional")}
						maxLength={240}
						disabled={busy}
						value={hostDescription}
						onChange={event => setHostDescription(event.target.value)}
						placeholder={t("bots.hostTree.descPlaceholder")}
					/>
				</div>

				{/* Runtime mode pills */}
				<div className="flex flex-col gap-1.5">
					<span className="text-omp-xxs font-medium text-(--omp-text-secondary)">
						{t("bots.remoteDeploy.backend")}
					</span>
					<div className="grid grid-cols-3 gap-1.5" role="group" aria-label={t("bots.remoteDeploy.backend")}>
						{backendOptions.map(opt => {
							const Icon = opt.icon;
							const selected = backend === opt.id;
							return (
								<button
									key={opt.id}
									type="button"
									disabled={busy}
									aria-pressed={selected}
									onClick={() => setBackend(opt.id)}
									className={cx(
										"flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-omp-xxs font-medium transition-colors",
										selected
											? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-text)"
											: "border-(--omp-border-muted) bg-(--omp-input-bg) text-(--omp-text-secondary) hover:border-(--omp-border)",
									)}
								>
									<Icon size={13} className={selected ? "text-(--omp-accent)" : "text-(--omp-muted)"} />
									<span className="truncate">{opt.label}</span>
								</button>
							);
						})}
					</div>
					<p className="text-omp-xxs text-(--omp-muted)">{activeBackend.desc}</p>
				</div>

				{/* Exposure toggle */}
				<div className="grid grid-cols-2 gap-2" role="group" aria-label={t("bots.remoteDeploy.exposure")}>
					<button
						type="button"
						disabled={busy}
						aria-pressed={exposureMode === "cloudflare-tunnel"}
						onClick={() => setExposureMode("cloudflare-tunnel")}
						className={cx(
							"flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors",
							exposureMode === "cloudflare-tunnel"
								? "border-(--omp-accent) bg-(--omp-accent-dim)"
								: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
						)}
					>
						<Cloud
							size={13}
							className={exposureMode === "cloudflare-tunnel" ? "text-(--omp-accent)" : "text-(--omp-muted)"}
						/>
						<span className="truncate text-omp-xxs font-medium text-(--omp-text)">
							{t("bots.remoteDeploy.tunnelMode")}
						</span>
					</button>
					<button
						type="button"
						disabled={busy}
						aria-pressed={exposureMode === "direct"}
						onClick={() => setExposureMode("direct")}
						className={cx(
							"flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors",
							exposureMode === "direct"
								? "border-(--omp-accent) bg-(--omp-accent-dim)"
								: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
						)}
					>
						<Server
							size={13}
							className={exposureMode === "direct" ? "text-(--omp-accent)" : "text-(--omp-muted)"}
						/>
						<span className="truncate text-omp-xxs font-medium text-(--omp-text)">
							{t("bots.remoteDeploy.directMode")}
						</span>
					</button>
				</div>

				{/* Sync local auth & skills */}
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

				{/* Advanced options (collapsed by default) */}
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
							<div className="flex flex-col gap-1 text-omp-xxs">
								<label htmlFor={`${fieldId}-identity`} className="text-(--omp-muted)">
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
							<div className="flex flex-col gap-1 text-omp-xxs">
								<label htmlFor={`${fieldId}-remote-dir`} className="text-(--omp-muted)">
									{t("bots.remoteDeploy.remoteDir")}
								</label>
								<Input
									id={`${fieldId}-remote-dir`}
									disabled={busy}
									value={remoteDir}
									onChange={event => setRemoteDir(event.target.value)}
									placeholder="~/.omp-bot-host"
								/>
							</div>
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
										placeholder="18780"
									/>
								</div>
							</div>
							<div className="flex items-center justify-between gap-2 pt-1 text-omp-xxs text-(--omp-muted)">
								<span className="truncate">{t("bots.remoteDeploy.manualHint")}</span>
								<Button type="button" size="sm" variant="ghost" onClick={handleCopyManual}>
									{copied ? (
										<Check size={11} className="mr-1 text-(--omp-success)" />
									) : (
										<Copy size={11} className="mr-1" />
									)}
									{copied ? t("bots.remoteDeploy.copied") : t("bots.remoteDeploy.copyCommand")}
								</Button>
							</div>
						</div>
					)}
				</div>

				{/* Optional preflight report */}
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
										<div className="flex items-center gap-1.5 text-omp-xs font-medium">
											{remotePreflightReport.ok ? (
												<CheckCircle2 size={14} className="shrink-0 text-(--omp-success)" />
											) : (
												<XCircle size={14} className="shrink-0 text-(--omp-error)" />
											)}
											<span
												className={remotePreflightReport.ok ? "text-(--omp-text)" : "text-(--omp-error)"}
											>
												{remotePreflightReport.ok
													? t("bots.remoteDeploy.preflightReady")
													: t("bots.remoteDeploy.preflightBlocked")}
											</span>
										</div>
										<button
											type="button"
											disabled={busy}
											onClick={() => void handlePreflight()}
											className="inline-flex items-center gap-1 text-omp-xxs text-(--omp-muted) hover:text-(--omp-text)"
										>
											<RefreshCw size={11} />
											{t("bots.remoteDeploy.recheckEnv")}
										</button>
									</div>

									{preflightStale && (
										<div className="text-omp-xxs text-(--omp-warning)">
											{t("bots.remoteDeploy.preflightStale")}
										</div>
									)}

									<div className="flex flex-col gap-1.5">
										{remotePreflightReport.checks.map(check => (
											<div
												key={check.id}
												className="rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1.5 text-omp-xxs"
											>
												<div className="flex items-start gap-1.5">
													{check.status === "pass" ? (
														<CheckCircle2 size={12} className="mt-0.5 shrink-0 text-(--omp-success)" />
													) : check.status === "warn" ? (
														<AlertTriangle size={12} className="mt-0.5 shrink-0 text-(--omp-warning)" />
													) : (
														<XCircle size={12} className="mt-0.5 shrink-0 text-(--omp-error)" />
													)}
													<div className="min-w-0 flex-1">
														<div className="font-medium text-(--omp-text)">
															{t(CHECK_TITLE_KEYS[check.id])}
														</div>
														<div className="text-(--omp-muted)">{check.detail}</div>
														{check.remediation && (
															<div className="mt-1 flex items-center justify-between gap-2 rounded bg-(--omp-surface-subtle) px-2 py-1 font-mono text-omp-xxs text-(--omp-text-secondary)">
																<span className="min-w-0 break-all">{check.remediation}</span>
																<button
																	type="button"
																	onClick={() => handleCopyFix(check.id, check.remediation!)}
																	className="shrink-0 text-(--omp-muted) hover:text-(--omp-text)"
																	aria-label={t("bots.remoteDeploy.copyFix")}
																	title={t("bots.remoteDeploy.copyFix")}
																>
																	{copiedFixId === check.id ? (
																		<Check size={11} className="text-(--omp-success)" />
																	) : (
																		<Copy size={11} />
																	)}
																</button>
															</div>
														)}
													</div>
												</div>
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
						<div className="flex items-start justify-between gap-2 text-omp-xs">
							<span className="inline-flex min-w-0 flex-1 items-center gap-1.5 font-medium text-(--omp-text)">
								{remoteDeploying && <Spinner size="sm" className="shrink-0" />}
								<span className="line-clamp-2 min-w-0 break-words">
									{progress?.message || t("bots.remoteDeploy.running")}
								</span>
							</span>
							<span className="shrink-0 font-mono text-omp-xxs text-(--omp-muted)">
								{progress?.percent ?? 0}%
							</span>
						</div>
						<div
							role="progressbar"
							aria-valuenow={Math.max(0, Math.min(100, progress?.percent ?? 5))}
							aria-valuemin={0}
							aria-valuemax={100}
							className="h-1.5 overflow-hidden rounded-full bg-(--omp-border-muted)"
						>
							<div
								className="h-full rounded-full bg-(--omp-accent) transition-all duration-300"
								style={{ width: `${Math.max(4, Math.min(100, progress?.percent ?? 5))}%` }}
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
									{t("bots.remoteDeploy.logs")} ({logs.length})
								</button>
								{showLogs && (
									<pre
										ref={logPreRef}
										className="mt-1.5 max-h-36 overflow-auto rounded-lg bg-(--omp-input-bg) p-2 font-mono text-omp-xxs leading-snug text-(--omp-text-secondary)"
									>
										{logs.slice(-40).join("\n")}
									</pre>
								)}
							</div>
						)}
					</div>
				)}

				{error && <BotActionError message={error} onDismiss={() => setError(null)} />}

				<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={!parsedTarget.host || busy}
						onClick={() => void handlePreflight()}
					>
						<Shield size={12} className="mr-1" />
						{t("bots.remoteDeploy.checkEnv")}
					</Button>
					<div className="flex items-center gap-2">
						{remoteDeploying ? (
							<Button
								type="button"
								size="sm"
								variant="secondary"
								onClick={() => {
									deployCancelledRef.current = true;
									void cancelRemoteDeploy();
								}}
							>
								{t("common.cancel")}
							</Button>
						) : (
							<Button type="button" size="sm" variant="ghost" disabled={savingSshOnly} onClick={onClose}>
								{t("common.cancel")}
							</Button>
						)}
						{initialHost && !remoteDeploying && (
							<Button
								type="button"
								size="sm"
								variant="secondary"
								disabled={!parsedTarget.host || busy}
								onClick={() => void handleSaveSshOnly()}
							>
								{savingSshOnly ? <Spinner size="sm" className="mr-1" /> : <Save size={12} className="mr-1" />}
								{t("bots.remoteDeploy.saveOnly")}
							</Button>
						)}
						<Button
							type="submit"
							size="sm"
							variant="primary"
							disabled={!parsedTarget.host || busy || blockedByPreflight}
						>
							{remoteDeploying && <Spinner size="sm" className="mr-1.5" />}
							{t("bots.remoteDeploy.start")}
						</Button>
					</div>
				</div>
			</form>
		</Modal>
	);
}
