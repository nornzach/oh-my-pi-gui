/**
 * Contract tests for large-paste bookkeeping (plan/17 §3): the two
 * independent thresholds, marker text shape, submit-time expansion on every
 * dispatch path, and cleanup. Mirrors the TUI editor contract.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
	clearPastes,
	draftContainsSubstring,
	dropPaste,
	dropReferencedPastes,
	expandPasteMarker,
	expandPasteMarkers,
	findPasteMarkers,
	hasStoredPastes,
	isMarkerSized,
	pasteMarkerText,
	referencedPasteIds,
	removePasteMarker,
	replaceInPasteBlobs,
	shouldOfferPasteMenu,
	storePaste,
	wrapPasteInAttachmentBlock,
} from "./paste-blobs";

beforeEach(() => clearPastes());

describe("thresholds", () => {
	it("collapses to a marker past 10 lines OR 1000 chars", () => {
		expect(isMarkerSized("short")).toBe(false);
		expect(isMarkerSized(Array(11).fill("line").join("\n"))).toBe(true); // 11 lines
		expect(isMarkerSized("x".repeat(1001))).toBe(true); // single long line
		expect(isMarkerSized(Array(10).fill("line").join("\n"))).toBe(false); // exactly 10 lines
		expect(isMarkerSized("x".repeat(1000))).toBe(false); // exactly 1000 chars
	});

	it("menu gate is line-count-only and 0 disables it", () => {
		expect(shouldOfferPasteMenu(100, 100)).toBe(true);
		expect(shouldOfferPasteMenu(99, 100)).toBe(false);
		expect(shouldOfferPasteMenu(500, 0)).toBe(false);
		// A single 5000-char line hits the marker threshold but NOT the menu.
		expect(isMarkerSized("x".repeat(5000))).toBe(true);
		expect(shouldOfferPasteMenu(1, 100)).toBe(false);
	});
});

describe("marker text", () => {
	it("uses +N lines past 10 lines, char count otherwise", () => {
		const multiline = Array(20).fill("l").join("\n");
		expect(pasteMarkerText(3, multiline)).toBe("[Paste #3, +20 lines]");
		expect(pasteMarkerText(4, "x".repeat(1500))).toBe("[Paste #4, 1500 chars]");
	});
});

describe("expansion", () => {
	it("expands markers back to full content", () => {
		const content = Array(20).fill("code line").join("\n");
		const blob = storePaste(content);
		const draft = `please review\n${pasteMarkerText(blob.id, blob.content)}\nthanks`;
		expect(expandPasteMarkers(draft)).toBe(`please review\n${content}\nthanks`);
	});

	it("expands a known marker after the user removes its count suffix", () => {
		const content = "x".repeat(1500);
		const blob = storePaste(content);
		expect(expandPasteMarkers(`[Paste #${blob.id}]`)).toBe(content);
	});

	it("leaves unknown markers untouched", () => {
		expect(expandPasteMarkers("a [Paste #99, +20 lines] b")).toBe("a [Paste #99, +20 lines] b");
	});

	it("expands attachment-wrapped blobs", () => {
		const content = "wrapped content";
		const blob = storePaste(wrapPasteInAttachmentBlock(content));
		const expanded = expandPasteMarkers(pasteMarkerText(blob.id, blob.content));
		expect(expanded).toBe("<attachment>\nwrapped content\n</attachment>");
	});

	it("references only ids present in the draft", () => {
		const a = storePaste("a".repeat(1500));
		const b = storePaste("b".repeat(1500));
		const draft = `${pasteMarkerText(a.id, a.content)} and ${pasteMarkerText(b.id, b.content)}`;
		expect(referencedPasteIds(draft).sort()).toEqual([a.id, b.id]);
		dropPaste(a.id);
		expect(referencedPasteIds(draft)).toEqual([b.id]);
	});

	it("clearPastes empties the store so markers no longer expand", () => {
		const blob = storePaste("x".repeat(1500));
		const marker = pasteMarkerText(blob.id, blob.content);
		clearPastes();
		expect(expandPasteMarkers(marker)).toBe(marker);
	});

	it("drops only the markers consumed by one tab's draft", () => {
		const active = storePaste("active".repeat(300));
		const background = storePaste("background".repeat(200));
		const activeMarker = pasteMarkerText(active.id, active.content);
		const backgroundMarker = pasteMarkerText(background.id, background.content);

		dropReferencedPastes(activeMarker);

		expect(expandPasteMarkers(activeMarker)).toBe(activeMarker);
		expect(expandPasteMarkers(backgroundMarker)).toBe(background.content);
	});

	it("redacts secrets inside collapsed paste blobs and updates marker metadata", () => {
		const pem = [
			"-----BEGIN PRIVATE KEY-----",
			...Array.from({ length: 14 }, (_, i) => `LINE${String(i).padStart(2, "0")}AAAAAAAAAAAAAAAA`),
			"-----END PRIVATE KEY-----",
		].join("\n");
		const blob = storePaste(`prefix\n${pem}\nsuffix`);
		const draft = `check this: ${pasteMarkerText(blob.id, blob.content)}`;

		const redactedDraft = replaceInPasteBlobs(draft, pem, "@s:private-key");
		const expanded = expandPasteMarkers(redactedDraft);

		expect(expanded).toBe("check this: prefix\n@s:private-key\nsuffix");
		expect(expanded).not.toContain("BEGIN PRIVATE KEY");
	});
});

describe("composer paste controls", () => {
	it("finds known markers with exact draft ranges and ignores unknown markers", () => {
		const first = storePaste("first paste");
		const second = storePaste("second paste");
		const draft = `before ${pasteMarkerText(first.id, first.content)} middle [Paste #999, +20 lines] ${pasteMarkerText(second.id, second.content)} after`;

		const matches = findPasteMarkers(draft);

		expect(matches.map(match => match.id)).toEqual([first.id, second.id]);
		expect(matches.map(match => draft.slice(match.start, match.end))).toEqual([
			pasteMarkerText(first.id, first.content),
			pasteMarkerText(second.id, second.content),
		]);
		expect(matches[0]?.blob.content).toBe("first paste");
	});

	it("expands only the selected occurrence and keeps other pastes folded", () => {
		const first = storePaste("first paste");
		const second = storePaste("second paste");
		const draft = `${pasteMarkerText(first.id, first.content)}\n${pasteMarkerText(second.id, second.content)}`;
		const firstStart = findPasteMarkers(draft)[0]?.start ?? -1;

		expect(expandPasteMarker(draft, firstStart)).toBe(`first paste\n${pasteMarkerText(second.id, second.content)}`);
		expect(expandPasteMarker(draft, 999)).toBe(draft);
	});

	it("expands and removes one occurrence when the same marker is referenced twice", () => {
		const blob = storePaste("alpha\nbravo");
		const marker = pasteMarkerText(blob.id, blob.content);
		const draft = `${marker}\n${marker}`;
		const [first, second] = findPasteMarkers(draft);

		expect(first).toBeDefined();
		expect(second).toBeDefined();
		expect(expandPasteMarker(draft, first?.start ?? -1)).toBe(`alpha\nbravo\n${marker}`);
		expect(removePasteMarker(draft, second?.start ?? -1)).toBe(marker);
	});

	it("removes only the selected marker without consuming another paste", () => {
		const first = storePaste("first paste");
		const second = storePaste("second paste");
		const firstMarker = pasteMarkerText(first.id, first.content);
		const secondMarker = pasteMarkerText(second.id, second.content);
		const draft = `${firstMarker}\n${secondMarker}`;
		const firstStart = findPasteMarkers(draft)[0]?.start ?? -1;

		expect(removePasteMarker(draft, firstStart)).toBe(secondMarker);
		expect(expandPasteMarkers(secondMarker)).toBe("second paste");
	});

	it("cleans one adjacent separator when removing an inline or standalone marker", () => {
		const blob = storePaste("alpha\nbravo");
		const marker = pasteMarkerText(blob.id, blob.content);
		expect(removePasteMarker(`summary ${marker}`, "summary ".length)).toBe("summary");
		expect(removePasteMarker(`summary ${marker} thanks`, "summary ".length)).toBe("summary thanks");
		expect(removePasteMarker(`${marker}\nnext`, 0)).toBe("next");
		expect(removePasteMarker(`previous\n${marker}`, "previous\n".length)).toBe("previous");
	});

	it("checks paste presence and substring membership without expanding large blobs", () => {
		expect(hasStoredPastes()).toBe(false);
		expect(draftContainsSubstring("plain sk-live-secret text", "sk-live-secret")).toBe(true);
		expect(draftContainsSubstring("plain text", "sk-live-secret")).toBe(false);

		const blob = storePaste(`${"a".repeat(2000)}\nsk-paste-secret\n${"b".repeat(2000)}`);
		const marker = pasteMarkerText(blob.id, blob.content);
		expect(hasStoredPastes()).toBe(true);
		expect(draftContainsSubstring(`review ${marker}`, "sk-paste-secret")).toBe(true);
		expect(draftContainsSubstring(`review ${marker}`, "not-present")).toBe(false);
		expect(draftContainsSubstring("marker deleted", "sk-paste-secret")).toBe(false);
	});
});
