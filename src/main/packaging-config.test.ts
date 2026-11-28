/**
 * Mac bundle config contract. Every mac variant ships its own electron-builder
 * file, so a key the built Info.plist depends on can exist in one and be missing
 * in another — which is how `omp://` deep links came to be dead code in every
 * installed build.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { type PlistObject, parsePlistFile, savePlistFile } from "app-builder-lib/out/util/plist";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface BuilderConfig {
	afterPack?: string;
	extends?: string;
	extraResources?: { from: string; to: string }[];
	protocols?: { name: string; schemes?: string[] }[];
	publish?: unknown;
	mac?: {
		extendInfo?: Record<string, unknown>;
		hardenedRuntime?: boolean;
		entitlements?: string;
		entitlementsInherit?: string;
	};
	win?: { target?: { target?: string; arch?: string[] }[] };
}

const PACKAGE_ROOT = path.join(__dirname, "..", "..");
const require = createRequire(import.meta.url);

type AfterPackHook = (context: { electronPlatformName: string; appOutDir: string }) => Promise<void>;

const PRIVACY_KEYS = [
	"NSMicrophoneUsageDescription",
	"NSCameraUsageDescription",
	"NSBluetoothAlwaysUsageDescription",
	"NSBluetoothPeripheralUsageDescription",
];

/**
 * electron-builder merges a config's `extends` by spreading top-level keys — a
 * child key (like `extraResources` or `publish`) replaces the parent's
 * wholesale, while the mac/dmg/win/linux/nsis/directories sections shallow-merge
 * (app-builder-lib `doMergeConfigs`). Mirror it so the guards below assert the
 * config that actually builds, not the unmerged overlay.
 */
function resolveExtends(file: string, config: BuilderConfig): BuilderConfig {
	const parent = config.extends;
	if (!parent) return config;
	const parentConfig = parse(fs.readFileSync(path.resolve(PACKAGE_ROOT, parent), "utf8")) as BuilderConfig;
	const merged: Record<string, unknown> = { ...parentConfig, ...config };
	for (const key of ["mac", "dmg", "win", "linux", "nsis", "portable", "deb", "rpm", "directories"]) {
		const parentSection = parentConfig[key as keyof BuilderConfig];
		const childSection = config[key as keyof BuilderConfig];
		if (
			parentSection != null &&
			childSection != null &&
			typeof parentSection === "object" &&
			typeof childSection === "object"
		) {
			merged[key] = { ...parentSection, ...childSection };
		}
	}
	return merged as BuilderConfig;
}

function macConfigs(): { file: string; config: BuilderConfig }[] {
	// .trial.yml configs are gitignored personal overrides — see .gitignore.
	// They exist on some checkouts and not others, so they can't be part of
	// the committed-config contract.
	return fs
		.readdirSync(PACKAGE_ROOT)
		.filter(name => /^electron-builder.*\.yml$/.test(name) && !name.endsWith(".trial.yml"))
		.map(file => ({
			file,
			config: resolveExtends(file, parse(fs.readFileSync(path.join(PACKAGE_ROOT, file), "utf8")) as BuilderConfig),
		}))
		.filter(entry => entry.config.mac);
}

