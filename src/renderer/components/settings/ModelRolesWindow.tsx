/** Model role assignments and eligible candidates are owned by the backend. */

import { RefreshCw, Save, Tag, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	ActiveModelPreset,
	ModelPresetEntry,
	ModelPresetsResult,
	ModelRoleCandidate,
	ModelRoleEntry,
	ModelRolesResult,
	ThinkingLevel,
} from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useTabRpc } from "../../lib/tab-rpc";
import { type SessionStore, useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { AsyncSection, Button, Modal } from "../common";
import { ModelValueSelect } from "./ModelValueSelect";

const COLOR_MAP: Record<string, string> = {
	success: "var(--omp-success)",
	warning: "var(--omp-warning)",
	accent: "var(--omp-accent)",
	error: "var(--omp-error)",
	info: "var(--omp-link)",
	muted: "var(--omp-muted)",
	dim: "var(--omp-dim)",
	default: "var(--omp-muted)",
};

type ThinkingSelector = ThinkingLevel | "auto";
type Translate = (k: string, p?: Record<string, string | number>) => string;

interface RoleChange {
	role: string;
	modelId: string | null;
	/** Saved by the backend as the selector's `:level` suffix. */
	thinkingLevel?: ThinkingSelector;
	/** Saved level the newly picked model does not offer, so the role falls back to inherit. */
	droppedLevel?: ThinkingSelector;
}

function candidateKey(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

function levelName(level: ThinkingSelector, t: Translate): string {
	return level === "inherit" ? t("modelRoles.thinking.inherit") : t(`input.thinking.name.${level}`);
}

/**
 * The change a model pick makes: the role's explicit level carries over when
 * the new model offers it; otherwise it is dropped and reported, never kept.
 */
function modelPickChange(role: ModelRoleEntry, model: ModelRoleCandidate): RoleChange {
	const saved = role.selected?.thinkingLevel;
	const modelId = candidateKey(model);
	if (saved === undefined || saved === "inherit") return { role: role.id, modelId };
	if (model.thinkingLevels?.includes(saved)) return { role: role.id, modelId, thinkingLevel: saved };
	return { role: role.id, modelId, droppedLevel: saved };
}

function RoleRow({
	role,
	onChange,
	busy,
	sidecarReady,
	t,
}: {
	role: ModelRoleEntry;
	onChange: (change: RoleChange) => void;
	busy: boolean;
	sidecarReady: boolean;
	t: Translate;
}) {
	const color = COLOR_MAP[role.color ?? "default"] ?? COLOR_MAP.default;
	const candidates = role.candidates ?? [];
	// The backend splits the `:level` suffix off; an older sidecar without
	// `selected` still matches unsuffixed selectors verbatim.
	const selectedKey = role.selected ? candidateKey(role.selected) : role.model;
	const currentCandidate = candidates.find(model => candidateKey(model) === selectedKey);
	const savedOnly = role.model && !currentCandidate;
	const savedLevel = role.selected?.thinkingLevel ?? "inherit";
	const levelOptions = currentCandidate?.thinkingLevels ?? [];
	const currentLabel = currentCandidate
		? `${currentCandidate.name} — ${currentCandidate.provider}/${currentCandidate.id}`
		: savedOnly
			? role.model
			: role.model
				? role.model
				: t("modelRoles.default");

	return (
		<div className="omp-list-row flex items-center gap-3 rounded-lg border border-[var(--omp-border-muted)] px-3 py-2.5">
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<div className="flex flex-wrap items-center gap-2">
					<Tag size={12} style={{ color }} />
					<span className="text-omp-lg font-semibold text-[var(--omp-text)]">{role.name}</span>
					{role.tag && (
						<span
							className="rounded px-1.5 py-px text-omp-xxs font-bold tracking-wider"
							style={{ backgroundColor: `${color}20`, color }}
						>
							{role.tag}
						</span>
					)}
					{savedOnly && (
						<span
							data-role-unavailable=""
							className="rounded border border-(--omp-warning)/40 bg-(--omp-warning-dim) px-1.5 py-px text-omp-xxs font-medium text-(--omp-warning)"
						>
							{t("modelRoles.unavailableBadge")}
						</span>
					)}
				</div>
				<span className="text-omp-xs text-[var(--omp-dim)]">
					{t("modelRoles.source", { source: role.source })}
					{role.model && <span className="ml-2">→ {role.model}</span>}
				</span>
				{candidates.length === 0 && (
					<span className="text-omp-xs text-[var(--omp-dim)]">{t("modelRoles.noCandidates")}</span>
				)}
			</div>
			<div className="relative min-w-[180px] max-w-[50%] flex-1">
				<ModelValueSelect
					allowCustom={false}
					ariaLabel={t("modelRoles.select", { role: role.name })}
					candidates={candidates}
					defaultOptionLabel={t("modelRoles.default")}
					disabled={busy || !sidecarReady}
					groupByProvider
					kind="model"
					onCommit={next => {
						if (!next) {
							onChange({ role: role.id, modelId: null });
							return;
						}
						const picked = candidates.find(model => candidateKey(model) === next);
						if (picked) {
							onChange(modelPickChange(role, picked));
						} else {
							onChange({ role: role.id, modelId: next });
						}
					}}
					placeholder={t("modelRoles.default")}
					savedOptionLabel={saved => t("modelRoles.savedSelector", { model: saved })}
					searchPlaceholder={t("modelRoles.search")}
					title={!sidecarReady ? t("modelRoles.notConnected") : undefined}
					triggerClassName="h-7 rounded-md py-0 text-omp-sm"
					triggerContent={<span className="min-w-0 flex-1 truncate font-mono">{currentLabel}</span>}
					value={selectedKey ?? ""}
				/>
			</div>
			{selectedKey && (levelOptions.length > 0 || savedLevel !== "inherit") && (
				<select
					aria-label={t("modelRoles.thinking", { role: role.name })}
					className="h-7 shrink-0 rounded-md border border-[var(--omp-border-muted)] bg-[var(--omp-input-bg)] px-1.5 text-omp-sm text-[var(--omp-text)] focus:border-[var(--omp-border-accent)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
					disabled={busy || !sidecarReady}
					onChange={event =>
						onChange({
							role: role.id,
							modelId: currentCandidate ? candidateKey(currentCandidate) : selectedKey,
							thinkingLevel: event.target.value as ThinkingSelector,
						})
					}
					title={!sidecarReady ? t("modelRoles.notConnected") : t("modelRoles.thinking", { role: role.name })}
					value={savedLevel}
				>
					{!levelOptions.includes("inherit") && (
						<option value="inherit">{t("modelRoles.thinking.inherit")}</option>
					)}
					{/* A hand-written level the model does not list still shows as saved. */}
					{savedLevel !== "inherit" && !levelOptions.includes(savedLevel) && (
						<option value={savedLevel}>
							{t("modelRoles.thinking.saved", { level: levelName(savedLevel, t) })}
						</option>
					)}
					{levelOptions.map(level => (
						<option key={level} value={level}>
							{levelName(level, t)}
						</option>
					))}
				</select>
			)}
		</div>
	);
}

export function ModelRolesWindow() {
	const tabRpc = useTabRpc();
	const open = useUiStore(s => s.modelRolesOpen);
	const close = useUiStore(s => s.closeModelRoles);
	const t = useT();
	const sidecarReady = useSessionStore(s => s.status) === "ready";

	const tabId = useRuntimeTabId();
	const loadSeq = useRef(0);
	const [roles, setRoles] = useState<ModelRoleEntry[]>([]);
	const [presets, setPresets] = useState<ModelPresetEntry[]>([]);
	const [activePreset, setActivePreset] = useState<ActiveModelPreset | null>(null);
	const [presetBusy, setPresetBusy] = useState(false);
	const [saveDraftName, setSaveDraftName] = useState("");
	const [savingAsNew, setSavingAsNew] = useState(false);
	const [loading, setLoading] = useState(false);
	const [hasLoaded, setHasLoaded] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [busyRole, setBusyRole] = useState<string | null>(null);

	useEffect(() => {
		void tabId;
		setHasLoaded(false);
	}, [tabId]);

	const syncSessionPreset = useCallback(
		(patch: { activeModelPreset?: ActiveModelPreset | null; defaultModelPreset?: string | null }) => {
			if (patch.activeModelPreset === undefined && patch.defaultModelPreset === undefined) return;
			const target = tabId
				? (sessionRuntimeStore<SessionStore>(tabId, "session") ?? useSessionStore)
				: useSessionStore;
			target.setState({
				...(patch.activeModelPreset !== undefined ? { activeModelPreset: patch.activeModelPreset } : {}),
				...(patch.defaultModelPreset !== undefined ? { defaultModelPreset: patch.defaultModelPreset } : {}),
			});
		},
		[tabId],
	);

	const load = useCallback(async () => {
		const seq = ++loadSeq.current;
		setLoading(true);
		if (!sidecarReady) {
			// Not connecting is a distinct state from an empty answer: the list keeps
			// whatever it last showed and says why it cannot refresh.
			setError(t("modelRoles.notConnected"));
			setHasLoaded(true);
			setLoading(false);
			return;
		}
		try {
			// The backend owns role metadata and the eligible candidate pool per
			// role; get_model_roles returns everything the window renders.
			const [res, presetsRes] = await Promise.all([
				tabRpc.getModelRoles(),
				typeof tabRpc.getModelPresets === "function" ? tabRpc.getModelPresets().catch(() => null) : null,
			]);
			if (loadSeq.current !== seq) return;
			if (res.success) {
				const data = res.data as ModelRolesResult;
				setRoles(data.roles);
				if (data.activeModelPreset !== undefined) setActivePreset(data.activeModelPreset);
				setError(null);
			} else {
				setError(describeError(res.error));
			}
			if (presetsRes?.success && presetsRes.data) {
				const pData = presetsRes.data as ModelPresetsResult;
				setPresets(pData.presets ?? []);
				setActivePreset(pData.active ?? null);
				syncSessionPreset({
					activeModelPreset: pData.active ?? null,
					defaultModelPreset: pData.defaultPreset ?? null,
				});
			}
		} catch (cause) {
			if (loadSeq.current !== seq) return;
			setError(describeError(cause));
		} finally {
			if (loadSeq.current === seq) {
				setHasLoaded(true);
				setLoading(false);
			}
		}
	}, [sidecarReady, syncSessionPreset, t, tabRpc]);

	useEffect(() => {
		if (!open) return;
		void load();
		const events = typeof window !== "undefined" ? window.omp?.events : undefined;
		if (!events) return;
		if (typeof events.onTabConfigUpdate === "function") {
			return events.onTabConfigUpdate((_frame, frameTabId) => {
				if (!tabId || frameTabId === tabId) void load();
			});
		}
		return events.onConfigUpdate?.(() => void load());
	}, [open, load, tabId]);

	const sections = useMemo(() => {
		const visible = roles.filter(role => !role.hidden);
		return [
			{ key: "chat" as const, roles: visible.filter(role => role.section === "chat") },
			{ key: "kind" as const, roles: visible.filter(role => role.section !== "chat") },
		].filter(section => section.roles.length > 0);
	}, [roles]);

	const handleChange = async ({ role, modelId, thinkingLevel, droppedLevel }: RoleChange) => {
		if (!sidecarReady) return;
		setBusyRole(role);
		try {
			const res = await tabRpc.setModelRole(role, modelId, thinkingLevel);
			if (res.success) {
				// The receipt carries the stored selector, `:level` suffix included.
				const receipt = res.data as
					| { modelId?: string | null; savedToPreset?: string; savedToSession?: boolean }
					| undefined;
				const saved = receipt?.modelId ?? modelId;
				const message = saved ? t("modelRoles.set", { role, model: saved }) : t("modelRoles.cleared", { role });
				if (receipt?.savedToPreset) {
					toast({
						variant: "info",
						title: message,
						message: t("modelRoles.presets.sessionLocalNote", { preset: receipt.savedToPreset }),
					});
				} else if (receipt?.savedToSession) {
					toast({
						variant: "info",
						title: message,
						message: t("modelRoles.sessionOnlyNote"),
					});
				} else {
					toast({ variant: "success", message });
				}
				if (droppedLevel && modelId) {
					toast({
						variant: "warning",
						message: t("modelRoles.levelDropped", { model: modelId, level: levelName(droppedLevel, t) }),
					});
				}
				await load();
			} else {
				toast({ variant: "error", title: t("modelRoles.failed"), message: res.error });
			}
		} catch (cause) {
			toast({ variant: "error", title: t("modelRoles.failed"), message: String(cause) });
		} finally {
			setBusyRole(null);
		}
	};

	const handleSelectPreset = async (name: string) => {
		if (!sidecarReady || presetBusy) return;
		setPresetBusy(true);
		try {
			const res = name === "" ? await tabRpc.clearModelPreset() : await tabRpc.applyModelPreset(name);
			if (!res.success) {
				toast({ variant: "error", title: t("modelRoles.presets.failed"), message: res.error });
				return;
			}
			const data = res.data as
				| {
						message?: string;
						kind?: string;
						activeModelPreset?: ActiveModelPreset | null;
						defaultModelPreset?: string | null;
				  }
				| undefined;
			if (data) syncSessionPreset(data);
			const isWarn = data?.kind && data.kind !== "switched";
			toast({ variant: isWarn ? "warning" : "success", message: data?.message ?? t("modelRoles.presets.applied") });
			await load();
		} catch (cause) {
			toast({ variant: "error", title: t("modelRoles.presets.failed"), message: describeError(cause) });
		} finally {
			setPresetBusy(false);
		}
	};

	const handleSavePreset = async (name: string) => {
		const trimmed = name.trim();
		if (!sidecarReady || presetBusy || !trimmed) return;
		setPresetBusy(true);
		try {
			const res = await tabRpc.saveModelPreset(trimmed);
			if (!res.success) {
				toast({ variant: "error", title: t("modelRoles.presets.failed"), message: res.error });
				return;
			}
			const data = res.data as
				| {
						message?: string;
						shadowed?: boolean;
						activeModelPreset?: ActiveModelPreset | null;
						defaultModelPreset?: string | null;
				  }
				| undefined;
			if (data) syncSessionPreset(data);
			toast({
				variant: data?.shadowed ? "warning" : "success",
				message: data?.message ?? t("modelRoles.presets.saved", { name: trimmed }),
			});
			setSavingAsNew(false);
			setSaveDraftName("");
			await load();
		} catch (cause) {
			toast({ variant: "error", title: t("modelRoles.presets.failed"), message: describeError(cause) });
		} finally {
			setPresetBusy(false);
		}
	};

	const handleDeletePreset = async (name: string) => {
		if (!sidecarReady || presetBusy || !name) return;
		setPresetBusy(true);
		try {
			const res = await tabRpc.deleteModelPreset(name);
			if (!res.success) {
				toast({ variant: "error", title: t("modelRoles.presets.failed"), message: res.error });
				return;
			}
			const data = res.data as
				| {
						result?: string;
						activeModelPreset?: ActiveModelPreset | null;
						defaultModelPreset?: string | null;
				  }
				| undefined;
			if (data) syncSessionPreset(data);
			if (data?.result === "missing") {
				toast({ variant: "warning", message: t("modelRoles.presets.failed") });
			} else {
				toast({
					variant: data?.result === "project" ? "warning" : "success",
					message:
						data?.result === "project"
							? t("modelRoles.presets.deleteProjectOnly", { name })
							: t("modelRoles.presets.deleted", { name }),
				});
			}
			await load();
		} catch (cause) {
			toast({ variant: "error", title: t("modelRoles.presets.failed"), message: describeError(cause) });
		} finally {
			setPresetBusy(false);
		}
	};

	return (
		<Modal dockable open={open} onClose={close} title={t("modelRoles.title")} size="lg">
			<div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
				<div className="flex items-center justify-between">
					<span className="omp-section-label">{t("modelRoles.header")}</span>
					<Button
						size="sm"
						variant="ghost"
						icon={<RefreshCw size={12} />}
						onClick={() => void load()}
						disabled={!sidecarReady}
						loading={loading}
						title={!sidecarReady ? t("modelRoles.notConnected") : t("modelRoles.refresh")}
					>
						{t("modelRoles.refresh")}
					</Button>
				</div>

				{typeof tabRpc.getModelPresets === "function" && (
					<div className="flex flex-col gap-2 rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-bg-elevated)]/60 p-3">
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-omp-xs font-semibold text-[var(--omp-muted)]">
								{t("modelRoles.presets.label")}
							</span>
							<select
								aria-label={t("modelRoles.presets.label")}
								className="h-7 min-w-44 rounded-md border border-[var(--omp-border-muted)] bg-[var(--omp-input-bg)] px-2 text-omp-sm text-[var(--omp-text)] focus:border-[var(--omp-border-accent)] focus:outline-none disabled:opacity-50"
								disabled={!sidecarReady || presetBusy}
								onChange={event => void handleSelectPreset(event.target.value)}
								value={activePreset?.name ?? ""}
							>
								<option value="">{t("modelRoles.presets.none")}</option>
								{presets.map(preset => (
									<option key={preset.name} value={preset.name}>
										{preset.name}
										{preset.source !== "global" ? ` (${preset.source})` : ""}
									</option>
								))}
								{activePreset && !presets.some(p => p.name === activePreset.name) && (
									<option value={activePreset.name}>{activePreset.name}</option>
								)}
							</select>
							{activePreset && (
								<Button
									size="sm"
									variant="secondary"
									icon={<Save size={12} />}
									disabled={!sidecarReady || presetBusy}
									onClick={() => void handleSavePreset(activePreset.name)}
								>
									{t("modelRoles.presets.save")}
								</Button>
							)}
							<Button
								size="sm"
								variant="ghost"
								disabled={!sidecarReady || presetBusy}
								onClick={() => {
									setSavingAsNew(v => !v);
									setSaveDraftName(activePreset?.name ? `${activePreset.name}-copy` : "");
								}}
							>
								{t("modelRoles.presets.saveAs")}
							</Button>
							{activePreset && (
								<Button
									size="sm"
									variant="ghost"
									icon={<X size={12} />}
									disabled={!sidecarReady || presetBusy}
									onClick={() => void handleSelectPreset("")}
									title={t("modelRoles.presets.clear")}
								>
									{t("modelRoles.presets.clear")}
								</Button>
							)}
							{activePreset && presets.some(p => p.name === activePreset.name && p.source === "global") && (
								<Button
									size="sm"
									variant="ghost"
									icon={<Trash2 size={12} />}
									aria-label={t("modelRoles.presets.delete")}
									disabled={!sidecarReady || presetBusy}
									onClick={() => void handleDeletePreset(activePreset.name)}
									title={t("modelRoles.presets.delete")}
								/>
							)}
						</div>
						{savingAsNew && (
							<div className="flex items-center gap-2">
								<input
									aria-label={t("modelRoles.presets.namePlaceholder")}
									className="h-7 min-w-0 flex-1 rounded-md border border-[var(--omp-border-muted)] bg-[var(--omp-input-bg)] px-2 text-omp-sm text-[var(--omp-text)] focus:border-[var(--omp-border-accent)] focus:outline-none"
									data-owns-escape
									onChange={event => setSaveDraftName(event.target.value)}
									onKeyDown={event => {
										if (isImeKeyEvent(event)) return;
										if (event.key === "Enter" && saveDraftName.trim()) {
											event.preventDefault();
											void handleSavePreset(saveDraftName);
										} else if (event.key === "Escape") {
											event.preventDefault();
											event.stopPropagation();
											setSavingAsNew(false);
										}
									}}
									placeholder={t("modelRoles.presets.namePlaceholder")}
									value={saveDraftName}
								/>
								<Button
									size="sm"
									disabled={!saveDraftName.trim() || presetBusy}
									onClick={() => void handleSavePreset(saveDraftName)}
								>
									{t("modelRoles.presets.save")}
								</Button>
							</div>
						)}
						{activePreset?.hasUnsavedEdits && (
							<div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[color-mix(in_srgb,var(--omp-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--omp-warning)_10%,transparent)] px-2.5 py-1.5 text-omp-xs text-[var(--omp-text)]">
								<span>
									{activePreset.warning ||
										t("modelRoles.presets.unsavedBanner", { preset: activePreset.name })}
								</span>
								<Button
									size="sm"
									variant="secondary"
									disabled={presetBusy}
									onClick={() => void handleSavePreset(activePreset.name)}
								>
									{t("modelRoles.presets.save")}
								</Button>
							</div>
						)}
					</div>
				)}

				<AsyncSection
					className="py-8"
					empty={sections.length === 0}
					emptyLabel={t("modelRoles.empty")}
					error={error}
					errorTitle={t("modelRoles.loadFailed")}
					hasData={sections.length > 0}
					loading={loading || (open && sidecarReady && !hasLoaded && error === null)}
					onRetry={() => void load()}
					staleLabel={t("modelRoles.stale")}
				>
					{sections.map(section => (
						<div key={section.key} className="mb-4 flex flex-col gap-2">
							<span className="omp-section-label">{t(`modelRoles.section.${section.key}`)}</span>
							{section.roles.map(role => (
								<RoleRow
									key={role.id}
									role={role}
									onChange={handleChange}
									busy={busyRole === role.id}
									sidecarReady={sidecarReady}
									t={t}
								/>
							))}
						</div>
					))}
				</AsyncSection>
			</div>
		</Modal>
	);
}
