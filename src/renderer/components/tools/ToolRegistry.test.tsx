import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useToolsStore } from "../../stores/tools";
import { useUiStore } from "../../stores/ui";
import { GenericRenderer } from "./GenericRenderer";
import { ImageRenderer } from "./ImageRenderer";
import { getToolRenderer, getToolSummary } from "./index";
import { ToolCard } from "./ToolCard";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

/** Canonical names from Core's `packages/coding-agent/src/tools/builtin-names.ts`
 *  (`BUILTIN_TOOL_NAMES` + `HIDDEN_TOOL_NAMES`). */
const BUILTIN_TOOL_NAMES = [
	"read",
	"bash",
	"edit",
	"ast_grep",
	"ast_edit",
	"ask",
	"debug",
	"eval",
	"github",
	"gitlab",
	"glob",
	"grep",
	"find",
	"lsp",
	"checkpoint",
	"rewind",
	"context_notes",
	"new_context",
	"security_scan",
	"task",
	"wait",
	"todo",
	"web_search",
	"write",
	"memory_edit",
	"retain",
	"recall",
	"reflect",
	"learn",
	"manage_skill",
	// Hidden tools are never user-initiated, but a transcript rebuild can carry one.
	"yield",
	"goal",
	"think",
	"video_read",
] as const;

/** Historical top-level tools removed or moved into eval preludes in newer Core
 *  releases, kept in the registry so saved sessions continue to render cleanly. */
const HISTORICAL_SAVED_TOOLS = ["generate_image", "generate_media", "tts"] as const;

/**
 * Tools whose result the key/value view renders faithfully — a sentence, a
 * saved path, or prose it folds one click down. Landing here is a decision, not
 * an oversight: the coverage test below fails for any other canonical name.
 */
const GENERIC_BY_DESIGN = [
	"ask",
	"checkpoint",
	"context_notes",
	"learn",
	"manage_skill",
	"new_context",
	"rewind",
	"security_scan",
	"think",
	"tts",
	"yield",
] as const;

/**
 * Names with nothing to put in a header: `new_context` takes no arguments, and
 * the hidden scratchpad/control tools are surfaced as their own blocks rather
 * than as tool cards.
 */
const NOT_CARDED = ["new_context", "think", "yield"] as const;

/** Arguments each tool actually ships with, so the header test is not vacuous. */
const SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
	ask: { question: "which layout?" },
	ast_edit: { pat: "foo($X)", out: "bar($X)", paths: "src" },
	ast_grep: { pat: "useState(...)" },
	bash: { command: "bun check" },
	checkpoint: { goal: "trace the retry path" },
	context_notes: { text: "notes body" },
	debug: { action: "continue" },
	edit: { edits: [{ path: "src/a.ts", context: "x", patch: "@@ -1 +1 @@" }] },
	eval: { code: "print(1)", language: "python" },
	find: { query: "where retries are counted", path: "packages/coding-agent" },
	generate_image: { subject: "a red fox" },
	generate_media: { op: "image", subject: "a red fox" },
	github: { action: "pr_view" },
	gitlab: { op: "mr_view", repo: "team/app", mr: 42 },
	glob: { pattern: "**/*.ts" },
	goal: { objective: "ship it" },
	grep: { pattern: "xdev" },
	wait: {},
	learn: { memory: "releases need a clean checkout" },
	lsp: { action: "references", symbol: "buildTool" },
	manage_skill: { action: "update", name: "release" },
	memory_edit: { op: "forget", id: "mem-1" },
	read: { path: "src/app.ts" },
	recall: { query: "release rules" },
	reflect: { query: "how do releases work?" },
	retain: { items: [{ content: "releases need a clean checkout" }] },
	rewind: { report: "the findings" },
	security_scan: { action: "start", plan_id: "p-1" },
	task: { name: "audit" },
	think: { thoughts: "check the wire shape first" },
	todo: { op: "advance", task: "write the card" },
	tts: { text: "hello" },
	video_read: { action: "frames", video_id: "vid-1" },
	web_search: { query: "bun 1.4" },
	write: { path: "src/app.ts", content: "x" },
};

const containers: HTMLElement[] = [];
const roots: Root[] = [];

async function mountCard(toolCallId: string, toolName: string, args: Record<string, unknown>): Promise<void> {
	// Cards read the shared expand-all target on mount, so expand before rendering.
	useUiStore.getState().toggleToolsExpandAll();
	const container = document.createElement("div");
	document.body.appendChild(container);
	containers.push(container);
	const root = createRoot(container);
	roots.push(root);
	await act(async () => {
		root.render(
			<I18nProvider>
				<ToolCard toolCallId={toolCallId} toolName={toolName} args={args} />
			</I18nProvider>,
		);
	});
}

