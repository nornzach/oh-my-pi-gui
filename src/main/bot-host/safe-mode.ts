import { Database } from "bun:sqlite";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Server } from "bun";
import { BOT_DB_SCHEMA_VERSION, readSqliteUserVersion } from "../../shared/bot-db-version";
import { HOST_PROTOCOL_VERSION } from "../../shared/bot-host-version";
import type {
	RemoteHostBackend,
	RemoteHostInfo,
	RemoteHostUpgradeResult,
	RemoteHostUpgradeStatus,
} from "../../shared/bot-protocol";
import { getBotHostBuildInfo } from "./host-build-info";

export const MAX_CRASHES_IN_WINDOW = 3;
export const BOOT_CRASH_WINDOW_MS = 5 * 60_000;

export interface SafeModeUpgradeStatus extends RemoteHostUpgradeStatus {
	state: "idle" | "running" | "failed" | "succeeded";
	updatedAt: number;
}

interface BootCrashFile {
	appVersion?: string | null;
	gitCommit?: string | null;
	attempts: number[];
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function constantTimeEquals(a: string, b: string): boolean {
	const digestA = createHash("sha256").update(a).digest();
	const digestB = createHash("sha256").update(b).digest();
	return timingSafeEqual(digestA, digestB);
}

function isLoopbackHost(host?: string | null): boolean {
	if (!host) return false;
	const clean = host.split(",")[0]?.trim().toLowerCase() ?? "";
	if (!clean) return false;
	if (/^\[::1\](?::\d+)?$/.test(clean)) return true;
	const hostname = clean.replace(/:\d+$/, "");
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

function evaluateSafeModeCors(
	origin: string | null,
	requestHost?: string | null,
): {
	allowed: boolean;
	allowOrigin: string | null;
} {
	if (origin === null) return { allowed: true, allowOrigin: null };
	if (origin === "file://") return { allowed: true, allowOrigin: origin };
	if (origin === "null") {
		const allowNull = process.env.OMP_BOT_ALLOW_NULL_ORIGIN === "1" || isLoopbackHost(requestHost);
		return allowNull ? { allowed: true, allowOrigin: "null" } : { allowed: false, allowOrigin: null };
	}
	try {
		const parsed = new URL(origin);
		if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin === origin) {
			if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
				return { allowed: true, allowOrigin: origin };
			}
			const cleanHost = requestHost?.split(",")[0]?.trim().toLowerCase();
			if (cleanHost && parsed.host.toLowerCase() === cleanHost) {
				return { allowed: true, allowOrigin: origin };
			}
		}
	} catch {
		return { allowed: false, allowOrigin: null };
	}
	return { allowed: false, allowOrigin: null };
}

function jsonResponse(body: unknown, status = 200, allowOrigin: string | null = null): Response {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		vary: "Origin",
	};
	if (allowOrigin !== null) {
		headers["access-control-allow-origin"] = allowOrigin;
	}
	return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Strictly read-only SQLite `PRAGMA user_version` probe (pure-FS header + WAL inspection).
 * Never opens the database via SQLite, acquires zero locks, and never creates `-wal`/`-shm` sidecars.
 */
export function probeDbSchemaVersionReadOnly(dbPath: string): number | null {
	return readSqliteUserVersion(dbPath);
}

/**
 * Resolves a Safe Mode upgrade callback if a host upgrade script or `OMP_BOT_UPGRADE_CMD` is configured.
 */
