import { describe, expect, it } from "vitest";
import { isHiddenBotStubMessage, summarizeBotMessagePreview } from "./bot-message-preview";

describe("bot-message-preview", () => {
	it("treats punctuation-only assistant/bot stubs without cards or attachments as hidden", () => {
		expect(isHiddenBotStubMessage({ role: "assistant", content: "..." })).toBe(true);
		expect(isHiddenBotStubMessage({ senderKind: "bot", content: "  。！？ " })).toBe(true);
		expect(isHiddenBotStubMessage({ role: "assistant", content: "" })).toBe(true);
		expect(isHiddenBotStubMessage({ role: "user", content: "..." })).toBe(false);
		expect(
			isHiddenBotStubMessage({
				role: "assistant",
				content: "",
				viewCard: { id: "c1", kind: "metrics", title: "CPU", data: {} },
			}),
		).toBe(false);
	});

	it("summarizes markdown text, viewCard-only, and attachment-only replies", () => {
		expect(summarizeBotMessagePreview({ role: "assistant", content: "**Deploy** [done](https://x)" })).toBe(
			"Deploy done",
		);
		expect(
			summarizeBotMessagePreview({
				role: "assistant",
				content: "",
				viewCard: { id: "c1", kind: "connectors", title: "Installed Plugins", data: {} },
			}),
		).toBe("Installed Plugins");
		expect(
			summarizeBotMessagePreview({
				role: "assistant",
				content: "",
				viewCard: { id: "c2", kind: "table", data: {} },
			}),
		).toBe("[table]");
		expect(
			summarizeBotMessagePreview({
				senderKind: "bot",
				content: "",
				attachments: [
					{ id: "a1", kind: "image", name: "screen.png", mimeType: "image/png", size: 10 },
					{ id: "a2", kind: "file", name: "report.pdf", mimeType: "application/pdf", size: 20 },
				],
			}),
		).toBe("[screen.png +1]");
		expect(summarizeBotMessagePreview({ role: "assistant", content: "…" })).toBeNull();
		expect(
			summarizeBotMessagePreview({
				role: "assistant",
				content: "Updated `foo_bar_baz` and my_snake_var with _italic_ and __bold__",
			}),
		).toBe("Updated foo_bar_baz and my_snake_var with italic and bold");
	});
});
