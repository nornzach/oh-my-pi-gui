import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotAgentWait,
	BotApproval,
	BotAutonomySnapshot,
	BotBriefing,
	BotDeferredApproval,
	BotDelegation,
	BotMessage,
	BotOpenTarget,
	BotProfile,
	BotRun,
	BotSpeculativeDiffResult,
	BotThread,
	BotVaultSecretMeta,
} from "../../../shared/bot-protocol";
import { defaultExecutiveSettings } from "../../../shared/bot-protocol";
import { connectBotOpenTargets } from "../../App";
import { I18nProvider } from "../../lib/i18n";
import {
	type BotHostApiTokenInfo,
	type BotHostPairingCodeResult,
	type BotHostRotatedTokenResult,
	useBotHostStore,
} from "../../stores/bot-host";
import { useUiStore } from "../../stores/ui";
import { BotActivityPanel } from "./BotActivityPanel";
import { BotAutonomyMonitor } from "./BotAutonomyMonitor";
import { BotBrainPanel } from "./BotBrainPanel";
import { BotChatPanel } from "./BotChatPanel";
import { BotTeamTopologyGraph, DelegationChainCard } from "./BotDelegationTopology";
import { BotInlineBriefingMessage, BotInlineDeferredApprovalCard } from "./BotInlineExecutiveCard";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotTeammateSplitPanel } from "./BotTeammateSplitPanel";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { DelegationCard } from "./DelegationCard";
import { HostSettingsModal } from "./HostSettingsModal";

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
globals.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globals.IntersectionObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const initialBotState = useBotHostStore.getState();
const initialUiState = useUiStore.getState();
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function getReactProps(el: Element | null): Record<string, unknown> {
	if (!el) return {};
	const key = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

function setReactControlValue(
	el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null,
	value: string,
): void {
	if (!el) return;
	const props = getReactProps(el) as {
		onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
	};
	if (el.tagName !== "SELECT") {
		el.value = value;
	}
	props.onChange?.({ target: { value }, currentTarget: { value } });
}

async function mount(element: ReactElement, active = true): Promise<void> {
	container = document.createElement("div") as HTMLDivElement;
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<BotWorkspaceActiveContext.Provider value={active}>{element}</BotWorkspaceActiveContext.Provider>
			</I18nProvider>,
		);
	});
}

async function flush(): Promise<void> {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

function makeBot(overrides: Partial<BotProfile> = {}): BotProfile {
	return {
		id: "bot-chief",
		name: "Chief",
		avatar: "CH",
		role: "Lead",
		isMain: true,
		avatarColor: "#38bdf8",
		avatarShape: "squircle",
		instructions: "",
		model: "",
		engine: "omp",
		workDir: "/tmp/chief",
		approvalMode: "smart-auto",
		status: "ready",
		createdAt: 1000,
		updatedAt: 1000,
		...overrides,
	};
}

function makeRun(overrides: Partial<BotRun> = {}): BotRun {
	return {
		id: "run-1",
		botId: "bot-chief",
		groupId: null,
		threadId: null,
		routineId: null,
		trigger: "message",
		state: "running",
		createdAt: 1000,
		startedAt: 1000,
		endedAt: null,
		error: null,
		...overrides,
	};
}

function makeSnapshot(overrides: Partial<BotAutonomySnapshot> = {}): BotAutonomySnapshot {
	return {
		collectedAt: Date.now(),
		hostMode: "local",
		hostBackend: "native",
		botId: null,
		executive: {
			enabled: true,
			autonomyTrack: "executive",
			quietHoursEnabled: false,
			inQuietHours: false,
			quietHoursRange: "23:00-08:00",
			shadowAdvisorEnabled: true,
			shadowAdvisorMaxRounds: 2,
			heartbeatIntervalMin: 30,
			sleepDreamIntervalHours: 12,
			proactiveDailyQuota: 5,
		},
		tracks: [],
		recentCalls: [],
		extensions: [],
		evolutions: [],
		labServices: [],
		labScripts: [],
		activityHealth: [],
		companionNodes: [],
		companionLocalStatus: null,
		subconscious: {
			activeLoopsCount: 0,
			overdueLoopsCount: 0,
			pendingThoughtsCount: 0,
			pendingDeferredCount: 0,
			pendingHumanRequestsCount: 0,
			openLoops: [],
			innerThoughts: [],
			pendingDeferred: [],
			pendingHumanRequests: [],
		},
		activeWaits: [],
		...overrides,
	};
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	if (container) {
		container.remove();
		container = null;
	}
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	useUiStore.setState(initialUiState, true);
	vi.restoreAllMocks();
});

