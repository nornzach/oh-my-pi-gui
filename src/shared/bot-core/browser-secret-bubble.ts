import { createHmac } from "node:crypto";
import { registerDynamicSecret } from "./secrets";

export type ParsedBrowserPageRef =
	{ kind: "active" } | { kind: "numeric"; pageId: number } | { kind: "target"; targetId: string };

/**
 * Parses a browser page reference supplied to `browser_fill_secret` (M11):
 * - `undefined`, `null`, empty/whitespace string, or `"active"` (case-insensitive) -> `{ kind: "active" }`
 * - Positive safe integer number or numeric string (`42`, `"42"`) -> `{ kind: "numeric", pageId: 42 }`
 * - omp `browser` tool reference (`"PAGE1.42"`, case-insensitive) -> `{ kind: "numeric", pageId: 42 }`
 * - Non-empty CDP target ID string without whitespace/control chars (1..200 chars) -> `{ kind: "target", targetId }`
 * - Otherwise `null`
 */
export function parseBrowserPageRef(raw: unknown): ParsedBrowserPageRef | null {
	if (raw === undefined || raw === null) {
		return { kind: "active" };
	}
	if (typeof raw === "number") {
		return Number.isSafeInteger(raw) && raw >= 1 ? { kind: "numeric", pageId: raw } : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed || trimmed.toLowerCase() === "active") {
			return { kind: "active" };
		}
		if (/^\d+$/.test(trimmed)) {
			const n = Number(trimmed);
			return Number.isSafeInteger(n) && n >= 1 ? { kind: "numeric", pageId: n } : null;
		}
		const pageMatch = /^PAGE\d+\.(\d+)$/i.exec(trimmed);
		if (pageMatch) {
			const n = Number(pageMatch[1]);
			return Number.isSafeInteger(n) && n >= 1 ? { kind: "numeric", pageId: n } : null;
		}
		if (/^[^\s\x00-\x1f]{1,200}$/.test(trimmed)) {
			return { kind: "target", targetId: trimmed };
		}
		return null;
	}
	return null;
}

/**
 * Multi-label public & shared hosting suffixes (2-label and 3-label) so
 * bare suffix origins (e.g. `github.io`, `co.uk`, `s3.amazonaws.com`,
 * `storage.googleapis.com`) are NEVER accepted as wildcard parents across tenants.
 */
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
	"co.uk",
	"org.uk",
	"gov.uk",
	"ac.uk",
	"com.au",
	"net.au",
	"org.au",
	"com.cn",
	"net.cn",
	"org.cn",
	"gov.cn",
	"co.jp",
	"ne.jp",
	"or.jp",
	"co.kr",
	"or.kr",
	"com.br",
	"com.mx",
	"com.sg",
	"com.hk",
	"com.tw",
	"co.in",
	"co.il",
	"co.nz",
	"co.za",
	"github.io",
	"gitlab.io",
	"pages.dev",
	"vercel.app",
	"netlify.app",
	"fly.dev",
	"appspot.com",
	"web.app",
	"firebaseapp.com",
	"herokuapp.com",
	"cloudfront.net",
	"amazonaws.com",
	"s3.amazonaws.com",
	"execute-api.amazonaws.com",
	"azurewebsites.net",
	"blob.core.windows.net",
	"storage.googleapis.com",
	"run.app",
	"workers.dev",
	"trycloudflare.com",
	"onrender.com",
	"railway.app",
	"atlassian.net",
	"myshopify.com",
	"ngrok.io",
	"ngrok-free.app",
]);

