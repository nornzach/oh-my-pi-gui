/**
 * Prompt templates CRUD over `~/.omp/agent/prompts` (user scope) and
 * `<cwd>/.omp/prompts` (project scope), matching Core's builtin discovery.
 * Rejects symlinks across both user and project scopes, preserves unknown YAML
 * frontmatter keys on edit, refuses rename clobbers, and handles case-only
 * renames on case-insensitive APFS/NTFS volumes cleanly.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { IpcPromptTemplate, IpcPromptTemplateSavePayload } from "../shared/ipc-types";
import { agentDir } from "./agent-paths";
import { resolveWithin } from "./workspace-paths";

const MAX_TEMPLATE_BYTES = 512_000;
const TEMPLATE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const YAML_KEY_LINE_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*\s*:/;

function isValidTemplateName(name: string): boolean {
	return TEMPLATE_NAME_RE.test(name) && !WINDOWS_RESERVED_RE.test(name);
}

/**
 * Resolve `<agentDir>/prompts` while ensuring `prompts` (and `agentDir` itself
 * if present) is not a symlink escaping the agent profile directory.
 */
async function resolveUserPromptsDir(): Promise<string | null> {
	const root = agentDir();
	try {
		const rootStat = await fs.lstat(root);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
		const realRoot = await fs.realpath(root);
		const promptsDir = path.join(realRoot, "prompts");
		try {
			const promptsStat = await fs.lstat(promptsDir);
			if (promptsStat.isSymbolicLink() || !promptsStat.isDirectory()) return null;
			const realPrompts = await fs.realpath(promptsDir);
			if (!resolveWithin(realRoot, realPrompts)) return null;
		} catch {
			// `prompts` does not exist yet; `realRoot` is verified.
		}
		return promptsDir;
	} catch {
		// `agentDir` does not exist yet (e.g. fresh isolated profile).
		return path.join(root, "prompts");
	}
}

/**
 * Resolve `<cwd>/.omp/prompts` while ensuring neither `.omp` nor `.omp/prompts`
 * escapes `realpath(cwd)` via a symlink.
 */
async function resolveProjectPromptsDir(cwd: string | null): Promise<string | null> {
	if (!cwd) return null;
	let realCwd: string;
	try {
		realCwd = await fs.realpath(cwd);
	} catch {
		return null;
	}
	const ompDir = path.join(realCwd, ".omp");
	const promptsDir = path.join(ompDir, "prompts");
	for (const candidate of [ompDir, promptsDir]) {
		try {
			const stat = await fs.lstat(candidate);
			if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
			const real = await fs.realpath(candidate);
			if (!resolveWithin(realCwd, real)) return null;
		} catch {
			// Directory does not exist yet; parent chain so far is verified inside realCwd.
			break;
		}
	}
	return promptsDir;
}

function parseYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "string") return parsed;
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
		return trimmed.slice(1, -1).replace(/''/g, "'");
	}
	return trimmed;
}

interface ParsedTemplate {
	description: string;
	argumentHint: string;
	body: string;
	/** Unknown frontmatter lines (e.g. `model:`, `tools:`, comments) preserved across edits. */
	extraFrontmatter: string[];
}

function parseTemplateMarkdown(raw: string): ParsedTemplate {
	const normalized = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
	const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*)|$)/.exec(normalized);
	if (!match) return { description: "", argumentHint: "", body: normalized, extraFrontmatter: [] };
	const header = match[1] ?? "";
	const body = match[2] ?? "";
	const lines = header.split(/\r?\n/);
	let description = "";
	let argumentHint = "";
	let recognizedMeta = false;
	let inSkippedBlock = false;
	let inExtraKey = false;
	const extraFrontmatter: string[] = [];
	let allValidFrontmatterLines = true;

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) {
			if (!inSkippedBlock) extraFrontmatter.push(line);
			continue;
		}
		if (/^\s+/.test(line)) {
			if (inSkippedBlock) continue;
			if (inExtraKey) {
				extraFrontmatter.push(line);
				continue;
			}
			allValidFrontmatterLines = false;
			break;
		}
		const descMatch = /^description\s*:\s*(.*)$/i.exec(trimmed);
		if (descMatch) {
			description = parseYamlScalar(descMatch[1] ?? "");
			recognizedMeta = true;
			inSkippedBlock = true;
			inExtraKey = false;
			continue;
		}
		const hintMatch = /^argument-hint\s*:\s*(.*)$/i.exec(trimmed);
		if (hintMatch) {
			argumentHint = parseYamlScalar(hintMatch[1] ?? "");
			recognizedMeta = true;
			inSkippedBlock = true;
			inExtraKey = false;
			continue;
		}
		if (YAML_KEY_LINE_RE.test(trimmed)) {
			inSkippedBlock = false;
			inExtraKey = true;
			extraFrontmatter.push(line);
		} else if (/^-\s+/.test(trimmed) && inExtraKey) {
			extraFrontmatter.push(line);
		} else {
			allValidFrontmatterLines = false;
			break;
		}
	}
	// If the leading `---` block is empty or contains non-YAML prose, treat it as literal body text.
	const hasAnyYamlKey = recognizedMeta || extraFrontmatter.some(l => YAML_KEY_LINE_RE.test(l.trim()));
	if (!allValidFrontmatterLines || !hasAnyYamlKey) {
		return { description: "", argumentHint: "", body: normalized, extraFrontmatter: [] };
	}
	// Drop empty leading/trailing extra lines if nothing non-comment remains.
	const cleanedExtra = extraFrontmatter.some(l => l.trim().length > 0) ? extraFrontmatter : [];
	return { description, argumentHint, body: body.replace(/^\r?\n/, ""), extraFrontmatter: cleanedExtra };
}

