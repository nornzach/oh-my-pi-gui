import * as path from "node:path";
import { type FSWatcher, watch } from "chokidar";
import type { BotFileWatch } from "../../shared/bot-protocol";

const IGNORED_PATH_RE = /(?:^|[/\\])(?:\.git|node_modules|dist|out|build|\.omp-cache|\.next|\.turbo)(?:[/\\]|$)/;
const DEFAULT_DEBOUNCE_MS = 1_500;
const MAX_BATCHED_EVENTS = 25;

interface ActiveWatch {
	config: BotFileWatch;
	watcher: FSWatcher;
	debounceTimer: NodeJS.Timeout | null;
	cooldownTimer: NodeJS.Timeout | null;
	pendingPaths: Set<string>;
	lastFiredAt: number;
}

export function globToRegex(pattern: string): RegExp | null {
	const trimmed = pattern
		.trim()
		.replaceAll("\\", "/")
		.replace(/^(?:\.\/|\/)+/, "")
		.slice(0, 200);
	if (!trimmed || trimmed === "*" || trimmed === "**/*") return null;
	// Collapse consecutive globstars and cap to prevent exponential backtracking (ReDoS, P1-5).
	const collapsed = trimmed.replace(/\*{2,}/g, "**").replace(/(?:\*\*\/)+/g, "**/");
	let globstarCount = 0;
	const escaped = collapsed
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*\//g, () => (++globstarCount <= 3 ? "___GLOBSTAR_DIR___" : "___STAR______SLASH___"))
		.replace(/\*\*/g, () => (++globstarCount <= 3 ? "___GLOBSTAR___" : "___STAR___"))
		.replace(/\*/g, "___STAR___")
		.replace(/\?/g, "___QMARK___")
		.replace(/\//g, "[/\\\\]")
		.replace(/___SLASH___/g, "[/\\\\]")
		.replace(/___STAR___/g, "[^/\\\\]*")
		.replace(/___QMARK___/g, "[^/\\\\]")
		.replace(/___GLOBSTAR_DIR___/g, "(?:.*[/\\\\])?")
		.replace(/___GLOBSTAR___/g, ".*");
	return new RegExp(`^${escaped}$`, "i");
}

/**
 * Local-mode file-system trigger watcher backed by `chokidar` (ECO-2).
 * Applies safety directory ignores, 1.5s debounce batching, and per-watch trailing cooldown.
 */
export class LocalBotFileWatcher {
	readonly #active = new Map<string, ActiveWatch>();
	readonly #onTrigger: (watchConfig: BotFileWatch, changedPaths: string[]) => void;
	readonly #debounceMs: number;
	#disposed = false;

	constructor(
		onTrigger: (watchConfig: BotFileWatch, changedPaths: string[]) => void,
		debounceMs = DEFAULT_DEBOUNCE_MS,
	) {
		this.#onTrigger = onTrigger;
		this.#debounceMs = Math.max(50, debounceMs);
	}

	sync(watches: readonly BotFileWatch[]): void {
		if (this.#disposed) return;
		const desired = new Map(watches.filter(w => w.enabled).map(w => [w.id, w]));

		for (const [id, entry] of [...this.#active.entries()]) {
			const next = desired.get(id);
			if (
				!next ||
				next.watchPath !== entry.config.watchPath ||
				next.glob !== entry.config.glob ||
				next.cooldownSec !== entry.config.cooldownSec
			) {
				this.#stopOne(id);
			} else {
				entry.config = next;
			}
		}

		for (const [id, config] of desired) {
			if (!this.#active.has(id)) {
				this.#startOne(config);
			}
		}
	}

	dispose(): void {
		this.#disposed = true;
		for (const id of [...this.#active.keys()]) {
			this.#stopOne(id);
		}
	}

	#startOne(config: BotFileWatch): void {
		const targetPath = config.watchPath.trim();
		if (!targetPath) return;
		const matcher = globToRegex(config.glob);
		const isIgnoredRelPath = (filePath: string): boolean => {
			const rel = path.relative(targetPath, filePath);
			if (!rel) return false;
			return IGNORED_PATH_RE.test(rel);
		};
		try {
			const watcher = watch(targetPath, {
				ignoreInitial: true,
				persistent: false,
				followSymlinks: false,
				depth: 6,
				ignored: isIgnoredRelPath,
			});
			const entry: ActiveWatch = {
				config,
				watcher,
				debounceTimer: null,
				cooldownTimer: null,
				pendingPaths: new Set(),
				lastFiredAt: config.lastFiredAt ?? 0,
			};
			const onFsEvent = (filePath: string) => {
				if (this.#disposed || this.#active.get(config.id) !== entry) return;
				if (isIgnoredRelPath(filePath)) return;
				const relPath = path.relative(targetPath, filePath).replaceAll("\\", "/");
				if (matcher) {
					if (!relPath || relPath.startsWith("..") || path.isAbsolute(relPath)) return;
					if (!matcher.test(relPath)) return;
				}
				if (entry.pendingPaths.size < MAX_BATCHED_EVENTS) {
					entry.pendingPaths.add(filePath);
				}
				if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
				entry.debounceTimer = setTimeout(() => {
					entry.debounceTimer = null;
					this.#flush(config.id);
				}, this.#debounceMs);
				entry.debounceTimer.unref?.();
			};
			watcher.on("add", onFsEvent);
			watcher.on("change", onFsEvent);
			watcher.on("unlink", onFsEvent);
			watcher.on("error", () => {
				// Prevent unhandled EventEmitter errors on inaccessible paths.
			});
			this.#active.set(config.id, entry);
		} catch {
			// Ignore unwatchable paths without crashing runtime.
		}
	}

	#flush(id: string): void {
		const entry = this.#active.get(id);
		if (!entry || this.#disposed || entry.pendingPaths.size === 0) return;
		const now = Date.now();
		const cooldownMs = Math.max(5, entry.config.cooldownSec) * 1000;
		const elapsed = now - entry.lastFiredAt;
		if (elapsed < cooldownMs) {
			// Retain pendingPaths and arm a trailing cooldown timer instead of silently dropping events (#13).
			if (!entry.cooldownTimer) {
				entry.cooldownTimer = setTimeout(
					() => {
						entry.cooldownTimer = null;
						this.#flush(id);
					},
					Math.max(50, cooldownMs - elapsed),
				);
				entry.cooldownTimer.unref?.();
			}
			return;
		}
		if (entry.cooldownTimer) {
			clearTimeout(entry.cooldownTimer);
			entry.cooldownTimer = null;
		}
		const changedPaths = [...entry.pendingPaths];
		entry.pendingPaths.clear();
		entry.lastFiredAt = now;
		try {
			this.#onTrigger(entry.config, changedPaths);
		} catch {
			// isolate trigger callback errors inside timer context
		}
	}

	#stopOne(id: string): void {
		const entry = this.#active.get(id);
		if (!entry) return;
		this.#active.delete(id);
		if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
		if (entry.cooldownTimer) clearTimeout(entry.cooldownTimer);
		entry.watcher.removeAllListeners("add");
		entry.watcher.removeAllListeners("change");
		entry.watcher.removeAllListeners("unlink");
		void entry.watcher.close().catch(() => {});
	}
}
