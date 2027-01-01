export type BotResourceLockKind = "workspace" | "browser";

export interface BotResourceLockHolder {
	id: string;
	kind: BotResourceLockKind;
	target: string;
	botId: string;
	botName: string;
	runId: string;
	acquiredAt: number;
}

export interface AcquireResourceLockOptions {
	kind: BotResourceLockKind;
	target: string;
	botId: string;
	botName: string;
	runId: string;
	onWait?: (holder: BotResourceLockHolder) => void;
	isCancelled?: () => boolean;
	timeoutMs?: number;
}

/**
 * Normalizes a lock target path or profile name for deterministic overlap comparison.
 */
export function normalizeResourceTarget(kind: BotResourceLockKind, rawTarget: string): string {
	const trimmed = rawTarget.trim();
	if (kind === "browser") {
		return trimmed.toLowerCase() || "default";
	}
	if (!trimmed) return "/";
	let normalized = trimmed.replaceAll("\\", "/").replace(/\/+/g, "/");
	// Normalize bare Windows drive roots (`C:` -> `c:/`) and drive-letter casing (`C:/Repo` -> `c:/Repo`).
	if (/^[A-Za-z]:$/.test(normalized)) {
		normalized = `${normalized[0]!.toLowerCase()}:/`;
	} else if (/^[A-Za-z]:\//.test(normalized)) {
		normalized = `${normalized[0]!.toLowerCase()}${normalized.slice(1)}`;
	}
	// Resolve `.` and `..` segments cleanly
	const isAbsUnix = normalized.startsWith("/");
	const driveMatch = /^([a-z]:)\//.exec(normalized);
	const prefix = driveMatch ? `${driveMatch[1]}/` : isAbsUnix ? "/" : "";
	const rest = prefix ? normalized.slice(prefix.length) : normalized;
	const parts: string[] = [];
	for (const seg of rest.split("/")) {
		if (!seg || seg === ".") continue;
		if (seg === "..") {
			if (parts.length > 0 && parts[parts.length - 1] !== "..") {
				parts.pop();
			} else if (!prefix) {
				parts.push("..");
			}
			continue;
		}
		parts.push(seg);
	}
	if (parts.length === 0) return prefix || ".";
	return `${prefix}${parts.join("/")}`;
}

