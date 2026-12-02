import { Shield } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import type { BotActMode, BotApprovalMode, BotComputerTakeover } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useModelStore } from "../../stores/model";
import { Button, Input, Modal, TextArea } from "../common";
import { BotAvatar } from "./avatar/BotAvatar";
import { AVATAR_COLORS, AVATAR_PRESETS } from "./avatar/presets";

export interface CreateBotDialogProps {
	open: boolean;
	onClose: () => void;
}

export function CreateBotDialog({ open, onClose }: CreateBotDialogProps) {
	const t = useT();
	const createBot = useBotHostStore(s => s.createBot);
	const availableModels = useModelStore(s => s.availableModels);

	const [name, setName] = useState("");
	const [role, setRole] = useState("");
	const [instructions, setInstructions] = useState("");
	const [model, setModel] = useState("");
	const [customModel, setCustomModel] = useState("");
	const [avatarShape, setAvatarShape] = useState<string>(AVATAR_PRESETS[0]?.id ?? "oval");
	const [avatarColor, setAvatarColor] = useState<string>(AVATAR_COLORS[0] ?? "#5B8DEF");
	const [approvalMode, setApprovalMode] = useState<BotApprovalMode>("workspace-auto");
	const [actMode, setActMode] = useState<BotActMode>("auto");
	const [computerEnabled, setComputerEnabled] = useState(false);
	const [computerTakeover, setComputerTakeover] = useState<BotComputerTakeover>("fallback");
	const [crossInstance, setCrossInstance] = useState(false);
	const [approvalTimeoutSec, setApprovalTimeoutSec] = useState(600);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const modelOptions = useMemo(() => {
		const seen = new Set<string>();
		const list: Array<{ id: string; label: string }> = [];
		for (const item of availableModels) {
			const full = item.provider ? `${item.provider}/${item.id}` : item.id;
			if (!seen.has(full)) {
				seen.add(full);
				list.push({ id: full, label: item.name ? `${item.name} (${full})` : full });
			}
		}
		return list;
	}, [availableModels]);

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		const trimmedName = name.trim();
		if (!trimmedName || submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			const chosenModel = model === "__custom__" ? customModel.trim() : model.trim();
			await createBot({
				name: trimmedName,
				avatar: trimmedName.slice(0, 2).toUpperCase(),
				avatarShape,
				avatarColor,
				role: role.trim() || undefined,
				instructions: instructions.trim(),
				model: chosenModel,
				approvalMode,
				actMode,
				computerEnabled,
				computerTakeover,
				crossInstance,
				approvalTimeoutSec,
			});
			setName("");
			setRole("");
			setInstructions("");
			setModel("");
			setCustomModel("");
			setActMode("auto");
			setComputerEnabled(false);
			setComputerTakeover("fallback");
			setCrossInstance(false);
			setApprovalTimeoutSec(600);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Modal open={open} onClose={onClose} title={t("bots.createTitle")} size="md">
			<form className="flex flex-col gap-3.5" onSubmit={event => void handleSubmit(event)}>
				<div className="flex items-center gap-3 rounded-xl border border-[var(--omp-border)] bg-[var(--omp-input-bg)] p-3">
					<BotAvatar
						botId="preview-new-bot"
						color={avatarColor}
						interactive
						shape={avatarShape}
						size={52}
						state="done"
					/>
					<div className="min-w-0 flex-1">
						<div className="text-omp-sm font-semibold text-[var(--omp-text)]">
							{name.trim() || t("bots.namePlaceholder")}
						</div>
						<div className="text-omp-xs text-[var(--omp-muted)]">{role.trim() || t("bots.rolePlaceholder")}</div>
					</div>
				</div>

				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<label className="flex flex-col gap-1 text-omp-xs">
						<span className="font-medium text-[var(--omp-text-secondary)]">{t("bots.name")}</span>
						<Input
							autoFocus
							value={name}
							onChange={event => setName(event.target.value)}
							placeholder={t("bots.namePlaceholder")}
						/>
					</label>
					<label className="flex flex-col gap-1 text-omp-xs">
						<span className="font-medium text-[var(--omp-text-secondary)]">{t("bots.role")}</span>
						<Input
							value={role}
							onChange={event => setRole(event.target.value)}
							placeholder={t("bots.rolePlaceholder")}
						/>
					</label>
				</div>

				<div>
					<div className="mb-1.5 text-omp-xs font-medium text-[var(--omp-text-secondary)]">
						{t("bots.avatarShape")}
					</div>
					<div className="flex flex-wrap gap-1.5">
						{AVATAR_PRESETS.map(preset => {
							const active = preset.id === avatarShape;
							return (
								<button
									key={preset.id}
									type="button"
									aria-label={preset.id}
									aria-pressed={active}
									onClick={() => setAvatarShape(preset.id)}
									className={cx(
										"rounded-lg border px-2 py-1 text-omp-xxs transition-colors",
										active
											? "border-(--omp-accent) bg-(--omp-accent-dim) font-medium text-(--omp-accent)"
											: "border-[var(--omp-border)] text-[var(--omp-muted)] hover:text-[var(--omp-text)]",
									)}
								>
									{preset.id}
								</button>
							);
						})}
					</div>
				</div>

				<div>
					<div className="mb-1.5 text-omp-xs font-medium text-[var(--omp-text-secondary)]">
						{t("bots.avatarColor")}
					</div>
					<div className="flex flex-wrap gap-1.5">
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
										"size-6 rounded-full border-2 transition-transform",
										active ? "scale-110 border-[var(--omp-text)]" : "border-transparent",
									)}
									style={{ backgroundColor: hex }}
								/>
							);
						})}
					</div>
				</div>

				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<label className="flex flex-col gap-1 text-omp-xs">
						<span className="font-medium text-[var(--omp-text-secondary)]">{t("bots.model")}</span>
						<select
							value={model}
							onChange={event => setModel(event.target.value)}
							className="h-8 rounded-lg border border-[var(--omp-border)] bg-[var(--omp-input-bg)] px-2.5 text-omp-xs text-[var(--omp-text)]"
						>
							<option value="">{t("bots.modelDefault")}</option>
							{modelOptions.map(opt => (
								<option key={opt.id} value={opt.id}>
									{opt.label}
								</option>
							))}
							<option value="__custom__">{t("bots.modelCustom")}</option>
						</select>
					</label>
					<label className="flex flex-col gap-1 text-omp-xs">
						<span className="font-medium text-[var(--omp-text-secondary)]">{t("bots.approvalMode")}</span>
						<select
							value={approvalMode}
							onChange={event => setApprovalMode(event.target.value as BotApprovalMode)}
							className="h-8 rounded-lg border border-[var(--omp-border)] bg-[var(--omp-input-bg)] px-2.5 text-omp-xs text-[var(--omp-text)]"
						>
							<option value="workspace-auto">{t("bots.approvalMode.autoSafe")}</option>
							<option value="ask">{t("bots.approvalMode.ask")}</option>
							<option value="full-auto">{t("bots.approvalMode.autoAll")}</option>
						</select>
					</label>
				</div>

				{model === "__custom__" && (
					<label className="flex flex-col gap-1 text-omp-xs">
						<span className="font-medium text-[var(--omp-text-secondary)]">{t("bots.modelCustomLabel")}</span>
						<Input
							value={customModel}
							onChange={event => setCustomModel(event.target.value)}
							placeholder="provider/model-id"
						/>
					</label>
				)}

				<div className="omp-bot-surface-subtle flex flex-col gap-2.5 p-2.5">
					<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<Shield size={13} className="shrink-0 text-(--omp-accent)" />
						<span>{t("bots.settings.capabilitiesTitle")}</span>
					</div>

					<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-(--omp-muted)">{t("bots.settings.actMode")}</span>
							<select
								value={actMode}
								onChange={event => setActMode(event.target.value as BotActMode)}
								className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
							>
								<option value="auto">{t("bots.settings.actMode.auto")}</option>
								<option value="on">{t("bots.settings.actMode.on")}</option>
								<option value="off">{t("bots.settings.actMode.off")}</option>
							</select>
						</label>

						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-(--omp-muted)">{t("bots.settings.approvalTimeout")}</span>
							<select
								value={String(approvalTimeoutSec)}
								onChange={event => setApprovalTimeoutSec(Number(event.target.value))}
								className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
							>
								<option value="120">2m</option>
								<option value="600">10m</option>
								<option value="1800">30m</option>
								<option value="0">{t("bots.settings.approvalTimeoutNever")}</option>
							</select>
						</label>
					</div>

					<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
						<div className="flex items-center justify-between gap-2">
							<span className="text-omp-xxs font-medium text-(--omp-text)">
								{t("bots.settings.computerEnabled")}
							</span>
							<button
								type="button"
								role="switch"
								aria-checked={computerEnabled}
								aria-label={t("bots.settings.computerEnabled")}
								onClick={() => setComputerEnabled(prev => !prev)}
								className={cx(
									"relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)",
									computerEnabled
										? "border-(--omp-accent) bg-(--omp-accent)"
										: "border-(--omp-border) bg-(--omp-input-bg)",
								)}
							>
								<span
									className={cx(
										"inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform",
										computerEnabled ? "translate-x-4" : "translate-x-0.5",
									)}
								/>
							</button>
						</div>

						<label className={cx("flex flex-col gap-1 text-omp-xxs", !computerEnabled && "opacity-60")}>
							<span className="text-(--omp-muted)">{t("bots.settings.computerTakeover")}</span>
							<select
								value={computerTakeover}
								disabled={!computerEnabled}
								onChange={event => setComputerTakeover(event.target.value as BotComputerTakeover)}
								className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) disabled:cursor-not-allowed"
							>
								<option value="fallback">{t("bots.settings.computerTakeover.fallback")}</option>
								<option value="foreground">{t("bots.settings.computerTakeover.foreground")}</option>
								<option value="always">{t("bots.settings.computerTakeover.always")}</option>
								<option value="refuse">{t("bots.settings.computerTakeover.refuse")}</option>
							</select>
						</label>
					</div>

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
							className={cx(
								"relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)",
								crossInstance
									? "border-(--omp-accent) bg-(--omp-accent)"
									: "border-(--omp-border) bg-(--omp-input-bg)",
							)}
						>
							<span
								className={cx(
									"inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform",
									crossInstance ? "translate-x-4" : "translate-x-0.5",
								)}
							/>
						</button>
					</div>
				</div>

				<label className="flex flex-col gap-1 text-omp-xs">
					<span className="font-medium text-[var(--omp-text-secondary)]">{t("bots.instructions")}</span>
					<TextArea
						rows={3}
						value={instructions}
						onChange={event => setInstructions(event.target.value)}
						placeholder={t("bots.instructionsPlaceholder")}
					/>
				</label>

				{error && (
					<div className="rounded-lg border border-(--omp-error)/40 bg-(--omp-error-dim) px-3 py-2 text-omp-xs text-(--omp-error)">
						{error}
					</div>
				)}

				<div className="flex justify-end gap-2 pt-1">
					<Button type="button" variant="secondary" onClick={onClose}>
						{t("common.cancel")}
					</Button>
					<Button type="submit" variant="primary" disabled={!name.trim() || submitting}>
						{t("bots.create")}
					</Button>
				</div>
			</form>
		</Modal>
	);
}
