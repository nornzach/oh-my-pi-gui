import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalSelect } from "../../../shared/approval-prompt";
import type { RpcCommand, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { createTabRpc } from "../../lib/tab-rpc";
import { useToastStore } from "../../stores/toast";
import { useToolsStore } from "../../stores/tools";
import { ApprovalDialog, type ApprovalResponse } from "./ApprovalDialog";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
});
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.focus !== "function") proto.focus = () => {};

let root: Root;
const ompWindow = window as unknown as { omp?: unknown };
const originalOmp = ompWindow.omp;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

function setMockRpc(handler: (command: RpcCommand) => Promise<RpcResponse> | RpcResponse): void {
	const transport = vi.fn(async (command: RpcCommand) => handler(command));
	ompWindow.omp = {
		rpc: createTabRpc(transport),
	};
}

function reactProps(element: unknown): Record<string, (...args: unknown[]) => unknown> {
	const record = element as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
	return (key ? (record[key] as Record<string, (...args: unknown[]) => unknown>) : {}) ?? {};
}

async function mountDialog(request: ApprovalSelect, onRespond: (response: ApprovalResponse) => void): Promise<void> {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<ApprovalDialog onRespond={onRespond} request={request} />
			</I18nProvider>,
		);
	});
	await flush();
}

function findButton(label: string): HTMLButtonElement | undefined {
	return Array.from(document.body.querySelectorAll("button")).find(btn => btn.textContent?.trim() === label) as
		| HTMLButtonElement
		| undefined;
}

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	document.body.innerHTML = "";
	ompWindow.omp = originalOmp;
	useToolsStore.getState().reset();
	useToastStore.setState({ toasts: [] });
});

