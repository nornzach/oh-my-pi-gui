import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingProvenance } from "../../../../shared/rpc-types";
import { I18nProvider, translate } from "../../../lib/i18n";
import { BashPatternsEditor } from "./BashPatternsEditor";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const committed: unknown[] = [];
let commitResult = true;
const onCommit = vi.fn(async (next: unknown) => {
	committed.push(next);
	return commitResult;
});

let root: Root;

async function mount(value: unknown, provenance?: SettingProvenance): Promise<void> {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<BashPatternsEditor onCommit={onCommit} provenance={provenance} value={value} />
			</I18nProvider>,
		);
	});
}

function reactProps(element: unknown): Record<string, (...args: unknown[]) => unknown> {
	const record = element as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
	return (key ? (record[key] as Record<string, (...args: unknown[]) => unknown>) : {}) ?? {};
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
	Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, value);
	await act(async () => {
		reactProps(input).onChange?.({ target: input, currentTarget: input });
	});
}

function findButton(label: string): HTMLButtonElement | undefined {
	return Array.from(document.body.querySelectorAll("button")).find(
		btn => btn.textContent?.trim() === label || btn.getAttribute("aria-label") === label,
	) as HTMLButtonElement | undefined;
}

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	document.body.innerHTML = "";
	onCommit.mockClear();
	committed.length = 0;
	commitResult = true;
});

