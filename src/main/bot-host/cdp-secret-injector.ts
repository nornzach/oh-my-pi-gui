import {
	BrowserSecretProtectionBubble,
	buildZeroPlaintextFillScript,
	normalizeVaultOrigin,
	type ParsedBrowserPageRef,
	parseBrowserPageRef,
} from "../../shared/bot-core/browser-secret-bubble";
import type { RemoteHostBackend } from "./protocol";
import type { BrowserSecretInjector } from "./runtime";
import type { BotHostSupervisor } from "./supervisor-client";

export interface CdpPageTarget {
	id: string;
	type: string;
	url: string;
	title?: string;
	webSocketDebuggerUrl?: string;
}

export interface CdpSecretInjectorOptions {
	/** Base URL of Chromium DevTools HTTP endpoint (default: `OMP_BOT_CDP_URL` or `http://127.0.0.1:9222`). */
	cdpUrl?: string;
	/** Host backend; `"docker"` routes CDP probes/injection inside each bot's own container via `supervisor`. */
	hostBackend?: RemoteHostBackend;
	/** Optional supervisor used in Docker mode to execute CDP commands inside a bot's container. */
	supervisor?: Pick<BotHostSupervisor, "backend" | "command">;
	/** Timeout in ms for HTTP `/json/list` probe (default: 2500ms). */
	httpTimeoutMs?: number;
	/** Timeout in ms for CDP WebSocket `Runtime.evaluate` (default: 5000ms). */
	wsTimeoutMs?: number;
	/** Post-injection dynamic secret redaction retention window in ms (default: 30000ms). */
	retainRedactionMs?: number;
	/**
	 * Fail-safe maximum duration (ms) active secret protection stays armed on a page if callers
	 * never invoke `onDidNavigate` or `clearBotProtection` (default: 5 minutes). When expired,
	 * active protection transitions to the bounded `retainRedactionMs` window and clears automatically
	 * so global `dynamicSecrets` never leak permanently.
	 */
	protectionTtlMs?: number;
	/** Optional shared protection bubble instance. */
	bubble?: BrowserSecretProtectionBubble;
	/** Optional fetch implementation override for unit tests. */
	fetchFn?: typeof fetch;
	/** Optional WebSocket factory override for unit tests. */
	createWebSocket?: (url: string) => WebSocket;
}

export interface RemoteCdpBrowserSecretInjector extends BrowserSecretInjector {
	readonly cdpUrl: string;
	readonly bubble: BrowserSecretProtectionBubble;
	resolvePageTarget(
		pageId: number | string,
		botId?: string,
	): Promise<{ origin: string | null; targetId: string } | null>;
	/**
	 * Query whether secret protection is currently active:
	 * - With `pageId` (and optional `botId`/`resolvedTargetId`): checks that specific page bubble key.
	 * - With `pageId === undefined` and `botId`: returns true if ANY page injected for `botId` is still protected
	 *   (usable by `computer-tools.ts` / `bot-host/runtime.ts` to gate `computer_screenshot` or raw CDP calls).
	 * - With both omitted: returns true if ANY page in the protection bubble is currently protected.
	 */
	isProtected(pageId?: number | string, botId?: string, resolvedTargetId?: string): boolean;
	/**
	 * Checks whether a CDP command (e.g. `Runtime.evaluate`, `Page.captureScreenshot`, or unsafe `Page.navigate`)
	 * is blocked while secret protection is active for the given page/bot.
	 */
	isBlockedCdpMethod(
		pageId: number | string,
		method: string,
		params?: Record<string, unknown>,
		currentUrl?: string,
		botId?: string,
		resolvedTargetId?: string,
	): boolean;
	/**
	 * Releases active secret protection after main-frame navigation completes (retaining dynamic secret redaction
	 * for `retainRedactionMs`). Callers observing `Page.frameNavigated` / post-login navigation invoke this.
	 */
	onDidNavigate(
		pageId: number | string,
		newUrl: string,
		botId?: string,
		resolvedTargetId?: string,
	): { leaked: boolean; scrubbedUrl: string };
	/** Clears all active & retained secret protection entries tracked for `botId` (e.g. on bot stop/teardown). */
	clearBotProtection(botId: string): void;
	dispose(): void;
}

