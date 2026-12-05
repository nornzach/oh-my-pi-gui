import * as posixPath from "node:path/posix";
import type { Server, ServerWebSocket, Subprocess } from "bun";
import { BOT_SIDECAR_RETRY_YAML } from "../../shared/bot-retry";
import type { BotActMode, BotComputerTakeover, BotContainerProfile, BotContainerStats, BotFileEntry } from "./protocol";
import {
	isBotContainerName,
	MAX_FILE_BODY_BYTES,
	RequestBodyError,
	readLimitedBody,
	readLimitedJson,
	type SupervisorContainer,
	timingSafeTokenEqual,
} from "./supervisor-client";

interface ExecSocket {
	process?: Subprocess<"pipe", "pipe", "pipe">;
	encoder: TextEncoder;
	url?: string;
	container?: string;
	routineToken?: string;
	closed?: boolean;
}

const CONTAINER_PREFIX = "omp-bot-";
const NETWORK = "omp-bot";
const COMMAND_TIMEOUT_SECS = "120";
const DEFAULT_DOCKER_TIMEOUT_MS = 60_000;
const ALLOWED_ACT_MODES = new Set<BotActMode>(["auto", "on", "off"]);
const ALLOWED_TAKEOVER_POLICIES = new Set<BotComputerTakeover>(["fallback", "foreground", "always", "refuse"]);
const ALLOWED_BOOLEANS = new Set(["true", "false"]);
const ALLOWED_PROFILES = new Set<BotContainerProfile>(["desktop", "headless"]);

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
	if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) return null;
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

function validateExecCapabilityParams(params: URLSearchParams): Response | null {
	const actMode = params.get("actMode");
	if (actMode !== null && !ALLOWED_ACT_MODES.has(actMode as BotActMode)) {
		return Response.json({ error: "Invalid actMode." }, { status: 400 });
	}
	const computerEnabled = params.get("computerEnabled");
	if (computerEnabled !== null && !ALLOWED_BOOLEANS.has(computerEnabled)) {
		return Response.json({ error: "Invalid computerEnabled." }, { status: 400 });
	}
	const computerTakeover = params.get("computerTakeover");
	if (computerTakeover !== null && !ALLOWED_TAKEOVER_POLICIES.has(computerTakeover as BotComputerTakeover)) {
		return Response.json({ error: "Invalid computerTakeover." }, { status: 400 });
	}
	const crossInstance = params.get("crossInstance");
	if (crossInstance !== null && !ALLOWED_BOOLEANS.has(crossInstance)) {
		return Response.json({ error: "Invalid crossInstance." }, { status: 400 });
	}
	return null;
}

function containerName(id: string): string {
	return `${CONTAINER_PREFIX}${id}`;
}

async function docker(
	args: string[],
	stdin?: string,
	timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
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
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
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
}

export interface SupervisorDependencies {
	inspectContainer?: (name: string) => Promise<SupervisorContainerInspection>;
	token?: string;
	deleteVolume?: (name: string) => Promise<void>;
}

async function inspectContainerByName(name: string): Promise<
	SupervisorContainerInspection & {
		container: SupervisorContainer;
	}
