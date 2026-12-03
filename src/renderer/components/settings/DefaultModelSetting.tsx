/**
 * Default model selector embedded at the top of Settings → Model so users can
 * configure `modelRoles.default` directly in Settings without editing config.yml,
 * with a quick jump to the full Model Roles window for specialized roles.
 */

import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ModelRoleEntry, ModelRolesResult } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
import { useSessionStore } from "../../stores/session";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Section } from "./editors/Section";
import { ModelValueSelect } from "./ModelValueSelect";

function defaultRoleModelValue(role: ModelRoleEntry | undefined): string {
	if (!role) return "";
	if (role.selected) return `${role.selected.provider}/${role.selected.id}`;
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

	const commit = useCallback(
		async (next: string) => {
			const trimmed = next.trim();
			const target = trimmed.length > 0 ? trimmed : null;
			setBusy(true);
			try {
				const res = await rpc.setModelRole("default", target);
				if (!res.success) {
					toast({ variant: "error", title: t("modelRoles.failed"), message: res.error });
					return;
				}
				toast({
					variant: "success",
					message: target
						? t("modelRoles.set", { role: "default", model: target })
						: t("modelRoles.cleared", { role: "default" }),
				});
				await load();
			} catch (cause) {
				toast({ variant: "error", title: t("modelRoles.failed"), message: describeError(cause) });
			} finally {
				setBusy(false);
			}
		},
		[rpc, t, load],
	);

	const currentValue = defaultRoleModelValue(defaultRole);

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
							disabled={!sidecarReady || busy}
							placeholder={t("modelRoles.default")}
							onCommit={value => void commit(value)}
						/>
					</div>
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
