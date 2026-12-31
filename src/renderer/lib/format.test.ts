/**
 * Contract test for the tool-result unwrapper (TUI-parity P0.1/P0.2). The same
 * tool result reaches renderers as a live `AgentToolResult` envelope
 * `{content:[{type:"text",text}], details:{…}}` or as hydrated history (same
 * envelope, details now preserved). Renderers must see body text + structured
 * details — never the raw JSON of the envelope itself.
 */

import { describe, expect, it } from "vitest";
import {
	extractAudioContent,
	extractImageDataUrl,
	extractImageDataUrls,
	extractVideoReference,
	formatBytes,
	formatClock,
	formatDuration,
	formatShortClock,
	formatTokens,
	resultDetails,
	resultText,
	sanitizeToolText,
	svgMarkupToDataUrl,
} from "./format";

describe("formatShortClock", () => {
	it("keeps timeline labels to hour and minute", () => {
		const label = formatShortClock("2026-08-08T10:42:37+08:00");
		expect(label).toMatch(/^\d{2}:\d{2}$/);
		expect(label).not.toContain("2026");
	});
});

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Long durations (Usage reset countdowns, job and goal timers) read in the two
// largest units, rounded down like the CLI's "5d2h", not "7328m 42s" (#26).
describe("formatDuration", () => {
	it("shows a multi-day countdown as days and hours, rounded down", () => {
		expect(formatDuration(7328 * MINUTE + 42 * SECOND)).toBe("5d 2h");
	});

	it("shows hours and minutes between an hour and a day", () => {
		expect(formatDuration(2 * HOUR + 30 * MINUTE + 59 * SECOND)).toBe("2h 30m");
	});

	it("drops a zero minor unit", () => {
		expect(formatDuration(3 * DAY + 20 * MINUTE)).toBe("3d");
		expect(formatDuration(2 * HOUR + 40 * SECOND)).toBe("2h");
	});

	it("carries a rounded 60th second into the next unit", () => {
		expect(formatDuration(HOUR - 400)).toBe("1h");
		expect(formatDuration(2 * MINUTE - 400)).toBe("2m 0s");
	});

	it("keeps minutes and seconds under an hour", () => {
		expect(formatDuration(59 * MINUTE + 15 * SECOND)).toBe("59m 15s");
	});
});

const liveEnvelope = {
	content: [
		{ type: "text", text: "hello output" },
		{ type: "image", data: "base64…", mimeType: "image/png" },
	],
	details: { exitCode: 0, diff: "@@ -1 +1 @@", phases: [{ name: "p" }] },
};

describe("resultText envelope unwrap", () => {
	it("unwraps the live {content,details} envelope to body text, not JSON", () => {
		expect(resultText(liveEnvelope)).toBe("hello output");
		expect(resultText(liveEnvelope)).not.toContain('"details"');
	});

	it("skips non-text content blocks (image) instead of JSON-stringifying them", () => {
		expect(
			resultText({
				content: [
					{ type: "image", data: "x" },
					{ type: "text", text: "cap" },
				],
			}),
		).toBe("cap");
	});

	it("handles a bare hydrated content array", () => {
		expect(
			resultText([
				{ type: "text", text: "a" },
				{ type: "text", text: "b" },
			]),
		).toBe("a\nb");
	});

	it("still handles plain strings / stdout envelopes", () => {
		expect(resultText("plain")).toBe("plain");
		expect(resultText({ stdout: "out", stderr: "err" })).toBe("out\nerr");
	});
});

describe("resultDetails", () => {
	it("returns the details object from a live envelope", () => {
		expect(resultDetails(liveEnvelope)).toEqual({ exitCode: 0, diff: "@@ -1 +1 @@", phases: [{ name: "p" }] });
	});

	it("returns undefined for a bare content array or non-object", () => {
		expect(resultDetails([{ type: "text", text: "a" }])).toBeUndefined();
		expect(resultDetails("str")).toBeUndefined();
		expect(resultDetails(null)).toBeUndefined();
	});
});

