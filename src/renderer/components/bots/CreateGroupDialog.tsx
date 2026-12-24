import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, Input, Modal, TextArea } from "../common";
import { BotAvatar, RoomAvatar } from "./avatar/BotAvatar";

export interface CreateGroupDialogProps {
	open: boolean;
	onClose: () => void;
}

export function CreateGroupDialog({ open, onClose }: CreateGroupDialogProps) {
	const t = useT();
	const fieldId = useId();
	const bots = useBotHostStore(s => s.bots);
	const createGroup = useBotHostStore(s => s.createGroup);

	const [name, setName] = useState("");
	const [notice, setNotice] = useState("");
	const [mode, setMode] = useState<"admin" | "everyone">("admin");
	const [memberIds, setMemberIds] = useState<string[]>([]);
	const [adminBotId, setAdminBotId] = useState<string>("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const wasOpenRef = useRef(false);

	useEffect(() => {
		if (open && !wasOpenRef.current) {
			const defaults = bots.slice(0, 3).map(b => b.id);
			const defaultAdmin = bots.find(b => b.isMain && defaults.includes(b.id))?.id ?? defaults[0] ?? "";
			setName("");
			setNotice("");
			setMode("admin");
			setMemberIds(defaults);
			setAdminBotId(defaultAdmin);
			setError(null);
		}
		wasOpenRef.current = open;
	}, [open, bots]);

	useEffect(() => {
		if (memberIds.length === 0) {
			setAdminBotId("");
			return;
		}
		if (!memberIds.includes(adminBotId)) {
			const chiefMember = bots.find(b => b.isMain && memberIds.includes(b.id))?.id;
			setAdminBotId(chiefMember ?? memberIds[0] ?? "");
		}
	}, [memberIds, adminBotId, bots]);

	const memberBots = useMemo(() => bots.filter(b => memberIds.includes(b.id)), [bots, memberIds]);

	const toggleMember = (id: string) => {
		setMemberIds(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]));
	};

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (!name.trim() || memberIds.length === 0 || submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			await createGroup({
				name: name.trim(),
				notice: notice.trim() || undefined,
				memberIds,
				mode,
				adminBotId: mode === "admin" ? adminBotId || memberIds[0] || null : null,
			});
			setName("");
			setNotice("");
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Modal open={open} onClose={onClose} title={t("bots.createGroupTitle")} size="md">
			<form className="flex flex-col gap-3.5" onSubmit={event => void handleSubmit(event)}>
				<div className="flex items-center gap-3 rounded-xl border border-[var(--omp-border)] bg-[var(--omp-input-bg)] p-3">
					<RoomAvatar members={memberBots} size={44} />
					<div className="min-w-0 flex-1">
						<div className="text-omp-sm font-semibold text-[var(--omp-text)]">
							{name.trim() || t("bots.groupNamePlaceholder")}
						</div>
						<div className="text-omp-xs text-[var(--omp-muted)]">
							{t("bots.groupMemberCount", { count: memberIds.length })}
						</div>
					</div>
				</div>

				<div className="flex flex-col gap-1 text-omp-xs">
					<label htmlFor={`${fieldId}-name`} className="font-medium text-(--omp-text-secondary)">
						{t("bots.groupName")}
					</label>
					<Input
						id={`${fieldId}-name`}
						autoFocus
						value={name}
						onChange={event => setName(event.target.value)}
						placeholder={t("bots.groupNamePlaceholder")}
					/>
				</div>

				<div className="flex flex-col gap-1 text-omp-xs">
					<label htmlFor={`${fieldId}-description`} className="font-medium text-(--omp-text-secondary)">
						{t("bots.groupDescription")}
					</label>
					<TextArea
						id={`${fieldId}-description`}
						rows={2}
						value={notice}
						onChange={event => setNotice(event.target.value)}
						placeholder={t("bots.groupDescriptionPlaceholder")}
					/>
				</div>

				<label className="flex flex-col gap-1 text-omp-xs">
					<span className="font-medium text-(--omp-text-secondary)">{t("bots.dispatchMode")}</span>
					<select
						value={mode}
						onChange={event => setMode(event.target.value as "admin" | "everyone")}
						className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2.5 text-omp-xs text-(--omp-text)"
					>
						<option value="admin">{t("bots.dispatchMode.admin")}</option>
						<option value="everyone">{t("bots.dispatchMode.everyone")}</option>
					</select>
				</label>

				{mode === "admin" && memberBots.length > 0 && (
					<label className="flex flex-col gap-1 text-omp-xs">
						<span className="font-medium text-(--omp-text-secondary)">{t("bots.groupCoordinator")}</span>
						<select
							value={adminBotId}
							onChange={event => setAdminBotId(event.target.value)}
							className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2.5 text-omp-xs text-(--omp-text)"
						>
							{memberBots.map(bot => (
								<option key={bot.id} value={bot.id}>
									{bot.name}
								</option>
							))}
						</select>
					</label>
				)}

				<div>
					<div className="mb-1.5 text-omp-xs font-medium text-[var(--omp-text-secondary)]">
						{t("bots.groupMembers")}
					</div>
					<div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto rounded-xl border border-[var(--omp-border)] p-2">
						{bots.map(bot => {
							const checked = memberIds.includes(bot.id);
							return (
								<button
									key={bot.id}
									type="button"
									aria-pressed={checked}
									onClick={() => toggleMember(bot.id)}
									className={cx(
										"flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-omp-xs transition-colors",
										checked
											? "bg-(--omp-accent-dim) text-[var(--omp-text)]"
											: "text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]",
									)}
								>
									<BotAvatar
										botId={bot.id}
										color={bot.avatarColor}
										followPointer={false}
										interactive={false}
										shape={bot.avatarShape}
										size={24}
									/>
									<span className="min-w-0 flex-1 truncate font-medium">{bot.name}</span>
									{bot.isMain && (
										<span className="rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs text-(--omp-accent)">
											{t("bots.chiefBadge")}
										</span>
									)}
								</button>
							);
						})}
					</div>
				</div>

				{memberIds.length === 0 && (
					<div className="text-omp-xxs text-(--omp-warning)">{t("bots.groupMinMembers")}</div>
				)}

				{error && (
					<div className="rounded-lg border border-(--omp-error)/40 bg-(--omp-error-dim) px-3 py-2 text-omp-xs text-(--omp-error)">
						{error}
					</div>
				)}

				<div className="flex justify-end gap-2 pt-1">
					<Button type="button" variant="secondary" onClick={onClose}>
						{t("common.cancel")}
					</Button>
					<Button type="submit" variant="primary" disabled={!name.trim() || memberIds.length === 0 || submitting}>
						{t("bots.createGroup")}
					</Button>
				</div>
			</form>
		</Modal>
	);
}
