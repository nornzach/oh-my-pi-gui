import { describe, expect, it } from "vitest";
import {
	countBundleItems,
	parseSettingsTransferBundle,
	translateChordForPlatform,
	translatePathForPlatform,
} from "./settings-transfer";

describe("parseSettingsTransferBundle", () => {
	it("parses a valid v1 bundle and counts every category", () => {
		const raw = JSON.stringify({
			schemaVersion: 1,
			exportedAt: "2026-12-06T12:00:00.000Z",
			appVersion: "1.4.0",
			sourcePlatform: "darwin",
			sourceHomeDir: "/Users/alice",
			gui: { fontSize: 15, sidebarSessionModel: false },
			sidebarPortable: { workspaceSort: "name" },
			keymaps: { overrides: { palette: ["⌘K"] }, disabled: ["panel.toggle"] },
			customThemes: [{ id: "ocean", fileName: "ocean.json", theme: { name: "Ocean" } }],
			agentSettings: { "task.steps": true },
			agentSecretSettings: { "live.apiKey": "secret-123" },
			credentials: {
				authCredentials: [{ provider: "anthropic", credentialType: "api_key", data: '{"key":"sk-ant"}' }],
				modelsYaml: "providers:\n  custom: {}\n",
			},
			environment: {
				workspaces: { registered: ["/Users/alice/work"] },
				mcp: { mcpServers: { docs: { url: "https://example.com/mcp" } } },
				ssh: { hosts: { prod: { host: "10.0.0.1" } } },
			},
		});

		const bundle = parseSettingsTransferBundle(raw);
		expect(bundle.sourcePlatform).toBe("darwin");
		expect(countBundleItems(bundle)).toEqual({
			gui: 3,
			keymapsAndThemes: 3,
			agentSettings: 1,
			credentials: 3,
			environment: 3,
		});
	});

	it("rejects invalid JSON or unsupported future schemaVersion", () => {
		expect(() => parseSettingsTransferBundle("{bad")).toThrow("Invalid JSON");
		expect(() => parseSettingsTransferBundle("{}")).toThrow("missing schemaVersion");
		expect(() => parseSettingsTransferBundle(JSON.stringify({ schemaVersion: 99 }))).toThrow("Unsupported");
	});
});

describe("translatePathForPlatform", () => {
	it("relocates macOS home-directory paths onto Windows and checks existence", () => {
		const existing = new Set(["C:\\Users\\bob\\projects\\app"]);
		const ok = translatePathForPlatform("/Users/alice/projects/app", {
			sourcePlatform: "darwin",
			targetPlatform: "win32",
			sourceHomeDir: "/Users/alice",
			targetHomeDir: "C:\\Users\\bob",
			pathExists: candidate => existing.has(candidate),
		});
		expect(ok).toEqual({
			status: "converted",
			value: "C:\\Users\\bob\\projects\\app",
			reasonCode: "path_relocated",
		});

		const missing = translatePathForPlatform("/Users/alice/projects/missing", {
			sourcePlatform: "darwin",
			targetPlatform: "win32",
			sourceHomeDir: "/Users/alice",
			targetHomeDir: "C:\\Users\\bob",
			pathExists: candidate => existing.has(candidate),
		});
		expect(missing).toEqual({
			status: "skipped",
			candidate: "C:\\Users\\bob\\projects\\missing",
			reasonCode: "path_missing",
		});
	});

	it("relocates Windows home-directory paths onto macOS case-insensitively", () => {
		const existing = new Set(["/Users/alice/code/repo"]);
		const result = translatePathForPlatform("c:\\users\\Bob\\code\\repo", {
			sourcePlatform: "win32",
			targetPlatform: "darwin",
			sourceHomeDir: "C:\\Users\\bob",
			targetHomeDir: "/Users/alice",
			pathExists: candidate => existing.has(candidate),
		});
		expect(result).toEqual({
			status: "converted",
			value: "/Users/alice/code/repo",
			reasonCode: "path_relocated",
		});
	});

	it("rejects macOS app bundles and incompatible root paths across OS families", () => {
		const opts = {
			sourcePlatform: "darwin",
			targetPlatform: "win32",
			sourceHomeDir: "/Users/alice",
			targetHomeDir: "C:\\Users\\bob",
			pathExists: () => true,
		};
		expect(translatePathForPlatform("/Applications/Sublime Text.app", opts)).toEqual({
			status: "skipped",
			reasonCode: "path_platform_incompatible",
		});
		expect(translatePathForPlatform("/usr/local/bin/mcp-server", opts)).toEqual({
			status: "skipped",
			reasonCode: "path_platform_incompatible",
		});
		expect(
			translatePathForPlatform("D:\\work\\repo", {
				sourcePlatform: "win32",
				targetPlatform: "darwin",
				sourceHomeDir: "C:\\Users\\bob",
				targetHomeDir: "/Users/alice",
				pathExists: () => true,
			}),
		).toEqual({
			status: "skipped",
			reasonCode: "path_platform_incompatible",
		});
	});
});

describe("translateChordForPlatform", () => {
	it("converts macOS Command chords to Ctrl on Windows/Linux and skips Ctrl+Cmd", () => {
		expect(translateChordForPlatform("⌘K", "darwin", "win32")).toEqual({
			status: "converted",
			value: "⌃K",
			reasonCode: "shortcut_converted",
		});
		expect(translateChordForPlatform("⇧⌘O", "darwin", "linux")).toEqual({
			status: "converted",
			value: "⇧⌃O",
			reasonCode: "shortcut_converted",
		});
		expect(translateChordForPlatform("⌃⌘K", "darwin", "win32")).toEqual({
			status: "skipped",
			reasonCode: "shortcut_meta_ctrl_unsupported",
		});
		expect(translateChordForPlatform("⌃P", "darwin", "win32")).toEqual({
			status: "same",
			value: "⌃P",
		});
	});

	it("converts Ctrl to Cmd on macOS only when the action defaults to Cmd", () => {
		expect(translateChordForPlatform("⌃K", "win32", "darwin", { preferMetaOnMac: true })).toEqual({
			status: "converted",
			value: "⌘K",
			reasonCode: "shortcut_converted",
		});
		expect(translateChordForPlatform("⌃P", "win32", "darwin", { preferMetaOnMac: false })).toEqual({
			status: "same",
			value: "⌃P",
		});
		expect(translateChordForPlatform("not-a-chord", "win32", "darwin")).toEqual({
			status: "skipped",
			reasonCode: "shortcut_invalid",
		});
	});
});
