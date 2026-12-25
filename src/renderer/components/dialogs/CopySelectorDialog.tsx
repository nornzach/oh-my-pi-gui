import { Check, ClipboardCopy } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CopyTarget } from "../../../shared/rpc-types";
import { flattenCopyTargets } from "../../lib/copy-targets";
import { describeError } from "../../lib/errors";
import { copyText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useTabRpc } from "../../lib/tab-rpc";
import { useSessionStore } from "../../stores/session";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, Modal, Spinner } from "../common";

export function CopySelectorDialog() {
	const tabRpc = useTabRpc();
	const t = useT();
	const sidecarReady = useSessionStore(state => state.status) === "ready";
	const open = useUiStore(state => state.copySelectorOpen);
	const close = useUiStore(state => state.closeCopySelector);
	const [targets, setTargets] = useState<CopyTarget[]>([]);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const openSeq = useRef(0);
	const copyingRef = useRef(false);
	const closeTimerRef = useRef<number | null>(null);

	const clearCloseTimer = useCallback(() => {
		if (closeTimerRef.current !== null) {
			window.clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
	}, []);

	useEffect(() => {
		clearCloseTimer();
		copyingRef.current = false;
		if (!open) {
			openSeq.current++;
			return;
		}
		const seq = ++openSeq.current;
		let cancelled = false;
		setTargets([]);
		setSelectedId(null);
		setCopied(false);
		setError(null);
		if (!sidecarReady) {
			setError(t("common.notConnected"));
			setLoading(false);
			return () => {
				cancelled = true;
				clearCloseTimer();
			};
		}
		setLoading(true);
		void tabRpc
			.getCopyTargets()
			.then(response => {
				if (cancelled || openSeq.current !== seq) return;
				if (!response.success) {
					setError(describeError(response.error));
					return;
				}
				const data = response.data as { targets?: CopyTarget[] } | undefined;
				const next = data?.targets ?? [];
				setTargets(next);
				const firstId = flattenCopyTargets(next)[0]?.target.id ?? null;
				setSelectedId(firstId);
				if (firstId) requestAnimationFrame(() => listRef.current?.focus());
			})
			.catch(cause => {
				if (!cancelled && openSeq.current === seq) setError(describeError(cause));
			})
			.finally(() => {
				if (!cancelled && openSeq.current === seq) setLoading(false);
			});
		return () => {
			cancelled = true;
			openSeq.current++;
			clearCloseTimer();
		};
	}, [clearCloseTimer, open, sidecarReady, t, tabRpc.getCopyTargets]);

	const flat = useMemo(() => flattenCopyTargets(targets), [targets]);
	const selectedIndex = Math.max(
		0,
		flat.findIndex(item => item.target.id === selectedId),
	);
	const selected = flat[selectedIndex]?.target;

	useEffect(() => {
		listRef.current?.querySelector(`[data-copy-index="${selectedIndex}"]`)?.scrollIntoView({ block: "nearest" });
	}, [selectedIndex]);

	const copyTarget = async (target: CopyTarget | undefined): Promise<void> => {
		if (target?.content === undefined || copyingRef.current) return;
		const seq = openSeq.current;
		copyingRef.current = true;
		try {
			if (!(await copyText(target.content))) {
				toast({ variant: "error", message: t("copySelector.failed") });
				return;
			}
			if (openSeq.current !== seq) return;
			setCopied(true);
			toast({ variant: "success", message: target.copyMessage ?? t("copySelector.copied") });
			clearCloseTimer();
			closeTimerRef.current = window.setTimeout(() => {
				closeTimerRef.current = null;
				if (openSeq.current === seq) close();
			}, 250);
		} finally {
			if (openSeq.current === seq) copyingRef.current = false;
		}
	};

	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
		if (isImeKeyEvent(event)) return;
		if (flat.length === 0) return;
		if (event.key === "ArrowDown") {
			event.preventDefault();
			setSelectedId(flat[(selectedIndex + 1) % flat.length]?.target.id ?? null);
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			setSelectedId(flat[(selectedIndex - 1 + flat.length) % flat.length]?.target.id ?? null);
		} else if (event.key === "Enter") {
			event.preventDefault();
			void copyTarget(selected);
		}
	};

	return (
		<Modal
			bodyClassName="p-0"
			initialFocus="panel"
			onClose={close}
			open={open}
			size="lg"
			title={t("copySelector.title")}
		>
			<div className="grid h-[62vh] min-h-0 grid-cols-[minmax(220px,0.9fr)_minmax(0,1.3fr)]" onKeyDown={onKeyDown}>
				<div
					className="min-h-0 overflow-y-auto border-r border-(--omp-border-muted) p-2 outline-none"
					ref={listRef}
					tabIndex={-1}
				>
					{error ? (
						<div className="p-4 text-omp-xs text-[var(--omp-error)]">{error}</div>
					) : loading ? (
						<div className="flex items-center justify-center gap-2 p-8 text-omp-xs text-(--omp-dim)">
							<Spinner size="sm" /> {t("copySelector.loading")}
						</div>
					) : flat.length === 0 ? (
						<div className="p-8 text-center text-omp-xs text-(--omp-dim)">{t("copySelector.empty")}</div>
					) : (
						flat.map((item, index) => (
							<button
								className={`flex w-full items-center gap-2 rounded-md py-1.5 pr-2 text-left text-omp-xs ${
									index === selectedIndex
										? "bg-(--omp-selected-bg) text-(--omp-text)"
										: "text-(--omp-dim) hover:bg-(--omp-bg-tertiary)"
								}`}
								data-copy-index={index}
								key={item.target.id}
								onClick={() => setSelectedId(item.target.id)}
								onDoubleClick={() => void copyTarget(item.target)}
								style={{ paddingLeft: `${8 + item.depth * 18}px` }}
								type="button"
							>
								<span className="min-w-0 flex-1 truncate">{item.target.label}</span>
								{item.target.hint && (
									<span className="shrink-0 text-omp-xs opacity-70">{item.target.hint}</span>
								)}
							</button>
						))
					)}
				</div>
				<div className="flex min-h-0 flex-col">
					<div className="min-h-0 flex-1 overflow-auto p-4">
						<div className="mb-2 text-omp-xs font-medium text-(--omp-dim)">{t("copySelector.preview")}</div>
						<pre className="whitespace-pre-wrap break-words font-mono text-omp-xs leading-relaxed text-(--omp-text)">
							{selected?.preview ?? ""}
						</pre>
					</div>
					<div className="flex justify-end border-t border-(--omp-border-muted) p-3">
						<Button
							disabled={selected?.content === undefined}
							onClick={() => void copyTarget(selected)}
							size="sm"
						>
							{copied ? <Check size={13} /> : <ClipboardCopy size={13} />}
							{copied ? t("copySelector.copied") : t("copySelector.copy")}
						</Button>
					</div>
				</div>
			</div>
		</Modal>
	);
}
