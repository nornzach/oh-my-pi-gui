import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentMessage, RpcCommand, RpcResponse } from "../../shared/rpc-types";
import { clearPastes, expandPasteMarkers, pasteMarkerText, storePaste } from "../lib/paste-blobs";
import { type ComposerStore, useComposerStore } from "./composer";
import { type MessagesStore, useMessagesStore } from "./messages";
import type { SessionStore } from "./session";
import {
	deleteSessionRuntime,
	sessionRuntimeStore,
	setFocusedSessionRuntime,
	withSessionRuntime,
} from "./session-runtime-context";
import { createTabRuntime, hasInFlightLongRpc, releaseTabPastes, replaceTabRuntime } from "./tab-runtime";
import { pushTabExtensionUiRequest } from "./tabs";
import type { ToolsStore } from "./tools";

beforeAll(() => {
	(globalThis as { window?: unknown }).window = {
		omp: {
			rpc: {
				commandForTab: vi.fn(
					async (_tabId: string, command: RpcCommand): Promise<RpcResponse> => ({
						type: "response",
						command: command.type,
						success: true,
						data: {},
					}),
				),
			},
		},
	};
});

afterEach(() => {
	vi.restoreAllMocks();
	deleteSessionRuntime("tab-a");
	deleteSessionRuntime("tab-b");
	setFocusedSessionRuntime(null);
	clearPastes();
});

function toolMessages(path: string, result: string): AgentMessage[] {
	return [
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "shared-id", name: "read", arguments: { path } }],
			timestamp: 1,
		},
		{
			role: "toolResult",
			toolCallId: "shared-id",
			toolName: "read",
			content: [{ type: "text", text: result }],
			isError: false,
			timestamp: 2,
		},
	];
}

describe("tab session runtimes", () => {
	it("keeps drafts, transcripts, and overlapping tool-call ids isolated per visible session", () => {
		createTabRuntime("tab-a");
		createTabRuntime("tab-b");
		const composerA = sessionRuntimeStore<ComposerStore>("tab-a", "composer")!;
		const composerB = sessionRuntimeStore<ComposerStore>("tab-b", "composer")!;
		const messagesA = sessionRuntimeStore<MessagesStore>("tab-a", "messages")!;
		const messagesB = sessionRuntimeStore<MessagesStore>("tab-b", "messages")!;
		const toolsA = sessionRuntimeStore<ToolsStore>("tab-a", "tools")!;
		const toolsB = sessionRuntimeStore<ToolsStore>("tab-b", "tools")!;

		composerA.getState().setDraft("draft A");
		composerB.getState().setDraft("draft B");
		messagesA.getState().appendMessage({ role: "user", content: "message A", timestamp: 1 });
		messagesB.getState().appendMessage({ role: "user", content: "message B", timestamp: 1 });
		toolsA.getState().hydrateMessages(toolMessages("/a", "result A"));
		toolsB.getState().hydrateMessages(toolMessages("/b", "result B"));

		expect(withSessionRuntime("tab-a", () => useComposerStore.getState().draft)).toBe("draft A");
		expect(withSessionRuntime("tab-b", () => useComposerStore.getState().draft)).toBe("draft B");
		expect(messagesA.getState().messages[0]?.content).toBe("message A");
		expect(messagesB.getState().messages[0]?.content).toBe("message B");
		expect(toolsA.getState().activeTools.get("shared-id")).toMatchObject({
			args: { path: "/a" },
			result: { content: [{ type: "text", text: "result A" }] },
		});
		expect(toolsB.getState().activeTools.get("shared-id")).toMatchObject({
			args: { path: "/b" },
			result: { content: [{ type: "text", text: "result B" }] },
		});
	});

	it("applies a background extension edit to its own draft and rejects edits from the previous session", async () => {
		vi.useFakeTimers();
		const events = new EventTarget();
		const dispatch = vi.stubGlobal("window", Object.assign(events, { omp: window.omp }));
		try {
			const rpc = vi.spyOn(window.omp.rpc, "commandForTab").mockClear();
			createTabRuntime("tab-a");
			createTabRuntime("tab-b");
			const background = sessionRuntimeStore<ComposerStore>("tab-a", "composer")!;
			const foreground = sessionRuntimeStore<ComposerStore>("tab-b", "composer")!;
			sessionRuntimeStore<SessionStore>("tab-a", "session")!.setState({ sessionId: "session-a", status: "ready" });
			sessionRuntimeStore<SessionStore>("tab-b", "session")!.setState({ sessionId: "session-b", status: "ready" });
			background.getState().setDraft("draft A");
			foreground.getState().setDraft("draft B");
			setFocusedSessionRuntime("tab-b");

			pushTabExtensionUiRequest("tab-a", {
				type: "extension_ui_request",
				id: "valid",
				method: "set_editor_text",
				operation: "insert",
				sessionId: "session-a",
				text: " + extension",
			});
			pushTabExtensionUiRequest("tab-a", {
				type: "extension_ui_request",
				id: "stale",
				method: "set_editor_text",
				operation: "replace",
				sessionId: "previous-session",
				text: "",
			});
			await vi.runOnlyPendingTimersAsync();

			expect(useComposerStore.getState().draft).toBe("draft B");
			setFocusedSessionRuntime("tab-a");
			expect(useComposerStore.getState().draft).toBe("draft A + extension");
			expect(rpc.mock.calls.filter(([, command]) => command.type === "sync_editor_draft")).toEqual([
				["tab-b", { type: "sync_editor_draft", sessionId: "session-b", text: "draft B" }, undefined],
				["tab-a", { type: "sync_editor_draft", sessionId: "session-a", text: "draft A + extension" }, undefined],
			]);
		} finally {
			dispatch.unstubAllGlobals();
			vi.useRealTimers();
		}
	});
});