> {
	const result = await docker(["inspect", name], undefined, 15_000);
	if (result.exitCode !== 0) {
		return { exists: false, attached: false, container: { id: "", name, state: "missing", ip: null } };
	}
	const info = JSON.parse(result.stdout) as DockerInspect[];
	const container = info[0];
	if (!container) {
		return { exists: false, attached: false, container: { id: "", name, state: "missing", ip: null } };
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
	return null;
}

async function createContainer(
	id: string,
	options?: { profile?: unknown; image?: unknown; cpus?: unknown; memoryMb?: unknown; pull?: unknown },
): Promise<SupervisorContainer> {
	if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid bot id.");
	const existing = await inspectContainer(id);
	if (existing.state !== "missing") return existing;
	const name = containerName(id);
	const volume = `${name}-data`;
	const profile: BotContainerProfile =
		typeof options?.profile === "string" && ALLOWED_PROFILES.has(options.profile as BotContainerProfile)
			? (options.profile as BotContainerProfile)
			: "desktop";
	const image = resolveTrustedImage(profile, options?.image);
	if (options?.pull === true) {
		const pulled = await docker(["pull", image], undefined, 300_000);
		if (pulled.exitCode !== 0) {
			throw new Error(pulled.stderr.trim() || `Could not pull image ${image}.`);
		}
	}
	const defaultCpus = profile === "headless" ? 1 : Number(process.env.OMP_BOT_CPUS ?? 2);
	const rawCpus = Number(options?.cpus ?? defaultCpus);
	const cpus = String(Number.isFinite(rawCpus) && rawCpus >= 0.5 && rawCpus <= 16 ? rawCpus : defaultCpus);
	const defaultMem = profile === "headless" ? 1024 : Number(process.env.OMP_BOT_MEMORY_MB ?? 4096);
	const rawMem = Number(options?.memoryMb ?? defaultMem);
	const memory = `${Number.isFinite(rawMem) && rawMem >= 256 && rawMem <= 32_768 ? Math.round(rawMem) : defaultMem}m`;
	const authFile = process.env.OMP_BOT_AUTH_FILE?.trim();
	const agentSeedDir = process.env.OMP_BOT_AGENT_SEED_DIR?.trim();
	await docker(["volume", "create", volume]);
	const runArgs = [
		"run",
		"-d",
		"--name",
		name,
		"--network",
		NETWORK,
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
		"-v",
		`${volume}:/data`,
		...(authFile ? ["-v", `${authFile}:/data/.omp/agent/auth.json:ro`] : []),
		...(agentSeedDir ? ["-v", `${agentSeedDir}:/omp-seed:ro`] : []),
		image,
	];
	const created = await docker(runArgs, undefined, 120_000);
	if (created.exitCode !== 0) throw new Error(created.stderr.trim() || "Could not create bot container.");
	if (agentSeedDir) {
		await seedContainerAgentFiles(name);
	}
	return await inspectContainer(id);
}

async function seedContainerAgentFiles(containerNameValue: string): Promise<void> {
	const script = [
		"mkdir -p /data/.omp/agent",
		"for f in agent.db models.yml auth.json; do",
		'  if [ -f "/omp-seed/$f" ] && [ ! -s "/data/.omp/agent/$f" ]; then',
		'    cp "/omp-seed/$f" "/data/.omp/agent/$f" && chmod 600 "/data/.omp/agent/$f"',
		"  fi",
		"done",
	].join("\n");
	await docker(["exec", containerNameValue, "sh", "-c", script], undefined, 15_000);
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
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		for (;;) {
			const index = buffer.indexOf("\n");
			if (index < 0) break;
			const line = buffer.slice(0, index).replace(/\r$/, "");
			buffer = buffer.slice(index + 1);
			if (line) onLine(line);
		}
	}
	if (buffer) onLine(buffer);
}

