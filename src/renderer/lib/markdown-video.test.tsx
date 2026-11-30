import * as path from "node:path";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toAbsolutePath } from "../../main/workspace-paths";
import { I18nProvider } from "./i18n";
import { MarkdownRenderer } from "./markdown";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Event: dom.Event,
	HTMLElement: dom.HTMLElement,
	Node: dom.Node,
	Element: dom.Element,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const openVideo = vi.fn();
const releaseVideo = vi.fn(async () => {});
let root: Root;
let host: HTMLElement;

beforeEach(() => {
	openVideo.mockReset().mockResolvedValue({ url: "omp-video://media/test" });
	releaseVideo.mockClear();
	Object.assign(dom.window, { omp: { fs: { openVideo, releaseVideo } } });
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

async function render(content: string) {
	await act(async () => {
		root.render(
			<I18nProvider>
				<MarkdownRenderer content={content} />
			</I18nProvider>,
		);
	});
}

describe("markdown video", () => {
	it.each([
		"![clip](file://E:/clips/a.mp4)",
		'<video src="file://E:/clips/a.mp4" loop poster="https://evil.test/x" onplay="alert(1)"></video>',
	])("renders a local player with fixed safe attributes: %s", async content => {
		await render(content);
		expect(openVideo.mock.calls[0][0]).toBe("E:/clips/a.mp4");
		const video = host.querySelector("video")!;
		expect(video.getAttribute("src")).toBe("omp-video://media/test");
		expect(video.hasAttribute("controls")).toBe(true);
		expect(video.getAttribute("preload")).toBe("metadata");
		const attributes = video.getAttributeNames().map(name => name.toLowerCase());
		for (const attribute of ["autoplay", "loop", "poster", "onplay"]) {
			expect(attributes).not.toContain(attribute);
		}
		await render("removed");
		expect(releaseVideo).toHaveBeenCalledWith("omp-video://media/test");
	});

	it("honors an explicit HTML autoplay attribute", async () => {
		await render('<video src="clip.mp4" autoplay></video>');
		expect(
			host
				.querySelector("video")!
				.getAttributeNames()
				.map(name => name.toLowerCase()),
		).toContain("autoplay");
	});

	it.each(["E:/clips/a.mp4", String.raw`E:\clips\a.mp4`, "file://E:/clips/a.mp4", "file:///E:/clips/a.mp4"])(
		"preserves the local Windows file named by an HTML video source: %s",
		async src => {
			await render(`<video src="${src}"></video>`);
			expect(host.querySelector("video")).not.toBeNull();
			expect(toAbsolutePath(String(openVideo.mock.calls[0][0]), null, path.win32)).toEqual({
				path: String.raw`E:\clips\a.mp4`,
			});
		},
	);

	it("does not load network, data or javascript video sources", async () => {
		for (const src of [
			"https://evil.test/a.mp4",
			"//evil.test/a.mp4",
			"data:video/mp4;base64,AAAA",
			"javascript:alert(1)",
		]) {
			await render(`<video src="${src}"></video>`);
			expect(host.querySelector("video")).toBeNull();
		}
		expect(openVideo).not.toHaveBeenCalled();
	});

	it("shows the path when a video cannot be opened", async () => {
		openVideo.mockResolvedValue({ url: null, error: "Not a supported video" });
		await render("![clip](clips/broken.webm)");
		expect(host.querySelector("video")).toBeNull();
		expect(host.textContent).toContain("clips/broken.webm");
		expect(host.querySelector('[title="Video is unavailable"]')).not.toBeNull();
	});

	it("releases a late capability after the message is removed", async () => {
		const { promise, resolve } = Promise.withResolvers<{ url: string }>();
		openVideo.mockReturnValue(promise);
		await render("![clip](clip.mp4)");
		await render("removed");
		await act(async () => {
			resolve({ url: "omp-video://media/late" });
		});
		expect(releaseVideo).toHaveBeenCalledWith("omp-video://media/late");
		expect(host.querySelector("video")).toBeNull();
	});
});
