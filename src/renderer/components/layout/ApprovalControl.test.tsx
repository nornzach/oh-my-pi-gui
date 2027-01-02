/**
 * Tests for the composer approval-mode control: escalating to full access is a
 * permission change that takes effect on a possibly running session, so it must
 * be confirmed, while stepping down to a stricter mode stays one click.
 */

import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcCommand, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useSettingsStore } from "../../stores/settings";
import { useToastStore } from "../../stores/toast";
import { Modal } from "../common/Modal";
import { ApprovalControl } from "./ApprovalControl";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
// The portal menu is positioned off the viewport box, which linkedom leaves unset.
(window as unknown as Record<string, unknown>).innerHeight = 900;

const command = vi.fn(
	async (req: RpcCommand): Promise<RpcResponse> =>
		req.type === "set_setting"
			? {
					type: "response",
					command: req.type,
					success: true,
					data: {
						value: req.value ?? "write",
						provenance: {
							layers: req.scope === "runtime" && req.value !== undefined ? ["runtime"] : ["global"],
						},
					},
				}
			: { type: "response", command: req.type, success: true, data: { provenance: {} } },
);

Object.assign(window as unknown as Record<string, unknown>, { omp: { rpc: { command } } });

const roots: Root[] = [];

async function mountControl(mode: "yolo" | "write" | "always-ask", overridden = false): Promise<void> {
	useSettingsStore.setState({ approvalMode: mode, approvalModeOverridden: overridden });
	const root = createRoot(document.body as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<ApprovalControl />
			</I18nProvider>,
		);
	});
	roots.push(root);
}

function buttons(): HTMLButtonElement[] {
	return Array.from(document.body.querySelectorAll("button")) as HTMLButtonElement[];
}

function trigger(): HTMLButtonElement | undefined {
	return buttons()[0];
}

/** Menu rows carry both the mode name and its description; the chip does not. */
function modeRow(mode: "yolo" | "write" | "always-ask"): HTMLButtonElement | undefined {
	return buttons().find(button => {
		const text = button.textContent ?? "";
		return (
			text.includes(translate(`input.approval.${mode}`)) && text.includes(translate(`input.approval.${mode}.desc`))
		);
	});
}

function buttonWithLabel(label: string): HTMLButtonElement | undefined {
	return buttons().find(button => (button.textContent ?? "").trim() === label);
}

function writes(): RpcCommand[] {
	return command.mock.calls.map(call => call[0] as RpcCommand);
}

afterEach(async () => {
	for (const root of roots) {
		await act(async () => {
			root.unmount();
		});
	}
	roots.length = 0;
	while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
	useToastStore.setState({ toasts: [] });
	useSettingsStore.getState().reset();
	command.mockClear();
});

describe("ApprovalControl", () => {
	it("confirms before granting full access and applies it with runtime scope", async () => {
		await mountControl("write");

		await act(async () => {
			trigger()?.click();
		});
		expect(document.body.textContent ?? "").toContain(translate("approval.sessionScope"));

		await act(async () => {
			modeRow("yolo")?.click();
		});

		expect(writes()).toEqual([]);
		expect(document.body.textContent ?? "").toContain(translate("input.approval.yoloConfirmTitle"));

		await act(async () => {
			buttonWithLabel(translate("input.approval.yoloConfirmAction"))?.click();
		});

		expect(writes()).toEqual([{ type: "set_setting", path: "tools.approvalMode", value: "yolo", scope: "runtime" }]);
		expect(useSettingsStore.getState().approvalModeOverridden).toBe(true);
	});

	it("steps down to a stricter mode in one click with runtime scope", async () => {
		await mountControl("yolo");

		await act(async () => {
			trigger()?.click();
		});
		await act(async () => {
			modeRow("always-ask")?.click();
		});

		expect(writes()).toEqual([
			{ type: "set_setting", path: "tools.approvalMode", value: "always-ask", scope: "runtime" },
		]);
		expect(useSettingsStore.getState().approvalModeOverridden).toBe(true);
	});

	it("shows override indicator and resets to global default when clicked", async () => {
		await mountControl("always-ask", true);

		expect(trigger()?.querySelector(`[aria-label="${translate("approval.sessionOverridden")}"]`)).toBeTruthy();

		await act(async () => {
			trigger()?.click();
		});
		expect(document.body.textContent ?? "").toContain(translate("approval.sessionOverridden"));
		const resetButton = buttonWithLabel(translate("approval.resetDefault"));
		expect(resetButton).toBeTruthy();

		await act(async () => {
			resetButton?.click();
		});

		expect(writes()).toEqual([
			{ type: "set_setting", path: "tools.approvalMode", value: undefined, scope: "runtime" },
		]);
		expect(useSettingsStore.getState().approvalMode).toBe("write");
		expect(useSettingsStore.getState().approvalModeOverridden).toBe(false);
	});

	it("yields Escape to an overlying Modal without closing the menu or deadlocking", async () => {
		const closeModal = vi.fn();
		useSettingsStore.setState({ approvalMode: "write", approvalModeOverridden: false });
		const root = createRoot(document.body as unknown as Element);
		roots.push(root);
		const renderWithModal = async (modalOpen: boolean) => {
			await act(async () => {
				root.render(
					<I18nProvider>
						<ApprovalControl />
						<Modal open={modalOpen} onClose={closeModal} title="Overlay">
							<button type="button">Inside</button>
						</Modal>
					</I18nProvider>,
				);
			});
		};
		await renderWithModal(false);
		await act(async () => {
			trigger()?.click();
		});
		expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

		// Open a Modal above ApprovalControl.
		await renderWithModal(true);
		const esc1 = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(esc1, "key", { value: "Escape" });
		await act(async () => {
			document.dispatchEvent(esc1);
		});
		// Modal closed, ApprovalControl stayed open.
		expect(closeModal).toHaveBeenCalledTimes(1);
		expect(trigger()?.getAttribute("aria-expanded")).toBe("true");

		// Once the Modal closes, the next Escape closes ApprovalControl.
		await renderWithModal(false);
		const esc2 = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(esc2, "key", { value: "Escape" });
		await act(async () => {
			document.dispatchEvent(esc2);
		});
		expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
	});

	it("keeps button text neutral in yolo mode while tinting only the shield icon", async () => {
		await mountControl("yolo");
		const button = trigger();
		expect(button?.className).toContain("text-[var(--omp-muted)]");
		expect(button?.className).not.toContain("text-[var(--omp-warning)]");
		const shield = button?.querySelector("svg");
		expect(shield?.getAttribute("class") ?? "").toContain("text-[var(--omp-warning)]");
	});

	it("delegates YOLO confirmation when onRequestYoloConfirm is supplied (UX-B04)", async () => {
		const onRequestYoloConfirm = vi.fn();
		useSettingsStore.setState({ approvalMode: "write", approvalModeOverridden: false });
		const root = createRoot(document.body as unknown as Element);
		roots.push(root);
		await act(async () => {
			root.render(
				<I18nProvider>
					<ApprovalControl onRequestYoloConfirm={onRequestYoloConfirm} />
				</I18nProvider>,
			);
		});

		await act(async () => {
			trigger()?.click();
		});
		await act(async () => {
			modeRow("yolo")?.click();
		});

		expect(onRequestYoloConfirm).toHaveBeenCalledTimes(1);
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		expect(writes()).toEqual([]);
	});
});
