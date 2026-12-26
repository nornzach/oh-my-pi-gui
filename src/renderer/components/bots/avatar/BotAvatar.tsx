import { type CSSProperties, memo, useEffect, useMemo, useRef, useState } from "react";
import type { BotProfile } from "../../../../shared/bot-protocol";
import { type MountedAvatar, mountAvatar } from "./engine/dom";
import { canvasSupported } from "./engine/dom/paint";
import { renderAvatarSvg } from "./engine/render";
import type { AvatarDefinition, AvatarMood, AvatarState } from "./engine/types";
import { defaultAvatarForId, resolveAvatarDefinition } from "./presets";

export type BotAvatarState = "idle" | "thinking" | "working" | "waiting" | "blocked" | "done" | "error";

export interface BotAvatarSemanticInput {
	isWorking: boolean;
	activeToolName?: string | null;
	hasPendingApproval?: boolean;
	hasError?: boolean;
	justFinished?: boolean;
}

const SEARCH_TOOL_PATTERN = /grep|find|search|recall|read|list|status|inspect/i;
const ACTION_TOOL_PATTERN = /computer_|bash|exec|write|edit|delegate|dispatch|browser|open_url|terminal/i;

export function inferBotAvatarState(input: BotAvatarSemanticInput): BotAvatarState {
	if (input.hasPendingApproval) return "waiting";
	if (input.hasError && !input.isWorking) return "error";
	if (input.justFinished && !input.isWorking) return "done";
	if (input.isWorking) {
		const tool = input.activeToolName ?? "";
		if (ACTION_TOOL_PATTERN.test(tool)) return "working";
		if (SEARCH_TOOL_PATTERN.test(tool)) return "thinking";
		return tool ? "working" : "thinking";
	}
	return "idle";
}

function mapAvatarState(state: BotAvatarState): { state: AvatarState; mood: AvatarMood } {
	switch (state) {
		case "thinking":
			return { state: "thinking", mood: "neutral" };
		case "working":
			return { state: "working", mood: "neutral" };
		case "waiting":
			return { state: "waiting", mood: "neutral" };
		case "blocked":
		case "error":
			return { state: "blocked", mood: "neutral" };
		case "done":
			return { state: "done", mood: "happy" };
		default:
			return { state: "idle", mood: "neutral" };
	}
}

function canUseCanvasMount(): boolean {
	if (typeof window === "undefined" || typeof document === "undefined") return false;
	return canvasSupported();
}

export interface BotAvatarProps {
	botId: string;
	shape?: string | null;
	color?: string | null;
	state?: BotAvatarState;
	size?: number;
	interactive?: boolean;
	followPointer?: boolean;
	still?: boolean;
	className?: string;
	style?: CSSProperties;
	label?: string;
}

function isActiveAvatarState(state: BotAvatarState): boolean {
	return state === "working" || state === "thinking" || state === "waiting" || state === "done";
}

const MAX_STILL_SVG_CACHE = 256;
const stillSvgCache = new Map<string, string>();

function stillSizeBucket(size: number): string {
	if (size <= 24) return "sm";
	if (size <= 48) return "md";
	return "lg";
}

function getCachedStillAvatarSvg(
	definition: AvatarDefinition,
	color: string,
	state: AvatarState,
	mood: AvatarMood,
	size: number,
	aspect: string,
): string {
	const key = `${definition.id}|${color}|${state}|${mood}|${stillSizeBucket(size)}|${aspect}`;
	const hit = stillSvgCache.get(key);
	if (hit !== undefined) {
		stillSvgCache.delete(key);
		stillSvgCache.set(key, hit);
		return hit;
	}
	const svg = renderAvatarSvg(definition, {
		color,
		eyeColor: "#1e2430",
		depth: 4,
		state,
		mood,
		reducedMotion: true,
	});
	if (stillSvgCache.size >= MAX_STILL_SVG_CACHE) {
		const oldest = stillSvgCache.keys().next().value;
		if (oldest !== undefined) stillSvgCache.delete(oldest);
	}
	stillSvgCache.set(key, svg);
	return svg;
}

