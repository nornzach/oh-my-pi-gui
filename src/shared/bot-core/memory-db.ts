import { randomUUID } from "node:crypto";
import type {
	BotBriefing,
	BotBriefingRating,
	BotBriefingTier,
	BotDeferredApproval,
	BotDeferredApprovalStatus,
	BotEvolutionEntry,
	BotEvolutionKind,
	BotEvolutionStatus,
	BotFeedbackEvent,
	BotFeedbackSignal,
	BotHumanRequest,
	BotHumanRequestKind,
	BotHumanRequestStatus,
	BotInnerThought,
	BotInnerThoughtCategory,
	BotInnerThoughtStatus,
	BotMemoryFilter,
	BotMemoryItem,
	BotMemoryKind,
	BotMemoryScope,
	BotMemorySourceKind,
	BotMemorySyncDelta,
	BotMemoryTrustLevel,
	BotOpenLoop,
	BotOpenLoopKind,
	BotOpenLoopStatus,
	BotSkillStat,
	CreateBotMemoryInput,
	UpdateBotMemoryInput,
} from "../bot-protocol";
import { safeSlice } from "./message-utils";
import { redactBotSecrets } from "./secrets";

/**
 * Minimal synchronous SQL adapter unifying `node:sqlite` (`DatabaseSync.prepare`)
 * and `bun:sqlite` (`Database.query`) so both runtimes share ONE FTS5 memory & executive engine.
 */
export interface BotMemorySqlAdapter {
	exec(sql: string): void;
	get<T>(sql: string, ...params: unknown[]): T | null;
	all<T>(sql: string, ...params: unknown[]): T[];
	run(sql: string, ...params: unknown[]): { changes: number };
}

interface SqlitePreparedLike {
	get(...params: unknown[]): unknown;
	all(...params: unknown[]): unknown[];
	run(...params: unknown[]): { changes?: number | bigint };
}

export function createNodeSqliteMemoryAdapter(db: {
	exec(sql: string): void;
	prepare(sql: string): SqlitePreparedLike;
}): BotMemorySqlAdapter {
	return {
		exec: sql => db.exec(sql),
		get: <T>(sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as T | undefined) ?? null,
		all: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
		run: (sql: string, ...params: unknown[]) => ({ changes: Number(db.prepare(sql).run(...params).changes ?? 0) }),
	};
}

export function createBunSqliteMemoryAdapter(db: {
	exec(sql: string): void;
	query(sql: string): SqlitePreparedLike;
}): BotMemorySqlAdapter {
	return {
		exec: sql => db.exec(sql),
		get: <T>(sql: string, ...params: unknown[]) => (db.query(sql).get(...params) as T | undefined) ?? null,
		all: <T>(sql: string, ...params: unknown[]) => db.query(sql).all(...params) as T[],
		run: (sql: string, ...params: unknown[]) => ({ changes: Number(db.query(sql).run(...params).changes ?? 0) }),
	};
}

interface MemoryRow {
	id: string;
	scope: BotMemoryScope;
	scope_id: string;
	content: string;
	kind: BotMemoryKind;
	pinned: number;
	author: string;
	source_run_id: string | null;
	valid_from?: string | null;
	invalidated_at?: string | null;
	supersedes_id?: string | null;
	source_kind?: string | null;
	source_ref?: string | null;
	trust_level?: string | null;
	confidence?: number | null;
	keywords_json?: string | null;
	links_json?: string | null;
	search_text?: string | null;
	created_at: number;
	updated_at: number;
	rank?: number;
}

interface OpenLoopRow {
	id: string;
	bot_id: string;
	topic: string;
	kind: BotOpenLoopKind;
	summary: string;
	why_it_matters: string;
	status: BotOpenLoopStatus;
	check_interval_min: number;
	next_check_at: number | null;
	last_checked_at: number | null;
	last_notified_at: number | null;
	last_snapshot: string | null;
	owner_bot_id: string | null;
	source_ref: string | null;
	salience: number;
	created_at: number;
	updated_at: number;
}

interface InnerThoughtRow {
	id: string;
	bot_id: string;
	thought: string;
	category: BotInnerThoughtCategory;
	salience: number;
	novelty: number;
	interrupt_cost: number;
	linked_loop_id: string | null;
	status: BotInnerThoughtStatus;
	expires_at: number | null;
	created_at: number;
}

interface BriefingRow {
	id: string;
	bot_id: string;
	tier: BotBriefingTier;
	title: string;
	summary: string;
	body_md: string;
	artifact_html: string | null;
	speculative_branch: string | null;
	speculative_repo_cwd: string | null;
	speculative_diff_summary: string | null;
	speculative_tests_passed: number | null;
	speculative_resolution?: string | null;
	audio_base64: string | null;
	audio_mime_type: string | null;
	open_loop_id: string | null;
	topic_tags_json: string;
	delivered_at: number | null;
	read_at: number | null;
	rating: number;
	curated_followup: string | null;
	created_at: number;
}

interface FeedbackRow {
	id: string;
	briefing_id: string | null;
	topic_tags_json: string;
	signal: BotFeedbackSignal;
	weight: number;
	created_at: number;
}

interface DeferredApprovalRow {
	id: string;
	bot_id: string;
	run_id: string | null;
	title: string;
	action_summary: string;
	tool_name: string;
	args_json: string;
	risk_category: string;
	tainted: number;
	provenance: string | null;
	speculative_branch: string | null;
	status: BotDeferredApprovalStatus;
	created_at: number;
	resolved_at: number | null;
	resolution_note: string | null;
}

interface SkillStatRow {
	skill_name: string;
	invocations: number;
	successes: number;
	failures: number;
	last_used_at: number | null;
	deprecated: number;
	updated_at: number;
}

interface WatermarkRow {
	source: string;
	cursor: string;
	updated_at: number;
}

interface HumanRequestRow {
	id: string;
	bot_id: string;
	run_id: string | null;
	kind: BotHumanRequestKind;
	title: string;
	reason: string;
	minimal_scope: string | null;
	estimated_cost: string | null;
	alternatives_tried_json: string;
	secret_key_name: string | null;
	action_url: string | null;
	parked_task_prompt: string | null;
	status: BotHumanRequestStatus;
	response_note: string | null;
	created_at: number;
	resolved_at: number | null;
}

interface EvolutionLedgerRow {
	id: string;
	bot_id: string;
	kind: BotEvolutionKind;
	target: string;
	hypothesis: string;
	commit_sha: string | null;
	status: BotEvolutionStatus;
	outcome_note: string | null;
	created_at: number;
	reviewed_at: number | null;
}

const VALID_SCOPES = new Set<BotMemoryScope>(["user", "team", "group", "bot"]);
const VALID_KINDS = new Set<BotMemoryKind>(["fact", "preference", "procedure", "decision", "note"]);
const VALID_SOURCE_KINDS = new Set<BotMemorySourceKind>([
	"chat",
	"omp",
	"orca",
	"claude",
	"codex",
	"gemini",
	"github",
	"local_git",
	"norn-m",
	"web",
	"sleep_compute",
	"screenpipe",
	"activitywatch",
	"system",
]);
const VALID_TRUST_LEVELS = new Set<BotMemoryTrustLevel>(["trusted_user", "trusted_local", "untrusted_external"]);
const VALID_LOOP_KINDS = new Set<BotOpenLoopKind>([
	"interest_watch",
	"project_followup",
	"research_idea",
	"commitment",
	"waiting_on",
]);
const VALID_LOOP_STATUSES = new Set<BotOpenLoopStatus>(["active", "snoozed", "resolved", "dismissed"]);
const VALID_THOUGHT_CATEGORIES = new Set<BotInnerThoughtCategory>([
	"insight",
	"follow_up",
	"speculative_idea",
	"risk",
	"mirror",
]);
const VALID_THOUGHT_STATUSES = new Set<BotInnerThoughtStatus>(["pending", "acted", "surfaced", "decayed"]);
const VALID_BRIEFING_TIERS = new Set<BotBriefingTier>(["silent_log", "digest", "proactive", "urgent"]);
const VALID_FEEDBACK_SIGNALS = new Set<BotFeedbackSignal>([
	"thumbs_up",
	"thumbs_down",
	"opened",
	"replied",
	"merged_pr",
	"discarded_pr",
	"dismissed",
	"ignored_24h",
]);
const VALID_DEFERRED_STATUSES = new Set<BotDeferredApprovalStatus>(["pending", "approved", "rejected", "expired"]);
const VALID_HUMAN_REQUEST_KINDS = new Set<BotHumanRequestKind>([
	"secret",
	"account_login",
	"payment_budget",
	"permission",
	"decision",
]);
const VALID_HUMAN_REQUEST_STATUSES = new Set<BotHumanRequestStatus>(["pending", "fulfilled", "declined", "expired"]);
const VALID_EVOLUTION_KINDS = new Set<BotEvolutionKind>([
	"extension",
	"mcp",
	"prompt",
	"soul",
	"schedule",
	"script",
	"service",
	"core_patch",
]);
const VALID_EVOLUTION_STATUSES = new Set<BotEvolutionStatus>(["active", "verified_kept", "rolled_back"]);

const DEFAULT_FEEDBACK_WEIGHTS: Record<BotFeedbackSignal, number> = {
	merged_pr: 1.5,
	thumbs_up: 1.0,
	replied: 0.8,
	opened: 0.3,
	ignored_24h: -0.35,
	dismissed: -0.6,
	discarded_pr: -0.8,
	thumbs_down: -1.0,
};

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;
const NON_CJK_TOKEN_RE = /[^\p{Z}\p{P}\p{S}\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/gu;
const PUNCT_SPACE_SPLIT_RE = /[\s,.;:!?/\\|、，。；：！？（）()【】[\]「」"'`~@#$%^&*+=<>]+/;
const STOP_WORDS = new Set([
	"the",
	"and",
	"for",
	"that",
	"this",
	"with",
	"from",
	"have",
	"been",
	"will",
	"are",
	"was",
	"were",
	"has",
	"had",
	"not",
	"but",
	"use",
	"uses",
	"using",
	"into",
	"about",
	"your",
	"user",
]);
const NEGATION_OR_REPLACEMENT_RE =
	/\b(?:no longer|never|don't|do not|doesn't|does not|won't|will not|stopped|switched|migrated|changed|instead|moved to|deprecated|replaced|disabled|removed|prefer(?:s)?\s+\S+\s+over)\b|不再|改为|换成|切换|取消|停止|改用|弃用|禁用|不要|不是|已经换|改成/i;
const DEFAULT_SOFT_CAP_PER_SCOPE = 200;
const MAX_CONTENT_CHARS = 1_600;
const MAX_DEFERRED_ARGS_JSON_CHARS = 256 * 1024;
export const CHIEF_SYNC_CANONICAL_ID = "__chief__" as const;

function sanitizeDeferredArgsJson(raw: string): string {
	const redacted = redactBotSecrets(raw);
	if (redacted.length <= MAX_DEFERRED_ARGS_JSON_CHARS) {
		return redacted;
	}
	return JSON.stringify({
		_truncated: true,
		originalLength: redacted.length,
		preview: safeSlice(redacted, 4_096),
	});
}

const MEMORY_V2_COLUMNS: ReadonlyArray<{ name: string; definition: string }> = [
	{ name: "valid_from", definition: "TEXT" },
	{ name: "invalidated_at", definition: "TEXT" },
	{ name: "supersedes_id", definition: "TEXT" },
	{ name: "source_kind", definition: "TEXT" },
	{ name: "source_ref", definition: "TEXT" },
	{ name: "trust_level", definition: "TEXT" },
	{ name: "confidence", definition: "REAL" },
	{ name: "keywords_json", definition: "TEXT" },
	{ name: "links_json", definition: "TEXT" },
	{ name: "search_text", definition: "TEXT" },
];

function extractCjkBigrams(text: string, maxBigrams = 512): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const match of text.matchAll(CJK_RUN_RE)) {
		const run = match[0];
		if (!run) continue;
		if (run.length === 1) {
			if (!seen.has(run)) {
				seen.add(run);
				out.push(run);
				if (out.length >= maxBigrams) break;
			}
			continue;
		}
		for (let i = 0; i <= run.length - 2; i++) {
			const bg = run.slice(i, i + 2);
			if (seen.has(bg)) continue;
			seen.add(bg);
			out.push(bg);
			if (out.length >= maxBigrams) return out;
		}
	}
	return out;
}

/**
 * Builds the FTS5-indexed `search_text` column combining content, A-MEM keywords,
 * and space-separated overlapping CJK bigrams so SQLite `unicode61` delivers full
 * BM25 recall on unspaced Chinese/Japanese/Korean phrases without requiring a
 * custom C tokenizer extension.
 */
export function buildMemorySearchText(content: string, keywords?: readonly string[] | null): string {
	const kwPart = Array.isArray(keywords) && keywords.length > 0 ? keywords.join(" ") : "";
	const base = kwPart ? `${content} ${kwPart}` : content;
	const bigrams = extractCjkBigrams(base, 512);
	return bigrams.length > 0 ? `${base} ${bigrams.join(" ")}` : base;
}

function extractConflictTerms(text: string, keywords?: readonly string[] | null): Set<string> {
	const combined = keywords && keywords.length > 0 ? `${text} ${keywords.join(" ")}` : text;
	const terms = new Set<string>();
	for (const match of combined.toLowerCase().matchAll(NON_CJK_TOKEN_RE)) {
		const tok = match[0]?.trim() ?? "";
		if (tok.length >= 2 && !STOP_WORDS.has(tok)) {
			terms.add(tok);
		}
	}
	for (const bg of extractCjkBigrams(combined, 128)) {
		if (bg.length >= 2) {
			terms.add(bg);
		}
	}
	return terms;
}

function normalizeScope(scope: BotMemoryScope): BotMemoryScope {
	return VALID_SCOPES.has(scope) ? scope : "bot";
}

function normalizeScopeId(scope: BotMemoryScope, scopeId: string): string {
	if (scope === "user" || scope === "team") return "global";
	const clean = scopeId.trim();
	if (!clean) throw new Error(`scopeId is required for scope "${scope}".`);
	return clean;
}

function normalizeKind(kind?: BotMemoryKind): BotMemoryKind {
	return kind && VALID_KINDS.has(kind) ? kind : "fact";
}

function normalizeSourceKind(kind?: string | null): BotMemorySourceKind | undefined {
	if (!kind) return undefined;
	return VALID_SOURCE_KINDS.has(kind as BotMemorySourceKind) ? (kind as BotMemorySourceKind) : undefined;
}

function normalizeTrustLevel(level?: string | null): BotMemoryTrustLevel | undefined {
	if (!level) return undefined;
	return VALID_TRUST_LEVELS.has(level as BotMemoryTrustLevel) ? (level as BotMemoryTrustLevel) : undefined;
}

function clampUnit(value: number | undefined, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(0, Math.min(1, value));
}

function sanitizeMemoryContent(raw: string): string {
	return safeSlice(redactBotSecrets(raw.replace(/\s+/g, " ").trim()), MAX_CONTENT_CHARS);
}

function sanitizeStringArray(raw: readonly string[] | undefined, maxItems = 32, maxItemLen = 64): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry !== "string") continue;
		const clean = redactBotSecrets(entry).replace(/\s+/g, " ").trim().slice(0, maxItemLen);
		if (!clean) continue;
		const key = clean.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
		if (out.length >= maxItems) break;
	}
	return out;
}

function sanitizeIdArray(raw: readonly string[] | undefined, maxItems = 64): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry !== "string") continue;
		const clean = entry.trim().slice(0, 128);
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
		if (out.length >= maxItems) break;
	}
	return out;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
	} catch {
		return [];
	}
}

function clampLimit(value: number | undefined, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.floor(value)));
}

