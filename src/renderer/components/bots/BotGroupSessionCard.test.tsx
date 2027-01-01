import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotEvent, BotGroup, BotGroupMessage, BotGroupSession, BotProfile } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useUiStore } from "../../stores/ui";
import { BotGroupSessionCard } from "./BotGroupSessionCard";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
	cb(0);
	return 1;
};
globals.cancelAnimationFrame = () => {};
(window as unknown as Record<string, unknown>).setTimeout = globalThis.setTimeout;
(window as unknown as Record<string, unknown>).clearTimeout = globalThis.clearTimeout;

const initialBotState = useBotHostStore.getState();
const initialUiState = useUiStore.getState();
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function makeBot(id: string, name: string, overrides: Partial<BotProfile> = {}): BotProfile {
	return {
		id,
		name,
		avatar: name.slice(0, 2).toUpperCase(),
		avatarShape: "circle",
		avatarColor: "#4F7DF3",
		instructions: "",
		model: "",
		engine: "omp",
		status: "ready",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...overrides,
	};
}

const CHIEF_BOT = makeBot("chief-1", "Chief", { isMain: true, avatarShape: "shield" });
const ARCHITECT_BOT = makeBot("arch-1", "Architect", { role: "Systems Architect", avatarColor: "#2563EB" });
const SECURITY_BOT = makeBot("sec-1", "Security", {
	role: "Security Auditor",
	trustZone: "quarantined",
	avatarColor: "#DC2626",
});
const OPS_BOT = makeBot("ops-1", "Ops", { role: "SRE Lead", avatarColor: "#059669" });
const QA_BOT = makeBot("qa-1", "QA", { role: "Quality Engineer", avatarColor: "#D97706" });
const DOCS_BOT = makeBot("docs-1", "Docs", { role: "Tech Writer", avatarColor: "#7C3AED" });

const BOTS_BY_ID = new Map<string, BotProfile>(
	[CHIEF_BOT, ARCHITECT_BOT, SECURITY_BOT, OPS_BOT, QA_BOT, DOCS_BOT].map(b => [b.id, b]),
);

