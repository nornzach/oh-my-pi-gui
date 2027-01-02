import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage, ImageContent } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useMessagesStore } from "../../stores/messages";
import { useSessionStore } from "../../stores/session";
import { useSettingsStore } from "../../stores/settings";
import { useTabsStore } from "../../stores/tabs";
import { useToastStore } from "../../stores/toast";
import { useToolsStore } from "../../stores/tools";
import { useUiStore } from "../../stores/ui";

import { MessageBubble } from "./MessageBubble";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

const toolCallId = "call_read_package";
const assistantMessage: AgentMessage = {
	role: "assistant",
	content: [
		{
			type: "toolCall",
			id: toolCallId,
			name: "read",
			arguments: { path: "packages/gui/package.json" },
		},
	],
	timestamp: "2026-08-02T12:00:00.000Z",
};
const toolResultMessage: AgentMessage = {
	role: "toolResult",
	toolCallId,
	toolName: "read",
	content: [{ type: "text", text: '{"name":"@oh-my-pi/omp-gui"}' }],
	isError: false,
	timestamp: "2026-08-02T12:00:01.000Z",
};

afterEach(() => {
	useToolsStore.getState().reset();
	useUiStore.getState().setThinkingExpanded(false);
});

describe("MessageBubble tool messages", () => {
	it("hydrates a completed tool card and folds away the standalone result", () => {
		useToolsStore.getState().hydrateMessages([assistantMessage, toolResultMessage]);

		const entry = useToolsStore.getState().activeTools.get(toolCallId);
		expect(entry).toMatchObject({
			toolName: "read",
			args: { path: "packages/gui/package.json" },
			status: "done",
			isError: false,
		});

		const callHtml = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble message={assistantMessage} />
			</I18nProvider>,
		);
		expect(callHtml).toContain("read");
		expect(callHtml).toContain("packages/gui/package.json");
		expect(
			renderToStaticMarkup(
				<I18nProvider>
					<MessageBubble message={toolResultMessage} />
				</I18nProvider>,
			),
		).toBe("");
	});

	it("shows edited files for freeform edit calls in collapsed headers", () => {
		const message: AgentMessage = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_edit_patch",
					name: "edit",
					arguments: {
						input: "*** Begin Patch\n[packages/gui/src/first.ts#A1B2] PUT 1.=1:\n+first\n[packages/gui/src/second.ts#C3D4] PUT 1.=1:\n+second\n*** End Patch\n",
					},
				},
			],
			timestamp: "2026-08-12T00:00:00.000Z",
		};
		useToolsStore.getState().hydrateMessages([message]);

		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble message={message} />
			</I18nProvider>,
		);
		expect(html).toContain("packages/gui/src/first.ts +1");
	});

	it("counts the changed files a bash call did not list", async () => {
		const call: AgentMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_codegen", name: "bash", arguments: { command: "bun run codegen" } }],
			timestamp: "2026-08-12T00:00:00.000Z",
		};
		const result = (details: Record<string, unknown>): AgentMessage => ({
			role: "toolResult",
			toolCallId: "call_codegen",
			toolName: "bash",
			content: [{ type: "text", text: "done" }],
			details,
			timestamp: "2026-08-12T00:00:01.000Z",
		});
		const changes = ["a.ts", "b.ts"].map(path => ({ tool: "write", args: { path, content: "x" }, inner: {} }));
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			useToolsStore.getState().hydrateMessages([call, result({ changes, changesOmitted: 38 })]);
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble message={call} />
					</I18nProvider>,
				);
			});
			expect(container.textContent).toContain("Changed 40 files");
			expect(container.textContent).toContain("38 more not listed");

			await act(async () => useToolsStore.getState().hydrateMessages([call, result({ changes })]));
			expect(container.textContent).toContain("Changed 2 files");
			expect(container.textContent).not.toContain("not listed");
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	});

	it("displays +N / -M diff line counts in collapsed BashFileChangeCard headers without expanding DiffView", async () => {
		const call: AgentMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_bash_diff", name: "bash", arguments: { command: "sed -i ..." } }],
			timestamp: "2026-08-12T00:00:00.000Z",
		};
		const diff = [
			"--- a/src/example.ts",
			"+++ b/src/example.ts",
			"@@ -1,3 +1,4 @@",
			" const keep = 1;",
			"-const oldOne = 2;",
			"+const newOne = 2;",
			"+const newTwo = 3;",
		].join("\n");
		const res: AgentMessage = {
			role: "toolResult",
			toolCallId: "call_bash_diff",
			toolName: "bash",
			content: [{ type: "text", text: "done" }],
			details: {
				changes: [{ tool: "edit", args: { path: "src/example.ts" }, inner: { diff } }],
			},
			timestamp: "2026-08-12T00:00:01.000Z",
		};
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			useToolsStore.getState().hydrateMessages([call, res]);
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble message={call} />
					</I18nProvider>,
				);
			});
			// Collapsed header must show +2 / -1 without mounting the expanded diff body.
			expect(container.textContent).toContain("+2");
			expect(container.textContent).toContain("-1");
			expect(container.querySelector(".omp-collapse")).toBeNull();
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	});

	it("keeps repeated provider call ids paired with their own historical results", async () => {
		const firstCall: AgentMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "read:0", name: "read", arguments: { path: "first.txt" } }],
			timestamp: "2026-08-02T12:00:02.000Z",
		};
		const firstResult: AgentMessage = {
			role: "toolResult",
			toolCallId: "read:0",
			toolName: "read",
			content: [{ type: "text", text: "FIRST_RESULT" }],
			timestamp: "2026-08-02T12:00:03.000Z",
		};
		const secondCall: AgentMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "read:0", name: "read", arguments: { path: "second.txt" } }],
			timestamp: "2026-08-02T12:00:04.000Z",
		};
		const secondResult: AgentMessage = {
			role: "toolResult",
			toolCallId: "read:0",
			toolName: "read",
			content: [{ type: "text", text: "SECOND_RESULT" }],
			timestamp: "2026-08-02T12:00:05.000Z",
		};
		useToolsStore.getState().hydrateMessages([firstCall, firstResult, secondCall, secondResult]);
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<div id="first-call">
							<MessageBubble message={firstCall} />
						</div>
						<div id="second-call">
							<MessageBubble message={secondCall} />
						</div>
					</I18nProvider>,
				);
			});
			const firstNode = container.querySelector("#first-call");
			const secondNode = container.querySelector("#second-call");
			const firstButton = firstNode?.querySelector("button");
			const secondButton = secondNode?.querySelector("button");
			if (!firstNode || !secondNode || !firstButton || !secondButton) throw new Error("tool cards did not render");
			await act(async () => firstButton.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
			await act(async () => secondButton.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
			expect(firstNode.textContent).toContain("FIRST_RESULT");
			expect(firstNode.textContent).not.toContain("SECOND_RESULT");
			expect(secondNode.textContent).toContain("SECOND_RESULT");
			expect(secondNode.textContent).not.toContain("FIRST_RESULT");
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	});
});

