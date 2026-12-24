import { Brain, Check, Pencil, Pin, Plus, Search, Trash2, X } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type { BotMemoryItem, BotMemoryKind, BotMemoryScope } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";

export interface BotMemoryPanelProps {
	botId?: string | null;
	groupId?: string | null;
}

const KINDS: readonly BotMemoryKind[] = ["fact", "preference", "procedure", "decision", "note"];

export function BotMemoryPanel({ botId, groupId }: BotMemoryPanelProps) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionState = useBotHostStore(s => s.connectionState);
	const listMemories = useBotHostStore(s => s.listMemories);
	const addMemory = useBotHostStore(s => s.addMemory);
	const updateMemory = useBotHostStore(s => s.updateMemory);
	const deleteMemory = useBotHostStore(s => s.deleteMemory);

	const defaultScope: BotMemoryScope = botId ? "bot" : groupId ? "group" : "team";
	const [scope, setScope] = useState<BotMemoryScope>(defaultScope);
	const [query, setQuery] = useState("");
	const [items, setItems] = useState<BotMemoryItem[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const requestIdRef = useRef(0);

	// New memory composer
	const [draftContent, setDraftContent] = useState("");
	const [draftKind, setDraftKind] = useState<BotMemoryKind>("fact");
	const [draftPinned, setDraftPinned] = useState(false);
	const [saving, setSaving] = useState(false);

	// Inline edit state
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editContent, setEditContent] = useState("");
	const [editKind, setEditKind] = useState<BotMemoryKind>("fact");
	const [deleteTarget, setDeleteTarget] = useState<BotMemoryItem | null>(null);
	const [deleting, setDeleting] = useState(false);

	useEffect(() => {
		if (scope === "bot" && !botId) setScope(groupId ? "group" : "team");
		if (scope === "group" && !groupId) setScope(botId ? "bot" : "team");
	}, [botId, groupId, scope]);

	const scopeId =
		scope === "user" || scope === "team" ? "global" : scope === "group" ? (groupId ?? "") : (botId ?? "");
	const memoryRev = useBotHostStore(
		s => (scopeId ? s.memoryRevByScope[`${scope}:${scopeId}`] : undefined) ?? s.memoryRevByScope["*"] ?? 0,
	);
	const canQuery = hostMode === "local" || connectionState === "connected";

	const refresh = useCallback(async () => {
		const reqId = ++requestIdRef.current;
		if (!canQuery || !scopeId) {
			setItems([]);
			setLoading(false);
			return;
		}
		setLoading(true);
		setError(null);
		try {
			const next = await listMemories({
				scope,
				scopeId,
				...(query.trim() ? { query: query.trim() } : {}),
				limit: 100,
			});
			if (reqId !== requestIdRef.current) return;
			setItems(next);
		} catch (err) {
			if (reqId !== requestIdRef.current) return;
			setError(botErrorMessage(err));
		} finally {
			if (reqId === requestIdRef.current) setLoading(false);
		}
	}, [canQuery, listMemories, query, scope, scopeId]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: memoryRev triggers live reload when bot writes memory
	useEffect(() => {
		const timer = window.setTimeout(() => {
			void refresh();
		}, 120);
		return () => window.clearTimeout(timer);
	}, [refresh, memoryRev]);

	const handleAdd = async (event: FormEvent) => {
		event.preventDefault();
		const text = draftContent.trim();
		if (!text || !scopeId || saving) return;
		setSaving(true);
		setError(null);
		try {
			await addMemory({
				scope,
				scopeId,
				content: text,
				kind: draftKind,
				pinned: draftPinned,
				author: "user",
			});
			setDraftContent("");
			setDraftPinned(false);
			await refresh();
		} catch (err) {
			setError(botErrorMessage(err));
		} finally {
			setSaving(false);
		}
	};

	const handleTogglePin = async (item: BotMemoryItem) => {
		setError(null);
		try {
			await updateMemory(item.id, { pinned: !item.pinned });
			await refresh();
		} catch (err) {
			setError(botErrorMessage(err));
		}
	};

	const handleSaveEdit = async (id: string) => {
		const text = editContent.trim();
		if (!text) return;
		setError(null);
		try {
			await updateMemory(id, { content: text, kind: editKind });
			setEditingId(null);
			await refresh();
		} catch (err) {
			setError(botErrorMessage(err));
		}
	};

	const handleConfirmDelete = async () => {
		if (!deleteTarget || deleting) return;
		setDeleting(true);
		setError(null);
		try {
			await deleteMemory(deleteTarget.id);
			setItems(prev => prev.filter(item => item.id !== deleteTarget.id));
			setDeleteTarget(null);
		} catch (err) {
			setError(botErrorMessage(err));
		} finally {
			setDeleting(false);
		}
	};

	const scopes: Array<{ id: BotMemoryScope; label: string }> = [
		...(botId ? [{ id: "bot" as const, label: t("bots.memory.scope.bot") }] : []),
		...(groupId ? [{ id: "group" as const, label: t("bots.memory.scope.group") }] : []),
		{ id: "team", label: t("bots.memory.scope.team") },
		{ id: "user", label: t("bots.memory.scope.user") },
	];

	return (
		<section className="omp-bot-card flex h-full min-h-0 flex-col p-3" data-bot-memory-panel="">
			<div className="flex items-center justify-between gap-2">
				<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
					<Brain size={13} className="shrink-0 text-(--omp-accent)" />
					<h3>{t("bots.memory.title")}</h3>
				</div>
				<span className="text-omp-xxs tabular-nums text-(--omp-muted)">{items.length}</span>
			</div>

			<div className="mt-2 flex flex-wrap items-center gap-1">
				{scopes.map(tab => (
					<button
						key={tab.id}
						type="button"
						aria-pressed={scope === tab.id}
						onClick={() => setScope(tab.id)}
						className={cx(
							"rounded-lg border px-2 py-0.5 text-omp-xxs font-medium transition-colors",
							scope === tab.id
								? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
								: "border-(--omp-border-muted) text-(--omp-muted) hover:text-(--omp-text)",
						)}
					>
						{tab.label}
					</button>
				))}
			</div>

			<div className="relative mt-2 shrink-0">
				<Search
					size={12}
					className="pointer-events-none absolute top-1/2 left-2.5 z-1 -translate-y-1/2 text-(--omp-muted)"
				/>
				<Input
					fieldSize="xs"
					aria-label={t("bots.memory.searchPlaceholder")}
					value={query}
					onChange={event => setQuery(event.target.value)}
					placeholder={t("bots.memory.searchPlaceholder")}
					className="min-h-7 pl-7"
				/>
			</div>

			{error && (
				<div className="mt-2 shrink-0">
					<BotActionError message={error} onDismiss={() => setError(null)} />
				</div>
			)}

			<form className="mt-2 flex shrink-0 flex-col gap-1.5" onSubmit={event => void handleAdd(event)}>
				<Input
					fieldSize="xs"
					aria-label={t("bots.memory.addPlaceholder")}
					value={draftContent}
					onChange={event => setDraftContent(event.target.value)}
					placeholder={t("bots.memory.addPlaceholder")}
					className="min-h-8"
				/>
				<div className="flex items-center justify-between gap-1.5">
					<div className="flex items-center gap-1.5">
						<select
							aria-label={t("bots.memory.tabLabel")}
							value={draftKind}
							onChange={event => setDraftKind(event.target.value as BotMemoryKind)}
							className="h-7 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-1.5 text-omp-xxs text-(--omp-text)"
						>
							{KINDS.map(kind => (
								<option key={kind} value={kind}>
									{t(`bots.memory.kind.${kind}`)}
								</option>
							))}
						</select>
						<button
							type="button"
							aria-pressed={draftPinned}
							onClick={() => setDraftPinned(v => !v)}
							className={cx(
								"inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-omp-xxs transition-colors",
								draftPinned
									? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
									: "border-(--omp-border-muted) text-(--omp-muted) hover:text-(--omp-text)",
							)}
						>
							<Pin size={11} />
							<span>{t("bots.memory.pin")}</span>
						</button>
					</div>
					<Button
						type="submit"
						size="sm"
						variant="secondary"
						disabled={saving || !draftContent.trim() || !canQuery}
					>
						<Plus size={12} className="mr-1" />
						{t("bots.memory.add")}
					</Button>
				</div>
			</form>

			<div className="mt-2.5 flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-0.5">
				{loading && items.length === 0 ? (
					<div className="py-3 text-center text-omp-xxs text-(--omp-muted)">{t("common.loading")}</div>
				) : items.length === 0 ? (
					<div className="py-3 text-center text-omp-xxs text-(--omp-muted)">{t("bots.memory.empty")}</div>
				) : (
					items.map(item => {
						const isEditing = editingId === item.id;
						return (
							<div
								key={item.id}
								className="omp-bot-surface-subtle flex flex-col gap-1 rounded-lg px-2.5 py-1.5 text-omp-xxs"
							>
								{isEditing ? (
									<div className="flex flex-col gap-1.5">
										<Input
											fieldSize="xs"
											aria-label={t("bots.memory.tabLabel")}
											value={editContent}
											onChange={event => setEditContent(event.target.value)}
											className="min-h-7"
										/>
										<div className="flex items-center justify-between gap-1">
											<select
												aria-label={t("bots.memory.tabLabel")}
												value={editKind}
												onChange={event => setEditKind(event.target.value as BotMemoryKind)}
												className="h-6 rounded border border-(--omp-border) bg-(--omp-input-bg) px-1 text-omp-xxs text-(--omp-text)"
											>
												{KINDS.map(kind => (
													<option key={kind} value={kind}>
														{t(`bots.memory.kind.${kind}`)}
													</option>
												))}
											</select>
											<div className="flex items-center gap-1">
												<button
													type="button"
													aria-label={t("common.cancel")}
													onClick={() => setEditingId(null)}
													className="rounded p-1 text-(--omp-muted) hover:text-(--omp-text)"
												>
													<X size={12} />
												</button>
												<button
													type="button"
													aria-label={t("common.save")}
													onClick={() => void handleSaveEdit(item.id)}
													className="rounded p-1 text-(--omp-accent) hover:opacity-80"
												>
													<Check size={12} />
												</button>
											</div>
										</div>
									</div>
								) : (
									<>
										<div className="flex items-start justify-between gap-2">
											<p className="min-w-0 flex-1 break-words leading-snug text-(--omp-text)">
												{item.content}
											</p>
											<div className="flex shrink-0 items-center gap-0.5">
												<button
													type="button"
													aria-label={t("bots.memory.pin")}
													aria-pressed={item.pinned}
													title={t("bots.memory.pin")}
													onClick={() => void handleTogglePin(item)}
													className={cx(
														"rounded p-1 transition-colors",
														item.pinned
															? "text-(--omp-accent)"
															: "text-(--omp-muted) hover:text-(--omp-text)",
													)}
												>
													<Pin size={11} />
												</button>
												<button
													type="button"
													aria-label={t("common.edit")}
													title={t("common.edit")}
													onClick={() => {
														setEditingId(item.id);
														setEditContent(item.content);
														setEditKind(item.kind);
													}}
													className="rounded p-1 text-(--omp-muted) hover:text-(--omp-text)"
												>
													<Pencil size={11} />
												</button>
												<button
													type="button"
													aria-label={t("common.delete")}
													title={t("common.delete")}
													onClick={() => setDeleteTarget(item)}
													className="rounded p-1 text-(--omp-muted) hover:text-(--omp-error)"
												>
													<Trash2 size={11} />
												</button>
											</div>
										</div>
										<div className="flex items-center gap-1.5 text-omp-xxs text-(--omp-muted)">
											<span className="rounded bg-(--omp-input-bg) px-1.5 py-0.5">
												{t(`bots.memory.kind.${item.kind}`)}
											</span>
											{item.pinned && (
												<span className="font-medium text-(--omp-accent)">{t("bots.memory.pinned")}</span>
											)}
											<span className="truncate">{item.author}</span>
										</div>
									</>
								)}
							</div>
						);
					})
				)}
			</div>
			<ConfirmDialog
				open={deleteTarget !== null}
				busy={deleting}
				title={t("bots.memory.deleteTitle")}
				message={t("bots.memory.deleteConfirm")}
				confirmLabel={t("common.delete")}
				cancelLabel={t("common.cancel")}
				onCancel={() => {
					if (!deleting) setDeleteTarget(null);
				}}
				onConfirm={() => void handleConfirmDelete()}
			/>
		</section>
	);
}
