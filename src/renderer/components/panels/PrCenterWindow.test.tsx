import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { usePrCenterStore } from "../../stores/pr-center";
import { useUiStore } from "../../stores/ui";
import { PrCenterWindow } from "./PrCenterWindow";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.focus !== "function") proto.focus = () => {};

let container: HTMLElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	usePrCenterStore.getState().reset();
	useUiStore.setState({ prCenterOpen: false });
	vi.restoreAllMocks();
});

describe("PrCenterWindow", () => {
	it("keeps the PR list visible when selecting a PR fails to load its detail", async () => {
		const ok = (data: unknown): RpcResponse => ({ type: "response", command: "test", success: true, data });
		const fail = (error: string): RpcResponse => ({ type: "response", command: "test", success: false, error });
		const prGet = vi.fn(async () => fail("API rate limit exceeded"));
		(window as unknown as Record<string, unknown>).omp = {
			rpc: {
				prRepo: vi.fn(async () => ok({ available: true, repo: "acme/widgets", defaultBranch: "main" })),
				prList: vi.fn(async () =>
					ok([
						{
							number: 11,
							title: "First PR",
							url: "https://github.com/acme/widgets/pull/11",
							isDraft: false,
							authorLogin: "alice",
							headRefName: "feat/one",
							baseRefName: "main",
							additions: 5,
							deletions: 1,
							updatedAt: "2026-08-01T00:00:00Z",
							reviewDecision: null,
							checks: { success: 1, failure: 0, pending: 0 },
						},
						{
							number: 12,
							title: "Second PR",
							url: "https://github.com/acme/widgets/pull/12",
							isDraft: false,
							authorLogin: "bob",
							headRefName: "feat/two",
							baseRefName: "main",
							additions: 3,
							deletions: 2,
							updatedAt: "2026-08-01T00:00:00Z",
							reviewDecision: null,
							checks: { success: 1, failure: 0, pending: 0 },
						},
					]),
				),
				prGet,
			},
		};
		useUiStore.setState({ prCenterOpen: true });

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<PrCenterWindow />
				</I18nProvider>,
			);
		});
		await flush();

		const firstRow = Array.from(document.body.querySelectorAll("button")).find(b =>
			b.textContent?.includes("First PR"),
		);
		expect(firstRow).toBeTruthy();

		await act(async () => {
			firstRow?.click();
		});
		await flush();

		expect(prGet).toHaveBeenCalledWith(11);
		// Error is displayed, AND both PR rows stay visible in the sidebar so the user can pick another PR.
		expect(document.body.textContent).toContain("API rate limit exceeded");
		expect(document.body.textContent).toContain("First PR");
		expect(document.body.textContent).toContain("Second PR");
	});
});
