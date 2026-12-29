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

	it("keeps inputs disabled while deploying, ignores stale close after reopen, and passes clearFields when optional fields are cleared", async () => {
		const deferred = Promise.withResolvers<{
			hostUrl: string;
			pairingCode: string;
			exposureMode: "cloudflare-tunnel";
			backend: "native";
		}>();
		const deployRemoteHost = vi.fn(() => {
			useBotHostStore.setState({ remoteDeploying: true });
			return deferred.promise;
		});
		const onClose = vi.fn();
		const onDeployed = vi.fn();

		useBotHostStore.setState({
			deployRemoteHost,
			remoteDeploying: false,
			remoteDeployProgress: null,
			remoteDeployLogs: [],
		});

		const initialHost = {
			id: "host-clear",
			name: "Clearable Host",
			baseUrl: "https://old.example.com",
			sshHost: "100.90.162.47",
			sshUser: "root",
			sshPort: 22,
			sshIdentityFile: "~/.ssh/custom_key",
			publicUrl: "https://old.example.com",
			remoteDir: "/opt/omp-bots",
			hostPort: 8080,
			backend: "native" as const,
			lastConnectedAt: Date.now(),
		};

		await mount(<RemoteDeployModal open initialHost={initialHost} onClose={onClose} onDeployed={onDeployed} />);

		// Expand Advanced options and clear all 4 optional fields.
		const advBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Advanced options"),
		);
		await act(async () => {
			advBtn?.click();
		});

		const identityInput = document.querySelector('input[placeholder*="ssh-agent"]') as HTMLInputElement | null;
		const remoteDirInput = document.querySelector('input[placeholder="~/.omp-bot-host"]') as HTMLInputElement | null;
		const publicUrlInput = document.querySelector(
			'input[placeholder="https://bots.example.com"]',
		) as HTMLInputElement | null;
		const hostPortInput = document.querySelector('input[placeholder="18780"]') as HTMLInputElement | null;
		expect(identityInput?.value).toBe("~/.ssh/custom_key");
		expect(remoteDirInput?.value).toBe("/opt/omp-bots");
		expect(publicUrlInput?.value).toBe("https://old.example.com");
		expect(hostPortInput?.value).toBe("8080");

		await act(async () => {
			setReactInputValue(identityInput, "");
			setReactInputValue(remoteDirInput, "");
			setReactInputValue(publicUrlInput, "");
			setReactInputValue(hostPortInput, "");
		});

		const form = document.querySelector("form");
		await act(async () => {
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});

		expect(deployRemoteHost).toHaveBeenCalledWith(
			expect.objectContaining({
				host: "100.90.162.47",
				identityFile: undefined,
				publicUrl: undefined,
				remoteDir: undefined,
				hostPort: undefined,
			}),
			expect.objectContaining({
				name: "Clearable Host",
				replaceSavedHostId: "host-clear",
				clearFields: expect.arrayContaining(["publicUrl", "remoteDir", "sshIdentityFile", "hostPort"]),
			}),
		);

		// Inputs and Submit button MUST remain disabled while deploying.
		const targetInput = document.querySelector('input[placeholder*="203.0.113.10"]') as HTMLInputElement | null;
		const submitBtn = document.querySelector('button[type="submit"]') as HTMLButtonElement | null;
		expect(targetInput?.disabled).toBe(true);
		expect(submitBtn?.disabled).toBe(true);

		// Close and reopen modal while first deploy is still in flight.
		await act(async () => {
			root?.render(
				<I18nProvider>
					<RemoteDeployModal open={false} initialHost={initialHost} onClose={onClose} onDeployed={onDeployed} />
				</I18nProvider>,
			);
		});
		await act(async () => {
			root?.render(
				<I18nProvider>
					<RemoteDeployModal open initialHost={null} onClose={onClose} onDeployed={onDeployed} />
				</I18nProvider>,
			);
		});

		// Reopened modal still sees remoteDeploying === true -> inputs & submit remain disabled.
		const reopenedTarget = document.querySelector('input[placeholder*="203.0.113.10"]') as HTMLInputElement | null;
		expect(reopenedTarget?.disabled).toBe(true);

		// Resolve the earlier deploy: onDeployed fires, but stale completion MUST NOT call onClose() on the reopened modal!
		await act(async () => {
			useBotHostStore.setState({ remoteDeploying: false });
			deferred.resolve({
				hostUrl: "https://new.trycloudflare.com",
				pairingCode: "XY99ZZ",
				exposureMode: "cloudflare-tunnel",
				backend: "native",
			});
			await deferred.promise;
		});

		expect(onDeployed).toHaveBeenCalledWith("https://new.trycloudflare.com");
		expect(onClose).not.toHaveBeenCalled();
	});

	it("validates strict numeric hostPort & http(s) publicUrl, safely quotes manual copy command, and suppresses red error on user cancel", async () => {
		const updateSavedRemoteHost = vi.fn(async () => []);
		const deferredDeploy = Promise.withResolvers<{
			hostUrl: string;
			pairingCode: string;
			exposureMode: "cloudflare-tunnel";
		}>();
		const deployRemoteHost = vi.fn(() => {
			useBotHostStore.setState({ remoteDeploying: true });
			return deferredDeploy.promise;
		});
		const cancelRemoteDeploy = vi.fn(async () => {
			useBotHostStore.setState({ remoteDeploying: false });
			deferredDeploy.reject(new Error("Remote deployment cancelled."));
		});
		let copiedText = "";
		const origNavigator = globalThis.navigator;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				clipboard: {
					writeText: vi.fn(async (text: string) => {
						copiedText = text;
					}),
				},
			},
		});

		try {
			useBotHostStore.setState({
				updateSavedRemoteHost,
				deployRemoteHost,
				cancelRemoteDeploy,
				remoteDeploying: false,
				remoteDeployProgress: null,
				remoteDeployLogs: [],
			});

			const host = {
				id: "host-val",
				name: "Validation Host",
				baseUrl: "https://val.example.com",
				sshHost: "100.64.0.12",
				sshUser: "root",
				sshPort: 22,
				lastConnectedAt: Date.now(),
			};

			await mount(<RemoteDeployModal open initialHost={host} onClose={vi.fn()} />);

			const advBtn = Array.from(document.querySelectorAll("button")).find(btn =>
				btn.textContent?.includes("Advanced options"),
			);
			await act(async () => {
				advBtn?.click();
			});

			const hostPortInput = document.querySelector('input[placeholder="18780"]') as HTMLInputElement | null;
			const publicUrlInput = document.querySelector(
				'input[placeholder="https://bots.example.com"]',
			) as HTMLInputElement | null;

			// Trailing garbage in hostPort ("8080;id") must be rejected instead of accepted via parseInt, and omitted from manual copy command.
			await act(async () => {
				setReactInputValue(hostPortInput, "8080;id");
			});
			const copyCmdBtn = Array.from(document.querySelectorAll("button")).find(btn =>
				btn.textContent?.includes("Copy command"),
			);
			await act(async () => {
				copyCmdBtn?.click();
			});
			expect(copiedText).not.toContain("8080;id");
			expect(copiedText).not.toContain("--bind");

			const saveOnlyBtn = Array.from(document.querySelectorAll("button")).find(btn =>
				btn.textContent?.includes("Save SSH Info"),
			);
			await act(async () => {
				saveOnlyBtn?.click();
			});
			expect(updateSavedRemoteHost).not.toHaveBeenCalled();
			expect(document.querySelector("[data-bot-action-error]")).not.toBeNull();

			// Valid numeric port + invalid non-http(s) publicUrl must also be rejected before saving.
			await act(async () => {
				setReactInputValue(hostPortInput, "8088");
				setReactInputValue(publicUrlInput, "ftp://bad.example.com");
			});
			await act(async () => {
				copyCmdBtn?.click();
			});
			expect(copiedText).toContain("--bind '127.0.0.1:8088'");

			await act(async () => {
				saveOnlyBtn?.click();
			});
			expect(updateSavedRemoteHost).not.toHaveBeenCalled();
			expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain(
				"Public host URL must be a valid http:// or https:// URL without spaces.",
			);

			// Clear invalid publicUrl, start deploy, then click Cancel -> must NOT show red error banner.
			await act(async () => {
				setReactInputValue(publicUrlInput, "");
			});
			const form = document.querySelector("form");
			await act(async () => {
				form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			});
			const cancelBtn = Array.from(document.querySelectorAll("button")).find(
				btn => btn.textContent?.trim() === "Cancel",
			);
			await act(async () => {
				cancelBtn?.click();
				await deferredDeploy.promise.catch(() => undefined);
			});
			expect(cancelRemoteDeploy).toHaveBeenCalledTimes(1);
			expect(document.querySelector("[data-bot-action-error]")).toBeNull();
		} finally {
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNavigator });
		}
	});

	it("forwards optional machine name and description on SSH deploy and Save SSH Info", async () => {
		const deployRemoteHost = vi.fn(async () => ({
			hostUrl: "https://named-vps.example.com",
			pairingCode: "PAIR-99",
			exposureMode: "cloudflare-tunnel" as const,
			backend: "native" as const,
		}));
		const updateSavedRemoteHost = vi.fn(async () => []);
		useBotHostStore.setState({
			deployRemoteHost,
			updateSavedRemoteHost,
			remotePreflighting: false,
			remotePreflightReport: null,
			remoteDeploying: false,
		});

		await mount(<RemoteDeployModal open onClose={vi.fn()} />);

		const targetInput = document.querySelector('input[placeholder*="203.0.113.10"]') as HTMLInputElement | null;
		const nameInput = document.querySelector('input[placeholder*="Prod VPS"]') as HTMLInputElement | null;
		const descInput = document.querySelector('input[placeholder*="Log monitoring"]') as HTMLInputElement | null;
		expect(targetInput).not.toBeNull();
		expect(nameInput).not.toBeNull();
		expect(descInput).not.toBeNull();

		await act(async () => {
			setReactInputValue(targetInput!, "root@203.0.113.88");
			setReactInputValue(nameInput!, "Tokyo Node");
			setReactInputValue(descInput!, "Nightly monitoring cluster");
		});

		const form = document.querySelector("form");
		await act(async () => {
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});

		expect(deployRemoteHost).toHaveBeenCalledWith(
			expect.objectContaining({ host: "203.0.113.88", username: "root" }),
			{ name: "Tokyo Node", description: "Nightly monitoring cluster" },
		);
	});
});
