import { ChevronRight, Container, Palette, SlidersHorizontal, Sparkles } from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { BOT_ROLE_PRESETS, type BotPresetId, isChineseLocale } from "../../../shared/bot-presets";
import type { BotApprovalMode, BotContainerProfile, BotTrustZone } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useLang, useT } from "../../lib/i18n";
import { type CreateBotPayload, useBotHostStore } from "../../stores/bot-host";
import { Button, Input, Modal, TextArea } from "../common";
import { SwitchTrack } from "../common/SwitchTrack";
import { ModelValueSelect } from "../settings/ModelValueSelect";
import { BotAvatar } from "./avatar/BotAvatar";
import { AVATAR_COLORS, AVATAR_PRESETS } from "./avatar/presets";

export interface CreateBotDialogProps {
	open: boolean;
	onClose: () => void;
}

function tWithFallback(t: (key: string) => string, key: string, fallback: string): string {
	const resolved = t(key);
	return resolved === key ? fallback : resolved;
}

/**
 * Streamlined bot creation modal: pick a role preset or enter Name / Role / Model / Instructions.
 * Engineering defaults (actMode="auto", approvalTimeoutSec=600, computerTakeover="fallback")
 * are applied automatically; optional overrides sit quietly inside Advanced.
 */
export function CreateBotDialog({ open, onClose }: CreateBotDialogProps) {
	const t = useT();
	const { lang } = useLang();
	const fieldId = useId();
	const isZh = isChineseLocale(lang);
	const hostMode = useBotHostStore(s => s.hostMode);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const connectionState = useBotHostStore(s => s.connectionState);
	const connected = useBotHostStore(s => s.connected);
	const connectionBaseUrl = useBotHostStore(s => s.connection?.baseUrl ?? "");
	const remoteModels = useBotHostStore(s => s.remoteModels);
	const remoteModelsLoaded = useBotHostStore(s => s.remoteModelsLoaded);
	const remoteModelsLoading = useBotHostStore(s => s.remoteModelsLoading);
	const remoteModelsError = useBotHostStore(s => s.remoteModelsError);
	const loadRemoteModels = useBotHostStore(s => s.loadRemoteModels);
	const createBot = useBotHostStore(s => s.createBot);
	const updateBot = useBotHostStore(s => s.updateBot);
	const isRemoteHost = hostMode !== "local";
	const isHostConnected = connectionState === "connected" || connected;
	const hostDisconnected = isRemoteHost && !isHostConnected;
	const isNativeRemote =
		hostMode === "remote" && (hostBackend === "native" || hostCapabilities.includes("native-host"));
	const isDockerHost = hostMode === "local-docker" || (hostMode === "remote" && !isNativeRemote);
	const modelsLoading = isRemoteHost && isHostConnected && !remoteModelsLoaded;

	const [name, setName] = useState("");
	const [role, setRole] = useState("");
	const [instructions, setInstructions] = useState("");
	const [model, setModel] = useState("");
	const [thinkingLevel, setThinkingLevel] = useState("");
	const [workDir, setWorkDir] = useState("");
	const [avatarShape, setAvatarShape] = useState<string>(AVATAR_PRESETS[0]?.id ?? "squircle");
	const [avatarColor, setAvatarColor] = useState<string>(AVATAR_COLORS[0] ?? "#4F7DF3");
	const [previewHovered, setPreviewHovered] = useState(false);
	const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [approvalMode, setApprovalMode] = useState<BotApprovalMode>("inherit");
	const [selectedPresetId, setSelectedPresetId] = useState<BotPresetId | null>(null);
	const [trustZone, setTrustZone] = useState<BotTrustZone>("privileged");
	const [computerEnabled, setComputerEnabled] = useState(false);
	const [crossInstance, setCrossInstance] = useState(false);
	const [containerProfile, setContainerProfile] = useState<BotContainerProfile>("desktop");
	const [containerQuota, setContainerQuota] = useState<"1-1024" | "2-4096" | "4-8192">("2-4096");
	const computerUnavailable = isDockerHost && containerProfile === "headless";
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const wasOpenRef = useRef(false);
	const submittingRef = useRef(false);
	const sessionSeqRef = useRef(0);
	const hostKey = `${hostMode}:${connectionBaseUrl}`;
	const prevHostKeyRef = useRef(hostKey);

	useEffect(() => {
		sessionSeqRef.current += 1;
		submittingRef.current = false;
		setSubmitting(false);
		if (open && !wasOpenRef.current) {
			setName("");
			setRole("");
			setInstructions("");
			setModel("");
			setThinkingLevel("");
			setWorkDir("");
			setAvatarShape(AVATAR_PRESETS[0]?.id ?? "squircle");
			setAvatarColor(AVATAR_COLORS[0] ?? "#4F7DF3");
			setPreviewHovered(false);
			setAvatarPickerOpen(false);
			setAdvancedOpen(false);
			setApprovalMode("inherit");
			setSelectedPresetId(null);
			setTrustZone("privileged");
			setComputerEnabled(false);
			setCrossInstance(false);
			setContainerProfile("desktop");
			setContainerQuota("2-4096");
			setError(null);
		}
		wasOpenRef.current = open;
	}, [open]);

	useEffect(() => {
		if (prevHostKeyRef.current === hostKey) return;
		prevHostKeyRef.current = hostKey;
		sessionSeqRef.current += 1;
		submittingRef.current = false;
		setSubmitting(false);
		if (open) {
			setModel("");
			setError(null);
		}
	}, [hostKey, open]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reload remote models when switching remote host
	useEffect(() => {
		if (open && isRemoteHost && isHostConnected) {
			void loadRemoteModels();
		}
	}, [open, isRemoteHost, isHostConnected, connectionBaseUrl, loadRemoteModels]);

	const remoteCandidates = useMemo(
		() => remoteModels.map(item => ({ provider: item.provider, id: item.id, name: item.name })),
		[remoteModels],
	);

	const canSubmit = Boolean(name.trim()) && !hostDisconnected && !submitting;

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		const trimmedName = name.trim();
		if (!trimmedName || hostDisconnected || submittingRef.current) return;
		const session = sessionSeqRef.current;
		submittingRef.current = true;
		setSubmitting(true);
		setError(null);
		try {
			const chosenModel = model.trim();
			const trimmedWorkDir = workDir.trim();
			const [quotaCpus, quotaMem] = containerQuota.split("-").map(Number);
			const payload: CreateBotPayload = {
				name: trimmedName,
				avatar: trimmedName.slice(0, 2).toUpperCase(),
				avatarShape,
				avatarColor,
				role: role.trim() || undefined,
				instructions: instructions.trim(),
				model: chosenModel,
				...(thinkingLevel ? { thinkingLevel } : {}),
				...(!isDockerHost && trimmedWorkDir ? { workDir: trimmedWorkDir } : {}),
				approvalMode,
				trustZone,
				actMode: "auto",
				computerEnabled: computerUnavailable ? false : computerEnabled,
				computerTakeover: "fallback",
				...(isRemoteHost ? {} : { crossInstance }),
				approvalTimeoutSec: 600,
				...(isDockerHost
					? {
							containerProfile,
							containerCpus: quotaCpus,
							containerMemoryMb: quotaMem,
						}
					: {}),
			};
			const created = await createBot(payload);
			if (session !== sessionSeqRef.current) return;
			if (created?.id && trustZone === "quarantined" && created.trustZone !== "quarantined") {
				await updateBot(created.id, { trustZone }).catch(() => undefined);
				if (session !== sessionSeqRef.current) return;
			}
			onClose();
		} catch (err) {
			if (session !== sessionSeqRef.current) return;
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (session === sessionSeqRef.current) {
				submittingRef.current = false;
				setSubmitting(false);
			}
		}
	};

	return (
		<Modal open={open} onClose={onClose} title={t("bots.createTitle")} size="md">
			<form className="flex flex-col gap-3.5" onSubmit={event => void handleSubmit(event)}>
				<div
					className="flex items-center gap-3 rounded-xl border border-(--omp-border) bg-(--omp-input-bg) p-3"
					onMouseEnter={() => setPreviewHovered(true)}
					onMouseLeave={() => setPreviewHovered(false)}
				>
					<button
						type="button"
						aria-expanded={avatarPickerOpen}
						aria-label={t("bots.avatarShape")}
						title={t("bots.avatarShape")}
						onClick={() => setAvatarPickerOpen(prev => !prev)}
						className="group relative shrink-0 rounded-2xl p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
					>
						<BotAvatar
							botId="preview-new-bot"
							color={avatarColor}
							interactive
							shape={avatarShape}
							size={52}
							state="done"
							still={!previewHovered}
						/>
						<span className="absolute -right-0.5 -bottom-0.5 flex size-4 items-center justify-center rounded-full border border-(--omp-border) bg-(--omp-bg-elevated) text-(--omp-muted) group-hover:text-(--omp-accent)">
							<Palette size={9} />
						</span>
					</button>
					<div className="min-w-0 flex-1">
						<div className="text-omp-sm font-semibold text-(--omp-text)">
							{name.trim() || t("bots.namePlaceholder")}
						</div>
						<div className="text-omp-xs text-(--omp-muted)">{role.trim() || t("bots.rolePlaceholder")}</div>
					</div>
				</div>

				{avatarPickerOpen && (
					<div className="omp-bot-surface-subtle flex flex-col gap-2.5 rounded-xl p-2.5">
						<div className="grid grid-cols-7 gap-1.5">
							{AVATAR_PRESETS.map(preset => {
								const active = preset.id === avatarShape;
								return (
									<button
										key={preset.id}
										type="button"
										aria-label={preset.id}
										title={preset.name}
										aria-pressed={active}
										onClick={() => setAvatarShape(preset.id)}
										className={cx(
											"flex h-8 items-center justify-center rounded-lg border transition-colors",
											active
												? "border-(--omp-accent) bg-(--omp-accent-dim)"
												: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
										)}
									>
										<svg viewBox="0 0 100 100" className="size-5 shrink-0" aria-hidden="true">
											<path d={preset.body.path} fill={active ? avatarColor : "var(--omp-muted)"} />
										</svg>
									</button>
								);
							})}
						</div>
						<div className="flex flex-wrap gap-2">
							{AVATAR_COLORS.map(hex => {
								const active = hex === avatarColor;
								return (
									<button
										key={hex}
										type="button"
										aria-label={hex}
										aria-pressed={active}
										onClick={() => setAvatarColor(hex)}
										className={cx(
											"size-5 rounded-full transition-transform hover:scale-110",
											active &&
												"scale-110 ring-2 ring-(--omp-text) ring-offset-2 ring-offset-(--omp-bg-secondary)",
										)}
										style={{ backgroundColor: hex }}
									/>
								);
							})}
						</div>
					</div>
				)}

				{/* 1-Click Role Presets */}
				<div className="flex flex-col gap-1.5">
					<div className="flex items-center justify-between text-omp-xxs">
						<span className="font-medium text-(--omp-text-secondary)">{t("bots.presets.label")}</span>
						<span className="text-(--omp-dim)">{t("bots.presets.applyHint")}</span>
					</div>
					<div className="flex flex-wrap gap-1.5">
						{BOT_ROLE_PRESETS.filter(preset => preset.id !== "chief").map(preset => {
							const active = selectedPresetId === preset.id;
							return (
								<button
									key={preset.id}
									type="button"
									data-bot-preset={preset.id}
									aria-pressed={active}
									title={t(`bots.preset.${preset.id}.tagline` as Parameters<typeof t>[0])}
									onClick={() => {
										setSelectedPresetId(preset.id);
										const trimmed = name.trim();
										const isDefaultPresetName =
											!trimmed ||
											BOT_ROLE_PRESETS.some(
												item => item.defaultName.en === trimmed || item.defaultName.zh === trimmed,
											);
										if (isDefaultPresetName) {
											setName(isZh ? preset.defaultName.zh : preset.defaultName.en);
										}
										setRole(t(`bots.preset.${preset.id}.defaultRole` as Parameters<typeof t>[0]));
										setInstructions(isZh ? preset.instructions.zh : preset.instructions.en);
										setAvatarShape(preset.avatarShape);
										setAvatarColor(preset.avatarColor);
										setTrustZone(preset.defaultTrustZone ?? "privileged");
									}}
									className={cx(
										"inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-omp-xxs font-medium transition-colors",
										active
											? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
											: "border-(--omp-border) text-(--omp-text-secondary) hover:border-(--omp-accent) hover:bg-(--omp-accent-dim) hover:text-(--omp-accent)",
									)}
								>
									<Sparkles size={11} className="text-(--omp-accent)" />
									<span>{t(`bots.preset.${preset.id}.label` as Parameters<typeof t>[0])}</span>
								</button>
							);
						})}
					</div>
				</div>

				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<div className="flex flex-col gap-1 text-omp-xs">
						<label htmlFor={`${fieldId}-name`} className="font-medium text-(--omp-text-secondary)">
							{t("bots.name")}
						</label>
						<Input
							id={`${fieldId}-name`}
							compact
							autoFocus
							value={name}
							onChange={event => setName(event.target.value)}
							placeholder={t("bots.namePlaceholder")}
						/>
					</div>
					<div className="flex flex-col gap-1 text-omp-xs">
						<label htmlFor={`${fieldId}-role`} className="font-medium text-(--omp-text-secondary)">
							{t("bots.role")}
						</label>
						<Input
							id={`${fieldId}-role`}
							compact
							maxLength={48}
							value={role}
							onChange={event => setRole(event.target.value)}
							placeholder={t("bots.rolePlaceholder")}
						/>
					</div>
				</div>

				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<div className="flex flex-col gap-1 text-omp-xs">
						<label htmlFor={`${fieldId}-model`} className="font-medium text-(--omp-text-secondary)">
							{t("bots.model")}
						</label>
						<ModelValueSelect
							id={`${fieldId}-model`}
							kind="model"
							value={model}
							onCommit={setModel}
							placeholder={t("bots.modelDefault")}
							candidates={isRemoteHost ? remoteCandidates : undefined}
							candidatesLoading={isRemoteHost ? modelsLoading : undefined}
							candidatesError={isRemoteHost ? remoteModelsError : undefined}
							refreshingCandidates={isRemoteHost ? remoteModelsLoading : false}
							onRefreshCandidates={
								isRemoteHost && !hostDisconnected
									? () => void loadRemoteModels(undefined, { refresh: true })
									: undefined
							}
							onRetryCandidates={isRemoteHost && !hostDisconnected ? () => void loadRemoteModels() : undefined}
							allowCustom
							triggerClassName="h-8 py-1 text-omp-xs"
						/>
						{isRemoteHost && remoteModelsError && !modelsLoading && (
							<div
								role="alert"
								className="flex items-center justify-between gap-2 text-omp-xxs text-(--omp-error)"
							>
								<span className="min-w-0 truncate" title={remoteModelsError}>
									{remoteModelsError}
								</span>
								<button
									type="button"
									disabled={hostDisconnected}
									onClick={() => void loadRemoteModels()}
									className="shrink-0 font-medium text-(--omp-accent) hover:underline disabled:opacity-50"
								>
									{t("bots.retry")}
								</button>
							</div>
						)}
					</div>
					<label className="flex flex-col gap-1 text-omp-xs">
						<span className="font-medium text-(--omp-text-secondary)">{t("bots.settings.thinkingLevel")}</span>
						<select
							data-bot-create-thinking-level=""
							value={thinkingLevel}
							onChange={event => setThinkingLevel(event.target.value)}
							className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
						>
							<option value="">{t("bots.settings.thinkingLevel.inherit")}</option>
							<option value="auto">{t("bots.settings.thinkingLevel.auto")}</option>
							<option value="off">{t("bots.settings.thinkingLevel.off")}</option>
							<option value="minimal">{t("bots.settings.thinkingLevel.minimal")}</option>
							<option value="low">{t("bots.settings.thinkingLevel.low")}</option>
							<option value="medium">{t("bots.settings.thinkingLevel.medium")}</option>
							<option value="high">{t("bots.settings.thinkingLevel.high")}</option>
							<option value="xhigh">{t("bots.settings.thinkingLevel.xhigh")}</option>
						</select>
					</label>
				</div>

				<div className="flex flex-col gap-1 text-omp-xs">
					<label htmlFor={`${fieldId}-instructions`} className="font-medium text-(--omp-text-secondary)">
						{t("bots.instructions")}
					</label>
					<TextArea
						id={`${fieldId}-instructions`}
						rows={3}
						value={instructions}
						onChange={event => setInstructions(event.target.value)}
						placeholder={t("bots.instructionsPlaceholder")}
					/>
				</div>

				{/* Collapsed Advanced Options */}
				<details
					open={advancedOpen}
					onToggle={event => setAdvancedOpen(event.currentTarget.open)}
					className="omp-bot-surface-subtle omp-bot-details group overflow-hidden rounded-xl p-0"
				>
					<summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2.5 text-omp-xs font-medium text-(--omp-text-secondary) select-none transition-colors hover:bg-(--omp-sidebar-item-hover) focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-(--omp-accent) group-open:border-b group-open:border-(--omp-border-muted)/70">
						<span className="inline-flex items-center gap-1.5">
							<SlidersHorizontal size={12} className="text-(--omp-muted)" />
							<span>{t("bots.settings.advancedTitle")}</span>
						</span>
						<ChevronRight size={13} className="text-(--omp-muted) transition-transform group-open:rotate-90" />
					</summary>

					<div className="flex flex-col gap-2.5 p-3">
						{isDockerHost ? (
							<div
								data-bot-workdir-docker-fixed=""
								className="flex flex-col gap-1 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
							>
								<div className="flex items-center justify-between gap-2">
									<span className="text-(--omp-muted)">{t("bots.settings.workDir")}</span>
									<code className="font-mono text-(--omp-text-secondary)">/data/workspace</code>
								</div>
								<span className="leading-snug text-(--omp-dim)">{t("bots.workDir.dockerFixedHint")}</span>
							</div>
						) : (
							<div className="flex flex-col gap-1 text-omp-xxs">
								<label htmlFor={`${fieldId}-workdir`} className="text-(--omp-muted)">
									{t("bots.settings.workDir")}
								</label>
								<Input
									id={`${fieldId}-workdir`}
									data-bot-create-workdir=""
									compact
									value={workDir}
									onChange={event => setWorkDir(event.target.value)}
									placeholder={t("bots.settings.workDirPlaceholder")}
									className="font-mono"
								/>
							</div>
						)}

						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-(--omp-muted)">{t("bots.approvalMode")}</span>
							<select
								value={approvalMode}
								onChange={event => setApprovalMode(event.target.value as BotApprovalMode)}
								className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
							>
								<option value="inherit">{t("bots.approvalMode.inherit")}</option>
								<option value="smart-auto">{t("bots.approvalMode.smartAuto")}</option>
								<option value="executive-auto">{t("bots.approvalMode.executiveAuto")}</option>
								<option value="full-auto">{t("bots.approvalMode.autoAll")}</option>
								<option value="ask">{t("bots.approvalMode.ask")}</option>
							</select>
						</label>

						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-(--omp-muted)">
								{tWithFallback(t, "bots.trustZone.label", isZh ? "安全隔离区 (CaMeL)" : "Trust Zone (CaMeL)")}
							</span>
							<select
								data-bot-create-trust-zone=""
								value={trustZone}
								onChange={event => setTrustZone(event.target.value as BotTrustZone)}
								className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
							>
								<option value="privileged">
									{tWithFallback(
										t,
										"bots.trustZone.privileged",
										isZh ? "特权工作区 (privileged)" : "Privileged (full workspace)",
									)}
								</option>
								<option value="quarantined">
									{tWithFallback(
										t,
										"bots.trustZone.quarantined",
										isZh ? "只读隔离区 (quarantined)" : "Quarantined (read-only research)",
									)}
								</option>
							</select>
						</label>

						{isDockerHost && (
							<div className="flex flex-col gap-2">
								<div className="flex items-center gap-1.5 text-omp-xxs font-medium text-(--omp-text)">
									<Container size={12} className="text-(--omp-accent)" />
									<span>{t("bots.container.title")}</span>
								</div>
								<div className="grid grid-cols-2 gap-2">
									<button
										type="button"
										aria-pressed={containerProfile === "desktop"}
										onClick={() => {
											setContainerProfile("desktop");
											setContainerQuota("2-4096");
										}}
										className={cx(
											"flex flex-col gap-0.5 rounded-lg border p-2 text-left transition-colors",
											containerProfile === "desktop"
												? "border-(--omp-accent) bg-(--omp-accent-dim)"
												: "border-(--omp-border-muted) bg-(--omp-input-bg)",
										)}
									>
										<span className="text-omp-xxs font-medium text-(--omp-text)">
											{t("bots.container.profile.desktop")}
										</span>
										<span className="text-omp-xxs text-(--omp-muted)">
											{t("bots.container.profile.desktopDesc")}
										</span>
									</button>
									<button
										type="button"
										aria-pressed={containerProfile === "headless"}
										onClick={() => {
											setContainerProfile("headless");
											setContainerQuota("1-1024");
											setComputerEnabled(false);
										}}
										className={cx(
											"flex flex-col gap-0.5 rounded-lg border p-2 text-left transition-colors",
											containerProfile === "headless"
												? "border-(--omp-accent) bg-(--omp-accent-dim)"
												: "border-(--omp-border-muted) bg-(--omp-input-bg)",
										)}
									>
										<span className="text-omp-xxs font-medium text-(--omp-text)">
											{t("bots.container.profile.headless")}
										</span>
										<span className="text-omp-xxs text-(--omp-muted)">
											{t("bots.container.profile.headlessDesc")}
										</span>
									</button>
								</div>
								<select
									aria-label={t("bots.container.resources")}
									value={containerQuota}
									onChange={event => setContainerQuota(event.target.value as "1-1024" | "2-4096" | "4-8192")}
									className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
								>
									<option value="1-1024">1 CPU · 1 GB RAM ({t("bots.container.tier.light")})</option>
									<option value="2-4096">2 CPU · 4 GB RAM ({t("bots.container.tier.standard")})</option>
									<option value="4-8192">4 CPU · 8 GB RAM ({t("bots.container.tier.performance")})</option>
								</select>
							</div>
						)}

						<div
							className={cx("flex items-center justify-between gap-2", computerUnavailable && "opacity-60")}
							title={computerUnavailable ? t("bots.container.headlessNoComputer") : undefined}
						>
							<span className="text-omp-xxs font-medium text-(--omp-text)">
								{t("bots.settings.computerEnabled")}
							</span>
							<button
								type="button"
								role="switch"
								disabled={computerUnavailable}
								aria-checked={computerUnavailable ? false : computerEnabled}
								aria-label={t("bots.settings.computerEnabled")}
								onClick={() => {
									if (!computerUnavailable) setComputerEnabled(prev => !prev);
								}}
								className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent) disabled:cursor-not-allowed"
							>
								<SwitchTrack on={!computerUnavailable && computerEnabled} />
							</button>
						</div>

						{!isRemoteHost && (
							<div className="flex items-start justify-between gap-2">
								<div className="min-w-0">
									<div className="text-omp-xxs font-medium text-(--omp-text)">
										{t("bots.settings.crossInstance")}
									</div>
									<div className="text-omp-xxs leading-snug text-(--omp-muted)">
										{t("bots.settings.crossInstanceHint")}
									</div>
								</div>
								<button
									type="button"
									role="switch"
									aria-checked={crossInstance}
									aria-label={t("bots.settings.crossInstance")}
									onClick={() => setCrossInstance(prev => !prev)}
									className="mt-0.5 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
								>
									<SwitchTrack on={crossInstance} />
								</button>
							</div>
						)}
					</div>
				</details>

				{hostDisconnected && (
					<div
						role="alert"
						className="rounded-lg border border-(--omp-warning)/40 bg-(--omp-warning-dim) px-3 py-2 text-omp-xs text-(--omp-warning)"
					>
						{t("bots.error.notConnected")}
					</div>
				)}

				{error && (
					<div
						role="alert"
						className="rounded-lg border border-(--omp-error)/40 bg-(--omp-error-dim) px-3 py-2 text-omp-xs text-(--omp-error)"
					>
						{error}
					</div>
				)}

				<div className="flex justify-end gap-2 pt-1">
					<Button type="button" variant="secondary" onClick={onClose}>
						{t("common.cancel")}
					</Button>
					<Button type="submit" variant="primary" disabled={!canSubmit}>
						{t("bots.create")}
					</Button>
				</div>
			</form>
		</Modal>
	);
}
