import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "./i18n";
import { looksLikeFilePath, parseFileTarget } from "./link-targets";
import { MarkdownRenderer } from "./markdown";
import {
	parseDirectiveSegments,
	parseStatTiles,
	parseStepItems,
	parseTreeNodes,
	splitDiffFenceSections,
} from "./markdown-directives";
import { segmentStreamingMarkdown } from "./streaming-markdown";

function renderMd(content: string): string {
	return renderToStaticMarkup(
		<I18nProvider>
			<MarkdownRenderer content={content} />
		</I18nProvider>,
	);
}

describe("markdown directives parser", () => {
	it("parses callouts, aliases, details, and GitHub alerts while ignoring fenced code", () => {
		const md = [
			"Before",
			"",
			":::info Heads up",
			"Body with `code`.",
			":::",
			"",
			"```markdown",
			":::warning Not a directive",
			":::",
			"```",
			"",
			"> [!TIP] Fast path",
			"> Use cached results.",
		].join("\n");

		const segments = parseDirectiveSegments(md);
		expect(segments.map(s => (s.type === "directive" ? `${s.name}:${s.title}` : "markdown"))).toEqual([
			"markdown",
			"note:Heads up",
			"markdown",
			"tip:Fast path",
		]);
		const fencedChunk = segments[2];
		expect(fencedChunk?.type === "markdown" && fencedChunk.content.includes(":::warning Not a directive")).toBe(true);
	});

	it("parses nested Pandoc tabs and implicit sibling tab/card groups", () => {
		const explicit = [
			"::::tabs",
			":::tab TS",
			"```ts",
			"const x = 1;",
			"```",
			":::",
			":::tab Py",
			"```py",
			"x = 1",
			"```",
			":::",
			"::::",
		].join("\n");
		const parsed = parseDirectiveSegments(explicit);
		expect(parsed).toHaveLength(1);
		expect(parsed[0]?.type).toBe("directive");
		if (parsed[0]?.type === "directive") {
			expect(parsed[0].name).toBe("tabs");
			expect(parsed[0].members?.map(m => m.title)).toEqual(["TS", "Py"]);
		}

		const implicit = [":::card Alpha", "One", ":::", "", ":::card Beta", "Two", ":::"].join("\n");
		const grouped = parseDirectiveSegments(implicit);
		expect(grouped).toHaveLength(1);
		if (grouped[0]?.type === "directive") {
			expect(grouped[0].name).toBe("cards");
			expect(grouped[0].members?.map(m => m.title)).toEqual(["Alpha", "Beta"]);
		}
	});

	it("parses steps, stats with deltas, tree nodes, and multi-file diff fences", () => {
		expect(parseStepItems("- ✓ Built bundle\n- ✗ Lint failed\n- ○ Pending")).toEqual([
			{ status: "done", content: "Built bundle" },
			{ status: "failed", content: "Lint failed" },
			{ status: "pending", content: "Pending" },
		]);

		expect(parseStatTiles("- 100ms → 50ms · p99 latency\n- 42 · files")).toEqual([
			{ value: "100ms → 50ms", before: "100ms", after: "50ms", deltaPct: -50, label: "p99 latency" },
			{ value: "42", label: "files" },
		]);

		const tree = parseTreeNodes("- src/\n  - index.ts\n  - utils/\n    - math.ts");
		expect(tree).toHaveLength(1);
		expect(tree[0]?.isDirectory).toBe(true);
		expect(tree[0]?.children.map(c => [c.label, c.isDirectory])).toEqual([
			["index.ts", false],
			["utils/", true],
		]);

		const sections = splitDiffFenceSections("@@ -1,1 +1,1 @@\n-old\n+new", "src/app.ts");
		expect(sections).toEqual([{ path: "src/app.ts", diff: "@@ -1,1 +1,1 @@\n-old\n+new" }]);
	});

	it("supports comma-separated line lists and line ranges in file targets", () => {
		expect(parseFileTarget("src/foo.ts:108,234")).toEqual({ path: "src/foo.ts", line: 108 });
		expect(parseFileTarget("src/foo.ts:10-20")).toEqual({ path: "src/foo.ts", line: 10 });
		expect(parseFileTarget("src/foo.ts:10-15,20,30–35")).toEqual({ path: "src/foo.ts", line: 10 });
		expect(looksLikeFilePath("src/foo.ts:108,234")).toBe(true);
		expect(looksLikeFilePath("src/foo.ts:10-20")).toBe(true);
	});

	it("keeps multi-paragraph open directives together during streaming segmentation", () => {
		const open = ":::note Title\nFirst paragraph\n\nSecond paragraph";
		const openSegs = segmentStreamingMarkdown(open);
		expect(openSegs.blocks).toHaveLength(0);
		expect(openSegs.tail).toBe(open);

		const closed = `${open}\n:::\n`;
		const closedSegs = segmentStreamingMarkdown(closed);
		expect(closedSegs.blocks).toHaveLength(1);
		expect(closedSegs.blocks[0]?.content).toBe(closed);
		expect(closedSegs.tail).toBe("");
	});

	it("handles CRLF directives and bounds pathological nesting depth", () => {
		const crlf = ":::warning Win\r\nLine 1\r\n\r\nLine 2\r\n:::\r\n";
		const segments = parseDirectiveSegments(crlf);
		expect(segments).toHaveLength(1);
		expect(segments[0]?.type).toBe("directive");
		if (segments[0]?.type === "directive") {
			expect(segments[0].closed).toBe(true);
			expect(segments[0].title).toBe("Win");
		}
		expect(segmentStreamingMarkdown(crlf).blocks).toHaveLength(1);

		const pathological = `${":::tabs\n".repeat(200)}body\n${":::\n".repeat(200)}`;
		expect(() => parseDirectiveSegments(pathological)).not.toThrow();
	});

	it("preserves sub-bullets & fences in steps, strips inline md in stats/tree, and keeps implicit tab groups together while streaming", () => {
		const steps = parseStepItems("- ✓ Build\n  - compile TS\n  ```sh\n  - flag\n  ```\n- ○ Deploy");
		expect(steps).toHaveLength(2);
		expect(steps[0]?.content).toContain("compile TS");
		expect(steps[0]?.content).toContain("- flag");

		const stats = parseStatTiles("- `100ms` → `50ms` · **p99**");
		expect(stats[0]?.deltaPct).toBe(-50);

		const tree = parseTreeNodes("- `src/`\n  - `app.ts`");
		expect(tree[0]?.isDirectory).toBe(true);

		const streamingTabs = ":::tab A\nOne\n:::\n\n:::tab B\nTwo\n:::\n\nAfter\n\n";
		const segs = segmentStreamingMarkdown(streamingTabs);
		expect(segs.blocks[0]?.content).toContain(":::tab A");
		expect(segs.blocks[0]?.content).toContain(":::tab B");
	});
});

