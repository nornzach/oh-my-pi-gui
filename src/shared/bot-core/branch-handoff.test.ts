import { describe, expect, it } from "vitest";
import { BRANCH_NOTE, buildBranchHandoffPacket, sanitizeBranchTitle } from "./branch-handoff";

describe("branch-handoff helpers", () => {
	it("sanitizeBranchTitle strips markdown syntax and truncates cleanly", () => {
		expect(sanitizeBranchTitle("  ```ts\nconst x = 1\n```  Refactor `auth` flow  ")).toBe("Refactor auth flow");
		expect(sanitizeBranchTitle("", "Branch 1")).toBe("Branch 1");
		const longTitle = sanitizeBranchTitle("Investigate why ClickHouse replication lag spiked during peak traffic");
		expect(longTitle.length).toBeLessThanOrEqual(32);
		expect(longTitle.endsWith("…")).toBe(true);
	});

	it("buildBranchHandoffPacket includes BRANCH_NOTE, redacts secrets, and keeps newest turns within 32k budget", () => {
		const packet = buildBranchHandoffPacket(
			[
				{ role: "user", content: "Oldest turn ".repeat(400), createdAt: 1 },
				{ role: "assistant", content: "Middle turn with sk-ant-api03-abcdef1234567890abcdef", createdAt: 2 },
				{ role: "user", content: "Branch right here and test the aggressive cache eviction", createdAt: 3 },
			],
			{ botName: "Chief", branchTitle: "Aggressive cache", maxChars: 2400 },
		);

		expect(packet).toContain(BRANCH_NOTE);
		expect(packet).toContain("Branch right here and test the aggressive cache eviction");
		expect(packet).not.toContain("sk-ant-api03-abcdef1234567890abcdef");
		expect(packet.length).toBeLessThanOrEqual(2400);
	});
});