describe("image result extraction", () => {
	it("collects multi-image result details without widening the legacy single-image lookup", () => {
		const result = {
			content: [{ type: "text", text: "output" }],
			details: {
				images: [
					{ type: "image", data: "first", mimeType: "image/png" },
					{ type: "image", data: "second", mimeType: "image/jpeg" },
				],
			},
		};

		expect(extractImageDataUrls(result)).toEqual(["data:image/png;base64,first", "data:image/jpeg;base64,second"]);
		expect(extractImageDataUrl(result)).toBeNull();
	});

	it("reads saved generate_image and generate_media untagged {data, mimeType} pairs as pictures", () => {
		// Not content blocks — saved `generate_image` / `generate_media` sessions report
		// the raw bytes under `details.images`, so a renderer that only understands
		// `{type: "image"}` shows no preview.
		const result = {
			content: [{ type: "text", text: "Provider: openai\nModel: gpt-image-1\nGenerated 2 image(s):" }],
			details: {
				provider: "openai",
				imageCount: 2,
				imagePaths: ["/tmp/omp-image-1.png", "/tmp/omp-image-2.jpg"],
				images: [
					{ data: "first", mimeType: "image/png" },
					{ data: "second", mimeType: "image/jpeg" },
				],
			},
		};

		expect(extractImageDataUrls(result)).toEqual(["data:image/png;base64,first", "data:image/jpeg;base64,second"]);
	});
});

describe("sanitizeToolText", () => {
	it("strips ANSI SGR color codes down to visible text", () => {
		expect(sanitizeToolText("\x1b[31mred\x1b[0m plain")).toBe("red plain");
	});

	it("expands tabs to four spaces so they never punch holes in the layout", () => {
		expect(sanitizeToolText("a\tb")).toBe("a    b");
	});

	it("strips an OSC-8 hyperlink escape but keeps its anchor text", () => {
		expect(sanitizeToolText("\x1b]8;;https://example.com\x07link\x1b]8;;\x07")).toBe("link");
	});

	it("handles color and tabs together", () => {
		expect(sanitizeToolText("\x1b[1m\x1b[32mgreen\ttab\x1b[0m")).toBe("green    tab");
	});
});

describe("non-finite number guards", () => {
	it("guards formatTokens, formatBytes, and formatClock against NaN and Infinity", () => {
		expect(formatTokens(Number.NaN)).toBe("–");
		expect(formatTokens(Number.POSITIVE_INFINITY)).toBe("–");
		expect(formatTokens(Number.NEGATIVE_INFINITY)).toBe("–");
		expect(formatTokens(12_300)).toBe("12.3k");
		expect(formatTokens(1_500_000)).toBe("1.5M");
		expect(formatBytes(Number.NaN)).toBe("0 B");
		expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
		expect(formatBytes(-5)).toBe("0 B");
		expect(formatClock(Number.NaN)).toBe("");
		expect(formatClock(Number.POSITIVE_INFINITY)).toBe("");
	});
});

describe("audio/video extraction and script-safe SVG preview", () => {
	it("extracts inline audio and video reference blocks from tool envelopes", () => {
		expect(
			extractAudioContent({
				content: [
					{ type: "text", text: "Read audio file" },
					{ type: "audio", data: "UklGRg==", mimeType: "audio/wav" },
				],
			}),
		).toEqual({ data: "UklGRg==", mimeType: "audio/wav" });

		expect(
			extractVideoReference({
				content: [
					{
						type: "video",
						videoId: "vid-1",
						sourcePath: "/tmp/demo.mov",
						mimeType: "video/quicktime",
						metadata: { durationSeconds: 4.5, fileSize: 1024, width: 1280, height: 720 },
						preview: { type: "image", data: "AAAA", mimeType: "image/jpeg" },
					},
				],
			}),
		).toEqual({
			videoId: "vid-1",
			sourcePath: "/tmp/demo.mov",
			mimeType: "video/quicktime",
			byteSize: 1024,
			durationSeconds: 4.5,
			width: 1280,
			height: 720,
			previewDataUrl: "data:image/jpeg;base64,AAAA",
		});
	});

	it("sanitizes SVG markup without corrupting text nodes/comments and rejects trailing garbage", () => {
		expect(svgMarkupToDataUrl("<svg><rect width='10' height='10'")).toBeNull();
		expect(svgMarkupToDataUrl("<svg><rect/></svg> trailing prose")).toBeNull();
		const url = svgMarkupToDataUrl(
			'<svg viewBox="0 0 100 30" data-xmlns="fake" onload="alert(1)"><!-- one=1 --><scr<script/>ipt>alert(2)</script><foreignObject width="10"/><a href="&#106;avascript:alert(3)"><text x="5" y="20">only = 1 once="yes"</text></a></svg>',
		);
		expect(url).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
		const decoded = decodeURIComponent(url!.slice("data:image/svg+xml;charset=utf-8,".length));
		expect(decoded).toContain('xmlns="http://www.w3.org/2000/svg"');
		expect(decoded).toContain('<text x="5" y="20">only = 1 once="yes"</text>');
		expect(decoded).toContain("<!-- one=1 -->");
		expect(decoded).not.toContain("<script");
		expect(decoded).not.toContain("<foreignObject");
		expect(decoded).not.toContain("onload=");
		expect(decoded).not.toContain("javascript:");
	});
});
