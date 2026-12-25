import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { AskRenderer } from "./AskRenderer";
import { AstGrepRenderer } from "./AstGrepRenderer";
import { BashRenderer } from "./BashRenderer";
import { EditRenderer } from "./EditRenderer";
import { GenericRenderer } from "./GenericRenderer";
import { GithubRenderer } from "./GithubRenderer";
import { GitlabRenderer } from "./GitlabRenderer";
import { GlobRenderer } from "./GlobRenderer";
import { GrepRenderer } from "./GrepRenderer";
import { getToolSummary } from "./index";
import { WebSearchRenderer } from "./WebSearchRenderer";

const { document, window, Event, HTMLElement, Element, Node, DOMParser } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	DOMParser,
	IS_REACT_ACT_ENVIRONMENT: true,
});

let container: HTMLElement;
let root: Root;

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	Reflect.deleteProperty(window, "omp");
});

describe("tool renderers audit fixes", () => {
	it("handles null or malformed args safely in getToolSummary and GenericRenderer", async () => {
		expect(getToolSummary("read", null as unknown as Record<string, unknown>)).toBe("");
		expect(getToolSummary("write", undefined as unknown as Record<string, unknown>)).toBe("");
		await mount(<GenericRenderer args={null as unknown as Record<string, unknown>} result="ok" />);
		expect(container.textContent).toContain("ok");
	});

	it("highlights grep matches without corrupting HTML entities like &lt; &amp; &quot;", async () => {
		await mount(
			<GrepRenderer
				args={{ pattern: "lt" }}
				result={{
					details: {
						displayContent: '## sample.tsx\n *1│<div title="filter">&lt;result</div>',
						matchCount: 1,
						fileCount: 1,
					},
				}}
			/>,
		);
		expect(container.textContent).toContain('<div title="filter">&lt;result</div>');
		const marks = [...container.querySelectorAll("mark")].map(el => el.textContent);
		expect(marks).toEqual(["lt", "lt", "lt"]);
	});

	it("renders glob errors as an error block instead of clickable PathLink paths", async () => {
		await mount(
			<GlobRenderer
				args={{ pattern: "**/*.ts" }}
				isError
				result={{ content: [{ type: "text", text: "\x1b[31mError: ENOENT\x1b[0m" }] }}
			/>,
		);
		expect(container.querySelectorAll("button")).toHaveLength(0);
		expect(container.textContent).toContain("Error: ENOENT");
		expect(container.textContent).not.toContain("[31m");
		expect(container.textContent).not.toContain("1 path");
	});

	it("blocks non-http(s) URLs from untrusted GitHub issue text", async () => {
		await mount(
			<GithubRenderer
				args={{ op: "issue_view" }}
				result={{
					content: [
						{
							type: "text",
							text: "# Issue #7: Security\nState: open\nURL: file:///etc/passwd\nBody text",
						},
					],
				}}
			/>,
		);
		expect(container.querySelector('button[title="Open in browser"]')).toBeNull();

		await act(async () => root.unmount());
		container.remove();

		await mount(
			<GithubRenderer
				args={{ op: "issue_view" }}
				result={{
					content: [
						{
							type: "text",
							text: "# Issue #7: Security\nState: open\nURL: https://github.com/org/repo/issues/7",
						},
					],
				}}
			/>,
		);
		expect(container.querySelector('button[title="Open in browser"]')).not.toBeNull();
	});

	it("handles missing response.data.text in GitLab diff preview without crashing", async () => {
		const getGitlabDiffSlice = vi.fn().mockResolvedValue({ success: true, data: {} });
		Reflect.set(window, "omp", { rpc: { getGitlabDiffSlice } });
		await mount(
			<GitlabRenderer
				args={{ path: "mr://42/diff" }}
				result={{
					content: [],
					details: {
						displayContent: {
							text: "1. app.ts  +1 -0\n   mr://gitlab.com/team/app/42/diff/1",
						},
					},
				}}
			/>,
		);
		const button = [...container.querySelectorAll("button")].find(el => el.textContent?.includes("app.ts"));
		await act(async () => button?.click());
		expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy();
	});

	it("matches AskFormCall options containing tabs against submitted answers", async () => {
		await mount(
			<AskRenderer
				args={{
					html: '<form><label><input type="radio" name="mode" value="a">Fast\tmode</label></form>',
				}}
				result={{
					details: {
						answers: [{ name: "mode", question: "Mode?", answer: "Fast\tmode" }],
					},
				}}
			/>,
		);
		expect(container.querySelector('svg[aria-label="Selected"]')).not.toBeNull();
	});

	it("sanitizes raw ANSI and tabs in EditRenderer errors and supports cmd fallback in BashRenderer", async () => {
		await mount(
			<EditRenderer
				args={{ path: "src/a.ts" }}
				isError
				result={{ content: [{ type: "text", text: "\x1b[31mMismatch:\tline 1\x1b[0m" }] }}
			/>,
		);
		expect(container.textContent).toContain("Mismatch:    line 1");
		expect(container.textContent).not.toContain("[31m");

		await act(async () => root.unmount());
		container.remove();

		await mount(<BashRenderer args={{ cmd: "echo hi" }} result="hi" />);
		expect(container.textContent).toContain("$ echo hi");
	});

	it("renders isError banners cleanly for AstGrepRenderer and WebSearchRenderer", async () => {
		await mount(
			<AstGrepRenderer
				args={{ pat: "foo()" }}
				isError
				result={{ content: [{ type: "text", text: "\x1b[31minvalid pattern\x1b[0m" }] }}
			/>,
		);
		expect(container.textContent).toContain("invalid pattern");
		expect(container.textContent).not.toContain("[31m");
		expect(container.innerHTML).toContain("omp-tool-error-bg");

		await act(async () => root.unmount());
		container.remove();

		await mount(
			<WebSearchRenderer
				args={{ query: "test" }}
				isError
				result={{ content: [{ type: "text", text: "network timeout" }] }}
			/>,
		);
		expect(container.innerHTML).toContain("omp-tool-error-bg");
		expect(container.textContent).toContain("network timeout");
	});
});
