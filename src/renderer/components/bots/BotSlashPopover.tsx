import {
	Activity,
	Brain,
	CalendarClock,
	Download,
	MessageCircleQuestion,
	Minimize2,
	RotateCcw,
	Sparkles,
	Square,
	Users,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useBotHostStore } from "../../stores/bot-host";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotSlashItem {
	id: string;
	command: string;
	label: string;
	description: string;
	kind: "builtin" | "skill";
	insertText?: string;
}

export interface BotSlashPopoverProps {
	open: boolean;
	query: string;
	selectedIndex: number;
	scope?: "bot" | "group";
	botId?: string;
	id?: string;
	onSelect: (item: BotSlashItem) => void;
	onItemsChange?: (items: BotSlashItem[]) => void;
	onDismiss?: () => void;
	onHoverIndex?: (index: number) => void;
}

export function BotSlashPopover({
	open,
	query,
	selectedIndex,
	scope = "bot",
	botId,
	id,
	onSelect,
	onItemsChange,
	onDismiss,
	onHoverIndex,
}: BotSlashPopoverProps) {
	const t = useT();
	const popoverRef = useRef<HTMLDivElement>(null);
	const hostMode = useBotHostStore(s => s.hostMode);
	const canAside = useBotHostStore(s => s.hostMode === "local" || s.hostCapabilities.includes("bot-aside"));
	const connectionState = useBotHostStore(s => s.connectionState);
	const [skills, setSkills] = useState<Array<{ name: string; description: string }>>([]);
	const loadedScopeRef = useRef<string | null>(null);
	const scopeKey = `${hostMode}:${botId ?? ""}`;

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		if (loadedScopeRef.current !== null && loadedScopeRef.current !== scopeKey) {
			setSkills([]);
		}
		if (hostMode !== "local" && connectionState === "reconnecting") return;
		void (async () => {
			try {
				const botSkills = await useBotHostStore.getState().listSkills(botId);
				if (cancelled) return;
				if (botSkills.length > 0) {
					loadedScopeRef.current = scopeKey;
					setSkills(
						botSkills.map(s => ({
							name: s.name.trim(),
							description: (s.description ?? "").trim(),
						})),
					);
					return;
				}
				// Fallback to local coding-tab RPC only in local mode when bot skill listing returned empty.
				if (hostMode === "local") {
					const getSkills = window.omp?.rpc?.getSkills;
					if (typeof getSkills === "function") {
						const res = await getSkills();
						if (cancelled) return;
						if (res?.success) {
							const data = res.data as
								| { skills?: Array<{ name?: string; description?: string; enabled?: boolean }> }
								| undefined;
							const list = Array.isArray(data?.skills)
								? data.skills
										.filter(s => typeof s.name === "string" && s.name.trim() && s.enabled !== false)
										.map(s => ({
											name: s.name!.trim(),
											description: typeof s.description === "string" ? s.description.trim() : "",
										}))
								: [];
							loadedScopeRef.current = scopeKey;
							setSkills(list);
							return;
						}
					}
				}
				loadedScopeRef.current = scopeKey;
				setSkills([]);
			} catch {
				if (!cancelled) {
					loadedScopeRef.current = scopeKey;
					setSkills([]);
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [botId, connectionState, hostMode, open, scopeKey]);

	const items = useMemo<BotSlashItem[]>(() => {
		const builtins: BotSlashItem[] = [
			...(canAside
				? [
						{
							id: "btw",
							command: "/btw",
							label: "/btw",
							description: t("bots.slash.btw"),
							kind: "builtin" as const,
							insertText: "/btw ",
						},
					]
				: []),
			{
				id: "stop",
				command: "/stop",
				label: "/stop",
				description: t("bots.slash.stop"),
				kind: "builtin",
			},
			...(scope === "group"
				? [
						{
							id: "roundtable",
							command: "/roundtable",
							label: "/roundtable",
							description: t("bots.slash.roundtable"),
							kind: "builtin" as const,
							insertText: "/roundtable ",
						},
					]
				: []),
			...(scope === "bot"
				? [
						{
							id: "reset",
							command: "/reset",
							label: "/reset",
							description: t("bots.slash.reset"),
							kind: "builtin" as const,
						},
					]
				: []),
			{
				id: "memory",
				command: "/memory",
				label: "/memory",
				description: t("bots.slash.memory"),
				kind: "builtin",
			},
			{
				id: "routine",
				command: "/routine",
				label: "/routine",
				description: t("bots.slash.routine"),
				kind: "builtin",
			},
			{
				id: "compact",
				command: "/compact",
				label: "/compact",
				description: t("bots.slash.compact"),
				kind: "builtin",
			},
			{
				id: "export",
				command: "/export",
				label: "/export",
				description: t("bots.slash.export"),
				kind: "builtin",
			},
			{
				id: "logs",
				command: "/logs",
				label: "/logs",
				description: t("bots.slash.logs"),
				kind: "builtin",
			},
		];
		const skillItems: BotSlashItem[] = skills.map(skill => ({
			id: `skill:${skill.name}`,
			command: `/skill:${skill.name}`,
			label: `/skill:${skill.name}`,
			description: skill.description || t("bots.slash.skillDefault"),
			kind: "skill",
			insertText: t("bots.slash.skillPrefix", { name: skill.name }),
		}));
		const all = [...builtins, ...skillItems];
		const needle = query.trim().toLowerCase();
		if (!needle) return all;
		return all.filter(
			item => item.command.toLowerCase().includes(needle) || item.description.toLowerCase().includes(needle),
		);
	}, [canAside, query, scope, skills, t]);

	const workspaceActive = useBotWorkspaceActive();
	const visible = workspaceActive && open && items.length > 0;

	useEffect(() => {
		onItemsChange?.(open ? items : []);
	}, [items, onItemsChange, open]);

	useEffect(() => {
		if (!visible || !onDismiss) return;
		const onPointerDown = (event: PointerEvent) => {
			if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
				onDismiss();
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || event.defaultPrevented) return;
			if (event.key === "Escape") {
				if (document.querySelector('[role="dialog"]')) return;
				event.preventDefault();
				event.stopPropagation();
				onDismiss();
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [visible, onDismiss]);

	useEffect(() => {
		if (!visible) return;
		const activeEl = popoverRef.current?.querySelector<HTMLElement>(`[data-slash-option-idx="${selectedIndex}"]`);
		activeEl?.scrollIntoView?.({ block: "nearest" });
	}, [selectedIndex, visible]);

	if (!visible) return null;

	const renderIcon = (item: BotSlashItem) => {
		if (item.kind === "skill") return <Sparkles size={12} className="shrink-0 text-(--omp-accent)" />;
		switch (item.id) {
			case "btw":
				return <MessageCircleQuestion size={12} className="shrink-0 text-(--omp-accent)" />;
			case "stop":
				return <Square size={11} className="shrink-0 text-(--omp-error)" />;
			case "roundtable":
				return <Users size={12} className="shrink-0 text-(--omp-accent)" />;
			case "reset":
				return <RotateCcw size={12} className="shrink-0 text-(--omp-muted)" />;
			case "memory":
				return <Brain size={12} className="shrink-0 text-(--omp-accent)" />;
			case "routine":
				return <CalendarClock size={12} className="shrink-0 text-(--omp-accent)" />;
			case "compact":
				return <Minimize2 size={12} className="shrink-0 text-(--omp-muted)" />;
			case "export":
				return <Download size={12} className="shrink-0 text-(--omp-accent)" />;
			default:
				return <Activity size={12} className="shrink-0 text-(--omp-muted)" />;
		}
	};

	return (
		<div
			id={id}
			ref={popoverRef}
			role="listbox"
			data-yields-to-dialog=""
			data-bot-slash-popover=""
			aria-label={t("bots.slash.title")}
			className="omp-bot-card omp-msg-enter absolute bottom-full left-0 z-30 mb-2 flex max-h-64 w-[min(360px,100%)] flex-col overflow-y-auto bg-(--omp-bg-elevated) p-1 shadow-(--omp-shadow-lg)"
		>
			{items.map((item, idx) => {
				const active = idx === selectedIndex;
				return (
					<button
						key={item.id}
						id={id ? `${id}-option-${idx}` : undefined}
						data-slash-option-idx={idx}
						type="button"
						role="option"
						aria-selected={active}
						onMouseEnter={() => onHoverIndex?.(idx)}
						onMouseDown={event => {
							event.preventDefault();
						}}
						onClick={() => onSelect(item)}
						className={cx(
							"omp-bot-row flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-omp-xs",
							active ? "omp-bot-row-active text-(--omp-text)" : "text-(--omp-text-secondary)",
						)}
					>
						{renderIcon(item)}
						<span className="shrink-0 font-mono font-medium text-(--omp-text)">{item.label}</span>
						<span className="min-w-0 flex-1 truncate text-omp-xxs text-(--omp-muted)">{item.description}</span>
					</button>
				);
			})}
		</div>
	);
}
