/**
 * Lightweight attention-count mirror for the coding workspace chrome (`App.tsx`
 * and `Sidebar.tsx`). Decouples the main window's eager startup bundle from the
 * full 6,400-line `stores/bot-host.ts` runtime until the user opens Bots or
 * idle preloading hydrates the bot host store.
 */

import { create } from "zustand";

interface BotAttentionState {
	totalAttention: number;
	activeBotTitle: string | null;
	setTotalAttention: (count: number) => void;
	setActiveBotTitle: (title: string | null) => void;
}

export const useBotAttentionStore = create<BotAttentionState>(set => ({
	totalAttention: 0,
	activeBotTitle: null,
	setTotalAttention: count => set(state => (state.totalAttention === count ? state : { totalAttention: count })),
	setActiveBotTitle: title => set(state => (state.activeBotTitle === title ? state : { activeBotTitle: title })),
}));
