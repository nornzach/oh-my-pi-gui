/**
 * Toast store: push/dismiss with auto-expiry. Rendered by
 * components/common/Toast.tsx (ToastStack).
 */

import { create } from "zustand";
import { describeError } from "../lib/errors";

export type ToastVariant = "info" | "success" | "warning" | "error";

export interface Toast {
	id: number;
	variant: ToastVariant;
	title?: string;
	message: string;
	expiresAt: number;
	count: number;
	/** Optional click handler to jump to the toast's target (e.g. a Bot chat). */
	onClick?: () => void;
	/** Set when dismissal began; the entry lingers for the exit animation. */
	exitingAt?: number;
}

export interface ToastInput {
	variant?: ToastVariant;
	title?: string;
	message: string;
	/** Auto-dismiss delay in ms (default 5000). */
	durationMs?: number;
	/** Optional click handler; clicking the toast invokes it and dismisses the toast. */
	onClick?: () => void;
}

interface ToastStore {
	toasts: Toast[];
	/** Push a toast; returns its id. */
	push: (toast: ToastInput) => number;
	dismiss: (id: number) => void;
	/** Drop every toast whose expiry has passed. */
	pruneExpired: () => void;
}

let nextId = 1;
/** How long a dismissed toast lingers for its exit animation (`--omp-motion-fast` plus a frame). */
const TOAST_EXIT_MS = 160;

export const useToastStore = create<ToastStore>()(set => ({
	toasts: [],
	push: toast => {
		const now = Date.now();
		const variant = toast.variant ?? "info";
		const durationMs =
			toast.durationMs !== undefined && Number.isFinite(toast.durationMs) ? Math.max(0, toast.durationMs) : 5000;
		const expiresAt = now + durationMs;
		// Most failure toasts pass on whatever the call returned, so this is the one place they all cross.
		const message = variant === "error" || variant === "warning" ? describeError(toast.message) : toast.message;
		let resultId = 0;
		set(state => {
			const duplicateIndex = state.toasts.findIndex(
				entry =>
					entry.exitingAt === undefined &&
					entry.expiresAt > now &&
					entry.variant === variant &&
					entry.title === toast.title &&
					entry.message === message,
			);
			if (duplicateIndex >= 0) {
				const duplicate = state.toasts[duplicateIndex];
				resultId = duplicate.id;
				const merged: Toast = {
					...duplicate,
					count: duplicate.count + 1,
					expiresAt,
					...(toast.onClick ? { onClick: toast.onClick } : {}),
				};
				return {
					toasts: [...state.toasts.slice(0, duplicateIndex), ...state.toasts.slice(duplicateIndex + 1), merged],
				};
			}
			const entry: Toast = {
				id: nextId++,
				variant,
				title: toast.title,
				message,
				expiresAt,
				count: 1,
				...(toast.onClick ? { onClick: toast.onClick } : {}),
			};
			resultId = entry.id;
			return { toasts: [...state.toasts, entry].slice(-8) };
		});
		return resultId;
	},
	dismiss: id =>
		set(state => ({
			toasts: state.toasts.map(toast =>
				toast.id === id && toast.exitingAt === undefined ? { ...toast, exitingAt: Date.now() } : toast,
			),
		})),
	pruneExpired: () => {
		const now = Date.now();
		set(state => {
			// Two-phase expiry: an entry past `expiresAt` is first MARKED
			// exiting (so the stack swaps to the out-animation), then dropped
			// once the exit window passes. Without the marking pass an
			// auto-expired toast vanished with no animation at all.
			let changed = false;
			const marked = state.toasts.map(toast => {
				if (toast.exitingAt === undefined && toast.expiresAt <= now) {
					changed = true;
					return { ...toast, exitingAt: now };
				}
				return toast;
			});
			const kept = marked.filter(toast => {
				if (toast.exitingAt === undefined) return true;
				return now < toast.exitingAt + TOAST_EXIT_MS;
			});
			if (!changed && kept.length === state.toasts.length) return state;
			return { toasts: kept };
		});
	},
}));

/** Convenience helper for fire-and-forget call sites. */
export function toast(input: ToastInput): number {
	return useToastStore.getState().push(input);
}
