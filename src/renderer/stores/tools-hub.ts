import { create } from "zustand";
import { describeError } from "../lib/errors";
import { translate } from "../lib/i18n";
import { optimisticWrite } from "../lib/optimistic";
import { toast } from "./toast";

const PREFS_KEY = "toolsHub";
const MAX_RECENT = 12;

interface ToolsHubPrefsBlob {
	pinnedIds?: string[];
	recentIds?: string[];
}

interface ToolsHubStore {
	pinnedIds: string[];
	recentIds: string[];
	hydrated: boolean;
	hydrate: () => Promise<void>;
	togglePin: (id: string) => Promise<void>;
	recordOpen: (id: string) => void;
	reset: () => void;
}

function sanitizeIds(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))];
}

function prefsBlob(state: ToolsHubStore): ToolsHubPrefsBlob {
	return {
		pinnedIds: state.pinnedIds,
		recentIds: state.recentIds,
	};
}

async function writePrefs(get: () => ToolsHubStore): Promise<{ success: boolean; error?: string }> {
	try {
		await window.omp.prefs.set(PREFS_KEY, prefsBlob(get()));
		return { success: true };
	} catch (cause) {
		return { success: false, error: describeError(cause) };
	}
}

export const useToolsHubStore = create<ToolsHubStore>()((set, get) => ({
	pinnedIds: [],
	recentIds: [],
	hydrated: false,
	hydrate: async () => {
		if (get().hydrated) return;
		try {
			const blob = (await window.omp.prefs.get(PREFS_KEY)) as ToolsHubPrefsBlob | null | undefined;
			set({
				pinnedIds: sanitizeIds(blob?.pinnedIds),
				recentIds: sanitizeIds(blob?.recentIds).slice(0, MAX_RECENT),
				hydrated: true,
			});
		} catch {
			set({ hydrated: true });
		}
	},
	togglePin: id =>
		optimisticWrite({
			store: { getState: get, setState: set },
			mutate: state => ({
				pinnedIds: state.pinnedIds.includes(id)
					? state.pinnedIds.filter(item => item !== id)
					: [...state.pinnedIds, id],
			}),
			persist: () => writePrefs(get),
			onFailure: message => toast({ variant: "error", title: translate("toolsHub.pinFailed"), message }),
		}),
	recordOpen: id => {
		const recentIds = [id, ...get().recentIds.filter(item => item !== id)].slice(0, MAX_RECENT);
		set({ recentIds });
		void writePrefs(get);
	},
	reset: () => set({ pinnedIds: [], recentIds: [], hydrated: false }),
}));
