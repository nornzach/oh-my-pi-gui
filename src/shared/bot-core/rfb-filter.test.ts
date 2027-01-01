import { describe, expect, it } from "vitest";
import { RfbReadOnlyFilter } from "./rfb-filter";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("RfbReadOnlyFilter", () => {
	it("allows valid RFB 3.8 handshake followed by SetPixelFormat, SetEncodings, and FramebufferUpdateRequest", () => {
		const filter = new RfbReadOnlyFilter();
		filter.onServerBytes(enc("RFB 003.008\n"));

		const v = filter.filterClientFrame(enc("RFB 003.008\n"));
		expect(v.action).toBe("forward");
		expect(filter.phase).toBe("security_type");

		const sec = filter.filterClientFrame(new Uint8Array([1]));
		expect(sec.action).toBe("forward");
		expect(filter.phase).toBe("client_init");

		const init = filter.filterClientFrame(new Uint8Array([1]));
		expect(init.action).toBe("forward");
		expect(filter.phase).toBe("messages");

		// FramebufferUpdateRequest (opcode 3, 10 bytes)
		const fbur = new Uint8Array([3, 1, 0, 0, 0, 0, 5, 0, 3, 32]);
		expect(filter.filterClientFrame(fbur).action).toBe("forward");

		// SetPixelFormat (opcode 0, 20 bytes)
		const spf = new Uint8Array(20);
		spf[0] = 0;
		expect(filter.filterClientFrame(spf).action).toBe("forward");

		// SetEncodings (opcode 2, 2 encodings = 4 + 8 = 12 bytes)
		const se = new Uint8Array(12);
		se[0] = 2;
		se[3] = 2;
		expect(filter.filterClientFrame(se).action).toBe("forward");
	});

	it("blocks immediate KeyEvent / PointerEvent / ClientCutText right after ClientInit (handshake bypass fix)", () => {
		for (const [opcode, len] of [
			[4, 8], // KeyEvent
			[5, 6], // PointerEvent
			[6, 12], // ClientCutText
			[255, 12], // QEMU Extended Key Event
		] as const) {
			const filter = new RfbReadOnlyFilter();
			expect(filter.filterClientFrame(enc("RFB 003.008\n")).action).toBe("forward");
			expect(filter.filterClientFrame(new Uint8Array([1])).action).toBe("forward");
			expect(filter.filterClientFrame(new Uint8Array([1])).action).toBe("forward");

			const evil = new Uint8Array(len);
			evil[0] = opcode;
			const decision = filter.filterClientFrame(evil);
			expect(decision.action).toBe("close");
		}
	});

	it("blocks coalesced ClientInit + KeyEvent in a single WebSocket frame without forwarding", () => {
		const filter = new RfbReadOnlyFilter();
		expect(filter.filterClientFrame(enc("RFB 003.008\n")).action).toBe("forward");
		expect(filter.filterClientFrame(new Uint8Array([1])).action).toBe("forward");

		const coalesced = new Uint8Array([1, 4, 1, 0, 0, 0, 0, 0, 65]);
		const decision = filter.filterClientFrame(coalesced);
		expect(decision.action).toBe("close");
	});

	it("handles split frames across WebSocket boundaries", () => {
		const filter = new RfbReadOnlyFilter();
		expect(filter.filterClientFrame(enc("RFB 003.")).action).toBe("forward");
		expect(filter.phase).toBe("version");
		const rest = filter.filterClientFrame(enc("008\n"));
		expect(rest.action).toBe("forward");
		if (rest.action === "forward") {
			expect(rest.payload.byteLength).toBe(12);
		}
		expect(filter.phase).toBe("security_type");
	});

	it("rejects exclusive ClientInit (sharedFlag=0) in read-only mode and handles RFB 3.3 VNC auth", () => {
		const exclusive = new RfbReadOnlyFilter();
		expect(exclusive.filterClientFrame(enc("RFB 003.008\n")).action).toBe("forward");
		expect(exclusive.filterClientFrame(new Uint8Array([1])).action).toBe("forward");
		expect(exclusive.filterClientFrame(new Uint8Array([0])).action).toBe("close");

		const rfb33 = new RfbReadOnlyFilter();
		rfb33.onServerBytes(enc("RFB 003.003\n"));
		expect(rfb33.filterClientFrame(enc("RFB 003.003\n")).action).toBe("forward");
		expect(rfb33.phase).toBe("client_init");
		// Server selects VNC Auth (security type 2) in big-endian u32
		rfb33.onServerBytes(new Uint8Array([0, 0, 0, 2]));
		expect(rfb33.phase).toBe("vnc_auth");
		expect(rfb33.filterClientFrame(new Uint8Array(16)).action).toBe("forward");
		expect(rfb33.phase).toBe("client_init");
		expect(rfb33.filterClientFrame(new Uint8Array([1])).action).toBe("forward");
		expect(rfb33.phase).toBe("messages");
	});

	it("blocks RFB 3.3 pipelined ClientInit before server security type and rejects unsupported RFB 3.3 security types", () => {
		// Pipelined ClientInit before server announces 4-byte RFB 3.3 security type must close (prevents parser desync).
		const pipelined = new RfbReadOnlyFilter();
		pipelined.onServerBytes(enc("RFB 003.003\n"));
		const combined = new Uint8Array([...enc("RFB 003.003\n"), 1]);
		const decision = pipelined.filterClientFrame(combined);
		expect(decision.action).toBe("close");
		if (decision.action === "close") {
			expect(decision.reason).toContain("before server security type");
		}

		// Unsupported RFB 3.3 server security type (e.g. 18 = TLS / VeNCrypt) closes filter and preserves reason.
		const unsupportedSec = new RfbReadOnlyFilter();
		unsupportedSec.onServerBytes(enc("RFB 003.003\n"));
		unsupportedSec.onServerBytes(new Uint8Array([0, 0, 0, 18]));
		const next = unsupportedSec.filterClientFrame(enc("RFB 003.003\n"));
		expect(next.action).toBe("close");
		if (next.action === "close") {
			expect(next.reason).toContain("18");
		}
	});

	it("reconciles out-of-order RFB 3.3 server downgrade before secType, and closes if client already advanced", () => {
		// Client sends RFB 003.008 before server banner; server replies RFB 003.003 + VNC Auth (2).
		const early = new RfbReadOnlyFilter();
		expect(early.filterClientFrame(enc("RFB 003.008\n")).action).toBe("forward");
		expect(early.phase).toBe("security_type");
		early.onServerBytes(new Uint8Array([...enc("RFB 003.003\n"), 0, 0, 0, 2]));
		expect(early.phase).toBe("vnc_auth");
		expect(early.filterClientFrame(new Uint8Array(16)).action).toBe("forward");
		expect(early.phase).toBe("client_init");
		expect(early.filterClientFrame(new Uint8Array([1])).action).toBe("forward");
		expect(early.phase).toBe("messages");

		// Client already sent security_type byte under 3.8 before server's 3.3 banner arrives -> must close.
		const desynced = new RfbReadOnlyFilter();
		expect(desynced.filterClientFrame(enc("RFB 003.008\n")).action).toBe("forward");
		expect(desynced.filterClientFrame(new Uint8Array([1])).action).toBe("forward");
		desynced.onServerBytes(new Uint8Array([...enc("RFB 003.003\n"), 0, 0, 0, 2]));
		expect(desynced.filterClientFrame(new Uint8Array([1])).action).toBe("close");
	});

	it("enforces SetEncodings count bounds, pending buffer cap, split frames, and drops coalesced valid+malicious frames", () => {
		const setupMessages = (): RfbReadOnlyFilter => {
			const f = new RfbReadOnlyFilter();
			f.onServerBytes(enc("RFB 003.889\n")); // Apple Screen Sharing (>= 3.7)
			expect(f.filterClientFrame(enc("RFB 003.008\n")).action).toBe("forward");
			expect(f.filterClientFrame(new Uint8Array([1])).action).toBe("forward");
			expect(f.filterClientFrame(new Uint8Array([1])).action).toBe("forward");
			return f;
		};

		// Split SetEncodings across 2-byte chunks
		const split = setupMessages();
		const se = new Uint8Array(12);
		se[0] = 2;
		se[3] = 2;
		for (let i = 0; i < 10; i += 2) {
			const res = split.filterClientFrame(se.subarray(i, i + 2));
			expect(res.action).toBe("forward");
			if (res.action === "forward") expect(res.payload.byteLength).toBe(0);
		}
		const fin = split.filterClientFrame(se.subarray(10, 12));
		expect(fin.action).toBe("forward");
		if (fin.action === "forward") expect(fin.payload.byteLength).toBe(12);

		// Coalesced valid FramebufferUpdateRequest + malicious KeyEvent must close without forwarding
		const coalesced = setupMessages();
		const fburPlusKey = new Uint8Array([3, 1, 0, 0, 0, 0, 5, 0, 3, 32, 4, 1, 0, 0, 0, 0, 0, 65]);
		expect(coalesced.filterClientFrame(fburPlusKey).action).toBe("close");
		// Stays closed even on empty frame
		expect(coalesced.filterClientFrame(new Uint8Array(0)).action).toBe("close");

		// SetEncodings count > 512 closes immediately after 4-byte header
		const hugeCount = setupMessages();
		expect(hugeCount.filterClientFrame(new Uint8Array([2, 0, 0x02, 0x01])).action).toBe("close");

		// Pending buffer overflow (> 16,384 bytes) closes
		const overflow = setupMessages();
		expect(overflow.filterClientFrame(new Uint8Array(20_000)).action).toBe("close");
	});

	it("handles RFB 3.3 client downgrade handshake against an RFB 3.8 server (P1-28)", () => {
		// Case 1: Server offers RFB 3.8, client downgrades to RFB 3.3, server picks None (1) via 4-byte u32
		const fNone = new RfbReadOnlyFilter();
		fNone.onServerBytes(enc("RFB 003.008\n"));
		expect(fNone.filterClientFrame(enc("RFB 003.003\n")).action).toBe("forward");
		expect(fNone.phase).toBe("client_init");
		fNone.onServerBytes(new Uint8Array([0, 0, 0, 1]));
		expect(fNone.phase).toBe("client_init");
		expect(fNone.filterClientFrame(new Uint8Array([1])).action).toBe("forward");
		expect(fNone.phase).toBe("messages");
		// Input opcodes remain strictly blocked
		expect(fNone.filterClientFrame(new Uint8Array([4, 1, 0, 0, 0, 0, 0, 65])).action).toBe("close");

		// Case 2: Server offers RFB 3.8, client downgrades to RFB 3.3, server picks VNC Auth (2) via 4-byte u32
		const fVnc = new RfbReadOnlyFilter();
		fVnc.onServerBytes(enc("RFB 003.008\n"));
		expect(fVnc.filterClientFrame(enc("RFB 003.003\n")).action).toBe("forward");
		fVnc.onServerBytes(new Uint8Array([0, 0, 0, 2]));
		expect(fVnc.phase).toBe("vnc_auth");
		expect(fVnc.filterClientFrame(new Uint8Array(16)).action).toBe("forward");
		expect(fVnc.phase).toBe("client_init");
		expect(fVnc.filterClientFrame(new Uint8Array([1])).action).toBe("forward");
		expect(fVnc.phase).toBe("messages");

		// Case 3: Server offers RFB 3.8, client downgrades to RFB 3.3, server picks unsupported secType (18) -> closes
		const fBad = new RfbReadOnlyFilter();
		fBad.onServerBytes(enc("RFB 003.008\n"));
		expect(fBad.filterClientFrame(enc("RFB 003.003\n")).action).toBe("forward");
		fBad.onServerBytes(new Uint8Array([0, 0, 0, 18]));
		expect(fBad.filterClientFrame(new Uint8Array([1])).action).toBe("close");
	});
});
