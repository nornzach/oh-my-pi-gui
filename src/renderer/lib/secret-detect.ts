/**
 * Fast, zero-latency client-side detection of likely credentials pasted into
 * the composer. Mirrors Core's high-confidence patterns so we can offer a
 * 1-click "Hide as secret" banner before the raw secret is ever sent.
 */

export interface PastedSecretCandidate {
	readonly start: number;
	readonly end: number;
	readonly value: string;
	readonly kind: "pattern" | "url-password" | "env-assignment";
	readonly label: string;
	/** Optional i18n key for localized banner labels (falls back to `label` for env var names). */
	readonly labelKey?: string;
	readonly suggestedName: string;
}

const SECRET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function normalizeSecretName(raw: string): string {
	const normalized = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-._]+|[-._]+$/g, "")
		.slice(0, 64)
		.replace(/[-._]+$/, "");
	return SECRET_ID_RE.test(normalized) ? normalized : "pasted-secret";
}

interface PatternSpec {
	readonly label: string;
	readonly labelKey: string;
	readonly suggestedName: string;
	readonly regex: RegExp;
}

const TOKEN_PATTERNS: readonly PatternSpec[] = [
	{
		label: "Anthropic API key",
		labelKey: "secrets.kind.anthropic",
		suggestedName: "anthropic-api-key",
		regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
	},
	{
		label: "OpenAI API key",
		labelKey: "secrets.kind.openai",
		suggestedName: "openai-api-key",
		regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/g,
	},
	{
		label: "GitHub token",
		labelKey: "secrets.kind.github",
		suggestedName: "github-token",
		regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{24,}\b/g,
	},
	{
		label: "GitLab token",
		labelKey: "secrets.kind.gitlab",
		suggestedName: "gitlab-token",
		regex: /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
	},
	{
		label: "Stripe key",
		labelKey: "secrets.kind.stripe",
		suggestedName: "stripe-key",
		regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
	},
	{
		label: "AWS access key",
		labelKey: "secrets.kind.aws",
		suggestedName: "aws-access-key",
		regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
	},
	{
		label: "Slack token",
		labelKey: "secrets.kind.slack",
		suggestedName: "slack-token",
		regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
	},
	{
		label: "Google API key",
		labelKey: "secrets.kind.google",
		suggestedName: "google-api-key",
		regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
	},
	{
		label: "Hugging Face token",
		labelKey: "secrets.kind.huggingface",
		suggestedName: "hf-token",
		regex: /\bhf_[A-Za-z0-9]{20,}\b/g,
	},
	{
		label: "npm token",
		labelKey: "secrets.kind.npm",
		suggestedName: "npm-token",
		regex: /\bnpm_[A-Za-z0-9]{20,}\b/g,
	},
	{
		label: "Private key",
		labelKey: "secrets.kind.privateKey",
		suggestedName: "private-key",
		regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]+?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
	},
];

const URL_PASSWORD_RE = /\b([a-z][a-z0-9+.-]{1,15}):\/\/[^/\s:@]+:([^/\s@]{8,})@[^\s/]+/gi;
const ENV_ASSIGNMENT_RE =
	/(?:^|[\s;,])(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(?:"([^"\n]{8,})"|'([^'\n]{8,})'|([^\s"'`;#]{8,}))/g;
const SECRET_ENV_NAME_RE =
	/(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_?KEY|AUTH|CREDENTIAL|ACCESS_?KEY|BEARER|COOKIE|JWT)(?:$|_)/i;
const PLACEHOLDER_RE = /^\$\$[\s\S]*\$\$$/;
const SECRET_REF_RE = /^@s:[a-z0-9._-]+$/i;
const ENV_REFERENCE_RE = /^\$(?:[a-z_]\w*|\{[a-z_]\w*\})$/i;
const DUMMY_VALUE_RE = /^(?:change[-_ ]?me|your[-_ ](?:api[-_ ]?key|token|password)|replace[-_ ]?me|<[^>]*>|(.)\1*)$/i;

function isPlaceholderOrDummy(value: string): boolean {
	return (
		PLACEHOLDER_RE.test(value) ||
		SECRET_REF_RE.test(value) ||
		ENV_REFERENCE_RE.test(value) ||
		DUMMY_VALUE_RE.test(value)
	);
}

/** Return non-overlapping likely secret spans found in pasted text. */
export function detectPastedSecretCandidates(text: string): PastedSecretCandidate[] {
	if (!text || text.length < 12) return [];
	const found: PastedSecretCandidate[] = [];

	for (const spec of TOKEN_PATTERNS) {
		spec.regex.lastIndex = 0;
		for (const match of text.matchAll(spec.regex)) {
			const value = match[0];
			const start = match.index;
			if (start === undefined) continue;
			found.push({
				start,
				end: start + value.length,
				value,
				kind: "pattern",
				label: spec.label,
				labelKey: spec.labelKey,
				suggestedName: spec.suggestedName,
			});
		}
	}

	URL_PASSWORD_RE.lastIndex = 0;
	for (const match of text.matchAll(URL_PASSWORD_RE)) {
		const scheme = match[1];
		const password = match[2];
		const fullStart = match.index;
		if (!scheme || !password || fullStart === undefined) continue;
		if (isPlaceholderOrDummy(password)) continue;
		const passwordOffset = match[0].indexOf(`:${password}@`);
		if (passwordOffset < 0) continue;
		const start = fullStart + passwordOffset + 1;
		found.push({
			start,
			end: start + password.length,
			value: password,
			kind: "url-password",
			label: "URL password",
			labelKey: "secrets.kind.urlPassword",
			suggestedName: normalizeSecretName(`${scheme}-password`),
		});
	}

	ENV_ASSIGNMENT_RE.lastIndex = 0;
	for (const match of text.matchAll(ENV_ASSIGNMENT_RE)) {
		const key = match[1];
		const value = match[2] ?? match[3] ?? match[4];
		const fullStart = match.index;
		if (!key || !value || fullStart === undefined) continue;
		if (!SECRET_ENV_NAME_RE.test(key)) continue;
		if (isPlaceholderOrDummy(value)) continue;
		const valueOffset = match[0].lastIndexOf(value);
		if (valueOffset < 0) continue;
		const start = fullStart + valueOffset;
		found.push({
			start,
			end: start + value.length,
			value,
			kind: "env-assignment",
			label: key,
			suggestedName: normalizeSecretName(key),
		});
	}

	if (found.length <= 1) return found;
	const priority: Record<PastedSecretCandidate["kind"], number> = {
		pattern: 0,
		"url-password": 1,
		"env-assignment": 2,
	};
	found.sort((a, b) => a.start - b.start || priority[a.kind] - priority[b.kind] || b.end - a.end);
	const deduped: PastedSecretCandidate[] = [];
	for (const item of found) {
		const prev = deduped.at(-1);
		if (prev && item.start < prev.end) continue;
		deduped.push(item);
	}
	return deduped;
}

/** Mask a secret value safely for preview UI without exposing more than minimal edge characters. */
export function maskSecretPreview(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length < 10) return "••••••••";
	if (trimmed.length < 16) return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
	return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}
