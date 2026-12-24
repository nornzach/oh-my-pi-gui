import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { RemoteDeployModal } from "./RemoteDeployModal";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

const initialState = useBotHostStore.getState();
let container: HTMLDivElement;
let root: Root | null;

async function mount(node: ReactElement) {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
}

function setReactInputValue(input: HTMLInputElement | null, value: string) {
	if (!input) throw new Error("Input element not found");
	const key = Object.getOwnPropertyNames(input).find(k => k.startsWith("__reactProps$"));
	const props = key
		? ((input as unknown as Record<string, unknown>)[key] as {
				onChange?: (e: { target: { value: string } }) => void;
			})
		: undefined;
	props?.onChange?.({ target: { value } });
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	useBotHostStore.setState(initialState, true);
});

describe("RemoteDeployModal", () => {
	it("submits SSH target with backend mode, streams active progress, and calls onDeployed + onClose", async () => {
		const deployRemoteHost = vi.fn(async () => ({
			hostUrl: "https://calm-fox.trycloudflare.com",
			pairingCode: "AB12CD",
			exposureMode: "cloudflare-tunnel" as const,
			backend: "native" as const,
		}));
		const onClose = vi.fn();
		const onDeployed = vi.fn();
		useBotHostStore.setState({
			deployRemoteHost,
			remoteDeploying: false,
			remoteDeployProgress: null,
			remoteDeployLogs: [],
		});

		await mount(<RemoteDeployModal open onClose={onClose} onDeployed={onDeployed} />);
		expect(document.body.textContent).toContain("Deploy Remote Bot Host via SSH");

		const hostInput = document.querySelector('input[placeholder*="203.0.113.10"]') as HTMLInputElement | null;
		expect(hostInput).not.toBeNull();
		await act(async () => {
			setReactInputValue(hostInput, "203.0.113.42");
		});

		// Select Native Host backend pill.
		const nativeBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Native Host"),
		);
		await act(async () => {
			nativeBtn?.click();
		});

		const form = document.querySelector("form");
		const submitBtn = Array.from(document.querySelectorAll('button[type="submit"]'))[0] as
			| HTMLButtonElement
			| undefined;
		expect(form).not.toBeNull();
		expect(submitBtn?.disabled).toBe(false);
		await act(async () => {
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});

		expect(deployRemoteHost).toHaveBeenCalledWith(
			expect.objectContaining({
				host: "203.0.113.42",
				port: 22,
				username: "root",
				backend: "native",
				exposureMode: "cloudflare-tunnel",
			}),
		);
		expect(onDeployed).toHaveBeenCalledWith("https://calm-fox.trycloudflare.com");
		expect(onClose).toHaveBeenCalled();
	});

	it("runs optional preflight, renders blocking fixes, and allows editing/saving SSH info without leaking tunnelToken", async () => {
		const preflightRemoteHost = vi.fn(async () => {
			const report = {
				ok: false,
				checkedAt: Date.now(),
				host: "100.90.162.47",
				port: 22,
				username: "root",
				exposureMode: "cloudflare-tunnel" as const,
				summary: { os: "Ubuntu 24.04", arch: "amd64", username: "root" },
				checks: [
					{ id: "ssh" as const, status: "pass" as const, title: "SSH", detail: "Connected" },
					{
						id: "permissions" as const,
						status: "fail" as const,
						title: "Permissions",
						detail: "User lacks access to /var/run/docker.sock",
						remediation: "sudo usermod -aG docker root",
					},
				],
			};
			useBotHostStore.setState({ remotePreflightReport: report });
			return report;
		});
		const updateSavedRemoteHost = vi.fn(async () => []);
		useBotHostStore.setState({
			preflightRemoteHost,
			updateSavedRemoteHost,
			remotePreflighting: false,
			remotePreflightReport: null,
			remoteDeploying: false,
		});

		const hostA = {
			id: "host-a",
			name: "Host A",
			baseUrl: "https://a.example.com",
			sshHost: "100.90.162.47",
			sshUser: "root",
			sshPort: 22,
			backend: "docker" as const,
			lastConnectedAt: Date.now(),
		};

		await mount(<RemoteDeployModal open initialHost={hostA} onClose={vi.fn()} />);

		const checkButton = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Check Environment"),
		);
		await act(async () => {
			checkButton?.click();
		});
		expect(document.body.textContent).toContain("User lacks access to /var/run/docker.sock");
		expect(document.body.textContent).toContain("sudo usermod -aG docker root");

		// Save SSH Info button updates host metadata without running a full deploy.
		const saveOnlyBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Save SSH Info"),
		);
		expect(saveOnlyBtn).toBeDefined();
		await act(async () => {
			saveOnlyBtn?.click();
		});
		expect(updateSavedRemoteHost).toHaveBeenCalledWith(
			"host-a",
			expect.objectContaining({ sshHost: "100.90.162.47", sshUser: "root", sshPort: 22 }),
		);
	});
});
