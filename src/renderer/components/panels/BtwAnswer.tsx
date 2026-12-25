import { Check, CornerDownLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type BtwInjectState, splitBtwInject, stripBtwInjectMarkup } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBtwStore } from "../../stores/btw";
import { toast } from "../../stores/toast";
import { Button } from "../common";

/**
 * A side answer, with the steering prompt it drafted for the main session
 * (`btw.inject`) set apart on a rail with its send button. `inject` is the
 * record's state and is passed only for its latest turn: older turns, and
 * answers asked while the setting was off, render as plain Markdown.
 */
export function BtwAnswer({
	answer,
	question,
	recordId,
	inject,
}: {
	answer: string;
	question?: string;
	recordId: string;
	inject?: BtwInjectState;
}) {
	const t = useT();
	const injectIntoSession = useBtwStore(state => state.inject);
	const [sending, setSending] = useState(false);
	const sendingRef = useRef(false);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const prevRecordIdRef = useRef(recordId);
	useEffect(() => {
		if (prevRecordIdRef.current !== recordId) {
			prevRecordIdRef.current = recordId;
			sendingRef.current = false;
			setSending(false);
		}
	}, [recordId]);

	const parts = inject ? splitBtwInject(answer, question) : undefined;
	if (!parts?.inject) {
		const rendered = inject !== undefined ? stripBtwInjectMarkup(answer) : answer;
		return rendered ? <MarkdownRenderer content={rendered} /> : null;
	}

	const sent = inject === "sent";
	const isSending = inject === "sending" || sending;
	const send = async () => {
		if (sendingRef.current || inject === "sending" || sent) return;
		sendingRef.current = true;
		setSending(true);
		try {
			const result = await injectIntoSession(recordId);
			if (!result.sent) toast({ variant: "error", message: result.reason ?? t("btw.injectNotSent") });
		} catch (cause) {
			toast({ variant: "error", title: t("btw.injectNotSent"), message: describeError(cause) });
		} finally {
			sendingRef.current = false;
			if (mountedRef.current) setSending(false);
		}
	};

	return (
		<div className="w-full space-y-2">
			{parts.before.trim() ? <MarkdownRenderer content={parts.before} /> : null}
			<div
				data-btw-inject={inject}
				className={cx(
					"rounded-lg border-l-[3px] bg-(--omp-bg-elevated) px-3 py-2",
					sent ? "border-(--omp-success)" : "border-(--omp-ansi-magenta)",
				)}
			>
				<div className="mb-1 text-omp-xs font-medium text-(--omp-dim)">{t("btw.injectLabel")}</div>
				<div className="whitespace-pre-wrap break-words text-omp-md text-(--omp-text)">{parts.inject}</div>
				<div className="mt-2 flex items-center gap-2">
					{sent ? (
						<span className="flex items-center gap-1 text-omp-sm text-(--omp-success)">
							<Check aria-hidden size={14} /> {t("btw.injectSent")}
						</span>
					) : (
						<Button disabled={isSending} onClick={() => void send()} size="sm" variant="secondary">
							<CornerDownLeft aria-hidden size={14} />
							{isSending ? t("btw.injectSending") : t("btw.injectSend")}
						</Button>
					)}
				</div>
			</div>
			{parts.after.trim() ? <MarkdownRenderer content={parts.after} /> : null}
		</div>
	);
}
