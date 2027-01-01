import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { request as httpRequest } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => {
	let nextWebContentsId = 100;
	let nextWindowId = 1;
	const createdWebContents: Array<{
		id: number;
		url: string;
		title: string;
		loading: boolean;
		destroyed: boolean;
		captureCalls: number;
		executeJavaScript: ExecuteJsMock;
		emit: (event: string, ...args: unknown[]) => boolean;
		debuggerEmit: (event: string, ...args: unknown[]) => boolean;
	}> = [];
	const createdWindows: MockBrowserWindowInstance[] = [];
	let desktopSources: Array<{
		display_id: string;
		thumbnail: { isEmpty: () => boolean; toDataURL: () => string };
	}> = [];
	let mediaAccessStatus = "granted";

	interface ExecuteJsMock {
		(script: string, userGesture?: boolean): Promise<unknown>;
		mockImplementation: (fn: (script: string, userGesture?: boolean) => Promise<unknown>) => ExecuteJsMock;
		mockImplementationOnce: (fn: (script: string, userGesture?: boolean) => Promise<unknown>) => ExecuteJsMock;
		mockResolvedValue: (val: unknown) => ExecuteJsMock;
		mockResolvedValueOnce: (val: unknown) => ExecuteJsMock;
		mockRejectedValueOnce: (err: unknown) => ExecuteJsMock;
		mock: { calls: unknown[][] };
	}

	interface MockBrowserWindowInstance {
		id: number;
		bounds: { x: number; y: number; width: number; height: number };
		visible: boolean;
		destroyed: boolean;
		windowType: string | undefined;
		visibleOnAllWorkspacesCalls: Array<{
			visible: boolean;
			options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean };
		}>;
		sentEvents: Array<{ channel: string; args: unknown[] }>;
		emit: (event: string, ...args: unknown[]) => boolean;
		isVisible: () => boolean;
		isDestroyed: () => boolean;
		show: () => void;
		hide: () => void;
		focus: () => void;
		destroy: () => void;
	}

	return {
		nextId: () => ++nextWebContentsId,
		nextWinId: () => ++nextWindowId,
		createdWebContents,
		createdWindows,
		getDesktopSources: () => desktopSources,
		setDesktopSources: (
			sources: Array<{ display_id: string; thumbnail: { isEmpty: () => boolean; toDataURL: () => string } }>,
		) => {
			desktopSources = sources;
		},
		getMediaAccessStatus: () => mediaAccessStatus,
		setMediaAccessStatus: (status: string) => {
			mediaAccessStatus = status;
		},
		reset: () => {
			createdWebContents.length = 0;
			createdWindows.length = 0;
			desktopSources = [];
			mediaAccessStatus = "granted";
		},
	};
});

vi.mock("electron", () => {
	class MiniEmitter {
		#listeners = new Map<string, Set<(...args: unknown[]) => void>>();
		on(event: string, listener: (...args: unknown[]) => void): this {
			let set = this.#listeners.get(event);
			if (!set) {
				set = new Set();
				this.#listeners.set(event, set);
			}
			set.add(listener);
			return this;
		}
		once(event: string, listener: (...args: unknown[]) => void): this {
			const wrapped = (...args: unknown[]): void => {
				this.off(event, wrapped);
				listener(...args);
			};
			return this.on(event, wrapped);
		}
		off(event: string, listener: (...args: unknown[]) => void): this {
			this.#listeners.get(event)?.delete(listener);
			return this;
		}
		emit(event: string, ...args: unknown[]): boolean {
			const set = this.#listeners.get(event);
			if (!set || set.size === 0) return false;
			for (const listener of [...set]) {
				listener(...args);
			}
			return true;
		}
	}

	class MockDebugger extends MiniEmitter {
		#attached = false;
		attach(): void {
			this.#attached = true;
		}
		detach(): void {
			if (!this.#attached) return;
			this.#attached = false;
			this.emit("detach", {}, "target_closed");
		}
		isAttached(): boolean {
			return this.#attached;
		}
		async sendCommand(): Promise<Record<string, unknown>> {
			return {};
		}
	}

	class MockWebContents extends MiniEmitter {
		readonly id: number;
		url = "about:blank";
		title = "";
		loading = false;
		destroyed = false;
		captureCalls = 0;
		#throttled = true;
		readonly debugger = new MockDebugger();
		readonly navigationHistory = {
			canGoBack: () => false,
			canGoForward: () => false,
			goBack: () => {},
			goForward: () => {},
		};
		readonly executeJavaScript = vi.fn(
			async (_script: string, _userGesture?: boolean): Promise<unknown> => ({
				ok: true,
			}),
		);

		constructor() {
			super();
			this.id = electronMocks.nextId();
			const self = this;
			electronMocks.createdWebContents.push({
				get id() {
					return self.id;
				},
				get url() {
					return self.url;
				},
				set url(v: string) {
					self.url = v;
				},
				get title() {
					return self.title;
				},
				set title(v: string) {
					self.title = v;
				},
				get loading() {
					return self.loading;
				},
				set loading(v: boolean) {
					self.loading = v;
				},
				get destroyed() {
					return self.destroyed;
				},
				set destroyed(v: boolean) {
					self.destroyed = v;
				},
				get captureCalls() {
					return self.captureCalls;
				},
				executeJavaScript: this
					.executeJavaScript as unknown as (typeof electronMocks.createdWebContents)[number]["executeJavaScript"],
				emit: (event: string, ...args: unknown[]) => this.emit(event, ...args),
				debuggerEmit: (event: string, ...args: unknown[]) => this.debugger.emit(event, ...args),
			});
		}

		getURL(): string {
			return this.url;
		}
		getTitle(): string {
			return this.title;
		}
		isLoading(): boolean {
			return this.loading;
		}
		isDestroyed(): boolean {
			return this.destroyed;
		}
		isFocused(): boolean {
			return false;
		}
		focus(): void {}
		getBackgroundThrottling(): boolean {
			return this.#throttled;
		}
		setBackgroundThrottling(val: boolean): void {
			this.#throttled = val;
		}
		setWindowOpenHandler(): void {}
		async loadURL(nextUrl: string): Promise<void> {
			this.url = nextUrl;
		}
		async capturePage(
			_rect?: unknown,
			options?: { stayHidden?: boolean },
		): Promise<{ isEmpty: () => boolean; toJPEG: (q: number) => Buffer }> {
			if (options === undefined) {
				this.captureCalls += 1;
			}
			return {
				isEmpty: () => false,
				toJPEG: () => Buffer.from("fake-jpeg"),
			};
		}
		stopFindInPage(): void {}
		close(): void {
			if (this.destroyed) return;
			this.destroyed = true;
			this.emit("destroyed");
		}
	}

	class MockView {
		setBackgroundColor(): void {}
		setBounds(): void {}
	}

	class MockWebContentsView extends MockView {
		readonly webContents: MockWebContents;
		constructor(opts?: { webContents?: MockWebContents }) {
			super();
			this.webContents = opts?.webContents ?? new MockWebContents();
		}
	}

	class MockBrowserWindow extends MiniEmitter {
		readonly id = electronMocks.nextWinId();
		bounds = { x: 0, y: 0, width: 1280, height: 800 };
		visible = false;
		destroyed = false;
		readonly windowType: string | undefined;
		readonly visibleOnAllWorkspacesCalls: Array<{
			visible: boolean;
			options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean };
		}> = [];
		readonly sentEvents: Array<{ channel: string; args: unknown[] }> = [];
		readonly contentView = {
			addChildView: () => {},
			removeChildView: () => {},
		};
		readonly webContents = {
			isDestroyed: () => this.destroyed,
			focus: () => {},
			getZoomFactor: () => 1,
			setWindowOpenHandler: () => {},
			on: () => {},
			send: (channel: string, ...args: unknown[]) => {
				this.sentEvents.push({ channel, args });
			},
		};

		constructor(opts?: { x?: number; y?: number; width?: number; height?: number; show?: boolean; type?: string }) {
			super();
			this.windowType = opts?.type;
			this.bounds = {
				x: opts?.x ?? 0,
				y: opts?.y ?? 0,
				width: opts?.width ?? 1280,
				height: opts?.height ?? 800,
			};
			this.visible = opts?.show === true;
			electronMocks.createdWindows.push(this);
		}

		isDestroyed(): boolean {
			return this.destroyed;
		}
		isVisible(): boolean {
			return this.visible;
		}
		isMinimized(): boolean {
			return false;
		}
		getContentSize(): [number, number] {
			return [this.bounds.width, this.bounds.height];
		}
		getBackgroundColor(): string {
			return "#ffffff";
		}
		setBackgroundColor(): void {}
		setResizable(): void {}
		setBounds(next: { x: number; y: number; width: number; height: number }): void {
			this.bounds = { ...next };
		}
		setVisibleOnAllWorkspaces(
			visible: boolean,
			options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean },
		): void {
			this.visibleOnAllWorkspacesCalls.push({ visible, options });
		}
		setAlwaysOnTop(): void {}
		show(): void {
			this.visible = true;
		}
		hide(): void {
			this.visible = false;
		}
		focus(): void {}
		async loadURL(): Promise<void> {}
		async loadFile(): Promise<void> {}
		destroy(): void {
			if (this.destroyed) return;
			this.destroyed = true;
			this.visible = false;
			this.emit("closed");
		}
	}

	return {
		app: {
			getName: () => "omp-gui",
			getLocale: () => "en",
		},
		BrowserWindow: MockBrowserWindow,
		View: MockView,
		WebContentsView: MockWebContentsView,
		clipboard: { writeText: vi.fn() },
		Menu: { buildFromTemplate: () => ({ popup: vi.fn() }) },
		nativeTheme: { shouldUseDarkColors: false },
		shell: { openExternal: vi.fn(async () => {}) },
		webContents: { getFocusedWebContents: () => null },
		session: {
			fromPartition: () => ({
				getUserAgent: () => "Mozilla/5.0 Chrome/134.0.0.0",
				setUserAgent: () => {},
				setPermissionRequestHandler: () => {},
				setPermissionCheckHandler: () => {},
			}),
		},
		desktopCapturer: {
			getSources: vi.fn(async () => electronMocks.getDesktopSources()),
		},
		screen: {
			getCursorScreenPoint: () => ({ x: 200, y: 200 }),
			getDisplayNearestPoint: () => ({
				id: 1,
				bounds: { x: 0, y: 0, width: 1920, height: 1080 },
				workArea: { x: 0, y: 0, width: 1920, height: 1040 },
				scaleFactor: 2,
			}),
		},
		systemPreferences: {
			getMediaAccessStatus: () => electronMocks.getMediaAccessStatus(),
		},
	};
});

