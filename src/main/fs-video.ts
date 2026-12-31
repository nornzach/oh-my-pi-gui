import { randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import { Readable } from "node:stream";

export const VIDEO_SCHEME = "omp-video";

const ISO_BMFF_VIDEO_BRAND = /^(isom|iso[2-9]|mp4[12]|avc1|av01|hev1|hvc1|M4V |M4VH|M4VP|dash|3gp[4-9]|qt {2})$/;
const ISO_BMFF_AUDIO_BRAND = /^(M4A |M4B |mp4[12]|isom|iso[2-9]|dash|qt {2})$/;
const LEGACY_MOV_ATOM = /^(moov|wide|mdat|free|skip|pnot)$/;
const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

type MediaKind = "video" | "audio";

function videoMime(header: Buffer): string | null {
	if (header.length >= 12 && header.toString("ascii", 4, 8) === "ftyp") {
		const major = header.toString("ascii", 8, 12);
		// Chromium rejects `video/quicktime` under `nosniff` even though its FFmpeg
		// mov/mp4 demuxer plays QuickTime containers cleanly when served as `video/mp4`.
		if (ISO_BMFF_VIDEO_BRAND.test(major)) return "video/mp4";
		const boxSize = Math.min(header.readUInt32BE(0), header.length);
		for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
			if (ISO_BMFF_VIDEO_BRAND.test(header.toString("ascii", offset, offset + 4))) return "video/mp4";
		}
	}
	if (header.length >= 8 && header.readUInt32BE(0) >= 8 && LEGACY_MOV_ATOM.test(header.toString("ascii", 4, 8))) {
		return "video/mp4";
	}
	if (header.length >= 4 && header.subarray(0, 4).equals(EBML_MAGIC) && header.includes("webm")) {
		return "video/webm";
	}
	return null;
}

function audioMime(header: Buffer): string | null {
	if (header.length >= 12 && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WAVE") {
		return "audio/wav";
	}
	// Ogg page capture pattern (`OggS`) followed by stream_structure_version 0x00.
	if (header.length >= 5 && header.toString("ascii", 0, 4) === "OggS" && header[4] === 0x00) {
		return "audio/ogg";
	}
	// FLAC marker (`fLaC`) followed by the mandatory STREAMINFO metadata block (type 0).
	if (header.length >= 5 && header.toString("ascii", 0, 4) === "fLaC" && (header[4] & 0x7f) === 0x00) {
		return "audio/flac";
	}
	if (header.length >= 12 && header.toString("ascii", 4, 8) === "ftyp") {
		const major = header.toString("ascii", 8, 12);
		if (ISO_BMFF_AUDIO_BRAND.test(major)) return "audio/mp4";
		const boxSize = Math.min(header.readUInt32BE(0), header.length);
		for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
			if (ISO_BMFF_AUDIO_BRAND.test(header.toString("ascii", offset, offset + 4))) return "audio/mp4";
		}
	}
	if (header.length >= 4 && header.subarray(0, 4).equals(EBML_MAGIC) && header.includes("webm")) {
		return "audio/webm";
	}
	// ID3v2 header (10 bytes): version <= 4, revision 0, lower 4 flag bits 0, synchsafe size (< 0x80).
	if (
		header.length >= 10 &&
		header.toString("ascii", 0, 3) === "ID3" &&
		header[3] <= 4 &&
		header[4] === 0x00 &&
		(header[5] & 0x0f) === 0x00 &&
		(header[6] & 0x80) === 0 &&
		(header[7] & 0x80) === 0 &&
		(header[8] & 0x80) === 0 &&
		(header[9] & 0x80) === 0
	) {
		return "audio/mpeg";
	}
	// Raw MPEG-1/2/2.5 audio frame sync: 11-bit sync 0x7ff, version != 01 (reserved),
	// layer != 00 (reserved / ADTS), bitrate index != 0xf (invalid), sample-rate index != 0x3 (reserved).
	if (
		header.length >= 4 &&
		header[0] === 0xff &&
		(header[1] & 0xe0) === 0xe0 &&
		(header[1] & 0x18) !== 0x08 &&
		(header[1] & 0x06) !== 0x00 &&
		(header[2] & 0xf0) !== 0xf0 &&
		(header[2] & 0x0c) !== 0x0c
	) {
		return "audio/mpeg";
	}
	// AAC ADTS frame sync: 12-bit sync 0xfff, layer bits == 00, sampling-frequency index 0..12.
	if (header.length >= 7 && header[0] === 0xff && (header[1] & 0xf6) === 0xf0 && ((header[2] >> 2) & 0x0f) <= 12) {
		return "audio/aac";
	}
	return null;
}

