import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalBotStore } from "./store";

const stores: LocalBotStore[] = [];

function createMemoryStore(): LocalBotStore {
	const store = new LocalBotStore(":memory:");
	stores.push(store);
	return store;
}

afterEach(() => {
	while (stores.length > 0) {
		stores.pop()?.close();
	}
});

describe("LocalBotStore", () => {
	it("auto-bootstraps a Chief bot once and preserves it on subsequent calls", () => {
		const store = createMemoryStore();
		const workRoot = path.join(os.tmpdir(), "omp-local-bot-test");

		const chief = store.ensureChiefBot(workRoot);
		expect(chief.isMain).toBe(true);
		expect(chief.name).toBe("Chief");
		expect(chief.avatarShape).toBe("squircle");
		expect(chief.pinned).toBe(true);

		const messages = store.listMessages(chief.id);
		expect(messages).toHaveLength(1);
		expect(messages[0]?.role).toBe("assistant");

		const second = store.ensureChiefBot(workRoot);
		expect(second.id).toBe(chief.id);
		expect(store.listBots()).toHaveLength(1);
	});

	it("groups messages by run start time so queued replies follow their turn", async () => {
		const store = createMemoryStore();
		const bot = store.createBot({ name: "Worker", avatar: "WK" });
		const run1 = store.createRun(bot.id, "message");
		await new Promise(resolve => setTimeout(resolve, 5));
		const run2 = store.createRun(bot.id, "message");

		store.addMessage(bot.id, "user", "First question", run1.id, { source: "chat" });
		store.addMessage(bot.id, "user", "Second question", run2.id, { source: "chat" });
		store.addMessage(bot.id, "assistant", "First answer", run1.id, { source: "chat" });
		store.addMessage(bot.id, "assistant", "Second answer", run2.id, { source: "chat" });

		const ordered = store.listMessages(bot.id);
		expect(ordered.map(m => m.content)).toEqual([
			"First question",
			"First answer",
			"Second question",
			"Second answer",
		]);
	});

	it("stores tool steps, groups, and sequential #W delegations", () => {
		const store = createMemoryStore();
		const chief = store.createBot({ name: "Chief", isMain: true });
		const researcher = store.createBot({ name: "Researcher" });
		const run = store.createRun(chief.id, "message");

		const step = store.createToolStep(chief.id, run.id, "read", { path: "README.md" });
		expect(step.state).toBe("running");
		const finished = store.finishToolStep(step.id, true, "Read 24 lines");
		expect(finished?.state).toBe("succeeded");
		expect(finished?.outputPreview).toBe("Read 24 lines");

		const group = store.createGroup({
			name: "Core Squad",
			notice: "Release planning",
			memberIds: [chief.id, researcher.id],
			adminBotId: chief.id,
			mode: "admin",
		});
		expect(store.listGroups().map(g => g.id)).toContain(group.id);
		store.addGroupMessage(group.id, "user", null, "@Researcher check logs", [researcher.id], "invite");
		expect(store.listGroupMessages(group.id)).toHaveLength(1);

		const d1 = store.createDelegation(chief.id, researcher.id, "Inspect logs");
		const d2 = store.createDelegation(chief.id, researcher.id, "Draft notes");
		expect(d1.workRef).toBe("W1");
		expect(d2.workRef).toBe("W2");
		const done = store.updateDelegation(d1.id, { state: "done", result: "Logs clean" });
		expect(done?.state).toBe("done");
		expect(done?.result).toBe("Logs clean");
	});

	it("cleans session_file settings on bot/group delete, reconciles adminBotId, and enforces bounded listGroupMessages (R8)", () => {
		const store = createMemoryStore();
		const chief = store.createBot({ name: "Chief", isMain: true });
		const ops = store.createBot({ name: "Ops" });
		const group = store.createGroup({
			name: "Squad",
			memberIds: [chief.id, ops.id],
			adminBotId: ops.id,
			mode: "admin",
		});

		store.setSetting(`session_file:${ops.id}:chat`, "/tmp/ops-chat.jsonl");
		store.setSetting(`session_file:${chief.id}:group:${group.id}`, "/tmp/chief-group.jsonl");

		// Removing adminBotId from memberIds via updateGroup reconciles adminBotId to remaining member.
		const updatedGroup = store.updateGroup(group.id, { memberIds: [chief.id] });
		expect(updatedGroup?.adminBotId).toBe(chief.id);

		// Deleting a bot cleans its session_file:* keys.
		store.deleteBot(ops.id);
		expect(store.getSetting(`session_file:${ops.id}:chat`)).toBeNull();

		// listGroupMessages without groupId respects small limit instead of returning 30.
		for (let i = 0; i < 6; i += 1) {
			store.addGroupMessage(group.id, "user", null, `msg-${i}`);
		}
		expect(store.listGroupMessages(undefined, 3)).toHaveLength(3);

		// Deleting a group cleans session_file:*:group:<id>.
		store.deleteGroup(group.id);
		expect(store.getSetting(`session_file:${chief.id}:group:${group.id}`)).toBeNull();
	});
});