const StillBotAvatar = memo(function StillBotAvatar({
	definition,
	resolvedShape,
	resolvedColor,
	state,
	mappedState,
	mappedMood,
	size,
	interactive,
	bounced,
	className,
	style,
	label,
	onMouseDown,
	onMouseEnter,
	onMouseLeave,
}: {
	definition: AvatarDefinition;
	resolvedShape: string;
	resolvedColor: string;
	state: BotAvatarState;
	mappedState: AvatarState;
	mappedMood: AvatarMood;
	size: number;
	interactive: boolean;
	bounced: boolean;
	className: string;
	style?: CSSProperties;
	label?: string;
	onMouseDown: () => void;
	onMouseEnter: () => void;
	onMouseLeave: () => void;
}) {
	const aspect = style?.aspectRatio !== undefined ? String(style.aspectRatio) : "1 / 1";
	const svgMarkup = useMemo(
		() => getCachedStillAvatarSvg(definition, resolvedColor, mappedState, mappedMood, size, aspect),
		[definition, resolvedColor, mappedState, mappedMood, size, aspect],
	);
	const decorative = label === "";
	return (
		<div
			aria-hidden={decorative ? true : undefined}
			aria-label={decorative ? undefined : (label ?? definition.name ?? "Avatar")}
			className={`inline-block shrink-0 transition-transform duration-150 ease-out [&>svg]:block [&>svg]:h-full [&>svg]:w-full ${
				bounced ? "scale-90" : interactive ? "hover:scale-105" : ""
			} ${className}`}
			data-bot-avatar={resolvedShape}
			data-bot-avatar-state={state}
			// biome-ignore lint/security/noDangerouslySetInnerHtml: deterministic pure numeric SVG from renderAvatarSvg
			dangerouslySetInnerHTML={{ __html: svgMarkup }}
			onMouseDown={onMouseDown}
			onMouseEnter={onMouseEnter}
			onMouseLeave={onMouseLeave}
			role={decorative ? undefined : "img"}
			style={{ width: size, height: size, aspectRatio: "1 / 1", ...style }}
		/>
	);
});

const LiveBotAvatar = memo(function LiveBotAvatar({
	definition,
	resolvedShape,
	resolvedColor,
	state,
	mappedState,
	mappedMood,
	size,
	interactive,
	followPointer,
	bounced,
	className,
	style,
	label,
	onMouseDown,
	onMouseEnter,
	onMouseLeave,
}: {
	definition: AvatarDefinition;
	resolvedShape: string;
	resolvedColor: string;
	state: BotAvatarState;
	mappedState: AvatarState;
	mappedMood: AvatarMood;
	size: number;
	interactive: boolean;
	followPointer: boolean;
	bounced: boolean;
	className: string;
	style?: CSSProperties;
	label?: string;
	onMouseDown: () => void;
	onMouseEnter: () => void;
	onMouseLeave: () => void;
}) {
	const hostRef = useRef<HTMLDivElement>(null);
	const mountedRef = useRef<MountedAvatar | null>(null);
	const mountOptionsRef = useRef({
		definition,
		color: resolvedColor,
		eyeColor: "#1e2430",
		depth: 4,
		state: mappedState,
		mood: mappedMood,
		followPointer,
		still: false,
		label,
	});
	mountOptionsRef.current = {
		definition,
		color: resolvedColor,
		eyeColor: "#1e2430",
		depth: 4,
		state: mappedState,
		mood: mappedMood,
		followPointer,
		still: false,
		label,
	};

	useEffect(() => {
		if (!hostRef.current) return;
		const mounted = mountAvatar(hostRef.current, mountOptionsRef.current);
		mountedRef.current = mounted;
		return () => {
			mounted.destroy();
			mountedRef.current = null;
		};
	}, []);

	useEffect(() => {
		mountedRef.current?.update({
			definition,
			color: resolvedColor,
			eyeColor: "#1e2430",
			depth: 4,
			state: mappedState,
			mood: mappedMood,
			followPointer,
			still: false,
			label,
		});
	}, [definition, resolvedColor, mappedState, mappedMood, followPointer, label]);

	return (
		<div
			className={`inline-block shrink-0 transition-transform duration-150 ease-out ${
				bounced ? "scale-90" : interactive ? "hover:scale-105" : ""
			} ${className}`}
			data-bot-avatar={resolvedShape}
			data-bot-avatar-state={state}
			onMouseDown={onMouseDown}
			onMouseEnter={onMouseEnter}
			onMouseLeave={onMouseLeave}
			ref={hostRef}
			style={{ width: size, height: size, aspectRatio: "1 / 1", ...style }}
		/>
	);
});