export function resolveSafeModeUpgradeCallback(options: {
	hostBackend: RemoteHostBackend;
	dataDir: string;
	crashTracker?: BootCrashTracker;
	onStatusChange?: (status: SafeModeUpgradeStatus) => void;
}): ((actorTokenId: string) => Promise<RemoteHostUpgradeResult>) | undefined {
	const explicitCmd = process.env.OMP_BOT_UPGRADE_CMD?.trim() || "";
	let upgradeCmd = explicitCmd;
	let resolvedScriptPath: string | null = null;

	if (!upgradeCmd) {
		const candidates = [
			process.env.OMP_BOT_HOST_DIR ? path.join(process.env.OMP_BOT_HOST_DIR, "upgrade.sh") : null,
			process.env.OMP_BOT_DATA_DIR ? path.join(process.env.OMP_BOT_DATA_DIR, "upgrade.sh") : null,
			path.join(os.homedir(), ".omp-bot-host", "upgrade.sh"),
			path.join(os.homedir(), ".omp", "bot-host", "upgrade.sh"),
		].filter((candidate): candidate is string => Boolean(candidate));
		for (const scriptPath of candidates) {
			try {
				if (fs.existsSync(scriptPath)) {
					resolvedScriptPath = scriptPath;
					upgradeCmd = `bash -- '${scriptPath.replaceAll("'", "'\\''")}'`;
					break;
				}
			} catch {
				// ignore stat errors
			}
		}
	}

	if (!upgradeCmd) return undefined;

	let upgradeInProgress = false;
	return async () => {
		if (upgradeInProgress) {
			return {
				ok: true,
				status: "restarting",
				message: "Upgrade is already in progress; the host will restart shortly.",
			};
		}
		upgradeInProgress = true;
		const startedAt = Date.now();
		options.onStatusChange?.({
			status: "running",
			state: "running",
			startedAt,
			finishedAt: null,
			error: null,
			updatedAt: startedAt,
		});
		// Clear boot-crash.json before spawning the upgrade process so the upgraded binary
		// starts with a clean boot window instead of immediately re-entering Safe Mode.
		options.crashTracker?.markHealthy();
		const hostDir = resolvedScriptPath ? path.dirname(resolvedScriptPath) : process.env.OMP_BOT_HOST_DIR?.trim();
		const logsDir = hostDir ? path.join(hostDir, "logs") : path.join(options.dataDir, "logs");
		const upgradeLogPath = path.join(logsDir, "upgrade.log");

		const timer = setTimeout(() => {
			try {
				options.crashTracker?.markHealthy();
				fs.mkdirSync(logsDir, { recursive: true });
				const quotedLog = `'${upgradeLogPath.replaceAll("'", "'\\''")}'`;
				const wrappedCmd = `exec </dev/null >${quotedLog} 2>&1; ${upgradeCmd}`;
				const child = Bun.spawn(["bash", "-c", wrappedCmd], {
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					detached: process.platform !== "win32",
					env: { ...process.env, OMP_UPGRADE_LOG_FILE: upgradeLogPath },
				});
				child.unref();
				void child.exited.then(async code => {
					upgradeInProgress = false;
					const finishedAt = Date.now();
					if (code !== 0) {
						const logText = await fs.promises.readFile(upgradeLogPath, "utf8").catch(() => "");
						const trimmed = logText.trim();
						const errTail = trimmed.length > 600 ? trimmed.slice(-600) : trimmed;
						const errorMsg = errTail || `Upgrade script exited with code ${code}`;
						options.onStatusChange?.({
							status: "failed",
							state: "failed",
							startedAt,
							finishedAt,
							error: errorMsg,
							updatedAt: finishedAt,
						});
						return;
					}
					options.onStatusChange?.({
						status: "running",
						state: "succeeded",
						startedAt,
						finishedAt,
						error: null,
						updatedAt: finishedAt,
					});
				});
			} catch (err) {
				upgradeInProgress = false;
				const finishedAt = Date.now();
				const errMsg = err instanceof Error ? err.message : String(err);
				options.onStatusChange?.({
					status: "failed",
					state: "failed",
					startedAt,
					finishedAt,
					error: `Failed to spawn Safe Mode upgrade: ${errMsg}`,
					updatedAt: finishedAt,
				});
			}
		}, 250);
		timer.unref?.();

		return {
			ok: true,
			status: "restarting",
			message: `Safe Mode upgrade started (${options.hostBackend}). The host will restart shortly.`,
		};
	};
}