describe("ApprovalDialog bash pattern rules (#125)", () => {
	it("saves only to global rules (never promoting project rules) and approves immediately", async () => {
		const savedCalls: Array<{ path: string; value: unknown }> = [];
		setMockRpc(command => {
			if (command.type === "get_settings") {
				return {
					type: "response",
					command: "get_settings",
					success: true,
					data: {
						values: {
							"bash.patterns": [
								{ match: "curl *", approval: "allow" },
								{ match: "git status*", approval: "allow" },
							],
							"bash.allowCompoundCommands": false,
							"bash.allowedEnvVars": [],
						},
						provenance: {
							"bash.patterns": {
								layers: ["global", "project"],
								globalValue: [{ match: "git status*", approval: "allow" }],
							},
						},
					},
				};
			}
			if (command.type === "set_setting") {
				savedCalls.push({ path: command.path, value: command.value });
				return {
					type: "response",
					command: "set_setting",
					success: true,
					data: {
						value: [{ match: "curl *", approval: "allow" }, ...(command.value as unknown[])],
						provenance: { layers: ["global", "project"], globalValue: command.value },
					},
				};
			}
			return { type: "response", command: command.type, success: true, data: {} };
		});

		const onRespond = vi.fn();
		const request: ApprovalSelect = {
			type: "extension_ui_request",
			id: "req-single",
			method: "select",
			title: "Allow tool: bash\nCommand: bun test src/foo.test.ts",
			options: ["Approve", "Approve bash for this session", "Deny"],
		};

		await mountDialog(request, onRespond);

		const input = document.body.querySelector("input") as unknown as HTMLInputElement;
		expect(input?.value).toBe("bun test *");

		const alwaysAllow = findButton(translate("approval.bash.alwaysAllow"));
		expect(alwaysAllow).toBeTruthy();
		await act(async () => {
			alwaysAllow?.click();
		});
		await flush();

		// Must NOT include the project layer's `curl *` rule in the global write.
		expect(savedCalls).toEqual([
			{
				path: "bash.patterns",
				value: [
					{ match: "bun test *", approval: "allow" },
					{ match: "git status*", approval: "allow" },
				],
			},
		]);
		expect(onRespond).toHaveBeenCalledWith({ value: "Approve" });
	});

	it("blocks Always allow on critical commands and bare * patterns while keeping Always deny enabled", async () => {
		setMockRpc(command => {
			if (command.type === "get_settings") {
				return {
					type: "response",
					command: "get_settings",
					success: true,
					data: {
						values: { "bash.patterns": [], "bash.allowCompoundCommands": false, "bash.allowedEnvVars": [] },
					},
				};
			}
			return { type: "response", command: command.type, success: true, data: { value: [] } };
		});

		const onRespond = vi.fn();
		await mountDialog(
			{
				type: "extension_ui_request",
				id: "req-critical",
				method: "select",
				title: "Allow tool: bash\nReason: Critical pattern detected\nCommand: rm -rf ./build",
				options: ["Approve", "Deny"],
			},
			onRespond,
		);

		expect(findButton(translate("approval.bash.alwaysAllow"))?.disabled).toBe(true);
		expect(findButton(translate("approval.bash.alwaysDeny"))?.disabled).toBe(false);

		// Also verify typing bare `*` disables Always allow on a normal command.
		await act(async () => root.unmount());
		document.body.innerHTML = "";

		await mountDialog(
			{
				type: "extension_ui_request",
				id: "req-wildcard",
				method: "select",
				title: "Allow tool: bash\nCommand: git status",
				options: ["Approve", "Deny"],
			},
			onRespond,
		);

		const input = document.body.querySelector("input") as unknown as HTMLInputElement;
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, "*");
		await act(async () => {
			reactProps(input).onChange?.({ target: input, currentTarget: input });
		});
		expect(findButton(translate("approval.bash.alwaysAllow"))?.disabled).toBe(true);
		expect(document.body.textContent).toContain(translate("approval.bash.wildcardOnlyHint"));
	});

	it("resolves reused toolCallId to the latest running turn and upgrades Core […Nch elided…] compound prompts", async () => {
		const savedCalls: Array<{ path: string; value: unknown }> = [];
		setMockRpc(command => {
			if (command.type === "get_settings") {
				return {
					type: "response",
					command: "get_settings",
					success: true,
					data: {
						values: {
							"bash.patterns": [{ match: "git status*", approval: "allow" }],
							"bash.allowCompoundCommands": false,
							"bash.allowedEnvVars": [],
						},
						provenance: {
							"bash.patterns": {
								layers: ["global"],
								globalValue: [{ match: "git status*", approval: "allow" }],
							},
						},
					},
				};
			}
			if (command.type === "set_setting") {
				savedCalls.push({ path: command.path, value: command.value });
				return { type: "response", command: "set_setting", success: true, data: { value: command.value } };
			}
			return { type: "response", command: command.type, success: true, data: {} };
		});

		// Simulate provider reusing raw id "bash:0" across two turns: Turn 1 finished, Turn 2 is running.
		useToolsStore.getState().applyEvents([
			{ type: "tool_execution_start", toolCallId: "bash:0", toolName: "bash", args: { command: "rm -rf /old" } },
			{ type: "tool_execution_end", toolCallId: "bash:0", toolName: "bash", result: null, isError: false },
			{
				type: "tool_execution_start",
				toolCallId: "bash:0",
				toolName: "bash",
				args: { command: "git status && bun test packages/gui/src/renderer/lib/bash-patterns.test.ts" },
			},
		]);

		const onRespond = vi.fn();
		await mountDialog(
			{
				type: "extension_ui_request",
				id: "req-compound",
				method: "select",
				toolCallId: "bash:0",
				title: "Allow tool: bash\nCommand:\n  ✓ git status (allowed: git status*)\n  ? bun test packages/gui/src/[…36ch elided…] (requires approval)",
				options: ["Approve", "Deny"],
			},
			onRespond,
		);

		const allowAllUnmatched = findButton(translate("approval.bash.allowAllUnmatched"));
		expect(allowAllUnmatched).toBeTruthy();
		await act(async () => {
			allowAllUnmatched?.click();
		});

		const saveAndApprove = findButton(translate("approval.bash.saveRulesAndApprove", { count: 1 }));
		expect(saveAndApprove).toBeTruthy();
		await act(async () => {
			saveAndApprove?.click();
		});
		await flush();

		expect(savedCalls).toEqual([
			{
				path: "bash.patterns",
				value: [
					{ match: "bun test *", approval: "allow" },
					{ match: "git status*", approval: "allow" },
				],
			},
			{
				path: "bash.allowCompoundCommands",
				value: true,
			},
		]);
		expect(onRespond).toHaveBeenCalledWith({ value: "Approve" });
	});

	it("trusts Core's ? prompt verdict instead of falsely badging a segment as Allowed", async () => {
		setMockRpc(command => {
			if (command.type === "get_settings") {
				return {
					type: "response",
					command: "get_settings",
					success: true,
					data: {
						values: {
							"bash.patterns": [{ match: "git status*", approval: "allow" }],
							"bash.allowCompoundCommands": true,
							"bash.allowedEnvVars": [],
						},
					},
				};
			}
			return { type: "response", command: command.type, success: true, data: {} };
		});

		const onRespond = vi.fn();
		await mountDialog(
			{
				type: "extension_ui_request",
				id: "req-core-verdict",
				method: "select",
				title: "Allow tool: bash\nCommand:\n  ? cd subdir (requires approval)\n  ? git status (requires approval)",
				options: ["Approve", "Deny"],
			},
			onRespond,
		);

		// Neither segment should be badged "Allowed" because Core marked both with `?`.
		expect(document.body.textContent).not.toContain(translate("approval.bash.status.allowed"));
	});

	it("saves a deny rule on a compound segment and denies without enabling allowCompoundCommands", async () => {
		const savedCalls: Array<{ path: string; value: unknown }> = [];
		setMockRpc(command => {
			if (command.type === "get_settings") {
				return {
					type: "response",
					command: "get_settings",
					success: true,
					data: {
						values: {
							"bash.patterns": [],
							"bash.allowCompoundCommands": false,
							"bash.allowedEnvVars": [],
						},
					},
				};
			}
			if (command.type === "set_setting") {
				savedCalls.push({ path: command.path, value: command.value });
				return { type: "response", command: "set_setting", success: true, data: { value: command.value } };
			}
			return { type: "response", command: command.type, success: true, data: {} };
		});

		const onRespond = vi.fn();
		await mountDialog(
			{
				type: "extension_ui_request",
				id: "req-compound-deny",
				method: "select",
				title: "Allow tool: bash\nCommand: git status && rm -rf ./tmp",
				options: ["Approve", "Deny"],
			},
			onRespond,
		);

		const denyChoiceButtons = Array.from(document.body.querySelectorAll("button")).filter(
			btn =>
				btn.textContent?.trim() === translate("settings.editors.approval.deny") &&
				btn.getAttribute("aria-pressed") !== null,
		) as unknown as HTMLButtonElement[];
		expect(denyChoiceButtons).toHaveLength(2);
		await act(async () => {
			denyChoiceButtons[1]?.click();
		});

		const saveAndDeny = findButton(translate("approval.bash.saveRulesAndDeny", { count: 1 }));
		expect(saveAndDeny).toBeTruthy();
		await act(async () => {
			saveAndDeny?.click();
		});
		await flush();

		expect(savedCalls).toEqual([
			{
				path: "bash.patterns",
				value: [{ match: "rm -rf ./tmp", approval: "deny" }],
			},
		]);
		expect(onRespond).toHaveBeenCalledWith({ value: "Deny" });
	});

	it("does not show bash rule controls for non-bash tools", async () => {
		setMockRpc(command => ({ type: "response", command: command.type, success: true, data: {} }));
		const onRespond = vi.fn();
		await mountDialog(
			{
				type: "extension_ui_request",
				id: "req-write",
				method: "select",
				title: "Allow tool: write\nPath: src/index.ts",
				options: ["Approve", "Deny"],
			},
			onRespond,
		);

		expect(findButton(translate("approval.bash.alwaysAllow"))).toBeUndefined();
		expect(document.body.querySelector("input")).toBeNull();
	});

	it("fires onRespond only once when Approve is clicked rapidly twice", async () => {
		setMockRpc(command => ({ type: "response", command: command.type, success: true, data: {} }));
		const onRespond = vi.fn();
		await mountDialog(
			{
				type: "extension_ui_request",
				id: "req-double",
				method: "select",
				title: "Allow tool: write\nPath: src/index.ts",
				options: ["Approve", "Deny"],
			},
			onRespond,
		);

		const approve = findButton(translate("approval.approve"));
		expect(approve).toBeTruthy();
		await act(async () => {
			approve?.click();
			approve?.click();
		});
		expect(onRespond).toHaveBeenCalledTimes(1);
		expect(onRespond).toHaveBeenCalledWith({ value: "Approve" });
	});
});
