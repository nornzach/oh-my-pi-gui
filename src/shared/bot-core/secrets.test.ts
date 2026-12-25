import { describe, expect, it } from "vitest";
import { redactBotSecrets, redactBotSecretsDeep } from "./secrets";

describe("redactBotSecrets", () => {
	it("redacts fixed-prefix provider keys, auth headers, JWTs, PEM blocks, and URL passwords", () => {
		const samples = [
			"OPENAI_API_KEY=sk-proj-1234567890abcdef1234567890",
			"ANTHROPIC_API_KEY=sk-ant-api03-abcdef1234567890abcdef",
			"GOOGLE_API_KEY=AIzaSyA1234567890abcdef1234567890abcdef",
			"AWS=AKIAIOSFODNN7EXAMPLE",
			"GH=ghp_1234567890abcdefghij1234567890",
			"GH_PAT=github_pat_11AAAAAA0123456789_abcdefghijklmnop",
			"GL=glpat-abcdef1234567890abcd",
			"NPM=npm_1234567890abcdefghij1234567890abcd",
			"SLACK=xoxb-1234567890-abcdefghij",
			"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789",
			"Authorization: Basic dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk",
			"db=postgres://admin:supersecretpass@db.internal:5432/prod",
			"-----BEGIN OPENSSH PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END OPENSSH PRIVATE KEY-----",
			"token_aB3dEfGh1JkLmN",
		];
		for (const sample of samples) {
			const redacted = redactBotSecrets(sample);
			expect(redacted).not.toBe(sample);
			expect(redacted).toContain("[REDACTED");
		}
		expect(redactBotSecrets("postgres://admin:supersecretpass@db.internal:5432/prod")).toBe(
			"postgres://admin:[REDACTED]@db.internal:5432/prod",
		);
	});

	it("preserves benign prose, identifiers, and normal URLs without false positives", () => {
		const safe = [
			"authentication configuration completed cleanly",
			"https://docs.example.com/api/v1/status",
			"git commit -m 'update token parser'",
		];
		for (const text of safe) {
			expect(redactBotSecrets(text)).toBe(text);
		}
	});

	it("runs in linear time on pathological repeated keyword runs", () => {
		const input = "token_aaaa-".repeat(2000);
		const start = Date.now();
		expect(redactBotSecrets(input)).toBe(input);
		expect(Date.now() - start).toBeLessThan(250);
	});

	it("redacts nested objects and arrays without cloning clean values", () => {
		const clean = { command: "ls -la", tags: ["safe"] };
		expect(redactBotSecretsDeep(clean)).toBe(clean);

		const dirty = {
			command: "curl -H 'Authorization: Bearer secret_token_1234567890abcdef' https://api.example.com",
			nested: [{ key: "sk-ant-api03-abcdef1234567890abcdef" }],
		};
		const scrubbed = redactBotSecretsDeep(dirty);
		expect(scrubbed).not.toBe(dirty);
		expect(scrubbed.command).not.toContain("secret_token_1234567890abcdef");
		expect(scrubbed.nested[0]!.key).toBe("[REDACTED]");
	});

	it("redacts key-value secret assignments and sensitive object keys in deep structures", () => {
		expect(redactBotSecrets("OPENAI_API_KEY=custom_secret_value_123456")).toContain("[REDACTED]");
		expect(redactBotSecrets("password=mySuperSecretValue99")).toContain("[REDACTED]");
		const obj = {
			safe: "hello",
			apiKey: "plain-secret-value",
			nested: { clientSecret: "another-secret", count: 3 },
		};
		const scrubbed = redactBotSecretsDeep(obj);
		expect(scrubbed.safe).toBe("hello");
		expect(scrubbed.apiKey).toBe("[REDACTED]");
		expect(scrubbed.nested.clientSecret).toBe("[REDACTED]");
		expect(scrubbed.nested.count).toBe(3);
	});

	it("redacts JWTs after a leading dot, escaped JSON/special-char passwords, secretKey, truncated PEM, and circular objects (R8)", () => {
		const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789";
		expect(redactBotSecrets(`.env ${jwt}`)).toBe(".env [REDACTED]");
		expect(redactBotSecrets(`./config ${jwt}`)).toBe("./config [REDACTED]");

		expect(redactBotSecrets('\\"password\\":\\"MySuperSecret123\\"')).not.toContain("MySuperSecret123");
		expect(redactBotSecrets("password=Ab1!Cd2@Ef3#Gh4$")).toBe("password=[REDACTED]");
		expect(redactBotSecrets("-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtruncated")).toBe(
			"[REDACTED_PRIVATE_KEY]",
		);

		const awsObj = { awsSecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1" };
		const scrubbedAws = redactBotSecretsDeep(awsObj);
		expect(scrubbedAws.awsSecretAccessKey).toBe("[REDACTED]");
		expect(scrubbedAws.region).toBe("us-east-1");

		const circular: Record<string, unknown> = { token: "plain-secret-value" };
		circular.self = circular;
		const scrubbedCirc = redactBotSecretsDeep(circular);
		expect(scrubbedCirc.token).toBe("[REDACTED]");
		expect(scrubbedCirc.self).toBe("[Circular]");
	});
});
