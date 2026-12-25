import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
	app: {
		on: vi.fn(),
		setAsDefaultProtocolClient: vi.fn(),
	},
}));

import { handleOpenPath, parseDeepLinkUrl, relaunchArguments } from "./deep-link";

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

	it("rejects unknown hosts, empty session ids, traversal/malformed session ids, and non-omp URLs", () => {
		expect(parseDeepLinkUrl("omp://session/")).toBeNull();
		expect(parseDeepLinkUrl("omp://session/../../etc/passwd")).toBeNull();
		expect(parseDeepLinkUrl("omp://session/a/b")).toBeNull();
		expect(parseDeepLinkUrl("omp://session/..")).toBeNull();
		expect(parseDeepLinkUrl("omp://session/<script>")).toBeNull();
		expect(parseDeepLinkUrl(`omp://session/${"a".repeat(129)}`)).toBeNull();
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

describe("handleOpenPath", () => {
	it("ignores relative and non-directory paths and skips destroyed windows", () => {
		const spawnWindow = vi.fn(() => null);
		const show = vi.fn();
		const focus = vi.fn();
		const destroyedWin = { isDestroyed: () => true, isMinimized: () => false, show, focus };
		const liveWin = { isDestroyed: () => false, isMinimized: () => false, show, focus };
		const wm = {
			getAllWindows: () => [destroyedWin, liveWin],
			recordFor: (w: unknown) => (w === liveWin ? { cwd: "/workspace/live" } : undefined),
		};

		handleOpenPath("relative/dir", wm as never, spawnWindow, () => true);
		handleOpenPath("/not/a/dir", wm as never, spawnWindow, () => false);
		expect(spawnWindow).not.toHaveBeenCalled();
		expect(focus).not.toHaveBeenCalled();

		handleOpenPath("/workspace/live", wm as never, spawnWindow, () => true);
		expect(show).toHaveBeenCalledOnce();
		expect(focus).toHaveBeenCalledOnce();
		expect(spawnWindow).not.toHaveBeenCalled();

		handleOpenPath("/workspace/new", wm as never, spawnWindow, () => true);
		expect(spawnWindow).toHaveBeenCalledWith("/workspace/new");
	});
});