describe("Wave 2 Audit UI Closures", () => {
	it("F-14: BotChatPanel supports explicit branch Rename button and Archived Branches popover restore", async () => {
		const chief = makeBot();
		const activeBranch: BotThread = {
			id: "th-active",
			botId: chief.id,
			title: "Experiment A",
			parentThreadId: null,
			branchMessageId: "m1",
			archived: false,
			createdAt: 1000,
			updatedAt: 1000,
		};
		const archivedBranch: BotThread = {
			id: "th-archived",
			botId: chief.id,
			title: "Old Hypothesis",
			parentThreadId: null,
			branchMessageId: "m1",
			archived: true,
			createdAt: 900,
			updatedAt: 950,
		};
		const listArchivedThreads = vi.fn(async () => [archivedBranch]);
		const renameThread = vi.fn(async () => ({ ...activeBranch, title: "Renamed Branch" }));
		const unarchiveThread = vi.fn(async (_botId: string, threadId: string) => ({
			...archivedBranch,
			id: threadId,
			archived: false,
		}));
		const selectThread = vi.fn(async () => undefined);

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief],
			messages: {
				[chief.id]: [
					{
						id: "m1",
						botId: chief.id,
						runId: null,
						role: "assistant",
						content: "Base message",
						source: "chat",
						createdAt: 1000,
					},
				],
			},
			messagesLoadedByBot: { [chief.id]: true },
			threadsByBot: { [chief.id]: [activeBranch] },
			activeThreadIdByBot: { [chief.id]: activeBranch.id },
			threadMessages: { [activeBranch.id]: [] },
			threadMessagesLoaded: { [activeBranch.id]: true },
			listArchivedThreads,
			renameThread,
			unarchiveThread,
			selectThread,
		});

		await mount(<BotChatPanel bot={chief} />);
		await flush();

		// Explicit Rename button on active branch divider enters inline rename mode and commits on Enter
		const headerRenameBtn = document.querySelector<HTMLButtonElement>('[data-bot-branch-rename="th-active"]');
		expect(headerRenameBtn).not.toBeNull();
		await act(async () => {
			headerRenameBtn?.click();
		});
		const renameInput = document.querySelector<HTMLInputElement>('[data-bot-thread-rename-input="th-active"]');
		expect(renameInput).not.toBeNull();
		await act(async () => {
			setReactControlValue(renameInput, "Renamed Branch");
		});
		await act(async () => {
			const props = getReactProps(renameInput) as {
				onKeyDown?: (e: { key: string; nativeEvent: Event; preventDefault: () => void }) => void;
			};
			props.onKeyDown?.({
				key: "Enter",
				nativeEvent: new Event("keydown"),
				preventDefault() {},
			});
		});
		expect(renameThread).toHaveBeenCalledWith("th-active", "Renamed Branch");

		// Open Archived Branches popover and restore archived branch
		const archivedBtn = document.querySelector<HTMLButtonElement>("[data-bot-archived-threads-btn]");
		expect(archivedBtn).not.toBeNull();
		await act(async () => {
			archivedBtn?.click();
		});
		await flush();

		expect(listArchivedThreads).toHaveBeenCalledWith(chief.id);
		expect(document.querySelector('[data-bot-archived-thread="th-archived"]')?.textContent).toContain(
			"Old Hypothesis",
		);
		const restoreBtn = document.querySelector<HTMLButtonElement>('[data-bot-unarchive-thread="th-archived"]');
		expect(restoreBtn).not.toBeNull();
		await act(async () => {
			restoreBtn?.click();
		});
		await flush();

		expect(unarchiveThread).toHaveBeenCalledWith(chief.id, "th-archived");
		expect(selectThread).toHaveBeenCalledWith(chief.id, "th-archived");
	});

	it("F-18 & F-08: HostSettingsModal edits Vault metadata inline and manages remote Paired Devices & Pairing Code", async () => {
		const initialSecret: BotVaultSecretMeta = {
			keyName: "GITHUB_LOGIN",
			kind: "login",
			scope: "global",
			username: "octocat@example.com",
			allowedOrigins: ["https://github.com"],
			hasTotp: true,
			description: "Prod GitHub",
			maskedHint: "••••pass",
			createdAt: 1000,
			updatedAt: 1000,
		};
		const updatedSecret: BotVaultSecretMeta = {
			...initialSecret,
			scope: "bot-worker",
			description: "Staging GitHub",
			username: "staging@example.com",
			allowedOrigins: ["https://github.com", "https://gist.github.com"],
			updatedAt: 2000,
		};
		const tokens: BotHostApiTokenInfo[] = [
			{ id: "tok-current", name: "MacBook Pro", createdAt: 1000, lastUsedAt: 2000, revokedAt: null },
			{ id: "tok-other", name: "iPad Mini", createdAt: 1100, lastUsedAt: null, revokedAt: null },
		];
		const rotated: BotHostRotatedTokenResult = {
			id: "tok-other",
			name: "iPad Mini",
			token: "omp_tok_rotated_secret_xyz",
			createdAt: 3000,
		};
		const pairingInitial: BotHostPairingCodeResult = { pairingCode: "ABCD1234", expiresAt: Date.now() + 600_000 };
		const pairingRegen: BotHostPairingCodeResult = { pairingCode: "WXYZ9876", expiresAt: Date.now() + 600_000 };

		const listVaultSecrets = vi.fn(async () => [initialSecret]);
		const updateVaultSecretMeta = vi.fn(async () => updatedSecret);
		const listHostTokens = vi.fn(async () => ({ tokens, currentTokenId: "tok-current" }));
		const getHostPairingCode = vi.fn(async () => pairingInitial);
		const regenerateHostPairingCode = vi.fn(async () => pairingRegen);
		const rotateHostToken = vi.fn(async () => rotated);
		const revokeHostToken = vi.fn(async () => true);

		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://bots.example.com", token: "tok-live" },
			hostBootstrapLoaded: true,
			hostCapabilities: ["smart-auto"],
			bots: [makeBot(), makeBot({ id: "bot-worker", name: "Worker", isMain: false })],
			executiveSettings: defaultExecutiveSettings(),
			loadSavedRemoteHosts: vi.fn(async () => []),
			loadExecutiveSettings: vi.fn(async () => defaultExecutiveSettings()),
			loadChannelStatuses: vi.fn(async () => []),
			listVaultSecrets,
			updateVaultSecretMeta,
			listHostTokens,
			getHostPairingCode,
			regenerateHostPairingCode,
			rotateHostToken,
			revokeHostToken,
		});

		await mount(<HostSettingsModal open={true} onClose={vi.fn()} />);
		await flush();

		// 1. F-18: Open Secret Vault and edit metadata inline without password re-entry
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-vault-toggle]")?.click();
		});
		await flush();

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-vault-edit="GITHUB_LOGIN"]')?.click();
		});
		expect(document.querySelector('[data-vault-edit-form="GITHUB_LOGIN"]')).not.toBeNull();
		await act(async () => {
			setReactControlValue(
				document.querySelector<HTMLSelectElement>('[data-vault-edit-scope="GITHUB_LOGIN"]'),
				"bot-worker",
			);
			setReactControlValue(
				document.querySelector<HTMLInputElement>('[data-vault-edit-username="GITHUB_LOGIN"]'),
				"staging@example.com",
			);
			setReactControlValue(
				document.querySelector<HTMLInputElement>('[data-vault-edit-description="GITHUB_LOGIN"]'),
				"Staging GitHub",
			);
			setReactControlValue(
				document.querySelector<HTMLInputElement>('[data-vault-edit-origins="GITHUB_LOGIN"]'),
				"https://github.com, https://gist.github.com",
			);
		});
		const editForm = document.querySelector<HTMLFormElement>('[data-vault-edit-form="GITHUB_LOGIN"]');
		await act(async () => {
			const props = getReactProps(editForm) as { onSubmit?: (e: { preventDefault: () => void }) => void };
			props.onSubmit?.({ preventDefault() {} });
		});
		await flush();

		expect(updateVaultSecretMeta).toHaveBeenCalledWith(
			"GITHUB_LOGIN",
			expect.objectContaining({
				kind: "login",
				scope: "bot-worker",
				username: "staging@example.com",
				description: "Staging GitHub",
				label: "Staging GitHub",
				allowedOrigins: ["https://github.com", "https://gist.github.com"],
			}),
		);
		expect(document.querySelector('[data-vault-secret="GITHUB_LOGIN"]')?.textContent).toContain("Staging GitHub");

		// 2. F-08: Open Paired Devices & Pairing Code section
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-access-toggle]")?.click();
		});
		await flush();

		expect(listHostTokens).toHaveBeenCalled();
		expect(getHostPairingCode).toHaveBeenCalled();
		expect(document.querySelector("[data-host-pairing-code]")?.textContent).toContain("ABCD1234");
		expect(document.querySelector('[data-host-token-current="tok-current"]')).not.toBeNull();

		// Regenerate pairing code with confirmation
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-pairing-regenerate]")?.click();
		});
		const regenDialogs = [...document.querySelectorAll('[role="dialog"]')];
		const confirmRegenBtn = [...(regenDialogs.at(-1)?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			btn => btn.textContent?.trim() === "Regenerate",
		);
		expect(confirmRegenBtn).toBeTruthy();
		await act(async () => {
			confirmRegenBtn?.click();
		});
		await flush();
		expect(regenerateHostPairingCode).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-host-pairing-code]")?.textContent).toContain("WXYZ9876");

		// Rotate remote token -> displays new token once
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-host-token-rotate="tok-other"]')?.click();
		});
		await flush();
		expect(rotateHostToken).toHaveBeenCalledWith("tok-other", { isCurrentToken: false });
		expect(document.querySelector("[data-host-rotated-token-value]")?.textContent).toContain(
			"omp_tok_rotated_secret_xyz",
		);

		// Revoke remote token with confirmation
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-host-token-revoke="tok-other"]')?.click();
		});
		const revokeDialogs = [...document.querySelectorAll('[role="dialog"]')];
		const confirmRevokeBtn = [...(revokeDialogs.at(-1)?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			btn => btn.textContent?.trim() === "Revoke",
		);
		expect(confirmRevokeBtn).toBeTruthy();
		await act(async () => {
			confirmRevokeBtn?.click();
		});
		await flush();
		expect(revokeHostToken).toHaveBeenCalledWith("tok-other", { isCurrentToken: false });
		expect(document.querySelector('[data-host-token-revoked="tok-other"]')).not.toBeNull();
	});

	it("F-06: BotInlineExecutiveCard opens Speculative Diff modal on both briefing and deferred approval cards", async () => {
		const diffPayload: BotSpeculativeDiffResult = {
			branch: "bot/spec-opt",
			baseBranch: "main",
			commits: ["abc1234 Optimize hot loop", "def5678 Add benchmark"],
			stat: " src/hot.ts | 14 +++++++-------\n 1 file changed, 7 insertions(+), 7 deletions(-)",
			diff: "diff --git a/src/hot.ts b/src/hot.ts\n+export const fast = true;",
			truncated: true,
		};
		const getBriefingSpeculativeDiff = vi.fn(async () => diffPayload);
		const markBriefingRead = vi.fn(async () => null);
		const chief = makeBot();
		const briefing: BotBriefing = {
			id: "bf-spec-diff",
			botId: chief.id,
			title: "Perf prototype",
			summary: "Ready for review",
			bodyMd: "Prototype details",
			tier: "proactive",
			topicTags: [],
			speculativeBranch: "bot/spec-opt",
			speculativeTestsPassed: true,
			speculativeDiffSummary: "1 file changed",
			deliveredAt: 1000,
			readAt: null,
			rating: 0,
			createdAt: 1000,
		};
		const deferred: BotDeferredApproval = {
			id: "def-spec-diff",
			botId: chief.id,
			title: "Apply speculative optimization",
			actionSummary: "Merge tested prototype",
			toolName: "speculative_merge",
			argsJson: "{}",
			riskCategory: "code_change",
			tainted: false,
			speculativeBranch: "bot/spec-opt",
			status: "pending",
			createdAt: 1200,
		};

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			briefings: [briefing],
			getBriefingSpeculativeDiff,
			markBriefingRead,
		});

		await mount(
			<div>
				<BotInlineBriefingMessage briefing={briefing} bot={chief} />
				<BotInlineDeferredApprovalCard item={deferred} />
			</div>,
		);

		// Click Inspect Diff on speculative briefing card
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-briefing-inspect-diff="bf-spec-diff"]')?.click();
		});
		await flush();

		expect(getBriefingSpeculativeDiff).toHaveBeenCalledWith("bf-spec-diff");
		const modal = document.querySelector("[data-speculative-diff-modal]");
		expect(modal?.textContent).toContain("bot/spec-opt");
		expect(modal?.textContent).toContain("main");
		expect(document.querySelector("[data-speculative-diff-commits]")?.textContent).toContain("Optimize hot loop");
		expect(document.querySelector("[data-speculative-diff-stat]")?.textContent).toContain("src/hot.ts");
		expect(document.querySelector("[data-speculative-diff-patch]")?.textContent).toContain(
			"export const fast = true;",
		);
		expect(document.querySelector("[data-speculative-diff-truncated]")).not.toBeNull();

		// Close briefing diff modal and click Inspect Diff on deferred approval card
		const closeBtn = document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label]');
		await act(async () => {
			closeBtn?.click();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-deferred-inspect-diff="def-spec-diff"]')?.click();
		});
		await flush();
		expect(getBriefingSpeculativeDiff).toHaveBeenCalledTimes(2);
		expect(document.querySelector("[data-speculative-diff-patch]")?.textContent).toContain(
			"export const fast = true;",
		);
	});

	it("F-12 & F-07: BotAutonomyMonitor wires wake/extend/close-with-note on waits, self-extend controls, and BotLab service controls + 200-line logs modal", async () => {
		const waitItem: BotAgentWait = {
			id: "wait-1",
			botId: "bot-chief",
			groupId: null,
			originRunId: null,
			routineId: null,
			status: "open",
			wakeSource: "manual",
			requestSummary: "Wait for CI release tag",
			note: "",
			wakeCount: 0,
			lastWokenAt: null,
			expiresAt: Date.now() + 3_600_000,
			createdAt: 1000,
			updatedAt: 1000,
		};
		const snapshot = makeSnapshot({
			activeWaits: [waitItem],
			extensions: [
				{
					slug: "csv-helper",
					kind: "extension",
					filePath: "/brain/extensions/csv-helper.ts",
					enabled: true,
					quarantined: false,
					description: "Parses CSV exports",
					updatedAt: 1000,
				},
			],
			labServices: [
				{
					name: "metrics-daemon",
					botId: "bot-chief",
					scriptPath: "lab/metrics.ts",
					running: true,
					pid: 4242,
					startedAt: 1000,
					restartCount: 1,
					recentLogs: ["started ok"],
					lastExitCode: null,
					lastError: null,
				},
			],
		});

		const wakeAgentWait = vi.fn(async () => ({ ok: true, wait: waitItem, runId: "run-wake" }));
		const extendAgentWait = vi.fn(async () => ({ ...waitItem, expiresAt: Date.now() + 25 * 3_600_000 }));
		const closeAgentWait = vi.fn(async () => ({ ...waitItem, status: "closed" as const }));
		const manageSelfExtension = vi.fn(async () => ({ ok: true }));
		const manageBotLabService = vi.fn(async (_name: string, action: string) =>
			action === "logs" ? { ok: true, logs: "line 1\nline 200: healthy" } : { ok: true },
		);

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [makeBot()],
			autonomySnapshot: snapshot,
			loadAutonomySnapshot: vi.fn(async () => snapshot),
			wakeAgentWait,
			extendAgentWait,
			closeAgentWait,
			manageSelfExtension,
			manageBotLabService,
		});

		await mount(<BotAutonomyMonitor />);
		await flush();

		// F-12: Add note, wake with note, extend +24h, and close with note
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-wait-note-toggle="wait-1"]')?.click();
		});
		await act(async () => {
			setReactControlValue(
				document.querySelector<HTMLInputElement>('[data-wait-note-input="wait-1"]'),
				"Tag v2.0 is live",
			);
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-wake-agent-wait="wait-1"]')?.click();
		});
		await flush();
		expect(wakeAgentWait).toHaveBeenCalledWith("wait-1", "Tag v2.0 is live");

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-extend-agent-wait="wait-1"]')?.click();
		});
		await flush();
		expect(extendAgentWait).toHaveBeenCalledWith("wait-1", 24);

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-wait-note-toggle="wait-1"]')?.click();
		});
		await act(async () => {
			setReactControlValue(
				document.querySelector<HTMLInputElement>('[data-wait-note-input="wait-1"]'),
				"Handled manually",
			);
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-close-agent-wait="wait-1"]')?.click();
		});
		await flush();
		expect(closeAgentWait).toHaveBeenCalledWith("wait-1", "Handled manually");

		// F-07: Self-extend Disable + confirmed Rollback + confirmed Remove
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-ext-toggle="csv-helper"]')?.click();
		});
		await flush();
		expect(manageSelfExtension).toHaveBeenCalledWith("csv-helper", "disable", { kind: "extension" });

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-ext-rollback="csv-helper"]')?.click();
		});
		const confirmRollback = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			b => b.textContent?.trim() === "Rollback",
		);
		await act(async () => {
			confirmRollback?.click();
		});
		await flush();
		expect(manageSelfExtension).toHaveBeenCalledWith("csv-helper", "rollback", { kind: "extension" });

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-ext-remove="csv-helper"]')?.click();
		});
		const confirmRemove = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			b => b.textContent?.trim() === "Remove",
		);
		await act(async () => {
			confirmRemove?.click();
		});
		await flush();
		expect(manageSelfExtension).toHaveBeenCalledWith("csv-helper", "remove", { kind: "extension" });

		// F-07: BotLab Service Stop, Restart, and Full Logs (200 lines) modal
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-lab-service-stop="metrics-daemon"]')?.click();
		});
		await flush();
		expect(manageBotLabService).toHaveBeenCalledWith("metrics-daemon", "stop", { botId: "bot-chief" });

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-lab-service-restart="metrics-daemon"]')?.click();
		});
		await flush();
		expect(manageBotLabService).toHaveBeenCalledWith("metrics-daemon", "restart", { botId: "bot-chief" });

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-lab-service-logs="metrics-daemon"]')?.click();
		});
		await flush();
		expect(manageBotLabService).toHaveBeenCalledWith("metrics-daemon", "logs", {
			botId: "bot-chief",
			lines: 200,
		});
		expect(document.querySelector("[data-lab-service-logs-content]")?.textContent).toContain("line 200: healthy");
	});

	it("F-16: surfaces waitingOnResource lock badges across swarm/delegation/split/sidebar/activity and upgrades BotTeammateSplitPanel", async () => {
		const chief = makeBot();
		const scout = makeBot({ id: "bot-scout", name: "Scout", isMain: false, role: "Researcher" });
		const lockedRun = makeRun({
			id: "run-scout-locked",
			botId: scout.id,
			state: "running",
			waitingOnResource: {
				kind: "workspace",
				target: "/repo/app",
				holderBotId: chief.id,
				holderBotName: "Chief",
			},
		});
		const delegation: BotDelegation = {
			id: "del-lock-1",
			workRef: "W-99",
			fromBotId: chief.id,
			toBotId: scout.id,
			goal: "Run migration checks",
			state: "running",
			result: null,
			createdAt: 1000,
			updatedAt: 1000,
		};
		const approval: BotApproval = {
			id: "app-scout-1",
			botId: scout.id,
			runId: lockedRun.id,
			title: "Execute DB migration",
			body: "npx prisma migrate deploy",
			options: ["Allow", "Deny"],
			state: "pending",
			createdAt: 1100,
			resolvedAt: null,
		};
		const msgWithAttachment: BotMessage = {
			id: "msg-att-1",
			botId: scout.id,
			runId: null,
			role: "assistant",
			content: "Attached diagnostic report",
			attachments: [
				{
					id: "att-1",
					kind: "file",
					name: "diag.log",
					mimeType: "text/plain",
					size: 2048,
				},
			],
			source: "chat",
			createdAt: 1050,
		};

		const sendMessage = vi.fn(async () => undefined);
		const resolveApproval = vi.fn(async () => undefined);
		useUiStore.setState({ shiftEnterToSend: true });
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief, scout],
			runs: [lockedRun],
			delegations: [delegation],
			approvals: [approval],
			messages: { [scout.id]: [msgWithAttachment] },
			messagesLoadedByBot: { [scout.id]: true },
			sendMessage,
			resolveApproval,
		});

		await mount(
			<div>
				<DelegationCard delegation={delegation} fromBot={chief} toBot={scout} mode="detailed" />
				<DelegationChainCard
					delegations={[delegation]}
					botsById={new Map([chief, scout].map(b => [b.id, b]))}
					mode="detailed"
					approvals={[]}
				/>
				<BotTeamTopologyGraph delegations={[delegation]} bots={[chief, scout]} />
				<BotTeammateSplitPanel bot={scout} onOpenInMain={vi.fn()} />
				<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />
				<BotActivityPanel botId={scout.id} />
			</div>,
		);
		await flush();

		// Lock badges rendered in every view (DelegationCard, DelegationChainCard, TopologyGraph, SplitPanel, Sidebar, ActivityPanel)
		const lockBadges = document.querySelectorAll('[data-resource-lock-wait="workspace"]');
		expect(lockBadges.length).toBeGreaterThanOrEqual(6);
		expect(document.querySelector('[data-topology-node-lock="workspace"]')).not.toBeNull();

		// BotTeammateSplitPanel renders message attachments
		expect(document.querySelector("[data-bot-message-attachments]")?.textContent).toContain("diag.log");

		// BotTeammateSplitPanel renders inline pending approval and resolves it
		expect(document.querySelector('[data-teammate-approval="app-scout-1"]')?.textContent).toContain(
			"Execute DB migration",
		);
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-teammate-approval-allow="app-scout-1"]')?.click();
		});
		await flush();
		expect(resolveApproval).toHaveBeenCalledWith("app-scout-1", true, "Allow");

		// BotTeammateSplitPanel honors shiftEnterToSend: plain Enter does NOT submit, Shift+Enter submits
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-bot-teammate-input]");
		expect(textarea).not.toBeNull();
		await act(async () => {
			setReactControlValue(textarea, "Proceed carefully");
		});
		const textareaProps = getReactProps(textarea) as {
			onKeyDown?: (e: { key: string; shiftKey: boolean; nativeEvent: Event; preventDefault: () => void }) => void;
		};
		await act(async () => {
			textareaProps.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				nativeEvent: new Event("keydown"),
				preventDefault() {},
			});
		});
		expect(sendMessage).not.toHaveBeenCalled();

		await act(async () => {
			textareaProps.onKeyDown?.({
				key: "Enter",
				shiftKey: true,
				nativeEvent: new Event("keydown"),
				preventDefault() {},
			});
		});
		await flush();
		expect(sendMessage).toHaveBeenCalledWith(scout.id, "Proceed carefully", undefined, null);
	});

	it("W2-14 / W2-15: connectBotOpenTargets consumes cold-start pending target, switches host, preserves drawer, and lets live events win", async () => {
		const openBots = vi.fn();
		const restoreConnection = vi.fn(async () => undefined);
		const loadSavedRemoteHosts = vi.fn(async () => undefined);
		const selectHostTarget = vi.fn(async () => undefined);
		const setActiveTarget = vi.fn();
		const store = { restoreConnection, loadSavedRemoteHosts, selectHostTarget, setActiveTarget };

		// 1. Cold-start pending remote target with drawer
		const pendingTarget: BotOpenTarget = {
			kind: "bot",
			id: "bot-remote-1",
			drawer: "brain",
			hostMode: "remote",
			hostId: "host-prod",
		};
		const dispose1 = connectBotOpenTargets({
			bridge: {
				onOpenTarget: () => () => {},
				consumePendingOpenTarget: vi.fn(async () => pendingTarget),
			},
			openBots,
			getStore: async () => store,
		});
		await flush();
		await flush();

		expect(openBots).toHaveBeenCalledTimes(1);
		expect(restoreConnection).toHaveBeenCalledTimes(1);
		expect(loadSavedRemoteHosts).toHaveBeenCalledTimes(1);
		expect(selectHostTarget).toHaveBeenCalledWith("remote:host-prod", {
			kind: "bot",
			id: "bot-remote-1",
			drawer: "brain",
		});
		expect(setActiveTarget).toHaveBeenCalledWith({
			kind: "bot",
			id: "bot-remote-1",
			drawer: "brain",
		});
		dispose1();

		// 2. Live onOpenTarget arriving before pending resolves supersedes the stale pending target
		openBots.mockClear();
		selectHostTarget.mockClear();
		setActiveTarget.mockClear();
		const pendingDeferred = Promise.withResolvers<BotOpenTarget | null>();
		let liveCb: ((t: BotOpenTarget) => void) | undefined;
		const dispose2 = connectBotOpenTargets({
			bridge: {
				onOpenTarget: cb => {
					liveCb = cb;
					return () => {};
				},
				consumePendingOpenTarget: () => pendingDeferred.promise,
			},
			openBots,
			getStore: async () => store,
		});
		liveCb?.({ kind: "group", id: "grp-docker", hostMode: "local-docker" });
		pendingDeferred.resolve({ kind: "bot", id: "bot-stale", hostMode: "local" });
		await flush();
		await flush();

		expect(selectHostTarget).toHaveBeenCalledTimes(1);
		expect(selectHostTarget).toHaveBeenCalledWith("local-docker", { kind: "group", id: "grp-docker" });
		dispose2();
	});

	it("BotBrainPanel bumps async sequence refs on host switch so stale host file reads never overwrite the new host", async () => {
		const hostARead = Promise.withResolvers<string>();
		const loadBrainFiles = vi.fn(async () => [{ path: "SOUL.md", size: 12, updatedAt: 1000, protected: true }]);
		const loadBrainCommits = vi.fn(async () => []);
		const readBrainFile = vi.fn(() => hostARead.promise);

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			loadBrainFiles,
			loadBrainCommits,
			readBrainFile,
		});

		await mount(<BotBrainPanel />);
		await flush();

		// Start reading SOUL.md on Host A
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-brain-file="SOUL.md"]')?.click();
		});

		// Switch to Remote Host B before Host A's read resolves
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://host-b.example.com", token: "tok-b" },
				connected: true,
				connectionState: "connected",
			});
		});
		await flush();

		// Now Host A's stale read resolves -> must be ignored!
		hostARead.resolve("STALE HOST A SOUL CONTENT");
		await flush();

		expect(document.body.textContent).not.toContain("STALE HOST A SOUL CONTENT");
	});
});
