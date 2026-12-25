import { afterEach, describe, expect, it, vi } from "vitest";
import { useMessagesStore } from "../stores/messages";
import { useSessionStore } from "../stores/session";
import { useSettingsStore } from "../stores/settings";
import { startVoiceAutoSpeak, stopSpeaking } from "./voice";

afterEach(() => {
	stopSpeaking();
	useMessagesStore.setState({ messages: [], lastAppended: [] });
	useSessionStore.setState({ isStreaming: false });
	useSettingsStore.setState({ speechEnabled: false });
	vi.restoreAllMocks();
});

describe("startVoiceAutoSpeak", () => {
	it("does not start speaking if unsubscribed while reading speech.mode", async () => {
		const settingGate = Promise.withResolvers<{ success: true; data: { values: Record<string, unknown> } }>();
		const getSettings = vi.fn(() => settingGate.promise);
		const synthesizeSpeech = vi.fn(async () => ({ success: false, error: "should not run" }));

		(globalThis as unknown as Record<string, unknown>).window = {
			omp: {
				rpc: {
					getSettings,
					synthesizeSpeech,
				},
			},
		};

		useSettingsStore.setState({ speechEnabled: true });
		const stop = startVoiceAutoSpeak();

		useMessagesStore.setState({
			lastAppended: [{ role: "assistant", content: "Hello after teardown" }],
		});
		expect(getSettings).toHaveBeenCalledWith(["speech.mode"]);

		// Unsubscribe before getSettings settles.
		stop();
		settingGate.resolve({ success: true, data: { values: { "speech.mode": "assistant" } } });
		await Promise.resolve();
		await Promise.resolve();

		expect(synthesizeSpeech).not.toHaveBeenCalled();
	});
});