function serializeTemplateMarkdown(payload: {
	description?: string;
	argumentHint?: string;
	body: string;
	extraFrontmatter?: string[];
}): string {
	const meta: string[] = [];
	if (payload.description?.trim()) meta.push(`description: ${JSON.stringify(payload.description.trim())}`);
	if (payload.argumentHint?.trim()) meta.push(`argument-hint: ${JSON.stringify(payload.argumentHint.trim())}`);
	if (payload.extraFrontmatter && payload.extraFrontmatter.length > 0) {
		meta.push(...payload.extraFrontmatter);
	}
	if (meta.length === 0) return payload.body;
	return `---\n${meta.join("\n")}\n---\n\n${payload.body}`;
}

async function readScopeDir(dir: string, scope: "user" | "project"): Promise<IpcPromptTemplate[]> {
	let realDir: string;
	try {
		const dirStat = await fs.lstat(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
		realDir = await fs.realpath(dir);
	} catch {
		return [];
	}
	let entries: string[];
	try {
		entries = await fs.readdir(realDir);
	} catch {
		return [];
	}
	const results: IpcPromptTemplate[] = [];
	for (const entry of entries) {
		if (!entry.toLowerCase().endsWith(".md")) continue;
		const baseName = entry.slice(0, -3);
		if (!baseName.trim()) continue;
		const fullPath = path.join(realDir, entry);
		try {
			const stat = await fs.lstat(fullPath);
			if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_TEMPLATE_BYTES) continue;
			const raw = await fs.readFile(fullPath, "utf-8");
			const parsed = parseTemplateMarkdown(raw);
			results.push({
				name: baseName,
				scope,
				path: fullPath,
				description: parsed.description,
				argumentHint: parsed.argumentHint,
				body: parsed.body,
			});
		} catch {
			// Skip unreadable entry.
		}
	}
	return results.sort((a, b) => a.name.localeCompare(b.name));
}

export async function listPromptTemplates(cwd: string | null): Promise<IpcPromptTemplate[]> {
	const [projDir, userDir] = await Promise.all([resolveProjectPromptsDir(cwd), resolveUserPromptsDir()]);
	const [projectTemplates, userTemplates] = await Promise.all([
		projDir ? readScopeDir(projDir, "project") : Promise.resolve([]),
		userDir ? readScopeDir(userDir, "user") : Promise.resolve([]),
	]);
	return [...projectTemplates, ...userTemplates];
}