function makeGroup(overrides: Partial<BotGroup> = {}): BotGroup {
	return {
		id: "grp-war",
		name: "CRDT War-Room",
		notice: "Evaluate offline sync architecture",
		memberIds: [CHIEF_BOT.id, ARCHITECT_BOT.id, SECURITY_BOT.id],
		adminBotId: CHIEF_BOT.id,
		mode: "admin",
		kind: "mission",
		workDir: null,
		archived: false,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeSession(overrides: Partial<BotGroupSession> = {}): BotGroupSession {
	return {
		id: "sess-1",
		groupId: "grp-war",
		groupName: "CRDT War-Room",
		initiatedByBotId: CHIEF_BOT.id,
		originRunId: "run-chief-1",
		topic: "Evaluate offline CRDT merge safety",
		status: "running",
		currentRound: 1,
		maxRounds: 2,
		participantIds: [ARCHITECT_BOT.id, SECURITY_BOT.id],
		activeSpeakerIds: [ARCHITECT_BOT.id],
		passedByRound: {},
		conclusionSummary: null,
		humanIntervened: false,
		syncWithOrigin: false,
		startedAt: 1_700_000_000_000,
		endedAt: null,
		...overrides,
	};
}

function makeGroupMessage(overrides: Partial<BotGroupMessage> = {}): BotGroupMessage {
	return {
		id: "gm-1",
		groupId: "grp-war",
		runId: "run-1",
		senderKind: "bot",
		senderBotId: ARCHITECT_BOT.id,
		content: "Use causal CRDT tombstones with deterministic tie-breaking.",
		mentions: [],
		intent: "visible",
		sessionId: null,
		round: null,
		stance: null,
		createdAt: 1_700_000_010_000,
		...overrides,
	};
}

async function mount(node: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useBotHostStore.getState().disconnect();
	useBotHostStore.setState(initialBotState, true);
	useUiStore.setState(initialUiState, true);
	vi.restoreAllMocks();
});

describe("BotGroupSessionCard", () => {
	it("renders running state with round pill, live speaker avatar halo, progress rail, ticker, Open War-Room, and Stop controls", async () => {
		const onOpenGroup = vi.fn();
		const onCancel = vi.fn();

		const runningSession = makeSession({
			id: "sess-running-1",
			status: "running",
			currentRound: 1,
			maxRounds: 2,
			participantIds: [ARCHITECT_BOT.id, SECURITY_BOT.id, OPS_BOT.id, QA_BOT.id, DOCS_BOT.id],
			activeSpeakerIds: [ARCHITECT_BOT.id],
			humanIntervened: true,
		});
		const messages: BotGroupMessage[] = [
			makeGroupMessage({
				id: "gm-open",
				senderBotId: CHIEF_BOT.id,
				content: "Opening prompt",
				sessionId: runningSession.id,
				round: 1,
				stance: "opening",
			}),
			makeGroupMessage({
				id: "gm-live-1",
				senderBotId: ARCHITECT_BOT.id,
				content: "Causal CRDT tombstones keep offline merges deterministic.",
				sessionId: runningSession.id,
				round: 1,
				stance: "input",
			}),
		];

		await mount(
			<BotGroupSessionCard
				session={runningSession}
				botsById={BOTS_BY_ID}
				groupMessages={messages}
				onOpenGroup={onOpenGroup}
				onCancel={onCancel}
			/>,
		);

		const card = document.querySelector('[data-bot-group-session="sess-running-1"]');
		expect(card).not.toBeNull();
		expect(card?.getAttribute("data-status")).toBe("running");
		expect(card?.className).toContain("omp-group-costeer-flash");
		expect(card?.textContent).toContain("CRDT War-Room");
		expect(card?.textContent).toContain("Round 1/2");
		expect(card?.textContent).toContain("+1");
		expect(card?.textContent).toContain("Architect discussing…");
		expect(card?.textContent).toContain("Causal CRDT tombstones keep offline merges deterministic.");
		expect(card?.textContent).toContain("You joined — next round follows your direction");

		// Stacked participant avatars: active speaker gets .omp-bot-node-live, silent member does not
		const activeAvatarWrapper = card?.querySelector('[title="Architect"]');
		const idleAvatarWrapper = card?.querySelector('[title="Security"]');
		expect(activeAvatarWrapper?.className).toContain("omp-bot-node-live");
		expect(idleAvatarWrapper?.className).not.toContain("omp-bot-node-live");

		// Progress rail scales via transform: scaleX(...)
		const progressBar = card?.querySelector<HTMLElement>(".omp-group-round-bar");
		expect(progressBar).not.toBeNull();
		expect(progressBar?.style.transform).toBe("scaleX(0.5)");

		// Open group button invokes onOpenGroup(groupId)
		const buttons = [...(card?.querySelectorAll("button") ?? [])];
		const openBtn = buttons.find(btn => btn.textContent?.includes("Open group"));
		expect(openBtn).toBeDefined();
		await act(async () => {
			openBtn?.click();
		});
		expect(onOpenGroup).toHaveBeenCalledWith("grp-war");

		// Stop button invokes onCancel(sessionId) once, disables while in-flight, and re-enables cleanly if rejected
		const { promise: pendingCancel, reject: rejectCancel } = Promise.withResolvers<void>();
		onCancel.mockImplementationOnce(() => pendingCancel);
		const stopBtn = card?.querySelector<HTMLButtonElement>('button[aria-label="Stop run"]');
		expect(stopBtn).not.toBeNull();
		await act(async () => {
			stopBtn?.click();
		});
		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onCancel).toHaveBeenCalledWith("sess-running-1");
		expect(stopBtn?.disabled).toBe(true);
		await act(async () => {
			rejectCancel(new Error("network timeout"));
			await pendingCancel.catch(() => undefined);
		});
		expect(stopBtn?.disabled).toBe(false);
	});

	it("renders cross-machine companion participantLabels and companionLabel badges in running and concluded views", async () => {
		const companionId = "companion:mac-1:chief";
		const hybridRunning = makeSession({
			id: "sess-hybrid-run",
			status: "running",
			currentRound: 1,
			maxRounds: 2,
			participantIds: [ARCHITECT_BOT.id, companionId],
			participantLabels: { [companionId]: "Zach-MBP · Chief" },
			activeSpeakerIds: [companionId],
		});
		const hybridMsgs: BotGroupMessage[] = [
			makeGroupMessage({
				id: "gm-hybrid-r1",
				senderBotId: null,
				companionLabel: "Zach-MBP · Chief",
				content: "Checked local uncommitted diff in packages/gui.",
				sessionId: hybridRunning.id,
				round: 1,
				stance: "input",
			}),
		];

		await mount(
			<BotGroupSessionCard
				session={hybridRunning}
				botsById={BOTS_BY_ID}
				groupMessages={hybridMsgs}
				onOpenGroup={vi.fn()}
			/>,
		);
		const runningCard = document.querySelector('[data-bot-group-session="sess-hybrid-run"]');
		expect(runningCard?.textContent).toContain("Zach-MBP · Chief discussing…");
		expect(runningCard?.textContent).toContain("Zach-MBP · Chief: Checked local uncommitted diff");
		expect(runningCard?.querySelector('[title="Zach-MBP · Chief"]')).not.toBeNull();

		// Now remount concluded hybrid session with [PASS] in Round 2 and expand it
		await act(async () => {
			root?.unmount();
		});
		root = null;
		container?.remove();
		container = null;

		const hybridConcluded = makeSession({
			id: "sess-hybrid-done",
			status: "concluded",
			currentRound: 2,
			maxRounds: 2,
			participantIds: [ARCHITECT_BOT.id, companionId],
			participantLabels: { [companionId]: "Zach-MBP · Chief" },
			activeSpeakerIds: [],
			passedByRound: { 2: [companionId] },
			startedAt: 1_700_000_000_000,
			endedAt: 1_700_000_018_000,
		});
		await mount(
			<BotGroupSessionCard
				session={hybridConcluded}
				botsById={BOTS_BY_ID}
				groupMessages={[
					makeGroupMessage({
						id: "gm-hd-1",
						senderBotId: null,
						companionLabel: "Zach-MBP · Chief",
						content: "Local tests pass on arm64.",
						sessionId: hybridConcluded.id,
						round: 1,
						stance: "input",
					}),
				]}
				onOpenGroup={vi.fn()}
			/>,
		);
		const doneCard = document.querySelector('[data-bot-group-session="sess-hybrid-done"]');
		const expandBtn = doneCard?.querySelector<HTMLButtonElement>("button[aria-expanded]");
		await act(async () => {
			expandBtn?.click();
		});
		expect(doneCard?.textContent).toContain("Zach-MBP · Chief");
		expect(doneCard?.textContent).toContain("Local machine");
		expect(doneCard?.textContent).toContain("Local tests pass on arm64.");
		expect(doneCard?.textContent).toContain("Zach-MBP · Chief agreed · no additions");
	});

	it("renders concluded state collapsed by default, expands per-round excerpts + [PASS] chips + conclusionSummary, and jumps to group", async () => {
		const onOpenGroup = vi.fn();

		const concludedSession = makeSession({
			id: "sess-concluded-1",
			status: "concluded",
			currentRound: 2,
			maxRounds: 2,
			participantIds: [ARCHITECT_BOT.id, SECURITY_BOT.id],
			activeSpeakerIds: [],
			passedByRound: { 2: [SECURITY_BOT.id] },
			conclusionSummary: "Adopt signed Ed25519 CRDT envelopes with atomic WAL checkpoints.",
			startedAt: 1_700_000_000_000,
			endedAt: 1_700_000_045_000,
		});
		const messages: BotGroupMessage[] = [
			makeGroupMessage({
				id: "gm-c-open",
				senderBotId: CHIEF_BOT.id,
				content: "Hidden opening prompt",
				sessionId: concludedSession.id,
				round: 1,
				stance: "opening",
			}),
			makeGroupMessage({
				id: "gm-c-r1-arch",
				senderBotId: ARCHITECT_BOT.id,
				content: "Causal tombstones avoid lost updates.",
				sessionId: concludedSession.id,
				round: 1,
				stance: "input",
			}),
			makeGroupMessage({
				id: "gm-c-r1-sec",
				senderBotId: SECURITY_BOT.id,
				content: "Sign every peer envelope to prevent forged timestamps.",
				sessionId: concludedSession.id,
				round: 1,
				stance: "input",
			}),
			makeGroupMessage({
				id: "gm-c-r2-arch",
				senderBotId: ARCHITECT_BOT.id,
				content: "Added Ed25519 verification per batch with <0.05ms overhead.",
				sessionId: concludedSession.id,
				round: 2,
				stance: "critique",
			}),
		];

		await mount(
			<BotGroupSessionCard
				session={concludedSession}
				botsById={BOTS_BY_ID}
				groupMessages={messages}
				onOpenGroup={onOpenGroup}
			/>,
		);

		const card = document.querySelector('[data-bot-group-session="sess-concluded-1"]');
		expect(card).not.toBeNull();
		expect(card?.getAttribute("data-status")).toBe("concluded");
		expect(card?.textContent).toContain("CRDT War-Room");
		expect(card?.textContent).toContain("Concluded · 2r · 2 participants");
		expect(card?.textContent).toContain("45s");

		// Collapsed by default: summary body & round excerpts are not rendered yet
		const expandBtn = card?.querySelector<HTMLButtonElement>("button[aria-expanded]");
		expect(expandBtn?.getAttribute("aria-expanded")).toBe("false");
		expect(card?.textContent).not.toContain("Adopt signed Ed25519 CRDT envelopes");
		expect(card?.textContent).not.toContain("Round 1 · Independent perspectives");

		// Clicking expands conclusionSummary, per-round excerpts (excluding opening), and [PASS] chips
		await act(async () => {
			expandBtn?.click();
		});
		expect(expandBtn?.getAttribute("aria-expanded")).toBe("true");
		expect(card?.textContent).toContain("Adopt signed Ed25519 CRDT envelopes with atomic WAL checkpoints.");
		expect(card?.textContent).toContain("Round 1 · Independent perspectives");
		expect(card?.textContent).toContain("Causal tombstones avoid lost updates.");
		expect(card?.textContent).toContain("Sign every peer envelope to prevent forged timestamps.");
		expect(card?.textContent).toContain("Round 2 · Cross-examination");
		expect(card?.textContent).toContain("Added Ed25519 verification per batch with <0.05ms overhead.");
		expect(card?.textContent).toContain("Security agreed · no additions");
		expect(card?.textContent).not.toContain("Hidden opening prompt");

		// Jump button calls onOpenGroup(groupId)
		const jumpBtn = card?.querySelector<HTMLButtonElement>('button[aria-label="Open group"]');
		expect(jumpBtn).not.toBeNull();
		await act(async () => {
			jumpBtn?.click();
		});
		expect(onOpenGroup).toHaveBeenCalledWith("grp-war");
	});
});

