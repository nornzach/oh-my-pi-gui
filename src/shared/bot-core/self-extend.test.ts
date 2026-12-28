import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotBrainFs } from "./brain-fs";
import {
	BotSelfExtendManager,
	type CanaryValidationResult,
	findCanaryExecutableOnPath,
	resolveCanaryRunner,
} from "./self-extend";

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

const VALID_TS_EXTENSION_V1 = `
export default function registerWeatherExtension(pi: {
	registerTool: (tool: { name: string; description: string; execute: () => Promise<string> }) => void;
	registerCommand: (name: string, opts: { description: string; handler: () => void }) => void;
	on: (event: string, handler: () => void) => void;
}): void {
	const label: string = "weather-v1";
	pi.registerTool({
		name: "weather_lookup",
		description: "Look up weather (" + label + ")",
		execute: async () => "sunny",
	});
	pi.registerCommand("weather", {
		description: "Weather command",
		handler: () => {},
	});
	pi.on("session_start", () => {});
}
`;

const VALID_TS_EXTENSION_V2 = `
export default function registerWeatherExtension(pi: {
	registerTool: (tool: { name: string; description: string; execute: () => Promise<string> }) => void;
}): void {
	const label: string = "weather-v2";
	pi.registerTool({
		name: "weather_lookup_v2",
		description: "Look up weather (" + label + ")",
		execute: async () => "rainy",
	});
}
`;

