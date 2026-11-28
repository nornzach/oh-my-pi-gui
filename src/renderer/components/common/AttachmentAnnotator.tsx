import { type PointerEvent, useEffect, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import type { ComposerImage } from "../../stores/composer";
import { Button } from "./Button";
import { Modal } from "./Modal";

export function AttachmentAnnotator({
	image,
	onSave,
	onClose,
}: {
	image: ComposerImage;
	onSave: (image: ComposerImage) => void;
	onClose: () => void;
}) {
	const t = useT();
	const canvas = useRef<HTMLCanvasElement>(null);
	const pointer = useRef<number | null>(null);
	const [dirty, setDirty] = useState(false);
	const [failed, setFailed] = useState(false);
	const [ready, setReady] = useState(false);
	useEffect(() => {
		const source = new Image();
		source.onload = () => {
			const surface = canvas.current;
			const context = surface?.getContext("2d");
			if (!surface || !context || source.naturalWidth * source.naturalHeight > 32_000_000) {
				setFailed(true);
				return;
			}
			surface.width = source.naturalWidth;
			surface.height = source.naturalHeight;
			context.drawImage(source, 0, 0);
			setReady(true);
		};
		source.onerror = () => setFailed(true);
		source.src = image.preview;
		return () => {
			source.onload = null;
			source.onerror = null;
		};
	}, [image]);
	const draw = (event: PointerEvent<HTMLCanvasElement>, start: boolean) => {
		if (!ready || (start ? pointer.current !== null || event.button !== 0 : pointer.current !== event.pointerId))
			return;
		const surface = event.currentTarget;
		const context = surface.getContext("2d");
		if (!context) return;
		const rect = surface.getBoundingClientRect();
		const x = ((event.clientX - rect.left) * surface.width) / rect.width;
		const y = ((event.clientY - rect.top) * surface.height) / rect.height;
		context.lineWidth = Math.max(1, (3 * surface.width) / rect.width);
		context.lineCap = "round";
		context.strokeStyle = "#ef4444";
		if (start) {
			surface.setPointerCapture(event.pointerId);
			pointer.current = event.pointerId;
			context.beginPath();
			context.moveTo(x, y);
		}
		context.lineTo(x + (start ? 0.01 : 0), y);
		context.stroke();
		context.beginPath();
		context.moveTo(x, y);
		setDirty(true);
	};
	return (
		<Modal open title={t("parity.annotate")} size="lg" onClose={onClose}>
			<canvas
				ref={canvas}
				className="mx-auto block max-h-[65vh] max-w-full touch-none cursor-crosshair"
				onPointerDown={event => draw(event, true)}
				onPointerMove={event => draw(event, false)}
				onLostPointerCapture={() => {
					pointer.current = null;
				}}
			/>
			{failed && <p role="alert">{t("parity.annotationFailed")}</p>}
			<div className="mt-2 flex justify-end gap-2">
				<Button variant="ghost" onClick={onClose}>
					{t("common.cancel")}
				</Button>
				<Button
					disabled={!dirty || failed}
					onClick={() => {
						try {
							const preview = canvas.current?.toDataURL("image/png");
							if (!preview?.startsWith("data:image/png;base64,")) {
								setFailed(true);
								return;
							}
							onSave({
								preview,
								content: {
									type: "image",
									mimeType: "image/png",
									data: preview.slice(preview.indexOf(",") + 1),
								},
							});
						} catch {
							setFailed(true);
						}
					}}
				>
					{t("common.save")}
				</Button>
			</div>
		</Modal>
	);
}
