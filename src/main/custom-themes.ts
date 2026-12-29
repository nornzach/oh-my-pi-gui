/**
 * Custom GUI themes (gui#38): `.json` files in ~/.omp/gui/themes, beside the
 * ~/.omp/work and ~/.omp/logs folders the GUI already keeps. The agent's own
 * ~/.omp/agent/themes holds TUI themes in another format, so GUI themes keep
 * a folder of their own. Main reads and parses the files, and writes the
 * ones made in the theme editor; the renderer checks every color and fills
 * the rest from a built-in theme. Edits reach every window without a
 * restart.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type FSWatcher, watch } from "chokidar";
import type { IpcCustomThemeFile, IpcCustomThemes, IpcSaveCustomThemeRequest } from "../shared/ipc-types";
import { type VersionedEnvelope, VersionedJsonStore } from "../shared/versioned-json-store";
import { agentDir } from "./agent-paths";

const THEME_SCHEMA_VERSION = 1;
const THEME_FILE_MODE = 0o600;
const VERSIONED_SIDECAR_RE = /^(.+)\.v1(\.json)$/i;
const SETTLE_MS = 250;
/** A theme is a short token map; anything larger is not one. */
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 100;

function createThemeStore(filePath: string): VersionedJsonStore<unknown> {
	return new VersionedJsonStore<unknown>({
		filePath,
		currentVersion: THEME_SCHEMA_VERSION,
		mode: THEME_FILE_MODE,
		defaultValue: () => undefined,
		migrate: raw => raw,
	});
}

export function customThemesDir(): string {
	return path.join(agentDir(), "..", "gui", "themes");
}

export async function readCustomThemes(dir: string = customThemesDir()): Promise<IpcCustomThemes> {
	let names: string[];
	try {
		const jsonNames = (await fs.readdir(dir, { withFileTypes: true }))
			// A symlink (dotfile managers link themes in) is read through; one to a
			// folder is reported, not dropped.
			.filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.toLowerCase().endsWith(".json"))
			.map(entry => entry.name);
		const lowerNameSet = new Set(jsonNames.map(name => name.toLowerCase()));
		names = jsonNames
			.filter(name => {
				// Hide VersionedJsonStore `.v1.json` sidecar files when their primary theme file
				// is present in the folder — `readThemeFile()` reads the sidecar transparently.
				const match = VERSIONED_SIDECAR_RE.exec(name);
				if (!match) return true;
				const primaryCandidate = `${match[1]}${match[2]}`.toLowerCase();
				return !lowerNameSet.has(primaryCandidate);
			})
			.sort((a, b) => a.localeCompare(b))
			.slice(0, MAX_FILES);
	} catch {
		return { dir, files: [] };
	}
	// A theme is known by its file name without `.json`. A name that leaves
	// nothing (`.json`) or repeats another's (`a.json` and `a.JSON`) keeps its
	// whole file name, so every file has its own id.
	const ids = new Set<string>();
	const files = await Promise.all(
		names.map(name => {
			const stem = name.slice(0, -".json".length);
			const id = stem && !ids.has(stem) ? stem : name;
			ids.add(id);
			return readThemeFile(dir, name, id);
		}),
	);
	return { dir, files };
}

async function readThemeFile(dir: string, fileName: string, id: string): Promise<IpcCustomThemeFile> {
	try {
		const filePath = path.join(dir, fileName);
		const stats = await fs.stat(filePath);
		if (!stats.isFile()) return { id, fileName, error: "Not a file" };
		if (stats.size > MAX_FILE_BYTES) return { id, fileName, error: "File is larger than 256 KB" };
		const store = createThemeStore(filePath);
		const result = store.read();
		if (result.source === "primary" || result.source === "last-good" || result.source === "sidecar") {
			return { id, fileName, data: result.value };
		}
		if (result.newerSchemaDetected) {
			return {
				id,
				fileName,
				error: `Theme requires a newer schema version (v${result.primarySchemaVersion ?? "?"})`,
			};
		}
		// Primary exists on disk as corrupt/unparseable JSON with no compatible `.last-good` or sidecar:
		// surface the exact JSON parse error without modifying the user's file.
		const text = await fs.readFile(filePath, "utf8");
		try {
			return { id, fileName, data: JSON.parse(text) as unknown };
		} catch (err) {
			return { id, fileName, error: err instanceof Error ? err.message : String(err) };
		}
	} catch (err) {
		return { id, fileName, error: err instanceof Error ? err.message : String(err) };
	}
}

/** A file the GUI may write or remove: a plain `.json` name inside the folder, never a path. */
function themeFilePath(dir: string, fileName: string): string {
	if (
		path.basename(fileName) !== fileName ||
		/[\\/]/.test(fileName) ||
		fileName.includes("\0") ||
		!/^[^.].*\.json$/i.test(fileName)
	) {
		throw new Error(`Not a theme file name: ${fileName}`);
	}
	const resolvedDir = path.resolve(dir);
	const resolvedFile = path.resolve(resolvedDir, fileName);
	if (path.dirname(resolvedFile) !== resolvedDir) {
		throw new Error(`Not a theme file name: ${fileName}`);
	}
	return path.join(dir, fileName);
}

