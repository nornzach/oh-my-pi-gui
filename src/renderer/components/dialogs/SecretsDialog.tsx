import { Copy, KeyRound, Lock, Plus, Shield, ShieldAlert, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { RpcSaveSecretResult, RpcSecretsResult } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
import { useAtomRefsStore } from "../../stores/atom-refs";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Badge, Button, ConfirmDialog, Input, Modal, Spinner } from "../common";

export function SecretsDialog() {
	const tabRpc = useTabRpc();
	const tabId = useRuntimeTabId();
	const t = useT();
	const open = useUiStore(s => s.secretsOpen);
	const close = useUiStore(s => s.closeSecrets);
	const sidecarReady = useSessionStore(s => s.status) === "ready";
	const sessionId = useSessionStore(s => s.sessionId) ?? "none";

	const [data, setData] = useState<RpcSecretsResult | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [name, setName] = useState("");
	const [value, setValue] = useState("");
	const [ephemeral, setEphemeral] = useState(false);
	const [saving, setSaving] = useState(false);
	const [pendingDelete, setPendingDelete] = useState<string | null>(null);
	const [deleting, setDeleting] = useState(false);

	const refresh = useCallback(async () => {
		if (!sidecarReady) {
			setError(t("modelPicker.notConnected"));
			return;
		}
		setLoading(true);
		setError(null);
		try {
			const res = await tabRpc.getSecrets();
			if (!res.success) throw new Error(res.error);
			setData((res.data as RpcSecretsResult | undefined) ?? null);
		} catch (cause) {
			setError(describeError(cause));
		} finally {
			setLoading(false);
		}
	}, [sidecarReady, t, tabRpc]);

	useEffect(() => {
		if (!open) return;
		setName("");
		setValue("");
		setEphemeral(false);
		setPendingDelete(null);
		void refresh();
	}, [open, refresh]);

	const insertRefIntoComposer = (secretId: string) => {
		const ref = `@s:${secretId} `;
		if (tabId) {
			window.dispatchEvent(
				new CustomEvent("omp:extension-edit", {
					cancelable: true,
					detail: { tabId, request: { operation: "insert", text: ref } },
				}),
			);
		} else {
			window.dispatchEvent(new CustomEvent("omp:fill-composer", { detail: { text: ref } }));
		}
		toast({ variant: "info", message: t("secrets.inserted", { ref: `@s:${secretId}` }) });
		close();
	};

	const handleAdd = async () => {
		if (!value.trim()) return;
		if (!ephemeral && !name.trim()) return;
		setSaving(true);
		try {
			const res = await tabRpc.saveSecret({
				...(name.trim() ? { name: name.trim() } : {}),
				value,
				ephemeral,
				overwrite: true,
			});
			if (!res.success) {
				toast({ variant: "error", title: t("secrets.title"), message: describeError(res.error) });
				return;
			}
			const saved = res.data as RpcSaveSecretResult | undefined;
			setName("");
			setValue("");
			useAtomRefsStore.getState().invalidate(`${tabId ?? "default"}:${sessionId}`);
			toast({
				variant: "success",
				message: saved?.ephemeral
					? t("secrets.savedEphemeral", { ref: saved.ref })
					: t("secrets.saved", { ref: saved?.ref ?? "" }),
			});
			await refresh();
		} catch (cause) {
			toast({ variant: "error", title: t("secrets.title"), message: describeError(cause) });
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = async (secretId: string) => {
		setDeleting(true);
		try {
			const res = await tabRpc.deleteSecret(secretId);
			if (!res.success) {
				toast({ variant: "error", title: t("secrets.title"), message: describeError(res.error) });
				return;
			}
			useAtomRefsStore.getState().invalidate(`${tabId ?? "default"}:${sessionId}`);
			toast({ variant: "info", message: t("secrets.deleted", { ref: `@s:${secretId}` }) });
			setPendingDelete(null);
			await refresh();
		} catch (cause) {
			toast({ variant: "error", title: t("secrets.title"), message: describeError(cause) });
		} finally {
			setDeleting(false);
		}
	};

	return (
		<>
			<Modal open={open} onClose={close} title={t("secrets.title")} size="md">
				<div className="flex max-h-[72vh] flex-col gap-4 overflow-y-auto">
					<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-bg-elevated)] px-3 py-2 text-omp-sm">
						<div className="flex items-center gap-2 text-[var(--omp-text-secondary)]">
							{data?.enabled === false ? (
								<ShieldAlert size={14} className="shrink-0 text-[var(--omp-warning)]" />
							) : (
								<Shield size={14} className="shrink-0 text-[var(--omp-accent)]" />
							)}
							<span>
								{data?.enabled === false
									? t("secrets.disabledHint")
									: data?.encrypted
										? t("secrets.storageKeychain")
										: t("secrets.storageDb")}
							</span>
						</div>
						{data && (
							<Badge variant={data.enabled ? "muted" : "warning"}>
								{t("secrets.modeBadge", { mode: data.mode })}
							</Badge>
						)}
					</div>

					{data?.enabled !== false && (
						<div className="flex flex-col gap-2.5 rounded-lg border border-[var(--omp-border-muted)] p-3">
							<div className="flex items-center justify-between gap-2">
								<span className="text-omp-sm font-semibold text-[var(--omp-text)]">
									{t("secrets.addHeading")}
								</span>
								<div className="flex items-center gap-1 rounded-md border border-[var(--omp-border-muted)] p-0.5 text-omp-xs">
									<button
										type="button"
										onClick={() => setEphemeral(false)}
										className={`rounded px-2 py-0.5 transition-colors ${
											!ephemeral
												? "bg-[var(--omp-selected-bg)] font-medium text-[var(--omp-text)]"
												: "text-[var(--omp-muted)] hover:text-[var(--omp-text)]"
										}`}
									>
										{t("secrets.scopeSaved")}
									</button>
									<button
										type="button"
										onClick={() => setEphemeral(true)}
										className={`rounded px-2 py-0.5 transition-colors ${
											ephemeral
												? "bg-[var(--omp-selected-bg)] font-medium text-[var(--omp-text)]"
												: "text-[var(--omp-muted)] hover:text-[var(--omp-text)]"
										}`}
									>
										{t("secrets.scopeSession")}
									</button>
								</div>
							</div>
							<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
								<Input
									value={name}
									onChange={e => setName(e.target.value)}
									placeholder={ephemeral ? t("secrets.nameOptionalPlaceholder") : t("secrets.namePlaceholder")}
									aria-label={t("secrets.nameLabel")}
								/>
								<Input
									type="password"
									value={value}
									onChange={e => setValue(e.target.value)}
									placeholder={t("secrets.valuePlaceholder")}
									aria-label={t("secrets.valueLabel")}
									onKeyDown={e => {
										if (e.key === "Enter") {
											e.preventDefault();
											void handleAdd();
										}
									}}
								/>
							</div>
							<div className="flex items-center justify-between gap-2">
								<span className="text-omp-xs text-[var(--omp-dim)]">{t("secrets.mentionTip")}</span>
								<Button
									size="sm"
									variant="primary"
									icon={<Plus size={12} />}
									loading={saving}
									disabled={!sidecarReady || !value.trim() || (!ephemeral && !name.trim())}
									onClick={() => void handleAdd()}
								>
									{t("secrets.save")}
								</Button>
							</div>
						</div>
					)}

					{loading && !data ? (
						<div className="flex items-center justify-center py-6">
							<Spinner size="sm" />
						</div>
					) : error ? (
						<p className="text-omp-sm text-[var(--omp-error)]">{error}</p>
					) : (
						<div className="flex flex-col gap-3">
							<div className="flex flex-col gap-1.5">
								<div className="flex items-center justify-between text-omp-xs font-semibold uppercase tracking-wide text-[var(--omp-dim)]">
									<span>{t("secrets.savedList")}</span>
									<span>{data?.saved.length ?? 0}</span>
								</div>
								{!data?.saved.length ? (
									<p className="rounded-lg border border-dashed border-[var(--omp-border-muted)] px-3 py-3 text-center text-omp-sm text-[var(--omp-dim)]">
										{t("secrets.noneSaved")}
									</p>
								) : (
									<div className="divide-y divide-[var(--omp-border-muted)] rounded-lg border border-[var(--omp-border-muted)]">
										{data.saved.map(item => (
											<div key={item.id} className="flex items-center justify-between gap-2 px-3 py-2">
												<div className="flex min-w-0 items-center gap-2">
													<KeyRound size={13} className="shrink-0 text-[var(--omp-accent)]" />
													<span className="truncate font-mono text-omp-sm text-[var(--omp-text)]">
														@s:{item.id}
													</span>
													{item.active && <Badge variant="muted">{t("secrets.activeInSession")}</Badge>}
												</div>
												<div className="flex shrink-0 items-center gap-1">
													<Button
														size="sm"
														variant="ghost"
														icon={<Copy size={12} />}
														onClick={() => insertRefIntoComposer(item.id)}
													>
														{t("secrets.insert")}
													</Button>
													<Button
														size="sm"
														variant="ghost"
														icon={<Trash2 size={12} />}
														aria-label={t("common.delete")}
														onClick={() => setPendingDelete(item.id)}
													/>
												</div>
											</div>
										))}
									</div>
								)}
							</div>

							{(data?.ephemeral.length ?? 0) > 0 && (
								<div className="flex flex-col gap-1.5">
									<div className="flex items-center justify-between text-omp-xs font-semibold uppercase tracking-wide text-[var(--omp-dim)]">
										<span>{t("secrets.sessionList")}</span>
										<span>{data?.ephemeral.length ?? 0}</span>
									</div>
									<div className="divide-y divide-[var(--omp-border-muted)] rounded-lg border border-[var(--omp-border-muted)]">
										{data?.ephemeral.map(item => (
											<div key={item.id} className="flex items-center justify-between gap-2 px-3 py-2">
												<div className="flex min-w-0 items-center gap-2">
													<Lock size={13} className="shrink-0 text-[var(--omp-warning)]" />
													<span className="truncate font-mono text-omp-sm text-[var(--omp-text)]">
														@s:{item.id}
													</span>
													<Badge variant="muted">{t("wireRef.secret", { n: item.n })}</Badge>
												</div>
												<div className="flex shrink-0 items-center gap-1">
													<Button
														size="sm"
														variant="ghost"
														icon={<Copy size={12} />}
														onClick={() => insertRefIntoComposer(item.id)}
													>
														{t("secrets.insert")}
													</Button>
													<Button
														size="sm"
														variant="ghost"
														icon={<Trash2 size={12} />}
														aria-label={t("common.delete")}
														onClick={() => void handleDelete(item.id)}
													/>
												</div>
											</div>
										))}
									</div>
								</div>
							)}
						</div>
					)}
				</div>
			</Modal>
			<ConfirmDialog
				open={pendingDelete !== null}
				title={t("secrets.deleteTitle")}
				message={pendingDelete ? t("secrets.deleteConfirm", { ref: `@s:${pendingDelete}` }) : ""}
				confirmLabel={t("common.delete")}
				busy={deleting}
				onCancel={() => setPendingDelete(null)}
				onConfirm={() => {
					if (pendingDelete) void handleDelete(pendingDelete);
				}}
			/>
		</>
	);
}