/** Opaque, owner-scoped capabilities: never expose arbitrary file URLs to markdown. */
export class VideoFiles {
	#files = new Map<string, { path: string; owner: number; kind: MediaKind }>();

	async #open(path: string, owner: number, kind: MediaKind): Promise<string> {
		const file = await fsp.open(path, "r");
		try {
			if (!(await file.stat()).isFile()) throw new Error("Not a file");
			const header = Buffer.alloc(512);
			const { bytesRead } = await file.read(header, 0, header.length, 0);
			const slice = header.subarray(0, bytesRead);
			const mime = kind === "audio" ? audioMime(slice) : videoMime(slice);
			if (!mime) {
				throw new Error(
					kind === "audio"
						? "Not a supported MP3/WAV/OGG/FLAC/M4A/AAC/WebM audio file"
						: "Not a supported MP4/WebM/QuickTime video",
				);
			}
		} finally {
			await file.close();
		}
		const url = `${VIDEO_SCHEME}://media/${randomUUID()}`;
		this.#files.set(url, { path, owner, kind });
		return url;
	}

	async open(path: string, owner: number): Promise<string> {
		return this.#open(path, owner, "video");
	}

	async openAudio(path: string, owner: number): Promise<string> {
		return this.#open(path, owner, "audio");
	}

	release(url: string, owner: number): void {
		if (this.#files.get(url)?.owner === owner) this.#files.delete(url);
	}

	releaseOwner(owner: number): void {
		for (const [url, file] of this.#files) if (file.owner === owner) this.#files.delete(url);
	}

	async respond(request: Request): Promise<Response> {
		const entry = this.#files.get(request.url);
		if (!entry) return new Response(null, { status: 404 });
		if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
		const file = await fsp.open(entry.path, "r").catch(() => null);
		if (!file) return new Response(null, { status: 404 });
		let streaming = false;
		try {
			const stat = await file.stat();
			const header = Buffer.alloc(512);
			const { bytesRead } = await file.read(header, 0, header.length, 0);
			const slice = header.subarray(0, bytesRead);
			const mime = stat.isFile() ? (entry.kind === "audio" ? audioMime(slice) : videoMime(slice)) : null;
			if (!mime) return new Response(null, { status: 415 });
			const headers = new Headers({
				"Content-Type": mime,
				"Accept-Ranges": "bytes",
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			});
			let start = 0;
			let end = stat.size - 1;
			const range = request.headers.get("range");
			if (range) {
				const match = /^bytes=(\d*)-(\d*)$/.exec(range);
				if (match && (match[1] || match[2])) {
					start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2]));
					end = match[1] && match[2] ? Math.min(Number(match[2]), end) : end;
				}
				if (
					!match ||
					!(match[1] || match[2]) ||
					!Number.isSafeInteger(start) ||
					!Number.isSafeInteger(end) ||
					start > end ||
					start >= stat.size
				) {
					headers.set("Content-Range", `bytes */${stat.size}`);
					return new Response(null, { status: 416, headers });
				}
				headers.set("Content-Range", `bytes ${start}-${end}/${stat.size}`);
			}
			headers.set("Content-Length", String(end - start + 1));
			const status = range ? 206 : 200;
			if (request.method === "HEAD") return new Response(null, { status, headers });
			const body = file.createReadStream({ start, end, autoClose: true });
			streaming = true;
			// Node and DOM declare different BYOB overloads for the same WHATWG stream.
			const stream = Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>;
			return new Response(stream, { status, headers });
		} finally {
			if (!streaming) await file.close();
		}
	}
}
