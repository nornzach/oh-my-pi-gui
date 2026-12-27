/**
 * Contract tests for composer submission policy (lib/composer-submit):
 * typed slash commands always route through the prompt RPC (the server
 * parses them even mid-stream; steer/followUp would inject the text as a
 * user steer), session-replacing commands (/new, /clear) are blocked while
 * a turn runs instead of silently killing it, and local-only resolutions
 * (agentInvoked:false, no agent events) trigger a rehydrate so the
 * transcript/context bar reflect the mutation.
 */

import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { AvailableCommand, RpcResponse } from "../../shared/rpc-types";
import { useSessionStore } from "../stores/session";
import { useSettingsStore } from "../stores/settings";
import { useToastStore } from "../stores/toast";
import { useUiStore } from "../stores/ui";
import { planComposerSubmit, settleComposerResponse } from "./composer-submit";

function success(data: unknown): RpcResponse {
	return { type: "response", command: "test", success: true, data };
}

interface MockOmp {
	rpc: {
		prompt: Mock<(message: string, images?: unknown[]) => Promise<RpcResponse>>;
		compact: Mock<() => Promise<RpcResponse>>;
		steer: Mock<(message: string, images?: unknown[]) => Promise<RpcResponse>>;
		followUp: Mock<(message: string, images?: unknown[]) => Promise<RpcResponse>>;
		resume: Mock<() => Promise<RpcResponse>>;
		dropSession: Mock<() => Promise<RpcResponse>>;
		guidedGoal: Mock<(initial?: string) => Promise<RpcResponse>>;
		setAgentsPaused: Mock<(enabled: boolean) => Promise<RpcResponse>>;
		tan: Mock<(work: string) => Promise<RpcResponse>>;
		omfg: Mock<(complaint: string) => Promise<RpcResponse>>;
		collabStart: Mock<(relay?: string, view?: boolean) => Promise<RpcResponse>>;
		getState: Mock<() => Promise<RpcResponse>>;
		getTranscript: Mock<() => Promise<RpcResponse>>;
		getSubagents: Mock<() => Promise<RpcResponse>>;
		setSubagentSubscription: Mock<(level: string) => Promise<RpcResponse>>;
		setSetting: Mock<(key: string, value: unknown, scope?: string) => Promise<RpcResponse>>;
	};
	app: { quit: Mock<() => void> };
	sessions: { consumePendingOpen: Mock<() => Promise<unknown>> };
}

function installMockOmp(): MockOmp {
	const omp: MockOmp = {
		rpc: {
			prompt: vi.fn(async () => success({})),
			compact: vi.fn(async () => ({ ...success({}), command: "compact" })),
			steer: vi.fn(async () => success({})),
			followUp: vi.fn(async () => success({})),
			resume: vi.fn(async () => success({})),
			dropSession: vi.fn(async () => success({ cancelled: false })),
			guidedGoal: vi.fn(async () => success({ started: true })),
			setAgentsPaused: vi.fn(async enabled => success({ paused: enabled, pausedAt: enabled ? 123 : undefined })),
			tan: vi.fn(async () => success({ jobId: "job-1" })),
			omfg: vi.fn(async () => success({ state: "saved", savedPath: "/tmp/rule.md" })),
			collabStart: vi.fn(async () => success({ role: "host", readOnly: false, participants: [] })),
			getState: vi.fn(async () =>
				success({
					sessionId: "s1",
					sessionName: null,
					sessionFile: null,
					cwd: "/tmp",
					isStreaming: false,
					isCompacting: false,
					contextUsage: null,
					messageCount: 0,
					queuedMessageCount: 0,
					planModeEnabled: false,
					todoPhases: [],
				}),
			),
			getTranscript: vi.fn(async () => success({ messages: [] })),
			getSubagents: vi.fn(async () => success({ subagents: [] })),
			setSubagentSubscription: vi.fn(async () => success({})),
			setSetting: vi.fn(async (_key: string, value: unknown) => success({ value })),
		},
		sessions: { consumePendingOpen: vi.fn(async () => null) },
		app: { quit: vi.fn() },
	};
	(globalThis as Record<string, unknown>).window = { omp, confirm: vi.fn(() => true), close: vi.fn() };
	return omp;
}