describe("MessageBubble user content", () => {
	it("shows old paths as filename cards instead of raw text", () => {
		const { document } = parseHTML(
			renderToStaticMarkup(
				<I18nProvider>
					<MessageBubble
						message={{ role: "user", content: 'Compare these @"/tmp/计划 V2.docx" @workspace/view.html' }}
					/>
				</I18nProvider>,
			),
		);
		expect(document.body.textContent).not.toContain("@/tmp/");
		expect(
			[...document.querySelectorAll("[data-message-attachments] button")].map(button => button.textContent),
		).toEqual(["计划 V2.docx", "view.html"]);
		expect(document.querySelector(".markdown-body")?.textContent).toBe("Compare these");
	});

	it("consolidates consecutive thinking snippets without swallowing a subsequent reply", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					message={{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "Checking the source." },
							{ type: "thinking", thinking: "Checking the output." },
							{ type: "text", text: "Ready to ship." },
						],
					}}
				/>
			</I18nProvider>,
		);
		const { document } = parseHTML(html);
		expect(document.querySelectorAll(".omp-thinking-block")).toHaveLength(1);
		expect(document.querySelector(".markdown-body")?.textContent).toBe("Ready to ship.");
	});

	it("can fold either thinking block in one answer independently even without a message ID", async () => {
		useUiStore.getState().setThinkingExpanded(true);
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble
							message={{
								role: "assistant",
								content: [
									{ type: "thinking", thinking: "First thought" },
									{ type: "text", text: "The answer." },
									{ type: "thinking", thinking: "Second thought" },
								],
							}}
						/>
					</I18nProvider>,
				);
			});

			const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(".omp-collapse-button"));
			const headers = Array.from(container.querySelectorAll(".omp-thinking-header"));
			expect(buttons).toHaveLength(2);
			expect(headers).toHaveLength(2);
			expect(headers.every(header => header.getAttribute("aria-expanded") === "true")).toBe(true);

			await act(async () => buttons[1]!.click());
			expect(headers.map(header => header.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
			await act(async () => buttons[0]!.click());
			expect(headers.map(header => header.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	});

	it("shows an assistant reaction on the user bubble", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					message={{
						role: "user",
						content: [{ type: "text", text: "Ship it?" }],
						timestamp: "2026-08-06T00:00:00.000Z",
					}}
					reaction="👍"
				/>
			</I18nProvider>,
		);
		expect(html).toContain('role="img"');
		expect(html).toContain("👍");
	});

	it("renders user text through the same Markdown pipeline as assistant text", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					message={{
						role: "user",
						content: [{ type: "text", text: "**bold** and `code`" }],
						timestamp: "2026-08-06T00:00:00.000Z",
					}}
				/>
			</I18nProvider>,
		);
		expect(html).toContain("<strong>bold</strong>");
		expect(html).toContain("<code");
	});

	it("keeps SQL JSONPath dollars literal instead of parsing them as inline math", () => {
		const sql =
			"JSON_SET(o.parameters, '$.reasoning_effort.required', FALSE, '$.reasoning_effort.default', 'medium')";
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					message={{
						role: "user",
						content: [{ type: "text", text: sql }],
						timestamp: "2026-08-13T00:00:00.000Z",
					}}
				/>
			</I18nProvider>,
		);
		expect(html).toContain("$.reasoning_effort.required");
		expect(html).toContain("$.reasoning_effort.default");
		expect(html).not.toContain("katex");
	});

	it("renders user bubble prose at text-omp-md and avoids duplicating assistant timestamps inside UsageRow", () => {
		const userHtml = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					message={{
						role: "user",
						content: [{ type: "text", text: "Balanced size" }],
						timestamp: "2026-08-13T14:30:00.000Z",
					}}
				/>
			</I18nProvider>,
		);
		expect(userHtml).toContain("text-omp-md");
		expect(userHtml).not.toContain("text-omp-lg");
		expect(userHtml).not.toContain("text-omp-xl");

		const initialSettings = useSettingsStore.getInitialState();
		const prevShowUsage = initialSettings.showTokenUsage;
		initialSettings.showTokenUsage = true;
		try {
			const nowIso = new Date().toISOString();
			const d = new Date(nowIso);
			const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
			const assistantHtml = renderToStaticMarkup(
				<I18nProvider>
					<MessageBubble
						message={{
							role: "assistant",
							model: "kimi-k3",
							duration: 1200,
							content: [{ type: "text", text: "Single timestamp" }],
							usage: { input: 500, output: 120, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
							timestamp: nowIso,
						}}
					/>
				</I18nProvider>,
			);
			const matches = assistantHtml.match(new RegExp(`>${hhmm}<`, "g")) ?? [];
			expect(matches).toHaveLength(1);
			expect(assistantHtml).toContain("kimi-k3");
		} finally {
			initialSettings.showTokenUsage = prevShowUsage;
		}
	});
});

