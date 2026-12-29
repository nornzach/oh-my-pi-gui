import { describe, expect, it } from "vitest";
import { advanceStreamingReveal } from "./streaming-reveal";

describe("advanceStreamingReveal", () => {
	it("snaps immediately on tiny chunks within immediateBurstThreshold", () => {
		expect(advanceStreamingReveal("A", "ABC", 16)).toBe("ABC");
		expect(advanceStreamingReveal("", "Hello!", 16)).toBe("Hello!");
	});

	it("paces large English and CJK bursts along natural word boundaries and catches up smoothly", () => {
		const target = "正在为你分析多机架构与缓存命中率，随后输出详细的优化计划和回滚步骤。";
		let revealed = "";
		let frames = 0;
		while (revealed !== target && frames < 60) {
			const next = advanceStreamingReveal(revealed, target, 16);
			expect(next.length).toBeGreaterThan(revealed.length);
			expect(target.startsWith(next)).toBe(true);
			revealed = next;
			frames += 1;
		}
		expect(revealed).toBe(target);
		// Must take more than 1 frame (smooth) but finish well under ~25 frames (~400ms).
		expect(frames).toBeGreaterThan(1);
		expect(frames).toBeLessThan(28);
	});

	it("resets cleanly when target clears or is replaced by non-prefix text", () => {
		expect(advanceStreamingReveal("Hello world", "", 16)).toBe("");
		expect(advanceStreamingReveal("Old draft", "Completely replaced reply", 16)).toBe("Completely replaced reply");
	});
});