describe("paste lifecycle", () => {
	it("drops a closed tab's paste blobs when no other runtime references them", () => {
		createTabRuntime("tab-a");
		const composer = sessionRuntimeStore<ComposerStore>("tab-a", "composer")!;
		const blob = storePaste("alpha\nbravo");
		const marker = pasteMarkerText(blob.id, blob.content);
		composer.getState().setDraft(marker);

		releaseTabPastes("tab-a");

		expect(expandPasteMarkers(marker)).toBe(marker);
	});

	it("keeps a paste blob until every referencing runtime releases it", () => {
		createTabRuntime("tab-a");
		createTabRuntime("tab-b");
		const composerA = sessionRuntimeStore<ComposerStore>("tab-a", "composer")!;
		const composerB = sessionRuntimeStore<ComposerStore>("tab-b", "composer")!;
		const blob = storePaste("shared paste");
		const marker = pasteMarkerText(blob.id, blob.content);
		composerA.getState().setDraft(marker);
		composerB.getState().setDraft(marker);

		releaseTabPastes("tab-a");
		deleteSessionRuntime("tab-a");
		expect(expandPasteMarkers(marker)).toBe("shared paste");
		releaseTabPastes("tab-b");
		expect(expandPasteMarkers(marker)).toBe(marker);
	});

	it("drops blobs whose markers were manually removed from every draft", () => {
		createTabRuntime("tab-a");
		const composer = sessionRuntimeStore<ComposerStore>("tab-a", "composer")!;
		const blob = storePaste("manually removed");
		const marker = pasteMarkerText(blob.id, blob.content);
		composer.getState().setDraft(marker);
		composer.getState().setDraft("marker removed");

		releaseTabPastes("tab-a");

		expect(expandPasteMarkers(marker)).toBe(marker);
	});

	it("preserves paste blobs when a recovering runtime keeps its composer", () => {
		const runtime = createTabRuntime("tab-a");
		runtime.recovering = true;
		const composer = sessionRuntimeStore<ComposerStore>("tab-a", "composer")!;
		const blob = storePaste("recoverable paste");
		const marker = pasteMarkerText(blob.id, blob.content);
		composer.getState().setDraft(marker);

		replaceTabRuntime("tab-a");

		expect(expandPasteMarkers(marker)).toBe("recoverable paste");
	});
});