describe("MessageBubble compaction summaries", () => {
	it("shows the maintenance method and before-to-after context size", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					message={{
						role: "compactionSummary",
						summary: "Long archived context details.",
						shortSummary: "Kept the active work.",
						method: "remote",
						tokensBefore: 256_000,
						tokensAfter: 20_000,
						timestamp: "2026-08-20T00:00:00.000Z",
					}}
				/>
			</I18nProvider>,
		);

		expect(html).toContain("Remote compacted · 256.0k → 20.0k");
		expect(html).toContain("Kept the active work.");
		expect(html).not.toContain("Long archived context details.");
	});

	it("preserves an unknown maintenance method and a zero-token starting point", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					message={{
						role: "compactionSummary",
						summary: "Future compactor finished.",
						method: "future",
						tokensBefore: 0,
						tokensAfter: 12,
						timestamp: "2026-08-20T00:00:00.000Z",
					}}
				/>
			</I18nProvider>,
		);

		expect(html).toContain("future · 0 → 12");
	});
});

describe("MessageBubble completion events", () => {
	it("renders supervised-process failures as one compact status row without the wire type", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					compact
					message={{
						role: "custom",
						customType: "launch-completion",
						content: "Supervised process backend-smoke failed with exit code 1.",
						details: {
							daemons: [{ name: "backend-smoke", state: "failed", exitCode: 1 }],
						},
						display: true,
						timestamp: "2026-08-20T00:00:00.000Z",
					}}
				/>
			</I18nProvider>,
		);
		expect(html).toContain("backend-smoke");
		expect(html).toContain("exit 1");
		expect(html).not.toContain("launch-completion");
		expect(html).not.toContain("omp-custom-turn");
	});

	it("reveals background output only after expanding its native disclosure row", async () => {
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble
							message={{
								role: "custom",
								customType: "async-result",
								content:
									"<system-notice>Background job bg-7 has completed.\nResume your work using the result below.\nBUILD_OUTPUT</system-notice>",
								details: { jobs: [{ jobId: "bg-7", type: "bash", label: "bun run build" }] },
								display: true,
								timestamp: "2026-08-20T00:00:00.000Z",
							}}
						/>
					</I18nProvider>,
				);
			});

			const details = container.querySelector("details");
			expect(details).not.toBeNull();
			expect(container.textContent).toContain("bun run build");
			expect(container.textContent).not.toContain("BUILD_OUTPUT");
			await act(async () => {
				if (!details) throw new Error("missing background output disclosure");
				details.open = true;
				details.dispatchEvent(new Event("toggle"));
			});
			expect(container.textContent).toContain("BUILD_OUTPUT");
			expect(container.textContent).not.toContain("Background job");
			expect(container.textContent).not.toContain("Resume your work");
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	});
});

