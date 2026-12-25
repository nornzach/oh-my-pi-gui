import { describe, expect, it } from "vitest";
import { isAllowedNavigationFrom } from "./browser-host";

describe("isAllowedNavigationFrom", () => {
	it("blocks dangerous schemes regardless of current page", () => {
		expect(isAllowedNavigationFrom("https://example.com", "javascript:alert(1)")).toBe(false);
		expect(isAllowedNavigationFrom("about:blank", "javascript://%0aalert(1)")).toBe(false);
		expect(isAllowedNavigationFrom("https://example.com", "chrome://settings")).toBe(false);
		expect(isAllowedNavigationFrom("https://example.com", "vscode://file/etc/passwd")).toBe(false);
		expect(isAllowedNavigationFrom("https://example.com", "data:text/html,<script>alert(1)</script>")).toBe(false);
	});

	it("blocks web origins from navigating or redirecting to local file URLs", () => {
		expect(isAllowedNavigationFrom("https://evil.example", "file:///etc/passwd")).toBe(false);
		expect(isAllowedNavigationFrom("http://localhost:3000", "file:///Users/me/secret.txt")).toBe(false);
	});

	it("allows normal web navigations and user/local file navigations", () => {
		expect(isAllowedNavigationFrom("https://example.com", "https://example.com/next")).toBe(true);
		expect(isAllowedNavigationFrom("http://localhost:5173", "http://localhost:5173/app")).toBe(true);
		expect(isAllowedNavigationFrom("about:blank", "file:///Users/me/report.html")).toBe(true);
		expect(isAllowedNavigationFrom("", "file:///Users/me/report.html")).toBe(true);
		expect(isAllowedNavigationFrom("file:///Users/me/a.html", "file:///Users/me/b.html")).toBe(true);
	});
});
