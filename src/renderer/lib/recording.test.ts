import { afterEach, describe, expect, it, vi } from "vitest";
import { useToastStore } from "../stores/toast";
import { isRecording, startRecording, stopRecording } from "./recording";

class FakeTrack {
	stopped = false;
	stop = vi.fn(() => {
		this.stopped = true;
	});
	addEventListener = vi.fn();
}

class FakeMediaStream {
	readonly track = new FakeTrack();
	getTracks() {
		return [this.track];
	}
	getVideoTracks() {
		return [this.track];
	}
}

class FakeMediaRecorder {
	state: "inactive" | "recording" = "inactive";
	readonly #listeners = new Map<string, Array<(event: { data: Blob }) => void>>();

	constructor(
		public readonly stream: FakeMediaStream,
		public readonly options?: { mimeType?: string },
	) {}

	addEventListener(type: string, listener: (event: { data: Blob }) => void): void {
		const list = this.#listeners.get(type) ?? [];
		list.push(listener);
		this.#listeners.set(type, list);
	}

	start(): void {
		this.state = "recording";
	}

	stop(): void {
		this.state = "inactive";
		for (const listener of this.#listeners.get("stop") ?? []) listener({ data: new Blob() });
	}
}

const globals = globalThis as unknown as Record<string, unknown>;
const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const prevMediaRecorder = globals.MediaRecorder;

function setNavigator(value: unknown): void {
	Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value });
}

afterEach(async () => {
	await stopRecording(false);
	if (prevNavigatorDesc) Object.defineProperty(globalThis, "navigator", prevNavigatorDesc);
	globals.MediaRecorder = prevMediaRecorder;
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("recording", () => {
	it("coalesces concurrent startRecording calls while getDisplayMedia is pending", async () => {
		const streamGate = Promise.withResolvers<FakeMediaStream>();
		const getDisplayMedia = vi.fn(() => streamGate.promise);
		setNavigator({ mediaDevices: { getDisplayMedia } });
		globals.MediaRecorder = FakeMediaRecorder;

		const first = startRecording();
		const second = startRecording();
		expect(getDisplayMedia).toHaveBeenCalledTimes(1);

		const media = new FakeMediaStream();
		streamGate.resolve(media);
		await Promise.all([first, second]);

		expect(isRecording()).toBe(true);
		await stopRecording(false);
		expect(isRecording()).toBe(false);
		expect(media.track.stop).toHaveBeenCalledTimes(1);
	});

	it("stops media tracks when MediaRecorder construction fails", async () => {
		const media = new FakeMediaStream();
		setNavigator({
			mediaDevices: {
				getDisplayMedia: vi.fn(async () => media),
			},
		});
		globals.MediaRecorder = class {
			constructor() {
				throw new Error("Unsupported codec");
			}
		};

		await expect(startRecording()).rejects.toThrow("Unsupported codec");
		expect(media.track.stop).toHaveBeenCalledTimes(1);
		expect(isRecording()).toBe(false);
	});
});
