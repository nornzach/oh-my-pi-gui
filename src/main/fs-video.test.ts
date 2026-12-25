import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VideoFiles } from "./fs-video";

let dir: string;
let files: VideoFiles;
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(2048, 7)]);
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-video-"));
	files = new VideoFiles();
	await fs.writeFile(path.join(dir, "clip.mp4"), mp4);
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

async function open(): Promise<string> {
	return files.open(path.join(dir, "clip.mp4"), 1);
}

describe("local video streaming", () => {
	it("serves the original bytes without base64 and supports seeking", async () => {
		const url = await open();
		const full = await files.respond(new Request(url));
		expect(full.headers.get("Content-Type")).toBe("video/mp4");
		expect(Buffer.from(await full.arrayBuffer())).toEqual(mp4);
		for (const [range, start, end] of [
			["bytes=100-199", 100, 199],
			["bytes=2000-", 2000, mp4.length - 1],
			["bytes=-20", mp4.length - 20, mp4.length - 1],
		] as const) {
			const response = await files.respond(new Request(url, { headers: { Range: range } }));
			expect(response.status).toBe(206);
			expect(response.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/${mp4.length}`);
			expect(Buffer.from(await response.arrayBuffer())).toEqual(mp4.subarray(start, end + 1));
		}
	});
	it("rejects invalid ranges without returning file bytes", async () => {
		const url = await open();
		for (const range of ["bytes=9999-", "bytes=20-10", "bytes=-0", "bytes=0-1,4-5", "bytes=-"]) {
			const response = await files.respond(new Request(url, { headers: { Range: range } }));
			expect(response.status).toBe(416);
			expect(await response.text()).toBe("");
		}
	});
	it("rejects non-videos even with a video filename and rechecks replacement files", async () => {
		const url = await open();
		await fs.writeFile(path.join(dir, "clip.mp4"), "private text");
		await expect(open()).rejects.toThrow("Not a supported");
		expect((await files.respond(new Request(url))).status).toBe(415);
	});
	it("serves HEAD without a body and revokes only the owning window's capabilities", async () => {
		const url = await open();
		const head = await files.respond(new Request(url, { method: "HEAD" }));
		expect(head.headers.get("Content-Length")).toBe(String(mp4.length));
		expect(await head.text()).toBe("");
		files.release(url, 2);
		expect((await files.respond(new Request(url, { method: "HEAD" }))).status).toBe(200);
		files.releaseOwner(1);
		expect((await files.respond(new Request(url))).status).toBe(404);
	});
	it("serves QuickTime .mov (ftyp qt and legacy moov) and compatible-brand MP4 as video/mp4 with seeking", async () => {
		const mov = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftypqt  "), Buffer.alloc(1024, 9)]);
		const movPath = path.join(dir, "capture.mov");
		await fs.writeFile(movPath, mov);
		const url = await files.open(movPath, 1);
		const full = await files.respond(new Request(url));
		expect(full.status).toBe(200);
		expect(full.headers.get("Content-Type")).toBe("video/mp4");
		const ranged = await files.respond(new Request(url, { headers: { Range: "bytes=0-15" } }));
		expect(ranged.status).toBe(206);
		expect(Buffer.from(await ranged.arrayBuffer())).toEqual(mov.subarray(0, 16));

		const compat = Buffer.concat([
			Buffer.from([0, 0, 0, 24]),
			Buffer.from("ftypXXXX"),
			Buffer.alloc(4, 0),
			Buffer.from("qt  isom"),
			Buffer.alloc(512, 3),
		]);
		const compatPath = path.join(dir, "compat.mov");
		await fs.writeFile(compatPath, compat);
		const compatUrl = await files.open(compatPath, 1);
		expect((await files.respond(new Request(compatUrl))).headers.get("Content-Type")).toBe("video/mp4");

		const legacyMov = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("moov"), Buffer.alloc(128, 1)]);
		const legacyPath = path.join(dir, "legacy.mov");
		await fs.writeFile(legacyPath, legacyMov);
		const legacyUrl = await files.open(legacyPath, 1);
		expect((await files.respond(new Request(legacyUrl))).headers.get("Content-Type")).toBe("video/mp4");
	});
});
