/**
 * Default model selector embedded at the top of Settings → Model so users can
 * configure `modelRoles.default` (including its optional `:thinkingLevel` suffix)
 * directly in Settings without editing config.yml, with a quick jump to the full
 * Model Roles window for specialized roles.
 */

import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ModelRoleEntry, ModelRolesResult, ThinkingLevel } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
import { useSessionStore } from "../../stores/session";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Section } from "./editors/Section";
import { ModelValueSelect } from "./ModelValueSelect";

type ThinkingSelector = ThinkingLevel | "auto";

function candidateKey(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

function defaultRoleModelValue(role: ModelRoleEntry | undefined): string {
	if (!role) return "";
	if (role.selected) return candidateKey(role.selected);
	return role.model ?? "";
}

export function DefaultModelSetting() {
	const t = useT();
	const rpc = useTabRpc();
	const sidecarReady = useSessionStore(s => s.status === "ready");
	const openModelRoles = useUiStore(s => s.openModelRoles);
	const [defaultRole, setDefaultRole] = useState<ModelRoleEntry | undefined>(undefined);
	const [busy, setBusy] = useState(false);

	const load = useCallback(async () => {
		if (!sidecarReady) return;
		try {
			const res = await rpc.getModelRoles();
			if (!res.success || !res.data) return;
			const data = res.data as ModelRolesResult;
			setDefaultRole(data.roles.find(role => role.id === "default"));
		} catch {
			// Best-effort read; leave current display value in place.
		}
	}, [rpc, sidecarReady]);

	useEffect(() => {
		if (!sidecarReady) return;
		void load();
		return window.omp.events.onConfigUpdate(() => void load());
	}, [sidecarReady, load]);

	const candidates = defaultRole?.candidates ?? [];
	const currentValue = defaultRoleModelValue(defaultRole);
	const currentCandidate = candidates.find(model => candidateKey(model) === currentValue);
	const savedLevel: ThinkingSelector = defaultRole?.selected?.thinkingLevel ?? "inherit";
	const levelOptions = currentCandidate?.thinkingLevels ?? [];

	const commitModel = useCallback(
		async (next: string) => {
			const trimmed = next.trim();
			const target = trimmed.length > 0 ? trimmed : null;
			const nextCandidate = target ? candidates.find(model => candidateKey(model) === target) : undefined;
			let thinkingToSend: ThinkingSelector | undefined;
			let droppedLevel: ThinkingSelector | undefined;
			if (target && savedLevel !== "inherit") {
				if (nextCandidate?.thinkingLevels?.includes(savedLevel)) {
					thinkingToSend = savedLevel;
				} else if (nextCandidate) {
					droppedLevel = savedLevel;
				}
			}
			setBusy(true);
			try {
				const res = await rpc.setModelRole("default", target, thinkingToSend);
				if (!res.success) {
					toast({ variant: "error", title: t("modelRoles.failed"), message: res.error });
					return;
				}
				const displayTarget = target && thinkingToSend ? `${target}:${thinkingToSend}` : target;
				toast({
					variant: "success",
					message: displayTarget
						? t("modelRoles.set", { role: "default", model: displayTarget })
						: t("modelRoles.cleared", { role: "default" }),
				});
				if (droppedLevel && target) {
					toast({
						variant: "warning",
						message: t("modelRoles.levelDropped", {
							model: target,
							level: t(`input.thinking.name.${droppedLevel}`),
						}),
					});
				}
				await load();
			} catch (cause) {
				toast({ variant: "error", title: t("modelRoles.failed"), message: describeError(cause) });
			} finally {
				setBusy(false);
			}
		},
		[rpc, t, load, candidates, savedLevel],
	);

	const commitThinking = useCallback(
		async (level: ThinkingSelector) => {
			if (!currentValue) return;
			setBusy(true);
			try {
				const res = await rpc.setModelRole("default", currentValue, level);
				if (!res.success) {
					toast({ variant: "error", title: t("modelRoles.failed"), message: res.error });
					return;
				}
				const displayTarget = level === "inherit" ? currentValue : `${currentValue}:${level}`;
				toast({ variant: "success", message: t("modelRoles.set", { role: "default", model: displayTarget }) });
				await load();
			} catch (cause) {
				toast({ variant: "error", title: t("modelRoles.failed"), message: describeError(cause) });
			} finally {
				setBusy(false);
			}
		},
		[rpc, t, load, currentValue],
	);

	return (
		<Section title={t("settings.defaultModel.section")}>
			<div
				id="setting-gui-defaultModel"
				className="flex flex-wrap items-center justify-between gap-4 border-b border-(--omp-border-muted) py-3 last:border-b-0 scroll-mt-4"
			>
				<div className="min-w-0 flex-1">
					<div className="text-omp-md font-medium text-(--omp-text)">{t("settings.defaultModel.label")}</div>
					<div className="mt-0.5 text-omp-xs leading-snug text-(--omp-dim)">{t("settings.defaultModel.desc")}</div>
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-2">
					<div className="w-64 max-w-full">
						<ModelValueSelect
							kind="model"
							value={currentValue}
							candidates={candidates.length > 0 ? candidates : undefined}
							allowCustom={candidates.length === 0}
							disabled={!sidecarReady || busy}
							placeholder={t("modelRoles.default")}
							onCommit={value => void commitModel(value)}
						/>
					</div>
					{currentValue && (levelOptions.length > 0 || savedLevel !== "inherit") && (
						<select
							aria-label={t("modelRoles.thinking", { role: "default" })}
							value={savedLevel}
							disabled={!sidecarReady || busy}
							onChange={event => void commitThinking(event.target.value as ThinkingSelector)}
							className="rounded-lg border border-(--omp-input-border) bg-(--omp-input-bg) px-2 py-1.5 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
						>
							<option value="inherit">{t("modelRoles.thinking.inherit")}</option>
							{levelOptions.map(level => (
								<option key={level} value={level}>
									{t(`input.thinking.name.${level}`)}
								</option>
							))}
							{savedLevel !== "inherit" && !levelOptions.includes(savedLevel) && (
								<option value={savedLevel}>
									{t("modelRoles.thinking.saved", { level: t(`input.thinking.name.${savedLevel}`) })}
								</option>
							)}
						</select>
					)}
					<button
						type="button"
						onClick={openModelRoles}
						className="omp-pressable inline-flex items-center gap-0.5 rounded-lg border border-(--omp-border-muted) px-2.5 py-1.5 text-omp-xs text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<span>{t("settings.capabilities.configureModelRoles")}</span>
						<ChevronRight size={12} />
					</button>
				</div>
			</div>
		</Section>
	);
}
