import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotGroupSession, BotProfile, BotRoutine, BotRun } from "../../shared/bot-protocol";
import { useBotHostStore } from "../stores/bot-host";
import { useMessagesStore } from "../stores/messages";
import { useSessionStore } from "../stores/session";
import { useSettingsStore } from "../stores/settings";
import { useUiStore } from "../stores/ui";
import { startBotVoiceAutoSpeak, startVoiceAutoSpeak, stopSpeaking } from "./voice";

const initialBotHostState = useBotHostStore.getState();

afterEach(() => {
	stopSpeaking();
	useMessagesStore.setState({ messages: [], lastAppended: [] });
	useSessionStore.setState({ isStreaming: false });
	useSettingsStore.setState({ speechEnabled: false });
	useUiStore.setState({ botsOpen: false });
	useBotHostStore.setState(initialBotHostState, true);
	vi.restoreAllMocks();
});

describe("startVoiceAutoSpeak", () => {
	it("does not start speaking if unsubscribed while reading speech.mode", async () => {
		const settingGate = Promise.withResolvers<{ success: true; data: { values: Record<string, unknown> } }>();
		const getSettings = vi.fn(() => settingGate.promise);
		const synthesizeSpeech = vi.fn(async () => ({ success: false, error: "should not run" }));

		(globalThis as unknown as Record<string, unknown>).window = {
			omp: {
				rpc: {
					getSettings,
					synthesizeSpeech,
				},
			},
		};

		useSettingsStore.setState({ speechEnabled: true });
		const stop = startVoiceAutoSpeak();

		useMessagesStore.setState({
			lastAppended: [{ role: "assistant", content: "Hello after teardown" }],
		});
		expect(getSettings).toHaveBeenCalledWith(["speech.mode"]);

		// Unsubscribe before getSettings settles.
		stop();
		settingGate.resolve({ success: true, data: { values: { "speech.mode": "assistant" } } });
		await Promise.resolve();
		await Promise.resolve();

		expect(synthesizeSpeech).not.toHaveBeenCalled();
	});
});

