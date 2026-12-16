import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "../../shared/rpc-types";
import { CustomMessageCard, isCustomMessageCardType } from "../components/chat/CustomMessageCard";
import { commonDirectoryPrefix } from "../components/chat/MessageBubble";
import { AskRenderer } from "../components/tools/AskRenderer";
import { svgPreviewDataUrl } from "../components/tools/ReadRenderer";
import { I18nProvider } from "./i18n";
import { isInlineCommitHash, parseProtocolChip } from "./markdown";

Object.assign(globalThis, { DOMParser: parseHTML("<html></html>").DOMParser });

describe("Core 19.7.0+ GUI helpers and renderers", () => {
	it("svgPreviewDataUrl produces a safe data URL only for complete SVG markup within cap", () => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>';
		expect(svgPreviewDataUrl("icons/logo.svg", svg)).toBe(
			`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
		);
		// Injects xmlns when omitted on an otherwise complete <svg>…</svg>
		expect(svgPreviewDataUrl("icons/bare.svg", "<svg><rect/></svg>")).toContain(
			encodeURIComponent('xmlns="http://www.w3.org/2000/svg"'),
		);
		// Rejects partial/ranged reads missing </svg>
		expect(svgPreviewDataUrl("icons/partial.svg", "<svg><circle r='5'/>")).toBeNull();
		expect(svgPreviewDataUrl("icons/logo.png", svg)).toBeNull();
		expect(svgPreviewDataUrl("icons/empty.svg", "not markup")).toBeNull();
		expect(svgPreviewDataUrl("icons/huge.svg", `<svg>${"a".repeat(260 * 1024)}</svg>`)).toBeNull();
	});

	it("commonDirectoryPrefix handles root files, absolute POSIX paths, mixed paths, and Windows drives", () => {
		expect(commonDirectoryPrefix(["README.md", "src/a.ts", "src/b.ts"])).toBe("");
		expect(commonDirectoryPrefix(["/Users/zach/repo/src/a.ts", "/Users/zach/repo/src/sub/b.ts"])).toBe(
			"/Users/zach/repo/src",
		);
		expect(commonDirectoryPrefix(["/Users/a.ts", "Users/b.ts"])).toBe("");
		expect(commonDirectoryPrefix(["C:\\a.ts", "C:\\b.ts"])).toBe("C:/");
		expect(commonDirectoryPrefix(["packages/gui/a.ts", "packages/gui/b.ts"])).toBe("packages/gui");
	});

	it("isInlineCommitHash and parseProtocolChip classify commit hashes and agent/proc URIs", () => {
		expect(isInlineCommitHash("ad71517")).toBe(true);
		expect(isInlineCommitHash("ad71517e13")).toBe(true);
		expect(isInlineCommitHash("ad71517e13deadbeef0123456789abcdef012345")).toBe(true);
		expect(isInlineCommitHash("1234567")).toBe(false);
		expect(isInlineCommitHash("deadbeef")).toBe(false);
		expect(isInlineCommitHash("abc123")).toBe(false);
		// Reject 16-char trace IDs, 24-char ObjectIds, and 32-char MD5 hashes
		expect(isInlineCommitHash("4bf92f3577b34da6")).toBe(false);
		expect(isInlineCommitHash("507f1f77bcf86cd799439011")).toBe(false);
		expect(isInlineCommitHash("d41d8cd98f00b204e9800998ecf8427e")).toBe(false);
		expect(parseProtocolChip("agent://worker-1")).toEqual({ scheme: "agent", target: "worker-1" });
		expect(parseProtocolChip("proc://build-job/kill")).toEqual({ scheme: "proc", target: "build-job/kill" });
		expect(parseProtocolChip("https://example.com")).toBeNull();
	});

	it("CustomMessageCard recognizes and renders live-transcript and live-delegation messages", () => {
		expect(isCustomMessageCardType("live-transcript")).toBe(true);
		expect(isCustomMessageCardType("live-delegation")).toBe(true);

		const userSpoken: AgentMessage = {
			role: "custom",
			customType: "live-transcript",
			timestamp: 1000,
			display: true,
			content: "Run the test suite",
			details: "user",
		};
		const userHtml = renderToStaticMarkup(
			<I18nProvider>
				<CustomMessageCard message={userSpoken} />
			</I18nProvider>,
		);
		expect(userHtml).toContain("Run the test suite");
		expect(userHtml).toContain("justify-end");
		expect(userHtml).toContain("--omp-user-msg-border");

		const delegation: AgentMessage = {
			role: "custom",
			customType: "live-delegation",
			timestamp: 2000,
			display: true,
			content: "Fix the failing spec",
			details: {
				delegationId: "del-1",
				whileBusy: true,
				conversation: [{ role: "user", text: "Can you fix it?" }],
			},
		};
		const delHtml = renderToStaticMarkup(
			<I18nProvider>
				<CustomMessageCard message={delegation} />
			</I18nProvider>,
		);
		expect(delHtml).toContain("Fix the failing spec");
		expect(delHtml).toContain("Steered while busy");
		expect(delHtml).toContain("1 spoken turn");
		expect(delHtml).not.toContain("1 spoken turns");
	});

	it("AskRenderer displays unchosen option notes keyed by Core `name` with a not-chosen badge", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<AskRenderer
					args={{ html: "<form><label>Approach</label></form>" }}
					result={{
						content: [],
						details: {
							answers: [{ name: "approach", question: "Approach", answer: "Option A" }],
							notes: [{ name: "approach", option: "Option B", text: "Too risky\nfor now", unchosen: true }],
						},
					}}
				/>
			</I18nProvider>,
		);
		expect(html).toContain("Option B");
		expect(html).toContain("not chosen");
		expect(html).toContain("Too risky\nfor now");
	});
});
