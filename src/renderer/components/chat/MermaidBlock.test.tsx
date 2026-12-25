import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { sanitizeSvg } from "./MermaidBlock";

const { DOMParser } = parseHTML("<html><body></body></html>");

class MockXMLSerializer {
	serializeToString(node: { outerHTML?: string; toString(): string }): string {
		return node.outerHTML ?? node.toString();
	}
}

Object.assign(globalThis as Record<string, unknown>, {
	DOMParser,
	XMLSerializer: MockXMLSerializer,
	NodeFilter: { SHOW_ELEMENT: 1 },
});

describe("MermaidBlock sanitizeSvg", () => {
	it("strips script/iframe elements, inline event handlers, and obfuscated javascript/vbscript/data URIs", () => {
		const raw = [
			'<svg viewBox="0 0 120 60" onload="alert(1)">',
			"<script>alert(2)</script>",
			'<a href="  java\tscript:alert(3)"><text>click</text></a>',
			'<a xlink:href="data:text/html,<script>x</script>"><text>data</text></a>',
			'<a href="vbscript:msgbox(1)"><text>vb</text></a>',
			'<use xlink:href="#safe-internal-ref" onclick="evil()" />',
			"</svg>",
		].join("");

		const clean = sanitizeSvg(raw);
		expect(clean).not.toContain("<script");
		expect(clean).not.toContain("onload");
		expect(clean).not.toContain("onclick");
		expect(clean).not.toContain("javascript:");
		expect(clean).not.toContain("vbscript:");
		expect(clean).not.toContain("data:text/html");
		expect(clean).toContain("#safe-internal-ref");
		expect(clean).toContain('width="120"');
		expect(clean).toContain('height="60"');
	});
});
