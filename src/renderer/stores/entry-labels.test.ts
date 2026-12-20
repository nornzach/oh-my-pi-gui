import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TabRpc } from "../lib/tab-rpc";
import { ensureSessionLabelsLoaded, saveEntryLabel, useEntryLabelsStore } from "./entry-labels";

describe("entry-labels store", () => {
	beforeEach(() => {
		useEntryLabelsStore.setState({ bySession: {}, loaded: {} });
	});

	it("hydrates bookmarks from get_session_tree nodes", async () => {
		const rpc = {
			getSessionTree: vi.fn(async () => ({
				id: "1",
				type: "response" as const,
				command: "get_session_tree",
				success: true,
				data: {
					tree: [
						{
							entryId: "e1",
							parentId: null,
							role: "user" as const,
							textPreview: "hi",
							timestamp: 1,
							label: "Auth design",
							onActiveBranch: true,
							isLeaf: false,
						},
						{
							entryId: "e2",
							parentId: "e1",
							role: "assistant" as const,
							textPreview: "plan",
							timestamp: 2,
							label: "  Follow-up  ",
							onActiveBranch: true,
							isLeaf: true,
						},
					],
					activeLeafId: "e2",
				},
			})),
		} as unknown as Pick<TabRpc, "getSessionTree">;

		ensureSessionLabelsLoaded("tab1:session1", rpc);
		await Promise.resolve();
		await Promise.resolve();

		expect(useEntryLabelsStore.getState().bySession["tab1:session1"]).toEqual({
			e1: "Auth design",
			e2: "Follow-up",
		});
		expect(useEntryLabelsStore.getState().loaded["tab1:session1"]).toBe(true);
	});

	it("sets, clears, and rolls back entry labels via saveEntryLabel", async () => {
		const setEntryLabel = vi
			.fn()
			.mockResolvedValueOnce({ success: true })
			.mockResolvedValueOnce({ success: false, error: "boom" })
			.mockResolvedValueOnce({ success: true });
		const rpc = { setEntryLabel } as unknown as Pick<TabRpc, "setEntryLabel">;

		const okSet = await saveEntryLabel("tab1:s1", "e1", "  Key decision  ", rpc);
		expect(okSet).toBe(true);
		expect(setEntryLabel).toHaveBeenCalledWith("e1", "Key decision");
		expect(useEntryLabelsStore.getState().bySession["tab1:s1"]?.e1).toBe("Key decision");

		// Failure rolls back to previous label.
		const failedUpdate = await saveEntryLabel("tab1:s1", "e1", "Bad update", rpc);
		expect(failedUpdate).toBe(false);
		expect(useEntryLabelsStore.getState().bySession["tab1:s1"]?.e1).toBe("Key decision");

		// Clearing removes the key.
		const okClear = await saveEntryLabel("tab1:s1", "e1", "", rpc);
		expect(okClear).toBe(true);
		expect(setEntryLabel).toHaveBeenLastCalledWith("e1", undefined);
		expect(useEntryLabelsStore.getState().bySession["tab1:s1"]?.e1).toBeUndefined();
	});

	it("does not poison subsequent hydration with undefined after a failed initial write", async () => {
		const sessionKey = "tab2:s-rollback";
		useEntryLabelsStore.getState().clearSession(sessionKey);
		const rpc = {
			setEntryLabel: vi.fn(async () => ({ success: false, error: "offline" })),
		} as unknown as Pick<TabRpc, "setEntryLabel">;

		const ok = await saveEntryLabel(sessionKey, "e9", "Temp label", rpc);
		expect(ok).toBe(false);
		expect(useEntryLabelsStore.getState().bySession[sessionKey]?.e9).toBeUndefined();

		// When server hydration lands afterwards, the server's real label must survive.
		useEntryLabelsStore.getState().setAll(sessionKey, { e9: "Persisted on server" });
		expect(useEntryLabelsStore.getState().bySession[sessionKey]?.e9).toBe("Persisted on server");
	});

	it("clears pending mutation after confirmed save and uses sequence guards against A->B->A rollback races", async () => {
		const sessionKey = "tab3:s-seq";
		useEntryLabelsStore.getState().clearSession(sessionKey);

		// 1. After a confirmed save, a later server hydration can update the label.
		const okRpc = { setEntryLabel: vi.fn(async () => ({ success: true })) } as unknown as Pick<
			TabRpc,
			"setEntryLabel"
		>;
		expect(await saveEntryLabel(sessionKey, "e1", "Local A", okRpc)).toBe(true);
		useEntryLabelsStore.getState().setAll(sessionKey, { e1: "Server Updated" });
		expect(useEntryLabelsStore.getState().bySession[sessionKey]?.e1).toBe("Server Updated");

		// 2. Out-of-order A -> B -> A race: slow failure of first A must NOT roll back newer A.
		const firstADeferred = Promise.withResolvers<{ success: false; error: string }>();
		const raceRpc = {
			setEntryLabel: vi
				.fn()
				.mockReturnValueOnce(firstADeferred.promise)
				.mockResolvedValueOnce({ success: true })
				.mockResolvedValueOnce({ success: true }),
		} as unknown as Pick<TabRpc, "setEntryLabel">;

		const p1 = saveEntryLabel(sessionKey, "e2", "A", raceRpc);
		const p2 = saveEntryLabel(sessionKey, "e2", "B", raceRpc);
		const p3 = saveEntryLabel(sessionKey, "e2", "A", raceRpc);
		await expect(p2).resolves.toBe(true);
		await expect(p3).resolves.toBe(true);

		firstADeferred.resolve({ success: false, error: "timeout" });
		await expect(p1).resolves.toBe(false);
		expect(useEntryLabelsStore.getState().bySession[sessionKey]?.e2).toBe("A");
	});
});
