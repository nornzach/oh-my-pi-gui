/**
 * Watches what omp learns outside any one window: auto-learned skills
 * (~/.omp/agent/managed-skills) and per-project memory
 * (~/.omp/agent/memories). Either can change from a background capture or
 * another omp process, so the renderer is told instead of polling. Bursts
 * (a consolidation rewrites several files) collapse into one notice.
 */
import { watch as fsWatch, lstatSync, type FSWatcher as NodeFSWatcher, readdirSync } from "node:fs";
import * as path from "node:path";
import { type FSWatcher as ChokidarWatcher, watch as chokidarWatch } from "chokidar";
import type { IpcMemoryChange } from "../shared/ipc-types";
import { agentDir } from "./agent-paths";

const SETTLE_MS = 400;
/** macOS FSEvents can replay events from just before `fs.watch` started. */
const DARWIN_STARTUP_REPLAY_WINDOW_MS = 500;

export interface MemoryWatcherTestHooks {
	watchFn?: typeof fsWatch;
	lstatSyncFn?: typeof lstatSync;
	platform?: NodeJS.Platform;
}

type WatchedTargetMatch = { kind: "skills" } | { kind: "memory"; root: string };

export class MemoryWatcher {
	readonly #root: string;
	readonly #skillsDir: string;
	readonly #memoriesDir: string;
	readonly #settleMs: number;
	readonly #watchFn: typeof fsWatch;
	readonly #lstatSyncFn: typeof lstatSync;
	readonly #platform: NodeJS.Platform;
	#chokidarWatcher: ChokidarWatcher | null = null;
	#nativeWatcher: NodeFSWatcher | null = null;
	#startedAtMs = 0;
	#timer: NodeJS.Timeout | null = null;
	#skills = false;
	#memoryRoots = new Set<string>();

	onChange: ((change: IpcMemoryChange) => void) | null = null;
	onError: ((error: unknown) => void) | null = null;

	constructor(root: string = agentDir(), settleMs: number = SETTLE_MS, testHooks?: MemoryWatcherTestHooks) {
		this.#root = path.resolve(root);
		this.#skillsDir = path.resolve(this.#root, "managed-skills");
		this.#memoriesDir = path.resolve(this.#root, "memories");
		this.#settleMs = settleMs;
		this.#watchFn = testHooks?.watchFn ?? fsWatch;
		this.#lstatSyncFn = testHooks?.lstatSyncFn ?? lstatSync;
		this.#platform = testHooks?.platform ?? process.platform;
	}

