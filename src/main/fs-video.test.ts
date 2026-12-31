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

describe("local audio streaming", () => {
	const wav = Buffer.concat([
		Buffer.from("RIFF"),
		Buffer.from([0x24, 0, 0, 0]),
		Buffer.from("WAVE"),
		Buffer.alloc(1024, 5),
	]);
	const mp3Id3 = Buffer.concat([
		Buffer.from("ID3"),
		Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a]),
		Buffer.alloc(1024, 2),
	]);
	const mp3Raw = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(1024, 3)]);
	const ogg = Buffer.concat([Buffer.from("OggS"), Buffer.from([0x00]), Buffer.alloc(1024, 4)]);
	const flac = Buffer.concat([Buffer.from("fLaC"), Buffer.from([0x00]), Buffer.alloc(1024, 6)]);
	const m4aMajor = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypM4A "), Buffer.alloc(1024, 8)]);
	const m4aCompat = Buffer.concat([
		Buffer.from([0, 0, 0, 28]),
		Buffer.from("ftypXXXX"),
		Buffer.alloc(4, 0),
		Buffer.from("M4B mp42"),
		Buffer.alloc(512, 9),
	]);
	const webmAudio = Buffer.concat([
		Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
		Buffer.from("webm"),
		Buffer.alloc(1024, 1),
	]);
	const aacAdts = Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc]), Buffer.alloc(1024, 11)]);

	it.each([
		["tone.wav", wav, "audio/wav"],
		["track-id3.mp3", mp3Id3, "audio/mpeg"],
		["track-raw.mp3", mp3Raw, "audio/mpeg"],
		["voice.ogg", ogg, "audio/ogg"],
		["lossless.flac", flac, "audio/flac"],
		["memo.m4a", m4aMajor, "audio/mp4"],
		["book.m4b", m4aCompat, "audio/mp4"],
		["opus.webm", webmAudio, "audio/webm"],
		["stream.aac", aacAdts, "audio/aac"],
	])("sniffs and streams %s as %s with security headers", async (name, bytes, expectedMime) => {
		const filePath = path.join(dir, name);
		await fs.writeFile(filePath, bytes);
		const url = await files.openAudio(filePath, 1);
		expect(url.startsWith("omp-video://media/")).toBe(true);
		const response = await files.respond(new Request(url));
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(expectedMime);
		expect(response.headers.get("Accept-Ranges")).toBe("bytes");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
	});

	it("supports 206 byte-range seeking, HEAD, and 416 invalid ranges for audio", async () => {
		const filePath = path.join(dir, "seek.wav");
		await fs.writeFile(filePath, wav);
		const url = await files.openAudio(filePath, 1);

		const head = await files.respond(new Request(url, { method: "HEAD" }));
		expect(head.status).toBe(200);
		expect(head.headers.get("Content-Type")).toBe("audio/wav");
		expect(head.headers.get("Content-Length")).toBe(String(wav.length));
		expect(await head.text()).toBe("");

		for (const [range, start, end] of [
			["bytes=16-63", 16, 63],
			["bytes=512-", 512, wav.length - 1],
			["bytes=-32", wav.length - 32, wav.length - 1],
		] as const) {
			const response = await files.respond(new Request(url, { headers: { Range: range } }));
			expect(response.status).toBe(206);
			expect(response.headers.get("Content-Type")).toBe("audio/wav");
			expect(response.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/${wav.length}`);
			expect(Buffer.from(await response.arrayBuffer())).toEqual(wav.subarray(start, end + 1));
		}

		const bad = await files.respond(new Request(url, { headers: { Range: "bytes=99999-" } }));
		expect(bad.status).toBe(416);
	});

	it("rejects non-audio files, malformed sync bytes, and cross-kind capability misuse", async () => {
		const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
		const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
		const allOnes = Buffer.alloc(64, 0xff);
		const badMp3Bitrate = Buffer.concat([Buffer.from([0xff, 0xfb, 0xf0, 0x00]), Buffer.alloc(64)]);
		const badMp3Rate = Buffer.concat([Buffer.from([0xff, 0xfb, 0x9c, 0x00]), Buffer.alloc(64)]);
		const badMp3Version = Buffer.concat([Buffer.from([0xff, 0xe8, 0x90, 0x00]), Buffer.alloc(64)]);
		const badAdtsRate = Buffer.concat([Buffer.from([0xff, 0xf1, 0xff, 0x00, 0x00, 0x00, 0x00]), Buffer.alloc(64)]);
		const m4vOnly = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftypM4V "), Buffer.alloc(64)]);

		for (const [name, content] of [
			["note.mp3", Buffer.from("plain text pretending to be audio")],
			["id3-text.mp3", Buffer.from("ID3v2 documentation text")],
			["ogg-text.ogg", Buffer.from("OggS documentation text")],
			["flac-text.flac", Buffer.from("fLaC documentation text")],
			["picture.wav", png],
			["photo.mp3", jpeg],
			["ones.mp3", allOnes],
			["bad-br.mp3", badMp3Bitrate],
			["bad-sr.mp3", badMp3Rate],
			["bad-ver.mp3", badMp3Version],
			["bad-adts.aac", badAdtsRate],
			["movie.m4v", m4vOnly],
		] as const) {
			const filePath = path.join(dir, name);
			await fs.writeFile(filePath, content);
			await expect(files.openAudio(filePath, 1)).rejects.toThrow("Not a supported");
		}

		// Pure audio containers must not be accepted as video capabilities.
		const wavPath = path.join(dir, "only-audio.wav");
		await fs.writeFile(wavPath, wav);
		await expect(files.open(wavPath, 1)).rejects.toThrow("Not a supported");

		// Re-sniffing on respond prevents replacing an audio file with non-audio or video-only bytes,
		// and prevents replacing a video file with audio-only bytes.
		const audioUrl = await files.openAudio(wavPath, 1);
		await fs.writeFile(wavPath, png);
		expect((await files.respond(new Request(audioUrl))).status).toBe(415);
		await fs.writeFile(wavPath, m4vOnly);
		expect((await files.respond(new Request(audioUrl))).status).toBe(415);

		const videoUrl = await open();
		await fs.writeFile(path.join(dir, "clip.mp4"), wav);
		expect((await files.respond(new Request(videoUrl))).status).toBe(415);
	});

	it("scopes audio capability release to the owning window", async () => {
		const pathA = path.join(dir, "a.wav");
		const pathB = path.join(dir, "b.ogg");
		await fs.writeFile(pathA, wav);
		await fs.writeFile(pathB, ogg);

		const urlOwner1 = await files.openAudio(pathA, 1);
		const urlOwner2 = await files.openAudio(pathB, 2);

		// Foreign owner cannot revoke owner 1's capability.
		files.release(urlOwner1, 2);
		expect((await files.respond(new Request(urlOwner1, { method: "HEAD" }))).status).toBe(200);

		// Releasing owner 1 revokes owner 1's audio without affecting owner 2.
		files.releaseOwner(1);
		expect((await files.respond(new Request(urlOwner1))).status).toBe(404);
		expect((await files.respond(new Request(urlOwner2, { method: "HEAD" }))).status).toBe(200);

		// Explicit release by owner 2 revokes owner 2's audio.
		files.release(urlOwner2, 2);
		expect((await files.respond(new Request(urlOwner2))).status).toBe(404);
	});
});
