import { describe, expect, it } from "vitest";
import {
	isHiddenBotStubMessage,
	isInternalScheduledPromptMessage,
	isScheduledTaskHarnessPrompt,
	summarizeBotMessagePreview,
} from "./bot-message-preview";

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

	it("hides internal scheduled routine, webhook, file-watch, check-back, and external scheduled-task harness prompts", () => {
		// Bot user-role internal triggers by source
		expect(
			isInternalScheduledPromptMessage({
				role: "user",
				source: "routine",
				content: "Run hourly check",
			}),
		).toBe(true);
		expect(
			isHiddenBotStubMessage({
				role: "user",
				source: "routine",
				content: "[Scheduled Routine: ClickHouse]\nOne of your scheduled routines is firing right now.",
			}),
		).toBe(true);
		expect(
			summarizeBotMessagePreview({
				role: "user",
				source: "routine",
				content: "[Scheduled Routine: ClickHouse]\nOne of your scheduled routines is firing right now.",
			}),
		).toBeNull();

		// Assistant reply for a routine remains visible!
		expect(
			isHiddenBotStubMessage({
				role: "assistant",
				source: "routine",
				content: "ClickHouse hourly report: all clear.",
			}),
		).toBe(false);

		// Legacy rows without source column still detected via exact wrapper headers
		expect(
			isHiddenBotStubMessage({
				role: "user",
				content:
					"[Scheduled Routine: ClickHouse 日志每小时巡检]\nOne of your scheduled routines is firing right now.\nCarry out the instruction below directly.",
			}),
		).toBe(true);
		expect(
			isHiddenBotStubMessage({
				role: "user",
				content:
					'[Inbound Webhook: GitHub]\nCheck PR\n<untrusted-webhook-payload nonce="abc">payload</untrusted-webhook-payload>',
			}),
		).toBe(true);
		expect(
			isHiddenBotStubMessage({
				role: "user",
				content: "[File Watch Trigger: Repo]\nLint\n\nChanged files:\n- src/index.ts",
			}),
		).toBe(true);
		expect(isHiddenBotStubMessage({ role: "user", content: "[Check-back Reminder]\nFollow up on PR" })).toBe(true);

		// Ordinary human chat messages remain untouched
		expect(isHiddenBotStubMessage({ role: "user", source: "chat", content: "Check ClickHouse logs" })).toBe(false);
		expect(isHiddenBotStubMessage({ role: "user", content: "Check ClickHouse logs" })).toBe(false);

		// External Scheduled Tasks (run.md & run-round.md)
		expect(
			isScheduledTaskHarnessPrompt(
				"This is a scheduled run of an omp task. Nobody is watching it: do not ask questions.\n\n# Task: Nightly audit\n\nCheck logs\n\n## Finishing a round\nEnd each round by calling the `task_report` tool",
			),
		).toBe(true);
		expect(
			isScheduledTaskHarnessPrompt(
				"Round 2 of this scheduled run.\n\nThe task is not finished yet.\n\nEnd the round by calling `task_report`; it replaces your last report, so cover the whole run so far.",
			),
		).toBe(true);
		expect(isScheduledTaskHarnessPrompt("Please inspect the scheduled run output for me.")).toBe(false);
	});

	it("hides unified silent sentinels including NO_OP and markdown/punctuation wrappers (P1-68)", () => {
		for (const content of ["[HEARTBEAT_OK]", "[NOOP]", "[NO_OP]", "[PASS]", "`[HEARTBEAT_OK]`", "**[NO_OP]**!"]) {
			expect(isHiddenBotStubMessage({ role: "assistant", content }), content).toBe(true);
			expect(summarizeBotMessagePreview({ role: "assistant", content }), content).toBeNull();
		}
		expect(isHiddenBotStubMessage({ role: "assistant", content: "[NO_OP] real update" })).toBe(false);
	});
});