function normalizedDedupKey(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function parseSinceTimestamp(sinceIso?: string | number | null): { sinceMs: number; normalizedIso: string | null } {
	if (sinceIso === undefined || sinceIso === null || sinceIso === "") {
		return { sinceMs: 0, normalizedIso: null };
	}
	if (typeof sinceIso === "number") {
		if (!Number.isFinite(sinceIso) || sinceIso <= 0) return { sinceMs: 0, normalizedIso: null };
		return { sinceMs: Math.floor(sinceIso), normalizedIso: new Date(Math.floor(sinceIso)).toISOString() };
	}
	const parsed = Date.parse(sinceIso);
	if (!Number.isFinite(parsed) || parsed <= 0) return { sinceMs: 0, normalizedIso: null };
	return { sinceMs: parsed, normalizedIso: new Date(parsed).toISOString() };
}

function rowToItem(row: MemoryRow): BotMemoryItem {
	const sourceKind = normalizeSourceKind(row.source_kind);
	const trustLevel = normalizeTrustLevel(row.trust_level);
	const keywords = parseJsonStringArray(row.keywords_json);
	const links = parseJsonStringArray(row.links_json);
	return {
		id: row.id,
		scope: row.scope,
		scopeId: row.scope_id,
		content: row.content,
		kind: row.kind,
		pinned: row.pinned === 1,
		author: row.author,
		sourceRunId: row.source_run_id,
		...(row.valid_from != null ? { validFrom: row.valid_from } : {}),
		...(row.invalidated_at !== undefined ? { invalidatedAt: row.invalidated_at } : {}),
		...(row.supersedes_id != null ? { supersedesId: row.supersedes_id } : {}),
		...(sourceKind !== undefined ? { sourceKind } : {}),
		...(row.source_ref != null ? { sourceRef: row.source_ref } : {}),
		...(trustLevel !== undefined ? { trustLevel } : {}),
		...(row.confidence != null && Number.isFinite(row.confidence) ? { confidence: row.confidence } : {}),
		...(keywords.length > 0 ? { keywords } : {}),
		...(links.length > 0 ? { links } : {}),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function rowToOpenLoop(row: OpenLoopRow): BotOpenLoop {
	return {
		id: row.id,
		botId: row.bot_id,
		topic: row.topic,
		kind: row.kind,
		summary: row.summary,
		whyItMatters: row.why_it_matters,
		status: row.status,
		checkIntervalMin: row.check_interval_min,
		nextCheckAt: row.next_check_at,
		lastCheckedAt: row.last_checked_at,
		lastNotifiedAt: row.last_notified_at,
		lastSnapshot: row.last_snapshot,
		ownerBotId: row.owner_bot_id,
		sourceRef: row.source_ref,
		salience: row.salience,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function rowToInnerThought(row: InnerThoughtRow): BotInnerThought {
	return {
		id: row.id,
		botId: row.bot_id,
		thought: row.thought,
		category: row.category,
		salience: row.salience,
		novelty: row.novelty,
		interruptCost: row.interrupt_cost,
		linkedLoopId: row.linked_loop_id,
		status: row.status,
		expiresAt: row.expires_at,
		createdAt: row.created_at,
	};
}

function rowToBriefing(row: BriefingRow): BotBriefing {
	const rating: BotBriefingRating = row.rating > 0 ? 1 : row.rating < 0 ? -1 : 0;
	return {
		id: row.id,
		botId: row.bot_id,
		tier: row.tier,
		title: row.title,
		summary: row.summary,
		bodyMd: row.body_md,
		...(row.artifact_html != null ? { artifactHtml: row.artifact_html } : {}),
		...(row.speculative_branch != null ? { speculativeBranch: row.speculative_branch } : {}),
		...(row.speculative_repo_cwd != null ? { speculativeRepoCwd: row.speculative_repo_cwd } : {}),
		...(row.speculative_diff_summary != null ? { speculativeDiffSummary: row.speculative_diff_summary } : {}),
		...(row.speculative_tests_passed != null ? { speculativeTestsPassed: row.speculative_tests_passed === 1 } : {}),
		...(row.speculative_resolution === "merged" || row.speculative_resolution === "discarded"
			? { speculativeResolution: row.speculative_resolution }
			: {}),
		...(row.audio_base64 != null ? { audioBase64: row.audio_base64 } : {}),
		...(row.audio_mime_type != null ? { audioMimeType: row.audio_mime_type } : {}),
		...(row.open_loop_id != null ? { openLoopId: row.open_loop_id } : {}),
		topicTags: parseJsonStringArray(row.topic_tags_json),
		deliveredAt: row.delivered_at,
		readAt: row.read_at,
		rating,
		...(row.curated_followup != null ? { curatedFollowup: row.curated_followup } : {}),
		createdAt: row.created_at,
	};
}

function rowToFeedback(row: FeedbackRow): BotFeedbackEvent {
	return {
		id: row.id,
		...(row.briefing_id != null ? { briefingId: row.briefing_id } : {}),
		topicTags: parseJsonStringArray(row.topic_tags_json),
		signal: row.signal,
		weight: row.weight,
		createdAt: row.created_at,
	};
}

function rowToDeferredApproval(row: DeferredApprovalRow): BotDeferredApproval {
	return {
		id: row.id,
		botId: row.bot_id,
		...(row.run_id != null ? { runId: row.run_id } : {}),
		title: row.title,
		actionSummary: row.action_summary,
		toolName: row.tool_name,
		argsJson: row.args_json,
		riskCategory: row.risk_category,
		tainted: row.tainted === 1,
		...(row.provenance != null ? { provenance: row.provenance } : {}),
		...(row.speculative_branch != null ? { speculativeBranch: row.speculative_branch } : {}),
		status: row.status,
		createdAt: row.created_at,
		...(row.resolved_at != null ? { resolvedAt: row.resolved_at } : {}),
		...(row.resolution_note != null ? { resolutionNote: row.resolution_note } : {}),
	};
}

function rowToSkillStat(row: SkillStatRow): BotSkillStat {
	return {
		skillName: row.skill_name,
		invocations: row.invocations,
		successes: row.successes,
		failures: row.failures,
		lastUsedAt: row.last_used_at,
		deprecated: row.deprecated === 1,
		updatedAt: row.updated_at,
	};
}

function rowToHumanRequest(row: HumanRequestRow): BotHumanRequest {
	const alternativesTried = parseJsonStringArray(row.alternatives_tried_json);
	return {
		id: row.id,
		botId: row.bot_id,
		...(row.run_id != null ? { runId: row.run_id } : {}),
		kind: row.kind,
		title: row.title,
		reason: row.reason,
		...(row.minimal_scope != null ? { minimalScope: row.minimal_scope } : {}),
		...(row.estimated_cost != null ? { estimatedCost: row.estimated_cost } : {}),
		...(alternativesTried.length > 0 ? { alternativesTried } : {}),
		...(row.secret_key_name != null ? { secretKeyName: row.secret_key_name } : {}),
		...(row.action_url != null ? { actionUrl: row.action_url } : {}),
		...(row.parked_task_prompt != null ? { parkedTaskPrompt: row.parked_task_prompt } : {}),
		status: row.status,
		...(row.response_note != null ? { responseNote: row.response_note } : {}),
		createdAt: row.created_at,
		...(row.resolved_at != null ? { resolvedAt: row.resolved_at } : {}),
	};
}

function rowToEvolutionEntry(row: EvolutionLedgerRow): BotEvolutionEntry {
	return {
		id: row.id,
		botId: row.bot_id,
		kind: row.kind,
		target: row.target,
		hypothesis: row.hypothesis,
		...(row.commit_sha != null ? { commitSha: row.commit_sha } : {}),
		status: row.status,
		...(row.outcome_note != null ? { outcomeNote: row.outcome_note } : {}),
		createdAt: row.created_at,
		...(row.reviewed_at != null ? { reviewedAt: row.reviewed_at } : {}),
	};
}

function escapeLikePattern(term: string): string {
	return term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function buildFtsQuery(rawQuery: string): string | null {
	const terms: string[] = [];
	const seen = new Set<string>();
	const addTerm = (expr: string): void => {
		if (terms.length >= 24 || seen.has(expr)) return;
		seen.add(expr);
		terms.push(expr);
	};

	for (const match of rawQuery.toLowerCase().matchAll(NON_CJK_TOKEN_RE)) {
		const tok = match[0]?.trim() ?? "";
		if (tok.length < 2) continue;
		addTerm(`"${tok.replace(/"/g, '""')}"*`);
	}

	for (const bg of extractCjkBigrams(rawQuery, 24)) {
		addTerm(`"${bg.replace(/"/g, '""')}"`);
	}

	if (terms.length === 0) return null;
	return terms.join(" OR ");
}

function extractLikeFallbackTerms(rawQuery: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const push = (term: string): void => {
		const clean = term.trim();
		if (!clean) return;
		const key = clean.toLowerCase();
		if (seen.has(key) || out.length >= 12) return;
		seen.add(key);
		out.push(clean);
	};

	for (const part of rawQuery.split(PUNCT_SPACE_SPLIT_RE)) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		if (CJK_RE.test(trimmed)) {
			if (trimmed.length <= 8) push(trimmed);
			for (const bg of extractCjkBigrams(trimmed, 10)) {
				push(bg);
			}
		} else if (trimmed.length >= 2) {
			push(trimmed);
		}
	}

	if (out.length === 0 && rawQuery.trim()) {
		push(rawQuery.trim());
	}
	return out;
}

function scoreMemoryCandidate(item: BotMemoryItem, bm25Rank: number | undefined, now: number): number {
	// SQLite bm25() returns negative scores where more negative = better match.
	const lexical = bm25Rank !== undefined && Number.isFinite(bm25Rank) ? 1 + Math.min(20, Math.abs(bm25Rank)) : 1;
	const pinBoost = item.pinned ? 1.65 : 1.0;
	const ageDays = Math.max(0, (now - item.updatedAt) / (24 * 60 * 60_000));
	const recency = 1 / (1 + ageDays / 30);
	const scopeWeight = item.scope === "user" ? 1.15 : item.scope === "bot" ? 1.1 : item.scope === "group" ? 1.05 : 1.0;
	const confidenceWeight = item.confidence !== undefined ? 0.7 + 0.3 * clampUnit(item.confidence, 1) : 1.0;
	return lexical * pinBoost * recency * scopeWeight * confidenceWeight;
}

export interface BotMemoryScopeRef {
	scope: BotMemoryScope;
	scopeId: string;
}

export interface SupersedeBotMemoryInput extends Omit<CreateBotMemoryInput, "scope" | "scopeId" | "supersedesId"> {
	scope?: BotMemoryScope;
	scopeId?: string;
}

export interface SupersedeBotMemoryResult {
	oldItem: BotMemoryItem;
	newItem: BotMemoryItem;
	revision: number;
}

export interface BotMemorySearchWithLinksResult {
	direct: BotMemoryItem[];
	linked: BotMemoryItem[];
	items: BotMemoryItem[];
}

export interface BotMemoryConflictCandidate {
	item: BotMemoryItem;
	overlapScore: number;
	matchedTerms: string[];
	hasPolarityShift: boolean;
}

export interface CreateBotOpenLoopInput {
	id?: string;
	botId: string;
	topic: string;
	kind?: BotOpenLoopKind;
	summary?: string;
	whyItMatters?: string;
	status?: BotOpenLoopStatus;
	checkIntervalMin?: number;
	nextCheckAt?: number | null;
	lastCheckedAt?: number | null;
	lastNotifiedAt?: number | null;
	lastSnapshot?: string | null;
	ownerBotId?: string | null;
	sourceRef?: string | null;
	salience?: number;
}

export interface UpdateBotOpenLoopInput {
	topic?: string;
	kind?: BotOpenLoopKind;
	summary?: string;
	whyItMatters?: string;
	status?: BotOpenLoopStatus;
	checkIntervalMin?: number;
	nextCheckAt?: number | null;
	lastCheckedAt?: number | null;
	lastNotifiedAt?: number | null;
	lastSnapshot?: string | null;
	ownerBotId?: string | null;
	sourceRef?: string | null;
	salience?: number;
}

export interface ListBotOpenLoopsFilter {
	botId?: string;
	status?: BotOpenLoopStatus | readonly BotOpenLoopStatus[];
	kind?: BotOpenLoopKind;
	limit?: number;
}

export interface RecordBotInnerThoughtInput {
	botId: string;
	thought: string;
	category?: BotInnerThoughtCategory;
	salience?: number;
	novelty?: number;
	interruptCost?: number;
	linkedLoopId?: string | null;
	status?: BotInnerThoughtStatus;
	expiresAt?: number | null;
}

export interface ListBotInnerThoughtsFilter {
	botId?: string;
	status?: BotInnerThoughtStatus | readonly BotInnerThoughtStatus[];
	category?: BotInnerThoughtCategory;
	minSalience?: number;
	limit?: number;
}

export interface CreateBotBriefingInput {
	botId: string;
	tier: BotBriefingTier;
	title: string;
	summary: string;
	bodyMd: string;
	artifactHtml?: string | null;
	speculativeBranch?: string | null;
	speculativeRepoCwd?: string | null;
	speculativeDiffSummary?: string | null;
	speculativeTestsPassed?: boolean | null;
	audioBase64?: string | null;
	audioMimeType?: string | null;
	openLoopId?: string | null;
	topicTags?: readonly string[];
	deliveredAt?: number | null;
	readAt?: number | null;
	rating?: BotBriefingRating;
	curatedFollowup?: string | null;
}

export interface ListBotBriefingsFilter {
	botId?: string;
	tier?: BotBriefingTier | readonly BotBriefingTier[];
	unreadOnly?: boolean;
	sinceMs?: number;
	limit?: number;
}

export interface RecordBotFeedbackInput {
	briefingId?: string | null;
	topicTags?: readonly string[];
	signal: BotFeedbackSignal;
	weight?: number;
}

export interface ListBotFeedbackFilter {
	briefingId?: string;
	signal?: BotFeedbackSignal;
	sinceMs?: number;
	limit?: number;
}

export interface BotTopicWeightsResult {
	topicWeights: Record<string, number>;
	recommendedSalienceThreshold: number;
	sampleCount: number;
}

export interface EnqueueBotDeferredApprovalInput {
	botId: string;
	runId?: string | null;
	title: string;
	actionSummary: string;
	toolName: string;
	argsJson: string;
	riskCategory: string;
	tainted?: boolean;
	provenance?: string | null;
	speculativeBranch?: string | null;
}

export interface ListBotDeferredApprovalsFilter {
	botId?: string;
	status?: BotDeferredApprovalStatus | readonly BotDeferredApprovalStatus[];
	limit?: number;
}

export interface BotActivityWatermark {
	source: string;
	cursor: string;
	updatedAt: number;
}

export interface ApplySyncDeltaResult {
	memoriesInserted: number;
	memoriesUpdated: number;
	memoriesSkipped: number;
	openLoopsInserted: number;
	openLoopsUpdated: number;
	openLoopsSkipped: number;
}

export interface SyncDeltaOptions {
	chiefBotId?: string | null;
	now?: number;
}

export interface ResolveDeferredApprovalOutcome {
	approval: BotDeferredApproval | null;
	transitioned: boolean;
}

export interface CreateBotHumanRequestInput {
	id?: string;
	botId: string;
	runId?: string | null;
	kind: BotHumanRequestKind;
	title: string;
	reason: string;
	minimalScope?: string | null;
	estimatedCost?: string | null;
	alternativesTried?: readonly string[] | string | null;
	secretKeyName?: string | null;
	actionUrl?: string | null;
	parkedTaskPrompt?: string | null;
}

export interface ListBotHumanRequestsFilter {
	botId?: string;
	kind?: BotHumanRequestKind | readonly BotHumanRequestKind[];
	status?: BotHumanRequestStatus | readonly BotHumanRequestStatus[];
	limit?: number;
}

export interface ResolveHumanRequestOutcome {
	request: BotHumanRequest | null;
	transitioned: boolean;
}

export interface RecordBotEvolutionInput {
	id?: string;
	botId: string;
	kind: BotEvolutionKind;
	target: string;
	hypothesis: string;
	commitSha?: string | null;
	status?: BotEvolutionStatus;
	outcomeNote?: string | null;
}

export interface ListBotEvolutionFilter {
	botId?: string;
	kind?: BotEvolutionKind | readonly BotEvolutionKind[];
	status?: BotEvolutionStatus | readonly BotEvolutionStatus[];
	limit?: number;
}

/**
 * Companion executive state engine sharing the exact same `BotMemorySqlAdapter`
 * for open loops, inner thoughts, briefings, implicit feedback calibration,
 * deferred approvals, skill effectiveness stats, and activity ingestion watermarks.
 */
export interface PruneExecutiveDataResult {
	briefings: number;
	feedbackEvents: number;
	innerThoughts: number;
	deferredApprovals: number;
	humanRequests: number;
	evolutionLedger: number;
	invalidatedMemories: number;
	total: number;
}

export class BotExecutiveEngine {
	readonly #sql: BotMemorySqlAdapter;

	constructor(sql: BotMemorySqlAdapter) {
		this.#sql = sql;
		this.#initSchema();
	}

	#initSchema(): void {
		this.#sql.exec(`
			CREATE TABLE IF NOT EXISTS bot_open_loops (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				topic TEXT NOT NULL,
				kind TEXT NOT NULL,
				summary TEXT NOT NULL DEFAULT '',
				why_it_matters TEXT NOT NULL DEFAULT '',
				status TEXT NOT NULL DEFAULT 'active',
				check_interval_min INTEGER NOT NULL DEFAULT 1440,
				next_check_at INTEGER,
				last_checked_at INTEGER,
				last_notified_at INTEGER,
				last_snapshot TEXT,
				owner_bot_id TEXT,
				source_ref TEXT,
				salience REAL NOT NULL DEFAULT 0.5,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS bot_open_loops_due_idx
				ON bot_open_loops(status, next_check_at);
			CREATE INDEX IF NOT EXISTS bot_open_loops_bot_idx
				ON bot_open_loops(bot_id, status, updated_at DESC);

			CREATE TABLE IF NOT EXISTS bot_inner_thoughts (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				thought TEXT NOT NULL,
				category TEXT NOT NULL DEFAULT 'insight',
				salience REAL NOT NULL DEFAULT 0.5,
				novelty REAL NOT NULL DEFAULT 0.5,
				interrupt_cost REAL NOT NULL DEFAULT 0.5,
				linked_loop_id TEXT,
				status TEXT NOT NULL DEFAULT 'pending',
				expires_at INTEGER,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS bot_inner_thoughts_idx
				ON bot_inner_thoughts(bot_id, status, salience DESC, created_at DESC);
			CREATE INDEX IF NOT EXISTS bot_inner_thoughts_exp_idx
				ON bot_inner_thoughts(status, expires_at);

			CREATE TABLE IF NOT EXISTS bot_briefings (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				tier TEXT NOT NULL DEFAULT 'digest',
				title TEXT NOT NULL,
				summary TEXT NOT NULL,
				body_md TEXT NOT NULL,
				artifact_html TEXT,
				speculative_branch TEXT,
				speculative_repo_cwd TEXT,
				speculative_diff_summary TEXT,
				speculative_tests_passed INTEGER,
				speculative_resolution TEXT,
				audio_base64 TEXT,
				audio_mime_type TEXT,
				open_loop_id TEXT,
				topic_tags_json TEXT NOT NULL DEFAULT '[]',
				delivered_at INTEGER,
				read_at INTEGER,
				rating INTEGER NOT NULL DEFAULT 0,
				curated_followup TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS bot_briefings_bot_idx
				ON bot_briefings(bot_id, created_at DESC);
			CREATE INDEX IF NOT EXISTS bot_briefings_tier_idx
				ON bot_briefings(tier, created_at DESC);

			CREATE TABLE IF NOT EXISTS bot_feedback_events (
				id TEXT PRIMARY KEY,
				briefing_id TEXT,
				topic_tags_json TEXT NOT NULL DEFAULT '[]',
				signal TEXT NOT NULL,
				weight REAL NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS bot_feedback_events_time_idx
				ON bot_feedback_events(created_at DESC);
			CREATE INDEX IF NOT EXISTS bot_feedback_events_briefing_idx
				ON bot_feedback_events(briefing_id);

			CREATE TABLE IF NOT EXISTS bot_deferred_approvals (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				run_id TEXT,
				title TEXT NOT NULL,
				action_summary TEXT NOT NULL,
				tool_name TEXT NOT NULL,
				args_json TEXT NOT NULL DEFAULT '{}',
				risk_category TEXT NOT NULL,
				tainted INTEGER NOT NULL DEFAULT 0,
				provenance TEXT,
				speculative_branch TEXT,
				status TEXT NOT NULL DEFAULT 'pending',
				created_at INTEGER NOT NULL,
				resolved_at INTEGER,
				resolution_note TEXT
			);
			CREATE INDEX IF NOT EXISTS bot_deferred_approvals_idx
				ON bot_deferred_approvals(status, created_at DESC);
			CREATE INDEX IF NOT EXISTS bot_deferred_approvals_bot_idx
				ON bot_deferred_approvals(bot_id, status, created_at DESC);

			CREATE TABLE IF NOT EXISTS bot_skill_stats (
				skill_name TEXT PRIMARY KEY,
				invocations INTEGER NOT NULL DEFAULT 0,
				successes INTEGER NOT NULL DEFAULT 0,
				failures INTEGER NOT NULL DEFAULT 0,
				last_used_at INTEGER,
				deprecated INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS activity_watermarks (
				source TEXT PRIMARY KEY,
				cursor TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS bot_human_requests (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				run_id TEXT,
				kind TEXT NOT NULL,
				title TEXT NOT NULL,
				reason TEXT NOT NULL,
				minimal_scope TEXT,
				estimated_cost TEXT,
				alternatives_tried_json TEXT NOT NULL DEFAULT '[]',
				secret_key_name TEXT,
				action_url TEXT,
				parked_task_prompt TEXT,
				status TEXT NOT NULL DEFAULT 'pending',
				response_note TEXT,
				created_at INTEGER NOT NULL,
				resolved_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS bot_human_requests_status_idx
				ON bot_human_requests(status, created_at DESC);
			CREATE INDEX IF NOT EXISTS bot_human_requests_bot_idx
				ON bot_human_requests(bot_id, status, created_at DESC);

			CREATE TABLE IF NOT EXISTS bot_evolution_ledger (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				target TEXT NOT NULL,
				hypothesis TEXT NOT NULL,
				commit_sha TEXT,
				status TEXT NOT NULL DEFAULT 'active',
				outcome_note TEXT,
				created_at INTEGER NOT NULL,
				reviewed_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS bot_evolution_ledger_bot_idx
				ON bot_evolution_ledger(bot_id, created_at DESC);
			CREATE INDEX IF NOT EXISTS bot_evolution_ledger_status_idx
				ON bot_evolution_ledger(status, kind, created_at DESC);
		`);

		// Safe idempotent column migration for existing databases created before speculative_resolution.
		const briefingCols = new Set(
			this.#sql.all<{ name: string }>("PRAGMA table_info(bot_briefings)").map(col => col.name),
		);
		if (!briefingCols.has("speculative_resolution")) {
			this.#sql.exec("ALTER TABLE bot_briefings ADD COLUMN speculative_resolution TEXT");
		}
	}

	// ---- Open Loops ----

	addOpenLoop(input: CreateBotOpenLoopInput, now = Date.now()): BotOpenLoop {
		const botId = input.botId.trim();
		const topic = safeSlice(redactBotSecrets(input.topic.replace(/\s+/g, " ").trim()), 240);
		if (!botId) throw new Error("botId is required for open loop.");
		if (!topic) throw new Error("Open loop topic cannot be empty.");
		const kind: BotOpenLoopKind = input.kind && VALID_LOOP_KINDS.has(input.kind) ? input.kind : "interest_watch";
		const status: BotOpenLoopStatus = input.status && VALID_LOOP_STATUSES.has(input.status) ? input.status : "active";
		const checkIntervalMin = Math.max(
			5,
			Math.min(
				43_200,
				Math.floor(Number.isFinite(input.checkIntervalMin) ? (input.checkIntervalMin ?? 1440) : 1440),
			),
		);
		const nextCheckAt =
			input.nextCheckAt !== undefined
				? input.nextCheckAt
				: status === "active"
					? now + checkIntervalMin * 60_000
					: null;
		const loop: BotOpenLoop = {
			id: input.id?.trim() || randomUUID(),
			botId,
			topic,
			kind,
			summary: safeSlice(redactBotSecrets((input.summary ?? "").trim()), 2_000),
			whyItMatters: safeSlice(redactBotSecrets((input.whyItMatters ?? "").trim()), 1_000),
			status,
			checkIntervalMin,
			nextCheckAt,
			lastCheckedAt: input.lastCheckedAt ?? null,
			lastNotifiedAt: input.lastNotifiedAt ?? null,
			lastSnapshot: input.lastSnapshot != null ? safeSlice(redactBotSecrets(input.lastSnapshot), 4_000) : null,
			ownerBotId: input.ownerBotId ?? null,
			sourceRef: input.sourceRef != null ? safeSlice(redactBotSecrets(input.sourceRef), 500) : null,
			salience: clampUnit(input.salience, 0.5),
			createdAt: now,
			updatedAt: now,
		};
		this.#sql.run(
			`INSERT INTO bot_open_loops(
				id, bot_id, topic, kind, summary, why_it_matters, status, check_interval_min,
				next_check_at, last_checked_at, last_notified_at, last_snapshot, owner_bot_id,
				source_ref, salience, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			loop.id,
			loop.botId,
			loop.topic,
			loop.kind,
			loop.summary,
			loop.whyItMatters,
			loop.status,
			loop.checkIntervalMin,
			loop.nextCheckAt,
			loop.lastCheckedAt,
			loop.lastNotifiedAt,
			loop.lastSnapshot,
			loop.ownerBotId,
			loop.sourceRef,
			loop.salience,
			loop.createdAt,
			loop.updatedAt,
		);
		return loop;
	}

	getOpenLoop(id: string): BotOpenLoop | null {
		const row = this.#sql.get<OpenLoopRow>("SELECT * FROM bot_open_loops WHERE id = ?", id);
		return row ? rowToOpenLoop(row) : null;
	}

	updateOpenLoop(id: string, patch: UpdateBotOpenLoopInput, now = Date.now()): BotOpenLoop | null {
		const current = this.getOpenLoop(id);
		if (!current) return null;
		const topic =
			patch.topic !== undefined
				? safeSlice(redactBotSecrets(patch.topic.replace(/\s+/g, " ").trim()), 240)
				: current.topic;
		if (!topic) throw new Error("Open loop topic cannot be empty.");
		const kind = patch.kind && VALID_LOOP_KINDS.has(patch.kind) ? patch.kind : current.kind;
		const status = patch.status && VALID_LOOP_STATUSES.has(patch.status) ? patch.status : current.status;
		const checkIntervalMin =
			patch.checkIntervalMin !== undefined && Number.isFinite(patch.checkIntervalMin)
				? Math.max(5, Math.min(43_200, Math.floor(patch.checkIntervalMin)))
				: current.checkIntervalMin;
		const summary =
			patch.summary !== undefined ? safeSlice(redactBotSecrets(patch.summary.trim()), 2_000) : current.summary;
		const whyItMatters =
			patch.whyItMatters !== undefined
				? safeSlice(redactBotSecrets(patch.whyItMatters.trim()), 1_000)
				: current.whyItMatters;
		const nextCheckAt = patch.nextCheckAt !== undefined ? patch.nextCheckAt : current.nextCheckAt;
		const lastCheckedAt = patch.lastCheckedAt !== undefined ? patch.lastCheckedAt : current.lastCheckedAt;
		const lastNotifiedAt = patch.lastNotifiedAt !== undefined ? patch.lastNotifiedAt : current.lastNotifiedAt;
		const lastSnapshot =
			patch.lastSnapshot !== undefined
				? patch.lastSnapshot === null
					? null
					: safeSlice(redactBotSecrets(patch.lastSnapshot), 4_000)
				: current.lastSnapshot;
		const ownerBotId = patch.ownerBotId !== undefined ? patch.ownerBotId : current.ownerBotId;
		const sourceRef =
			patch.sourceRef !== undefined
				? patch.sourceRef === null
					? null
					: safeSlice(redactBotSecrets(patch.sourceRef), 500)
				: current.sourceRef;
		const salience = patch.salience !== undefined ? clampUnit(patch.salience, current.salience) : current.salience;

		this.#sql.run(
			`UPDATE bot_open_loops SET
				topic = ?, kind = ?, summary = ?, why_it_matters = ?, status = ?, check_interval_min = ?,
				next_check_at = ?, last_checked_at = ?, last_notified_at = ?, last_snapshot = ?,
				owner_bot_id = ?, source_ref = ?, salience = ?, updated_at = ?
			WHERE id = ?`,
			topic,
			kind,
			summary,
			whyItMatters,
			status,
			checkIntervalMin,
			nextCheckAt,
			lastCheckedAt,
			lastNotifiedAt,
			lastSnapshot,
			ownerBotId,
			sourceRef,
			salience,
			now,
			id,
		);
		return this.getOpenLoop(id);
	}

	listOpenLoops(filter?: ListBotOpenLoopsFilter): BotOpenLoop[] {
		const conditions: string[] = [];
		const params: unknown[] = [];
		if (filter?.botId) {
			conditions.push("bot_id = ?");
			params.push(filter.botId);
		}
		if (filter?.status) {
			const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
			const valid = statuses.filter(s => VALID_LOOP_STATUSES.has(s));
			if (valid.length === 0) return [];
			conditions.push(`status IN (${valid.map(() => "?").join(", ")})`);
			params.push(...valid);
		}
		if (filter?.kind && VALID_LOOP_KINDS.has(filter.kind)) {
			conditions.push("kind = ?");
			params.push(filter.kind);
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = clampLimit(filter?.limit, 100, 1, 500);
		const rows = this.#sql.all<OpenLoopRow>(
			`SELECT * FROM bot_open_loops ${where} ORDER BY salience DESC, updated_at DESC LIMIT ?`,
			...params,
			limit,
		);
		return rows.map(rowToOpenLoop);
	}

	dueOpenLoops(now = Date.now(), botId?: string, limit = 25): BotOpenLoop[] {
		const safeLimit = clampLimit(limit, 25, 1, 200);
		if (botId) {
			const rows = this.#sql.all<OpenLoopRow>(
				`SELECT * FROM bot_open_loops
				WHERE bot_id = ? AND status IN ('active', 'snoozed') AND next_check_at IS NOT NULL AND next_check_at <= ?
				ORDER BY salience DESC, next_check_at ASC
				LIMIT ?`,
				botId,
				now,
				safeLimit,
			);
			return rows.map(rowToOpenLoop);
		}
		const rows = this.#sql.all<OpenLoopRow>(
			`SELECT * FROM bot_open_loops
			WHERE status IN ('active', 'snoozed') AND next_check_at IS NOT NULL AND next_check_at <= ?
			ORDER BY salience DESC, next_check_at ASC
			LIMIT ?`,
			now,
			safeLimit,
		);
		return rows.map(rowToOpenLoop);
	}

	resolveOpenLoop(id: string, lastSnapshot?: string | null, now = Date.now()): BotOpenLoop | null {
		return this.updateOpenLoop(
			id,
			{
				status: "resolved",
				nextCheckAt: null,
				...(lastSnapshot !== undefined ? { lastSnapshot } : {}),
			},
			now,
		);
	}

	snoozeOpenLoop(
		id: string,
		untilMsOrMinutes: number | { untilMs?: number; minutes?: number },
		now = Date.now(),
	): BotOpenLoop | null {
		let targetMs: number;
		if (typeof untilMsOrMinutes === "number") {
			// Values >= 1e12 are epoch milliseconds; smaller positive values are snooze minutes.
			targetMs =
				untilMsOrMinutes >= 1_000_000_000_000 ? untilMsOrMinutes : now + Math.max(1, untilMsOrMinutes) * 60_000;
		} else if (typeof untilMsOrMinutes.untilMs === "number" && Number.isFinite(untilMsOrMinutes.untilMs)) {
			targetMs = untilMsOrMinutes.untilMs;
		} else {
			const minutes =
				typeof untilMsOrMinutes.minutes === "number" && Number.isFinite(untilMsOrMinutes.minutes)
					? Math.max(1, untilMsOrMinutes.minutes)
					: 60;
			targetMs = now + minutes * 60_000;
		}
		return this.updateOpenLoop(id, { status: "snoozed", nextCheckAt: Math.floor(targetMs) }, now);
	}

	// ---- Inner Thoughts ----

	recordThought(input: RecordBotInnerThoughtInput, now = Date.now()): BotInnerThought {
		const botId = input.botId.trim();
		const thought = safeSlice(redactBotSecrets(input.thought.trim()), 2_000);
		if (!botId) throw new Error("botId is required for inner thought.");
		if (!thought) throw new Error("Inner thought text cannot be empty.");
		const category: BotInnerThoughtCategory =
			input.category && VALID_THOUGHT_CATEGORIES.has(input.category) ? input.category : "insight";
		const status: BotInnerThoughtStatus =
			input.status && VALID_THOUGHT_STATUSES.has(input.status) ? input.status : "pending";
		const item: BotInnerThought = {
			id: randomUUID(),
			botId,
			thought,
			category,
			salience: clampUnit(input.salience, 0.5),
			novelty: clampUnit(input.novelty, 0.5),
			interruptCost: clampUnit(input.interruptCost, 0.5),
			linkedLoopId: input.linkedLoopId ?? null,
			status,
			expiresAt: input.expiresAt ?? null,
			createdAt: now,
		};
		this.#sql.run(
			`INSERT INTO bot_inner_thoughts(
				id, bot_id, thought, category, salience, novelty, interrupt_cost, linked_loop_id, status, expires_at, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			item.id,
			item.botId,
			item.thought,
			item.category,
			item.salience,
			item.novelty,
			item.interruptCost,
			item.linkedLoopId,
			item.status,
			item.expiresAt,
			item.createdAt,
		);
		return item;
	}

	getThought(id: string): BotInnerThought | null {
		const row = this.#sql.get<InnerThoughtRow>("SELECT * FROM bot_inner_thoughts WHERE id = ?", id);
		return row ? rowToInnerThought(row) : null;
	}

	listThoughts(filter?: ListBotInnerThoughtsFilter): BotInnerThought[] {
		const conditions: string[] = [];
		const params: unknown[] = [];
		if (filter?.botId) {
			conditions.push("bot_id = ?");
			params.push(filter.botId);
		}
		if (filter?.status) {
			const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
			const valid = statuses.filter(s => VALID_THOUGHT_STATUSES.has(s));
			if (valid.length === 0) return [];
			conditions.push(`status IN (${valid.map(() => "?").join(", ")})`);
			params.push(...valid);
		}
		if (filter?.category && VALID_THOUGHT_CATEGORIES.has(filter.category)) {
			conditions.push("category = ?");
			params.push(filter.category);
		}
		if (typeof filter?.minSalience === "number" && Number.isFinite(filter.minSalience)) {
			conditions.push("salience >= ?");
			params.push(clampUnit(filter.minSalience, 0));
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = clampLimit(filter?.limit, 50, 1, 500);
		const rows = this.#sql.all<InnerThoughtRow>(
			`SELECT * FROM bot_inner_thoughts ${where} ORDER BY salience DESC, created_at DESC LIMIT ?`,
			...params,
			limit,
		);
		return rows.map(rowToInnerThought);
	}

	updateThoughtStatus(id: string, status: BotInnerThoughtStatus): BotInnerThought | null {
		if (!VALID_THOUGHT_STATUSES.has(status)) {
			throw new Error(`Invalid inner thought status "${status}".`);
		}
		const res = this.#sql.run("UPDATE bot_inner_thoughts SET status = ? WHERE id = ?", status, id);
		return res.changes > 0 ? this.getThought(id) : null;
	}

	decayExpiredThoughts(now = Date.now()): number {
		const res = this.#sql.run(
			"UPDATE bot_inner_thoughts SET status = 'decayed' WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?",
			now,
		);
		return res.changes;
	}

	// ---- Briefings ----

	createBriefing(input: CreateBotBriefingInput, now = Date.now()): BotBriefing {
		const botId = input.botId.trim();
		const title = safeSlice(redactBotSecrets(input.title.replace(/\s+/g, " ").trim()), 200);
		const summary = safeSlice(redactBotSecrets(input.summary.trim()), 1_200);
		const bodyMd = safeSlice(redactBotSecrets(input.bodyMd.trim()), 64_000);
		if (!botId) throw new Error("botId is required for briefing.");
		if (!title) throw new Error("Briefing title cannot be empty.");
		const tier: BotBriefingTier = VALID_BRIEFING_TIERS.has(input.tier) ? input.tier : "digest";
		const topicTags = sanitizeStringArray(input.topicTags, 20, 48);
		const rating: BotBriefingRating = input.rating === 1 ? 1 : input.rating === -1 ? -1 : 0;
		const id = randomUUID();
		const deliveredAt = input.deliveredAt !== undefined ? input.deliveredAt : tier === "silent_log" ? null : now;

		this.#sql.run(
			`INSERT INTO bot_briefings(
				id, bot_id, tier, title, summary, body_md, artifact_html,
				speculative_branch, speculative_repo_cwd, speculative_diff_summary, speculative_tests_passed,
				audio_base64, audio_mime_type, open_loop_id, topic_tags_json,
				delivered_at, read_at, rating, curated_followup, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			botId,
			tier,
			title,
			summary,
			bodyMd,
			input.artifactHtml ?? null,
			input.speculativeBranch ?? null,
			input.speculativeRepoCwd ?? null,
			input.speculativeDiffSummary != null ? safeSlice(redactBotSecrets(input.speculativeDiffSummary), 8_000) : null,
			input.speculativeTestsPassed == null ? null : input.speculativeTestsPassed ? 1 : 0,
			input.audioBase64 ?? null,
			input.audioMimeType ?? null,
			input.openLoopId ?? null,
			JSON.stringify(topicTags),
			deliveredAt,
			input.readAt ?? null,
			rating,
			input.curatedFollowup != null ? safeSlice(redactBotSecrets(input.curatedFollowup), 1_000) : null,
			now,
		);
		return this.getBriefing(id)!;
	}

	getBriefing(id: string): BotBriefing | null {
		const row = this.#sql.get<BriefingRow>("SELECT * FROM bot_briefings WHERE id = ?", id);
		return row ? rowToBriefing(row) : null;
	}

	listBriefings(filter?: ListBotBriefingsFilter): BotBriefing[] {
		const conditions: string[] = [];
		const params: unknown[] = [];
		if (filter?.botId) {
			conditions.push("bot_id = ?");
			params.push(filter.botId);
		}
		if (filter?.tier) {
			const tiers = Array.isArray(filter.tier) ? filter.tier : [filter.tier];
			const valid = tiers.filter(t => VALID_BRIEFING_TIERS.has(t));
			if (valid.length === 0) return [];
			conditions.push(`tier IN (${valid.map(() => "?").join(", ")})`);
			params.push(...valid);
		}
		if (filter?.unreadOnly) {
			conditions.push("read_at IS NULL");
		}
		if (typeof filter?.sinceMs === "number" && Number.isFinite(filter.sinceMs)) {
			conditions.push("created_at >= ?");
			params.push(filter.sinceMs);
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = clampLimit(filter?.limit, 50, 1, 500);
		const rows = this.#sql.all<BriefingRow>(
			`SELECT * FROM bot_briefings ${where} ORDER BY created_at DESC LIMIT ?`,
			...params,
			limit,
		);
		return rows.map(rowToBriefing);
	}

	markBriefingRead(id: string, now = Date.now()): BotBriefing | null {
		const res = this.#sql.run("UPDATE bot_briefings SET read_at = COALESCE(read_at, ?) WHERE id = ?", now, id);
		return res.changes > 0 ? this.getBriefing(id) : null;
	}

	rateBriefing(
		id: string,
		rating: BotBriefingRating,
		now = Date.now(),
		options?: { recordFeedback?: boolean },
	): BotBriefing | null {
		const normalized: BotBriefingRating = rating > 0 ? 1 : rating < 0 ? -1 : 0;
		const res = this.#sql.run("UPDATE bot_briefings SET rating = ? WHERE id = ?", normalized, id);
		if (res.changes === 0) return null;
		const updated = this.getBriefing(id);
		if (updated && options?.recordFeedback && normalized !== 0) {
			this.recordFeedback(
				{
					briefingId: updated.id,
					topicTags: updated.topicTags,
					signal: normalized > 0 ? "thumbs_up" : "thumbs_down",
				},
				now,
			);
		}
		return updated;
	}

	setBriefingAudio(id: string, audioBase64: string, audioMimeType: string): BotBriefing | null {
		const res = this.#sql.run(
			"UPDATE bot_briefings SET audio_base64 = ?, audio_mime_type = ? WHERE id = ?",
			audioBase64,
			audioMimeType,
			id,
		);
		return res.changes > 0 ? this.getBriefing(id) : null;
	}

	setBriefingCuratedFollowup(id: string, followup: string | null): BotBriefing | null {
		const clean = followup === null ? null : safeSlice(redactBotSecrets(followup.trim()), 1_000);
		const res = this.#sql.run("UPDATE bot_briefings SET curated_followup = ? WHERE id = ?", clean, id);
		return res.changes > 0 ? this.getBriefing(id) : null;
	}

	clearBriefingSpeculativeBranch(id: string, resolution: "merged" | "discarded"): BotBriefing | null {
		if (resolution !== "merged" && resolution !== "discarded") {
			throw new Error(`Invalid speculative resolution "${String(resolution)}".`);
		}
		const res = this.#sql.run(
			"UPDATE bot_briefings SET speculative_branch = NULL, speculative_resolution = ? WHERE id = ?",
			resolution,
			id,
		);
		return res.changes > 0 ? this.getBriefing(id) : null;
	}

	/**
	 * Idempotently inserts `"ignored_24h"` feedback events for unread delivered briefings older than `cutoffMs`
	 * that do not already have an `"ignored_24h"` feedback event.
	 */
	recordIgnoredBriefingsOlderThan(cutoffMs: number, now = Date.now()): number {
		if (!Number.isFinite(cutoffMs)) return 0;
		const rows = this.#sql.all<{ id: string; topic_tags_json: string }>(
			`SELECT b.id, b.topic_tags_json
			FROM bot_briefings b
			WHERE b.read_at IS NULL
				AND b.delivered_at IS NOT NULL
				AND b.created_at <= ?
				AND NOT EXISTS (
					SELECT 1 FROM bot_feedback_events f
					WHERE f.briefing_id = b.id AND f.signal = 'ignored_24h'
				)`,
			Math.floor(cutoffMs),
		);
		if (rows.length === 0) return 0;
		this.#sql.exec("BEGIN IMMEDIATE");
		try {
			let inserted = 0;
			for (const row of rows) {
				const tags = sanitizeStringArray(parseJsonStringArray(row.topic_tags_json), 20, 48).map(t =>
					t.toLowerCase(),
				);
				this.#sql.run(
					`INSERT INTO bot_feedback_events(id, briefing_id, topic_tags_json, signal, weight, created_at)
					VALUES (?, ?, ?, 'ignored_24h', ?, ?)`,
					randomUUID(),
					row.id,
					JSON.stringify(tags),
					DEFAULT_FEEDBACK_WEIGHTS.ignored_24h,
					now,
				);
				inserted += 1;
			}
			this.#sql.exec("COMMIT");
			return inserted;
		} catch (err) {
			try {
				this.#sql.exec("ROLLBACK");
			} catch {
				// already rolled back
			}
			throw err;
		}
	}

	// ---- Feedback & Implicit Topic Calibration ----

	recordFeedback(input: RecordBotFeedbackInput, now = Date.now()): BotFeedbackEvent {
		if (!VALID_FEEDBACK_SIGNALS.has(input.signal)) {
			throw new Error(`Unsupported feedback signal "${input.signal}".`);
		}
		const topicTags = sanitizeStringArray(input.topicTags, 20, 48).map(t => t.toLowerCase());
		const weight =
			typeof input.weight === "number" && Number.isFinite(input.weight)
				? Math.max(-5, Math.min(5, input.weight))
				: DEFAULT_FEEDBACK_WEIGHTS[input.signal];
		const event: BotFeedbackEvent = {
			id: randomUUID(),
			...(input.briefingId ? { briefingId: input.briefingId } : {}),
			topicTags,
			signal: input.signal,
			weight,
			createdAt: now,
		};
		this.#sql.run(
			`INSERT INTO bot_feedback_events(id, briefing_id, topic_tags_json, signal, weight, created_at)
			VALUES (?, ?, ?, ?, ?, ?)`,
			event.id,
			input.briefingId ?? null,
			JSON.stringify(event.topicTags),
			event.signal,
			event.weight,
			event.createdAt,
		);
		return event;
	}

	listFeedback(filter?: ListBotFeedbackFilter): BotFeedbackEvent[] {
		const conditions: string[] = [];
		const params: unknown[] = [];
		if (filter?.briefingId) {
			conditions.push("briefing_id = ?");
			params.push(filter.briefingId);
		}
		if (filter?.signal && VALID_FEEDBACK_SIGNALS.has(filter.signal)) {
			conditions.push("signal = ?");
			params.push(filter.signal);
		}
		if (typeof filter?.sinceMs === "number" && Number.isFinite(filter.sinceMs)) {
			conditions.push("created_at >= ?");
			params.push(filter.sinceMs);
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = clampLimit(filter?.limit, 200, 1, 2_000);
		const rows = this.#sql.all<FeedbackRow>(
			`SELECT * FROM bot_feedback_events ${where} ORDER BY created_at DESC LIMIT ?`,
			...params,
			limit,
		);
		return rows.map(rowToFeedback);
	}

	/**
	 * Aggregates implicit & explicit feedback signals with exponential recency decay.
	 * Maps every observed topic tag to a learned preference multiplier in `[0.25, 2.0]`
	 * and computes a calibrated `recommendedSalienceThreshold` centered on `baseline` (default 0.55).
	 */
	computeTopicWeights(options?: {
		sinceMs?: number;
		halfLifeDays?: number;
		now?: number;
		baseline?: number;
	}): BotTopicWeightsResult {
		const now = options?.now ?? Date.now();
		const halfLifeDays = Math.max(1, options?.halfLifeDays ?? 14);
		const decayLambda = Math.LN2 / (halfLifeDays * 24 * 60 * 60_000);
		const events = this.listFeedback({ sinceMs: options?.sinceMs, limit: 2_000 });

		const topicScores = new Map<string, number>();
		let globalScore = 0;
		let globalAbsWeight = 0;

		for (const event of events) {
			const ageMs = Math.max(0, now - event.createdAt);
			const decay = Math.exp(-decayLambda * ageMs);
			const weighted = event.weight * decay;
			globalScore += weighted;
			globalAbsWeight += Math.abs(weighted);
			for (const rawTag of event.topicTags) {
				const tag = rawTag.trim().toLowerCase();
				if (!tag) continue;
				topicScores.set(tag, (topicScores.get(tag) ?? 0) + weighted);
			}
		}

		const topicWeights: Record<string, number> = {};
		for (const [tag, score] of topicScores.entries()) {
			const scaled = Math.tanh(score / 3);
			const multiplier = scaled >= 0 ? 1 + scaled * 1.0 : 1 + scaled * 0.75;
			topicWeights[tag] = Math.round(Math.max(0.25, Math.min(2.0, multiplier)) * 1_000) / 1_000;
		}

		// Positive global feedback gently lowers salience threshold;
		// negative global feedback raises salience threshold to reduce noise.
		const rawBaseline = options?.baseline;
		const baseline =
			typeof rawBaseline === "number" && Number.isFinite(rawBaseline)
				? Math.round(Math.max(0.1, Math.min(0.95, rawBaseline)) * 1_000) / 1_000
				: 0.55;
		const minThreshold = Math.min(0.35, baseline);
		const maxThreshold = Math.max(0.85, baseline);
		let recommendedSalienceThreshold = baseline;
		if (globalAbsWeight > 0) {
			const sentiment = globalScore / (globalAbsWeight + 2); // damped in (-1, 1)
			const adjustment = sentiment >= 0 ? -sentiment * 0.2 : -sentiment * 0.3;
			recommendedSalienceThreshold =
				Math.round(Math.max(minThreshold, Math.min(maxThreshold, baseline + adjustment)) * 1_000) / 1_000;
		}

		return {
			topicWeights,
			recommendedSalienceThreshold,
			sampleCount: events.length,
		};
	}

	// ---- Deferred Approvals (Needs-You Inbox) ----

	enqueueDeferredApproval(input: EnqueueBotDeferredApprovalInput, now = Date.now()): BotDeferredApproval {
		const botId = input.botId.trim();
		const title = safeSlice(redactBotSecrets(input.title.trim()), 200);
		if (!botId) throw new Error("botId is required for deferred approval.");
		if (!title) throw new Error("Deferred approval title cannot be empty.");
		const item: BotDeferredApproval = {
			id: randomUUID(),
			botId,
			...(input.runId ? { runId: input.runId } : {}),
			title,
			actionSummary: safeSlice(redactBotSecrets(input.actionSummary.trim()), 2_000),
			toolName: input.toolName.trim().slice(0, 120),
			argsJson: sanitizeDeferredArgsJson(input.argsJson),
			riskCategory: input.riskCategory.trim().slice(0, 80),
			tainted: Boolean(input.tainted),
			...(input.provenance ? { provenance: safeSlice(redactBotSecrets(input.provenance), 500) } : {}),
			...(input.speculativeBranch ? { speculativeBranch: input.speculativeBranch.trim().slice(0, 200) } : {}),
			status: "pending",
			createdAt: now,
		};
		this.#sql.run(
			`INSERT INTO bot_deferred_approvals(
				id, bot_id, run_id, title, action_summary, tool_name, args_json, risk_category,
				tainted, provenance, speculative_branch, status, created_at, resolved_at, resolution_note
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			item.id,
			item.botId,
			item.runId ?? null,
			item.title,
			item.actionSummary,
			item.toolName,
			item.argsJson,
			item.riskCategory,
			item.tainted ? 1 : 0,
			item.provenance ?? null,
			item.speculativeBranch ?? null,
			item.status,
			item.createdAt,
			null,
			null,
		);
		return item;
	}

	getDeferredApproval(id: string): BotDeferredApproval | null {
		const row = this.#sql.get<DeferredApprovalRow>("SELECT * FROM bot_deferred_approvals WHERE id = ?", id);
		return row ? rowToDeferredApproval(row) : null;
	}

	listDeferredApprovals(filter?: ListBotDeferredApprovalsFilter): BotDeferredApproval[] {
		const conditions: string[] = [];
		const params: unknown[] = [];
		if (filter?.botId) {
			conditions.push("bot_id = ?");
			params.push(filter.botId);
		}
		if (filter?.status) {
			const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
			const valid = statuses.filter(s => VALID_DEFERRED_STATUSES.has(s));
			if (valid.length === 0) return [];
			conditions.push(`status IN (${valid.map(() => "?").join(", ")})`);
			params.push(...valid);
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = clampLimit(filter?.limit, 100, 1, 500);
		const rows = this.#sql.all<DeferredApprovalRow>(
			`SELECT * FROM bot_deferred_approvals ${where} ORDER BY created_at DESC LIMIT ?`,
			...params,
			limit,
		);
		return rows.map(rowToDeferredApproval);
	}

	/**
	 * Atomic compare-and-swap transition from `"pending"` to a terminal state so duplicate UI or
	 * Telegram clicks can never double-execute the same deferred approval.
	 */
	resolveDeferredApprovalIfPending(
		id: string,
		status: Exclude<BotDeferredApprovalStatus, "pending">,
		resolutionNote?: string | null,
		now = Date.now(),
	): ResolveDeferredApprovalOutcome {
		if (status !== "approved" && status !== "rejected" && status !== "expired") {
			throw new Error(`Invalid resolved status "${String(status)}".`);
		}
		const cleanNote = resolutionNote ? safeSlice(redactBotSecrets(resolutionNote.trim()), 1_000) : null;
		const res = this.#sql.run(
			"UPDATE bot_deferred_approvals SET status = ?, resolved_at = ?, resolution_note = ? WHERE id = ? AND status = 'pending'",
			status,
			now,
			cleanNote,
			id,
		);
		const approval = this.getDeferredApproval(id);
		return { approval, transitioned: res.changes > 0 };
	}

	resolveDeferredApproval(
		id: string,
		status: Exclude<BotDeferredApprovalStatus, "pending">,
		resolutionNote?: string | null,
		now = Date.now(),
	): BotDeferredApproval | null {
		const { approval, transitioned } = this.resolveDeferredApprovalIfPending(id, status, resolutionNote, now);
		return transitioned ? approval : null;
	}

	expireStaleDeferredApprovals(maxAgeMs: number, now = Date.now()): number {
		if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return 0;
		const cutoff = now - Math.floor(maxAgeMs);
		const res = this.#sql.run(
			`UPDATE bot_deferred_approvals
			SET status = 'expired',
				resolved_at = ?,
				resolution_note = COALESCE(resolution_note, 'Expired automatically')
			WHERE status = 'pending' AND created_at <= ?`,
			now,
			cutoff,
		);
		return res.changes;
	}

	// ---- Skill Effectiveness Stats ----

	recordSkillUsage(skillName: string, outcome: "success" | "failure", now = Date.now()): BotSkillStat {
		const cleanName = skillName.trim().toLowerCase().slice(0, 80);
		if (!cleanName) throw new Error("skillName is required.");
		const existing = this.#sql.get<SkillStatRow>("SELECT * FROM bot_skill_stats WHERE skill_name = ?", cleanName);
		const invocations = (existing?.invocations ?? 0) + 1;
		const successes = (existing?.successes ?? 0) + (outcome === "success" ? 1 : 0);
		const failures = (existing?.failures ?? 0) + (outcome === "failure" ? 1 : 0);
		// Auto-flag chronic failures (>=5 runs and >=60% failure rate) for weekly evolution review.
		const deprecated = existing?.deprecated === 1 || (invocations >= 5 && failures / invocations >= 0.6) ? 1 : 0;

		this.#sql.run(
			`INSERT INTO bot_skill_stats(skill_name, invocations, successes, failures, last_used_at, deprecated, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(skill_name) DO UPDATE SET
				invocations = excluded.invocations,
				successes = excluded.successes,
				failures = excluded.failures,
				last_used_at = excluded.last_used_at,
				deprecated = excluded.deprecated,
				updated_at = excluded.updated_at`,
			cleanName,
			invocations,
			successes,
			failures,
			now,
			deprecated,
			now,
		);
		return rowToSkillStat(
			this.#sql.get<SkillStatRow>("SELECT * FROM bot_skill_stats WHERE skill_name = ?", cleanName)!,
		);
	}

	setSkillDeprecated(skillName: string, deprecated: boolean, now = Date.now()): BotSkillStat | null {
		const cleanName = skillName.trim().toLowerCase().slice(0, 80);
		const res = this.#sql.run(
			"UPDATE bot_skill_stats SET deprecated = ?, updated_at = ? WHERE skill_name = ?",
			deprecated ? 1 : 0,
			now,
			cleanName,
		);
		if (res.changes === 0) return null;
		const row = this.#sql.get<SkillStatRow>("SELECT * FROM bot_skill_stats WHERE skill_name = ?", cleanName);
		return row ? rowToSkillStat(row) : null;
	}

	listSkillStats(filter?: { includeDeprecated?: boolean }): BotSkillStat[] {
		const includeDeprecated = filter?.includeDeprecated ?? true;
		const rows = includeDeprecated
			? this.#sql.all<SkillStatRow>("SELECT * FROM bot_skill_stats ORDER BY invocations DESC, updated_at DESC")
			: this.#sql.all<SkillStatRow>(
					"SELECT * FROM bot_skill_stats WHERE deprecated = 0 ORDER BY invocations DESC, updated_at DESC",
				);
		return rows.map(rowToSkillStat);
	}

	// ---- Activity Ingestion Watermarks ----

	getWatermark(source: string): BotActivityWatermark | null {
		const clean = source.trim();
		if (!clean) return null;
		const row = this.#sql.get<WatermarkRow>("SELECT * FROM activity_watermarks WHERE source = ?", clean);
		return row ? { source: row.source, cursor: row.cursor, updatedAt: row.updated_at } : null;
	}

	setWatermark(source: string, cursor: string, now = Date.now()): BotActivityWatermark {
		const cleanSource = source.trim().slice(0, 120);
		if (!cleanSource) throw new Error("Watermark source is required.");
		const cleanCursor = cursor.slice(0, 512);
		this.#sql.run(
			`INSERT INTO activity_watermarks(source, cursor, updated_at)
			VALUES (?, ?, ?)
			ON CONFLICT(source) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
			cleanSource,
			cleanCursor,
			now,
		);
		return { source: cleanSource, cursor: cleanCursor, updatedAt: now };
	}

	// ---- Human-as-a-Resource Requests (Plan 26 L5) ----

	createHumanRequest(input: CreateBotHumanRequestInput, now = Date.now()): BotHumanRequest {
		const botId = input.botId.trim();
		const title = safeSlice(redactBotSecrets(input.title.replace(/\s+/g, " ").trim()), 200);
		const reason = safeSlice(redactBotSecrets(input.reason.trim()), 2_000);
		if (!botId) throw new Error("botId is required for human request.");
		if (!title) throw new Error("Human request title cannot be empty.");
		if (!reason) throw new Error("Human request reason cannot be empty.");
		if (!VALID_HUMAN_REQUEST_KINDS.has(input.kind)) {
			throw new Error(`Invalid human request kind "${String(input.kind)}".`);
		}

		const alternativesRaw =
			typeof input.alternativesTried === "string"
				? input.alternativesTried.trim()
					? [input.alternativesTried]
					: []
				: Array.isArray(input.alternativesTried)
					? input.alternativesTried
					: [];
		const alternativesTried = sanitizeStringArray(alternativesRaw, 16, 240);
		const minimalScope = input.minimalScope?.trim()
			? safeSlice(redactBotSecrets(input.minimalScope.trim()), 300)
			: null;
		const estimatedCost = input.estimatedCost?.trim()
			? safeSlice(redactBotSecrets(input.estimatedCost.trim()), 120)
			: null;
		const secretKeyName = input.secretKeyName?.trim() ? input.secretKeyName.trim().slice(0, 64) : null;
		const actionUrl = input.actionUrl?.trim() ? safeSlice(redactBotSecrets(input.actionUrl.trim()), 1_000) : null;
		const parkedTaskPrompt = input.parkedTaskPrompt?.trim()
			? safeSlice(redactBotSecrets(input.parkedTaskPrompt.trim()), 8_000)
			: null;

		const id = input.id?.trim() || randomUUID();
		this.#sql.run(
			`INSERT INTO bot_human_requests(
				id, bot_id, run_id, kind, title, reason, minimal_scope, estimated_cost,
				alternatives_tried_json, secret_key_name, action_url, parked_task_prompt,
				status, response_note, created_at, resolved_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
			id,
			botId,
			input.runId ?? null,
			input.kind,
			title,
			reason,
			minimalScope,
			estimatedCost,
			JSON.stringify(alternativesTried),
			secretKeyName,
			actionUrl,
			parkedTaskPrompt,
			now,
		);
		return this.getHumanRequest(id)!;
	}

	getHumanRequest(id: string): BotHumanRequest | null {
		const row = this.#sql.get<HumanRequestRow>("SELECT * FROM bot_human_requests WHERE id = ?", id);
		return row ? rowToHumanRequest(row) : null;
	}

	listHumanRequests(filter?: ListBotHumanRequestsFilter): BotHumanRequest[] {
		const conditions: string[] = [];
		const params: unknown[] = [];
		if (filter?.botId) {
			conditions.push("bot_id = ?");
			params.push(filter.botId);
		}
		if (filter?.kind) {
			const kinds = Array.isArray(filter.kind) ? filter.kind : [filter.kind];
			const valid = kinds.filter(k => VALID_HUMAN_REQUEST_KINDS.has(k));
			if (valid.length === 0) return [];
			conditions.push(`kind IN (${valid.map(() => "?").join(", ")})`);
			params.push(...valid);
		}
		if (filter?.status) {
			const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
			const valid = statuses.filter(s => VALID_HUMAN_REQUEST_STATUSES.has(s));
			if (valid.length === 0) return [];
			conditions.push(`status IN (${valid.map(() => "?").join(", ")})`);
			params.push(...valid);
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = clampLimit(filter?.limit, 100, 1, 500);
		const rows = this.#sql.all<HumanRequestRow>(
			`SELECT * FROM bot_human_requests ${where} ORDER BY created_at DESC LIMIT ?`,
			...params,
			limit,
		);
		return rows.map(rowToHumanRequest);
	}

	/**
	 * Atomic compare-and-swap transition from `"pending"` to a terminal state so duplicate UI or
	 * messaging callbacks can never double-resume a parked task.
	 */
	resolveHumanRequestIfPending(
		id: string,
		status: Exclude<BotHumanRequestStatus, "pending">,
		responseNote?: string | null,
		now = Date.now(),
	): ResolveHumanRequestOutcome {
		if (status !== "fulfilled" && status !== "declined" && status !== "expired") {
			throw new Error(`Invalid resolved human request status "${String(status)}".`);
		}
		const cleanNote = responseNote?.trim() ? safeSlice(redactBotSecrets(responseNote.trim()), 2_000) : null;
		const res = this.#sql.run(
			"UPDATE bot_human_requests SET status = ?, response_note = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
			status,
			cleanNote,
			now,
			id,
		);
		const request = this.getHumanRequest(id);
		return { request, transitioned: res.changes > 0 };
	}

	expireStaleHumanRequests(maxAgeMs: number, now = Date.now()): number {
		if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return 0;
		const cutoff = now - Math.floor(maxAgeMs);
		const res = this.#sql.run(
			`UPDATE bot_human_requests
			SET status = 'expired',
				resolved_at = ?,
				response_note = COALESCE(response_note, 'Expired automatically')
			WHERE status = 'pending' AND created_at <= ?`,
			now,
			cutoff,
		);
		return res.changes;
	}

	// ---- Evolution Ledger (Plan 26 L6) ----

	recordEvolutionEntry(input: RecordBotEvolutionInput, now = Date.now()): BotEvolutionEntry {
		const botId = input.botId.trim();
		const target = safeSlice(redactBotSecrets(input.target.replace(/\s+/g, " ").trim()), 240);
		const hypothesis = safeSlice(redactBotSecrets(input.hypothesis.trim()), 2_000);
		if (!botId) throw new Error("botId is required for evolution entry.");
		if (!target) throw new Error("Evolution target cannot be empty.");
		if (!hypothesis) throw new Error("Evolution hypothesis cannot be empty.");
		if (!VALID_EVOLUTION_KINDS.has(input.kind)) {
			throw new Error(`Invalid evolution kind "${String(input.kind)}".`);
		}
		const status: BotEvolutionStatus =
			input.status && VALID_EVOLUTION_STATUSES.has(input.status) ? input.status : "active";
		const commitSha = input.commitSha?.trim() ? input.commitSha.trim().slice(0, 64) : null;
		const outcomeNote = input.outcomeNote?.trim()
			? safeSlice(redactBotSecrets(input.outcomeNote.trim()), 2_000)
			: null;
		const reviewedAt = status === "active" ? null : now;
		const id = input.id?.trim() || randomUUID();

		this.#sql.run(
			`INSERT INTO bot_evolution_ledger(
				id, bot_id, kind, target, hypothesis, commit_sha, status, outcome_note, created_at, reviewed_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			botId,
			input.kind,
			target,
			hypothesis,
			commitSha,
			status,
			outcomeNote,
			now,
			reviewedAt,
		);
		return this.getEvolutionEntry(id)!;
	}

	getEvolutionEntry(id: string): BotEvolutionEntry | null {
		const row = this.#sql.get<EvolutionLedgerRow>("SELECT * FROM bot_evolution_ledger WHERE id = ?", id);
		return row ? rowToEvolutionEntry(row) : null;
	}

	listEvolutionEntries(filter?: ListBotEvolutionFilter): BotEvolutionEntry[] {
		const conditions: string[] = [];
		const params: unknown[] = [];
		if (filter?.botId) {
			conditions.push("bot_id = ?");
			params.push(filter.botId);
		}
		if (filter?.kind) {
			const kinds = Array.isArray(filter.kind) ? filter.kind : [filter.kind];
			const valid = kinds.filter(k => VALID_EVOLUTION_KINDS.has(k));
			if (valid.length === 0) return [];
			conditions.push(`kind IN (${valid.map(() => "?").join(", ")})`);
			params.push(...valid);
		}
		if (filter?.status) {
			const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
			const valid = statuses.filter(s => VALID_EVOLUTION_STATUSES.has(s));
			if (valid.length === 0) return [];
			conditions.push(`status IN (${valid.map(() => "?").join(", ")})`);
			params.push(...valid);
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = clampLimit(filter?.limit, 100, 1, 500);
		const rows = this.#sql.all<EvolutionLedgerRow>(
			`SELECT * FROM bot_evolution_ledger ${where} ORDER BY created_at DESC LIMIT ?`,
			...params,
			limit,
		);
		return rows.map(rowToEvolutionEntry);
	}

	updateEvolutionStatus(
		id: string,
		status: BotEvolutionStatus,
		outcomeNote?: string | null,
		now = Date.now(),
	): BotEvolutionEntry | null {
		if (!VALID_EVOLUTION_STATUSES.has(status)) {
			throw new Error(`Invalid evolution status "${String(status)}".`);
		}
		const existing = this.getEvolutionEntry(id);
		if (!existing) return null;
		const nextNote =
			outcomeNote === undefined
				? (existing.outcomeNote ?? null)
				: outcomeNote === null
					? null
					: safeSlice(redactBotSecrets(outcomeNote.trim()), 2_000) || null;
		const reviewedAt = status === "active" ? null : now;
		this.#sql.run(
			"UPDATE bot_evolution_ledger SET status = ?, outcome_note = ?, reviewed_at = ? WHERE id = ?",
			status,
			nextNote,
			reviewedAt,
			id,
		);
		return this.getEvolutionEntry(id);
	}

	/**
	 * Prunes old non-active rows across the 6 executive tables (`bot_briefings`,
	 * `bot_feedback_events`, `bot_inner_thoughts`, `bot_deferred_approvals`,
	 * `bot_human_requests`, `bot_evolution_ledger`) older than `cutoffMs` to prevent
	 * unbounded SQLite growth on 24/7 hosts. Pending items, active evolutions, curated
	 * briefings, and briefings with unresolved speculative branches are preserved.
	 */
	pruneExecutiveData(cutoffMs: number): PruneExecutiveDataResult {
		if (!Number.isFinite(cutoffMs) || cutoffMs <= 0) {
			return {
				briefings: 0,
				feedbackEvents: 0,
				innerThoughts: 0,
				deferredApprovals: 0,
				humanRequests: 0,
				evolutionLedger: 0,
				invalidatedMemories: 0,
				total: 0,
			};
		}
		const safeCutoff = Math.floor(cutoffMs);
		const briefings = this.#sql.run(
			`DELETE FROM bot_briefings
			 WHERE created_at < ?
			   AND (curated_followup IS NULL OR curated_followup = '')
			   AND (speculative_branch IS NULL OR speculative_resolution IS NOT NULL)`,
			safeCutoff,
		).changes;
		const feedbackEvents = this.#sql.run("DELETE FROM bot_feedback_events WHERE created_at < ?", safeCutoff).changes;
		const innerThoughts = this.#sql.run(
			`DELETE FROM bot_inner_thoughts
			 WHERE (status != 'pending' AND created_at < ?)
			    OR (expires_at IS NOT NULL AND expires_at < ?)`,
			safeCutoff,
			safeCutoff,
		).changes;
		const deferredApprovals = this.#sql.run(
			`DELETE FROM bot_deferred_approvals
			 WHERE status != 'pending' AND COALESCE(resolved_at, created_at) < ?`,
			safeCutoff,
		).changes;
		const humanRequests = this.#sql.run(
			`DELETE FROM bot_human_requests
			 WHERE status != 'pending' AND COALESCE(resolved_at, created_at) < ?`,
			safeCutoff,
		).changes;
		const evolutionLedger = this.#sql.run(
			`DELETE FROM bot_evolution_ledger
			 WHERE status != 'active' AND COALESCE(reviewed_at, created_at) < ?`,
			safeCutoff,
		).changes;
		let invalidatedMemories = 0;
		const hasMemoriesTable = this.#sql.get<{ ok: number }>(
			"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'bot_memories'",
		);
		if (hasMemoriesTable) {
			const memCols = new Set(
				this.#sql.all<{ name: string }>("PRAGMA table_info(bot_memories)").map(col => col.name),
			);
			if (memCols.has("invalidated_at")) {
				invalidatedMemories = this.#sql.run(
					`DELETE FROM bot_memories
					 WHERE invalidated_at IS NOT NULL AND updated_at < ?`,
					safeCutoff,
				).changes;
			}
		}
		const total =
			briefings +
			feedbackEvents +
			innerThoughts +
			deferredApprovals +
			humanRequests +
			evolutionLedger +
			invalidatedMemories;
		return {
			briefings,
			feedbackEvents,
			innerThoughts,
			deferredApprovals,
			humanRequests,
			evolutionLedger,
			invalidatedMemories,
			total,
		};
	}
}

