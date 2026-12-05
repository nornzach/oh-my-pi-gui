import type { Element, ElementContent, Root } from "hast";
import { codes } from "micromark-util-symbol";
import type { Construct, Effects, State, Tokenizer } from "micromark-util-types";
import type { Processor } from "unified";

export type WireRefKind = "IMG" | "VID" | "ATT" | "MDL" | "SEC";

export const WIRE_REF_ID_RE = /^(IMG|VID|ATT|MDL|SEC)([1-9][0-9]*)$/;
export const WIRE_REF_TOKEN_RE = /\$\$((?:IMG|VID|ATT|MDL|SEC)[1-9][0-9]*)\$\$/g;

const WIRE_REF_PREFIXES = ["IMG", "VID", "ATT", "MDL", "SEC"] as const;

export function parseWireRefId(id: string): { kind: WireRefKind; n: number } | null {
	const match = WIRE_REF_ID_RE.exec(id);
	if (!match) return null;
	const n = Number(match[2]);
	if (!Number.isSafeInteger(n) || n <= 0) return null;
	return { kind: match[1] as WireRefKind, n };
}

/**
 * Guard bare `$$IMG1$$`, `$$VID1$$`, `$$ATT1$$`, `$$MDL1$$`, `$$SEC1$$` tokens
 * from `remark-math` so KaTeX never swallows them as display math. Register
 * AFTER `remarkDollarGuard` so micromark tries this construct first on `$`.
 */
export function remarkWireRefs(this: Processor): void {
	const data = this.data();
	data.micromarkExtensions ??= [];
	data.micromarkExtensions.push({
		text: { [codes.dollarSign]: { tokenize: tokenizeWireRef, name: "wireRefGuard" } },
	});
}

const tokenizeWireRef: Tokenizer = (effects, ok, nok) => {
	const probe: Construct = { tokenize: matchWireRef, partial: true };
	return code => effects.attempt(probe, ok, nok)(code);

	function matchWireRef(innerEffects: Effects, innerOk: State, innerNok: State): State {
		let openDollars = 0;
		let prefix = "";
		let digits = 0;
		let closeDollars = 0;
		return start;

		function start(code: number | null): State | undefined {
			innerEffects.enter("data");
			return open(code);
		}

		function open(code: number | null): State | undefined {
			if (code === codes.dollarSign && openDollars < 2) {
				innerEffects.consume(code);
				openDollars++;
				return open;
			}
			if (openDollars !== 2) return innerNok(code);
			return readPrefix(code);
		}

		function readPrefix(code: number | null): State | undefined {
			if (code !== null && code >= codes.uppercaseA && code <= codes.uppercaseZ && prefix.length < 3) {
				innerEffects.consume(code);
				prefix += String.fromCharCode(code);
				return readPrefix;
			}
			if (prefix.length !== 3 || !(WIRE_REF_PREFIXES as readonly string[]).includes(prefix)) {
				return innerNok(code);
			}
			return readFirstDigit(code);
		}

		function readFirstDigit(code: number | null): State | undefined {
			if (code !== null && code >= codes.digit1 && code <= codes.digit9) {
				innerEffects.consume(code);
				digits++;
				return readDigits;
			}
			return innerNok(code);
		}

		function readDigits(code: number | null): State | undefined {
			if (code !== null && code >= codes.digit0 && code <= codes.digit9) {
				innerEffects.consume(code);
				digits++;
				return readDigits;
			}
			if (digits === 0) return innerNok(code);
			return close(code);
		}

		function close(code: number | null): State | undefined {
			if (code === codes.dollarSign && closeDollars < 2) {
				innerEffects.consume(code);
				closeDollars++;
				return close;
			}
			if (closeDollars !== 2) return innerNok(code);
			innerEffects.exit("data");
			return innerOk(code);
		}
	}
};

const SKIP_TAGS = new Set(["pre", "code", "a", "script", "style", "kbd"]);

function isSkippedElement(node: Element): boolean {
	if (SKIP_TAGS.has(node.tagName)) return true;
	const className: unknown = node.properties?.className;
	if (Array.isArray(className) && className.some(item => typeof item === "string" && item.startsWith("katex"))) {
		return true;
	}
	if (typeof className === "string" && className.includes("katex")) return true;
	return false;
}

/**
 * Post-sanitize rehype pass: turns bare `$$IMG1$$` / `$$VID1$$` / `$$ATT1$$` /
 * `$$MDL1$$` / `$$SEC1$$` prose tokens into `<span data-omp-wire-ref="...">`
 * markers. Runs AFTER `rehypeSanitize` so raw model HTML can never forge the
 * attribute.
 */
export function rehypeWireRefs() {
	return (tree: Root) => {
		const visit = (parent: Root | Element) => {
			const next: ElementContent[] = [];
			for (const node of parent.children) {
				if (node.type === "element") {
					if (!isSkippedElement(node)) visit(node);
					next.push(node);
					continue;
				}
				if (node.type !== "text" || !node.value.includes("$$")) {
					if (node.type !== "doctype") next.push(node as ElementContent);
					continue;
				}
				let offset = 0;
				WIRE_REF_TOKEN_RE.lastIndex = 0;
				for (const match of node.value.matchAll(WIRE_REF_TOKEN_RE)) {
					const refId = match[1];
					const index = match.index;
					if (!refId || index === undefined) continue;
					if (index > offset) {
						next.push({ type: "text", value: node.value.slice(offset, index) });
					}
					next.push({
						type: "element",
						tagName: "span",
						properties: { "data-omp-wire-ref": refId },
						children: [{ type: "text", value: match[0] }],
					});
					offset = index + match[0].length;
				}
				if (offset === 0) {
					next.push(node);
				} else if (offset < node.value.length) {
					next.push({ type: "text", value: node.value.slice(offset) });
				}
			}
			parent.children = next;
		};
		visit(tree);
	};
}
