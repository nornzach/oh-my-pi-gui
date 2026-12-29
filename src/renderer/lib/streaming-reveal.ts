import { useEffect, useRef, useState } from "react";

let cachedSegmenter: Intl.Segmenter | null | undefined;

function getWordSegmenter(): Intl.Segmenter | null {
	if (cachedSegmenter !== undefined) return cachedSegmenter;
	try {
		if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
			cachedSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });
		} else {
			cachedSegmenter = null;
		}
	} catch {
		cachedSegmenter = null;
	}
	return cachedSegmenter;
}

function prefersReducedMotion(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	try {
		return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	} catch {
		return false;
	}
}

function getRequestAnimationFrame(): ((callback: FrameRequestCallback) => number) | null {
	if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
		return window.requestAnimationFrame.bind(window);
	}
	if (typeof requestAnimationFrame === "function") {
		return requestAnimationFrame;
	}
	return null;
}

function getCancelAnimationFrame(): ((handle: number) => void) | null {
	if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
		return window.cancelAnimationFrame.bind(window);
	}
	if (typeof cancelAnimationFrame === "function") {
		return cancelAnimationFrame;
	}
	return null;
}

function avoidSurrogateSplit(text: string, index: number): number {
	if (index <= 0 || index >= text.length) return Math.min(text.length, Math.max(0, index));
	const code = text.charCodeAt(index - 1);
	if (code >= 0xd800 && code <= 0xdbff) {
		return Math.min(text.length, index + 1);
	}
	return index;
}

export interface StreamingRevealOptions {
	/** Max catch-up duration in ms when a large chunk arrives. Defaults to 400ms. */
	catchUpMs?: number;
	/** Minimum characters per second even for small deltas. Defaults to 140. */
	minCharsPerSec?: number;
	/** Smallest backlog size that snaps immediately without pacing. Defaults to 8. */
	immediateBurstThreshold?: number;
}

/**
 * Computes the next visible substring length given the current revealed length, target text,
 * and elapsed frame duration. Snaps cleanly to word/CJK segment boundaries via Intl.Segmenter
 * so partially-sliced words or surrogate pairs never flicker during streaming.
 */
export function advanceStreamingReveal(
	currentRevealed: string,
	target: string,
	deltaMs: number,
	options: StreamingRevealOptions = {},
): string {
	if (!target) return "";
	if (currentRevealed === target) return target;
	// If target was reset, shrunk, or replaced with non-prefix content, snap cleanly to target
	if (!target.startsWith(currentRevealed)) {
		return target;
	}
	const backlog = target.length - currentRevealed.length;
	const immediateThreshold = options.immediateBurstThreshold ?? 8;
	if (backlog <= immediateThreshold) {
		return target;
	}

	const catchUpMs = options.catchUpMs ?? 400;
	const minCharsPerSec = options.minCharsPerSec ?? 140;
	const clampedDelta = Math.max(8, Math.min(deltaMs, 64));
	const desiredRate = Math.max(minCharsPerSec, (backlog / catchUpMs) * 1000);
	const rawAdvance = Math.max(2, Math.ceil((desiredRate * clampedDelta) / 1000));
	const rawEnd = Math.min(target.length, currentRevealed.length + rawAdvance);
	if (rawEnd >= target.length) return target;

	// Snap rawEnd forward to the end of the current word/CJK segment (bounded to avoid jumping huge tokens)
	// Ensure sliceEnd never splits a UTF-16 surrogate pair before feeding Intl.Segmenter.
	const sliceEnd = avoidSurrogateSplit(target, Math.min(target.length, rawEnd + 24));
	const tailSlice = target.slice(currentRevealed.length, sliceEnd);
	const localTarget = rawEnd - currentRevealed.length;
	const segmenter = getWordSegmenter();
	if (segmenter) {
		let snappedLocal = localTarget;
		for (const seg of segmenter.segment(tailSlice)) {
			const segEnd = seg.index + seg.segment.length;
			if (segEnd >= localTarget) {
				snappedLocal = segEnd;
				break;
			}
		}
		const finalEnd = avoidSurrogateSplit(target, Math.min(target.length, currentRevealed.length + snappedLocal));
		return target.slice(0, finalEnd);
	}

	// Fallback: never split a UTF-16 surrogate pair
	return target.slice(0, avoidSurrogateSplit(target, rawEnd));
}

/**
 * React hook that smoothly paces incoming streaming text at display refresh rate,
 * keeping a persistent rAF loop across rapid chunk arrivals (zero frame starvation)
 * and synchronously resetting on non-prefix stream switches (zero 1-frame stale flash).
 */
export function useSmoothStreamReveal(text: string, active: boolean): string {
	const immediate = !active || prefersReducedMotion();
	const [revealed, setRevealed] = useState<string>(text);
	const revealedRef = useRef<string>(text);
	const textRef = useRef<string>(text);
	const immediateRef = useRef<boolean>(immediate);
	const rafIdRef = useRef<number | null>(null);
	const lastFrameAtRef = useRef<number>(0);

	textRef.current = text;
	immediateRef.current = immediate;

	// Synchronous safe value avoids 1-frame stale flash when stream resets or switches bots.
	const isCompatiblePrefix = text.startsWith(revealed);
	const safeDisplayed = immediate || !isCompatiblePrefix ? text : revealed;

	useEffect(() => {
		const stopLoop = () => {
			if (rafIdRef.current !== null) {
				getCancelAnimationFrame()?.(rafIdRef.current);
			}
			rafIdRef.current = null;
		};

		if (immediate) {
			stopLoop();
			if (revealedRef.current !== text) {
				revealedRef.current = text;
				setRevealed(text);
			}
			return;
		}

		// Reset cleanly when target text was cleared or replaced with non-prefix content.
		if (!text.startsWith(revealedRef.current)) {
			revealedRef.current = text;
			setRevealed(text);
		}

		if (revealedRef.current === text) {
			stopLoop();
			return;
		}

		// Already running a persistent rAF loop — let it pick up the latest textRef without cancelling!
		if (rafIdRef.current !== null) return;

		const raf = getRequestAnimationFrame();
		if (!raf) {
			revealedRef.current = text;
			setRevealed(text);
			return;
		}

		lastFrameAtRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
		const tick = (now: number) => {
			rafIdRef.current = null;
			if (immediateRef.current) {
				const latest = textRef.current;
				revealedRef.current = latest;
				setRevealed(latest);
				return;
			}
			const rawDt = now - lastFrameAtRef.current;
			const dt = rawDt > 0 ? Math.max(8, rawDt) : 16;
			lastFrameAtRef.current = now;
			const target = textRef.current;
			const next = advanceStreamingReveal(revealedRef.current, target, dt);
			if (next !== revealedRef.current) {
				revealedRef.current = next;
				setRevealed(next);
			}
			if (next !== target) {
				const nextRaf = getRequestAnimationFrame();
				if (nextRaf) {
					rafIdRef.current = nextRaf(tick);
				} else {
					revealedRef.current = target;
					setRevealed(target);
				}
			}
		};
		rafIdRef.current = raf(tick);
	}, [text, immediate]);

	useEffect(
		() => () => {
			if (rafIdRef.current !== null) {
				getCancelAnimationFrame()?.(rafIdRef.current);
				rafIdRef.current = null;
			}
		},
		[],
	);

	return safeDisplayed;
}