/**
 * Layered FTS5 + BM25 + Bi-Temporal + A-MEM memory & executive state engine
 * shared across `local-bot` and `bot-host`.
 *
 * Supports 4 scopes (`user`, `team`, `group`, `bot`), pinned summary boot injection,
 * BM25 + CJK retrieval, bi-temporal `supersede`, A-MEM bidirectional links,
 * live delta refresh, secret redaction, dedup, soft caps, bidirectional sync deltas,
 * and full executive state (open loops, inner thoughts, briefings, feedback, deferred approvals,
 * skill stats, and activity watermarks).
 */
export class BotMemoryEngine {
	readonly #sql: BotMemorySqlAdapter;
	readonly #softCapPerScope: number;
	readonly #executive: BotExecutiveEngine;
	#ftsAvailable = false;
	#revision = 0;

	constructor(sql: BotMemorySqlAdapter, options?: { softCapPerScope?: number }) {
		this.#sql = sql;
		this.#softCapPerScope = Math.max(20, options?.softCapPerScope ?? DEFAULT_SOFT_CAP_PER_SCOPE);
		this.#initSchema();
		this.#executive = new BotExecutiveEngine(sql);
	}

	get revision(): number {
		return this.#revision;
	}

	get ftsAvailable(): boolean {
		return this.#ftsAvailable;
	}

