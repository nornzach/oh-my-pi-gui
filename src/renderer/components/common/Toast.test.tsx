/**
 * A toast over a banner hides its buttons at the moment they matter most: Restart
 * after a crash, Show all on a warning. The stack has to start below the banners.
 */
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { ToastStack } from "./Toast";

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

let root: Root | null = null;
const added: Array<{ remove(): void }> = [];

function addBanners(rect: { height: number; bottom: number }): void {
	const banners = document.createElement("div");
	banners.setAttribute("data-toast-clearance", "");
	(banners as unknown as { getBoundingClientRect(): typeof rect }).getBoundingClientRect = () => rect;
	document.body.appendChild(banners);
	added.push(banners);
}

async function stackTop(): Promise<string | null> {
	const host = document.createElement("div");
	document.body.appendChild(host);
	added.push(host);
	useToastStore.getState().push({ message: "Saved" });
	root = createRoot(host as unknown as globalThis.Element);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<ToastStack />
			</I18nProvider>,
		);
	});
	return document.querySelector('[aria-live="polite"]')?.getAttribute("style") ?? null;
}

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	for (const element of added.splice(0)) element.remove();
	useToastStore.setState({ toasts: [] });
	useUiStore.setState({ botsOpen: false, panelVisible: false });
});

describe("ToastStack placement", () => {
	it("keeps its usual place when no banner is showing", async () => {
		addBanners({ height: 0, bottom: 92 });
		expect(await stackTop()).toContain("top:112px");
	});

	it("moves below a banner that reaches past its usual place", async () => {
		addBanners({ height: 80, bottom: 172 });
		expect(await stackTop()).toContain("top:180px");
	});

	it("stays put when a window has no banners at all", async () => {
		expect(await stackTop()).toContain("top:112px");
	});

	it("does not invoke onClick on an already exiting toast", async () => {
		const onClick = vi.fn();
		const host = document.createElement("div");
		document.body.appendChild(host);
		added.push(host);
		const id = useToastStore.getState().push({ message: "Open chat", onClick });
		useToastStore.getState().dismiss(id);
		root = createRoot(host as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ToastStack />
				</I18nProvider>,
			);
		});
		const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Open chat"));
		await act(async () => {
			btn?.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(onClick).not.toHaveBeenCalled();
	});

	it("ignores banners inside an [inert] warm-mounted subtree so hidden workspace chrome does not offset toasts (#140)", async () => {
		const inertWrapper = document.createElement("div");
		inertWrapper.setAttribute("inert", "");
		const hiddenBanner = document.createElement("div");
		hiddenBanner.setAttribute("data-toast-clearance", "");
		(
			hiddenBanner as unknown as { getBoundingClientRect(): { height: number; bottom: number } }
		).getBoundingClientRect = () => ({ height: 120, bottom: 240 });
		inertWrapper.appendChild(hiddenBanner);
		document.body.appendChild(inertWrapper);
		added.push(inertWrapper);

		expect(await stackTop()).toContain("top:112px");
	});

	it("recomputes top and right offsets when toggling botsOpen into and out of Bots mode while a toast is visible", async () => {
		Object.defineProperty(window, "innerWidth", { configurable: true, value: 1400 });
		const codingShell = document.createElement("div");
		const banner = document.createElement("div");
		banner.setAttribute("data-toast-clearance", "");
		(banner as unknown as { getBoundingClientRect(): { height: number; bottom: number } }).getBoundingClientRect =
			() => ({ height: 88, bottom: 188 });
		const browserViewport = document.createElement("div");
		browserViewport.className = "omp-browser-viewport";
		(
			browserViewport as unknown as {
				getBoundingClientRect(): {
					left: number;
					right: number;
					top: number;
					bottom: number;
					width: number;
					height: number;
				};
			}
		).getBoundingClientRect = () => ({
			left: 980,
			right: 1400,
			top: 48,
			bottom: 800,
			width: 420,
			height: 752,
		});
		codingShell.appendChild(banner);
		codingShell.appendChild(browserViewport);
		document.body.appendChild(codingShell);
		added.push(codingShell);

		// Initially in Code mode: toast clears both the banner (top: 196px) and the browser viewport (right: 436px)
		const initialStyle = await stackTop();
		expect(initialStyle).toContain("top:196px");
		expect(initialStyle).toContain("right:436px");

		// Enter Bots mode: codingShell becomes inert and botsOpen flips true -> ToastStack recomputes to default top:112px with no right override
		await act(async () => {
			codingShell.setAttribute("inert", "");
			useUiStore.setState({ botsOpen: true });
		});
		const stackEl = document.querySelector('[aria-live="polite"]') as HTMLElement | null;
		expect(stackEl?.style.top).toBe("112px");
		expect(stackEl?.style.right).toBe("");

		// Exit Bots mode back to Code: inert removed and botsOpen flips false -> ToastStack restores banner & browser clearance
		await act(async () => {
			codingShell.removeAttribute("inert");
			useUiStore.setState({ botsOpen: false });
		});
		expect(stackEl?.style.top).toBe("196px");
		expect(stackEl?.style.right).toBe("436px");
	});
});
