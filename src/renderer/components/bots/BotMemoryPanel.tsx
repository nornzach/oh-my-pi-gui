import { Brain, Check, GitCommitHorizontal, History, Link2, Pencil, Pin, Plus, Search, Trash2, X } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	BotMemoryItem,
	BotMemoryKind,
	BotMemoryScope,
	BotMemorySourceKind,
	BotMemoryTrustLevel,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotMemoryPanelProps {
	botId?: string | null;
	groupId?: string | null;
}

const KINDS: readonly BotMemoryKind[] = ["fact", "preference", "procedure", "decision", "note"];

function formatMemorySourceLabel(sourceKind: BotMemorySourceKind): string {
	switch (sourceKind) {
		case "local_git":
			return "git";
		case "sleep_compute":
			return "sleep";
		default:
			return sourceKind;
	}
}

function formatTrustTone(trustLevel: BotMemoryTrustLevel): string {
	if (trustLevel === "trusted_user") return "bg-(--omp-success-dim) text-(--omp-success)";
	if (trustLevel === "untrusted_external") return "bg-(--omp-warning-dim) text-(--omp-warning)";
	return "bg-(--omp-selected-bg) text-(--omp-text-secondary)";
}

export function BotMemoryPanel({ botId, groupId }: BotMemoryPanelProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const hostMode = useBotHostStore(s => s.hostMode);
	const connected = useBotHostStore(s => s.connected);
	const connectionState = useBotHostStore(s => s.connectionState);
	const listMemories = useBotHostStore(s => s.listMemories);
	const addMemory = useBotHostStore(s => s.addMemory);
	const updateMemory = useBotHostStore(s => s.updateMemory);
	const deleteMemory = useBotHostStore(s => s.deleteMemory);

	const defaultScope: BotMemoryScope = botId ? "bot" : groupId ? "group" : "team";
	const [scope, setScope] = useState<BotMemoryScope>(defaultScope);
	const [kindFilter, setKindFilter] = useState<"all" | BotMemoryKind>("all");
	const [includeInvalidated, setIncludeInvalidated] = useState(false);
	const [highlightedId, setHighlightedId] = useState<string | null>(null);
	const [pendingFocus, setPendingFocus] = useState<{ id: string; minEpoch: number } | null>(null);
	const [refNotice, setRefNotice] = useState<string | null>(null);
	const [refreshEpoch, setRefreshEpoch] = useState(0);
	const [query, setQuery] = useState("");
	const [items, setItems] = useState<BotMemoryItem[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const requestIdRef = useRef(0);
	const refreshEpochRef = useRef(0);
	const mountedRef = useRef(true);
	const prevQueryRef = useRef("");
	const savingRef = useRef(false);
	const deletingRef = useRef(false);
	const busyItemIdsRef = useRef<Set<string>>(new Set());
	const itemRefs = useRef<Map<string, HTMLDivElement>>(new Map());

	// New memory composer
	const [draftContent, setDraftContent] = useState("");
	const [draftKind, setDraftKind] = useState<BotMemoryKind>("fact");
	const [draftPinned, setDraftPinned] = useState(false);
	const [saving, setSaving] = useState(false);

	// Inline edit state
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editContent, setEditContent] = useState("");
	const [editKind, setEditKind] = useState<BotMemoryKind>("fact");
	const [busyItemIds, setBusyItemIds] = useState<Record<string, boolean>>({});
	const [deleteTarget, setDeleteTarget] = useState<BotMemoryItem | null>(null);
	const [deleting, setDeleting] = useState(false);
	const [deleteError, setDeleteError] = useState<string | null>(null);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			requestIdRef.current += 1;
		};
	}, []);

	useEffect(() => {
		if (scope === "bot" && !botId) setScope(groupId ? "group" : "team");
		if (scope === "group" && !groupId) setScope(botId ? "bot" : "team");
	}, [botId, groupId, scope]);

	const scopeId =
		scope === "user" || scope === "team" ? "global" : scope === "group" ? (groupId ?? "") : (botId ?? "");
	const scopeKey = `${scope}:${scopeId}`;
	const scopeKeyRef = useRef(scopeKey);
	scopeKeyRef.current = scopeKey;

	// biome-ignore lint/correctness/useExhaustiveDependencies: clear transient edit/delete/error states when changing scope or target
	useEffect(() => {
		setEditingId(null);
		setDeleteTarget(null);
		setDeleteError(null);
		setError(null);
		setPendingFocus(null);
		setRefNotice(null);
	}, [scopeKey]);

	const memoryRev = useBotHostStore(
		s => (scopeId ? (s.memoryRevByScope[`${scope}:${scopeId}`] ?? 0) : 0) + (s.memoryRevByScope["*"] ?? 0),
	);
	const canQuery = hostMode === "local" || connected || connectionState === "connected";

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
				...(kindFilter !== "all" ? { kind: kindFilter } : {}),
				...(includeInvalidated ? { includeInvalidated: true } : {}),
				...(query.trim() ? { query: query.trim() } : {}),
				limit: 100,
			});
			if (!mountedRef.current || reqId !== requestIdRef.current) return;
			setItems(next);
		} catch (err) {
			if (!mountedRef.current || reqId !== requestIdRef.current) return;
			setError(botErrorMessage(err));
		} finally {
			if (mountedRef.current && reqId === requestIdRef.current) {
				refreshEpochRef.current += 1;
				setRefreshEpoch(refreshEpochRef.current);
				setLoading(false);
			}
		}
	}, [canQuery, includeInvalidated, kindFilter, listMemories, query, scope, scopeId]);

	const visibleItems = useMemo(
		() => (kindFilter === "all" ? items : items.filter(item => item.kind === kindFilter)),
		[items, kindFilter],
	);
	const itemsById = useMemo(() => new Map(items.map(item => [item.id, item])), [items]);

	useEffect(() => {
		if (!highlightedId) return;
		const timer = window.setTimeout(() => setHighlightedId(null), 2400);
		return () => window.clearTimeout(timer);
	}, [highlightedId]);

	useEffect(() => {
		if (!pendingFocus) return;
		if (visibleItems.some(item => item.id === pendingFocus.id)) {
			const node = itemRefs.current.get(pendingFocus.id);
			if (node) {
				node.scrollIntoView?.({ block: "center", behavior: "smooth" });
				setHighlightedId(pendingFocus.id);
				setPendingFocus(null);
				setRefNotice(null);
			}
			return;
		}
		if (!loading && refreshEpoch >= pendingFocus.minEpoch) {
			setPendingFocus(null);
			setRefNotice(t("bots.memory.refNotFound"));
		}
	}, [loading, pendingFocus, refreshEpoch, t, visibleItems]);

	const handleNavigateMemoryRef = useCallback(
		(targetId: string, enableHistory = false) => {
			setRefNotice(null);
			let willRefetch = false;
			if (enableHistory && !includeInvalidated) {
				setIncludeInvalidated(true);
				willRefetch = true;
			}
			if (kindFilter !== "all") {
				const matched = itemsById.get(targetId);
				if (!matched || matched.kind !== kindFilter) {
					setKindFilter("all");
					willRefetch = true;
				}
			}
			if (!itemsById.has(targetId) && query.trim()) {
				setQuery("");
				willRefetch = true;
			}
			if (!willRefetch) {
				const existingNode = itemRefs.current.get(targetId);
				if (existingNode) {
					existingNode.scrollIntoView?.({ block: "center", behavior: "smooth" });
					setHighlightedId(targetId);
					setPendingFocus(null);
					return;
				}
				if (!loading) {
					setPendingFocus(null);
					setRefNotice(t("bots.memory.refNotFound"));
					return;
				}
			}
			setPendingFocus({ id: targetId, minEpoch: refreshEpochRef.current + 1 });
		},
		[includeInvalidated, itemsById, kindFilter, loading, query, t],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: memoryRev triggers live reload when bot writes memory
	useEffect(() => {
		const queryChanged = prevQueryRef.current !== query;
		prevQueryRef.current = query;
		// Only debounce live search typing; initial open, clearing search, and scope changes load immediately
		// so the panel never flashes "No memories yet" for 120ms (#139) or delays ref navigation (UX-D11).
		if (!queryChanged || !query.trim()) {
			void refresh();
			return;
		}
		const timer = window.setTimeout(() => {
			void refresh();
		}, 120);
		return () => window.clearTimeout(timer);
	}, [refresh, memoryRev, query]);

	const handleAdd = async (event: FormEvent) => {
		event.preventDefault();
		const text = draftContent.trim();
		if (!text || !scopeId || !canQuery || savingRef.current) return;
		const capturedScopeKey = scopeKey;
		savingRef.current = true;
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
			if (!mountedRef.current || scopeKeyRef.current !== capturedScopeKey) return;
			setDraftContent("");
			setDraftPinned(false);
			await refresh();
		} catch (err) {
			if (mountedRef.current && scopeKeyRef.current === capturedScopeKey) {
				setError(botErrorMessage(err));
			}
		} finally {
			savingRef.current = false;
			if (mountedRef.current) setSaving(false);
		}
	};

	const setItemBusy = (id: string, busy: boolean) => {
		if (!mountedRef.current) return;
		setBusyItemIds(prev => {
			if (busy) return { ...prev, [id]: true };
			const next = { ...prev };
			delete next[id];
			return next;
		});
	};

	const handleTogglePin = async (item: BotMemoryItem) => {
		if (!canQuery || busyItemIdsRef.current.has(item.id)) return;
		const capturedScopeKey = scopeKey;
		busyItemIdsRef.current.add(item.id);
		setItemBusy(item.id, true);
		setError(null);
		try {
			await updateMemory(item.id, { pinned: !item.pinned });
			if (mountedRef.current && scopeKeyRef.current === capturedScopeKey) {
				await refresh();
			}
		} catch (err) {
			if (mountedRef.current && scopeKeyRef.current === capturedScopeKey) {
				setError(botErrorMessage(err));
			}
		} finally {
			busyItemIdsRef.current.delete(item.id);
			setItemBusy(item.id, false);
		}
	};

	const handleSaveEdit = async (id: string) => {
		const text = editContent.trim();
		if (!text || !canQuery || busyItemIdsRef.current.has(id)) return;
		const capturedScopeKey = scopeKey;
		busyItemIdsRef.current.add(id);
		setItemBusy(id, true);
		setError(null);
		try {
			await updateMemory(id, { content: text, kind: editKind });
			if (!mountedRef.current || scopeKeyRef.current !== capturedScopeKey) return;
			setEditingId(null);
			await refresh();
		} catch (err) {
			if (mountedRef.current && scopeKeyRef.current === capturedScopeKey) {
				setError(botErrorMessage(err));
			}
		} finally {
			busyItemIdsRef.current.delete(id);
			setItemBusy(id, false);
		}
	};

	const handleConfirmDelete = async () => {
		if (!deleteTarget || deletingRef.current) return;
		if (!canQuery) {
			setDeleteError(t("bots.error.notConnected"));
			return;
		}
		const target = deleteTarget;
		const capturedScopeKey = scopeKey;
		deletingRef.current = true;
		setDeleting(true);
		setDeleteError(null);
		try {
			await deleteMemory(target.id);
			if (!mountedRef.current || scopeKeyRef.current !== capturedScopeKey) return;
			setItems(prev => prev.filter(item => item.id !== target.id));
			setEditingId(prev => (prev === target.id ? null : prev));
			setDeleteTarget(null);
		} catch (err) {
			if (mountedRef.current && scopeKeyRef.current === capturedScopeKey) {
				setDeleteError(botErrorMessage(err));
			}
		} finally {
			deletingRef.current = false;
			if (mountedRef.current) setDeleting(false);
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
				<div className="flex items-center gap-1.5">
					<button
						type="button"
						data-memory-include-invalidated=""
						aria-pressed={includeInvalidated}
						onClick={() => setIncludeInvalidated(v => !v)}
						className={cx(
							"inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-omp-xxs transition-colors",
							includeInvalidated
								? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
								: "border-(--omp-border-muted) text-(--omp-muted) hover:text-(--omp-text)",
						)}
					>
						<History size={10} className="shrink-0" />
						<span>{t("bots.memory.includeHistory")}</span>
					</button>
					<span className="text-omp-xxs tabular-nums text-(--omp-muted)">{visibleItems.length}</span>
				</div>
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

			<div className="mt-1.5 flex flex-wrap items-center gap-1" data-memory-kind-filters="">
				<button
					type="button"
					data-memory-kind-filter="all"
					aria-pressed={kindFilter === "all"}
					onClick={() => setKindFilter("all")}
					className={cx(
						"rounded-md px-1.5 py-0.5 text-omp-xxs transition-colors",
						kindFilter === "all"
							? "bg-(--omp-selected-bg) font-medium text-(--omp-text)"
							: "text-(--omp-dim) hover:text-(--omp-text)",
					)}
				>
					{t("bots.memory.filterAllKinds")}
				</button>
				{KINDS.map(kind => (
					<button
						key={kind}
						type="button"
						data-memory-kind-filter={kind}
						aria-pressed={kindFilter === kind}
						onClick={() => setKindFilter(kind)}
						className={cx(
							"rounded-md px-1.5 py-0.5 text-omp-xxs transition-colors",
							kindFilter === kind
								? "bg-(--omp-selected-bg) font-medium text-(--omp-text)"
								: "text-(--omp-dim) hover:text-(--omp-text)",
						)}
					>
						{t(`bots.memory.kind.${kind}`)}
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

			{refNotice && (
				<div
					data-memory-ref-notice=""
					role="status"
					className="mt-2 flex shrink-0 items-center justify-between gap-2 rounded-lg border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 py-1.5 text-omp-xxs text-(--omp-warning)"
				>
					<span className="min-w-0 flex-1">{refNotice}</span>
					<button
						type="button"
						aria-label={t("common.close")}
						onClick={() => setRefNotice(null)}
						className="shrink-0 rounded p-0.5 text-(--omp-warning) hover:bg-(--omp-warning)/15"
					>
						<X size={11} />
					</button>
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
				{loading && visibleItems.length === 0 ? (
					<div className="py-3 text-center text-omp-xxs text-(--omp-muted)">{t("common.loading")}</div>
				) : visibleItems.length === 0 ? (
					<div className="py-3 text-center text-omp-xxs text-(--omp-muted)">{t("bots.memory.empty")}</div>
				) : (
					visibleItems.map(item => {
						const isEditing = editingId === item.id;
						const isItemBusy = Boolean(busyItemIds[item.id]);
						const isInvalidated = Boolean(item.invalidatedAt);
						const isHighlighted = highlightedId === item.id;
						const confidencePct =
							typeof item.confidence === "number" && Number.isFinite(item.confidence)
								? Math.round(Math.max(0, Math.min(1, item.confidence)) * 100)
								: null;
						return (
							<div
								key={item.id}
								ref={el => {
									if (el) itemRefs.current.set(item.id, el);
									else itemRefs.current.delete(item.id);
								}}
								data-memory-item={item.id}
								data-memory-highlighted={isHighlighted ? "true" : undefined}
								className={cx(
									"omp-bot-surface-subtle flex flex-col gap-1 rounded-lg px-2.5 py-1.5 text-omp-xxs transition-shadow",
									isInvalidated && "border-dashed opacity-70",
									isHighlighted && "ring-2 ring-(--omp-accent)/70",
								)}
							>
								{isEditing ? (
									<div className="flex flex-col gap-1.5">
										<Input
											fieldSize="xs"
											aria-label={t("bots.memory.tabLabel")}
											value={editContent}
											onChange={event => setEditContent(event.target.value)}
											onKeyDown={event => {
												if (isImeKeyEvent(event)) return;
												if (event.key === "Escape") {
													event.preventDefault();
													if (!isItemBusy) setEditingId(null);
												} else if (event.key === "Enter") {
													event.preventDefault();
													void handleSaveEdit(item.id);
												}
											}}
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
													disabled={isItemBusy}
													aria-label={t("common.cancel")}
													onClick={() => setEditingId(null)}
													className="rounded p-1 text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
												>
													<X size={12} />
												</button>
												<button
													type="button"
													disabled={isItemBusy || !editContent.trim() || !canQuery}
													aria-label={t("common.save")}
													onClick={() => void handleSaveEdit(item.id)}
													className="rounded p-1 text-(--omp-accent) hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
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
													disabled={!canQuery || isItemBusy || deleting}
													aria-label={t("bots.memory.pin")}
													aria-pressed={item.pinned}
													title={t("bots.memory.pin")}
													onClick={() => void handleTogglePin(item)}
													className={cx(
														"rounded p-1 transition-colors disabled:cursor-not-allowed disabled:opacity-50",
														item.pinned
															? "text-(--omp-accent)"
															: "text-(--omp-muted) hover:text-(--omp-text)",
													)}
												>
													<Pin size={11} />
												</button>
												<button
													type="button"
													disabled={!canQuery || isItemBusy || deleting}
													aria-label={t("common.edit")}
													title={t("common.edit")}
													onClick={() => {
														setEditingId(item.id);
														setEditContent(item.content);
														setEditKind(item.kind);
													}}
													className="rounded p-1 text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
												>
													<Pencil size={11} />
												</button>
												<button
													type="button"
													disabled={!canQuery || isItemBusy || deleting}
													aria-label={t("common.delete")}
													title={t("common.delete")}
													onClick={() => {
														setDeleteError(null);
														setDeleteTarget(item);
													}}
													className="rounded p-1 text-(--omp-muted) hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-50"
												>
													<Trash2 size={11} />
												</button>
											</div>
										</div>
										<div className="flex flex-wrap items-center gap-1.5 text-omp-xxs text-(--omp-muted)">
											<span className="rounded bg-(--omp-input-bg) px-1.5 py-0.5">
												{t(`bots.memory.kind.${item.kind}`)}
											</span>
											{item.pinned && (
												<span className="font-medium text-(--omp-accent)">{t("bots.memory.pinned")}</span>
											)}
											{isInvalidated && (
												<span
													data-memory-invalidated={item.id}
													title={item.invalidatedAt ?? undefined}
													className="rounded bg-(--omp-warning-dim) px-1.5 py-0.5 font-medium text-(--omp-warning)"
												>
													{t("bots.memory.superseded")}
												</span>
											)}
											{item.sourceKind && (
												<span
													data-memory-source-kind={item.sourceKind}
													className="rounded bg-(--omp-selected-bg) px-1.5 py-0.5 font-mono text-(--omp-text-secondary)"
												>
													{formatMemorySourceLabel(item.sourceKind)}
												</span>
											)}
											{item.trustLevel && (
												<span
													data-memory-trust-level={item.trustLevel}
													className={cx(
														"rounded px-1.5 py-0.5 font-medium",
														formatTrustTone(item.trustLevel),
													)}
												>
													{t(`bots.memory.trust.${item.trustLevel}`)}
												</span>
											)}
											{confidencePct !== null && (
												<span
													data-memory-confidence={item.id}
													className="rounded bg-(--omp-input-bg) px-1.5 py-0.5 tabular-nums text-(--omp-dim)"
												>
													{t("bots.memory.confidence", { pct: confidencePct })}
												</span>
											)}
											<span className="truncate">{item.author}</span>
										</div>
										{(item.supersedesId || (item.links && item.links.length > 0)) && (
											<div className="flex flex-wrap items-center gap-1 pt-0.5 text-omp-xxs">
												{item.supersedesId && (
													<button
														type="button"
														data-memory-supersedes={item.supersedesId}
														onClick={() => {
															if (item.supersedesId) handleNavigateMemoryRef(item.supersedesId, true);
														}}
														className="inline-flex items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-(--omp-muted) transition-colors hover:border-(--omp-accent)/50 hover:text-(--omp-accent)"
													>
														<GitCommitHorizontal size={10} className="shrink-0" />
														<span>
															{t("bots.memory.supersedesLink", {
																id: item.supersedesId.slice(0, 8),
															})}
														</span>
													</button>
												)}
												{item.links?.map(linkId => {
													const target = itemsById.get(linkId);
													const label = target
														? target.content.slice(0, 28) + (target.content.length > 28 ? "…" : "")
														: `#${linkId.slice(0, 8)}`;
													return (
														<button
															key={linkId}
															type="button"
															data-memory-link={linkId}
															title={target?.content ?? linkId}
															onClick={() => handleNavigateMemoryRef(linkId, false)}
															className="inline-flex max-w-[180px] items-center gap-1 rounded bg-(--omp-accent-dim)/60 px-1.5 py-0.5 text-(--omp-accent) transition-colors hover:bg-(--omp-accent-dim)"
														>
															<Link2 size={10} className="shrink-0" />
															<span className="truncate">{label}</span>
														</button>
													);
												})}
											</div>
										)}
									</>
								)}
							</div>
						);
					})
				)}
			</div>
			<ConfirmDialog
				open={workspaceActive && deleteTarget !== null}
				busy={deleting}
				confirmDisabled={!canQuery}
				title={t("bots.memory.deleteTitle")}
				message={t("bots.memory.deleteConfirm")}
				warning={!canQuery ? t("bots.error.notConnected") : deleteError}
				confirmLabel={t("common.delete")}
				cancelLabel={t("common.cancel")}
				onCancel={() => {
					if (!deleting) {
						setDeleteError(null);
						setDeleteTarget(null);
					}
				}}
				onConfirm={() => void handleConfirmDelete()}
			/>
		</section>
	);
}