	get executive(): BotExecutiveEngine {
		return this.#executive;
	}

	/** Convenience proxy to `this.executive.pruneExecutiveData(cutoffMs)`. */
	pruneExecutiveData(cutoffMs: number): PruneExecutiveDataResult {
		return this.#executive.pruneExecutiveData(cutoffMs);
	}

	#initSchema(): void {
		const existingCols = this.#sql.all<{ name: string }>("PRAGMA table_info(bot_memories)");
		const hasLegacyTable = existingCols.length > 0 && !existingCols.some(col => col.name === "rowid_id");
		if (hasLegacyTable) {
			// Migrate legacy implicit-rowid schema to an explicit INTEGER PRIMARY KEY so VACUUM never breaks FTS5 content_rowid.
			this.#sql.exec("BEGIN IMMEDIATE");
			try {
				this.#sql.exec(`
					DROP TRIGGER IF EXISTS bot_memories_ai;
					DROP TRIGGER IF EXISTS bot_memories_ad;
					DROP TRIGGER IF EXISTS bot_memories_au;
					DROP TABLE IF EXISTS bot_memories_fts;
					ALTER TABLE bot_memories RENAME TO bot_memories_legacy;
					CREATE TABLE bot_memories (
						rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
						id TEXT NOT NULL UNIQUE,
						scope TEXT NOT NULL,
						scope_id TEXT NOT NULL,
						content TEXT NOT NULL,
						kind TEXT NOT NULL DEFAULT 'fact',
						pinned INTEGER NOT NULL DEFAULT 0,
						author TEXT NOT NULL,
						source_run_id TEXT,
						valid_from TEXT,
						invalidated_at TEXT,
						supersedes_id TEXT,
						source_kind TEXT,
						source_ref TEXT,
						trust_level TEXT,
						confidence REAL,
						keywords_json TEXT,
						links_json TEXT,
						search_text TEXT,
						created_at INTEGER NOT NULL,
						updated_at INTEGER NOT NULL
					);
					INSERT INTO bot_memories(id, scope, scope_id, content, kind, pinned, author, source_run_id, created_at, updated_at)
					SELECT id, scope, scope_id, content, kind, pinned, author, source_run_id, created_at, updated_at
					FROM bot_memories_legacy
					ORDER BY rowid ASC;
					DROP TABLE bot_memories_legacy;
					CREATE INDEX IF NOT EXISTS bot_memories_scope_idx
						ON bot_memories(scope, scope_id, pinned DESC, updated_at DESC);
				`);
				this.#sql.exec("COMMIT");
			} catch (err) {
				try {
					this.#sql.exec("ROLLBACK");
				} catch {
					// already rolled back
				}
				throw err;
			}
		} else {
			this.#sql.exec(`
				CREATE TABLE IF NOT EXISTS bot_memories (
					rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
					id TEXT NOT NULL UNIQUE,
					scope TEXT NOT NULL,
					scope_id TEXT NOT NULL,
					content TEXT NOT NULL,
					kind TEXT NOT NULL DEFAULT 'fact',
					pinned INTEGER NOT NULL DEFAULT 0,
					author TEXT NOT NULL,
					source_run_id TEXT,
					valid_from TEXT,
					invalidated_at TEXT,
					supersedes_id TEXT,
					source_kind TEXT,
					source_ref TEXT,
					trust_level TEXT,
					confidence REAL,
					keywords_json TEXT,
					links_json TEXT,
					search_text TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				CREATE INDEX IF NOT EXISTS bot_memories_scope_idx
					ON bot_memories(scope, scope_id, pinned DESC, updated_at DESC);
			`);
		}

		// Safe idempotent ALTER TABLE migrations for existing v1 databases.
		const currentCols = new Set(
			this.#sql.all<{ name: string }>("PRAGMA table_info(bot_memories)").map(col => col.name),
		);
		for (const col of MEMORY_V2_COLUMNS) {
			if (!currentCols.has(col.name)) {
				this.#sql.exec(`ALTER TABLE bot_memories ADD COLUMN ${col.name} ${col.definition}`);
			}
		}
		this.#sql.exec(`
			CREATE INDEX IF NOT EXISTS bot_memories_valid_idx
				ON bot_memories(scope, scope_id, invalidated_at, pinned DESC, updated_at DESC);
			CREATE INDEX IF NOT EXISTS bot_memories_supersedes_idx
				ON bot_memories(supersedes_id);
		`);

		// Upgrade legacy `content`-only FTS5 index to `search_text` (content + keywords + CJK bigrams).
		const existingFtsMeta = this.#sql.get<{ sql: string }>(
			"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_memories_fts'",
		);
		const needsFtsUpgrade = Boolean(existingFtsMeta && !existingFtsMeta.sql.includes("search_text"));
		if (needsFtsUpgrade) {
			this.#sql.exec(`
				DROP TRIGGER IF EXISTS bot_memories_ai;
				DROP TRIGGER IF EXISTS bot_memories_ad;
				DROP TRIGGER IF EXISTS bot_memories_au;
				DROP TABLE IF EXISTS bot_memories_fts;
			`);
		}

		// Backfill search_text on any rows created before P4-09.
		const missingSearchText = this.#sql.all<{ id: string; content: string; keywords_json: string | null }>(
			"SELECT id, content, keywords_json FROM bot_memories WHERE search_text IS NULL",
		);
		if (missingSearchText.length > 0) {
			this.#sql.exec("BEGIN IMMEDIATE");
			try {
				for (const row of missingSearchText) {
					const searchText = buildMemorySearchText(row.content, parseJsonStringArray(row.keywords_json));
					this.#sql.run("UPDATE bot_memories SET search_text = ? WHERE id = ?", searchText, row.id);
				}
				this.#sql.exec("COMMIT");
			} catch (err) {
				try {
					this.#sql.exec("ROLLBACK");
				} catch {
					// already rolled back
				}
				throw err;
			}
		}

		try {
			this.#sql.exec(`
				CREATE VIRTUAL TABLE IF NOT EXISTS bot_memories_fts USING fts5(
					search_text,
					content='bot_memories',
					content_rowid='rowid_id',
					tokenize='unicode61 remove_diacritics 2'
				);
				CREATE TRIGGER IF NOT EXISTS bot_memories_ai AFTER INSERT ON bot_memories BEGIN
					INSERT INTO bot_memories_fts(rowid, search_text)
					VALUES (new.rowid_id, COALESCE(new.search_text, new.content));
				END;
				CREATE TRIGGER IF NOT EXISTS bot_memories_ad AFTER DELETE ON bot_memories BEGIN
					INSERT INTO bot_memories_fts(bot_memories_fts, rowid, search_text)
					VALUES ('delete', old.rowid_id, COALESCE(old.search_text, old.content));
				END;
				CREATE TRIGGER IF NOT EXISTS bot_memories_au AFTER UPDATE OF content, keywords_json, search_text ON bot_memories BEGIN
					INSERT INTO bot_memories_fts(bot_memories_fts, rowid, search_text)
					VALUES ('delete', old.rowid_id, COALESCE(old.search_text, old.content));
					INSERT INTO bot_memories_fts(rowid, search_text)
					VALUES (new.rowid_id, COALESCE(new.search_text, new.content));
				END;
			`);
			if (hasLegacyTable || needsFtsUpgrade || missingSearchText.length > 0) {
				this.#sql.exec("INSERT INTO bot_memories_fts(bot_memories_fts) VALUES('rebuild');");
			} else {
				// Guard against mid-migration crashes where bot_memories has rows but bot_memories_fts
				// was never populated (external-content FTS5 stores real indexed count in *_docsize).
				const memCountRow = this.#sql.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM bot_memories");
				const memCount = memCountRow?.cnt ?? 0;
				if (memCount > 0) {
					const ftsCountRow = this.#sql.get<{ cnt: number }>(
						"SELECT COUNT(*) AS cnt FROM bot_memories_fts_docsize",
					);
					if ((ftsCountRow?.cnt ?? 0) !== memCount) {
						this.#sql.exec("INSERT INTO bot_memories_fts(bot_memories_fts) VALUES('rebuild');");
					}
				}
			}
			this.#ftsAvailable = true;
		} catch {
			this.#ftsAvailable = false;
		}
	}

	add(
		input: CreateBotMemoryInput,
		now = Date.now(),
	): { item: BotMemoryItem; count: number; revision: number; deduplicated: boolean } {
		const scope = normalizeScope(input.scope);
		const scopeId = normalizeScopeId(scope, input.scopeId);
		const content = sanitizeMemoryContent(input.content);
		if (!content) throw new Error("Memory content cannot be empty.");
		const kind = normalizeKind(input.kind);
		const pinned = input.pinned === true;
		const author = (input.author?.trim() || "bot").slice(0, 80);
		const sourceRunId = input.sourceRunId ?? null;
		const validFrom = input.validFrom ?? new Date(now).toISOString();
		const invalidatedAt = input.invalidatedAt ?? null;
		const supersedesId = input.supersedesId ?? null;
		const sourceKind = normalizeSourceKind(input.sourceKind) ?? null;
		const sourceRef = input.sourceRef != null ? safeSlice(redactBotSecrets(input.sourceRef.trim()), 500) : null;
		const trustLevel = normalizeTrustLevel(input.trustLevel) ?? null;
		const confidence = input.confidence !== undefined ? clampUnit(input.confidence, 1) : null;
		const keywords = sanitizeStringArray(input.keywords, 24, 48);
		const links = sanitizeIdArray(input.links, 64);

		this.#sql.exec("BEGIN IMMEDIATE");
		try {
			const existingRows = this.#sql.all<MemoryRow>(
				"SELECT * FROM bot_memories WHERE scope = ? AND scope_id = ? AND invalidated_at IS NULL ORDER BY updated_at DESC",
				scope,
				scopeId,
			);
			const dedupKey = normalizedDedupKey(content);
			const duplicate =
				invalidatedAt === null ? existingRows.find(row => normalizedDedupKey(row.content) === dedupKey) : undefined;
			if (duplicate) {
				const nextPinned = duplicate.pinned === 1 || pinned ? 1 : 0;
				const nextKind = input.kind ? kind : duplicate.kind;
				const mergedKeywords = sanitizeStringArray(
					[...parseJsonStringArray(duplicate.keywords_json), ...keywords],
					24,
					48,
				);
				const mergedLinks = sanitizeIdArray([...parseJsonStringArray(duplicate.links_json), ...links], 64);
				const mergedSearchText = buildMemorySearchText(content, mergedKeywords);
				this.#sql.run(
					`UPDATE bot_memories SET
						content = ?, kind = ?, pinned = ?,
						source_kind = COALESCE(?, source_kind),
						source_ref = COALESCE(?, source_ref),
						trust_level = COALESCE(?, trust_level),
						confidence = COALESCE(?, confidence),
						keywords_json = ?,
						links_json = ?,
						search_text = ?,
						updated_at = ?
					WHERE id = ?`,
					content,
					nextKind,
					nextPinned,
					sourceKind,
					sourceRef,
					trustLevel,
					confidence,
					mergedKeywords.length > 0 ? JSON.stringify(mergedKeywords) : null,
					mergedLinks.length > 0 ? JSON.stringify(mergedLinks) : null,
					mergedSearchText,
					now,
					duplicate.id,
				);
				const updated = this.get(duplicate.id)!;
				const cntRow = this.#sql.get<{ cnt: number }>(
					"SELECT COUNT(*) AS cnt FROM bot_memories WHERE scope = ? AND scope_id = ? AND invalidated_at IS NULL",
					scope,
					scopeId,
				);
				this.#sql.exec("COMMIT");
				this.#revision += 1;
				return {
					item: updated,
					count: Number(cntRow?.cnt ?? existingRows.length),
					revision: this.#revision,
					deduplicated: true,
				};
			}

			const id = randomUUID();
			const searchText = buildMemorySearchText(content, keywords);
			this.#sql.run(
				`INSERT INTO bot_memories(
					id, scope, scope_id, content, kind, pinned, author, source_run_id,
					valid_from, invalidated_at, supersedes_id, source_kind, source_ref,
					trust_level, confidence, keywords_json, links_json, search_text, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				id,
				scope,
				scopeId,
				content,
				kind,
				pinned ? 1 : 0,
				author,
				sourceRunId,
				validFrom,
				invalidatedAt,
				supersedesId,
				sourceKind,
				sourceRef,
				trustLevel,
				confidence,
				keywords.length > 0 ? JSON.stringify(keywords) : null,
				links.length > 0 ? JSON.stringify(links) : null,
				searchText,
				now,
				now,
			);

			// Soft cap: prune only oldest non-pinned active entries beyond softCapPerScope. Pinned items are NEVER evicted.
			this.#sql.run(
				`DELETE FROM bot_memories
				WHERE scope = ? AND scope_id = ? AND pinned = 0 AND invalidated_at IS NULL AND id NOT IN (
					SELECT id FROM bot_memories
					WHERE scope = ? AND scope_id = ? AND pinned = 0 AND invalidated_at IS NULL
					ORDER BY updated_at DESC, rowid_id DESC
					LIMIT ?
				)`,
				scope,
				scopeId,
				scope,
				scopeId,
				this.#softCapPerScope,
			);

			const item = this.get(id)!;
			const cntRow = this.#sql.get<{ cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM bot_memories WHERE scope = ? AND scope_id = ? AND invalidated_at IS NULL",
				scope,
				scopeId,
			);
			this.#sql.exec("COMMIT");
			this.#revision += 1;
			return { item, count: Number(cntRow?.cnt ?? 1), revision: this.#revision, deduplicated: false };
		} catch (err) {
			try {
				this.#sql.exec("ROLLBACK");
			} catch {
				// already rolled back
			}
			throw err;
		}
	}