export const BotAvatar = memo(function BotAvatar({
	botId,
	shape,
	color,
	state = "idle",
	size = 36,
	interactive = true,
	followPointer = false,
	still,
	className = "",
	style,
	label,
}: BotAvatarProps) {
	const [bounced, setBounced] = useState(false);
	const [hovered, setHovered] = useState(false);
	const defaults = useMemo(() => defaultAvatarForId(botId), [botId]);
	const resolvedShape = shape || defaults.shape;
	const resolvedColor = color || defaults.color;
	const definition = useMemo(() => resolveAvatarDefinition(resolvedShape), [resolvedShape]);
	const mapped = mapAvatarState(state);
	const effectiveFollowPointer = followPointer || (interactive && hovered && size >= 32);
	const effectiveStill = still ?? (!effectiveFollowPointer && !isActiveAvatarState(state));
	const canvasReady = useMemo(() => canUseCanvasMount(), []);

	const triggerBounce = () => {
		if (!interactive) return;
		setBounced(true);
		setTimeout(() => setBounced(false), 220);
	};

	const handleMouseEnter = () => {
		if (interactive) setHovered(true);
	};

	const handleMouseLeave = () => {
		setHovered(false);
	};

	if (effectiveStill) {
		return (
			<StillBotAvatar
				bounced={bounced}
				className={className}
				definition={definition}
				interactive={interactive}
				label={label}
				mappedMood={mapped.mood}
				mappedState={mapped.state}
				onMouseDown={triggerBounce}
				onMouseEnter={handleMouseEnter}
				onMouseLeave={handleMouseLeave}
				resolvedColor={resolvedColor}
				resolvedShape={resolvedShape}
				size={size}
				state={state}
				style={style}
			/>
		);
	}

	if (!canvasReady) {
		const eyeOffset = definition.eyes.spacing / 2;
		return (
			<span
				aria-label={label}
				className={`inline-flex shrink-0 items-center justify-center ${className}`}
				data-bot-avatar={resolvedShape}
				data-bot-avatar-state={state}
				style={{ width: size, height: size, ...style }}
			>
				<svg aria-hidden="true" className="h-full w-full" viewBox="0 0 100 100">
					<path d={definition.body.path} fill={resolvedColor} fillRule="nonzero" />
					<rect
						fill="#14161a"
						height={10 * definition.eyes.scale}
						rx={2 * definition.eyes.scale}
						width={4 * definition.eyes.scale}
						x={definition.eyes.x - eyeOffset - 2 * definition.eyes.scale}
						y={definition.eyes.y - 5 * definition.eyes.scale}
					/>
					<rect
						fill="#14161a"
						height={10 * definition.eyes.scale}
						rx={2 * definition.eyes.scale}
						width={4 * definition.eyes.scale}
						x={definition.eyes.x + eyeOffset - 2 * definition.eyes.scale}
						y={definition.eyes.y - 5 * definition.eyes.scale}
					/>
				</svg>
			</span>
		);
	}

	return (
		<LiveBotAvatar
			bounced={bounced}
			className={className}
			definition={definition}
			followPointer={effectiveFollowPointer}
			interactive={interactive}
			label={label}
			mappedMood={mapped.mood}
			mappedState={mapped.state}
			onMouseDown={triggerBounce}
			onMouseEnter={handleMouseEnter}
			onMouseLeave={handleMouseLeave}
			resolvedColor={resolvedColor}
			resolvedShape={resolvedShape}
			size={size}
			state={state}
			style={style}
		/>
	);
});

export const RoomAvatar = memo(function RoomAvatar({
	members,
	size = 36,
	className = "",
}: {
	members: BotProfile[];
	size?: number;
	className?: string;
}) {
	const visible = members.slice(0, 4);
	const cellSize = Math.round(size * 0.48);
	if (visible.length <= 1) {
		const single = visible[0];
		return (
			<BotAvatar
				botId={single?.id ?? "group"}
				className={className}
				color={single?.avatarColor}
				followPointer={false}
				interactive={false}
				shape={single?.avatarShape}
				size={size}
			/>
		);
	}
	return (
		<div
			className={`relative grid shrink-0 grid-cols-2 place-items-center gap-0.5 rounded-xl bg-(--omp-accent-dim) p-0.5 ${className}`}
			style={{ width: size, height: size }}
		>
			{visible.map(member => (
				<BotAvatar
					botId={member.id}
					color={member.avatarColor}
					followPointer={false}
					interactive={false}
					key={member.id}
					shape={member.avatarShape}
					size={cellSize}
				/>
			))}
		</div>
	);
});