describe("MessageBubble noise filtering", () => {
	const at = "2026-08-02T12:00:00.000Z";

	it('renders nothing for punctuation-only text or thinking blocks (model filler like ".")', () => {
		for (const text of [".", "…", "---", " ", "***"]) {
			for (const message of [
				{ role: "assistant" as const, content: [{ type: "text" as const, text }], timestamp: at },
				{ role: "assistant" as const, content: [{ type: "thinking" as const, thinking: text }], timestamp: at },
			]) {
				expect(
					renderToStaticMarkup(
						<I18nProvider>
							<MessageBubble message={message} />
						</I18nProvider>,
					),
				).toBe("");
			}
		}
	});

	it("keeps real text, CJK, and emoji-only blocks", () => {
		for (const text of ["已修复", "Done.", "👍"]) {
			const message: AgentMessage = { role: "assistant", content: [{ type: "text", text }], timestamp: at };
			expect(
				renderToStaticMarkup(
					<I18nProvider>
						<MessageBubble message={message} />
					</I18nProvider>,
				),
			).toContain(text);
		}
	});

	it("compacts tool-only messages — no hover footer chrome", () => {
		useToolsStore.getState().hydrateMessages([assistantMessage, toolResultMessage]);
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble message={assistantMessage} />
			</I18nProvider>,
		);
		// The timestamp/copy/branch footer is message-level chrome a tool card
		// doesn't need (copy would copy an empty string).
		expect(html).not.toContain("Copy message text");
		expect(html).toContain("py-1.5");
	});

	it("keeps copy and branch on the reply and out of intermediate tool messages", () => {
		const mixed: AgentMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: "Fixed." },
				{ type: "toolCall", id: "call_mixed", name: "read", arguments: { path: "x" } },
			],
			timestamp: at,
		};
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble message={mixed} />
			</I18nProvider>,
		);
		expect(html).toContain("Fixed.");
		expect(html).not.toContain("Copy message text");
		expect(html).not.toContain("Branch from here");
		const reply = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble message={{ ...mixed, content: [{ type: "text", text: "Done." }] }} />
			</I18nProvider>,
		);
		expect(reply).toContain("Copy message text");
	});

	it("offers branch-to-new-tab on user and assistant messages even before legacy ids are resolved", () => {
		const user: AgentMessage = {
			role: "user",
			entryId: "user-entry",
			content: [{ type: "text", text: "branch point" }],
			timestamp: at,
		};
		const assistant: AgentMessage = {
			role: "assistant",
			entryId: "assistant-entry",
			content: [{ type: "text", text: "answer" }],
			timestamp: at,
		};
		const render = (message: AgentMessage) =>
			renderToStaticMarkup(
				<I18nProvider>
					<MessageBubble message={message} />
				</I18nProvider>,
			);

		expect(render(user)).toContain("Branch to a new tab from here");
		expect(render(assistant)).toContain("Branch to a new tab from here");
		expect(render({ ...assistant, entryId: undefined })).toContain("Branch to a new tab from here");
	});

	it("shows only the provider's reasoning count, once across separate thinking blocks", () => {
		const render = (usage: { output: number; reasoningTokens?: number }) =>
			renderToStaticMarkup(
				<I18nProvider>
					<MessageBubble
						message={{
							role: "assistant",
							content: [
								{ type: "thinking", thinking: "Inspect." },
								{ type: "text", text: "Interim answer." },
								{ type: "thinking", thinking: "Verify." },
							],
							timestamp: at,
							duration: 1000,
							usage,
						}}
					/>
				</I18nProvider>,
			);
		const gauges = (usage: { output: number; reasoningTokens?: number }) =>
			Array.from(
				parseHTML(render(usage)).document.querySelectorAll(".omp-thinking-gauge"),
				node => node.textContent,
			);
		expect(gauges({ output: 99, reasoningTokens: 7 })).toEqual(["7 tokens"]);
		expect(gauges({ output: 99 })).toEqual([]);
		expect(gauges({ output: 99, reasoningTokens: 0 })).toEqual(["0 tokens"]);
	});

	it("uses compact chrome for expanded process details containing reasoning and tools", () => {
		const processMessage: AgentMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Inspect first." },
				{ type: "toolCall", id: "call_process", name: "read", arguments: { path: "x" } },
			],
			timestamp: at,
		};
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble compact message={processMessage} />
			</I18nProvider>,
		);
		expect(html).toContain("read");
		expect(html).not.toContain("Copy message text");
		expect(html).toContain("py-1.5");
		expect(html).toContain("omp-assistant-turn--compact");
	});

	it("uses the full-width transcript content surface for assistant output", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					message={{
						role: "assistant",
						content: [{ type: "text", text: "A long answer that must follow the transcript reading measure." }],
						timestamp: at,
					}}
				/>
			</I18nProvider>,
		);
		expect(html).toContain('class="omp-transcript-content min-w-0"');
		expect(html).not.toContain('class="min-w-0 flex-1"');
	});
});

