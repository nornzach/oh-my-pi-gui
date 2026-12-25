import { CornerDownLeft, KeyRound, Lock, Plus, Shield, ShieldAlert, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { RpcSaveSecretResult, RpcSecretsResult } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { normalizeSecretName } from "../../lib/secret-detect";
import { useTabRpc } from "../../lib/tab-rpc";
import { useAtomRefsStore } from "../../stores/atom-refs";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { useTabsStore } from "../../stores/tabs";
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
	const [pendingOverwrite, setPendingOverwrite] = useState<{ name: string; value: string } | null>(null);
	const [deleting, setDeleting] = useState(false);
	const requestGenRef = useRef(0);
	const dialogGenRef = useRef(0);
	const mountedRef = useRef(true);
	const savingRef = useRef(false);
	const deletingRef = useRef(false);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const normalizedDraftName = name.trim() ? normalizeSecretName(name) : "";
	const collidesWithSaved =
		!ephemeral &&
		normalizedDraftName.length > 0 &&
		Boolean(data?.saved.some(item => item.id === normalizedDraftName));

	const refresh = useCallback(async () => {
		const gen = ++requestGenRef.current;
		if (!sidecarReady) {
			setData(null);
			setLoading(false);
			setError(t("modelPicker.notConnected"));
			return;
		}
		setLoading(true);
		setError(null);
		try {
			const res = await tabRpc.getSecrets();
			if (requestGenRef.current !== gen) return;
			if (!res.success) throw new Error(res.error);
			setData((res.data as RpcSecretsResult | undefined) ?? null);
		} catch (cause) {
			if (requestGenRef.current === gen) setError(describeError(cause));
		} finally {
			if (requestGenRef.current === gen) setLoading(false);
		}
	}, [sidecarReady, t, tabRpc]);

	useEffect(() => {
		dialogGenRef.current += 1;
		savingRef.current = false;
		deletingRef.current = false;
		setSaving(false);
		setDeleting(false);
		if (!open) {
			requestGenRef.current += 1;
			setPendingDelete(null);
			setPendingOverwrite(null);
			return;
		}
		setData(null);
		setError(null);
		setLoading(false);
		setName("");
		setValue("");
		setEphemeral(false);
		setPendingDelete(null);
		setPendingOverwrite(null);
		void sessionId;
		void tabId;
		void refresh();
		return () => {
			dialogGenRef.current += 1;
			requestGenRef.current += 1;
		};
	}, [open, refresh, sessionId, tabId]);

	const insertRefIntoComposer = (secretId: string) => {
		const ref = `@s:${secretId} `;
		const targetTabId = tabId ?? useTabsStore.getState().activeTabId;
		let inserted = false;
		if (targetTabId) {
			const event = new CustomEvent("omp:extension-edit", {
				cancelable: true,
				detail: { tabId: targetTabId, request: { operation: "insert", text: ref } },
			});
			window.dispatchEvent(event);
			inserted = event.defaultPrevented;
		}
		if (!inserted) {
			window.dispatchEvent(new CustomEvent("omp:fill-composer", { detail: { text: ref, prepend: true } }));
		}
		toast({ variant: "info", message: t("secrets.inserted", { ref: `@s:${secretId}` }) });
		close();
	};

	const commitSave = async (secretName: string, secretValue: string, isEphemeral: boolean, overwrite: boolean) => {
		if (!sidecarReady || savingRef.current || saving) return;
		const originTabId = tabId;
		const originSessionId = sessionId;
		const dialogGen = dialogGenRef.current;
		savingRef.current = true;
		setSaving(true);
		try {
			const res = await tabRpc.saveSecret({
				...(secretName.trim() ? { name: secretName.trim() } : {}),
				value: secretValue,
				ephemeral: isEphemeral,
				overwrite,
			});
			if (!res.success) {
				toast({ variant: "error", title: t("secrets.title"), message: describeError(res.error) });
				return;
			}
			const saved = res.data as RpcSaveSecretResult | undefined;
			useAtomRefsStore.getState().invalidate(`${originTabId ?? "default"}:${originSessionId}`);
			toast({
				variant: "success",
				message: saved?.ephemeral
					? t("secrets.savedEphemeral", { ref: saved.ref })
					: t("secrets.saved", { ref: saved?.ref ?? "" }),
			});
			if (dialogGenRef.current !== dialogGen) return;
			setPendingOverwrite(null);
			setName("");
			setValue("");
			await refresh();
		} catch (cause) {
			toast({ variant: "error", title: t("secrets.title"), message: describeError(cause) });
		} finally {
			if (dialogGenRef.current === dialogGen) {
				savingRef.current = false;
				if (mountedRef.current) setSaving(false);
			}
		}
	};

	const handleAdd = async () => {
		if (!sidecarReady || savingRef.current || saving) return;
		if (!value.trim()) return;
		if (!ephemeral && !name.trim()) return;
		if (collidesWithSaved) {
			setPendingOverwrite({ name: normalizedDraftName, value });
			return;
		}
		await commitSave(name, value, ephemeral, false);
	};

	const handleDelete = async (secretId: string) => {
		if (!sidecarReady || deletingRef.current || deleting) return;
		const originTabId = tabId;
		const originSessionId = sessionId;
		const dialogGen = dialogGenRef.current;
		deletingRef.current = true;
		setDeleting(true);
		try {
			const res = await tabRpc.deleteSecret(secretId);
			if (!res.success) {
				toast({ variant: "error", title: t("secrets.title"), message: describeError(res.error) });
				return;
			}
			useAtomRefsStore.getState().invalidate(`${originTabId ?? "default"}:${originSessionId}`);
			toast({ variant: "info", message: t("secrets.deleted", { ref: `@s:${secretId}` }) });
			if (dialogGenRef.current !== dialogGen) return;
			setPendingDelete(null);
			await refresh();
		} catch (cause) {
			toast({ variant: "error", title: t("secrets.title"), message: describeError(cause) });
		} finally {
			if (dialogGenRef.current === dialogGen) {
				deletingRef.current = false;
				if (mountedRef.current) setDeleting(false);
			}
		}
	};

	return (
		<>
			<Modal
				open={open}
				onClose={() => {
					if (!saving && !deleting) close();
				}}
				title={t("secrets.title")}
				size="md"
			>
				<div className="flex flex-col gap-4">
					<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-code-bg) px-3 py-2 text-omp-sm">
						<div className="flex items-center gap-2 text-(--omp-text-secondary)">
							{data?.enabled === false ? (
								<ShieldAlert size={14} className="shrink-0 text-(--omp-warning)" />
							) : (
								<Shield size={14} className="shrink-0 text-(--omp-accent)" />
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
						<div className="flex flex-col gap-2.5 rounded-lg border border-(--omp-border-muted) p-3">
							<div className="flex items-center justify-between gap-2">
								<span className="text-omp-sm font-semibold text-(--omp-text)">{t("secrets.addHeading")}</span>
								<div
									role="group"
									aria-label={t("secrets.addHeading")}
									className="flex items-center gap-1 rounded-md border border-(--omp-border-muted) p-0.5 text-omp-xs"
								>
									<button
										type="button"
										aria-pressed={!ephemeral}
										disabled={saving}
										onClick={() => setEphemeral(false)}
										className={`rounded px-2 py-0.5 transition-colors disabled:opacity-50 ${
											!ephemeral
												? "bg-(--omp-selected-bg) font-medium text-(--omp-text)"
												: "text-(--omp-muted) hover:text-(--omp-text)"
										}`}
									>
										{t("secrets.scopeSaved")}
									</button>
									<button
										type="button"
										aria-pressed={ephemeral}
										disabled={saving}
										onClick={() => setEphemeral(true)}
										className={`rounded px-2 py-0.5 transition-colors disabled:opacity-50 ${
											ephemeral
												? "bg-(--omp-selected-bg) font-medium text-(--omp-text)"
												: "text-(--omp-muted) hover:text-(--omp-text)"
										}`}
									>
										{t("secrets.scopeSession")}
									</button>
								</div>
							</div>
							<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
								<Input
									compact
									autoComplete="off"
									disabled={saving}
									value={name}
									onChange={e => setName(e.target.value)}
									placeholder={ephemeral ? t("secrets.nameOptionalPlaceholder") : t("secrets.namePlaceholder")}
									aria-label={t("secrets.nameLabel")}
								/>
								<Input
									compact
									type="password"
									autoComplete="new-password"
									disabled={saving}
									value={value}
									onChange={e => setValue(e.target.value)}
									placeholder={t("secrets.valuePlaceholder")}
									aria-label={t("secrets.valueLabel")}
									onKeyDown={e => {
										if (isImeKeyEvent(e)) return;
										if (e.key === "Enter") {
											e.preventDefault();
											void handleAdd();
										}
									}}
								/>
							</div>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="text-omp-xs text-(--omp-dim)">
									{collidesWithSaved
										? t("secrets.overwriteHint", { ref: `@s:${normalizedDraftName}` })
										: ephemeral
											? t("secrets.sessionTip")
											: t("secrets.mentionTip")}
								</span>
								<Button
									size="sm"
									variant="primary"
									icon={<Plus size={12} />}
									loading={saving}
									disabled={!sidecarReady || saving || !value.trim() || (!ephemeral && !name.trim())}
									onClick={() => void handleAdd()}
								>
									{collidesWithSaved ? t("secrets.overwrite") : t("secrets.save")}
								</Button>
							</div>
						</div>
					)}

					{loading && !data ? (
						<div className="flex items-center justify-center py-6">
							<Spinner size="sm" />
						</div>
					) : error ? (
						<div className="flex items-center justify-between gap-2">
							<p role="alert" className="text-omp-sm text-(--omp-error)">
								{error}
							</p>
							<Button size="sm" variant="secondary" disabled={!sidecarReady} onClick={() => void refresh()}>
								{t("common.retry")}
							</Button>
						</div>
					) : (
						<div className="flex flex-col gap-3">
							<div className="flex flex-col gap-1.5">
								<div className="flex items-center justify-between text-omp-xs font-semibold uppercase tracking-wide text-(--omp-dim)">
									<span>{t("secrets.savedList")}</span>
									<span>{data?.saved.length ?? 0}</span>
								</div>
								{!data?.saved.length ? (
									<p className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-3 text-center text-omp-sm text-(--omp-dim)">
										{t("secrets.noneSaved")}
									</p>
								) : (
									<div className="divide-y divide-(--omp-border-muted) rounded-lg border border-(--omp-border-muted)">
										{data.saved.map(item => (
											<div key={item.id} className="flex items-center justify-between gap-2 px-3 py-2">
												<div className="flex min-w-0 items-center gap-2">
													<KeyRound size={13} className="shrink-0 text-(--omp-accent)" />
													<span className="truncate font-mono text-omp-sm text-(--omp-text)">
														@s:{item.id}
													</span>
													{item.active && <Badge variant="muted">{t("secrets.activeInSession")}</Badge>}
												</div>
												<div className="flex shrink-0 items-center gap-1">
													<Button
														size="sm"
														variant="ghost"
														icon={<CornerDownLeft size={12} />}
														onClick={() => insertRefIntoComposer(item.id)}
													>
														{t("secrets.insert")}
													</Button>
													<Button
														size="sm"
														variant="ghost"
														icon={<Trash2 size={12} />}
														disabled={deleting || !sidecarReady}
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
									<div className="flex items-center justify-between text-omp-xs font-semibold uppercase tracking-wide text-(--omp-dim)">
										<span>{t("secrets.sessionList")}</span>
										<span>{data?.ephemeral.length ?? 0}</span>
									</div>
									<div className="divide-y divide-(--omp-border-muted) rounded-lg border border-(--omp-border-muted)">
										{data?.ephemeral.map(item => (
											<div key={item.id} className="flex items-center justify-between gap-2 px-3 py-2">
												<div className="flex min-w-0 items-center gap-2">
													<Lock size={13} className="shrink-0 text-(--omp-warning)" />
													<span className="truncate font-mono text-omp-sm text-(--omp-text)">
														@s:{item.id}
													</span>
													<Badge variant="muted">{t("wireRef.secret", { n: item.n })}</Badge>
												</div>
												<div className="flex shrink-0 items-center gap-1">
													<Button
														size="sm"
														variant="ghost"
														icon={<CornerDownLeft size={12} />}
														onClick={() => insertRefIntoComposer(item.id)}
													>
														{t("secrets.insert")}
													</Button>
													<Button
														size="sm"
														variant="ghost"
														icon={<Trash2 size={12} />}
														disabled={deleting || !sidecarReady}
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
				onCancel={() => {
					if (!deleting) setPendingDelete(null);
				}}
				onConfirm={() => {
					if (pendingDelete) void handleDelete(pendingDelete);
				}}
			/>
			<ConfirmDialog
				open={pendingOverwrite !== null}
				title={t("secrets.overwriteTitle")}
				message={pendingOverwrite ? t("secrets.overwriteConfirm", { ref: `@s:${pendingOverwrite.name}` }) : ""}
				confirmLabel={t("secrets.overwrite")}
				busy={saving}
				onCancel={() => {
					if (!saving) setPendingOverwrite(null);
				}}
				onConfirm={() => {
					if (pendingOverwrite) void commitSave(pendingOverwrite.name, pendingOverwrite.value, false, true);
				}}
			/>
		</>
	);
}
