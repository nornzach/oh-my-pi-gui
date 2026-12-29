import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { isIP } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as posixPath from "node:path/posix";
import type { Server, ServerWebSocket, Subprocess } from "bun";
import { isValidVaultKeyName } from "../../shared/bot-core/secret-vault";
import { isSensitiveSecretKey } from "../../shared/bot-core/secrets";
import { BOT_SIDECAR_RETRY_YAML } from "../../shared/bot-retry";
import {
	ensureAgentDbSchemaVersion,
	mergeAgentDbCredentials,
	mergeAuthJsonStrings,
	mergeInstalledPluginsJson,
	mergeMarketplacesJson,
	mergeModelsYamlStrings,
} from "./agent-seed";
import type { BotActMode, BotComputerTakeover, BotContainerProfile, BotContainerStats, BotFileEntry } from "./protocol";
import {
	buildSafeTarGzAsync,
	extractSafeTarEntries,
	isAllowedAgentSeedPath,
	parseSafeTarGz,
	type SafeTarEntry,
} from "./safe-tar";
import {
	type ExecInitMessage,
	isBotContainerName,
	MAX_FILE_BODY_BYTES,
	MAX_JSON_BODY_BYTES,
	RequestBodyError,
	readLimitedBody,
	readLimitedJson,
	type SupervisorContainer,
	timingSafeTokenEqual,
	validateCommandEnv,
} from "./supervisor-client";

interface ExecSocket {
	kind: "exec" | "vnc";
	process?: Subprocess<"pipe", "pipe", "pipe" | "ignore">;
	encoder: TextEncoder;
	url?: string;
	container?: string;
	routineToken?: string;
	initialized?: boolean;
	initTimer?: NodeJS.Timeout;
	pendingStdin?: string[];
	pendingBinary?: Uint8Array[];
	closed?: boolean;
}

const CONTAINER_PREFIX = "omp-bot-";
const NETWORK = process.env.OMP_BOT_NETWORK?.trim() || "omp-bot";
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const MIN_COMMAND_TIMEOUT_MS = 1_000;
const MAX_COMMAND_TIMEOUT_MS = 600_000;
const DOCKER_COMMAND_OVERHEAD_MS = 5_000;
const DEFAULT_DOCKER_TIMEOUT_MS = 60_000;
const MAX_DOCKER_OUTPUT_BYTES = 12 * 1024 * 1024;
const BOT_UUID_RE = /^[0-9a-f-]{36}$/;
const EXEC_INIT_TIMEOUT_MS = 15_000;
const MAX_EXEC_EXTRA_ENV_ENTRIES = 64;
const RESERVED_EXEC_ENV_KEYS = new Set([
	"PATH",
	"HOME",
	"OMP_BOT_ID",
	"PI_CODING_AGENT_DIR",
	"OMP_CODING_AGENT_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
	"ACCESSIBILITY_ENABLED",
	"SUPERVISOR_TOKEN",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"NODE_OPTIONS",
]);
const ALLOWED_ACT_MODES = new Set<BotActMode>(["auto", "on", "off"]);
const ALLOWED_TAKEOVER_POLICIES = new Set<BotComputerTakeover>(["fallback", "foreground", "always", "refuse"]);
const ALLOWED_PROFILES = new Set<BotContainerProfile>(["desktop", "headless"]);
const VNC_ASSET_PATH_RE = /^(?:vnc\.html|app\/|core\/|vendor\/|styles\/|images\/|favicon\.ico$)/;
const VNC_ASSET_MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".json": "application/json; charset=utf-8",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
};
const vncAssetCache = new Map<string, { bytes: Uint8Array; contentType: string }>();

const PYTHON_VNC_BRIDGE = [
	"import os, select, socket, sys",
	"s = socket.create_connection(('127.0.0.1', 5900), 10)",
	"s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)",
	"in_fd = sys.stdin.fileno()",
	"out_fd = sys.stdout.fileno()",
	"def write_all(fd, data):",
	"  view = memoryview(data)",
	"  while view:",
	"    n = os.write(fd, view)",
	"    if n <= 0: return False",
	"    view = view[n:]",
	"  return True",
	"try:",
	"  while True:",
	"    r, _, _ = select.select([s, in_fd], [], [], 30)",
	"    if s in r:",
	"      data = s.recv(65536)",
	"      if not data: break",
	"      if not write_all(out_fd, data): break",
	"    if in_fd in r:",
	"      data = os.read(in_fd, 65536)",
	"      if not data: break",
	"      s.sendall(data)",
	"finally:",
	"  s.close()",
].join("\n");

const gatewayClientsLocks = new Map<string, Promise<unknown>>();
const botGatewayTokens = new Map<string, string>();

async function withGatewayFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
	const previous = gatewayClientsLocks.get(filePath) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(fn);
	gatewayClientsLocks.set(filePath, next);
	try {
		return await next;
	} finally {
		if (gatewayClientsLocks.get(filePath) === next) gatewayClientsLocks.delete(filePath);
	}
}

export interface AuthGatewayClientEntry {
	tokenSha256: string;
	models?: string[];
}

/**
 * Atomically add/update or revoke a per-bot scoped token in the `omp auth-gateway`
 * `--clients` JSON file (storing only its SHA-256 hex digest with mode 0600).
 */