export async function savePromptTemplate(
	cwd: string | null,
	payload: IpcPromptTemplateSavePayload,
): Promise<{ ok: boolean; template?: IpcPromptTemplate; error?: string }> {
	if (!payload || typeof payload !== "object") {
		return { ok: false, error: "Invalid template payload." };
	}
	if (payload.scope !== "user" && payload.scope !== "project") {
		return { ok: false, error: "Invalid template scope." };
	}
	if (typeof payload.name !== "string" || typeof payload.body !== "string") {
		return { ok: false, error: "Template name and body are required." };
	}
	const name = payload.name.trim().replace(/\.md$/i, "");
	if (!isValidTemplateName(name)) {
		return { ok: false, error: "Template name must use letters, digits, dots, underscores, or hyphens." };
	}
	const prevName = typeof payload.previousName === "string" ? payload.previousName.trim().replace(/\.md$/i, "") : "";
	if (prevName && !isValidTemplateName(prevName)) {
		return { ok: false, error: "Invalid previous template name." };
	}
	const dir = payload.scope === "project" ? await resolveProjectPromptsDir(cwd) : await resolveUserPromptsDir();
	if (!dir) {
		return {
			ok: false,
			error:
				payload.scope === "project"
					? "No valid workspace directory for project template."
					: "Templates directory is not a regular directory.",
		};
	}
	const target = path.join(dir, `${name}.md`);
	const oldPath = prevName && prevName !== name ? path.join(dir, `${prevName}.md`) : null;
	const tmpPath = path.join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);

	try {
		await fs.mkdir(dir, { recursive: true });
		const dirStat = await fs.lstat(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
			return { ok: false, error: "Templates directory is not a regular directory." };
		}

		const [existingTargetStat, existingOldStat] = await Promise.all([
			fs.lstat(target).catch(() => null),
			oldPath ? fs.lstat(oldPath).catch(() => null) : Promise.resolve(null),
		]);
		if (existingTargetStat?.isSymbolicLink() || existingTargetStat?.isDirectory()) {
			return { ok: false, error: "Refusing to overwrite symlinked or directory template target." };
		}
		if (existingOldStat?.isSymbolicLink() || existingOldStat?.isDirectory()) {
			return { ok: false, error: "Refusing to rename symlinked or directory template source." };
		}

		const isSameFileCaseRename = Boolean(
			oldPath &&
				existingTargetStat &&
				existingOldStat &&
				existingTargetStat.ino !== 0 &&
				existingOldStat.ino !== 0 &&
				existingTargetStat.dev === existingOldStat.dev &&
				existingTargetStat.ino === existingOldStat.ino,
		);
		// Refuse silently clobbering an existing template when creating a new template or renaming onto another.
		if (
			(payload.createOnly && !prevName && existingTargetStat) ||
			(oldPath && existingTargetStat && !isSameFileCaseRename)
		) {
			return { ok: false, error: `Template "${name}" already exists.` };
		}

		// Preserve unknown YAML frontmatter keys from the existing file being edited.
		const sourceForFrontmatter = oldPath && existingOldStat ? oldPath : existingTargetStat ? target : null;
		let extraFrontmatter: string[] = [];
		if (sourceForFrontmatter) {
			const prevRaw = await fs.readFile(sourceForFrontmatter, "utf-8").catch(() => "");
			if (prevRaw) extraFrontmatter = parseTemplateMarkdown(prevRaw).extraFrontmatter;
		}

		const serialized = serializeTemplateMarkdown({
			description: typeof payload.description === "string" ? payload.description : undefined,
			argumentHint: typeof payload.argumentHint === "string" ? payload.argumentHint : undefined,
			body: payload.body,
			extraFrontmatter,
		});
		if (Buffer.byteLength(serialized, "utf-8") > MAX_TEMPLATE_BYTES) {
			return { ok: false, error: `Template exceeds the ${MAX_TEMPLATE_BYTES} byte size limit.` };
		}

		await fs.writeFile(tmpPath, serialized, { encoding: "utf-8", flag: "wx" });
		if (isSameFileCaseRename && oldPath) {
			// Two-step case-only rename so the new filename casing actually lands on APFS/NTFS.
			const backupPath = path.join(dir, `.${prevName}.bak.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
			await fs.rename(oldPath, backupPath);
			try {
				await fs.rename(tmpPath, target);
				await fs.unlink(backupPath).catch(() => {});
			} catch (renameErr) {
				await fs.rename(backupPath, oldPath).catch(() => {});
				throw renameErr;
			}
		} else {
			await fs.rename(tmpPath, target);
			if (oldPath && existingOldStat) {
				await fs.unlink(oldPath).catch(() => {});
			}
		}

		return {
			ok: true,
			template: {
				name,
				scope: payload.scope,
				path: target,
				description: typeof payload.description === "string" ? payload.description.trim() : "",
				argumentHint: typeof payload.argumentHint === "string" ? payload.argumentHint.trim() : "",
				body: payload.body,
			},
		};
	} catch (cause) {
		await fs.unlink(tmpPath).catch(() => {});
		return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
	}
}

export async function deletePromptTemplate(
	cwd: string | null,
	scope: "user" | "project",
	name: string,
): Promise<{ ok: boolean; error?: string }> {
	if (scope !== "user" && scope !== "project") {
		return { ok: false, error: "Invalid template scope." };
	}
	if (typeof name !== "string") {
		return { ok: false, error: "Invalid template name." };
	}
	const clean = name.trim().replace(/\.md$/i, "");
	if (!isValidTemplateName(clean)) {
		return { ok: false, error: "Invalid template name." };
	}
	const dir = scope === "project" ? await resolveProjectPromptsDir(cwd) : await resolveUserPromptsDir();
	if (!dir) {
		return {
			ok: false,
			error:
				scope === "project" ? "No valid workspace directory." : "Templates directory is not a regular directory.",
		};
	}
	const target = path.join(dir, `${clean}.md`);
	try {
		// Verify directory itself is not a symlink for BOTH user and project scopes.
		const dirStat = await fs.lstat(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
			return { ok: false, error: "Templates directory is not a regular directory." };
		}
		const stat = await fs.lstat(target);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			return { ok: false, error: "Refusing to delete non-regular template entry." };
		}
		await fs.unlink(target);
		return { ok: true };
	} catch (cause) {
		return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
	}
}