export function startSupervisor(port = 7800, dependencies: SupervisorDependencies = {}): Server<ExecSocket> {
	const token = dependencies.token ?? process.env.SUPERVISOR_TOKEN ?? "";
	return Bun.serve<ExecSocket>({
		port,
		hostname: "0.0.0.0",
		fetch: async (request, server) => {
			try {
				const url = new URL(request.url);
				if (url.pathname === "/health") return Response.json({ ok: true });
				if (!token) return Response.json({ error: "Supervisor token is not configured." }, { status: 503 });
				const authHeader = request.headers.get("authorization") ?? "";
				const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
				const queryToken = url.searchParams.get("token") ?? "";
				if (!timingSafeTokenEqual(bearerToken, token) && !timingSafeTokenEqual(queryToken, token)) {
					return Response.json({ error: "Unauthorized." }, { status: 401 });
				}
				if (url.pathname === "/exec") {
					const container = url.searchParams.get("container");
					const execRejection = await validateExecContainer(container, dependencies);
					if (execRejection) return execRejection;
					const capRejection = validateExecCapabilityParams(url.searchParams);
					if (capRejection) return capRejection;
					const routineToken = request.headers.get("x-omp-bot-routine-token");
					if (!routineToken || !/^[A-Za-z0-9_-]{32,128}$/.test(routineToken)) {
						return Response.json({ error: "A valid routine callback token is required." }, { status: 400 });
					}
					if (
						server.upgrade(request, {
							data: { encoder: new TextEncoder(), url: request.url, container: container!, routineToken },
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
					if (typeof body.id !== "string") return Response.json({ error: "id is required" }, { status: 400 });
					return Response.json(
						await withContainerLock(body.id, () =>
							createContainer(body.id as string, {
								profile: body.profile,
								image: body.image,
								cpus: body.cpus,
								memoryMb: body.memoryMb,
								pull: body.pull,
							}),
						),
					);
				}
				const match =
					/^\/containers\/([0-9a-f-]{36})(?:\/(start|stop|restart|reset|stats|exec|command|file|files))?$/.exec(
						url.pathname,
					);
				if (match) {
					const id = match[1]!;
					const action = match[2];
					if (!action) {
						if (request.method === "GET") return Response.json(await inspectContainer(id));
						if (request.method === "DELETE") {
							await withContainerLock(id, async () => {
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
					if (action === "start" && request.method === "POST") {
						return Response.json(
							await withContainerLock(id, async () => {
								const current = await inspectContainer(id);
								if (current.state === "missing") return await createContainer(id);
								await docker(["start", containerName(id)], undefined, 30_000);
								return await inspectContainer(id);
							}),
						);
					}
					if (action === "stop" && request.method === "POST") {
						return Response.json(
							await withContainerLock(id, async () => {
								await docker(["stop", "-t", "10", containerName(id)], undefined, 30_000);
								return await inspectContainer(id);
							}),
						);
					}
					if (action === "restart" && request.method === "POST") {
						return Response.json(
							await withContainerLock(id, async () => {
								const current = await inspectContainer(id);
								if (current.state === "missing") return await createContainer(id);
								await docker(["restart", "-t", "10", containerName(id)], undefined, 45_000);
								return await inspectContainer(id);
							}),
						);
					}
					if (action === "reset" && request.method === "POST") {
						const body = await readLimitedJson<{
							profile?: unknown;
							image?: unknown;
							cpus?: unknown;
							memoryMb?: unknown;
							pull?: unknown;
						}>(request).catch(() => ({}));
						return Response.json(
							await withContainerLock(id, async () => {
								await docker(["rm", "-f", containerName(id)], undefined, 30_000);
								return await createContainer(id, body);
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
						const result = await docker([
							"exec",
							container,
							"sh",
							"-c",
							'for f in "$1"/* "$1"/.[!.]*; do [ -e "$f" ] || continue; name="${f##*/}"; [ "$name" = ".git" ] && continue; [ -d "$f" ] && kind=dir || kind=file; size=$(stat -c %s "$f" 2>/dev/null || echo 0); mtime=$(stat -c %Y "$f" 2>/dev/null || echo 0); printf "%s\\t%s\\t%s\\t%s\\n" "$kind" "$name" "$size" "$mtime"; done',
							"sh",
							targetPath,
						]);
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
							const result = await dockerBytes(["exec", container, "cat", "--", safePath]);
							if (result.exitCode !== 0) return Response.json({ error: result.stderr.trim() }, { status: 400 });
							return new Response(new Blob([Uint8Array.from(result.stdout)]), {
								headers: { "content-type": "application/octet-stream" },
							});
						}
						if (request.method === "POST") {
							const body = await readLimitedBody(request, MAX_FILE_BODY_BYTES);
							const result = await dockerBytes(
								[
									"exec",
									"-i",
									container,
									"sh",
									"-c",
									'mkdir -p "$(dirname "$1")" && cat > "$1"',
									"sh",
									safePath,
								],
								body,
							);
							if (result.exitCode !== 0) return Response.json({ error: result.stderr.trim() }, { status: 400 });
							return Response.json({ ok: true });
						}
					}
					if (action === "command" && request.method === "POST") {
						const container = containerName(id);
						const rejection = await validateExecContainer(container, dependencies);
						if (rejection) return rejection;
						const body = await readLimitedJson<{ args?: unknown; stdin?: unknown }>(request);
						if (
							!Array.isArray(body.args) ||
							body.args.length === 0 ||
							!body.args.every(arg => typeof arg === "string")
						) {
							return Response.json({ error: "args must be a non-empty string array." }, { status: 400 });
						}
						const stdin = typeof body.stdin === "string" ? body.stdin : undefined;
						const guardedArgs =
							body.args[0] === "timeout" ? body.args : ["timeout", COMMAND_TIMEOUT_SECS, ...body.args];
						const result = await docker(
							["exec", ...(stdin === undefined ? [] : ["-i"]), container, ...guardedArgs],
							stdin,
						);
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
						const capRejection = validateExecCapabilityParams(url.searchParams);
						if (capRejection) return capRejection;
						const routineToken = request.headers.get("x-omp-bot-routine-token");
						if (!routineToken || !/^[A-Za-z0-9_-]{32,128}$/.test(routineToken)) {
							return Response.json({ error: "A valid routine callback token is required." }, { status: 400 });
						}
						if (
							server.upgrade(request, {
								data: { encoder: new TextEncoder(), url: request.url, container, routineToken },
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
				throw cause;
			}
		},
		websocket: {
			open: socket => {
				void startExec(socket, socket.data.container ?? null);
			},
			message: (socket, message) => {
				const stdin = socket.data.process?.stdin;
				if (stdin && typeof stdin !== "number" && "write" in stdin) {
					const text = typeof message === "string" ? message : new TextDecoder().decode(message);
					stdin.write(`${text}\n`);
				}
			},
			close: socket => {
				socket.data.closed = true;
				socket.data.process?.kill();
			},
		},
	});
}

function requestUrl(socket: ServerWebSocket<ExecSocket>): string {
	return (socket.data as ExecSocket & { url?: string }).url ?? "http://localhost";
}

async function startExec(socket: ServerWebSocket<ExecSocket>, container: string | null): Promise<void> {
	if (!container) {
		socket.send(JSON.stringify({ type: "log", level: "error", message: "Missing container." }));
		socket.close();
		return;
	}
	const params = new URL(requestUrl(socket)).searchParams;
	const model = params.get("model");
	const instructions = params.get("instructions");
	const approvalParam = params.get("approvalMode");
	const approvalMode =
		approvalParam === "full-auto" || approvalParam === "yolo"
			? "yolo"
			: approvalParam === "ask" || approvalParam === "always-ask"
				? "always-ask"
				: "write";
	const actParam = params.get("actMode");
	const actMode: BotActMode =
		actParam && ALLOWED_ACT_MODES.has(actParam as BotActMode) ? (actParam as BotActMode) : "auto";
	const computerEnabled = params.get("computerEnabled") === "true";
	const takeoverParam = params.get("computerTakeover");
	const computerTakeover: BotComputerTakeover =
		takeoverParam && ALLOWED_TAKEOVER_POLICIES.has(takeoverParam as BotComputerTakeover)
			? (takeoverParam as BotComputerTakeover)
			: "fallback";
	const crossInstance = params.get("crossInstance") === "true";
	const routineToken = socket.data.routineToken;
	if (!routineToken) {
		socket.send(JSON.stringify({ type: "log", level: "error", message: "Missing routine callback token." }));
		socket.close();
		return;
	}
	const overlayPath = "/tmp/omp-bot-overlay.yml";
	const overlayYaml = [
		"act:",
		`  enabled: ${actMode}`,
		"computer:",
		`  enabled: ${computerEnabled}`,
		`  takeover: ${computerTakeover}`,
		"task:",
		`  crossInstance: ${crossInstance}`,
		BOT_SIDECAR_RETRY_YAML,
		"",
	].join("\n");
	const overlayWrite = await docker(
		["exec", "-i", container, "sh", "-c", 'cat > "$1"', "sh", overlayPath],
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
	const providerEnvFlags: string[] = [];
	for (const key of [
		"ANTHROPIC_API_KEY",
		"OPENAI_API_KEY",
		"GEMINI_API_KEY",
		"GOOGLE_API_KEY",
		"DEEPSEEK_API_KEY",
		"OPENROUTER_API_KEY",
		"XAI_API_KEY",
		"GROQ_API_KEY",
		"MISTRAL_API_KEY",
	]) {
		const value = process.env[key];
		if (value) providerEnvFlags.push("-e", `${key}=${value}`);
	}
	const args = [
		"exec",
		"-i",
		"-e",
		`OMP_BOT_ROUTINE_TOKEN=${routineToken}`,
		"-e",
		"OMP_BOT_HOST_URL=http://host:8080",
		"-e",
		`OMP_BOT_ID=${container.replace(/^omp-bot-/, "")}`,
		"-e",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/omp-dbus.sock",
		"-e",
		"ACCESSIBILITY_ENABLED=1",
		...providerEnvFlags,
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
		"--trusted-extension",
		"/usr/local/lib/omp-bot-routines.js",
	];
	if (model) args.push(`--model=${model}`);
	if (instructions) args.push(`--append-system-prompt=${instructions}`);
	if (socket.data.closed) return;
	const child = Bun.spawn(["docker", ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	if (socket.data.closed) {
		child.kill();
		return;
	}
	socket.data.process = child;
	void readLines(child.stdout, line => {
		try {
			socket.send(JSON.stringify(JSON.parse(line)));
		} catch {
			socket.send(JSON.stringify({ type: "log", level: "info", message: line }));
		}
	});
	void readLines(child.stderr, line => socket.send(JSON.stringify({ type: "log", level: "error", message: line })));
	void child.exited.then(code => {
		socket.send(
			JSON.stringify({
				type: "log",
				level: code === 0 ? "info" : "error",
				message: `Bot process exited (${code}).`,
			}),
		);
		socket.close();
	});
}
