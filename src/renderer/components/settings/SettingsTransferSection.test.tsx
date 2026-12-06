import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsTransferMainApplyResult, SettingsTransferPreview } from "../../../shared/settings-transfer";
import { I18nProvider } from "../../lib/i18n";
import { useToastStore } from "../../stores/toast";
import { SettingsTransferSection } from "./SettingsTransferSection";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, { document, window, Event, HTMLElement, Element, Node, IS_REACT_ACT_ENVIRONMENT: true });
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

let container: HTMLElement | null = null;
let root: Root | null = null;

function reactProps(element: Element): Record<string, (...args: unknown[]) => void> {
	const key = Object.keys(element).find(name => name.startsWith("__reactProps$"));
	return key
		? ((element as unknown as Record<string, unknown>)[key] as Record<string, (...args: unknown[]) => void>)
		: {};
}

afterEach(async () => {
	if (root) {
		await act(async () => root!.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	delete (window as unknown as { omp?: unknown }).omp;
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("SettingsTransferSection", () => {
	it("defaults all export checkboxes (including credentials) to checked and exports via IPC", async () => {
		const exportMock = vi.fn(async () => ({
			filePath: "/tmp/omp-settings.json",
			counts: { gui: 2, keymapsAndThemes: 1, agentSettings: 1, credentials: 1, environment: 1 },
			sealedCredentialsCount: 0,
		}));
		(window as unknown as { omp: unknown }).omp = {
			settingsTransfer: { export: exportMock, pickImport: vi.fn(), applyImport: vi.fn() },
		};

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root!.render(
				<I18nProvider>
					<SettingsTransferSection
						onImported={vi.fn()}
						onRestartAgent={vi.fn(async () => {})}
						rpc={{ getSettingsSchema: vi.fn(), setSetting: vi.fn() }}
						schema={null}
					/>
				</I18nProvider>,
			);
		});

		const exportBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Export JSON"));
		expect(exportBtn).toBeDefined();
		await act(async () => {
			reactProps(exportBtn!).onClick?.();
		});

		const checkboxes = [...document.querySelectorAll('input[type="checkbox"]')] as unknown as Array<{
			checked?: boolean;
		}>;
		expect(checkboxes).toHaveLength(5);
		expect(checkboxes.every(box => box.checked)).toBe(true);
		expect(document.body.textContent).toContain("plaintext API keys");

		const confirmBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Export");
		expect(confirmBtn).toBeDefined();
		await act(async () => {
			reactProps(confirmBtn!).onClick?.();
		});

		expect(exportMock).toHaveBeenCalledWith(
			expect.objectContaining({
				categories: ["gui", "keymapsAndThemes", "agentSettings", "credentials", "environment"],
			}),
		);
	});

	it("shows cross-platform notice on preview and displays converted/skipped details in the result dialog", async () => {
		const preview: SettingsTransferPreview = {
			previewId: "preview-1",
			filePath: "/tmp/mac-backup.json",
			fileName: "mac-backup.json",
			schemaVersion: 1,
			exportedAt: "2026-12-06T12:00:00.000Z",
			appVersion: "1.4.0",
			sourcePlatform: "darwin",
			targetPlatform: "win32",
			crossPlatform: true,
			counts: { gui: 2, keymapsAndThemes: 1, agentSettings: 0, credentials: 0, environment: 1 },
			sealedCredentialsCount: 0,
		};
		const applyResult: SettingsTransferMainApplyResult = {
			importedCounts: { gui: 2, keymapsAndThemes: 1, agentSettings: 0, credentials: 0, environment: 0 },
			converted: [
				{
					category: "environment",
					item: "workspace",
					reasonCode: "path_relocated",
					from: "/Users/alice/code",
					to: "C:\\Users\\bob\\code",
				},
			],
			skipped: [
				{
					category: "environment",
					item: "configEditor",
					reasonCode: "path_platform_incompatible",
					from: "sublime",
				},
			],
			warnings: [],
			restartRequired: true,
			appliedGuiPrefs: {},
			appliedWorkspaces: false,
			appliedCustomThemes: false,
			agentSettingsToApply: {},
			agentSecretSettingsToApply: {},
		};
		const onImported = vi.fn();
		const onRestartAgent = vi.fn(async () => {});
		(window as unknown as { omp: unknown }).omp = {
			settingsTransfer: {
				export: vi.fn(),
				pickImport: vi.fn(async () => preview),
				applyImport: vi.fn(async () => applyResult),
			},
		};

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root!.render(
				<I18nProvider>
					<SettingsTransferSection
						onImported={onImported}
						onRestartAgent={onRestartAgent}
						rpc={{ getSettingsSchema: vi.fn(), setSetting: vi.fn() }}
						schema={null}
					/>
				</I18nProvider>,
			);
		});

		const importBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Import JSON"));
		await act(async () => {
			reactProps(importBtn!).onClick?.();
		});

		expect(document.body.textContent).toContain("Exported on macOS, importing on Windows");

		const confirmImport = [...document.querySelectorAll("button")].find(b =>
			b.textContent?.includes("Import selected"),
		);
		expect(confirmImport).toBeDefined();
		await act(async () => {
			reactProps(confirmImport!).onClick?.();
		});

		expect(onImported).toHaveBeenCalledWith({}, true);
		expect(document.body.textContent).toContain("Import complete");
		expect(document.body.textContent).toContain("Automatically converted (1)");
		expect(document.body.textContent).toContain("C:\\Users\\bob\\code");
		expect(document.body.textContent).toContain("Skipped / not imported (1)");
		expect(document.body.textContent).toContain("configEditor");
		expect(document.body.textContent).toContain("macOS path or app setting is not supported on Windows");
		expect(document.body.textContent).toContain("Restart Agent now");
	});
});
