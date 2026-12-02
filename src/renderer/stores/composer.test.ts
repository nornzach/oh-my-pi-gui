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
