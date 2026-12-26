import { useEffect, useRef, useState } from "react";

/** Smooth presentation cadence for growing Markdown/reasoning streams (aligned with EventBatcher's 32ms flush). */
export const STREAM_FORMAT_FLUSH_MS = 32;

function requestPresentationFrame(callback: FrameRequestCallback): number {
	if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
		return window.requestAnimationFrame(callback);
	}
	return globalThis.setTimeout(() => callback(performance.now()), 16) as unknown as number;
}

function cancelPresentationFrame(handle: number): void {
	if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
		window.cancelAnimationFrame(handle);
	} else {
		globalThis.clearTimeout(handle);
	}
}

function prefersReducedMotion(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Avoid slicing through a UTF-16 surrogate pair (e.g. emoji). */
function safeSliceEnd(text: string, index: number): number {
	if (index <= 0 || index >= text.length) return Math.min(text.length, Math.max(0, index));
	const code = text.charCodeAt(index - 1);
	if (code >= 0xd800 && code <= 0xdbff) return Math.min(text.length, index + 1);
	return index;
}

/**
 * Compute how many characters to release on the next paint frame so bursts from
 * the LLM flow smoothly into the viewport without ever feeling sluggish.
 */
export function computeSmoothStreamStep(backlog: number): number {
	if (backlog <= 3) return backlog;
	if (backlog <= 18) return Math.max(2, Math.ceil(backlog * 0.35));
	if (backlog <= 80) return Math.ceil(backlog * 0.3);
	if (backlog <= 260) return Math.ceil(backlog * 0.42);
	return Math.ceil(backlog * 0.6);
}

/**
 * Align a growing stream to browser paint frames with adaptive smooth catch-up.
 * Bursty IPC deltas release smoothly across frames instead of jumping in chunks,
 * while reduced-motion mode or `intervalMs <= 0` commits immediately.
 *
 * When `enabled` is `false` (e.g. a collapsed ThinkingBlock), no frames are
 * scheduled and no slicing occurs; flipping `enabled` back to `true` syncs
 * immediately to the latest text.
 */
export function useThrottledText(text: string, intervalMs: number, enabled = true): string {
	const [displayed, setDisplayed] = useState(text);
	const latestRef = useRef(text);
	const displayedRef = useRef(text);
	const wasEnabledRef = useRef(enabled);
	const frameRequestRef = useRef<number | undefined>(undefined);
	const lastCommitRef = useRef(0);

	useEffect(
		() => () => {
			if (frameRequestRef.current !== undefined) cancelPresentationFrame(frameRequestRef.current);
		},
		[],
	);

	useEffect(() => {
		latestRef.current = text;

		if (!enabled) {
			wasEnabledRef.current = false;
			if (frameRequestRef.current !== undefined) {
				cancelPresentationFrame(frameRequestRef.current);
				frameRequestRef.current = undefined;
			}
			return;
		}

		const justEnabled = !wasEnabledRef.current;
		wasEnabledRef.current = true;

		// Reset/replacement streams, re-enabling after pause, or disabled throttling commit immediately.
		if (justEnabled || !text.startsWith(displayedRef.current) || intervalMs <= 0) {
			if (frameRequestRef.current !== undefined) cancelPresentationFrame(frameRequestRef.current);
			frameRequestRef.current = undefined;
			if (displayedRef.current !== text) {
				displayedRef.current = text;
				setDisplayed(text);
			}
			return;
		}

		if (text === displayedRef.current || frameRequestRef.current !== undefined) return;

		const reduced = prefersReducedMotion();
		const commitOnFrame = (now: number) => {
			const elapsed = now - lastCommitRef.current;
			if (lastCommitRef.current !== 0 && elapsed < intervalMs) {
				frameRequestRef.current = requestPresentationFrame(commitOnFrame);
				return;
			}

			frameRequestRef.current = undefined;
			const latest = latestRef.current;
			const current = displayedRef.current;
			if (latest === current) return;

			if (!latest.startsWith(current) || reduced) {
				displayedRef.current = latest;
				lastCommitRef.current = now;
				setDisplayed(latest);
				return;
			}

			const backlog = latest.length - current.length;
			const step = computeSmoothStreamStep(backlog);
			const nextEnd = safeSliceEnd(latest, current.length + step);
			const nextText = latest.slice(0, nextEnd);
			displayedRef.current = nextText;
			lastCommitRef.current = now;
			setDisplayed(nextText);

			if (nextText.length < latest.length) {
				frameRequestRef.current = requestPresentationFrame(commitOnFrame);
			}
		};

		frameRequestRef.current = requestPresentationFrame(commitOnFrame);
	}, [text, intervalMs, enabled]);

	// Synchronously return `text` on the render where `enabled` transitions
	// `false -> true` (or throttling is disabled via `intervalMs <= 0`), so
	// expanding a collapsed ThinkingBlock or finishing reasoning while collapsed
	// never flashes stale empty text for 1 frame before the effect commits.
	if (enabled && (!wasEnabledRef.current || intervalMs <= 0)) {
		return text;
	}
	return displayed;
}