/** Refuse overwriting through a symlink pointing outside the themes directory. */
async function assertNotSymlink(targetPath: string): Promise<void> {
	try {
		const stats = await fs.lstat(targetPath);
		if (stats.isSymbolicLink()) {
			throw new Error(`Refusing to overwrite symlinked theme file: ${path.basename(targetPath)}`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
}

/**
 * Atomically replace a theme file via `VersionedJsonStore` (`schemaVersion: 1`,
 * `fsyncSync`, `.last-good` backup, and `.v1.json` sidecar for higher-version primaries).
 */
async function writeThemeFileVersioned(targetPath: string, theme: Record<string, unknown>): Promise<void> {
	const store = createThemeStore(targetPath);
	await assertNotSymlink(targetPath);
	await assertNotSymlink(store.sidecarPath);
	await assertNotSymlink(store.lastGoodPath);
	store.write(theme);
}

const WINDOWS_RESERVED_THEME_STEM = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** A file name from a theme's name: lowercase ASCII words joined by dashes, or "theme". */
export function themeFileStem(name: string): string {
	const stem = name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 48)
		.replace(/^-+|-+$/g, "");
	if (!stem) return "theme";
	return WINDOWS_RESERVED_THEME_STEM.test(stem) ? `${stem}-theme` : stem;
}

/**
 * Writes a theme made in the editor and returns its file name. A new theme
 * gets a file named after it, numbered when the name is taken; an edited one
 * replaces its own file (via downgrade-safe `VersionedJsonStore`).
 */
export async function saveCustomTheme(dir: string, request: IpcSaveCustomThemeRequest): Promise<string> {
	const { theme } = request;
	if (typeof theme !== "object" || theme === null || Array.isArray(theme)) throw new Error("A theme is a JSON object");
	const envelope: VersionedEnvelope<Record<string, unknown>> = {
		schemaVersion: THEME_SCHEMA_VERSION,
		updatedAt: Date.now(),
		data: theme,
	};
	const text = `${JSON.stringify(envelope, null, 2)}\n`;
	if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error("Theme is larger than 256 KB");
	await fs.mkdir(dir, { recursive: true });
	if (request.fileName !== undefined) {
		await writeThemeFileVersioned(themeFilePath(dir, request.fileName), theme);
		return request.fileName;
	}
	const stem = themeFileStem(typeof theme.name === "string" ? theme.name : "");
	for (let n = 1; n <= MAX_FILES; n++) {
		const fileName = n === 1 ? `${stem}.json` : `${stem}-${n}.json`;
		const targetPath = path.join(dir, fileName);
		try {
			const handle = await fs.open(targetPath, "wx", THEME_FILE_MODE);
			try {
				await handle.writeFile(text, "utf8");
				await handle.sync();
			} catch (writeErr) {
				await handle.close().catch(() => {});
				await fs.rm(targetPath, { force: true }).catch(() => {});
				throw writeErr;
			}
			await handle.close();
			// Mirror through VersionedJsonStore so `.last-good` is durably persisted atomically.
			createThemeStore(targetPath).write(theme);
			return fileName;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
	}
	throw new Error(`Too many themes named ${stem}`);
}

/** Removes a theme file through `trash`, so a deleted theme can be brought back. */
export async function deleteCustomTheme(
	dir: string,
	fileName: string,
	trash: (filePath: string) => Promise<void>,
): Promise<void> {
	await trash(themeFilePath(dir, fileName));
}

/** Re-reads the folder after a burst of edits settles and hands the result on. */
export class CustomThemesWatcher {
	readonly #dir: string;
	#watcher: FSWatcher | null = null;
	#timer: NodeJS.Timeout | null = null;
	#stopped = false;
	#readSeq = 0;
	#readyResolver: (() => void) | null = null;

	onChange: ((themes: IpcCustomThemes) => void) | null = null;

	constructor(dir: string = customThemesDir()) {
		this.#dir = dir;
	}

	get dir(): string {
		return this.#dir;
	}

	async start(): Promise<void> {
		// Chokidar sees a missing folder appear but not the files added to it
		// afterwards, so the folder is made first: themes dropped into a new
		// folder then show without a restart.
		await fs.mkdir(this.#dir, { recursive: true }).catch(() => {});
		if (this.#stopped) return;
		const watcher = watch(this.#dir, { ignoreInitial: true, depth: 0 });
		this.#watcher = watcher;
		// A folder that turns unreadable must not take main down; the next change re-reads it.
		watcher.on("error", () => {});
		watcher.on("all", () => {
			if (this.#stopped) return;
			if (this.#timer) clearTimeout(this.#timer);
			this.#timer = setTimeout(() => {
				this.#timer = null;
				if (this.#stopped) return;
				const seq = ++this.#readSeq;
				void readCustomThemes(this.#dir).then(themes => {
					if (this.#stopped || seq !== this.#readSeq) return;
					this.onChange?.(themes);
				});
			}, SETTLE_MS);
		});
		const ready = Promise.withResolvers<void>();
		this.#readyResolver = ready.resolve;
		watcher.once("ready", () => {
			this.#readyResolver = null;
			ready.resolve();
		});
		await ready.promise;
	}

	stop(): void {
		this.#stopped = true;
		this.#readSeq++;
		this.#readyResolver?.();
		this.#readyResolver = null;
		void this.#watcher?.close();
		this.#watcher = null;
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = null;
	}
}
