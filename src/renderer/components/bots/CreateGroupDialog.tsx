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
	const hostMode = useBotHostStore(s => s.hostMode);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const connectionState = useBotHostStore(s => s.connectionState);
	const connected = useBotHostStore(s => s.connected);
	const connectionBaseUrl = useBotHostStore(s => s.connection?.baseUrl ?? "");
	const bots = useBotHostStore(s => s.bots);
	const createGroup = useBotHostStore(s => s.createGroup);
	const hostDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const isNativeRemote =
		hostMode === "remote" && (hostBackend === "native" || hostCapabilities.includes("native-host"));
	const isDockerHost = hostMode === "local-docker" || (hostMode === "remote" && !isNativeRemote);

	const [name, setName] = useState("");
	const [notice, setNotice] = useState("");
	const [workDir, setWorkDir] = useState("");
	const [mode, setMode] = useState<"admin" | "everyone">("admin");
	const [memberIds, setMemberIds] = useState<string[]>([]);
	const [adminBotId, setAdminBotId] = useState<string>("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const wasOpenRef = useRef(false);
	const submittingRef = useRef(false);
	const sessionSeqRef = useRef(0);
	const hostKey = `${hostMode}:${connectionBaseUrl}`;
	const prevHostKeyRef = useRef(hostKey);

	useEffect(() => {
		if (open === wasOpenRef.current) return;
		wasOpenRef.current = open;
		sessionSeqRef.current += 1;
		submittingRef.current = false;
		setSubmitting(false);
		if (open) {
			const currentBots = useBotHostStore.getState().bots;
			const ordered = [...currentBots].sort((a, b) => Number(Boolean(b.isMain)) - Number(Boolean(a.isMain)));
			const defaults = ordered.slice(0, 3).map(b => b.id);
			const defaultAdmin = ordered.find(b => b.isMain && defaults.includes(b.id))?.id ?? defaults[0] ?? "";
			setName("");
			setNotice("");
			setWorkDir("");
			setMode("admin");
			setMemberIds(defaults);
			setAdminBotId(defaultAdmin);
			setError(null);
		}
	}, [open]);

	useEffect(() => {
		if (prevHostKeyRef.current === hostKey) return;
		prevHostKeyRef.current = hostKey;
		sessionSeqRef.current += 1;
		submittingRef.current = false;
		setSubmitting(false);
		if (open) {
			const currentBots = useBotHostStore.getState().bots;
			const ordered = [...currentBots].sort((a, b) => Number(Boolean(b.isMain)) - Number(Boolean(a.isMain)));
			const defaults = ordered.slice(0, 3).map(b => b.id);
			const defaultAdmin = ordered.find(b => b.isMain && defaults.includes(b.id))?.id ?? defaults[0] ?? "";
			setMemberIds(defaults);
			setAdminBotId(defaultAdmin);
			setError(null);
		}
	}, [hostKey, open]);

	const validBotIds = useMemo(() => new Set(bots.map(b => b.id)), [bots]);
	const validMemberIds = useMemo(() => memberIds.filter(id => validBotIds.has(id)), [memberIds, validBotIds]);

	useEffect(() => {
		if (validMemberIds.length !== memberIds.length) {
			setMemberIds(validMemberIds);
		}
		if (validMemberIds.length === 0) {
			if (adminBotId !== "") setAdminBotId("");
			return;
		}
		if (!validMemberIds.includes(adminBotId)) {
			const chiefMember = bots.find(b => b.isMain && validMemberIds.includes(b.id))?.id;
			setAdminBotId(chiefMember ?? validMemberIds[0] ?? "");
		}
	}, [memberIds.length, validMemberIds, adminBotId, bots]);

	const memberBots = useMemo(() => bots.filter(b => validMemberIds.includes(b.id)), [bots, validMemberIds]);

	const toggleMember = (id: string) => {
		setMemberIds(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]));
	};

	const canSubmit = Boolean(name.trim()) && validMemberIds.length > 0 && !hostDisconnected && !submitting;

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		const trimmedName = name.trim();
		if (!trimmedName || validMemberIds.length === 0 || hostDisconnected || submittingRef.current) return;
		const session = sessionSeqRef.current;
		submittingRef.current = true;
		setSubmitting(true);
		setError(null);
		try {
			const resolvedAdmin =
				mode === "admin" ? (validMemberIds.includes(adminBotId) ? adminBotId : (validMemberIds[0] ?? null)) : null;
			const trimmedWorkDir = workDir.trim();
			await createGroup({
				name: trimmedName,
				notice: notice.trim() || undefined,
				memberIds: validMemberIds,
				mode,
				adminBotId: resolvedAdmin,
				...(!isDockerHost && trimmedWorkDir ? { workDir: trimmedWorkDir } : {}),
			});
			if (session !== sessionSeqRef.current) return;
			setName("");
			setNotice("");
			setWorkDir("");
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
		<Modal open={open} onClose={onClose} title={t("bots.createGroupTitle")} size="md">
			<form className="flex flex-col gap-3.5" onSubmit={event => void handleSubmit(event)}>
				<div className="flex items-center gap-3 rounded-xl border border-[var(--omp-border)] bg-[var(--omp-input-bg)] p-3">
					<RoomAvatar members={memberBots} size={44} />
					<div className="min-w-0 flex-1">
						<div className="text-omp-sm font-semibold text-[var(--omp-text)]">
							{name.trim() || t("bots.groupNamePlaceholder")}
						</div>
						<div className="text-omp-xs text-[var(--omp-muted)]">
							{t("bots.groupMemberCount", { count: validMemberIds.length })}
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

				{isDockerHost ? (
					<div
						data-group-workdir-docker-fixed=""
						className="flex flex-col gap-1 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
					>
						<div className="flex items-center justify-between gap-2">
							<span className="font-medium text-(--omp-text-secondary)">{t("bots.settings.workDir")}</span>
							<code className="font-mono text-(--omp-text-secondary)">/data/workspace</code>
						</div>
						<span className="leading-snug text-(--omp-dim)">{t("bots.workDir.dockerFixedHint")}</span>
					</div>
				) : (
					<div className="flex flex-col gap-1 text-omp-xs">
						<label htmlFor={`${fieldId}-workdir`} className="font-medium text-(--omp-text-secondary)">
							{t("bots.settings.workDir")}
						</label>
						<Input
							id={`${fieldId}-workdir`}
							data-group-create-workdir=""
							compact
							value={workDir}
							onChange={event => setWorkDir(event.target.value)}
							placeholder={t("bots.settings.workDirPlaceholder")}
							className="font-mono"
						/>
					</div>
				)}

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
						{bots.length === 0 ? (
							<div className="px-2 py-3 text-center text-omp-xxs text-(--omp-muted)">
								{t("bots.emptyGroupMembers")}
							</div>
						) : (
							bots.map(bot => {
								const checked = validMemberIds.includes(bot.id);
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
							})
						)}
					</div>
				</div>

				{bots.length > 0 && validMemberIds.length === 0 && (
					<div className="text-omp-xxs text-(--omp-warning)">{t("bots.groupMinMembers")}</div>
				)}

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
						{t("bots.createGroup")}
					</Button>
				</div>
			</form>
		</Modal>
	);
}
