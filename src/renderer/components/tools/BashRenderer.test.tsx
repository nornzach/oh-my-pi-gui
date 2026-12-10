import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../lib/i18n";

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

const { createRoot } = await import("react-dom/client");
const { BashRenderer } = await import("./BashRenderer");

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
});

function bashResult(text: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text", text }], details };
}

describe("BashRenderer", () => {
	it.each([true, false])("shows the bounded execution journal only on demand (live=%s)", async live => {
		const result = bashResult("", {
			trace: { v: 1, history: [{ seq: 3, t_ns: 2e9, kind: "CmdExpanded", argv: ["printf", "trace-only-token"] }] },
		});
		await mount(
			<BashRenderer
				args={{ command: "demo" }}
				result={live ? null : result}
				isPartial={live}
				partialResult={live ? result : undefined}
			/>,
		);
		expect(container.textContent).not.toContain("trace-only-token");
		await act(async () => container.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
		expect(container.textContent).toContain("printf trace-only-token");
	});
	it("renders SGR-colored output as styled spans instead of raw escapes", async () => {
		await mount(
			<BashRenderer
				args={{ command: "vitest run" }}
				result={bashResult("\x1b[32m✓ 12 passed\x1b[0m, \x1b[31m✗ 1 failed\x1b[0m")}
			/>,
		);
		const spans = [...container.querySelectorAll("span")].filter(el => el.getAttribute("style")?.includes("color"));
		expect(spans.length).toBeGreaterThanOrEqual(2);
		expect(container.textContent).toContain("✓ 12 passed, ✗ 1 failed");
		expect(container.textContent).not.toContain("[32m");
	});

	it("strips the exit-code trailer an older session saved and restates it as a stats line", async () => {
		await mount(
			<BashRenderer
				args={{ command: "false" }}
				result={bashResult("boom output\nCommand exited with code 1", { exitCode: 1, wallTimeMs: 420 })}
				isError
			/>,
		);
		expect(container.textContent).toContain("boom output");
		expect(container.textContent).not.toContain("Command exited with code 1");
		expect(container.textContent).toContain("Wall: 0.42s");
		expect(container.textContent).toContain("Exit: 1");
	});

	it("states the output minimizer's rewrite on one plain line", async () => {
		await mount(
			<BashRenderer
				args={{ command: "git log" }}
				result={bashResult("abc123 fix parser", {
					wallTimeMs: 300,
					// A rehydrated session may carry any label: colors, a line break, a home path.
					meta: {
						minimized: {
							filter: "\x1b[31mgit\x1b[0m\n/Users/zach/notes",
							inputBytes: 123_290,
							outputBytes: 3_277,
							artifactId: "a1",
						},
					},
				})}
			/>,
		);
		expect(container.textContent).toContain("Minimized: git ~/notes 120.4 KB → 3.2 KB");
	});

	it("strips the bracketed notices around the output and restates them", async () => {
		await mount(
			<BashRenderer
				args={{ command: "make" }}
				result={bashResult(
					"built 3 files\n\n[took 12.34s]\n[timeout clamped: 999s → 5s]\n\n[exit code 2]\n[raw output: local://42.log:raw]\n\n[Showing lines 1-2 of 90. Read local://42.log for full output]",
					{
						exitCode: 2,
						wallTimeMs: 12_340,
						wallTimeNoticeEmitted: true,
						timeoutSeconds: 5,
						requestedTimeoutSeconds: 999,
						artifactId: "42",
						meta: { truncation: { direction: "tail", totalLines: 90, outputLines: 2, artifactId: "42" } },
					},
				)}
				isError
			/>,
		);
		const output = container.querySelector(".whitespace-pre-wrap.text-\\[var\\(--omp-tool-output\\)\\]");
		expect(output?.textContent).toBe("built 3 files\n\n[timeout clamped: 999s → 5s]");
		expect(container.textContent).toContain("Wall: 12.34s");
		expect(container.textContent).toContain("Exit: 2");
		// The link opens the file itself: `:raw` is the agent's read selector, not part of its name.
		expect(container.querySelector("button")?.getAttribute("title")).toMatch(/^local:\/\/42\.log(\n|$)/);
	});

	it("links the raw output of a summarized run, whose footer precedes the other notices", async () => {
		await mount(
			<BashRenderer
				args={{ command: "cargo build" }}
				result={bashResult(
					"Finished\n[output summarized by the cargo filter; pipe through `| cat` for verbatim output]\n[raw output: local://7.log:raw]\n\n\n[took 3.00s]",
					{
						wallTimeMs: 3_000,
						wallTimeNoticeEmitted: true,
						meta: { minimized: { filter: "cargo", inputBytes: 9_000, outputBytes: 80, artifactId: "7" } },
					},
				)}
			/>,
		);
		expect(container.textContent).not.toContain("[raw output:");
		expect(container.querySelector("button")?.getAttribute("title")).toMatch(/^local:\/\/7\.log(\n|$)/);
	});

	it("strips an exit status the shaped output leads with", async () => {
		await mount(
			<BashRenderer
				args={{ command: "bun test" }}
				result={bashResult("[exit code 1]\n2 fail", { exitCode: 1, wallTimeNoticeEmitted: false, wallTimeMs: 90 })}
				isError
			/>,
		);
		expect(container.textContent).toContain("2 fail");
		expect(container.textContent).not.toContain("[exit code 1]");
	});

	it("keeps a notice the command printed itself", async () => {
		await mount(
			<BashRenderer
				args={{ command: "cat session.log" }}
				result={bashResult("[took 0.09s]\n[exit code 1]\n[backgrounded as job-1, no deadline; …]", {
					wallTimeMs: 90,
					wallTimeNoticeEmitted: false,
				})}
			/>,
		);
		expect(container.textContent).toContain("[took 0.09s]\n[exit code 1]\n[backgrounded as job-1, no deadline; …]");
	});

	it.each([
		"[backgrounded as bg-7, no deadline; result arrives as follow-up; never poll]",
		"[backgrounded as bg-7 (incoming message), deadline 60s total; result arrives as follow-up; never poll]",
	])("strips the background notice %s", async notice => {
		await mount(
			<BashRenderer
				args={{ command: "npm run dev" }}
				result={bashResult(`server ready\n\n${notice}`, { async: { state: "running", jobId: "bg-7" } })}
			/>,
		);
		expect(container.textContent).toContain("server ready");
		expect(container.textContent).not.toContain("never poll");
		expect(container.textContent).toContain("Backgrounded: bg-7");
	});

	it("strips the background-job trailer an older session saved", async () => {
		await mount(
			<BashRenderer
				args={{ command: "npm run dev" }}
				result={bashResult("server ready\nBackgrounded as job bg-7; result will be delivered automatically.", {
					async: { state: "running", jobId: "bg-7" },
				})}
			/>,
		);
		expect(container.textContent).toContain("server ready");
		expect(container.textContent).not.toContain("result will be delivered automatically");
		expect(container.textContent).toContain("Backgrounded: bg-7");
	});

	it("strips an older session's wall-time notice when intermediate notices follow it", async () => {
		// Wire order: wall time is appended BEFORE timeout/pty notices, so it
		// sits mid-body — an end-anchored strip would leak it into the output.
		await mount(
			<BashRenderer
				args={{ command: "sleep 1" }}
				result={bashResult(
					"done\n\nWall time: 0.42 seconds\nTimeout clamped to 5s (requested 999s; allowed range 5-3600s).\n\nCommand exited with code 2",
					{ exitCode: 2, wallTimeMs: 420, timeoutSeconds: 5, requestedTimeoutSeconds: 999 },
				)}
				isError
			/>,
		);
		expect(container.textContent).toContain("done");
		expect(container.textContent).not.toContain("Wall time:");
		expect(container.textContent).not.toContain("Command exited with code");
		expect(container.textContent).toContain("Wall: 0.42s");
		expect(container.textContent).toContain("Exit: 2");
	});

	it.each(["artifact://42", "local://42.log"])(
		"strips a confirmed %s trailer and provides a preview link",
		async uri => {
			// The byte-cap appends the footer after every notice and mirrors its id
			// in details, so printed lookalikes remain ordinary command output.
			await mount(
				<BashRenderer
					args={{ command: "huge-output" }}
					result={bashResult(`tail of output\nCommand exited with code 1\n[raw output: ${uri}]`, {
						exitCode: 1,
						artifactId: "42",
						meta: { truncation: { direction: "tail" } },
					})}
					isError
				/>,
			);
			expect(container.textContent).toContain("tail of output");
			expect(container.textContent).not.toContain("Command exited with code");
			expect(container.textContent).not.toContain(`[raw output: ${uri}]`);
			expect(container.querySelector("button")?.getAttribute("title")).toContain(uri);
			expect(container.textContent).toContain("Artifact: 42");
			expect(container.textContent).toContain("Exit: 1");
		},
	);

	it("keeps plain output as a single text node (no span explosion)", async () => {
		await mount(<BashRenderer args={{ command: "ls" }} result={bashResult("a\nb\nc")} />);
		expect(container.textContent).toContain("a\nb\nc");
	});

	it("renders every terminal image returned beside bash output", async () => {
		await mount(
			<BashRenderer
				args={{ command: "show-images" }}
				result={{
					content: [
						{ type: "text", text: "captured" },
						{ type: "image", data: "first", mimeType: "image/png" },
						{ type: "image", data: "second", mimeType: "image/jpeg" },
					],
				}}
			/>,
		);
		const images = [...container.querySelectorAll("img")];
		expect(images.map(image => image.getAttribute("src"))).toEqual([
			"data:image/png;base64,first",
			"data:image/jpeg;base64,second",
		]);
	});
});
