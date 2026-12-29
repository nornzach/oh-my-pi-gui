import { Copy, ExternalLink, Layers, LogOut, Radio, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import type { ModelPresetsState, RpcCollabState } from "../../../shared/rpc-types";
import { hydrateSession, hydrateTabSession } from "../../hooks/use-rpc-events";
import { describeError } from "../../lib/errors";
import { copyText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
import { type SessionStore, useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Badge, Button, Input, Modal, Spinner } from "../common";

const EMPTY: RpcCollabState = { role: null, readOnly: false, participants: [] };

function readCollabModelPresets(
	collabState: RpcCollabState,
	sessionPresets: ModelPresetsState | null | undefined,
): ModelPresetsState | null {
	const candidate =
		"modelPresets" in collabState
			? (collabState as RpcCollabState & { modelPresets?: ModelPresetsState | null }).modelPresets
			: undefined;
	const presets = candidate ?? sessionPresets ?? null;
	return presets && Array.isArray(presets.names) && presets.names.length > 0 ? presets : null;
}

export function CollabDialog() {
	const tabRpc = useTabRpc();
	const originTabId = useRuntimeTabId();
	const sessionStore = originTabId ? sessionRuntimeStore<SessionStore>(originTabId, "session") : null;
	const sidecarReady = useStore(sessionStore ?? useSessionStore, state => state.status) === "ready";
	const sessionModelPresets = useStore(sessionStore ?? useSessionStore, state => state.modelPresets);
	const generation = useRef(0);
	const mutation = useRef(0);
	const busyRef = useRef(false);
	const t = useT();
	const open = useUiStore(state => state.collabOpen);
	const initialJoinLink = useUiStore(state => state.collabJoinLink);
	const close = useUiStore(state => state.closeCollab);
	const [state, setState] = useState<RpcCollabState>(EMPTY);
	const [relay, setRelay] = useState("");
	const [joinLink, setJoinLink] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const confirm = useCallback(
		(value: RpcCollabState) => {
			setState(value);
			(sessionStore ?? useSessionStore).setState({ collab: value });
		},
		[sessionStore],
	);

	const join = useCallback(
		async (link: string) => {
			const trimmed = link.trim();
			if (!sidecarReady || !trimmed || busyRef.current) return;
			const version = generation.current;
			mutation.current++;
			busyRef.current = true;
			setBusy(true);
			setError(null);
			try {
				const response = await tabRpc.collabJoin(trimmed);
				if (generation.current !== version) return;
				if (!response.success) throw new Error(response.error);
				confirm(response.data as RpcCollabState);
				if (originTabId) await hydrateTabSession(originTabId);
				else await hydrateSession();
			} catch (cause) {
				if (generation.current === version) setError(describeError(cause));
			} finally {
				if (generation.current === version) {
					busyRef.current = false;
					setBusy(false);
				}
			}
		},
		[sidecarReady, tabRpc.collabJoin, originTabId, confirm],
	);

	useEffect(() => {
		if (!open) return;
		setJoinLink(initialJoinLink ?? "");
		setState(EMPTY);
		busyRef.current = false;
		setBusy(false);
		setError(null);
		const version = ++generation.current;
		if (!sidecarReady) {
			return () => {
				generation.current++;
			};
		}
		let pending = false;
		const refresh = async () => {
			if (pending || busyRef.current || document.visibilityState === "hidden") return;
			const revision = mutation.current;
			pending = true;
			try {
				const response = await tabRpc.getCollabState();
				if (generation.current !== version || revision !== mutation.current) return;
				if (!response.success) throw new Error(response.error);
				confirm(response.data as RpcCollabState);
				setError(null);
			} catch (cause) {
				if (generation.current === version) setError(describeError(cause));
			} finally {
				pending = false;
			}
		};
		void refresh();
		const timer = window.setInterval(() => void refresh(), 2000);
		return () => {
			generation.current++;
			window.clearInterval(timer);
		};
	}, [open, initialJoinLink, sidecarReady, tabRpc, confirm]);

	const host = async () => {
		if (!sidecarReady || busyRef.current) return;
		const version = generation.current;
		mutation.current++;
		busyRef.current = true;
		setBusy(true);
		setError(null);
		try {
			const response = await tabRpc.collabStart(relay.trim() || undefined);
			if (generation.current !== version) return;
			if (!response.success) throw new Error(response.error);
			confirm(response.data as RpcCollabState);
		} catch (cause) {
			if (generation.current === version) setError(describeError(cause));
		} finally {
			if (generation.current === version) {
				busyRef.current = false;
				setBusy(false);
			}
		}
	};

	const leave = async () => {
		if (!sidecarReady || busyRef.current) return;
		const version = generation.current;
		mutation.current++;
		busyRef.current = true;
		setBusy(true);
		setError(null);
		try {
			const response = await tabRpc.collabLeave();
			if (generation.current !== version) return;
			if (!response.success) throw new Error(response.error);
			confirm(response.data as RpcCollabState);
			if (originTabId) await hydrateTabSession(originTabId);
			else await hydrateSession();
		} catch (cause) {
			if (generation.current === version) setError(describeError(cause));
		} finally {
			if (generation.current === version) {
				busyRef.current = false;
				setBusy(false);
			}
		}
	};

	const copy = async (value: string) => {
		if (await copyText(value)) toast({ variant: "success", message: t("collab.copied") });
		else toast({ variant: "error", message: t("collab.copyFailed") });
	};
	const hostPresets = readCollabModelPresets(state, sessionModelPresets);

	return (
		<Modal
			onClose={() => {
				if (!busyRef.current && !busy) close();
			}}
			open={open}
			size="lg"
			title={t("collab.title")}
		>
			{state.role ? (
				<div className="space-y-4">
					<div className="flex items-center justify-between rounded-lg border border-(--omp-border-muted) bg-transparent p-3">
						<div className="flex items-center gap-2 text-omp-md text-(--omp-text)">
							<Radio className="text-(--omp-success)" size={15} />
							{state.role === "host"
								? t("collab.hosting")
								: state.readOnly
									? t("collab.viewing")
									: t("collab.joined")}
						</div>
						<Button
							disabled={busy || !sidecarReady}
							onClick={() => void leave()}
							size="sm"
							title={!sidecarReady ? t("modelPicker.notConnected") : undefined}
							variant="danger"
						>
							<LogOut size={13} /> {t("collab.leave")}
						</Button>
					</div>
					{state.role === "host" ? (
						<div className="space-y-3">
							{state.link ? <LinkRow label={t("collab.editLink")} onCopy={copy} value={state.link} /> : null}
							{state.viewLink ? (
								<LinkRow label={t("collab.viewLink")} onCopy={copy} value={state.viewLink} />
							) : null}
							{state.webLink ? (
								<WebLinkRow label={t("collab.webLink")} onCopy={copy} value={state.webLink} />
							) : null}
							{state.webViewLink ? (
								<WebLinkRow label={t("collab.webViewLink")} onCopy={copy} value={state.webViewLink} />
							) : null}
						</div>
					) : null}
					<div>
						<div className="mb-2 flex items-center gap-2 text-omp-xs font-semibold text-(--omp-text)">
							<Users size={14} /> {t("collab.participants")} ({state.participants.length})
						</div>
						<div className="divide-y divide-(--omp-border-muted) rounded-lg border border-(--omp-border-muted)">
							{state.participants.map((participant, index) => (
								<div
									className="flex items-center justify-between px-3 py-2 text-omp-md"
									key={`${participant.name}-${index}`}
								>
									<span className="text-(--omp-text)">{participant.name}</span>
									<span className="text-omp-xs text-(--omp-dim)">
										{participant.role === "host"
											? t("collab.host")
											: participant.readOnly
												? t("collab.readOnly")
												: t("collab.guest")}
									</span>
								</div>
							))}
						</div>
					</div>
					{state.role === "guest" && hostPresets ? (
						<div data-collab-presets="">
							<div className="mb-2 flex items-center gap-2 text-omp-xs font-semibold text-(--omp-text)">
								<Layers size={14} /> {t("collab.presetsLabel")}
							</div>
							<div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-(--omp-border-muted) px-3 py-2">
								{hostPresets.names.map(name => {
									const isActive = hostPresets.active === name;
									return (
										<span key={name} data-collab-preset={name} data-active={isActive ? "true" : undefined}>
											<Badge variant={isActive ? "info" : "muted"} dot={isActive}>
												{name}
											</Badge>
										</span>
									);
								})}
							</div>
						</div>
					) : null}
					{error ? <div className="text-omp-md text-(--omp-error)">{error}</div> : null}
				</div>
			) : (
				<div className="grid gap-5 md:grid-cols-2">
					<section className="space-y-3 rounded-lg border border-(--omp-border-muted) p-4">
						<h3 className="text-omp-md font-semibold text-(--omp-text)">{t("collab.hostTitle")}</h3>
						<p className="text-omp-xs text-(--omp-dim)">{t("collab.hostDesc")}</p>
						<Input
							onChange={event => setRelay(event.target.value)}
							placeholder={t("collab.relayPlaceholder")}
							value={relay}
						/>
						<Button
							disabled={busy || !sidecarReady}
							onClick={() => void host()}
							title={!sidecarReady ? t("modelPicker.notConnected") : undefined}
						>
							{busy ? <Spinner size="sm" /> : <Radio size={14} />} {t("collab.start")}
						</Button>
					</section>
					<section className="space-y-3 rounded-lg border border-(--omp-border-muted) p-4">
						<h3 className="text-omp-md font-semibold text-(--omp-text)">{t("collab.joinTitle")}</h3>
						<p className="text-omp-xs text-(--omp-dim)">{t("collab.joinDesc")}</p>
						<Input
							onChange={event => setJoinLink(event.target.value)}
							placeholder={t("collab.joinPlaceholder")}
							value={joinLink}
						/>
						<Button
							disabled={busy || !joinLink.trim() || !sidecarReady}
							onClick={() => void join(joinLink)}
							title={!sidecarReady ? t("modelPicker.notConnected") : undefined}
						>
							{busy ? <Spinner size="sm" /> : <Users size={14} />} {t("collab.join")}
						</Button>
					</section>
					{error ? <div className="text-omp-md text-(--omp-error) md:col-span-2">{error}</div> : null}
				</div>
			)}
		</Modal>
	);
}

function LinkRow({ label, value, onCopy }: { label: string; value: string; onCopy(value: string): Promise<void> }) {
	return (
		<div>
			<div className="mb-1 text-omp-xs font-medium text-(--omp-dim)">{label}</div>
			<div className="flex gap-2">
				<code className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded bg-(--omp-code-bg) px-3 py-2 text-omp-xs text-(--omp-text)">
					{value}
				</code>
				<Button aria-label={label} onClick={() => void onCopy(value)} size="sm" variant="secondary">
					<Copy size={13} />
				</Button>
			</div>
		</div>
	);
}

function WebLinkRow(props: { label: string; value: string; onCopy(value: string): Promise<void> }) {
	const t = useT();
	const safeExternal = /^https?:\/\//i.test(props.value);
	return (
		<div className="flex items-end gap-2">
			<div className="min-w-0 flex-1">
				<LinkRow {...props} />
			</div>
			<Button
				aria-label={t("collab.openWebLink", { label: props.label })}
				disabled={!safeExternal}
				onClick={() => {
					if (!safeExternal) return;
					void window.omp.system.openExternal(props.value).catch(cause => {
						toast({ variant: "error", message: describeError(cause) });
					});
				}}
				size="sm"
				variant="secondary"
			>
				<ExternalLink size={13} />
			</Button>
		</div>
	);
}