describe("scoped store subscribe", () => {
	it("follows focus switches silently — no synthetic cross-store call, no stale-store leak", () => {
		createTabRuntime("tab-a");
		createTabRuntime("tab-b");
		setFocusedSessionRuntime("tab-a");
		const seen: string[] = [];
		const unsubscribe = useMessagesStore.subscribe(state => {
			const last = state.lastAppended[0];
			if (last) seen.push(String(last.content));
		});

		// A focus switch must NOT synthesize a (newState, oldState) listener
		// call — diffing subscribers (voice auto-speak) would read the newly
		// focused tab's history as a fresh transition.
		setFocusedSessionRuntime("tab-b");
		expect(seen).toEqual([]);

		// Updates from the newly focused store flow...
		sessionRuntimeStore<MessagesStore>("tab-b", "messages")!
			.getState()
			.appendMessage({ role: "user", content: "b-1", timestamp: 1 });
		expect(seen).toEqual(["b-1"]);

		// ...while the abandoned store no longer reaches the listener.
		sessionRuntimeStore<MessagesStore>("tab-a", "messages")!
			.getState()
			.appendMessage({ role: "user", content: "a-1", timestamp: 2 });
		expect(seen).toEqual(["b-1"]);

		// Cleanup detaches from whichever store is currently followed.
		unsubscribe();
		sessionRuntimeStore<MessagesStore>("tab-b", "messages")!
			.getState()
			.appendMessage({ role: "user", content: "b-2", timestamp: 3 });
		expect(seen).toEqual(["b-1"]);
	});
});

it("rejects late snapshots after an in-place session replacement and tab closure", async () => {
	const runtime = createTabRuntime("tab-a");
	const state = sessionRuntimeStore<SessionStore>("tab-a", "session")!;
	state.setState({ sessionId: "old-session" });
	const first = Promise.withResolvers<RpcResponse>();
	const second = Promise.withResolvers<RpcResponse>();
	const spy = vi
		.spyOn(window.omp.rpc, "commandForTab")
		.mockReturnValueOnce(first.promise)
		.mockReturnValueOnce(second.promise);
	try {
		const old = runtime.command({ type: "get_settings" });
		state.setState({ sessionId: "replacement" });
		first.resolve({ type: "response", command: "get_settings", success: true, data: { values: { old: true } } });
		expect(await old).toMatchObject({ success: false });
		const closing = runtime.command({ type: "get_state" });
		deleteSessionRuntime("tab-a");
		second.resolve({ type: "response", command: "get_state", success: true, data: {} });
		expect(await closing).toMatchObject({ success: false });
		expect(state.getState().sessionId).toBe("replacement");
	} finally {
		spy.mockRestore();
	}
});

it("does not deliver an old view's command to the replacement session", async () => {
	const old = createTabRuntime("tab-a");
	const replacement = replaceTabRuntime("tab-a");
	let enabled = false;
	vi.spyOn(window.omp.rpc, "commandForTab").mockImplementation(async (_tabId, command) => {
		if (command.type === "set_setting") enabled = command.value === true;
		return { type: "response", command: command.type, success: true, data: {} };
	});

	expect(await old.command({ type: "set_setting", path: "compaction.enabled", value: true })).toMatchObject({
		success: false,
	});
	expect(enabled).toBe(false);
	expect(await replacement.command({ type: "set_setting", path: "compaction.enabled", value: true })).toMatchObject({
		success: true,
	});
	expect(enabled).toBe(true);
});

it("preserves a committed session change acknowledgement when its metadata arrives before the response", async () => {
	const runtime = createTabRuntime("tab-a");
	vi.spyOn(window.omp.rpc, "commandForTab").mockImplementation(async (_tabId, command) => {
		if (command.type === "new_session") {
			replaceTabRuntime("tab-a");
			sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({ sessionId: "committed-session" });
		}
		return { type: "response", command: command.type, success: true, data: { cancelled: false } };
	});

	expect(await runtime.command({ type: "new_session" })).toMatchObject({ success: true, data: { cancelled: false } });
	expect(sessionRuntimeStore<SessionStore>("tab-a", "session")?.getState().sessionId).toBe("committed-session");
});

it("shows a compacting request as manual maintenance until its response arrives", async () => {
	const runtime = createTabRuntime("tab-a");
	const session = sessionRuntimeStore<SessionStore>("tab-a", "session");
	const response = Promise.withResolvers<RpcResponse>();
	vi.spyOn(window.omp.rpc, "commandForTab").mockImplementationOnce(() => response.promise);

	const approval = runtime.command({ type: "plan_approval", approved: true, option: "compact" });
	expect(session?.getState().manualMaintenance?.kind).toBe("compact");
	// An approval that only starts the plan is not maintenance, and leaves the marker alone.
	await runtime.command({ type: "plan_approval", approved: true, option: "execute" });
	expect(session?.getState().manualMaintenance?.kind).toBe("compact");

	response.resolve({ type: "response", command: "plan_approval", success: true, data: {} });
	await approval;
	expect(session?.getState().manualMaintenance).toBeNull();
});

