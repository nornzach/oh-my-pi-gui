/**
 * sidebar-prefs store contract: pin toggles, MRU access times, workspace
 * aliases, persistence payloads, and hydrate-from-blob. A rejected prefs write
 * must undo the optimistic toggle (the sidebar would otherwise show a pin that
 * disappears on the next launch).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { translate } from "../lib/i18n";
import { useSidebarPrefs } from "./sidebar-prefs";
import { useToastStore } from "./toast";

const get = vi.fn(async (_key: string) => null as unknown);
const set = vi.fn(async (_key: string, _value: unknown) => {});
(globalThis as Record<string, unknown>).window = { omp: { prefs: { get, set } } };

afterEach(() => {
	get.mockClear();
	set.mockClear();
	useSidebarPrefs.getState().reset();
	useToastStore.setState({ toasts: [] });
});

describe("sidebar-prefs store", () => {
	it("keeps projects without sessions and saves aliases under the original directory", async () => {
		await useSidebarPrefs.getState().addWorkspace("/work/drawings");
		await useSidebarPrefs.getState().addWorkspace("/work/drawings");
		await useSidebarPrefs.getState().setGroupAlias("/work/drawings", "Delivery drawings");
		const persisted = set.mock.lastCall?.[1];
		useSidebarPrefs.getState().reset();
		get.mockResolvedValueOnce(persisted);
		await useSidebarPrefs.getState().hydrate();
		expect(useSidebarPrefs.getState().registeredWorkspaces).toEqual(["/work/drawings"]);
		expect(useSidebarPrefs.getState().groupAliases).toEqual({ "/work/drawings": "Delivery drawings" });
	});
	it("toggles group and session pins, persisting each change", () => {
		useSidebarPrefs.getState().toggleGroupPin("/work/a");
		expect(useSidebarPrefs.getState().pinnedGroups).toEqual(["/work/a"]);
		expect(set).toHaveBeenCalledWith("sidebar", expect.objectContaining({ pinnedGroups: ["/work/a"] }));

		useSidebarPrefs.getState().toggleGroupPin("/work/a");
		expect(useSidebarPrefs.getState().pinnedGroups).toEqual([]);
		expect(set).toHaveBeenCalledWith("sidebar", expect.objectContaining({ pinnedGroups: [] }));

		useSidebarPrefs.getState().toggleSessionPin("/s/one.jsonl");
		useSidebarPrefs.getState().toggleSessionPin("/s/two.jsonl");
		expect(useSidebarPrefs.getState().pinnedSessions).toEqual(["/s/one.jsonl", "/s/two.jsonl"]);
	});

	it("sets and clears workspace aliases, dropping empty values", () => {
		useSidebarPrefs.getState().setGroupAlias("/work/a", "  Frontend  ");
		expect(useSidebarPrefs.getState().groupAliases).toEqual({ "/work/a": "Frontend" });
		expect(set).toHaveBeenCalledWith("sidebar", expect.objectContaining({ groupAliases: { "/work/a": "Frontend" } }));

		useSidebarPrefs.getState().setGroupAlias("/work/a", null);
		expect(useSidebarPrefs.getState().groupAliases).toEqual({});

		useSidebarPrefs.getState().setGroupAlias("/work/a", "   ");
		expect(useSidebarPrefs.getState().groupAliases).toEqual({});
	});

	it("persists workspace recency even when a stored timestamp is ahead of the clock", () => {
		const oldTimestamp = Date.now() + 60_000;
		useSidebarPrefs.setState({
			workspaceLastUsed: { "/work/old": oldTimestamp },
		});

		useSidebarPrefs.getState().touchWorkspace("/work/new");
		const timestamp = useSidebarPrefs.getState().workspaceLastUsed["/work/new"];
		expect(timestamp).toBeGreaterThan(oldTimestamp);
		expect(set).toHaveBeenLastCalledWith(
			"sidebar",
			expect.objectContaining({
				workspaceLastUsed: expect.objectContaining({ "/work/new": timestamp }),
			}),
		);
	});

	it("hydrates from the persisted blob once and tolerates missing prefs", async () => {
		get.mockResolvedValueOnce({
			pinnedGroups: ["/work/pinned"],
			pinnedSessions: ["/s/p.jsonl"],
			groupAliases: { "/work/a": "Alias" },
			workspaceLastUsed: { "/work/a": 100, bad: "yesterday" },
		});
		await useSidebarPrefs.getState().hydrate();
		expect(useSidebarPrefs.getState().pinnedGroups).toEqual(["/work/pinned"]);
		expect(useSidebarPrefs.getState().pinnedSessions).toEqual(["/s/p.jsonl"]);
		expect(useSidebarPrefs.getState().groupAliases).toEqual({ "/work/a": "Alias" });
		expect(useSidebarPrefs.getState().workspaceLastUsed).toEqual({ "/work/a": 100 });

		// Second hydrate is a no-op (already hydrated).
		const calls = get.mock.calls.length;
		await useSidebarPrefs.getState().hydrate();
		expect(get.mock.calls.length).toBe(calls);

		// Unreadable prefs degrade to empty defaults, never a throw.
		useSidebarPrefs.getState().reset();
		get.mockRejectedValueOnce(new Error("io"));
		await useSidebarPrefs.getState().hydrate();
		expect(useSidebarPrefs.getState().hydrated).toBe(true);
		expect(useSidebarPrefs.getState().pinnedGroups).toEqual([]);
	});

	it("rolls back a group pin when the prefs write is rejected", async () => {
		useSidebarPrefs.setState({ pinnedGroups: ["/work/kept"] });
		set.mockRejectedValueOnce(new Error("disk full"));

		await useSidebarPrefs.getState().toggleGroupPin("/work/a");

		expect(set).toHaveBeenCalledWith("sidebar", expect.objectContaining({ pinnedGroups: ["/work/kept", "/work/a"] }));
		expect(useSidebarPrefs.getState().pinnedGroups).toEqual(["/work/kept"]);
		expect(useToastStore.getState().toasts).toContainEqual(
			expect.objectContaining({ variant: "error", title: translate("sidebar.pinFailed"), message: "disk full" }),
		);
	});

	it("keeps an earlier pin and reports a rename that the store refused to save", async () => {
		useSidebarPrefs.setState({ pinnedSessions: ["/s/kept.jsonl"], groupAliases: { "/work/a": "Frontend" } });
		set.mockRejectedValueOnce(new Error("EPERM"));

		await useSidebarPrefs.getState().setGroupAlias("/work/a", "Platform");

		expect(useSidebarPrefs.getState().groupAliases).toEqual({ "/work/a": "Frontend" });
		expect(useSidebarPrefs.getState().pinnedSessions).toEqual(["/s/kept.jsonl"]);
		expect(useToastStore.getState().toasts).toContainEqual(
			expect.objectContaining({
				variant: "error",
				title: translate("sidebar.renameFailed"),
				message: translate("errors.file.denied"),
			}),
		);
	});

	it("removes a registered project with its pin and alias, leaving other projects alone", async () => {
		await useSidebarPrefs.getState().addWorkspace("/work/empty");
		await useSidebarPrefs.getState().addWorkspace("/work/kept");
		await useSidebarPrefs.getState().toggleGroupPin("/work/empty");
		await useSidebarPrefs.getState().setGroupAlias("/work/empty", "Scratch");

		await useSidebarPrefs.getState().removeWorkspace("/work/empty");

		const state = useSidebarPrefs.getState();
		expect(state.registeredWorkspaces).toEqual(["/work/kept"]);
		expect(state.pinnedGroups).toEqual([]);
		expect(state.groupAliases).toEqual({});
		const persisted = set.mock.lastCall?.[1];
		useSidebarPrefs.getState().reset();
		get.mockResolvedValueOnce(persisted);
		await useSidebarPrefs.getState().hydrate();
		expect(useSidebarPrefs.getState().registeredWorkspaces).toEqual(["/work/kept"]);
	});

	it("ignores removal of a project that was never registered", async () => {
		await useSidebarPrefs.getState().removeWorkspace("/work/unknown");
		expect(set).not.toHaveBeenCalled();
	});

	it("rolls back a removal when the prefs write is rejected", async () => {
		await useSidebarPrefs.getState().addWorkspace("/work/empty");
		set.mockRejectedValueOnce(new Error("disk full"));

		await useSidebarPrefs.getState().removeWorkspace("/work/empty");

		expect(useSidebarPrefs.getState().registeredWorkspaces).toEqual(["/work/empty"]);
		expect(useToastStore.getState().toasts).toContainEqual(
			expect.objectContaining({ variant: "error", title: translate("sidebar.removeWorkspaceFailed") }),
		);
	});
});

describe("sidebar-prefs atomic patch & cross-window sync (UX-B01)", () => {
	it("routes mutations through patchSidebar, reconciles authoritative response, and syncs onSidebarPrefsChanged", async () => {
		const prevWindow = (globalThis as Record<string, unknown>).window;
		const changeListeners: Array<(blob: Record<string, unknown>) => void> = [];
		const unsubscribe = vi.fn();
		const patchSidebar = vi.fn(
			async (patch: Record<string, unknown>): Promise<Record<string, unknown>> => ({
				pinnedGroups: patch.op === "toggleGroupPin" ? ["/work/peer", String(patch.cwd)] : ["/work/peer"],
				pinnedSessions: [],
				groupAliases: { "/work/peer": "Peer Win" },
				workspaceLastUsed: patch.op === "touchWorkspace" ? { [String(patch.cwd)]: Number(patch.timestamp) } : {},
				registeredWorkspaces: patch.op === "addWorkspace" ? [String(patch.cwd)] : [],
				collapsedGroups: [],
				starredSessions: [],
				workspaceOrder: [],
				archivedWorkspaces: [],
				archivedSessions: [],
				workspaceColors: {},
			}),
		);
		const onSidebarPrefsChanged = vi.fn((cb: (blob: Record<string, unknown>) => void) => {
			changeListeners.push(cb);
			return unsubscribe;
		});
		const atomicGet = vi.fn(async () => ({
			pinnedGroups: ["/work/initial"],
			pinnedSessions: [],
			groupAliases: {},
			workspaceLastUsed: {},
		}));
		const atomicSet = vi.fn(async () => {});
		(globalThis as Record<string, unknown>).window = {
			omp: {
				prefs: {
					get: atomicGet,
					set: atomicSet,
					patchSidebar,
					onSidebarPrefsChanged,
				},
			},
		};

		try {
			await useSidebarPrefs.getState().hydrate();
			expect(onSidebarPrefsChanged).toHaveBeenCalledOnce();
			expect(useSidebarPrefs.getState().pinnedGroups).toEqual(["/work/initial"]);

			// Mutation uses atomic patchSidebar (never full-blob prefs.set) and merges peer window state.
			await useSidebarPrefs.getState().toggleGroupPin("/work/mine");
			expect(patchSidebar).toHaveBeenCalledWith({ op: "toggleGroupPin", cwd: "/work/mine" });
			expect(atomicSet).not.toHaveBeenCalled();
			expect(useSidebarPrefs.getState().pinnedGroups).toEqual(["/work/peer", "/work/mine"]);
			expect(useSidebarPrefs.getState().groupAliases).toEqual({ "/work/peer": "Peer Win" });

			// touchWorkspace sends an atomic touch patch without overwriting peer pins/aliases.
			await useSidebarPrefs.getState().touchWorkspace("/work/mine");
			expect(patchSidebar).toHaveBeenLastCalledWith({
				op: "touchWorkspace",
				cwd: "/work/mine",
				timestamp: expect.any(Number),
			});
			expect(useSidebarPrefs.getState().pinnedGroups).toEqual(["/work/peer"]);
			expect(useSidebarPrefs.getState().groupAliases).toEqual({ "/work/peer": "Peer Win" });

			// removeWorkspace removes an unregistered workspace that has an alias or pin (UX-B02 alignment).
			patchSidebar.mockResolvedValueOnce({
				pinnedGroups: [],
				pinnedSessions: [],
				groupAliases: {},
				workspaceLastUsed: {},
				registeredWorkspaces: [],
				collapsedGroups: [],
				starredSessions: [],
				workspaceOrder: [],
				archivedWorkspaces: [],
				archivedSessions: [],
				workspaceColors: {},
			});
			await useSidebarPrefs.getState().removeWorkspace("/work/peer");
			expect(patchSidebar).toHaveBeenLastCalledWith({ op: "removeWorkspace", cwd: "/work/peer" });
			expect(useSidebarPrefs.getState().pinnedGroups).toEqual([]);
			expect(useSidebarPrefs.getState().groupAliases).toEqual({});

			// External broadcast from main reconciles live store state immediately.
			for (const listener of changeListeners) {
				listener({
					pinnedGroups: ["/work/broadcast"],
					groupAliases: { "/work/broadcast": "From Window B" },
				});
			}
			expect(useSidebarPrefs.getState().pinnedGroups).toEqual(["/work/broadcast"]);
			expect(useSidebarPrefs.getState().groupAliases).toEqual({ "/work/broadcast": "From Window B" });

			// Rejected patchSidebar rolls back optimistic state and toasts an error.
			patchSidebar.mockRejectedValueOnce(new Error("disk full"));
			await useSidebarPrefs.getState().toggleGroupPin("/work/fail");
			expect(useSidebarPrefs.getState().pinnedGroups).toEqual(["/work/broadcast"]);
			expect(useToastStore.getState().toasts).toContainEqual(
				expect.objectContaining({ variant: "error", title: translate("sidebar.pinFailed") }),
			);

			// Reset tears down the sidebar change subscription.
			useSidebarPrefs.getState().reset();
			expect(unsubscribe).toHaveBeenCalledOnce();
		} finally {
			(globalThis as Record<string, unknown>).window = prevWindow;
		}
	});
});
