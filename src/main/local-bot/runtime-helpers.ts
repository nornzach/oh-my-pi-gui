import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CIRCUIT_BREAKER_THRESHOLD } from "../../shared/bot-core/autonomy-snapshot";
import type { BotBrainFs } from "../../shared/bot-core/brain-fs";
import { isRecord } from "../../shared/bot-core/message-utils";
import {
	PRECHECK_MAX_STDOUT_BYTES,
	type PrecheckDecision,
	parsePrecheckOutput,
	validatePrecheckArgv,
} from "../../shared/bot-core/precheck";
import type { BotResourceLockHolder } from "../../shared/bot-core/resource-locks";
import type {
	BotAttachment,
	BotDoctorCheck,
	BotDoctorCheckStatus,
	BotDoctorReport,
	BotManagedExtensionInfo,
	BotProfile,
	BotRoutine,
	MessagingChannelConfig,
} from "../../shared/bot-protocol";
import type { ChannelStatusSnapshot } from "../../shared/ipc-types";
import type { RpcMcpServerInput } from "../../shared/rpc-types";
import type { ChannelConfig, ChannelQuietHours } from "../bot-host/channels/types";
import type { StoredChannelSecret } from "./store";

export const MAX_PERSISTED_PREVIEW_CHARS = 450_000;
export const MAX_ATTACH_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_ATTACH_FILES_PER_RUN = 10;
export const MAX_ATTACH_INLINE_PREVIEW_BYTES = 256 * 1024;
export const SITUATIONAL_BRIEF_FULL_INTERVAL_MS = 15 * 60 * 1000;
export const DOCTOR_WAL_WARN_BYTES = 50 * 1024 * 1024;
export const DOCTOR_WAL_ERROR_BYTES = 200 * 1024 * 1024;
export const DOCTOR_DISK_WARN_BYTES = 1024 * 1024 * 1024;
export const DOCTOR_DISK_ERROR_BYTES = 4 * 1024 * 1024 * 1024;
export const DOCTOR_RETENTION_WARN_ROWS = 500;
export const STALE_LOCK_AGE_MS = 6 * 60 * 60 * 1000;

const SENSITIVE_ATTACH_DIR_SEGMENTS = new Set([".git", ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".omp"]);
const SENSITIVE_ATTACH_FILENAMES = new Set([
	"secrets.enc.json",
	".vault.key",
	".npmrc",
	".pypirc",
	".netrc",
	"id_rsa",
	"id_ed25519",
	"id_ecdsa",
	"id_dsa",
	"credentials.json",
	"token.json",
	"auth.json",
	"agent.db",
	"models.yml",
	"models.yaml",
	"mcp.json",
	"soul.md",
]);
const SENSITIVE_ATTACH_ENV_RE = /^\.env(?:\..+)?$/i;
const SAFE_ATTACH_ENV_EXAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
const SENSITIVE_ATTACH_EXT_RE = /\.(?:pem|key|p12|pfx|jks|kdbx)$/i;

export function parseRawMcpServerEntry(rawJson: string, name: string): RpcMcpServerInput | null {
	try {
		const parsed = JSON.parse(rawJson) as unknown;
		if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return null;
		const entry = parsed.mcpServers[name];
		if (!isRecord(entry)) return null;
		const url = typeof entry.url === "string" && entry.url.trim() ? entry.url.trim() : undefined;
		const command = typeof entry.command === "string" && entry.command.trim() ? entry.command.trim() : undefined;
		const rawType = entry.type ?? entry.transport;
		const transport: "stdio" | "http" | "sse" =
			rawType === "stdio" || rawType === "http" || rawType === "sse"
				? rawType
				: command && !url
					? "stdio"
					: url
						? "http"
						: "stdio";
		const timeoutVal =
			typeof entry.timeoutMs === "number" && Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0
				? Math.round(entry.timeoutMs)
				: typeof entry.timeout === "number" && Number.isFinite(entry.timeout) && entry.timeout > 0
					? Math.round(entry.timeout)
					: undefined;
		const platforms = Array.isArray(entry.platforms)
			? entry.platforms
					.filter((item): item is string => typeof item === "string")
					.map(item => item.trim())
					.filter(Boolean)
			: undefined;
		if (transport === "http" || transport === "sse") {
			if (!url) return null;
			const headers: Record<string, string> = {};
			if (isRecord(entry.headers)) {
				for (const [k, v] of Object.entries(entry.headers)) {
					if (typeof v === "string") headers[k] = v;
				}
			}
			return {
				transport,
				url,
				...(Object.keys(headers).length > 0 ? { headers } : {}),
				...(timeoutVal !== undefined ? { timeoutMs: timeoutVal } : {}),
				...(platforms && platforms.length > 0 ? { platforms } : {}),
			};
		}
		if (!command) return null;
		const args = Array.isArray(entry.args)
			? entry.args.filter((item): item is string => typeof item === "string")
			: undefined;
		const env: Record<string, string> = {};
		if (isRecord(entry.env)) {
			for (const [k, v] of Object.entries(entry.env)) {
				if (typeof v === "string") env[k] = v;
			}
		}
		return {
			transport: "stdio",
			command,
			...(args && args.length > 0 ? { args } : {}),
			...(Object.keys(env).length > 0 ? { env } : {}),
			...(timeoutVal !== undefined ? { timeoutMs: timeoutVal } : {}),
			...(platforms && platforms.length > 0 ? { platforms } : {}),
		};
	} catch {
		return null;
	}
}

export function killBgProcess(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
	try {
		if (process.platform === "win32" && child.pid) {
			const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.unref();
			return;
		}
		if (process.platform !== "win32" && child.pid) {
			process.kill(-child.pid, signal);
		} else {
			child.kill(signal);
		}
	} catch {
		try {
			child.kill(signal);
		} catch {
			// process already exited
		}
	}
}

