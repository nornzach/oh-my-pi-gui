import { MessageCircleQuestion } from "lucide-react";
import { useEffect, useRef } from "react";
import { useT } from "../../lib/i18n";
import { onEscape } from "../../lib/keymap";
import { forgetFormDraft } from "../../stores/extension-ui";
import {
	AskQuestionsBody,
	answerAskQuestionsRequest,
	answerExtensionRequest,
	expireExtensionRequest,
	TimeoutFooter,
	useCountdown,
	useInlineAskRequest,
} from "../dialogs/ExtensionDialog";
import { AskFormBody } from "../dialogs/FormDialog";
import { useReadOnlyTranscript } from "./transcript-mode";

export function InlineAskCard() {
	const t = useT();
	const readOnly = useReadOnlyTranscript();
	const rawRequest = useInlineAskRequest();
	const request = readOnly === null ? rawRequest : undefined;
	const remaining = useCountdown(request ?? null);
	const cardRef = useRef<HTMLElement | null>(null);
	const requestId = request?.id;
	useEffect(() => {
		if (!requestId) return;
		const onKeyDown = (event: KeyboardEvent) => {
			// Only while the user is inside the form: Escape then cancels it, as in
			// the modal. Elsewhere it keeps its app-wide meaning (abort the turn).
			if (!cardRef.current?.contains(document.activeElement)) return;
			onEscape(event, () => {
				forgetFormDraft(requestId);
				answerExtensionRequest(requestId, { cancelled: true });
			});
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [requestId]);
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
	if (readOnly !== null || !request) return null;
	return (
		<section
			aria-label={t("extDialog.ask.title")}
			className="shrink-0 overflow-clip rounded-xl border border-(--omp-border-accent)"
			data-inline-ask
			ref={cardRef}
		>
			<div
				className="sticky top-0 z-20 flex min-h-10 items-center gap-2 bg-(--omp-bg-secondary) px-3 py-1.5" // surface-ok: the sticky header covers scrolling form fields
			>
				<MessageCircleQuestion aria-hidden className="shrink-0 text-(--omp-accent)" size={15} />
				<span className="text-omp-md font-semibold text-(--omp-text)">{t("extDialog.ask.title")}</span>
			</div>
			<div className="p-3">
				{request.method === "form" ? (
					<AskFormBody
						cards={request.cards}
						containerRef={cardRef}
						declinable={request.declinable}
						draftKey={request.id}
						footer={<TimeoutFooter remaining={remaining} />}
						isModal={false}
						key={request.id}
						onCancel={() => answerExtensionRequest(request.id, { cancelled: true })}
						onDecline={
							request.declinable ? () => answerExtensionRequest(request.id, { declined: true }) : undefined
						}
						onSubmit={formData => answerExtensionRequest(request.id, { formData })}
						sections={request.sections}
					/>
				) : (
					<AskQuestionsBody
						key={request.id}
						onCancel={() => answerExtensionRequest(request.id, { cancelled: true })}
						onSubmit={result => answerAskQuestionsRequest(request, result)}
						remaining={remaining}
						request={request}
					/>
				)}
			</div>
		</section>
	);
}