describe("startBotVoiceAutoSpeak (#94 §5)", () => {
	function makeBot(id: string): BotProfile {
		return {
			id,
			name: id,
			avatar: "BT",
			instructions: "",
			model: "",
			engine: "omp",
			status: "ready",
			approvalMode: "smart-auto",
			createdAt: 1,
			updatedAt: 1,
		};
	}

	it("auto-speaks finalized active bot DM and branch replies only when speechEnabled and botsOpen are true, skipping [HEARTBEAT_OK], silent background routines, and history loads", async () => {
		const synthesizeSpeech = vi.fn(async () => ({ success: false, error: "noop" }));
		(globalThis as unknown as Record<string, unknown>).window = {
			omp: {
				rpc: {
					synthesizeSpeech,
				},
			},
		};

		const chief = makeBot("chief");
		const heartbeatRoutine: BotRoutine = {
			id: "rt-hb",
			botId: "chief",
			name: "Heartbeat",
			prompt: "Check health",
			schedule: { kind: "interval", everyMs: 60_000, anchor: 0 },
			enabled: true,
			mode: "heartbeat",
			suppressNoop: true,
			createdAt: 1,
			updatedAt: 1,
			nextRunAt: null,
		};
		const silentRun: BotRun = {
			id: "run-hb",
			botId: "chief",
			routineId: "rt-hb",
			trigger: "routine",
			state: "succeeded",
			createdAt: 10,
			startedAt: 10,
			endedAt: 20,
			error: null,
		};

		useBotHostStore.setState({
			bots: [chief],
			routines: [heartbeatRoutine],
			runs: [silentRun],
			activeBotId: "chief",
			activeTarget: { kind: "bot", id: "chief" },
			messages: {},
			messagesLoadedByBot: { chief: false },
		});
		useSettingsStore.setState({ speechEnabled: true });
		useUiStore.setState({ botsOpen: true });

		const stop = startBotVoiceAutoSpeak();
		try {
			// 1. Initial history hydration (false -> true) must NOT speak.
			useBotHostStore.setState({
				messages: {
					chief: [
						{
							id: "m-old",
							botId: "chief",
							runId: "r-old",
							role: "assistant",
							content: "Old reply",
							createdAt: 1,
						},
					],
				},
				messagesLoadedByBot: { chief: true },
			});
			expect(synthesizeSpeech).not.toHaveBeenCalled();

			// 2. [HEARTBEAT_OK] and silent background routine messages must NOT speak.
			useBotHostStore.setState(state => ({
				messages: {
					chief: [
						...(state.messages.chief ?? []),
						{
							id: "m-hb",
							botId: "chief",
							runId: "r-1",
							role: "assistant",
							content: "[HEARTBEAT_OK]",
							createdAt: 2,
						},
					],
				},
			}));
			useBotHostStore.setState(state => ({
				messages: {
					chief: [
						...(state.messages.chief ?? []),
						{
							id: "m-silent",
							botId: "chief",
							runId: "run-hb",
							role: "assistant",
							content: "Background check done",
							createdAt: 3,
						},
					],
				},
			}));
			expect(synthesizeSpeech).not.toHaveBeenCalled();

			// 3. Real finalized assistant reply on active bot speaks!
			useBotHostStore.setState(state => ({
				messages: {
					chief: [
						...(state.messages.chief ?? []),
						{
							id: "m-real",
							botId: "chief",
							runId: "r-live",
							role: "assistant",
							content: "Deployment **succeeded** cleanly.",
							createdAt: 4,
						},
					],
				},
			}));
			await Promise.resolve();
			expect(synthesizeSpeech).toHaveBeenCalledTimes(1);
			expect(synthesizeSpeech).toHaveBeenCalledWith("Deployment succeeded cleanly.");

			// 4. When botsOpen is false, new messages are NOT spoken (and won't replay later).
			stopSpeaking();
			synthesizeSpeech.mockClear();
			useUiStore.setState({ botsOpen: false });
			useBotHostStore.setState(state => ({
				messages: {
					chief: [
						...(state.messages.chief ?? []),
						{
							id: "m-closed",
							botId: "chief",
							runId: "r-closed",
							role: "assistant",
							content: "While in coding tab",
							createdAt: 5,
						},
					],
				},
			}));
			await Promise.resolve();
			expect(synthesizeSpeech).not.toHaveBeenCalled();

			// 5. Branch thread messages speak when that branch is active and botsOpen is true.
			useUiStore.setState({ botsOpen: true });
			useBotHostStore.setState({
				activeThreadIdByBot: { chief: "th-1" },
				threadMessages: { "th-1": [] },
				threadMessagesLoaded: { "th-1": true },
			});
			useBotHostStore.setState({
				threadMessages: {
					"th-1": [
						{
							id: "m-branch-1",
							botId: "chief",
							threadId: "th-1",
							runId: "r-th",
							role: "assistant",
							content: "Branch answer ready",
							createdAt: 6,
						},
					],
				},
			});
			await Promise.resolve();
			expect(synthesizeSpeech).toHaveBeenCalledTimes(1);
			expect(synthesizeSpeech).toHaveBeenCalledWith("Branch answer ready");
		} finally {
			stop();
		}
	});

	it("auto-speaks finalized active group replies while skipping mid-session war-room turns", async () => {
		const synthesizeSpeech = vi.fn(async () => ({ success: false, error: "noop" }));
		(globalThis as unknown as Record<string, unknown>).window = {
			omp: { rpc: { synthesizeSpeech } },
		};

		const runningSession: BotGroupSession = {
			id: "sess-1",
			groupId: "grp-1",
			groupName: "Core",
			initiatedByBotId: "chief",
			originRunId: null,
			topic: "Roadmap",
			status: "running",
			currentRound: 1,
			maxRounds: 3,
			participantIds: ["chief"],
			activeSpeakerIds: ["chief"],
			passedByRound: {},
			conclusionSummary: null,
			humanIntervened: false,
			startedAt: 100,
			endedAt: null,
		};

		useBotHostStore.setState({
			activeTarget: { kind: "group", id: "grp-1" },
			groupSessions: [runningSession],
			groupMessages: { "grp-1": [] },
			groupMessagesLoaded: { "grp-1": true },
		});
		useSettingsStore.setState({ speechEnabled: true });
		useUiStore.setState({ botsOpen: true });

		const stop = startBotVoiceAutoSpeak();
		try {
			// Mid-session roundtable message must NOT speak.
			useBotHostStore.setState({
				groupMessages: {
					"grp-1": [
						{
							id: "gm-mid",
							groupId: "grp-1",
							sessionId: "sess-1",
							runId: "r-1",
							senderKind: "bot",
							senderBotId: "chief",
							content: "Intermediate critique",
							mentions: [],
							intent: "visible",
							stance: "critique",
							createdAt: 110,
						},
					],
				},
			});
			await Promise.resolve();
			expect(synthesizeSpeech).not.toHaveBeenCalled();

			// Synthesis / regular visible group message speaks!
			useBotHostStore.setState(state => ({
				groupMessages: {
					"grp-1": [
						...(state.groupMessages["grp-1"] ?? []),
						{
							id: "gm-final",
							groupId: "grp-1",
							runId: "r-2",
							senderKind: "bot",
							senderBotId: "chief",
							content: "Final group conclusion.",
							mentions: [],
							intent: "visible",
							createdAt: 120,
						},
					],
				},
			}));
			await Promise.resolve();
			expect(synthesizeSpeech).toHaveBeenCalledTimes(1);
			expect(synthesizeSpeech).toHaveBeenCalledWith("Final group conclusion.");
		} finally {
			stop();
		}
	});
});
