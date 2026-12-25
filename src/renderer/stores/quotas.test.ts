import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcResponse, UsageReport } from "../../shared/rpc-types";
import type { TabRpc } from "../lib/tab-rpc";
import { publishQuotaReports, refreshQuotas, useQuotaStore } from "./quotas";

function report(provider: string, remainingFraction: number): UsageReport {
	return {
		provider,
		fetchedAt: Date.now(),
		limits: [{ id: "5h", label: "5h", remainingFraction }],
	};
}

describe("quotas store", () => {
	beforeEach(() => {
		useQuotaStore.setState({ reports: null, fetchedAt: 0 });
	});

	it("prevents an older in-flight refreshQuotas from overwriting a newer publishQuotaReports", async () => {
		const deferred = Promise.withResolvers<RpcResponse>();
		const rpc = {
			getUsage: vi.fn(() => deferred.promise),
		} as unknown as TabRpc;

		const pending = refreshQuotas(rpc);
		publishQuotaReports([report("anthropic", 0.85)]);
		expect(useQuotaStore.getState().reports?.[0]?.limits[0]?.remainingFraction).toBe(0.85);

		deferred.resolve({
			type: "response",
			command: "get_usage",
			success: true,
			data: { reports: [report("anthropic", 0.1)] },
		});
		await pending;

		expect(useQuotaStore.getState().reports?.[0]?.limits[0]?.remainingFraction).toBe(0.85);
	});

	it("lets a forced refresh supersede a slower non-forced refresh", async () => {
		const slow = Promise.withResolvers<RpcResponse>();
		const fast = Promise.withResolvers<RpcResponse>();
		const rpc = {
			getUsage: vi.fn((force?: boolean) => (force ? fast.promise : slow.promise)),
		} as unknown as TabRpc;

		const first = refreshQuotas(rpc);
		const second = refreshQuotas(rpc, { force: true });

		fast.resolve({
			type: "response",
			command: "get_usage",
			success: true,
			data: { reports: [report("openai", 0.9)] },
		});
		await second;
		expect(useQuotaStore.getState().reports?.[0]?.limits[0]?.remainingFraction).toBe(0.9);

		slow.resolve({
			type: "response",
			command: "get_usage",
			success: true,
			data: { reports: [report("openai", 0.2)] },
		});
		await first;
		expect(useQuotaStore.getState().reports?.[0]?.limits[0]?.remainingFraction).toBe(0.9);
	});
});
