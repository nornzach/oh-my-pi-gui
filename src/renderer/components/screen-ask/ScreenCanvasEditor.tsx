import { ArrowUpRight, Crop, EyeOff, Maximize2, Redo2, Square, Trash2, Undo2 } from "lucide-react";
import { type PointerEvent as ReactPointerEvent, useCallback, useRef, useState } from "react";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import {
	clampSelectionRect,
	MIN_SELECTION_PX,
	normalizeSelectionRect,
	type ScreenAnnotation,
	type ScreenAnnotationKind,
	type ScreenSelectionRect,
} from "./screen-ask-canvas";

export type ScreenAskTool = "select" | ScreenAnnotationKind;

export interface ScreenCanvasEditorProps {
	imageDataUrl: string;
	displayWidth: number;
	displayHeight: number;
	selection: ScreenSelectionRect | null;
	annotations: ScreenAnnotation[];
	canUndo: boolean;
	canRedo: boolean;
	tool: ScreenAskTool;
	onToolChange: (tool: ScreenAskTool) => void;
	onSelectionChange: (rect: ScreenSelectionRect | null) => void;
	onCommitAnnotation: (annotation: ScreenAnnotation) => void;
	onUndo: () => void;
	onRedo: () => void;
	onClearAnnotations: () => void;
	onSelectFullScreen: () => void;
}

type HandleDir = "nw" | "ne" | "sw" | "se";

