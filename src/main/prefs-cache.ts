/**
 * In-memory preference & state store cache wrapping `electron-store` JSON files.
 *
 * Eliminates synchronous `fs.readFileSync` on every `.get()` and synchronous
 * `atomically` `fsyncSync` stalls on every `.set()` by:
 * - Loading the JSON file once lazily on first access (0 ms O(1) cached reads).
 * - Skipping no-op writes via `isDeepStrictEqual`.
 * - Coalescing mutations into a 150 ms debounced async atomic write
 *   (`mkdir` + `writeFile(tmp)` + `rename(tmp, target)`).
 * - Exposing `flushSync()` / `flushAllPrefsCachesSync()` for app quit durability.
 */

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import Store from "electron-store";

const DEFAULT_DEBOUNCE_MS = 150;
const MAX_TRANSIENT_RETRIES = 5;
const DEFAULT_RETRY_BASE_DELAY_MS = 50;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

function isTransientFsError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) return false;
	const code = (error as { code?: unknown }).code;
	return code === "EPERM" || code === "EBUSY";
}

let tmpCounter = 0;

export interface PrefsCacheStoreLike<T extends Record<string, unknown> = Record<string, unknown>> {
	readonly path?: string;
	readonly store?: T;
	get?: (key: string) => unknown;
	set?: (key: string, value: unknown) => void;
	delete?: (key: string) => void;
}

