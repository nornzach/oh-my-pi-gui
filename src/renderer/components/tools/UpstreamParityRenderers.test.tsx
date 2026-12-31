import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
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
const { EvalRenderer } = await import("./EvalRenderer");
const { HubRenderer } = await import("./HubRenderer");
const { ImageRenderer } = await import("./ImageRenderer");
const { ReadRenderer } = await import("./ReadRenderer");
const { WaitRenderer } = await import("./CoordinationRenderer");
const { WriteRenderer } = await import("./WriteRenderer");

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

describe("omp 17.3.5 renderer parity", () => {
	it("localizes process policy while leaving its working path unchanged", async () => {
		vi.stubGlobal("localStorage", { getItem: () => "zh" });
		try {
			await mount(
				<HubRenderer
					args={{ op: "describe" }}
					result={{
						content: [],
						details: {
							spec: {
								cwd: "/tmp/my-service",
								pty: true,
								persist: false,
								restart: "on-failure",
								detached: true,
							},
						},
					}}
				/>,
			);
			expect(container.textContent).toContain("工作目录：/tmp/my-service");
			expect(container.textContent).toContain("伪终端：开 · 重启：失败时 · 持久化：关 · 已分离");
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("renders an image block returned by a PDF page read", async () => {
		await mount(
			<ReadRenderer
				args={{ path: "report.pdf:page-2.png" }}
				result={{
					content: [
						{ type: "text", text: "Rendered PDF page 2" },
						{ type: "image", data: "cG5n", mimeType: "image/png" },
					],
				}}
			/>,
		);

		const image = container.querySelector("img");
		expect(image?.getAttribute("src")).toBe("data:image/png;base64,cG5n");
		expect(image?.getAttribute("alt")).toBe("report.pdf:page-2.png");
	});

	it("labels a hub registration with no live turn instead of showing it as running", async () => {
		await mount(
			<HubRenderer
				args={{ op: "jobs" }}
				result={{
					content: [{ type: "text", text: "stale registration" }],
					details: { agents: [{ id: "Zombie", ageMs: 12_000, live: false }] },
				}}
			/>,
		);

		expect(container.textContent).toContain("Zombie");
		expect(container.textContent).toContain("no turn");
		expect(container.textContent).not.toContain("running");
	});
});

it("opens the selected GitLab file diff without fetching the other files", async () => {
	const getGitlabDiffSlice = vi.fn().mockResolvedValue({ success: true, data: { text: "+selected file content" } });
	const previous = Reflect.get(window, "omp");
	Reflect.set(window, "omp", { rpc: { getGitlabDiffSlice } });
	try {
		await mount(
			<ReadRenderer
				args={{ path: "mr://42/diff" }}
				result={{
					content: [],
					details: {
						displayContent: {
							text: "1. first.ts  +1 -0  [modified]\n   mr://gitlab.com/team/app/42/diff/1\n\n2. second.ts  +2 -0  [added]\n   mr://gitlab.com/team/app/42/diff/2",
						},
					},
				}}
			/>,
		);
		const button = [...container.querySelectorAll("button")].find(item => item.textContent?.includes("second.ts"));
		expect(button).toBeDefined();
		await act(async () => button?.click());
		expect(getGitlabDiffSlice.mock.calls).toEqual([["mr://gitlab.com/team/app/42/diff/2"]]);
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("+selected file content");
	} finally {
		if (previous === undefined) Reflect.deleteProperty(window, "omp");
		else Reflect.set(window, "omp", previous);
	}
});

describe("omp 18.1.9 renderer parity", () => {
	it("renders every image while an eval cell is still streaming", async () => {
		await mount(
			<EvalRenderer
				args={{ code: "display(first); display(second)", language: "python" }}
				isPartial
				partialResult={{
					content: [{ type: "text", text: "" }],
					details: {
						images: [
							{ type: "image", data: "first", mimeType: "image/png" },
							{ type: "image", data: "second", mimeType: "image/jpeg" },
						],
					},
				}}
				result={null}
			/>,
		);

		expect([...container.querySelectorAll("img")].map(image => image.getAttribute("src"))).toEqual([
			"data:image/png;base64,first",
			"data:image/jpeg;base64,second",
		]);
	});
});

describe("omp 18.2.8 renderer parity", () => {
	it("previews every picture a generate_image call produced", async () => {
		// The tool's payload is `{data, mimeType}` pairs plus the saved files, not
		// content blocks: an unmapped name fell through to the key/value view, so
		// the transcript showed paths and a folded JSON blob instead of images.
		await mount(
			<ImageRenderer
				args={{ subject: "a red fox", action: "running through snow" }}
				result={{
					content: [{ type: "text", text: "Provider: openai\nModel: gpt-image-1\nGenerated 2 image(s):" }],
					details: {
						provider: "openai",
						model: "gpt-image-1",
						imageCount: 2,
						imagePaths: ["/tmp/omp-image-one.png", "/tmp/omp-image-two.jpg"],
						images: [
							{ data: "first", mimeType: "image/png" },
							{ data: "second", mimeType: "image/jpeg" },
						],
					},
				}}
			/>,
		);

		expect([...container.querySelectorAll("img")].map(image => image.getAttribute("src"))).toEqual([
			"data:image/png;base64,first",
			"data:image/jpeg;base64,second",
		]);
		// Header names the saved file and counts the set; the base64 never shows.
		expect(container.textContent).toContain("/tmp/omp-image-one.png");
		expect(container.textContent).toContain("×2");
		expect(container.textContent).not.toContain("first");
	});
});

describe("read preview", () => {
	it("keeps the copy control on a text file read", async () => {
		// The read card truncated the preview and offered no way to get the rest
		// onto the clipboard; the copy control every other code block carries had
		// been switched off here.
		await mount(
			<ReadRenderer
				args={{ path: "src/renderer/lib/diff.tsx" }}
				result={{ content: [{ type: "text", text: "export const INITIAL_RENDER_ROWS = 150;\n" }] }}
			/>,
		);

		expect(container.textContent).toContain("INITIAL_RENDER_ROWS");
		expect(container.querySelector("button[title='Copy code']")).not.toBeNull();
	});
});

describe("omp 18.3.0 coordination protocol renderers", () => {
	it("renders wait snapshots as compact job and agent rows", async () => {
		await mount(
			<WaitRenderer
				args={{}}
				result={{
					content: [{ type: "text", text: "Waiting on background work" }],
					details: {
						jobs: [
							{ id: "build-42", type: "bash", status: "running", label: "bun test", durationMs: 1_200 },
							{ id: "lint-7", type: "bash", status: "completed", label: "bun lint", durationMs: 800 },
						],
						agents: [{ id: "Scout", live: false, activity: "reviewing changes", ageMs: 5_000 }],
					},
				}}
			/>,
		);

		expect(container.textContent).toContain("build-42");
		expect(container.textContent).toContain("lint-7");
		expect(container.textContent).toContain("Scout");
		expect(container.textContent).toContain("stale");
	});

	it("renders proc reads with structured job details instead of a file preview", async () => {
		await mount(
			<ReadRenderer
				args={{ path: "proc://build-42" }}
				result={{
					content: [{ type: "text", text: "build-42 [bash] — running" }],
					details: {
						proc: {
							job: { id: "build-42", type: "bash", status: "running", label: "bun test", durationMs: 2_400 },
							log: "18 tests running",
						},
					},
				}}
			/>,
		);

		expect(container.textContent).toContain("Process build-42");
		expect(container.textContent).toContain("18 tests running");
		expect(container.querySelector("a")).toBeNull();
	});

	it("renders agent messages and proc cancellation as protocol operations", async () => {
		await mount(
			<WriteRenderer
				args={{ path: "agent://Scout", content: "please recheck the API" }}
				result={{
					content: [{ type: "text", text: "Delivered to Scout." }],
					details: { message: { to: "Scout", receipts: [{ to: "Scout", outcome: "injected" }] } },
				}}
			/>,
		);
		expect(container.textContent).toContain("Scout");
		expect(container.textContent).toContain("please recheck the API");
		expect(container.textContent).toContain("injected");

		await act(async () => root.unmount());
		await mount(
			<WriteRenderer
				args={{ path: "proc://build-42/kill" }}
				result={{
					content: [{ type: "text", text: "Cancelled build-42" }],
					details: {
						proc: {
							op: "cancel",
							jobs: [
								{ id: "build-42", type: "bash", status: "cancelled", label: "bun test", durationMs: 2_500 },
							],
							cancelled: [{ id: "build-42", status: "cancelled" }],
						},
					},
				}}
			/>,
		);
		expect(container.textContent).toContain("Process kill");
		expect(container.textContent).toContain("build-42");
		expect(container.textContent).toContain("cancelled");
	});
});

describe("omp 19.0.0 coordination protocol renderers", () => {
	it("renders current daemon units together with persisted legacy services", async () => {
		await mount(
			<ReadRenderer
				args={{ path: "proc://" }}
				result={{
					content: [{ type: "text", text: "service roster" }],
					details: {
						proc: {
							daemons: [
								{
									id: "unit-1",
									key: "web",
									label: "Frontend preview",
									state: "ready",
									pids: [1201, 1202],
									policy: { hold: "persist" },
									startedAt: 1_000,
								},
								{ id: "old", name: "legacy", state: "exited", pid: 99, exitCode: 2, detached: true },
							],
						},
					},
				}}
			/>,
		);

		expect(container.textContent).toContain("Frontend preview");
		expect(container.textContent).toContain("web");
		expect(container.textContent).toContain("pid 1201");
		expect(container.textContent).toContain("persistent");
		expect(container.textContent).toContain("legacy");
		expect(container.textContent).toContain("pid 99");
		expect(container.textContent).toContain("exit 2");
		expect(container.textContent).toContain("detached");
		expect(container.textContent).not.toContain("service roster");
	});

	it("shows a current daemon unit and terminal rows in a service read", async () => {
		await mount(
			<ReadRenderer
				args={{ path: "proc://worker" }}
				result={{
					content: [{ type: "text", text: "raw service status" }],
					details: {
						proc: {
							daemon: { id: "unit-2", key: "worker", state: "running", pids: [42], policy: { hold: "leases" } },
							terminalRows: ["Processing batch", "6 items remaining"],
						},
					},
				}}
			/>,
		);

		expect(container.textContent).toContain("pid 42");
		expect(container.textContent).toContain("Processing batch\n6 items remaining");
		expect(container.textContent).not.toContain("raw service status");
	});

	it("keeps queued work visible with a waiting icon", async () => {
		await mount(
			<WaitRenderer
				args={{}}
				result={{
					details: {
						jobs: [
							{ id: "queue-1", type: "task", status: "running", queued: true, label: "Review parser" },
							{ id: "queue-2", type: "task", status: "queued", label: "Review renderer" },
						],
					},
				}}
			/>,
		);

		expect(container.textContent).toContain("queue-1");
		expect(container.textContent).toContain("queue-2");
		expect(container.textContent?.match(/Queued/g)).toHaveLength(2);
		expect(container.querySelector(".animate-spin")).toBeNull();
		expect(container.textContent).not.toContain("done");
	});

	it("shows updated daemon state after a proc control write", async () => {
		await mount(
			<WriteRenderer
				args={{ path: "proc://web/kill", content: "" }}
				result={{
					content: [{ type: "text", text: "Stopped web" }],
					details: {
						proc: {
							daemon: {
								id: "unit-1",
								key: "web",
								state: "exited",
								pids: [],
								exitCode: 0,
								policy: { hold: "leases" },
							},
						},
					},
				}}
			/>,
		);

		expect(container.textContent).toContain("Process kill");
		expect(container.textContent).toContain("exited");
		expect(container.textContent).toContain("exit 0");
		expect(container.textContent).not.toContain("Stopped web");
	});
});

async function flushMicrotasks(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

describe("omp 19.9.0 eval mediaPaths previews", () => {
	it("streams video and audio paths via openVideo/openAudio and releases capabilities on unmount", async () => {
		const openVideo = vi.fn().mockResolvedValue({ url: "omp-video://media/eval-vid" });
		const releaseVideo = vi.fn().mockResolvedValue(undefined);
		const openAudio = vi.fn().mockResolvedValue({ url: "omp-video://media/eval-aud" });
		const releaseAudio = vi.fn().mockResolvedValue(undefined);
		const previous = Reflect.get(window, "omp");
		Reflect.set(window, "omp", { fs: { openVideo, releaseVideo, openAudio, releaseAudio } });
		try {
			await mount(
				<EvalRenderer
					args={{ code: "await media.video(...); await media.audio(...)", language: "js" }}
					result={{
						content: [{ type: "text", text: "Saved media outputs" }],
						details: {
							mediaPaths: ["/tmp/out/clip.mp4", "/tmp/out/voice.WAV", "/tmp/out/clip.mp4", "   "],
						},
					}}
				/>,
			);
			await flushMicrotasks();

			expect(openVideo).toHaveBeenCalledTimes(1);
			expect(openVideo).toHaveBeenCalledWith("/tmp/out/clip.mp4", undefined);
			expect(openAudio).toHaveBeenCalledTimes(1);
			expect(openAudio).toHaveBeenCalledWith("/tmp/out/voice.WAV", undefined);

			const video = container.querySelector("video");
			expect(video?.getAttribute("src")).toBe("omp-video://media/eval-vid");

			const audio = container.querySelector("audio");
			expect(audio?.getAttribute("src")).toBe("omp-video://media/eval-aud");
			expect(audio?.getAttribute("aria-label")).toBe("voice.WAV");

			await act(async () => root.unmount());
			expect(releaseVideo).toHaveBeenCalledWith("omp-video://media/eval-vid");
			expect(releaseAudio).toHaveBeenCalledWith("omp-video://media/eval-aud");
		} finally {
			if (previous === undefined) Reflect.deleteProperty(window, "omp");
			else Reflect.set(window, "omp", previous);
		}
	});

	it("previews image and SVG paths safely via readImage and falls back to FileAttachmentCard on failure", async () => {
		const readImage = vi.fn(async (filePath: string) => {
			if (filePath.endsWith(".svg")) {
				return { ok: true, dataUrl: "data:image/svg+xml;base64,PHN2Zy8+", mime: "image/svg+xml", size: 6 };
			}
			if (filePath.endsWith(".png")) {
				return { ok: true, dataUrl: "data:image/png;base64,iVBORw0=", mime: "image/png", size: 12 };
			}
			return { ok: false, dataUrl: null, mime: null, size: 0, error: "Not a supported image" };
		});
		const openAudio = vi.fn().mockResolvedValue({ url: null, error: "Not a supported audio" });
		const previous = Reflect.get(window, "omp");
		Reflect.set(window, "omp", { fs: { readImage, openAudio } });
		try {
			await mount(
				<EvalRenderer
					args={{ code: "renderCharts()", language: "js" }}
					result={{
						content: [],
						details: {
							mediaPaths: ["/tmp/diagram.svg", "/tmp/plot.png", "/tmp/broken.webp", "/tmp/broken.opus"],
						},
					}}
				/>,
			);
			await flushMicrotasks();

			expect(readImage).toHaveBeenCalledWith("/tmp/diagram.svg", undefined);
			expect(readImage).toHaveBeenCalledWith("/tmp/plot.png", undefined);
			expect(readImage).toHaveBeenCalledWith("/tmp/broken.webp", undefined);

			const imgs = [...container.querySelectorAll("img")].map(img => img.getAttribute("src"));
			expect(imgs).toEqual(["data:image/svg+xml;base64,PHN2Zy8+", "data:image/png;base64,iVBORw0="]);
			// SVG renders strictly via <img>, never injected as raw inline SVG markup.
			expect(container.querySelector("audio")).toBeNull();
			// Failed image and failed audio both degrade to clickable FileAttachmentCard tiles.
			const cards = [...container.querySelectorAll("[data-file-attachment]")].map(el => el.textContent);
			expect(cards).toContain("broken.webp");
			expect(cards).toContain("broken.opus");
		} finally {
			if (previous === undefined) Reflect.deleteProperty(window, "omp");
			else Reflect.set(window, "omp", previous);
		}
	});

	it("renders 3D meshes (.glb, .obj.gz) and .pdf outputs as FileAttachmentCard tiles", async () => {
		const openVideo = vi.fn();
		const openAudio = vi.fn();
		const readImage = vi.fn();
		const previous = Reflect.get(window, "omp");
		Reflect.set(window, "omp", { fs: { openVideo, openAudio, readImage } });
		try {
			await mount(
				<EvalRenderer
					args={{ code: "await media.mesh(...)", language: "js" }}
					result={{
						content: [],
						details: {
							mediaPaths: ["/tmp/asset.glb", "/tmp/scene.obj.gz", "/tmp/report.pdf"],
						},
					}}
				/>,
			);
			await flushMicrotasks();

			expect(openVideo).not.toHaveBeenCalled();
			expect(openAudio).not.toHaveBeenCalled();
			expect(readImage).not.toHaveBeenCalled();

			const cards = [...container.querySelectorAll("[data-file-attachment]")].map(el => el.textContent);
			expect(cards).toEqual(["asset.glb", "scene.obj.gz", "report.pdf"]);
		} finally {
			if (previous === undefined) Reflect.deleteProperty(window, "omp");
			else Reflect.set(window, "omp", previous);
		}
	});

	it("hides the Evaluating placeholder and shows live media previews while isPartial streams mediaPaths", async () => {
		const openAudio = vi.fn().mockResolvedValue({ url: "omp-video://media/live-audio" });
		const releaseAudio = vi.fn().mockResolvedValue(undefined);
		const previous = Reflect.get(window, "omp");
		Reflect.set(window, "omp", { fs: { openAudio, releaseAudio } });
		try {
			await mount(
				<EvalRenderer
					args={{ code: "await media.speech('hi')", language: "js" }}
					isPartial
					partialResult={{
						content: [],
						details: {
							mediaPaths: ["/tmp/live.mp3"],
						},
					}}
					result={null}
				/>,
			);
			await flushMicrotasks();

			expect(container.textContent).not.toContain("Evaluating…");
			expect(container.querySelector("audio")?.getAttribute("src")).toBe("omp-video://media/live-audio");
		} finally {
			if (previous === undefined) Reflect.deleteProperty(window, "omp");
			else Reflect.set(window, "omp", previous);
		}
	});

	it("releases a late-resolving audio capability if unmounted before openAudio completes", async () => {
		const deferred = Promise.withResolvers<{ url: string | null }>();
		const openAudio = vi.fn(() => deferred.promise);
		const releaseAudio = vi.fn().mockResolvedValue(undefined);
		const previous = Reflect.get(window, "omp");
		Reflect.set(window, "omp", { fs: { openAudio, releaseAudio } });
		try {
			await mount(
				<EvalRenderer
					args={{ code: "await media.speech('hi')", language: "js" }}
					result={{ content: [], details: { mediaPaths: ["/tmp/slow.wav"] } }}
				/>,
			);
			await act(async () => root.unmount());
			await act(async () => {
				deferred.resolve({ url: "omp-video://media/late-audio" });
				await deferred.promise;
			});
			expect(releaseAudio).toHaveBeenCalledWith("omp-video://media/late-audio");
		} finally {
			if (previous === undefined) Reflect.deleteProperty(window, "omp");
			else Reflect.set(window, "omp", previous);
		}
	});
});
