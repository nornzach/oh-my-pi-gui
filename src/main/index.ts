/**
 * Main process entry point for the omp GUI.
 * App lifecycle: ready → window, sidecar, session index, IPC, tray, menu, deep links, updater.
 */

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	app,
	BrowserWindow,
	desktopCapturer,
	globalShortcut,
	Notification,
	nativeImage,
	net,
	powerMonitor,
	protocol,
	safeStorage,
	session,
	shell,
	webContents,
} from "electron";
import { formatConcludedSessionSummary, isMidSessionGroupMessage } from "../shared/bot-core/group-war-room";
import { NewerDatabaseSchemaError } from "../shared/bot-db-version";
import type { BotEvent } from "../shared/bot-protocol";
import { type BotOpenTarget, IPC_EVENTS, type SessionKind } from "../shared/ipc-types";
import { agentDir as resolveAgentDir } from "./agent-paths";
import { approveSystemShutdown, installQuitGuard, isQuitting } from "./app-quit";
import { createFileBackedEncryption } from "./bot-credentials";
import { BrowserHost } from "./browser-host";
import { bundledOmpFilename, isUsableBundledOmp, resolveOmpCandidate } from "./bundled-omp-path";
import { isWindowShown, shouldQuitWhenAllWindowsClosed } from "./close-to-tray";
import { type ConversationIndex, openConversationIndex } from "./conversation-index";
import { CustomThemesWatcher } from "./custom-themes";
import { relaunchArguments, setupDeepLinks, startupFolder } from "./deep-link";
import { ensureDefaultWorkspace } from "./default-workspace";
import { BotEventCoalescer } from "./event-batcher";
import { VIDEO_SCHEME } from "./fs-video";
import {
	applyGpuFallbackIfNeeded,
	handleGpuProcessGone,
	markGpuShutdownInProgress,
	scheduleGpuHealthyCleanup,
} from "./gpu-fallback";
import { getMainLanguage, type MainLanguage } from "./i18n";
import { firstUsableCwd } from "./initial-cwd";
import { registerIpcHandlers } from "./ipc";
import { LocalDockerManager } from "./local-bot/docker-manager";
import { LocalBotRuntime } from "./local-bot/runtime";
import { SshBotDeployer } from "./local-bot/ssh-deployer";
import { LocalBotStore } from "./local-bot/store";
import { LogWatcher } from "./log-watcher";
import { MemoryWatcher } from "./memory-watcher";
import { createMenu } from "./menu";
import { flushAllPrefsCachesSync, getPrefsCache, type MainPrefsCache } from "./prefs-cache";
import { dropUnsupportedProxies, type ProxyResolution, resolveProxyForSpawn } from "./proxy-env";
import { destroyQuickLauncher, toggleQuickLauncher } from "./quick-launcher";
import { writeRuntimeLog } from "./runtime-log";
import { registerDeferredSchedulerIpc, SchedulerHost } from "./scheduler/host";
import { destroyScreenAsk, getScreenAskWindow, openScreenAsk } from "./screen-ask";
import { SessionIndex } from "./session-index";
import { SessionPrivateProxyBypassController } from "./session-proxy-bypass";
import { resolveLoginShellEnv, shellSpawnEnv } from "./shell-env";
import { bindQuickLauncher, bindScreenAsk, bindWindowToggle } from "./shortcuts";
import { SidecarManager, type SidecarOptions } from "./sidecar";
import { attachSidecarHealthCheck } from "./sidecar-health";
import { SidecarPool } from "./sidecar-pool";
import { StatsClient } from "./stats-client";
import { StatsServerManager } from "./stats-server";
import { type PersistedTabLayout, sanitizePersistedTabLayouts } from "./tab-layout";
import { createTray, destroyTray } from "./tray";
import { setupUpdater } from "./updater";
import { WindowManager } from "./window";
import { resolveWindowSpawnTarget } from "./window-spawn-target";

// Honor Electron's explicit profile before acquiring its instance lock.
const userDataDirectory = app.commandLine.getSwitchValue("user-data-dir");
if (userDataDirectory) {
	const directory = resolve(userDataDirectory);
	mkdirSync(directory, { recursive: true });
	app.setPath("userData", directory);
}

// Single instance lock MUST precede GPU marker evaluation and app startup so a
// second instance never mutates gpu-fallback.json or opens duplicate databases.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	app.exit(0);
}