export interface LocalShellSpawnSpec {
	command: string;
	args: string[];
	detached: boolean;
	windowsVerbatimArguments?: boolean;
}

/**
 * Build shell spawn arguments consistently across `runShellPrecheck`, `runTerminal`,
 * and `workspace_exec_bg`. On Windows, passing `["/d", "/s", "/c", \`"${command}"\`]`
 * with `windowsVerbatimArguments: true` prevents Node/libuv from MSVCRT-escaping
 * embedded quotes (which `cmd.exe` does not unescape) and skips AutoRun scripts.
 */
export function buildLocalShellSpawnSpec(
	command: string,
	options?: {
		loginShell?: boolean;
		platform?: NodeJS.Platform;
		comSpec?: string;
	},
): LocalShellSpawnSpec {
	const platform = options?.platform ?? process.platform;
	if (platform === "win32") {
		const rawComSpec = options?.comSpec !== undefined ? options.comSpec : process.env.ComSpec;
		const comSpec = rawComSpec?.trim() || "cmd.exe";
		return {
			command: comSpec,
			args: ["/d", "/s", "/c", `"${command}"`],
			detached: false,
			windowsVerbatimArguments: true,
		};
	}
	return {
		command: "/bin/sh",
		args: [options?.loginShell ? "-lc" : "-c", command],
		detached: true,
	};
}

export async function runShellPrecheck(
	command: string | null | undefined,
	cwd: string,
	timeoutMs = 15_000,
	precheckArgv?: string[] | null,
): Promise<PrecheckDecision> {
	const hasArgv = precheckArgv !== undefined && precheckArgv !== null;
	const validatedArgv = hasArgv ? validatePrecheckArgv(precheckArgv) : null;
	if (hasArgv && !validatedArgv) {
		return {
			wakeAgent: false,
			mode: "exit-code",
			note: "Invalid precheckArgv: must be a non-empty string array without NUL bytes.",
			context: null,
			rawStdoutTruncated: false,
		};
	}
	let child: ChildProcess;
	if (validatedArgv) {
		child = spawn(validatedArgv[0]!, validatedArgv.slice(1), {
			cwd,
			shell: false,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		});
	} else {
		const trimmedCommand = command?.trim() ?? "";
		if (!trimmedCommand) {
			return {
				wakeAgent: true,
				mode: "exit-code",
				note: null,
				context: null,
				rawStdoutTruncated: false,
			};
		}
		const spec = buildLocalShellSpawnSpec(trimmedCommand);
		child = spawn(spec.command, spec.args, {
			cwd,
			detached: spec.detached,
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
			...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
		});
	}
	const deferred = Promise.withResolvers<PrecheckDecision>();
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	let stdoutTruncated = false;
	let timedOut = false;
	let settled = false;
	let killTimer: NodeJS.Timeout | null = null;
	const clearTimers = () => {
		clearTimeout(timer);
		if (killTimer) {
			clearTimeout(killTimer);
			killTimer = null;
		}
	};
	const timer = setTimeout(() => {
		timedOut = true;
		killBgProcess(child, "SIGTERM");
		if (!settled) {
			killTimer = setTimeout(() => {
				if (settled) return;
				killBgProcess(child, "SIGKILL");
			}, 2_000);
			killTimer.unref?.();
		}
	}, timeoutMs);
	timer.unref?.();
	child.stdout?.on("data", (chunk: Buffer | string) => {
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		if (totalBytes >= PRECHECK_MAX_STDOUT_BYTES) {
			stdoutTruncated = true;
			return;
		}
		const remaining = PRECHECK_MAX_STDOUT_BYTES - totalBytes;
		if (buf.byteLength > remaining) {
			chunks.push(buf.subarray(0, remaining));
			totalBytes += remaining;
			stdoutTruncated = true;
		} else {
			chunks.push(buf);
			totalBytes += buf.byteLength;
		}
	});
	child.on("error", err => {
		if (settled) return;
		settled = true;
		clearTimers();
		deferred.resolve({
			wakeAgent: false,
			mode: "exit-code",
			note: `Precheck spawn failed: ${err.message}`,
			context: null,
			rawStdoutTruncated: false,
		});
	});
	child.on("close", code => {
		if (settled) return;
		settled = true;
		clearTimers();
		const stdout = Buffer.concat(chunks).toString("utf8");
		const exitCode = typeof code === "number" ? code : 1;
		deferred.resolve(parsePrecheckOutput(exitCode, stdout, { timedOut, stdoutTruncated }));
	});
	return await deferred.promise;
}