it("treats plan_approval and session-changing slash prompts as session-changing and preserves local slash ACKs", async () => {
	const runtime = createTabRuntime("tab-a");
	const session = sessionRuntimeStore<SessionStore>("tab-a", "session")!;
	session.setState({ sessionId: "session-1" });

	vi.spyOn(window.omp.rpc, "commandForTab").mockImplementation(async (_tabId, command) => {
		if (command.type === "plan_approval") {
			replaceTabRuntime("tab-a");
			sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({ sessionId: "session-2" });
			return { type: "response", command: "plan_approval", success: true, data: { approved: true } };
		}
		if (command.type === "prompt" && command.message === "/handoff") {
			replaceTabRuntime("tab-a");
			sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({ sessionId: "session-3" });
			return { type: "response", command: "prompt", success: true, data: { agentInvoked: false } };
		}
		if (command.type === "prompt" && command.message === "/wt feat") {
			// Live runtime stayed intact, only sessionId rotated during local slash execution.
			sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({ sessionId: "session-4" });
			return { type: "response", command: "prompt", success: true, data: { agentInvoked: false } };
		}
		return { type: "response", command: command.type, success: true, data: {} };
	});

	expect(await runtime.command({ type: "plan_approval", approved: true, option: "compact" })).toMatchObject({
		success: true,
		data: { approved: true },
	});

	const runtime2 = createTabRuntime("tab-a");
	expect(await runtime2.command({ type: "prompt", message: "/handoff" })).toMatchObject({
		success: true,
		data: { agentInvoked: false },
	});

	const runtime3 = createTabRuntime("tab-a");
	sessionRuntimeStore<SessionStore>("tab-a", "session")!.setState({ sessionId: "session-3" });
	expect(await runtime3.command({ type: "prompt", message: "/wt feat" })).toMatchObject({
		success: true,
		data: { agentInvoked: false },
	});
});

it("tracks per-tab in-flight long RPCs and clears cleanly on settle or runtime replacement", async () => {
	const runtime = createTabRuntime("tab-a");
	expect(hasInFlightLongRpc("tab-a")).toBe(false);
	expect(hasInFlightLongRpc(null)).toBe(false);

	const longGate = Promise.withResolvers<RpcResponse>();
	const shortGate = Promise.withResolvers<RpcResponse>();
	const spy = vi
		.spyOn(window.omp.rpc, "commandForTab")
		.mockReturnValueOnce(shortGate.promise)
		.mockReturnValueOnce(longGate.promise);

	try {
		// Short RPC (< 60s timeout) does not trip long-RPC tracking.
		const shortReq = runtime.command({ type: "get_state" });
		expect(hasInFlightLongRpc("tab-a")).toBe(false);
		shortGate.resolve({ type: "response", command: "get_state", success: true, data: {} });
		await shortReq;

		// Heavy RPC (worktree_create -> 300s) marks tab busy until it settles.
		const longReq = runtime.command({ type: "worktree_create", name: "feat" });
		expect(hasInFlightLongRpc("tab-a")).toBe(true);
		longGate.resolve({ type: "response", command: "worktree_create", success: true, data: {} });
		await longReq;
		expect(hasInFlightLongRpc("tab-a")).toBe(false);

		// Replacing the runtime immediately clears the old runtime's long RPC count and
		// prevents a late settle from decrementing the replacement runtime's counter.
		const staleGate = Promise.withResolvers<RpcResponse>();
		const freshGate = Promise.withResolvers<RpcResponse>();
		spy.mockReturnValueOnce(staleGate.promise).mockReturnValueOnce(freshGate.promise);

		const staleReq = runtime.command({ type: "compact" });
		expect(hasInFlightLongRpc("tab-a")).toBe(true);

		const replacement = replaceTabRuntime("tab-a");
		expect(hasInFlightLongRpc("tab-a")).toBe(false);

		const freshReq = replacement.command({ type: "worktree_remove", path: "/tmp/wt" });
		expect(hasInFlightLongRpc("tab-a")).toBe(true);

		staleGate.resolve({ type: "response", command: "compact", success: true, data: {} });
		await staleReq;
		expect(hasInFlightLongRpc("tab-a")).toBe(true);

		freshGate.resolve({ type: "response", command: "worktree_remove", success: true, data: {} });
		await freshReq;
		expect(hasInFlightLongRpc("tab-a")).toBe(false);
	} finally {
		spy.mockRestore();
	}
});