/**
 * Tracks repeated boot attempts inside a sliding 5-minute window using atomic writes
 * to `<dataDir>/boot-crash.json` so systemd/Docker restart loops automatically fall back to Safe Mode (M9).
 * Stores `appVersion` + `gitCommit` and automatically resets the counter when a newly upgraded binary boots.
 */
export class BootCrashTracker {
	readonly #filePath: string;
	readonly #windowMs: number;
	readonly #maxCrashesInWindow: number;
	readonly #appVersion: string | null;
	readonly #gitCommit: string | null;

	constructor(
		dataDir: string,
		options?: {
			windowMs?: number;
			maxCrashesInWindow?: number;
			appVersion?: string | null;
			gitCommit?: string | null;
		},
	) {
		this.#filePath = path.join(dataDir, "boot-crash.json");
		this.#windowMs = options?.windowMs ?? BOOT_CRASH_WINDOW_MS;
		this.#maxCrashesInWindow = options?.maxCrashesInWindow ?? MAX_CRASHES_IN_WINDOW;
		const buildInfo =
			options?.appVersion === undefined || options?.gitCommit === undefined ? getBotHostBuildInfo() : null;
		this.#appVersion = options?.appVersion !== undefined ? options.appVersion : (buildInfo?.appVersion ?? null);
		this.#gitCommit = options?.gitCommit !== undefined ? options.gitCommit : (buildInfo?.gitCommit ?? null);
	}

	get filePath(): string {
		return this.#filePath;
	}