export interface MainPrefsCacheOptions {
	/** Debounce delay in milliseconds before flushing async to disk (default: 150 ms). */
	debounceMs?: number;
	/** Explicit disk file path override (useful in unit tests without `electron-store`). */
	filePath?: string;
	/** Base backoff delay (ms) for transient `EPERM`/`EBUSY` write retries (default: 50 ms). */
	retryBaseDelayMs?: number;
	/** Optional test seam overriding async temp-file writes. */
	writeFile?: (filePath: string, data: string, encoding: BufferEncoding) => Promise<void>;
	/** Optional test seam overriding synchronous atomic rename. */
	renameSync?: (oldPath: string, newPath: string) => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneValue<V>(value: V): V {
	if (value === null || typeof value !== "object") return value;
	return structuredClone(value);
}

/**
 * Split a dot-notation property path (matching `electron-store` / `dot-prop`
 * semantics, including `\.` escapes). Returns `null` when any segment targets
 * a prototype-pollution key.
 */
function splitDotPath(key: string): string[] | null {
	if (!key.includes(".") && !key.includes("\\")) {
		return FORBIDDEN_KEYS.has(key) ? null : [key];
	}
	const parts: string[] = [];
	let current = "";
	for (let i = 0; i < key.length; i++) {
		const ch = key[i]!;
		if (ch === "\\" && i + 1 < key.length && (key[i + 1] === "." || key[i + 1] === "\\")) {
			current += key[++i];
		} else if (ch === ".") {
			if (FORBIDDEN_KEYS.has(current)) return null;
			parts.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	if (FORBIDDEN_KEYS.has(current)) return null;
	parts.push(current);
	return parts;
}

function getAtPath(root: Record<string, unknown>, segments: readonly string[]): { found: boolean; value: unknown } {
	let cursor: unknown = root;
	for (let i = 0; i < segments.length; i++) {
		if (!isPlainRecord(cursor)) return { found: false, value: undefined };
		const segment = segments[i]!;
		if (!Object.hasOwn(cursor, segment)) return { found: false, value: undefined };
		cursor = cursor[segment];
	}
	return { found: true, value: cursor };
}

function setAtPath(root: Record<string, unknown>, segments: readonly string[], value: unknown): void {
	let cursor: Record<string, unknown> = root;
	for (let i = 0; i < segments.length - 1; i++) {
		const segment = segments[i]!;
		const next = Object.hasOwn(cursor, segment) ? cursor[segment] : undefined;
		if (isPlainRecord(next)) {
			cursor = next;
		} else {
			const created: Record<string, unknown> = {};
			cursor[segment] = created;
			cursor = created;
		}
	}
	cursor[segments[segments.length - 1]!] = value;
}

function deleteAtPath(root: Record<string, unknown>, segments: readonly string[]): boolean {
	let cursor: Record<string, unknown> = root;
	for (let i = 0; i < segments.length - 1; i++) {
		const segment = segments[i]!;
		const next = Object.hasOwn(cursor, segment) ? cursor[segment] : undefined;
		if (!isPlainRecord(next)) return false;
		cursor = next;
	}
	const leaf = segments[segments.length - 1]!;
	if (!Object.hasOwn(cursor, leaf)) return false;
	delete cursor[leaf];
	return true;
}

export class MainPrefsCache<T extends Record<string, unknown> = Record<string, unknown>> {
	readonly #backingStore: PrefsCacheStoreLike<T> | null;
	readonly #filePath: string | null;
	readonly #debounceMs: number;
	readonly #retryBaseDelayMs: number;
	readonly #writeFile: (filePath: string, data: string, encoding: BufferEncoding) => Promise<void>;
	readonly #renameSync: (oldPath: string, newPath: string) => void;
	#data: Record<string, unknown> = {};
	#loaded = false;
	#dirty = false;
	#revision = 0;
	#flushedRevision = 0;
	/** Monotonic epoch bumped by `flushSync()` / `reloadFromDisk()` so stale async writes never overwrite newer state. */
	#syncEpoch = 0;
	#flushTimer: NodeJS.Timeout | null = null;
	#retryTimer: NodeJS.Timeout | null = null;
	#retryAttempts = 0;
	#writePromise: Promise<void> | null = null;

	constructor(source: PrefsCacheStoreLike<T> | string, options?: MainPrefsCacheOptions) {
		if (typeof source === "string") {
			this.#backingStore = null;
			this.#filePath = options?.filePath ?? source;
		} else {
			this.#backingStore = source;
			this.#filePath =
				options?.filePath ?? (typeof source.path === "string" && source.path.length > 0 ? source.path : null);
		}
		this.#debounceMs = Math.max(0, options?.debounceMs ?? DEFAULT_DEBOUNCE_MS);
		this.#retryBaseDelayMs = Math.max(1, options?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
		this.#writeFile = options?.writeFile ?? ((target, data, encoding) => fsp.writeFile(target, data, encoding));
		this.#renameSync = options?.renameSync ?? ((from, to) => fs.renameSync(from, to));
	}

	get path(): string | null {
		return this.#filePath;
	}

	get store(): T {
		this.#ensureLoaded();
		return cloneValue(this.#data) as T;
	}

	get<K extends keyof T & string>(key: K): T[K];
	get<K extends keyof T & string>(key: K, defaultValue: NonNullable<T[K]>): NonNullable<T[K]>;
	get(key: string): unknown;
	get<V>(key: string, defaultValue: V): V;
	get(key: string, defaultValue?: unknown): unknown {
		this.#ensureLoaded();
		const segments = splitDotPath(key);
		if (!segments) return defaultValue;
		const { found, value } = getAtPath(this.#data, segments);
		if (!found || value === undefined) return defaultValue;
		return cloneValue(value);
	}

	has(key: string): boolean {
		this.#ensureLoaded();
		const segments = splitDotPath(key);
		if (!segments) return false;
		return getAtPath(this.#data, segments).found;
	}

	set<K extends keyof T & string>(key: K, value: T[K]): void;
	set(key: string, value: unknown): void;
	set(key: string, value: unknown): void {
		if (value === undefined) {
			throw new TypeError("Use `delete()` to clear values");
		}
		this.#ensureLoaded();
		const segments = splitDotPath(key);
		if (!segments) return;
		const current = getAtPath(this.#data, segments);
		if (current.found && isDeepStrictEqual(current.value, value)) return;

		const cloned = cloneValue(value);
		setAtPath(this.#data, segments, cloned);
		if (this.#filePath === null) {
			this.#backingStore?.set?.(key, cloned);
			return;
		}
		this.#markDirty();
	}

	delete(key: string): void {
		this.#ensureLoaded();
		const segments = splitDotPath(key);
		if (!segments) return;
		if (!deleteAtPath(this.#data, segments)) return;
		if (this.#filePath === null) {
			this.#backingStore?.delete?.(key);
			return;
		}
		this.#markDirty();
	}

	/** Flush any pending mutations asynchronously right now and await completion. */
	async flush(): Promise<void> {
		if (this.#flushTimer !== null) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = null;
		}
		this.#clearRetryTimer();
		this.#retryAttempts = 0;
		if (!this.#dirty || this.#filePath === null) {
			if (this.#writePromise) await this.#writePromise;
			return;
		}
		await this.#triggerAsyncFlush();
	}

	/**
	 * Synchronously persist any pending dirty snapshot using atomic write + rename
	 * (no `fsyncSync`). Safe to call during app teardown / quit so zero preference
	 * edits are lost.
	 */
	flushSync(): void {
		if (this.#flushTimer !== null) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = null;
		}
		this.#clearRetryTimer();
		this.#retryAttempts = 0;
		if (!this.#dirty || this.#filePath === null) return;
		const filePath = this.#filePath;
		const targetRevision = this.#revision;
		this.#syncEpoch++;
		const payload = `${JSON.stringify(this.#data, null, "\t")}\n`;
		const tmp = `${filePath}.tmp-${process.pid}-${++tmpCounter}`;
		try {
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(tmp, payload, "utf8");
			this.#renameSync(tmp, filePath);
			this.#flushedRevision = targetRevision;
			this.#dirty = false;
		} catch (error) {
			try {
				fs.rmSync(tmp, { force: true });
			} catch {
				// Best-effort temp cleanup.
			}
			console.error(`[prefs-cache] flushSync failed for ${filePath}:`, error);
		}
	}

	/** Drop the in-memory snapshot and reload fresh contents from disk. */
	reloadFromDisk(): void {
		if (this.#flushTimer !== null) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = null;
		}
		this.#clearRetryTimer();
		this.#retryAttempts = 0;
		this.#syncEpoch++;
		this.#dirty = false;
		this.#loaded = false;
		this.#ensureLoaded();
	}

	#ensureLoaded(): void {
		if (this.#loaded) return;
		this.#loaded = true;
		if (this.#filePath !== null) {
			try {
				const raw = fs.readFileSync(this.#filePath, "utf8");
				const parsed: unknown = JSON.parse(raw);
				this.#data = isPlainRecord(parsed) ? parsed : {};
			} catch {
				this.#data = {};
			}
			return;
		}
		const backing = this.#backingStore?.store;
		this.#data = isPlainRecord(backing) ? cloneValue(backing) : {};
	}

	#clearRetryTimer(): void {
		if (this.#retryTimer !== null) {
			clearTimeout(this.#retryTimer);
			this.#retryTimer = null;
		}
	}

	#markDirty(): void {
		this.#revision++;
		this.#dirty = true;
		this.#clearRetryTimer();
		this.#retryAttempts = 0;
		if (this.#flushTimer !== null) {
			clearTimeout(this.#flushTimer);
		}
		this.#flushTimer = setTimeout(() => {
			this.#flushTimer = null;
			void this.#triggerAsyncFlush();
		}, this.#debounceMs);
		this.#flushTimer.unref?.();
	}

	#triggerAsyncFlush(): Promise<void> {
		if (this.#writePromise) return this.#writePromise;
		const promise = this.#drainAsyncWrites().finally(() => {
			if (this.#writePromise === promise) {
				this.#writePromise = null;
			}
		});
		this.#writePromise = promise;
		return promise;
	}

	async #drainAsyncWrites(): Promise<void> {
		const filePath = this.#filePath;
		if (filePath === null) {
			this.#dirty = false;
			return;
		}
		while (this.#dirty && this.#flushedRevision < this.#revision) {
			const targetRevision = this.#revision;
			const epoch = this.#syncEpoch;
			const payload = `${JSON.stringify(this.#data, null, "\t")}\n`;
			const tmp = `${filePath}.tmp-${process.pid}-${++tmpCounter}`;
			try {
				await fsp.mkdir(path.dirname(filePath), { recursive: true });
				await this.#writeFile(tmp, payload, "utf8");
				// A synchronous flush or reload superseded this snapshot while writeFile was in flight.
				if (this.#syncEpoch !== epoch) {
					await fsp.rm(tmp, { force: true }).catch(() => {});
					continue;
				}
				// Perform the final swap synchronously right after the epoch guard so no
				// libuv-vs-main-thread race can land a stale rename after `flushSync()` /
				// `reloadFromDisk()`.
				this.#renameSync(tmp, filePath);
				this.#retryAttempts = 0;
				this.#flushedRevision = Math.max(this.#flushedRevision, targetRevision);
				if (this.#flushedRevision >= this.#revision) {
					this.#dirty = false;
				}
			} catch (error) {
				await fsp.rm(tmp, { force: true }).catch(() => {});
				if (this.#syncEpoch !== epoch) {
					continue;
				}
				if (isTransientFsError(error) && this.#retryAttempts < MAX_TRANSIENT_RETRIES) {
					this.#retryAttempts++;
					this.#dirty = true;
					const delayMs = this.#retryBaseDelayMs * 2 ** (this.#retryAttempts - 1);
					this.#clearRetryTimer();
					this.#retryTimer = setTimeout(() => {
						this.#retryTimer = null;
						if (this.#dirty) void this.#triggerAsyncFlush();
					}, delayMs);
					this.#retryTimer.unref?.();
					console.warn(
						`[prefs-cache] transient write error (${(error as NodeJS.ErrnoException).code}) for ${filePath}; retrying in ${delayMs}ms (attempt ${this.#retryAttempts}/${MAX_TRANSIENT_RETRIES})`,
					);
					break;
				}
				console.error(`[prefs-cache] async write failed for ${filePath}:`, error);
				break;
			}
		}
	}
}

const sharedCaches = new Map<string, MainPrefsCache<Record<string, unknown>>>();

function envFingerprint(): string {
	// Outside Electron (unit tests), electron-store/conf resolves paths from HOME/XDG/APPDATA.
	// Inside Electron these stay constant and electron-store resolves via app.getPath("userData").
	return [
		process.env.HOME ?? "",
		process.env.XDG_CONFIG_HOME ?? "",
		process.env.APPDATA ?? "",
		process.env.USERPROFILE ?? "",
	].join("\0");
}

/**
 * Shared singleton `MainPrefsCache` for a named `electron-store` file (e.g.
 * `"prefs"`, `"window-state"`, `"keyboard-layout"`). All main-process modules
 * referencing the same store name share one coherent in-memory cache so writes
 * in `ipc.ts` are immediately visible to `index.ts`, `sidecar.ts`, `shortcuts.ts`,
 * and `i18n.ts` without touching disk.
 */
export function getSharedStoreCache<T extends Record<string, unknown> = Record<string, unknown>>(
	name: string,
	options?: MainPrefsCacheOptions,
): MainPrefsCache<T> {
	const key = `${name}\0${envFingerprint()}`;
	const existing = sharedCaches.get(key);
	if (existing) return existing as MainPrefsCache<T>;
	// Pre-typed variable bypasses electron-store's Options excess-property check
	// so `projectName` passes through to `conf` in non-Electron test environments
	// while Electron's own `userData` cwd still wins in the real app.
	const storeOptions = { name, projectName: "omp-gui" };
	const store = new Store<T>(storeOptions);
	const cache = new MainPrefsCache<T>(store as unknown as PrefsCacheStoreLike<T>, options);
	sharedCaches.set(key, cache as unknown as MainPrefsCache<Record<string, unknown>>);
	return cache;
}

/** Shared singleton cache for the main `"prefs"` store (`prefs.json`). */
export function getPrefsCache<T extends Record<string, unknown> = Record<string, unknown>>(): MainPrefsCache<T> {
	return getSharedStoreCache<T>("prefs");
}

/** Synchronously flush every shared main-process prefs/state cache (called on quit/teardown). */
export function flushAllPrefsCachesSync(): void {
	for (const cache of sharedCaches.values()) {
		cache.flushSync();
	}
}

/** Clear shared cache registry (for tests). */
export function resetSharedStoreCachesForTest(): void {
	for (const cache of sharedCaches.values()) {
		cache.flushSync();
	}
	sharedCaches.clear();
}
