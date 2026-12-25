/**
 * Tests for the Security Center page: the "Scan" button used to write the
 * `security.enabled` master switch as a side effect, so a click that only asked
 * for one scan permanently enabled scan planning and execution.
 */

import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcResponse, RpcSecurityDashboardResult } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { SecuritySettingsPage } from "./SecuritySettingsPage";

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

function ok(command: string, data?: unknown): RpcResponse {
	return { type: "response", command, success: true, data };
}

function dashboard(overrides?: Partial<RpcSecurityDashboardResult>): RpcSecurityDashboardResult {
	return {
		enabled: false,
		modelReady: true,
		repositoryRoot: "/tmp/omp-gui-fixtures/demo",
		scans: [],
		operations: [],
		...overrides,
	};
}

const getSecurityDashboard = vi.fn(async (): Promise<RpcResponse> => ok("get_security_dashboard", dashboard()));
const setSetting = vi.fn(async (): Promise<RpcResponse> => ok("set_setting", { value: true }));
const securityStart = vi.fn(async (): Promise<RpcResponse> => ok("security_start", { scanId: "scan-1" }));

Object.assign(window as unknown as Record<string, unknown>, {
	omp: {
		rpc: {
			getSecurityDashboard,
			getSecurityScan: vi.fn(async (): Promise<RpcResponse> => ok("get_security_scan", undefined)),
			securityCancel: vi.fn(async (): Promise<RpcResponse> => ok("security_cancel")),
			securityValidate: vi.fn(async (): Promise<RpcResponse> => ok("security_validate")),
			securitySetDisposition: vi.fn(async (): Promise<RpcResponse> => ok("security_set_disposition")),
			securityStart,
			setSetting,
		},
	},
});

const roots: Root[] = [];

beforeEach(() => {
	useSessionStore.setState({ status: "ready" });
});

async function mount(): Promise<void> {
	const root = createRoot(document.body as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<SecuritySettingsPage />
			</I18nProvider>,
		);
	});
	await act(async () => {
		await Promise.resolve();
	});
	roots.push(root);
}

function buttonWithLabel(label: string): HTMLButtonElement | undefined {
	return (Array.from(document.body.querySelectorAll("button")) as HTMLButtonElement[]).find(
		button => (button.textContent ?? "").trim() === label,
	);
}

function bodyText(): string {
	return document.body.textContent ?? "";
}

afterEach(async () => {
	for (const root of roots) {
		await act(async () => {
			root.unmount();
		});
	}
	roots.length = 0;
	while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
	getSecurityDashboard.mockReset();
	getSecurityDashboard.mockResolvedValue(ok("get_security_dashboard", dashboard()));
	setSetting.mockClear();
	securityStart.mockClear();
	useSessionStore.getState().reset();
});

describe("SecuritySettingsPage scan", () => {
	it("asks before a scan turns the security switch on", async () => {
		await mount();

		await act(async () => {
			buttonWithLabel(translate("security.scan.workingTree"))?.click();
		});

		expect(setSetting).not.toHaveBeenCalled();
		expect(securityStart).not.toHaveBeenCalled();
		expect(bodyText()).toContain(translate("security.enableScanTitle"));
	});

	it("enables and scans once the confirmation is accepted", async () => {
		await mount();

		await act(async () => {
			buttonWithLabel(translate("security.scan.workingTree"))?.click();
		});
		await act(async () => {
			buttonWithLabel(translate("security.enableScanAction"))?.click();
		});

		expect(setSetting).toHaveBeenCalledWith("security.enabled", true);
		expect(securityStart).toHaveBeenCalledWith({ kind: "working_tree" });
	});

	it("scans without asking once the switch is already on", async () => {
		getSecurityDashboard.mockResolvedValue(ok("get_security_dashboard", dashboard({ enabled: true })));
		await mount();

		await act(async () => {
			buttonWithLabel(translate("security.scan.workingTree"))?.click();
		});

		expect(setSetting).not.toHaveBeenCalled();
		expect(securityStart).toHaveBeenCalledWith({ kind: "working_tree" });
	});

	it("handles getSecurityScan rejection cleanly and drops stale scan selections", async () => {
		const scan1 = Promise.withResolvers<RpcResponse>();
		const scan2 = Promise.withResolvers<RpcResponse>();
		const getSecurityScan = vi.fn((id: string) => (id === "scan-1" ? scan1.promise : scan2.promise));
		((window as unknown as Record<string, unknown>).omp as { rpc: Record<string, unknown> }).rpc.getSecurityScan =
			getSecurityScan;
		getSecurityDashboard.mockResolvedValue(
			ok(
				"get_security_dashboard",
				dashboard({
					enabled: true,
					scans: [
						{
							id: "scan-1",
							status: "completed",
							producer: "scanner-1",
							target: { kind: "working_tree", displayName: "Working tree" },
							findingCount: 1,
							createdAt: "2026-01-01T00:00:00Z",
						},
						{
							id: "scan-2",
							status: "completed",
							producer: "scanner-2",
							target: { kind: "repository", displayName: "Repository" },
							findingCount: 0,
							createdAt: "2026-01-02T00:00:00Z",
						},
					],
				}),
			),
		);
		await mount();

		const scanButtons = Array.from(document.body.querySelectorAll("aside button")) as HTMLButtonElement[];
		expect(scanButtons.length).toBeGreaterThanOrEqual(2);

		await act(async () => {
			scanButtons[0]?.click();
			scanButtons[1]?.click();
		});

		scan2.resolve(
			ok("get_security_scan", {
				scan: {
					id: "scan-2",
					status: "completed",
					producer: "scanner-2",
					target: { kind: "repository" },
					findingCount: 0,
					createdAt: "2026-01-02T00:00:00Z",
				},
				findings: [],
			}),
		);
		await act(async () => {
			await Promise.resolve();
		});
		expect(bodyText()).toContain("scanner-2");

		// Late rejection of the superseded first click must not overwrite or throw unhandled.
		scan1.reject(new Error("stale scan failed"));
		await act(async () => {
			await Promise.resolve();
		});
		expect(bodyText()).toContain("scanner-2");
		expect(bodyText()).not.toContain("stale scan failed");
	});
});