export function ScreenCanvasEditor({
	imageDataUrl,
	displayWidth,
	displayHeight,
	selection,
	annotations,
	canUndo,
	canRedo,
	tool,
	onToolChange,
	onSelectionChange,
	onCommitAnnotation,
	onUndo,
	onRedo,
	onClearAnnotations,
	onSelectFullScreen,
}: ScreenCanvasEditorProps) {
	const t = useT();
	const stageRef = useRef<HTMLDivElement>(null);
	const [draftSelect, setDraftSelect] = useState<ScreenSelectionRect | null>(null);
	const [draftAnnotation, setDraftAnnotation] = useState<ScreenAnnotation | null>(null);
	const dragRef = useRef<
		| { mode: "select"; startX: number; startY: number }
		| { mode: "annotate"; kind: ScreenAnnotationKind; startX: number; startY: number }
		| { mode: "resize"; dir: HandleDir; orig: ScreenSelectionRect; startX: number; startY: number }
		| null
	>(null);

	const getLocalCoords = useCallback(
		(event: ReactPointerEvent) => {
			const rect = stageRef.current?.getBoundingClientRect();
			if (!rect) return { x: event.clientX, y: event.clientY };
			const scaleX = rect.width > 0 ? displayWidth / rect.width : 1;
			const scaleY = rect.height > 0 ? displayHeight / rect.height : 1;
			return {
				x: Math.max(0, Math.min(displayWidth, (event.clientX - rect.left) * scaleX)),
				y: Math.max(0, Math.min(displayHeight, (event.clientY - rect.top) * scaleY)),
			};
		},
		[displayWidth, displayHeight],
	);

	const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		const target = event.target as HTMLElement | null;
		if (target?.closest("[data-screen-ask-ui]")) return;
		const { x, y } = getLocalCoords(event);
		event.currentTarget.setPointerCapture?.(event.pointerId);

		if (tool === "select" || !selection) {
			dragRef.current = { mode: "select", startX: x, startY: y };
			setDraftSelect({ x, y, width: 0, height: 0 });
			return;
		}
		dragRef.current = { mode: "annotate", kind: tool, startX: x, startY: y };
		setDraftAnnotation({
			id: `draft-${Date.now()}`,
			kind: tool,
			x1: x,
			y1: y,
			x2: x,
			y2: y,
			color: tool === "redact" ? "#000000" : "#ef4444",
		});
	};

	const handleHandlePointerDown = (dir: HandleDir, event: ReactPointerEvent<HTMLButtonElement>) => {
		if (!selection) return;
		event.stopPropagation();
		const { x, y } = getLocalCoords(event);
		stageRef.current?.setPointerCapture?.(event.pointerId);
		dragRef.current = { mode: "resize", dir, orig: selection, startX: x, startY: y };
	};

	const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag) return;
		const { x, y } = getLocalCoords(event);
		if (drag.mode === "select") {
			setDraftSelect(normalizeSelectionRect(drag.startX, drag.startY, x, y, displayWidth, displayHeight));
		} else if (drag.mode === "annotate") {
			setDraftAnnotation(prev => (prev ? { ...prev, x2: x, y2: y } : null));
		} else if (drag.mode === "resize") {
			const dx = x - drag.startX;
			const dy = y - drag.startY;
			let { x: rx, y: ry, width: rw, height: rh } = drag.orig;
			if (drag.dir.includes("w")) {
				const newX = Math.min(rx + rw - MIN_SELECTION_PX, Math.max(0, rx + dx));
				rw = rx + rw - newX;
				rx = newX;
			}
			if (drag.dir.includes("e")) {
				rw = Math.max(MIN_SELECTION_PX, Math.min(displayWidth - rx, rw + dx));
			}
			if (drag.dir.includes("n")) {
				const newY = Math.min(ry + rh - MIN_SELECTION_PX, Math.max(0, ry + dy));
				rh = ry + rh - newY;
				ry = newY;
			}
			if (drag.dir.includes("s")) {
				rh = Math.max(MIN_SELECTION_PX, Math.min(displayHeight - ry, rh + dy));
			}
			onSelectionChange(clampSelectionRect({ x: rx, y: ry, width: rw, height: rh }, displayWidth, displayHeight));
		}
	};

	const handlePointerUp = () => {
		const drag = dragRef.current;
		dragRef.current = null;
		if (!drag) return;
		if (drag.mode === "select" && draftSelect) {
			if (draftSelect.width >= MIN_SELECTION_PX && draftSelect.height >= MIN_SELECTION_PX) {
				onSelectionChange(draftSelect);
			}
			setDraftSelect(null);
		} else if (drag.mode === "annotate" && draftAnnotation) {
			const dist = Math.hypot(draftAnnotation.x2 - draftAnnotation.x1, draftAnnotation.y2 - draftAnnotation.y1);
			if (dist >= 6) {
				onCommitAnnotation({
					...draftAnnotation,
					id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
				});
			}
			setDraftAnnotation(null);
		}
	};

	const activeRect = draftSelect ?? selection;
	const allAnnotations = draftAnnotation ? [...annotations, draftAnnotation] : annotations;

	const renderAnnotationSvg = (ann: ScreenAnnotation) => {
		if (ann.kind === "redact") {
			const rx = Math.min(ann.x1, ann.x2);
			const ry = Math.min(ann.y1, ann.y2);
			const rw = Math.abs(ann.x2 - ann.x1);
			const rh = Math.abs(ann.y2 - ann.y1);
			return (
				<g key={ann.id}>
					<rect
						x={rx}
						y={ry}
						width={rw}
						height={rh}
						fill="#000000"
						stroke="#ffffff"
						strokeWidth={1}
						strokeOpacity={0.35}
					/>
				</g>
			);
		}
		if (ann.kind === "rect") {
			const rx = Math.min(ann.x1, ann.x2);
			const ry = Math.min(ann.y1, ann.y2);
			const rw = Math.abs(ann.x2 - ann.x1);
			const rh = Math.abs(ann.y2 - ann.y1);
			return (
				<rect
					key={ann.id}
					x={rx}
					y={ry}
					width={rw}
					height={rh}
					fill="none"
					stroke={ann.color || "#ef4444"}
					strokeWidth={2.5}
					rx={3}
				/>
			);
		}
		const dx = ann.x2 - ann.x1;
		const dy = ann.y2 - ann.y1;
		const len = Math.hypot(dx, dy);
		if (len < 2) return null;
		const headLen = Math.max(10, Math.min(18, len * 0.28));
		const angle = Math.atan2(dy, dx);
		const p1x = ann.x2 - headLen * Math.cos(angle - Math.PI / 6);
		const p1y = ann.y2 - headLen * Math.sin(angle - Math.PI / 6);
		const p2x = ann.x2 - headLen * Math.cos(angle + Math.PI / 6);
		const p2y = ann.y2 - headLen * Math.sin(angle + Math.PI / 6);
		const color = ann.color || "#ef4444";
		return (
			<g key={ann.id}>
				<line
					x1={ann.x1}
					y1={ann.y1}
					x2={ann.x2}
					y2={ann.y2}
					stroke={color}
					strokeWidth={2.5}
					strokeLinecap="round"
				/>
				<polygon points={`${ann.x2},${ann.y2} ${p1x},${p1y} ${p2x},${p2y}`} fill={color} />
			</g>
		);
	};

	const toolbarTop = activeRect
		? activeRect.y >= 54
			? activeRect.y - 44
			: Math.min(displayHeight - 54, activeRect.y + activeRect.height + 10)
		: 20;
	const toolbarLeft = activeRect
		? Math.max(12, Math.min(displayWidth - 360, activeRect.x))
		: Math.max(12, Math.round(displayWidth / 2 - 180));

	return (
		<div
			ref={stageRef}
			data-screen-ask-stage=""
			onPointerDown={handlePointerDown}
			onPointerMove={handlePointerMove}
			onPointerUp={handlePointerUp}
			className={cx(
				"relative h-full w-full select-none overflow-hidden",
				tool === "select" ? "cursor-crosshair" : "cursor-crosshair",
			)}
		>
			<img
				src={imageDataUrl}
				alt=""
				draggable={false}
				className="pointer-events-none absolute inset-0 h-full w-full object-fill"
			/>

			{/* Dimmed backdrop outside selection + live vector/redaction overlay */}
			<svg
				className="pointer-events-none absolute inset-0 h-full w-full"
				viewBox={`0 0 ${displayWidth} ${displayHeight}`}
				preserveAspectRatio="none"
			>
				<defs>
					<mask id="omp-screen-ask-cutout">
						<rect x="0" y="0" width={displayWidth} height={displayHeight} fill="white" />
						{activeRect && (
							<rect
								x={activeRect.x}
								y={activeRect.y}
								width={activeRect.width}
								height={activeRect.height}
								fill="black"
							/>
						)}
					</mask>
				</defs>
				<rect
					x="0"
					y="0"
					width={displayWidth}
					height={displayHeight}
					fill="rgba(10, 12, 18, 0.52)"
					mask="url(#omp-screen-ask-cutout)"
				/>
				{activeRect && (
					<rect
						x={activeRect.x}
						y={activeRect.y}
						width={activeRect.width}
						height={activeRect.height}
						fill="none"
						stroke="#4f7df3"
						strokeWidth={2}
					/>
				)}
				{allAnnotations.map(renderAnnotationSvg)}
			</svg>

			{/* Corner resize handles when a selection is active */}
			{selection &&
				!draftSelect &&
				(["nw", "ne", "sw", "se"] as const).map(dir => {
					const left = dir.includes("w") ? selection.x - 5 : selection.x + selection.width - 5;
					const top = dir.includes("n") ? selection.y - 5 : selection.y + selection.height - 5;
					return (
						<button
							key={dir}
							type="button"
							data-screen-ask-ui=""
							aria-label={`Resize ${dir}`}
							onPointerDown={e => handleHandlePointerDown(dir, e)}
							style={{ left, top }}
							className={cx(
								"absolute z-20 size-2.5 rounded-full border border-white bg-(--omp-accent) shadow",
								dir === "nw" || dir === "se" ? "cursor-nwse-resize" : "cursor-nesw-resize",
							)}
						/>
					);
				})}

			{/* Minimal 4-tool floating annotation toolbar */}
			<div
				data-screen-ask-ui=""
				data-screen-ask-toolbar=""
				style={{ left: toolbarLeft, top: toolbarTop }}
				className="absolute z-30 flex items-center gap-1 rounded-xl border border-(--omp-border) bg-(--omp-bg-elevated)/95 px-2 py-1 text-omp-xs text-(--omp-text) shadow-(--omp-shadow-lg) backdrop-blur-md"
			>
				<button
					type="button"
					onClick={() => onToolChange("select")}
					aria-pressed={tool === "select"}
					title={t("screenAsk.tool.select")}
					className={cx(
						"flex size-7 items-center justify-center rounded-lg transition-colors",
						tool === "select"
							? "bg-(--omp-accent) text-white"
							: "text-(--omp-muted) hover:bg-(--omp-selected-bg)",
					)}
				>
					<Crop size={14} />
				</button>
				<button
					type="button"
					disabled={!selection}
					onClick={() => onToolChange("arrow")}
					aria-pressed={tool === "arrow"}
					title={t("screenAsk.tool.arrow")}
					className={cx(
						"flex size-7 items-center justify-center rounded-lg transition-colors disabled:opacity-35",
						tool === "arrow" ? "bg-(--omp-accent) text-white" : "text-(--omp-muted) hover:bg-(--omp-selected-bg)",
					)}
				>
					<ArrowUpRight size={14} />
				</button>
				<button
					type="button"
					disabled={!selection}
					onClick={() => onToolChange("rect")}
					aria-pressed={tool === "rect"}
					title={t("screenAsk.tool.rect")}
					className={cx(
						"flex size-7 items-center justify-center rounded-lg transition-colors disabled:opacity-35",
						tool === "rect" ? "bg-(--omp-accent) text-white" : "text-(--omp-muted) hover:bg-(--omp-selected-bg)",
					)}
				>
					<Square size={13} />
				</button>
				<button
					type="button"
					disabled={!selection}
					data-screen-ask-redact=""
					onClick={() => onToolChange("redact")}
					aria-pressed={tool === "redact"}
					title={t("screenAsk.tool.redact")}
					className={cx(
						"flex items-center gap-1 rounded-lg px-2 py-1 text-omp-xxs font-medium transition-colors disabled:opacity-35",
						tool === "redact"
							? "bg-black text-white ring-1 ring-white/30"
							: "text-(--omp-muted) hover:bg-(--omp-selected-bg)",
					)}
				>
					<EyeOff size={13} />
					<span>{t("screenAsk.tool.redactShort")}</span>
				</button>

				<div className="mx-0.5 h-4 w-px bg-(--omp-border-muted)" />

				<button
					type="button"
					disabled={!canUndo}
					onClick={onUndo}
					title={t("screenAsk.tool.undo")}
					className="flex size-7 items-center justify-center rounded-lg text-(--omp-muted) hover:bg-(--omp-selected-bg) disabled:opacity-30"
				>
					<Undo2 size={13} />
				</button>
				<button
					type="button"
					disabled={!canRedo}
					onClick={onRedo}
					title={t("screenAsk.tool.redo")}
					className="flex size-7 items-center justify-center rounded-lg text-(--omp-muted) hover:bg-(--omp-selected-bg) disabled:opacity-30"
				>
					<Redo2 size={13} />
				</button>
				<button
					type="button"
					disabled={annotations.length === 0}
					onClick={onClearAnnotations}
					title={t("screenAsk.tool.clear")}
					className="flex size-7 items-center justify-center rounded-lg text-(--omp-muted) hover:bg-(--omp-selected-bg) disabled:opacity-30"
				>
					<Trash2 size={13} />
				</button>

				<div className="mx-0.5 h-4 w-px bg-(--omp-border-muted)" />

				<button
					type="button"
					onClick={onSelectFullScreen}
					title={t("screenAsk.tool.fullScreen")}
					className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-omp-xxs font-medium text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
				>
					<Maximize2 size={12} />
					<span>{t("screenAsk.tool.fullScreen")}</span>
				</button>
			</div>

			{!activeRect && (
				<div className="pointer-events-none fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/20 bg-black/70 px-4 py-2 text-omp-sm font-medium text-white shadow-lg backdrop-blur-sm">
					{t("screenAsk.dragHint")}
				</div>
			)}
		</div>
	);
}
