import { describe, expect, it } from "vitest";
import {
	defaultChiefWelcomeMessage,
	findPresetById,
	getPresetById,
	isDefaultChiefWelcomeMessage,
	localizeDefaultChiefPreview,
} from "./bot-presets";

describe("bot-presets findPresetById (P2-29)", () => {
	it("returns the matching preset for known IDs (case/whitespace insensitive) and undefined for unknown or empty IDs", () => {
		expect(findPresetById("researcher")?.id).toBe("researcher");
		expect(findPresetById("  PROTOTYPER ")?.id).toBe("prototyper");
		expect(findPresetById("chief")?.id).toBe("chief");

		// Never silently falls back to "chief" on unrecognized or nullish IDs
		expect(findPresetById("nonexistent-preset")).toBeUndefined();
		expect(findPresetById("")).toBeUndefined();
		expect(findPresetById("   ")).toBeUndefined();
		expect(findPresetById(null)).toBeUndefined();
		expect(findPresetById(undefined)).toBeUndefined();

		// Legacy getPresetById preserves fallback behavior for typed callers
		expect(getPresetById("chief").id).toBe("chief");
	});
});

describe("Chief welcome messages", () => {
	const LEGACY_KO_LOCAL =
		"안녕하세요, 개인 전담 비서실장 **Chief**입니다. 바로 작업을 맡기거나 전문 팀을 꾸려 달라고 요청하셔도 좋고, 점검 주기나 관심 영역을 편하게 말씀해 주셔도 됩니다 — 무엇부터 시작할까요?";
	const LEGACY_KO_REMOTE =
		"안녕하세요, 원격 호스트 총괄 코디네이터 **Chief**입니다. 바로 작업을 지시하거나 전문 서브 Bot·그룹 채팅 생성, 반복 워크플로 예약을 요청하실 수 있습니다 — 무엇부터 도와드릴까요?";

	it("generates the polished Korean welcome messages", () => {
		const local = defaultChiefWelcomeMessage("ko", "local");
		const remote = defaultChiefWelcomeMessage("ko", "remote");
		expect(local).toContain("개인 전담 수석 비서 **Chief**");
		expect(local).not.toContain("비서실장");
		expect(remote).toContain("**Chief**");
		expect(remote).toContain("서브 봇");
		expect(remote).not.toContain("서브 Bot");
	});

	it("recognizes both current and legacy Korean default welcome messages", () => {
		for (const scope of ["local", "remote"] as const) {
			expect(isDefaultChiefWelcomeMessage(defaultChiefWelcomeMessage("ko", scope))).toBe(true);
		}
		expect(isDefaultChiefWelcomeMessage(LEGACY_KO_LOCAL)).toBe(true);
		expect(isDefaultChiefWelcomeMessage(LEGACY_KO_REMOTE)).toBe(true);
	});

	it("localizes full and truncated legacy Korean previews to current Korean or another UI language", () => {
		const currentLocal = defaultChiefWelcomeMessage("ko", "local").replace(/\*\*/g, "");
		const currentRemote = defaultChiefWelcomeMessage("ko", "remote").replace(/\*\*/g, "");
		expect(localizeDefaultChiefPreview(LEGACY_KO_LOCAL, "ko", "local")).toBe(currentLocal);
		expect(localizeDefaultChiefPreview(LEGACY_KO_REMOTE, "ko", "remote")).toBe(currentRemote);
		expect(localizeDefaultChiefPreview(LEGACY_KO_LOCAL, "en", "local")).toBe(
			defaultChiefWelcomeMessage("en", "local").replace(/\*\*/g, ""),
		);

		const truncatedLocalLegacy = `${LEGACY_KO_LOCAL.replace(/\*\*/g, "").slice(0, 24)}…`;
		const truncatedRemoteLegacy = `${LEGACY_KO_REMOTE.replace(/\*\*/g, "").slice(0, 24)}…`;
		expect(isDefaultChiefWelcomeMessage(truncatedLocalLegacy)).toBe(false);
		expect(isDefaultChiefWelcomeMessage(truncatedRemoteLegacy)).toBe(false);
		expect(localizeDefaultChiefPreview(truncatedLocalLegacy, "ko", "local")).toBe(currentLocal);
		expect(localizeDefaultChiefPreview(truncatedRemoteLegacy, "ko", "remote")).toBe(currentRemote);

		const truncatedCurrentLocal = `${currentLocal.slice(0, 24)}…`;
		expect(isDefaultChiefWelcomeMessage(truncatedCurrentLocal)).toBe(false);
		expect(localizeDefaultChiefPreview(truncatedCurrentLocal, "ko", "local")).toBe(currentLocal);
		expect(localizeDefaultChiefPreview("임의로 수정한 사용자 메시지입니다", "ko", "local")).toBe(
			"임의로 수정한 사용자 메시지입니다",
		);
	});

	it("does not regress default welcome recognition or preview localization for other languages", () => {
		for (const lang of ["en", "zh", "ru", "th"]) {
			for (const scope of ["local", "remote"] as const) {
				const message = defaultChiefWelcomeMessage(lang, scope);
				expect(isDefaultChiefWelcomeMessage(message)).toBe(true);
				const truncated = `${message.replace(/\*\*/g, "").slice(0, 24)}…`;
				expect(localizeDefaultChiefPreview(message, lang, scope)).toBe(message.replace(/\*\*/g, ""));
				expect(localizeDefaultChiefPreview(truncated, lang, scope)).toBe(message.replace(/\*\*/g, ""));
			}
		}
	});
});
