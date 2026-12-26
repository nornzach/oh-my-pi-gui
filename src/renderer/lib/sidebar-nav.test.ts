import { describe, expect, it } from "vitest";
import { DEFAULT_PINNED_NAV_IDS, pinNavItemId, resolveSidebarNavigation, unpinNavItemId } from "./sidebar-nav";

const ALL_ITEMS = [
	{ id: "commands" },
	{ id: "search" },
	{ id: "agents" },
	{ id: "bots" },
	{ id: "memory" },
	{ id: "plugins" },
	{ id: "pull-requests" },
	{ id: "scheduled-tasks" },
	{ id: "capabilities" },
	{ id: "providers" },
	{ id: "usage" },
	{ id: "stats" },
	{ id: "hotkeys" },
	{ id: "feedback" },
];
const VALID_IDS = new Set(ALL_ITEMS.map(item => item.id));

describe("sidebar-nav", () => {
	it("uses the built-in primary/secondary split when no custom pin list is saved", () => {
		const { primary, secondary } = resolveSidebarNavigation(ALL_ITEMS, null);
		expect(primary.map(i => i.id)).toEqual([...DEFAULT_PINNED_NAV_IDS]);
		expect(secondary.map(i => i.id)).toEqual([
			"agents",
			"memory",
			"plugins",
			"pull-requests",
			"capabilities",
			"providers",
			"usage",
			"stats",
			"hotkeys",
			"feedback",
		]);
	});

	it("pins an item from More into the primary list at the end or before a target item (#67)", () => {
		const appended = pinNavItemId(null, "providers", VALID_IDS);
		expect(appended.at(-1)).toBe("providers");
		const inserted = pinNavItemId(null, "stats", VALID_IDS, "search");
		expect(inserted.indexOf("stats")).toBe(1);
		expect(inserted.indexOf("search")).toBe(2);

		const { primary, secondary } = resolveSidebarNavigation(ALL_ITEMS, inserted);
		expect(primary.map(i => i.id)).toEqual(inserted);
		expect(secondary.map(i => i.id)).not.toContain("stats");
	});

	it("reorders already-pinned items and unpins items back to More", () => {
		const reordered = pinNavItemId(["commands", "search", "agents"], "agents", VALID_IDS, "commands");
		expect(reordered).toEqual(["agents", "commands", "search"]);

		const unpinned = unpinNavItemId(reordered, "commands", VALID_IDS);
		expect(unpinned).toEqual(["agents", "search"]);
		const { secondary } = resolveSidebarNavigation(ALL_ITEMS, unpinned);
		expect(secondary.map(i => i.id)).toContain("commands");
	});

	it("supports before and after placement when dragging items (#135)", () => {
		const initial = ["commands", "search", "agents"];

		// Dragging A onto B with "after" places A directly after B -> [B, A, C].
		expect(pinNavItemId(initial, "commands", VALID_IDS, "search", "after")).toEqual(["search", "commands", "agents"]);
		// Dragging A onto C with "after" places A at the end -> [B, C, A].
		expect(pinNavItemId(initial, "commands", VALID_IDS, "agents", "after")).toEqual(["search", "agents", "commands"]);
		// Dragging C onto A with "before" or "after".
		expect(pinNavItemId(initial, "agents", VALID_IDS, "commands", "before")).toEqual([
			"agents",
			"commands",
			"search",
		]);
		expect(pinNavItemId(initial, "agents", VALID_IDS, "commands", "after")).toEqual(["commands", "agents", "search"]);
		// No-op seams leave order untouched.
		expect(pinNavItemId(initial, "commands", VALID_IDS, "search", "before")).toEqual(initial);
		expect(pinNavItemId(initial, "agents", VALID_IDS, "search", "after")).toEqual(initial);
		expect(pinNavItemId(initial, "commands", VALID_IDS, "commands", "after")).toEqual(initial);
		// Dragging an unpinned item from More inserts before or after the target.
		expect(pinNavItemId(initial, "providers", VALID_IDS, "search", "after")).toEqual([
			"commands",
			"search",
			"providers",
			"agents",
		]);
		expect(pinNavItemId(initial, "providers", VALID_IDS, "commands", "before")).toEqual([
			"providers",
			"commands",
			"search",
			"agents",
		]);
	});

	it("ignores unknown ids persisted from older or newer builds", () => {
		const { primary } = resolveSidebarNavigation(ALL_ITEMS, ["commands", "nonexistent", "providers", "commands"]);
		expect(primary.map(i => i.id)).toEqual(["commands", "providers"]);
	});
});
