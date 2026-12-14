import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isApprovalRequest } from "../shared/approval-prompt";
import { CustomMessageCard, isCustomMessageCardType } from "./components/chat/CustomMessageCard";
import { schemaOptionText, settingTranslation } from "./components/settings/schema-localization";
import { EvalRenderer } from "./components/tools/EvalRenderer";
import { editArgumentPaths, editArgumentSummary } from "./components/tools/edit-args";
import { TaskRenderer } from "./components/tools/TaskRenderer";
import { I18nProvider } from "./lib/i18n";

describe("Core 19.6.1 compatibility", () => {
	it("extracts paths from sloppy edit @@:open <path> headers (A3)", () => {
		const args = {
			input: "@@:open src/utils/helper.ts\n@@\n-const a = 1;\n+const a = 2;\n",
		};
		expect(editArgumentPaths(args)).toEqual(["src/utils/helper.ts"]);
		expect(editArgumentSummary(args)).toBe("src/utils/helper.ts");
	});

	it("recognizes explicit approval: true flag on select UI requests regardless of label text (A8)", () => {
		expect(
			isApprovalRequest({
				type: "extension_ui_request",
				id: "req-1",
				method: "select",
				title: "Approve sensitive operation?",
				options: ["Proceed", "Abort"],
				approval: true,
			}),
		).toBe(true);
	});

	it("localizes all 19.6.1 settings and option labels across zh, ko, ru, and th (B10)", () => {
		const newPaths = [
			"display.usage.enabled",
			"display.usage.items",
			"providers.anthropic.dumpRefusals",
			"providers.webSearchProviderChoice",
		];
		const newOptions = [
			"persistent",
			"Sustained reasoning for long-running tasks",
			"Turn time",
			"Request TTFT",
			"Request speed",
			"Request cost",
		];
		for (const lang of ["zh", "ko", "ru", "th"] as const) {
			for (const path of newPaths) {
				const tr = settingTranslation(lang, path);
				expect(tr?.label, `${lang} missing label for ${path}`).toBeTruthy();
				expect(tr?.description, `${lang} missing description for ${path}`).toBeTruthy();
			}
			for (const opt of newOptions) {
				const translated = schemaOptionText(lang, opt);
				expect(translated, `${lang} untranslated option ${opt}`).not.toBe(opt);
			}
		}
	});

	it("renders dedicated /tan dispatch card, TaskRenderer shared context header, and EvalRenderer helper calls (B11)", () => {
		expect(isCustomMessageCardType("background-tan-dispatch")).toBe(true);
		const tanHtml = renderToStaticMarkup(
			<I18nProvider>
				<CustomMessageCard
					message={{
						role: "custom",
						customType: "background-tan-dispatch",
						display: true,
						content: "Investigate flaky retry",
						details: { jobId: "job-1", agentId: "FlakyRetry", work: "Investigate flaky retry" },
					}}
				/>
			</I18nProvider>,
		);
		expect(tanHtml).toContain("FlakyRetry");
		expect(tanHtml).toContain("Investigate flaky retry");

		const taskHtml = renderToStaticMarkup(
			<I18nProvider>
				<TaskRenderer
					args={{ agent: "explore", context: "Shared repo context for all workers", task: "Check auth" }}
					result={null}
				/>
			</I18nProvider>,
		);
		expect(taskHtml).toContain("Shared context");
		expect(taskHtml).toContain("Shared repo context for all workers");

		const evalHtml = renderToStaticMarkup(
			<I18nProvider>
				<EvalRenderer
					args={{ code: "read('README.md')", language: "js" }}
					result={{
						content: [{ type: "text", text: "ok" }],
						details: {
							cells: [
								{
									index: 0,
									code: "read('README.md')",
									output: "ok",
									status: "complete",
									statusEvents: [
										{ op: "phase", title: "Inspect docs" },
										{ op: "read", path: "README.md", chars: 1200 },
									],
									statusEventsElided: 2,
								},
							],
						},
					}}
				/>
			</I18nProvider>,
		);
		expect(evalHtml).toContain("Helper calls (4)");
		expect(evalHtml).toContain("Inspect docs");
		expect(evalHtml).toContain("README.md");
	});
});
