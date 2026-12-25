/** Core 19 performs handoff in the background within the current session. */
import { Handshake } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { focusedTabRpc, type TabRpc } from "../../lib/tab-rpc";
import { useForkHandoffStore } from "../../stores/fork-handoff";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { Button, LongTaskStatus, Modal, TextArea } from "../common";

interface TabHandoffRun {
	rpc: TabRpc;
	startedAt: number;
	stopRequested: boolean;
	stopping: boolean;
}

export function HandoffDialog() {
	const t = useT();
	const activeTabId = useTabsStore(state => state.activeTabId);
	const currentTabKey = activeTabId ?? "__default__";
	const open = useForkHandoffStore(state => state.handoffDialogOpen);
	const close = useForkHandoffStore(state => state.closeHandoffDialog);
	const isCompacting = useSessionStore(state => state.isCompacting);
	const manualMaintenance = useSessionStore(state => state.manualMaintenance);
	const messageCount = useSessionStore(state => state.messageCount);
	const sidecarReady = useSessionStore(state => state.status) === "ready";
	const [instructionsByTab, setInstructionsByTab] = useState<Record<string, string>>({});
	const [localModeByTab, setLocalModeByTab] = useState<Record<string, boolean>>({});
	const [errorByTab, setErrorByTab] = useState<Record<string, string | null>>({});
	const [runsByTab, setRunsByTab] = useState<Record<string, { startedAt: number; stopping: boolean }>>({});
	const textRef = useRef<HTMLTextAreaElement>(null);
	// Scope in-flight handoff operations per tab so a handoff in Tab A never blocks or leaks into Tab B.
	const activeRunsRef = useRef(new Map<string, TabHandoffRun>());
	const openRef = useRef(open);
	openRef.current = open;
	const mountedRef = useRef(true);

	const instructions = instructionsByTab[currentTabKey] ?? "";
	const localMode = localModeByTab[currentTabKey] ?? false;
	const error = errorByTab[currentTabKey] ?? null;
	const currentRun = runsByTab[currentTabKey];
	const running = currentRun !== undefined;
	const stopping = currentRun?.stopping ?? false;
	const stageStartedAt = currentRun?.startedAt ?? 0;

	const setInstructions = (value: string) => setInstructionsByTab(prev => ({ ...prev, [currentTabKey]: value }));
	const setLocalMode = (value: boolean) => setLocalModeByTab(prev => ({ ...prev, [currentTabKey]: value }));

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (!open || activeRunsRef.current.has(currentTabKey)) return;
		setErrorByTab(prev => ({ ...prev, [currentTabKey]: null }));
		setLocalModeByTab(prev => ({ ...prev, [currentTabKey]: false }));
		let cancelled = false;
		const rafId = requestAnimationFrame(() => {
			if (!cancelled) textRef.current?.focus();
		});
		return () => {
			cancelled = true;
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
		};
	}, [open, currentTabKey]);

	const reportError = (tabKey: string, cause: unknown) => {
		const message = describeError(cause);
		if (mountedRef.current) setErrorByTab(prev => ({ ...prev, [tabKey]: message }));
		const focusedKey = useTabsStore.getState().activeTabId ?? "__default__";
		if (!openRef.current || !mountedRef.current || focusedKey !== tabKey) toast({ variant: "error", message });
	};

	const cancel = async () => {
		const run = activeRunsRef.current.get(currentTabKey);
		if (!run) {
			close();
			return;
		}
		if (run.stopRequested) return;
		run.stopRequested = true;
		run.stopping = true;
		setRunsByTab(prev =>
			prev[currentTabKey] ? { ...prev, [currentTabKey]: { ...prev[currentTabKey], stopping: true } } : prev,
		);
		try {
			// Full abort also stops the main response, loop and goal; only cancel maintenance.
			const response = await run.rpc.abortCompaction();
			if (!response.success) throw new Error(response.error);
		} catch (cause) {
			run.stopRequested = false;
			run.stopping = false;
			if (mountedRef.current) {
				setRunsByTab(prev =>
					prev[currentTabKey] ? { ...prev, [currentTabKey]: { ...prev[currentTabKey], stopping: false } } : prev,
				);
			}
			reportError(currentTabKey, cause);
		}
	};

	const blockedReason =
		!running && (isCompacting || manualMaintenance !== null)
			? t("handoff.blockedCompacting")
			: messageCount === 0
				? t("handoff.blockedEmpty")
				: null;

	const submit = async () => {
		const originTabKey = currentTabKey;
		if (!sidecarReady || activeRunsRef.current.has(originTabKey) || blockedReason !== null) return;
		const rpc = focusedTabRpc();
		const startedAt = Date.now();
		const run: TabHandoffRun = { rpc, startedAt, stopRequested: false, stopping: false };
		activeRunsRef.current.set(originTabKey, run);
		setRunsByTab(prev => ({ ...prev, [originTabKey]: { startedAt, stopping: false } }));
		setErrorByTab(prev => ({ ...prev, [originTabKey]: null }));
		try {
			const trimmed = instructions.trim();
			const promptArg = !localMode && trimmed.length > 0 ? trimmed : undefined;
			const response = localMode ? await rpc.handoff(undefined, true) : await rpc.handoff(promptArg);
			if (!response.success) throw new Error(response.error);
			const savedPath = localMode
				? (response.data as { savedPath?: string } | null | undefined)?.savedPath
				: undefined;
			// Core returns {} (or { savedPath } for local handoff). Never fork or replace
			// live transcript state here; manual_compaction_end refreshes it safely.
			if (mountedRef.current) {
				setInstructionsByTab(prev => ({ ...prev, [originTabKey]: "" }));
				setLocalModeByTab(prev => ({ ...prev, [originTabKey]: false }));
			}
			if ((useTabsStore.getState().activeTabId ?? "__default__") === originTabKey) {
				close();
			}
			toast({
				variant: "success",
				title: t("handoff.successTitle"),
				message: savedPath ? savedPath : t("handoff.success"),
			});
		} catch (cause) {
			if (run.stopRequested && /cancel|abort/i.test(describeError(cause))) {
				toast({ variant: "info", message: t("handoff.cancelled") });
			} else {
				reportError(originTabKey, cause);
			}
		} finally {
			activeRunsRef.current.delete(originTabKey);
			if (mountedRef.current) {
				setRunsByTab(prev => {
					const { [originTabKey]: _removed, ...rest } = prev;
					return rest;
				});
			}
		}
	};

	return (
		<Modal open={open} onClose={close} title={t("handoff.title")} size="md">
			<div className="flex flex-col gap-3">
				<div className="flex items-start gap-2.5 rounded-md border border-(--omp-border-muted) bg-transparent px-3 py-2.5">
					<Handshake className="mt-0.5 shrink-0 text-(--omp-accent)" size={14} />
					<p className="text-omp-sm leading-relaxed text-(--omp-muted)">{t("handoff.desc")}</p>
				</div>
				<TextArea
					autoGrow
					disabled={running || localMode}
					hint={t("handoff.instructionsHint")}
					label={t("handoff.instructionsLabel")}
					maxLength={2000}
					onChange={event => setInstructions(event.target.value)}
					placeholder={t("handoff.instructionsPlaceholder")}
					ref={textRef}
					rows={3}
					value={instructions}
				/>
				<label className="flex cursor-pointer items-center gap-2 text-omp-sm text-(--omp-text-secondary)">
					<input
						type="checkbox"
						checked={localMode}
						disabled={running}
						onChange={event => setLocalMode(event.target.checked)}
						className="h-3.5 w-3.5 accent-(--omp-accent)"
					/>
					<span>{t("handoff.localLabel")}</span>
				</label>
				{blockedReason !== null && (
					<div className="rounded-md border border-[color-mix(in_srgb,var(--omp-warning)_35%,transparent)] bg-transparent px-3 py-2 text-omp-sm text-(--omp-warning)">
						{blockedReason}
					</div>
				)}
				{error !== null && (
					<div className="rounded-md border border-[var(--omp-error)] bg-transparent px-3 py-2 text-omp-sm text-[var(--omp-error)]">
						{error}
					</div>
				)}
				{running && (
					<LongTaskStatus
						label={t(stopping ? "handoff.stopping" : "handoff.generating")}
						slowHint={t("chat.maintenance.slow")}
						startedAt={stageStartedAt}
					/>
				)}
				<div className="flex justify-end gap-2">
					<Button disabled={stopping} onClick={() => void cancel()} type="button" variant="ghost">
						{t(running ? "handoff.stop" : "common.cancel")}
					</Button>
					<Button
						disabled={blockedReason !== null || !sidecarReady}
						loading={running}
						onClick={() => void submit()}
						title={blockedReason ?? (!sidecarReady ? t("sidecar.notResponding") : undefined)}
						type="button"
						variant="primary"
					>
						{t("handoff.start")}
					</Button>
				</div>
			</div>
		</Modal>
	);
}
