import { describe, expect, it } from "vitest";
import {
	BOT_MIGRATION_BUNDLE_VERSION,
	normalizeMigrationExportOptions,
	normalizeMigrationImportOptions,
	parseMigrationBundleJson,
	serializeMigrationBundle,
	summarizeMigrationBundle,
	validateMigrationBundle,
} from "./migration-bundle";

describe("shared migration-bundle validation & helpers (F-25)", () => {
	it("validates, preserves Wave-3 fields (thinkingLevel, spend caps, all TaskSchedule kinds), and round-trips JSON", () => {
		const b64 = Buffer.from("fake-tar-gz").toString("base64");
		const raw = {
			version: BOT_MIGRATION_BUNDLE_VERSION,
			exportedAt: 1_700_000_000_000,
			workspaceSettings: {
				defaultApprovalMode: "executive-auto",
				promptSuggestionsEnabled: true,
				dailySpendCapUsd: 25,
				monthlySpendCapUsd: 400,
				budgetAlertThresholds: [80, 50, 80, 100],
			},
			bots: [
				{
					sourceBotId: "chief",
					name: "Chief",
					avatar: "CH",
					instructions: "Lead",
					model: "anthropic/claude-sonnet-4-6",
					fallbackModels: ["openai/gpt-5.4"],
					thinkingLevel: "high",
					approvalMode: "executive-auto",
					isMain: true,
				},
			],
			groups: [
				{
					sourceGroupId: "grp-1",
					name: "Core",
					memberSourceBotIds: ["chief"],
					mode: "admin",
					ownerSourceBotId: "chief",
				},
			],
			routines: [
				{
					sourceBotId: "chief",
					name: "Cron Check",
					prompt: "Check PRs",
					schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" },
					enabled: true,
				},
				{
					sourceBotId: "chief",
					name: "Interval Check",
					prompt: "Poll",
					schedule: { kind: "interval", everyMs: 60_000, anchor: 1_700_000_000_000 },
					enabled: true,
				},
				{
					sourceBotId: "chief",
					name: "Once Check",
					prompt: "One shot",
					schedule: { kind: "once", at: "2027-01-01T12:00:00Z" },
					enabled: true,
				},
			],
			memories: [{ scope: "team", scopeId: "global", kind: "fact", content: "Ship daily" }],
			messages: [{ sourceBotId: "chief", role: "user", content: "Hello", createdAt: 1_700_000_001_000 }],
			workspaceArchives: { chief: b64 },
			agentSeedTarGzBase64: b64,
		};

		const parsed = parseMigrationBundleJson(serializeMigrationBundle(raw as never));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		expect(parsed.bundle.workspaceSettings).toEqual({
			defaultApprovalMode: "executive-auto",
			promptSuggestionsEnabled: true,
			dailySpendCapUsd: 25,
			monthlySpendCapUsd: 400,
			budgetAlertThresholds: [50, 80, 100],
		});
		expect(parsed.bundle.bots[0]?.thinkingLevel).toBe("high");
		expect(parsed.bundle.routines).toHaveLength(3);
		expect(parsed.bundle.routines[2]?.schedule).toEqual({ kind: "once", at: Date.parse("2027-01-01T12:00:00Z") });

		const summary = summarizeMigrationBundle(parsed.bundle);
		expect(summary).toMatchObject({
			bots: 1,
			groups: 1,
			routines: 3,
			memories: 1,
			messages: 1,
			workspaces: 1,
			hasAgentSeed: true,
		});
		expect(summary.estimatedBytes).toBeGreaterThan(500);
	});

	it("rejects invalid version, missing bots array, malformed base64 archives, and normalizes export/import options", () => {
		expect(validateMigrationBundle(null).ok).toBe(false);
		expect(validateMigrationBundle({ version: 2, bots: [] }).ok).toBe(false);
		expect(validateMigrationBundle({ version: 1, bots: "nope" }).ok).toBe(false);
		expect(
			validateMigrationBundle({
				version: 1,
				exportedAt: Date.now(),
				bots: [],
				workspaceArchives: { chief: "not valid base64!!!" },
			}).ok,
		).toBe(false);
		expect(
			validateMigrationBundle({
				version: 1,
				exportedAt: Date.now(),
				bots: [],
				agentSeedTarGzBase64: "***",
			}).ok,
		).toBe(false);
		expect(parseMigrationBundleJson("{bad json").ok).toBe(false);

		expect(normalizeMigrationExportOptions({ maxMessagesPerBot: 999, includeMessages: true })).toEqual({
			botIds: null,
			includeWorkspaces: true,
			includeAgentSeed: true,
			includeMessages: true,
			maxMessagesPerBot: 200,
		});
		expect(normalizeMigrationImportOptions({ conflictStrategy: "skip", pauseLocalRoutines: true })).toEqual({
			conflictStrategy: "skip",
			includeWorkspaces: true,
			includeAgentSeed: true,
			includeMessages: true,
			pauseLocalRoutines: true,
		});
	});

	it("parses migration bundle JSON cleanly when Node Buffer is unavailable (sandboxed renderer)", () => {
		const originalBuffer = globalThis.Buffer;
		try {
			Object.defineProperty(globalThis, "Buffer", {
				value: undefined,
				writable: true,
				configurable: true,
			});
			const res = parseMigrationBundleJson(
				JSON.stringify({
					version: BOT_MIGRATION_BUNDLE_VERSION,
					exportedAt: 1_700_000_000_000,
					bots: [],
					groups: [],
					routines: [],
					memories: [],
				}),
			);
			expect(res.ok).toBe(true);
		} finally {
			Object.defineProperty(globalThis, "Buffer", {
				value: originalBuffer,
				writable: true,
				configurable: true,
			});
		}
	});

	it("accepts parentSourceBotId as fallback alias for parentBotId when validating migration bundles (RT3-02/RT3-05)", () => {
		const res = validateMigrationBundle({
			version: BOT_MIGRATION_BUNDLE_VERSION,
			exportedAt: 1_700_000_000_000,
			bots: [
				{
					sourceBotId: "child-1",
					name: "Worker",
					avatar: "WK",
					instructions: "Help",
					model: "anthropic/claude-sonnet-4-6",
					approvalMode: "inherit",
					parentSourceBotId: "chief",
				},
			],
			groups: [],
			routines: [],
			memories: [],
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.bundle.bots[0]?.parentBotId).toBe("chief");
	});
});
