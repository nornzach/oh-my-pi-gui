import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BotGroup,
	BotGroupMessage,
	BotGroupSession,
	BotMessage,
	BotProfile,
	BotThread,
} from "../../shared/bot-protocol";
import { useBotHostStore } from "../stores/bot-host";
import { useToastStore } from "../stores/toast";
import {
	buildBotPrintableHtml,
	exportActiveBotTarget,
	exportBotTarget,
	formatBotTranscriptJson,
	formatBotTranscriptMarkdown,
} from "./bot-export";

function makeBot(id: string, name: string): BotProfile {
	return {
		id,
		name,
		avatar: name.slice(0, 2).toUpperCase(),
		instructions: "",
		model: "claude-sonnet-4-6",
		engine: "omp",
		status: "ready",
		approvalMode: "smart-auto",
		role: "Lead Engineer",
		createdAt: 1_000,
		updatedAt: 1_000,
	};
}

function makeMessage(overrides: Partial<BotMessage> & { id: string; botId: string }): BotMessage {
	return {
		runId: "run-1",
		role: "assistant",
		content: "Hello",
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeGroup(): BotGroup {
	return {
		id: "grp-1",
		name: "Release War Room",
		notice: "",
		memberIds: ["b-chief", "b-ops"],
		adminBotId: "b-chief",
		mode: "everyone",
		workDir: null,
		createdAt: 1_000,
		updatedAt: 1_000,
	};
}

function makeGroupSession(): BotGroupSession {
	return {
		id: "sess-1",
		groupId: "grp-1",
		groupName: "Release War Room",
		initiatedByBotId: "b-chief",
		originRunId: "run-origin",
		topic: "Ship v3.0",
		status: "concluded",
		currentRound: 2,
		maxRounds: 3,
		participantIds: ["b-chief", "b-ops"],
		activeSpeakerIds: [],
		passedByRound: {},
		conclusionSummary: "Consensus: cut release branch tonight.",
		humanIntervened: false,
		startedAt: 1_700_000_010_000,
		endedAt: 1_700_000_060_000,
	};
}

describe("bot-export (F-21)", () => {
	const origWindow = (globalThis as Record<string, unknown>).window;

	beforeEach(() => {
		useToastStore.setState({ toasts: [] });
		(globalThis as Record<string, unknown>).window = origWindow;
	});

	it("formats Bot DM + branch transcripts to Markdown, escaped printable HTML, and structured JSON while skipping hidden stubs", () => {
		const bot = makeBot("b-chief", "Chief");
		const thread: BotThread = {
			id: "th-1",
			botId: "b-chief",
			parentThreadId: null,
			branchMessageId: "m-1",
			title: "Latency Investigation",
			archived: false,
			createdAt: 1_700_000_000_000,
			updatedAt: 1_700_000_000_000,
		};
		const messages: BotMessage[] = [
			makeMessage({
				id: "m-1",
				botId: "b-chief",
				role: "user",
				content: "Check <script>alert(1)</script> latency",
				attachments: [{ id: "att-1", kind: "file", name: "trace.json", mimeType: "application/json", size: 42 }],
			}),
			makeMessage({ id: "m-stub", botId: "b-chief", role: "assistant", content: "..." }),
			makeMessage({
				id: "m-2",
				botId: "b-chief",
				role: "assistant",
				senderBotId: "b-chief",
				content: "Fixed p99 latency from 420ms to 38ms.",
			}),
		];

		const data = {
			kind: "bot" as const,
			title: "Chief — Latency Investigation",
			targetId: "b-chief",
			hostMode: "local" as const,
			exportedAt: "2027-01-01T00:00:00.000Z",
			bot,
			thread,
			bots: [bot],
			messages,
		};

		const md = formatBotTranscriptMarkdown(data);
		expect(md).toContain("# Chief — Latency Investigation");
		expect(md).toContain("- Branch: Latency Investigation");
		expect(md).toContain("- Attachment: trace.json (application/json)");
		expect(md).toContain("Fixed p99 latency from 420ms to 38ms.");
		expect(md).not.toContain("\n...\n");

		const html = buildBotPrintableHtml(data);
		expect(html).toContain("<!DOCTYPE html>");
		expect(html).toContain("Chief — Latency Investigation");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).not.toContain("<script>alert(1)</script>");

		const parsed = JSON.parse(formatBotTranscriptJson(data)) as {
			version: number;
			kind: string;
			thread: { id: string } | null;
			messages: BotMessage[];
		};
		expect(parsed.version).toBe(1);
		expect(parsed.kind).toBe("bot");
		expect(parsed.thread?.id).toBe("th-1");
		expect(parsed.messages.map(m => m.id)).toEqual(["m-1", "m-2"]);
	});

	it("formats Group Chat transcripts including War-Room sessions across Markdown, HTML, and JSON", () => {
		const chief = makeBot("b-chief", "Chief");
		const ops = makeBot("b-ops", "Ops");
		const group = makeGroup();
		const session = makeGroupSession();
		const groupMessages: BotGroupMessage[] = [
			{
				id: "gm-1",
				groupId: "grp-1",
				runId: null,
				senderKind: "user",
				senderBotId: null,
				content: "Ready to ship?",
				mentions: [],
				intent: "visible",
				createdAt: 1_700_000_020_000,
			},
			{
				id: "gm-2",
				groupId: "grp-1",
				runId: "run-2",
				senderKind: "bot",
				senderBotId: "b-ops",
				content: "CI is green across all 3 platforms.",
				mentions: [],
				intent: "visible",
				stance: "synthesis",
				createdAt: 1_700_000_030_000,
			},
		];

		const data = {
			kind: "group" as const,
			title: group.name,
			targetId: group.id,
			hostMode: "remote" as const,
			exportedAt: "2027-01-01T00:00:00.000Z",
			group,
			bots: [chief, ops],
			groupMessages,
			groupSessions: [session],
		};

		const md = formatBotTranscriptMarkdown(data);
		expect(md).toContain("## War-Room Sessions");
		expect(md).toContain("### Ship v3.0");
		expect(md).toContain("round 2/3");
		expect(md).toContain("Consensus: cut release branch tonight.");
		expect(md).toContain("## Ops [synthesis]");

		const html = buildBotPrintableHtml(data);
		expect(html).toContain("War-Room: Ship v3.0 (concluded, round 2/3)");
		expect(html).toContain("CI is green across all 3 platforms.");

		const parsed = JSON.parse(formatBotTranscriptJson(data)) as {
			kind: string;
			groupSessions: BotGroupSession[];
			messages: BotGroupMessage[];
		};
		expect(parsed.kind).toBe("group");
		expect(parsed.groupSessions).toHaveLength(1);
		expect(parsed.messages).toHaveLength(2);
	});

	it("exports active Bot DM/branch and Group chats via window.omp.system.saveTextFile and handles empty/cancelled gracefully", async () => {
		const saveTextFile = vi.fn(async () => ({ saved: true, path: "/tmp/chief.html" }));
		(globalThis as Record<string, unknown>).window = {
			omp: { system: { saveTextFile } },
		};

		const emptyResult = await exportBotTarget("markdown", {
			kind: "bot",
			title: "Empty",
			targetId: "b-empty",
			messages: [],
		});
		expect(emptyResult).toBe(false);
		expect(saveTextFile).not.toHaveBeenCalled();

		const chief = makeBot("b-chief", "Chief");
		useBotHostStore.setState({
			hostMode: "local",
			bots: [chief],
			groups: [makeGroup()],
			activeBotId: chief.id,
			activeTarget: { kind: "bot", id: chief.id },
			activeThreadIdByBot: {},
			messages: {
				[chief.id]: [makeMessage({ id: "m-exp-1", botId: chief.id, content: "Export me" })],
			},
			messagesLoadedByBot: { [chief.id]: true },
			groupMessages: {
				"grp-1": [
					{
						id: "gm-exp-1",
						groupId: "grp-1",
						runId: "r-1",
						senderKind: "bot",
						senderBotId: chief.id,
						content: "Group line",
						mentions: [],
						intent: "visible",
						createdAt: 1_700_000_050_000,
					},
				],
			},
			groupMessagesLoaded: { "grp-1": true },
			groupSessions: [makeGroupSession()],
		});

		const exportedHtml = await exportActiveBotTarget("html");
		expect(exportedHtml).toBe(true);
		expect(saveTextFile).toHaveBeenCalledWith(
			expect.objectContaining({
				defaultPath: "chief.html",
				content: expect.stringContaining("Export me"),
			}),
		);

		saveTextFile.mockResolvedValueOnce({ saved: false, path: "" });
		useBotHostStore.setState({ activeTarget: { kind: "group", id: "grp-1" } });
		const cancelled = await exportActiveBotTarget("json");
		expect(cancelled).toBe(false);
		expect(saveTextFile).toHaveBeenLastCalledWith(
			expect.objectContaining({
				defaultPath: "release-war-room.json",
				content: expect.stringContaining("Consensus: cut release branch tonight."),
			}),
		);
	});
});
