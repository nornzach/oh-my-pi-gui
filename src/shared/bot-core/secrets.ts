/**
 * Unified linear-time credential & secret redaction for all Bot subsystems
 * (local-bot, bot-host, shared tool args, memory, audit logs, and runtime logs).
 *
 * Mirrors Core's `memory-backend/redact.ts` linear-time strategy (no catastrophic
 * backtracking) and extends coverage to PEM blocks, HTTP Basic/Bearer headers,
 * Anthropic/OpenAI/GitLab prefixes, and URL userinfo passwords.
 */

const FIXED_PREFIX_PATTERNS: readonly RegExp[] = [
	/(?:AKIA|ASIA)[A-Z0-9]{16}/g,
	/(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
	/github_pat_[A-Za-z0-9_]{20,}/g,
	/glpat-[A-Za-z0-9_-]{16,}/g,
	/npm_[A-Za-z0-9]{30,}/g,
	/xox[baprs]-[A-Za-z0-9-]{10,}/g,
	/AIza[A-Za-z0-9_-]{30,}/g,
	/sk-ant-[A-Za-z0-9_-]{16,}/g,
	/sk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
];

interface DynamicSecretEntry {
	id: number;
	needle: string;
	encodedNeedle: string | null;
	formEncodedNeedle: string | null;
	label: string;
}

let dynamicSecretSeq = 0;
const dynamicSecrets = new Map<number, DynamicSecretEntry>();

/**
 * Registers an ephemeral plaintext secret (e.g. from zero-plaintext browser vault injection)
 * into synchronous `redactBotSecrets()` scrubbing until the returned unregister handle is called.
 */
export function registerDynamicSecret(value: string, label = "SECRET"): () => void {
	const trimmed = typeof value === "string" ? value : "";
	if (trimmed.length < 4) return () => {};
	const id = ++dynamicSecretSeq;
	const encoded = encodeURIComponent(trimmed);
	const formEncoded = trimmed.includes(" ") ? encoded.replaceAll("%20", "+") : null;
	dynamicSecrets.set(id, {
		id,
		needle: trimmed,
		encodedNeedle: encoded !== trimmed && encoded.length >= 4 ? encoded : null,
		formEncodedNeedle:
			formEncoded && formEncoded !== trimmed && formEncoded !== encoded && formEncoded.length >= 4
				? formEncoded
				: null,
		label: label.replace(/[^A-Z0-9_]/gi, "_").toUpperCase() || "SECRET",
	});
	return () => {
		dynamicSecrets.delete(id);
	};
}

function redactDynamicSecrets(input: string): string {
	if (!input || dynamicSecrets.size === 0) return input;
	const ordered = [...dynamicSecrets.values()].sort((a, b) => b.needle.length - a.needle.length);
	let out = input;
	for (const entry of ordered) {
		const token = `[VAULT:${entry.label}]`;
		if (out.includes(entry.needle)) {
			out = out.replaceAll(entry.needle, token);
		}
		if (entry.encodedNeedle && out.includes(entry.encodedNeedle)) {
			out = out.replaceAll(entry.encodedNeedle, token);
		}
		if (entry.formEncodedNeedle && out.includes(entry.formEncodedNeedle)) {
			out = out.replaceAll(entry.formEncodedNeedle, token);
		}
	}
	return out;
}

const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_TRUNCATED_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;

const AUTH_HEADER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi;

const KV_SECRET_QUOTED_PATTERN =
	/(\b(?:[A-Z0-9_]*_)?(?:api[_-]?key|password|passwd|secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|x-api-key|authorization)\b(?:\\?["'])?\s*[:=]\s*\\?(["']))([^"'\r\n\\]{8,})(\\?\2)/gi;

const KV_SECRET_UNQUOTED_PATTERN =
	/(\b(?:[A-Z0-9_]*_)?(?:api[_-]?key|password|passwd|secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|x-api-key|authorization)\b\s*[:=]\s*)([^\s"',;{}[\]]{8,})/gi;

const SENSITIVE_OBJECT_KEY_RE =
	/(?:^|[_-])(?:api[_-]?key|access[_-]?key|secret[_-]?key|password|passwd|secret|token|authorization|cookie|private[_-]?key)$/i;

const SENSITIVE_HEADER_KEY_RE =
	/^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token)$/i;
const SENSITIVE_SEGMENT_KEY_RE =
	/(?:^|[_\-.])(?:token|secret|api[-_]?key|apikey|access[-_]?key|secret[-_]?key|password|passwd|auth|authorization|credential|credentials|private[-_]?key|cookie|jwt|pat)(?:$|[_\-.])/i;
const SENSITIVE_CAMEL_KEY_RE =
	/(?:Token|Secret|ApiKey|AccessKey|SecretKey|Password|Passwd|Credential|PrivateKey|Cookie|Jwt)$/;

/**
 * Union sensitive-key matcher shared by MCP seed sanitization (supervisor) and
 * any key-based redaction. Covers HTTP auth header names, delimited secret
 * segments (snake/kebab/dot), camelCase suffixes, and the deep-redaction
 * object-key shapes. Value-level redaction in `redactBotSecretsDeep` keeps its
 * narrower object-key check to avoid false positives on prose-shaped records.
 */
export function isSensitiveSecretKey(key: string): boolean {
	return (
		SENSITIVE_OBJECT_KEY_RE.test(key) ||
		SENSITIVE_HEADER_KEY_RE.test(key) ||
		SENSITIVE_SEGMENT_KEY_RE.test(key) ||
		SENSITIVE_CAMEL_KEY_RE.test(key)
	);
}

const URL_USERINFO_PATTERN = /([a-z][a-z0-9+.-]{1,15}:\/\/)([^:@/\s]{1,128}):([^@/\s]{1,256})@/gi;

// Longest first so `token_` wins over `tok` and reports the full match start.
const KEYWORDS = ["password", "secret", "token", "key", "tok", "sk", "pk", "rk"];
const MIN_MIXED_SEGMENT = 12;
const MIN_LETTERS_SEGMENT = 16;
const MIN_JWT_SEGMENT = 16;

const isDelimiter = (code: number): boolean => code === 45 || code === 95;

const isTokenChar = (code: number): boolean =>
	(code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || isDelimiter(code);

function isCredentialSegment(length: number, letter: boolean, digit: boolean): boolean {
	if (!letter && !digit) return false;
	if (letter && digit) return length >= MIN_MIXED_SEGMENT;
	return length >= MIN_LETTERS_SEGMENT;
}

function keywordStart(input: string, delimiter: number): number {
	const lower = input.slice(Math.max(0, delimiter - 8), delimiter).toLowerCase();
	for (const keyword of KEYWORDS) {
		if (lower.endsWith(keyword)) {
			const start = delimiter - keyword.length;
			if (start >= 0) return start;
		}
	}
	return -1;
}

function redactKeywordSecrets(input: string): string {
	let out = "";
	let copied = 0;
	let index = 0;
	while (index < input.length) {
		if (!isTokenChar(input.charCodeAt(index))) {
			index++;
			continue;
		}
		const runStart = index;
		const starts: number[] = [runStart];
		const credential: boolean[] = [];
		let length = 0;
		let letter = false;
		let digit = false;
		while (index < input.length && isTokenChar(input.charCodeAt(index))) {
			const current = input.charCodeAt(index);
			if (isDelimiter(current)) {
				credential.push(isCredentialSegment(length, letter, digit));
				starts.push(index + 1);
				length = 0;
				letter = false;
				digit = false;
			} else {
				length++;
				if (current >= 48 && current <= 57) digit = true;
				else letter = true;
			}
			index++;
		}
		credential.push(isCredentialSegment(length, letter, digit));
		const runEnd = index;

		const suffix: boolean[] = Array.from({ length: credential.length + 1 }, () => false);
		for (let k = credential.length - 1; k >= 0; k--) suffix[k] = suffix[k + 1] || credential[k]!;

		for (let k = 1; k < starts.length; k++) {
			if (!suffix[k]) continue;
			const start = keywordStart(input, starts[k]! - 1);
			if (start < 0 || start < copied || start < runStart) continue;
			out += `${input.slice(copied, start)}[REDACTED]`;
			copied = runEnd;
			break;
		}
	}
	return copied === 0 ? input : out + input.slice(copied);
}

function redactJwts(input: string): string {
	let out = "";
	let copied = 0;
	let dot = input.indexOf(".");
	while (dot !== -1) {
		if (dot > copied) {
			let start = dot;
			while (start > copied && isTokenChar(input.charCodeAt(start - 1))) start--;
			let middle = dot + 1;
			while (middle < input.length && isTokenChar(input.charCodeAt(middle))) middle++;
			let end = middle + 1;
			while (end < input.length && isTokenChar(input.charCodeAt(end))) end++;
			const looksLikeJwt =
				dot - start >= MIN_JWT_SEGMENT &&
				input.charCodeAt(middle) === 46 &&
				middle - dot - 1 >= MIN_JWT_SEGMENT &&
				end - middle - 1 >= MIN_JWT_SEGMENT;
			if (looksLikeJwt) {
				out += `${input.slice(copied, start)}[REDACTED]`;
				copied = end;
				dot = input.indexOf(".", end);
				continue;
			}
		}
		dot = input.indexOf(".", dot + 1);
	}
	return copied === 0 ? input : out + input.slice(copied);
}

/**
 * Redact credential-shaped tokens, auth headers, private keys, JWTs, and URL passwords.
 * Linear-time and safe to run synchronously on tool outputs, audit details, logs, and memory.
 */
export function redactBotSecrets(input: string): string {
	if (!input) return input;
	let out = input.replace(PEM_PRIVATE_KEY_PATTERN, "[REDACTED_PRIVATE_KEY]");
	out = out.replace(PEM_TRUNCATED_KEY_PATTERN, "[REDACTED_PRIVATE_KEY]");
	out = out.replace(URL_USERINFO_PATTERN, "$1$2:[REDACTED]@");
	out = out.replace(AUTH_HEADER_PATTERN, "$1 [REDACTED]");
	out = out.replace(KV_SECRET_QUOTED_PATTERN, "$1[REDACTED]$4");
	out = out.replace(KV_SECRET_UNQUOTED_PATTERN, "$1[REDACTED]");
	out = redactJwts(redactKeywordSecrets(out));
	for (const pattern of FIXED_PREFIX_PATTERNS) {
		out = out.replace(pattern, "[REDACTED]");
	}
	return redactDynamicSecrets(out);
}

function redactBotSecretsDeepInner<T>(value: T, ancestors: WeakSet<object>): T {
	if (typeof value === "string") return redactBotSecrets(value) as T;
	if (!value || typeof value !== "object") return value;
	if (ancestors.has(value)) return "[Circular]" as T;
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			let changed = false;
			const out = value.map(item => {
				const next = redactBotSecretsDeepInner(item, ancestors);
				if (next !== item) changed = true;
				return next;
			});
			return (changed ? out : value) as T;
		}
		const source = value as Record<string, unknown>;
		let out: Record<string, unknown> | undefined;
		for (const [key, item] of Object.entries(source)) {
			const normalizedKey = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
			const next =
				typeof item === "string" &&
				item.length > 0 &&
				item !== "••••••" &&
				item !== "[REDACTED]" &&
				SENSITIVE_OBJECT_KEY_RE.test(normalizedKey)
					? "[REDACTED]"
					: redactBotSecretsDeepInner(item, ancestors);
			if (next === item) continue;
			out ??= { ...source };
			out[key] = next;
		}
		return (out ?? value) as T;
	} finally {
		ancestors.delete(value);
	}
}

/**
 * Recursively redact all string values inside an object or array.
 * Returns the original reference unchanged when nothing needed redaction.
 */
export function redactBotSecretsDeep<T>(value: T): T {
	return redactBotSecretsDeepInner(value, new WeakSet<object>());
}
