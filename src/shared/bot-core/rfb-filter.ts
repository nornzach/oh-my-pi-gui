/**
 * Strict byte-stream RFB (VNC) client→server filter for read-only "watch" sessions.
 *
 * Parses the exact RFB handshake state machine (`version` -> `security_type` ->
 * optional `vnc_auth` -> `client_init` -> `messages`) across arbitrary WebSocket
 * frame boundaries (both split frames and coalesced handshake+input frames).
 *
 * Once in `messages`, ONLY allowlisted non-mutating client opcodes are permitted:
 * - 0: SetPixelFormat (20 bytes)
 * - 2: SetEncodings (4 + 4 * numEncodings bytes)
 * - 3: FramebufferUpdateRequest (10 bytes)
 *
 * Any input, clipboard, or extension opcode (4=KeyEvent, 5=PointerEvent,
 * 6=ClientCutText, 255=QEMU Extended, etc.) immediately returns `close` so the
 * proxy drops the offending frame and closes the socket.
 */

export type RfbFilterDecision = { action: "forward"; payload: Uint8Array } | { action: "close"; reason: string };

type RfbPhase = "version" | "security_type" | "vnc_auth" | "client_init" | "messages";

const RFB_VERSION_LEN = 12;
const VNC_AUTH_RESPONSE_LEN = 16;
const SET_PIXEL_FORMAT_LEN = 20;
const FRAMEBUFFER_UPDATE_REQ_LEN = 10;
const MAX_ENCODINGS_COUNT = 512;
const MAX_PENDING_BYTES = 16_384;

const ALLOWED_SECURITY_TYPES = new Set([1, 2]); // 1 = None, 2 = VNC Authentication

export class RfbReadOnlyFilter {
	#phase: RfbPhase = "version";
	#rfbMinor = 8;
	#negotiatedMinor: number | null = null;
	#serverVersionSeen = false;
	#serverSecType33: number | null = null;
	#serverBuf: Uint8Array = new Uint8Array(0);
	#clientBuf: Uint8Array = new Uint8Array(0);
	#closed = false;
	#closeReason: string | null = null;

	get phase(): RfbPhase {
		return this.#phase;
	}

