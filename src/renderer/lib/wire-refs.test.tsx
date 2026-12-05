import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "./i18n";
import { MarkdownRenderer } from "./markdown";
import { parseWireRefId } from "./wire-refs";

const renderMd = (content: string) =>
	renderToStaticMarkup(
		<I18nProvider>
			<MarkdownRenderer content={content} />
		</I18nProvider>,
	);

describe("wire-refs markdown rendering", () => {
	it("parses valid wire reference IDs and rejects invalid ones", () => {
		expect(parseWireRefId("IMG1")).toEqual({ kind: "IMG", n: 1 });
		expect(parseWireRefId("VID12")).toEqual({ kind: "VID", n: 12 });
		expect(parseWireRefId("ATT3")).toEqual({ kind: "ATT", n: 3 });
		expect(parseWireRefId("MDL2")).toEqual({ kind: "MDL", n: 2 });
		expect(parseWireRefId("SEC1")).toEqual({ kind: "SEC", n: 1 });
		expect(parseWireRefId("IMG0")).toBeNull();
		expect(parseWireRefId("FOO1")).toBeNull();
		expect(parseWireRefId("IMG1abc")).toBeNull();
	});

	it("renders bare wire references as inline chips instead of KaTeX math", () => {
		const html = renderMd("Inspect $$IMG1$$ with $$MDL2$$ and hide $$SEC1$$, while math $$x^2 + 1$$ stays math.");
		expect(html).toContain('data-wire-ref-chip="IMG1"');
		expect(html).toContain('data-wire-ref-chip="MDL2"');
		expect(html).toContain('data-wire-ref-chip="SEC1"');
		expect(html).toContain("katex");
	});

	it("leaves wire references literal inside inline code and fenced code blocks", () => {
		const html = renderMd("Inline `$$IMG1$$` and:\n\n```text\n$$SEC2$$\n```");
		expect(html).not.toContain('data-wire-ref-chip="IMG1"');
		expect(html).not.toContain('data-wire-ref-chip="SEC2"');
		expect(html).toContain("$$IMG1$$");
		expect(html).toContain("$$SEC2$$");
	});

	it("does not allow raw model HTML to forge data-omp-wire-ref spans", () => {
		const html = renderMd('<span data-omp-wire-ref="IMG1">spoofed</span>');
		expect(html).not.toContain('data-wire-ref-chip="IMG1"');
		expect(html).toContain("spoofed");
	});
});