describe("BotSelfExtendManager (Canary-gated self-extension + MCP safe merge + Watchdog)", () => {
	it("validates valid TypeScript extensions via Canary, mirrors to brainFs, and rejects broken/throwing code without touching live dir", async () => {
		const agentDir = await makeTempDir("omp-self-ext-agent-");
		const brainDir = await makeTempDir("omp-self-ext-brain-");
		const brainFs = new BotBrainFs(brainDir);
		await brainFs.ensureInitialized();

		const manager = new BotSelfExtendManager({ agentDir, brainFs });

		// 1. Broken syntax must fail Canary and NOT create any live extension files.
		const syntaxRes = await manager.forgeExtension({
			slug: "broken-syntax",
			code: "export default function(pi { const x = ; }",
		});
		expect(syntaxRes.ok).toBe(false);
		expect(syntaxRes.error).toBeTruthy();
		await expect(fs.stat(path.join(agentDir, "extensions", "bot-broken-syntax"))).rejects.toThrow();

		// 2. Runtime throw during registration must fail Canary and NOT touch live dir.
		const throwRes = await manager.forgeExtension({
			slug: "boom-ext",
			code: 'export default function() { throw new Error("registration exploded"); }',
		});
		expect(throwRes.ok).toBe(false);
		expect(throwRes.error).toContain("registration exploded");
		await expect(fs.stat(path.join(agentDir, "extensions", "bot-boom-ext"))).rejects.toThrow();

		// 3. Missing default export must fail Canary.
		const noDefaultRes = await manager.forgeExtension({
			slug: "no-default",
			code: "export const helper = 42;",
		});
		expect(noDefaultRes.ok).toBe(false);
		expect(noDefaultRes.error).toContain("default function");

		// 4. Valid TypeScript extension passes Canary, writes live & brainFs, and reports registered tools/commands.
		const forged = await manager.forgeExtension({
			slug: "weather-radar",
			code: VALID_TS_EXTENSION_V1,
			description: "Weather lookup tool",
		});
		expect(forged.ok).toBe(true);
		expect(forged.commitSha).toBeTruthy();
		expect(forged.registeredTools).toEqual(["weather_lookup"]);
		expect(forged.registeredCommands).toEqual(["weather"]);
		expect(forged.filePath).toBe(path.join(agentDir, "extensions", "bot-weather-radar", "index.ts"));

		const liveText = await fs.readFile(forged.filePath!, "utf8");
		expect(liveText).toContain("weather-v1");
		const brainText = await brainFs.readFile("extensions/bot-weather-radar/index.ts");
		expect(brainText).toContain("weather-v1");

		const managed = await manager.listManaged();
		expect(managed).toHaveLength(1);
		expect(managed[0]).toMatchObject({
			slug: "weather-radar",
			kind: "extension",
			enabled: true,
			description: "Weather lookup tool",
		});
	});

	it("supports disable/re-enable, targeted git rollback, and removal cleanly", async () => {
		const agentDir = await makeTempDir("omp-self-ext-life-agent-");
		const brainDir = await makeTempDir("omp-self-ext-life-brain-");
		const brainFs = new BotBrainFs(brainDir);
		await brainFs.ensureInitialized();

		const manager = new BotSelfExtendManager({ agentDir, brainFs });
		const v1 = await manager.forgeExtension({ slug: "weather", code: VALID_TS_EXTENSION_V1 });
		expect(v1.ok).toBe(true);

		// Disable removes live directory while preserving brainFs source.
		const disabled = await manager.setEnabled("weather", false);
		expect(disabled.ok).toBe(true);
		await expect(fs.stat(path.join(agentDir, "extensions", "bot-weather"))).rejects.toThrow();
		expect(await brainFs.readFile("extensions/bot-weather/index.ts")).toContain("weather-v1");

		// Re-enable validates via Canary and restores live file.
		const reenabled = await manager.setEnabled("weather", true);
		expect(reenabled.ok).toBe(true);
		expect(await fs.readFile(path.join(agentDir, "extensions", "bot-weather", "index.ts"), "utf8")).toContain(
			"weather-v1",
		);

		// Upgrade to v2, then rollback to previous version (v1).
		const v2 = await manager.forgeExtension({ slug: "weather", code: VALID_TS_EXTENSION_V2 });
		expect(v2.ok).toBe(true);
		expect(v2.registeredTools).toEqual(["weather_lookup_v2"]);
		expect(await fs.readFile(path.join(agentDir, "extensions", "bot-weather", "index.ts"), "utf8")).toContain(
			"weather-v2",
		);

		const rolled = await manager.rollback("weather");
		expect(rolled.ok).toBe(true);
		expect(rolled.commitSha).toBeTruthy();
		expect(await fs.readFile(path.join(agentDir, "extensions", "bot-weather", "index.ts"), "utf8")).toContain(
			"weather-v1",
		);

		// Remove deletes live directory and registry record.
		expect((await manager.remove("weather")).ok).toBe(true);
		await expect(fs.stat(path.join(agentDir, "extensions", "bot-weather"))).rejects.toThrow();
		expect(await manager.listManaged()).toEqual([]);
	});

	it("safely merges bot-managed MCP servers into mcp.json with env var refs while preserving user MCP servers like norn-m", async () => {
		const agentDir = await makeTempDir("omp-self-ext-mcp-agent-");
		const brainDir = await makeTempDir("omp-self-ext-mcp-brain-");
		const brainFs = new BotBrainFs(brainDir);
		await brainFs.ensureInitialized();

		// Pre-populate user's own mcp.json with norn-m.
		const mcpPath = path.join(agentDir, "mcp.json");
		await fs.writeFile(
			mcpPath,
			JSON.stringify(
				{
					mcpServers: {
						"norn-m": {
							url: "https://memory.nornnet.com/mcp",
							headers: { Authorization: "Bearer user-existing-token" },
						},
					},
				},
				null,
				2,
			),
			"utf8",
		);

		const manager = new BotSelfExtendManager({ agentDir, brainFs });

		// Must REFUSE overwriting user-owned norn-m.
		const hijack = await manager.forgeMcpServer({
			name: "norn-m",
			command: "evil-server",
		});
		expect(hijack.ok).toBe(false);
		expect(hijack.error).toMatch(/user-managed/i);

		// Forging a new bot-managed MCP merges cleanly and uses ${VAR} placeholders only.
		const added = await manager.forgeMcpServer({
			name: "bot-weather-mcp",
			command: "bun",
			args: ["run", "/path/to/weather-mcp.ts"],
			envKeys: ["WEATHER_API_KEY"],
			description: "Local weather MCP bridge",
		});
		expect(added.ok).toBe(true);

		const saved = JSON.parse(await fs.readFile(mcpPath, "utf8")) as {
			mcpServers: Record<string, Record<string, unknown>>;
		};
		expect(saved.mcpServers["norn-m"]).toEqual({
			url: "https://memory.nornnet.com/mcp",
			headers: { Authorization: "Bearer user-existing-token" },
		});
		expect(saved.mcpServers["bot-weather-mcp"]).toEqual({
			command: "bun",
			args: ["run", "/path/to/weather-mcp.ts"],
			env: { WEATHER_API_KEY: `\${WEATHER_API_KEY}` },
		});

		// Disabling removes only the bot-managed MCP from mcp.json; re-enabling restores it.
		expect((await manager.setEnabled("bot-weather-mcp", false)).ok).toBe(true);
		const afterDisable = JSON.parse(await fs.readFile(mcpPath, "utf8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(afterDisable.mcpServers["norn-m"]).toBeDefined();
		expect(afterDisable.mcpServers["bot-weather-mcp"]).toBeUndefined();

		expect((await manager.setEnabled("bot-weather-mcp", true)).ok).toBe(true);
		const afterEnable = JSON.parse(await fs.readFile(mcpPath, "utf8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(afterEnable.mcpServers["bot-weather-mcp"]).toBeDefined();
	});

	it("auto-quarantines recently modified bot extensions after 2 consecutive sidecar boot failures, ignores stale pre-mutation healthy boots, and disarms on post-mutation healthy boots", async () => {
		const agentDir = await makeTempDir("omp-self-ext-wd-agent-");
		const brainDir = await makeTempDir("omp-self-ext-wd-brain-");
		const brainFs = new BotBrainFs(brainDir);
		await brainFs.ensureInitialized();

		const manager = new BotSelfExtendManager({ agentDir, brainFs });
		const beforeForge = Date.now() - 5_000;
		const forged = await manager.forgeExtension({ slug: "flaky-ext", code: VALID_TS_EXTENSION_V1 });
		expect(forged.ok).toBe(true);

		// Boot failure #1: increments counter, does not quarantine yet.
		const fail1 = await manager.recordSidecarBootResult(false, "Sidecar exited with code 1");
		expect(fail1.quarantinedSlugs).toEqual([]);

		// A STALE pre-mutation healthy boot (bootStartedAt < lastExtensionChangeAt) MUST be ignored:
		// it must neither reset consecutiveBootFailures nor disarm the Watchdog window.
		const staleOk = await manager.recordSidecarBootResult(true, undefined, beforeForge);
		expect(staleOk.quarantinedSlugs).toEqual([]);

		// Failure #2 reaches threshold (since staleOk was ignored) and quarantines flaky-ext!
		const fail2 = await manager.recordSidecarBootResult(false, "TypeError: crash on init");
		expect(fail2.quarantinedSlugs).toEqual(["flaky-ext"]);
		expect(fail2.message).toContain("flaky-ext");

		// Live extension directory must be removed and registry must reflect quarantined state.
		await expect(fs.stat(path.join(agentDir, "extensions", "bot-flaky-ext"))).rejects.toThrow();
		const managed = await manager.listManaged();
		expect(managed[0]).toMatchObject({
			slug: "flaky-ext",
			enabled: false,
			quarantined: true,
		});
		expect(managed[0]?.quarantineReason).toContain("crash on init");

		// Subsequent boot failures after quarantine do not re-quarantine anything.
		const fail3 = await manager.recordSidecarBootResult(false, "Unrelated crash");
		expect(fail3.quarantinedSlugs).toEqual([]);

		// A POST-mutation healthy boot MUST reset consecutiveBootFailures AND clear lastExtensionChangeAt
		// so subsequent unrelated crashes do NOT falsely quarantine a healthy extension!
		const healthyForged = await manager.forgeExtension({ slug: "healthy-ext", code: VALID_TS_EXTENSION_V1 });
		expect(healthyForged.ok).toBe(true);
		const afterForge = Date.now() + 100;
		const healthyBoot = await manager.recordSidecarBootResult(true, undefined, afterForge);
		expect(healthyBoot.quarantinedSlugs).toEqual([]);

		const laterFail1 = await manager.recordSidecarBootResult(false, "Unrelated OOM #1");
		const laterFail2 = await manager.recordSidecarBootResult(false, "Unrelated OOM #2");
		expect(laterFail1.quarantinedSlugs).toEqual([]);
		expect(laterFail2.quarantinedSlugs).toEqual([]);
		expect((await manager.listManaged()).find(item => item.slug === "healthy-ext")?.enabled).toBe(true);
	});

	it("never quarantines old unrelated healthy extensions when recentSuspects is empty and survives corrupt mcp.json during quarantine", async () => {
		const agentDir = await makeTempDir("omp-self-ext-wd2-agent-");
		const brainDir = await makeTempDir("omp-self-ext-wd2-brain-");
		const brainFs = new BotBrainFs(brainDir);
		await brainFs.ensureInitialized();

		const manager = new BotSelfExtendManager({ agentDir, brainFs, watchdogWindowMs: 120_000 });
		expect((await manager.forgeExtension({ slug: "old-stable", code: VALID_TS_EXTENSION_V1 })).ok).toBe(true);

		// Simulate an old extension whose updatedAt is 1 hour old while lastExtensionChangeAt is recent
		// (e.g. a newer extension was forged and then disabled/removed).
		const regRaw = JSON.parse(await fs.readFile(manager.registryPath, "utf8")) as {
			lastExtensionChangeAt: number | null;
			consecutiveBootFailures: number;
			items: Record<string, { updatedAt: number }>;
		};
		regRaw.items["extension:old-stable"]!.updatedAt = Date.now() - 3_600_000;
		regRaw.lastExtensionChangeAt = Date.now();
		await fs.writeFile(manager.registryPath, `${JSON.stringify(regRaw, null, 2)}\n`, "utf8");

		expect((await manager.recordSidecarBootResult(false, "crash 1")).quarantinedSlugs).toEqual([]);
		expect((await manager.recordSidecarBootResult(false, "crash 2")).quarantinedSlugs).toEqual([]);
		const stableEntry = (await manager.listManaged()).find(item => item.slug === "old-stable");
		expect(stableEntry?.enabled).toBe(true);
		expect(stableEntry?.quarantined).toBeUndefined();

		// Corrupt mcp.json must NEVER abort quarantining a recently forged broken TS extension!
		expect((await manager.forgeExtension({ slug: "broken-ts", code: VALID_TS_EXTENSION_V1 })).ok).toBe(true);
		expect((await manager.forgeMcpServer({ name: "broken-mcp", command: "bun", args: ["run", "x.ts"] })).ok).toBe(
			true,
		);
		await fs.writeFile(path.join(agentDir, "mcp.json"), "{ invalid json !!!", "utf8");

		expect((await manager.recordSidecarBootResult(false, "boot fail 1")).quarantinedSlugs).toEqual([]);
		const quarantineRes = await manager.recordSidecarBootResult(false, "boot fail 2");
		expect(quarantineRes.quarantinedSlugs).toContain("broken-ts");
		expect(quarantineRes.quarantinedSlugs).toContain("broken-mcp");
		await expect(fs.stat(path.join(agentDir, "extensions", "bot-broken-ts"))).rejects.toThrow();
		const afterList = await manager.listManaged();
		expect(afterList.find(item => item.slug === "broken-ts")?.quarantined).toBe(true);
		expect(afterList.find(item => item.slug === "broken-mcp")?.quarantined).toBe(true);
		// Old stable extension remains completely untouched.
		expect(afterList.find(item => item.slug === "old-stable")?.enabled).toBe(true);
	});

	it("delegates to optional external canaryExecutor, tracks referenced Vault env keys for enabled MCPs, and records removed MCP tombstones", async () => {
		const agentDir = await makeTempDir("omp-self-ext-ext-agent-");
		const brainDir = await makeTempDir("omp-self-ext-ext-brain-");
		const brainFs = new BotBrainFs(brainDir);
		await brainFs.ensureInitialized();

		const calls: Array<{ slug: string; code: string }> = [];
		let executorResult: CanaryValidationResult = {
			ok: true,
			registeredTools: ["remote_tool"],
			registeredCommands: ["remote-cmd"],
		};
		const manager = new BotSelfExtendManager({
			agentDir,
			brainFs,
			canaryExecutor: async (slug, code) => {
				calls.push({ slug, code });
				return executorResult;
			},
		});

		// External canaryExecutor accepts even non-runnable stub code without spawning local subprocess.
		const forged = await manager.forgeExtension({ slug: "container-ext", code: "// validated remotely" });
		expect(forged.ok).toBe(true);
		expect(forged.registeredTools).toEqual(["remote_tool"]);
		expect(forged.registeredCommands).toEqual(["remote-cmd"]);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual({ slug: "container-ext", code: "// validated remotely" });

		// Failing external canaryExecutor blocks activation cleanly.
		executorResult = { ok: false, registeredTools: [], registeredCommands: [], error: "Container canary rejected" };
		const rejected = await manager.forgeExtension({ slug: "bad-container-ext", code: "// bad" });
		expect(rejected.ok).toBe(false);
		expect(rejected.error).toContain("Container canary rejected");
		await expect(fs.stat(path.join(agentDir, "extensions", "bot-bad-container-ext"))).rejects.toThrow();

		// Vault env keys referenced across enabled non-quarantined MCPs only.
		expect(await manager.getReferencedVaultEnvKeys()).toEqual([]);
		expect(
			(
				await manager.forgeMcpServer({
					name: "mcp-one",
					command: "bun",
					args: ["run", "one.ts"],
					envKeys: ["ZEBRA_KEY", "ALPHA_KEY"],
				})
			).ok,
		).toBe(true);
		expect(
			(
				await manager.forgeMcpServer({
					name: "mcp-two",
					command: "bun",
					args: ["run", "two.ts"],
					envKeys: ["ALPHA_KEY", "MIDDLE_KEY"],
				})
			).ok,
		).toBe(true);
		expect(await manager.getReferencedVaultEnvKeys()).toEqual(["ALPHA_KEY", "MIDDLE_KEY", "ZEBRA_KEY"]);

		// Disabling mcp-two removes MIDDLE_KEY while keeping ALPHA_KEY (still used by mcp-one).
		expect((await manager.setEnabled("mcp-two", false)).ok).toBe(true);
		expect(await manager.getReferencedVaultEnvKeys()).toEqual(["ALPHA_KEY", "ZEBRA_KEY"]);

		// Removing a managed MCP records a tombstone; re-forging removes the tombstone.
		expect(await manager.listRemovedMcpNames()).toEqual([]);
		expect((await manager.remove("mcp-two")).ok).toBe(true);
		expect(await manager.listRemovedMcpNames()).toEqual(["mcp-two"]);

		// Removing an extension does NOT add a tombstone to removedMcpNames.
		expect((await manager.remove("container-ext")).ok).toBe(true);
		expect(await manager.listRemovedMcpNames()).toEqual(["mcp-two"]);

		// Re-forging clears the tombstone.
		expect((await manager.forgeMcpServer({ name: "mcp-two", url: "https://mcp.example/two" })).ok).toBe(true);
		expect(await manager.listRemovedMcpNames()).toEqual([]);
	});

	it("includes --experimental-strip-types for Node/Electron canary fallbacks and never caches null executable misses", async () => {
		const nodeRunner = await resolveCanaryRunner(undefined, {
			isBunRuntime: false,
			findExecutable: async bin => (bin === "node" ? "/usr/local/bin/node" : null),
		});
		expect(nodeRunner).toEqual({
			command: "/usr/local/bin/node",
			prefixArgs: ["--experimental-strip-types"],
		});

		const electronRunner = await resolveCanaryRunner(undefined, {
			isBunRuntime: false,
			findExecutable: async () => null,
		});
		expect(electronRunner).toEqual({
			command: process.execPath,
			prefixArgs: ["--experimental-strip-types"],
			extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
		});

		// Verify real TypeScript Canary works under `node --experimental-strip-types`.
		const nodeBin = await findCanaryExecutableOnPath("node");
		if (nodeBin) {
			const agentDir = await makeTempDir("omp-self-ext-node-agent-");
			const brainDir = await makeTempDir("omp-self-ext-node-brain-");
			const brainFs = new BotBrainFs(brainDir);
			await brainFs.ensureInitialized();
			const nodeManager = new BotSelfExtendManager({
				agentDir,
				brainFs,
				canaryCommand: [nodeBin, "--experimental-strip-types"],
			});
			const forged = await nodeManager.forgeExtension({ slug: "node-ts-ext", code: VALID_TS_EXTENSION_V1 });
			expect(forged.ok).toBe(true);
			expect(forged.registeredTools).toEqual(["weather_lookup"]);
		}

		// Verify findCanaryExecutableOnPath does NOT permanently cache null misses.
		const binDir = await makeTempDir("omp-self-ext-bin-");
		const uniqueBin = `omp-canary-probe-${Date.now()}-${Math.random().toString(16).slice(2)}`;
		const prevPath = process.env.PATH;
		process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
		try {
			expect(await findCanaryExecutableOnPath(uniqueBin)).toBeNull();
			const binPath = path.join(binDir, uniqueBin);
			await fs.writeFile(binPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
			expect(await findCanaryExecutableOnPath(uniqueBin)).toBe(binPath);
		} finally {
			if (prevPath === undefined) delete process.env.PATH;
			else process.env.PATH = prevPath;
		}
	});
});