function bodyText(): string {
	return containers.map(container => container.textContent ?? "").join("");
}

/** A `write xd://<tool>` call, as the tools store sees it. */
function deviceCall(toolCallId: string, args: Record<string, unknown>, result: unknown): void {
	useToolsStore.getState().applyEvents([
		{ type: "tool_execution_start", toolCallId, toolName: "write", args },
		{ type: "tool_execution_end", toolCallId, toolName: "write", result, isError: false },
	]);
}

afterEach(async () => {
	for (const root of roots.splice(0)) await act(async () => root.unmount());
	for (const container of containers.splice(0)) container.remove();
	useToolsStore.getState().reset();
	useUiStore.setState({ toolsExpandAll: { expanded: false, seq: 0 } });
});

describe("tool registry coverage", () => {
	it("gives every canonical tool name a rendering decision", () => {
		const undecided = BUILTIN_TOOL_NAMES.filter(
			name => getToolRenderer(name) === GenericRenderer && !(GENERIC_BY_DESIGN as readonly string[]).includes(name),
		);
		expect(undecided).toEqual([]);
	});

	it("never shows a blank collapsed header for a canonical call", () => {
		const blank = BUILTIN_TOOL_NAMES.filter(
			name =>
				!(NOT_CARDED as readonly string[]).includes(name) &&
				getToolSummary(name, SAMPLE_ARGS[name] ?? {}).trim() === "",
		);
		expect(blank).toEqual([]);
	});

	it("states what a find call looked for, not the directory it scoped to", () => {
		expect(getToolSummary("find", { query: "where retries are counted", path: "packages" })).toBe(
			"where retries are counted",
		);
	});

	it("shows the key and terminal while sending, then prefers the saved terminal title", () => {
		const args = { action: "send", id: "pty-7", key: "enter" };
		expect(getToolSummary("terminal", args)).toContain("enter · pty-7");
		const savedResult = { details: { terminal: { title: "Build shell" } } };
		expect(getToolSummary("terminal", args, savedResult)).toContain("enter · Build shell");
	});

	it("masks terminal password and secret send text in expanded tool cards", async () => {
		useUiStore.setState({ toolsExpandAll: { expanded: true, seq: 1 } });
		useToolsStore.getState().applyEvents([
			{
				type: "tool_execution_start",
				toolCallId: "term-open-secret",
				toolName: "terminal",
				args: { action: "open", host: "zach@web-1", password: "my-ssh-password" },
			},
			{
				type: "tool_execution_end",
				toolCallId: "term-open-secret",
				toolName: "terminal",
				result: { content: [{ type: "text", text: "Opened" }], details: { action: "open", secretInput: true } },
				isError: false,
			},
			{
				type: "tool_execution_start",
				toolCallId: "term-send-secret",
				toolName: "terminal",
				args: { action: "send", id: "term-1", text: "my-sudo-password", key: "enter" },
			},
			{
				type: "tool_execution_end",
				toolCallId: "term-send-secret",
				toolName: "terminal",
				result: { content: [{ type: "text", text: "ok" }], details: { action: "send", secretInput: true } },
				isError: false,
			},
		]);
		await mountCard("term-open-secret", "terminal", {
			action: "open",
			host: "zach@web-1",
			password: "my-ssh-password",
		});
		await mountCard("term-send-secret", "terminal", {
			action: "send",
			id: "term-1",
			text: "my-sudo-password",
			key: "enter",
		});
		const rendered = bodyText();
		expect(rendered).toContain("••••••");
		expect(rendered).not.toContain("my-ssh-password");
		expect(rendered).not.toContain("my-sudo-password");
	});

	it("never leaks terminal secrets in streaming headers, aborted fallbacks, or partial summaries", async () => {
		expect(getToolSummary("terminal", { text: "leaked-pw" })).toBe("");
		useUiStore.setState({ toolsExpandAll: { expanded: true, seq: 2 } });
		useToolsStore.getState().applyEvents([
			{
				type: "tool_execution_start",
				toolCallId: "term-aborted",
				toolName: "terminal",
				args: { action: "open", host: "web-1", password: "aborted-secret" },
			},
			{
				type: "agent_end",
				messages: [],
			},
		]);
		useToolsStore.setState(state => {
			const next = new Map(state.activeTools);
			next.set("term-streaming", {
				toolName: "terminal",
				args: {},
				streamingArgs: '{"action":"open","host":"web-1","password":"streaming-secret"}',
				status: "pending",
				partialResult: null,
				result: null,
				isError: false,
				startTime: Date.now(),
				endTime: null,
			});
			return { activeTools: next };
		});
		await mountCard("term-streaming", "terminal", {});
		await mountCard("term-aborted", "terminal", {
			action: "open",
			host: "web-1",
			password: "aborted-secret",
		});
		const rendered = bodyText();
		expect(rendered).not.toContain("streaming-secret");
		expect(rendered).not.toContain("aborted-secret");
		expect(rendered).toContain("••••••");
	});

	it("names a live call in its own header", async () => {
		useToolsStore.getState().applyEvents([
			{
				type: "tool_execution_start",
				toolCallId: "hdr",
				toolName: "find",
				args: { query: "where retries are counted" },
			},
		]);
		await mountCard("hdr", "find", { query: "where retries are counted" });

		// The header belongs to the card: a transcript layer that has to pass it
		// in leaves live cards from ChatStream and ReadGroupCard blank.
		const headers = containers.flatMap(container =>
			[...container.querySelectorAll(".omp-tool-summary")].map(node => node.textContent),
		);
		expect(headers).toEqual(["where retries are counted"]);
	});
});

