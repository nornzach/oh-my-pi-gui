import * as fs from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

export const INITIAL_HEAD_SCAN_BYTES = 32 * 1024;
export const MAX_HEAD_SCAN_BYTES = 256 * 1024;
export const INITIAL_TAIL_SCAN_BYTES = 32 * 1024;
export const MAX_TAIL_SCAN_BYTES = 128 * 1024;
const HEAD_STEP_SIZES = [INITIAL_HEAD_SCAN_BYTES, 128 * 1024, MAX_HEAD_SCAN_BYTES] as const;

export interface AdaptiveJsonlScanCallbacks {
	/** Called once per complete line in chronological order from the head of the file. */
	onHeadLine: (line: string) => void;
	/** Return true as soon as required head metadata (e.g. session id/cwd + first user prompt) is found. */
	isHeadSatisfied: () => boolean;
	/**
	 * Called with chronological lines from the tail of the file.
	 * May be called a second time with a wider tail window (up to 128 KB) if the
	 * initial 32 KB window did not satisfy `isTailSatisfied()`. Implementations
	 * should reset tail-derived state at the start of each invocation.
	 */
	onTailLines: (lines: readonly string[]) => void;
	/** Return true once tail metadata (e.g. latest assistant reply / timestamp) is found. */
	isTailSatisfied?: () => boolean;
}

/**
 * Adaptively scans the head of a JSONL file (32 KB → 128 KB → 256 KB),
 * stopping as soon as `isHeadSatisfied()` returns true. Returns the total
 * number of bytes read and all complete lines decoded if the entire file was
 * consumed during the head pass.
 */
export async function scanJsonlHead(
	fh: fs.FileHandle,
	size: number,
	onHeadLine: (line: string) => void,
	isHeadSatisfied: () => boolean,
): Promise<{ bytesRead: number; readEntireFile: boolean; allLines: string[] }> {
	if (size <= 0) {
		return { bytesRead: 0, readEntireFile: true, allLines: [] };
	}

	const decoder = new StringDecoder("utf8");
	let offset = 0;
	let remainder = "";
	let skippingOversizedLine = false;
	const collectedLines: string[] = [];
	const collectAll = size <= MAX_HEAD_SCAN_BYTES;

	for (const targetCap of HEAD_STEP_SIZES) {
		const limit = Math.min(size, targetCap);
		if (offset >= limit) break;

		const toRead = limit - offset;
		const buf = Buffer.alloc(toRead);
		const { bytesRead } = await fh.read(buf, 0, toRead, offset);
		if (bytesRead <= 0) break;
		offset += bytesRead;

		const isEof = offset >= size;
		let text = decoder.write(buf.subarray(0, bytesRead));
		if (isEof) text += decoder.end();

		let start = 0;
		let nlIdx = text.indexOf("\n", start);
		while (nlIdx !== -1) {
			const segment = text.slice(start, nlIdx);
			start = nlIdx + 1;

			if (skippingOversizedLine) {
				skippingOversizedLine = false;
				remainder = "";
			} else {
				const line = remainder ? remainder + segment : segment;
				remainder = "";
				if (collectAll) collectedLines.push(line);
				onHeadLine(line);
				if (isHeadSatisfied() && !isEof) {
					return { bytesRead: offset, readEntireFile: false, allLines: [] };
				}
			}
			nlIdx = text.indexOf("\n", start);
		}

		const trailing = text.slice(start);
		if (!skippingOversizedLine && trailing.length > 0) {
			if (remainder.length + trailing.length > MAX_HEAD_SCAN_BYTES) {
				remainder = "";
				skippingOversizedLine = true;
			} else {
				remainder += trailing;
			}
		}

		if (isEof) {
			if (!skippingOversizedLine && remainder.length > 0) {
				if (collectAll) collectedLines.push(remainder);
				onHeadLine(remainder);
				remainder = "";
			}
			return { bytesRead: offset, readEntireFile: true, allLines: collectAll ? collectedLines : [] };
		}

		if (isHeadSatisfied()) {
			return { bytesRead: offset, readEntireFile: false, allLines: [] };
		}
	}

	return { bytesRead: offset, readEntireFile: offset >= size, allLines: [] };
}

/**
 * Adaptively reads the tail of a JSONL file (32 KB → 128 KB) in chronological
 * line order, discarding any partial leading line when reading mid-file.
 */
export async function scanJsonlTail(
	fh: fs.FileHandle,
	size: number,
	onTailLines: (lines: readonly string[]) => void,
	isTailSatisfied?: () => boolean,
): Promise<void> {
	if (size <= 0) return;

	const windows =
		size <= INITIAL_TAIL_SCAN_BYTES ? [size] : [INITIAL_TAIL_SCAN_BYTES, Math.min(size, MAX_TAIL_SCAN_BYTES)];
	for (let i = 0; i < windows.length; i++) {
		const windowSize = windows[i]!;
		const startOffset = Math.max(0, size - windowSize);
		const readLen = size - startOffset;
		if (readLen <= 0) continue;

		const buf = Buffer.alloc(readLen);
		const { bytesRead } = await fh.read(buf, 0, readLen, startOffset);
		const raw = buf.subarray(0, bytesRead).toString("utf8");
		const lines = startOffset > 0 ? raw.split("\n").slice(1) : raw.split("\n");
		onTailLines(lines);

		if (!isTailSatisfied || isTailSatisfied() || startOffset === 0) {
			return;
		}
	}
}

/**
 * Performs an adaptive head/tail scan of a single JSONL file:
 * - Head grows 32 KB → 128 KB → 256 KB and stops once `isHeadSatisfied()` is true.
 * - If the entire file was read during the head pass, tail scanning reuses those
 *   exact lines with zero additional disk I/O.
 * - Otherwise tail scans the last 32 KB and expands to 128 KB if needed.
 */
export async function scanJsonlHeadTail(
	filePath: string,
	size: number,
	callbacks: AdaptiveJsonlScanCallbacks,
): Promise<void> {
	if (size <= 0) return;
	const fh = await fs.open(filePath, "r");
	try {
		const headResult = await scanJsonlHead(fh, size, callbacks.onHeadLine, callbacks.isHeadSatisfied);
		if (headResult.readEntireFile && headResult.allLines.length > 0) {
			callbacks.onTailLines(headResult.allLines);
			return;
		}
		await scanJsonlTail(fh, size, callbacks.onTailLines, callbacks.isTailSatisfied);
	} finally {
		await fh.close();
	}
}
