import { CornerDownRight, GitBranch, ImagePlus, X } from "lucide-react";
import { type ClipboardEvent, useEffect, useRef, useState } from "react";
import { getBtwCopyText, getBtwLatestTurn, getBtwTurns, type ImageContent } from "../../../shared/rpc-types";
import { hydrateSession, hydrateTabSession } from "../../hooks/use-rpc-events";
import { describeError } from "../../lib/errors";
import { copyText, formatClock } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBtwStore } from "../../stores/btw";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, Modal, Spinner, TextArea } from "../common";
import { ZoomableImage } from "../common/ImageViewer";
import { isInlineImage } from "../layout/input-area-utils";
import { BtwAnswer } from "../panels/BtwAnswer";

const MAX_BTW_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_BTW_IMAGES = 8;

export function BtwDialog() {
	const t = useT();
	const tabId = useRuntimeTabId();
	const generation = useRef(0);
	const [draft, setDraft] = useState("");
	const [images, setImages] = useState<ImageContent[]>([]);
	const imagesRef = useRef<ImageContent[]>([]);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const question = useUiStore(state => state.btwRequest);
	const close = useUiStore(state => state.closeBtw);
	const shiftEnterToSend = useUiStore(state => state.shiftEnterToSend);
	const records = useBtwStore(state => state.records);
	const branchableId = useBtwStore(state => state.branchableId);
	const pending = useBtwStore(state => state.pending);
	const ask = useBtwStore(state => state.ask);
	const cancel = useBtwStore(state => state.cancel);
	const branch = useBtwStore(state => state.branch);
	const steer = useBtwStore(state => state.steer);
	const steeredKeys = useBtwStore(state => state.steeredKeys);
	const [recordId, setRecordId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [branching, setBranching] = useState(false);
	const [steering, setSteering] = useState(false);

	const record = recordId ? (records.find(candidate => candidate.id === recordId) ?? null) : null;
	const latest = record ? getBtwLatestTurn(record) : null;
	const running = latest?.status === "running";
	const runningRecord = records.find(candidate => getBtwLatestTurn(candidate).status === "running");
	const busy = pending || runningRecord !== undefined;

	// biome-ignore lint/correctness/useExhaustiveDependencies: a tab switch invalidates the local topic id even when the question string is unchanged.
	useEffect(() => {
		generation.current++;
		setRecordId(null);
		setError(null);
		setBranching(false);
		setSteering(false);
		setDraft(question ?? "");
		imagesRef.current = [];
		setImages([]);
	}, [question, tabId]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh the newly focused tab's store; the tab id is the trigger.
	useEffect(() => {
		void useBtwStore.getState().refresh();
	}, [tabId]);

	const closeDialog = (): void => {
		// Closing is not a cancel: the answer keeps streaming into the sidebar's
		// topic list, so put that list in view instead of discarding the turn.
		const active = busy;
		close();
		if (active) useUiStore.getState().setPanelTab("btw");
	};

	const readImageFile = (file: File): Promise<ImageContent | null> => {
		const { promise, resolve } = Promise.withResolvers<ImageContent | null>();
		if (!file.type.startsWith("image/")) {
			resolve(null);
			return promise;
		}
		const reader = new FileReader();
		reader.onload = () => {
			const dataUrl = typeof reader.result === "string" ? reader.result : "";
			const comma = dataUrl.indexOf(",");
			if (comma === -1) {
				resolve(null);
				return;
			}
			resolve({ type: "image", mimeType: file.type || "image/png", data: dataUrl.slice(comma + 1) });
		};
		reader.onerror = () => resolve(null);
		reader.readAsDataURL(file);
		return promise;
	};

	const appendImageFiles = async (files: Iterable<File>): Promise<void> => {
		const version = generation.current;
		const loaded: ImageContent[] = [];
		let remaining = Math.max(0, MAX_BTW_IMAGES - imagesRef.current.length);
		let rejected = false;
		for (const file of files) {
			if (remaining <= 0) {
				rejected = true;
				break;
			}
			if (!isInlineImage(file) || file.size > MAX_BTW_IMAGE_BYTES) {
				rejected = true;
				continue;
			}
			const img = await readImageFile(file);
			if (generation.current !== version) return;
			if (img) {
				loaded.push(img);
				remaining--;
			} else {
				rejected = true;
			}
		}
		if (generation.current !== version) return;
		if (loaded.length > 0) {
			const space = Math.max(0, MAX_BTW_IMAGES - imagesRef.current.length);
			const accepted = loaded.slice(0, space);
			if (loaded.length > space) rejected = true;
			if (accepted.length > 0) {
				const next = [...imagesRef.current, ...accepted];
				imagesRef.current = next;
				setImages(next);
			}
		}
		if (rejected) {
			toast({ variant: "warning", message: t("btw.imageRejected") });
		}
	};

	const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
		const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
		if (files.length === 0) return;
		event.preventDefault();
		void appendImageFiles(files);
	};

	const askNow = async (): Promise<void> => {
		if (!draft.trim() || busy || branching) return;
		const version = generation.current;
		setError(null);
		try {
			const started = await ask(draft.trim(), recordId ?? undefined, images.length > 0 ? images : undefined);
			if (generation.current !== version) return;
			setRecordId(started.id);
			setDraft("");
			imagesRef.current = [];
			setImages([]);
		} catch (cause) {
			if (generation.current === version) setError(describeError(cause));
		}
	};

	const answerText = latest?.answer ?? "";
	const copyTextValue = record ? (getBtwCopyText(record) ?? "") : "";
	const turns = record ? getBtwTurns(record) : [];
	const conversationText = turns
		.filter(turn => turn.answer.trim().length > 0)
		.map(turn => `Q: ${turn.question.trim()}\n\nA: ${turn.answer.trim()}`)
		.join("\n\n---\n\n");
	const steerKey = record && latest ? `${record.id}:${latest.createdAt}` : null;
	const alreadySteered = steerKey !== null && steeredKeys.has(steerKey);
	const canSteer = record !== null && latest?.status !== "running" && conversationText.length > 0 && !alreadySteered;
	const canBranch = recordId !== null && branchableId === recordId && latest?.status === "complete";

	const stop = (): void => {
		if (!recordId) return;
		void cancel(recordId).catch(() => {});
	};

	const copyAnswer = async (): Promise<void> => {
		if (!copyTextValue.trim()) return;
		if (!(await copyText(copyTextValue))) {
			toast({ variant: "error", message: t("btw.copyFailed") });
			return;
		}
		toast({ variant: "success", message: t("btw.copied") });
	};

	const copyConversation = async (): Promise<void> => {
		if (!conversationText) return;
		if (!(await copyText(conversationText))) {
			toast({ variant: "error", message: t("btw.copyFailed") });
			return;
		}
		toast({ variant: "success", message: t("btw.copiedConversation") });
	};

	const steerNow = async (): Promise<void> => {
		if (!record || !steerKey || !canSteer || steering) return;
		const version = generation.current;
		setSteering(true);
		try {
			const res = await steer(record.id);
			if (version !== generation.current) return;
			if (res.sent) {
				toast({ variant: "success", message: t("btw.steered") });
			} else {
				toast({ variant: "info", message: res.reason || t("btw.steerFailed") });
			}
		} catch (cause) {
			if (version === generation.current) {
				toast({ variant: "error", title: t("btw.steerFailed"), message: describeError(cause) });
			}
		} finally {
			if (version === generation.current) setSteering(false);
		}
	};

	const branchNow = async (): Promise<void> => {
		if (!canBranch || branching) return;
		const version = generation.current;
		setBranching(true);
		try {
			const data = await branch();
			if (data.cancelled) {
				toast({ variant: "info", message: t("btw.branchCancelled") });
				return;
			}
			if (tabId) await hydrateTabSession(tabId);
			else await hydrateSession();
			if (version !== generation.current) return;
			close();
			toast({ variant: "success", message: t("btw.branched") });
		} catch (cause) {
			if (version === generation.current) {
				toast({ variant: "error", title: t("btw.branchFailed"), message: describeError(cause) });
			}
		} finally {
			if (version === generation.current) setBranching(false);
		}
	};

	const statusNote = latest
		? latest.status === "cancelled" || latest.status === "interrupted"
			? t("btw.statusCancelled")
			: latest.status === "error"
				? latest.error || t("btw.statusError")
				: null
		: null;

	return (
		<Modal onClose={closeDialog} open={question !== null} size="lg" title={t("btw.title")}>
			<div className="flex max-h-[70vh] flex-col">
				<div className="min-h-0 flex-1 overflow-y-auto pr-1">
					{pending && !record ? (
						<div className="flex items-center justify-center gap-2 py-16 text-omp-md text-(--omp-dim)">
							<Spinner size="sm" /> {t("btw.thinking")}
						</div>
					) : error ? (
						<div className="rounded-lg border border-[color-mix(in_srgb,var(--omp-error)_35%,transparent)] bg-transparent p-3 text-omp-md text-[var(--omp-error)]">
							{error}
						</div>
					) : record && latest ? (
						<div className="space-y-4">
							<div className="flex flex-col items-end gap-1">
								<div className="max-w-[85%] rounded-xl border border-[var(--omp-user-msg-border)] bg-[var(--omp-user-msg-bg)] px-3.5 py-3 text-omp-md leading-[1.6] text-[var(--omp-text)]">
									{latest.images && latest.images.length > 0 ? (
										<div className="mb-2 flex flex-wrap gap-1.5">
											{latest.images.map((image, imgIdx) => (
												<ZoomableImage
													alt={t("chat.attachedImage")}
													className="max-h-24 max-w-36 rounded-md border border-(--omp-border-muted) object-contain"
													key={`latest-img-${imgIdx}`}
													src={`data:${image.mimeType};base64,${image.data}`}
												/>
											))}
										</div>
									) : null}
									<MarkdownRenderer content={latest.question} />
								</div>
								<div className="text-omp-xs tabular-nums text-(--omp-dim)">{formatClock(latest.createdAt)}</div>
							</div>
							<div className="flex flex-col items-start gap-1.5">
								{answerText ? (
									<BtwAnswer
										answer={answerText}
										inject={record.inject}
										question={latest.question}
										recordId={record.id}
									/>
								) : running ? (
									<div className="flex items-center gap-2 py-3 text-omp-md text-(--omp-dim)">
										<Spinner size="sm" /> {t("btw.thinking")}
									</div>
								) : null}
								{statusNote ? <div className="text-omp-xs text-(--omp-dim)">{statusNote}</div> : null}
							</div>
						</div>
					) : null}
				</div>
				<div className="mt-4 shrink-0 border-t border-(--omp-border-muted) pt-3">
					{busy && !running ? (
						<div className="mb-1.5 flex items-center gap-2 text-omp-xs text-(--omp-dim)">
							<span className="min-w-0 flex-1">{t("btw.busyHint")}</span>
							<Button
								onClick={() => {
									if (runningRecord) void cancel(runningRecord.id).catch(() => {});
								}}
								size="sm"
								variant="secondary"
							>
								{t("btw.cancel")}
							</Button>
						</div>
					) : null}
					{images.length > 0 ? (
						<div className="mb-2 flex flex-wrap gap-2">
							{images.map((img, idx) => (
								<div
									key={`${img.mimeType}-${idx}`}
									className="relative overflow-hidden rounded-md border border-(--omp-border-muted)"
								>
									<img
										alt=""
										className="h-14 w-14 object-cover"
										src={`data:${img.mimeType};base64,${img.data}`}
									/>
									<button
										aria-label={t("common.remove")}
										className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/70 text-white"
										onClick={() => {
											const next = imagesRef.current.filter(item => item !== img);
											imagesRef.current = next;
											setImages(next);
										}}
										type="button"
									>
										<X size={10} />
									</button>
								</div>
							))}
						</div>
					) : null}
					<input
						accept="image/png,image/jpeg,image/webp,image/gif"
						className="hidden"
						multiple
						onChange={event => {
							const list = event.target.files ? Array.from(event.target.files) : [];
							event.target.value = "";
							if (list.length > 0) void appendImageFiles(list);
						}}
						ref={fileInputRef}
						type="file"
					/>
					<TextArea
						aria-label={t("btw.title")}
						autoGrow
						className="max-h-40 w-full"
						disabled={pending || branching}
						onChange={event => {
							setDraft(event.target.value);
						}}
						onPaste={handlePaste}
						onKeyDown={event => {
							if (isImeKeyEvent(event)) return;
							if (event.key !== "Enter" || event.altKey) return;
							const modEnter = (event.metaKey || event.ctrlKey) && !event.shiftKey;
							const primarySend = !event.metaKey && !event.ctrlKey && event.shiftKey === shiftEnterToSend;
							if (modEnter || primarySend) {
								event.preventDefault();
								void askNow();
							}
						}}
						placeholder={recordId ? t("btw.followUpPlaceholder") : t("btw.questionPlaceholder")}
						rows={2}
						value={draft}
					/>
					<div className="mt-2 flex flex-wrap items-center gap-1.5">
						<Button
							aria-label={t("input.attachImage")}
							disabled={pending || branching || busy}
							onClick={() => fileInputRef.current?.click()}
							size="sm"
							variant="ghost"
						>
							<ImagePlus size={13} />
						</Button>
						<Button disabled={!copyTextValue.trim()} onClick={() => void copyAnswer()} size="sm" variant="ghost">
							{t("btw.copy")}
						</Button>
						{turns.length > 1 && (
							<Button
								disabled={!conversationText}
								onClick={() => void copyConversation()}
								size="sm"
								variant="ghost"
							>
								{t("btw.copyConversation")}
							</Button>
						)}
						<div className="ml-auto flex flex-wrap items-center gap-1.5">
							<Button
								disabled={!canSteer || steering}
								onClick={() => void steerNow()}
								size="sm"
								variant="secondary"
							>
								{steering ? <Spinner size="sm" /> : <CornerDownRight size={13} />}
								{alreadySteered ? t("btw.steeredShort") : t("btw.steer")}
							</Button>
							<Button
								disabled={!canBranch || branching}
								onClick={() => void branchNow()}
								size="sm"
								variant="secondary"
							>
								{branching ? <Spinner size="sm" /> : <GitBranch size={13} />}
								{t("btw.branch")}
							</Button>
							{running ? (
								<Button onClick={stop} size="sm" variant="secondary">
									{t("btw.cancel")}
								</Button>
							) : (
								<Button
									disabled={!draft.trim() || pending || branching || busy}
									loading={pending}
									onClick={() => void askNow()}
									size="sm"
									variant="primary"
								>
									{recordId ? t("btw.followUp") : t("btw.ask")}
								</Button>
							)}
						</div>
					</div>
				</div>
			</div>
		</Modal>
	);
}