	/**
	 * Atomically invalidates `oldId` (`invalidated_at = nowIso`) and inserts a successor row
	 * carrying `supersedes_id = oldId`, preserving full bi-temporal history without conflicting facts.
	 */
	supersede(oldId: string, newInput: SupersedeBotMemoryInput, now = Date.now()): SupersedeBotMemoryResult {
		const content = sanitizeMemoryContent(newInput.content);
		if (!content) throw new Error("Memory content cannot be empty.");
		const nowIso = new Date(now).toISOString();

		this.#sql.exec("BEGIN IMMEDIATE");
		try {
			const oldRow = this.#sql.get<MemoryRow>("SELECT * FROM bot_memories WHERE id = ?", oldId);
			if (!oldRow) throw new Error(`Memory "${oldId}" not found.`);

			const scope = normalizeScope(newInput.scope ?? oldRow.scope);
			const scopeId = normalizeScopeId(scope, newInput.scopeId ?? oldRow.scope_id);
			const kind = normalizeKind(newInput.kind ?? oldRow.kind);
			const pinned = newInput.pinned !== undefined ? newInput.pinned : oldRow.pinned === 1;
			const author = (newInput.author?.trim() || oldRow.author || "bot").slice(0, 80);
			const sourceRunId = newInput.sourceRunId !== undefined ? newInput.sourceRunId : oldRow.source_run_id;
			const validFrom = newInput.validFrom ?? nowIso;
			const sourceKind = normalizeSourceKind(newInput.sourceKind ?? oldRow.source_kind) ?? null;
			const sourceRef =
				newInput.sourceRef !== undefined
					? newInput.sourceRef === null
						? null
						: safeSlice(redactBotSecrets(newInput.sourceRef.trim()), 500)
					: (oldRow.source_ref ?? null);
			const trustLevel = normalizeTrustLevel(newInput.trustLevel ?? oldRow.trust_level) ?? null;
			const confidence =
				newInput.confidence !== undefined
					? clampUnit(newInput.confidence, 1)
					: oldRow.confidence != null
						? oldRow.confidence
						: null;
			const keywords =
				newInput.keywords !== undefined
					? sanitizeStringArray(newInput.keywords, 24, 48)
					: parseJsonStringArray(oldRow.keywords_json);
			const links =
				newInput.links !== undefined
					? sanitizeIdArray(newInput.links, 64)
					: parseJsonStringArray(oldRow.links_json);

			this.#sql.run("UPDATE bot_memories SET invalidated_at = ?, updated_at = ? WHERE id = ?", nowIso, now, oldId);

			const newId = randomUUID();
			const searchText = buildMemorySearchText(content, keywords);
			this.#sql.run(
				`INSERT INTO bot_memories(
					id, scope, scope_id, content, kind, pinned, author, source_run_id,
					valid_from, invalidated_at, supersedes_id, source_kind, source_ref,
					trust_level, confidence, keywords_json, links_json, search_text, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				newId,
				scope,
				scopeId,
				content,
				kind,
				pinned ? 1 : 0,
				author,
				sourceRunId,
				validFrom,
				null,
				oldId,
				sourceKind,
				sourceRef,
				trustLevel,
				confidence,
				keywords.length > 0 ? JSON.stringify(keywords) : null,
				links.length > 0 ? JSON.stringify(links) : null,
				searchText,
				now,
				now,
			);

			const oldItem = this.get(oldId)!;
			const newItem = this.get(newId)!;
			this.#sql.exec("COMMIT");
			this.#revision += 1;
			return { oldItem, newItem, revision: this.#revision };
		} catch (err) {
			try {
				this.#sql.exec("ROLLBACK");
			} catch {
				// already rolled back
			}
			throw err;
		}
	}

	/** Creates a bidirectional A-MEM Zettelkasten link between two existing memories. */
	linkMemories(idA: string, idB: string, now = Date.now()): boolean {
		const a = idA.trim();
		const b = idB.trim();
		if (!a || !b || a === b) return false;

		this.#sql.exec("BEGIN IMMEDIATE");
		try {
			const rowA = this.#sql.get<MemoryRow>("SELECT * FROM bot_memories WHERE id = ?", a);
			const rowB = this.#sql.get<MemoryRow>("SELECT * FROM bot_memories WHERE id = ?", b);
			if (!rowA || !rowB) {
				this.#sql.exec("ROLLBACK");
				return false;
			}
			const linksA = sanitizeIdArray([...parseJsonStringArray(rowA.links_json), b], 64);
			const linksB = sanitizeIdArray([...parseJsonStringArray(rowB.links_json), a], 64);
			this.#sql.run(
				"UPDATE bot_memories SET links_json = ?, updated_at = ? WHERE id = ?",
				JSON.stringify(linksA),
				now,
				a,
			);
			this.#sql.run(
				"UPDATE bot_memories SET links_json = ?, updated_at = ? WHERE id = ?",
				JSON.stringify(linksB),
				now,
				b,
			);
			this.#sql.exec("COMMIT");
			this.#revision += 1;
			return true;
		} catch (err) {
			try {
				this.#sql.exec("ROLLBACK");
			} catch {
				// already rolled back
			}
			throw err;
		}
	}

	get(id: string): BotMemoryItem | null {
		const row = this.#sql.get<MemoryRow>("SELECT * FROM bot_memories WHERE id = ?", id);
		return row ? rowToItem(row) : null;
	}

	update(id: string, patch: UpdateBotMemoryInput, now = Date.now()): BotMemoryItem | null {
		const current = this.get(id);
		if (!current) return null;
		const content = patch.content !== undefined ? sanitizeMemoryContent(patch.content) : current.content;
		if (!content) throw new Error("Memory content cannot be empty.");
		const kind = patch.kind !== undefined ? normalizeKind(patch.kind) : current.kind;
		const pinned = patch.pinned !== undefined ? Boolean(patch.pinned) : current.pinned;
		const validFrom = patch.validFrom !== undefined ? patch.validFrom : (current.validFrom ?? null);
		const invalidatedAt = patch.invalidatedAt !== undefined ? patch.invalidatedAt : (current.invalidatedAt ?? null);
		const supersedesId = patch.supersedesId !== undefined ? patch.supersedesId : (current.supersedesId ?? null);
		const sourceKind =
			patch.sourceKind !== undefined
				? (normalizeSourceKind(patch.sourceKind) ?? null)
				: (current.sourceKind ?? null);
		const sourceRef =
			patch.sourceRef !== undefined
				? patch.sourceRef === null
					? null
					: safeSlice(redactBotSecrets(patch.sourceRef.trim()), 500)
				: (current.sourceRef ?? null);
		const trustLevel =
			patch.trustLevel !== undefined
				? (normalizeTrustLevel(patch.trustLevel) ?? null)
				: (current.trustLevel ?? null);
		const confidence = patch.confidence !== undefined ? clampUnit(patch.confidence, 1) : (current.confidence ?? null);
		const keywords =
			patch.keywords !== undefined ? sanitizeStringArray(patch.keywords, 24, 48) : (current.keywords ?? []);
		const links = patch.links !== undefined ? sanitizeIdArray(patch.links, 64) : (current.links ?? []);
		const searchText = buildMemorySearchText(content, keywords);

		this.#sql.run(
			`UPDATE bot_memories SET
				content = ?, kind = ?, pinned = ?,
				valid_from = ?, invalidated_at = ?, supersedes_id = ?,
				source_kind = ?, source_ref = ?, trust_level = ?,
				confidence = ?, keywords_json = ?, links_json = ?,
				search_text = ?, updated_at = ?
			WHERE id = ?`,
			content,
			kind,
			pinned ? 1 : 0,
			validFrom,
			invalidatedAt,
			supersedesId,
			sourceKind,
			sourceRef,
			trustLevel,
			confidence,
			keywords.length > 0 ? JSON.stringify(keywords) : null,
			links.length > 0 ? JSON.stringify(links) : null,
			searchText,
			now,
			id,
		);
		this.#revision += 1;
		return this.get(id);
	}

	remove(id: string): boolean {
		const res = this.#sql.run("DELETE FROM bot_memories WHERE id = ?", id);
		if (res.changes > 0) this.#revision += 1;
		return res.changes > 0;
	}

	deleteScope(scope: BotMemoryScope, scopeId: string): number {
		const normScope = normalizeScope(scope);
		const normId = normalizeScopeId(normScope, scopeId);
		const res = this.#sql.run("DELETE FROM bot_memories WHERE scope = ? AND scope_id = ?", normScope, normId);
		if (res.changes > 0) this.#revision += 1;
		return res.changes;
	}

	#searchWithPredicate(
		predicateSql: string,
		predicateParams: readonly unknown[],
		query: string,
		limit: number,
		now: number,
		includeInvalidated: boolean,
	): BotMemoryItem[] {
		const safeLimit = clampLimit(limit, 12, 1, 500);
		const validClause = includeInvalidated ? "1=1" : "m.invalidated_at IS NULL";
		const trimmed = query.trim();
		if (!trimmed) {
			const rows = this.#sql.all<MemoryRow>(
				`SELECT m.* FROM bot_memories m WHERE (${predicateSql}) AND ${validClause} ORDER BY m.pinned DESC, m.updated_at DESC LIMIT ?`,
				...predicateParams,
				safeLimit,
			);
			return rows.map(rowToItem);
		}

		const scored = new Map<string, { item: BotMemoryItem; score: number }>();

		if (this.#ftsAvailable) {
			const ftsExpr = buildFtsQuery(trimmed);
			if (ftsExpr) {
				try {
					const rows = this.#sql.all<MemoryRow>(
						`SELECT m.*, bm25(bot_memories_fts) AS rank
						FROM bot_memories_fts f
						JOIN bot_memories m ON m.rowid_id = f.rowid
						WHERE bot_memories_fts MATCH ? AND (${predicateSql}) AND ${validClause}
						ORDER BY rank ASC
						LIMIT ?`,
						ftsExpr,
						...predicateParams,
						safeLimit * 3,
					);
					for (const row of rows) {
						const item = rowToItem(row);
						scored.set(item.id, { item, score: scoreMemoryCandidate(item, row.rank, now) });
					}
				} catch {
					// Fall through to LIKE fallback on malformed FTS syntax.
				}
			}
		}

		// CJK substring fallback, punctuation-split keyword match, & low-recall supplement.
		if (scored.size < safeLimit || CJK_RE.test(trimmed)) {
			const likeTerms = extractLikeFallbackTerms(trimmed);
			const likeClause = likeTerms
				.map(() => "(m.content LIKE ? ESCAPE '\\' OR COALESCE(m.keywords_json, '') LIKE ? ESCAPE '\\')")
				.join(" OR ");
			const likeParams = likeTerms.flatMap(t => {
				const pattern = `%${escapeLikePattern(t)}%`;
				return [pattern, pattern];
			});
			const fallbackRows = this.#sql.all<MemoryRow>(
				`SELECT m.* FROM bot_memories m
				WHERE (${predicateSql}) AND ${validClause} AND (${likeClause})
				ORDER BY m.pinned DESC, m.updated_at DESC
				LIMIT ?`,
				...predicateParams,
				...likeParams,
				safeLimit * 2,
			);
			const lowerTerms = likeTerms.map(t => t.toLowerCase());
			for (const row of fallbackRows) {
				if (scored.has(row.id)) continue;
				const item = rowToItem(row);
				const haystack = `${row.content} ${row.keywords_json ?? ""}`.toLowerCase();
				let hits = 0;
				for (const term of lowerTerms) {
					if (haystack.includes(term)) hits += 1;
				}
				const ratio = hits / Math.max(1, lowerTerms.length);
				const fallbackRank = -(0.8 + 1.4 * ratio);
				scored.set(item.id, { item, score: scoreMemoryCandidate(item, fallbackRank, now) });
			}
		}

		return [...scored.values()]
			.sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
			.slice(0, safeLimit)
			.map(entry => entry.item);
	}

	list(filter?: BotMemoryFilter): BotMemoryItem[] {
		const limit = clampLimit(filter?.limit, 100, 1, 500);
		const query = filter?.query?.trim() ?? "";
		const includeInvalidated = filter?.includeInvalidated === true;
		const hasExplicitScopeId = typeof filter?.scopeId === "string" && filter.scopeId.trim().length > 0;
		const conditions: string[] = [];
		const params: unknown[] = [];

		if (filter?.scope) {
			const normScope = normalizeScope(filter.scope);
			conditions.push("m.scope = ?");
			params.push(normScope);
			const filterByScopeId = normScope === "user" || normScope === "team" || hasExplicitScopeId;
			if (filterByScopeId) {
				const normId = normalizeScopeId(normScope, filter.scopeId ?? "global");
				conditions.push("m.scope_id = ?");
				params.push(normId);
			}
		}

		if (filter?.kind && VALID_KINDS.has(filter.kind)) {
			conditions.push("m.kind = ?");
			params.push(filter.kind);
		}

		const predicateSql = conditions.length > 0 ? conditions.join(" AND ") : "1=1";
		if (query) {
			return this.#searchWithPredicate(predicateSql, params, query, limit, Date.now(), includeInvalidated);
		}
		const validClause = includeInvalidated ? "1=1" : "m.invalidated_at IS NULL";
		const rows = this.#sql.all<MemoryRow>(
			`SELECT m.* FROM bot_memories m WHERE (${predicateSql}) AND ${validClause} ORDER BY m.pinned DESC, m.updated_at DESC LIMIT ?`,
			...params,
			limit,
		);
		return rows.map(rowToItem);
	}

	search(
		scopes: readonly BotMemoryScopeRef[],
		query: string,
		limit = 12,
		now = Date.now(),
		options?: { includeInvalidated?: boolean },
	): BotMemoryItem[] {
		const cleanScopes = scopes.map(ref => ({
			scope: normalizeScope(ref.scope),
			scopeId: normalizeScopeId(normalizeScope(ref.scope), ref.scopeId),
		}));
		if (cleanScopes.length === 0) return [];
		const safeLimit = clampLimit(limit, 12, 1, 100);
		const whereClause = cleanScopes.map(() => "(m.scope = ? AND m.scope_id = ?)").join(" OR ");
		const scopeParams = cleanScopes.flatMap(ref => [ref.scope, ref.scopeId]);
		return this.#searchWithPredicate(
			whereClause,
			scopeParams,
			query,
			safeLimit,
			now,
			options?.includeInvalidated === true,
		);
	}

	/**
	 * Finds active memories in the same scope that strongly overlap with a new candidate
	 * memory (and optionally signal a polarity/supersession shift) so callers like
	 * `bot_remember` can surface `possibleConflicts` and prompt `supersedes_id` usage.
	 */
	findConflictCandidates(
		scope: BotMemoryScope,
		scopeId: string,
		content: string,
		options?: { keywords?: readonly string[]; excludeId?: string; limit?: number; now?: number },
	): BotMemoryConflictCandidate[] {
		const normScope = normalizeScope(scope);
		const normScopeId = normalizeScopeId(normScope, scopeId);
		const cleanContent = sanitizeMemoryContent(content);
		if (!cleanContent) return [];
		const cleanKeywords = sanitizeStringArray(options?.keywords, 24, 48);
		const incomingTerms = extractConflictTerms(cleanContent, cleanKeywords);
		if (incomingTerms.size === 0) return [];

		const safeLimit = clampLimit(options?.limit, 5, 1, 20);
		const now = options?.now ?? Date.now();
		const queryText = cleanKeywords.length > 0 ? `${cleanContent} ${cleanKeywords.join(" ")}` : cleanContent;
		const pool = this.search(
			[{ scope: normScope, scopeId: normScopeId }],
			queryText,
			Math.max(safeLimit * 3, 12),
			now,
			{
				includeInvalidated: false,
			},
		);

		const incomingDedup = normalizedDedupKey(cleanContent);
		const incomingHasNeg = NEGATION_OR_REPLACEMENT_RE.test(cleanContent);
		const candidates: BotMemoryConflictCandidate[] = [];

		for (const item of pool) {
			if (options?.excludeId && item.id === options.excludeId) continue;
			if (normalizedDedupKey(item.content) === incomingDedup) continue;

			const candidateTerms = extractConflictTerms(item.content, item.keywords);
			if (candidateTerms.size === 0) continue;

			const matchedTerms: string[] = [];
			for (const term of incomingTerms) {
				if (candidateTerms.has(term)) matchedTerms.push(term);
			}
			if (matchedTerms.length === 0) continue;

			const denom = Math.max(1, Math.min(incomingTerms.size, candidateTerms.size));
			const overlapScore = Math.round((matchedTerms.length / denom) * 1_000) / 1_000;
			const candidateHasNeg = NEGATION_OR_REPLACEMENT_RE.test(item.content);
			const hasPolarityShift = incomingHasNeg || incomingHasNeg !== candidateHasNeg;

			const qualifies =
				(matchedTerms.length >= 2 && overlapScore >= 0.25) ||
				(matchedTerms.length >= 1 && overlapScore >= 0.45 && hasPolarityShift);
			if (!qualifies) continue;

			candidates.push({
				item,
				overlapScore,
				matchedTerms: matchedTerms.slice(0, 12),
				hasPolarityShift,
			});
		}

		return candidates
			.sort(
				(a, b) =>
					Number(b.hasPolarityShift) - Number(a.hasPolarityShift) ||
					b.overlapScore - a.overlapScore ||
					b.matchedTerms.length - a.matchedTerms.length ||
					b.item.updatedAt - a.item.updatedAt,
			)
			.slice(0, safeLimit);
	}

	/**
	 * Performs BM25/CJK search and expands 1-hop A-MEM bidirectional neighbors
	 * within the caller's allowed scopes (excluding invalidated entries by default).
	 */
	searchWithLinks(
		query: string,
		scopes: readonly BotMemoryScopeRef[],
		limit = 12,
		now = Date.now(),
		options?: { includeInvalidated?: boolean; maxLinked?: number },
	): BotMemorySearchWithLinksResult {
		const direct = this.search(scopes, query, limit, now, options);
		if (direct.length === 0) {
			return { direct: [], linked: [], items: [] };
		}
		const cleanScopeKeys = new Set(
			scopes.map(ref => {
				const normScope = normalizeScope(ref.scope);
				return `${normScope}:${normalizeScopeId(normScope, ref.scopeId)}`;
			}),
		);
		const directIds = new Set(direct.map(item => item.id));
		const neighborIds: string[] = [];
		const seenNeighbors = new Set<string>();
		for (const item of direct) {
			for (const linkId of item.links ?? []) {
				if (directIds.has(linkId) || seenNeighbors.has(linkId)) continue;
				seenNeighbors.add(linkId);
				neighborIds.push(linkId);
			}
		}

		const maxLinked = clampLimit(options?.maxLinked, Math.max(6, limit), 1, 100);
		const includeInvalidated = options?.includeInvalidated === true;
		const linked: BotMemoryItem[] = [];
		if (neighborIds.length > 0) {
			const placeholders = neighborIds.map(() => "?").join(", ");
			const validClause = includeInvalidated ? "1=1" : "invalidated_at IS NULL";
			const rows = this.#sql.all<MemoryRow>(
				`SELECT * FROM bot_memories WHERE id IN (${placeholders}) AND ${validClause} ORDER BY pinned DESC, updated_at DESC`,
				...neighborIds,
			);
			for (const row of rows) {
				const item = rowToItem(row);
				if (!cleanScopeKeys.has(`${item.scope}:${item.scopeId}`)) continue;
				linked.push(item);
				if (linked.length >= maxLinked) break;
			}
		}

		return {
			direct,
			linked,
			items: [...direct, ...linked],
		};
	}

	pinnedSummary(scopes: readonly BotMemoryScopeRef[], maxChars = 3_000): string {
		const cleanScopes = scopes.map(ref => ({
			scope: normalizeScope(ref.scope),
			scopeId: normalizeScopeId(normalizeScope(ref.scope), ref.scopeId),
		}));
		if (cleanScopes.length === 0) return "";
		const whereClause = cleanScopes.map(() => "(scope = ? AND scope_id = ?)").join(" OR ");
		const scopeParams = cleanScopes.flatMap(ref => [ref.scope, ref.scopeId]);
		const pinnedRows = this.#sql.all<MemoryRow>(
			`SELECT * FROM bot_memories WHERE pinned = 1 AND invalidated_at IS NULL AND COALESCE(trust_level, 'trusted_user') != 'untrusted_external' AND (${whereClause}) ORDER BY scope ASC, created_at ASC, id ASC LIMIT 60`,
			...scopeParams,
		);
		const rows =
			pinnedRows.length > 0
				? pinnedRows
				: this.#sql.all<MemoryRow>(
						`SELECT * FROM bot_memories WHERE invalidated_at IS NULL AND COALESCE(trust_level, 'trusted_user') != 'untrusted_external' AND (${whereClause}) ORDER BY scope ASC, created_at ASC, id ASC LIMIT 12`,
						...scopeParams,
					);
		const lines: string[] = [];
		let totalChars = 0;
		for (const row of rows) {
			const line = `- [id:${row.id}] [${row.scope}/${row.kind}] ${row.content}`;
			if (totalChars + line.length + 1 > maxChars) break;
			lines.push(line);
			totalChars += line.length + 1;
		}
		return lines.join("\n");
	}

	updatedSince(scopes: readonly BotMemoryScopeRef[], sinceMs: number, limit = 15): BotMemoryItem[] {
		if (sinceMs <= 0) return [];
		const cleanScopes = scopes.map(ref => ({
			scope: normalizeScope(ref.scope),
			scopeId: normalizeScopeId(normalizeScope(ref.scope), ref.scopeId),
		}));
		if (cleanScopes.length === 0) return [];
		const whereClause = cleanScopes.map(() => "(scope = ? AND scope_id = ?)").join(" OR ");
		const scopeParams = cleanScopes.flatMap(ref => [ref.scope, ref.scopeId]);
		const rows = this.#sql.all<MemoryRow>(
			`SELECT * FROM bot_memories WHERE updated_at > ? AND invalidated_at IS NULL AND (${whereClause}) ORDER BY updated_at DESC LIMIT ?`,
			sinceMs,
			...scopeParams,
			Math.max(1, Math.min(50, Number.isFinite(limit) ? Math.floor(limit) : 15)),
		);
		return rows.map(rowToItem);
	}

	migrateLegacyRows(
		rows: ReadonlyArray<{
			scope: BotMemoryScope;
			scopeId: string;
			content: string;
			author: string;
			createdAt?: number;
		}>,
	): number {
		let imported = 0;
		for (const row of rows) {
			const cleaned = row.content
				.replace(/^\s*-\s*/, "")
				.replace(/\s*\[by:[^\]]*\]\s*$/i, "")
				.trim();
			if (!cleaned) continue;
			try {
				const res = this.add(
					{
						scope: row.scope,
						scopeId: row.scopeId,
						content: cleaned,
						kind: "fact",
						pinned: false,
						author: row.author || "legacy",
					},
					row.createdAt ?? Date.now(),
				);
				if (!res.deduplicated) imported += 1;
			} catch {
				// ignore empty/invalid legacy line
			}
		}
		return imported;
	}

	// ---- Bidirectional Local <-> Remote Sync Delta ----

	exportSyncDelta(
		sinceIso?: string | number | null,
		nowOrOptions?: number | SyncDeltaOptions,
		extraOptions?: SyncDeltaOptions,
	): BotMemorySyncDelta {
		const opts: SyncDeltaOptions | undefined =
			typeof nowOrOptions === "object" && nowOrOptions !== null ? nowOrOptions : extraOptions;
		const now =
			typeof nowOrOptions === "number" && Number.isFinite(nowOrOptions)
				? nowOrOptions
				: typeof opts?.now === "number" && Number.isFinite(opts.now)
					? opts.now
					: Date.now();
		const chiefId = opts?.chiefBotId?.trim() || null;

		const { sinceMs, normalizedIso } = parseSinceTimestamp(sinceIso);
		const memRows = this.#sql.all<MemoryRow>(
			"SELECT * FROM bot_memories WHERE updated_at > ? ORDER BY updated_at ASC LIMIT 2000",
			sinceMs,
		);
		const loopRows = this.#sql.all<OpenLoopRow>(
			"SELECT * FROM bot_open_loops WHERE updated_at > ? ORDER BY updated_at ASC LIMIT 2000",
			sinceMs,
		);
		const memories = memRows.map(row => {
			const item = rowToItem(row);
			if (chiefId && item.scope === "bot" && item.scopeId === chiefId) {
				return { ...item, scopeId: CHIEF_SYNC_CANONICAL_ID };
			}
			return item;
		});
		const openLoops = loopRows.map(row => {
			const loop = rowToOpenLoop(row);
			if (!chiefId) return loop;
			const remappedBotId = loop.botId === chiefId ? CHIEF_SYNC_CANONICAL_ID : loop.botId;
			const remappedOwner = loop.ownerBotId === chiefId ? CHIEF_SYNC_CANONICAL_ID : loop.ownerBotId;
			if (remappedBotId !== loop.botId || remappedOwner !== loop.ownerBotId) {
				return { ...loop, botId: remappedBotId, ownerBotId: remappedOwner };
			}
			return loop;
		});
		return {
			exportedAt: new Date(now).toISOString(),
			sinceIso: normalizedIso,
			memories,
			openLoops,
		};
	}

	applySyncDelta(delta: BotMemorySyncDelta, options?: { chiefBotId?: string | null }): ApplySyncDeltaResult {
		const chiefId = options?.chiefBotId?.trim() || null;
		const result: ApplySyncDeltaResult = {
			memoriesInserted: 0,
			memoriesUpdated: 0,
			memoriesSkipped: 0,
			openLoopsInserted: 0,
			openLoopsUpdated: 0,
			openLoopsSkipped: 0,
		};

		this.#sql.exec("BEGIN IMMEDIATE");
		try {
			for (const incoming of delta.memories) {
				const scope = normalizeScope(incoming.scope);
				const rawScopeId =
					chiefId && scope === "bot" && incoming.scopeId === CHIEF_SYNC_CANONICAL_ID ? chiefId : incoming.scopeId;
				const scopeId = normalizeScopeId(scope, rawScopeId);
				const content = sanitizeMemoryContent(incoming.content);
				if (!incoming.id || !content) {
					result.memoriesSkipped += 1;
					continue;
				}
				const existing = this.#sql.get<MemoryRow>("SELECT * FROM bot_memories WHERE id = ?", incoming.id);
				const incomingKeywords = sanitizeStringArray(incoming.keywords, 24, 48);
				const incomingLinks = sanitizeIdArray(incoming.links, 64);

				if (!existing) {
					const syncSearchText = buildMemorySearchText(content, incomingKeywords);
					this.#sql.run(
						`INSERT INTO bot_memories(
							id, scope, scope_id, content, kind, pinned, author, source_run_id,
							valid_from, invalidated_at, supersedes_id, source_kind, source_ref,
							trust_level, confidence, keywords_json, links_json, search_text, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						incoming.id,
						scope,
						scopeId,
						content,
						normalizeKind(incoming.kind),
						incoming.pinned ? 1 : 0,
						(incoming.author || "sync").slice(0, 80),
						incoming.sourceRunId ?? null,
						incoming.validFrom ?? new Date(incoming.createdAt).toISOString(),
						incoming.invalidatedAt ?? null,
						incoming.supersedesId ?? null,
						normalizeSourceKind(incoming.sourceKind) ?? null,
						incoming.sourceRef != null ? safeSlice(redactBotSecrets(incoming.sourceRef), 500) : null,
						normalizeTrustLevel(incoming.trustLevel) ?? null,
						incoming.confidence !== undefined ? clampUnit(incoming.confidence, 1) : null,
						incomingKeywords.length > 0 ? JSON.stringify(incomingKeywords) : null,
						incomingLinks.length > 0 ? JSON.stringify(incomingLinks) : null,
						syncSearchText,
						incoming.createdAt,
						incoming.updatedAt,
					);
					result.memoriesInserted += 1;
					continue;
				}

				const incomingNewer = incoming.updatedAt > existing.updated_at;
				const tombstoneWinsTie =
					incoming.updatedAt === existing.updated_at &&
					incoming.invalidatedAt != null &&
					existing.invalidated_at == null;
				if (!incomingNewer && !tombstoneWinsTie) {
					result.memoriesSkipped += 1;
					continue;
				}

				const mergedKeywords = sanitizeStringArray(
					[...parseJsonStringArray(existing.keywords_json), ...incomingKeywords],
					24,
					48,
				);
				const mergedLinks = sanitizeIdArray([...parseJsonStringArray(existing.links_json), ...incomingLinks], 64);
				const mergedSearchText = buildMemorySearchText(content, mergedKeywords);
				this.#sql.run(
					`UPDATE bot_memories SET
						scope = ?, scope_id = ?, content = ?, kind = ?, pinned = ?, author = ?, source_run_id = ?,
						valid_from = ?, invalidated_at = ?, supersedes_id = ?, source_kind = ?, source_ref = ?,
						trust_level = ?, confidence = ?, keywords_json = ?, links_json = ?, search_text = ?, updated_at = ?
					WHERE id = ?`,
					scope,
					scopeId,
					content,
					normalizeKind(incoming.kind),
					incoming.pinned ? 1 : 0,
					(incoming.author || existing.author).slice(0, 80),
					incoming.sourceRunId ?? existing.source_run_id,
					incoming.validFrom ?? existing.valid_from ?? null,
					incoming.invalidatedAt !== undefined ? incoming.invalidatedAt : (existing.invalidated_at ?? null),
					incoming.supersedesId !== undefined ? incoming.supersedesId : (existing.supersedes_id ?? null),
					normalizeSourceKind(incoming.sourceKind) ?? existing.source_kind ?? null,
					incoming.sourceRef !== undefined
						? incoming.sourceRef === null
							? null
							: safeSlice(redactBotSecrets(incoming.sourceRef), 500)
						: (existing.source_ref ?? null),
					normalizeTrustLevel(incoming.trustLevel) ?? existing.trust_level ?? null,
					incoming.confidence !== undefined ? clampUnit(incoming.confidence, 1) : (existing.confidence ?? null),
					mergedKeywords.length > 0 ? JSON.stringify(mergedKeywords) : null,
					mergedLinks.length > 0 ? JSON.stringify(mergedLinks) : null,
					mergedSearchText,
					incoming.updatedAt,
					incoming.id,
				);
				result.memoriesUpdated += 1;
			}

			for (const incoming of delta.openLoops) {
				if (!incoming.id || !incoming.botId || !incoming.topic) {
					result.openLoopsSkipped += 1;
					continue;
				}
				const mappedBotId = chiefId && incoming.botId === CHIEF_SYNC_CANONICAL_ID ? chiefId : incoming.botId;
				const mappedOwnerBotId =
					chiefId && incoming.ownerBotId === CHIEF_SYNC_CANONICAL_ID ? chiefId : (incoming.ownerBotId ?? null);
				const existing = this.#sql.get<OpenLoopRow>("SELECT * FROM bot_open_loops WHERE id = ?", incoming.id);
				const kind: BotOpenLoopKind = VALID_LOOP_KINDS.has(incoming.kind) ? incoming.kind : "interest_watch";
				const status: BotOpenLoopStatus = VALID_LOOP_STATUSES.has(incoming.status) ? incoming.status : "active";
				const topic = safeSlice(redactBotSecrets(incoming.topic.trim()), 240);
				const summary = safeSlice(redactBotSecrets(incoming.summary ?? ""), 2_000);
				const whyItMatters = safeSlice(redactBotSecrets(incoming.whyItMatters ?? ""), 1_000);
				const lastSnapshot =
					incoming.lastSnapshot != null ? safeSlice(redactBotSecrets(incoming.lastSnapshot), 4_000) : null;
				const sourceRef = incoming.sourceRef != null ? safeSlice(redactBotSecrets(incoming.sourceRef), 500) : null;

				if (!existing) {
					this.#sql.run(
						`INSERT INTO bot_open_loops(
							id, bot_id, topic, kind, summary, why_it_matters, status, check_interval_min,
							next_check_at, last_checked_at, last_notified_at, last_snapshot, owner_bot_id,
							source_ref, salience, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						incoming.id,
						mappedBotId,
						topic,
						kind,
						summary,
						whyItMatters,
						status,
						Math.max(5, Math.min(43_200, Math.floor(incoming.checkIntervalMin || 1440))),
						incoming.nextCheckAt ?? null,
						incoming.lastCheckedAt ?? null,
						incoming.lastNotifiedAt ?? null,
						lastSnapshot,
						mappedOwnerBotId,
						sourceRef,
						clampUnit(incoming.salience, 0.5),
						incoming.createdAt,
						incoming.updatedAt,
					);
					result.openLoopsInserted += 1;
					continue;
				}

				if (incoming.updatedAt <= existing.updated_at) {
					result.openLoopsSkipped += 1;
					continue;
				}

				this.#sql.run(
					`UPDATE bot_open_loops SET
						bot_id = ?, topic = ?, kind = ?, summary = ?, why_it_matters = ?, status = ?,
						check_interval_min = ?, next_check_at = ?, last_checked_at = ?, last_notified_at = ?,
						last_snapshot = ?, owner_bot_id = ?, source_ref = ?, salience = ?, updated_at = ?
					WHERE id = ?`,
					mappedBotId,
					topic,
					kind,
					summary,
					whyItMatters,
					status,
					Math.max(5, Math.min(43_200, Math.floor(incoming.checkIntervalMin || 1440))),
					incoming.nextCheckAt ?? null,
					incoming.lastCheckedAt ?? null,
					incoming.lastNotifiedAt ?? null,
					lastSnapshot,
					mappedOwnerBotId,
					sourceRef,
					clampUnit(incoming.salience, 0.5),
					incoming.updatedAt,
					incoming.id,
				);
				result.openLoopsUpdated += 1;
			}

			this.#sql.exec("COMMIT");
			if (
				result.memoriesInserted > 0 ||
				result.memoriesUpdated > 0 ||
				result.openLoopsInserted > 0 ||
				result.openLoopsUpdated > 0
			) {
				this.#revision += 1;
			}
			return result;
		} catch (err) {
			try {
				this.#sql.exec("ROLLBACK");
			} catch {
				// already rolled back
			}
			throw err;
		}
	}

	// ---- Executive State Delegation Methods (Open Loops, Thoughts, Briefings, Feedback, Approvals, Skills, Watermarks) ----

	addOpenLoop(input: CreateBotOpenLoopInput, now?: number): BotOpenLoop {
		return this.#executive.addOpenLoop(input, now);
	}

	getOpenLoop(id: string): BotOpenLoop | null {
		return this.#executive.getOpenLoop(id);
	}

	updateOpenLoop(id: string, patch: UpdateBotOpenLoopInput, now?: number): BotOpenLoop | null {
		return this.#executive.updateOpenLoop(id, patch, now);
	}

	listOpenLoops(filter?: ListBotOpenLoopsFilter): BotOpenLoop[] {
		return this.#executive.listOpenLoops(filter);
	}

	dueOpenLoops(now?: number, botId?: string, limit?: number): BotOpenLoop[] {
		return this.#executive.dueOpenLoops(now, botId, limit);
	}

	resolveOpenLoop(id: string, lastSnapshot?: string | null, now?: number): BotOpenLoop | null {
		return this.#executive.resolveOpenLoop(id, lastSnapshot, now);
	}

	snoozeOpenLoop(
		id: string,
		untilMsOrMinutes: number | { untilMs?: number; minutes?: number },
		now?: number,
	): BotOpenLoop | null {
		return this.#executive.snoozeOpenLoop(id, untilMsOrMinutes, now);
	}

	recordThought(input: RecordBotInnerThoughtInput, now?: number): BotInnerThought {
		return this.#executive.recordThought(input, now);
	}

	getThought(id: string): BotInnerThought | null {
		return this.#executive.getThought(id);
	}

	listThoughts(filter?: ListBotInnerThoughtsFilter): BotInnerThought[] {
		return this.#executive.listThoughts(filter);
	}

	updateThoughtStatus(id: string, status: BotInnerThoughtStatus): BotInnerThought | null {
		return this.#executive.updateThoughtStatus(id, status);
	}

	decayExpiredThoughts(now?: number): number {
		return this.#executive.decayExpiredThoughts(now);
	}

	createBriefing(input: CreateBotBriefingInput, now?: number): BotBriefing {
		return this.#executive.createBriefing(input, now);
	}

	getBriefing(id: string): BotBriefing | null {
		return this.#executive.getBriefing(id);
	}

	listBriefings(filter?: ListBotBriefingsFilter): BotBriefing[] {
		return this.#executive.listBriefings(filter);
	}

	markBriefingRead(id: string, now?: number): BotBriefing | null {
		return this.#executive.markBriefingRead(id, now);
	}

	rateBriefing(
		id: string,
		rating: BotBriefingRating,
		now?: number,
		options?: { recordFeedback?: boolean },
	): BotBriefing | null {
		return this.#executive.rateBriefing(id, rating, now, options);
	}

	setBriefingAudio(id: string, audioBase64: string, audioMimeType: string): BotBriefing | null {
		return this.#executive.setBriefingAudio(id, audioBase64, audioMimeType);
	}

	setBriefingCuratedFollowup(id: string, followup: string | null): BotBriefing | null {
		return this.#executive.setBriefingCuratedFollowup(id, followup);
	}

	clearBriefingSpeculativeBranch(id: string, resolution: "merged" | "discarded"): BotBriefing | null {
		return this.#executive.clearBriefingSpeculativeBranch(id, resolution);
	}

	recordIgnoredBriefingsOlderThan(cutoffMs: number, now?: number): number {
		return this.#executive.recordIgnoredBriefingsOlderThan(cutoffMs, now);
	}

	recordFeedback(input: RecordBotFeedbackInput, now?: number): BotFeedbackEvent {
		return this.#executive.recordFeedback(input, now);
	}

	listFeedback(filter?: ListBotFeedbackFilter): BotFeedbackEvent[] {
		return this.#executive.listFeedback(filter);
	}

	computeTopicWeights(options?: {
		sinceMs?: number;
		halfLifeDays?: number;
		now?: number;
		baseline?: number;
	}): BotTopicWeightsResult {
		return this.#executive.computeTopicWeights(options);
	}

	enqueueDeferredApproval(input: EnqueueBotDeferredApprovalInput, now?: number): BotDeferredApproval {
		return this.#executive.enqueueDeferredApproval(input, now);
	}

	getDeferredApproval(id: string): BotDeferredApproval | null {
		return this.#executive.getDeferredApproval(id);
	}

	listDeferredApprovals(filter?: ListBotDeferredApprovalsFilter): BotDeferredApproval[] {
		return this.#executive.listDeferredApprovals(filter);
	}

	resolveDeferredApprovalIfPending(
		id: string,
		status: Exclude<BotDeferredApprovalStatus, "pending">,
		resolutionNote?: string | null,
		now?: number,
	): ResolveDeferredApprovalOutcome {
		return this.#executive.resolveDeferredApprovalIfPending(id, status, resolutionNote, now);
	}

	resolveDeferredApproval(
		id: string,
		status: Exclude<BotDeferredApprovalStatus, "pending">,
		resolutionNote?: string | null,
		now?: number,
	): BotDeferredApproval | null {
		return this.#executive.resolveDeferredApproval(id, status, resolutionNote, now);
	}

	expireStaleDeferredApprovals(maxAgeMs: number, now?: number): number {
		return this.#executive.expireStaleDeferredApprovals(maxAgeMs, now);
	}

	recordSkillUsage(skillName: string, outcome: "success" | "failure", now?: number): BotSkillStat {
		return this.#executive.recordSkillUsage(skillName, outcome, now);
	}

	setSkillDeprecated(skillName: string, deprecated: boolean, now?: number): BotSkillStat | null {
		return this.#executive.setSkillDeprecated(skillName, deprecated, now);
	}

	listSkillStats(filter?: { includeDeprecated?: boolean }): BotSkillStat[] {
		return this.#executive.listSkillStats(filter);
	}

	getWatermark(source: string): BotActivityWatermark | null {
		return this.#executive.getWatermark(source);
	}

	setWatermark(source: string, cursor: string, now?: number): BotActivityWatermark {
		return this.#executive.setWatermark(source, cursor, now);
	}

	createHumanRequest(input: CreateBotHumanRequestInput, now?: number): BotHumanRequest {
		return this.#executive.createHumanRequest(input, now);
	}

	getHumanRequest(id: string): BotHumanRequest | null {
		return this.#executive.getHumanRequest(id);
	}

	listHumanRequests(filter?: ListBotHumanRequestsFilter): BotHumanRequest[] {
		return this.#executive.listHumanRequests(filter);
	}

	resolveHumanRequestIfPending(
		id: string,
		status: Exclude<BotHumanRequestStatus, "pending">,
		responseNote?: string | null,
		now?: number,
	): ResolveHumanRequestOutcome {
		return this.#executive.resolveHumanRequestIfPending(id, status, responseNote, now);
	}

	expireStaleHumanRequests(maxAgeMs: number, now?: number): number {
		return this.#executive.expireStaleHumanRequests(maxAgeMs, now);
	}

	recordEvolutionEntry(input: RecordBotEvolutionInput, now?: number): BotEvolutionEntry {
		return this.#executive.recordEvolutionEntry(input, now);
	}

	getEvolutionEntry(id: string): BotEvolutionEntry | null {
		return this.#executive.getEvolutionEntry(id);
	}

	listEvolutionEntries(filter?: ListBotEvolutionFilter): BotEvolutionEntry[] {
		return this.#executive.listEvolutionEntries(filter);
	}

	updateEvolutionStatus(
		id: string,
		status: BotEvolutionStatus,
		outcomeNote?: string | null,
		now?: number,
	): BotEvolutionEntry | null {
		return this.#executive.updateEvolutionStatus(id, status, outcomeNote, now);
	}
}

/**
 * Format per-turn retrieved & freshly updated memories into a prompt-cache-neutral
 * `<memory-context>` block prepended to the user prompt (leaving system prompt prefix intact).
 */
export function formatLiveMemoryContext(
	recalled: readonly BotMemoryItem[],
	recentUpdates: readonly BotMemoryItem[],
	maxChars = 3_000,
): string {
	const seen = new Set<string>();
	const ordered: BotMemoryItem[] = [];
	for (const item of recentUpdates) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		ordered.push(item);
	}
	for (const item of recalled) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		ordered.push(item);
	}
	if (ordered.length === 0) return "";
	const lines: string[] = [];
	let total = 0;
	for (const item of ordered) {
		const tag = item.pinned ? `${item.scope}/${item.kind}/pinned` : `${item.scope}/${item.kind}`;
		const line = `- [id:${item.id}] [${tag}] ${item.content}`;
		if (total + line.length + 1 > maxChars) break;
		lines.push(line);
		total += line.length + 1;
	}
	if (lines.length === 0) return "";
	return `<memory-context>\n${lines.join("\n")}\n</memory-context>\n\n`;
}

/**
 * Extract a concise operational takeaway from complex multi-step runs (>=3 tool calls)
 * without incurring an extra LLM call. Returns null for trivial/empty replies.
 */
export function extractComplexRunTakeaway(prompt: string, reply: string, toolNames: readonly string[]): string | null {
	if (toolNames.length < 3) return null;
	const cleanReply = reply.replace(/\s+/g, " ").trim();
	if (cleanReply.length < 24 || /^\[(?:pass|heartbeat_ok)\]$/i.test(cleanReply)) return null;
	const uniqueTools = [...new Set(toolNames)].slice(0, 4).join(", ");
	const cleanedPrompt = redactBotSecrets(
		safeSlice(
			prompt
				.replace(/<memory-context>[\s\S]*?<\/memory-context>/g, "")
				.replace(/<situational-brief>[\s\S]*?<\/situational-brief>/g, "")
				.replace(/\s+/g, " ")
				.trim(),
			4_096,
		),
	);
	const cleanedOutcome = redactBotSecrets(safeSlice(cleanReply, 4_096));
	const taskHint = safeSlice(cleanedPrompt, 90);
	const outcome = safeSlice(cleanedOutcome, 220);
	return safeSlice(redactBotSecrets(`Task "${taskHint}" (${uniqueTools}): ${outcome}`), 360);
}