export async function updateAuthGatewayClientsFile(
	clientsFilePath: string,
	clientName: string,
	entry: AuthGatewayClientEntry | null,
): Promise<void> {
	await withGatewayFileLock(clientsFilePath, async () => {
		let current: Record<string, AuthGatewayClientEntry> = {};
		try {
			const raw = await fs.readFile(clientsFilePath, "utf8");
			const parsed = JSON.parse(raw) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				current = { ...(parsed as Record<string, AuthGatewayClientEntry>) };
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		if (entry === null) {
			delete current[clientName];
		} else {
			current[clientName] = entry;
		}
		await fs.mkdir(path.dirname(clientsFilePath), { recursive: true, mode: 0o700 });
		const tmpPath = `${clientsFilePath}.${randomBytes(6).toString("hex")}.tmp`;
		await fs.writeFile(tmpPath, `${JSON.stringify(current, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		await fs.rename(tmpPath, clientsFilePath);
	});
}

/** Build a container-side `models.yml` routing model calls through the host `omp auth-gateway`. */
export function buildGatewayModelsYaml(gatewayUrl: string, token: string): string {
	const cleanUrl = gatewayUrl.replace(/\/+$/, "");
	return [
		"providers:",
		"  gateway:",
		'    transport: "pi-native"',
		`    baseUrl: ${JSON.stringify(cleanUrl)}`,
		`    apiKey: ${JSON.stringify(token)}`,
		"",
	].join("\n");
}

async function provisionBotGatewayAuth(container: string, botId: string): Promise<void> {
	const gatewayUrl = process.env.OMP_BOT_AUTH_GATEWAY_URL?.trim();
	const clientsFile = process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE?.trim();
	if (!gatewayUrl || !clientsFile) return;

	// Verify container still exists before minting a gateway credential so DELETE races cannot orphan tokens.
	const inspect = await docker(["inspect", "-f", "{{.State.Running}}", container], undefined, 10_000);
	if (inspect.exitCode !== 0) {
		throw new Error(`Bot container ${container} is not available for gateway auth provisioning.`);
	}

	let token = botGatewayTokens.get(botId);
	if (!token) {
		token = randomBytes(32).toString("base64url");
		botGatewayTokens.set(botId, token);
	}
	const modelsAllowlistRaw = process.env.OMP_BOT_AUTH_GATEWAY_MODELS?.trim();
	const models = modelsAllowlistRaw
		? modelsAllowlistRaw
				.split(",")
				.map(item => item.trim())
				.filter(Boolean)
		: undefined;
	const tokenSha256 = createHash("sha256").update(token).digest("hex");
	await updateAuthGatewayClientsFile(clientsFile, `bot-${botId}`, {
		tokenSha256,
		...(models && models.length > 0 ? { models } : {}),
	});
	const modelsYaml = buildGatewayModelsYaml(gatewayUrl, token);
	const written = await docker(
		[
			"exec",
			"-i",
			container,
			"sh",
			"-c",
			"umask 077 && mkdir -p /data/.omp/agent && rm -f /data/.omp/agent/auth.json /data/.omp/agent/agent.db && cat > /data/.omp/agent/models.yml",
		],
		modelsYaml,
		15_000,
	);
	if (written.exitCode !== 0) {
		throw new Error(written.stderr.trim() || "Failed to write container gateway models.yml.");
	}
}

async function revokeBotGatewayAuth(botId: string): Promise<void> {
	botGatewayTokens.delete(botId);
	const clientsFile = process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE?.trim();
	if (!clientsFile) return;
	await updateAuthGatewayClientsFile(clientsFile, `bot-${botId}`, null).catch(() => undefined);
}

export function validateExecInitMessage(
	raw: unknown,
): { ok: true; value: ExecInitMessage } | { ok: false; error: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "exec_init message must be a JSON object." };
	}
	const rec = raw as Record<string, unknown>;
	if (rec.type !== "exec_init") {
		return { ok: false, error: "First exec WebSocket frame must be exec_init." };
	}
	if (rec.model !== undefined && typeof rec.model !== "string") {
		return { ok: false, error: "Invalid model." };
	}
	if (rec.instructions !== undefined && typeof rec.instructions !== "string") {
		return { ok: false, error: "Invalid instructions." };
	}
	if (rec.approvalMode !== undefined && typeof rec.approvalMode !== "string") {
		return { ok: false, error: "Invalid approvalMode." };
	}
	if (
		rec.actMode !== undefined &&
		(typeof rec.actMode !== "string" || !ALLOWED_ACT_MODES.has(rec.actMode as BotActMode))
	) {
		return { ok: false, error: "Invalid actMode." };
	}
	if (rec.computerEnabled !== undefined && typeof rec.computerEnabled !== "boolean") {
		return { ok: false, error: "Invalid computerEnabled." };
	}
	if (
		rec.computerTakeover !== undefined &&
		(typeof rec.computerTakeover !== "string" ||
			!ALLOWED_TAKEOVER_POLICIES.has(rec.computerTakeover as BotComputerTakeover))
	) {
		return { ok: false, error: "Invalid computerTakeover." };
	}
	if (rec.crossInstance !== undefined && typeof rec.crossInstance !== "boolean") {
		return { ok: false, error: "Invalid crossInstance." };
	}
	let validatedExtraEnv: Record<string, string> | undefined;
	if (rec.extraEnv !== undefined) {
		if (!rec.extraEnv || typeof rec.extraEnv !== "object" || Array.isArray(rec.extraEnv)) {
			return { ok: false, error: "Invalid extraEnv." };
		}
		const entries = Object.entries(rec.extraEnv as Record<string, unknown>);
		if (entries.length > MAX_EXEC_EXTRA_ENV_ENTRIES) {
			return { ok: false, error: `extraEnv exceeds maximum of ${MAX_EXEC_EXTRA_ENV_ENTRIES} entries.` };
		}
		const clean: Record<string, string> = {};
		for (const [key, val] of entries) {
			if (!isValidVaultKeyName(key) || RESERVED_EXEC_ENV_KEYS.has(key)) {
				return { ok: false, error: `Invalid extraEnv key "${key}".` };
			}
			if (typeof val !== "string" || val.includes("\0")) {
				return { ok: false, error: `Invalid extraEnv value for "${key}".` };
			}
			clean[key] = val;
		}
		if (entries.length > 0) {
			validatedExtraEnv = clean;
		}
	}
	return {
		ok: true,
		value: {
			type: "exec_init",
			...(typeof rec.model === "string" ? { model: rec.model } : {}),
			...(typeof rec.instructions === "string" ? { instructions: rec.instructions } : {}),
			...(typeof rec.approvalMode === "string" ? { approvalMode: rec.approvalMode } : {}),
			...(typeof rec.actMode === "string" ? { actMode: rec.actMode as BotActMode } : {}),
			...(typeof rec.computerEnabled === "boolean" ? { computerEnabled: rec.computerEnabled } : {}),
			...(typeof rec.computerTakeover === "string"
				? { computerTakeover: rec.computerTakeover as BotComputerTakeover }
				: {}),
			...(typeof rec.crossInstance === "boolean" ? { crossInstance: rec.crossInstance } : {}),
			...(validatedExtraEnv ? { extraEnv: validatedExtraEnv } : {}),
		},
	};
}

export function validateVncAssetPath(rawPath: string): string | null {
	const cleaned = rawPath.replace(/^\/+/, "");
	const target = cleaned === "" ? "vnc.html" : cleaned;
	if (target.includes("\0") || target.includes("\\") || target.includes("..")) return null;
	if (!VNC_ASSET_PATH_RE.test(target)) return null;
	return target;
}

const containerLocks = new Map<string, Promise<unknown>>();

async function withContainerLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
	const previous = containerLocks.get(id) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(fn);
	containerLocks.set(id, next);
	try {
		return await next;
	} finally {
		if (containerLocks.get(id) === next) containerLocks.delete(id);
	}
}

export function validateContainerFilePath(rawPath: string): string | null {
	if (!rawPath || /[\0\\\r\n]/.test(rawPath)) return null;
	if (!rawPath.startsWith("/")) return null;
	const segments = rawPath.split("/");
	if (segments.includes("..")) return null;
	const normalized = posixPath.normalize(rawPath);
	if (normalized !== "/data" && !normalized.startsWith("/data/")) return null;
	return normalized;
}

export function parseDockerMemoryMb(raw: string): number | null {
	const match = /^([0-9]+(?:\.[0-9]+)?)\s*(B|KiB|MiB|GiB|TiB|kB|MB|GB|TB)$/i.exec(raw.trim());
	if (!match) return null;
	const value = Number(match[1]);
	if (!Number.isFinite(value)) return null;
	const unit = match[2]!.toLowerCase();
	switch (unit) {
		case "b":
			return value / (1024 * 1024);
		case "kib":
			return value / 1024;
		case "kb":
			return value / 1000;
		case "mib":
			return value;
		case "mb":
			return (value * 1_000_000) / (1024 * 1024);
		case "gib":
			return value * 1024;
		case "gb":
			return (value * 1_000_000_000) / (1024 * 1024);
		case "tib":
			return value * 1024 * 1024;
		case "tb":
			return (value * 1_000_000_000_000) / (1024 * 1024);
		default:
			return null;
	}
}

export function parseDockerStatsJson(
	botId: string,
	container: SupervisorContainer,
	rawLine: string,
): BotContainerStats {
	const collectedAt = Date.now();
	const uptimeSec =
		container.state === "running" && container.startedAt
			? Math.max(0, Math.floor((collectedAt - container.startedAt) / 1000))
			: null;
	const base: BotContainerStats = {
		botId,
		state: container.state,
		profile: container.profile ?? "desktop",
		image: container.image ?? null,
		cpuPercent: null,
		memoryUsageMb: null,
		memoryLimitMb: container.memoryMb ?? null,
		memoryPercent: null,
		pids: null,
		uptimeSec,
		collectedAt,
	};
	if (!rawLine.trim()) return base;
	try {
		const parsed = JSON.parse(rawLine) as {
			CPUPerc?: string;
			MemUsage?: string;
			MemPerc?: string;
			PIDs?: string;
		};
		if (typeof parsed.CPUPerc === "string") {
			const cpu = Number.parseFloat(parsed.CPUPerc.replace(/%$/, ""));
			if (Number.isFinite(cpu)) base.cpuPercent = Math.round(cpu * 10) / 10;
		}
		if (typeof parsed.MemPerc === "string") {
			const memPct = Number.parseFloat(parsed.MemPerc.replace(/%$/, ""));
			if (Number.isFinite(memPct)) base.memoryPercent = Math.round(memPct * 10) / 10;
		}
		if (typeof parsed.MemUsage === "string") {
			const [usagePart, limitPart] = parsed.MemUsage.split("/").map(part => part.trim());
			const usageMb = usagePart ? parseDockerMemoryMb(usagePart) : null;
			const limitMb = limitPart ? parseDockerMemoryMb(limitPart) : null;
			if (usageMb !== null) base.memoryUsageMb = Math.round(usageMb * 10) / 10;
			if (limitMb !== null) base.memoryLimitMb = Math.round(limitMb * 10) / 10;
		}
		if (typeof parsed.PIDs === "string") {
			const pids = Number.parseInt(parsed.PIDs, 10);
			if (Number.isFinite(pids)) base.pids = pids;
		}
	} catch {
		// fall back to inspect-derived baseline
	}
	return base;
}

function resolveTrustedImage(profile: BotContainerProfile, requestedImage?: unknown): string {
	const desktopImage = process.env.OMP_BOT_IMAGE?.trim() || "ghcr.io/nornzach/omp-bot-desktop:latest";
	const headlessImage = process.env.OMP_BOT_HEADLESS_IMAGE?.trim() || "ghcr.io/nornzach/omp-bot-headless:latest";
	const defaultForProfile = profile === "headless" ? headlessImage : desktopImage;
	if (typeof requestedImage === "string" && requestedImage.trim()) {
		const clean = requestedImage.trim();
		if (clean === desktopImage || clean === headlessImage) return clean;
	}
	return defaultForProfile;
}

function containerName(id: string): string {
	return `${CONTAINER_PREFIX}${id}`;
}

async function readDockerStreamText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			const remaining = maxBytes - total;
			if (remaining <= 0) {
				await reader.cancel().catch(() => undefined);
				break;
			}
			const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
			chunks.push(slice);
			total += slice.byteLength;
		}
	} catch {
		// stream closed/cancelled
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(out);
}

async function docker(
	args: string[],
	stdin?: string,
	timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS,
	extraEnv?: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	const child = Bun.spawn(["docker", ...args], {
		stdin: stdin === undefined ? "ignore" : "pipe",
		stdout: "pipe",
		stderr: "pipe",
		...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
	});
	let timedOut = false;
	const timer =
		timeoutMs > 0
			? setTimeout(() => {
					timedOut = true;
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore already exited child
					}
				}, timeoutMs)
			: null;
	if (stdin !== undefined && child.stdin && typeof child.stdin !== "number" && "write" in child.stdin) {
		child.stdin.write(stdin);
		child.stdin.end();
	}
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			readDockerStreamText(child.stdout, MAX_DOCKER_OUTPUT_BYTES),
			readDockerStreamText(child.stderr, MAX_DOCKER_OUTPUT_BYTES),
			child.exited,
		]);
		if (timedOut) {
			return { stdout, stderr: stderr || `Docker command timed out after ${timeoutMs}ms.`, exitCode: 124 };
		}
		return { stdout, stderr, exitCode };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function dockerBytes(
	args: string[],
	stdin?: Uint8Array,
	timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS,
): Promise<{ stdout: Uint8Array; stderr: string; exitCode: number }> {
	const child = Bun.spawn(["docker", ...args], {
		stdin: stdin === undefined ? "ignore" : "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	let timedOut = false;
	const timer =
		timeoutMs > 0
			? setTimeout(() => {
					timedOut = true;
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
				}, timeoutMs)
			: null;
	if (stdin !== undefined && child.stdin && typeof child.stdin !== "number" && "write" in child.stdin) {
		child.stdin.write(stdin);
		child.stdin.end();
	}
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).arrayBuffer(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (timedOut) {
			return {
				stdout: new Uint8Array(stdout),
				stderr: stderr || `Docker command timed out after ${timeoutMs}ms.`,
				exitCode: 124,
			};
		}
		return { stdout: new Uint8Array(stdout), stderr, exitCode };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

interface DockerInspect {
	Id: string;
	Name: string;
	State: { Status: string; StartedAt?: string };
	Config?: { Image?: string; Labels?: Record<string, string> };
	HostConfig?: { NanoCpus?: number; Memory?: number };
	NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
}

export interface SupervisorContainerInspection {
	exists: boolean;
	attached: boolean;
	state?: SupervisorContainer["state"];
}

export type DockerRunner = (
	args: string[],
	stdin?: string,
	timeoutMs?: number,
	extraEnv?: Record<string, string>,
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export type DockerBytesRunner = (
	args: string[],
	stdin?: Uint8Array,
	timeoutMs?: number,
) => Promise<{ stdout: Uint8Array; stderr: string; exitCode: number }>;

export interface SupervisorDependencies {
	inspectContainer?: (name: string) => Promise<SupervisorContainerInspection>;
	token?: string;
	deleteVolume?: (name: string) => Promise<void>;
	seedDir?: string;
	runDocker?: DockerRunner;
	runDockerBytes?: DockerBytesRunner;
	spawnExec?: (container: string, args: string[]) => Subprocess<"pipe", "pipe", "pipe">;
}

async function inspectContainerByName(name: string): Promise<
	SupervisorContainerInspection & {
		container: SupervisorContainer;
	}
> {
	const result = await docker(["inspect", name], undefined, 15_000);
	if (result.exitCode !== 0) {
		return {
			exists: false,
			attached: false,
			state: "missing",
			container: { id: "", name, state: "missing", ip: null },
		};
	}
	const info = JSON.parse(result.stdout) as DockerInspect[];
	const container = info[0];
	if (!container) {
		return {
			exists: false,
			attached: false,
			state: "missing",
			container: { id: "", name, state: "missing", ip: null },
		};
	}
	const state =
		container.State.Status === "running" ? "running" : container.State.Status === "exited" ? "stopped" : "error";
	const attached = Object.hasOwn(container.NetworkSettings.Networks, NETWORK);
	const labelProfile = container.Config?.Labels?.["omp.bot.profile"];
	const image = container.Config?.Image ?? null;
	const profile: BotContainerProfile =
		labelProfile === "headless" || (labelProfile !== "desktop" && image?.includes("headless"))
			? "headless"
			: "desktop";
	const nanoCpus = container.HostConfig?.NanoCpus;
	const cpus = typeof nanoCpus === "number" && nanoCpus > 0 ? Math.round((nanoCpus / 1e9) * 10) / 10 : null;
	const memBytes = container.HostConfig?.Memory;
	const memoryMb = typeof memBytes === "number" && memBytes > 0 ? Math.round(memBytes / (1024 * 1024)) : null;
	const parsedStart = container.State.StartedAt ? Date.parse(container.State.StartedAt) : Number.NaN;
	const startedAt = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : null;
	return {
		exists: true,
		attached,
		state,
		container: {
			id: container.Id,
			name: container.Name.replace(/^\//, ""),
			state,
			ip: container.NetworkSettings.Networks[NETWORK]?.IPAddress ?? null,
			profile,
			image,
			cpus,
			memoryMb,
			startedAt,
		},
	};
}

async function inspectContainer(id: string): Promise<SupervisorContainer> {
	const name = containerName(id);
	return (await inspectContainerByName(name)).container;
}

async function validateExecContainer(
	container: string | null,
	dependencies: SupervisorDependencies,
): Promise<Response | null> {
	if (!container || !isBotContainerName(container)) {
		return Response.json({ error: "Invalid bot container." }, { status: 400 });
	}
	const inspection = await (dependencies.inspectContainer ?? inspectContainerByName)(container);
	if (!inspection.exists) return Response.json({ error: "Container not found." }, { status: 404 });
	if (!inspection.attached) {
		return Response.json({ error: "Container is not attached to the omp-bot network." }, { status: 403 });
	}
	if (inspection.state !== undefined && inspection.state !== "running") {
		return Response.json({ error: `Container is not running (state: ${inspection.state}).` }, { status: 409 });
	}
	return null;
}

const MAX_CONTAINER_DNS_SERVERS = 3;

export function resolveBotDnsArgs(rawOverride?: string): string[] {
	const raw = (rawOverride ?? process.env.OMP_BOT_DNS)?.trim();
	if (!raw) return [];
	const seen = new Set<string>();
	const args: string[] = [];
	for (const token of raw.split(/[\s,]+/)) {
		const trimmed = token.trim();
		if (!trimmed || isIP(trimmed) === 0 || seen.has(trimmed)) continue;
		seen.add(trimmed);
		args.push("--dns", trimmed);
		if (seen.size >= MAX_CONTAINER_DNS_SERVERS) break;
	}
	return args;
}

const PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"PI_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"no_proxy",
] as const;

async function ensureBotNetwork(): Promise<void> {
	const inspected = await docker(["network", "inspect", NETWORK], undefined, 10_000);
	if (inspected.exitCode === 0) return;
	const created = await docker(
		["network", "create", "--driver", "bridge", "--opt", "com.docker.network.bridge.enable_icc=false", NETWORK],
		undefined,
		15_000,
	);
	if (created.exitCode !== 0) {
		// Fall back for Podman / rootless bridge drivers that do not accept enable_icc.
		await docker(["network", "create", NETWORK], undefined, 15_000);
	}
}

async function isReadableLocalDir(dirPath: string): Promise<boolean> {
	try {
		const st = await fs.stat(dirPath);
		return st.isDirectory();
	} catch {
		return false;
	}
}

export async function ensureContainerImage(
	image: string,
	forcePull: boolean,
	runDocker: DockerRunner = docker,
): Promise<void> {
	if (forcePull) {
		const pulled = await runDocker(["pull", image], undefined, 300_000);
		if (pulled.exitCode !== 0) {
			throw new Error(pulled.stderr.trim() || `Could not pull image ${image}.`);
		}
		return;
	}
	const inspected = await runDocker(["image", "inspect", image], undefined, 15_000);
	if (inspected.exitCode !== 0) {
		const pulled = await runDocker(["pull", image], undefined, 300_000);
		if (pulled.exitCode !== 0) {
			throw new Error(pulled.stderr.trim() || `Could not pull image ${image}.`);
		}
	}
}

async function createContainer(
	id: string,
	options?: { profile?: unknown; image?: unknown; cpus?: unknown; memoryMb?: unknown; pull?: unknown },
): Promise<SupervisorContainer> {
	if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid bot id.");
	const existing = await inspectContainer(id);
	if (existing.state !== "missing") return existing;
	await ensureBotNetwork();
	const name = containerName(id);
	const volume = `${name}-data`;
	const profile: BotContainerProfile =
		typeof options?.profile === "string" && ALLOWED_PROFILES.has(options.profile as BotContainerProfile)
			? (options.profile as BotContainerProfile)
			: "desktop";
	const image = resolveTrustedImage(profile, options?.image);
	await ensureContainerImage(image, options?.pull === true);
	const defaultCpus = profile === "headless" ? 1 : Number(process.env.OMP_BOT_CPUS ?? 2);
	const rawCpus = Number(options?.cpus ?? defaultCpus);
	const cpus = String(Number.isFinite(rawCpus) && rawCpus >= 0.5 && rawCpus <= 16 ? rawCpus : defaultCpus);
	const defaultMem = profile === "headless" ? 1024 : Number(process.env.OMP_BOT_MEMORY_MB ?? 4096);
	const rawMem = Number(options?.memoryMb ?? defaultMem);
	const memory = `${Number.isFinite(rawMem) && rawMem >= 256 && rawMem <= 32_768 ? Math.round(rawMem) : defaultMem}m`;
	const useAuthGateway = Boolean(
		process.env.OMP_BOT_AUTH_GATEWAY_URL?.trim() && process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE?.trim(),
	);
	const authFile = useAuthGateway ? undefined : process.env.OMP_BOT_AUTH_FILE?.trim();
	const agentSeedDir = process.env.OMP_BOT_AGENT_SEED_DIR?.trim();
	// Prefer supervisor-mounted seed dir copied over `docker exec` (works on Windows, non-1000 Linux UID, and auth-gateway mode).
	const localSupervisorSeed = agentSeedDir ? await isReadableLocalDir(agentSeedDir) : false;
	const mountSeedIntoBot = Boolean(agentSeedDir && !localSupervisorSeed && !useAuthGateway);
	const proxyRunArgs: string[] = [];
	for (const key of PROXY_ENV_KEYS) {
		const val = process.env[key]?.trim();
		if (val) proxyRunArgs.push("-e", `${key}=${val}`);
	}
	const dnsRunArgs = resolveBotDnsArgs();
	await docker(["volume", "create", volume]);
	const runArgs = [
		"run",
		"-d",
		"--name",
		name,
		"--network",
		NETWORK,
		"--add-host=host.docker.internal:host-gateway",
		...dnsRunArgs,
		"--restart",
		"unless-stopped",
		"--label",
		"omp.bot.managed=true",
		"--label",
		`omp.bot.profile=${profile}`,
		"--cpus",
		cpus,
		"--memory",
		memory,
		"--memory-swap",
		memory,
		"--pids-limit",
		"4096",
		"--ipc",
		"private",
		"--cgroupns",
		"private",
		...(profile === "desktop" ? ["--shm-size", "512m"] : []),
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--read-only",
		"--tmpfs",
		"/tmp:rw,noexec,nosuid,size=512m",
		"--tmpfs",
		"/run:rw,noexec,nosuid,size=64m",
		...proxyRunArgs,
		"-v",
		`${volume}:/data`,
		...(authFile && !localSupervisorSeed ? ["-v", `${authFile}:/data/.omp/agent/auth.json:ro`] : []),
		...(mountSeedIntoBot ? ["-v", `${agentSeedDir}:/omp-seed:ro`] : []),
		image,
	];
	const created = await docker(runArgs, undefined, 120_000);
	if (created.exitCode !== 0) throw new Error(created.stderr.trim() || "Could not create bot container.");
	if (useAuthGateway) {
		await provisionBotGatewayAuth(name, id);
		if (localSupervisorSeed && agentSeedDir) {
			await seedContainerAgentFilesFromSupervisor(name, agentSeedDir, { skipAuth: true });
		}
	} else if (localSupervisorSeed && agentSeedDir) {
		await seedContainerAgentFilesFromSupervisor(name, agentSeedDir, { skipAuth: false });
	} else if (mountSeedIntoBot) {
		await seedContainerAgentFiles(name);
	}
	return await inspectContainer(id);
}

async function readContainerFileText(
	containerNameValue: string,
	containerPath: string,
	runDocker: DockerRunner = docker,
): Promise<string | null> {
	const res = await runDocker(["exec", containerNameValue, "cat", "--", containerPath], undefined, 10_000);
	return res.exitCode === 0 ? res.stdout : null;
}

async function readContainerFileBytes(
	containerNameValue: string,
	containerPath: string,
	runDockerBytes: DockerBytesRunner = dockerBytes,
): Promise<Uint8Array | null> {
	const res = await runDockerBytes(["exec", containerNameValue, "cat", "--", containerPath], undefined, 10_000);
	return res.exitCode === 0 && res.stdout.byteLength > 0 ? res.stdout : null;
}

async function writeContainerFileBytes(
	containerNameValue: string,
	containerPath: string,
	bytes: Uint8Array,
	options?: { onlyIfMissing?: boolean; removeSqliteSidecars?: boolean; runDockerBytes?: DockerBytesRunner },
): Promise<void> {
	const writeAtomic =
		'umask 077 && tmp="$1.tmp.$$" && trap \'rm -f -- "$tmp"\' EXIT && cat > "$tmp" && chmod 600 "$tmp" && mv -f -- "$tmp" "$1" && trap - EXIT';
	const cleanSidecars = options?.removeSqliteSidecars ? ' && rm -f -- "$1-wal" "$1-shm"' : "";
	const script = options?.onlyIfMissing
		? `mkdir -p "$(dirname -- "$1")" && if [ ! -s "$1" ]; then ${writeAtomic}; fi`
		: `mkdir -p "$(dirname -- "$1")" && ${writeAtomic}${cleanSidecars}`;
	const runner = options?.runDockerBytes ?? dockerBytes;
	const res = await runner(["exec", "-i", containerNameValue, "sh", "-c", script, "sh", containerPath], bytes, 15_000);
	if (res.exitCode !== 0) {
		throw new Error(res.stderr.trim() || `Failed to write ${containerPath} (exit ${res.exitCode}).`);
	}
}

function repairAndCheckpointAgentDb(dbPath: string): void {
	const db = new Database(dbPath);
	try {
		db.exec("PRAGMA busy_timeout = 5000;");
		ensureAgentDbSchemaVersion(db);
		db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
	} finally {
		db.close();
	}
}

const SAFE_PROVIDER_NAME_RE = /^[a-zA-Z0-9._-]{1,80}$/;

function parseProviderCsvParam(raw: string | null): string[] {
	if (!raw) return [];
	return [
		...new Set(
			raw
				.split(",")
				.map(p => p.trim())
				.filter(p => SAFE_PROVIDER_NAME_RE.test(p)),
		),
	];
}

/**
 * Smart-merge extracted seed files into the supervisor's host-level seed directory (`/omp-seed`)
 * so newly created bot containers inherit synced credentials, models, MCP servers, config, and skills
 * even when 0 bot containers exist at migration time.
 */
export async function applySeedToHostDir(
	targetSeedDir: string,
	sourceDir: string,
	options?: {
		preferSeed?: boolean;
		removedProviders?: readonly string[];
		removedCredentialProviders?: readonly string[];
		removedAuthJsonProviders?: readonly string[];
	},
): Promise<void> {
	const preferSeed = options?.preferSeed === true;
	const removedProviders = (options?.removedProviders ?? []).map(p => p.trim()).filter(Boolean);
	const removedCredentialProviders = (options?.removedCredentialProviders ?? []).map(p => p.trim()).filter(Boolean);
	const removedAuthJsonProviders = (options?.removedAuthJsonProviders ?? []).map(p => p.trim()).filter(Boolean);
	await fs.mkdir(targetSeedDir, { recursive: true, mode: 0o700 });

	const seedAgentDbPath = path.join(sourceDir, "agent.db");
	let seedDbBytes: Uint8Array | null = null;
	try {
		const bytes = new Uint8Array(await fs.readFile(seedAgentDbPath));
		if (bytes.byteLength > 0) seedDbBytes = bytes;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	if (seedDbBytes !== null || removedCredentialProviders.length > 0) {
		const targetDbPath = path.join(targetSeedDir, "agent.db");
		const existingStat = await fs.stat(targetDbPath).catch(() => null);
		if ((!existingStat || existingStat.size === 0) && seedDbBytes !== null) {
			await fs.writeFile(targetDbPath, seedDbBytes, { mode: 0o600 });
			repairAndCheckpointAgentDb(targetDbPath);
			await fs.chmod(targetDbPath, 0o600).catch(() => undefined);
		} else if (existingStat && existingStat.size > 0) {
			await mergeAgentDbCredentials(targetDbPath, seedDbBytes, {
				preferSeedApiKey: preferSeed,
				removedCredentialProviders,
			});
			repairAndCheckpointAgentDb(targetDbPath);
			await fs.chmod(targetDbPath, 0o600).catch(() => undefined);
		}
	}

	const seedModelsPath = path.join(sourceDir, "models.yml");
	let seedModelsText: string | null = null;
	try {
		const raw = await fs.readFile(seedModelsPath, "utf8");
		if (raw.trim()) seedModelsText = raw;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	if (seedModelsText !== null || removedProviders.length > 0) {
		const targetModelsPath = path.join(targetSeedDir, "models.yml");
		const existingModels = await fs.readFile(targetModelsPath, "utf8").catch(() => null);
		if (existingModels !== null || seedModelsText !== null) {
			const merged = mergeModelsYamlStrings(existingModels, seedModelsText ?? "", {
				preferSeed,
				removedProviders,
			});
			await fs.writeFile(targetModelsPath, merged, { encoding: "utf8", mode: 0o600 });
		}
	}

	const seedAuthPath = path.join(sourceDir, "auth.json");
	let seedAuthText: string | null = null;
	try {
		const raw = await fs.readFile(seedAuthPath, "utf8");
		if (raw.trim()) seedAuthText = raw;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	if (seedAuthText !== null || removedAuthJsonProviders.length > 0) {
		const targetAuthPath = path.join(targetSeedDir, "auth.json");
		const existingAuth = await fs.readFile(targetAuthPath, "utf8").catch(() => null);
		if (existingAuth !== null || seedAuthText !== null) {
			const merged = mergeAuthJsonStrings(existingAuth, seedAuthText ?? "", {
				preferSeed,
				removedProviders: removedAuthJsonProviders,
			});
			await fs.writeFile(targetAuthPath, merged, { encoding: "utf8", mode: 0o600 });
		}
	}

	const seedMcpPath = path.join(sourceDir, "mcp.json");
	try {
		const seedMcp = await fs.readFile(seedMcpPath, "utf8");
		if (seedMcp.trim()) {
			const targetMcpPath = path.join(targetSeedDir, "mcp.json");
			const existingMcp = await fs.readFile(targetMcpPath, "utf8").catch(() => null);
			const merged = mergeMcpJsonStrings(existingMcp, seedMcp, { includeSecrets: true, preferSeed: true });
			await fs.writeFile(targetMcpPath, merged, { encoding: "utf8", mode: 0o600 });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}

	const seedCfgPath = path.join(sourceDir, "config.yml");
	try {
		const seedCfg = await fs.readFile(seedCfgPath);
		if (seedCfg.byteLength > 0) {
			await fs.writeFile(path.join(targetSeedDir, "config.yml"), seedCfg, { mode: 0o600 });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}

	const copyTreeSafe = async (srcRoot: string, dstRoot: string): Promise<void> => {
		let items: Array<{
			name: string;
			isDirectory: () => boolean;
			isFile: () => boolean;
			isSymbolicLink: () => boolean;
		}>;
		try {
			items = await fs.readdir(srcRoot, { withFileTypes: true });
		} catch {
			return;
		}
		await fs.mkdir(dstRoot, { recursive: true, mode: 0o700 });
		for (const item of items) {
			if (item.isSymbolicLink() || item.name === "." || item.name === "..") continue;
			const srcFull = path.join(srcRoot, item.name);
			const dstFull = path.join(dstRoot, item.name);
			if (item.isDirectory()) {
				await copyTreeSafe(srcFull, dstFull);
			} else if (item.isFile()) {
				const [st, bytes] = await Promise.all([
					fs.stat(srcFull).catch(() => null),
					fs.readFile(srcFull).catch(() => null),
				]);
				if (bytes && bytes.byteLength > 0) {
					const mode = st && (st.mode & 0o111) !== 0 ? 0o700 : 0o600;
					await fs.writeFile(dstFull, bytes, { mode });
					await fs.chmod(dstFull, mode).catch(() => undefined);
				}
			}
		}
	};

	for (const folder of ["skills", "managed-skills"] as const) {
		await copyTreeSafe(path.join(sourceDir, folder), path.join(targetSeedDir, folder));
	}

	// Smart-merge omp-plugins registries (keeping portable relative paths in /omp-seed) and copy plugin caches additively.
	const srcPluginsRoot = path.join(sourceDir, "omp-plugins");
	const dstPluginsRoot = path.join(targetSeedDir, "omp-plugins");
	await copyTreeSafe(path.join(srcPluginsRoot, "cache"), path.join(dstPluginsRoot, "cache"));
	try {
		const seedInstalled = await fs.readFile(path.join(srcPluginsRoot, "installed_plugins.json"), "utf8");
		if (seedInstalled.trim()) {
			await fs.mkdir(dstPluginsRoot, { recursive: true, mode: 0o700 });
			const dstInstalledPath = path.join(dstPluginsRoot, "installed_plugins.json");
			const existingInstalled = await fs.readFile(dstInstalledPath, "utf8").catch(() => null);
			const merged = mergeInstalledPluginsJson(existingInstalled, seedInstalled, "");
			await fs.writeFile(dstInstalledPath, merged, { encoding: "utf8", mode: 0o600 });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	try {
		const seedMarketplaces = await fs.readFile(path.join(srcPluginsRoot, "marketplaces.json"), "utf8");
		if (seedMarketplaces.trim()) {
			await fs.mkdir(dstPluginsRoot, { recursive: true, mode: 0o700 });
			const dstMarketplacesPath = path.join(dstPluginsRoot, "marketplaces.json");
			const existingMarketplaces = await fs.readFile(dstMarketplacesPath, "utf8").catch(() => null);
			const merged = mergeMarketplacesJson(existingMarketplaces, seedMarketplaces, "");
			await fs.writeFile(dstMarketplacesPath, merged, { encoding: "utf8", mode: 0o600 });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}

	// Preserve non-root host ownership on /omp-seed files when supervisor runs as UID 0 so SSH redeploys stay writable.
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		try {
			const rootStat = await fs.stat(targetSeedDir);
			if (rootStat.uid !== 0 || rootStat.gid !== 0) {
				const chownTree = async (dir: string): Promise<void> => {
					const items = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
					for (const item of items) {
						const full = path.join(dir, item.name);
						await fs.chown(full, rootStat.uid, rootStat.gid).catch(() => undefined);
						if (item.isDirectory()) await chownTree(full);
					}
				};
				await chownTree(targetSeedDir);
			}
		} catch {
			// best-effort ownership sync
		}
	}
}

const ENV_PLACEHOLDER_GLOBAL_RE = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/g;
const SAFE_PLACEHOLDER_REMAINDER_RE = /^(?:(?:Bearer|Basic|Token|ApiKey|Bot)\s+)?[\s:=,/-]*$/i;

function isEnvReference(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed) return false;
	const matches = trimmed.match(ENV_PLACEHOLDER_GLOBAL_RE);
	if (!matches || matches.length === 0) return false;
	const remainder = trimmed.replace(ENV_PLACEHOLDER_GLOBAL_RE, "");
	return SAFE_PLACEHOLDER_REMAINDER_RE.test(remainder);
}

/** Drop literal-secret string entries while keeping non-secret fields and `${ENV_VAR}` references. */
function cleanSensitiveStringRecord(record: Record<string, unknown>): Record<string, unknown> {
	const clean: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		if (typeof value === "string" && !isEnvReference(value) && isSensitiveSecretKey(key)) continue;
		clean[key] = value;
	}
	return clean;
}

/**
 * Strip literal secrets from host-seeded `mcp.json` entries before copying them
 * into isolated bot containers unless the operator explicitly opted in via
 * `OMP_BOT_SEED_MCP_SECRETS=1` (or `options.includeSecrets === true`).
 *
 * Non-secret fields (including PATH/PYTHONPATH/DB_PATH) and `${ENV_VAR}` references
 * (including `"Bearer ${GITHUB_TOKEN}"`) are always preserved; container-local
 * entries already present in `/data/.omp/agent/mcp.json` are never stripped.
 */
export function sanitizeSeedMcpJson(seedRaw: string, options?: { includeSecrets?: boolean }): string {
	const includeSecrets = options?.includeSecrets ?? process.env.OMP_BOT_SEED_MCP_SECRETS === "1";
	if (includeSecrets) return seedRaw;
	try {
		const parsed = JSON.parse(seedRaw) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return seedRaw;
		const rawServers = parsed.mcpServers;
		if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) return seedRaw;
		const sanitizedServers: Record<string, unknown> = {};
		for (const [serverName, rawEntry] of Object.entries(rawServers as Record<string, unknown>)) {
			if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
				sanitizedServers[serverName] = rawEntry;
				continue;
			}
			const entry = { ...(rawEntry as Record<string, unknown>) };
			if (entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)) {
				const cleanHeaders = cleanSensitiveStringRecord(entry.headers as Record<string, unknown>);
				if (Object.keys(cleanHeaders).length > 0) entry.headers = cleanHeaders;
				else delete entry.headers;
			}
			if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
				const cleanEnv = cleanSensitiveStringRecord(entry.env as Record<string, unknown>);
				if (Object.keys(cleanEnv).length > 0) entry.env = cleanEnv;
				else delete entry.env;
			}
			if (typeof entry.url === "string" && entry.url.trim() && !isEnvReference(entry.url)) {
				try {
					const parsedUrl = new URL(entry.url.trim());
					if (parsedUrl.username || parsedUrl.password) {
						parsedUrl.username = "";
						parsedUrl.password = "";
						entry.url = parsedUrl.toString();
					}
				} catch {
					// keep non-URL or templated string
				}
			}
			for (const authKey of ["oauth", "auth"] as const) {
				const rawAuth = entry[authKey];
				if (rawAuth && typeof rawAuth === "object" && !Array.isArray(rawAuth)) {
					const cleanAuth = cleanSensitiveStringRecord(rawAuth as Record<string, unknown>);
					if (Object.keys(cleanAuth).length > 0) entry[authKey] = cleanAuth;
					else delete entry[authKey];
				}
			}
			sanitizedServers[serverName] = entry;
		}
		return `${JSON.stringify({ ...parsed, mcpServers: sanitizedServers }, null, 2)}\n`;
	} catch {
		return seedRaw;
	}
}

export function mergeMcpJsonStrings(
	existingRaw: string | null,
	seedRaw: string,
	options?: { includeSecrets?: boolean; preferSeed?: boolean },
): string {
	const safeSeedRaw = sanitizeSeedMcpJson(seedRaw, options);
	try {
		const seed = JSON.parse(safeSeedRaw) as Record<string, unknown>;
		if (!existingRaw?.trim()) return safeSeedRaw;
		const existing = JSON.parse(existingRaw) as Record<string, unknown>;
		const existingServers =
			existing.mcpServers && typeof existing.mcpServers === "object" && !Array.isArray(existing.mcpServers)
				? (existing.mcpServers as Record<string, unknown>)
				: {};
		const seedServers =
			seed.mcpServers && typeof seed.mcpServers === "object" && !Array.isArray(seed.mcpServers)
				? (seed.mcpServers as Record<string, unknown>)
				: {};
		const mergedServers = options?.preferSeed
			? { ...existingServers, ...seedServers }
			: { ...seedServers, ...existingServers };
		return `${JSON.stringify({ ...seed, ...existing, mcpServers: mergedServers }, null, 2)}\n`;
	} catch {
		return existingRaw?.trim() ? existingRaw : safeSeedRaw;
	}
}

async function seedContainerAgentFilesFromSupervisor(
	containerNameValue: string,
	seedDir: string,
	options?: {
		overwritePortable?: boolean;
		overwriteAuth?: boolean;
		skipAuth?: boolean;
		preferSeed?: boolean;
		removedProviders?: readonly string[];
		removedCredentialProviders?: readonly string[];
		removedAuthJsonProviders?: readonly string[];
		runDocker?: DockerRunner;
		runDockerBytes?: DockerBytesRunner;
	},
): Promise<{ authSkipped: boolean }> {
	const overwrite = options?.overwritePortable === true;
	const skipAuth = options?.skipAuth === true;
	const preferSeed = options?.preferSeed === true;
	const removedProviders = (options?.removedProviders ?? []).map(p => p.trim()).filter(Boolean);
	const removedCredentialProviders = (options?.removedCredentialProviders ?? []).map(p => p.trim()).filter(Boolean);
	const removedAuthJsonProviders = (options?.removedAuthJsonProviders ?? []).map(p => p.trim()).filter(Boolean);
	const runDocker = options?.runDocker ?? docker;
	const runDockerBytes = options?.runDockerBytes ?? dockerBytes;
	await runDocker(["exec", containerNameValue, "mkdir", "-p", "/data/.omp/agent"], undefined, 10_000);

	if (!skipAuth) {
		// Smart-merge agent.db using shared helpers (preserves remote-only providers/accounts, prunes removedCredentialProviders & repairs schema_version).
		let seedDbBytes: Uint8Array | null = null;
		try {
			const bytes = new Uint8Array(await fs.readFile(path.join(seedDir, "agent.db")));
			if (bytes.byteLength > 0) seedDbBytes = bytes;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		if (seedDbBytes !== null || removedCredentialProviders.length > 0) {
			const existingDbBytes = await readContainerFileBytes(
				containerNameValue,
				"/data/.omp/agent/agent.db",
				runDockerBytes,
			);
			if (seedDbBytes !== null || (existingDbBytes && existingDbBytes.byteLength > 0)) {
				const mergeDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-container-db-"));
				try {
					await fs.chmod(mergeDir, 0o700);
					const targetDbPath = path.join(mergeDir, "agent.db");
					if (existingDbBytes && existingDbBytes.byteLength > 0) {
						await fs.writeFile(targetDbPath, existingDbBytes, { mode: 0o600 });
						// Pull SQLite WAL/SHM sidecars if present so uncommitted credentials replay cleanly before merge.
						for (const suffix of ["-wal", "-shm"] as const) {
							const sidecar = await readContainerFileBytes(
								containerNameValue,
								`/data/.omp/agent/agent.db${suffix}`,
								runDockerBytes,
							);
							if (sidecar && sidecar.byteLength > 0) {
								await fs.writeFile(`${targetDbPath}${suffix}`, sidecar, { mode: 0o600 });
							}
						}
						await mergeAgentDbCredentials(targetDbPath, seedDbBytes, {
							preferSeedApiKey: preferSeed,
							removedCredentialProviders,
						});
						repairAndCheckpointAgentDb(targetDbPath);
					} else if (seedDbBytes !== null) {
						await fs.writeFile(targetDbPath, seedDbBytes, { mode: 0o600 });
						repairAndCheckpointAgentDb(targetDbPath);
					}
					const mergedBytes = new Uint8Array(await fs.readFile(targetDbPath));
					await writeContainerFileBytes(containerNameValue, "/data/.omp/agent/agent.db", mergedBytes, {
						onlyIfMissing: false,
						removeSqliteSidecars: true,
						runDockerBytes,
					});
				} finally {
					await fs.rm(mergeDir, { recursive: true, force: true }).catch(() => undefined);
				}
			}
		}

		// Smart-merge legacy auth.json so remote-only keys survive while syncing new ones and pruning removed ones.
		let seedAuthText: string | null = null;
		try {
			const raw = await fs.readFile(path.join(seedDir, "auth.json"), "utf8");
			if (raw.trim()) seedAuthText = raw;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		if (seedAuthText !== null || removedAuthJsonProviders.length > 0) {
			const existingAuth = await readContainerFileText(containerNameValue, "/data/.omp/agent/auth.json", runDocker);
			if (existingAuth !== null || seedAuthText !== null) {
				const merged = mergeAuthJsonStrings(existingAuth, seedAuthText ?? "", {
					preferSeed,
					removedProviders: removedAuthJsonProviders,
				});
				await writeContainerFileBytes(
					containerNameValue,
					"/data/.omp/agent/auth.json",
					new TextEncoder().encode(merged),
					{ onlyIfMissing: false, runDockerBytes },
				);
			}
		}
	}

	// Smart-merge models.yml using shared helper (always runs even in auth-gateway mode since custom providers/endpoints are not OAuth tokens).
	let seedModelsText: string | null = null;
	try {
		const raw = await fs.readFile(path.join(seedDir, "models.yml"), "utf8");
		if (raw.trim()) seedModelsText = raw;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	if (seedModelsText !== null || removedProviders.length > 0) {
		const existingModels = await readContainerFileText(containerNameValue, "/data/.omp/agent/models.yml", runDocker);
		if (existingModels !== null || seedModelsText !== null) {
			const merged = mergeModelsYamlStrings(existingModels, seedModelsText ?? "", {
				preferSeed,
				removedProviders,
			});
			await writeContainerFileBytes(
				containerNameValue,
				"/data/.omp/agent/models.yml",
				new TextEncoder().encode(merged),
				{ onlyIfMissing: false, runDockerBytes },
			);
		}
	}

	// Merge mcp.json instead of overwriting container-local MCP servers (#19).
	try {
		const seedMcp = await fs.readFile(path.join(seedDir, "mcp.json"), "utf8");
		if (seedMcp.trim()) {
			const existingMcp = await readContainerFileText(containerNameValue, "/data/.omp/agent/mcp.json", runDocker);
			if (!existingMcp || overwrite) {
				const merged = mergeMcpJsonStrings(existingMcp, seedMcp, {
					includeSecrets: overwrite || process.env.OMP_BOT_SEED_MCP_SECRETS === "1",
					preferSeed: overwrite,
				});
				await writeContainerFileBytes(
					containerNameValue,
					"/data/.omp/agent/mcp.json",
					new TextEncoder().encode(merged),
					{ runDockerBytes },
				);
			}
		}
	} catch {
		// optional mcp.json
	}

	// Copy config.yml only when missing unless overwrite requested (browser.cdpUrl lives in /tmp/omp-bot-overlay.yml).
	try {
		const seedCfg = await fs.readFile(path.join(seedDir, "config.yml"));
		if (seedCfg.byteLength > 0) {
			await writeContainerFileBytes(containerNameValue, "/data/.omp/agent/config.yml", seedCfg, {
				onlyIfMissing: !overwrite,
				runDockerBytes,
			});
		}
	} catch {
		// optional config.yml
	}

	const collectTreeEntries = async (absDir: string, prefix: string): Promise<SafeTarEntry[]> => {
		const out: SafeTarEntry[] = [];
		const walk = async (curAbs: string, curRel: string) => {
			const items = await fs.readdir(curAbs, { withFileTypes: true }).catch(() => []);
			for (const item of items) {
				if (item.isSymbolicLink() || item.name === "." || item.name === "..") continue;
				const full = path.join(curAbs, item.name);
				const rel = curRel ? `${curRel}/${item.name}` : item.name;
				if (item.isDirectory()) {
					await walk(full, rel);
				} else if (item.isFile()) {
					const [st, bytes] = await Promise.all([
						fs.stat(full).catch(() => null),
						fs.readFile(full).catch(() => null),
					]);
					if (bytes && bytes.byteLength > 0) {
						out.push({
							path: prefix ? `${prefix}/${rel}` : rel,
							kind: "file",
							mode: st && (st.mode & 0o111) !== 0 ? 0o755 : 0o600,
							content: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
						});
					}
				}
			}
		};
		await walk(absDir, "");
		return out;
	};

	const skillEntries: SafeTarEntry[] = [];
	for (const folder of ["skills", "managed-skills"] as const) {
		const entries = await collectTreeEntries(path.join(seedDir, folder), folder);
		skillEntries.push(...entries);
	}
	if (skillEntries.length > 0) {
		const skillTar = await buildSafeTarGzAsync(skillEntries);
		await runDockerBytes(
			[
				"exec",
				"-i",
				containerNameValue,
				"sh",
				"-c",
				"mkdir -p /data/.omp/agent && tar -xzf - --no-same-owner --no-same-permissions -C /data/.omp/agent",
			],
			skillTar,
			60_000,
		);
	}

	// Seed marketplace plugins + plugin caches into /data/.omp/plugins (with installPath rewritten to /data/.omp/...).
	const pluginSeedDir = path.join(seedDir, "omp-plugins");
	const pluginCacheEntries = await collectTreeEntries(path.join(pluginSeedDir, "cache"), "cache");
	if (pluginCacheEntries.length > 0) {
		const pluginTar = await buildSafeTarGzAsync(pluginCacheEntries);
		await runDockerBytes(
			[
				"exec",
				"-i",
				containerNameValue,
				"sh",
				"-c",
				"mkdir -p /data/.omp/plugins && tar -xzf - --no-same-owner --no-same-permissions -C /data/.omp/plugins",
			],
			pluginTar,
			60_000,
		);
	}
	try {
		const seedInstalled = await fs.readFile(path.join(pluginSeedDir, "installed_plugins.json"), "utf8");
		if (seedInstalled.trim()) {
			const existingInstalled = await readContainerFileText(
				containerNameValue,
				"/data/.omp/plugins/installed_plugins.json",
				runDocker,
			);
			const merged = mergeInstalledPluginsJson(existingInstalled, seedInstalled, "/data/.omp");
			await writeContainerFileBytes(
				containerNameValue,
				"/data/.omp/plugins/installed_plugins.json",
				new TextEncoder().encode(merged),
				{ runDockerBytes },
			);
		}
	} catch {
		// optional installed_plugins.json
	}
	try {
		const seedMarketplaces = await fs.readFile(path.join(pluginSeedDir, "marketplaces.json"), "utf8");
		if (seedMarketplaces.trim()) {
			const existingMarketplaces = await readContainerFileText(
				containerNameValue,
				"/data/.omp/marketplaces.json",
				runDocker,
			);
			const merged = mergeMarketplacesJson(existingMarketplaces, seedMarketplaces, "/data/.omp");
			await writeContainerFileBytes(
				containerNameValue,
				"/data/.omp/marketplaces.json",
				new TextEncoder().encode(merged),
				{ runDockerBytes },
			);
		}
	} catch {
		// optional marketplaces.json
	}
	return { authSkipped: skipAuth };
}

async function seedContainerAgentFiles(
	containerNameValue: string,
	options?: { overwritePortable?: boolean },
): Promise<void> {
	const overwrite = options?.overwritePortable === true;
	const useAuthGateway = Boolean(
		process.env.OMP_BOT_AUTH_GATEWAY_URL?.trim() && process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE?.trim(),
	);
	const agentSeedDir = process.env.OMP_BOT_AGENT_SEED_DIR?.trim();
	if (agentSeedDir && (await isReadableLocalDir(agentSeedDir))) {
		await seedContainerAgentFilesFromSupervisor(containerNameValue, agentSeedDir, {
			overwritePortable: overwrite,
			skipAuth: useAuthGateway,
		});
		return;
	}
	const script = [
		"mkdir -p /data/.omp/agent",
		...(useAuthGateway
			? []
			: [
					"for f in agent.db models.yml auth.json; do",
					'  if [ -f "/omp-seed/$f" ] && [ ! -s "/data/.omp/agent/$f" ]; then',
					'    cp "/omp-seed/$f" "/data/.omp/agent/$f" && chmod 600 "/data/.omp/agent/$f"',
					"  fi",
					"done",
				]),
		'if [ -f "/omp-seed/config.yml" ] && ' +
			(overwrite ? "true" : '[ ! -s "/data/.omp/agent/config.yml" ]') +
			'; then cp "/omp-seed/config.yml" "/data/.omp/agent/config.yml" && chmod 600 "/data/.omp/agent/config.yml"; fi',
		"for dir in skills managed-skills; do",
		'  if [ -d "/omp-seed/$dir" ]; then',
		'    mkdir -p "/data/.omp/agent/$dir"',
		overwrite
			? '    cp -Rp "/omp-seed/$dir/." "/data/.omp/agent/$dir/" 2>/dev/null || cp -R "/omp-seed/$dir/." "/data/.omp/agent/$dir/" 2>/dev/null || true'
			: '    cp -Rnp "/omp-seed/$dir/." "/data/.omp/agent/$dir/" 2>/dev/null || cp -Rn "/omp-seed/$dir/." "/data/.omp/agent/$dir/" 2>/dev/null || true',
		"  fi",
		"done",
		'if [ -d "/omp-seed/omp-plugins/cache" ]; then',
		"  mkdir -p /data/.omp/plugins/cache",
		'  cp -Rp "/omp-seed/omp-plugins/cache/." "/data/.omp/plugins/cache/" 2>/dev/null || cp -R "/omp-seed/omp-plugins/cache/." "/data/.omp/plugins/cache/" 2>/dev/null || true',
		"fi",
	].join("\n");
	await docker(["exec", containerNameValue, "sh", "-c", script], undefined, 15_000);
	// Merge mcp.json, installed_plugins.json, and marketplaces.json safely when mounted inside bot container.
	const seedMcp = await readContainerFileText(containerNameValue, "/omp-seed/mcp.json");
	if (seedMcp?.trim()) {
		const existingMcp = await readContainerFileText(containerNameValue, "/data/.omp/agent/mcp.json");
		if (!existingMcp || overwrite) {
			const merged = mergeMcpJsonStrings(existingMcp, seedMcp, {
				includeSecrets: overwrite || process.env.OMP_BOT_SEED_MCP_SECRETS === "1",
				preferSeed: overwrite,
			});
			await writeContainerFileBytes(
				containerNameValue,
				"/data/.omp/agent/mcp.json",
				new TextEncoder().encode(merged),
			);
		}
	}
	const seedInstalled = await readContainerFileText(
		containerNameValue,
		"/omp-seed/omp-plugins/installed_plugins.json",
	);
	if (seedInstalled?.trim()) {
		const existingInstalled = await readContainerFileText(
			containerNameValue,
			"/data/.omp/plugins/installed_plugins.json",
		);
		const merged = mergeInstalledPluginsJson(existingInstalled, seedInstalled, "/data/.omp");
		await writeContainerFileBytes(
			containerNameValue,
			"/data/.omp/plugins/installed_plugins.json",
			new TextEncoder().encode(merged),
		);
	}
	const seedMarketplaces = await readContainerFileText(containerNameValue, "/omp-seed/omp-plugins/marketplaces.json");
	if (seedMarketplaces?.trim()) {
		const existingMarketplaces = await readContainerFileText(containerNameValue, "/data/.omp/marketplaces.json");
		const merged = mergeMarketplacesJson(existingMarketplaces, seedMarketplaces, "/data/.omp");
		await writeContainerFileBytes(
			containerNameValue,
			"/data/.omp/marketplaces.json",
			new TextEncoder().encode(merged),
		);
	}
}

async function getContainerStats(id: string): Promise<BotContainerStats> {
	const container = await inspectContainer(id);
	if (container.state !== "running") {
		return parseDockerStatsJson(id, container, "");
	}
	const result = await docker(
		["stats", "--no-stream", "--format", "{{json .}}", containerName(id)],
		undefined,
		15_000,
	);
	const firstLine = result.exitCode === 0 ? (result.stdout.split("\n").find(line => line.trim()) ?? "") : "";
	return parseDockerStatsJson(id, container, firstLine);
}

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			for (;;) {
				const index = buffer.indexOf("\n");
				if (index < 0) break;
				const line = buffer.slice(0, index).replace(/\r$/, "");
				buffer = buffer.slice(index + 1);
				if (line) {
					try {
						onLine(line);
					} catch {
						// isolate line callback errors
					}
				}
			}
		}
		buffer += decoder.decode();
		const tail = buffer.replace(/\r$/, "");
		if (tail) {
			try {
				onLine(tail);
			} catch {
				// isolate line callback errors
			}
		}
	} catch {
		// stream closed
	} finally {
		reader.releaseLock();
	}
}

export function startSupervisor(port = 7800, dependencies: SupervisorDependencies = {}): Server<ExecSocket> {
	const token = dependencies.token ?? process.env.SUPERVISOR_TOKEN ?? "";
	const runDocker = dependencies.runDocker ?? docker;
	const runDockerBytes = dependencies.runDockerBytes ?? dockerBytes;
	return Bun.serve<ExecSocket>({
		port,
		hostname: "0.0.0.0",
		// Disable Bun's 10s default idleTimeout so docker pull/reset/command/apply-seed requests (up to 600s) never drop mid-flight.
		idleTimeout: 0,
		fetch: async (request, server) => {
			try {
				const url = new URL(request.url);
				if (url.pathname === "/health") return Response.json({ ok: true });
				if (!token) return Response.json({ error: "Supervisor token is not configured." }, { status: 503 });
				const authHeader = request.headers.get("authorization") ?? "";
				const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
				if (!timingSafeTokenEqual(bearerToken, token)) {
					return Response.json({ error: "Unauthorized." }, { status: 401 });
				}
				if (url.pathname === "/seed/apply" && request.method === "POST") {
					const preferSeed = url.searchParams.get("preferSeed") === "1";
					const removedProviders = parseProviderCsvParam(url.searchParams.get("removedProviders"));
					const removedCredentialProviders = parseProviderCsvParam(
						url.searchParams.get("removedCredentialProviders"),
					);
					const removedAuthJsonProviders = parseProviderCsvParam(url.searchParams.get("removedAuthJsonProviders"));
					const body = await readLimitedBody(request, MAX_FILE_BODY_BYTES);
					if (
						body.byteLength === 0 &&
						removedProviders.length === 0 &&
						removedCredentialProviders.length === 0 &&
						removedAuthJsonProviders.length === 0
					) {
						return Response.json({ ok: true, seedDirUpdated: false });
					}
					let entries: SafeTarEntry[] = [];
					if (body.byteLength > 0) {
						try {
							entries = await parseSafeTarGz(body, {
								maxCompressedBytes: MAX_FILE_BODY_BYTES,
								allowPath: isAllowedAgentSeedPath,
							});
						} catch (cause) {
							const msg = cause instanceof Error ? cause.message : String(cause);
							return Response.json({ error: msg }, { status: /exceeds.*size|limit/i.test(msg) ? 413 : 400 });
						}
					}
					const hostSeedDir =
						dependencies.seedDir?.trim() || process.env.OMP_BOT_AGENT_SEED_DIR?.trim() || "/omp-seed";
					return await withContainerLock("__host_seed__", async () => {
						const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-host-seed-"));
						try {
							await fs.chmod(tmpDir, 0o700);
							if (entries.length > 0) {
								await extractSafeTarEntries(entries, tmpDir, { privateMode: true });
							}
							try {
								await applySeedToHostDir(hostSeedDir, tmpDir, {
									preferSeed,
									removedProviders,
									removedCredentialProviders,
									removedAuthJsonProviders,
								});
								return Response.json({ ok: true, seedDirUpdated: true });
							} catch (err) {
								const code = (err as NodeJS.ErrnoException).code;
								if (code === "EROFS" || code === "EACCES" || code === "EPERM") {
									return Response.json({
										ok: true,
										seedDirUpdated: false,
										warning: `Host seed directory (${hostSeedDir}) is not writable (${code}).`,
									});
								}
								throw err;
							}
						} finally {
							await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
						}
					});
				}
				if (url.pathname === "/exec") {
					const container = url.searchParams.get("container");
					const execRejection = await validateExecContainer(container, dependencies);
					if (execRejection) return execRejection;
					const rawRoutineToken = request.headers.get("x-omp-bot-routine-token");
					const routineToken = rawRoutineToken && rawRoutineToken.length > 0 ? rawRoutineToken : undefined;
					if (routineToken !== undefined && !/^[A-Za-z0-9_-]{32,128}$/.test(routineToken)) {
						return Response.json({ error: "Invalid routine callback token." }, { status: 400 });
					}
					if (
						server.upgrade(request, {
							data: {
								kind: "exec",
								encoder: new TextEncoder(),
								url: request.url,
								container: container!,
								routineToken,
								initialized: false,
								pendingStdin: [],
							},
						})
					)
						return;
					return Response.json({ error: "WebSocket upgrade failed" }, { status: 500 });
				}
				if (url.pathname === "/containers" && request.method === "POST") {
					const body = await readLimitedJson<{
						id?: unknown;
						profile?: unknown;
						image?: unknown;
						cpus?: unknown;
						memoryMb?: unknown;
						pull?: unknown;
					}>(request);
					if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.id !== "string") {
						return Response.json({ error: "id is required" }, { status: 400 });
					}
					if (!BOT_UUID_RE.test(body.id)) {
						return Response.json({ error: "Invalid bot id." }, { status: 400 });
					}
					const botId = body.id;
					return Response.json(
						await withContainerLock(botId, () =>
							createContainer(botId, {
								profile: body.profile,
								image: body.image,
								cpus: body.cpus,
								memoryMb: body.memoryMb,
								pull: body.pull,
							}),
						),
					);
				}
				const vncMatch = /^\/containers\/([0-9a-f-]{36})\/vnc\/(asset|ws)$/.exec(url.pathname);
				if (vncMatch) {
					const id = vncMatch[1]!;
					const vncAction = vncMatch[2]!;
					const container = containerName(id);
					const rejection = await validateExecContainer(container, dependencies);
					if (rejection) return rejection;
					if (vncAction === "asset" && request.method === "GET") {
						const safeRel = validateVncAssetPath(url.searchParams.get("path") ?? "vnc.html");
						if (!safeRel) return Response.json({ error: "Invalid VNC asset path." }, { status: 400 });
						const cached = vncAssetCache.get(safeRel);
						if (cached) {
							return new Response(new Blob([Uint8Array.from(cached.bytes)]), {
								headers: { "content-type": cached.contentType, "cache-control": "private, max-age=300" },
							});
						}
						const result = await dockerBytes(
							["exec", container, "cat", "--", `/usr/share/novnc/${safeRel}`],
							undefined,
							15_000,
						);
						if (result.exitCode !== 0) {
							return Response.json({ error: "VNC asset not found." }, { status: 404 });
						}
						const ext = posixPath.extname(safeRel).toLowerCase();
						const contentType = VNC_ASSET_MIME[ext] ?? "application/octet-stream";
						if (vncAssetCache.size < 64 && result.stdout.byteLength <= 2 * 1024 * 1024) {
							vncAssetCache.set(safeRel, { bytes: result.stdout, contentType });
						}
						return new Response(new Blob([Uint8Array.from(result.stdout)]), {
							headers: { "content-type": contentType, "cache-control": "private, max-age=300" },
						});
					}
					if (vncAction === "ws") {
						if (
							server.upgrade(request, {
								data: {
									kind: "vnc",
									encoder: new TextEncoder(),
									container,
									pendingBinary: [],
								},
							})
						)
							return;
						return Response.json({ error: "WebSocket upgrade failed" }, { status: 500 });
					}
				}
				const match =
					/^\/containers\/([0-9a-f-]{36})(?:\/(start|stop|restart|reset|stats|exec|command|file|files|sync-seed|extract-workspace|apply-seed))?$/.exec(
						url.pathname,
					);
				if (match) {
					const id = match[1]!;
					const action = match[2];
					if (!action) {
						if (request.method === "GET") return Response.json(await inspectContainer(id));
						if (request.method === "DELETE") {
							await withContainerLock(id, async () => {
								await revokeBotGatewayAuth(id);
								await docker(["rm", "-f", containerName(id)], undefined, 30_000);
								await (
									dependencies.deleteVolume ??
									(async name => {
										await docker(["volume", "rm", name], undefined, 30_000);
									})
								)(`${containerName(id)}-data`);
							});
							return Response.json({ ok: true });
						}
					}
					if (action === "stats" && request.method === "GET") {
						return Response.json(await getContainerStats(id));
					}
					if (action === "sync-seed" && request.method === "POST") {
						const container = containerName(id);
						const rejection = await validateExecContainer(container, dependencies);
						if (rejection) return rejection;
						await withContainerLock(id, async () => {
							await seedContainerAgentFiles(container, { overwritePortable: true });
						});
						return Response.json({ ok: true });
					}
					if (action === "start" && request.method === "POST") {
						return Response.json(
							await withContainerLock(id, async () => {
								const current = await inspectContainer(id);
								if (current.state === "missing") return await createContainer(id);
								const res = await runDocker(["start", containerName(id)], undefined, 30_000);
								if (res.exitCode !== 0) {
									throw new Error(res.stderr.trim() || `Failed to start container (exit ${res.exitCode}).`);
								}
								return await inspectContainer(id);
							}),
						);
					}
					if (action === "stop" && request.method === "POST") {
						return Response.json(
							await withContainerLock(id, async () => {
								const res = await runDocker(["stop", "-t", "10", containerName(id)], undefined, 30_000);
								if (res.exitCode !== 0 && !/no such container|is not running/i.test(res.stderr)) {
									throw new Error(res.stderr.trim() || `Failed to stop container (exit ${res.exitCode}).`);
								}
								return await inspectContainer(id);
							}),
						);
					}
					if (action === "restart" && request.method === "POST") {
						return Response.json(
							await withContainerLock(id, async () => {
								const current = await inspectContainer(id);
								if (current.state === "missing") return await createContainer(id);
								const res = await runDocker(["restart", "-t", "10", containerName(id)], undefined, 45_000);
								if (res.exitCode !== 0) {
									throw new Error(res.stderr.trim() || `Failed to restart container (exit ${res.exitCode}).`);
								}
								return await inspectContainer(id);
							}),
						);
					}
					if (action === "reset" && request.method === "POST") {
						const rawReset = await readLimitedBody(request, MAX_JSON_BODY_BYTES);
						let body: {
							profile?: unknown;
							image?: unknown;
							cpus?: unknown;
							memoryMb?: unknown;
							pull?: unknown;
						} = {};
						if (rawReset.byteLength > 0) {
							let parsed: unknown;
							try {
								parsed = JSON.parse(new TextDecoder().decode(rawReset)) as unknown;
							} catch {
								return Response.json({ error: "Invalid JSON request body." }, { status: 400 });
							}
							if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
								return Response.json({ error: "Reset payload must be a JSON object." }, { status: 400 });
							}
							body = parsed as typeof body;
						}
						return Response.json(
							await withContainerLock(id, async () => {
								if (body?.pull === true) {
									const profile: BotContainerProfile =
										typeof body.profile === "string" &&
										ALLOWED_PROFILES.has(body.profile as BotContainerProfile)
											? (body.profile as BotContainerProfile)
											: "desktop";
									const image = resolveTrustedImage(profile, body.image);
									const pulled = await runDocker(["pull", image], undefined, 300_000);
									if (pulled.exitCode !== 0) {
										throw new Error(pulled.stderr.trim() || `Could not pull image ${image}.`);
									}
								}
								await runDocker(["rm", "-f", containerName(id)], undefined, 30_000);
								return await createContainer(id, body ? { ...body, pull: false } : undefined);
							}),
						);
					}
					if (action === "files" && request.method === "GET") {
						const rawTarget = url.searchParams.get("path") || "/data/workspace";
						const targetPath = validateContainerFilePath(rawTarget);
						if (!targetPath) return Response.json({ error: "Invalid container path." }, { status: 400 });
						const container = containerName(id);
						const rejection = await validateExecContainer(container, dependencies);
						if (rejection) return rejection;
						const listScript = [
							'root=$(realpath -e -- "$1" 2>/dev/null) || { echo "Directory not found." >&2; exit 2; }',
							'case "$root" in /data|/data/*) ;; *) echo "Path escapes /data." >&2; exit 3 ;; esac',
							'[ -d "$root" ] && [ ! -L "$1" ] || { echo "Not a directory." >&2; exit 4; }',
							'for f in "$root"/* "$root"/.[!.]*; do [ -e "$f" ] || continue;',
							'[ -L "$f" ] && continue;',
							'name=$(basename "$f");',
							'[ "$name" = ".git" ] && continue;',
							'real_f=$(realpath -e -- "$f" 2>/dev/null) || continue;',
							'case "$real_f" in /data|/data/*) ;; *) continue ;; esac;',
							'[ -d "$real_f" ] && kind=dir || kind=file;',
							'size=$(stat -c %s "$real_f" 2>/dev/null || echo 0);',
							'mtime=$(stat -c %Y "$real_f" 2>/dev/null || echo 0);',
							'printf "%s\\t%s\\t%s\\t%s\\n" "$kind" "$name" "$size" "$mtime"; done',
						].join(" ");
						const result = await runDocker(["exec", container, "sh", "-c", listScript, "sh", targetPath]);
						if (result.exitCode !== 0) return Response.json({ error: result.stderr.trim() }, { status: 400 });
						const entries: BotFileEntry[] = result.stdout
							.split("\n")
							.filter(Boolean)
							.map(line => {
								const [kind, name, sizeStr, mtimeStr] = line.split("\t");
								const rel = targetPath.replace(/^\/data\/workspace\/?/, "");
								return {
									kind: kind === "dir" ? ("dir" as const) : ("file" as const),
									name: name ?? "",
									path: rel ? `${rel}/${name}` : (name ?? ""),
									size: Number(sizeStr ?? 0),
									updatedAt: Number(mtimeStr ?? 0) * 1000,
								};
							})
							.sort((a, b) => (a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name)));
						return Response.json({ entries });
					}
					if (action === "file") {
						const rawPath = url.searchParams.get("path");
						if (!rawPath) return Response.json({ error: "path is required" }, { status: 400 });
						const safePath = validateContainerFilePath(rawPath);
						if (!safePath) return Response.json({ error: "Invalid container path." }, { status: 400 });
						const container = containerName(id);
						const rejection = await validateExecContainer(container, dependencies);
						if (rejection) return rejection;
						if (request.method === "GET") {
							// Canonicalize path inside container, forbid symlink escape / non-regular files, and enforce MAX_FILE_BODY_BYTES (P1-1).
							const readScript = [
								'target=$(realpath -e -- "$1" 2>/dev/null) || { echo "File not found." >&2; exit 2; }',
								'case "$target" in /data|/data/*) ;; *) echo "Path escapes /data." >&2; exit 3 ;; esac',
								'[ -f "$target" ] && [ ! -L "$1" ] || { echo "Not a regular file." >&2; exit 4; }',
								'size=$(stat -c %s "$target" 2>/dev/null || echo 0)',
								`[ "$size" -le ${MAX_FILE_BODY_BYTES} ] || { echo "File too large." >&2; exit 5; }`,
								`head -c ${MAX_FILE_BODY_BYTES} -- "$target"`,
							].join("\n");
							const result = await runDockerBytes(["exec", container, "sh", "-c", readScript, "sh", safePath]);
							if (result.exitCode !== 0) return Response.json({ error: result.stderr.trim() }, { status: 400 });
							return new Response(new Blob([Uint8Array.from(result.stdout)]), {
								headers: { "content-type": "application/octet-stream" },
							});
						}
						if (request.method === "POST") {
							const body = await readLimitedBody(request, MAX_FILE_BODY_BYTES);
							const writeScript = [
								`parent=\${1%/*}; [ -n "$parent" ] || parent="/"`,
								'case "$parent" in /data|/data/*) ;; *) echo "Path escapes /data." >&2; exit 3 ;; esac',
								`rel=\${parent#/data}`,
								'cur="/data"',
								"old_ifs=$IFS; set -f; IFS=/",
								"for seg in $rel; do",
								'  [ -n "$seg" ] || continue',
								'  cur="$cur/$seg"',
								'  if [ -L "$cur" ]; then echo "Refusing to traverse symlink." >&2; exit 4; fi',
								'  if [ ! -e "$cur" ]; then mkdir -- "$cur" || exit 2; fi',
								'  if [ ! -d "$cur" ] || [ -L "$cur" ]; then echo "Invalid parent dir." >&2; exit 4; fi',
								'  real_cur=$(realpath -e -- "$cur" 2>/dev/null) || { echo "Invalid parent dir." >&2; exit 2; }',
								'  case "$real_cur" in /data|/data/*) ;; *) echo "Path escapes /data." >&2; exit 3 ;; esac',
								"done",
								"IFS=$old_ifs; set +f",
								'real_parent=$(realpath -e -- "$parent" 2>/dev/null) || { echo "Invalid parent dir." >&2; exit 2; }',
								'case "$real_parent" in /data|/data/*) ;; *) echo "Path escapes /data." >&2; exit 3 ;; esac',
								'[ ! -L "$1" ] || { echo "Refusing to write through symlink." >&2; exit 4; }',
								'cat > "$1"',
							].join("\n");
							const result = await runDockerBytes(
								["exec", "-i", container, "sh", "-c", writeScript, "sh", safePath],
								body,
							);
							if (result.exitCode !== 0) return Response.json({ error: result.stderr.trim() }, { status: 400 });
							return Response.json({ ok: true });
						}
					}
					if (action === "extract-workspace" && request.method === "POST") {
						const container = containerName(id);
						const rejection = await validateExecContainer(container, dependencies);
						if (rejection) return rejection;
						const body = await readLimitedBody(request, MAX_FILE_BODY_BYTES);
						if (body.byteLength === 0) return Response.json({ ok: true });
						let entries: SafeTarEntry[];
						try {
							entries = await parseSafeTarGz(body, { maxCompressedBytes: MAX_FILE_BODY_BYTES });
						} catch (cause) {
							const msg = cause instanceof Error ? cause.message : String(cause);
							return Response.json({ error: msg }, { status: /exceeds.*size|limit/i.test(msg) ? 413 : 400 });
						}
						const fileEntries = entries.filter(e => e.kind === "file");
						return await withContainerLock(id, async () => {
							// Validate ONLY the target paths & ancestor directories of entries being extracted (so unrelated project symlinks like node_modules/.bin/* don't block workspace sync).
							const pathsToCheck = new Set<string>();
							for (const entry of entries) {
								const parts = entry.path.split("/").filter(Boolean);
								let cur = "/data/workspace";
								for (const part of parts) {
									cur = `${cur}/${part}`;
									pathsToCheck.add(cur);
								}
							}
							if (pathsToCheck.size > 0) {
								const probeInput = new TextEncoder().encode(`${Array.from(pathsToCheck).join("\n")}\n`);
								const probeScript = [
									"mkdir -p /data/workspace",
									'root=$(realpath -e -- /data/workspace 2>/dev/null) || { echo "Invalid /data/workspace." >&2; exit 2; }',
									'case "$root" in /data/workspace) ;; *) echo "Workspace symlink escape." >&2; exit 3 ;; esac',
									"while IFS= read -r target; do",
									'  [ -n "$target" ] || continue',
									'  if [ -L "$target" ]; then echo "Refusing to extract over symlink: $target" >&2; exit 4; fi',
									'  if [ -e "$target" ]; then',
									'    real_t=$(realpath -e -- "$target" 2>/dev/null) || { echo "Invalid target: $target" >&2; exit 2; }',
									'    case "$real_t" in /data/workspace|/data/workspace/*) ;; *) echo "Target escapes /data/workspace: $target" >&2; exit 3 ;; esac',
									"  fi",
									"done",
								].join("\n");
								const symlinkProbe = await runDockerBytes(
									["exec", "-i", container, "sh", "-c", probeScript],
									probeInput,
									15_000,
								);
								if (symlinkProbe.exitCode !== 0) {
									return Response.json(
										{
											error:
												symlinkProbe.stderr.trim() ||
												"Refusing to extract workspace archive over symlinks.",
										},
										{ status: 400 },
									);
								}
							}
							if (fileEntries.length > 0) {
								// Repack exclusively from validated SafeTarEntry objects so untrusted raw tar headers never reach tar.
								const safeArchive = await buildSafeTarGzAsync(entries);
								const extractResult = await runDockerBytes(
									[
										"exec",
										"-i",
										container,
										"sh",
										"-c",
										"mkdir -p /data/workspace && tar -xzf - --no-same-owner --no-same-permissions -C /data/workspace",
									],
									safeArchive,
									60_000,
								);
								if (extractResult.exitCode !== 0) {
									return Response.json(
										{ error: extractResult.stderr.trim() || "Workspace extraction failed." },
										{ status: 400 },
									);
								}
							}
							return Response.json({ ok: true, extracted: fileEntries.length });
						});
					}
					if (action === "apply-seed" && request.method === "POST") {
						const container = containerName(id);
						const rejection = await validateExecContainer(container, dependencies);
						if (rejection) return rejection;
						const preferSeed = url.searchParams.get("preferSeed") === "1";
						const removedProviders = parseProviderCsvParam(url.searchParams.get("removedProviders"));
						const removedCredentialProviders = parseProviderCsvParam(
							url.searchParams.get("removedCredentialProviders"),
						);
						const removedAuthJsonProviders = parseProviderCsvParam(
							url.searchParams.get("removedAuthJsonProviders"),
						);
						const body = await readLimitedBody(request, MAX_FILE_BODY_BYTES);
						if (
							body.byteLength === 0 &&
							removedProviders.length === 0 &&
							removedCredentialProviders.length === 0 &&
							removedAuthJsonProviders.length === 0
						) {
							return Response.json({ ok: true, authSkipped: false });
						}
						let entries: SafeTarEntry[] = [];
						if (body.byteLength > 0) {
							try {
								entries = await parseSafeTarGz(body, {
									maxCompressedBytes: MAX_FILE_BODY_BYTES,
									allowPath: isAllowedAgentSeedPath,
								});
							} catch (cause) {
								const msg = cause instanceof Error ? cause.message : String(cause);
								return Response.json({ error: msg }, { status: /exceeds.*size|limit/i.test(msg) ? 413 : 400 });
							}
						}
						return await withContainerLock(id, async () => {
							const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-seed-"));
							let authSkipped = false;
							try {
								await fs.chmod(tmpDir, 0o700);
								if (entries.length > 0) {
									await extractSafeTarEntries(entries, tmpDir, { privateMode: true });
								}
								const useAuthGateway = Boolean(
									process.env.OMP_BOT_AUTH_GATEWAY_URL?.trim() &&
										process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE?.trim(),
								);
								const seedRes = await seedContainerAgentFilesFromSupervisor(container, tmpDir, {
									overwritePortable: true,
									overwriteAuth: true,
									skipAuth: useAuthGateway,
									preferSeed,
									removedProviders,
									removedCredentialProviders,
									removedAuthJsonProviders,
									runDocker,
									runDockerBytes,
								});
								authSkipped = seedRes.authSkipped;
							} finally {
								await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
							}
							return Response.json({
								ok: true,
								authSkipped,
								...(authSkipped
									? {
											warning:
												"Container credential sync skipped because OMP_BOT_AUTH_GATEWAY_URL is enabled.",
										}
									: {}),
							});
						});
					}
					if (action === "command" && request.method === "POST") {
						const container = containerName(id);
						const rejection = await validateExecContainer(container, dependencies);
						if (rejection) return rejection;
						const body = await readLimitedJson<{
							args?: unknown;
							stdin?: unknown;
							timeoutMs?: unknown;
							env?: unknown;
						}>(request);
						if (
							!Array.isArray(body.args) ||
							body.args.length === 0 ||
							!body.args.every(arg => typeof arg === "string")
						) {
							return Response.json({ error: "args must be a non-empty string array." }, { status: 400 });
						}
						const validatedEnv = validateCommandEnv(body.env);
						const envFlags: string[] = [];
						if (validatedEnv) {
							for (const key of Object.keys(validatedEnv)) {
								envFlags.push("-e", key);
							}
						}
						const stdin = typeof body.stdin === "string" ? body.stdin : undefined;
						const requestedTimeoutMs =
							typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
								? Math.max(MIN_COMMAND_TIMEOUT_MS, Math.min(MAX_COMMAND_TIMEOUT_MS, Math.round(body.timeoutMs)))
								: null;
						let effectiveTimeoutMs = requestedTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
						let guardedArgs: string[];
						if (body.args[0] === "timeout") {
							guardedArgs = body.args;
							if (requestedTimeoutMs === null && typeof body.args[1] === "string") {
								const parsedSecs = Number.parseFloat(body.args[1]);
								if (Number.isFinite(parsedSecs) && parsedSecs > 0) {
									effectiveTimeoutMs = Math.max(
										MIN_COMMAND_TIMEOUT_MS,
										Math.min(MAX_COMMAND_TIMEOUT_MS, Math.round(parsedSecs * 1000)),
									);
								}
							}
						} else {
							const timeoutSecs = Math.max(1, Math.ceil(effectiveTimeoutMs / 1000));
							guardedArgs = ["timeout", "-k", "5", String(timeoutSecs), ...body.args];
						}
						const dockerTimeoutMs = effectiveTimeoutMs + DOCKER_COMMAND_OVERHEAD_MS;
						const result = await runDocker(
							["exec", ...(stdin === undefined ? [] : ["-i"]), ...envFlags, container, ...guardedArgs],
							stdin,
							dockerTimeoutMs,
							validatedEnv,
						);
						if (result.exitCode === 124 && !result.stderr.trim()) {
							const reportedSecs = Math.max(1, Math.ceil(effectiveTimeoutMs / 1000));
							return Response.json({ ...result, stderr: `[timed out after ${reportedSecs}s]` });
						}
						return Response.json(result);
					}
					if (action === "exec") {
						const container = containerName(id);
						const requested = url.searchParams.get("container");
						if (requested !== null && requested !== container) {
							return Response.json({ error: "Invalid bot container." }, { status: 400 });
						}
						const rejection = await validateExecContainer(container, dependencies);
						if (rejection) return rejection;
						const rawRoutineToken = request.headers.get("x-omp-bot-routine-token");
						const routineToken = rawRoutineToken && rawRoutineToken.length > 0 ? rawRoutineToken : undefined;
						if (routineToken !== undefined && !/^[A-Za-z0-9_-]{32,128}$/.test(routineToken)) {
							return Response.json({ error: "Invalid routine callback token." }, { status: 400 });
						}
						if (
							server.upgrade(request, {
								data: {
									kind: "exec",
									encoder: new TextEncoder(),
									url: request.url,
									container,
									routineToken,
									initialized: false,
									pendingStdin: [],
								},
							})
						)
							return;
						return Response.json({ error: "WebSocket upgrade failed" }, { status: 500 });
					}
				}
				return Response.json({ error: "Not found." }, { status: 404 });
			} catch (cause) {
				if (cause instanceof RequestBodyError) {
					return Response.json({ error: cause.message }, { status: cause.status });
				}
				const message = cause instanceof Error ? cause.message : String(cause);
				return Response.json({ error: message || "Supervisor internal error." }, { status: 500 });
			}
		},
		websocket: {
			open: socket => {
				if (socket.data.kind === "vnc") {
					void startVncBridge(socket, socket.data.container ?? null).catch(() => {
						if (!socket.data.closed) {
							try {
								socket.close();
							} catch {
								// ignore
							}
						}
					});
					return;
				}
				const timer = setTimeout(() => {
					if (socket.data.initialized || socket.data.closed) return;
					try {
						socket.send(
							JSON.stringify({ type: "log", level: "error", message: "Timed out waiting for exec_init." }),
						);
						socket.close(1008, "exec_init timeout");
					} catch {
						// ignore
					}
				}, EXEC_INIT_TIMEOUT_MS);
				timer.unref?.();
				socket.data.initTimer = timer;
			},
			message: (socket, message) => {
				if (socket.data.kind === "vnc") {
					const bytes = typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message);
					const stdin = socket.data.process?.stdin;
					if (stdin && typeof stdin !== "number" && "write" in stdin) {
						try {
							stdin.write(bytes);
						} catch {
							// process closing
						}
					} else {
						socket.data.pendingBinary = socket.data.pendingBinary ?? [];
						if (socket.data.pendingBinary.length < 256) socket.data.pendingBinary.push(bytes);
					}
					return;
				}
				const text = typeof message === "string" ? message : new TextDecoder().decode(message);
				if (!socket.data.initialized) {
					if (socket.data.initTimer) {
						clearTimeout(socket.data.initTimer);
						socket.data.initTimer = undefined;
					}
					let parsed: unknown;
					try {
						parsed = JSON.parse(text);
					} catch {
						socket.send(JSON.stringify({ type: "log", level: "error", message: "Invalid exec_init JSON." }));
						socket.close(1008, "Invalid exec_init");
						return;
					}
					const check = validateExecInitMessage(parsed);
					if (!check.ok) {
						socket.send(JSON.stringify({ type: "log", level: "error", message: check.error }));
						socket.close(1008, check.error);
						return;
					}
					socket.data.initialized = true;
					void startExec(socket, socket.data.container ?? null, check.value, dependencies).catch(err => {
						if (socket.data.closed) return;
						const reason = err instanceof Error ? err.message : String(err);
						try {
							socket.send(
								JSON.stringify({
									type: "log",
									level: "error",
									message: `Failed to start bot exec: ${reason}`,
								}),
							);
							socket.close(1011, reason.slice(0, 120));
						} catch {
							// socket already closed
						}
					});
					return;
				}
				const stdin = socket.data.process?.stdin;
				if (stdin && typeof stdin !== "number" && "write" in stdin) {
					try {
						stdin.write(`${text}\n`);
					} catch {
						// process closing
					}
				} else {
					socket.data.pendingStdin = socket.data.pendingStdin ?? [];
					if (socket.data.pendingStdin.length < 256) socket.data.pendingStdin.push(text);
				}
			},
			close: socket => {
				socket.data.closed = true;
				if (socket.data.initTimer) {
					clearTimeout(socket.data.initTimer);
					socket.data.initTimer = undefined;
				}
				socket.data.process?.kill();
			},
		},
	});
}

async function startVncBridge(socket: ServerWebSocket<ExecSocket>, container: string | null): Promise<void> {
	if (!container || socket.data.closed) {
		socket.close();
		return;
	}
	const child = Bun.spawn(["docker", "exec", "-i", container, "python3", "-u", "-c", PYTHON_VNC_BRIDGE], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	if (socket.data.closed) {
		child.kill();
		return;
	}
	socket.data.process = child;
	const stdin = child.stdin;
	if (stdin && typeof stdin !== "number" && "write" in stdin) {
		for (const chunk of socket.data.pendingBinary?.splice(0) ?? []) {
			stdin.write(chunk);
		}
	}
	void (async () => {
		const reader = child.stdout.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done || socket.data.closed) break;
				if (value && value.byteLength > 0) socket.sendBinary(value);
			}
		} catch {
			// stream closed
		} finally {
			reader.releaseLock();
		}
	})();
	void child.exited.then(() => {
		if (!socket.data.closed) socket.close();
	});
}

async function startExec(
	socket: ServerWebSocket<ExecSocket>,
	container: string | null,
	init: ExecInitMessage,
	dependencies: SupervisorDependencies = {},
): Promise<void> {
	if (!container) {
		socket.send(JSON.stringify({ type: "log", level: "error", message: "Missing container." }));
		socket.close();
		return;
	}
	const runDocker = dependencies.runDocker ?? docker;
	const model = init.model?.trim() || null;
	const instructions = init.instructions?.trim() ? init.instructions : null;
	const approvalParam = init.approvalMode;
	const approvalMode =
		approvalParam === "full-auto" || approvalParam === "yolo"
			? "yolo"
			: approvalParam === "ask" || approvalParam === "always-ask"
				? "always-ask"
				: "write";
	const actMode: BotActMode = init.actMode && ALLOWED_ACT_MODES.has(init.actMode) ? init.actMode : "auto";
	const computerEnabled = init.computerEnabled === true;
	const computerTakeover: BotComputerTakeover =
		init.computerTakeover && ALLOWED_TAKEOVER_POLICIES.has(init.computerTakeover)
			? init.computerTakeover
			: "fallback";
	const botId = container.replace(/^omp-bot-/, "");

	if (process.env.OMP_BOT_AUTH_GATEWAY_URL?.trim() && process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE?.trim()) {
		await withContainerLock(botId, () => provisionBotGatewayAuth(container, botId));
		if (socket.data.closed) return;
	}

	const inspected = dependencies.spawnExec ? null : await inspectContainerByName(container).catch(() => null);
	const isDesktop = (inspected?.container.profile ?? "desktop") === "desktop";
	const overlayPath = "/tmp/omp-bot-overlay.yml";
	const overlayYaml = [
		...(isDesktop ? ["browser:", "  cdpUrl: http://127.0.0.1:9222"] : []),
		"act:",
		`  enabled: ${actMode}`,
		"computer:",
		`  enabled: ${isDesktop ? computerEnabled : false}`,
		`  takeover: ${computerTakeover}`,
		"task:",
		"  crossInstance: false",
		BOT_SIDECAR_RETRY_YAML,
		"",
	].join("\n");
	if (!dependencies.spawnExec || dependencies.runDocker) {
		const overlayWrite = await runDocker(
			["exec", "-i", container, "sh", "-c", 'umask 077 && cat > "$1"', "sh", overlayPath],
			overlayYaml,
		);
		if (socket.data.closed) return;
		if (overlayWrite.exitCode !== 0) {
			const reason = overlayWrite.stderr.trim() || `exit code ${overlayWrite.exitCode}`;
			socket.send(
				JSON.stringify({
					type: "log",
					level: "error",
					message: `Failed to write bot config overlay (${overlayPath}): ${reason}`,
				}),
			);
			socket.close();
			return;
		}
	}

	const promptPath = "/tmp/omp-bot-prompt.md";
	if (instructions && (!dependencies.spawnExec || dependencies.runDocker)) {
		const promptWrite = await runDocker(
			["exec", "-i", container, "sh", "-c", 'umask 077 && cat > "$1"', "sh", promptPath],
			instructions,
		);
		if (socket.data.closed) return;
		if (promptWrite.exitCode !== 0) {
			const reason = promptWrite.stderr.trim() || `exit code ${promptWrite.exitCode}`;
			socket.send(
				JSON.stringify({
					type: "log",
					level: "error",
					message: `Failed to write bot system prompt (${promptPath}): ${reason}`,
				}),
			);
			socket.close();
			return;
		}
	}

	const extraEnvArgs: string[] = [];
	if (init.extraEnv) {
		let count = 0;
		for (const [key, val] of Object.entries(init.extraEnv)) {
			if (count >= MAX_EXEC_EXTRA_ENV_ENTRIES) break;
			if (
				isValidVaultKeyName(key) &&
				!RESERVED_EXEC_ENV_KEYS.has(key) &&
				typeof val === "string" &&
				!val.includes("\0")
			) {
				extraEnvArgs.push("-e", `${key}=${val}`);
				count += 1;
			}
		}
	}

	const args = [
		"exec",
		"-i",
		...extraEnvArgs,
		"-e",
		`OMP_BOT_ID=${botId}`,
		"-e",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/omp-dbus.sock",
		"-e",
		"ACCESSIBILITY_ENABLED=1",
		container,
		"omp",
		"--mode",
		"rpc-ui",
		"--config",
		overlayPath,
		"--cwd",
		"/data/workspace",
		"--session-dir",
		"/data/.omp/agent/sessions",
		"--continue",
		"--approval-mode",
		approvalMode,
	];
	if (model) args.push(`--model=${model}`);
	if (instructions) args.push("--append-system-prompt", promptPath);
	if (socket.data.closed) return;
	const child = dependencies.spawnExec
		? dependencies.spawnExec(container, args)
		: Bun.spawn(["docker", ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	if (socket.data.closed) {
		child.kill();
		return;
	}
	socket.data.process = child;
	const stdin = child.stdin;
	if (stdin && typeof stdin !== "number" && "write" in stdin) {
		for (const queued of socket.data.pendingStdin?.splice(0) ?? []) {
			stdin.write(`${queued}\n`);
		}
	}
	const stdoutDone = readLines(child.stdout, line => {
		if (socket.data.closed) return;
		const trimmed = line.trim();
		if (trimmed.length > 0) {
			const first = trimmed.charCodeAt(0);
			const last = trimmed.charCodeAt(trimmed.length - 1);
			if ((first === 0x7b && last === 0x7d) || (first === 0x5b && last === 0x5d)) {
				// Validate JSON once and forward `trimmed` directly without redundant JSON.stringify re-serialization.
				try {
					JSON.parse(trimmed);
					socket.send(trimmed);
					return;
				} catch {
					// Not valid JSON; wrap as info log below.
				}
			}
		}
		socket.send(JSON.stringify({ type: "log", level: "info", message: line }));
	}).catch(() => undefined);
	const stderrDone = readLines(child.stderr, line => {
		if (socket.data.closed) return;
		socket.send(JSON.stringify({ type: "log", level: "error", message: line }));
	}).catch(() => undefined);
	void child.exited.then(async code => {
		await Promise.race([Promise.allSettled([stderrDone, stdoutDone]), Bun.sleep(2_000)]);
		if (socket.data.closed) return;
		try {
			socket.send(
				JSON.stringify({
					type: "log",
					level: code === 0 ? "info" : "error",
					message: `Bot process exited (${code}).`,
				}),
			);
			socket.close();
		} catch {
			// socket already closed
		}
	});
}
