/**
 * Shown when the user opens another session while the attached session is
 * streaming or compacting. Switching in place aborts the run server-side, so
 * the dialog steers to the parallel path — open the session in a new TAB
 * (its own pooled sidecar, same window) — while keeping open-in-new-window
 * and the destructive abort-and-switch one click away.
 */

import { useRef, useState } from "react";
import { switchSessionNow } from "../../hooks/use-session-switch";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, Modal } from "../common";

export function SessionSwitchDialog() {
	const t = useT();
	const session = useUiStore(s => s.sessionSwitchPrompt);
	const close = useUiStore(s => s.closeSessionSwitch);
	const [busy, setBusy] = useState<"new-tab" | "new-window" | "switch" | null>(null);
	const busyRef = useRef<"new-tab" | "new-window" | "switch" | null>(null);

	const dismiss = () => {
		busyRef.current = null;
		setBusy(null);
		close();
	};

	const requestClose = () => {
		if (busyRef.current !== null || busy !== null) return;
		dismiss();
	};

	const openInNewTab = async () => {
		if (!session || busyRef.current !== null) return;
		const target = session;
		busyRef.current = "new-tab";
		setBusy("new-tab");
		try {
			// New tab owns a pooled sidecar bound to THIS window; the pending
			// session path is applied once that sidecar first reports ready.
			const tabId = await useTabsStore
				.getState()
				.openTab({ cwd: target.cwd, sessionPath: target.path, kind: target.kind ?? "agent" });
			if (tabId && useUiStore.getState().sessionSwitchPrompt === target) dismiss();
		} catch (cause) {
			toast({ variant: "error", message: describeError(cause) });
		} finally {
			busyRef.current = null;
			setBusy(null);
		}
	};

	const openInNewWindow = async () => {
		if (!session || busyRef.current !== null) return;
		const target = session;
		busyRef.current = "new-window";
		setBusy("new-window");
		try {
			const ok = await window.omp.sessions.openInNewWindow({ sessionPath: target.path, cwd: target.cwd });
			if (!ok) {
				toast({ variant: "error", message: t("sidebar.newWindowFailed") });
				return;
			}
			if (useUiStore.getState().sessionSwitchPrompt === target) dismiss();
		} catch (cause) {
			toast({ variant: "error", message: describeError(cause) });
		} finally {
			busyRef.current = null;
			setBusy(null);
		}
	};

	const switchAnyway = async () => {
		if (!session || busyRef.current !== null) return;
		const target = session;
		busyRef.current = "switch";
		setBusy("switch");
		try {
			if (
				(await switchSessionNow(target, undefined, { force: true })) &&
				useUiStore.getState().sessionSwitchPrompt === target
			) {
				dismiss();
			}
		} catch (cause) {
			toast({ variant: "error", message: describeError(cause) });
		} finally {
			busyRef.current = null;
			setBusy(null);
		}
	};

	const name = session?.title || session?.firstMessage || session?.id || "";

	return (
		<Modal open={session !== null} onClose={requestClose} title={t("sessionSwitch.title")} size="sm">
			<p className="text-omp-lg leading-relaxed text-(--omp-muted)">{t("sessionSwitch.body", { name })}</p>
			<div className="mt-5 flex flex-col gap-2">
				<Button
					variant="primary"
					loading={busy === "new-tab"}
					disabled={busy !== null}
					onClick={() => void openInNewTab()}
				>
					{t("sessionSwitch.openNewTab")}
				</Button>
				<Button
					variant="secondary"
					loading={busy === "new-window"}
					disabled={busy !== null}
					onClick={() => void openInNewWindow()}
				>
					{t("sessionSwitch.openNewWindow")}
				</Button>
				<Button
					variant="danger"
					loading={busy === "switch"}
					disabled={busy !== null}
					onClick={() => void switchAnyway()}
				>
					{t("sessionSwitch.switchAnyway")}
				</Button>
				<Button variant="ghost" disabled={busy !== null} onClick={requestClose}>
					{t("common.cancel")}
				</Button>
			</div>
		</Modal>
	);
}