import type { BrowserWindow as ElectronBrowserWindow } from "electron";
import {
	BrowserSecretProtectionBubble,
	buildZeroPlaintextFillScript,
	extractRegistrableDomain,
	generateTotpCode,
	isAllowedProtectedPageNavigateUrl,
	isSameDocumentHashNavigation,
	originMatchesAllowedOrigins,
	parseBrowserPageRef,
} from "../shared/bot-core/browser-secret-bubble";
import { BotMcpServerCore } from "../shared/bot-core/mcp-server-core";
import { BotSecretVault } from "../shared/bot-core/secret-vault";
import { redactBotSecrets } from "../shared/bot-core/secrets";
import { BOT_DB_SCHEMA_VERSION, NewerDatabaseSchemaError } from "../shared/bot-db-version";
import { classifyBotActionRisk } from "../shared/bot-risk";
import { IPC_EVENTS } from "../shared/ipc-types";
import type { RpcCommand, RpcResponse, SidecarStatus, SidecarStatusPayload } from "../shared/rpc-types";
import { BotHostCredentialStore, type BotHostEncryption, createVersionedBotCredentialStorage } from "./bot-credentials";
import { type BrowserExternalSidecar, BrowserHost } from "./browser-host";
import { LocalBotMcpHttpServer } from "./local-bot/mcp-http";
import { LocalBotRuntime, type LocalBotSidecar } from "./local-bot/runtime";
import { LocalBotStore } from "./local-bot/store";
import { destroyQuickLauncher, toggleQuickLauncher } from "./quick-launcher";
import { destroyScreenAsk, dismissScreenAsk, hideScreenAskForBlur, openScreenAsk } from "./screen-ask";

function rawHttpPost(
	port: number,
	headers: Record<string, string>,
	body: string,
): Promise<{ status: number; body: string }> {
	const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string }>();
	const req = httpRequest(
		{
			hostname: "127.0.0.1",
			port,
			path: "/mcp",
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(Buffer.byteLength(body, "utf8")),
				...headers,
			},
		},
		res => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => {
				resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
			});
		},
	);
	req.on("error", reject);
	req.end(body);
	return promise;
}