describe("MarkdownRenderer rich blocks, diff fences, and inline tags", () => {
	it("renders callouts, details, tabs, steps, stats, tree, diff fences, and [INFERENCE] pills", () => {
		const md = [
			"This is an [INFERENCE] from logs, and [INFERENCE](https://example.com) stays a link.",
			"",
			":::warning Watch out",
			"Check the timeout.",
			":::",
			"",
			":::details Raw log",
			"Hidden line",
			":::",
			"",
			"::::tabs",
			":::tab First",
			"Alpha body",
			":::",
			":::tab Second",
			"Beta body",
			":::",
			"::::",
			"",
			":::steps",
			"- ✓ Verified tests",
			":::",
			"",
			":::stats",
			"- 100ms → 50ms · p99",
			":::",
			"",
			":::tree",
			"- src/",
			"  - app.ts",
			":::",
			"",
			"```diff src/demo.ts",
			"@@ -1,1 +1,1 @@",
			"-const a = 1;",
			"+const a = 2;",
			"```",
		].join("\n");

		const html = renderMd(md);

		// Inline [INFERENCE] pill rendered outside links, link stays an anchor.
		expect(html).toContain('data-omp-inline-tag="inference"');
		expect(html).toContain('href="https://example.com"');

		// Callout, details, tabs, steps, stats, tree directives rendered.
		expect(html).toContain('data-omp-directive="warning"');
		expect(html).toContain("Watch out");
		expect(html).toContain('data-omp-directive="details"');
		expect(html).toContain("Raw log");
		expect(html).not.toContain("Hidden line");
		expect(html).toContain('data-omp-directive="tabs"');
		expect(html).toContain("Alpha body");
		expect(html).toContain('data-omp-directive="steps"');
		expect(html).toContain("Verified tests");
		expect(html).toContain('data-omp-directive="stats"');
		expect(html).toContain("−50%");
		expect(html).toContain('data-omp-directive="tree"');
		expect(html).toContain("app.ts");

		// Diff fence renders through DiffFenceBlock with filename header.
		expect(html).toContain('data-omp-diff-fence="true"');
		expect(html).toContain("src/demo.ts");
	});

	it("strips forged raw HTML data-omp-inline-tag attributes via rehypeSanitize", () => {
		const html = renderMd('<span data-omp-inline-tag="inference">forged</span>');
		expect(html).not.toContain("data-omp-inline-tag");
	});
});
