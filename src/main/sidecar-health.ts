/**
 * Post-ready health probe for pooled sidecars: tolerates transient startup/load
 * timeouts via bounded retries and cleanly terminates an unresponsive process
 * before marking it unhealthy so no ~200 MB child is orphaned in `"error"` state.
 */
import type { RpcCommand, RpcResponse, SidecarStatus } from "../shared/rpc-types";

export const HEALTH_CHECK_RETRY_DELAYS_MS = [1_500, 3_000] as const;

export interface HealthCheckSidecar {
	readonly status: SidecarStatus;
	readonly cwd: string;
	readonly rpcClient: { command(cmd: RpcCommand, timeoutMs?: number): Promise<RpcResponse> } | null;
	on(event: "status", listener: (payload: { status: SidecarStatus }) => void): unknown;
	off(event: "status", listener: (payload: { status: SidecarStatus }) => void): unknown;
	kill(): void;
	markUnhealthy(reason: string): void;
}

export interface HealthCheckOptions {
	retryDelaysMs?: readonly number[];
	onFailure?: (details: { reason: string; attempts: number; cwd: string }) => void;
}

/**
 * Attach a ready-state health probe to `sidecar`. Whenever it transitions to
 * `"ready"`, sends `get_state` (inheriting `timeoutForCommand`'s 30s timeout)
 * with bounded retries (`[1_500, 3_000]` by default). Aborts immediately if the
 * sidecar leaves `"ready"` or swaps its `rpcClient`. If all attempts fail, kills
 * the unresponsive child before marking the sidecar unhealthy.
 */
export function attachSidecarHealthCheck(sidecar: HealthCheckSidecar, options?: HealthCheckOptions): () => void {
	const retryDelaysMs = options?.retryDelaysMs ?? HEALTH_CHECK_RETRY_DELAYS_MS;
	let cancelActive: (() => void) | null = null;

	const onStatus = ({ status }: { status: SidecarStatus }): void => {
		if (status !== "ready") {
			cancelActive?.();
			cancelActive = null;
			return;
		}
		cancelActive?.();
		const client = sidecar.rpcClient;
		if (!client) return;

		let cancelled = false;
		let retryTimer: NodeJS.Timeout | null = null;
		const cancel = (): void => {
			if (cancelled) return;
			cancelled = true;
			if (retryTimer !== null) {
				clearTimeout(retryTimer);
				retryTimer = null;
			}
			if (cancelActive === cancel) cancelActive = null;
		};
		cancelActive = cancel;

		const isStale = (): boolean => cancelled || sidecar.rpcClient !== client || sidecar.status !== "ready";

		const runAttempt = async (attemptIndex: number): Promise<void> => {
			if (isStale()) {
				cancel();
				return;
			}
			let failureReason: string | null = null;
			try {
				const res = await client.command({ type: "get_state" });
				if (isStale()) {
					cancel();
					return;
				}
				if (res.success) {
					cancel();
					return;
				}
				failureReason = `Health check failed: ${res.error ?? "unknown"}`;
			} catch (err) {
				if (isStale()) {
					cancel();
					return;
				}
				failureReason = `Health check timed out: ${err instanceof Error ? err.message : String(err)}`;
			}

			const delayMs = retryDelaysMs[attemptIndex];
			if (delayMs !== undefined) {
				retryTimer = setTimeout(() => {
					retryTimer = null;
					void runAttempt(attemptIndex + 1);
				}, delayMs);
				retryTimer.unref?.();
				return;
			}

			cancel();
			if (sidecar.rpcClient !== client || sidecar.status !== "ready") return;
			options?.onFailure?.({
				reason: failureReason,
				attempts: retryDelaysMs.length + 1,
				cwd: sidecar.cwd,
			});
			// Terminate the unresponsive child before marking unhealthy so it does
			// not linger alive (~200 MB RSS) in an `"error"` state.
			sidecar.kill();
			sidecar.markUnhealthy(failureReason);
		};

		void runAttempt(0);
	};

	sidecar.on("status", onStatus);
	return () => {
		cancelActive?.();
		cancelActive = null;
		sidecar.off("status", onStatus);
	};
}
