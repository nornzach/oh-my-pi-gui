import { beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "./ui";

beforeEach(() => {
	useUiStore.setState({ botsOpen: false, workspacePage: null, toolsOpen: false, settingsOpen: false });
});

describe("Bot product mode", () => {
	it("opens outside the workspace-page system and closes the coding surface", () => {
		useUiStore.getState().openTools();
		expect(useUiStore.getState().workspacePage).toBe("toolsOpen");

		useUiStore.getState().openBots();
		expect(useUiStore.getState()).toMatchObject({
			botsOpen: true,
			workspacePage: null,
			toolsOpen: false,
			settingsOpen: false,
		});
	});

	it("returns to the coding workspace without leaving a Bot page behind", () => {
		useUiStore.getState().openBots();
		useUiStore.getState().closeBots();
		expect(useUiStore.getState()).toMatchObject({ botsOpen: false, workspacePage: null });

		useUiStore.getState().openBots();
		useUiStore.getState().returnToConversation();
		expect(useUiStore.getState()).toMatchObject({ botsOpen: false, workspacePage: null });
	});

	it("closes Settings when opening Bots so Settings cannot trap Bots beneath its overlay", () => {
		useUiStore.getState().openSettings();
		expect(useUiStore.getState().settingsOpen).toBe(true);

		useUiStore.getState().openBots();
		expect(useUiStore.getState()).toMatchObject({ botsOpen: true, settingsOpen: false });
	});
});
