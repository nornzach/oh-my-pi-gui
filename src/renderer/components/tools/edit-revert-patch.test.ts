import { describe, expect, it } from "vitest";
import type { AgentMessage } from "../../../shared/rpc-types";
import { buildPrintableHtml } from "../../lib/export-session";
import { extractTemplateVariables, substituteTemplateVariables } from "../panels/InventoryPanel";
import { buildUnifiedRevertPatch } from "./EditRenderer";

describe("buildUnifiedRevertPatch", () => {
	it("tracks cumulative line deltas across multi-hunk numbered diffs", () => {
		const diff = [
			" 1|alpha",
			"+2|inserted-1",
			"+3|inserted-2",
			" 2|beta",
			" 10|ten",
			"-11|old-eleven",
			"+13|new-eleven",
			" 12|twelve",
		].join("\n");
		const patch = buildUnifiedRevertPatch(diff, "/repo/src/app.ts", "/repo", "update");
		expect(patch).not.toBeNull();
		expect(patch).toContain("--- a/src/app.ts\n+++ b/src/app.ts\n");
		// Hunk 1: 2 old lines -> 4 new lines (+2 delta)
		expect(patch).toContain("@@ -1,2 +1,4 @@\n");
		// Hunk 2: old starts at 10, new starts at 10 + 2 = 12
		expect(patch).toContain("@@ -10,3 +12,3 @@\n");
	});

	it("handles create/delete headers, quoted paths with spaces, Windows drive casing, and body --- lines", () => {
		const createPatch = buildUnifiedRevertPatch(
			"+1|---\n+2|title: hi\n+3|---",
			"C:\\Work\\My File.md",
			"c:/work",
			"create",
		);
		expect(createPatch).toContain('--- /dev/null\n+++ "b/My File.md"\n@@ -0,0 +1,3 @@\n+---\n+title: hi\n+---\n');

		const deletePatch = buildUnifiedRevertPatch("-1|gone", "/repo/old.txt", "/repo", "delete");
		expect(deletePatch).toContain("--- a/old.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone\n");

		// Rename/move edits return null so git apply -R cannot corrupt moved files.
		expect(buildUnifiedRevertPatch("-1|a\n+1|b", "/repo/a.txt", "/repo", "update", "/repo/b.txt")).toBeNull();
	});

	it("rejects truncated or context-only diffs and emits valid 0-line hunk headers", () => {
		// Truncated previews must never synthesize a partial revert patch.
		expect(buildUnifiedRevertPatch("-1|a\n+1|b\n… (truncated)", "/repo/a.ts", "/repo", "update")).toBeNull();
		expect(buildUnifiedRevertPatch("-1|a\n+1|b\n... (truncated)", "/repo/a.ts", "/repo", "update")).toBeNull();

		// Context-only diffs have no real changes.
		expect(buildUnifiedRevertPatch(" 1|same\n 2|still same", "/repo/a.ts", "/repo", "update")).toBeNull();

		// Pure delete to empty file: newCount = 0 -> nStart = 0.
		const emptyAfterDelete = buildUnifiedRevertPatch("-1|a\n-2|b", "/repo/a.ts", "/repo", "update");
		expect(emptyAfterDelete).toContain("@@ -1,2 +0,0 @@\n-a\n-b\n");

		// Pure insert into empty file: oldCount = 0 at line 1 -> oStart = 0.
		const emptyBeforeInsert = buildUnifiedRevertPatch("+1|a\n+2|b", "/repo/a.ts", "/repo", "update");
		expect(emptyBeforeInsert).toContain("@@ -0,0 +1,2 @@\n+a\n+b\n");

		// Mid-file zero-context pure insert/delete must anchor at the preceding line, never line 0.
		const midInsert = buildUnifiedRevertPatch("+13|inserted", "/repo/a.ts", "/repo", "update");
		expect(midInsert).toContain("@@ -12,0 +13,1 @@\n+inserted\n");

		const midDelete = buildUnifiedRevertPatch("-10|removed", "/repo/a.ts", "/repo", "update");
		expect(midDelete).toContain("@@ -10,1 +9,0 @@\n-removed\n");
	});
});

describe("template variable substitution", () => {
	it("performs single-pass replacement without $& corruption, $10 collisions, or nested expansion", () => {
		const body = "First: $1, Ten: $10, Named: {{first}} / {{second}}";
		expect(extractTemplateVariables(body)).toEqual(["first", "second", "$1"]);
		const rendered = substituteTemplateVariables(body, {
			$1: "price $& {{second}}",
			first: "{{second}}",
			second: "SAFE",
		});
		expect(rendered).toBe("First: price $& {{second}}, Ten: $10, Named: {{second}} / SAFE");
	});
});

describe("buildPrintableHtml", () => {
	it("renders each message in its own turn section without repeated transcript headings or break-inside clipping", () => {
		const messages: AgentMessage[] = [
			{ role: "user", content: "Question 1", timestamp: 1 },
			{ role: "assistant", content: [{ type: "text", text: "Answer 1" }], timestamp: 2 },
			{
				role: "bashExecution",
				command: "ls",
				output: "file.txt",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 3,
			},
			{
				role: "pythonExecution",
				code: "print(1)",
				output: "1",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 4,
			},
		];
		const html = buildPrintableHtml("My <Session>", messages, { includeTools: false });
		expect(html).toContain("<title>My &lt;Session&gt;</title>");
		expect(html.match(/<section class="turn">/g)).toHaveLength(2);
		expect(html).not.toContain("Session Transcript");
		expect(html).not.toContain("break-inside: avoid");
	});
});
