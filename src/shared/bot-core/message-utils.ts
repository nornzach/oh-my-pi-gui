import type { BotProfile } from "../bot-protocol";
import { redactBotSecrets } from "./secrets";

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

export const PUNCTUATION_ONLY_RE = /^[\s.。,，:：;；\-–—•·…!?！？]+$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPassReply(text: string): boolean {
	return /^\[pass\]$/i.test(text.trim());
}

export function startOfTodayMs(now = Date.now()): number {
	const d = new Date(now);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
}

export function parseQualifiedModel(raw: string): { provider: string; modelId: string } | null {
	const trimmed = raw.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return null;
	return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

/** Slice up to `maxUnits` UTF-16 code units without splitting a surrogate pair. */
export function safeSlice(input: string, maxUnits: number): string {
	if (!Number.isFinite(maxUnits) || maxUnits <= 0) return "";
	const cap = Math.floor(maxUnits);
	if (input.length <= cap) return input;
	const lastCode = input.charCodeAt(cap - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		return input.slice(0, cap - 1);
	}
	return input.slice(0, cap);
}

export async function runWithConcurrency<T>(
	items: readonly T[],
	limit: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	const concurrency = Number.isFinite(limit) ? Math.floor(limit) : 1;
	if (items.length <= 1 || concurrency <= 1) {
		for (const item of items) await worker(item);
		return;
	}
	let cursor = 0;
	const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		for (;;) {
			const idx = cursor++;
			if (idx >= items.length) break;
			await worker(items[idx]!);
		}
	});
	await Promise.all(runners);
}

export function messageHasToolCall(message: unknown): boolean {
	if (!isRecord(message)) return false;
	if (message.stopReason === "toolUse") return true;
	if (!Array.isArray(message.content)) return false;
	return message.content.some(block => isRecord(block) && (block.type === "toolCall" || block.type === "tool_use"));
}

export function isTrivialToolPreamble(message: unknown, text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	return messageHasToolCall(message) && PUNCTUATION_ONLY_RE.test(trimmed);
}

export function textFromMessage(message: unknown): string {
	if (!isRecord(message)) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.flatMap(block => {
			if (!isRecord(block)) return [];
			if (block.type === "text" && typeof block.text === "string") return [block.text];
			if (block.type === "thinking" && block.narration === true && typeof block.thinking === "string") {
				return [block.thinking];
			}
			return [];
		})
		.join("");
}

const TOOL_PREVIEW_REDACT_WINDOW = 4_096;
const TOOL_PREVIEW_MAX_CHARS = 600;

export function formatToolPreview(result: unknown): string | null {
	if (result === undefined || result === null) return null;
	let raw: string;
	if (typeof result === "string") {
		raw = result;
	} else if (isRecord(result) && Array.isArray(result.content)) {
		const texts = result.content
			.flatMap(item => (isRecord(item) && typeof item.text === "string" ? [item.text] : []))
			.join("\n");
		if (texts) {
			raw = texts;
		} else {
			try {
				raw = JSON.stringify(result);
			} catch {
				raw = String(result);
			}
		}
	} else {
		try {
			raw = JSON.stringify(result);
		} catch {
			raw = String(result);
		}
	}
	// Redact over a wider window before slicing so secrets straddling char 600 are never truncated unredacted (#15).
	return safeSlice(redactBotSecrets(safeSlice(raw, TOOL_PREVIEW_REDACT_WINDOW)), TOOL_PREVIEW_MAX_CHARS);
}

export function extractBriefMission(instructions: string): string {
	const lines = instructions
		.split(/\r?\n/)
		.map(line =>
			line
				.replace(/^#+\s*/, "")
				.replace(/^[-*•]\s*/, "")
				.trim(),
		)
		.filter(
			line =>
				line.length > 0 &&
				!/^(?:核心定位|工作方式|沟通风格|输出规范|mission|operating|communication|output)/i.test(line),
		);
	const first = lines[0] ?? "";
	if (first.length <= 96) return first;
	return `${safeSlice(first, 95)}…`;
}

export const TRANSIENT_SESSION_SWITCH_ERROR_RE = /\b(busy|streaming|timeout|timed out|closed|disconnect|aborted)\b/i;

export const UNSUPPORTED_RPC_COMMAND_RE =
	/unknown(?:\s+command)?|unsupported(?:\s+command)?|not supported|not implemented|invalid command|unrecognized/i;

export const MODEL_SWITCH_FALLBACK_ERROR_RE = /unknown|unexpected|additional|not found|provider|modelId/i;

/**
 * Core `switch_session`, `new_session`, and `open_session` return `{ success: true, data: { cancelled: true } }`
 * (NOT `success: false`) whenever a cwd-mismatch guard or `session_before_switch` hook vetoes the transition.
 */
export function isRpcSessionChangeCancelled(res: { success?: boolean; data?: unknown } | null | undefined): boolean {
	return Boolean(res && isRecord(res.data) && res.data.cancelled === true);
}

export function buildSubBotCheckInMessage(bot: BotProfile, creatorName?: string): string {
	const zh = CJK_CHAR_RE.test(`${bot.name} ${bot.role ?? ""} ${bot.instructions}`);
	const brief = extractBriefMission(bot.instructions);
	if (zh) {
		const rolePart = bot.role ? `（${bot.role}）` : "";
		const fromPart = creatorName ? `已收到 ${creatorName} 安排的职责定位` : "已就绪";
		return brief
			? `已就位，我是 **${bot.name}**${rolePart}。${fromPart}：\n\n> ${brief}\n\n随时可以直接给我发消息、图片、视频或文件，也可以等待主控派发任务。`
			: `已就位，我是 **${bot.name}**${rolePart}。随时可以开始工作，直接告诉我你的目标或发来相关文件。`;
	}
	const rolePart = bot.role ? ` (${bot.role})` : "";
	const fromPart = creatorName ? `I've received my brief from ${creatorName}` : "I'm ready to help";
	return brief
		? `Ready to go — I'm **${bot.name}**${rolePart}. ${fromPart}:\n\n> ${brief}\n\nSend me a task, image, video, or file anytime, or let Chief dispatch work to me.`
		: `Ready to go — I'm **${bot.name}**${rolePart}. Tell me what you'd like to tackle first.`;
}