if (gotLock) {
	protocol.registerSchemesAsPrivileged([
		{ scheme: VIDEO_SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
	]);

	// Software-rendering escape hatch (must precede whenReady): a crashed GPU
	// process leaves every window black — the marker relaunches without it.
	applyGpuFallbackIfNeeded();

	// Kick off the login-shell environment probe immediately so it overlaps
	// Chromium/window startup instead of stalling the first sidecar spawn.
	void resolveLoginShellEnv();

	// Avoid macOS Keychain password prompts ("omp Safe Storage") on ad-hoc signed builds.
	// Bot Host credentials use a dedicated 0600 AES-256-GCM key file instead of Keychain.
	if (process.platform === "darwin") {
		app.commandLine.appendSwitch("use-mock-keychain");
	}

	// App identity: the dev run shows "Electron" + the default atom icon in the
	// dock otherwise. Packaged builds get both from the bundle via electron-builder.
	app.setName("omp");
	{
		const dockIcon = join(app.getAppPath(), "resources", "icon.png");
		if (process.platform === "darwin" && existsSync(dockIcon)) {
			app.dock?.setIcon(nativeImage.createFromPath(dockIcon));
		}
	}
}

/**
 * Locate the GUI's built-in omp binary — the ONLY sidecar the GUI runs in the
 * closed loop. Packaged apps ship it at `process.resourcesPath/omp`; in dev it
 * lives at `packages/gui/resources/omp` (built by `bun --cwd=packages/gui run
 * build:omp`). No system-installed omp is consulted and there is no external
 * fallback: when it is missing the GUI surfaces an error telling the user to
 * build it. The workspace source sidecar is available only as an explicit dev
 * override (`OMP_SIDECAR=source`), never automatically.
 */
function resolveBundledOmp(): string | null {
	const override = process.env.OMP_BUNDLED_OMP;
	if (override && isUsableBundledOmp(override)) return override;
	const name = bundledOmpFilename();
	if (process.resourcesPath) {
		const packaged =
			resolveOmpCandidate(process.resourcesPath, name) ?? resolveOmpCandidate(process.resourcesPath, "omp");
		if (packaged) return packaged;
	}
	if (app.isPackaged) return null;
	for (const start of [app.getAppPath(), process.cwd()]) {
		let dir = start;
		for (let i = 0; i < 8; i++) {
			const direct = resolveOmpCandidate(dir, "resources", name) ?? resolveOmpCandidate(dir, "resources", "omp");
			if (direct) return direct;
			const nested =
				resolveOmpCandidate(dir, "packages", "gui", "resources", name) ??
				resolveOmpCandidate(dir, "packages", "gui", "resources", "omp");
			if (nested) return nested;
			const parent = join(dir, "..");
			if (parent === dir) break;
			dir = parent;
		}
	}
	return null;
}

/**
 * Dev-only explicit override (`OMP_SIDECAR=source`): run the workspace
 * coding-agent source CLI instead of the bundled binary. Used to exercise
 * in-repo changes without rebuilding the binary. Returns null otherwise.
 */
function resolveSourceCli(): string | null {
	if (process.env.OMP_SIDECAR !== "source") return null;
	const explicit = process.env.OMP_SIDECAR_CLI;
	if (explicit && existsSync(explicit)) return explicit;
	for (const start of [app.getAppPath(), process.cwd()]) {
		let dir = start;
		for (let i = 0; i < 8; i++) {
			const cli = join(dir, "packages", "coding-agent", "src", "cli.ts");
			if (existsSync(cli)) return cli;
			const parent = join(dir, "..");
			if (parent === dir) break;
			dir = parent;
		}
	}
	return null;
}

function isOmpSourceRepoRoot(dir: string): boolean {
	try {
		return (
			existsSync(join(dir, ".git")) &&
			existsSync(join(dir, "packages", "coding-agent")) &&
			existsSync(join(dir, "packages", "gui"))
		);
	} catch {
		return false;
	}
}

/**
 * Pure read-only probe for an enclosing or registered `oh-my-pi` source checkout
 * so bots can inspect/patch host source only when a local dev checkout exists.
 */
function detectHostSourceRepo(workspaces: readonly string[]): string | null {
	try {
		const seen = new Set<string>();
		const checkWithAncestors = (start: string | null | undefined, maxUp: number): string | null => {
			if (!start) return null;
			let dir = resolve(start);
			for (let i = 0; i <= maxUp; i++) {
				const key = process.platform === "win32" ? dir.toLowerCase() : dir;
				if (!seen.has(key)) {
					seen.add(key);
					if (isOmpSourceRepoRoot(dir)) return dir;
				}
				const parent = resolve(dir, "..");
				if (parent === dir) break;
				dir = parent;
			}
			return null;
		};

		const appPath = app.getAppPath();
		const fromApp =
			checkWithAncestors(resolve(appPath, "../.."), 1) ??
			checkWithAncestors(appPath, 4) ??
			checkWithAncestors(process.cwd(), 4);
		if (fromApp) return fromApp;

		for (const workspace of workspaces) {
			const hit = checkWithAncestors(workspace, 2);
			if (hit) return hit;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Resolve byte-level encryption hooks for the Bot Secret Vault.
 * On macOS (`--use-mock-keychain`), uses an owner-only 0600 AES-256-GCM key file
 * matching `BotHostCredentialStore` to avoid Keychain prompts and mock-key fallback.
 * On Windows/Linux, delegates to Electron `safeStorage` when backed by a real OS keyring.
 */
function resolveVaultCrypto(
	userDataDir: string,
): { encryptBytes: (buf: Buffer) => Buffer; decryptBytes: (buf: Buffer) => Buffer } | undefined {
	try {
		if (process.platform === "darwin") {
			const fileEncryption = createFileBackedEncryption(join(userDataDir, ".bot-vault.key"));
			return {
				encryptBytes: buf => fileEncryption.encryptString(buf.toString("base64")),
				decryptBytes: buf => Buffer.from(fileEncryption.decryptString(buf), "base64"),
			};
		}
		if (!safeStorage.isEncryptionAvailable()) return undefined;
		if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") {
			return undefined;
		}
		return {
			encryptBytes: buf => safeStorage.encryptString(buf.toString("base64")),
			decryptBytes: buf => Buffer.from(safeStorage.decryptString(buf), "base64"),
		};
	} catch {
		return undefined;
	}
}

interface MainPrefs {
	lastProject?: string;
	sidebar?: {
		registeredWorkspaces?: unknown;
		[key: string]: unknown;
	};
	proxyUrl?: string;
	/** Opt out of every proxy source, the system proxy included. */
	proxyDirect?: boolean;
	/** Hide the last window to the system tray on close instead of quitting (non-macOS, #111). */
	closeToTray?: boolean;
	/** One layout per live window, in window order. */
	tabLayouts?: PersistedTabLayout[];
	/** Pre-multi-window shape, migrated on the first persist. */
	tabLayout?: PersistedTabLayout;
	[key: string]: unknown;
}

function prefsStore(): MainPrefsCache<MainPrefs> {
	return getPrefsCache<MainPrefs>();
}

function resolveInitialCwd(): string {
	const explicitCwd = startupFolder();
	if (explicitCwd) return explicitCwd;
	return firstUsableCwd([prefsStore().get("lastProject"), process.cwd()]) ?? homedir();
}

/** Representative URL for system-proxy resolution (codex's OAuth backend). */
const SYSTEM_PROXY_PROBE_URL = "https://chatgpt.com";
/** Short TTL for resolved proxy config so multi-tab spawns share one PAC probe. */
const PROXY_CACHE_TTL_MS = 30_000;
/** Bound Chromium's system PAC lookup so a hung proxy helper cannot stall sidecar boot. */
const SYSTEM_PAC_TIMEOUT_MS = 4_000;
/** Cold-boot wait for the on-demand bundled stats server when bot tools query stats. */
const STATS_COLD_BOOT_WAIT_MS = 30_000;

let cachedProxyResolution: { value: ProxyResolution; expiresAt: number; prefSignature: string } | null = null;
let inFlightProxyResolution: { promise: Promise<ProxyResolution>; prefSignature: string } | null = null;

function currentProxyPrefSignature(): string {
	const store = prefsStore();
	return `${String(store.get("proxyUrl") ?? "")}\u0000${store.get("proxyDirect") === true ? "1" : "0"}`;
}

let sessionProxyBypassController: SessionPrivateProxyBypassController | null = null;

function getSessionProxyBypassController(): SessionPrivateProxyBypassController {
	if (!sessionProxyBypassController) {
		sessionProxyBypassController = new SessionPrivateProxyBypassController({
			resolveProxy: url => session.defaultSession.resolveProxy(url),
			setProxy: config => session.defaultSession.setProxy(config),
		});
	}
	return sessionProxyBypassController;
}

function invalidateProxyCache(): void {
	cachedProxyResolution = null;
	inFlightProxyResolution = null;
	if (app.isReady()) {
		void getSessionProxyBypassController().invalidateAndResync();
	}
}

function resolveSystemPacBounded(
	url: string,
	timeoutMs = SYSTEM_PAC_TIMEOUT_MS,
): Promise<{ pac: string; timedOut: boolean }> {
	const { promise: timeoutPromise, resolve: resolveTimeout } = Promise.withResolvers<{
		pac: string;
		timedOut: boolean;
	}>();
	const timer = setTimeout(() => resolveTimeout({ pac: "DIRECT", timedOut: true }), timeoutMs);
	timer.unref?.();
	const pacPromise = session.defaultSession
		.resolveProxy(url)
		.then(pac => ({ pac, timedOut: false }))
		.catch(() => ({ pac: "DIRECT", timedOut: false }));
	return Promise.race([pacPromise, timeoutPromise]).finally(() => {
		clearTimeout(timer);
	});
}

async function resolveProxy(): Promise<ProxyResolution> {
	const prefSignature = currentProxyPrefSignature();
	const now = Date.now();
	if (
		cachedProxyResolution &&
		cachedProxyResolution.prefSignature === prefSignature &&
		now < cachedProxyResolution.expiresAt
	) {
		return cachedProxyResolution.value;
	}
	if (inFlightProxyResolution && inFlightProxyResolution.prefSignature === prefSignature) {
		return inFlightProxyResolution.promise;
	}
	const promise = (async () => {
		const pref = prefsStore().get("proxyUrl");
		const direct = prefsStore().get("proxyDirect") === true;
		const hasExplicitPref = typeof pref === "string" && pref.trim().length > 0;
		// Overlap login-shell env probing with the bounded system PAC lookup when no
		// explicit GUI proxy or direct opt-out suppresses PAC resolution.
		const shellEnvPromise = shellSpawnEnv().catch(() => ({}));
		let pacPromise: Promise<{ pac: string; timedOut: boolean }> | null =
			!direct && !hasExplicitPref ? resolveSystemPacBounded(SYSTEM_PROXY_PROBE_URL) : null;
		let pacTimedOut = false;
		const shellEnv = await shellEnvPromise;
		const resolved = await resolveProxyForSpawn({
			pref,
			direct,
			inherited: { ...process.env, ...shellEnv },
			systemPac: async () => {
				pacPromise ??= resolveSystemPacBounded(SYSTEM_PROXY_PROBE_URL);
				const result = await pacPromise;
				pacTimedOut = result.timedOut;
				return result.pac;
			},
		});
		// Do not cache a timed-out PAC fallback for the full 30s TTL so a transient
		// proxy lookup stall does not pin subsequent spawns to DIRECT.
		if (!pacTimedOut && currentProxyPrefSignature() === prefSignature) {
			cachedProxyResolution = {
				value: resolved,
				expiresAt: Date.now() + PROXY_CACHE_TTL_MS,
				prefSignature,
			};
		}
		return resolved;
	})().finally(() => {
		if (inFlightProxyResolution?.promise === promise) {
			inFlightProxyResolution = null;
		}
	});
	inFlightProxyResolution = { promise, prefSignature };
	return promise;
}

async function resolveProxyEnvForSpawn(): Promise<Record<string, string>> {
	return (await resolveProxy()).env;
}

/**
 * Ensure Electron's renderer network stack bypasses the system proxy for
 * Tailscale (`100.64.0.0/10`, `*.ts.net`) and private LAN addresses. macOS
 * proxy tools commonly omit Tailscale from `ExceptionsList`, which turns
 * direct Bot Host requests into HTTP 503/timeouts from the local proxy.
 */
async function ensureSessionBypassesPrivateNetworks(): Promise<void> {
	await getSessionProxyBypassController().ensure();
}

/** A tab's own startup and transcript load go first; the warm spare boots after. */
const WARM_SPARE_DELAY_MS = process.platform === "win32" ? 8_000 : 3_000;

export interface LocalBotSchemaDowngradeWarning {
	readonly dbSchemaVersion: number;
	readonly supportedSchemaVersion: number;
	readonly dbPath: string;
	readonly message: string;
}

// Module-level instances (alive for app lifetime)
let windowManager: WindowManager;
let sidecarPool: SidecarPool;
let browserHost: BrowserHost | null = null;
let statsServer: StatsServerManager | null = null;
let sessionIndex: SessionIndex;
let statsClient: StatsClient;
let logWatcher: LogWatcher;
let memoryWatcher: MemoryWatcher | undefined;
let customThemesWatcher: CustomThemesWatcher | undefined;
let conversationIndex: ConversationIndex | null = null;
let schedulerHost: SchedulerHost | null = null;
let localBotRuntime: LocalBotRuntime | null = null;
let localBotStore: LocalBotStore | null = null;
let localBotSchemaWarning: LocalBotSchemaDowngradeWarning | null = null;
let localBotSchemaNotified = false;
let botSidecarBrowserSeq = 0;
let localDocker: LocalDockerManager | null = null;
let remoteDeployer: SshBotDeployer | null = null;
let botEventCoalescer: BotEventCoalescer | null = null;
let unregisterSchedulerIpc: (() => void) | null = null;

export function getLocalBotSchemaWarning(): LocalBotSchemaDowngradeWarning | null {
	return localBotSchemaWarning;
}

function errorMessage(value: unknown): { message: string; stack?: string } {
	if (value instanceof Error) return { message: value.message, stack: value.stack };
	if (typeof value === "string") return { message: value };
	try {
		return { message: JSON.stringify(value) ?? String(value) };
	} catch {
		return { message: String(value) };
	}
}

function installMainRuntimeLogging(): void {
	process.on("uncaughtExceptionMonitor", (error, origin) => {
		writeRuntimeLog({ source: "main-uncaught", ...errorMessage(error), details: { origin } });
	});
	process.on("unhandledRejection", reason => {
		writeRuntimeLog({ source: "main-unhandled-rejection", ...errorMessage(reason) });
	});
	app.on("child-process-gone", (_event, details) => {
		writeRuntimeLog({
			source: "child-process",
			message: `${details.type} process exited: ${details.reason}`,
			details: {
				type: details.type,
				reason: details.reason,
				exitCode: details.exitCode,
				serviceName: details.serviceName ?? null,
				name: details.name ?? null,
			},
		});
		handleGpuProcessGone(details, {
			shuttingDown: isQuitting(),
			onBeforeRelaunch: runMainTeardown,
			relaunchArgs: relaunchArguments,
		});
	});
	app.on("will-quit", () => {
		markGpuShutdownInProgress();
	});
	powerMonitor.on("shutdown", () => {
		markGpuShutdownInProgress();
		approveSystemShutdown();
	});
	powerMonitor.on("resume", () => {
		localBotRuntime?.tickScheduler();
		localBotRuntime?.resumeCompanionBridgeFromWake();
		if (localBotRuntime?.getCompanionStatus().connected) {
			void localBotRuntime.syncCompanionNow().catch(() => {});
		}
	});
	powerMonitor.on("unlock-screen", () => {
		localBotRuntime?.tickScheduler();
		localBotRuntime?.resumeCompanionBridgeFromWake();
		if (localBotRuntime?.getCompanionStatus().connected) {
			void localBotRuntime.syncCompanionNow().catch(() => {});
		}
	});
}

let persistTabLayoutsTimer: NodeJS.Timeout | null = null;
let deferredIndexRefreshTimer: NodeJS.Timeout | null = null;
let deferredInitImmediate: NodeJS.Immediate | null = null;
let mainTeardownDone = false;
let localBotTeardownPromise: Promise<void> | null = null;
let localBotTeardownSettled = true;
let closePendingLocalBotStore: (() => void) | null = null;

function runMainTeardown(): void {
	if (mainTeardownDone) return;
	mainTeardownDone = true;
	markGpuShutdownInProgress();
	if (deferredInitImmediate !== null) {
		clearImmediate(deferredInitImmediate);
		deferredInitImmediate = null;
	}
	if (deferredIndexRefreshTimer !== null) {
		clearTimeout(deferredIndexRefreshTimer);
		deferredIndexRefreshTimer = null;
	}
	if (persistTabLayoutsTimer !== null) {
		clearTimeout(persistTabLayoutsTimer);
		persistTabLayoutsTimer = null;
		if (windowManager && sidecarPool) persistTabLayoutsNow();
	}
	botEventCoalescer?.dispose();
	botEventCoalescer = null;
	unregisterSchedulerIpc?.();
	unregisterSchedulerIpc = null;
	const runtimeToDispose = localBotRuntime;
	const storeToClose = localBotStore;
	localBotRuntime = null;
	localBotStore = null;
	let storeClosed = false;
	const closeStoreSafely = (): void => {
		if (storeClosed) return;
		storeClosed = true;
		try {
			storeToClose?.close();
		} catch {
			// Store already closed or unavailable during shutdown.
		}
	};
	if (runtimeToDispose) {
		localBotTeardownSettled = false;
		closePendingLocalBotStore = closeStoreSafely;
		localBotTeardownPromise = runtimeToDispose
			.dispose()
			.catch(() => undefined)
			.finally(() => {
				closeStoreSafely();
				localBotTeardownSettled = true;
				closePendingLocalBotStore = null;
			});
	} else {
		closeStoreSafely();
	}
	schedulerHost?.dispose();
	statsServer?.kill();
	sidecarPool?.disposeAll();
	browserHost?.disposeAll();
	sessionIndex?.stop();
	logWatcher?.stop();
	memoryWatcher?.stop();
	customThemesWatcher?.stop();
	conversationIndex?.close();
	destroyQuickLauncher();
	destroyScreenAsk();
	globalShortcut.unregisterAll();
	destroyTray();
	// Persist any debounced prefs/window-state/keyboard-layout mutations before exit.
	flushAllPrefsCachesSync();
}

/**
 * The saved session: one tab layout per window. Reads tolerate both the current
 * array and the pre-multi-window single layout written by older builds.
 */
function readSavedTabLayouts(): PersistedTabLayout[] {
	const store = prefsStore();
	const layouts = sanitizePersistedTabLayouts(store.get("tabLayouts"));
	if (layouts.length > 0) return layouts;
	return sanitizePersistedTabLayouts(store.get("tabLayout"));
}

/**
 * Rewrite the saved session from the live windows. Runs on every tab change and
 * every window close, so a window the user closed for good never comes back and
 * a secondary window's tabs are no longer dropped on the floor.
 */
function persistTabLayoutsNow(): void {
	const layouts: PersistedTabLayout[] = [];
	for (const win of windowManager.getAllWindows()) {
		const layout = sidecarPool.tabLayoutForWindow(win);
		if (layout) layouts.push(layout);
	}
	// No live window means the app is quitting (or idle in the dock), not that
	// the session was abandoned — writing an empty set would wipe the restore.
	if (layouts.length === 0) return;
	const store = prefsStore();
	store.set("tabLayouts", layouts);
	if (store.has("tabLayout")) store.delete("tabLayout");
}

function flushPendingTabLayouts(): void {
	if (persistTabLayoutsTimer === null) return;
	clearTimeout(persistTabLayoutsTimer);
	persistTabLayoutsTimer = null;
	if (windowManager && sidecarPool) persistTabLayoutsNow();
}

function persistTabLayouts(immediate = false): void {
	if (immediate) {
		if (persistTabLayoutsTimer !== null) {
			clearTimeout(persistTabLayoutsTimer);
			persistTabLayoutsTimer = null;
		}
		persistTabLayoutsNow();
		return;
	}
	if (persistTabLayoutsTimer !== null) return;
	persistTabLayoutsTimer = setTimeout(() => {
		persistTabLayoutsTimer = null;
		if (windowManager && sidecarPool) persistTabLayoutsNow();
	}, 200);
	persistTabLayoutsTimer.unref?.();
}

/** Reopen one saved window: its tabs in order, at the layout's active cwd. */
function spawnWindowWithLayout(layout: PersistedTabLayout): BrowserWindow | null {
	const activeCwd = layout.tabs[layout.activeIndex]?.cwd ?? layout.tabs[0]?.cwd;
	if (!activeCwd) return null;
	const win = windowManager.createWindow({ cwd: activeCwd });
	if (sidecarPool.restoreLayout(win, layout) > 0) return win;
	win.destroy();
	return null;
}

/** Spawn a window with its own sidecar (the pool's 1:1 owner). Null on spawn failure.
 *  With no target, create a fresh global chat; explicit workspace/session
 *  requests retain their selected/fallback cwd and requested session kind. */
function spawnWindow(
	cwd?: string,
	pendingSessionPath?: string,
	kind?: SessionKind,
	preloadedLayouts?: readonly PersistedTabLayout[],
): BrowserWindow | null {
	const restoreSavedLayout = cwd === undefined && pendingSessionPath === undefined && kind === undefined;
	if (restoreSavedLayout) {
		const [saved] = preloadedLayouts ?? readSavedTabLayouts();
		if (saved) {
			const restored = spawnWindowWithLayout(saved);
			if (restored) return restored;
		}
	}
	const target = resolveWindowSpawnTarget(
		cwd,
		pendingSessionPath,
		kind,
		resolveInitialCwd(),
		ensureDefaultWorkspace(),
	);
	const win = windowManager.createWindow({ cwd: target.cwd, pendingSessionPath });
	const sidecar = sidecarPool.acquire(
		target.cwd,
		win,
		undefined,
		pendingSessionPath,
		target.kind,
		undefined,
		target.fresh,
		target.placeholder,
	);
	if (!sidecar) {
		win.destroy();
		return null;
	}
	return win;
}

if (gotLock) {
	app.whenReady().then(() => {
		installMainRuntimeLogging();
		scheduleGpuHealthyCleanup();
		windowManager = new WindowManager({
			shouldCloseToTray: () => prefsStore().get("closeToTray") === true,
			onBeforeWindowClose: flushPendingTabLayouts,
		});

		const initialCwd = resolveInitialCwd();
		const explicitStartupCwd = startupFolder();
		const bundledOmp = resolveBundledOmp();
		const sourceCli = resolveSourceCli();
		// Finder-launched omp has no terminal, and a sidecar that dies before
		// it can write its own log only speaks through stderr — land the tail
		// in gui-runtime.jsonl so it is readable after the fact.
		const reportSidecarFailure: SidecarOptions["reportFailure"] = report => {
			writeRuntimeLog(
				{
					source: "sidecar-restart",
					message: report.reason,
					details: { attempt: report.attempt, maxAttempts: report.maxAttempts, stderr: report.stderr },
				},
				{ cwd: report.cwd },
			);
		};
		sidecarPool = new SidecarPool((cwd, kind, fresh, preset) => {
			const sc = new SidecarManager({
				binaryPath: bundledOmp ?? "",
				packaged: app.isPackaged,
				sourceCli: sourceCli ?? undefined,
				cwd,
				kind,
				fresh,
				preset,
				proxyEnv: resolveProxyEnvForSpawn,
				shellEnv: shellSpawnEnv,
				reportFailure: reportSidecarFailure,
			});
			// Ready-health-check applies to every pooled sidecar, not just the first.
			attachSidecarHealthCheck(sc, {
				onFailure: ({ reason, attempts, cwd: sidecarCwd }) => {
					writeRuntimeLog(
						{ source: "sidecar-health", message: reason, details: { attempts } },
						{ cwd: sidecarCwd },
					);
				},
			});
			return sc;
		});
		sidecarPool.onWindowTabsChanged = () => persistTabLayouts();
		sidecarPool.onActiveTabCwdChanged = (win, nextCwd) => {
			if (!win.isDestroyed()) windowManager.setRecordCwd(win, nextCwd);
		};
		// Keep one idle agent warm in the workspace being used, so the next tab
		// opened there switches onto its session instead of cold-starting (gui#29).
		sidecarPool.warmSpareDelayMs = WARM_SPARE_DELAY_MS;
		// Agent tabs browse in their own side panel: each sidecar that comes up
		// serves a relay for it, and its pages outlive sidecar restarts.
		const host = new BrowserHost();
		browserHost = host;
		// A closed window's tabs have to leave the saved session with it, or the next
		// launch resurrects a window the user deliberately shut.
		windowManager.subscribeWindowClosed(() => persistTabLayouts(true));
		sessionIndex = new SessionIndex(undefined, initialCwd);
		statsClient = new StatsClient();
		// Built-in stats dashboard: spawned on demand ONLY when STATS_FETCH /
		// STATS_URL (or bot ecosystem fetchStats) requests it, and automatically
		// shut down after 30 minutes idle so cold boot never spawns a second ~200 MB
		// `omp` process.
		if (bundledOmp) {
			statsServer = new StatsServerManager(bundledOmp);
			statsServer.on("ready", (port: number) => {
				statsClient.port = port;
			});
			statsServer.on("exit", () => {
				statsClient.port = 0;
			});
		}
		logWatcher = new LogWatcher();
		memoryWatcher = new MemoryWatcher();
		memoryWatcher.onError = error => writeRuntimeLog({ source: "memory-watcher", ...errorMessage(error) });
		customThemesWatcher = new CustomThemesWatcher();

		// Deferred lazy initializers for SQLite-backed subsystems so primary
		// BrowserWindow creation and active-tab sidecar spawn run first. Any IPC
		// call landing on ms 1 awaits the shared promise cleanly and never errors.
		let schedulerReadyPromise: Promise<SchedulerHost | null> | null = null;
		const ensureSchedulerReady = (): Promise<SchedulerHost | null> => {
			if (schedulerReadyPromise) return schedulerReadyPromise;
			if (mainTeardownDone) return Promise.resolve(null);
			schedulerReadyPromise = Promise.resolve().then(() => {
				if (mainTeardownDone) return null;
				try {
					const created = new SchedulerHost({
						dbPath: join(app.getPath("userData"), "scheduler.db"),
						createRunSidecar: spec =>
							new SidecarManager({
								binaryPath: bundledOmp ?? "",
								packaged: app.isPackaged,
								sourceCli: sourceCli ?? undefined,
								cwd: spec.cwd,
								kind: "agent",
								fresh: true,
								runPolicy: { flags: spec.flags, deny: spec.deny },
								proxyEnv: resolveProxyEnvForSpawn,
								shellEnv: shellSpawnEnv,
								reportFailure: reportSidecarFailure,
							}),
						deleteSession: sessionPath => sessionIndex.deleteSession(sessionPath),
						windowManager,
						spawnWindow,
						log: (message, details) => writeRuntimeLog({ source: "scheduler", message, details }),
					});
					schedulerHost = created;
					created.start({ registerIpc: false });
					return created;
				} catch (error) {
					// A damaged or newer scheduler.db leaves tasks off; the rest of the app runs.
					writeRuntimeLog({ source: "scheduler", ...errorMessage(error) });
					schedulerHost = null;
					return null;
				}
			});
			return schedulerReadyPromise;
		};

		let conversationIndexPromise: Promise<ConversationIndex | null> | null = null;
		const ensureConversationIndex = (): Promise<ConversationIndex | null> => {
			if (conversationIndexPromise) return conversationIndexPromise;
			if (mainTeardownDone) return Promise.resolve(null);
			conversationIndexPromise = Promise.resolve().then(() => {
				if (mainTeardownDone) return null;
				conversationIndex = openConversationIndex(
					join(app.getPath("userData"), "conversation-index.db"),
					sessionIndex.sessionsDir,
					error => writeRuntimeLog({ source: "conversation-index", ...errorMessage(error) }),
				);
				return conversationIndex;
			});
			return conversationIndexPromise;
		};

		const HEADLESS_BOT_NOTIFY_COPY: Record<
			MainLanguage,
			{
				botFallback: string;
				approvalRequired: string;
				approvalFallback: string;
				deferredApproval: string;
				deferredFallback: string;
				needsHelp: string;
				runFailed: string;
				runFailedFallback: string;
				runFailedBody: string;
				roundtableConcluded: string;
				schemaPausedTitle: string;
			}
		> = {
			en: {
				botFallback: "Bot",
				approvalRequired: "Approval required",
				approvalFallback: "Bot approval required",
				deferredApproval: "Needs your approval",
				deferredFallback: "Deferred approval waiting",
				needsHelp: "Needs your help",
				runFailed: "Run failed",
				runFailedFallback: "Bot run failed",
				runFailedBody: "Run failed.",
				roundtableConcluded: "Roundtable concluded",
				schemaPausedTitle: "Local Bots paused · Upgrade required",
			},
			zh: {
				botFallback: "Bot",
				approvalRequired: "需要审批",
				approvalFallback: "Bot 需要审批",
				deferredApproval: "等待你的审批",
				deferredFallback: "有待处理的审批请求",
				needsHelp: "需要你协助",
				runFailed: "运行失败",
				runFailedFallback: "Bot 运行失败",
				runFailedBody: "运行失败。",
				roundtableConcluded: "圆桌讨论已结束",
				schemaPausedTitle: "本地 Bot 已暂停 · 需要升级",
			},
			ko: {
				botFallback: "봇",
				approvalRequired: "승인 필요",
				approvalFallback: "봇 승인 필요",
				deferredApproval: "승인 대기 중",
				deferredFallback: "대기 중인 승인 요청",
				needsHelp: "도움이 필요합니다",
				runFailed: "실행 실패",
				runFailedFallback: "봇 실행 실패",
				runFailedBody: "실행에 실패했습니다.",
				roundtableConcluded: "원탁 토론 종료",
				schemaPausedTitle: "로컬 봇 일시 중지 · 업그레이드 필요",
			},
			ru: {
				botFallback: "Бот",
				approvalRequired: "Требуется подтверждение",
				approvalFallback: "Требуется подтверждение бота",
				deferredApproval: "Ожидает подтверждения",
				deferredFallback: "Отложенное подтверждение ожидает решения",
				needsHelp: "Нужна ваша помощь",
				runFailed: "Ошибка запуска",
				runFailedFallback: "Ошибка запуска бота",
				runFailedBody: "Выполнение завершилось ошибкой.",
				roundtableConcluded: "Обсуждение завершено",
				schemaPausedTitle: "Локальные боты приостановлены · Требуется обновление",
			},
			th: {
				botFallback: "บอท",
				approvalRequired: "ต้องอนุมัติ",
				approvalFallback: "บอทต้องการการอนุมัติ",
				deferredApproval: "รอการอนุมัติจากคุณ",
				deferredFallback: "มีคำขออนุมัติรออยู่",
				needsHelp: "ต้องการความช่วยเหลือจากคุณ",
				runFailed: "การทำงานล้มเหลว",
				runFailedFallback: "การทำงานของบอทล้มเหลว",
				runFailedBody: "การทำงานล้มเหลว",
				roundtableConcluded: "การประชุมโต๊ะกลมสิ้นสุดแล้ว",
				schemaPausedTitle: "หยุดบอทในเครื่องชั่วคราว · ต้องอัปเกรด",
			},
		};

		const notifiedConcludedSessionIds = new Set<string>();
		const deliverBotEvent = (event: BotEvent): void => {
			const windows = windowManager
				.getAllWindows()
				.filter(win => !win.isDestroyed() && !win.webContents.isDestroyed());
			for (const win of windows) {
				win.webContents.send(IPC_EVENTS.BOT_EVENT, event);
			}
			const screenAskWin = getScreenAskWindow();
			if (screenAskWin && !screenAskWin.isDestroyed() && !screenAskWin.webContents.isDestroyed()) {
				screenAskWin.webContents.send(IPC_EVENTS.BOT_EVENT, event);
			}
			// When running headless (macOS Dock or close-to-tray with no visible main windows),
			// surface critical bot events through localized native OS notifications so approvals,
			// failures, and replies are not silently dropped (#20, W2-17).
			const hasVisibleWindow = windows.some(win => isWindowShown(win));
			if (!hasVisibleWindow && Notification.isSupported()) {
				const copy = HEADLESS_BOT_NOTIFY_COPY[getMainLanguage()] ?? HEADLESS_BOT_NOTIFY_COPY.en;
				let title: string | null = null;
				let body = "";
				let route: BotOpenTarget | null = null;
				if (event.type === "approval.requested") {
					if (event.approval.groupId && localBotStore?.getGroup(event.approval.groupId)?.archived) {
						return;
					}
					const bot = localBotStore?.getBot(event.approval.botId);
					title = bot ? `${bot.name} · ${copy.approvalRequired}` : copy.approvalFallback;
					body = event.approval.title || event.approval.body;
					route = event.approval.groupId
						? { kind: "group", id: event.approval.groupId }
						: { kind: "bot", id: event.approval.botId };
				} else if (event.type === "approval.deferred") {
					const bot = localBotStore?.getBot(event.deferred.botId);
					title = bot ? `${bot.name} · ${copy.deferredApproval}` : copy.deferredFallback;
					body = event.deferred.title || event.deferred.actionSummary;
					route = { kind: "bot", id: event.deferred.botId };
				} else if (event.type === "human_request.created") {
					const bot = localBotStore?.getBot(event.request.botId);
					const botName = bot?.name ?? copy.botFallback;
					title = `${botName} · ${copy.needsHelp}`;
					body = event.request.title;
					route = { kind: "bot", id: event.request.botId };
				} else if (
					event.type === "briefing.created" &&
					(event.briefing.tier === "proactive" || event.briefing.tier === "urgent")
				) {
					const bot = localBotStore?.getBot(event.briefing.botId);
					title = bot ? `${bot.name} · ${event.briefing.title}` : event.briefing.title;
					body = event.briefing.summary.slice(0, 180);
					route = { kind: "bot", id: event.briefing.botId };
				} else if (event.type === "run.updated" && event.run.state === "failed") {
					if (event.run.groupId && localBotStore?.getGroup(event.run.groupId)?.archived) {
						return;
					}
					const bot = localBotStore?.getBot(event.run.botId);
					title = bot ? `${bot.name} · ${copy.runFailed}` : copy.runFailedFallback;
					body = event.run.error || copy.runFailedBody;
					route = event.run.groupId
						? { kind: "group", id: event.run.groupId }
						: { kind: "bot", id: event.run.botId };
				} else if (event.type === "message.created" && event.message.role === "assistant") {
					const bot = localBotStore?.getBot(event.message.botId);
					const preview = (event.message.content || event.message.viewCard?.title || "").trim();
					if (preview) {
						title = bot?.name ?? copy.botFallback;
						body = preview.slice(0, 180);
						route = { kind: "bot", id: event.message.botId };
					}
				} else if (event.type === "group.message.created" && event.message.senderKind === "bot") {
					const alreadyNotifiedSynthesis =
						event.message.stance === "synthesis" &&
						Boolean(event.message.sessionId && notifiedConcludedSessionIds.has(event.message.sessionId));
					if (!isMidSessionGroupMessage(event.message) && !alreadyNotifiedSynthesis) {
						const group = localBotStore?.getGroup(event.message.groupId);
						if (group?.archived) return;
						const senderBot = event.message.senderBotId ? localBotStore?.getBot(event.message.senderBotId) : null;
						const senderLabel = senderBot?.name ?? event.message.companionLabel?.trim() ?? copy.botFallback;
						const preview = (event.message.content || event.message.viewCard?.title || "").trim();
						if (preview) {
							title = group ? `${group.name} · ${senderLabel}` : senderLabel;
							body = preview.slice(0, 180);
							route = { kind: "group", id: event.message.groupId };
						}
					}
				} else if (
					event.type === "group.session.updated" &&
					event.session.status === "concluded" &&
					!event.session.syncWithOrigin &&
					!notifiedConcludedSessionIds.has(event.session.id)
				) {
					const group = localBotStore?.getGroup(event.session.groupId);
					if (group?.archived) return;
					notifiedConcludedSessionIds.add(event.session.id);
					if (notifiedConcludedSessionIds.size > 200) {
						const oldest = notifiedConcludedSessionIds.values().next().value;
						if (oldest) notifiedConcludedSessionIds.delete(oldest);
					}
					const botById = new Map((localBotStore?.listBots() ?? []).map(bot => [bot.id, bot]));
					title = `${event.session.groupName} · ${copy.roundtableConcluded}`;
					body = formatConcludedSessionSummary(event.session, botById);
					route = { kind: "group", id: event.session.groupId };
				}
				if (title) {
					const notification = new Notification({ title, body });
					notification.on("click", () => {
						let win = windowManager.getTargetWindow();
						let freshlySpawned = false;
						if (!win || win.isDestroyed()) {
							win = spawnWindow();
							freshlySpawned = true;
						}
						if (!win || win.isDestroyed()) return;
						windowManager.revealWindow(win);
						if (route && !win.webContents.isDestroyed()) {
							const targetRoute: BotOpenTarget = { ...route, hostMode: "local" };
							windowManager.openBotTarget(win, targetRoute, { freshlySpawned });
						}
					});
					notification.show();
				}
			}
		};

		let botsReadyPromise: Promise<LocalBotRuntime | null> | null = null;
		const ensureBotsReady = (): Promise<LocalBotRuntime | null> => {
			if (botsReadyPromise) return botsReadyPromise;
			if (mainTeardownDone) return Promise.resolve(null);
			botsReadyPromise = Promise.resolve().then(() => {
				if (mainTeardownDone) return null;
				try {
					const userData = app.getPath("userData");
					// Always use LocalSecretEnvelope's atomic 0o600 AES-256-GCM key file so
					// secrets remain decryptable across Linux keyring/desktop backend flips.
					localBotStore = new LocalBotStore(join(userData, "local-bots.db"));
					localBotSchemaWarning = null;
					const coalescer = new BotEventCoalescer(deliverBotEvent, {
						isBackgrounded: () => {
							const sa = getScreenAskWindow();
							if (sa && !sa.isDestroyed() && !sa.webContents.isDestroyed() && sa.isVisible()) {
								return false;
							}
							return !windowManager
								.getAllWindows()
								.some(win => !win.isDestroyed() && !win.webContents.isDestroyed() && isWindowShown(win));
						},
					});
					botEventCoalescer = coalescer;
					const collectRegisteredWorkspaces = (): string[] => {
						const seen = new Set<string>();
						const workspaces: string[] = [];
						const pushWorkspace = (candidate: unknown): void => {
							if (typeof candidate !== "string") return;
							const trimmed = candidate.trim();
							if (!trimmed) return;
							const normalized = resolve(trimmed);
							const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
							if (seen.has(key)) return;
							seen.add(key);
							workspaces.push(normalized);
						};
						const sidebar = prefsStore().get("sidebar");
						if (sidebar && typeof sidebar === "object" && !Array.isArray(sidebar)) {
							const registered = (sidebar as { registeredWorkspaces?: unknown }).registeredWorkspaces;
							if (Array.isArray(registered)) {
								for (const item of registered) pushWorkspace(item);
							}
						}
						const legacyRegistered = prefsStore().get("registeredWorkspaces");
						if (Array.isArray(legacyRegistered)) {
							for (const item of legacyRegistered) pushWorkspace(item);
						}
						pushWorkspace(prefsStore().get("lastProject"));
						if (windowManager && sidecarPool) {
							for (const win of windowManager.getAllWindows()) {
								if (win.isDestroyed()) continue;
								for (const tab of sidecarPool.tabsForWindow(win)) {
									pushWorkspace(tab.cwd);
								}
								const activeSidecar = sidecarPool.sidecarForWindow(win);
								if (activeSidecar) pushWorkspace(activeSidecar.cwd);
							}
						}
						return workspaces;
					};
					const ompAgentDir = resolveAgentDir();
					const runtime = new LocalBotRuntime({
						store: localBotStore,
						workRoot: join(userData, "bot-workspaces"),
						sessionRoot: join(userData, "bot-sessions"),
						memoryRoot: join(userData, "bot-memory"),
						brainRoot: join(userData, "brain"),
						labRoot: join(userData, "bot-lab"),
						vaultRoot: join(userData, "bot-vault"),
						agentDir: ompAgentDir,
						vaultCrypto: resolveVaultCrypto(userData),
						hostSourceRepo: detectHostSourceRepo(collectRegisteredWorkspaces()),
						appVersion: app.getVersion(),
						getLanguage: () => getMainLanguage(),
						registeredWorkspaces: collectRegisteredWorkspaces,
						fetchImpl: (input: string | URL | Request, init?: RequestInit) =>
							net.fetch(input instanceof URL ? input.toString() : input, init),
						proxyEnv: () => resolveProxyEnvForSpawn(),
						createSidecar: spec =>
							new SidecarManager({
								binaryPath: bundledOmp ?? "",
								packaged: app.isPackaged,
								sourceCli: sourceCli ?? undefined,
								cwd: spec.cwd,
								kind: "agent",
								fresh: spec.fresh,
								runPolicy: {
									flags: spec.flags,
									deny: {
										names: {
											"--config": true,
											"--session-dir": true,
											"--approval-mode": true,
											"--append-system-prompt": true,
											"--system-prompt": true,
											"--continue": true,
											"--yolo": true,
											"--auto-approve": true,
											...(spec.flags.includes("--model") ? { "--model": true } : {}),
										},
										withValue: {
											"--config": true,
											"--session-dir": true,
											"--approval-mode": true,
											"--append-system-prompt": true,
											"--system-prompt": true,
											...(spec.flags.includes("--model") ? { "--model": true } : {}),
										},
									},
								},
								proxyEnv: resolveProxyEnvForSpawn,
								shellEnv: shellSpawnEnv,
								reportFailure: reportSidecarFailure,
								...(spec.extraEnv ? { extraEnv: spec.extraEnv } : {}),
							}),
						emit: event => coalescer.push(event),
						getProcessMetrics: pid => {
							try {
								const metric = app.getAppMetrics().find(entry => entry.pid === pid);
								if (!metric) return null;
								const cpuPercent =
									typeof metric.cpu?.percentCPUUsage === "number" &&
									Number.isFinite(metric.cpu.percentCPUUsage)
										? Math.round(metric.cpu.percentCPUUsage * 10) / 10
										: null;
								const memoryUsageMb =
									typeof metric.memory?.workingSetSize === "number" &&
									Number.isFinite(metric.memory.workingSetSize)
										? Math.round((metric.memory.workingSetSize / 1024) * 10) / 10
										: null;
								return { cpuPercent, memoryUsageMb };
							} catch {
								return null;
							}
						},
						ompEcosystem: {
							runGuiRpc: async (command, timeoutMs) => {
								for (const win of windowManager.getAllWindows()) {
									if (win.isDestroyed()) continue;
									const sc = sidecarPool.sidecarForWindow(win);
									if (sc && sc.status === "ready" && sc.rpcClient) {
										return await sc.rpcClient.command(command, timeoutMs);
									}
								}
								return null;
							},
							reloadGuiSidecars: async () => {
								const seen = new Set<SidecarManager>();
								const tasks: Array<Promise<unknown>> = [];
								for (const win of windowManager.getAllWindows()) {
									if (win.isDestroyed()) continue;
									const sc = sidecarPool.sidecarForWindow(win);
									if (sc && !seen.has(sc) && sc.status === "ready" && sc.rpcClient) {
										seen.add(sc);
										tasks.push(sc.rpcClient.command({ type: "reload_plugins" }).catch(() => null));
									}
								}
								await Promise.all(tasks);
							},
							fetchStats: async (endpoint, params) => {
								if (!statsClient.port && statsServer) {
									const server = statsServer;
									const verdict = server.ensureRunning();
									if (verdict !== "exhausted" && !statsClient.port) {
										const { promise, resolve } = Promise.withResolvers<void>();
										const onSettled = () => resolve();
										const timer = setTimeout(onSettled, STATS_COLD_BOOT_WAIT_MS);
										timer.unref?.();
										server.once("ready", onSettled);
										server.once("exit", onSettled);
										try {
											if (!statsClient.port) await promise;
										} finally {
											clearTimeout(timer);
											server.off("ready", onSettled);
											server.off("exit", onSettled);
										}
									}
								}
								if (!statsClient.port) {
									throw new Error("The bundled stats server is not ready.");
								}
								statsServer?.touchActivity();
								return await statsClient.fetch(endpoint, params);
							},
							listSessions: scope => sessionIndex.list(scope ?? "global"),
							searchConversations: async (query, cwd) => {
								const index = await ensureConversationIndex();
								if (!index) {
									return { results: [], indexed: 0, indexing: null, unavailable: true };
								}
								return index.searchFresh(query, { cwd: cwd ?? null });
							},
							searchSessionContent: (query, paths) => sessionIndex.searchContent(query, paths),
							sessionsDir: sessionIndex.sessionsDir,
							openExternalUrl: url => {
								if (typeof url !== "string" || /[\x00-\x1f\x7f]/.test(url)) return;
								try {
									const parsed = new URL(url);
									if (parsed.protocol === "https:" || parsed.protocol === "http:") {
										void shell.openExternal(parsed.href).catch(() => {});
									}
								} catch {
									// Ignore invalid external URLs from ecosystem tools.
								}
							},
						},
					});
					runtime.setBrowserSecretInjector(params => host.fillSecretOnPage(params));
					runtime.setSidecarBrowserAttacher(sidecar =>
						host.attachExternalSidecar(sidecar, {
							tabId: `bot-sidecar-${++botSidecarBrowserSeq}`,
							win: () => windowManager.getTargetWindow(),
						}),
					);
					runtime.init();
					localBotRuntime = runtime;
					const savedCompanionConfigs = localBotStore.getCompanionBridgeConfigs();
					for (const savedCompanionConfig of savedCompanionConfigs) {
						void runtime.connectCompanionBridge(savedCompanionConfig).catch(() => {});
					}
					const composeCandidate = [
						join(process.resourcesPath, "bot-host", "compose.yml"),
						join(app.getAppPath(), "src", "main", "bot-host", "compose.yml"),
						join(process.cwd(), "src", "main", "bot-host", "compose.yml"),
						join(process.cwd(), "packages", "gui", "src", "main", "bot-host", "compose.yml"),
					].find(candidate => existsSync(candidate));
					localDocker = new LocalDockerManager(
						userData,
						composeCandidate ?? join(process.resourcesPath, "bot-host", "compose.yml"),
						{ getProxyEnv: resolveProxyEnvForSpawn },
					);
					const installerCandidate = [
						join(process.resourcesPath, "bot-host", "install-bot-host.sh"),
						join(app.getAppPath(), "scripts", "install-bot-host.sh"),
						join(process.cwd(), "scripts", "install-bot-host.sh"),
						join(process.cwd(), "packages", "gui", "scripts", "install-bot-host.sh"),
					].find(candidate => existsSync(candidate));
					remoteDeployer = new SshBotDeployer({
						installerScriptPath:
							installerCandidate ?? join(process.resourcesPath, "bot-host", "install-bot-host.sh"),
						localSidecarPath: resolveBundledOmp(),
						onProgress: progress => {
							for (const win of windowManager.getAllWindows()) {
								if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
									win.webContents.send(IPC_EVENTS.BOT_DEPLOY_PROGRESS, progress);
								}
							}
						},
					});
					return runtime;
				} catch (error) {
					if (error instanceof NewerDatabaseSchemaError) {
						const warningMessage =
							`Local Bots database uses schema v${error.dbSchemaVersion}, which is newer than this version of omp supports (up to v${error.supportedSchemaVersion}). ` +
							"Local Bots have been paused without modifying your database. Upgrade omp to resume.";
						localBotSchemaWarning = {
							dbSchemaVersion: error.dbSchemaVersion,
							supportedSchemaVersion: error.supportedSchemaVersion,
							dbPath: error.dbPath,
							message: warningMessage,
						};
						writeRuntimeLog({
							source: "local-bots",
							message: warningMessage,
							stack: error.stack,
							details: {
								code: "newer-database-schema",
								dbSchemaVersion: error.dbSchemaVersion,
								supportedSchemaVersion: error.supportedSchemaVersion,
								dbPath: error.dbPath,
							},
						});
						if (!localBotSchemaNotified && Notification.isSupported()) {
							localBotSchemaNotified = true;
							try {
								const copy = HEADLESS_BOT_NOTIFY_COPY[getMainLanguage()] ?? HEADLESS_BOT_NOTIFY_COPY.en;
								const notification = new Notification({
									title: copy.schemaPausedTitle,
									body: `Database schema v${error.dbSchemaVersion} is newer than this build supports (v${error.supportedSchemaVersion}). Your data was left untouched—upgrade omp to resume.`,
								});
								notification.show();
							} catch {
								// Best-effort OS notification; structured log and IPC error still surface the warning.
							}
						}
					} else {
						writeRuntimeLog({ source: "local-bots", ...errorMessage(error) });
						// Allow retrying initialization on transient failures (e.g. temporary SQLite lock)
						// instead of permanently caching Promise.resolve(null) for the rest of the session.
						if (!mainTeardownDone) {
							botsReadyPromise = null;
						}
					}
					botEventCoalescer?.dispose();
					botEventCoalescer = null;
					localBotRuntime = null;
					localBotStore?.close();
					localBotStore = null;
					return null;
				}
			});
			return botsReadyPromise;
		};

		sidecarPool.uiResponder = (sidecar, request) => schedulerHost?.answerToolPrompt(sidecar, request) ?? false;
		sidecarPool.sidecarLifecycle = {
			ready: tab => {
				if (tab.kind === "agent") void host.link(tab);
				if (schedulerHost) schedulerHost.tabReady(tab);
				else void ensureSchedulerReady().then(sh => sh?.tabReady(tab));
			},
			down: tabId => {
				host.unlink(tabId);
			},
			released: tabId => host.release(tabId),
		};

		// Register all IPC handlers (including deferred scheduler/bot/search proxies)
		// BEFORE loading the renderer so millisecond-1 requests never fail.
		unregisterSchedulerIpc = registerDeferredSchedulerIpc(ensureSchedulerReady);
		registerIpcHandlers({
			sidecarPool,
			browserHost: host,
			sessionIndex,
			statsClient,
			statsRestart: () => statsServer?.ensureRunning() ?? "exhausted",
			statsTouch: () => statsServer?.touchActivity(),
			logWatcher,
			memoryWatcher,
			customThemesWatcher,
			conversationIndex: null,
			ensureConversationIndex,
			getConversationIndex: () => conversationIndex,
			windowManager,
			benchmarkBinaryPath: bundledOmp,
			benchmarkEnv: async () =>
				dropUnsupportedProxies({
					...process.env,
					...(await shellSpawnEnv()),
					...(await resolveProxyEnvForSpawn()),
				}),
			proxyEnv: resolveProxyEnvForSpawn,
			proxyWarnings: async () => (await resolveProxy()).dropped,
			invalidateProxyCache,
			spawnWindow,
			initialCwd: resolveInitialCwd,
			schedulerHost: null,
			ensureSchedulerReady,
			getSchedulerHost: () => schedulerHost,
			localBots: null,
			ensureBotsReady,
			getLocalBots: () => localBotRuntime,
			getLocalBotsUnavailableReason: () => localBotSchemaWarning?.message ?? null,
			localDocker: null,
			getLocalDocker: () => localDocker,
			remoteDeployer: null,
			getRemoteDeployer: () => remoteDeployer,
			ensurePrivateProxyBypass: ensureSessionBypassesPrivateNetworks,
			queuePendingBotOpenTarget: target => windowManager.queuePendingBotOpenTarget(target),
			consumePendingOpenTarget: () => windowManager.consumePendingBotOpenTarget(),
		});

		// /record: renderer getDisplayMedia resolves to the window that asked, so a
		// recording always captures the window the user is looking at (no picker).
		void ensureSessionBypassesPrivateNetworks();
		session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
			void desktopCapturer.getSources({ types: ["window"] }).then(
				sources => {
					const contents = request.frame ? webContents.fromFrame(request.frame) : null;
					const owner = contents ? BrowserWindow.fromWebContents(contents) : null;
					const ownerTitle = owner && !owner.isDestroyed() ? owner.getTitle() : null;
					const source = (ownerTitle ? sources.find(entry => entry.name === ownerTitle) : undefined) ?? sources[0];
					callback(source ? { video: source } : {});
				},
				() => callback({}),
			);
		});

		// Flush buffered bot deltas immediately whenever any window is restored or shown.
		app.on("browser-window-created", (_event, win) => {
			const flushBotDeltas = () => {
				if (!win.isDestroyed()) botEventCoalescer?.flushNow();
			};
			win.on("restore", flushBotDeltas);
			win.on("show", flushBotDeltas);
		});

		// Create the primary BrowserWindow + active tab sidecar FIRST before
		// initializing heavy SQLite stores and filesystem watchers.
		const savedLayouts = explicitStartupCwd ? [] : readSavedTabLayouts();
		const primaryWin = spawnWindow(explicitStartupCwd, undefined, undefined, savedLayouts);
		if (!explicitStartupCwd) {
			for (const layout of savedLayouts.slice(1)) spawnWindowWithLayout(layout);
		}

		// Yield one turn so window creation + active sidecar spawn are already in
		// flight, then bring up watchers and SQLite-backed subsystems incrementally.
		const deferredSteps: Array<() => void> = [
			() => {
				sessionIndex.start();
				memoryWatcher?.start();
				void customThemesWatcher
					?.start()
					.catch(error => writeRuntimeLog({ source: "main-process", ...errorMessage(error) }));
			},
			() => {
				void ensureSchedulerReady();
			},
			() => {
				void ensureConversationIndex();
			},
			() => {
				void ensureBotsReady();
			},
		];
		const runNextDeferredStep = (index: number): void => {
			if (mainTeardownDone || index >= deferredSteps.length) return;
			deferredInitImmediate = setImmediate(() => {
				deferredInitImmediate = null;
				if (mainTeardownDone) return;
				deferredSteps[index]!();
				runNextDeferredStep(index + 1);
			});
		};
		runNextDeferredStep(0);

		// System-wide show/hide (⇧⌘O unless the user changed or turned it off in
		// Settings → Keyboard shortcuts): toggle the focused window, else show the
		// most recent, else spawn one (multi-window decision tree).
		bindWindowToggle(() => {
			const focused = BrowserWindow.getFocusedWindow();
			if (focused && !focused.isDestroyed() && windowManager.recordFor(focused)) {
				if (isWindowShown(focused)) focused.hide();
				else windowManager.revealWindow(focused);
				return;
			}
			if (!windowManager.revealAllHiddenOrTarget()) {
				spawnWindow();
			}
		});
		bindQuickLauncher(() => toggleQuickLauncher());
		bindScreenAsk(() => {
			void openScreenAsk();
		});
		windowManager.subscribeWindowClosed(() => {
			if (windowManager.getAllWindows().length === 0) {
				destroyQuickLauncher();
				destroyScreenAsk();
			}
		});

		// Defer LogWatcher startup and background conversation indexing until AFTER
		// the primary window finishes loading/showing so cold boot focuses 100% on
		// first paint + active sidecar. Opening LogPanel early also starts LogWatcher
		// on demand via `LOG_SNAPSHOT`.
		const startDeferredLogWatcher = (): void => {
			if (mainTeardownDone) return;
			void logWatcher
				.ensureStarted()
				.catch(error => writeRuntimeLog({ source: "main-process", ...errorMessage(error) }));
		};
		const scheduleDeferredIndexRefresh = (delayMs: number): void => {
			if (deferredIndexRefreshTimer !== null || mainTeardownDone) return;
			deferredIndexRefreshTimer = setTimeout(() => {
				deferredIndexRefreshTimer = null;
				if (mainTeardownDone) return;
				startDeferredLogWatcher();
				void ensureConversationIndex().then(index =>
					index
						?.refresh()
						.catch(error => writeRuntimeLog({ source: "conversation-index", ...errorMessage(error) })),
				);
			}, delayMs);
			deferredIndexRefreshTimer.unref?.();
		};
		if (primaryWin && !primaryWin.isDestroyed()) {
			let windowShownHandled = false;
			const onPrimaryShown = (): void => {
				if (windowShownHandled) return;
				windowShownHandled = true;
				startDeferredLogWatcher();
				if (deferredIndexRefreshTimer !== null) {
					clearTimeout(deferredIndexRefreshTimer);
					deferredIndexRefreshTimer = null;
				}
				scheduleDeferredIndexRefresh(1_500);
			};
			primaryWin.once("show", onPrimaryShown);
			primaryWin.webContents.once("did-finish-load", onPrimaryShown);
			// Fallback if launched hidden/minimized.
			scheduleDeferredIndexRefresh(5_000);
		} else {
			scheduleDeferredIndexRefresh(2_500);
		}

		// Tray, menu, deep links, updater
		createTray(windowManager, spawnWindow);
		createMenu(windowManager, spawnWindow, host);
		setupDeepLinks(windowManager, spawnWindow);
		setupUpdater();
	});

	// macOS: reveal hidden windows or re-create a window on dock click
	app.on("activate", () => {
		if (windowManager && !windowManager.revealAllHiddenOrTarget()) {
			spawnWindow();
		}
	});

	// Quit on all windows closed (except macOS, or non-macOS with close-to-tray enabled).
	// Route through app.quit() so the quit guard still protects active scheduled tasks / local bots.
	app.on("window-all-closed", () => {
		if (
			shouldQuitWhenAllWindowsClosed({
				platform: process.platform,
				closeToTray: prefsStore().get("closeToTray") === true,
				quitting: isQuitting(),
			})
		) {
			app.quit();
		}
	});

	// Release system-wide shortcuts and flush any pending debounced prefs cleanly on exit.
	app.on("will-quit", event => {
		globalShortcut.unregisterAll();
		flushAllPrefsCachesSync();
		if (localBotTeardownPromise && !localBotTeardownSettled) {
			event.preventDefault();
			const pending = localBotTeardownPromise;
			localBotTeardownPromise = null;
			const timer = setTimeout(() => {
				closePendingLocalBotStore?.();
				closePendingLocalBotStore = null;
				localBotTeardownSettled = true;
				app.quit();
			}, 3_000);
			timer.unref?.();
			void pending.finally(() => {
				clearTimeout(timer);
				localBotTeardownSettled = true;
				app.quit();
			});
		}
	});

	// Cleanup on quit, behind the "sessions are still working" confirmation: ⌘Q
	// used to SIGTERM every live agent run without a word.
	installQuitGuard(
		() => (sidecarPool ? sidecarPool.tabInventory() : []),
		runMainTeardown,
		() => (schedulerHost?.scheduler.liveRunCount ?? 0) + (localBotRuntime?.liveRunCount ?? 0),
	);
}