describe("mac bundle configs", () => {
	const configs = macConfigs();

	it("sees every builder variant sitting in the package root", () => {
		// The guards below iterate this list, so discovery is itself a contract: a
		// fourth variant must not slip past them unnoticed.
		expect(
			configs
				.map(entry => entry.file)
				.sort()
				.join(","),
		).toBe(
			"electron-builder.nocore.x64.yml,electron-builder.nocore.yml,electron-builder.x64.yml,electron-builder.yml",
		);
	});

	it("registers the omp:// scheme that src/main/deep-link.ts handles", () => {
		for (const { file, config } of configs) {
			const schemes = (config.protocols ?? []).flatMap(protocol => protocol.schemes ?? []);
			expect(schemes, `${file} ships no URL scheme`).toContain("omp");
		}
	});

	it("names the app in every privacy prompt the bundle can trigger", () => {
		for (const { file, config } of configs) {
			const info = config.mac?.extendInfo ?? {};
			for (const key of PRIVACY_KEYS) {
				const value = info[key];
				// Electron's own default reads "This app needs access to the camera":
				// a prompt that names no product and claims a capability omp never uses.
				const namesApp = typeof value === "string" && /\bomp\b/.test(value);
				expect(namesApp, `${file} → ${key}`).toBe(true);
			}
		}
	});

	it("lets the hardened runtime open the microphone the dictation prompt asks for", async () => {
		// Hardened runtime blocks the microphone unless the signature carries this exact key;
		// a near miss (com.apple.security.audio-input) signs fine and silently denies dictation.
		for (const { file, config } of configs) {
			if (config.mac?.hardenedRuntime === false) continue;
			for (const entitlements of [config.mac?.entitlements, config.mac?.entitlementsInherit]) {
				expect(entitlements, `${file} names no entitlements`).toBeDefined();
				const plist = await parsePlistFile<PlistObject>(path.join(PACKAGE_ROOT, entitlements ?? ""));
				expect(plist["com.apple.security.device.audio-input"], `${file} → ${entitlements}`).toBe(true);
			}
		}
	});

	it("ships an explicit transport policy that leaves ATS on and excepts loopback", () => {
		for (const { file, config } of configs) {
			const info = config.mac?.extendInfo ?? {};
			// A stray NSAllowsArbitraryLoads in any variant turns TLS enforcement
			// off app-wide; the stats server is the only cleartext origin, and it is
			// local. Pin both halves instead of trusting the default.
			expect(info.NSAppTransportSecurity, `${file} declares no transport policy`).toMatchObject({
				NSAllowsArbitraryLoads: false,
				NSAllowsLocalNetworking: true,
			});
		}
	});

	it("restores ATS in the completed bundle after electron-builder enables arbitrary loads", async () => {
		const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-bundle-policy-"));
		const plistPath = path.join(directory, "omp.app", "Contents", "Info.plist");
		const loopback = { NSExceptionAllowsInsecureHTTPLoads: true };
		const original: PlistObject = {
			CFBundleIdentifier: "sh.omp.gui",
			CFBundleURLTypes: [{ CFBundleURLSchemes: ["omp"] }],
			NSAppTransportSecurity: {
				NSAllowsArbitraryLoads: true,
				NSAllowsLocalNetworking: true,
				NSExceptionDomains: { localhost: loopback, "127.0.0.1": loopback },
			},
		};
		try {
			await fs.promises.mkdir(path.dirname(plistPath), { recursive: true });
			for (const { file, config } of configs) {
				await savePlistFile(plistPath, original);
				const hookPath = config.afterPack;
				expect(hookPath, `${file} declares no afterPack policy hook`).toBe("scripts/after-pack.cjs");
				if (!hookPath) continue;
				const afterPack = require(path.resolve(PACKAGE_ROOT, hookPath)).afterPack as AfterPackHook;
				await afterPack({ electronPlatformName: "darwin", appOutDir: directory });
				expect(await parsePlistFile(plistPath), `${file} leaves arbitrary loads enabled in the bundle`).toEqual({
					...original,
					NSAppTransportSecurity: {
						NSAllowsArbitraryLoads: false,
						NSAllowsLocalNetworking: true,
						NSExceptionDomains: { localhost: loopback, "127.0.0.1": loopback },
					},
				});
			}
		} finally {
			await fs.promises.rm(directory, { recursive: true, force: true });
		}
	});
});

describe("Windows package config", () => {
	it("ships a Windows sidecar and both x64 installer targets", () => {
		const file = "electron-builder.win.yml";
		const config = parse(fs.readFileSync(path.join(PACKAGE_ROOT, file), "utf8")) as BuilderConfig;
		expect(
			config.protocols?.flatMap(protocol => protocol.schemes ?? []),
			`${file} ships no URL scheme`,
		).toContain("omp");
		expect(config.extraResources).toContainEqual({ from: "resources/omp.exe", to: "omp.exe" });
		expect(config.win?.target).toEqual([
			{ target: "nsis", arch: ["x64"] },
			{ target: "portable", arch: ["x64"] },
		]);
	});
});

