/**
 * Tails ~/.omp/logs/omp.*.log files.
 * Uses fs.watch + createReadStream from last offset, with a directory
 * watcher for new-file discovery. A slow 15s poll is the safety net for
 * platforms where fs.watch is unreliable or a watcher silently detaches
 * (file replaced). Lines are batched: delivered via onLines at most every
 * 150ms instead of one callback per line. Maintains a 1000-line ring buffer.
 *
 * Every process writes its own dated file, so the directory only grows. Files
 * untouched for a day are not watched (each watch holds a file handle, and a
 * long-lived install had hundreds); a write to one brings it back through the
 * directory watcher.
 */
import { createReadStream, type FSWatcher, type Stats, watch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { LogBatch } from "../shared/ipc-types";
import { agentDir } from "./agent-paths";

const RING_BUFFER_SIZE = 1000;
const FLUSH_INTERVAL_MS = 150;
const FALLBACK_POLL_MS = 15_000;
/** Bounded concurrency for initial/periodic log-file `stat` discovery. */
const DISCOVER_CONCURRENCY = 16;
/** A log file untouched this long belongs to a process that is gone. */
const IDLE_LOG_MS = 24 * 60 * 60 * 1000;

interface WatchedFile {
	path: string;
	offset: number;
	watcher: FSWatcher | null;
	reading: boolean;
	partial: string;
}

export class LogWatcher {
	#logsDir: string;
	#files = new Map<string, WatchedFile>();
	/** Log files left unwatched because nothing has written them for a day, with their size then. */
	#idle = new Map<string, number>();
	#buffer: string[] = [];
	#pending: string[] = [];
	#sequence = 0;
	#flushTimer: NodeJS.Timeout | null = null;
	#pollTimer: NodeJS.Timeout | null = null;
	#dirWatcher: FSWatcher | null = null;
	#running = false;
	#generation = 0;
	#startPromise: Promise<void> | null = null;

	onLines: ((lines: string[]) => void) | null = null;

	constructor(logsDir?: string) {
		this.#logsDir = logsDir ?? join(agentDir(), "..", "logs");
	}

	get isRunning(): boolean {
		return this.#running;
	}

	/** Lazily start watching (or await the in-flight startup scan). */
	ensureStarted(): Promise<void> {
		return this.start();
	}

	start(): Promise<void> {
		if (this.#running) return this.#startPromise ?? Promise.resolve();
		this.#running = true;
		const generation = ++this.#generation;
		const promise = (async () => {
			await this.#discoverFiles(false, generation);
			if (!this.#running || this.#generation !== generation) return;
			this.#watchDirectory(generation);
			// Safety net only — fs.watch drives the hot path.
			this.#pollTimer = setInterval(() => this.#poll(generation), FALLBACK_POLL_MS);
			this.#pollTimer.unref?.();
		})();
		this.#startPromise = promise;
		return promise;
	}

	stop(): void {
		this.#running = false;
		this.#generation++;
		this.#startPromise = null;
		if (this.#pollTimer) {
			clearInterval(this.#pollTimer);
			this.#pollTimer = null;
		}
		if (this.#flushTimer) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = null;
		}
		this.#flush();
		this.#dirWatcher?.close();
		this.#dirWatcher = null;
		for (const file of this.#files.values()) {
			file.watcher?.close();
		}
		this.#files.clear();
		this.#idle.clear();
		this.#buffer = [];
	}

	getBuffer(): string[] {
		return [...this.#buffer];
	}

	get nextSequence(): number {
		return this.#sequence;
	}

	getSnapshot(): LogBatch {
		return { lines: this.getBuffer(), nextSequence: this.#sequence };
	}

	async #discoverFiles(includeIdle = false, generation = this.#generation): Promise<void> {
		try {
			const entries = await readdir(this.#logsDir);
			const candidates: string[] = [];
			for (const entry of entries) {
				if (entry.startsWith("omp.") && entry.endsWith(".log")) {
					const fullPath = join(this.#logsDir, entry);
					if (!this.#files.has(fullPath) && (includeIdle || !this.#idle.has(fullPath))) {
						candidates.push(fullPath);
					}
				}
			}
			if (candidates.length === 0) return;
			let cursor = 0;
			const laneCount = Math.min(DISCOVER_CONCURRENCY, candidates.length);
			const lanes: Promise<void>[] = [];
			for (let lane = 0; lane < laneCount; lane++) {
				lanes.push(
					(async () => {
						while (cursor < candidates.length) {
							if (!this.#running || this.#generation !== generation) return;
							const fullPath = candidates[cursor++]!;
							await this.#watchFile(fullPath, generation);
						}
					})(),
				);
			}
			await Promise.all(lanes);
		} catch {
			// Directory may not exist yet
		}
	}

	/** Watch the logs directory itself so new/rotated log files are picked up. */
	#watchDirectory(generation = this.#generation): void {
		try {
			const watcher = watch(this.#logsDir, (_eventType, filename) => {
				if (!this.#running || this.#generation !== generation) return;
				if (typeof filename !== "string" || !filename.startsWith("omp.") || !filename.endsWith(".log")) return;
				const fullPath = join(this.#logsDir, filename);
				if (!this.#files.has(fullPath)) {
					// Something just wrote it, so an idle file is live again from where it stopped.
					void this.#watchFile(fullPath, generation);
				}
			});
			watcher.on("error", () => {
				watcher.close();
				if (this.#dirWatcher === watcher) this.#dirWatcher = null;
			});
			this.#dirWatcher = watcher;
		} catch {
			// Logs dir may not exist yet; the fallback poll keeps discovering.
		}
	}

	/** Promote an idle file from its last offset, even if two directory events arrive together. */
	async #watchFile(filePath: string, generation = this.#generation): Promise<void> {
		let fileStat: Stats;
		try {
			fileStat = await stat(filePath);
		} catch {
			return;
		}

		if (!this.#running || this.#generation !== generation || this.#files.has(filePath)) return;
		const resumeAt = this.#idle.get(filePath);
		if (Date.now() - fileStat.mtimeMs > IDLE_LOG_MS && (resumeAt === undefined || resumeAt === fileStat.size)) {
			this.#idle.set(filePath, fileStat.size);
			return;
		}
		this.#idle.delete(filePath);
		const watched: WatchedFile = {
			path: filePath,
			// Start from the end (only new content), or where an idle file left off.
			offset: resumeAt !== undefined && resumeAt <= fileStat.size ? resumeAt : fileStat.size,
			watcher: null,
			reading: false,
			partial: "",
		};

		try {
			const watcher = watch(filePath, eventType => {
				if (eventType === "change") {
					void this.#readNewContent(watched, generation);
				}
			});
			watcher.on("error", () => {
				// fs.watch unreliable; the fallback poll covers this file
				watcher.close();
				watched.watcher = null;
			});
			watched.watcher = watcher;
		} catch {
			// Fall back to polling only
		}

		this.#files.set(filePath, watched);
		// A woken file was written before its watcher existed; read that write now.
		if (watched.offset < fileStat.size) void this.#readNewContent(watched, generation);
	}

	/** Stop watching a file nothing has written for a day. */
	#retire(file: WatchedFile): void {
		file.watcher?.close();
		this.#files.delete(file.path);
		this.#idle.set(file.path, file.offset);
	}

	#poll(generation = this.#generation): void {
		if (!this.#running || this.#generation !== generation) return;
		const hadDirWatcher = this.#dirWatcher !== null;
		if (!hadDirWatcher) this.#watchDirectory(generation);
		void this.#discoverFiles(!hadDirWatcher || !this.#dirWatcher, generation);
		for (const file of this.#files.values()) {
			void this.#readNewContent(file, generation);
		}
	}

	async #readNewContent(file: WatchedFile, generation = this.#generation): Promise<void> {
		if (file.reading || !this.#running || this.#generation !== generation) return;
		file.reading = true;
		try {
			const fileStat = await stat(file.path);
			if (!this.#running || this.#generation !== generation) return;
			if (fileStat.size < file.offset) {
				file.offset = 0;
				file.partial = "";
			}
			if (fileStat.size === file.offset) {
				if (Date.now() - fileStat.mtimeMs > IDLE_LOG_MS) this.#retire(file);
				return;
			}
			const stream = createReadStream(file.path, { start: file.offset, end: fileStat.size - 1, encoding: "utf-8" });
			let text = file.partial;
			for await (const chunk of stream) {
				if (!this.#running || this.#generation !== generation) {
					stream.destroy();
					return;
				}
				text += chunk;
			}
			if (!this.#running || this.#generation !== generation) return;
			const lines = text.split("\n");
			file.partial = lines.pop() ?? "";
			file.offset = fileStat.size;
			for (const line of lines) if (line.trim()) this.#pushLine(line);
		} catch (err) {
			// If the log file was removed, close its FSWatcher and drop it from #files to avoid leaks.
			if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
				file.watcher?.close();
				file.watcher = null;
				this.#files.delete(file.path);
				this.#idle.delete(file.path);
			}
		} finally {
			file.reading = false;
		}
	}

	#pushLine(line: string): void {
		this.#sequence++;
		this.#buffer.push(line);
		if (this.#buffer.length > RING_BUFFER_SIZE) {
			this.#buffer.shift();
		}
		this.#pending.push(line);
		if (!this.#flushTimer) {
			this.#flushTimer = setTimeout(() => this.#flush(), FLUSH_INTERVAL_MS);
			this.#flushTimer.unref?.();
		}
	}

	#flush(): void {
		if (this.#flushTimer) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = null;
		}
		if (this.#pending.length === 0) return;
		const batch = this.#pending;
		this.#pending = [];
		this.onLines?.(batch);
	}
}
