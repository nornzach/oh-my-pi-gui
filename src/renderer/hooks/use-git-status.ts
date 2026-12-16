import { useEffect, useRef, useState } from "react";
import type { RpcGitStatus } from "../../shared/rpc-types";
import { acceptsActiveTabEvents, onActiveTabRouteSettled } from "../lib/tab-routing";
import { useSessionStore } from "../stores/session";
import { useTabsStore } from "../stores/tabs";

/**
 * Live git state for the status footer's git segment (plan/20): refreshes on
 * tab/cwd change, route settle, window focus/visibility restore, and the
 * streaming true→false edge; polls every 2.5s ONLY while actively streaming
 * and the window is visible (zero idle/background `git status` subprocesses).
 */
export function useGitStatus(): { status: RpcGitStatus | null; refresh: () => void } {
	const activeTabId = useTabsStore(s => s.activeTabId);
	const cwd = useSessionStore(s => s.cwd);
	const isStreaming = useSessionStore(s => s.isStreaming);
	const [status, setStatus] = useState<RpcGitStatus | null>(null);
	const refreshRef = useRef<() => void>(() => {});

	useEffect(() => {
		void activeTabId;
		void cwd;
		let cancelled = false;
		const refresh = async () => {
			if (typeof document !== "undefined" && document.hidden) return;
			if (!acceptsActiveTabEvents()) return;
			const requestTabId = useTabsStore.getState().activeTabId;
			try {
				const response = await window.omp.rpc.getGitStatus();
				if (!cancelled && acceptsActiveTabEvents() && useTabsStore.getState().activeTabId === requestTabId) {
					setStatus(response.success ? (response.data as RpcGitStatus) : null);
				}
			} catch {
				if (!cancelled && useTabsStore.getState().activeTabId === requestTabId) setStatus(null);
			}
		};
		refreshRef.current = () => void refresh();
		setStatus(null);
		void refresh();
		const unsubscribeRoute = onActiveTabRouteSettled(() => void refresh());
		const onFocus = () => void refresh();
		const onVisibility = () => {
			if (!document.hidden) void refresh();
		};
		window.addEventListener("focus", onFocus);
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
		return () => {
			cancelled = true;
			unsubscribeRoute();
			window.removeEventListener("focus", onFocus);
			if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [activeTabId, cwd]);

	const wasStreaming = useRef(false);
	useEffect(() => {
		if (wasStreaming.current && !isStreaming) refreshRef.current();
		wasStreaming.current = isStreaming;
		if (!isStreaming) return;
		const timer = window.setInterval(() => {
			if (typeof document !== "undefined" && document.hidden) return;
			refreshRef.current();
		}, 2500);
		return () => window.clearInterval(timer);
	}, [isStreaming]);

	return { status, refresh: () => refreshRef.current() };
}