function isNonEscapingRelativePath(normPath: string): boolean {
	if (!normPath || normPath === ".") return false;
	if (normPath.startsWith("/") || /^[a-z]:\//.test(normPath)) return false;
	return normPath !== ".." && !normPath.startsWith("../");
}

/**
 * Returns true when two normalized lock targets conflict:
 * - `"workspace"`: identical path OR ancestor/descendant directory overlap
 *   (`/repo` conflicts with `/repo/packages/gui`, `.` conflicts with `./sub`,
 *   `C:` conflicts with `c:/repo`, but `/repo` does NOT conflict with `/repo-other`).
 * - `"browser"`: identical browser profile key.
 */
export function resourceTargetsOverlap(kind: BotResourceLockKind, rawA: string, rawB: string): boolean {
	const a = normalizeResourceTarget(kind, rawA);
	const b = normalizeResourceTarget(kind, rawB);
	if (a === b) return true;
	if (kind !== "workspace") return false;
	if ((a === "." && isNonEscapingRelativePath(b)) || (b === "." && isNonEscapingRelativePath(a))) {
		return true;
	}
	const aWithSlash = a.endsWith("/") ? a : `${a}/`;
	const bWithSlash = b.endsWith("/") ? b : `${b}/`;
	return a.startsWith(bWithSlash) || b.startsWith(aWithSlash);
}

interface PendingLockWaiter {
	id: string;
	kind: BotResourceLockKind;
	target: string;
	botId: string;
	botName: string;
	runId: string;
	resolve: (release: () => void) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout | null;
}

/**
 * Global cross-bot / cross-group FIFO mutex manager for shared workspace directories
 * and browser profiles. Prevents concurrent bots from clobbering the same git worktree
 * or browser session while guaranteeing deadlock-free release on completion/cancel/crash.
 */
export class BotResourceLockManager {
	#seq = 0;
	readonly #active = new Map<string, BotResourceLockHolder>();
	readonly #waiters: PendingLockWaiter[] = [];

	listActiveLocks(): BotResourceLockHolder[] {
		return [...this.#active.values()];
	}

	findConflict(kind: BotResourceLockKind, target: string, excludeRunId?: string): BotResourceLockHolder | null {
		const norm = normalizeResourceTarget(kind, target);
		for (const holder of this.#active.values()) {
			if (excludeRunId && holder.runId === excludeRunId) continue;
			if (holder.kind === kind && resourceTargetsOverlap(kind, holder.target, norm)) {
				return holder;
			}
		}
		return null;
	}

	async acquire(options: AcquireResourceLockOptions): Promise<() => void> {
		if (options.isCancelled?.()) {
			throw new Error("Run cancelled while waiting for resource lock.");
		}
		const normTarget = normalizeResourceTarget(options.kind, options.target);
		const conflict = this.findConflict(options.kind, normTarget, options.runId);
		if (!conflict && !this.#hasEarlierConflictingWaiter(options.kind, normTarget, options.runId)) {
			return this.#grant(options.kind, normTarget, options.botId, options.botName, options.runId);
		}

		if (conflict) {
			options.onWait?.(conflict);
		}

		const deferred = Promise.withResolvers<() => void>();
		const waiterId = `wait-${++this.#seq}`;
		const waiter: PendingLockWaiter = {
			id: waiterId,
			kind: options.kind,
			target: normTarget,
			botId: options.botId,
			botName: options.botName,
			runId: options.runId,
			resolve: deferred.resolve,
			reject: deferred.reject,
			timer: null,
		};

		if (options.timeoutMs && options.timeoutMs > 0) {
			waiter.timer = setTimeout(() => {
				const idx = this.#waiters.indexOf(waiter);
				if (idx >= 0) {
					this.#waiters.splice(idx, 1);
					waiter.reject(new Error(`Timed out waiting for ${options.kind} lock on "${normTarget}".`));
					this.#pumpWaiters();
				}
			}, options.timeoutMs);
			waiter.timer.unref?.();
		}

		this.#waiters.push(waiter);
		return await deferred.promise;
	}

	/** Cancels any queued waiters and releases all active locks held by a specific runId. */
	releaseRun(runId: string): number {
		let released = 0;
		let removedWaiters = 0;
		for (let i = this.#waiters.length - 1; i >= 0; i -= 1) {
			const w = this.#waiters[i]!;
			if (w.runId === runId) {
				if (w.timer) clearTimeout(w.timer);
				this.#waiters.splice(i, 1);
				removedWaiters += 1;
				w.reject(new Error("Run cancelled while waiting for resource lock."));
			}
		}
		for (const [id, holder] of [...this.#active.entries()]) {
			if (holder.runId === runId) {
				this.#active.delete(id);
				released += 1;
			}
		}
		if (released > 0 || removedWaiters > 0) {
			this.#pumpWaiters();
		}
		return released;
	}

	dispose(): void {
		for (const w of this.#waiters.splice(0)) {
			if (w.timer) clearTimeout(w.timer);
			w.reject(new Error("Resource lock manager disposed."));
		}
		this.#active.clear();
	}

	#hasEarlierConflictingWaiter(kind: BotResourceLockKind, normTarget: string, runId: string): boolean {
		for (const waiter of this.#waiters) {
			if (waiter.runId === runId) continue;
			if (waiter.kind === kind && resourceTargetsOverlap(kind, waiter.target, normTarget)) {
				return true;
			}
		}
		return false;
	}

	#grant(kind: BotResourceLockKind, normTarget: string, botId: string, botName: string, runId: string): () => void {
		const id = `lock-${++this.#seq}`;
		const holder: BotResourceLockHolder = {
			id,
			kind,
			target: normTarget,
			botId,
			botName,
			runId,
			acquiredAt: Date.now(),
		};
		this.#active.set(id, holder);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (this.#active.delete(id)) {
				this.#pumpWaiters();
			}
		};
	}

	#pumpWaiters(): void {
		// Strict FIFO fairness per conflicting resource group while allowing non-overlapping waiters to proceed!
		const blockedLater: Array<{ kind: BotResourceLockKind; target: string }> = [];
		let idx = 0;
		while (idx < this.#waiters.length) {
			const w = this.#waiters[idx]!;
			const conflictsActive = Boolean(this.findConflict(w.kind, w.target, w.runId));
			const conflictsEarlierBlocked = blockedLater.some(
				b => b.kind === w.kind && resourceTargetsOverlap(w.kind, b.target, w.target),
			);
			if (!conflictsActive && !conflictsEarlierBlocked) {
				this.#waiters.splice(idx, 1);
				if (w.timer) clearTimeout(w.timer);
				const release = this.#grant(w.kind, w.target, w.botId, w.botName, w.runId);
				w.resolve(release);
				continue;
			}
			blockedLater.push({ kind: w.kind, target: w.target });
			idx += 1;
		}
	}
}