	recordBootAttempt(now = Date.now()): { crashLoopDetected: boolean; crashCount: number } {
		const record = this.#readRecord();
		const versionMismatch =
			record.attempts.length > 0 &&
			(record.appVersion !== this.#appVersion || (record.gitCommit ?? null) !== (this.#gitCommit ?? null));
		const existing = versionMismatch ? [] : record.attempts;
		const cutoff = now - this.#windowMs;
		const pruned = existing.filter(ts => Number.isFinite(ts) && ts > cutoff && ts <= now + 60_000);
		pruned.push(now);
		this.#writeAtomic({
			appVersion: this.#appVersion,
			gitCommit: this.#gitCommit,
			attempts: pruned,
		});
		return {
			crashLoopDetected: pruned.length >= this.#maxCrashesInWindow,
			crashCount: pruned.length,
		};
	}

	markHealthy(): void {
		try {
			fs.rmSync(this.#filePath, { force: true });
		} catch {
			// best effort cleanup
		}
	}

	#readRecord(): { appVersion: string | null; gitCommit: string | null; attempts: number[] } {
		try {
			const raw = fs.readFileSync(this.#filePath, "utf8");
			const parsed = JSON.parse(raw) as Partial<BootCrashFile> | number[];
			if (Array.isArray(parsed)) {
				return {
					appVersion: null,
					gitCommit: null,
					attempts: parsed.filter((v): v is number => typeof v === "number" && Number.isFinite(v)),
				};
			}
			if (parsed && typeof parsed === "object" && Array.isArray(parsed.attempts)) {
				return {
					appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : null,
					gitCommit: typeof parsed.gitCommit === "string" ? parsed.gitCommit : null,
					attempts: parsed.attempts.filter((v): v is number => typeof v === "number" && Number.isFinite(v)),
				};
			}
		} catch {
			// file missing or unreadable; start fresh
		}
		return { appVersion: null, gitCommit: null, attempts: [] };
	}

	#writeAtomic(payload: BootCrashFile): void {
		const dir = path.dirname(this.#filePath);
		fs.mkdirSync(dir, { recursive: true });
		const tmpPath = path.join(dir, `.boot-crash.${process.pid}.${randomUUID()}.tmp`);
		try {
			fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
			fs.renameSync(tmpPath, this.#filePath);
		} catch (err) {
			try {
				fs.rmSync(tmpPath, { force: true });
			} catch {
				// ignore cleanup failure
			}
			throw err;
		}
	}
}

export interface BotHostSafeModeServerOptions {
	safeModeReason: string;
	dbPath?: string;
	dbSchemaVersion?: number | null;
	crashCount?: number;
	recoveryHint?: string;
	hostBackend?: RemoteHostBackend;
	hostPlatform?: string;
	enteredAt?: number;
	onUpgrade?: (actorTokenId: string) => Promise<RemoteHostUpgradeResult> | RemoteHostUpgradeResult;
	getUpgradeStatus?: () => SafeModeUpgradeStatus;
}

/**
 * Minimal read-only Safe Mode HTTP server (M9).
 * Serves `/health`, `/api/host/info`, and authenticated `POST /api/host/upgrade` WITHOUT
 * ever opening `bot-host.db` for writes or mutating a single byte of the database.
 */
export class BotHostSafeModeServer {
	readonly #bootId = randomUUID();
	readonly #safeModeReason: string;
	readonly #dbPath: string | null;
	readonly #dbSchemaVersion: number | null;
	readonly #crashCount: number;
	readonly #recoveryHint: string;
	readonly #hostBackend: RemoteHostBackend;
	readonly #hostPlatform: string;
	readonly #enteredAt: number;
	readonly #onUpgrade?: (actorTokenId: string) => Promise<RemoteHostUpgradeResult> | RemoteHostUpgradeResult;
	readonly #externalUpgradeStatus?: () => SafeModeUpgradeStatus;
	#upgradeStatus: SafeModeUpgradeStatus;
	#server: Server<undefined> | null = null;

	constructor(options: BotHostSafeModeServerOptions) {
		this.#safeModeReason = options.safeModeReason;
		this.#dbPath = options.dbPath?.trim() || null;
		this.#dbSchemaVersion = options.dbSchemaVersion ?? null;
		this.#crashCount = options.crashCount ?? 0;
		this.#recoveryHint =
			options.recoveryHint ?? "Upgrade the bot-host binary or inspect startup logs before restarting the service.";
		this.#hostBackend = options.hostBackend ?? "docker";
		this.#hostPlatform = options.hostPlatform ?? process.platform;
		this.#enteredAt = options.enteredAt ?? Date.now();
		this.#onUpgrade = options.onUpgrade;
		this.#externalUpgradeStatus = options.getUpgradeStatus;
		this.#upgradeStatus = {
			status: "idle",
			state: "idle",
			startedAt: null,
			finishedAt: null,
			error: null,
			updatedAt: this.#enteredAt,
		};
	}

	get enteredAt(): number {
		return this.#enteredAt;
	}

	get server(): Server<undefined> | null {
		return this.#server;
	}

	getUpgradeStatus(): SafeModeUpgradeStatus {
		return this.#externalUpgradeStatus ? { ...this.#externalUpgradeStatus() } : { ...this.#upgradeStatus };
	}

	setUpgradeStatus(status: SafeModeUpgradeStatus): void {
		this.#upgradeStatus = { ...status };
	}

	#capabilities(): string[] {
		return ["safe-mode", ...(this.#onUpgrade ? ["host-upgrade"] : [])];
	}

	#authenticateUpgrade(request: Request): { id: string; name: string } | null {
		const authHeader = request.headers.get("authorization") ?? "";
		const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
		if (!bearer) return null;

		const envRecoveryToken = process.env.OMP_BOT_RECOVERY_TOKEN?.trim();
		if (envRecoveryToken && constantTimeEquals(bearer, envRecoveryToken)) {
			return { id: "recovery-env", name: "Recovery Token" };
		}

		if (!this.#dbPath || this.#dbPath === ":memory:" || !fs.existsSync(this.#dbPath)) {
			return null;
		}

		const hasNonEmptyWal = (): boolean => {
			try {
				return fs.statSync(`${this.#dbPath}-wal`).size > 0;
			} catch {
				return false;
			}
		};

		const queryAuth = (db: Database): { match: { id: string; name: string } | null; ioFailed: boolean } => {
			const tokenHash = sha256Hex(bearer);
			let ioFailed = false;
			try {
				const row = db
					.query("SELECT id, name FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL")
					.get(tokenHash) as { id: string; name: string } | null;
				if (row?.id) return { match: { id: row.id, name: row.name }, ioFailed: false };
			} catch (err) {
				const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
				if (code === "SQLITE_CANTOPEN" || code === "SQLITE_READONLY" || code === "SQLITE_IOERR") {
					ioFailed = true;
				}
				// api_tokens table may not exist on legacy or corrupted databases
			}
			try {
				const legacy = db.query("SELECT value FROM settings WHERE key = 'pairing.token'").get() as {
					value: string;
				} | null;
				if (legacy?.value && constantTimeEquals(bearer, legacy.value)) {
					return { match: { id: "legacy-pairing-token", name: "Primary Client" }, ioFailed: false };
				}
			} catch (err) {
				const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
				if (code === "SQLITE_CANTOPEN" || code === "SQLITE_READONLY" || code === "SQLITE_IOERR") {
					ioFailed = true;
				}
				// settings table may not exist
			}
			return { match: null, ioFailed };
		};

		let needImmutableFallback = false;
		let db: Database | null = null;
		try {
			db = new Database(this.#dbPath, { readonly: true });
			const res = queryAuth(db);
			if (res.match) return res.match;
			needImmutableFallback = res.ioFailed;
		} catch {
			needImmutableFallback = true;
		} finally {
			try {
				db?.close();
			} catch {
				// ignore close error
			}
		}

		// Read-only WAL directories cannot create `-shm` sidecars; fall back to `immutable=1`
		// ONLY when no non-empty `-wal` exists so revoked tokens in an uncheckpointed WAL never bypass auth.
		if (needImmutableFallback && !hasNonEmptyWal()) {
			let immDb: Database | null = null;
			try {
				const encodedPath = encodeURI(this.#dbPath).replaceAll("#", "%23").replaceAll("?", "%3F");
				immDb = new Database(`file:${encodedPath}?mode=ro&immutable=1`, { readonly: true });
				return queryAuth(immDb).match;
			} catch {
				return null;
			} finally {
				try {
					immDb?.close();
				} catch {
					// ignore close error
				}
			}
		}

		return null;
	}

	start(port: number, hostname = "0.0.0.0"): Server<undefined> {
		const trustProxy = process.env.OMP_BOT_TRUST_PROXY === "1";
		const server = Bun.serve({
			port,
			hostname,
			idleTimeout: 0,
			fetch: async request => {
				const url = new URL(request.url);
				const requestHost = trustProxy
					? (request.headers.get("x-forwarded-host") ?? request.headers.get("host"))
					: request.headers.get("host");
				const cors = evaluateSafeModeCors(request.headers.get("origin"), requestHost);
				if (!cors.allowed) {
					return jsonResponse({ error: "Origin not allowed." }, 403, null);
				}
				if (request.method === "OPTIONS") {
					const headers: Record<string, string> = {
						"access-control-allow-methods": "GET, POST, OPTIONS",
						"access-control-allow-headers": "authorization, content-type",
						vary: "Origin",
					};
					if (cors.allowOrigin !== null) {
						headers["access-control-allow-origin"] = cors.allowOrigin;
					}
					return new Response(null, { status: 200, headers });
				}

				const buildInfo = getBotHostBuildInfo();
				if (url.pathname === "/health" && request.method === "GET") {
					const upgradeStatus = this.getUpgradeStatus();
					return jsonResponse(
						{
							ok: true,
							safeMode: true,
							bootId: this.#bootId,
							safeModeReason: this.#safeModeReason,
							dbSchemaVersion: this.#dbSchemaVersion,
							hostSchemaVersion: BOT_DB_SCHEMA_VERSION,
							crashCount: this.#crashCount,
							recoveryHint: this.#recoveryHint,
							enteredAt: this.#enteredAt,
							hostVersion: HOST_PROTOCOL_VERSION,
							appVersion: buildInfo.appVersion,
							...(buildInfo.gitCommit ? { gitCommit: buildInfo.gitCommit } : {}),
							hostBackend: this.#hostBackend,
							hostPlatform: this.#hostPlatform,
							capabilities: this.#capabilities(),
							upgradeStatus,
						},
						200,
						cors.allowOrigin,
					);
				}

				if (url.pathname === "/api/host/info" && request.method === "GET") {
					const upgradeStatus = this.getUpgradeStatus();
					const info: RemoteHostInfo = {
						hostVersion: HOST_PROTOCOL_VERSION,
						appVersion: buildInfo.appVersion,
						...(buildInfo.gitCommit ? { gitCommit: buildInfo.gitCommit } : {}),
						bootId: this.#bootId,
						hostBackend: this.#hostBackend,
						hostPlatform: this.#hostPlatform,
						arch: process.arch,
						uptimeSec: Math.round(process.uptime()),
						capabilities: this.#capabilities(),
						canSelfUpgrade: Boolean(this.#onUpgrade),
						upgradeStatus,
						safeMode: true,
						safeModeReason: this.#safeModeReason,
						dbSchemaVersion: this.#dbSchemaVersion,
						hostSchemaVersion: BOT_DB_SCHEMA_VERSION,
						recoveryHint: this.#recoveryHint,
					};
					return jsonResponse(info, 200, cors.allowOrigin);
				}

				if (url.pathname === "/api/host/upgrade" && request.method === "POST") {
					const auth = this.#authenticateUpgrade(request);
					if (!auth) {
						return jsonResponse({ error: "Unauthorized.", safeMode: true }, 401, cors.allowOrigin);
					}
					if (!this.#onUpgrade) {
						return jsonResponse(
							{
								ok: false,
								status: "unsupported",
								message: "Host upgrade is unavailable in Safe Mode on this environment.",
								safeMode: true,
							},
							501,
							cors.allowOrigin,
						);
					}
					const startedAt = Date.now();
					this.#upgradeStatus = {
						status: "running",
						state: "running",
						startedAt,
						finishedAt: null,
						error: null,
						updatedAt: startedAt,
					};
					try {
						const result = await this.#onUpgrade(auth.id);
						if (!result.ok && result.status !== "unsupported") {
							const finishedAt = Date.now();
							this.#upgradeStatus = {
								status: "failed",
								state: "failed",
								startedAt,
								finishedAt,
								error: result.error ?? result.message,
								updatedAt: finishedAt,
							};
						}
						return jsonResponse(result, result.status === "unsupported" ? 501 : 200, cors.allowOrigin);
					} catch (cause) {
						const finishedAt = Date.now();
						const errMsg = cause instanceof Error ? cause.message : String(cause);
						this.#upgradeStatus = {
							status: "failed",
							state: "failed",
							startedAt,
							finishedAt,
							error: errMsg,
							updatedAt: finishedAt,
						};
						return jsonResponse(
							{
								ok: false,
								status: "failed",
								message: errMsg,
								error: errMsg,
								safeMode: true,
							},
							500,
							cors.allowOrigin,
						);
					}
				}

				return jsonResponse(
					{
						error: "Host is running in Safe Mode.",
						safeMode: true,
						safeModeReason: this.#safeModeReason,
						dbSchemaVersion: this.#dbSchemaVersion,
						hostSchemaVersion: BOT_DB_SCHEMA_VERSION,
						recoveryHint: this.#recoveryHint,
					},
					503,
					cors.allowOrigin,
				);
			},
		});
		this.#server = server;
		return server;
	}

	stop(): void {
		this.#server?.stop(true);
		this.#server = null;
	}
}