export function resolveConfinedPath(root: string, relPath: string): string {
	if (/[\0\r\n]/.test(relPath)) {
		throw new Error("Path must remain inside the bot workspace.");
	}
	const trimmed = relPath.trim();
	const normalizedRoot = path.resolve(root);
	if (trimmed === "" || trimmed === "." || trimmed === "/") {
		return normalizedRoot;
	}
	if (path.isAbsolute(trimmed)) {
		const absCandidate = path.resolve(trimmed);
		if (absCandidate === normalizedRoot || absCandidate.startsWith(`${normalizedRoot}${path.sep}`)) {
			return absCandidate;
		}
		try {
			const realRoot = realpathSync(normalizedRoot);
			if (absCandidate === realRoot || absCandidate.startsWith(`${realRoot}${path.sep}`)) {
				const rel = path.relative(realRoot, absCandidate);
				return rel ? path.join(normalizedRoot, rel) : normalizedRoot;
			}
		} catch {
			// root not yet created on disk; reject below
		}
		throw new Error("Path must remain inside the bot workspace.");
	}
	const resolved = path.resolve(normalizedRoot, trimmed);
	if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${path.sep}`)) {
		throw new Error("Path must remain inside the bot workspace.");
	}
	return resolved;
}

export async function resolveConfinedRealPath(root: string, relPath: string, mode: "read" | "write"): Promise<string> {
	const target = resolveConfinedPath(root, relPath);
	const realRoot = await fs.realpath(root);
	const isInside = (candidate: string) => candidate === realRoot || candidate.startsWith(`${realRoot}${path.sep}`);
	if (mode === "read") {
		const realTarget = await fs.realpath(target);
		if (!isInside(realTarget)) {
			throw new Error("Path must remain inside the bot workspace.");
		}
		return realTarget;
	}
	// Write mode: forbid writing through any existing symlink along the path or at target itself.
	const relFromRoot = path.relative(path.resolve(root), target);
	if (relFromRoot) {
		const parts = relFromRoot.split(path.sep).filter(Boolean);
		let cursor = path.resolve(root);
		for (const segment of parts) {
			cursor = path.join(cursor, segment);
			try {
				const st = await fs.lstat(cursor);
				if (st.isSymbolicLink()) {
					throw new Error("Symlinks are not allowed inside the bot workspace.");
				}
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === "ENOENT") break;
				throw err;
			}
		}
	}
	// Verify nearest existing ancestor resolves inside realRoot.
	let ancestor = target;
	while (ancestor !== path.dirname(ancestor)) {
		try {
			const realAncestor = await fs.realpath(ancestor);
			if (!isInside(realAncestor)) {
				throw new Error("Path must remain inside the bot workspace.");
			}
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
				ancestor = path.dirname(ancestor);
				continue;
			}
			throw err;
		}
	}
	return target;
}

export function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function sanitizeAttachmentFileName(name: string): string {
	const base = path.basename(name.trim() || "attachment").replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, "_");
	return base.slice(0, 120) || "attachment";
}

export function normalizeAllowedChatIds(rawAllowed: unknown, rawChatId: unknown): string[] {
	const out: string[] = [];
	const pushSplit = (value: string) => {
		for (const part of value.split(/[,\n]+/)) {
			const trimmed = part.trim();
			if (trimmed) out.push(trimmed);
		}
	};
	if (Array.isArray(rawAllowed)) {
		for (const item of rawAllowed) {
			if (typeof item === "string") pushSplit(item);
			else if (typeof item === "number" && Number.isFinite(item)) out.push(String(item));
		}
	} else if (typeof rawAllowed === "string") {
		pushSplit(rawAllowed);
	} else if (typeof rawAllowed === "number" && Number.isFinite(rawAllowed)) {
		out.push(String(rawAllowed));
	}
	if (out.length === 0) {
		if (typeof rawChatId === "string") {
			pushSplit(rawChatId);
		} else if (typeof rawChatId === "number" && Number.isFinite(rawChatId)) {
			out.push(String(rawChatId));
		}
	}
	return [...new Set(out)];
}

export function normalizeStringIdList(raw: unknown): string[] | undefined {
	const out: string[] = [];
	if (Array.isArray(raw)) {
		for (const item of raw) {
			if (typeof item === "string" && item.trim()) out.push(item.trim());
			else if (typeof item === "number" && Number.isFinite(item)) out.push(String(item));
		}
	} else if (typeof raw === "string" && raw.trim()) {
		for (const part of raw.split(/[,\n\s]+/)) {
			if (part.trim()) out.push(part.trim());
		}
	}
	const unique = [...new Set(out)];
	return unique.length > 0 ? unique : undefined;
}

export function toChannelManagerConfig(
	ch: MessagingChannelConfig,
	quietHours: ChannelQuietHours | undefined,
	secret: StoredChannelSecret | null,
): ChannelConfig | null {
	const rawRec = ch as MessagingChannelConfig & {
		botToken?: string;
		appToken?: string;
		appSecret?: string;
		signingSecret?: string;
		headers?: Record<string, string>;
		allowedChatIds?: unknown;
		apiBaseUrl?: string;
	};
	const base = {
		id: ch.id,
		name: ch.name,
		enabled: ch.enabled,
		...(quietHours ? { quietHours } : {}),
		...(Array.isArray(ch.deliverTiers) && ch.deliverTiers.length > 0 ? { deliverTiers: [...ch.deliverTiers] } : {}),
		...(typeof ch.allowApprovals === "boolean" ? { allowApprovals: ch.allowApprovals } : {}),
		...(typeof ch.allowInboundCommands === "boolean" ? { allowInboundCommands: ch.allowInboundCommands } : {}),
		...(Array.isArray(ch.botIds) && ch.botIds.length > 0 ? { botIds: [...ch.botIds] } : {}),
		...(Array.isArray(ch.groupIds) && ch.groupIds.length > 0 ? { groupIds: [...ch.groupIds] } : {}),
		...(Array.isArray(ch.eventTypes) && ch.eventTypes.length > 0 ? { eventTypes: [...ch.eventTypes] } : {}),
		...(ch.minTier && ch.minTier !== "silent_log" ? { minTier: ch.minTier } : {}),
	};
	const apiBaseUrl =
		typeof rawRec.apiBaseUrl === "string" && rawRec.apiBaseUrl.trim() ? rawRec.apiBaseUrl.trim() : undefined;
	if (ch.kind === "telegram") {
		const botToken = rawRec.botToken?.trim() || secret?.botToken || "";
		if (!botToken) return null;
		const allowedChatIds = normalizeAllowedChatIds(rawRec.allowedChatIds, ch.chatId);
		return {
			...base,
			kind: "telegram",
			botToken,
			allowedChatIds,
			...(apiBaseUrl ? { apiBaseUrl } : {}),
		};
	}
	const webhookUrl = ch.webhookUrl?.trim() || "";
	const signingSecret = rawRec.signingSecret?.trim() || secret?.signingSecret || undefined;
	const incomingHeaders =
		rawRec.headers && typeof rawRec.headers === "object" && !Array.isArray(rawRec.headers)
			? Object.fromEntries(
					Object.entries(rawRec.headers).filter(
						(entry): entry is [string, string] => typeof entry[1] === "string",
					),
				)
			: undefined;
	const headers = incomingHeaders && Object.keys(incomingHeaders).length > 0 ? incomingHeaders : secret?.headers;
	const allowedChannelIds = normalizeStringIdList(ch.allowedChannelIds);
	const allowedUserIds = normalizeStringIdList(ch.allowedUserIds);

	if (ch.kind === "slack") {
		const mode = ch.mode === "socket" ? "socket" : "webhook";
		if (mode === "socket") {
			const appToken = rawRec.appToken?.trim() || secret?.appToken || "";
			const botToken = rawRec.botToken?.trim() || secret?.botToken || "";
			if (!appToken || !botToken) return null;
			return {
				...base,
				kind: "slack",
				mode: "socket",
				appToken,
				botToken,
				...(webhookUrl ? { webhookUrl } : {}),
				...(signingSecret ? { signingSecret } : {}),
				...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
				...(apiBaseUrl ? { apiBaseUrl } : {}),
				...(allowedChannelIds ? { allowedChannelIds } : {}),
				...(allowedUserIds ? { allowedUserIds } : {}),
			};
		}
		if (!webhookUrl) return null;
		return {
			...base,
			kind: "slack",
			mode: "webhook",
			webhookUrl,
			...(signingSecret ? { signingSecret } : {}),
			...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
		};
	}

	if (ch.kind === "discord") {
		const mode = ch.mode === "gateway" ? "gateway" : "webhook";
		if (mode === "gateway") {
			const botToken = rawRec.botToken?.trim() || secret?.botToken || "";
			if (!botToken) return null;
			const intents =
				typeof ch.intents === "number" && Number.isFinite(ch.intents) && ch.intents >= 0
					? Math.floor(ch.intents)
					: undefined;
			return {
				...base,
				kind: "discord",
				mode: "gateway",
				botToken,
				...(webhookUrl ? { webhookUrl } : {}),
				...(signingSecret ? { signingSecret } : {}),
				...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
				...(apiBaseUrl ? { apiBaseUrl } : {}),
				...(allowedChannelIds ? { allowedChannelIds } : {}),
				...(allowedUserIds ? { allowedUserIds } : {}),
				...(intents !== undefined ? { intents } : {}),
			};
		}
		if (!webhookUrl) return null;
		return {
			...base,
			kind: "discord",
			mode: "webhook",
			webhookUrl,
			...(signingSecret ? { signingSecret } : {}),
			...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
		};
	}

	if (ch.kind === "feishu") {
		const mode = ch.mode === "ws" ? "ws" : "webhook";
		if (mode === "ws") {
			const appId = ch.appId?.trim() || "";
			const appSecret = rawRec.appSecret?.trim() || secret?.appSecret || "";
			if (!appId || !appSecret) return null;
			const domain = ch.domain === "lark" ? "lark" : ch.domain === "feishu" ? "feishu" : undefined;
			const allowedChatIds = normalizeAllowedChatIds(rawRec.allowedChatIds, ch.chatId);
			return {
				...base,
				kind: "feishu",
				mode: "ws",
				appId,
				appSecret,
				...(domain ? { domain } : {}),
				...(webhookUrl ? { webhookUrl } : {}),
				...(signingSecret ? { signingSecret } : {}),
				...(apiBaseUrl ? { apiBaseUrl } : {}),
				...(allowedChatIds.length > 0 ? { allowedChatIds } : {}),
				...(allowedChannelIds ? { allowedChannelIds } : {}),
				...(allowedUserIds ? { allowedUserIds } : {}),
			};
		}
		if (!webhookUrl) return null;
		return {
			...base,
			kind: "feishu",
			mode: "webhook",
			webhookUrl,
			...(signingSecret ? { signingSecret } : {}),
		};
	}

	if (ch.kind === "webhook") {
		if (!webhookUrl) return null;
		return {
			...base,
			kind: "webhook",
			mode: "webhook",
			webhookUrl,
			...(signingSecret ? { signingSecret } : {}),
			...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
		};
	}
	return null;
}

export function isSensitiveAttachPath(relPath: string): boolean {
	const segments = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
	for (const seg of segments) {
		if (SENSITIVE_ATTACH_DIR_SEGMENTS.has(seg.toLowerCase())) return true;
	}
	const base = (segments[segments.length - 1] ?? "").toLowerCase();
	if (!base) return true;
	if (SENSITIVE_ATTACH_FILENAMES.has(base)) return true;
	if (SENSITIVE_ATTACH_ENV_RE.test(base) && !SAFE_ATTACH_ENV_EXAMPLE_RE.test(base)) return true;
	if (SENSITIVE_ATTACH_EXT_RE.test(base)) return true;
	return false;
}

export function inferAttachmentMimeAndKind(fileName: string): { mimeType: string; kind: BotAttachment["kind"] } {
	const ext = path.extname(fileName).toLowerCase();
	switch (ext) {
		case ".png":
			return { mimeType: "image/png", kind: "image" };
		case ".jpg":
		case ".jpeg":
			return { mimeType: "image/jpeg", kind: "image" };
		case ".gif":
			return { mimeType: "image/gif", kind: "image" };
		case ".webp":
			return { mimeType: "image/webp", kind: "image" };
		case ".svg":
			return { mimeType: "image/svg+xml", kind: "image" };
		case ".mp4":
			return { mimeType: "video/mp4", kind: "video" };
		case ".webm":
			return { mimeType: "video/webm", kind: "video" };
		case ".pdf":
			return { mimeType: "application/pdf", kind: "file" };
		case ".md":
		case ".markdown":
			return { mimeType: "text/markdown", kind: "file" };
		case ".csv":
			return { mimeType: "text/csv", kind: "file" };
		case ".tsv":
			return { mimeType: "text/tab-separated-values", kind: "file" };
		case ".json":
			return { mimeType: "application/json", kind: "file" };
		case ".html":
		case ".htm":
			return { mimeType: "text/html", kind: "file" };
		case ".txt":
		case ".log":
			return { mimeType: "text/plain", kind: "file" };
		case ".xml":
			return { mimeType: "application/xml", kind: "file" };
		case ".yaml":
		case ".yml":
			return { mimeType: "application/yaml", kind: "file" };
		case ".zip":
			return { mimeType: "application/zip", kind: "file" };
		default:
			return { mimeType: "application/octet-stream", kind: "file" };
	}
}

export function normalizeSituationalBriefForHash(brief: string): string {
	return brief
		.replace(/^[ \t]*now:[^\n]*$/gm, "  now:<ts>")
		.replace(/\b(?:sync|overdue|next_check|active)=[^,;)\n]+/g, "age=<rel>");
}

export async function buildSpecialistBrainContext(brainFs: BotBrainFs, maxChars = 6_000): Promise<string> {
	const budget = Math.max(400, Math.floor(maxChars));
	const files = ["USER.md", "MEMORY.md"] as const;
	const contents = await Promise.all(files.map(file => brainFs.readFile(file).catch(() => null)));
	const entries: Array<{ name: string; content: string }> = [];
	for (let i = 0; i < files.length; i++) {
		const raw = contents[i]?.trim();
		if (raw) entries.push({ name: files[i]!, content: raw });
	}
	if (entries.length === 0) return "";
	const sections: string[] = [];
	let remaining = budget - "<brain-context>\n\n</brain-context>".length;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		const openTag = `<brain-file name="${entry.name}">\n`;
		const closeTag = "\n</brain-file>\n";
		const framingLen = openTag.length + closeTag.length;
		if (remaining <= framingLen + 40) break;
		const fairShare = Math.floor(remaining / (entries.length - i));
		const allowedBody = Math.min(remaining - framingLen, Math.max(fairShare, 1_200));
		let body = entry.content;
		if (body.length > allowedBody) {
			const suffix = "\n...[truncated]";
			body = `${body.slice(0, Math.max(0, allowedBody - suffix.length)).trimEnd()}${suffix}`;
		}
		const block = `${openTag}${body}${closeTag}`;
		sections.push(block);
		remaining -= block.length;
	}
	return sections.length > 0 ? `<brain-context>\n${sections.join("")}</brain-context>` : "";
}

export async function stageBotArtifactFile(params: {
	rawPath: string;
	botWorkDir: string;
	runCwd: string;
}): Promise<{ attachment: BotAttachment; relFromRoot: string }> {
	const botWorkDir = path.resolve(params.botWorkDir);
	const runCwd = path.resolve(params.runCwd);
	const allowedRoots = runCwd === botWorkDir ? [botWorkDir] : [runCwd, botWorkDir];

	let resolvedTarget: string | null = null;
	let matchedRoot: string | null = null;
	let relFromRoot = "";
	for (const root of allowedRoots) {
		const normRoot = path.resolve(root);
		const candidate = path.isAbsolute(params.rawPath)
			? path.resolve(params.rawPath)
			: path.resolve(normRoot, params.rawPath);
		if (candidate === normRoot || !candidate.startsWith(`${normRoot}${path.sep}`)) {
			continue;
		}
		const candidateRel = path.relative(normRoot, candidate);
		if (!candidateRel || candidateRel.startsWith("..") || path.isAbsolute(candidateRel)) {
			continue;
		}
		try {
			await fs.lstat(candidate);
			resolvedTarget = candidate;
			matchedRoot = normRoot;
			relFromRoot = candidateRel;
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
				continue;
			}
			throw err;
		}
	}
	if (!resolvedTarget || !matchedRoot) {
		throw new Error("File not found or outside the allowed bot workspace.");
	}
	if (isSensitiveAttachPath(relFromRoot)) {
		throw new Error(`Refusing to attach sensitive file "${relFromRoot}".`);
	}

	const segments = relFromRoot.split(path.sep).filter(Boolean);
	let cursor = matchedRoot;
	for (const seg of segments) {
		cursor = path.join(cursor, seg);
		const segStat = await fs.lstat(cursor);
		if (segStat.isSymbolicLink()) {
			throw new Error("Symlinks cannot be attached via attach_file.");
		}
	}
	const [realRoot, realTarget, targetStat] = await Promise.all([
		fs.realpath(matchedRoot),
		fs.realpath(resolvedTarget),
		fs.lstat(resolvedTarget),
	]);
	if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
		throw new Error("Path must remain inside the bot workspace.");
	}
	if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
		throw new Error("attach_file target must be a regular file.");
	}
	if (targetStat.size > MAX_ATTACH_FILE_BYTES) {
		throw new Error(`File exceeds the 15 MiB attach_file size limit (${formatByteSize(targetStat.size)}).`);
	}

	const baseName = path.basename(realTarget);
	const safeName = sanitizeAttachmentFileName(baseName);
	const attachDir = path.join(botWorkDir, "attachments");
	await fs.mkdir(attachDir, { recursive: true });
	const destPath = path.join(attachDir, `${Date.now()}-${randomUUID().slice(0, 6)}-${safeName}`);
	await fs.copyFile(realTarget, destPath);

	const { mimeType, kind } = inferAttachmentMimeAndKind(baseName);
	let previewUrl: string | undefined;
	if (kind === "image" && mimeType !== "image/svg+xml" && targetStat.size <= MAX_ATTACH_INLINE_PREVIEW_BYTES) {
		try {
			const rawBytes = await fs.readFile(destPath);
			const candidateUrl = `data:${mimeType};base64,${rawBytes.toString("base64")}`;
			if (candidateUrl.length <= MAX_PERSISTED_PREVIEW_CHARS) {
				previewUrl = candidateUrl;
			}
		} catch {
			// non-fatal preview generation
		}
	}

	return {
		relFromRoot,
		attachment: {
			id: randomUUID(),
			kind,
			name: baseName,
			mimeType,
			size: targetStat.size,
			path: destPath,
			...(previewUrl ? { previewUrl } : {}),
		},
	};
}

export async function unlinkManagedBotAttachments(params: {
	attachDir: string;
	candidatePaths: readonly string[];
	referencedPaths: ReadonlySet<string>;
}): Promise<number> {
	if (params.candidatePaths.length === 0) return 0;
	const attachDir = path.resolve(params.attachDir);
	const realAttachDir = await fs.realpath(attachDir).catch(() => null);
	if (!realAttachDir) return 0;
	const uniqueCandidates = [...new Set(params.candidatePaths.map(p => path.resolve(p)))];
	let removed = 0;
	for (const absPath of uniqueCandidates) {
		if (params.referencedPaths.has(absPath)) continue;
		try {
			const st = await fs.lstat(absPath);
			if (st.isSymbolicLink() || !st.isFile()) continue;
			const realParent = await fs.realpath(path.dirname(absPath));
			if (realParent !== realAttachDir && !realParent.startsWith(`${realAttachDir}${path.sep}`)) continue;
			const realFile = path.join(realParent, path.basename(absPath));
			if (params.referencedPaths.has(realFile)) continue;
			await fs.unlink(absPath);
			removed += 1;
		} catch {
			// ignore ENOENT / permission errors during best-effort cleanup
		}
	}
	return removed;
}

export interface OrphanBotFile {
	kind: "session" | "attachment";
	filePath: string;
	size: number;
}

export async function scanOrphanBotFiles(params: {
	sessionRoot: string;
	workRoot: string;
	botAttachDirs: ReadonlySet<string>;
	activeSessions: ReadonlySet<string>;
	referencedAttachments: ReadonlySet<string>;
	retainDays?: number;
	now?: number;
}): Promise<OrphanBotFile[]> {
	const now = params.now ?? Date.now();
	const retainDays = Math.max(1, Math.floor(params.retainDays ?? 30));
	const cutoffMs = now - retainDays * 24 * 60 * 60 * 1000;
	const orphans: OrphanBotFile[] = [];

	const walkSessionDir = async (dirPath: string): Promise<void> => {
		let entries: Array<{
			name: string;
			isDirectory: () => boolean;
			isFile: () => boolean;
			isSymbolicLink: () => boolean;
		}>;
		try {
			entries = await fs.readdir(dirPath, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const full = path.join(dirPath, entry.name);
			if (entry.isDirectory()) {
				await walkSessionDir(full);
			} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				const resolved = path.resolve(full);
				if (params.activeSessions.has(resolved)) continue;
				try {
					const st = await fs.lstat(resolved);
					if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs < cutoffMs) {
						orphans.push({ kind: "session", filePath: resolved, size: st.size });
					}
				} catch {
					// skip unreadable entry
				}
			}
		}
	};

	try {
		const botSessionDirs = await fs.readdir(params.sessionRoot, { withFileTypes: true });
		for (const entry of botSessionDirs) {
			if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
			await walkSessionDir(path.join(params.sessionRoot, entry.name, "sessions"));
		}
	} catch {
		// sessionRoot missing or unreadable
	}

	const attachDirs = new Set<string>(params.botAttachDirs);
	try {
		const workEntries = await fs.readdir(params.workRoot, { withFileTypes: true });
		for (const entry of workEntries) {
			if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
			attachDirs.add(path.resolve(params.workRoot, entry.name, "attachments"));
		}
	} catch {
		// workRoot missing or unreadable
	}

	for (const attachDir of attachDirs) {
		let files: Array<{ name: string; isFile: () => boolean; isSymbolicLink: () => boolean }>;
		try {
			files = await fs.readdir(attachDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const file of files) {
			if (file.isSymbolicLink() || !file.isFile()) continue;
			const resolved = path.resolve(attachDir, file.name);
			if (params.referencedAttachments.has(resolved)) continue;
			try {
				const st = await fs.lstat(resolved);
				if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs < cutoffMs) {
					orphans.push({ kind: "attachment", filePath: resolved, size: st.size });
				}
			} catch {
				// skip unreadable entry
			}
		}
	}

	return orphans;
}

export async function sweepOrphanBotFiles(
	orphans: readonly OrphanBotFile[],
): Promise<{ removedSessions: number; removedAttachments: number; reclaimedBytes: number }> {
	let removedSessions = 0;
	let removedAttachments = 0;
	let reclaimedBytes = 0;
	for (const item of orphans) {
		try {
			await fs.unlink(item.filePath);
			if (item.kind === "session") removedSessions += 1;
			else removedAttachments += 1;
			reclaimedBytes += item.size;
		} catch {
			// ignore ENOENT / busy files
		}
	}
	return { removedSessions, removedAttachments, reclaimedBytes };
}

export async function measureDirBytes(dirPath: string, excludeDirNames?: ReadonlySet<string>): Promise<number> {
	let total = 0;
	let entries: Array<{
		name: string;
		isDirectory: () => boolean;
		isFile: () => boolean;
		isSymbolicLink: () => boolean;
	}>;
	try {
		entries = await fs.readdir(dirPath, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const full = path.join(dirPath, entry.name);
		if (entry.isDirectory()) {
			if (excludeDirNames?.has(entry.name)) continue;
			total += await measureDirBytes(full, excludeDirNames);
		} else if (entry.isFile()) {
			try {
				const st = await fs.lstat(full);
				if (!st.isSymbolicLink() && st.isFile()) total += st.size;
			} catch {
				// skip unreadable entry
			}
		}
	}
	return total;
}

export async function buildLocalDoctorReport(params: {
	now: number;
	dbPath: string;
	integrity: { ok: boolean; messages: string[] };
	sessionRoot: string;
	workRoot: string;
	labRoot: string;
	botAttachDirs: ReadonlySet<string>;
	orphanFiles: readonly OrphanBotFile[];
	agedRows: { agedRuns: number; agedAudit: number; agedLogs: number; total: number };
	lockInfo: { activeCount: number; staleHolders: BotResourceLockHolder[]; staleDiskLockFiles: string[] };
	bots: readonly BotProfile[];
	runningBots: number;
	cachedSidecars: number;
	messagingChannels: readonly MessagingChannelConfig[];
	channelStatuses: readonly ChannelStatusSnapshot[];
	extensions: readonly BotManagedExtensionInfo[];
	routines: readonly BotRoutine[];
}): Promise<BotDoctorReport> {
	const checks: BotDoctorCheck[] = [];

	// 1. SQLite integrity & WAL size
	const [dbStat, walStat] = await Promise.all([
		fs.stat(params.dbPath).catch(() => null),
		fs.stat(`${params.dbPath}-wal`).catch(() => null),
	]);
	const dbBytes = dbStat?.size ?? 0;
	const walBytes = walStat?.size ?? 0;
	const sqliteStatus: BotDoctorCheckStatus =
		!params.integrity.ok || walBytes >= DOCTOR_WAL_ERROR_BYTES
			? "error"
			: walBytes >= DOCTOR_WAL_WARN_BYTES
				? "warn"
				: "ok";
	checks.push({
		id: "sqlite_integrity",
		category: "database",
		status: sqliteStatus,
		title: "SQLite Database & WAL",
		detail: !params.integrity.ok
			? `PRAGMA quick_check failed: ${params.integrity.messages.join("; ") || "unknown integrity error"}`
			: sqliteStatus === "ok"
				? `Database healthy (${formatByteSize(dbBytes)} DB, ${formatByteSize(walBytes)} WAL).`
				: `WAL log is ${formatByteSize(walBytes)} (DB ${formatByteSize(dbBytes)}). Checkpoint recommended.`,
		metric: `${formatByteSize(dbBytes)} DB / ${formatByteSize(walBytes)} WAL`,
		...(sqliteStatus !== "ok" ? { healAction: "wal_checkpoint", healLabel: "Checkpoint WAL" } : {}),
	});

	// 2. Disk usage & orphan files
	const attachDirs = new Set<string>(params.botAttachDirs);
	try {
		const workEntries = await fs.readdir(params.workRoot, { withFileTypes: true });
		for (const entry of workEntries) {
			if (!entry.isSymbolicLink() && entry.isDirectory()) {
				attachDirs.add(path.resolve(params.workRoot, entry.name, "attachments"));
			}
		}
	} catch {
		// ignore missing workRoot
	}
	const [sessionsBytes, botLabBytes, workspacesBytes, attachmentSizes] = await Promise.all([
		measureDirBytes(params.sessionRoot),
		measureDirBytes(params.labRoot),
		measureDirBytes(params.workRoot, new Set(["attachments"])),
		Promise.all([...attachDirs].map(dir => measureDirBytes(dir))),
	]);
	const attachmentsBytes = attachmentSizes.reduce((acc, n) => acc + n, 0);
	const totalDiskBytes = sessionsBytes + attachmentsBytes + botLabBytes + workspacesBytes;
	const orphanBytes = params.orphanFiles.reduce((acc, item) => acc + item.size, 0);
	const diskStatus: BotDoctorCheckStatus =
		totalDiskBytes >= DOCTOR_DISK_ERROR_BYTES
			? "error"
			: totalDiskBytes >= DOCTOR_DISK_WARN_BYTES || params.orphanFiles.length > 0
				? "warn"
				: "ok";
	checks.push({
		id: "disk_usage",
		category: "disk",
		status: diskStatus,
		title: "Bot Storage & Artifacts",
		detail:
			`sessions ${formatByteSize(sessionsBytes)}, attachments ${formatByteSize(attachmentsBytes)}, bot-lab ${formatByteSize(botLabBytes)}, workspaces ${formatByteSize(workspacesBytes)}` +
			(params.orphanFiles.length > 0
				? ` (${params.orphanFiles.length} aged orphan file(s), ${formatByteSize(orphanBytes)} reclaimable)`
				: ""),
		metric: formatByteSize(totalDiskBytes),
		...(diskStatus !== "ok"
			? params.orphanFiles.length > 0
				? { healAction: "sweep_orphan_files", healLabel: "Sweep orphan files" }
				: { healAction: "prune_old_data", healLabel: "Prune old data" }
			: {}),
	});

	// 3. Data retention
	const retentionStatus: BotDoctorCheckStatus = params.agedRows.total >= DOCTOR_RETENTION_WARN_ROWS ? "warn" : "ok";
	checks.push({
		id: "data_retention",
		category: "database",
		status: retentionStatus,
		title: "Data Retention",
		detail:
			params.agedRows.total > 0
				? `${params.agedRows.total} aged rows older than 30d (runs: ${params.agedRows.agedRuns}, audit: ${params.agedRows.agedAudit}, logs: ${params.agedRows.agedLogs}).`
				: "No aged database rows pending pruning.",
		metric: `${params.agedRows.total} aged rows`,
		...(retentionStatus !== "ok" ? { healAction: "prune_old_data", healLabel: "Prune old data" } : {}),
	});

	// 4. Stale locks
	const staleLockCount = params.lockInfo.staleHolders.length + params.lockInfo.staleDiskLockFiles.length;
	const lockStatus: BotDoctorCheckStatus = staleLockCount > 0 ? "warn" : "ok";
	checks.push({
		id: "resource_locks",
		category: "runtime",
		status: lockStatus,
		title: "Workspace & Browser Locks",
		detail:
			staleLockCount > 0
				? `${staleLockCount} stale lock(s) detected (${params.lockInfo.staleHolders.length} orphaned runtime lock, ${params.lockInfo.staleDiskLockFiles.length} leftover disk lock).`
				: params.lockInfo.activeCount > 0
					? `${params.lockInfo.activeCount} active lock(s), 0 stale.`
					: "No active or stale locks.",
		metric: `${params.lockInfo.activeCount} active / ${staleLockCount} stale`,
		...(staleLockCount > 0 ? { healAction: "clear_stale_locks", healLabel: "Clear stale locks" } : {}),
	});

	// 5. Runtime health
	const errorBots = params.bots.filter(b => b.status === "error").length;
	const runtimeStatus: BotDoctorCheckStatus = errorBots > 0 ? "warn" : "ok";
	checks.push({
		id: "runtime_health",
		category: "runtime",
		status: runtimeStatus,
		title: "Local Bot Runtime",
		detail:
			errorBots > 0
				? `${errorBots} bot(s) in error state out of ${params.bots.length} total (${params.runningBots} running, ${params.cachedSidecars} cached sidecars).`
				: `${params.bots.length} bot(s) configured (${params.runningBots} running, ${params.cachedSidecars} cached sidecars).`,
		metric: `${params.bots.length} bots · ${params.runningBots} active`,
	});

	// 6. Channels
	const enabledChannels = params.messagingChannels.filter(ch => ch.enabled);
	const channelErrors = params.channelStatuses
		.filter(st => st.enabled && Boolean(st.lastError?.trim()))
		.map(st => `${st.name || st.id}: ${st.lastError}`);
	const channelStatus: BotDoctorCheckStatus =
		enabledChannels.length === 0
			? "ok"
			: channelErrors.length >= enabledChannels.length
				? "error"
				: channelErrors.length > 0
					? "warn"
					: "ok";
	checks.push({
		id: "channels",
		category: "channels",
		status: channelStatus,
		title: "Messaging Channels",
		detail:
			enabledChannels.length === 0
				? "No messaging channels enabled."
				: channelErrors.length > 0
					? `${channelErrors.length}/${enabledChannels.length} channel(s) reporting errors: ${channelErrors.join("; ")}`
					: `${enabledChannels.length} enabled channel(s) healthy.`,
		metric: `${enabledChannels.length} enabled · ${channelErrors.length} errors`,
	});

	// 7. Extensions
	const quarantinedExts = params.extensions.filter(ext => ext.quarantined);
	const extStatus: BotDoctorCheckStatus = quarantinedExts.length > 0 ? "warn" : "ok";
	checks.push({
		id: "extensions",
		category: "extensions",
		status: extStatus,
		title: "Self-Forged Extensions",
		detail:
			quarantinedExts.length > 0
				? `${quarantinedExts.length} quarantined extension(s): ${quarantinedExts.map(e => e.slug).join(", ")}.`
				: params.extensions.length > 0
					? `${params.extensions.length} managed extension(s) healthy.`
					: "No self-forged extensions installed.",
		metric: `${params.extensions.length} total · ${quarantinedExts.length} quarantined`,
	});

	// 8. Routines
	const enabledRoutines = params.routines.filter(r => r.enabled);
	const circuitBrokenRoutines = params.routines.filter(
		r => !r.enabled && (r.consecutiveFailures ?? 0) >= CIRCUIT_BREAKER_THRESHOLD,
	);
	const failingRoutines = enabledRoutines.filter(r => (r.consecutiveFailures ?? 0) > 0);
	const routineStatus: BotDoctorCheckStatus =
		circuitBrokenRoutines.length > 0 || failingRoutines.length > 0 ? "warn" : "ok";
	checks.push({
		id: "routines",
		category: "runtime",
		status: routineStatus,
		title: "Scheduled Routines",
		detail:
			circuitBrokenRoutines.length > 0 || failingRoutines.length > 0
				? `${circuitBrokenRoutines.length} circuit-broken, ${failingRoutines.length} failing out of ${enabledRoutines.length} enabled routine(s).`
				: `${enabledRoutines.length} enabled routine(s) healthy.`,
		metric: `${enabledRoutines.length} enabled · ${failingRoutines.length + circuitBrokenRoutines.length} failing`,
	});

	let okCount = 0;
	let warnCount = 0;
	let errorCount = 0;
	for (const check of checks) {
		if (check.status === "error") errorCount += 1;
		else if (check.status === "warn") warnCount += 1;
		else okCount += 1;
	}
	const overallStatus: BotDoctorCheckStatus = errorCount > 0 ? "error" : warnCount > 0 ? "warn" : "ok";
	return {
		ok: errorCount === 0,
		status: overallStatus,
		checkedAt: params.now,
		hostMode: "local",
		hostBackend: "local",
		checks,
		summary: {
			ok: okCount,
			warn: warnCount,
			error: errorCount,
		},
	};
}
