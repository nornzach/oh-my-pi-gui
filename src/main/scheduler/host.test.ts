import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcCommand, RpcResponse } from "../../shared/rpc-types";

vi.mock("electron", () => ({
	app: { setBadgeCount: vi.fn(), getLocale: () => "en-US" },
	ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
	Notification: {
		isSupported: () => false,
	},
	powerMonitor: { on: vi.fn(), off: vi.fn() },
}));

import { SchedulerHost, type TabSidecar } from "./host";

describe("SchedulerHost hardening", () => {
	let dir: string;
	let host: SchedulerHost;
	let logSpy: Mock;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sched-host-"));
		logSpy = vi.fn();
		host = new SchedulerHost({
			dbPath: path.join(dir, "scheduler.db"),
			createRunSidecar: () => {
				const emitter = new EventEmitter();
				return Object.assign(emitter, {
					status: "asleep" as const,
					rpcClient: null,
					start: vi.fn(),
					restart: vi.fn(),
					dispose: vi.fn(),
					sendSideChannel: vi.fn(),
				});
			},
			deleteSession: async () => {},
			windowManager: {
				getAllWindows: () => [],
				getMainWindow: () => null,
			} as never,
			spawnWindow: () => null,
			log: logSpy as never,
		});
	});

	afterEach(() => {
		host.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("retries set_host_tools once on transient timeout in tabReady()", async () => {
		let attempts = 0;
		const command = vi.fn(async (_cmd: RpcCommand): Promise<RpcResponse> => {
			attempts++;
			if (attempts === 1) throw new Error("RPC timeout (20000ms): set_host_tools");
			return { type: "response", command: "set_host_tools", success: true, data: {} };
		});
		const sidecar: TabSidecar = {
			cwd: "/work/repo",
			rpcClient: { command },
			sendSideChannel: vi.fn(),
			on: vi.fn(),
			off: vi.fn(),
		};

		host.tabReady({ tabId: "tab-1", kind: "agent", sidecar });
		await expect.poll(() => attempts).toBe(2);
		expect(logSpy).not.toHaveBeenCalled();
	});

	it("does not retry set_host_tools on non-transient failure and logs the error", async () => {
		let attempts = 0;
		const command = vi.fn(async (_cmd: RpcCommand): Promise<RpcResponse> => {
			attempts++;
			return { type: "response", command: "set_host_tools", success: false, error: "Invalid schema" };
		});
		const sidecar: TabSidecar = {
			cwd: "/work/repo",
			rpcClient: { command },
			sendSideChannel: vi.fn(),
			on: vi.fn(),
			off: vi.fn(),
		};

		host.tabReady({ tabId: "tab-2", kind: "agent", sidecar });
		await expect.poll(() => logSpy.mock.calls.length).toBe(1);
		expect(attempts).toBe(1);
	});
});