	start(): void {
		if (this.#nativeWatcher || this.#chokidarWatcher) return;
		this.#startedAtMs = Date.now();
		// Prefer a single native recursive handle on macOS/Windows and filter in JS
		// so managed-skills + memories never open a handle per subdirectory/file.
		// Fall back to chokidar when either target root is a symlink (native recursive
		// `fs.watch` on the parent directory does not follow symlinked subdirectories).
		if ((this.#platform === "darwin" || this.#platform === "win32") && !this.#hasSymlinkedTarget()) {
			try {
				const nativeWatcher = this.#watchFn(
					this.#root,
					{ persistent: true, recursive: true },
					(_eventType, filename) => {
						if (this.#nativeWatcher !== nativeWatcher) return;
						if (!filename) {
							this.#noteFallbackRefresh();
							return;
						}
						const fullPath = path.resolve(this.#root, filename);
						// Check `#skillsDir`/`#memoriesDir` containment BEFORE any `lstatSync`
						// so unrelated `~/.omp/agent` files are never stat'ed during startup replay.
						const match = this.#classifyPath(fullPath);
						if (!match) return;
						// Ignore macOS FSEvents startup replay for entries untouched since `start()`,
						// as well as bare directory events on the managed-skills root itself.
						if (this.#platform === "darwin" && Date.now() - this.#startedAtMs < DARWIN_STARTUP_REPLAY_WINDOW_MS) {
							try {
								const info = this.#lstatSyncFn(fullPath);
								const mtimeFloor = Math.floor(info.mtimeMs);
								if (mtimeFloor < this.#startedAtMs) return;
								if (info.isDirectory() && mtimeFloor <= this.#startedAtMs) return;
								if (fullPath === this.#skillsDir && info.isDirectory()) return;
							} catch {
								// Entry was removed after start — let `#record()` report the change.
							}
						} else if (fullPath === this.#skillsDir) {
							try {
								if (this.#lstatSyncFn(fullPath).isDirectory()) return;
							} catch {
								// Removed directory — report change.
							}
						}
						this.#record(match);
					},
				);
				this.#startedAtMs = Date.now();
				nativeWatcher.on("error", error => {
					if (this.#nativeWatcher !== nativeWatcher) return;
					this.onError?.(error);
				});
				this.#nativeWatcher = nativeWatcher;
				return;
			} catch {
				// Root directory missing or FS lacks recursive watch — fall back to chokidar.
			}
		}
		// Chokidar watches a missing or symlinked folder directly and picks it up once created.
		const watcher = chokidarWatch([this.#skillsDir, this.#memoriesDir], { ignoreInitial: true, depth: 3 });
		this.#chokidarWatcher = watcher;
		watcher.on("all", (_event, targetPath) => {
			if (this.#chokidarWatcher !== watcher) return;
			this.#note(targetPath);
		});
		watcher.on("error", error => {
			if (this.#chokidarWatcher !== watcher) return;
			this.onError?.(error);
		});
	}

	stop(): void {
		const nativeWatcher = this.#nativeWatcher;
		this.#nativeWatcher = null;
		nativeWatcher?.close();
		const chokidarWatcher = this.#chokidarWatcher;
		this.#chokidarWatcher = null;
		void chokidarWatcher?.close().catch(() => {});
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = null;
		this.#skills = false;
		this.#memoryRoots.clear();
	}

	#hasSymlinkedTarget(): boolean {
		for (const dir of [this.#skillsDir, this.#memoriesDir]) {
			try {
				if (this.#lstatSyncFn(dir).isSymbolicLink()) return true;
			} catch {
				// Target does not exist yet — not a symlink.
			}
		}
		return false;
	}

	#classifyPath(resolved: string): WatchedTargetMatch | null {
		if (resolved === this.#skillsDir || resolved.startsWith(this.#skillsDir + path.sep)) {
			return { kind: "skills" };
		}
		const rel = path.relative(this.#memoriesDir, resolved);
		if (rel && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)) {
			const root = rel.split(path.sep)[0];
			if (root) return { kind: "memory", root };
		}
		return null;
	}

	#note(targetPath: string): void {
		const match = this.#classifyPath(path.resolve(targetPath));
		if (!match) return;
		this.#record(match);
	}

	#record(match: WatchedTargetMatch): void {
		if (match.kind === "skills") {
			this.#skills = true;
		} else {
			this.#memoryRoots.add(match.root);
		}
		this.#scheduleFlush();
	}

	/** Emit a conservative fallback refresh when native `fs.watch` omits `filename`. */
	#noteFallbackRefresh(): void {
		this.#skills = true;
		try {
			for (const entry of readdirSync(this.#memoriesDir, { withFileTypes: true })) {
				if (entry.name) this.#memoryRoots.add(entry.name);
			}
		} catch {
			// Memories directory missing or unreadable — still refresh skills.
		}
		this.#scheduleFlush();
	}

	#scheduleFlush(): void {
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = setTimeout(() => this.#flush(), this.#settleMs);
		this.#timer.unref?.();
	}

	#flush(): void {
		this.#timer = null;
		if (!this.#nativeWatcher && !this.#chokidarWatcher) {
			this.#skills = false;
			this.#memoryRoots.clear();
			return;
		}
		const change: IpcMemoryChange = { skills: this.#skills, memoryRoots: [...this.#memoryRoots] };
		this.#skills = false;
		this.#memoryRoots.clear();
		if (change.skills || change.memoryRoots.length > 0) this.onChange?.(change);
	}
}
