import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
	app: {
		on: vi.fn(),
		setAsDefaultProtocolClient: vi.fn(),
	},
}));

import { parseDeepLinkUrl, relaunchArguments } from "./deep-link";

describe("parseDeepLinkUrl (#106)", () => {
	it("parses omp://new and omp://session/<id> unchanged", () => {
		expect(parseDeepLinkUrl("omp://new")).toEqual({ action: "new-session" });
		expect(parseDeepLinkUrl("omp://session/abc-123")).toEqual({
			action: "switch-session",
			sessionId: "abc-123",
		});
		expect(parseDeepLinkUrl("omp://session/abc-123/")).toEqual({
			action: "switch-session",
			sessionId: "abc-123",
		});
	});

	it("parses optional ?message=<entry-id> anchor on session links", () => {
		expect(parseDeepLinkUrl("omp://session/abc-123?message=entry_42-a")).toEqual({
			action: "switch-session",
			sessionId: "abc-123",
			messageId: "entry_42-a",
		});
	});

	it("ignores empty or malformed message parameters while keeping session navigation", () => {
		expect(parseDeepLinkUrl("omp://session/abc-123?message=")).toEqual({
			action: "switch-session",
			sessionId: "abc-123",
		});
		expect(parseDeepLinkUrl("omp://session/abc-123?message=%20%20")).toEqual({
			action: "switch-session",
			sessionId: "abc-123",
		});
		expect(parseDeepLinkUrl("omp://session/abc-123?message=bad%20space")).toEqual({
			action: "switch-session",
			sessionId: "abc-123",
		});
		expect(parseDeepLinkUrl("omp://session/abc-123?message=%3Cscript%3E")).toEqual({
			action: "switch-session",
			sessionId: "abc-123",
		});
	});

	it("rejects unknown hosts, empty session ids, and non-omp URLs", () => {
		expect(parseDeepLinkUrl("omp://session/")).toBeNull();
		expect(parseDeepLinkUrl("omp://unknown/abc")).toBeNull();
		expect(parseDeepLinkUrl("https://session/abc")).toBeNull();
		expect(parseDeepLinkUrl("not a url")).toBeNull();
	});
});

describe("relaunchArguments", () => {
	const argv = process.argv;
	afterEach(() => {
		process.argv = argv;
	});

	it("starts the app again without reopening the link it was started with", () => {
		process.argv = ["/opt/omp/omp", "--no-sandbox", "omp://session/abc-123?message=entry-9", "/workspace"];
		expect(relaunchArguments()).toEqual(["--no-sandbox", "/workspace"]);
	});
});
