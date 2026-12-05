import { describe, expect, it } from "vitest";
import { detectPastedSecretCandidates, maskSecretPreview, normalizeSecretName } from "./secret-detect";

describe("secret-detect", () => {
	it("detects API tokens, URL passwords, and secret env assignments", () => {
		const apiKey = "sk-ant-api03-abcdefghijklmnopqrstuvwx123456";
		const apiHits = detectPastedSecretCandidates(`Use ${apiKey} here`);
		expect(apiHits).toHaveLength(1);
		expect(apiHits[0]?.suggestedName).toBe("anthropic-api-key");
		expect(apiHits[0]?.value).toBe(apiKey);

		const urlHits = detectPastedSecretCandidates("postgres://admin:superSecretPass99@db.example.com:5432/app");
		expect(urlHits).toHaveLength(1);
		expect(urlHits[0]?.kind).toBe("url-password");
		expect(urlHits[0]?.value).toBe("superSecretPass99");
		expect(urlHits[0]?.suggestedName).toBe("postgres-password");

		const envHits = detectPastedSecretCandidates('export STRIPE_WEBHOOK_SECRET="whsec_9876543210abcdef"');
		expect(envHits).toHaveLength(1);
		expect(envHits[0]?.kind).toBe("env-assignment");
		expect(envHits[0]?.suggestedName).toBe("stripe_webhook_secret");
	});

	it("ignores dummy placeholders and existing secret references", () => {
		expect(detectPastedSecretCandidates("API_KEY=your-api-key")).toEqual([]);
		expect(detectPastedSecretCandidates("API_KEY=$MY_KEY")).toEqual([]);
		expect(detectPastedSecretCandidates("API_KEY=$$SEC1$$")).toEqual([]);
		expect(detectPastedSecretCandidates("API_KEY=@s:my-long-secret")).toEqual([]);
		expect(detectPastedSecretCandidates("postgres://u:@s:db-password@host/db")).toEqual([]);
		expect(detectPastedSecretCandidates("Normal prose without secrets")).toEqual([]);
	});

	it("normalizes names and masks previews safely", () => {
		expect(normalizeSecretName("  Stripe_API Key!! ")).toBe("stripe_api-key");
		expect(maskSecretPreview("sk-ant-1234567890")).toBe("sk-a••••7890");
		expect(maskSecretPreview("123456789012")).toBe("12••••12");
		expect(maskSecretPreview("123456789")).toBe("••••••••");
		expect(maskSecretPreview("short")).toBe("••••••••");
	});
});
