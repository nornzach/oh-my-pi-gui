import { describe, expect, it } from "vitest";
import { createComposerStore } from "./composer";

describe("composer read-only guard", () => {
	it("blocks draft and attachment mutations until editing is re-enabled", () => {
		const store = createComposerStore();
		store.getState().setDraft(" retained ");
		store
			.getState()
			.setImages([
				{ content: { type: "image", data: "abc", mimeType: "image/png" }, preview: "data:image/png;base64,abc" },
			]);
		store.getState().addFiles([{ name: "a.ts", mention: "@a.ts", path: "/w/a.ts" }]);
		store.getState().setReadOnly(true);

		store.getState().setDraft("changed");
		store.getState().setImages([]);
		store.getState().addFiles([{ name: "b.ts", mention: "@b.ts", path: "/w/b.ts" }]);
		store.getState().removeFile("/w/a.ts");

		expect(store.getState().draft).toBe(" retained ");
		expect(store.getState().images).toHaveLength(1);
		expect(store.getState().files.map(file => file.path)).toEqual(["/w/a.ts"]);

		store.getState().reset();
		expect(store.getState().draft).toBe("");
		expect(store.getState().images).toEqual([]);
		expect(store.getState().files).toEqual([]);
		expect(store.getState().readOnly).toBe(true);

		store.getState().setReadOnly(false);
		store.getState().setDraft("editable again");
		expect(store.getState().draft).toBe("editable again");
	});
});

describe("uncertain submission reconciliation", () => {
	it("reconciles compact, aside, bash, eval, agent_start, cwd_changed, and conservative queue kinds", () => {
		const store = createComposerStore();

		// compact
		store.getState().setDraft("/compact");
		store.getState().markSubmissionUncertain({ text: "/compact", kind: "compact" });
		expect(store.getState().reconcileUncertainSubmission("slash")).toBe(false);
		expect(store.getState().reconcileUncertainSubmission("compact")).toBe(true);
		expect(store.getState().submissionUncertain).toBe(false);
		expect(store.getState().draft).toBe("");

		// aside
		store.getState().setDraft("quick side note");
		store.getState().markSubmissionUncertain({ text: "quick side note", wireText: "quick side note", kind: "aside" });
		expect(store.getState().reconcileUncertainSubmission("aside", ["different question"])).toBe(false);
		expect(store.getState().reconcileUncertainSubmission("aside", ["quick side note"])).toBe(true);
		expect(store.getState().submissionUncertain).toBe(false);

		// bash
		store.getState().setDraft("!git status");
		store.getState().markSubmissionUncertain({ text: "!git status", wireText: "git status", kind: "bash" });
		expect(store.getState().reconcileUncertainSubmission("eval", ["git status"])).toBe(false);
		expect(store.getState().reconcileUncertainSubmission("bash", ["git status"])).toBe(true);
		expect(store.getState().submissionUncertain).toBe(false);

		// eval
		store.getState().setDraft("$ print(1)");
		store.getState().markSubmissionUncertain({ text: "$ print(1)", wireText: "print(1)", kind: "eval" });
		expect(store.getState().reconcileUncertainSubmission("bash", ["print(1)"])).toBe(false);
		expect(store.getState().reconcileUncertainSubmission("eval", ["print(1)"])).toBe(true);
		expect(store.getState().submissionUncertain).toBe(false);

		// agent_start reconciles resume & attachment-only prompts, NOT plain text prompts
		store.getState().setDraft(".");
		store.getState().markSubmissionUncertain({ text: ".", kind: "resume" });
		expect(store.getState().reconcileUncertainSubmission("agent_start")).toBe(true);
		expect(store.getState().draft).toBe("");

		store.getState().markSubmissionUncertain({ text: "", kind: "prompt", hasAttachments: true });
		expect(store.getState().reconcileUncertainSubmission("agent_start")).toBe(true);

		store.getState().setDraft("plain text");
		store.getState().markSubmissionUncertain({ text: "plain text", kind: "prompt", hasAttachments: true });
		expect(store.getState().reconcileUncertainSubmission("agent_start")).toBe(false);
		store.getState().setSubmissionUncertain(false);

		// cwd_changed reconciles slash with different originCwd
		store.getState().setDraft("/wt feat");
		store.getState().markSubmissionUncertain({ text: "/wt feat", kind: "slash", originCwd: "/repo" });
		expect(store.getState().reconcileUncertainSubmission("cwd_changed", "/repo")).toBe(false);
		expect(store.getState().reconcileUncertainSubmission("cwd_changed", "/repo-wt")).toBe(true);
		expect(store.getState().draft).toBe("");

		// queue: conservative when only part of a multi-item remainder is confirmed
		store.getState().setDraft("=>\n1. uncertain\n2. unsent");
		store.getState().markSubmissionUncertain({
			text: "=>\n1. uncertain\n2. unsent",
			kind: "queue",
			queueItems: ["uncertain", "unsent"],
		});
		expect(store.getState().reconcileUncertainSubmission("user_text", ["uncertain"])).toBe(false);
		expect(store.getState().submissionUncertain).toBe(true);
		expect(store.getState().reconcileUncertainSubmission("user_text", ["uncertain", "unsent"])).toBe(true);
		expect(store.getState().draft).toBe("");
	});
});
