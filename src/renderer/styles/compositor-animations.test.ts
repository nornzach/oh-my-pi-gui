import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const STYLES_DIR = dirname(fileURLToPath(import.meta.url));
const GLOBAL_CSS = readFileSync(join(STYLES_DIR, "global.css"), "utf8");
const COMPONENTS_CSS = readFileSync(join(STYLES_DIR, "components.css"), "utf8");
const ALL_CSS = `${GLOBAL_CSS}\n${COMPONENTS_CSS}`;

describe("compositor-only working indicators (#120)", () => {
	it("never registers or animates @property --omp-loading-angle", () => {
		expect(ALL_CSS).not.toContain("@property --omp-loading-angle");
		expect(ALL_CSS).not.toContain("--omp-loading-angle");
	});

	it("never animates background-position inside @keyframes", () => {
		const keyframeBlocks = ALL_CSS.match(/@keyframes\s+[^{]+\{[\s\S]*?\n\}/g) ?? [];
		expect(keyframeBlocks.length).toBeGreaterThan(0);
		for (const block of keyframeBlocks) {
			expect(block).not.toMatch(/\bbackground-position\b/);
		}
	});

	it("rotates orbiting indicators via compositor transform", () => {
		expect(COMPONENTS_CSS).toMatch(/@keyframes\s+omp-loading-orbit\s*\{[\s\S]*?transform:\s*rotate\(360deg\)/);
	});

	it("pulses the working composer border via compositor opacity instead of a masked conic gradient", () => {
		const composerRule = COMPONENTS_CSS.match(/\.omp-composer-box::after\s*\{[\s\S]*?\}/)?.[0] ?? "";
		expect(composerRule).not.toBe("");
		expect(composerRule).not.toContain("conic-gradient");
		expect(composerRule).not.toContain("mask-composite");
		expect(COMPONENTS_CSS).toMatch(/@keyframes\s+omp-working-border-pulse\s*\{[\s\S]*?opacity:/);
	});

	it("avoids backdrop-filter blur over the live-streaming transcript edge", () => {
		const edgeRule =
			COMPONENTS_CSS.match(/\.omp-transcript-editorial\[data-composer-edge\]::before\s*\{[\s\S]*?\}/)?.[0] ?? "";
		expect(edgeRule).not.toBe("");
		expect(edgeRule).not.toContain("backdrop-filter");
		expect(edgeRule).not.toContain("var(--omp-bg)");
		expect(edgeRule).toContain("var(--omp-bg-primary)");
	});

	it("disables remaining backdrop-filter blurs under software rendering", () => {
		expect(COMPONENTS_CSS).toContain('[data-software-rendering="true"]');
	});

	it("pauses all CSS animations (including Tailwind utilities) when the window is hidden", () => {
		expect(GLOBAL_CSS).toContain(':root[data-window-hidden="true"] *');
		expect(GLOBAL_CSS).toContain("animation-play-state: paused !important;");
	});
});
