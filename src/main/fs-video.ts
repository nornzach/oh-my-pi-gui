import { randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import { Readable } from "node:stream";

export const VIDEO_SCHEME = "omp-video";

const ISO_BMFF_VIDEO_BRAND = /^(isom|iso[2-9]|mp4[12]|avc1|av01|hev1|hvc1|M4V |M4VH|M4VP|dash|3gp[4-9]|qt {2})$/;
const LEGACY_MOV_ATOM = /^(moov|wide|mdat|free|skip|pnot)$/;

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
	if (header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && header.includes("webm")) {
		return "video/webm";
	}
	return null;
}

/** Opaque, owner-scoped capabilities: never expose arbitrary file URLs to markdown. */
export class VideoFiles {
	#files = new Map<string, { path: string; owner: number }>();

	async open(path: string, owner: number): Promise<string> {
		const file = await fsp.open(path, "r");
		try {
			if (!(await file.stat()).isFile()) throw new Error("Not a file");
			const header = Buffer.alloc(512);
			const { bytesRead } = await file.read(header, 0, header.length, 0);
			if (!videoMime(header.subarray(0, bytesRead))) throw new Error("Not a supported MP4/WebM/QuickTime video");
		} finally {
			await file.close();
		}
		const url = `${VIDEO_SCHEME}://media/${randomUUID()}`;
		this.#files.set(url, { path, owner });
		return url;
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
			const mime = stat.isFile() ? videoMime(header.subarray(0, bytesRead)) : null;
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