describe("MessageBubble ended replies", () => {
	const ended = (stopReason: string, errorMessage: string) =>
		renderToStaticMarkup(
			<I18nProvider>
				<MessageBubble
					message={{
						role: "assistant",
						content: [{ type: "text", text: "Half an answer" }],
						stopReason,
						errorMessage,
						timestamp: "2026-08-06T00:00:00.000Z",
					}}
				/>
			</I18nProvider>,
		);

	it("shows a reply the user stopped as stopped, not as a failed request", () => {
		const html = ended("aborted", "Request was aborted");
		expect(html).toContain("Interrupted");
		expect(html).toContain("omp-interrupted-pill");
		expect(html).not.toContain("Request was aborted");
		expect(html).not.toContain("The request failed");
		expect(html).not.toContain('role="alert"');
	});

	it("keeps an abort reason that says more than the stop itself", () => {
		expect(ended("aborted", "Handoff aborted by session")).toContain("Handoff aborted by session");
	});

	it("still reports a provider error as a failed request", () => {
		const html = ended("error", "429 Too Many Requests");
		expect(html).toContain("The request failed");
		expect(html).toContain('role="alert"');
	});

	it("explains an unusable proxy, keeping Bun's error under Technical details", () => {
		const html = ended(
			"error",
			'UnsupportedProxyProtocol fetching "https://example.com/v1/chat". For more information, pass `verbose: true` in the second argument to fetch()',
		);
		expect(html).toContain("The request failed");
		expect(html).toContain("HTTP and HTTPS proxies");
		const [sentence, details] = html.split("<details");
		expect(sentence).not.toContain("UnsupportedProxyProtocol");
		expect(details).toContain("Technical details");
		expect(details).toContain("UnsupportedProxyProtocol");
	});

	it("leaves out Technical details when the sentence is already the whole text", () => {
		expect(ended("error", "Workspace is read-only")).not.toContain("<details");
	});

	it("shows official guidance and the policy code without offering to resend the blocked reply", async () => {
		const message: AgentMessage = {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage:
				"Codex error event: This content was flagged for possible cybersecurity risk. (code=cyber_policy)",
			timestamp: "2026-08-06T00:00:00.000Z",
		};
		useMessagesStore.setState({ messages: [message], liveMessages: [] });
		useSessionStore.setState({ isStreaming: false, retryInfo: null, status: "ready" });
		const host = document.createElement("div");
		const root = createRoot(host as never);
		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble message={message} />
					</I18nProvider>,
				);
			});
			expect(host.textContent).toContain("OpenAI blocked the request");
			expect(host.querySelector("a")?.getAttribute("href")).toBe(
				"https://learn.chatgpt.com/docs/cyber-safety#false-positives",
			);
			expect(host.querySelector("details")?.textContent).toContain("code=cyber_policy");
			expect(host.textContent).not.toContain("Retry");
		} finally {
			await act(async () => root.unmount());
			useMessagesStore.setState({ messages: [], liveMessages: [] });
		}
	});

	it("reads as a step along the way while the agent is still trying", async () => {
		const message: AgentMessage = {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: "500 Upstream overloaded",
			timestamp: "2026-08-06T00:00:00.000Z",
		};
		useMessagesStore.setState({ messages: [message], liveMessages: [] });
		useSessionStore.setState({ isStreaming: true, status: "ready" });
		const host = document.createElement("div");
		const root = createRoot(host as never);
		await act(async () => {
			root.render(
				<I18nProvider>
					<MessageBubble message={message} />
				</I18nProvider>,
			);
		});
		expect(host.textContent).toContain("Attempt failed, trying again");
		expect(host.textContent).not.toContain("The request failed");
		expect(host.querySelector('[role="alert"]')).toBeNull();

		await act(async () => {
			useSessionStore.setState({ isStreaming: false });
		});
		expect(host.textContent).toContain("The request failed");
		expect(host.querySelector('[role="alert"]')).not.toBeNull();
		expect(host.textContent).toContain("Retry");

		await act(async () => root.unmount());
		useMessagesStore.setState({ messages: [], liveMessages: [] });
	});

	it("edits a user bubble inline and forks only when Send is clicked (#103)", async () => {
		const image: ImageContent = { type: "image", data: "YWJj", mimeType: "image/png" };
		const branch = vi.fn(async () => ({
			type: "response" as const,
			command: "branch",
			success: true as const,
			data: { text: "original prompt", cancelled: false },
		}));
		const prompt = vi.fn(async () => ({
			type: "response" as const,
			command: "prompt",
			success: true as const,
			data: {},
		}));
		const getState = vi.fn(async () => ({
			type: "response" as const,
			command: "get_state",
			success: true as const,
			data: {},
		}));
		const getTranscript = vi.fn(async () => ({
			type: "response" as const,
			command: "get_transcript",
			success: true as const,
			data: { messages: [] },
		}));
		(window as unknown as { omp?: unknown }).omp = {
			rpc: { branch, prompt, getState, getTranscript, getSessionTree: vi.fn() },
		};

		const userMessage: AgentMessage = {
			role: "user",
			entryId: "user-edit-entry",
			content: [{ type: "text", text: "original prompt" }, image],
			timestamp: "2026-08-06T00:00:00.000Z",
		};
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host as never);

		const reactProps = (element: Element): Record<string, (...args: unknown[]) => void> => {
			const key = Object.keys(element).find(name => name.startsWith("__reactProps$"));
			return key
				? ((element as unknown as Record<string, unknown>)[key] as Record<string, (...args: unknown[]) => void>)
				: {};
		};

		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble message={userMessage} />
					</I18nProvider>,
				);
			});

			// Clicking the pencil icon opens inline editing without forking.
			const editButton = host.querySelector('button[aria-label="Edit and resend from here"]');
			expect(editButton).not.toBeNull();
			await act(async () => {
				reactProps(editButton!).onClick?.();
			});

			expect(branch).not.toHaveBeenCalled();
			const textarea = host.querySelector("textarea");
			expect(textarea).not.toBeNull();
			const textareaFields = textarea as unknown as { value?: string; defaultValue?: string };
			expect(textareaFields.value || textareaFields.defaultValue).toBe("original prompt");

			// Pressing Escape cancels editing, prevents default (so turn abort never fires), and never forks.
			const preventDefault = vi.fn();
			const stopPropagation = vi.fn();
			await act(async () => {
				reactProps(textarea!).onKeyDown?.({ key: "Escape", preventDefault, stopPropagation });
			});
			expect(preventDefault).toHaveBeenCalledTimes(1);
			expect(stopPropagation).toHaveBeenCalledTimes(1);
			expect(host.querySelector("textarea")).toBeNull();
			expect(branch).not.toHaveBeenCalled();

			// Re-open, edit text, verify Alt+Enter does not submit, then click Send -> forks and sends edited text + images.
			const editButtonAgain = host.querySelector('button[aria-label="Edit and resend from here"]');
			await act(async () => {
				reactProps(editButtonAgain!).onClick?.();
			});
			const editor = host.querySelector("textarea")!;
			await act(async () => {
				reactProps(editor).onChange?.({ target: { value: "updated prompt" } });
			});
			const altEnterPrevent = vi.fn();
			await act(async () => {
				reactProps(editor).onKeyDown?.({ key: "Enter", altKey: true, preventDefault: altEnterPrevent });
			});
			expect(altEnterPrevent).not.toHaveBeenCalled();
			expect(branch).not.toHaveBeenCalled();
			const sendButton = [...host.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Send");
			expect(sendButton).not.toBeNull();
			await act(async () => {
				reactProps(sendButton!).onClick?.();
			});

			expect(branch).toHaveBeenCalledWith("user-edit-entry", true);
			expect(prompt).toHaveBeenCalledWith("updated prompt", [image]);
			expect(host.querySelector("textarea")).toBeNull();
		} finally {
			await act(async () => root.unmount());
			host.remove();
			delete (window as unknown as { omp?: unknown }).omp;
			useToastStore.setState({ toasts: [] });
		}
	});

	it("keeps the inline editor and edited text open when branch fails (#103)", async () => {
		const branch = vi.fn(async () => ({
			type: "response" as const,
			command: "branch",
			success: false as const,
			error: "Compaction in progress",
		}));
		const prompt = vi.fn();
		(window as unknown as { omp?: unknown }).omp = {
			rpc: { branch, prompt, getSessionTree: vi.fn() },
		};

		const userMessage: AgentMessage = {
			role: "user",
			entryId: "user-edit-fail",
			content: "first version",
			timestamp: "2026-08-06T00:00:00.000Z",
		};
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host as never);

		const reactProps = (element: Element): Record<string, (...args: unknown[]) => void> => {
			const key = Object.keys(element).find(name => name.startsWith("__reactProps$"));
			return key
				? ((element as unknown as Record<string, unknown>)[key] as Record<string, (...args: unknown[]) => void>)
				: {};
		};

		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble message={userMessage} />
					</I18nProvider>,
				);
			});

			await act(async () => {
				reactProps(host.querySelector('button[aria-label="Edit and resend from here"]')!).onClick?.();
			});
			await act(async () => {
				reactProps(host.querySelector("textarea")!).onChange?.({ target: { value: "keep this edit" } });
			});
			const sendButton = [...host.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Send")!;
			await act(async () => {
				reactProps(sendButton).onClick?.();
			});

			expect(branch).toHaveBeenCalledTimes(1);
			expect(prompt).not.toHaveBeenCalled();
			const textarea = host.querySelector("textarea");
			expect(textarea).not.toBeNull();
			expect((textarea as unknown as { value: string }).value).toBe("keep this edit");
		} finally {
			await act(async () => root.unmount());
			host.remove();
			delete (window as unknown as { omp?: unknown }).omp;
			useToastStore.setState({ toasts: [] });
		}
	});

	it("re-enables ExecutionBubble Cancel on RPC rejection and blocks same-tick double-cancel", async () => {
		const deferred = Promise.withResolvers<{ type: "response"; command: string; success: boolean; error?: string }>();
		const abortEval = vi.fn().mockReturnValueOnce(deferred.promise);
		(window as unknown as { omp?: unknown }).omp = { rpc: { abortEval } };

		const runningMsg: AgentMessage = {
			role: "bashExecution",
			command: "sleep 10",
			running: true,
			timestamp: "2026-08-06T00:00:00.000Z",
		};
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host as never);

		const reactProps = (element: Element): Record<string, (...args: unknown[]) => void> => {
			const key = Object.keys(element).find(name => name.startsWith("__reactProps$"));
			return key
				? ((element as unknown as Record<string, unknown>)[key] as Record<string, (...args: unknown[]) => void>)
				: {};
		};

		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble message={runningMsg} />
					</I18nProvider>,
				);
			});

			const cancelBtn = host.querySelector('button[title="Cancel"]') as HTMLButtonElement | null;
			expect(cancelBtn).not.toBeNull();
			await act(async () => {
				reactProps(cancelBtn!).onClick?.();
				reactProps(cancelBtn!).onClick?.();
			});
			expect(abortEval).toHaveBeenCalledTimes(1);
			expect(cancelBtn?.disabled).toBe(true);

			await act(async () => {
				deferred.reject(new Error("eval abort failed"));
				await Promise.resolve();
			});
			expect(cancelBtn?.disabled).toBe(false);
			expect(useToastStore.getState().toasts.some(item => item.message?.includes("eval abort failed"))).toBe(true);
		} finally {
			await act(async () => root.unmount());
			host.remove();
			delete (window as unknown as { omp?: unknown }).omp;
			useToastStore.setState({ toasts: [] });
		}
	});

	it("prevents same-tick double-click on MessageError Retry", async () => {
		const deferred = Promise.withResolvers<{
			type: "response";
			command: string;
			success: boolean;
			data?: { retried?: boolean };
		}>();
		const retry = vi.fn().mockReturnValueOnce(deferred.promise);
		(window as unknown as { omp?: unknown }).omp = { rpc: { retry } };

		const failedMsg: AgentMessage = {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: "503 Service Unavailable",
			timestamp: "2026-08-06T00:00:00.000Z",
		};
		useMessagesStore.setState({ messages: [failedMsg], liveMessages: [] });
		useSessionStore.setState({ isStreaming: false, retryInfo: null, status: "ready" });

		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host as never);

		const reactProps = (element: Element): Record<string, (...args: unknown[]) => void> => {
			const key = Object.keys(element).find(name => name.startsWith("__reactProps$"));
			return key
				? ((element as unknown as Record<string, unknown>)[key] as Record<string, (...args: unknown[]) => void>)
				: {};
		};

		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble message={failedMsg} />
					</I18nProvider>,
				);
			});

			const retryBtn = [...host.querySelectorAll("button")].find(btn => btn.textContent?.includes("Retry"));
			expect(retryBtn).toBeDefined();
			await act(async () => {
				reactProps(retryBtn!).onClick?.();
				reactProps(retryBtn!).onClick?.();
			});
			expect(retry).toHaveBeenCalledTimes(1);

			await act(async () => {
				deferred.resolve({ type: "response", command: "retry", success: true, data: { retried: true } });
				await Promise.resolve();
			});
		} finally {
			await act(async () => root.unmount());
			host.remove();
			delete (window as unknown as { omp?: unknown }).omp;
			useMessagesStore.setState({ messages: [], liveMessages: [] });
			useToastStore.setState({ toasts: [] });
		}
	});

	it("prompts with ConfirmDialog before interrupting an active streaming turn on Edit or Branch (UX-B11)", async () => {
		const branch = vi.fn(async () => ({
			type: "response" as const,
			command: "branch",
			success: true as const,
			data: { text: "original prompt", cancelled: false },
		}));
		const prompt = vi.fn(async () => ({
			type: "response" as const,
			command: "prompt",
			success: true as const,
			data: {},
		}));
		const forkFrom = vi.fn(async () => ({
			type: "response" as const,
			command: "fork_from",
			success: true as const,
			data: { sessionPath: "/tmp/forked.jsonl" },
		}));
		const getState = vi.fn(async () => ({
			type: "response" as const,
			command: "get_state",
			success: true as const,
			data: {},
		}));
		const getTranscript = vi.fn(async () => ({
			type: "response" as const,
			command: "get_transcript",
			success: true as const,
			data: { messages: [] },
		}));
		(window as unknown as { omp?: unknown }).omp = {
			rpc: { branch, prompt, forkFrom, getState, getTranscript, getSessionTree: vi.fn() },
			tabs: { create: vi.fn(async () => null) },
		};
		useTabsStore.setState({
			tabs: [{ id: "tab-stream", cwd: "/work", status: "running", kind: "agent", unreadDone: false }],
			activeTabId: "tab-stream",
		});
		useSessionStore.setState({ isStreaming: true, status: "ready", switchPending: null });

		const userMessage: AgentMessage = {
			role: "user",
			entryId: "user-stream-entry",
			content: [{ type: "text", text: "original prompt" }],
			timestamp: "2026-08-06T00:00:00.000Z",
		};
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host as never);

		const reactProps = (element: Element): Record<string, (...args: unknown[]) => void> => {
			const key = Object.keys(element).find(name => name.startsWith("__reactProps$"));
			return key
				? ((element as unknown as Record<string, unknown>)[key] as Record<string, (...args: unknown[]) => void>)
				: {};
		};

		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<MessageBubble message={userMessage} />
					</I18nProvider>,
				);
			});

			// 1. Trigger Edit while streaming, submit edit -> ConfirmDialog appears without branching yet.
			await act(async () => {
				reactProps(host.querySelector('button[aria-label="Edit and resend from here"]')!).onClick?.();
			});
			await act(async () => {
				reactProps(host.querySelector("textarea")!).onChange?.({ target: { value: "edited while streaming" } });
			});
			const sendButton = [...host.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Send")!;
			await act(async () => {
				reactProps(sendButton).onClick?.();
			});
			expect(branch).not.toHaveBeenCalled();
			expect(document.body.textContent).toContain(translate("message.interruptStreamingTitle"));
			expect(document.body.textContent).toContain(translate("message.interruptStreamingBody"));

			// Cancelling keeps the inline editor open and never interrupts.
			const cancelBtn = [...document.body.querySelectorAll('[role="dialog"] button')].find(
				btn => btn.textContent?.trim() === translate("common.cancel"),
			)!;
			await act(async () => {
				reactProps(cancelBtn).onClick?.();
			});
			expect(branch).not.toHaveBeenCalled();
			expect(host.querySelector("textarea")).not.toBeNull();

			// Submitting again and confirming proceeds with branch(entryId, true) + prompt.
			await act(async () => {
				reactProps(sendButton).onClick?.();
			});
			const confirmBtn = [...document.body.querySelectorAll('[role="dialog"] button')].find(
				btn => btn.textContent?.trim() === translate("message.interruptStreamingConfirm"),
			)!;
			await act(async () => {
				reactProps(confirmBtn).onClick?.();
			});
			expect(branch).toHaveBeenCalledWith("user-stream-entry", true);
			expect(prompt).toHaveBeenCalledWith("edited while streaming", undefined);

			// 2. Trigger Branch while still streaming -> ConfirmDialog appears before forking.
			useSessionStore.setState({ isStreaming: true });
			const branchBtn = host.querySelector('button[aria-label="Branch to a new tab from here"]')!;
			await act(async () => {
				reactProps(branchBtn).onClick?.();
			});
			expect(forkFrom).not.toHaveBeenCalled();
			expect(document.body.textContent).toContain(translate("message.interruptStreamingTitle"));

			const confirmBranchBtn = [...document.body.querySelectorAll('[role="dialog"] button')].find(
				btn => btn.textContent?.trim() === translate("message.interruptStreamingConfirm"),
			)!;
			await act(async () => {
				reactProps(confirmBranchBtn).onClick?.();
			});
			expect(forkFrom).toHaveBeenCalledWith("user-stream-entry");
		} finally {
			await act(async () => root.unmount());
			host.remove();
			delete (window as unknown as { omp?: unknown }).omp;
			useSessionStore.setState({ isStreaming: false, switchPending: null });
			useTabsStore.setState({ tabs: [], activeTabId: null });
			useToastStore.setState({ toasts: [] });
		}
	});
});
