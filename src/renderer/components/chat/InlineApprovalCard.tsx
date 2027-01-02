import { ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { resolveApprovalChoice } from "../../../shared/approval-prompt";
import { useT } from "../../lib/i18n";
import { onEscape } from "../../lib/keymap";
import { Badge } from "../common";
import { ApprovalBody, approvalToolMeta } from "../dialogs/ApprovalDialog";
import {
	answerExtensionRequest,
	expireExtensionRequest,
	TimeoutFooter,
	useCountdown,
	useInlineApprovalRequest,
} from "../dialogs/ExtensionDialog";
import { useReadOnlyTranscript } from "./transcript-mode";

/**
 * In-chat tool and Bash pattern approval card (#125). Mirrors {@link InlineAskCard}:
 * stays docked in the owning tab's conversation instead of popping a blocking modal
 * over Settings, workspace pages, or other tabs.
 */
export function InlineApprovalCard() {
	const t = useT();
	const readOnly = useReadOnlyTranscript();
	const rawRequest = useInlineApprovalRequest();
	const request = readOnly === null ? rawRequest : undefined;
	const remaining = useCountdown(request ?? null);
	const cardRef = useRef<HTMLElement | null>(null);
	const [savingRequestId, setSavingRequestId] = useState<string | null>(null);
	const requestId = request?.id;
	const requestOptions = request?.options;
	const savingRule = requestId !== undefined && savingRequestId === requestId;

	const meta = useMemo(() => (request ? approvalToolMeta(request, t("approval.unknownTool")) : null), [request, t]);

	useEffect(() => {
		if (!requestId || !requestOptions) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (savingRule) return;
			if (!cardRef.current?.contains(document.activeElement)) return;
			onEscape(event, () =>
				answerExtensionRequest(requestId, { value: resolveApprovalChoice(requestOptions, false) }),
			);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [requestId, requestOptions, savingRule]);

	useEffect(() => {
		if (!requestId) return;
		cardRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [requestId]);

	// Fallback deadline enforcement when mounted standalone without ExtensionDialog;
	// `expireExtensionRequest` deduplicates against ExtensionDialog's global timer.
	useEffect(() => {
		if (!request || remaining === null || remaining > 0) return;
		expireExtensionRequest(request);
	}, [request, remaining]);

	if (readOnly !== null || !request || !meta) return null;

	return (
		<section
			aria-label={t("approval.title")}
			className="shrink-0 overflow-clip rounded-xl border border-(--omp-warning)/60"
			data-inline-approval
			ref={cardRef}
		>
			<div
				className="sticky top-0 z-20 flex min-h-10 items-center gap-2 bg-(--omp-bg-secondary) px-3 py-1.5" // surface-ok: sticky header covers scrolling approval rules
			>
				<ShieldAlert aria-hidden className="shrink-0 text-(--omp-warning)" size={15} />
				<span className="text-omp-md font-semibold text-(--omp-text)">{t("approval.title")}</span>
				<span className="min-w-0 flex-1 truncate font-mono text-omp-sm text-(--omp-muted)">{meta.toolName}</span>
				<Badge dot variant={meta.tier.variant}>
					{t(meta.tier.key)}
				</Badge>
			</div>
			<div className="p-3">
				<ApprovalBody
					footer={<TimeoutFooter remaining={remaining} />}
					key={request.id}
					onRespond={response => answerExtensionRequest(request.id, response)}
					onSavingChange={saving => setSavingRequestId(saving ? request.id : null)}
					request={request}
					showHeader={false}
				/>
			</div>
		</section>
	);
}