/** Read-only bridge interface for future 1Password (`op`) / Bitwarden (`bw`) CLI providers (M11). */
export interface VaultCredentialProvider {
	readonly id: string;
	readonly label: string;
	isAvailable(): Promise<boolean>;
	listLoginsForOrigin(origin: string): Promise<
		Array<{
			id: string;
			label: string;
			username: string | null;
			allowedOrigins: string[];
			hasTotp: boolean;
		}>
	>;
	resolveSecret(id: string, currentOrigin: string, field: "password" | "totp" | "username"): Promise<string>;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isIpv4(host: string): boolean {
	return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

/**
 * Extracts registrable site (`eTLD+1`) for a hostname, returning `null` for bare
 * public/shared-hosting suffixes or malformed hosts.
 */
export function extractRegistrableDomain(rawHost: string): string | null {
	const host = rawHost.trim().toLowerCase().replace(/\.$/, "");
	if (!host) return null;
	if (LOOPBACK_HOSTS.has(host) || isIpv4(host) || host.includes(":")) return host;
	const labels = host.split(".").filter(Boolean);
	if (labels.length < 2) return null;
	// Check 3-label suffixes first (e.g. `s3.amazonaws.com`, `storage.googleapis.com`)
	if (labels.length >= 3) {
		const lastThree = `${labels[labels.length - 3]}.${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
		if (MULTI_PART_PUBLIC_SUFFIXES.has(lastThree)) {
			if (labels.length < 4) return null;
			return `${labels[labels.length - 4]}.${lastThree}`;
		}
	}
	const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
	if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
		if (labels.length < 3) return null;
		return `${labels[labels.length - 3]}.${lastTwo}`;
	}
	return lastTwo;
}

/**
 * Canonicalizes an origin or URL string to `scheme://host[:port]` (rejecting non-http(s),
 * rejecting URLs containing userinfo credentials like `https://github.com@evil.com`,
 * and rejecting plain `http:` except for loopback development origins).
 */
export function normalizeVaultOrigin(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
	if (parsed.username || parsed.password) return null;
	const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
	if (!host) return null;
	if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(host)) {
		return null;
	}
	const portSuffix = parsed.port ? `:${parsed.port}` : "";
	return `${parsed.protocol}//${host}${portSuffix}`;
}

/**
 * Strict directional origin check for zero-plaintext vault login injection (M11):
 * - Both `currentUrlOrOrigin` and each `allowedOrigin` must normalize cleanly (`https:` or loopback `http:`).
 * - Matches exact origin OR a strict subdomain of the allowed origin (`current.hostname.endsWith("." + allowed.hostname)`)
 *   with matching scheme and port, after ensuring `allowed.hostname` is NOT a bare public/shared-hosting suffix!
 * - Examples:
 *   - `https://accounts.github.com` matches `["https://github.com"]` (subdomain of pinned site)
 *   - `https://sub.good.github.io` matches `["https://good.github.io"]`
 *   - `https://untrusted.corp.com` does NOT match `["https://admin.corp.com"]` (sibling subdomain blocked!)
 *   - `https://attacker.s3.amazonaws.com` does NOT match `["https://victim.s3.amazonaws.com"]` (cross-tenant blocked!)
 *   - `https://evil.github.io` does NOT match `["https://good.github.io"]` (cross-tenant blocked!)
 */
export function originMatchesAllowedOrigins(
	currentUrlOrOrigin: string,
	allowedOrigins: readonly string[] | undefined,
): boolean {
	if (!allowedOrigins || allowedOrigins.length === 0) return false;
	const currentNorm = normalizeVaultOrigin(currentUrlOrOrigin);
	if (!currentNorm) return false;
	let currentUrl: URL;
	try {
		currentUrl = new URL(currentNorm);
	} catch {
		return false;
	}
	const currentHost = currentUrl.hostname.toLowerCase().replace(/\.$/, "");
	for (const rawAllowed of allowedOrigins) {
		const allowedNorm = normalizeVaultOrigin(rawAllowed);
		if (!allowedNorm) continue;
		if (allowedNorm === currentNorm) return true;
		let allowedUrl: URL;
		try {
			allowedUrl = new URL(allowedNorm);
		} catch {
			continue;
		}
		if (allowedUrl.protocol !== currentUrl.protocol) continue;
		if (allowedUrl.port !== currentUrl.port) continue;
		const allowedHost = allowedUrl.hostname.toLowerCase().replace(/\.$/, "");
		if (
			LOOPBACK_HOSTS.has(currentHost) ||
			LOOPBACK_HOSTS.has(allowedHost) ||
			isIpv4(allowedHost) ||
			allowedHost.includes(":")
		) {
			// Loopback & raw IP origins must match exact host + port only
			continue;
		}
		// Reject bare public / shared-hosting suffixes as wildcard parents
		if (!extractRegistrableDomain(allowedHost)) continue;
		if (currentHost === allowedHost || currentHost.endsWith(`.${allowedHost}`)) {
			return true;
		}
	}
	return false;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(input: string): Buffer {
	const cleaned = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
	if (!cleaned) throw new Error("Empty TOTP Base32 secret.");
	let bits = 0;
	let value = 0;
	const out: number[] = [];
	for (let i = 0; i < cleaned.length; i += 1) {
		const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
		if (idx < 0) continue;
		value = (value << 5) | idx;
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return Buffer.from(out);
}

/** RFC 6238 SHA-1 6-digit TOTP generator (30s step). */
export function generateTotpCode(base32Secret: string, nowMs = Date.now(), stepSec = 30, digits = 6): string {
	const key = decodeBase32(base32Secret);
	const counter = Math.floor(nowMs / 1000 / stepSec);
	const counterBuf = Buffer.alloc(8);
	counterBuf.writeUInt32BE(Math.floor(counter / 0x1_0000_0000), 0);
	counterBuf.writeUInt32BE(counter >>> 0, 4);
	const hmac = createHmac("sha1", key).update(counterBuf).digest();
	const offset = hmac[hmac.length - 1]! & 0x0f;
	const code =
		(((hmac[offset]! & 0x7f) << 24) |
			((hmac[offset + 1]! & 0xff) << 16) |
			((hmac[offset + 2]! & 0xff) << 8) |
			(hmac[offset + 3]! & 0xff)) %
		10 ** digits;
	return String(code).padStart(digits, "0");
}

/**
 * Strict CDP command allowlist while `secretProtectionMode` is active (M11):
 * Everything outside these safe user-input / navigation methods (including
 * `Runtime.evaluate`, `Runtime.compileScript`, `Runtime.runScript`, `Page.captureScreenshot`,
 * `Page.startScreencast`, `Page.captureSnapshot`, `Network.*`, `Fetch.*`, `DOM.*`,
 * `DOMSnapshot.*`, `Accessibility.*`, `Storage.*`, `Debugger.*`) is BLOCKED!
 */
/**
 * Returns true when navigating from `currentUrl` to `targetUrl` is a same-document
 * hash/fragment change (same origin, pathname, and search) which does NOT reload the DOM
 * and could otherwise be abused to spoof SPA navigation release while secrets remain live.
 */
export function isSameDocumentHashNavigation(currentUrl: string, targetUrl: string): boolean {
	if (!currentUrl || !targetUrl) return false;
	let cur: URL;
	let next: URL;
	try {
		cur = new URL(currentUrl);
		next = new URL(targetUrl, currentUrl);
	} catch {
		return false;
	}
	if (cur.origin !== next.origin || cur.pathname !== next.pathname || cur.search !== next.search) {
		return false;
	}
	return next.hash !== cur.hash || targetUrl.includes("#");
}

/**
 * Validates a `Page.navigate` target URL while secret protection mode is active:
 * - Allows only `http:`, `https:`, or `about:blank` (blocks `javascript:`, `data:`, `file:`, `blob:`, etc.).
 * - Blocks same-document hash-only navigations against `currentUrl`.
 */
export function isAllowedProtectedPageNavigateUrl(currentUrl: string, targetUrl: string): boolean {
	const trimmed = targetUrl.trim();
	if (!trimmed) return false;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.href !== "about:blank") {
		return false;
	}
	if (currentUrl && isSameDocumentHashNavigation(currentUrl, trimmed)) {
		return false;
	}
	return true;
}

const ALLOWED_PROTECTED_CDP_METHODS = new Set([
	"Input.dispatchMouseEvent",
	"Input.dispatchKeyEvent",
	"Input.dispatchTouchEvent",
	"Page.navigate",
	"Page.reload",
	"Page.stopLoading",
	"Emulation.setFocusEmulationEnabled",
]);

/** CDP event domains/methods dropped while a tab is protected or inside its post-nav retention window. */
const BLOCKED_PROTECTED_CDP_EVENT_PREFIXES = [
	"Network.",
	"Fetch.",
	"Runtime.",
	"Debugger.",
	"DOM.",
	"DOMSnapshot.",
	"Log.",
	"Console.",
];

const BLOCKED_PROTECTED_CDP_EVENTS_EXACT = new Set(["Page.screencastFrame", "Page.javascriptDialogOpening"]);

export interface ActiveSecretProtectionEntry {
	pageId: number;
	keyName: string;
	origin: string;
	enteredAt: number;
	secrets: string[];
	unregisters: Array<() => void>;
}

interface RetainedRedactionEntry {
	pageId: number;
	timer: NodeJS.Timeout;
	unregisters: Array<() => void>;
}

/**
 * Browser Secret Protection Bubble (M11):
 * Active from the instant a vault secret is injected into a page until main-frame
 * navigation completes (or the tab closes). While active:
 * - Enforces a strict CDP command allowlist (blocking eval, compileScript, screenshots,
 *   screencasts, DOM/Network/Fetch/Storage inspection).
 * - Drops sensitive CDP events (`Network.*`, `Fetch.*`, `Page.screencastFrame`, `Runtime.*`,
 *   `DOM.*`, `Debugger.*`, `Log.*`) both during protection AND during post-navigation retention.
 * - Registers injected secret values (raw, `%20` URL-encoded, and `+` form-encoded) into global
 *   dynamic redaction (`redactBotSecrets`).
 * - Scrubs accidental secret leakage in URL query/hash strings on navigation and tracks all
 *   retention timers for leak-free cleanup on `clearPage()` / `dispose()`.
 */
export class BrowserSecretProtectionBubble {
	readonly #active = new Map<number, ActiveSecretProtectionEntry>();
	readonly #retained = new Map<number, RetainedRedactionEntry[]>();

	isProtected(pageId: number): boolean {
		return this.#active.has(pageId);
	}

	hasAnyProtected(): boolean {
		return this.#active.size > 0;
	}

	isRetainingRedaction(pageId: number): boolean {
		return this.#active.has(pageId) || (this.#retained.get(pageId)?.length ?? 0) > 0;
	}

	getProtection(pageId: number): { keyName: string; origin: string; enteredAt: number } | null {
		const entry = this.#active.get(pageId);
		if (!entry) return null;
		return { keyName: entry.keyName, origin: entry.origin, enteredAt: entry.enteredAt };
	}

	enter(pageId: number, params: { keyName: string; origin: string; secretValues: readonly string[] }): void {
		const existing = this.#active.get(pageId);
		const unregisters: Array<() => void> = existing ? [...existing.unregisters] : [];
		const secrets = existing ? [...existing.secrets] : [];
		for (const raw of params.secretValues) {
			if (typeof raw !== "string" || raw.length === 0) continue;
			if (!secrets.includes(raw)) {
				secrets.push(raw);
				unregisters.push(registerDynamicSecret(raw, params.keyName));
			}
		}
		this.#active.set(pageId, {
			pageId,
			keyName: params.keyName,
			origin: params.origin,
			enteredAt: Date.now(),
			secrets,
			unregisters,
		});
	}

	isBlockedCdpMethod(pageId: number, method: string, params?: Record<string, unknown>, currentUrl?: string): boolean {
		if (!this.#active.has(pageId)) return false;
		if (!ALLOWED_PROTECTED_CDP_METHODS.has(method)) return true;
		if (method === "Page.navigate" && params !== undefined) {
			const rawUrl = typeof params.url === "string" ? params.url.trim() : "";
			if (!isAllowedProtectedPageNavigateUrl(currentUrl ?? "", rawUrl)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Returns true if a CDP event emitted by Chromium should be dropped from the agent relay
	 * while the tab is inside `secretProtectionMode` OR its post-navigation redaction retention window.
	 */
	isBlockedCdpEvent(pageId: number, method: string): boolean {
		if (!this.isRetainingRedaction(pageId)) return false;
		if (BLOCKED_PROTECTED_CDP_EVENTS_EXACT.has(method)) return true;
		return BLOCKED_PROTECTED_CDP_EVENT_PREFIXES.some(prefix => method.startsWith(prefix));
	}

	/**
	 * Checks whether `url` leaked any active protected secret into query/hash params
	 * (e.g. a GET form submission, including `%20` and `+` form-encoded spaces) and returns a scrubbed URL.
	 */
	scrubUrlIfNeeded(pageId: number, rawUrl: string): { leaked: boolean; scrubbedUrl: string } {
		const entry = this.#active.get(pageId);
		if (!entry || !rawUrl) return { leaked: false, scrubbedUrl: rawUrl };
		let out = rawUrl;
		let leaked = false;
		for (const secret of entry.secrets) {
			if (!secret || secret.length < 4) continue;
			const token = `[VAULT:${entry.keyName}]`;
			const encoded = encodeURIComponent(secret);
			const formEncoded = secret.includes(" ") ? encoded.replaceAll("%20", "+") : null;
			if (out.includes(secret)) {
				leaked = true;
				out = out.replaceAll(secret, token);
			}
			if (encoded !== secret && out.includes(encoded)) {
				leaked = true;
				out = out.replaceAll(encoded, token);
			}
			if (formEncoded && formEncoded !== secret && formEncoded !== encoded && out.includes(formEncoded)) {
				leaked = true;
				out = out.replaceAll(formEncoded, token);
			}
		}
		return { leaked, scrubbedUrl: out };
	}

	/**
	 * Releases protection mode when main-frame navigation completes (retaining dynamic redaction
	 * & sensitive CDP event suppression for `retainRedactionMs` so trailing frames/URLs stay scrubbed).
	 */
	onDidNavigate(pageId: number, newUrl: string, retainRedactionMs = 30_000): { leaked: boolean; scrubbedUrl: string } {
		const scrub = this.scrubUrlIfNeeded(pageId, newUrl);
		const entry = this.#active.get(pageId);
		if (!entry) return scrub;
		this.#active.delete(pageId);
		if (retainRedactionMs <= 0) {
			for (const fn of entry.unregisters) fn();
		} else {
			const retainedList = this.#retained.get(pageId) ?? [];
			const retainedRec: RetainedRedactionEntry = {
				pageId,
				unregisters: entry.unregisters,
				timer: setTimeout(() => {
					for (const fn of retainedRec.unregisters) fn();
					const current = this.#retained.get(pageId);
					if (current) {
						const idx = current.indexOf(retainedRec);
						if (idx >= 0) current.splice(idx, 1);
						if (current.length === 0) this.#retained.delete(pageId);
					}
				}, retainRedactionMs),
			};
			retainedRec.timer.unref?.();
			retainedList.push(retainedRec);
			this.#retained.set(pageId, retainedList);
		}
		return scrub;
	}

	clearPage(pageId: number): void {
		const entry = this.#active.get(pageId);
		if (entry) {
			this.#active.delete(pageId);
			for (const fn of entry.unregisters) fn();
		}
		const retained = this.#retained.get(pageId);
		if (retained) {
			this.#retained.delete(pageId);
			for (const item of retained) {
				clearTimeout(item.timer);
				for (const fn of item.unregisters) fn();
			}
		}
	}

	dispose(): void {
		for (const entry of this.#active.values()) {
			for (const fn of entry.unregisters) fn();
		}
		this.#active.clear();
		for (const list of this.#retained.values()) {
			for (const item of list) {
				clearTimeout(item.timer);
				for (const fn of item.unregisters) fn();
			}
		}
		this.#retained.clear();
	}
}

/**
 * Generates a self-contained DOM script executed strictly inside the host's main-process
 * `webContents.executeJavaScript` (never exposed to the agent) that:
 * 1. Verifies `window.location.origin` matches `expectedOrigin` at execution instant (eliminating TOCTOU navigation races!).
 * 2. Fills a controlled or uncontrolled `<input>`/`<textarea>`, dispatches React-compatible events, and strips any echoed `value` attribute on form submit.
 */
export function buildZeroPlaintextFillScript(selector: string, secretValue: string, expectedOrigin?: string): string {
	const originCheck = expectedOrigin
		? `const currentOrigin = (window.location.origin || "").toLowerCase();
		if (currentOrigin !== ${JSON.stringify(expectedOrigin.toLowerCase())}) {
			return { ok: false, error: "Page origin changed during secret injection." };
		}`
		: "";
	return `(() => {
		${originCheck}
		const el = document.querySelector(${JSON.stringify(selector)});
		if (!el || !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
			return { ok: false, error: "Target input element not found for selector." };
		}
		const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
		if (setter) setter.call(el, ${JSON.stringify(secretValue)});
		else el.value = ${JSON.stringify(secretValue)};
		el.removeAttribute("value");
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
		const form = el.form;
		if (form) {
			form.addEventListener("submit", () => {
				try { el.removeAttribute("value"); } catch {}
			}, { once: true });
		}
		return { ok: true, tagName: el.tagName.toLowerCase(), inputType: el.type || "text" };
	})()`;
}