describe("external-runtime (no-core) package configs", () => {
	const NOCORE_FILES = [
		{ file: "electron-builder.nocore.yml", parent: "electron-builder.yml" },
		{ file: "electron-builder.nocore.x64.yml", parent: "electron-builder.x64.yml" },
		{ file: "electron-builder.nocore.win.yml", parent: "electron-builder.win.yml" },
	];
	const MARKER = "external-runtime.marker.json";

	it("ships a marker instead of a sidecar, and publishes no update feed", () => {
		for (const { file, parent } of NOCORE_FILES) {
			const raw = parse(fs.readFileSync(path.join(PACKAGE_ROOT, file), "utf8")) as BuilderConfig;
			expect(raw.extends, `${file} must extend its platform config`).toBe(`./${parent}`);
			expect(raw.extraResources, `${file} must replace extraResources wholesale`).toEqual([
				{ from: `resources/${MARKER}`, to: MARKER },
			]);
			expect(raw.publish, `${file} must not publish an updater feed`).toBeNull();
		}
	});

	it("does not leak the bundled sidecar back into a no-core package", () => {
		for (const { file } of NOCORE_FILES) {
			const config = resolveExtends(
				file,
				parse(fs.readFileSync(path.join(PACKAGE_ROOT, file), "utf8")) as BuilderConfig,
			);
			expect(
				(config.extraResources ?? []).map(entry => entry.from),
				file,
			).toEqual([`resources/${MARKER}`]);
		}
	});

	it("keeps the bundled configs shipping their sidecar", () => {
		const pairs = [
			["electron-builder.yml", "resources/omp"],
			["electron-builder.x64.yml", "resources/omp.x64"],
			["electron-builder.win.yml", "resources/omp.exe"],
		] as const;
		for (const [file, from] of pairs) {
			const config = parse(fs.readFileSync(path.join(PACKAGE_ROOT, file), "utf8")) as BuilderConfig;
			expect(
				(config.extraResources ?? []).map(entry => entry.from),
				file,
			).toContain(from);
		}
	});

	it("fails the build if a no-core package regains a bundled sidecar", async () => {
		const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-nocore-"));
		const hookPath = resolveExtends(
			"electron-builder.nocore.yml",
			parse(fs.readFileSync(path.join(PACKAGE_ROOT, "electron-builder.nocore.yml"), "utf8")) as BuilderConfig,
		).afterPack as string;
		const afterPack = require(path.resolve(PACKAGE_ROOT, hookPath)).afterPack as AfterPackHook;
		try {
			await fs.promises.mkdir(path.join(directory, "resources"), { recursive: true });
			await fs.promises.writeFile(path.join(directory, "resources", MARKER), "{}");
			await fs.promises.writeFile(path.join(directory, "resources", "omp"), "sidecar");
			await expect(afterPack({ electronPlatformName: "linux", appOutDir: directory })).rejects.toThrow(
				/must not bundle a sidecar/,
			);
		} finally {
			await fs.promises.rm(directory, { recursive: true, force: true });
		}
	});

	it("locates the darwin sidecar under omp.app/Contents/Resources, not the appOutDir root", async () => {
		const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-nocore-mac-"));
		const hookPath = resolveExtends(
			"electron-builder.nocore.yml",
			parse(fs.readFileSync(path.join(PACKAGE_ROOT, "electron-builder.nocore.yml"), "utf8")) as BuilderConfig,
		).afterPack as string;
		const afterPack = require(path.resolve(PACKAGE_ROOT, hookPath)).afterPack as AfterPackHook;
		try {
			const contentsDir = path.join(directory, "omp.app", "Contents");
			const resourcesDir = path.join(contentsDir, "Resources");
			await fs.promises.mkdir(resourcesDir, { recursive: true });
			await fs.promises.writeFile(path.join(resourcesDir, MARKER), "{}");
			await fs.promises.writeFile(path.join(resourcesDir, "omp"), "sidecar");
			await savePlistFile(path.join(contentsDir, "Info.plist"), {
				CFBundleIdentifier: "sh.omp.gui",
				NSAppTransportSecurity: { NSAllowsArbitraryLoads: true, NSAllowsLocalNetworking: true },
			});
			await expect(afterPack({ electronPlatformName: "darwin", appOutDir: directory })).rejects.toThrow(
				/must not bundle a sidecar/,
			);
		} finally {
			await fs.promises.rm(directory, { recursive: true, force: true });
		}
	});
});

/**
 * The shipped renderer cannot initiate a network request from an image tag.
 * Explicit image loads use the main-process image handler instead.
 */
describe("renderer content security policy", () => {
	function sources(directive: string): string[] {
		const html = fs.readFileSync(path.join(PACKAGE_ROOT, "src/renderer/index.html"), "utf8");
		const content = /http-equiv="Content-Security-Policy"[^>]*content="([^"]+)"/.exec(html)?.[1];
		if (!content) throw new Error("index.html declares no Content-Security-Policy");
		const entry = content
			.split(";")
			.map(part => part.trim())
			.find(part => part.split(" ")[0] === directive);
		if (!entry) throw new Error(`CSP declares no ${directive}`);
		return entry.split(" ").slice(1);
	}

	it("cannot fetch a remote image for markdown a model wrote", () => {
		// Explicit, not inherited: without img-src the policy falls back to
		// default-src, and a later relaxation there would silently re-open this.
		expect(sources("img-src")).toEqual(["'self'", "data:", "blob:"]);
	});

	it("keeps script execution and network calls inside the app", () => {
		expect(sources("script-src")).toEqual(["'self'"]);
		expect(sources("connect-src")).toEqual(["'self'"]);
	});
});
