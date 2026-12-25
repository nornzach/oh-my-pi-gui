/**
 * App-wide notification inbox store: captures background tab completions,
 * errors, pending approvals, and cost/quota threshold alerts alongside
 * scheduled-task notices shown in NotificationBell.
 */
import { create } from "zustand";
import { useTabsStore } from "./tabs";
import { useUiStore } from "./ui";

export type AppNotificationKind = "cost" | "quota" | "turn" | "error" | "approval" | "info";
export type AppNotificationTone = "done" | "warning" | "error" | "info";

export interface AppNotification {
	id: string;
	kind: AppNotificationKind;
	tone: AppNotificationTone;
	title: string;
	body?: string;
	createdAt: number;
	read: boolean;
	tabId?: string;
	openUsage?: boolean;
}

const MAX_ITEMS = 100;
let seq = 0;

interface NotificationsState {
	items: AppNotification[];
	push: (input: Omit<AppNotification, "id" | "createdAt" | "read"> & { id?: string; createdAt?: number }) => string;
	markRead: (id: string) => void;
	markAllRead: () => void;
	clearAll: () => void;
	openNotification: (item: AppNotification) => void;
	reset: () => void;
}

export const useNotificationsStore = create<NotificationsState>()((set, get) => ({
	items: [],
	push: input => {
		const id = input.id ?? `notif-${Date.now()}-${++seq}`;
		const entry: AppNotification = {
			...input,
			id,
			createdAt: input.createdAt ?? Date.now(),
			read: false,
		};
		set(state => ({
			items: [entry, ...state.items.filter(existing => existing.id !== id)].slice(0, MAX_ITEMS),
		}));
		return id;
	},
	markRead: id =>
		set(state => ({
			items: state.items.map(item => (item.id === id ? { ...item, read: true } : item)),
		})),
	markAllRead: () =>
		set(state => ({
			items: state.items.map(item => (item.read ? item : { ...item, read: true })),
		})),
	clearAll: () => set({ items: [] }),
	openNotification: item => {
		get().markRead(item.id);
		if (item.openUsage) {
			useUiStore.getState().openUsage();
			return;
		}
		if (item.tabId) {
			const tabs = useTabsStore.getState();
			if (tabs.tabs.some(tab => tab.id === item.tabId)) {
				void tabs.switchTab(item.tabId).catch(() => {});
				useUiStore.getState().returnToConversation();
			}
		}
	},
	reset: () => set({ items: [] }),
}));
