import type { BotDelegation, BotProfile, BotToolStep } from "../../../shared/bot-protocol";

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

const TECHNICAL_JARGON_RE =
	/\b(?:bot_routine|action\s*=\s*\w+|schedule_type|every_minutes|delegate_work|dispatch_work|wait_work|swarm_fanout|cancel_work|show_view|bot_remember|bot_recall|request_id|deliver_to|cron|nextRunAt|routineId)\b/i;

const KEY_VALUE_DUMP_RE = /\b[a-z][a-z0-9_]{2,}\s*[:=]\s*\S+.*\b[a-z][a-z0-9_]{2,}\s*[:=]\s*\S+/i;

function safeTruncate(text: string, maxUnits: number): string {
	if (text.length <= maxUnits) return text;
	let end = maxUnits;
	const code = text.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	return `${text.slice(0, end).trimEnd()}…`;
}

function extractRoutineName(goal: string): string | null {
	const patterns = [
		/(?:^|[\s\-•·*])name\s*[:=]\s*["'「『]?([^"\n'」』,，;；]+?)(?:\s+-\s+|\s+[a-z_]+\s*[:=]|\s*$|[,"'」』，;；\n])/i,
		/(?:定时任务|routine)\s*[「『"'《]([^」』"'》\n]+)[」』"'》]/i,
		/["'「『]([^"'」』\n]{2,30})["'」』]\s*(?:定时任务|routine)/i,
	];
	for (const pattern of patterns) {
		const match = pattern.exec(goal);
		const candidate = match?.[1]?.trim();
		if (candidate && candidate.length <= 36) return candidate;
	}
	return null;
}

function cleanPlainSummary(raw: string): string {
	const cleaned = raw
		.replace(/`[^`]*`/g, "")
		.replace(/\s+/g, " ")
		.replace(/^[-•*\s]+/, "")
		.replace(/[-•*\s]+$/, "")
		.trim();
	if (!cleaned) return "";
	return safeTruncate(cleaned, 42);
}

/**
 * Produce a concise, human-friendly 1-line summary for a bot-to-bot delegation.
 * Prefers the explicit `summary` field; falls back to extracting natural intent from `goal`
 * without leaking internal tool names or parameter dumps.
 */
export function formatDelegationSummary(delegation: BotDelegation, t: TranslateFn): string {
	const explicit = delegation.summary?.trim();
	if (explicit && !TECHNICAL_JARGON_RE.test(explicit)) {
		const cleaned = cleanPlainSummary(explicit);
		if (cleaned) return cleaned;
	}

	const goal = typeof delegation.goal === "string" ? delegation.goal.trim() : "";
	if (!goal) return t("bots.delegation.summaryFallback");

	if (/\bbot_routine\b|\brecurring\s+routine\b|定时任务|周期任务/i.test(goal)) {
		const routineName = extractRoutineName(goal);
		if (/\baction\s*=\s*delete\b|删除|移除/i.test(goal)) {
			return routineName
				? t("bots.delegation.summaryRoutineDeleteNamed", { name: routineName })
				: t("bots.delegation.summaryRoutineDelete");
		}
		if (/\baction\s*=\s*pause\b|暂停/i.test(goal)) {
			return routineName
				? t("bots.delegation.summaryRoutinePauseNamed", { name: routineName })
				: t("bots.delegation.summaryRoutinePause");
		}
		if (/\baction\s*=\s*update\b|修改|更新/i.test(goal)) {
			return routineName
				? t("bots.delegation.summaryRoutineUpdateNamed", { name: routineName })
				: t("bots.delegation.summaryRoutineUpdate");
		}
		if (/\baction\s*=\s*create\b|创建|新建|设置/i.test(goal)) {
			return routineName
				? t("bots.delegation.summaryRoutineCreateNamed", { name: routineName })
				: t("bots.delegation.summaryRoutineCreate");
		}
		return t("bots.delegation.summaryFallback");
	}

	const firstLine = goal.split(/\r?\n/)[0]?.trim() ?? "";
	const withoutUrlsAndTimes = firstLine.replace(/https?:\/\/\S+/gi, "").replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "");
	if (!firstLine || TECHNICAL_JARGON_RE.test(firstLine) || KEY_VALUE_DUMP_RE.test(withoutUrlsAndTimes)) {
		return t("bots.delegation.summaryFallback");
	}

	const cleaned = cleanPlainSummary(firstLine);
	return cleaned || t("bots.delegation.summaryFallback");
}

/**
 * Map a currently running tool step into a calm, colloquial human progress phrase
 * when technical tool step bars are hidden.
 */
export function friendlyToolProgressLabel(
	step: BotToolStep | undefined,
	botsById: Map<string, BotProfile>,
	t: TranslateFn,
): string | null {
	if (!step) return null;
	const name = (step.toolName ?? "").toLowerCase();
	const args = step.args && typeof step.args === "object" ? step.args : undefined;
	if (name.includes("routine") || name.includes("check_back")) {
		return t("bots.progress.routine");
	}
	if (name === "create_bot" || name === "update_bot" || name === "configure_self") {
		return t("bots.progress.configuringBot");
	}
	if (/(?:^|[._:/-])(swarm_fanout|cancel_work)$/.test(name)) {
		return t("bots.progress.coordinatingTeam");
	}
	if (/(?:^|[._:/-])(delegate_work|dispatch_work|wait_work)$/.test(name)) {
		const rawTarget =
			typeof args?.to === "string" ? args.to.trim() : typeof args?.toBotId === "string" ? args.toBotId.trim() : "";
		const targetBot = rawTarget
			? (botsById.get(rawTarget) ??
				Array.from(botsById.values()).find(b => b.name.toLowerCase() === rawTarget.toLowerCase()))
			: undefined;
		const targetName = targetBot?.name || rawTarget;
		return targetName ? t("bots.progress.coordinatingWith", { name: targetName }) : t("bots.progress.coordinating");
	}
	if (name.includes("open_url") || name.includes("browser") || name.includes("web")) {
		return t("bots.progress.browsing");
	}
	if (name.startsWith("computer_") || name.includes("screenshot")) {
		return t("bots.progress.desktop");
	}
	if (
		name.includes("read") ||
		name.includes("grep") ||
		name.includes("find") ||
		name.includes("search") ||
		name.includes("recall") ||
		name === "list_bots"
	) {
		return t("bots.progress.lookingUp");
	}
	if (name === "bot_remember") {
		return t("bots.progress.savingMemory");
	}
	return t("bots.progress.working");
}

const KNOWN_RISK_CODES = new Set([
	"destructive_delete",
	"privilege_escalation",
	"sensitive_path",
	"destructive_git",
	"destructive_infra",
	"remote_code_pipe",
	"system_control",
	"foreground_control",
	"irreversible_external",
]);

export function formatRiskReasonLabel(riskReason: string | null | undefined, t: TranslateFn): string | null {
	if (!riskReason) return null;
	if (KNOWN_RISK_CODES.has(riskReason)) {
		return t(`bots.risk.${riskReason}`);
	}
	return t("bots.risk.generic");
}
