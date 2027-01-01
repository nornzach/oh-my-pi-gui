import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotViewCard } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { BotViewCardRenderer } from "./BotViewCardRenderer";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function getReactProps(el: Element | null): Record<string, unknown> {
	if (!el) return {};
	const key = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(<I18nProvider>{element}</I18nProvider>);
		await Promise.resolve();
	});
}

async function click(el: Element | null): Promise<void> {
	expect(el).not.toBeNull();
	await act(async () => {
		const props = getReactProps(el) as {
			onClick?: (e: { preventDefault: () => void; stopPropagation: () => void }) => void;
		};
		if (props.onClick) {
			props.onClick({ preventDefault() {}, stopPropagation() {} });
		} else {
			(el as HTMLElement).click();
		}
		await Promise.resolve();
	});
}

afterEach(async () => {
	vi.restoreAllMocks();
	if (root) {
		await act(async () => {
			root?.unmount();
			await Promise.resolve();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
});

describe("BotViewCardRenderer", () => {
	it("renders metrics, table, progress, callout, and connectors cards cleanly", async () => {
		const cards: BotViewCard[] = [
			{
				id: "vc-metrics",
				kind: "metrics",
				title: "Latency KPIs",
				data: {
					items: [
						{ label: "P50", value: "42ms", tone: "success", hint: "target <100ms" },
						{ label: "Errors", value: "3%", tone: "danger" },
					],
				},
			},
			{
				id: "vc-table",
				kind: "table",
				title: "Deployments",
				data: {
					columns: ["Service", "Status"],
					rows: [
						["gateway", "healthy"],
						["worker", "degraded"],
					],
				},
			},
			{
				id: "vc-progress",
				kind: "progress",
				title: "Backfill",
				data: { percent: 145, detail: "Clamped to 100%" },
			},
			{
				id: "vc-callout",
				kind: "callout",
				title: "Heads up",
				data: { tone: "warn", body: "Maintenance window at 02:00 UTC" },
			},
			{
				id: "vc-connectors",
				kind: "connectors",
				title: "Integrations",
				data: { items: [], unavailableReason: "Connector service offline" },
			},
		];

		await mount(
			<div>
				{cards.map(card => (
					<BotViewCardRenderer key={card.id} card={card} hideConnectorOAuthBar />
				))}
			</div>,
		);

		const text = document.body.textContent ?? "";
		expect(text).toContain("Latency KPIs");
		expect(text).toContain("42ms");
		expect(text).toContain("Deployments");
		expect(text).toContain("gateway");
		expect(text).toContain("100%");
		expect(text).toContain("Maintenance window at 02:00 UTC");
		expect(text).toContain("Connector service offline");
	});

	it("renders unknown card kinds as read-only fallback with no interactive confirm buttons", async () => {
		const unknownCard = {
			id: "vc-unknown",
			kind: "custom_widget",
			title: "Future Widget",
			data: { description: "Read-only preview body" },
		} as unknown as BotViewCard;

		await mount(<BotViewCardRenderer card={unknownCard} onAction={vi.fn()} />);

		const fallback = document.querySelector('[data-view-card-unsupported="custom_widget"]');
		expect(fallback).not.toBeNull();
		expect(fallback?.textContent).toContain("Future Widget");
		expect(fallback?.textContent).toContain("Read-only preview body");
		expect(document.querySelectorAll("button").length).toBe(0);
	});

	it("guards against double-submit on options/confirm cards and rolls back when onAction returns false or rejects", async () => {
		const deferred = Promise.withResolvers<boolean>();
		const onAction = vi.fn(() => deferred.promise);

		const optionsCard: BotViewCard = {
			id: "vc-opt-1",
			kind: "options",
			title: "Choose target",
			data: {
				description: "Pick an environment",
				options: [
					{ label: "Staging", value: "env:staging" },
					{ label: "Production", value: "env:prod" },
				],
			},
		};

		await mount(<BotViewCardRenderer card={optionsCard} onAction={onAction} />);
		const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")];
		expect(buttons.length).toBe(2);

		// First click triggers async onAction; immediate second click must be ignored by in-flight guard.
		await click(buttons[0] ?? null);
		await click(buttons[1] ?? null);
		expect(onAction).toHaveBeenCalledTimes(1);
		expect(onAction).toHaveBeenCalledWith("env:staging");
		expect(buttons[0]?.disabled).toBe(true);

		// Returning false unlocks the card cleanly for retry.
		await act(async () => {
			deferred.resolve(false);
			await Promise.resolve();
		});
		expect(document.querySelectorAll<HTMLButtonElement>("button")[0]?.disabled).toBe(false);

		// Confirm card handles dismiss flag + rejection rollback.
		const rejectAction = vi.fn(async () => {
			throw new Error("network down");
		});
		const confirmCard: BotViewCard = {
			id: "vc-confirm-1",
			kind: "confirm",
			title: "Restart cluster?",
			data: {
				confirmLabel: "Restart",
				confirmValue: "do_restart",
				cancelLabel: "Skip",
				cancelValue: "skip_restart",
			},
		};
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotViewCardRenderer card={confirmCard} onAction={rejectAction} />
				</I18nProvider>,
			);
			await Promise.resolve();
		});
		const cancelBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			b => b.textContent?.trim() === "Skip",
		);
		await click(cancelBtn ?? null);
		expect(rejectAction).toHaveBeenCalledWith("skip_restart", { dismissed: true });
		// Rejected action rolls back settled state so buttons remain usable.
		expect([...document.querySelectorAll<HTMLButtonElement>("button")].every(btn => !btn.disabled)).toBe(true);
	});

	it("renders untrusted HTML/script strings as escaped text with zero DOM XSS injection", async () => {
		const payload = `<script>window.__xss=1</script><img src=x onerror="window.__xss=2">`;
		const xssCard: BotViewCard = {
			id: "vc-xss",
			kind: "table",
			title: payload,
			data: {
				columns: [payload],
				rows: [[payload]],
			},
		};

		await mount(<BotViewCardRenderer card={xssCard} />);

		expect(document.querySelector("script")).toBeNull();
		expect(document.querySelector("img")).toBeNull();
		expect(document.body.textContent).toContain("<script>window.__xss=1</script>");
	});
});