describe("device calls routed through write", () => {
	it("renders the scan outcome instead of a file write", async () => {
		const args = { path: "xd://security_scan", content: '{"action":"start","plan_id":"p-1"}' };
		deviceCall("scan", args, {
			content: [{ type: "text", text: "Security scan scan-9 started as op-3." }],
			details: {
				xdev: {
					tool: "security_scan",
					mode: "execute",
					args: { action: "start", plan_id: "p-1" },
					inner: { action: "start", operation: { scanId: "scan-9", phase: "reviewing", findingCount: 0 } },
				},
			},
		});
		await mountCard("scan", "write", args);

		expect(bodyText()).toContain("Security scan scan-9 started as op-3.");
		expect(bodyText()).toContain("plan_id");
		// The payload is a JSON request, not a file: a line count would be fiction.
		expect(bodyText()).not.toMatch(/\d+ lines?\b/);
	});

	it("renders a plan resolution through the resolve card", async () => {
		const args = { path: "xd://resolve", content: '{"action":"apply"}' };
		deviceCall("res", args, {
			content: [{ type: "text", text: "Applied 3 ops." }],
			details: {
				xdev: {
					tool: "resolve",
					mode: "execute",
					args: { action: "apply" },
					inner: {
						action: "apply",
						label: "ast_edit: rename the flag",
						sourceToolName: "ast_edit",
						sourceResultDetails: { ops: [{}, {}, {}] },
					},
				},
			},
		});
		await mountCard("res", "write", args);

		expect(bodyText()).toContain("Applied");
		expect(bodyText()).toContain("3 ops");
		expect(bodyText()).toContain("rename the flag");
	});

	it("does not claim a verdict for a device call that never returned", async () => {
		useToolsStore.getState().applyEvents([
			{
				type: "tool_execution_start",
				toolCallId: "live",
				toolName: "write",
				args: { path: "xd://grep", content: '{"pattern":"dispatchXdevTool"' },
			},
		]);
		await mountCard("live", "write", { path: "xd://grep", content: '{"pattern":"dispatchXdevTool"' });

		// GrepRenderer reads a missing result as zero matches.
		expect(bodyText()).not.toContain("No matches");
		expect(bodyText()).toContain("dispatchXdevTool");
	});

	it("keeps a real file write on the write card", async () => {
		const args = { path: "src/app.ts", content: "export const a = 1;" };
		deviceCall("file", args, {
			content: [{ type: "text", text: "Successfully wrote 21 bytes to src/app.ts" }],
			details: {},
		});
		await mountCard("file", "write", args);

		expect(bodyText()).toContain("src/app.ts");
		expect(bodyText()).toContain("1 line");
	});
});

describe("device call headers", () => {
	it("reads as the tool that ran instead of the device url", () => {
		expect(
			getToolSummary("write", { path: "xd://lsp", content: '{"action":"references","symbol":"buildTool"}' }),
		).toBe("lsp · references buildTool");
		// A half-streamed payload decodes to nothing but still names the device.
		expect(getToolSummary("write", { path: "xd://security_scan", content: '{"act' })).toBe("security_scan");
	});
});