function normalizeCdpBaseUrl(raw?: string | null): string {
	const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
	return trimmed || "http://127.0.0.1:9222";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseInjectorPageRef(pageId: number | string): ParsedBrowserPageRef | null {
	if (pageId === 0 || (typeof pageId === "string" && pageId.trim() === "0")) {
		return { kind: "active" };
	}
	return parseBrowserPageRef(pageId);
}

function bubbleKeyForPage(pageId: number | string, resolvedTargetId?: string, botId?: string): number {
	if (typeof pageId === "number" && Number.isFinite(pageId)) {
		return Math.floor(pageId);
	}
	const ref = parseInjectorPageRef(pageId);
	if (ref?.kind === "numeric") {
		return ref.pageId;
	}
	const seed = `${botId ?? ""}:${resolvedTargetId ?? String(pageId)}`;
	let hash = 0x811c9dc5;
	for (let i = 0; i < seed.length; i += 1) {
		hash ^= seed.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	const magnitude = (hash >>> 0) % 0x7fffffff || 1;
	return -magnitude;
}

function parseContainerHelperOutput(stdout: string): Record<string, unknown> | null {
	const lines = stdout
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		try {
			const parsed: unknown = JSON.parse(lines[i]!);
			if (isRecord(parsed)) return parsed;
		} catch {
			// skip non-JSON line
		}
	}
	return null;
}

/**
 * Self-contained Bun script executed inside a bot's Docker container (`/usr/local/bin/bun -e`).
 * Reads its entire payload strictly from stdin (ZERO secrets in argv, env, or disk) and emits a
 * single JSON status line on stdout without ever printing secret values.
 */
const CONTAINER_CDP_HELPER = `
const emit = (obj) => {
	process.stdout.write(JSON.stringify(obj) + "\\n");
	process.exit(0);
};
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const locate = (pages, ref, pinnedId) => {
	if (pinnedId) return pages.find((p) => p.id === pinnedId) || null;
	if (!ref || pages.length === 0) return null;
	if (ref.kind === "target") return pages.find((p) => p.id === ref.targetId) || null;
	if (ref.kind === "numeric") {
		const exact = pages.find((p) => p.id === String(ref.pageId));
		if (exact) return exact;
		return ref.pageId >= 1 && ref.pageId <= pages.length ? pages[ref.pageId - 1] || null : null;
	}
	if (ref.kind === "active") return pages[0] || null;
	return null;
};
const fetchPages = async (cdpUrl, timeoutMs) => {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), Math.max(200, Number(timeoutMs) || 2500));
	try {
		const res = await fetch(cdpUrl + "/json/list", { method: "GET", signal: ctrl.signal });
		if (!res.ok) {
			return { ok: false, code: "cdp_http_error", error: "Desktop Chromium CDP endpoint returned HTTP " + res.status + "." };
		}
		const parsed = await res.json();
		if (!Array.isArray(parsed)) {
			return { ok: false, code: "cdp_invalid_list", error: "Desktop Chromium CDP endpoint returned an invalid target list." };
		}
		const pages = parsed.filter(
			(item) => isObj(item) && item.type === "page" && typeof item.id === "string" && typeof item.url === "string",
		);
		return { ok: true, pages };
	} catch {
		return {
			ok: false,
			code: "cdp_unreachable",
			error: "No desktop Chromium CDP endpoint is reachable inside the bot container.",
		};
	} finally {
		clearTimeout(timer);
	}
};
const evalCdp = (wsUrl, expression, timeoutMs) => {
	const deferred = Promise.withResolvers();
	let settled = false;
	let ws;
	const finish = (outcome) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		try {
			if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
				ws.close();
			}
		} catch {}
		deferred.resolve(outcome);
	};
	const timer = setTimeout(
		() => finish({ ok: false, error: "Timed out waiting for Chromium CDP Runtime.evaluate response." }),
		Math.max(500, Number(timeoutMs) || 5000),
	);
	try {
		ws = new WebSocket(wsUrl);
	} catch {
		finish({ ok: false, error: "Failed to open Chromium CDP WebSocket inside bot container." });
		return deferred.promise;
	}
	ws.addEventListener("open", () => {
		try {
			ws.send(
				JSON.stringify({
					id: 1,
					method: "Runtime.evaluate",
					params: { expression, returnByValue: true, awaitPromise: false },
				}),
			);
		} catch {
			finish({ ok: false, error: "Failed to send CDP Runtime.evaluate command." });
		}
	});
	ws.addEventListener("message", (event) => {
		if (settled) return;
		let raw = "";
		if (typeof event.data === "string") raw = event.data;
		else if (event.data instanceof ArrayBuffer) raw = new TextDecoder().decode(event.data);
		else if (ArrayBuffer.isView(event.data)) raw = new TextDecoder().decode(event.data);
		if (!raw) return;
		let msg;
		try {
			msg = JSON.parse(raw);
		} catch {
			return;
		}
		if (!isObj(msg) || msg.id !== 1) return;
		if (isObj(msg.error)) {
			finish({ ok: false, error: typeof msg.error.message === "string" ? msg.error.message : "CDP command error." });
			return;
		}
		const resObj = isObj(msg.result) ? msg.result : null;
		if (resObj && isObj(resObj.exceptionDetails)) {
			finish({ ok: false, error: "Page script threw an exception during secret injection." });
			return;
		}
		const val = resObj && isObj(resObj.result) ? resObj.result.value : undefined;
		if (isObj(val)) {
			if (val.ok === true) {
				finish({ ok: true });
				return;
			}
			finish({ ok: false, error: typeof val.error === "string" ? val.error : "Failed to fill target element." });
			return;
		}
		finish({ ok: false, error: "Unexpected response from Chromium CDP Runtime.evaluate." });
	});
	ws.addEventListener("error", () => finish({ ok: false, error: "Chromium CDP WebSocket connection error." }));
	ws.addEventListener("close", () =>
		finish({ ok: false, error: "Chromium CDP WebSocket closed before completing secret injection." }),
	);
	return deferred.promise;
};
(async () => {
	const raw = await new Response(Bun.stdin.stream()).text();
	let payload;
	try {
		payload = JSON.parse(raw);
	} catch {
		emit({ ok: false, error: "Invalid CDP helper payload." });
		return;
	}
	const cdpUrl = typeof payload.cdpUrl === "string" && payload.cdpUrl ? payload.cdpUrl : "http://127.0.0.1:9222";
	const listed = await fetchPages(cdpUrl, payload.httpTimeoutMs);
	if (!listed.ok) {
		emit(listed);
		return;
	}
	const target = locate(listed.pages, payload.pageRef, payload.resolvedTargetId || null);
	if (!target) {
		emit({
			ok: false,
			code: "page_not_found",
			pageCount: listed.pages.length,
			error: "Browser page not found in bot container Chromium (" + listed.pages.length + " open page(s)).",
		});
		return;
	}
	if (payload.op === "resolve") {
		emit({ ok: true, targetId: target.id, url: target.url });
		return;
	}
	if (payload.op === "inject") {
		if (!target.url) {
			emit({ ok: false, error: "Target browser page has no URL." });
			return;
		}
		if (payload.expectedOrigin) {
			let liveOrigin = "";
			try {
				const u = new URL(target.url);
				const host = u.hostname.toLowerCase().replace(/\\.$/, "");
				const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
				if ((u.protocol === "https:" || (u.protocol === "http:" && isLoopback)) && !u.username && !u.password && host) {
					liveOrigin = u.protocol + "//" + host + (u.port ? ":" + u.port : "");
				}
			} catch {}
			if (!liveOrigin || liveOrigin !== String(payload.expectedOrigin).toLowerCase()) {
				emit({ ok: false, error: "Live page origin changed or does not match the verified allowed origin." });
				return;
			}
		}
		if (!target.webSocketDebuggerUrl) {
			emit({
				ok: false,
				error: "Browser page does not expose a CDP webSocketDebuggerUrl (another debugger may be attached).",
			});
			return;
		}
		if (typeof payload.expression !== "string" || !payload.expression) {
			emit({ ok: false, error: "Missing injection expression." });
			return;
		}
		const res = await evalCdp(target.webSocketDebuggerUrl, payload.expression, payload.wsTimeoutMs);
		emit(res);
		return;
	}
	emit({ ok: false, error: "Unsupported CDP helper operation." });
})().catch(() => emit({ ok: false, error: "Bot container CDP helper failed." }));
`.trim();

/**
 * Container/host Chromium DevTools Protocol (CDP) implementation of `BrowserSecretInjector` (M11).
 *
 * - Queries Chromium `/json/list` to locate the live target tab (supporting numeric page refs,
 *   `"PAGE1.N"`, `"active"`, and string CDP target IDs) and pins `targetId` atomically between
 *   origin resolution and secret injection.
 * - In Docker backend mode, executes `/usr/local/bin/bun -e` inside the target bot's own container
 *   with JSON strictly over stdin (zero secrets in argv, env, or disk).
 * - Verifies live page URL origin with `originMatchesAllowedOrigins` and in-DOM `window.location.origin`.
 * - Activates `BrowserSecretProtectionBubble` on the host (registering dynamic secret redaction)
 *   and retains dynamic redaction across a bounded post-fill window (cleaned up on `dispose()`).
 * - Returns a clear diagnostic error when no desktop Chromium CDP endpoint is reachable (headless mode).
 */
const DEFAULT_PROTECTION_TTL_MS = 5 * 60_000;

export function createRemoteCdpSecretInjector(options?: CdpSecretInjectorOptions): RemoteCdpBrowserSecretInjector {
	const cdpUrl = normalizeCdpBaseUrl(options?.cdpUrl ?? process.env.OMP_BOT_CDP_URL);
	const httpTimeoutMs = Math.max(200, options?.httpTimeoutMs ?? 2_500);
	const wsTimeoutMs = Math.max(500, options?.wsTimeoutMs ?? 5_000);
	const retainRedactionMs = Math.max(0, options?.retainRedactionMs ?? 30_000);
	const protectionTtlMs =
		options?.protectionTtlMs === undefined ? DEFAULT_PROTECTION_TTL_MS : Math.max(0, options.protectionTtlMs);
	const bubble = options?.bubble ?? new BrowserSecretProtectionBubble();
	const fetchImpl = options?.fetchFn ?? fetch;
	const wsFactory = options?.createWebSocket ?? ((url: string) => new WebSocket(url));
	const supervisor = options?.supervisor;
	const isDockerMode = options?.hostBackend === "docker" || supervisor?.backend === "docker";
	const protectedKeysByBot = new Map<string, Set<number>>();
	const protectionTimers = new Map<number, NodeJS.Timeout>();

	const clearProtectionTimer = (key: number): void => {
		const existing = protectionTimers.get(key);
		if (existing) {
			clearTimeout(existing);
			protectionTimers.delete(key);
		}
	};

	const trackBotBubbleKey = (botId: string | undefined, key: number): void => {
		const cleanBot = botId?.trim();
		if (!cleanBot) return;
		let set = protectedKeysByBot.get(cleanBot);
		if (!set) {
			set = new Set<number>();
			protectedKeysByBot.set(cleanBot, set);
		}
		set.add(key);
	};

	const untrackBotBubbleKey = (botId: string | undefined, key: number): void => {
		const cleanBot = botId?.trim();
		if (!cleanBot) return;
		const set = protectedKeysByBot.get(cleanBot);
		if (!set) return;
		set.delete(key);
		if (set.size === 0) protectedKeysByBot.delete(cleanBot);
	};

	const armProtectionTimer = (key: number, botId?: string): void => {
		clearProtectionTimer(key);
		if (protectionTtlMs <= 0) return;
		const timer = setTimeout(() => {
			protectionTimers.delete(key);
			untrackBotBubbleKey(botId, key);
			bubble.onDidNavigate(key, "", retainRedactionMs);
		}, protectionTtlMs);
		timer.unref?.();
		protectionTimers.set(key, timer);
	};

	const shouldUseDockerContainer = (botId?: string): botId is string =>
		Boolean(isDockerMode && supervisor && typeof botId === "string" && botId.trim().length > 0);

	const runContainerHelper = async (
		botId: string,
		payload: Record<string, unknown>,
		timeoutMs: number,
	): Promise<Record<string, unknown>> => {
		if (!supervisor) {
			throw new Error("Docker supervisor is not configured for container CDP secret injection.");
		}
		let cmdRes: { stdout: string; stderr: string; exitCode: number };
		try {
			cmdRes = await supervisor.command(
				botId,
				["/usr/local/bin/bun", "-e", CONTAINER_CDP_HELPER],
				JSON.stringify(payload),
				{
					timeoutMs,
				},
			);
		} catch {
			throw new Error(
				`No desktop Chromium CDP endpoint is reachable inside bot container (${cdpUrl}). Browser secret injection requires a running desktop bot container with Chromium remote debugging enabled (unavailable in headless mode).`,
			);
		}
		const parsed = parseContainerHelperOutput(cmdRes.stdout);
		if (!parsed) {
			throw new Error(
				`No desktop Chromium CDP endpoint is reachable inside bot container (${cdpUrl}). Ensure the bot runs a desktop container profile with Chromium remote debugging enabled.`,
			);
		}
		return parsed;
	};

	const listPages = async (): Promise<CdpPageTarget[]> => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), httpTimeoutMs);
		timer.unref?.();
		try {
			const res = await fetchImpl(`${cdpUrl}/json/list`, {
				method: "GET",
				signal: controller.signal,
			});
			if (!res.ok) {
				throw new Error(
					`Desktop Chromium CDP endpoint at ${cdpUrl} returned HTTP ${res.status}. Ensure a desktop browser is running with remote debugging enabled.`,
				);
			}
			const parsed: unknown = await res.json();
			if (!Array.isArray(parsed)) {
				throw new Error(`Desktop Chromium CDP endpoint at ${cdpUrl} returned an invalid target list.`);
			}
			return parsed.filter(
				(item): item is CdpPageTarget =>
					isRecord(item) && item.type === "page" && typeof item.id === "string" && typeof item.url === "string",
			);
		} catch (err) {
			if (err instanceof Error && err.message.startsWith("Desktop Chromium CDP endpoint")) {
				throw err;
			}
			throw new Error(
				`No desktop Chromium CDP endpoint is reachable at ${cdpUrl}. Browser secret injection requires a running desktop browser with remote debugging enabled (unavailable in headless mode).`,
			);
		} finally {
			clearTimeout(timer);
		}
	};

	const locatePage = (
		pages: readonly CdpPageTarget[],
		pageId: number | string,
		resolvedTargetId?: string,
	): CdpPageTarget | null => {
		if (pages.length === 0) return null;
		if (resolvedTargetId) {
			return pages.find(p => p.id === resolvedTargetId) ?? null;
		}
		const ref = parseInjectorPageRef(pageId);
		if (!ref) return null;
		if (ref.kind === "target") {
			return pages.find(p => p.id === ref.targetId) ?? null;
		}
		if (ref.kind === "numeric") {
			const exact = pages.find(p => p.id === String(ref.pageId));
			if (exact) return exact;
			if (ref.pageId >= 1 && ref.pageId <= pages.length) {
				return pages[ref.pageId - 1] ?? null;
			}
			return null;
		}
		return pages[0] ?? null;
	};

	const evalOverCdp = async (wsUrl: string, expression: string): Promise<{ ok: boolean; error?: string }> => {
		const ws = wsFactory(wsUrl);
		const result = Promise.withResolvers<{ ok: boolean; error?: string }>();
		const cmdId = 1;
		let settled = false;

		const finish = (outcome: { ok: boolean; error?: string }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
					ws.close();
				}
			} catch {
				// ignore socket close error
			}
			result.resolve(outcome);
		};

		const timer = setTimeout(() => {
			finish({ ok: false, error: "Timed out waiting for Chromium CDP Runtime.evaluate response." });
		}, wsTimeoutMs);
		timer.unref?.();

		ws.addEventListener("open", () => {
			try {
				ws.send(
					JSON.stringify({
						id: cmdId,
						method: "Runtime.evaluate",
						params: {
							expression,
							returnByValue: true,
							awaitPromise: false,
						},
					}),
				);
			} catch {
				finish({ ok: false, error: "Failed to send CDP Runtime.evaluate command." });
			}
		});

		ws.addEventListener("message", event => {
			if (settled) return;
			let rawText = "";
			if (typeof event.data === "string") {
				rawText = event.data;
			} else if (event.data instanceof ArrayBuffer) {
				rawText = new TextDecoder().decode(event.data);
			} else if (ArrayBuffer.isView(event.data)) {
				rawText = new TextDecoder().decode(event.data);
			}
			if (!rawText) return;
			let msg: unknown;
			try {
				msg = JSON.parse(rawText);
			} catch {
				return;
			}
			if (!isRecord(msg) || msg.id !== cmdId) return;
			if (isRecord(msg.error)) {
				const errMsg = typeof msg.error.message === "string" ? msg.error.message : "CDP command error.";
				finish({ ok: false, error: errMsg });
				return;
			}
			const resObj = isRecord(msg.result) ? msg.result : null;
			if (resObj && isRecord(resObj.exceptionDetails)) {
				finish({ ok: false, error: "Page script threw an exception during secret injection." });
				return;
			}
			const remoteVal = resObj && isRecord(resObj.result) ? resObj.result.value : undefined;
			if (isRecord(remoteVal)) {
				if (remoteVal.ok === true) {
					finish({ ok: true });
					return;
				}
				const detail = typeof remoteVal.error === "string" ? remoteVal.error : "Failed to fill target element.";
				finish({ ok: false, error: detail });
				return;
			}
			finish({ ok: false, error: "Unexpected response from Chromium CDP Runtime.evaluate." });
		});

		ws.addEventListener("error", () => {
			finish({ ok: false, error: "Chromium CDP WebSocket connection error." });
		});

		ws.addEventListener("close", () => {
			finish({ ok: false, error: "Chromium CDP WebSocket closed before completing secret injection." });
		});

		return result.promise;
	};

	const resolvePageTarget = async (
		pageId: number | string,
		botId?: string,
	): Promise<{ origin: string | null; targetId: string } | null> => {
		const pageRef = parseInjectorPageRef(pageId);
		if (!pageRef) {
			throw new Error(`Invalid browser page reference "${String(pageId)}".`);
		}
		if (shouldUseDockerContainer(botId)) {
			const res = await runContainerHelper(
				botId,
				{
					op: "resolve",
					cdpUrl,
					pageRef,
					httpTimeoutMs,
				},
				httpTimeoutMs + 3_000,
			);
			if (res.ok !== true) {
				if (res.code === "cdp_unreachable") {
					throw new Error(
						`No desktop Chromium CDP endpoint is reachable inside bot container (${cdpUrl}). Browser secret injection requires a desktop bot container with Chromium remote debugging enabled (unavailable in headless mode).`,
					);
				}
				const errMsg =
					typeof res.error === "string" && res.error
						? res.error
						: `Browser page ${pageId} not found in bot container Chromium.`;
				throw new Error(errMsg);
			}
			const targetId = typeof res.targetId === "string" ? res.targetId : "";
			const targetUrl = typeof res.url === "string" ? res.url : "";
			if (!targetId) {
				throw new Error(`Browser page ${pageId} returned no CDP targetId inside bot container.`);
			}
			return { origin: normalizeVaultOrigin(targetUrl), targetId };
		}

		const pages = await listPages();
		const target = locatePage(pages, pageId);
		if (!target) {
			throw new Error(`Browser page ${pageId} not found in desktop Chromium (${pages.length} open page(s)).`);
		}
		return { origin: normalizeVaultOrigin(target.url), targetId: target.id };
	};

	return {
		cdpUrl,
		bubble,
		resolvePageTarget,
		isProtected(pageId?: number | string, botId?: string, resolvedTargetId?: string): boolean {
			if (pageId !== undefined) {
				const key = bubbleKeyForPage(pageId, resolvedTargetId, botId);
				if (bubble.isProtected(key)) return true;
				if (resolvedTargetId) {
					const targetKey = bubbleKeyForPage(resolvedTargetId, resolvedTargetId, botId);
					if (bubble.isProtected(targetKey)) return true;
				}
				return false;
			}
			const cleanBot = botId?.trim();
			if (cleanBot) {
				const keys = protectedKeysByBot.get(cleanBot);
				if (!keys) return false;
				for (const key of keys) {
					if (bubble.isProtected(key)) return true;
				}
				return false;
			}
			return bubble.hasAnyProtected();
		},
		isBlockedCdpMethod(
			pageId: number | string,
			method: string,
			params?: Record<string, unknown>,
			currentUrl?: string,
			botId?: string,
			resolvedTargetId?: string,
		): boolean {
			const key = bubbleKeyForPage(pageId, resolvedTargetId, botId);
			if (bubble.isBlockedCdpMethod(key, method, params, currentUrl)) return true;
			if (resolvedTargetId) {
				const targetKey = bubbleKeyForPage(resolvedTargetId, resolvedTargetId, botId);
				if (bubble.isBlockedCdpMethod(targetKey, method, params, currentUrl)) return true;
			}
			return false;
		},
		onDidNavigate(
			pageId: number | string,
			newUrl: string,
			botId?: string,
			resolvedTargetId?: string,
		): { leaked: boolean; scrubbedUrl: string } {
			const key = bubbleKeyForPage(pageId, resolvedTargetId, botId);
			clearProtectionTimer(key);
			untrackBotBubbleKey(botId, key);
			const result = bubble.onDidNavigate(key, newUrl, retainRedactionMs);
			if (resolvedTargetId) {
				const targetKey = bubbleKeyForPage(resolvedTargetId, resolvedTargetId, botId);
				if (targetKey !== key) {
					clearProtectionTimer(targetKey);
					untrackBotBubbleKey(botId, targetKey);
					bubble.onDidNavigate(targetKey, newUrl, retainRedactionMs);
				}
			}
			return result;
		},
		clearBotProtection(botId: string): void {
			const cleanBot = botId.trim();
			if (!cleanBot) return;
			const keys = protectedKeysByBot.get(cleanBot);
			if (!keys) return;
			protectedKeysByBot.delete(cleanBot);
			for (const key of keys) {
				clearProtectionTimer(key);
				bubble.clearPage(key);
			}
		},
		async getPageOrigin(pageId: number | string, botId?: string): Promise<string | null> {
			const resolved = await resolvePageTarget(pageId, botId);
			return resolved ? resolved.origin : null;
		},
		async injectSecret(params): Promise<{ ok: boolean; error?: string }> {
			if (shouldUseDockerContainer(params.botId)) {
				const expectedOrigin = normalizeVaultOrigin(params.origin);
				if (!expectedOrigin) {
					return {
						ok: false,
						error: "Live page origin changed or does not match the verified allowed origin.",
					};
				}
				const pageRef = parseInjectorPageRef(params.pageId);
				if (!params.resolvedTargetId && !pageRef) {
					return { ok: false, error: `Invalid browser page reference "${String(params.pageId)}".` };
				}
				const bubbleKey = bubbleKeyForPage(params.pageId, params.resolvedTargetId, params.botId);
				const wasAlreadyProtected = bubble.isProtected(bubbleKey);
				bubble.enter(bubbleKey, {
					keyName: params.keyName,
					origin: expectedOrigin,
					secretValues: [params.value],
				});
				trackBotBubbleKey(params.botId, bubbleKey);
				let succeeded = false;
				try {
					const script = buildZeroPlaintextFillScript(params.selector, params.value, expectedOrigin);
					const res = await runContainerHelper(
						params.botId,
						{
							op: "inject",
							cdpUrl,
							pageRef,
							resolvedTargetId: params.resolvedTargetId ?? null,
							expectedOrigin,
							expression: script,
							httpTimeoutMs,
							wsTimeoutMs,
						},
						httpTimeoutMs + wsTimeoutMs + 3_000,
					);
					if (res.ok === true) {
						succeeded = true;
						return { ok: true };
					}
					if (res.code === "cdp_unreachable") {
						return {
							ok: false,
							error: `No desktop Chromium CDP endpoint is reachable inside bot container (${cdpUrl}). Browser secret injection requires a desktop bot container with Chromium remote debugging enabled (unavailable in headless mode).`,
						};
					}
					return {
						ok: false,
						error: typeof res.error === "string" && res.error ? res.error : "Browser secret injection failed.",
					};
				} catch (err) {
					return {
						ok: false,
						error: err instanceof Error ? err.message : "Browser secret injection failed inside bot container.",
					};
				} finally {
					// Keep active protection alive after a successful fill until navigation/teardown
					// (bounded by the fail-safe protectionTtlMs timer); release immediately on failed first fill.
					if (succeeded) {
						armProtectionTimer(bubbleKey, params.botId);
					} else if (!wasAlreadyProtected) {
						clearProtectionTimer(bubbleKey);
						bubble.clearPage(bubbleKey);
						untrackBotBubbleKey(params.botId, bubbleKey);
					}
				}
			}

			const pages = await listPages();
			const target = locatePage(pages, params.pageId, params.resolvedTargetId);
			if (!target) {
				return {
					ok: false,
					error: params.resolvedTargetId
						? `Pinned browser page target "${params.resolvedTargetId}" is no longer open in desktop Chromium (${pages.length} open page(s)).`
						: `Browser page ${params.pageId} not found in desktop Chromium (${pages.length} open page(s)).`,
				};
			}
			const expectedOrigin = normalizeVaultOrigin(params.origin);
			const liveOrigin = normalizeVaultOrigin(target.url);
			if (!expectedOrigin || !liveOrigin || liveOrigin !== expectedOrigin) {
				return {
					ok: false,
					error: "Live page origin changed or does not match the verified allowed origin.",
				};
			}
			if (!target.webSocketDebuggerUrl) {
				return {
					ok: false,
					error: `Browser page ${params.pageId} does not expose a CDP webSocketDebuggerUrl (another debugger may be attached).`,
				};
			}

			const bubbleKey = bubbleKeyForPage(params.pageId, target.id, params.botId);
			const wasAlreadyProtected = bubble.isProtected(bubbleKey);
			bubble.enter(bubbleKey, {
				keyName: params.keyName,
				origin: liveOrigin,
				secretValues: [params.value],
			});
			trackBotBubbleKey(params.botId, bubbleKey);
			let succeeded = false;
			try {
				const script = buildZeroPlaintextFillScript(params.selector, params.value, liveOrigin);
				const outcome = await evalOverCdp(target.webSocketDebuggerUrl, script);
				succeeded = outcome.ok;
				return outcome;
			} finally {
				// Keep active protection alive after a successful fill until navigation/teardown
				// (callers inspect `isProtected`/`isBlockedCdpMethod` and call `onDidNavigate` once navigation finishes,
				// with a fail-safe `protectionTtlMs` timer so global dynamicSecrets never leak permanently).
				if (succeeded) {
					armProtectionTimer(bubbleKey, params.botId);
				} else if (!wasAlreadyProtected) {
					clearProtectionTimer(bubbleKey);
					bubble.clearPage(bubbleKey);
					untrackBotBubbleKey(params.botId, bubbleKey);
				}
			}
		},
		dispose(): void {
			for (const timer of protectionTimers.values()) {
				clearTimeout(timer);
			}
			protectionTimers.clear();
			protectedKeysByBot.clear();
			bubble.dispose();
		},
	};
}
