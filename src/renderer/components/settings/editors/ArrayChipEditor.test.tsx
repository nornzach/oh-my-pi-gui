import { parseHTML } from "linkedom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../../lib/i18n";
import { ArrayChipEditor } from "./ArrayChipEditor";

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

let root: Root;

async function commitText(input: HTMLInputElement, value: string): Promise<void> {
	const readProps = () => {
		const record = input as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
		return (propsKey ? record[propsKey] : {}) as {
			onChange?: (event: object) => void;
			onKeyDown?: (event: object) => void;
		};
	};
	Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, value);
	await act(async () => readProps().onChange?.({ target: input, currentTarget: input }));
	await act(async () =>
		readProps().onKeyDown?.({
			key: "Enter",
			isComposing: false,
			keyCode: 13,
			preventDefault: () => {},
		}),
	);
}

afterEach(async () => {
	await act(async () => root?.unmount());
	document.body.innerHTML = "";
});

function ArrayChipHarness({ onLatest }: { onLatest: (values: string[]) => void }) {
	const [values, setValues] = useState<string[]>([]);
	return (
		<ArrayChipEditor
			allowDuplicates
			onCommit={next => {
				onLatest(next);
				setValues(next);
			}}
			splitCommas={false}
			values={values}
		/>
	);
}

describe("ArrayChipEditor", () => {
	it("preserves repeated CLI flags and comma-containing arguments when allowDuplicates and splitCommas=false", async () => {
		let latest: string[] = [];
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root.render(
				<I18nProvider>
					<ArrayChipHarness onLatest={next => (latest = next)} />
				</I18nProvider>,
			);
		});

		const input = container.querySelector("input") as unknown as HTMLInputElement;
		await commitText(input, "-e");
		await commitText(input, "FOO=a,b");
		await commitText(input, "-e");
		await commitText(input, "BAR=c,d");
		expect(latest).toEqual(["-e", "FOO=a,b", "-e", "BAR=c,d"]);
	});
});
