import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import type { BotProfile } from "../../../../shared/bot-protocol";
import { type MountedAvatar, mountAvatar } from "./engine/dom";
import type { AvatarMood, AvatarState } from "./engine/types";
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
	try {
		const canvas = document.createElement("canvas");
		return typeof canvas.getContext === "function" && canvas.getContext("2d") !== null;
	} catch {
		return false;
	}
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

export function BotAvatar({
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
	const hostRef = useRef<HTMLDivElement>(null);
	const mountedRef = useRef<MountedAvatar | null>(null);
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
	const mountOptionsRef = useRef({
		definition,
		color: resolvedColor,
		eyeColor: "#1e2430",
		depth: 4,
		state: mapped.state,
		mood: mapped.mood,
		followPointer: effectiveFollowPointer,
		still: effectiveStill,
		label,
	});
	mountOptionsRef.current = {
		definition,
		color: resolvedColor,
		eyeColor: "#1e2430",
		depth: 4,
		state: mapped.state,
		mood: mapped.mood,
		followPointer: effectiveFollowPointer,
		still: effectiveStill,
		label,
	};

	useEffect(() => {
		if (!canvasReady || !hostRef.current) return;
		const mounted = mountAvatar(hostRef.current, mountOptionsRef.current);
		mountedRef.current = mounted;
		return () => {
			mounted.destroy();
			mountedRef.current = null;
		};
	}, [canvasReady]);

	useEffect(() => {
		mountedRef.current?.update({
			definition,
			color: resolvedColor,
			eyeColor: "#1e2430",
			depth: 4,
			state: mapped.state,
			mood: mapped.mood,
			followPointer: effectiveFollowPointer,
			still: effectiveStill,
			label,
		});
	}, [definition, resolvedColor, mapped.state, mapped.mood, effectiveFollowPointer, effectiveStill, label]);

	const triggerBounce = () => {
		if (!interactive) return;
		setBounced(true);
		setTimeout(() => setBounced(false), 220);
	};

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
		<div
			className={`inline-block shrink-0 transition-transform duration-150 ease-out ${
				bounced ? "scale-90" : interactive ? "hover:scale-105" : ""
			} ${className}`}
			data-bot-avatar={resolvedShape}
			data-bot-avatar-state={state}
			onMouseDown={triggerBounce}
			onMouseEnter={() => {
				if (interactive) setHovered(true);
			}}
			onMouseLeave={() => setHovered(false)}
			ref={hostRef}
			style={{ width: size, height: size, aspectRatio: "1 / 1", ...style }}
		/>
	);
}

export function RoomAvatar({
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
}