	#close(reason: string): RfbFilterDecision {
		this.#closed = true;
		this.#closeReason = reason;
		this.#clientBuf = new Uint8Array(0);
		this.#serverBuf = new Uint8Array(0);
		return { action: "close", reason };
	}

	/**
	 * Observe bytes sent from the VNC server so RFB 3.3 (which sends a 4-byte server
	 * security-type message instead of letting the client select) is tracked accurately.
	 */
	onServerBytes(chunk: Uint8Array): void {
		if (this.#closed || chunk.byteLength === 0) return;
		const effectiveMinor = this.#negotiatedMinor ?? this.#rfbMinor;
		if (this.#serverVersionSeen && (effectiveMinor >= 7 || this.#serverSecType33 !== null)) return;
		// Only inspect the at-most 16 handshake bytes needed (12-byte version + 4-byte RFB 3.3 secType)
		// so a large initial server burst never allocates megabytes.
		const maxNeeded = (this.#serverVersionSeen ? 4 : RFB_VERSION_LEN + 4) - this.#serverBuf.byteLength;
		const slice = chunk.byteLength > maxNeeded ? chunk.subarray(0, Math.max(0, maxNeeded)) : chunk;
		const combined = concatBytes(this.#serverBuf, slice);
		let offset = 0;
		if (!this.#serverVersionSeen) {
			if (combined.byteLength < RFB_VERSION_LEN) {
				this.#serverBuf = combined.slice();
				return;
			}
			this.#serverVersionSeen = true;
			const header = new TextDecoder().decode(combined.subarray(0, RFB_VERSION_LEN));
			const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(header);
			if (match) {
				const major = Number(match[1]);
				const minor = Number(match[2]);
				this.#rfbMinor = major === 3 ? minor : 8;
			}
			offset = RFB_VERSION_LEN;
			if (this.#rfbMinor < 7) {
				if (this.#phase === "security_type") {
					// Client pipelined 3.7/3.8 version before seeing server's 3.3 banner; reconcile before any secType byte.
					this.#negotiatedMinor = this.#rfbMinor;
					this.#phase = "client_init";
				} else if (
					this.#phase !== "version" &&
					!(this.#phase === "client_init" && this.#negotiatedMinor !== null && this.#negotiatedMinor < 7)
				) {
					// Client already sent post-version bytes under 3.7/3.8 framing — stream is irrecoverably desynced.
					this.#close("RFB 3.3 server downgrade after client advanced handshake.");
					return;
				}
			}
		}
		const postBannerMinor = this.#negotiatedMinor ?? this.#rfbMinor;
		if (postBannerMinor < 7 && this.#serverSecType33 === null) {
			if (combined.byteLength - offset < 4) {
				this.#serverBuf = combined.slice(offset);
				return;
			}
			const view = new DataView(combined.buffer, combined.byteOffset + offset, 4);
			this.#serverSecType33 = view.getUint32(0, false);
			if (!ALLOWED_SECURITY_TYPES.has(this.#serverSecType33)) {
				this.#close(`Unsupported RFB 3.3 security type (${this.#serverSecType33}).`);
				return;
			}
			if (this.#phase === "client_init" && this.#serverSecType33 === 2) {
				this.#phase = "vnc_auth";
			} else if (this.#phase === "messages" && this.#serverSecType33 === 2) {
				this.#close("RFB 3.3 security type arrived after client already advanced to messages.");
				return;
			}
		}
		this.#serverBuf = new Uint8Array(0);
	}

	/**
	 * Validate an incoming client→server WebSocket frame.
	 * Returns `{ action: "forward", payload }` only if EVERY complete byte/message
	 * in the frame conforms to the read-only RFB allowlist; returns `{ action: "close" }`
	 * immediately on any disallowed opcode or protocol violation without forwarding.
	 */
	filterClientFrame(chunk: Uint8Array): RfbFilterDecision {
		if (this.#closed) return { action: "close", reason: this.#closeReason ?? "Filter already closed." };
		if (chunk.byteLength === 0) return { action: "forward", payload: chunk };

		const pending = concatBytes(this.#clientBuf, chunk);
		if (pending.byteLength > MAX_PENDING_BYTES) {
			return this.#close("RFB client buffer limit exceeded.");
		}

		let offset = 0;
		while (offset < pending.byteLength) {
			const remaining = pending.byteLength - offset;
			if (this.#phase === "version") {
				if (remaining < RFB_VERSION_LEN) break;
				const version = new TextDecoder().decode(pending.subarray(offset, offset + RFB_VERSION_LEN));
				const match = /^RFB 003\.00([378])\n$/.exec(version);
				if (!match) {
					return this.#close("Invalid RFB protocol version.");
				}
				const clientMinor = Number(match[1]);
				const negotiatedMinor = Math.min(this.#rfbMinor, clientMinor);
				this.#negotiatedMinor = negotiatedMinor;
				offset += RFB_VERSION_LEN;
				if (negotiatedMinor < 7) {
					if (this.#serverSecType33 !== null && !ALLOWED_SECURITY_TYPES.has(this.#serverSecType33)) {
						return this.#close(`Unsupported RFB 3.3 security type (${this.#serverSecType33}).`);
					}
					this.#phase = this.#serverSecType33 === 2 ? "vnc_auth" : "client_init";
				} else {
					this.#phase = "security_type";
				}
				continue;
			}
			if (this.#phase === "security_type") {
				const secType = pending[offset]!;
				if (!ALLOWED_SECURITY_TYPES.has(secType)) {
					return this.#close(`Unsupported RFB security type (${secType}).`);
				}
				offset += 1;
				this.#phase = secType === 2 ? "vnc_auth" : "client_init";
				continue;
			}
			if (this.#phase === "vnc_auth") {
				if (remaining < VNC_AUTH_RESPONSE_LEN) break;
				offset += VNC_AUTH_RESPONSE_LEN;
				this.#phase = "client_init";
				continue;
			}
			if (this.#phase === "client_init") {
				if (this.#negotiatedMinor !== null && this.#negotiatedMinor < 7) {
					if (this.#serverSecType33 === null) {
						return this.#close("RFB 3.3 client sent ClientInit before server security type.");
					}
					if (!ALLOWED_SECURITY_TYPES.has(this.#serverSecType33)) {
						return this.#close(`Unsupported RFB 3.3 security type (${this.#serverSecType33}).`);
					}
				}
				const sharedFlag = pending[offset]!;
				if (sharedFlag !== 1) {
					return this.#close("Read-only watch sessions must set RFB ClientInit sharedFlag=1.");
				}
				offset += 1;
				this.#phase = "messages";
				continue;
			}

			// Post-handshake messages: strict allowlist of read-only client opcodes.
			const opcode = pending[offset]!;
			if (opcode === 0) {
				// SetPixelFormat: fixed 20 bytes
				if (remaining < SET_PIXEL_FORMAT_LEN) break;
				offset += SET_PIXEL_FORMAT_LEN;
				continue;
			}
			if (opcode === 2) {
				// SetEncodings: 4-byte header + 4 * number-of-encodings
				if (remaining < 4) break;
				const count = (pending[offset + 2]! << 8) | pending[offset + 3]!;
				if (count > MAX_ENCODINGS_COUNT) {
					return this.#close("RFB SetEncodings count out of bounds.");
				}
				const msgLen = 4 + count * 4;
				if (remaining < msgLen) break;
				offset += msgLen;
				continue;
			}
			if (opcode === 3) {
				// FramebufferUpdateRequest: fixed 10 bytes
				if (remaining < FRAMEBUFFER_UPDATE_REQ_LEN) break;
				offset += FRAMEBUFFER_UPDATE_REQ_LEN;
				continue;
			}

			// Reject 4 (KeyEvent), 5 (PointerEvent), 6 (ClientCutText), and any extension opcodes.
			return this.#close(`Disallowed RFB client opcode (${opcode}) in read-only watch mode.`);
		}

		// Retain only incomplete trailing message bytes for parsing across the next WS frame,
		// while forwarding only the validated complete prefix so a malicious tail is never sent.
		const validatedBytes = pending.subarray(0, offset);
		this.#clientBuf = pending.slice(offset);
		return { action: "forward", payload: validatedBytes };
	}
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
	if (a.byteLength === 0) return b;
	if (b.byteLength === 0) return a;
	const out = new Uint8Array(a.byteLength + b.byteLength);
	out.set(a, 0);
	out.set(b, a.byteLength);
	return out;
}
