/**
 * Zero-dependency minimal protobuf wire codec for Feishu / Lark WebSocket Long
 * Connection (`pbbp2.Frame` + `pbbp2.Header`), using BigInt for 64-bit SeqID /
 * LogID fields so JS Number precision never corrupts frame identifiers.
 *
 * Schema (`pbbp2.proto`):
 *   message Header { string key = 1; string value = 2; }
 *   message Frame {
 *     uint64 SeqID = 1;
 *     uint64 LogID = 2;
 *     int32 service = 3;
 *     int32 method = 4;              // 0 = CONTROL, 1 = DATA
 *     repeated Header headers = 5;
 *     string payload_encoding = 6;
 *     string payload_type = 7;
 *     bytes payload = 8;
 *     string LogIDNew = 9;
 *   }
 */

export const PBBP2_METHOD_CONTROL = 0;
export const PBBP2_METHOD_DATA = 1;

export interface Pbbp2Header {
	key: string;
	value: string;
}

export interface Pbbp2Frame {
	seqId: bigint;
	logId: bigint;
	service: number;
	method: number;
	headers: Pbbp2Header[];
	payloadEncoding?: string;
	payloadType?: string;
	payload?: Uint8Array;
	logIdNew?: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const MASK_64 = (1n << 64n) - 1n;
const MAX_TAG_32 = 0xffffffffn;
const MAX_PBBP2_HEADERS = 256;

function encodeVarintBigInt(value: bigint, out: number[]): void {
	let v = value & MASK_64;
	while (v >= 0x80n) {
		out.push(Number((v & 0x7fn) | 0x80n));
		v >>= 7n;
	}
	out.push(Number(v));
}

function encodeVarintNumber(value: number, out: number[]): void {
	encodeVarintBigInt(BigInt(Math.trunc(value)), out);
}

function encodeLengthDelimited(fieldNumber: number, bytes: Uint8Array, out: number[]): void {
	encodeVarintNumber((fieldNumber << 3) | 2, out);
	encodeVarintNumber(bytes.byteLength, out);
	for (let i = 0; i < bytes.byteLength; i += 1) {
		out.push(bytes[i]!);
	}
}

function encodeStringField(fieldNumber: number, value: string, out: number[]): void {
	encodeLengthDelimited(fieldNumber, textEncoder.encode(value), out);
}

function decodeVarint(buf: Uint8Array, startOffset: number): { value: bigint; offset: number } {
	let result = 0n;
	let shift = 0n;
	let offset = startOffset;
	while (offset < buf.byteLength) {
		const byte = buf[offset]!;
		offset += 1;
		result |= BigInt(byte & 0x7f) << shift;
		if ((byte & 0x80) === 0) {
			return { value: result, offset };
		}
		shift += 7n;
		if (shift > 63n) {
			throw new Error("pbbp2 varint overflow");
		}
	}
	throw new Error("pbbp2 truncated varint");
}

function toInt32(value: bigint): number {
	return Number(BigInt.asIntN(32, value));
}

function skipWireField(buf: Uint8Array, offset: number, wireType: number): number {
	switch (wireType) {
		case 0:
			return decodeVarint(buf, offset).offset;
		case 1:
			if (offset + 8 > buf.byteLength) throw new Error("pbbp2 truncated 64-bit field");
			return offset + 8;
		case 2: {
			const lenRes = decodeVarint(buf, offset);
			const len = Number(lenRes.value);
			if (!Number.isSafeInteger(len) || len < 0 || lenRes.offset + len > buf.byteLength) {
				throw new Error("pbbp2 invalid length-delimited field");
			}
			return lenRes.offset + len;
		}
		case 5:
			if (offset + 4 > buf.byteLength) throw new Error("pbbp2 truncated 32-bit field");
			return offset + 4;
		default:
			throw new Error(`pbbp2 unsupported wire type ${wireType}`);
	}
}

function decodeHeader(buf: Uint8Array): Pbbp2Header {
	let offset = 0;
	let key = "";
	let value = "";
	while (offset < buf.byteLength) {
		const tagRes = decodeVarint(buf, offset);
		offset = tagRes.offset;
		if (tagRes.value <= 0n || tagRes.value > MAX_TAG_32) {
			throw new Error("pbbp2 invalid header field tag");
		}
		const tag = Number(tagRes.value);
		const fieldNumber = tag >>> 3;
		const wireType = tag & 0x7;
		if ((fieldNumber === 1 || fieldNumber === 2) && wireType === 2) {
			const lenRes = decodeVarint(buf, offset);
			const len = Number(lenRes.value);
			if (!Number.isSafeInteger(len) || len < 0 || lenRes.offset + len > buf.byteLength) {
				throw new Error("pbbp2 header length out of bounds");
			}
			const slice = buf.subarray(lenRes.offset, lenRes.offset + len);
			offset = lenRes.offset + len;
			if (fieldNumber === 1) key = textDecoder.decode(slice);
			else value = textDecoder.decode(slice);
		} else {
			offset = skipWireField(buf, offset, wireType);
		}
	}
	return { key, value };
}

export function encodePbbp2Frame(frame: Pbbp2Frame): Uint8Array {
	const out: number[] = [];
	if (frame.seqId !== 0n) {
		encodeVarintNumber((1 << 3) | 0, out);
		encodeVarintBigInt(frame.seqId, out);
	}
	if (frame.logId !== 0n) {
		encodeVarintNumber((2 << 3) | 0, out);
		encodeVarintBigInt(frame.logId, out);
	}
	if (frame.service !== 0) {
		encodeVarintNumber((3 << 3) | 0, out);
		encodeVarintNumber(frame.service, out);
	}
	if (frame.method !== 0) {
		encodeVarintNumber((4 << 3) | 0, out);
		encodeVarintNumber(frame.method, out);
	}
	for (const header of frame.headers) {
		const headerOut: number[] = [];
		if (header.key) encodeStringField(1, header.key, headerOut);
		if (header.value) encodeStringField(2, header.value, headerOut);
		encodeLengthDelimited(5, new Uint8Array(headerOut), out);
	}
	if (frame.payloadEncoding) {
		encodeStringField(6, frame.payloadEncoding, out);
	}
	if (frame.payloadType) {
		encodeStringField(7, frame.payloadType, out);
	}
	if (frame.payload && frame.payload.byteLength > 0) {
		encodeLengthDelimited(8, frame.payload, out);
	}
	if (frame.logIdNew) {
		encodeStringField(9, frame.logIdNew, out);
	}
	return new Uint8Array(out);
}

export function decodePbbp2Frame(raw: Uint8Array | ArrayBuffer): Pbbp2Frame {
	const buf = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
	const frame: Pbbp2Frame = {
		seqId: 0n,
		logId: 0n,
		service: 0,
		method: 0,
		headers: [],
	};
	let offset = 0;
	while (offset < buf.byteLength) {
		const tagRes = decodeVarint(buf, offset);
		offset = tagRes.offset;
		if (tagRes.value <= 0n || tagRes.value > MAX_TAG_32) {
			throw new Error("pbbp2 invalid frame field tag");
		}
		const tag = Number(tagRes.value);
		const fieldNumber = tag >>> 3;
		const wireType = tag & 0x7;

		if (wireType === 0 && (fieldNumber === 1 || fieldNumber === 2 || fieldNumber === 3 || fieldNumber === 4)) {
			const valRes = decodeVarint(buf, offset);
			offset = valRes.offset;
			if (fieldNumber === 1) frame.seqId = valRes.value;
			else if (fieldNumber === 2) frame.logId = valRes.value;
			else if (fieldNumber === 3) frame.service = toInt32(valRes.value);
			else if (fieldNumber === 4) frame.method = toInt32(valRes.value);
			continue;
		}
		if (
			wireType === 2 &&
			(fieldNumber === 5 || fieldNumber === 6 || fieldNumber === 7 || fieldNumber === 8 || fieldNumber === 9)
		) {
			const lenRes = decodeVarint(buf, offset);
			const len = Number(lenRes.value);
			if (!Number.isSafeInteger(len) || len < 0 || lenRes.offset + len > buf.byteLength) {
				throw new Error("pbbp2 frame field length out of bounds");
			}
			const slice = buf.subarray(lenRes.offset, lenRes.offset + len);
			offset = lenRes.offset + len;
			if (fieldNumber === 5) {
				if (frame.headers.length >= MAX_PBBP2_HEADERS) {
					throw new Error("pbbp2 header limit exceeded");
				}
				frame.headers.push(decodeHeader(slice));
			} else if (fieldNumber === 6) {
				frame.payloadEncoding = textDecoder.decode(slice);
			} else if (fieldNumber === 7) {
				frame.payloadType = textDecoder.decode(slice);
			} else if (fieldNumber === 8) {
				frame.payload = new Uint8Array(slice);
			} else if (fieldNumber === 9) {
				frame.logIdNew = textDecoder.decode(slice);
			}
			continue;
		}
		offset = skipWireField(buf, offset, wireType);
	}
	return frame;
}

export function getPbbp2Header(frame: Pbbp2Frame, key: string): string | undefined {
	const lower = key.toLowerCase();
	for (const header of frame.headers) {
		if (header.key.toLowerCase() === lower) return header.value;
	}
	return undefined;
}

export function withPbbp2Header(headers: readonly Pbbp2Header[], key: string, value: string): Pbbp2Header[] {
	const lower = key.toLowerCase();
	const next = headers.filter(h => h.key.toLowerCase() !== lower);
	next.push({ key, value });
	return next;
}