describe("BashPatternsEditor (#125)", () => {
	it("adds a new rule from the draft row, refuses duplicates, marks inputs data-owns-escape, and keeps draft on save error", async () => {
		await mount([{ match: "git status*", approval: "allow" }]);

		const addBtn = findButton(translate("settings.editors.bashPatterns.add"));
		expect(addBtn).toBeTruthy();
		await act(async () => {
			addBtn?.click();
		});

		const inputs = Array.from(document.body.querySelectorAll("input")) as unknown as HTMLInputElement[];
		expect(inputs.every(input => input.hasAttribute("data-owns-escape"))).toBe(true);

		const draftInput = inputs[inputs.length - 1]!;
		await setInputValue(draftInput, "git   status*");

		const confirmBtn = findButton(translate("settings.editors.bashPatterns.confirmAdd"));
		await act(async () => {
			confirmBtn?.click();
		});
		expect(onCommit).not.toHaveBeenCalled();

		// When commit fails, keep the draft open so user doesn't lose input.
		commitResult = false;
		await setInputValue(draftInput, "bun test *");
		await act(async () => {
			confirmBtn?.click();
		});
		expect(onCommit).toHaveBeenCalledTimes(1);
		expect(document.body.querySelectorAll("input")).toHaveLength(2);

		commitResult = true;
		await act(async () => {
			confirmBtn?.click();
		});
		expect(committed[1]).toEqual([
			{ match: "git status*", approval: "allow" },
			{ match: "bun test *", approval: "allow" },
		]);
		expect(document.body.querySelectorAll("input")).toHaveLength(1);
	});

	it("renders higher-layer inherited rules read-only and commits only global rules without duplicating project rules", async () => {
		const effective = [
			{ match: "curl *", approval: "allow" },
			{ match: "git status*", approval: "allow" },
		];
		const provenance: SettingProvenance = {
			layers: ["global", "project"],
			globalValue: [{ match: "git status*", approval: "allow" }],
		};

		await mount(effective, provenance);

		expect(document.body.textContent).toContain("curl *");
		expect(document.body.textContent).toContain(
			translate("settings.editors.bashPatterns.inheritedTitle", { layer: "project" }),
		);
		// Only the single global rule has an editable input.
		expect(document.body.querySelectorAll("input")).toHaveLength(1);

		await act(async () => {
			findButton(translate("settings.editors.bashPatterns.add"))?.click();
		});
		const inputs = Array.from(document.body.querySelectorAll("input")) as unknown as HTMLInputElement[];
		await setInputValue(inputs[1]!, "bun test *");
		await act(async () => {
			findButton(translate("settings.editors.bashPatterns.confirmAdd"))?.click();
		});

		// Must NOT promote project rule `curl *` into global settings.
		expect(committed[0]).toEqual([
			{ match: "git status*", approval: "allow" },
			{ match: "bun test *", approval: "allow" },
		]);
	});

	it("reorders, updates approval action, edits env vars, deletes rows, and preserves env allowlists", async () => {
		await mount([
			{ match: "git *", approval: "allow", env: ["CI", "GIT_PAGER"] },
			{ match: "rm -rf *", approval: "deny" },
		]);

		expect(document.body.textContent).toContain("CI");
		expect(document.body.textContent).toContain("GIT_PAGER");

		// Move second row up to first position.
		const moveUpButtons = Array.from(
			document.body.querySelectorAll(`button[aria-label="${translate("settings.editors.bashPatterns.moveUp")}"]`),
		) as unknown as HTMLButtonElement[];
		await act(async () => {
			moveUpButtons[1]?.click();
		});
		expect(committed[0]).toEqual([
			{ match: "rm -rf *", approval: "deny" },
			{ match: "git *", approval: "allow", env: ["CI", "GIT_PAGER"] },
		]);

		// Change first row's approval dropdown from allow -> prompt while preserving env.
		const selects = Array.from(document.body.querySelectorAll("select")) as unknown as HTMLSelectElement[];
		await act(async () => {
			reactProps(selects[0]).onChange?.({ target: { value: "prompt" }, currentTarget: { value: "prompt" } });
		});
		expect(committed[1]).toEqual([
			{ match: "git *", approval: "prompt", env: ["CI", "GIT_PAGER"] },
			{ match: "rm -rf *", approval: "deny" },
		]);

		// Open inline env editor for row 0 and update env list.
		const envButtons = Array.from(
			document.body.querySelectorAll(`button[aria-label="${translate("settings.editors.bashPatterns.editEnv")}"]`),
		) as unknown as HTMLButtonElement[];
		await act(async () => {
			envButtons[0]?.click();
		});
		const envInput = document.body.querySelector(
			`input[aria-label="${translate("settings.editors.bashPatterns.editEnv")}"]`,
		) as unknown as HTMLInputElement;
		expect(envInput).toBeTruthy();
		await setInputValue(envInput, "CI, RUST_LOG");
		await act(async () => {
			reactProps(envInput).onBlur?.({ target: envInput, currentTarget: envInput });
		});
		expect(committed[2]).toEqual([
			{ match: "git *", approval: "allow", env: ["CI", "RUST_LOG"] },
			{ match: "rm -rf *", approval: "deny" },
		]);

		// Remove second row.
		const removeButtons = Array.from(
			document.body.querySelectorAll(`button[aria-label="${translate("settings.editors.kvRemove")}"]`),
		) as unknown as HTMLButtonElement[];
		await act(async () => {
			removeButtons[1]?.click();
		});
		expect(committed[3]).toEqual([{ match: "git *", approval: "allow", env: ["CI", "GIT_PAGER"] }]);
	});

	it("commits an edited pattern only once when Enter triggers a synchronous blur", async () => {
		await mount([{ match: "git status*", approval: "allow" }]);

		const input = document.body.querySelector("input") as unknown as HTMLInputElement;
		await act(async () => {
			reactProps(input).onFocus?.({ target: input, currentTarget: input });
		});
		await setInputValue(input, "git diff*");

		const currentTarget = {
			blur: () => {
				reactProps(input).onBlur?.({ target: input, currentTarget: input });
			},
		};
		await act(async () => {
			reactProps(input).onKeyDown?.({
				key: "Enter",
				isComposing: false,
				keyCode: 13,
				preventDefault: () => {},
				currentTarget,
			});
		});

		expect(onCommit).toHaveBeenCalledTimes(1);
		expect(committed).toEqual([[{ match: "git diff*", approval: "allow" }]]);
	});
});