describe("M9 / M10 / M11: Secret Protection Bubble, Versioned Credentials, Schema Guard & Local Loopback MCP", () => {
	const tempDirs: string[] = [];
	const openStores: LocalBotStore[] = [];
	const openServers: LocalBotMcpHttpServer[] = [];
	const activeBubbles: BrowserSecretProtectionBubble[] = [];

	function makeTempDir(prefix: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(async () => {
		while (activeBubbles.length > 0) {
			activeBubbles.pop()?.dispose();
		}
		while (openServers.length > 0) {
			await openServers.pop()?.stop();
		}
		while (openStores.length > 0) {
			openStores.pop()?.close();
		}
		while (tempDirs.length > 0) {
			fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it("enforces strict eTLD+1 & scheme rules in originMatchesAllowedOrigins and extractRegistrableDomain", () => {
		expect(extractRegistrableDomain("accounts.github.com")).toBe("github.com");
		expect(extractRegistrableDomain("good.github.io")).toBe("good.github.io");
		expect(extractRegistrableDomain("github.io")).toBeNull();
		expect(extractRegistrableDomain("app.service.co.uk")).toBe("service.co.uk");

		// Same eTLD+1 HTTPS subdomain matches parent origin
		expect(originMatchesAllowedOrigins("https://accounts.github.com/login", ["https://github.com"])).toBe(true);

		// Multi-part public suffix protection: sibling github.io and s3.amazonaws.com tenants NEVER match
		expect(originMatchesAllowedOrigins("https://evil.github.io/steal", ["https://good.github.io"])).toBe(false);
		expect(originMatchesAllowedOrigins("https://sub.good.github.io/login", ["https://good.github.io"])).toBe(true);
		expect(
			originMatchesAllowedOrigins("https://attacker.s3.amazonaws.com/bucket", ["https://victim.s3.amazonaws.com"]),
		).toBe(false);

		// Directional subdomain rule: sibling subdomains NEVER match; userinfo spoofing is rejected
		expect(originMatchesAllowedOrigins("https://untrusted.corp.com/login", ["https://admin.corp.com"])).toBe(false);
		expect(originMatchesAllowedOrigins("https://github.com@evil.com/login", ["https://github.com"])).toBe(false);
		expect(originMatchesAllowedOrigins("https://accounts.github.com", ["https://github.com"])).toBe(true);

		// Plain HTTP refused for non-loopback domains; loopback HTTP matches exact host + port only
		expect(originMatchesAllowedOrigins("http://github.com", ["https://github.com"])).toBe(false);
		expect(originMatchesAllowedOrigins("http://github.com", ["http://github.com"])).toBe(false);
		expect(originMatchesAllowedOrigins("http://localhost:3000/login", ["http://localhost:3000"])).toBe(true);
		expect(originMatchesAllowedOrigins("http://localhost:4000/login", ["http://localhost:3000"])).toBe(false);
		expect(originMatchesAllowedOrigins("http://127.0.0.1:3000/login", ["http://localhost:3000"])).toBe(false);

		// Lookalike / phishing domain & non-http(s) schemes rejected
		expect(originMatchesAllowedOrigins("https://phishing-github.com", ["https://github.com"])).toBe(false);
		expect(originMatchesAllowedOrigins("javascript:alert(1)", ["https://github.com"])).toBe(false);
		expect(originMatchesAllowedOrigins("file:///etc/passwd", ["https://github.com"])).toBe(false);
	});

	it("enforces BotSecretVault M11 zero-plaintext login discovery and origin-locked resolution (including RFC 6238 TOTP)", async () => {
		const dir = makeTempDir("omp-vault-m11-");
		const vault = new BotSecretVault(dir);
		const secretPassword = "gh-super-secret-password-98765!";
		const totpSeed = "JBSWY3DPEHPK3PXP";

		await vault.setSecret("GITHUB_LOGIN", secretPassword, {
			description: "GitHub work account",
			kind: "login",
			username: "zach@example.com",
			allowedOrigins: ["https://github.com"],
			totpSecret: totpSeed,
		});

		// Opaque discovery on matching subdomain returns metadata with ZERO plaintext password or TOTP seed
		const logins = await vault.listLoginsForOrigin("https://login.github.com/session");
		expect(logins).toHaveLength(1);
		expect(logins[0]).toEqual({
			keyName: "GITHUB_LOGIN",
			description: "GitHub work account",
			username: "zach@example.com",
			kind: "login",
			allowedOrigins: ["https://github.com"],
			hasTotp: true,
		});
		const serialized = JSON.stringify(logins);
		expect(serialized).not.toContain(secretPassword);
		expect(serialized).not.toContain(totpSeed);

		// Unrelated origin discovers nothing
		expect(await vault.listLoginsForOrigin("https://evil.com")).toEqual([]);

		// Origin-verified resolution succeeds on matching eTLD+1
		const resolvedPass = await vault.resolveLoginSecretForOrigin(
			"GITHUB_LOGIN",
			"https://github.com/login",
			"password",
		);
		expect(resolvedPass).toEqual({
			value: secretPassword,
			origin: "https://github.com",
			keyName: "GITHUB_LOGIN",
		});
		const resolvedUser = await vault.resolveLoginSecretForOrigin(
			"GITHUB_LOGIN",
			"https://accounts.github.com/login",
			"username",
		);
		expect(resolvedUser.value).toBe("zach@example.com");

		const resolvedTotp = await vault.resolveLoginSecretForOrigin("GITHUB_LOGIN", "https://github.com/2fa", "totp");
		expect(resolvedTotp.value).toMatch(/^\d{6}$/);
		expect(resolvedTotp.value).toBe(generateTotpCode(totpSeed));

		// Origin mismatch and insecure HTTP refuse decryption
		await expect(vault.resolveLoginSecretForOrigin("GITHUB_LOGIN", "https://evil.com", "password")).rejects.toThrow(
			/not permitted/i,
		);
		await expect(vault.resolveLoginSecretForOrigin("GITHUB_LOGIN", "http://github.com", "password")).rejects.toThrow(
			/insecure|invalid/i,
		);
	});

	it("blocks sensitive CDP methods, dynamically redacts injected plaintext & URL-encoded leaks, and releases on navigation", () => {
		const bubble = new BrowserSecretProtectionBubble();
		activeBubbles.push(bubble);
		const pageId = 42;
		const secret = "P@ssw0rd/Secret+Value=2026";
		const encodedSecret = encodeURIComponent(secret);

		bubble.enter(pageId, {
			keyName: "GITHUB_LOGIN",
			origin: "https://github.com",
			secretValues: [secret],
		});
		expect(bubble.isProtected(pageId)).toBe(true);

		// Strict CDP allowlist blocks eval, compileScript, runScript, screencast, snapshot, cookies, and Fetch
		expect(bubble.isBlockedCdpMethod(pageId, "Runtime.evaluate")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "Runtime.callFunctionOn")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "Runtime.compileScript")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "Runtime.runScript")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "Page.captureScreenshot")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "Page.startScreencast")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "Page.captureSnapshot")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "Network.getCookies")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "Fetch.enable")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "DOM.getOuterHTML")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "DOMSnapshot.captureSnapshot")).toBe(true);
		expect(bubble.isBlockedCdpMethod(pageId, "Accessibility.getFullAXTree")).toBe(true);

		// Sensitive CDP events are dropped during active protection
		expect(bubble.isBlockedCdpEvent(pageId, "Network.requestWillBeSent")).toBe(true);
		expect(bubble.isBlockedCdpEvent(pageId, "Fetch.requestPaused")).toBe(true);
		expect(bubble.isBlockedCdpEvent(pageId, "Page.screencastFrame")).toBe(true);
		expect(bubble.isBlockedCdpEvent(pageId, "Page.loadEventFired")).toBe(false);

		// Benign input/navigation methods remain allowed so the login form can be submitted
		expect(bubble.isBlockedCdpMethod(pageId, "Input.dispatchKeyEvent")).toBe(false);
		expect(bubble.isBlockedCdpMethod(pageId, "Page.navigate")).toBe(false);

		// Unprotected tab is unaffected
		expect(bubble.isBlockedCdpMethod(999, "Runtime.evaluate")).toBe(false);

		// Dynamic redactBotSecrets immediately redacts raw & URL-encoded values
		expect(redactBotSecrets(`submitted value ${secret} and q=${encodedSecret}`)).toBe(
			"submitted value [VAULT:GITHUB_LOGIN] and q=[VAULT:GITHUB_LOGIN]",
		);

		// onDidNavigate scrubs accidental GET query leakage and lifts CDP block
		const leakedNavUrl = `https://github.com/dashboard?pw=${encodedSecret}&raw=${secret}`;
		const navResult = bubble.onDidNavigate(pageId, leakedNavUrl, 0);
		expect(navResult.leaked).toBe(true);
		expect(navResult.scrubbedUrl).not.toContain(secret);
		expect(navResult.scrubbedUrl).not.toContain(encodedSecret);
		expect(navResult.scrubbedUrl).toContain("[VAULT:GITHUB_LOGIN]");

		// CDP protection is lifted after main-frame navigation completes
		expect(bubble.isProtected(pageId)).toBe(false);
		expect(bubble.isBlockedCdpMethod(pageId, "Runtime.evaluate")).toBe(false);
		expect(bubble.isBlockedCdpMethod(pageId, "Page.captureScreenshot")).toBe(false);

		// Form-encoded `+` space redaction, retained CDP event suppression, and timer/secret cleanup via clearPage() & dispose()
		const spaceSecret = "my secret pass";
		const spacePageId = 77;
		bubble.enter(spacePageId, {
			keyName: "CORP_PASS",
			origin: "https://corp.example.com",
			secretValues: [spaceSecret],
		});
		expect(redactBotSecrets("https://corp.example.com/submit?pw=my+secret+pass")).toBe(
			"https://corp.example.com/submit?pw=[VAULT:CORP_PASS]",
		);
		const formScrub = bubble.scrubUrlIfNeeded(spacePageId, "https://corp.example.com/submit?pw=my+secret+pass");
		expect(formScrub).toEqual({
			leaked: true,
			scrubbedUrl: "https://corp.example.com/submit?pw=[VAULT:CORP_PASS]",
		});

		// Post-navigation retention keeps sensitive CDP events blocked & dynamic redaction active until clearPage()
		bubble.onDidNavigate(spacePageId, "https://corp.example.com/home", 30_000);
		expect(bubble.isProtected(spacePageId)).toBe(false);
		expect(bubble.isRetainingRedaction(spacePageId)).toBe(true);
		expect(bubble.isBlockedCdpEvent(spacePageId, "Network.requestWillBeSent")).toBe(true);
		expect(bubble.isBlockedCdpEvent(spacePageId, "Fetch.requestPaused")).toBe(true);
		expect(bubble.isBlockedCdpEvent(spacePageId, "Page.screencastFrame")).toBe(true);
		expect(redactBotSecrets("leak my+secret+pass")).toBe("leak [VAULT:CORP_PASS]");

		bubble.clearPage(spacePageId);
		expect(bubble.isRetainingRedaction(spacePageId)).toBe(false);
		expect(bubble.isBlockedCdpEvent(spacePageId, "Network.requestWillBeSent")).toBe(false);
		expect(redactBotSecrets("after clear my+secret+pass")).toBe("after clear my+secret+pass");

		// dispose() clears retained timers and dynamic secrets across all pages
		const disposePageId = 88;
		const disposeSecret = "dispose secret value";
		bubble.enter(disposePageId, {
			keyName: "DISPOSE_KEY",
			origin: "https://dispose.example.com",
			secretValues: [disposeSecret],
		});
		bubble.onDidNavigate(disposePageId, "https://dispose.example.com/done", 30_000);
		expect(bubble.isRetainingRedaction(disposePageId)).toBe(true);
		expect(redactBotSecrets("my dispose+secret+value")).toBe("my [VAULT:DISPOSE_KEY]");
		bubble.dispose();
		expect(bubble.isRetainingRedaction(disposePageId)).toBe(false);
		expect(bubble.isBlockedCdpEvent(disposePageId, "Fetch.requestPaused")).toBe(false);
		expect(redactBotSecrets("my dispose+secret+value")).toBe("my dispose+secret+value");

		// Zero-plaintext fill script enforces origin check when expectedOrigin is passed
		const fillScript = buildZeroPlaintextFillScript("#pw", "secret", "https://github.com");
		expect(fillScript).toContain("window.location.origin");
		expect(fillScript).toContain("https://github.com");
	});

	it("classifies browser_fill_secret as high-risk sensitive_path (P0-6)", () => {
		expect(classifyBotActionRisk({ toolName: "browser_fill_secret", body: "{}" })).toEqual({
			level: "high",
			reasonCode: "sensitive_path",
		});
	});

	it("preserves newer schemaVersion: 99 credential file untouched and routes writes to .v1.json sidecar (M9)", () => {
		const dir = makeTempDir("omp-cred-m9-");
		const primaryPath = path.join(dir, "bot-host-credentials.json");
		const sidecarPath = path.join(dir, "bot-host-credentials.v1.json");

		const futureEnvelope = `${JSON.stringify(
			{
				schemaVersion: 99,
				updatedAt: 1_900_000_000_000,
				data: {
					botHost: { baseUrl: "https://future.example.com", encryptedToken: "future-blob" },
					futureFeatureFlag: true,
				},
			},
			null,
			2,
		)}\n`;
		fs.writeFileSync(primaryPath, futureEnvelope, { mode: 0o600 });
		const bytesBefore = fs.readFileSync(primaryPath, "utf8");

		const encryption: BotHostEncryption = {
			isEncryptionAvailable: () => true,
			encryptString: value => Buffer.from(`enc:${value}`, "utf8"),
			decryptString: buf => buf.toString("utf8").replace(/^enc:/, ""),
		};
		const storage = createVersionedBotCredentialStorage(primaryPath);
		const credStore = new BotHostCredentialStore(storage, encryption, "darwin");

		// Reading future schema does not destroy primary and starts clean in sidecar
		expect(credStore.read()).toBeNull();

		// Writing routes to .v1.json sidecar while preserving primary byte-for-byte
		credStore.write({ baseUrl: "https://v1.example.com", token: "v1-token" });
		expect(fs.readFileSync(primaryPath, "utf8")).toBe(bytesBefore);
		expect(fs.existsSync(sidecarPath)).toBe(true);
		expect(fs.readdirSync(dir).some(f => f.includes(".corrupt"))).toBe(false);

		// Subsequent reads from v1 storage read back the sidecar credential cleanly
		const reopened = new BotHostCredentialStore(
			createVersionedBotCredentialStorage(primaryPath),
			encryption,
			"darwin",
		);
		expect(reopened.read()).toEqual({ baseUrl: "https://v1.example.com", token: "v1-token" });
		expect(fs.readFileSync(primaryPath, "utf8")).toBe(bytesBefore);
	});

	it("blocks opening a LocalBotStore SQLite database with PRAGMA user_version > BOT_DB_SCHEMA_VERSION without modifying a byte (M9)", () => {
		const dir = makeTempDir("omp-db-guard-");
		const dbPath = path.join(dir, "local-bots.db");

		// Create a DB stamped with a future schema version
		const futureDb = new DatabaseSync(dbPath);
		futureDb.exec(`PRAGMA user_version = ${BOT_DB_SCHEMA_VERSION + 5}`);
		futureDb.exec("CREATE TABLE future_table (id TEXT PRIMARY KEY)");
		futureDb.close();

		const bytesBefore = fs.readFileSync(dbPath);

		let caught: unknown = null;
		try {
			new LocalBotStore(dbPath);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(NewerDatabaseSchemaError);
		expect((caught as NewerDatabaseSchemaError).dbSchemaVersion).toBe(BOT_DB_SCHEMA_VERSION + 5);
		expect((caught as NewerDatabaseSchemaError).supportedSchemaVersion).toBe(BOT_DB_SCHEMA_VERSION);

		// Primary file is byte-for-byte identical and no WAL/SHM sidecars were created
		expect(fs.readFileSync(dbPath).equals(bytesBefore)).toBe(true);
		expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);

		// WAL-mode DB with future PRAGMA user_version in uncheckpointed WAL also fails cleanly without creating -shm
		const walDbPath = path.join(dir, "wal-future.db");
		const walDb = new DatabaseSync(walDbPath);
		walDb.exec("PRAGMA journal_mode = WAL");
		walDb.exec(`PRAGMA user_version = ${BOT_DB_SCHEMA_VERSION + 3}`);
		walDb.exec("CREATE TABLE wal_future_tbl (id TEXT PRIMARY KEY)");
		walDb.close();
		expect(fs.existsSync(`${walDbPath}-shm`)).toBe(false);
		expect(() => new LocalBotStore(walDbPath)).toThrow(NewerDatabaseSchemaError);
		expect(fs.existsSync(`${walDbPath}-shm`)).toBe(false);

		// Fresh LocalBotStore stamps PRAGMA user_version = BOT_DB_SCHEMA_VERSION
		const freshPath = path.join(dir, "fresh.db");
		const store = new LocalBotStore(freshPath);
		store.close();
		const check = new DatabaseSync(freshPath, { readOnly: true });
		try {
			const row = check.prepare("PRAGMA user_version").get() as { user_version: number };
			expect(row.user_version).toBe(BOT_DB_SCHEMA_VERSION);
		} finally {
			check.close();
		}
	});

	it("serves real loopback 127.0.0.1 HTTP POST /mcp with initialize, scoped tools/list, auth rejection, idempotency, revocation, and EADDRINUSE fallback (M10)", async () => {
		const store = new LocalBotStore(":memory:");
		openStores.push(store);
		const chief = store.createBot({ name: "Chief", isMain: true });

		const created = store.createMcpGrant({
			name: "Local IDE Client",
			allowedActions: ["read_status", "chat"],
			allowedBotIds: [chief.id],
			rateLimitPerHour: 20,
			maxConcurrent: 2,
		});
		expect(created.token.startsWith("omp_mcp_")).toBe(true);
		expect(store.listMcpGrants()).toHaveLength(1);
		expect(JSON.stringify(store.listMcpGrants())).not.toContain(created.token);

		const askBotSpy = vi.fn(
			async (params: { botId: string; message: string; requestId: string; grantId: string }) => ({
				runId: `run-${params.requestId}`,
				botId: params.botId,
				status: "queued",
			}),
		);

		const core = new BotMcpServerCore({
			store,
			handlers: {
				listBots: () => [{ id: chief.id, name: chief.name }],
				askBot: askBotSpy,
				getRunStatus: ({ runId }) => ({ runId, state: "succeeded" }),
				searchBotMemory: () => [],
				readGroupSummary: () => [],
				listRoutines: () => [],
				triggerRoutine: async () => ({}),
			},
			serverName: "omp-local-bot-test",
			serverVersion: "1.0.0",
		});

		const server = new LocalBotMcpHttpServer({ core });
		openServers.push(server);
		const started = await server.start(0);
		expect(started.endpointUrl).toBe(`http://127.0.0.1:${started.port}/mcp`);
		expect(server.getStatus()).toMatchObject({
			running: true,
			port: started.port,
			endpointUrl: started.endpointUrl,
			portFallback: false,
			portConflictWarning: null,
		});

		// 1) Wrong Host (DNS rebinding) & cross-origin Origin rejected with 403
		const evilHostRes = await rawHttpPost(
			started.port,
			{
				Host: "evil.example:18791",
				Authorization: `Bearer ${created.token}`,
			},
			JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		);
		expect(evilHostRes.status).toBe(403);
		expect(JSON.parse(evilHostRes.body)).toEqual({ error: "Invalid Host header." });

		const evilOriginRes = await fetch(started.endpointUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "https://evil.example",
				Authorization: `Bearer ${created.token}`,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		});
		expect(evilOriginRes.status).toBe(403);
		expect(await evilOriginRes.json()).toEqual({
			error: "Browser cross-origin requests are not allowed on local /mcp.",
		});

		// 2) Wrong path (404) & wrong method (405)
		const notFound = await fetch(`http://127.0.0.1:${started.port}/health`, { method: "POST" });
		expect(notFound.status).toBe(404);
		const methodNotAllowed = await fetch(started.endpointUrl, { method: "GET" });
		expect(methodNotAllowed.status).toBe(405);

		// 2) Auth rejection (401 missing, 403 wrong token)
		const unauth = await fetch(started.endpointUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		});
		expect(unauth.status).toBe(401);

		const badToken = await fetch(started.endpointUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer omp_mcp_wrong_token",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		});
		expect(badToken.status).toBe(403);

		// 3) Oversized body (> 1 MiB) rejected with 413
		const oversized = await fetch(started.endpointUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${created.token}`,
			},
			body: "x".repeat(1024 * 1024 + 64),
		});
		expect(oversized.status).toBe(413);

		// 4) initialize + scoped tools/list
		const initRes = await fetch(started.endpointUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${created.token}`,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		});
		expect(initRes.status).toBe(200);
		const initBody = (await initRes.json()) as { result: { serverInfo: { name: string } } };
		expect(initBody.result.serverInfo.name).toBe("omp-local-bot-test");

		const listRes = await fetch(started.endpointUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${created.token}`,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
		});
		expect(listRes.status).toBe(200);
		const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
		const toolNames = listBody.result.tools.map(t => t.name);
		expect(toolNames).toContain("list_bots");
		expect(toolNames).toContain("ask_bot");
		expect(toolNames).not.toContain("trigger_routine");

		// 5) Idempotent ask_bot tool call + replay + conflict
		const callPayload = {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "ask_bot",
				arguments: { botId: chief.id, message: "Summarize release notes", requestId: "req-http-1" },
			},
		};
		const call1 = await fetch(started.endpointUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${created.token}` },
			body: JSON.stringify(callPayload),
		});
		expect(call1.status).toBe(200);
		const body1 = (await call1.json()) as { result: { content: Array<{ text: string }> } };
		expect(body1.result.content[0]?.text).toContain("run-req-http-1");
		expect(askBotSpy).toHaveBeenCalledTimes(1);

		const replay = await fetch(started.endpointUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${created.token}` },
			body: JSON.stringify({ ...callPayload, id: 4 }),
		});
		expect(replay.status).toBe(200);
		const replayBody = (await replay.json()) as { result: { replayed?: boolean } };
		expect(replayBody.result.replayed).toBe(true);
		expect(askBotSpy).toHaveBeenCalledTimes(1);

		const conflict = await fetch(started.endpointUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${created.token}` },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: {
					name: "ask_bot",
					arguments: { botId: chief.id, message: "DIFFERENT PAYLOAD", requestId: "req-http-1" },
				},
			}),
		});
		const conflictBody = (await conflict.json()) as { error?: { message: string } };
		expect(conflictBody.error?.message).toContain("request_conflict");

		// 6) Stale in-flight idempotency recovery on restart
		expect(
			store.insertIdempotencyInFlight({
				grantId: created.grant.id,
				toolName: "ask_bot",
				requestId: "req-crashed",
				argsHash: "abc123",
				status: "in_flight",
				resultJson: null,
				createdAt: Date.now(),
			}),
		).toBe(true);
		expect(store.recoverStaleMcpIdempotency()).toBe(1);
		expect(store.getIdempotency(created.grant.id, "ask_bot", "req-crashed")?.status).toBe("outcome_unknown");

		// 7) EADDRINUSE fallback to ephemeral port on 127.0.0.1
		const secondServer = new LocalBotMcpHttpServer({ core });
		openServers.push(secondServer);
		const fallback = await secondServer.start(started.port);
		expect(fallback.port).not.toBe(started.port);
		expect(fallback.endpointUrl).toBe(`http://127.0.0.1:${fallback.port}/mcp`);

		// 8) Immediate revocation returns 403
		const revoked = store.revokeMcpGrant(created.grant.id);
		expect(revoked?.revokedAt).not.toBeNull();
		const afterRevoke = await fetch(started.endpointUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${created.token}` },
			body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list" }),
		});
		expect(afterRevoke.status).toBe(403);
	});

	it("manages LocalBotRuntime MCP server lifecycle, grant CRUD, and clean stop on dispose()", async () => {
		const root = makeTempDir("omp-local-rt-mcp-");
		const store = new LocalBotStore(path.join(root, "local-bots.db"));
		openStores.push(store);
		class StubSidecar extends EventEmitter implements LocalBotSidecar {
			status: LocalBotSidecar["status"] = "ready";
			rpcClient: LocalBotSidecar["rpcClient"] = null;
			start(): void {}
			dispose(): void {}
			sendSideChannel(): void {}
		}
		const stubSidecar = (): LocalBotSidecar => new StubSidecar();
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(root, "work"),
			sessionRoot: path.join(root, "sessions"),
			memoryRoot: path.join(root, "memory"),
			autoBootstrapExecutiveRoutines: false,
			createSidecar: stubSidecar,
			emit: () => {},
		});
		try {
			await runtime.init();
			// Disabled by default on boot
			const initial = runtime.getMcpStatus();
			expect(initial.enabled).toBe(false);
			expect(initial.endpointUrl).toBeNull();

			// Create grant and enable on ephemeral loopback port
			const created = runtime.createMcpGrant({
				name: "CLI Client",
				allowedActions: ["read_status"],
				allowedBotIds: ["*"],
			});
			const enabled = await runtime.setMcpEnabled(true, 0);
			expect(enabled.enabled).toBe(true);
			expect(enabled.endpointUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
			expect(enabled.grants).toHaveLength(1);

			// Live HTTP call lists non-quarantined bots
			const res = await fetch(enabled.endpointUrl!, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${created.token}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "list_bots", arguments: {} },
				}),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { result: { content: Array<{ text: string }> } };
			expect(body.result.content[0]?.text).toContain("Chief");

			// Revoke & delete grant
			expect(runtime.revokeMcpGrant(created.grant.id)?.revokedAt).not.toBeNull();
			expect(runtime.deleteMcpGrant(created.grant.id)).toEqual({ ok: true });
			expect(runtime.getMcpStatus().grants).toHaveLength(0);

			// Dispose stops loopback server cleanly
			const endpointBeforeDispose = enabled.endpointUrl!;
			await runtime.dispose();
			expect(runtime.getMcpStatus().enabled).toBe(false);
			await expect(fetch(endpointBeforeDispose, { method: "POST" })).rejects.toThrow();
		} finally {
			await runtime.dispose();
		}
	});

	it("enforces dailyBudgetUsd, read_group_summary scope isolation, quarantined & stopped bot guards on LocalBotRuntime MCP (P0-1, P0-2, P1-4)", async () => {
		const root = makeTempDir("omp-local-rt-mcp-audit-");
		const store = new LocalBotStore(path.join(root, "local-bots.db"));
		openStores.push(store);
		class StubSidecar extends EventEmitter implements LocalBotSidecar {
			status: LocalBotSidecar["status"] = "ready";
			rpcClient: LocalBotSidecar["rpcClient"] = null;
			start(): void {}
			dispose(): void {}
			sendSideChannel(): void {}
		}
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(root, "work"),
			sessionRoot: path.join(root, "sessions"),
			memoryRoot: path.join(root, "memory"),
			autoBootstrapExecutiveRoutines: false,
			createSidecar: () => new StubSidecar(),
			emit: () => {},
		});
		try {
			await runtime.init();
			const chief = store.ensureChiefBot(path.join(root, "work"));
			const ops = store.createBot({ name: "Ops" });
			const quarantined = store.createBot({ name: "Untrusted", trustZone: "quarantined" });
			const stoppedBot = store.createBot({ name: "Paused" });
			store.updateBotStatus(stoppedBot.id, "stopped");

			const chiefOnlyGroup = store.createGroup({
				name: "Chief Solo",
				memberIds: [chief.id],
				adminBotId: chief.id,
				mode: "admin",
			});
			const sharedGroup = store.createGroup({
				name: "Chief + Ops",
				memberIds: [chief.id, ops.id],
				adminBotId: chief.id,
				mode: "admin",
			});
			const quarantinedGroup = store.createGroup({
				name: "Quarantined Lab",
				memberIds: [chief.id, quarantined.id],
				adminBotId: chief.id,
				mode: "admin",
			});

			store.createGroupSession({
				groupId: chiefOnlyGroup.id,
				groupName: chiefOnlyGroup.name,
				topic: "Deploy key ghp_1234567890abcdefghij12345",
				status: "concluded",
				currentRound: 1,
				maxRounds: 2,
				participantIds: [chief.id],
				conclusionSummary: "Token sk-ant-abcdefghijklmnopqrstuvwx rotated",
			});
			store.createGroupSession({
				groupId: sharedGroup.id,
				groupName: sharedGroup.name,
				topic: "Ops rollout",
				status: "concluded",
				currentRound: 1,
				maxRounds: 2,
				participantIds: [chief.id, ops.id],
				conclusionSummary: "Shared summary",
			});
			store.createGroupSession({
				groupId: quarantinedGroup.id,
				groupName: quarantinedGroup.name,
				topic: "Quarantined topic",
				status: "concluded",
				currentRound: 1,
				maxRounds: 2,
				participantIds: [chief.id, quarantined.id],
				conclusionSummary: "Quarantined summary",
			});

			const handlers = runtime.buildMcpHandlers();

			// Non-wildcard grant only sees groups whose members are ALL inside allowedBotIds, and redacts topic & conclusionSummary
			const scopedSummaries = (await handlers.readGroupSummary({
				allowedBotIds: [chief.id],
			})) as Array<{ groupId: string; topic: string; conclusionSummary: string | null }>;
			expect(scopedSummaries.map(s => s.groupId)).toEqual([chiefOnlyGroup.id]);
			expect(scopedSummaries[0]?.topic).not.toContain("ghp_1234567890");
			expect(scopedSummaries[0]?.topic).toContain("[REDACTED]");
			expect(scopedSummaries[0]?.conclusionSummary).not.toContain("sk-ant-");
			expect(scopedSummaries[0]?.conclusionSummary).toContain("[REDACTED]");

			// Explicit unauthorized groupId is rejected
			expect(() =>
				handlers.readGroupSummary({
					groupId: sharedGroup.id,
					allowedBotIds: [chief.id],
				}),
			).toThrow(/not authorized/i);

			// Wildcard `*` excludes groups containing quarantined bots unless explicitly listed
			const wildcardSummaries = (await handlers.readGroupSummary({
				allowedBotIds: ["*"],
			})) as Array<{ groupId: string }>;
			expect(wildcardSummaries.map(s => s.groupId).sort()).toEqual([chiefOnlyGroup.id, sharedGroup.id].sort());
			expect(() =>
				handlers.readGroupSummary({
					groupId: quarantinedGroup.id,
					allowedBotIds: ["*"],
				}),
			).toThrow(/not authorized/i);

			const explicitQuarantinedSummaries = (await handlers.readGroupSummary({
				groupId: quarantinedGroup.id,
				allowedBotIds: ["*", quarantined.id],
			})) as Array<{ groupId: string }>;
			expect(explicitQuarantinedSummaries.map(s => s.groupId)).toEqual([quarantinedGroup.id]);

			// Fail-closed grant check + quarantined check + stopped bot rejection on askBot & triggerRoutine
			const wildcardGrant = runtime.createMcpGrant({
				name: "Budgeted Wildcard",
				allowedActions: ["read_status", "chat", "routines_trigger"],
				allowedBotIds: ["*"],
				dailyBudgetUsd: 0.5,
			});
			const routineForStopped = store.createRoutine(
				{
					botId: stoppedBot.id,
					name: "Stopped routine",
					prompt: "ping",
					schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
					enabled: true,
				},
				null,
			);
			const routineForQuarantined = store.createRoutine(
				{
					botId: quarantined.id,
					name: "Quarantined routine",
					prompt: "ping",
					schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
					enabled: true,
				},
				null,
			);
			const routineForChief = store.createRoutine(
				{
					botId: chief.id,
					name: "Chief routine",
					prompt: "ping",
					schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
					enabled: true,
				},
				null,
			);

			await expect(
				handlers.askBot({
					botId: chief.id,
					message: "hi",
					requestId: "r-missing-grant",
					grantId: "non-existent-grant",
					allowedBotIds: ["*"],
				}),
			).rejects.toThrow(/no longer active/i);
			await expect(
				handlers.askBot({
					botId: quarantined.id,
					message: "hi",
					requestId: "r-quarantined",
					grantId: wildcardGrant.grant.id,
					allowedBotIds: ["*"],
				}),
			).rejects.toThrow(/not authorized/i);
			await expect(
				handlers.askBot({
					botId: stoppedBot.id,
					message: "hi",
					requestId: "r-stopped",
					grantId: wildcardGrant.grant.id,
					allowedBotIds: ["*"],
				}),
			).rejects.toThrow(/stopped/i);
			await expect(
				handlers.triggerRoutine({
					routineId: routineForStopped.id,
					requestId: "rt-stopped",
					grantId: wildcardGrant.grant.id,
					allowedBotIds: ["*"],
				}),
			).rejects.toThrow(/stopped/i);
			await expect(
				handlers.triggerRoutine({
					routineId: routineForQuarantined.id,
					requestId: "rt-quarantined",
					grantId: wildcardGrant.grant.id,
					allowedBotIds: ["*"],
				}),
			).rejects.toThrow(/not authorized/i);

			// End-to-end dailyBudgetUsd enforcement: askBot & triggerRoutine tag runs with mcpGrantId
			const askResult = (await handlers.askBot({
				botId: chief.id,
				message: "status",
				requestId: "r-bill-1",
				grantId: wildcardGrant.grant.id,
				allowedBotIds: ["*"],
			})) as { runId: string };
			const trigResult = (await handlers.triggerRoutine({
				routineId: routineForChief.id,
				requestId: "rt-bill-1",
				grantId: wildcardGrant.grant.id,
				allowedBotIds: ["*"],
			})) as { runId: string };
			store.updateRun(askResult.runId, { costUsd: 0.3 });
			store.updateRun(trigResult.runId, { costUsd: 0.35 });
			expect(store.getDailySpendUsd(wildcardGrant.grant.id)).toBeCloseTo(0.65, 5);

			const core = new BotMcpServerCore({ store, handlers });
			const overBudget = await core.handleRequest({
				authorizationHeader: `Bearer ${wildcardGrant.token}`,
				body: {
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "list_bots", arguments: {} },
				},
			});
			expect((overBudget.body?.error as { code: number; message: string } | undefined)?.code).toBe(-32002);
		} finally {
			await runtime.dispose();
		}
	});
});

class FakeRelayWebSocket {
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static instances: FakeRelayWebSocket[] = [];

	readonly url: string;
	readyState = FakeRelayWebSocket.OPEN;
	readonly sent: Array<Record<string, unknown>> = [];
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;

	constructor(url: string) {
		this.url = url;
		FakeRelayWebSocket.instances.push(this);
		queueMicrotask(() => {
			if (this.readyState === FakeRelayWebSocket.OPEN) {
				this.onopen?.();
			}
		});
	}

	send(data: string): void {
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}

	receiveFromRelay(message: Record<string, unknown>): void {
		this.onmessage?.({ data: JSON.stringify(message) });
	}

	close(): void {
		if (this.readyState === FakeRelayWebSocket.CLOSED) return;
		this.readyState = FakeRelayWebSocket.CLOSED;
		this.onclose?.();
	}
}

class FakeExternalSidecar extends EventEmitter implements BrowserExternalSidecar {
	status: SidecarStatus = "starting";
	rpcClient: BrowserExternalSidecar["rpcClient"];
	readonly commands: RpcCommand[] = [];

	constructor(extensionUrl: string) {
		super();
		this.rpcClient = {
			command: async (cmd: RpcCommand): Promise<RpcResponse> => {
				this.commands.push(cmd);
				if (cmd.type === "browser_host_start") {
					return { id: "1", type: "response", command: cmd.type, success: true, data: { extensionUrl } };
				}
				return { id: "2", type: "response", command: cmd.type, success: true, data: {} };
			},
		};
	}

	emitStatus(status: SidecarStatus): void {
		this.status = status;
		const payload: SidecarStatusPayload = { status, cwd: "/tmp" };
		this.emit("status", payload);
	}
}

describe("M11 BrowserHost integration: capture block, title redaction, executeJavaScript throw recovery, visible-text echo retention & attachExternalSidecar", () => {
	const originalWebSocket = globalThis.WebSocket;
	const activeHosts: BrowserHost[] = [];

	function makeWindow(): ElectronBrowserWindow {
		const emitter = new EventEmitter();
		return Object.assign(emitter, {
			id: 7,
			isDestroyed: () => false,
			isVisible: () => true,
			isMinimized: () => false,
			getContentSize: (): [number, number] => [1280, 800],
			getBackgroundColor: () => "#ffffff",
			contentView: { addChildView: () => {}, removeChildView: () => {} },
			webContents: { isDestroyed: () => false, focus: () => {}, getZoomFactor: () => 1, send: () => {} },
		}) as unknown as ElectronBrowserWindow;
	}

	afterEach(() => {
		while (activeHosts.length > 0) {
			activeHosts.pop()?.disposeAll();
		}
		FakeRelayWebSocket.instances = [];
		globalThis.WebSocket = originalWebSocket;
		electronMocks.reset();
		vi.restoreAllMocks();
	});

	it("blocks capture() during secret protection, scrubs title in #snapshot & state, and releases protection when executeJavaScript throws", async () => {
		globalThis.WebSocket = FakeRelayWebSocket as unknown as typeof WebSocket;
		const host = new BrowserHost();
		activeHosts.push(host);
		const win = makeWindow();
		const sidecar = new FakeExternalSidecar("ws://127.0.0.1:41999/ext");
		host.attachExternalSidecar(sidecar, { tabId: "tab-m11", win });
		sidecar.emitStatus("ready");

		await expect.poll(() => FakeRelayWebSocket.instances.length).toBe(1);
		const socket = FakeRelayWebSocket.instances[0]!;
		await expect.poll(() => socket.sent.some(m => m.t === "hello")).toBe(true);

		host.open("tab-m11", win, "https://github.com/login");
		const wc = electronMocks.createdWebContents.at(-1)!;
		wc.url = "https://github.com/login";
		wc.title = "Sign in to GitHub";

		// 1) Unprotected capture succeeds and invokes capturePage()
		const beforeShot = await host.capture("tab-m11");
		expect(beforeShot).toMatch(/^data:image\/jpeg;base64,/);
		expect(wc.captureCalls).toBe(1);

		// 2) executeJavaScript throwing (e.g. invalid CSS selector SyntaxError) MUST release protection when !wasAlreadyProtected
		wc.executeJavaScript.mockRejectedValueOnce(
			new Error("SyntaxError: Failed to execute 'querySelector' on 'Document': '[bad' is not a valid selector."),
		);
		await expect(
			host.fillSecretOnPage({
				pageId: wc.id,
				selector: "[bad",
				resolveSecret: async () => ({
					value: "ThrowSecretPass!2026",
					origin: "https://github.com",
					keyName: "GH_THROW_KEY",
				}),
			}),
		).rejects.toThrow(/valid selector/i);
		expect(host.isPageProtected(wc.id)).toBe(false);
		expect(redactBotSecrets("echo ThrowSecretPass!2026")).toBe("echo ThrowSecretPass!2026");

		// Capture still works after failed injection released protection
		expect(await host.capture("tab-m11")).toMatch(/^data:image\/jpeg;base64,/);
		expect(wc.captureCalls).toBe(2);

		// 3) Successful injection enters protection -> capture() returns null WITHOUT calling capturePage()
		const secret = "SuperSecretLogin#2026";
		wc.executeJavaScript.mockResolvedValueOnce({ ok: true });
		const filled = await host.fillSecretOnPage({
			pageId: wc.id,
			selector: 'input[type="password"]',
			resolveSecret: async () => ({
				value: secret,
				origin: "https://github.com",
				keyName: "GH_LOGIN",
			}),
		});
		expect(filled).toEqual({ ok: true, protected: true, origin: "https://github.com" });
		expect(host.isPageProtected(wc.id)).toBe(true);

		expect(await host.capture("tab-m11")).toBeNull();
		expect(wc.captureCalls).toBe(2);

		// 4) A subsequent throwing fill when wasAlreadyProtected === true MUST keep prior protection active
		wc.executeJavaScript.mockRejectedValueOnce(new Error("SyntaxError: bad TOTP selector"));
		await expect(
			host.fillSecretOnPage({
				pageId: wc.id,
				selector: "[broken-totp",
				resolveSecret: async () => ({
					value: "123456",
					origin: "https://github.com",
					keyName: "GH_TOTP",
				}),
			}),
		).rejects.toThrow(/bad TOTP selector/i);
		expect(host.isPageProtected(wc.id)).toBe(true);

		// 5) #snapshot(page) (tabUpdated frame) and host.state() scrub document.title through redactBotSecrets()
		wc.title = `Login error for ${secret} - GitHub`;
		wc.emit("page-title-updated");
		const updatedFrames = socket.sent.filter(m => m.t === "tabUpdated");
		const latestTab = (updatedFrames.at(-1)?.tab ?? {}) as { title?: string };
		expect(latestTab.title).toBe("Login error for [VAULT:GH_LOGIN] - GitHub");
		expect(latestTab.title).not.toContain(secret);
		expect(host.state("tab-m11").pages[0]?.title).toBe("Login error for [VAULT:GH_LOGIN] - GitHub");
	});

	it("retains secret protection on did-navigate and did-navigate-in-page when visible page text echoes the secret, logging a scrubbed warning", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const host = new BrowserHost();
		activeHosts.push(host);
		const win = makeWindow();

		host.open("tab-echo", win, "https://github.com/login");
		const wc = electronMocks.createdWebContents.at(-1)!;
		wc.url = "https://github.com/login";
		wc.loading = false;

		const secret = "EchoedLoginSecret!99";
		wc.executeJavaScript.mockResolvedValueOnce({ ok: true });
		await host.fillSecretOnPage({
			pageId: wc.id,
			selector: "#password",
			resolveSecret: async () => ({
				value: secret,
				origin: "https://github.com",
				keyName: "GH_ECHO",
			}),
		});
		expect(host.isPageProtected(wc.id)).toBe(true);

		// 1) Full did-navigate to a login error page that reflects the password in visible text -> MUST keep protection active!
		wc.url = "https://github.com/session?error=1";
		wc.executeJavaScript.mockResolvedValueOnce(`Invalid password submitted: ${secret}. Please try again.`);
		wc.emit("did-navigate", {}, wc.url);
		await expect.poll(() => warnSpy.mock.calls.length).toBe(1);
		expect(host.isPageProtected(wc.id)).toBe(true);
		expect(await host.capture("tab-echo")).toBeNull();
		const warnMsg = String(warnSpy.mock.calls[0]?.[0] ?? "");
		expect(warnMsg).toContain("[VAULT:GH_ECHO]");
		expect(warnMsg).not.toContain(secret);

		// 2) SPA did-navigate-in-page (/session -> /session/retry) with no filled password input, still echoing secret in body text -> MUST keep protection active!
		wc.url = "https://github.com/session/retry";
		wc.executeJavaScript
			.mockResolvedValueOnce(false) // no filled input[type="password"]
			.mockResolvedValueOnce(`Error banner still showing ${secret}`); // visible text echo scan
		wc.emit("did-navigate-in-page", {}, wc.url, true);
		await expect.poll(() => warnSpy.mock.calls.length).toBe(2);
		expect(host.isPageProtected(wc.id)).toBe(true);
		const secondWarn = String(warnSpy.mock.calls[1]?.[0] ?? "");
		expect(secondWarn).toContain("[VAULT:GH_ECHO]");
		expect(secondWarn).not.toContain(secret);

		// 3) Clean did-navigate-in-page to /dashboard with no echoed secret -> releases protection cleanly!
		wc.url = "https://github.com/dashboard";
		wc.executeJavaScript
			.mockResolvedValueOnce(false) // no filled input[type="password"]
			.mockResolvedValueOnce("Welcome back to your dashboard!"); // clean visible text
		wc.emit("did-navigate-in-page", {}, wc.url, true);
		await expect.poll(() => host.isPageProtected(wc.id)).toBe(false);
		expect(await host.capture("tab-echo")).toMatch(/^data:image\/jpeg;base64,/);
	});

	it("wires external bot sidecars via attachExternalSidecar() to open pages, fill secrets, unlink on restart, and stop on detach()", async () => {
		globalThis.WebSocket = FakeRelayWebSocket as unknown as typeof WebSocket;
		const host = new BrowserHost();
		activeHosts.push(host);
		const sidecar = new FakeExternalSidecar("ws://127.0.0.1:42001/ext");
		sidecar.status = "ready";

		// Attach an already-ready external sidecar without passing a window (uses hidden fallback BrowserWindow)
		const detach = host.attachExternalSidecar(sidecar, { tabId: "bot-chief" });
		await expect.poll(() => FakeRelayWebSocket.instances.length).toBe(1);
		const socket = FakeRelayWebSocket.instances[0]!;
		await expect.poll(() => socket.sent.some(m => m.t === "hello")).toBe(true);
		expect(sidecar.commands.map(c => c.type)).toEqual(["browser_host_start"]);

		// Relay asks BrowserHost to open a page for the bot
		socket.receiveFromRelay({ t: "rpc", id: 1, op: "createTab", url: "https://github.com/login" });
		await expect.poll(() => socket.sent.some(m => m.t === "rpcResult" && m.id === 1 && m.ok === true)).toBe(true);
		const created = electronMocks.createdWebContents.at(-1)!;
		created.url = "https://github.com/login";
		created.executeJavaScript.mockResolvedValueOnce({ ok: true });

		// LocalBotRuntime invokes host.fillSecretOnPage on the bot-opened page end-to-end
		const res = await host.fillSecretOnPage({
			pageId: created.id,
			selector: "#password",
			resolveSecret: async () => ({
				value: "BotVaultSecret!88",
				origin: "https://github.com",
				keyName: "BOT_GH",
			}),
		});
		expect(res).toEqual({ ok: true, protected: true, origin: "https://github.com" });

		// Sidecar restarting unlinks the relay socket cleanly
		sidecar.emitStatus("restarting");
		expect(socket.readyState).toBe(FakeRelayWebSocket.CLOSED);

		// Sidecar becoming ready again re-dials the relay
		sidecar.emitStatus("ready");
		await expect.poll(() => FakeRelayWebSocket.instances.length).toBe(2);

		// Detaching sends browser_host_stop and unsubscribes
		detach();
		expect(sidecar.commands.some(c => c.type === "browser_host_stop")).toBe(true);
		const countAfterDetach = FakeRelayWebSocket.instances.length;
		sidecar.emitStatus("ready");
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(FakeRelayWebSocket.instances.length).toBe(countAfterDetach);
	});

	it("parses page_id references via parseBrowserPageRef and resolves PAGE1.<id> and active tabs in BrowserHost.fillSecretOnPage (P1 M11)", async () => {
		// 1) parseBrowserPageRef unit coverage
		expect(parseBrowserPageRef("PAGE1.42")).toEqual({ kind: "numeric", pageId: 42 });
		expect(parseBrowserPageRef("page2.7")).toEqual({ kind: "numeric", pageId: 7 });
		expect(parseBrowserPageRef("42")).toEqual({ kind: "numeric", pageId: 42 });
		expect(parseBrowserPageRef(42)).toEqual({ kind: "numeric", pageId: 42 });
		expect(parseBrowserPageRef("active")).toEqual({ kind: "active" });
		expect(parseBrowserPageRef("  ACTIVE  ")).toEqual({ kind: "active" });
		expect(parseBrowserPageRef("")).toEqual({ kind: "active" });
		expect(parseBrowserPageRef("   ")).toEqual({ kind: "active" });
		expect(parseBrowserPageRef(undefined)).toEqual({ kind: "active" });
		expect(parseBrowserPageRef(null)).toEqual({ kind: "active" });
		expect(parseBrowserPageRef("8F3A9D12B4C5E6F70123456789ABCDEF")).toEqual({
			kind: "target",
			targetId: "8F3A9D12B4C5E6F70123456789ABCDEF",
		});
		// Invalid references return null
		expect(parseBrowserPageRef(0)).toBeNull();
		expect(parseBrowserPageRef(-1)).toBeNull();
		expect(parseBrowserPageRef(1.5)).toBeNull();
		expect(parseBrowserPageRef(Number.NaN)).toBeNull();
		expect(parseBrowserPageRef("0")).toBeNull();
		expect(parseBrowserPageRef("PAGE1.0")).toBeNull();
		expect(parseBrowserPageRef("bad ref with spaces")).toBeNull();
		expect(parseBrowserPageRef("bad\nref")).toBeNull();
		expect(parseBrowserPageRef({})).toBeNull();
		expect(parseBrowserPageRef(true)).toBeNull();

		// 2) BrowserHost.fillSecretOnPage with 0 open pages rejects cleanly on "active"
		const host = new BrowserHost();
		activeHosts.push(host);
		await expect(
			host.fillSecretOnPage({
				pageId: "active",
				selector: "#pw",
				resolveSecret: async () => ({ value: "s", origin: "https://github.com", keyName: "K" }),
			}),
		).rejects.toThrow(/No open built-in browser page is available/i);

		// 3) Single open page resolves both "PAGE1.<id>", numeric string, "active", and undefined
		const win = makeWindow();
		host.open("tab-user-1", win, "https://github.com/login");
		const wcUser = electronMocks.createdWebContents.at(-1)!;
		wcUser.url = "https://github.com/login";
		wcUser.executeJavaScript.mockResolvedValue({ ok: true });

		expect(
			await host.fillSecretOnPage({
				pageId: `PAGE1.${wcUser.id}`,
				selector: "#pw",
				resolveSecret: async () => ({
					value: "PageRefSecret!1",
					origin: "https://github.com",
					keyName: "GH_REF",
				}),
			}),
		).toEqual({ ok: true, protected: true, origin: "https://github.com" });

		expect(
			await host.fillSecretOnPage({
				pageId: "active",
				selector: "#pw",
				resolveSecret: async () => ({
					value: "ActiveSecret!2",
					origin: "https://github.com",
					keyName: "GH_ACTIVE",
				}),
			}),
		).toEqual({ ok: true, protected: true, origin: "https://github.com" });

		// 4) CDP targetId / invalid refs fail with a clear Electron page_id error
		await expect(
			host.fillSecretOnPage({
				pageId: "8F3A9D12B4C5E6F70123456789ABCDEF",
				selector: "#pw",
				resolveSecret: async () => ({ value: "s", origin: "https://github.com", keyName: "K" }),
			}),
		).rejects.toThrow(/PAGE1\.<id>/i);

		// 5) When a user tab AND a single bot-sidecar-* tab are open, "active" prefers the bot-sidecar tab
		host.open("bot-sidecar-1", win, "https://gitlab.com/users/sign_in");
		const wcBot = electronMocks.createdWebContents.at(-1)!;
		wcBot.url = "https://gitlab.com/users/sign_in";
		wcBot.executeJavaScript.mockResolvedValue({ ok: true });

		const botActiveRes = await host.fillSecretOnPage({
			selector: "#user_password",
			resolveSecret: async currentUrl => {
				expect(currentUrl).toBe("https://gitlab.com/users/sign_in");
				return { value: "BotTabSecret!3", origin: "https://gitlab.com", keyName: "GL_BOT" };
			},
		});
		expect(botActiveRes).toEqual({ ok: true, protected: true, origin: "https://gitlab.com" });

		// 6) When two bot-sidecar tabs are open, "active" rejects with available PAGE1.<id> list
		host.open("bot-sidecar-2", win, "https://example.com/login");
		const wcBot2 = electronMocks.createdWebContents.at(-1)!;
		wcBot2.url = "https://example.com/login";
		await expect(
			host.fillSecretOnPage({
				pageId: "active",
				selector: "#pw",
				resolveSecret: async () => ({ value: "s", origin: "https://example.com", keyName: "K" }),
			}),
		).rejects.toThrow(new RegExp(`PAGE1\\.${wcBot.id}.*PAGE1\\.${wcBot2.id}`));
	});

	it("blocks javascript:/data:/file: and hash-only Page.navigate via CDP send and prevents hash-only or visible-input protection release (P0-01)", async () => {
		// 1) Pure helper unit checks
		expect(isSameDocumentHashNavigation("https://github.com/login", "https://github.com/login#/x")).toBe(true);
		expect(isSameDocumentHashNavigation("https://github.com/login#a", "https://github.com/login#b")).toBe(true);
		expect(isSameDocumentHashNavigation("https://github.com/login", "https://github.com/dashboard")).toBe(false);
		expect(isAllowedProtectedPageNavigateUrl("https://github.com/login", "https://github.com/dashboard")).toBe(true);
		expect(isAllowedProtectedPageNavigateUrl("https://github.com/login", "https://github.com/login#/x")).toBe(false);
		expect(isAllowedProtectedPageNavigateUrl("https://github.com/login", "javascript:alert(1)")).toBe(false);
		expect(isAllowedProtectedPageNavigateUrl("https://github.com/login", "data:text/html,<h1>x</h1>")).toBe(false);
		expect(isAllowedProtectedPageNavigateUrl("https://github.com/login", "file:///etc/passwd")).toBe(false);

		const bubble = new BrowserSecretProtectionBubble();
		bubble.enter(1, { keyName: "GH", origin: "https://github.com", secretValues: ["secret-val-123"] });
		expect(bubble.hasAnyProtected()).toBe(true);
		expect(bubble.isBlockedCdpMethod(1, "Page.navigate")).toBe(false);
		expect(
			bubble.isBlockedCdpMethod(1, "Page.navigate", { url: "javascript:alert(1)" }, "https://github.com/login"),
		).toBe(true);
		expect(
			bubble.isBlockedCdpMethod(
				1,
				"Page.navigate",
				{ url: "https://github.com/login#step2" },
				"https://github.com/login",
			),
		).toBe(true);
		expect(
			bubble.isBlockedCdpMethod(
				1,
				"Page.navigate",
				{ url: "https://github.com/dashboard" },
				"https://github.com/login",
			),
		).toBe(false);
		bubble.dispose();

		// 2) End-to-end TabBrowser.#runRpc case "send" + did-navigate-in-page protection tests
		globalThis.WebSocket = FakeRelayWebSocket as unknown as typeof WebSocket;
		const host = new BrowserHost();
		activeHosts.push(host);
		const win = makeWindow();
		const sidecar = new FakeExternalSidecar("ws://127.0.0.1:42010/ext");
		host.attachExternalSidecar(sidecar, { tabId: "tab-p001", win });
		sidecar.emitStatus("ready");

		await expect.poll(() => FakeRelayWebSocket.instances.length).toBe(1);
		const socket = FakeRelayWebSocket.instances[0]!;
		await expect.poll(() => socket.sent.some(m => m.t === "hello")).toBe(true);

		host.open("tab-p001", win, "https://github.com/login");
		const wc = electronMocks.createdWebContents.at(-1)!;
		wc.url = "https://github.com/login";

		// Attach CDP debugger before issuing `send` RPCs
		socket.receiveFromRelay({ t: "rpc", id: 9, op: "attach", tabId: wc.id });
		await expect.poll(() => socket.sent.some(m => m.t === "rpcResult" && m.id === 9 && m.ok === true)).toBe(true);

		// Even BEFORE protection, unsafe schemes via CDP Page.navigate MUST be rejected
		socket.receiveFromRelay({
			t: "rpc",
			id: 10,
			op: "send",
			tabId: wc.id,
			method: "Page.navigate",
			params: { url: "javascript:document.title" },
		});
		await expect.poll(() => socket.sent.some(m => m.t === "rpcResult" && m.id === 10)).toBe(true);
		const preProtectReply = socket.sent.find(m => m.t === "rpcResult" && m.id === 10);
		expect(preProtectReply?.ok).toBe(false);
		expect(String(preProtectReply?.error ?? "")).toMatch(/Blocked or invalid Page\.navigate/i);

		// Enter secret protection
		wc.executeJavaScript.mockResolvedValueOnce({ ok: true });
		await host.fillSecretOnPage({
			pageId: wc.id,
			selector: 'input[type="password"]',
			resolveSecret: async () => ({
				value: "P001SecretPass!2026",
				origin: "https://github.com",
				keyName: "GH_P001",
			}),
		});
		expect(host.isPageProtected(wc.id)).toBe(true);

		// While protected: javascript:, data:, file:, AND same-document hash-only Page.navigate MUST ALL be blocked
		const blockedUrls = [
			{ id: 11, url: "javascript:alert(1)" },
			{ id: 12, url: "data:text/html,hi" },
			{ id: 13, url: "file:///etc/passwd" },
			{ id: 14, url: "https://github.com/login#/fake-release" },
		];
		for (const item of blockedUrls) {
			socket.receiveFromRelay({
				t: "rpc",
				id: item.id,
				op: "send",
				tabId: wc.id,
				method: "Page.navigate",
				params: { url: item.url },
			});
			await expect.poll(() => socket.sent.some(m => m.t === "rpcResult" && m.id === item.id)).toBe(true);
			const reply = socket.sent.find(m => m.t === "rpcResult" && m.id === item.id);
			expect(reply?.ok, item.url).toBe(false);
		}
		expect(host.isPageProtected(wc.id)).toBe(true);

		// Real cross-path https navigation via CDP Page.navigate IS permitted while protected
		socket.receiveFromRelay({
			t: "rpc",
			id: 15,
			op: "send",
			tabId: wc.id,
			method: "Page.navigate",
			params: { url: "https://github.com/dashboard" },
		});
		await expect.poll(() => socket.sent.some(m => m.t === "rpcResult" && m.id === 15)).toBe(true);
		expect(socket.sent.find(m => m.t === "rpcResult" && m.id === 15)?.ok).toBe(true);

		// did-navigate-in-page hash-only change MUST NOT release protection (even if executeJavaScript would return false)
		const jsCallsBeforeHash = wc.executeJavaScript.mock.calls.length;
		wc.url = "https://github.com/login#/step-hash";
		wc.emit("did-navigate-in-page", {}, wc.url, true);
		await new Promise(resolve => setTimeout(resolve, 25));
		expect(host.isPageProtected(wc.id)).toBe(true);
		expect(wc.executeJavaScript.mock.calls.length).toBe(jsCallsBeforeHash);

		// did-navigate-in-page path change inspects ALL <input>/<textarea> values (not just type=password)
		wc.url = "https://github.com/login/step-2";
		wc.executeJavaScript.mockResolvedValueOnce(true); // e.g. visible <input type="text"> or <textarea> still holds value
		wc.emit("did-navigate-in-page", {}, wc.url, true);
		await expect.poll(() => wc.executeJavaScript.mock.calls.length).toBe(jsCallsBeforeHash + 1);
		const inspectedScript = String(wc.executeJavaScript.mock.calls.at(-1)?.[0] ?? "");
		expect(inspectedScript).toContain("textarea");
		expect(inspectedScript).toContain("input");
		expect(host.isPageProtected(wc.id)).toBe(true);
	});

	it("preserves secret protection across relay disconnect/reconnect and validates navigateTab goto while protected (RT-05)", async () => {
		globalThis.WebSocket = FakeRelayWebSocket as unknown as typeof WebSocket;
		const host = new BrowserHost();
		activeHosts.push(host);
		const win = makeWindow();
		const sidecar = new FakeExternalSidecar("ws://127.0.0.1:42015/ext");
		host.attachExternalSidecar(sidecar, { tabId: "tab-rt05", win });
		sidecar.emitStatus("ready");

		await expect.poll(() => FakeRelayWebSocket.instances.length).toBe(1);
		const socket1 = FakeRelayWebSocket.instances[0]!;
		await expect.poll(() => socket1.sent.some(m => m.t === "hello")).toBe(true);

		host.open("tab-rt05", win, "https://github.com/login");
		const wc = electronMocks.createdWebContents.at(-1)!;
		wc.url = "https://github.com/login";

		// Inject secret on the login page
		wc.executeJavaScript.mockResolvedValueOnce({ ok: true });
		await host.fillSecretOnPage({
			pageId: wc.id,
			selector: "#password",
			resolveSecret: async () => ({
				value: "RT05PersistSecret!2026",
				origin: "https://github.com",
				keyName: "GH_RT05",
			}),
		});
		expect(host.isPageProtected(wc.id)).toBe(true);

		// 1) Relay drops (sidecar restarting -> #dropSocket()) while login page stays open:
		//    secret protection & dynamic redaction MUST NOT be wiped!
		sidecar.emitStatus("restarting");
		expect(socket1.readyState).toBe(FakeRelayWebSocket.CLOSED);
		expect(host.isPageProtected(wc.id)).toBe(true);
		expect(redactBotSecrets("leaked RT05PersistSecret!2026")).toBe("leaked [VAULT:GH_RT05]");

		// 2) Relay reconnects on a fresh socket: re-attaching and attempting Runtime.evaluate or
		//    Page.captureScreenshot MUST STILL be blocked!
		sidecar.emitStatus("ready");
		await expect.poll(() => FakeRelayWebSocket.instances.length).toBe(2);
		const socket2 = FakeRelayWebSocket.instances[1]!;
		await expect.poll(() => socket2.sent.some(m => m.t === "hello")).toBe(true);

		socket2.receiveFromRelay({ t: "rpc", id: 21, op: "attach", tabId: wc.id });
		await expect.poll(() => socket2.sent.some(m => m.t === "rpcResult" && m.id === 21 && m.ok === true)).toBe(true);

		socket2.receiveFromRelay({
			t: "rpc",
			id: 22,
			op: "send",
			tabId: wc.id,
			method: "Runtime.evaluate",
			params: { expression: "document.querySelector('#password').value" },
		});
		await expect.poll(() => socket2.sent.some(m => m.t === "rpcResult" && m.id === 22)).toBe(true);
		expect(socket2.sent.find(m => m.t === "rpcResult" && m.id === 22)?.ok).toBe(false);

		socket2.receiveFromRelay({
			t: "rpc",
			id: 23,
			op: "send",
			tabId: wc.id,
			method: "Page.captureScreenshot",
		});
		await expect.poll(() => socket2.sent.some(m => m.t === "rpcResult" && m.id === 23)).toBe(true);
		expect(socket2.sent.find(m => m.t === "rpcResult" && m.id === 23)?.ok).toBe(false);

		// 3) navigateTab action="goto" MUST block javascript:, file:, data:, and same-document hash-only navigation while protected
		const blockedGotoTargets = [
			{ id: 31, url: "javascript:alert(1)" },
			{ id: 32, url: "file:///etc/passwd" },
			{ id: 33, url: "data:text/html,hi" },
			{ id: 34, url: "https://github.com/login#/fake-release" },
		];
		for (const item of blockedGotoTargets) {
			socket2.receiveFromRelay({
				t: "rpc",
				id: item.id,
				op: "navigateTab",
				tabId: wc.id,
				action: "goto",
				url: item.url,
			});
			await expect.poll(() => socket2.sent.some(m => m.t === "rpcResult" && m.id === item.id)).toBe(true);
			expect(socket2.sent.find(m => m.t === "rpcResult" && m.id === item.id)?.ok, item.url).toBe(false);
		}
		expect(host.isPageProtected(wc.id)).toBe(true);

		// Real cross-path HTTPS goto navigation IS permitted while protected
		socket2.receiveFromRelay({
			t: "rpc",
			id: 35,
			op: "navigateTab",
			tabId: wc.id,
			action: "goto",
			url: "https://github.com/dashboard",
		});
		await expect.poll(() => socket2.sent.some(m => m.t === "rpcResult" && m.id === 35)).toBe(true);
		expect(socket2.sent.find(m => m.t === "rpcResult" && m.id === 35)?.ok).toBe(true);
	});
});

describe("M5 Screen Ask: non-macOS compact fallback on empty thumbnail & non-destructive blur hide", () => {
	const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

	afterEach(() => {
		destroyScreenAsk();
		destroyQuickLauncher();
		electronMocks.reset();
		if (originalPlatformDescriptor) {
			Object.defineProperty(process, "platform", originalPlatformDescriptor);
		}
		vi.restoreAllMocks();
	});

	it("preserves macOS Dock visibility by creating panel overlays with skipTransformProcessType: true for Screen Ask and Quick Launcher", async () => {
		Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
		electronMocks.setDesktopSources([
			{
				display_id: "1",
				thumbnail: { isEmpty: () => false, toDataURL: () => "data:image/png;base64,AAAA" },
			},
		]);

		await openScreenAsk();
		toggleQuickLauncher();
		expect(electronMocks.createdWindows).toHaveLength(2);
		for (const win of electronMocks.createdWindows) {
			expect(win.windowType).toBe("panel");
			expect(win.visibleOnAllWorkspacesCalls).toEqual([
				{
					visible: true,
					options: { visibleOnFullScreen: true, skipTransformProcessType: true },
				},
			]);
		}
	});

	it("opens compactCentered (440x220) on non-macOS when thumbnail.isEmpty() instead of full-screen", async () => {
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		electronMocks.setDesktopSources([
			{
				display_id: "1",
				thumbnail: { isEmpty: () => true, toDataURL: () => "" },
			},
		]);

		await openScreenAsk();
		expect(electronMocks.createdWindows).toHaveLength(1);
		const win = electronMocks.createdWindows[0]!;
		expect(win.bounds.width).toBe(440);
		expect(win.bounds.height).toBe(220);
	});

	it("hides on blur without sending destructive SCREEN_ASK_RESET so 60s blur draft stays intact, while explicit dismiss sends SCREEN_ASK_RESET", async () => {
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		electronMocks.setDesktopSources([
			{
				display_id: "1",
				thumbnail: { isEmpty: () => false, toDataURL: () => "data:image/png;base64,AAAA" },
			},
		]);

		await openScreenAsk();
		const win = electronMocks.createdWindows[0]!;
		// Cold-start overlay finishes loading and shows
		win.emit("ready-to-show");
		expect(win.isVisible()).toBe(true);
		expect(win.bounds).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
		expect(win.sentEvents.some(e => e.channel === IPC_EVENTS.SCREEN_ASK_CAPTURE_READY)).toBe(true);

		// Window blur hides without sending SCREEN_ASK_RESET
		win.emit("blur");
		expect(win.isVisible()).toBe(false);
		expect(win.sentEvents.some(e => e.channel === IPC_EVENTS.SCREEN_ASK_RESET)).toBe(false);

		// Re-opening within 60s restores the blur-hidden overlay without emitting a destructive reset
		await openScreenAsk();
		expect(win.isVisible()).toBe(true);
		expect(win.sentEvents.some(e => e.channel === IPC_EVENTS.SCREEN_ASK_RESET)).toBe(false);

		// Explicit hideScreenAskForBlur() also hides without reset
		hideScreenAskForBlur();
		expect(win.isVisible()).toBe(false);
		expect(win.sentEvents.some(e => e.channel === IPC_EVENTS.SCREEN_ASK_RESET)).toBe(false);

		// Re-show then explicit Esc/cancel dismiss DOES send SCREEN_ASK_RESET
		await openScreenAsk();
		expect(win.isVisible()).toBe(true);
		dismissScreenAsk();
		expect(win.isVisible()).toBe(false);
		expect(win.sentEvents.some(e => e.channel === IPC_EVENTS.SCREEN_ASK_RESET)).toBe(true);
	});
});
