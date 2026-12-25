/**
 * Watches what omp learns outside any one window: auto-learned skills
 * (~/.omp/agent/managed-skills) and per-project memory
 * (~/.omp/agent/memories). Either can change from a background capture or
 * another omp process, so the renderer is told instead of polling. Bursts
 * (a consolidation rewrites several files) collapse into one notice.
 */
import * as path from "node:path";
import { type FSWatcher, watch } from "chokidar";
import type { IpcMemoryChange } from "../shared/ipc-types";
import { agentDir } from "./agent-paths";

const SETTLE_MS = 400;

export class MemoryWatcher {
	readonly #skillsDir: string;
	readonly #memoriesDir: string;
	readonly #settleMs: number;
	#watcher: FSWatcher | null = null;
	#timer: NodeJS.Timeout | null = null;
	#skills = false;
	#memoryRoots = new Set<string>();

	onChange: ((change: IpcMemoryChange) => void) | null = null;
	onError: ((error: unknown) => void) | null = null;

	constructor(root: string = agentDir(), settleMs: number = SETTLE_MS) {
		this.#skillsDir = path.resolve(root, "managed-skills");
		this.#memoriesDir = path.resolve(root, "memories");
		this.#settleMs = settleMs;
	}

	start(): void {
		if (this.#watcher) return;
		// Chokidar watches a missing folder's parent and picks it up once created.
		const watcher = watch([this.#skillsDir, this.#memoriesDir], { ignoreInitial: true, depth: 3 });
		this.#watcher = watcher;
		watcher.on("all", (_event, targetPath) => {
			if (this.#watcher !== watcher) return;
			this.#note(targetPath);
		});
		watcher.on("error", error => {
			if (this.#watcher !== watcher) return;
			this.onError?.(error);
		});
	}

	stop(): void {
		const watcher = this.#watcher;
		this.#watcher = null;
		void watcher?.close().catch(() => {});
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = null;
		this.#skills = false;
		this.#memoryRoots.clear();
	}

	#note(targetPath: string): void {
		const resolved = path.resolve(targetPath);
		let matched = false;
		if (resolved === this.#skillsDir || resolved.startsWith(this.#skillsDir + path.sep)) {
			this.#skills = true;
			matched = true;
		} else {
			const rel = path.relative(this.#memoriesDir, resolved);
			if (rel && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)) {
				const root = rel.split(path.sep)[0];
				if (root) {
					this.#memoryRoots.add(root);
					matched = true;
				}
			}
		}
		if (!matched) return;
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = setTimeout(() => this.#flush(), this.#settleMs);
		this.#timer.unref?.();
	}

	#flush(): void {
		this.#timer = null;
		if (!this.#watcher) {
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
