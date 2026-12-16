import { useEffect, useState } from "react";

type ClockListener = (now: number) => void;

function createSharedClock(intervalMs: number) {
	const listeners = new Set<ClockListener>();
	let interval: number | null = null;
	let visibilityBound = false;

	const emitNow = () => {
		const now = Date.now();
		for (const fn of listeners) fn(now);
	};

	const startInterval = () => {
		if (interval !== null) return;
		if (typeof document !== "undefined" && document.hidden) return;
		interval = window.setInterval(() => {
			if (typeof document !== "undefined" && document.hidden) return;
			emitNow();
		}, intervalMs);
	};

	const stopInterval = () => {
		if (interval !== null) {
			window.clearInterval(interval);
			interval = null;
		}
	};

	const onVisibilityChange = () => {
		if (listeners.size === 0) return;
		if (document.hidden) {
			stopInterval();
		} else {
			emitNow();
			startInterval();
		}
	};

	return function subscribe(listener: ClockListener): () => void {
		listeners.add(listener);
		if (!visibilityBound && typeof document !== "undefined") {
			visibilityBound = true;
			document.addEventListener("visibilitychange", onVisibilityChange);
		}
		startInterval();
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) {
				stopInterval();
				if (visibilityBound && typeof document !== "undefined") {
					visibilityBound = false;
					document.removeEventListener("visibilitychange", onVisibilityChange);
				}
			}
		};
	};
}

const subscribeSecond = createSharedClock(1000);
const subscribeMinute = createSharedClock(60_000);

/**
 * Wall clock that advances once a second while `active` and visible, then freezes.
 *
 * Every live elapsed-time row shares one interval and pauses automatically while
 * the window is hidden/minimized (#120).
 */
export function useNowTick(active: boolean | undefined): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		return subscribeSecond(setNow);
	}, [active]);
	return now;
}

/**
 * Wall clock that advances once a minute while `active` and visible.
 * Shared across relative-timestamp rows/cards so N cards never spawn N intervals.
 */
export function useMinuteTick(active: boolean | undefined = true): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		return subscribeMinute(setNow);
	}, [active]);
	return now;
}