describe("useBotHostStore group roundtable smart anti-spam notifications", () => {
	it("suppresses mid-session spam, fires 1 merged notification for async conclusion, 0 for sync conclusion, and debounces normal group replies within 5s", async () => {
		const notifySpy = vi.fn();
		const markReadSpy = vi.fn(async () => undefined);
		const listeners = new Set<(event: BotEvent) => void>();
		const emitLocalEvent = (event: BotEvent) => {
			for (const listener of listeners) listener(event);
		};

		const warGroup = makeGroup({ id: "grp-war", name: "CRDT War-Room" });
		const prevOmp = (window as unknown as { omp?: unknown }).omp;
		Object.defineProperty(window, "omp", {
			configurable: true,
			value: {
				system: { notify: notifySpy },
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [CHIEF_BOT, ARCHITECT_BOT, SECURITY_BOT, OPS_BOT],
						groups: [warGroup],
						groupSessions: [],
						routines: [],
						routineProposals: [],
						runs: [],
						approvals: [],
						audit: [],
					})),
					loadMessages: vi.fn(async () => []),
					loadGroupMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => null),
					markRead: markReadSpy,
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: vi.fn((cb: (event: BotEvent) => void) => {
						listeners.add(cb);
						return () => listeners.delete(cb);
					}),
				},
			},
		});

		try {
			useUiStore.setState({
				botsOpen: true,
				notifications: true,
				notificationsWhenFocused: true,
			});

			await useBotHostStore.getState().switchHostMode("local");
			// Viewing an unrelated bot (neither the group nor Chief DM)
			useBotHostStore.setState({
				activeTarget: { kind: "bot", id: OPS_BOT.id },
				activeBotId: OPS_BOT.id,
			});

			// 1. Active running roundtable suppresses mid-session OS notifications and raw unreadCounts
			const asyncSession = makeSession({
				id: "sess-async-1",
				groupId: warGroup.id,
				groupName: warGroup.name,
				status: "running",
				syncWithOrigin: false,
			});
			emitLocalEvent({ type: "group.session.updated", session: asyncSession });
			emitLocalEvent({
				type: "group.message.created",
				message: makeGroupMessage({
					id: "gm-mid-1",
					groupId: warGroup.id,
					senderBotId: ARCHITECT_BOT.id,
					content: "Round 1 architecture proposal",
					sessionId: asyncSession.id,
					round: 1,
					stance: "input",
				}),
			});
			emitLocalEvent({
				type: "group.message.created",
				message: makeGroupMessage({
					id: "gm-mid-2",
					groupId: warGroup.id,
					senderBotId: SECURITY_BOT.id,
					content: "Round 1 threat review",
					sessionId: asyncSession.id,
					round: 1,
					stance: "input",
				}),
			});
			expect(notifySpy).toHaveBeenCalledTimes(0);
			expect(useBotHostStore.getState().unreadCounts[`group:${warGroup.id}`]).toBeUndefined();

			// 2. Async session concluding fires exactly 1 merged OS notification with group-session dedupeKey
			emitLocalEvent({
				type: "group.session.updated",
				session: {
					...asyncSession,
					status: "concluded",
					activeSpeakerIds: [],
					conclusionSummary: "Consensus reached on signed CRDT envelopes.",
					endedAt: 1_700_000_050_000,
				},
			});
			expect(notifySpy).toHaveBeenCalledTimes(1);
			expect(notifySpy).toHaveBeenCalledWith(
				"CRDT War-Room · Roundtable concluded",
				"Consensus reached on signed CRDT envelopes.",
				expect.objectContaining({
					dedupeKey: "group-session:sess-async-1",
					route: expect.objectContaining({ kind: "group", id: warGroup.id, hostMode: "local" }),
				}),
			);
			expect(useBotHostStore.getState().unreadCounts[`group:${warGroup.id}`]).toBe(1);

			// Re-emitting already-concluded session does NOT fire a duplicate popup
			emitLocalEvent({
				type: "group.session.updated",
				session: {
					...asyncSession,
					status: "concluded",
					activeSpeakerIds: [],
					conclusionSummary: "Consensus reached on signed CRDT envelopes.",
					endedAt: 1_700_000_050_000,
				},
			});
			expect(notifySpy).toHaveBeenCalledTimes(1);

			// Synthesis message arriving after concluded session does NOT fire a second OS alert or duplicate unread
			emitLocalEvent({
				type: "group.message.created",
				message: makeGroupMessage({
					id: "gm-async-synth-1",
					groupId: warGroup.id,
					senderBotId: CHIEF_BOT.id,
					content: "Final synthesis posted into war-room.",
					sessionId: asyncSession.id,
					round: 2,
					stance: "synthesis",
				}),
			});
			expect(notifySpy).toHaveBeenCalledTimes(1);
			expect(useBotHostStore.getState().unreadCounts[`group:${warGroup.id}`]).toBe(1);

			// 3. Sync session (syncWithOrigin: true) concluding fires 0 duplicate group OS notifications
			// and unconditionally calls persistMarkRead when actively viewing origin Chief DM
			notifySpy.mockClear();
			markReadSpy.mockClear();
			useBotHostStore.setState({
				activeTarget: { kind: "bot", id: CHIEF_BOT.id },
				activeBotId: CHIEF_BOT.id,
				unreadCounts: {},
			});
			const syncSession = makeSession({
				id: "sess-sync-1",
				groupId: warGroup.id,
				groupName: warGroup.name,
				status: "running",
				syncWithOrigin: true,
			});
			emitLocalEvent({ type: "group.session.updated", session: syncSession });
			emitLocalEvent({
				type: "group.message.created",
				message: makeGroupMessage({
					id: "gm-sync-mid-1",
					groupId: warGroup.id,
					senderBotId: ARCHITECT_BOT.id,
					content: "Sync roundtable R1 input",
					sessionId: syncSession.id,
					round: 1,
					stance: "input",
				}),
			});
			emitLocalEvent({
				type: "group.session.updated",
				session: {
					...syncSession,
					status: "concluded",
					activeSpeakerIds: [],
					conclusionSummary: "Sync conclusion returned directly to Chief.",
					endedAt: 1_700_000_090_000,
				},
			});
			expect(notifySpy).toHaveBeenCalledTimes(0);
			expect(markReadSpy).toHaveBeenCalledWith(`group:${warGroup.id}`, 1_700_000_090_000);

			// Switch back to unrelated bot before testing standalone group message coalescing
			useBotHostStore.setState({
				activeTarget: { kind: "bot", id: OPS_BOT.id },
				activeBotId: OPS_BOT.id,
			});

			// 4. Normal non-session group messages coalesce back-to-back replies within 5s via a trailing timer
			notifySpy.mockClear();
			const baseTime = Date.now() + 10_000;
			vi.useFakeTimers();
			vi.setSystemTime(baseTime);
			try {
				emitLocalEvent({
					type: "group.message.created",
					message: makeGroupMessage({
						id: "gm-normal-1",
						groupId: warGroup.id,
						senderBotId: ARCHITECT_BOT.id,
						content: "First standalone reply",
						sessionId: null,
						stance: null,
						createdAt: Date.now(),
					}),
				});
				expect(notifySpy).toHaveBeenCalledTimes(1);

				vi.advanceTimersByTime(1_500);
				emitLocalEvent({
					type: "group.message.created",
					message: makeGroupMessage({
						id: "gm-normal-2",
						groupId: warGroup.id,
						senderBotId: SECURITY_BOT.id,
						content: "Second standalone reply within 1.5s",
						sessionId: null,
						stance: null,
						createdAt: Date.now(),
					}),
				});
				vi.advanceTimersByTime(3_400); // 4.9s total elapsed -> still inside 5s coalescing window
				emitLocalEvent({
					type: "group.message.created",
					message: makeGroupMessage({
						id: "gm-normal-3",
						groupId: warGroup.id,
						senderBotId: ARCHITECT_BOT.id,
						content: "Third standalone reply at 4.9s",
						sessionId: null,
						stance: null,
						createdAt: Date.now(),
					}),
				});
				expect(notifySpy).toHaveBeenCalledTimes(1);

				// Trailing timer fires at 5s boundary with ONE coalesced notification covering both queued replies
				vi.advanceTimersByTime(200);
				expect(notifySpy).toHaveBeenCalledTimes(2);
				expect(notifySpy).toHaveBeenLastCalledWith(
					"CRDT War-Room (2)",
					"Third standalone reply at 4.9s",
					expect.objectContaining({
						dedupeKey: "group-msg:gm-normal-3",
						route: expect.objectContaining({ kind: "group", id: warGroup.id, hostMode: "local" }),
					}),
				);
			} finally {
				vi.useRealTimers();
			}
		} finally {
			Object.defineProperty(window, "omp", { configurable: true, value: prevOmp });
		}
	});
});
