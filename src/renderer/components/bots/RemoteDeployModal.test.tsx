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
	it("submits SSH config, streams progress, and calls onDeployed + onClose", async () => {
		const deployRemoteHost = vi.fn(async () => ({
			hostUrl: "https://calm-fox.trycloudflare.com",
			pairingCode: "AB12CD",
			exposureMode: "cloudflare-tunnel" as const,
		}));
		const onClose = vi.fn();
		const onDeployed = vi.fn();
		useBotHostStore.setState({
			deployRemoteHost,
			remoteDeploying: false,
			remoteDeployProgress: { phase: "pulling-images", message: "Pulling images", percent: 65, timestamp: 1 },
			remoteDeployLogs: ["Checking Docker…", "Pulling images"],
		});

		await mount(<RemoteDeployModal open onClose={onClose} onDeployed={onDeployed} />);
		expect(document.body.textContent).toContain("Deploy Remote Bot Host via SSH");
		expect(document.body.textContent).toContain("Pulling images");

		const hostInput = document.querySelector('input[placeholder*="203.0.113.10"]') as HTMLInputElement | null;
		expect(hostInput).not.toBeNull();
		const hostPropsKey = Object.getOwnPropertyNames(hostInput).find(k => k.startsWith("__reactProps$"));
		const hostProps = hostPropsKey
			? ((hostInput as unknown as Record<string, unknown>)[hostPropsKey] as {
					onChange?: (e: { target: { value: string } }) => void;
				})
			: undefined;
		await act(async () => {
			hostProps?.onChange?.({ target: { value: "203.0.113.42" } });
		});

		const form = document.querySelector("form") as HTMLFormElement | null;
		const formPropsKey = form ? Object.getOwnPropertyNames(form).find(k => k.startsWith("__reactProps$")) : undefined;
		const formProps =
			form && formPropsKey
				? ((form as unknown as Record<string, unknown>)[formPropsKey] as {
						onSubmit?: (e: { preventDefault: () => void }) => void;
					})
				: undefined;
		await act(async () => {
			formProps?.onSubmit?.({ preventDefault: () => {} });
		});

		expect(deployRemoteHost).toHaveBeenCalledWith(
			expect.objectContaining({
				host: "203.0.113.42",
				port: 22,
				username: "root",
				exposureMode: "cloudflare-tunnel",
			}),
		);
		expect(onDeployed).toHaveBeenCalledWith("https://calm-fox.trycloudflare.com");
		expect(onClose).toHaveBeenCalled();
	});

	it("runs environment preflight, renders blocking fixes, and prevents deploy while blocked", async () => {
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
		const deployRemoteHost = vi.fn();
		useBotHostStore.setState({
			preflightRemoteHost,
			deployRemoteHost,
			remotePreflighting: false,
			remotePreflightReport: null,
			remoteDeploying: false,
		});

		await mount(<RemoteDeployModal open onClose={vi.fn()} />);

		const hostInput = document.querySelector('input[placeholder*="203.0.113.10"]') as HTMLInputElement | null;
		const hostPropsKey = hostInput
			? Object.getOwnPropertyNames(hostInput).find(k => k.startsWith("__reactProps$"))
			: undefined;
		const hostProps =
			hostInput && hostPropsKey
				? ((hostInput as unknown as Record<string, unknown>)[hostPropsKey] as {
						onChange?: (e: { target: { value: string } }) => void;
					})
				: undefined;
		await act(async () => {
			hostProps?.onChange?.({ target: { value: "100.90.162.47" } });
		});

		const checkButton = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Check Environment"),
		);
		expect(checkButton).toBeDefined();
		await act(async () => {
			checkButton?.click();
		});

		expect(preflightRemoteHost).toHaveBeenCalledWith(
			expect.objectContaining({ host: "100.90.162.47", port: 22, username: "root" }),
		);
		expect(document.body.textContent).toContain("User lacks access to /var/run/docker.sock");
		expect(document.body.textContent).toContain("sudo usermod -aG docker root");

		const submitButton = Array.from(document.querySelectorAll('button[type="submit"]'))[0] as
			| HTMLButtonElement
			| undefined;
		expect(submitButton?.disabled).toBe(true);
		expect(deployRemoteHost).not.toHaveBeenCalled();
	});
});
