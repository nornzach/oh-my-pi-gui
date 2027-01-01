import {
	ArrowUpRight,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Hand,
	Laptop,
	Pause,
	PauseCircle,
	Play,
	Plus,
	Square,
	Users,
	XCircle,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { isCompanionParticipantId } from "../../../shared/bot-core/group-war-room";
import { summarizeBotMessagePreview } from "../../../shared/bot-message-preview";
import type { BotGroupMessage, BotGroupSession, BotProfile } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { Collapse } from "../common/Collapse";
import { BotAvatar } from "./avatar/BotAvatar";

export interface BotGroupSessionCardProps {
	session: BotGroupSession;
	botsById: ReadonlyMap<string, BotProfile>;
	groupMessages?: readonly BotGroupMessage[];
	onOpenGroup: (groupId: string) => void;
	onCancel?: (sessionId: string) => Promise<void> | void;
	onPause?: (groupId: string, sessionId: string) => Promise<void> | void;
	onResume?: (groupId: string, sessionId: string) => Promise<void> | void;
	onExtend?: (groupId: string, sessionId: string, extraRounds?: number) => Promise<void> | void;
	onExpand?: (groupId: string, sessionId?: string) => void;
}

function formatDuration(startedAt: number, endedAt: number | null): string | null {
	if (typeof endedAt !== "number" || endedAt < startedAt) return null;
	const sec = Math.max(1, Math.round((endedAt - startedAt) / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

function formatRoundLabel(round: number, t: TranslateFn): string {
	if (round <= 1) return t("bots.groupSession.round1Label");
	if (round === 2) return t("bots.groupSession.round2Label");
	return t("bots.groupSession.roundNLabel", { round });
}

function startsWithSpeakerPrefix(text: string, speaker: string): boolean {
	const trimmed = text.trimStart();
	return trimmed.startsWith(`${speaker}:`) || trimmed.startsWith(`${speaker}：`);
}

function StatusGlyph({ status }: { status: BotGroupSession["status"] }) {
	switch (status) {
		case "concluded":
			return <CheckCircle2 size={13} className="shrink-0 text-(--omp-success)" />;
		case "paused":
		case "interrupted":
			return <PauseCircle size={13} className="shrink-0 text-(--omp-warning)" />;
		case "failed":
			return <XCircle size={13} className="shrink-0 text-(--omp-error)" />;
		default:
			return <XCircle size={13} className="shrink-0 text-(--omp-muted)" />;
	}
}

export const BotGroupSessionCard = memo(function BotGroupSessionCard({
	session,
	botsById,
	groupMessages,
	onOpenGroup,
	onCancel,
	onPause,
	onResume,
	onExtend,
	onExpand,
}: BotGroupSessionCardProps) {
	const t = useT();
	const isRunning = session.status === "running";
	const isPaused = session.status === "paused";
	const isLiveOrPaused = isRunning || isPaused;
	const [expanded, setExpanded] = useState(false);
	const [actionBusy, setActionBusy] = useState<"cancel" | "pause" | "resume" | "extend" | null>(null);
	const actionBusyRef = useRef(false);
	const mountedRef = useRef(true);
	const wasActiveRef = useRef(isLiveOrPaused);
	const [justSettled, setJustSettled] = useState(false);
	const specialistFallback = t("bots.groupSession.specialistFallback");

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (wasActiveRef.current && !isLiveOrPaused) {
			setJustSettled(true);
			actionBusyRef.current = false;
			setActionBusy(null);
		}
		wasActiveRef.current = isLiveOrPaused;
	}, [isLiveOrPaused]);

	useEffect(() => {
		if (!justSettled) return;
		const timer = setTimeout(() => setJustSettled(false), 500);
		return () => clearTimeout(timer);
	}, [justSettled]);

	const sessionMessages = useMemo(() => {
		if (!groupMessages || groupMessages.length === 0) return [];
		return groupMessages.filter(msg => msg.sessionId === session.id && msg.stance !== "opening");
	}, [groupMessages, session.id]);

	const activeSpeakerSet = useMemo(() => new Set(session.activeSpeakerIds), [session.activeSpeakerIds]);

	const activeSpeakerNames = useMemo(() => {
		const names: string[] = [];
		for (const id of session.activeSpeakerIds) {
			names.push(botsById.get(id)?.name ?? session.participantLabels?.[id] ?? specialistFallback);
		}
		return names;
	}, [session.activeSpeakerIds, session.participantLabels, botsById, specialistFallback]);

	const latestMessagePreview = useMemo(() => {
		for (let i = sessionMessages.length - 1; i >= 0; i -= 1) {
			const msg = sessionMessages[i];
			if (!msg) continue;
			const preview = summarizeBotMessagePreview(msg);
			if (!preview) continue;
			if (msg.senderKind === "user") return preview;
			if (msg.senderKind === "system") {
				const sysBotName = msg.senderBotId ? (botsById.get(msg.senderBotId)?.name ?? null) : null;
				return sysBotName && !startsWithSpeakerPrefix(preview, sysBotName) ? `${sysBotName}: ${preview}` : preview;
			}
			const speaker = msg.senderBotId
				? (botsById.get(msg.senderBotId)?.name ?? msg.companionLabel?.trim() ?? specialistFallback)
				: (msg.companionLabel?.trim() ?? null);
			return speaker && !startsWithSpeakerPrefix(preview, speaker) ? `${speaker}: ${preview}` : preview;
		}
		return null;
	}, [sessionMessages, botsById, specialistFallback]);

	const roundSummaries = useMemo(() => {
		if (isRunning || !expanded) return [];
		const roundsSet = new Set<number>();
		for (const msg of sessionMessages) {
			roundsSet.add(typeof msg.round === "number" ? msg.round : 1);
		}
		for (const [key, ids] of Object.entries(session.passedByRound)) {
			const roundNum = Number(key);
			if (Number.isFinite(roundNum) && ids.length > 0) roundsSet.add(roundNum);
		}
		const sortedRounds = [...roundsSet].sort((a, b) => a - b);
		return sortedRounds.map(round => {
			const entries = sessionMessages
				.filter(msg => (typeof msg.round === "number" ? msg.round : 1) === round)
				.map(msg => {
					const speakerBot = msg.senderBotId ? botsById.get(msg.senderBotId) : undefined;
					const companionLabel = msg.companionLabel?.trim() || null;
					const preview = summarizeBotMessagePreview(msg) ?? msg.content.replace(/\s+/g, " ").trim().slice(0, 140);
					if (msg.senderKind === "system") {
						const sysName = speakerBot?.name ?? null;
						return {
							id: msg.id,
							speakerName: sysName && !startsWithSpeakerPrefix(preview, sysName) ? sysName : null,
							role: null,
							preview,
						};
					}
					const speakerName =
						msg.senderKind === "user"
							? t("search.role.user")
							: (speakerBot?.name ?? companionLabel ?? specialistFallback);
					return {
						id: msg.id,
						speakerName,
						role:
							speakerBot?.role?.trim() || (companionLabel ? t("bots.groupSession.localCompanionBadge") : null),
						preview,
					};
				});
			const passedIds = session.passedByRound[round] ?? [];
			const passedNames = passedIds.map(
				id => botsById.get(id)?.name ?? session.participantLabels?.[id] ?? specialistFallback,
			);
			return { round, entries, passedNames };
		});
	}, [
		isRunning,
		expanded,
		sessionMessages,
		session.passedByRound,
		session.participantLabels,
		botsById,
		specialistFallback,
		t,
	]);

	const maxRounds = Math.max(1, session.maxRounds);
	const currentRound = Math.max(1, Math.min(maxRounds, session.currentRound || 1));
	const progressRatio = Math.max(0.14, Math.min(1, currentRound / maxRounds));
	const visibleParticipantIds = session.participantIds.slice(0, 4);
	const extraParticipants = Math.max(0, session.participantIds.length - visibleParticipantIds.length);
	const duration = formatDuration(session.startedAt, session.endedAt);

	const runSessionAction = async (
		kind: "cancel" | "pause" | "resume" | "extend",
		fn: (() => Promise<void> | void) | undefined,
	) => {
		if (!fn || actionBusyRef.current) return;
		actionBusyRef.current = true;
		setActionBusy(kind);
		try {
			await fn();
		} catch {
			// Error surfaced by caller
		} finally {
			actionBusyRef.current = false;
			if (mountedRef.current) setActionBusy(null);
		}
	};

	const handleToggleExpand = () => {
		setExpanded(prev => {
			const next = !prev;
			if (next) onExpand?.(session.groupId, session.id);
			return next;
		});
	};

	if (isLiveOrPaused) {
		const tickerText = isPaused
			? t("bots.groupSession.pausedStatus")
			: activeSpeakerNames.length > 0
				? t("bots.groupSession.speaking", { names: activeSpeakerNames.join(", ") })
				: session.topic;
		return (
			<div
				data-bot-group-session={session.id}
				data-status={session.status}
				className={cx(
					"omp-bot-card flex flex-col gap-2 px-3 py-2.5 text-omp-xs",
					isPaused && "border-(--omp-warning)/40",
					session.humanIntervened && !isPaused && "omp-group-costeer-flash border-(--omp-accent)/40",
				)}
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex min-w-0 flex-1 items-center gap-2">
						<div className="flex shrink-0 items-center -space-x-1.5">
							{visibleParticipantIds.length > 0 ? (
								visibleParticipantIds.map(pid => {
									const bot = botsById.get(pid);
									const speaking = activeSpeakerSet.has(pid);
									const isCompanion = !bot && isCompanionParticipantId(pid);
									const displayName = bot?.name ?? session.participantLabels?.[pid] ?? specialistFallback;
									return (
										<div
											key={pid}
											title={displayName}
											className={cx(
												"inline-flex rounded-full ring-2 ring-(--omp-bg-elevated)",
												speaking && "omp-bot-node-live z-1",
											)}
										>
											{isCompanion ? (
												<div className="flex size-5 items-center justify-center rounded-full bg-(--omp-accent-dim) text-(--omp-accent)">
													<Laptop size={11} />
												</div>
											) : (
												<BotAvatar
													botId={bot?.id ?? pid}
													color={bot?.avatarColor}
													interactive={false}
													shape={bot?.avatarShape}
													size={20}
													state={speaking ? "working" : "idle"}
													still={!speaking}
												/>
											)}
										</div>
									);
								})
							) : (
								<div className="flex size-5 items-center justify-center rounded-full bg-(--omp-accent-dim) text-(--omp-accent)">
									<Users size={11} />
								</div>
							)}
							{extraParticipants > 0 && (
								<span className="inline-flex size-5 items-center justify-center rounded-full bg-(--omp-selected-bg) text-omp-xxs font-medium text-(--omp-muted) ring-2 ring-(--omp-bg-elevated)">
									+{extraParticipants}
								</span>
							)}
						</div>
						<span className="truncate font-semibold text-(--omp-text)" title={session.topic}>
							{session.groupName}
						</span>
						<span className="shrink-0 rounded-full bg-(--omp-accent-dim) px-2 py-0.5 text-omp-xxs font-medium tabular-nums text-(--omp-accent)">
							{t("bots.groupSession.roundProgress", { current: currentRound, max: maxRounds })}
						</span>
					</div>

					<div className="flex shrink-0 flex-wrap items-center gap-1.5">
						<button
							type="button"
							onClick={() => onOpenGroup(session.groupId)}
							className="omp-bot-row inline-flex items-center gap-1 rounded-lg border border-(--omp-border-muted) px-2 py-1 text-omp-xxs font-medium text-(--omp-text) hover:border-(--omp-border)"
						>
							<span>{t("bots.groupSession.openWarRoom")}</span>
							<ArrowUpRight size={11} className="shrink-0" />
						</button>
						{isRunning && onPause && (
							<button
								type="button"
								data-session-pause={session.id}
								disabled={actionBusy !== null}
								onClick={() => void runSessionAction("pause", () => onPause(session.groupId, session.id))}
								className="omp-bot-row inline-flex items-center gap-1 rounded-lg border border-(--omp-border-muted) px-2 py-1 text-omp-xxs font-medium text-(--omp-text) hover:border-(--omp-warning)/45 hover:text-(--omp-warning) disabled:cursor-not-allowed disabled:opacity-45"
							>
								<Pause size={10} className="shrink-0" />
								<span>{t("bots.groupSession.pause")}</span>
							</button>
						)}
						{isPaused && onResume && (
							<button
								type="button"
								data-session-resume={session.id}
								disabled={actionBusy !== null}
								onClick={() => void runSessionAction("resume", () => onResume(session.groupId, session.id))}
								className="omp-bot-row inline-flex items-center gap-1 rounded-lg border border-(--omp-accent)/35 bg-(--omp-accent-dim) px-2 py-1 text-omp-xxs font-medium text-(--omp-accent) hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-45"
							>
								<Play size={10} className="shrink-0" />
								<span>{t("bots.groupSession.resume")}</span>
							</button>
						)}
						{onExtend && (
							<button
								type="button"
								data-session-extend={session.id}
								disabled={actionBusy !== null}
								onClick={() => void runSessionAction("extend", () => onExtend(session.groupId, session.id, 1))}
								className="omp-bot-row inline-flex items-center gap-0.5 rounded-lg border border-(--omp-border-muted) px-2 py-1 text-omp-xxs font-medium text-(--omp-text-secondary) hover:border-(--omp-accent)/45 hover:text-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-45"
							>
								<Plus size={10} className="shrink-0" />
								<span>{t("bots.groupSession.extendOneRound")}</span>
							</button>
						)}
						{onCancel && (
							<button
								type="button"
								disabled={actionBusy !== null}
								onClick={() => void runSessionAction("cancel", () => onCancel(session.id))}
								aria-label={t("bots.stopRun")}
								title={t("bots.stopRun")}
								className="omp-bot-row inline-flex items-center gap-1 rounded-lg border border-(--omp-error)/30 bg-(--omp-error-dim) px-2 py-1 text-omp-xxs font-medium text-(--omp-error) hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-45"
							>
								<Square size={9} className="fill-current" />
								<span>{t("bots.stopRun")}</span>
							</button>
						)}
					</div>
				</div>

				{/* GPU-compositor scaleX round progress rail */}
				<div className="h-[3px] w-full overflow-hidden rounded-full bg-(--omp-selected-bg)">
					<div
						className="omp-group-round-bar h-full w-full rounded-full bg-(--omp-accent)"
						style={{ transform: `scaleX(${progressRatio})` }}
					/>
				</div>

				{/* Responsive live ticker — wraps cleanly in narrow layouts */}
				<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-omp-xxs text-(--omp-muted)">
					{session.humanIntervened && (
						<span className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full bg-(--omp-accent-dim) px-2 py-0.5 font-medium text-(--omp-accent)">
							<Hand size={10} className="shrink-0" />
							<span className="truncate">{t("bots.groupSession.humanSteered")}</span>
						</span>
					)}
					<span className="min-w-0 flex-1 truncate">
						<span className="font-medium text-(--omp-text-secondary)">{tickerText}</span>
						{latestMessagePreview && <span className="text-(--omp-dim)"> · {latestMessagePreview}</span>}
					</span>
				</div>
			</div>
		);
	}

	const summaryMeta =
		session.status === "concluded"
			? t("bots.groupSession.concludedSummary", {
					rounds: currentRound,
					count: session.participantIds.length,
				})
			: `${
					session.status === "interrupted"
						? t("bots.groupSession.interrupted")
						: session.status === "failed"
							? t("bots.groupSession.failed")
							: t("bots.groupSession.cancelled")
				} · ${t("bots.groupSession.roundProgress", { current: currentRound, max: maxRounds })}`;

	return (
		<div
			data-bot-group-session={session.id}
			data-status={session.status}
			className={cx("omp-bot-surface-subtle flex flex-col text-omp-xs", justSettled && "omp-msg-enter")}
		>
			<div className="flex items-center gap-1.5 px-2.5 py-2">
				<button
					type="button"
					aria-expanded={expanded}
					onClick={handleToggleExpand}
					className="flex min-w-0 flex-1 items-center gap-2 text-left"
				>
					<StatusGlyph status={session.status} />
					<span className="truncate font-medium text-(--omp-text)">{session.groupName}</span>
					<span className="truncate text-omp-xxs text-(--omp-muted)">
						· {summaryMeta}
						{duration ? ` · ${duration}` : ""}
					</span>
					<span className="ml-auto shrink-0 text-(--omp-dim)">
						{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
					</span>
				</button>
				<button
					type="button"
					aria-label={t("bots.groupSession.openWarRoom")}
					title={t("bots.groupSession.openWarRoom")}
					onClick={() => onOpenGroup(session.groupId)}
					className="omp-bot-row flex size-6 shrink-0 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
				>
					<ArrowUpRight size={13} />
				</button>
			</div>

			<Collapse open={expanded}>
				<div className="flex flex-col gap-2 border-t border-(--omp-border-muted)/70 px-3 py-2.5 text-omp-xxs">
					{session.conclusionSummary?.trim() && (
						<div className="rounded-lg bg-(--omp-bg-elevated) px-2.5 py-2 leading-relaxed text-(--omp-text-secondary)">
							{session.conclusionSummary.trim()}
						</div>
					)}

					{roundSummaries.length > 0 ? (
						<div className="flex flex-col gap-2">
							{roundSummaries.map(({ round, entries, passedNames }) => (
								<div key={round} className="flex flex-col gap-1">
									<div className="font-medium text-(--omp-dim)">{formatRoundLabel(round, t)}</div>
									{entries.map(entry => (
										<div key={entry.id} className="flex items-baseline gap-1.5 text-(--omp-text-secondary)">
											{entry.speakerName && (
												<span className="shrink-0 font-semibold text-(--omp-text)">
													{entry.speakerName}
												</span>
											)}
											{entry.role && (
												<span className="max-w-[110px] shrink-0 truncate rounded bg-(--omp-selected-bg) px-1 py-px text-(--omp-dim)">
													{entry.role}
												</span>
											)}
											<span className="min-w-0 truncate text-(--omp-muted)">{entry.preview}</span>
										</div>
									))}
									{passedNames.length > 0 && (
										<div className="inline-flex items-center gap-1 text-(--omp-dim)">
											<Check size={10} className="shrink-0 text-(--omp-success)" />
											<span className="truncate">
												{t("bots.groupSession.passedQuietly", { names: passedNames.join(", ") })}
											</span>
										</div>
									)}
								</div>
							))}
						</div>
					) : (
						<div className="text-(--omp-muted)">{session.topic}</div>
					)}
				</div>
			</Collapse>
		</div>
	);
});
