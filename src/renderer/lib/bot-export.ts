/**
 * Multi-format export for Bot DM (including branches) and Group Chats (including
 * War-Room sessions): Markdown, printable HTML (reusing `export-session.ts`), and JSON (F-21).
 */

import { isHiddenBotStubMessage } from "../../shared/bot-message-preview";
import type {
	BotAttachment,
	BotGroup,
	BotGroupMessage,
	BotGroupSession,
	BotHostMode,
	BotMessage,
	BotProfile,
	BotThread,
} from "../../shared/bot-protocol";
import type { AgentMessage } from "../../shared/rpc-types";
import { useBotHostStore } from "../stores/bot-host";
import { toast } from "../stores/toast";
import { buildPrintableHtml } from "./export-session";
import { translate } from "./i18n";

export type BotExportFormat = "markdown" | "html" | "json";

export interface BotExportData {
	kind: "bot" | "group";
	title: string;
	targetId: string;
	hostMode?: BotHostMode;
	exportedAt?: string;
	bot?: BotProfile | null;
	thread?: BotThread | null;
	group?: BotGroup | null;
	bots?: BotProfile[];
	messages?: BotMessage[];
	groupMessages?: BotGroupMessage[];
	groupSessions?: BotGroupSession[];
}

function fileStemFor(title: string): string {
	const slug = title
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff_-]+/gi, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return slug || "bot-chat";
}

function formatTimestamp(ms: number | null | undefined): string {
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
	try {
		return new Date(ms).toISOString();
	} catch {
		return "";
	}
}

function formatAttachmentLines(attachments?: BotAttachment[]): string[] {
	if (!attachments || attachments.length === 0) return [];
	return attachments.map(att => {
		const mime = att.mimeType ? ` (${att.mimeType})` : "";
		return `- Attachment: ${att.name || att.id}${mime}`;
	});
}

function buildBotNameLookup(data: BotExportData): Map<string, string> {
	const lookup = new Map<string, string>();
	for (const bot of data.bots ?? []) {
		lookup.set(bot.id, bot.name);
	}
	if (data.bot) {
		lookup.set(data.bot.id, data.bot.name);
	}
	return lookup;
}

function visibleBotMessages(messages?: BotMessage[]): BotMessage[] {
	return (messages ?? []).filter(msg => !isHiddenBotStubMessage(msg));
}

function formatGroupSessionBlock(session: BotGroupSession): string {
	const lines: string[] = [];
	const header = `${translate("bots.export.warRoomLabel")}: ${session.topic || session.id} (${session.status}, round ${session.currentRound}/${session.maxRounds})`;
	lines.push(header);
	const started = formatTimestamp(session.startedAt);
	const ended = formatTimestamp(session.endedAt);
	if (started || ended) {
		lines.push(`Window: ${started || "?"}${ended ? ` -> ${ended}` : ""}`);
	}
	if (session.conclusionSummary?.trim()) {
		lines.push("", session.conclusionSummary.trim());
	}
	return lines.join("\n").trim();
}

