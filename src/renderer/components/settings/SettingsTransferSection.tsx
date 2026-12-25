/**
 * Settings Backup & Transfer section + Export / Import Preview / Import Report dialogs (#104).
 */

import { AlertTriangle, ArrowRight, CheckCircle2, Download, Info, RefreshCw, RotateCcw, Upload } from "lucide-react";
import { useState } from "react";
import type { SettingsSchemaResult } from "../../../shared/rpc-types";
import {
	platformDisplayName,
	SETTINGS_TRANSFER_CATEGORIES,
	type SettingsTransferCategory,
	type SettingsTransferImportSummary,
	type SettingsTransferPreview,
	type TransferEntryReport,
} from "../../../shared/settings-transfer";
import { describeError } from "../../lib/errors";
import { useLang, useT } from "../../lib/i18n";
import { extractAgentGlobalSettingsForExport, runSettingsImport } from "../../lib/settings-transfer-client";
import type { TabRpc } from "../../lib/tab-rpc";
import { toast } from "../../stores/toast";
import { Button } from "../common/Button";
import { Modal } from "../common/Modal";

interface SettingsTransferSectionProps {
	rpc: Pick<TabRpc, "getSettingsSchema" | "setSetting">;
	schema: SettingsSchemaResult | null;
	onImported: (appliedGuiPrefs: Record<string, unknown>, restartRequired: boolean) => void;
	onRestartAgent: () => Promise<void>;
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

function formatExportedAt(value: string): string | null {
	if (!value) return null;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString() : null;
}

function formatTransferReason(
	t: TranslateFn,
	entry: TransferEntryReport,
	sourcePlatform: string,
	targetPlatform: string,
): string {
	const source = platformDisplayName(sourcePlatform);
	const target = platformDisplayName(targetPlatform);
	switch (entry.reasonCode) {
		case "path_missing":
			return t("settings.transfer.reason.pathMissing", { path: entry.detail ?? entry.from ?? "" });
		case "path_platform_incompatible":
			return t("settings.transfer.reason.pathPlatformIncompatible", { source, target });
		case "path_relocated":
			return t("settings.transfer.reason.pathRelocated");
		case "shortcut_converted":
			return t("settings.transfer.reason.shortcutConverted", { target });
		case "shortcut_invalid":
			return t("settings.transfer.reason.shortcutInvalid");
		case "shortcut_meta_ctrl_unsupported":
			return t("settings.transfer.reason.shortcutMetaCtrlUnsupported", { target });
		case "shortcut_unknown_action":
			return t("settings.transfer.reason.shortcutUnknownAction");
		case "shortcut_conflict":
			return t("settings.transfer.reason.shortcutConflict", { other: entry.detail ?? "" });
		case "setting_unknown":
			return t("settings.transfer.reason.settingUnknown");
		case "setting_rejected":
			return t("settings.transfer.reason.settingRejected", { detail: entry.detail ?? "" });
		case "proxy_unsupported":
			return t("settings.transfer.reason.proxyUnsupported");
		case "credentials_sealed":
			return t("settings.transfer.reason.credentialsSealed", { count: entry.detail ?? "0" });
		case "models_invalid_yaml":
			return t("settings.transfer.reason.modelsInvalidYaml", { detail: entry.detail ?? "" });
		case "ssh_key_missing":
			return t("settings.transfer.reason.sshKeyMissing", { path: entry.detail ?? entry.from ?? "" });
		case "mcp_command_missing":
			return t("settings.transfer.reason.mcpCommandMissing", { path: entry.detail ?? entry.from ?? "" });
		case "theme_invalid":
			return t("settings.transfer.reason.themeInvalid", { detail: entry.detail ?? "" });
		default:
			return entry.detail
				? t("settings.transfer.reason.invalidValueDetail", { detail: entry.detail })
				: t("settings.transfer.reason.invalidValue");
	}
}

export function SettingsTransferSection({ rpc, schema, onImported, onRestartAgent }: SettingsTransferSectionProps) {
	const t = useT();
	const { setLang } = useLang();

	// Export modal state (all categories checked by default, including credentials)
	const [exportOpen, setExportOpen] = useState(false);
	const [exportSelected, setExportSelected] = useState<Set<SettingsTransferCategory>>(
		() => new Set(SETTINGS_TRANSFER_CATEGORIES),
	);
	const [exporting, setExporting] = useState(false);

	// Import preview & report modal state
	const [picking, setPicking] = useState(false);
	const [preview, setPreview] = useState<SettingsTransferPreview | null>(null);
	const [importSelected, setImportSelected] = useState<Set<SettingsTransferCategory>>(() => new Set());
	const [importing, setImporting] = useState(false);
	const [summary, setSummary] = useState<SettingsTransferImportSummary | null>(null);
	const [restarting, setRestarting] = useState(false);

	const categoryLabel = (category: SettingsTransferCategory): string => {
		switch (category) {
			case "gui":
				return t("settings.transfer.category.gui");
			case "keymapsAndThemes":
				return t("settings.transfer.category.keymapsAndThemes");
			case "agentSettings":
				return t("settings.transfer.category.agentSettings");
			case "credentials":
				return t("settings.transfer.category.credentials");
			case "environment":
				return t("settings.transfer.category.environment");
		}
	};

	const categoryDesc = (category: SettingsTransferCategory): string => {
		switch (category) {
			case "gui":
				return t("settings.transfer.category.guiDesc");
			case "keymapsAndThemes":
				return t("settings.transfer.category.keymapsAndThemesDesc");
			case "agentSettings":
				return t("settings.transfer.category.agentSettingsDesc");
			case "credentials":
				return t("settings.transfer.category.credentialsDesc");
			case "environment":
				return t("settings.transfer.category.environmentDesc");
		}
	};

	const toggleCategory = (
		setter: React.Dispatch<React.SetStateAction<Set<SettingsTransferCategory>>>,
		category: SettingsTransferCategory,
	) => {
		setter(prev => {
			const next = new Set(prev);
			if (next.has(category)) next.delete(category);
			else next.add(category);
			return next;
		});
	};

	const openExportModal = () => {
		setExportSelected(new Set(SETTINGS_TRANSFER_CATEGORIES));
		setExportOpen(true);
	};

	const handleExport = async () => {
		if (exportSelected.size === 0 || exporting) return;
		setExporting(true);
		try {
			let activeSchema = schema;
			if (!activeSchema && (exportSelected.has("agentSettings") || exportSelected.has("credentials"))) {
				try {
					const res = await rpc.getSettingsSchema();
					if (res.success && res.data) activeSchema = res.data as SettingsSchemaResult;
				} catch {
					// Proceed without Core schema when sidecar is unavailable.
				}
			}
			const { agentSettings, agentSecretSettings } = extractAgentGlobalSettingsForExport(activeSchema);
			const result = await window.omp.settingsTransfer.export({
				categories: [...exportSelected],
				...(exportSelected.has("agentSettings") ? { agentSettings } : {}),
				...(exportSelected.has("credentials") ? { agentSecretSettings } : {}),
			});
			if (result.cancelled) return;
			setExportOpen(false);
			toast({
				variant: "success",
				title: t("settings.transfer.exportSuccessTitle"),
				message: result.filePath ?? t("settings.transfer.exportSuccess"),
			});
			if (result.sealedCredentialsCount > 0) {
				toast({
					variant: "warning",
					message: t("settings.transfer.exportSealedWarning", { count: result.sealedCredentialsCount }),
				});
			}
		} catch (cause) {
			toast({
				variant: "error",
				title: t("settings.transfer.exportFailed"),
				message: describeError(cause),
			});
		} finally {
			setExporting(false);
		}
	};

	const handlePickImport = async () => {
		if (picking) return;
		setPicking(true);
		try {
			const nextPreview = await window.omp.settingsTransfer.pickImport();
			if (!nextPreview) return;
			const available = SETTINGS_TRANSFER_CATEGORIES.filter(category => nextPreview.counts[category] > 0);
			setImportSelected(new Set(available));
			setPreview(nextPreview);
		} catch (cause) {
			toast({
				variant: "error",
				title: t("settings.transfer.importFailed"),
				message: describeError(cause),
			});
		} finally {
			setPicking(false);
		}
	};

	const handleApplyImport = async () => {
		if (!preview || importSelected.size === 0 || importing) return;
		setImporting(true);
		try {
			const { summary: nextSummary, appliedGuiPrefs } = await runSettingsImport(preview, [...importSelected], {
				rpc,
				schema,
				setLang,
			});
			setPreview(null);
			setSummary(nextSummary);
			onImported(appliedGuiPrefs, nextSummary.restartRequired);
		} catch (cause) {
			toast({
				variant: "error",
				title: t("settings.transfer.importFailed"),
				message: describeError(cause),
			});
		} finally {
			setImporting(false);
		}
	};

	const handleRestartNow = async () => {
		if (restarting) return;
		setRestarting(true);
		try {
			await onRestartAgent();
			setSummary(null);
		} catch (cause) {
			toast({ variant: "error", message: describeError(cause) });
		} finally {
			setRestarting(false);
		}
	};

	const totalImported = summary
		? SETTINGS_TRANSFER_CATEGORIES.reduce((acc, category) => acc + summary.importedCounts[category], 0)
		: 0;

	return (
		<>
			<div
				id="setting-gui-settingsTransfer"
				className="omp-settings-row flex flex-wrap items-center justify-between gap-3 scroll-mt-4"
			>
				<div className="min-w-0 flex-1">
					<div className="text-omp-md font-medium text-(--omp-text)">{t("settings.transfer.title")}</div>
					<p className="mt-0.5 text-omp-xs text-(--omp-muted)">{t("settings.transfer.description")}</p>
				</div>
				<div className="flex shrink-0 items-center gap-2">
					<Button icon={<Download size={14} />} onClick={openExportModal} size="sm" variant="secondary">
						{t("settings.transfer.exportButton")}
					</Button>
					<Button
						icon={<Upload size={14} />}
						loading={picking}
						onClick={() => void handlePickImport()}
						size="sm"
						variant="secondary"
					>
						{t("settings.transfer.importButton")}
					</Button>
				</div>
			</div>

			{/* Export Dialog */}
			<Modal
				open={exportOpen}
				onClose={() => {
					if (!exporting) setExportOpen(false);
				}}
				size="md"
				title={t("settings.transfer.exportModalTitle")}
			>
				<div className="space-y-4">
					<p className="text-omp-sm text-(--omp-muted)">{t("settings.transfer.exportModalIntro")}</p>
					<div className="space-y-2">
						{SETTINGS_TRANSFER_CATEGORIES.map(category => {
							const checked = exportSelected.has(category);
							return (
								<label
									key={category}
									className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-(--omp-border-muted) px-3 py-2.5 transition-colors hover:border-(--omp-border)"
								>
									<input
										checked={checked}
										className="mt-0.5 h-4 w-4 shrink-0 accent-(--omp-accent)"
										disabled={exporting}
										onChange={() => toggleCategory(setExportSelected, category)}
										type="checkbox"
									/>
									<div className="min-w-0 flex-1">
										<div className="text-omp-md font-medium text-(--omp-text)">{categoryLabel(category)}</div>
										<div className="mt-0.5 text-omp-xs text-(--omp-muted)">{categoryDesc(category)}</div>
									</div>
								</label>
							);
						})}
					</div>
					{exportSelected.has("credentials") && (
						<div className="flex items-start gap-2 rounded-lg border border-(--omp-warning)/40 bg-(--omp-warning)/10 px-3 py-2 text-omp-xs text-(--omp-warning)">
							<AlertTriangle className="mt-0.5 shrink-0" size={14} />
							<span>{t("settings.transfer.credentialsWarning")}</span>
						</div>
					)}
					<div className="flex items-center justify-end gap-2 pt-1">
						<Button disabled={exporting} onClick={() => setExportOpen(false)} size="sm" variant="ghost">
							{t("common.cancel")}
						</Button>
						<Button
							disabled={exportSelected.size === 0}
							icon={<Download size={14} />}
							loading={exporting}
							onClick={() => void handleExport()}
							size="sm"
							variant="primary"
						>
							{t("settings.transfer.exportConfirm")}
						</Button>
					</div>
				</div>
			</Modal>

			{/* Import Preview Dialog */}
			<Modal
				open={preview !== null}
				onClose={() => {
					if (!importing) setPreview(null);
				}}
				size="md"
				title={t("settings.transfer.importModalTitle")}
			>
				{preview && (
					<div className="space-y-4">
						<div className="rounded-lg border border-(--omp-border-muted) px-3 py-2.5 text-omp-xs text-(--omp-muted)">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="font-medium text-(--omp-text)">{preview.fileName}</span>
								<span className="inline-flex items-center gap-1 font-mono text-(--omp-dim)">
									{platformDisplayName(preview.sourcePlatform)}
									{preview.crossPlatform && (
										<>
											<ArrowRight size={11} />
											{platformDisplayName(preview.targetPlatform)}
										</>
									)}
								</span>
							</div>
							{(preview.appVersion || formatExportedAt(preview.exportedAt)) && (
								<div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-(--omp-dim)">
									{preview.appVersion && <span>v{preview.appVersion}</span>}
									{formatExportedAt(preview.exportedAt) && <span>{formatExportedAt(preview.exportedAt)}</span>}
								</div>
							)}
						</div>

						{preview.crossPlatform && (
							<div className="flex items-start gap-2 rounded-lg border border-(--omp-accent)/35 bg-(--omp-accent)/8 px-3 py-2 text-omp-xs text-(--omp-text)">
								<Info className="mt-0.5 shrink-0 text-(--omp-accent)" size={14} />
								<span>
									{t("settings.transfer.crossPlatformNotice", {
										source: platformDisplayName(preview.sourcePlatform),
										target: platformDisplayName(preview.targetPlatform),
									})}
								</span>
							</div>
						)}

						<div className="space-y-2">
							{SETTINGS_TRANSFER_CATEGORIES.map(category => {
								const count = preview.counts[category];
								const disabled = count === 0 || importing;
								const checked = count > 0 && importSelected.has(category);
								return (
									<label
										key={category}
										className={`flex items-start gap-2.5 rounded-lg border border-(--omp-border-muted) px-3 py-2.5 transition-colors ${
											count === 0 ? "opacity-50" : "cursor-pointer hover:border-(--omp-border)"
										}`}
									>
										<input
											checked={checked}
											className="mt-0.5 h-4 w-4 shrink-0 accent-(--omp-accent)"
											disabled={disabled}
											onChange={() => toggleCategory(setImportSelected, category)}
											type="checkbox"
										/>
										<div className="min-w-0 flex-1">
											<div className="flex items-center justify-between gap-2">
												<span className="text-omp-md font-medium text-(--omp-text)">
													{categoryLabel(category)}
												</span>
												<span className="font-mono text-omp-xs text-(--omp-dim)">
													{t("settings.transfer.itemCount", { count })}
												</span>
											</div>
											<div className="mt-0.5 text-omp-xs text-(--omp-muted)">{categoryDesc(category)}</div>
										</div>
									</label>
								);
							})}
						</div>

						{preview.sealedCredentialsCount > 0 && (
							<div className="flex items-start gap-2 rounded-lg border border-(--omp-warning)/40 bg-(--omp-warning)/10 px-3 py-2 text-omp-xs text-(--omp-warning)">
								<AlertTriangle className="mt-0.5 shrink-0" size={14} />
								<span>
									{t("settings.transfer.reason.credentialsSealed", { count: preview.sealedCredentialsCount })}
								</span>
							</div>
						)}

						<div className="flex items-center justify-end gap-2 pt-1">
							<Button disabled={importing} onClick={() => setPreview(null)} size="sm" variant="ghost">
								{t("common.cancel")}
							</Button>
							<Button
								disabled={importSelected.size === 0}
								icon={<Upload size={14} />}
								loading={importing}
								onClick={() => void handleApplyImport()}
								size="sm"
								variant="primary"
							>
								{t("settings.transfer.importConfirm")}
							</Button>
						</div>
					</div>
				)}
			</Modal>

			{/* Import Result Summary Dialog */}
			<Modal
				open={summary !== null}
				onClose={() => {
					if (!restarting) setSummary(null);
				}}
				size="lg"
				title={t("settings.transfer.resultModalTitle")}
			>
				{summary && (
					<div className="space-y-4">
						{/* Imported summary */}
						<div className="rounded-lg border border-(--omp-border-muted) px-3.5 py-3">
							<div className="flex items-center gap-2 text-omp-md font-medium text-(--omp-text)">
								<CheckCircle2 className="shrink-0 text-(--omp-success)" size={16} />
								<span>{t("settings.transfer.resultImportedHeading", { count: totalImported })}</span>
							</div>
							<div className="mt-2 flex flex-wrap gap-2">
								{SETTINGS_TRANSFER_CATEGORIES.filter(category => summary.importedCounts[category] > 0).map(
									category => (
										<span
											key={category}
											className="inline-flex items-center gap-1.5 rounded-full border border-(--omp-border-muted) px-2.5 py-0.5 text-omp-xs text-(--omp-text-secondary)"
										>
											<span>{categoryLabel(category)}</span>
											<span className="font-mono text-(--omp-accent)">
												{summary.importedCounts[category]}
											</span>
										</span>
									),
								)}
								{totalImported === 0 && (
									<span className="text-omp-xs text-(--omp-muted)">
										{t("settings.transfer.resultNoneImported")}
									</span>
								)}
							</div>
						</div>

						{/* Automatically converted items */}
						{summary.converted.length > 0 && (
							<div className="space-y-1.5">
								<div className="flex items-center gap-1.5 text-omp-sm font-medium text-(--omp-text)">
									<RefreshCw className="shrink-0 text-(--omp-accent)" size={14} />
									<span>
										{t("settings.transfer.resultConvertedHeading", { count: summary.converted.length })}
									</span>
								</div>
								<div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-(--omp-border-muted) p-2.5 text-omp-xs">
									{summary.converted.map((entry, idx) => (
										<div key={`${entry.item}-${idx}`} className="flex flex-col gap-0.5 py-1">
											<div className="flex flex-wrap items-center gap-1.5 font-mono text-(--omp-text)">
												<span className="font-semibold">{entry.item}</span>
												{entry.from && entry.to && (
													<span className="inline-flex items-center gap-1 text-(--omp-muted)">
														<span className="break-all">{entry.from}</span>
														<ArrowRight size={11} className="shrink-0" />
														<span className="break-all text-(--omp-accent)">{entry.to}</span>
													</span>
												)}
											</div>
											<div className="text-(--omp-dim)">
												{formatTransferReason(t, entry, summary.sourcePlatform, summary.targetPlatform)}
											</div>
										</div>
									))}
								</div>
							</div>
						)}

						{/* Skipped / failed items with exact reasons */}
						{summary.skipped.length > 0 && (
							<div className="space-y-1.5">
								<div className="flex items-center gap-1.5 text-omp-sm font-medium text-(--omp-warning)">
									<AlertTriangle className="shrink-0" size={14} />
									<span>{t("settings.transfer.resultSkippedHeading", { count: summary.skipped.length })}</span>
								</div>
								<div className="max-h-48 space-y-1 overflow-y-auto rounded-lg border border-(--omp-warning)/35 p-2.5 text-omp-xs">
									{summary.skipped.map((entry, idx) => (
										<div key={`${entry.item}-${idx}`} className="flex flex-col gap-0.5 py-1">
											<div className="font-mono font-medium break-all text-(--omp-text)">{entry.item}</div>
											<div className="text-(--omp-muted)">
												{formatTransferReason(t, entry, summary.sourcePlatform, summary.targetPlatform)}
											</div>
										</div>
									))}
								</div>
							</div>
						)}

						{/* Non-fatal warnings */}
						{summary.warnings.length > 0 && (
							<div className="space-y-1.5">
								<div className="flex items-center gap-1.5 text-omp-sm font-medium text-(--omp-text)">
									<Info className="shrink-0 text-(--omp-accent)" size={14} />
									<span>
										{t("settings.transfer.resultWarningsHeading", { count: summary.warnings.length })}
									</span>
								</div>
								<div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-(--omp-border-muted) p-2.5 text-omp-xs">
									{summary.warnings.map((entry, idx) => (
										<div key={`${entry.item}-${idx}`} className="flex flex-col gap-0.5 py-1">
											<div className="font-mono font-medium break-all text-(--omp-text)">{entry.item}</div>
											<div className="text-(--omp-muted)">
												{formatTransferReason(t, entry, summary.sourcePlatform, summary.targetPlatform)}
											</div>
										</div>
									))}
								</div>
							</div>
						)}

						<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
							{summary.restartRequired ? (
								<span className="text-omp-xs text-(--omp-muted)">
									{t("settings.transfer.restartRequiredHint")}
								</span>
							) : (
								<span />
							)}
							<div className="flex items-center gap-2">
								{summary.restartRequired && (
									<Button
										icon={<RotateCcw size={14} />}
										loading={restarting}
										onClick={() => void handleRestartNow()}
										size="sm"
										variant="secondary"
									>
										{t("settings.transfer.restartNow")}
									</Button>
								)}
								<Button disabled={restarting} onClick={() => setSummary(null)} size="sm" variant="primary">
									{t("settings.transfer.done")}
								</Button>
							</div>
						</div>
					</div>
				)}
			</Modal>
		</>
	);
}