afterEach(() => {
	vi.restoreAllMocks();
	delete (globalThis as Record<string, unknown>).window;
	useToastStore.setState({ toasts: [] });
	useUiStore.setState({
		settingsOpen: false,
		copySelectorOpen: false,
		btwRequest: null,
		collabOpen: false,
		shareSessionOpen: false,
		liveOpen: false,
	});
	useSessionStore.setState({ agentsPaused: false, agentsPausedAt: null });
});

const guiOnly = (name: string): AvailableCommand => ({
	name,
	description: name,
	source: "builtin",
	textModeExecutable: false,
});
describe("planComposerSubmit", () => {
	it.each([false, true])("routes a ? shortcut to BTW while streaming=%s", isStreaming => {
		const omp = installMockOmp();
		const result = planComposerSubmit({
			message: "  ?why did this fail?",
			wireMessage: '?why did this fail? @"source file.ts"',
			images: [],
			isStreaming,
			mode: "followUp",
			commands: [],
		});

		expect(result).toEqual({ kind: "btw", question: 'why did this fail? @"source file.ts"' });
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
		expect(omp.rpc.steer).not.toHaveBeenCalled();
		expect(omp.rpc.followUp).not.toHaveBeenCalled();
	});

	it("keeps a bare ? draft out of the main conversation", () => {
		installMockOmp();
		expect(
			planComposerSubmit({
				message: "?",
				images: [],
				isStreaming: true,
				mode: "steer",
				commands: [],
			}),
		).toEqual({ kind: "blocked" });
	});

	it("typed share still requires a desktop preview when Core can upload directly or discovery is pending", () => {
		const omp = installMockOmp();
		for (const commands of [[{ ...guiOnly("share"), textModeExecutable: true }], []]) {
			useUiStore.setState({ shareSessionOpen: false });
			const submit = planComposerSubmit({
				message: "/share",
				images: [],
				isStreaming: false,
				mode: "prompt",
				commands,
			});
			expect(submit.kind).toBe("handled");
			expect(useUiStore.getState().shareSessionOpen).toBe(true);
		}
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("text-capable voice and side-question commands open their explicit start surfaces", () => {
		const omp = installMockOmp();
		planComposerSubmit({
			message: "/live",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [{ ...guiOnly("live"), textModeExecutable: true }],
		});
		expect(useUiStore.getState().liveOpen).toBe(true);
		planComposerSubmit({
			message: "/btw local question",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [{ ...guiOnly("btw"), textModeExecutable: true }],
		});
		expect(useUiStore.getState().btwRequest).toBe("local question");
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("opens the side-questions drawer for a bare /btw", () => {
		const omp = installMockOmp();
		useUiStore.setState({ panelTab: "diff", panelVisible: false });
		const submit = planComposerSubmit({
			message: "/btw",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [{ ...guiOnly("btw"), textModeExecutable: true }],
		});

		expect(submit.kind).toBe("handled");
		expect(useUiStore.getState().panelTab).toBe("btw");
		expect(useUiStore.getState().panelVisible).toBe(true);
		expect(useUiStore.getState().btwRequest).toBeNull();
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("routes typed /compact through its long-running RPC instead of the 8s prompt path", async () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/compact",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(submit.kind).toBe("compact");
		if (submit.kind !== "compact") return;
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
		await submit.request();
		expect(omp.rpc.compact).toHaveBeenCalledOnce();
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("routes /compact through its dedicated RPC even while streaming — never steer/followUp", async () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/compact",
			images: [],
			isStreaming: true,
			mode: "steer",
			commands: [],
		});
		expect(submit.kind).toBe("compact");
		if (submit.kind !== "compact") return;
		await submit.request();
		expect(omp.rpc.compact).toHaveBeenCalledOnce();
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
		expect(omp.rpc.steer).not.toHaveBeenCalled();
		expect(omp.rpc.followUp).not.toHaveBeenCalled();
	});

	it("routes plain text through steer (or followUp) while streaming", async () => {
		const omp = installMockOmp();
		const steerSubmit = planComposerSubmit({
			message: "hello",
			images: [],
			isStreaming: true,
			mode: "steer",
			commands: [],
		});
		if (steerSubmit.kind !== "send") throw new Error("expected send");
		await steerSubmit.request();
		expect(omp.rpc.steer).toHaveBeenCalledWith("hello", []);
		expect(omp.rpc.prompt).not.toHaveBeenCalled();

		const followUpSubmit = planComposerSubmit({
			message: "again",
			images: [],
			isStreaming: true,
			mode: "followUp",
			commands: [],
		});
		if (followUpSubmit.kind !== "send") throw new Error("expected send");
		await followUpSubmit.request();
		expect(omp.rpc.followUp).toHaveBeenCalledWith("again", []);
	});

	it("routes mid-stream plain messages to aside when steeringTarget is aside, except followUp", async () => {
		const omp = installMockOmp();
		const btwAside = vi.fn(async () => ({ type: "response" as const, command: "btw_aside", success: true as const }));
		const asideSubmit = planComposerSubmit({
			message: "quick question",
			images: [],
			isStreaming: true,
			mode: "steer",
			steeringTarget: "aside",
			commands: [],
			rpc: { ...omp.rpc, btwAside },
		});
		expect(asideSubmit.kind).toBe("aside");
		if (asideSubmit.kind !== "aside") return;
		await asideSubmit.request();
		expect(btwAside).toHaveBeenCalledWith("quick question", []);

		// Explicit follow-up queue still goes to followUp even when steeringTarget is aside.
		const followUpSubmit = planComposerSubmit({
			message: "after this",
			images: [],
			isStreaming: true,
			mode: "followUp",
			steeringTarget: "aside",
			commands: [],
			rpc: { ...omp.rpc, btwAside },
		});
		expect(followUpSubmit.kind).toBe("send");
		if (followUpSubmit.kind !== "send") return;
		await followUpSubmit.request();
		expect(omp.rpc.followUp).toHaveBeenCalledWith("after this", []);

		// Attached audio bypasses aside (side turns cannot hear audio) and forwards audios to steer/prompt.
		const audio = { type: "audio" as const, data: "UklGRg==", mimeType: "audio/wav" };
		const audioSteerSubmit = planComposerSubmit({
			message: "listen to this",
			images: [],
			audios: [audio],
			isStreaming: true,
			mode: "steer",
			steeringTarget: "aside",
			commands: [],
			rpc: { ...omp.rpc, btwAside },
		});
		expect(audioSteerSubmit.kind).toBe("send");
		if (audioSteerSubmit.kind !== "send") return;
		await audioSteerSubmit.request();
		expect(omp.rpc.steer).toHaveBeenCalledWith("listen to this", [], [audio]);

		const audioPromptSubmit = planComposerSubmit({
			message: "transcribe",
			images: [],
			audios: [audio],
			isStreaming: false,
			mode: "prompt",
			commands: [],
			rpc: { ...omp.rpc, btwAside },
		});
		expect(audioPromptSubmit.kind).toBe("send");
		if (audioPromptSubmit.kind !== "send") return;
		await audioPromptSubmit.request();
		expect(omp.rpc.prompt).toHaveBeenCalledWith("transcribe", [], undefined, [audio]);
	});

	it("routes exact /clear to the native clear path when idle — never to the model", () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/clear",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(submit.kind).toBe("clear");
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("still routes /clear with args through prompt (no native interception)", async () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/clear extra",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(submit.kind).toBe("send");
		if (submit.kind !== "send") return;
		await submit.request();
		expect(omp.rpc.prompt).toHaveBeenCalledWith("/clear extra", []);
	});

	it.each(["/new", "/clear", "/new extra args"])(
		"blocks %s while a turn is running instead of silently killing it",
		async message => {
			const omp = installMockOmp();
			const submit = planComposerSubmit({ message, images: [], isStreaming: true, mode: "prompt", commands: [] });
			expect(submit.kind).toBe("blocked");
			expect(omp.rpc.prompt).not.toHaveBeenCalled();
			expect(omp.rpc.steer).not.toHaveBeenCalled();
			expect(useToastStore.getState().toasts.some(toast => toast.variant === "warning")).toBe(true);
		},
	);

	it("allows /new when idle", () => {
		installMockOmp();
		const submit = planComposerSubmit({
			message: "/new",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(submit.kind).toBe("send");
		expect(useToastStore.getState().toasts).toHaveLength(0);
	});
});

describe("planComposerSubmit GUI-only routing", () => {
	it("routes typed TUI-only commands through a matching native GUI affordance", () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/settings",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("settings")],
		});
		expect(submit.kind).toBe("handled");
		expect(useUiStore.getState().settingsOpen).toBe(true);
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("maps typed /exit to a real app quit, not closing the focused window", () => {
		const omp = installMockOmp();
		const close = vi.fn();
		((globalThis as Record<string, unknown>).window as Record<string, unknown>).close = close;
		const submit = planComposerSubmit({
			message: "/exit",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("exit")],
		});

		// window.close() leaves every other window and its running agents alive
		// while reporting the app as quit; the guard-owned quit is the only one
		// that tears the session down (and confirms first).
		expect(submit.kind).toBe("handled");
		expect(omp.app.quit).toHaveBeenCalledTimes(1);
		expect(close).not.toHaveBeenCalled();
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("passes typed /guided-goal arguments to the native guided interview RPC", () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/guided-goal ship reliable sync",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("guided-goal")],
		});

		expect(submit.kind).toBe("handled");
		expect(omp.rpc.guidedGoal).toHaveBeenCalledWith("ship reliable sync");
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("toggles the process-wide pause gate from typed /pause", async () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/pause",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("pause")],
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(submit.kind).toBe("handled");
		expect(omp.rpc.setAgentsPaused).toHaveBeenCalledWith(true);
		expect(useSessionStore.getState().agentsPaused).toBe(true);
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("opens the native copy selector for typed /copy", () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/copy",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("copy")],
		});

		expect(submit.kind).toBe("handled");
		expect(useUiStore.getState().copySelectorOpen).toBe(true);
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("opens the native ephemeral side-question flow for typed /btw", () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/btw why did this fail?",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("btw")],
		});

		expect(submit.kind).toBe("handled");
		expect(useUiStore.getState().btwRequest).toBe("why did this fail?");
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("dispatches typed /tan work through the background-agent RPC", async () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/tan investigate the flaky test",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("tan")],
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(submit.kind).toBe("handled");
		expect(omp.rpc.tan).toHaveBeenCalledWith("investigate the flaky test");
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("runs typed /omfg through the RPC-hosted confirmation workflow", async () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/omfg stop repeating stale advice",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("omfg")],
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(submit.kind).toBe("handled");
		expect(omp.rpc.omfg).toHaveBeenCalledWith("stop repeating stale advice");
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("routes typed /drop through confirmation and the destructive session RPC", () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/drop",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("drop")],
		});

		expect(submit.kind).toBe("handled");
		expect(omp.rpc.dropSession).toHaveBeenCalledTimes(1);
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("opens native live collaboration for typed /collab without leaking it to the model", () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/collab",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("collab")],
		});
		expect(submit.kind).toBe("handled");
		expect(useUiStore.getState().collabOpen).toBe(true);
		expect(omp.rpc.collabStart).not.toHaveBeenCalled();
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("blocks an advertised non-text command until it has a native GUI affordance", () => {
		const omp = installMockOmp();
		const submit = planComposerSubmit({
			message: "/future-native",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("future-native")],
		});
		expect(submit.kind).toBe("blocked");
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
		expect(useToastStore.getState().toasts.some(toast => toast.variant === "warning")).toBe(true);
	});

	it("opens Model Roles for typed /models while keeping /model on the text-mode RPC path (#101)", () => {
		const omp = installMockOmp();
		const modelCmd = {
			name: "model",
			aliases: ["models"],
			description: "Show current model selection",
			source: "builtin" as const,
			textModeExecutable: true,
		};

		const modelsSubmit = planComposerSubmit({
			message: "/models",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [modelCmd],
		});
		expect(modelsSubmit.kind).toBe("handled");
		expect(useUiStore.getState().modelRolesOpen).toBe(true);
		expect(omp.rpc.prompt).not.toHaveBeenCalled();

		const modelSubmit = planComposerSubmit({
			message: "/model",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [modelCmd],
		});
		expect(modelSubmit.kind).toBe("send");

		// `/models <args>` must not leak to Core's `/model` session switcher.
		useUiStore.setState({ modelRolesOpen: false });
		const modelsArgsSubmit = planComposerSubmit({
			message: "/models default",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [modelCmd],
		});
		expect(modelsArgsSubmit.kind).toBe("handled");
		expect(useUiStore.getState().modelRolesOpen).toBe(true);
		expect(omp.rpc.prompt).not.toHaveBeenCalled();

		// Common GUI-native slash commands & aliases open desktop surfaces instead of leaking to LLM.
		useUiStore.setState({ settingsOpen: false });
		const configSubmit = planComposerSubmit({
			message: "/config",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(configSubmit.kind).toBe("handled");
		expect(useUiStore.getState().settingsOpen).toBe(true);
		expect(omp.rpc.prompt).not.toHaveBeenCalled();

		// Submenu builtins like `/git` execute their primary action instead of failing as TUI-only.
		const gitSubmit = planComposerSubmit({
			message: "/git",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [guiOnly("git")],
		});
		expect(gitSubmit.kind).toBe("handled");
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
	});

	it("routes configured continue shortcuts to resume unless attached or queued as follow-up", async () => {
		const omp = installMockOmp();
		const resumeIdle = planComposerSubmit({
			message: ".",
			images: [],
			isStreaming: false,
			mode: "steer",
			commands: [],
			continueShortcuts: [".", "c"],
		});
		expect(resumeIdle.kind).toBe("send");
		if (resumeIdle.kind === "send") await resumeIdle.request();
		expect(omp.rpc.resume).toHaveBeenCalledTimes(1);
		expect(omp.rpc.prompt).not.toHaveBeenCalled();

		// Follow-up mode or attachments send a normal message instead of resuming.
		const followUp = planComposerSubmit({
			message: "c",
			images: [],
			isStreaming: true,
			mode: "followUp",
			commands: [],
			continueShortcuts: [".", "c"],
		});
		if (followUp.kind === "send") await followUp.request();
		expect(omp.rpc.followUp).toHaveBeenCalledWith("c", []);

		const withFiles = planComposerSubmit({
			message: ".",
			images: [],
			hasAttachments: true,
			isStreaming: false,
			mode: "steer",
			commands: [],
			continueShortcuts: [".", "c"],
		});
		if (withFiles.kind === "send") await withFiles.request();
		expect(omp.rpc.prompt).toHaveBeenCalledWith(".", []);
		expect(omp.rpc.resume).toHaveBeenCalledTimes(1);
	});

	it("handles /aside on|off|invalid and /steering-target alias without leaking to LLM", async () => {
		const omp = installMockOmp();
		useSettingsStore.setState({ steeringTarget: "aside" });

		// `/aside on` must stay "aside" (not flip to "steer").
		const onSubmit = planComposerSubmit({
			message: "/aside on",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(onSubmit.kind).toBe("handled");
		await Promise.resolve();
		expect(omp.rpc.setSetting).toHaveBeenCalledWith("steeringTarget", "aside", "runtime");

		// `/aside off` sets "steer".
		omp.rpc.setSetting.mockClear();
		const offSubmit = planComposerSubmit({
			message: "/aside off",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(offSubmit.kind).toBe("handled");
		await Promise.resolve();
		expect(omp.rpc.setSetting).toHaveBeenCalledWith("steeringTarget", "steer", "runtime");

		// Invalid arg warns and blocks without flipping or leaking to prompt.
		omp.rpc.setSetting.mockClear();
		const badSubmit = planComposerSubmit({
			message: "/aside bogus",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(badSubmit.kind).toBe("blocked");
		expect(omp.rpc.setSetting).not.toHaveBeenCalled();
		expect(omp.rpc.prompt).not.toHaveBeenCalled();

		// `/steering-target` alias is intercepted instead of sent to the model.
		useSettingsStore.setState({ steeringTarget: "steer" });
		const aliasSubmit = planComposerSubmit({
			message: "/steering-target",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(aliasSubmit.kind).toBe("handled");
		await Promise.resolve();
		expect(omp.rpc.setSetting).toHaveBeenCalledWith("steeringTarget", "aside", "runtime");
		expect(omp.rpc.prompt).not.toHaveBeenCalled();
		useSettingsStore.setState({ steeringTarget: "steer" });
	});

	it("surfaces an error toast when /precise <prompt> returns an unsuccessful RPC response", async () => {
		const omp = installMockOmp();
		useSessionStore.setState({ preciseModeEnabled: true });
		omp.rpc.prompt.mockResolvedValueOnce({
			type: "response",
			command: "prompt",
			success: false,
			error: "provider unavailable",
		});

		const submit = planComposerSubmit({
			message: "/precise inspect the lockfile",
			images: [],
			isStreaming: false,
			mode: "prompt",
			commands: [],
		});
		expect(submit.kind).toBe("handled");
		await vi.waitFor(() => {
			expect(omp.rpc.prompt).toHaveBeenCalledWith("inspect the lockfile");
			const errorToast = useToastStore.getState().toasts.find(t => t.variant === "error");
			expect(errorToast?.message).toBe("provider unavailable");
		});
		useSessionStore.setState({ preciseModeEnabled: false });
	});
});

describe("settleComposerResponse", () => {
	it("rehydrates on agentInvoked:false (local-only slash command)", async () => {
		const omp = installMockOmp();
		await settleComposerResponse(success({ agentInvoked: false }));
		expect(omp.rpc.getState).toHaveBeenCalled();
		expect(omp.rpc.getTranscript).toHaveBeenCalled();
	});

	it("rehydrates after dedicated compaction completes", async () => {
		const omp = installMockOmp();
		await settleComposerResponse({ ...success({}), command: "compact" });
		expect(omp.rpc.getState).toHaveBeenCalled();
		expect(omp.rpc.getTranscript).toHaveBeenCalled();
	});

	it("does not rehydrate when the agent was invoked (events stream normally)", async () => {
		const omp = installMockOmp();
		await settleComposerResponse(success({ agentInvoked: true }));
		expect(omp.rpc.getState).not.toHaveBeenCalled();
	});

	it("does not rehydrate on failure responses or missing data", async () => {
		const omp = installMockOmp();
		await settleComposerResponse({ type: "response", command: "prompt", success: false, error: "boom" });
		await settleComposerResponse(success({}));
		expect(omp.rpc.getState).not.toHaveBeenCalled();
	});
});
