import { Link2, Plug, Plus, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BotConnectorSnapshot } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, Spinner } from "../common";
import { BotConnectorRow } from "./BotConnectorCard";

export interface BotConnectorPopoverProps {
	open: boolean;
	botId: string;
	onClose: () => void;
	onSummaryChange?: (activeCount: number) => void;
}

export function BotConnectorPopover({ open, botId, onClose, onSummaryChange }: BotConnectorPopoverProps) {
	const t = useT();
	const panelRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const searchReqIdRef = useRef(0);
	const [query, setQuery] = useState("");
	const [snapshot, setSnapshot] = useState<BotConnectorSnapshot | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [showAddForm, setShowAddForm] = useState(false);

	// Compact custom MCP binding form state
	const [mcpName, setMcpName] = useState("");
	const [mcpTransport, setMcpTransport] = useState<"http" | "sse" | "stdio">("http");
	const [mcpTarget, setMcpTarget] = useState("");
	const [addingMcp, setAddingMcp] = useState(false);
	const [addError, setAddError] = useState<string | null>(null);

	const loadConnectors = useCallback(
		async (searchQuery: string, refresh = false) => {
			const reqId = ++searchReqIdRef.current;
			setLoading(true);
			setError(null);
			try {
				const snap = await useBotHostStore.getState().searchConnectors(searchQuery, { refresh, botId });
				if (reqId !== searchReqIdRef.current) return;
				setSnapshot(snap);
				onSummaryChange?.(snap.connectedCount + snap.installedPluginCount);
			} catch (err) {
				if (reqId !== searchReqIdRef.current) return;
				const msg = err instanceof Error ? err.message : String(err);
				setError(msg === "Connectors unavailable." ? t("bots.connectors.unavailable") : msg);
			} finally {
				if (reqId === searchReqIdRef.current) setLoading(false);
			}
		},
		[botId, onSummaryChange, t],
	);

	// Prefetch connector summary count once per bot so the composer status dot lights up without opening the popover.
	useEffect(() => {
		let cancelled = false;
		void useBotHostStore
			.getState()
			.searchConnectors("", { botId })
			.then(snap => {
				if (!cancelled) onSummaryChange?.(snap.connectedCount + snap.installedPluginCount);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [botId, onSummaryChange]);

	useEffect(() => {
		if (!open) return;
		const timer = setTimeout(
			() => {
				void loadConnectors(query);
			},
			query ? 180 : 0,
		);
		return () => clearTimeout(timer);
	}, [open, query, loadConnectors]);

	useEffect(() => {
		if (!open) return;
		searchInputRef.current?.focus();
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || event.defaultPrevented) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				onClose();
			}
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target as HTMLElement | null;
			if (target?.closest("[data-bot-connector-trigger]")) return;
			if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
				onClose();
			}
		};
		document.addEventListener("keydown", onKeyDown);
		document.addEventListener("pointerdown", onPointerDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			document.removeEventListener("pointerdown", onPointerDown);
		};
	}, [open, onClose]);

	const handleAddCustomMcp = async () => {
		const cleanName = mcpName.trim();
		const cleanTarget = mcpTarget.trim();
		if (!cleanName || !cleanTarget) return;
		setAddingMcp(true);
		setAddError(null);
		try {
			let mcpConfig: { type: "http" | "sse" | "stdio"; url?: string; command?: string; args?: string[] };
			if (mcpTransport === "stdio") {
				const parts = cleanTarget.split(/\s+/).filter(Boolean);
				mcpConfig = { type: "stdio", command: parts[0] ?? cleanTarget, args: parts.slice(1) };
			} else {
				mcpConfig = { type: mcpTransport, url: cleanTarget };
			}
			const res = await useBotHostStore.getState().runConnectorAction(
				{
					itemType: "mcp",
					action: "add_mcp",
					id: cleanName,
					scope: "user",
					mcpConfig,
				},
				botId,
			);
			if (!res.ok) {
				setAddError(res.error || res.message);
				return;
			}
			setMcpName("");
			setMcpTarget("");
			setShowAddForm(false);
			void loadConnectors(query);
		} catch (err) {
			setAddError(err instanceof Error ? err.message : String(err));
		} finally {
			setAddingMcp(false);
		}
	};

	if (!open) return null;

	return (
		<div
			ref={panelRef}
			role="region"
			aria-label={t("bots.connectors.popoverTitle")}
			data-bot-connector-popover=""
			className="omp-bot-card omp-msg-enter absolute bottom-full left-0 z-30 mb-2 flex max-h-[420px] w-[min(420px,100%)] flex-col overflow-hidden bg-(--omp-bg-elevated) shadow-(--omp-shadow-lg)"
		>
			{/* Header */}
			<div className="flex items-center justify-between gap-2 border-b border-(--omp-border-muted) px-3 py-2.5">
				<div className="flex min-w-0 items-center gap-1.5">
					<Plug size={14} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate text-omp-xs font-semibold text-(--omp-text)">
						{t("bots.connectors.popoverTitle")}
					</span>
					<span className="shrink-0 rounded-full bg-(--omp-badge-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-muted)">
						{t("bots.connectors.sharedBadge")}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					<button
						type="button"
						aria-pressed={showAddForm}
						onClick={() => setShowAddForm(prev => !prev)}
						className={cx(
							"omp-bot-row inline-flex h-6 items-center gap-1 px-2 text-omp-xxs font-medium",
							showAddForm
								? "omp-bot-row-active text-(--omp-text)"
								: "text-(--omp-muted) hover:text-(--omp-text)",
						)}
					>
						<Plus size={12} />
						{t("bots.connectors.addMcpShort")}
					</button>
					<button
						type="button"
						aria-label={t("bots.connectors.refresh")}
						title={t("bots.connectors.refresh")}
						disabled={loading}
						onClick={() => void loadConnectors(query, true)}
						className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
					>
						<RefreshCw size={12} className={cx(loading && "animate-spin")} />
					</button>
					<button
						type="button"
						aria-label={t("common.close")}
						onClick={onClose}
						className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
					>
						<X size={13} />
					</button>
				</div>
			</div>

			{/* Search bar */}
			<div className="border-b border-(--omp-border-muted)/70 px-3 py-2">
				<div className="relative flex items-center">
					<Search size={13} className="pointer-events-none absolute left-2.5 text-(--omp-dim)" />
					<input
						ref={searchInputRef}
						type="search"
						value={query}
						onChange={event => setQuery(event.target.value)}
						placeholder={t("bots.connectors.searchPlaceholder")}
						aria-label={t("bots.connectors.searchPlaceholder")}
						className="h-8 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) pr-2.5 pl-8 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none"
					/>
				</div>
			</div>

			{/* Optional inline Add Custom MCP form */}
			{showAddForm && (
				<div className="border-b border-(--omp-border-muted) px-3 py-2.5">
					<div className="grid grid-cols-[1fr_auto] gap-1.5">
						<input
							type="text"
							value={mcpName}
							onChange={event => setMcpName(event.target.value)}
							placeholder={t("bots.connectors.mcpNamePlaceholder")}
							className="h-7 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none"
						/>
						<select
							value={mcpTransport}
							onChange={event => setMcpTransport(event.target.value as "http" | "sse" | "stdio")}
							aria-label="MCP transport"
							className="h-7 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:outline-none"
						>
							<option value="http">HTTP</option>
							<option value="sse">SSE</option>
							<option value="stdio">STDIO</option>
						</select>
					</div>
					<div className="mt-1.5 flex items-center gap-1.5">
						<input
							type="text"
							value={mcpTarget}
							onChange={event => setMcpTarget(event.target.value)}
							placeholder={
								mcpTransport === "stdio"
									? t("bots.connectors.mcpCommandPlaceholder")
									: t("bots.connectors.mcpUrlPlaceholder")
							}
							className="h-7 min-w-0 flex-1 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none"
						/>
						<Button
							type="button"
							size="sm"
							variant="primary"
							disabled={addingMcp || !mcpName.trim() || !mcpTarget.trim()}
							onClick={() => void handleAddCustomMcp()}
						>
							{addingMcp ? <Spinner size="sm" /> : <Link2 size={12} className="mr-1" />}
							{t("bots.connectors.bindAndConnect")}
						</Button>
					</div>
					{addError && <div className="mt-1.5 text-omp-xxs text-(--omp-error)">{addError}</div>}
				</div>
			)}

			{/* Connector list */}
			<div className="min-h-0 flex-1 overflow-y-auto p-2.5">
				{loading && !snapshot ? (
					<div className="flex items-center justify-center py-8">
						<Spinner label={t("common.loading")} />
					</div>
				) : error ? (
					<div className="rounded-lg bg-(--omp-error-dim) px-3 py-2 text-omp-xs text-(--omp-error)">{error}</div>
				) : snapshot && snapshot.items.length > 0 ? (
					<div className="flex flex-col gap-1.5">
						{snapshot.items.map(item => (
							<BotConnectorRow
								key={`${item.itemType}:${item.id}`}
								item={item}
								botId={botId}
								compact
								onMutated={(_updated, action) => {
									if (action !== "test") void loadConnectors(query);
								}}
							/>
						))}
					</div>
				) : (
					<div className="py-8 text-center text-omp-xs text-(--omp-muted)">{t("bots.connectors.empty")}</div>
				)}
			</div>
		</div>
	);
}