/** Render a Bot DM/Branch or Group Chat (with War-Room sessions) to readable Markdown. */
export function formatBotTranscriptMarkdown(data: BotExportData): string {
	const exportedAt = data.exportedAt ?? new Date().toISOString();
	const botNames = buildBotNameLookup(data);
	const lines: string[] = [`# ${data.title}`, ""];

	const meta: string[] = [`- Exported: ${exportedAt}`];
	if (data.hostMode) meta.push(`- Host mode: ${data.hostMode}`);
	if (data.kind === "bot") {
		if (data.bot?.role) meta.push(`- Role: ${data.bot.role}`);
		if (data.bot?.model) meta.push(`- Model: ${data.bot.model}`);
		if (data.thread) meta.push(`- ${translate("bots.export.branchLabel")}: ${data.thread.title || data.thread.id}`);
	} else if (data.group) {
		const members = data.group.memberIds.map(id => botNames.get(id) ?? id);
		if (members.length > 0) meta.push(`- Members: ${members.join(", ")}`);
		meta.push(`- Dispatch mode: ${data.group.mode}`);
	}
	lines.push(...meta, "");

	if (data.kind === "group") {
		const sessions = data.groupSessions ?? [];
		if (sessions.length > 0) {
			lines.push(`## ${translate("bots.export.warRoomSessionsHeading")}`, "");
			for (const session of sessions) {
				lines.push(`### ${session.topic || session.id}`, "");
				lines.push(
					`- Status: ${session.status} (round ${session.currentRound}/${session.maxRounds})`,
					...(session.startedAt ? [`- Started: ${formatTimestamp(session.startedAt)}`] : []),
					...(session.endedAt ? [`- Ended: ${formatTimestamp(session.endedAt)}`] : []),
					"",
				);
				if (session.conclusionSummary?.trim()) {
					lines.push(session.conclusionSummary.trim(), "");
				}
			}
		}

		const groupMsgs = data.groupMessages ?? [];
		for (const msg of groupMsgs) {
			const sender =
				msg.senderKind === "user"
					? translate("bots.export.speakerYou")
					: msg.senderKind === "system"
						? translate("bots.export.speakerSystem")
						: (msg.senderBotId && botNames.get(msg.senderBotId)) ||
							msg.companionLabel?.trim() ||
							translate("bots.export.speakerBot");
			const tags: string[] = [];
			if (msg.stance) tags.push(msg.stance);
			if (msg.intent && msg.intent !== "visible") tags.push(msg.intent);
			const ts = formatTimestamp(msg.createdAt);
			const suffixParts = [...(tags.length > 0 ? [`[${tags.join(", ")}]`] : []), ...(ts ? [`(${ts})`] : [])];
			lines.push(`## ${sender}${suffixParts.length > 0 ? ` ${suffixParts.join(" ")}` : ""}`, "");
			const attLines = formatAttachmentLines(msg.attachments);
			if (attLines.length > 0) lines.push(...attLines, "");
			if (msg.content.trim()) lines.push(msg.content.trim(), "");
		}
		return `${lines.join("\n").trimEnd()}\n`;
	}

	const msgs = visibleBotMessages(data.messages);
	for (const msg of msgs) {
		const sender =
			msg.role === "user"
				? translate("bots.export.speakerYou")
				: msg.role === "system"
					? translate("bots.export.speakerSystem")
					: (msg.senderBotId && botNames.get(msg.senderBotId)) ||
						data.bot?.name ||
						translate("bots.export.speakerBot");
		const ts = formatTimestamp(msg.createdAt);
		lines.push(`## ${sender}${ts ? ` (${ts})` : ""}`, "");
		const attLines = formatAttachmentLines(msg.attachments);
		if (attLines.length > 0) lines.push(...attLines, "");
		if (msg.content.trim()) lines.push(msg.content.trim(), "");
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * Render a Bot DM/Branch or Group Chat to self-contained printable HTML,
 * delegating document scaffolding and HTML escaping to `buildPrintableHtml`.
 */
export function buildBotPrintableHtml(data: BotExportData): string {
	const botNames = buildBotNameLookup(data);
	const synthetic: AgentMessage[] = [];

	if (data.kind === "group") {
		for (const session of data.groupSessions ?? []) {
			synthetic.push({
				role: "system",
				content: formatGroupSessionBlock(session),
				timestamp: session.startedAt,
			});
		}
		for (const msg of data.groupMessages ?? []) {
			const sender =
				msg.senderKind === "user"
					? translate("bots.export.speakerYou")
					: msg.senderKind === "system"
						? translate("bots.export.speakerSystem")
						: (msg.senderBotId && botNames.get(msg.senderBotId)) ||
							msg.companionLabel?.trim() ||
							translate("bots.export.speakerBot");
			const ts = formatTimestamp(msg.createdAt);
			const attLines = formatAttachmentLines(msg.attachments);
			const parts = [
				`[${sender}${msg.stance ? ` · ${msg.stance}` : ""}${ts ? ` · ${ts}` : ""}]`,
				...attLines,
				msg.content.trim(),
			].filter(Boolean);
			synthetic.push({
				role: msg.senderKind === "user" ? "user" : msg.senderKind === "system" ? "system" : "assistant",
				content: parts.join("\n\n"),
				timestamp: msg.createdAt,
			});
		}
		return buildPrintableHtml(data.title, synthetic);
	}

	if (data.thread) {
		synthetic.push({
			role: "system",
			content: `${translate("bots.export.branchLabel")}: ${data.thread.title || data.thread.id}`,
			timestamp: data.thread.createdAt,
		});
	}
	for (const msg of visibleBotMessages(data.messages)) {
		const sender =
			msg.role === "user"
				? translate("bots.export.speakerYou")
				: msg.role === "system"
					? translate("bots.export.speakerSystem")
					: (msg.senderBotId && botNames.get(msg.senderBotId)) ||
						data.bot?.name ||
						translate("bots.export.speakerBot");
		const ts = formatTimestamp(msg.createdAt);
		const attLines = formatAttachmentLines(msg.attachments);
		const parts = [`[${sender}${ts ? ` · ${ts}` : ""}]`, ...attLines, msg.content.trim()].filter(Boolean);
		synthetic.push({
			role: msg.role,
			content: parts.join("\n\n"),
			timestamp: msg.createdAt,
		});
	}
	return buildPrintableHtml(data.title, synthetic);
}

/** Render a Bot DM/Branch or Group Chat to structured JSON. */
export function formatBotTranscriptJson(data: BotExportData): string {
	const exportedAt = data.exportedAt ?? new Date().toISOString();
	const payload =
		data.kind === "group"
			? {
					version: 1,
					exportedAt,
					kind: "group" as const,
					hostMode: data.hostMode ?? null,
					targetId: data.targetId,
					title: data.title,
					group: data.group ?? null,
					groupSessions: data.groupSessions ?? [],
					messages: data.groupMessages ?? [],
				}
			: {
					version: 1,
					exportedAt,
					kind: "bot" as const,
					hostMode: data.hostMode ?? null,
					targetId: data.targetId,
					title: data.title,
					bot: data.bot ?? null,
					thread: data.thread ?? null,
					messages: visibleBotMessages(data.messages),
				};
	return `${JSON.stringify(payload, null, 2)}\n`;
}

function hasExportableContent(data: BotExportData): boolean {
	if (data.kind === "group") {
		return (data.groupMessages?.length ?? 0) > 0 || (data.groupSessions?.length ?? 0) > 0;
	}
	return visibleBotMessages(data.messages).length > 0;
}

/** Save an already-assembled Bot/Group transcript to a user-chosen file via Electron's native save dialog. */
export async function exportBotTarget(format: BotExportFormat, data: BotExportData): Promise<boolean> {
	if (!hasExportableContent(data)) {
		toast({ variant: "info", message: translate("dump.empty") });
		return false;
	}
	const stem = fileStemFor(data.title);
	let ext: string;
	let filterName: string;
	let extensions: string[];
	let content: string;
	switch (format) {
		case "markdown":
			ext = "md";
			filterName = "Markdown";
			extensions = ["md", "markdown"];
			content = formatBotTranscriptMarkdown(data);
			break;
		case "html":
			ext = "html";
			filterName = "HTML";
			extensions = ["html", "htm"];
			content = buildBotPrintableHtml(data);
			break;
		case "json":
			ext = "json";
			filterName = "JSON";
			extensions = ["json"];
			content = formatBotTranscriptJson(data);
			break;
	}
	const saved = await window.omp.system.saveTextFile({
		defaultPath: `${stem}.${ext}`,
		filters: [{ name: filterName, extensions }],
		content,
	});
	if (saved.error) throw new Error(saved.error);
	if (!saved.saved) return false;
	toast({ variant: "success", title: translate("export.sessionExported"), message: saved.path ?? "" });
	return true;
}

/** Export the currently active Bot DM (or selected branch) or Group Chat from `useBotHostStore`. */
export async function exportActiveBotTarget(format: BotExportFormat): Promise<boolean> {
	const store = useBotHostStore.getState();
	const target = store.activeTarget ?? (store.activeBotId ? { kind: "bot" as const, id: store.activeBotId } : null);
	if (!target) {
		toast({ variant: "info", message: translate("dump.empty") });
		return false;
	}

	if (target.kind === "group") {
		if (!store.groupMessagesLoaded[target.id]) {
			await store.loadGroupMessages(target.id);
		}
		const fresh = useBotHostStore.getState();
		const group = fresh.groups.find(g => g.id === target.id) ?? null;
		const groupMessages = fresh.groupMessages[target.id] ?? [];
		const groupSessions = fresh.groupSessions.filter(s => s.groupId === target.id);
		return exportBotTarget(format, {
			kind: "group",
			title: group?.name ?? target.id,
			targetId: target.id,
			hostMode: fresh.hostMode,
			group,
			bots: fresh.bots,
			groupMessages,
			groupSessions,
		});
	}

	const activeThreadId = store.activeThreadIdByBot[target.id] ?? null;
	if (activeThreadId) {
		if (!store.threadMessagesLoaded[activeThreadId]) {
			await store.loadThreadMessages(target.id, activeThreadId);
		}
	} else if (!store.messagesLoadedByBot[target.id]) {
		await store.loadMessages(target.id);
	}
	const fresh = useBotHostStore.getState();
	const bot = fresh.bots.find(b => b.id === target.id) ?? null;
	const thread = activeThreadId
		? ((fresh.threadsByBot[target.id] ?? []).find(t => t.id === activeThreadId) ?? null)
		: null;
	const messages = activeThreadId ? (fresh.threadMessages[activeThreadId] ?? []) : (fresh.messages[target.id] ?? []);
	const baseTitle = bot?.name ?? target.id;
	const title = thread?.title ? `${baseTitle} — ${thread.title}` : baseTitle;
	return exportBotTarget(format, {
		kind: "bot",
		title,
		targetId: target.id,
		hostMode: fresh.hostMode,
		bot,
		thread,
		bots: fresh.bots,
		messages,
	});
}
