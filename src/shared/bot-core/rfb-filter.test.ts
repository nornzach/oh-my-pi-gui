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
});
