export interface MentionableMember {
	id: string;
	name: string;
}

const EMAIL_LOCAL_BEFORE_AT_RE = /[a-zA-Z0-9._+-]/;
const ASCII_WORD_RE = /[a-zA-Z0-9_]/;
const BOUNDARY_AFTER_RE = /[\s,.!?:;)\]}'"/\\，。、：；！？）】」』—…·~]/;

function isValidBeforeAt(char: string): boolean {
	if (!char) return true;
	return !EMAIL_LOCAL_BEFORE_AT_RE.test(char);
}

function isValidAfterMention(nextChar: string, endsWithAsciiWord: boolean): boolean {
	if (!nextChar) return true;
	if (BOUNDARY_AFTER_RE.test(nextChar)) return true;
	if (endsWithAsciiWord) {
		// Allow ASCII bot names immediately followed by CJK/non-ASCII text (e.g. "@Chief帮我看看"),
		// while rejecting prefix collisions like "@Dev" inside "@DevOps".
		return !ASCII_WORD_RE.test(nextChar) && nextChar !== "@" && nextChar !== "." && nextChar !== "-";
	}
	// Non-ASCII names (e.g. "@小助手帮我看看"): any non-@ trailing char is fine once longest-match claimed spans.
	return nextChar !== "@";
}

function hasStandaloneToken(lower: string, token: string): boolean {
	const endsWithAsciiWord = ASCII_WORD_RE.test(token.slice(-1));
	let fromIndex = 0;
	while (fromIndex < lower.length) {
		const idx = lower.indexOf(token, fromIndex);
		if (idx === -1) return false;
		const before = idx === 0 ? "" : (lower[idx - 1] ?? "");
		const after = lower[idx + token.length] ?? "";
		if (isValidBeforeAt(before) && isValidAfterMention(after, endsWithAsciiWord)) {
			return true;
		}
		fromIndex = idx + 1;
	}
	return false;
}

/**
 * Parse `@everyone`/`@all` and `@BotName` mentions for group chat dispatch.
 * - Scans every occurrence (so emails or longer prefix names earlier in the message never mask real mentions).
 * - Matches longest member names first with span deduplication (so `@DevOps` never falsely matches `@Dev`).
 * - Handles both ASCII and CJK punctuation / unspaced CJK chat text cleanly.
 */
export function parseGroupMentions(
	content: string,
	members: readonly MentionableMember[],
): { everyone: boolean; memberIds: string[] } {
	const lower = content.toLowerCase();
	if (
		hasStandaloneToken(lower, "@everyone") ||
		hasStandaloneToken(lower, "@all") ||
		hasStandaloneToken(lower, "@所有人")
	) {
		return { everyone: true, memberIds: members.map(m => m.id) };
	}

	const tokenGroups = new Map<string, string[]>();
	for (const member of members) {
		const token = `@${member.name.trim().toLowerCase()}`;
		if (token.length <= 1) continue;
		const ids = tokenGroups.get(token);
		if (ids) ids.push(member.id);
		else tokenGroups.set(token, [member.id]);
	}

	const sorted = [...tokenGroups.entries()]
		.map(([token, ids]) => ({ token, ids }))
		.sort((a, b) => b.token.length - a.token.length);

	const claimedSpans: Array<[number, number]> = [];
	const matchedIds = new Set<string>();

	const overlapsClaimed = (start: number, end: number) => claimedSpans.some(([s, e]) => start < e && end > s);

	for (const item of sorted) {
		const endsWithAsciiWord = ASCII_WORD_RE.test(item.token.slice(-1));
		let fromIndex = 0;
		while (fromIndex < lower.length) {
			const idx = lower.indexOf(item.token, fromIndex);
			if (idx === -1) break;
			const end = idx + item.token.length;
			const before = idx === 0 ? "" : (lower[idx - 1] ?? "");
			const after = lower[end] ?? "";
			if (!overlapsClaimed(idx, end) && isValidBeforeAt(before) && isValidAfterMention(after, endsWithAsciiWord)) {
				claimedSpans.push([idx, end]);
				for (const id of item.ids) matchedIds.add(id);
				fromIndex = end;
				continue;
			}
			fromIndex = idx + 1;
		}
	}

	// Preserve group member order in returned memberIds.
	return {
		everyone: false,
		memberIds: members.filter(m => matchedIds.has(m.id)).map(m => m.id),
	};
}
