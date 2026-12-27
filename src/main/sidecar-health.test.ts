import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcCommand, RpcResponse, SidecarStatus } from "../shared/rpc-types";
import { attachSidecarHealthCheck, type HealthCheckSidecar } from "./sidecar-health";

class FakeHealthSidecar extends EventEmitter implements HealthCheckSidecar {
	status: SidecarStatus = "starting";
	cwd = "/work/repo";
	rpcClient: { command(cmd: RpcCommand, timeoutMs?: number): Promise<RpcResponse> } | null = null;
	events: string[] = [];

	emitStatus(status: SidecarStatus): void {
		this.status = status;
		this.emit("status", { status });
	}

	kill(): void {
		this.events.push("kill");
		this.rpcClient = null;
	}

	markUnhealthy(reason: string): void {
		this.events.push(`unhealthy:${reason}`);
		this.emitStatus("error");
	}
}

describe("attachSidecarHealthCheck", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("tolerates transient get_state timeouts and stays healthy when a retry succeeds", async () => {
		const sc = new FakeHealthSidecar();
		let calls = 0;
		sc.rpcClient = {
			command: vi.fn(async (): Promise<RpcResponse> => {
				calls++;
				if (calls === 1) throw new Error("RPC timeout (30000ms): get_state");
				if (calls === 2) return { type: "response", command: "get_state", success: false, error: "busy" };
				return { type: "response", command: "get_state", success: true, data: {} };
			}),
		};
		const onFailure = vi.fn();
		attachSidecarHealthCheck(sc, { onFailure });

		sc.emitStatus("ready");
		await vi.advanceTimersByTimeAsync(0);
		expect(calls).toBe(1);
		expect(sc.events).toEqual([]);

		// First retry after 1.5s.
		await vi.advanceTimersByTimeAsync(1_500);
		expect(calls).toBe(2);
		expect(sc.events).toEqual([]);

		// Second retry after 3s succeeds.
		await vi.advanceTimersByTimeAsync(3_000);
		expect(calls).toBe(3);
		expect(sc.status).toBe("ready");
		expect(sc.events).toEqual([]);
		expect(onFailure).not.toHaveBeenCalled();
	});

	it("kills the unresponsive child before marking unhealthy when all retries fail", async () => {
		const sc = new FakeHealthSidecar();
		sc.rpcClient = {
			command: vi.fn(async () => {
				throw new Error("RPC timeout (30000ms): get_state");
			}),
		};
		const onFailure = vi.fn();
		attachSidecarHealthCheck(sc, { onFailure });

		sc.emitStatus("ready");
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(1_500);
		await vi.advanceTimersByTimeAsync(3_000);

		expect(sc.rpcClient).toBeNull();
		expect(sc.status).toBe("error");
		expect(sc.events).toEqual(["kill", "unhealthy:Health check timed out: RPC timeout (30000ms): get_state"]);
		expect(onFailure).toHaveBeenCalledWith({
			reason: "Health check timed out: RPC timeout (30000ms): get_state",
			attempts: 3,
			cwd: "/work/repo",
		});
	});

	it("cancels pending retries if the sidecar leaves ready or replaces its rpcClient", async () => {
		const sc = new FakeHealthSidecar();
		const firstCommand = vi.fn(async () => {
			throw new Error("RPC timeout (30000ms): get_state");
		});
		sc.rpcClient = { command: firstCommand };
		attachSidecarHealthCheck(sc);

		sc.emitStatus("ready");
		await vi.advanceTimersByTimeAsync(0);
		expect(firstCommand).toHaveBeenCalledTimes(1);

		// Sidecar restarts before the retry timer fires.
		sc.emitStatus("restarting");
		await vi.advanceTimersByTimeAsync(10_000);
		expect(firstCommand).toHaveBeenCalledTimes(1);
		expect(sc.events).toEqual([]);
	});
});