describe("historical saved-session media tools", () => {
	it("keeps rendering decisions and non-blank headers for saved generate_image, generate_media, and tts calls", () => {
		const undecided = HISTORICAL_SAVED_TOOLS.filter(
			name => getToolRenderer(name) === GenericRenderer && !(GENERIC_BY_DESIGN as readonly string[]).includes(name),
		);
		expect(undecided).toEqual([]);
		expect(getToolRenderer("generate_image")).toBe(ImageRenderer);
		expect(getToolRenderer("generate_media")).toBe(ImageRenderer);
		for (const name of HISTORICAL_SAVED_TOOLS) {
			expect(getToolSummary(name, SAMPLE_ARGS[name] ?? {}).trim()).not.toBe("");
		}
	});

	it("summarizes every generate_media op shape", () => {
		expect(getToolSummary("generate_media", { op: "models", kind: "video", query: "kling" })).toBe("video kling");
		expect(getToolSummary("generate_media", { op: "models", query: "flux" })).toBe("flux");
		expect(getToolSummary("generate_media", { op: "job", id: "job-42" })).toBe("job-42");
		expect(getToolSummary("generate_media", { op: "schema", model: "fal-ai/flux/dev" })).toBe("fal-ai/flux/dev");
		expect(getToolSummary("generate_media", { op: "run", model: "fal-ai/kling-video" })).toBe("fal-ai/kling-video");
		expect(getToolSummary("generate_media", { op: "speech", text: "Hello world" })).toBe("Hello world");
		expect(getToolSummary("generate_media", { op: "image", subject: "neon owl" })).toBe("neon owl");
		expect(getToolSummary("generate_media", { text: "single-op speech" })).toBe("single-op speech");
		expect(getToolSummary("generate_media", { prompt: "legacy prompt" })).toBe("legacy prompt");
	});

	it("renders generate_media details.files as clickable PathLinks with byte sizes and model header fallback", async () => {
		useToolsStore.getState().applyEvents([
			{
				type: "tool_execution_start",
				toolCallId: "media-run",
				toolName: "generate_media",
				args: { op: "run", model: "fal-ai/kling-video" },
			},
			{
				type: "tool_execution_end",
				toolCallId: "media-run",
				toolName: "generate_media",
				result: {
					content: [{ type: "text", text: "Saved 2 files" }],
					details: {
						op: "run",
						provider: "stencil",
						model: "fal-ai/kling-video",
						files: [
							{ path: "/tmp/clip.mp4", size: 1_572_864, contentType: "video/mp4", field: "video" },
							{ path: "/tmp/thumb.png", size: 2048, contentType: "image/png", field: "thumbnail" },
						],
					},
				},
				isError: false,
			},
		]);

		await mountCard("media-run", "generate_media", { op: "run", model: "fal-ai/kling-video" });

		const rendered = bodyText();
		expect(rendered).toContain("fal-ai/kling-video");
		expect(rendered).toContain("/tmp/clip.mp4");
		expect(rendered).toContain("1.5 MB");
		expect(rendered).toContain("/tmp/thumb.png");
		expect(rendered).toContain("2.0 KB");

		const linkTitles = containers.flatMap(container =>
			[...container.querySelectorAll("button[title]")].map(node => node.getAttribute("title") ?? ""),
		);
		expect(linkTitles.some(title => title.startsWith("/tmp/clip.mp4"))).toBe(true);
		expect(linkTitles.some(title => title.startsWith("/tmp/thumb.png"))).toBe(true);
	});

	it("falls back to args.text, args.query, args.id, and args.op in ImageRenderer headers and surfaces errors", async () => {
		const renderCases: Array<{
			args: Record<string, unknown>;
			result: unknown;
			isError?: boolean;
			expected: string[];
		}> = [
			{
				args: { op: "speech", text: "Spoken announcement" },
				result: {
					content: [{ type: "text", text: "Saved /tmp/speech.mp3" }],
					details: { op: "speech", files: [{ path: "/tmp/speech.mp3", size: 512, contentType: "audio/mpeg" }] },
				},
				expected: ["Spoken announcement", "/tmp/speech.mp3", "512 B"],
			},
			{
				args: { op: "models", kind: "audio", query: "music" },
				result: { content: [{ type: "text", text: "fal-ai/lyria" }] },
				expected: ["audio music", "fal-ai/lyria"],
			},
			{
				args: { op: "job", id: "job-77" },
				result: { content: [{ type: "text", text: "Queued" }] },
				expected: ["job-77", "Queued"],
			},
			{
				args: { op: "schema" },
				result: { content: [{ type: "text", text: "Missing model" }] },
				isError: true,
				expected: ["schema", "Missing model"],
			},
		];

		for (const item of renderCases) {
			const container = document.createElement("div");
			document.body.appendChild(container);
			containers.push(container);
			const root = createRoot(container);
			roots.push(root);
			await act(async () => {
				root.render(
					<I18nProvider>
						<ImageRenderer args={item.args} result={item.result} isError={item.isError} />
					</I18nProvider>,
				);
			});
			for (const token of item.expected) {
				expect(container.textContent).toContain(token);
			}
		}
	});
});
