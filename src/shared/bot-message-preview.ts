import type { BotAttachment, BotViewCard } from "./bot-protocol";

export const BOT_PUNCTUATION_ONLY_RE = /^[\s.。,，:：;；\-–—•·…!?！？]+$/;

export interface BotPreviewInput {
	content?: string | null;
	role?: "user" | "assistant" | "system";
	senderKind?: "user" | "bot" | "system";
	viewCard?: BotViewCard | null;
	attachments?: BotAttachment[] | null;
}

export function stripBotMarkdownPreview(raw: string): string {
	return raw
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`{1,3}([^`]+)`{1,3}/g, "$1")
		.replace(/[*~]+([^*~]+)[*~]+/g, "$1")
		.replace(/(^|[^\w])_+([^_]+)_+(?=$|[^\w])/g, "$1$2")
		.replace(/^#+\s*/gm, "")
		.replace(/^>\s*/gm, "")
		.replace(/\s+/g, " ")
		.trim();
}

export function isHiddenBotStubMessage(msg: BotPreviewInput): boolean {
	const isAssistantOrBot = msg.role === "assistant" || msg.senderKind === "bot";
	if (!isAssistantOrBot) return false;
	if (msg.viewCard) return false;
	if (msg.attachments && msg.attachments.length > 0) return false;
	const trimmed = (msg.content ?? "").trim();
	if (!trimmed) return true;
	return BOT_PUNCTUATION_ONLY_RE.test(trimmed);
}

export function summarizeBotMessagePreview(msg: BotPreviewInput, maxLen = 120): string | null {
	if (isHiddenBotStubMessage(msg)) return null;
	const raw = (msg.content ?? "").trim();
	if (raw) {
		const clean = stripBotMarkdownPreview(raw);
		if (clean) {
			return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
		}
	}
	if (msg.viewCard) {
		const cardLabel = msg.viewCard.title?.trim() || `[${msg.viewCard.kind}]`;
		return cardLabel.length > maxLen ? `${cardLabel.slice(0, maxLen - 1)}…` : cardLabel;
	}
	if (msg.attachments && msg.attachments.length > 0) {
		const first = msg.attachments[0]!;
		const label = msg.attachments.length > 1 ? `[${first.name} +${msg.attachments.length - 1}]` : `[${first.name}]`;
		return label.length > maxLen ? `${label.slice(0, maxLen - 1)}…` : label;
	}
	return null;
}
