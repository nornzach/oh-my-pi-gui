/**
 * Destructive-action confirmation: the only place a user says "yes, really"
 * before something irreversible (hard file delete, discarded worktree). The
 * safe action is autofocused, so Enter never confirms by accident.
 */

import type { ReactNode } from "react";
import { useT } from "../../lib/i18n";
import { Button } from "./Button";
import { Modal } from "./Modal";

export interface ConfirmDialogProps {
	open: boolean;
	title: string;
	message: ReactNode;
	/** Extra consequence line, rendered in the warning colour. */
	warning?: ReactNode;
	confirmLabel?: string;
	cancelLabel?: string;
	busy?: boolean;
	/** Disables Confirm without blocking Cancel or Modal close (for external readiness gates). */
	confirmDisabled?: boolean;
	/** Allows Cancel, Escape, backdrop click, and X while `busy` is true (for cancelable operations). */
	allowCancelWhileBusy?: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}

export function ConfirmDialog({
	open,
	title,
	message,
	warning,
	confirmLabel,
	cancelLabel,
	busy = false,
	confirmDisabled = false,
	allowCancelWhileBusy = false,
	onConfirm,
	onCancel,
}: ConfirmDialogProps) {
	const t = useT();
	const cancelBlocked = busy && !allowCancelWhileBusy;
	const confirmBlocked = busy || confirmDisabled;
	const handleCancel = () => {
		if (!cancelBlocked) onCancel();
	};
	const handleConfirm = () => {
		if (!confirmBlocked) onConfirm();
	};
	return (
		<Modal bodyClassName="p-4" onClose={handleCancel} open={open} size="sm" title={title}>
			<div className="text-omp-md leading-relaxed break-words whitespace-pre-wrap text-(--omp-muted)">{message}</div>
			{warning && <div className="mt-2 text-omp-sm leading-snug text-(--omp-warning)">{warning}</div>}
			<div className="mt-4 flex items-center justify-end gap-2">
				<Button autoFocus disabled={cancelBlocked} onClick={handleCancel} size="sm" variant="ghost">
					{cancelLabel ?? t("common.cancel")}
				</Button>
				<Button disabled={confirmBlocked} onClick={handleConfirm} size="sm" variant="danger">
					{confirmLabel ?? t("common.delete")}
				</Button>
			</div>
		</Modal>
	);
}
