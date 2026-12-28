import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotBriefing,
	BotDeferredApproval,
	BotHumanRequest,
	BotProfile,
	BotRoutine,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import {
	BotInlineBriefingMessage,
	BotInlineDeferredApprovalCard,
	BotInlineHumanRequestCard,
} from "./BotInlineExecutiveCard";
import { RoutinesPanel } from "./RoutinesPanel";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
	cb(0);
	return 1;
};
globals.cancelAnimationFrame = () => {};

const initialBotState = useBotHostStore.getState();
let container: HTMLDivElement | null = null;
let root: Root | null = null;

const CHIEF_BOT: BotProfile = {
	id: "chief-1",
	name: "Chief",
	avatar: "CH",
	avatarShape: "shield",
	avatarColor: "#4F7DF3",
	instructions: "Chief internal constitution",
	model: "",
	engine: "omp",
	status: "ready",
	isMain: true,
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_000_000,
};

function makeBriefing(overrides: Partial<BotBriefing> = {}): BotBriefing {
	return {
		id: "bf-inline-1",
		botId: CHIEF_BOT.id,
		tier: "proactive",
		title: "Upstream PR Watch",
		summary: "PR #128 landed with streaming perf gains.",
		bodyMd: "Checked upstream commits and benchmarked **38% faster** token flush.",
		topicTags: ["perf"],
		deliveredAt: Date.now() - 10_000,
		readAt: null,
		rating: 0,
		createdAt: Date.now() - 10_000,
		...overrides,
	};
}

function makeDeferred(overrides: Partial<BotDeferredApproval> = {}): BotDeferredApproval {
	return {
		id: "def-inline-1",
		botId: CHIEF_BOT.id,
		title: "Publish comment on PR #128",
		actionSummary: "Post benchmark summary to GitHub PR #128",
		toolName: "gh_comment",
		argsJson: '{"pr":128}',
		riskCategory: "external_write",
		tainted: false,
		status: "pending",
		createdAt: Date.now() - 5_000,
		...overrides,
	};
}

function makeHumanRequest(overrides: Partial<BotHumanRequest> = {}): BotHumanRequest {
	return {
		id: "hr-inline-1",
		botId: CHIEF_BOT.id,
		kind: "secret",
		title: "Provide GitHub token for release automation",
		reason: "Need a fine-grained token to read workflow artifacts.",
		minimalScope: "actions:read",
		estimatedCost: "$0 / free tier",
		alternativesTried: ["Tried unauthenticated API (rate-limited)", "Checked local gh CLI auth (not logged in)"],
		secretKeyName: "GITHUB_TOKEN",
		actionUrl: "https://github.com/settings/tokens",
		status: "pending",
		createdAt: Date.now() - 3_000,
		...overrides,
	};
}

async function typeInto(element: HTMLInputElement | null, value: string): Promise<void> {
	if (!element) throw new Error("Expected input element");
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
	descriptor?.set?.call(element, value);
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	await act(async () => props?.onChange?.({ target: element, currentTarget: element }));
}

async function mount(node: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
}

async function rerender(node: ReactElement): Promise<void> {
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
	container = null;
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	vi.restoreAllMocks();
});

describe("BotInlineBriefingMessage", () => {
	it("renders naturally as an assistant message, toggles sandboxed HTML preview, rates, and quotes into composer", async () => {
		const markBriefingRead = vi.fn(async () => null);
		const rateBriefing = vi.fn(async () => null);
		const recordBriefingSignal = vi.fn(async () => null);
		const onQuote = vi.fn();
		const onMarkRead = vi.fn();

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			markBriefingRead,
			rateBriefing,
			recordBriefingSignal,
		});

		const briefing = makeBriefing({
			artifactHtml: "<html><body><h1>Interactive Chart</h1></body></html>",
		});

		await mount(
			<BotInlineBriefingMessage briefing={briefing} bot={CHIEF_BOT} onQuote={onQuote} onMarkRead={onMarkRead} />,
		);

		const card = document.querySelector('[data-bot-briefing-id="bf-inline-1"]');
		expect(card).not.toBeNull();
		expect(card?.textContent).toContain("Chief");
		expect(card?.textContent).toContain("Upstream PR Watch");
		expect(card?.textContent).toContain("38% faster");
		// No robotic Pulse Briefings badge spam
		expect(card?.textContent).not.toContain("Pulse Briefings");

		// Expand inline interactive visual -> sandboxed iframe renders and marks read
		expect(document.querySelector('[data-briefing-artifact-frame="bf-inline-1"]')).toBeNull();
		const toggleVisual = document.querySelector<HTMLButtonElement>('[data-briefing-artifact-toggle="bf-inline-1"]');
		expect(toggleVisual).not.toBeNull();
		await act(async () => {
			toggleVisual?.click();
		});
		const iframe = document.querySelector<HTMLIFrameElement>('[data-briefing-artifact-frame="bf-inline-1"]');
		expect(iframe).not.toBeNull();
		expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
		expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
		expect(iframe?.getAttribute("sandbox")).not.toContain("allow-top-navigation");
		expect(iframe?.getAttribute("sandbox")).not.toContain("allow-popups");
		expect(iframe?.getAttribute("srcDoc") ?? iframe?.srcdoc).toContain("Interactive Chart");
		expect(markBriefingRead).toHaveBeenCalledWith("bf-inline-1");
		expect(onMarkRead).toHaveBeenCalledWith("bf-inline-1");

		// Collapse interactive visual
		await act(async () => {
			toggleVisual?.click();
		});
		expect(document.querySelector('[data-briefing-artifact-frame="bf-inline-1"]')).toBeNull();

		// Thumbs up / thumbs down calls rateBriefing
		const thumbsUp = document.querySelector<HTMLButtonElement>('[data-briefing-rate-up="bf-inline-1"]');
		await act(async () => {
			thumbsUp?.click();
		});
		expect(rateBriefing).toHaveBeenCalledWith("bf-inline-1", 1);

		// Reply / follow up triggers replied signal + onQuote blockquote
		const replyBtn = document.querySelector<HTMLButtonElement>('[data-briefing-quote-btn="bf-inline-1"]');
		await act(async () => {
			replyBtn?.click();
		});
		expect(recordBriefingSignal).toHaveBeenCalledWith("bf-inline-1", "replied");
		expect(onQuote).toHaveBeenCalledWith(expect.stringContaining("> Upstream PR Watch"));
	});

	it("handles speculative prototype Merge / Discard actions, inline errors, and resolved pills", async () => {
		const mergeSpeculativeBranch = vi
			.fn()
			.mockResolvedValueOnce({ ok: false, error: "Rebase conflict in src/app.ts" })
			.mockResolvedValueOnce({ ok: true, message: "Merged" });
		const discardSpeculativeBranch = vi.fn(async () => ({ ok: true, message: "Discarded" }));
		const markBriefingRead = vi.fn(async () => null);

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			markBriefingRead,
			mergeSpeculativeBranch,
			discardSpeculativeBranch,
		});

		const activeSpec = makeBriefing({
			id: "bf-spec-1",
			speculativeBranch: "bot/spec-perf-fix",
			speculativeTestsPassed: true,
			speculativeDiffSummary: "Optimized batch queue in 2 files (+18 / -9)",
		});

		await mount(<BotInlineBriefingMessage briefing={activeSpec} bot={CHIEF_BOT} />);

		expect(document.querySelector('[data-briefing-speculative="bf-spec-1"]')?.textContent).toContain(
			"bot/spec-perf-fix",
		);
		expect(document.querySelector('[data-briefing-tests-pill="passed"]')).not.toBeNull();
		expect(document.body.textContent).toContain("Optimized batch queue");

		// First merge returns ok: false -> inline error banner displays
		const mergeBtn = document.querySelector<HTMLButtonElement>('[data-briefing-merge="bf-spec-1"]');
		await act(async () => {
			mergeBtn?.click();
		});
		expect(mergeSpeculativeBranch).toHaveBeenCalledWith("bf-spec-1");
		expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain("Rebase conflict in src/app.ts");

		// Discard works cleanly
		const discardBtn = document.querySelector<HTMLButtonElement>('[data-briefing-discard="bf-spec-1"]');
		await act(async () => {
			discardBtn?.click();
		});
		expect(discardSpeculativeBranch).toHaveBeenCalledWith("bf-spec-1");

		// Once resolved as merged -> shows quiet Merged pill and hides active action card
		await rerender(
			<BotInlineBriefingMessage
				briefing={makeBriefing({
					id: "bf-spec-1",
					speculativeBranch: null,
					speculativeResolution: "merged",
				})}
				bot={CHIEF_BOT}
			/>,
		);
		expect(document.querySelector('[data-briefing-speculative="bf-spec-1"]')).toBeNull();
		expect(document.querySelector('[data-briefing-speculative-resolved="merged"]')?.textContent).toContain(
			"Merged to main",
		);

		// Once resolved as discarded -> shows quiet Discarded pill
		await rerender(
			<BotInlineBriefingMessage
				briefing={makeBriefing({
					id: "bf-spec-1",
					speculativeBranch: null,
					speculativeResolution: "discarded",
				})}
				bot={CHIEF_BOT}
			/>,
		);
		expect(document.querySelector('[data-briefing-speculative-resolved="discarded"]')?.textContent).toContain(
			"Discarded",
		);
	});

	it("generates inline voice audio player and surfaces clean inline error if audio is unavailable", async () => {
		const generateBriefingAudio = vi
			.fn()
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce(
				makeBriefing({ id: "bf-audio-1", audioBase64: "UklGRg==", audioMimeType: "audio/wav" }),
			);
		const markBriefingRead = vi.fn(async () => null);

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			markBriefingRead,
			generateBriefingAudio,
		});

		const baseBriefing = makeBriefing({ id: "bf-audio-1" });
		await mount(<BotInlineBriefingMessage briefing={baseBriefing} bot={CHIEF_BOT} />);

		const audioBtn = document.querySelector<HTMLButtonElement>('[data-briefing-audio-btn="bf-audio-1"]');
		expect(audioBtn).not.toBeNull();

		// Unavailable response shows inline error
		await act(async () => {
			audioBtn?.click();
		});
		expect(generateBriefingAudio).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain(
			"Voice playback is currently unavailable.",
		);

		// Available audio renders <audio controls>
		await act(async () => {
			audioBtn?.click();
		});
		await rerender(
			<BotInlineBriefingMessage
				briefing={makeBriefing({ id: "bf-audio-1", audioBase64: "UklGRg==", audioMimeType: "audio/wav" })}
				bot={CHIEF_BOT}
			/>,
		);
		const audioEl = document.querySelector<HTMLAudioElement>('[data-briefing-audio-player="bf-audio-1"] audio');
		expect(audioEl).not.toBeNull();
		expect(audioEl?.getAttribute("src")).toBe("data:audio/wav;base64,UklGRg==");
	});
});

describe("BotInlineDeferredApprovalCard", () => {
	it("approves, skips, displays taint note only when tainted, and surfaces inline execution error", async () => {
		const resolveDeferredApproval = vi
			.fn()
			.mockRejectedValueOnce(new Error("GitHub token expired"))
			.mockResolvedValueOnce({ ...makeDeferred(), status: "approved" })
			.mockResolvedValueOnce({ ...makeDeferred(), status: "rejected" });

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			resolveDeferredApproval,
		});

		const cleanItem = makeDeferred({ speculativeBranch: "bot/spec-comment" });
		await mount(<BotInlineDeferredApprovalCard item={cleanItem} />);

		expect(document.querySelector('[data-inline-deferred-approval="def-inline-1"]')).not.toBeNull();
		expect(document.querySelector('[data-deferred-branch="bot/spec-comment"]')).not.toBeNull();
		expect(document.querySelector('[data-deferred-taint-note="def-inline-1"]')).toBeNull();

		// First approve rejects -> displays inline error banner
		const approveBtn = document.querySelector<HTMLButtonElement>('[data-deferred-approve="def-inline-1"]');
		await act(async () => {
			approveBtn?.click();
		});
		expect(resolveDeferredApproval).toHaveBeenCalledWith("def-inline-1", true, undefined, "approved");
		expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain("GitHub token expired");

		// Second approve succeeds
		await act(async () => {
			approveBtn?.click();
		});
		expect(resolveDeferredApproval).toHaveBeenLastCalledWith("def-inline-1", true, undefined, "approved");

		// Tainted item renders subtle warning note, and Not now calls rejected
		await rerender(
			<BotInlineDeferredApprovalCard item={makeDeferred({ tainted: true, provenance: "github_issue_comment" })} />,
		);
		expect(document.querySelector('[data-deferred-taint-note="def-inline-1"]')?.textContent).toContain(
			"github_issue_comment",
		);
		const skipBtn = document.querySelector<HTMLButtonElement>('[data-deferred-reject="def-inline-1"]');
		await act(async () => {
			skipBtn?.click();
		});
		expect(resolveDeferredApproval).toHaveBeenLastCalledWith("def-inline-1", false, undefined, "rejected");

		// Resolved item renders nothing
		await rerender(<BotInlineDeferredApprovalCard item={makeDeferred({ status: "approved" })} />);
		expect(document.querySelector('[data-inline-deferred-approval="def-inline-1"]')).toBeNull();
	});
});

describe("BotInlineHumanRequestCard", () => {
	it("handles encrypted secret input, clears secret immediately on error and success, validates actionUrl, and expands alternativesTried", async () => {
		const fulfillHumanRequest = vi
			.fn()
			.mockRejectedValueOnce(new Error("Vault locked"))
			.mockResolvedValueOnce({ ...makeHumanRequest(), status: "fulfilled" });
		const declineHumanRequest = vi.fn(async () => ({ ...makeHumanRequest(), status: "declined" as const }));
		const openExternal = vi.fn();
		const prevOmp = (window as unknown as { omp?: unknown }).omp;
		Object.defineProperty(window, "omp", {
			configurable: true,
			value: { shell: { openExternal } },
		});

		try {
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				fulfillHumanRequest,
				declineHumanRequest,
			});

			await mount(<BotInlineHumanRequestCard item={makeHumanRequest()} />);

			const card = document.querySelector('[data-inline-human-request="hr-inline-1"]');
			expect(card).not.toBeNull();
			expect(card?.getAttribute("data-human-request-kind")).toBe("secret");
			expect(card?.textContent).toContain("Provide GitHub token for release automation");
			expect(card?.textContent).toContain("GITHUB_TOKEN");
			expect(card?.textContent).toContain("Encrypted in your local key vault");
			expect(document.querySelector('[data-human-request-scope="hr-inline-1"]')?.textContent).toContain(
				"actions:read",
			);
			expect(document.querySelector('[data-human-request-cost="hr-inline-1"]')?.textContent).toContain(
				"$0 / free tier",
			);

			// Alternatives tried starts collapsed and expands on click
			expect(document.querySelector('[data-human-request-alternatives-list="hr-inline-1"]')).toBeNull();
			const altToggle = document.querySelector<HTMLButtonElement>(
				'[data-human-request-alternatives-toggle="hr-inline-1"]',
			);
			await act(async () => {
				altToggle?.click();
			});
			expect(document.querySelector('[data-human-request-alternatives-list="hr-inline-1"]')?.textContent).toContain(
				"Tried unauthenticated API",
			);

			// Safe https actionUrl opens externally via shell.openExternal
			const openUrlBtn = document.querySelector<HTMLButtonElement>('[data-human-request-open-url="hr-inline-1"]');
			expect(openUrlBtn).not.toBeNull();
			await act(async () => {
				openUrlBtn?.click();
			});
			expect(openExternal).toHaveBeenCalledWith("https://github.com/settings/tokens");

			// Secret input uses password masking + autoComplete="off" + spellCheck={false}; button disabled while empty
			const secretInput = document.querySelector<HTMLInputElement>(
				'[data-human-request-secret-input="hr-inline-1"]',
			);
			const submitBtn = document.querySelector<HTMLButtonElement>('[data-human-request-fulfill="hr-inline-1"]');
			expect(secretInput?.type).toBe("password");
			expect(secretInput?.getAttribute("autocomplete") ?? secretInput?.getAttribute("autoComplete")).toBe("off");
			expect(secretInput?.getAttribute("spellcheck") ?? secretInput?.getAttribute("spellCheck")).toBe("false");
			expect(submitBtn?.disabled).toBe(true);

			// Typing secret enables submit; failed fulfillment displays inline error AND still scrubs secret input immediately
			await typeInto(secretInput, "ghp_super_secret_123");
			expect(submitBtn?.disabled).toBe(false);
			await act(async () => {
				submitBtn?.click();
			});
			expect(fulfillHumanRequest).toHaveBeenCalledWith("hr-inline-1", { secretValue: "ghp_super_secret_123" });
			expect(secretInput?.value).toBe("");
			expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain("Vault locked");

			// Second attempt succeeds and clears input
			await typeInto(secretInput, "ghp_second_secret_456");
			await act(async () => {
				submitBtn?.click();
			});
			expect(fulfillHumanRequest).toHaveBeenLastCalledWith("hr-inline-1", {
				secretValue: "ghp_second_secret_456",
			});
			expect(secretInput?.value).toBe("");

			// Unsafe javascript: actionUrl MUST NOT render an open-link button
			await rerender(<BotInlineHumanRequestCard item={makeHumanRequest({ actionUrl: "javascript:alert(1)" })} />);
			expect(document.querySelector('[data-human-request-open-url="hr-inline-1"]')).toBeNull();
		} finally {
			Object.defineProperty(window, "omp", { configurable: true, value: prevOmp });
		}
	});

	it("supports non-secret kinds with optional note, Done & continue, Decline, and hides resolved cards", async () => {
		const fulfillHumanRequest = vi.fn(async () => ({
			...makeHumanRequest({ kind: "account_login" }),
			status: "fulfilled" as const,
		}));
		const declineHumanRequest = vi.fn(async () => ({
			...makeHumanRequest({ kind: "account_login" }),
			status: "declined" as const,
		}));

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			fulfillHumanRequest,
			declineHumanRequest,
		});

		const loginItem = makeHumanRequest({
			id: "hr-login-1",
			kind: "account_login",
			title: "Sign in to Stripe dashboard",
			reason: "SSO requires interactive WebAuthn confirmation.",
			secretKeyName: null,
			minimalScope: null,
			estimatedCost: null,
			alternativesTried: [],
			actionUrl: "https://dashboard.stripe.com/login",
		});

		await mount(<BotInlineHumanRequestCard item={loginItem} />);

		expect(document.querySelector('[data-human-request-secret-input="hr-login-1"]')).toBeNull();
		const noteInput = document.querySelector<HTMLInputElement>('[data-human-request-note-input="hr-login-1"]');
		const doneBtn = document.querySelector<HTMLButtonElement>('[data-human-request-fulfill="hr-login-1"]');
		const declineBtn = document.querySelector<HTMLButtonElement>('[data-human-request-decline="hr-login-1"]');
		expect(noteInput).not.toBeNull();
		expect(doneBtn?.disabled).toBe(false);
		expect(doneBtn?.textContent).toContain("Done, continue");

		await typeInto(noteInput, "Signed in with work account");
		await act(async () => {
			doneBtn?.click();
		});
		expect(fulfillHumanRequest).toHaveBeenCalledWith("hr-login-1", { note: "Signed in with work account" });

		await typeInto(noteInput, "Skip for today");
		await act(async () => {
			declineBtn?.click();
		});
		expect(declineHumanRequest).toHaveBeenCalledWith("hr-login-1", "Skip for today");

		// Resolved card renders nothing
		await rerender(<BotInlineHumanRequestCard item={{ ...loginItem, status: "fulfilled" }} />);
		expect(document.querySelector('[data-inline-human-request="hr-login-1"]')).toBeNull();
	});

	it("disables secret input & submit with warning banner when secretKeyName is missing while keeping Decline enabled (P1-13)", async () => {
		const fulfillHumanRequest = vi.fn(async () => null);
		const declineHumanRequest = vi.fn(async () => ({
			...makeHumanRequest({ secretKeyName: "   " }),
			status: "declined" as const,
		}));

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			fulfillHumanRequest,
			declineHumanRequest,
		});

		const brokenSecret = makeHumanRequest({
			id: "hr-missing-key",
			kind: "secret",
			secretKeyName: "   ",
		});

		await mount(<BotInlineHumanRequestCard item={brokenSecret} />);

		const secretInput = document.querySelector<HTMLInputElement>(
			'[data-human-request-secret-input="hr-missing-key"]',
		);
		const submitBtn = document.querySelector<HTMLButtonElement>('[data-human-request-fulfill="hr-missing-key"]');
		const declineBtn = document.querySelector<HTMLButtonElement>('[data-human-request-decline="hr-missing-key"]');
		const warning = document.querySelector('[data-human-request-missing-secret-key="hr-missing-key"]');

		expect(secretInput?.disabled).toBe(true);
		expect(submitBtn?.disabled).toBe(true);
		expect(declineBtn?.disabled).toBe(false);
		expect(warning?.textContent).toContain("missing a secret key name");

		// Even attempting to click submit must never call fulfillHumanRequest
		await act(async () => {
			submitBtn?.click();
		});
		expect(fulfillHumanRequest).not.toHaveBeenCalled();

		// Decline remains usable
		await act(async () => {
			declineBtn?.click();
		});
		expect(declineHumanRequest).toHaveBeenCalledWith("hr-missing-key", undefined);
	});

	it("scrubs partially typed secret value when workspaceActive switches to false (P1-13) and displays sourceBotName attribution badge (P2-15)", async () => {
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
		});

		const secretReq = makeHumanRequest({ id: "hr-scrub-1" });
		await mount(<BotInlineHumanRequestCard item={secretReq} sourceBotName="Researcher" workspaceActive />);

		expect(document.querySelector('[data-inline-card-source-bot="Researcher"]')?.textContent).toBe("From Researcher");

		const secretInput = document.querySelector<HTMLInputElement>('[data-human-request-secret-input="hr-scrub-1"]');
		await typeInto(secretInput, "ghp_partial_unsubmitted");
		expect(secretInput?.value).toBe("ghp_partial_unsubmitted");

		// Switching away from Bots (warm-mounted hidden state) scrubs the partially typed secret
		await rerender(<BotInlineHumanRequestCard item={secretReq} sourceBotName="Researcher" workspaceActive={false} />);
		expect(secretInput?.value).toBe("");

		// Returning to Bots stays scrubbed
		await rerender(<BotInlineHumanRequestCard item={secretReq} sourceBotName="Researcher" workspaceActive />);
		expect(secretInput?.value).toBe("");

		// Deferred approval card also displays sourceBotName badge when provided
		await rerender(<BotInlineDeferredApprovalCard item={makeDeferred()} sourceBotName="Ops" />);
		expect(document.querySelector('[data-inline-card-source-bot="Ops"]')?.textContent).toBe("From Ops");

		// Omitting sourceBotName omits the attribution badge
		await rerender(<BotInlineDeferredApprovalCard item={makeDeferred()} />);
		expect(document.querySelector("[data-inline-card-source-bot]")).toBeNull();
	});
});

describe("RoutinesPanel subconscious track hiding", () => {
	it("hides internal T1-T4 subconscious tracks while keeping user and custom routines visible", async () => {
		const routines: BotRoutine[] = [
			{
				id: "rt-heartbeat",
				botId: CHIEF_BOT.id,
				name: "Internal Heartbeat",
				prompt: "T1",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: 1000 },
				enabled: true,
				nextRunAt: Date.now() + 60_000,
				track: "heartbeat",
				createdAt: 1000,
				updatedAt: 1000,
			},
			{
				id: "rt-sleep",
				botId: CHIEF_BOT.id,
				name: "Internal Sleep Dream",
				prompt: "T2",
				schedule: { kind: "interval", everyMs: 21_600_000, anchor: 1000 },
				enabled: true,
				nextRunAt: Date.now() + 60_000,
				track: "sleep_dream",
				createdAt: 1000,
				updatedAt: 1000,
			},
			{
				id: "rt-proactive",
				botId: CHIEF_BOT.id,
				name: "Internal Proactive Exec",
				prompt: "T3",
				schedule: { kind: "interval", everyMs: 14_400_000, anchor: 1000 },
				enabled: true,
				nextRunAt: Date.now() + 60_000,
				track: "proactive_exec",
				createdAt: 1000,
				updatedAt: 1000,
			},
			{
				id: "rt-weekly",
				botId: CHIEF_BOT.id,
				name: "Internal Weekly Evolution",
				prompt: "T4",
				schedule: { kind: "cron", expr: "0 9 * * 1", tz: "UTC" },
				enabled: true,
				nextRunAt: Date.now() + 60_000,
				track: "weekly_evolution",
				createdAt: 1000,
				updatedAt: 1000,
			},
			{
				id: "rt-custom",
				botId: CHIEF_BOT.id,
				name: "Custom Standup Digest",
				prompt: "Summarize PRs",
				schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "UTC" },
				enabled: true,
				nextRunAt: Date.now() + 60_000,
				track: "custom",
				createdAt: 1000,
				updatedAt: 1000,
			},
			{
				id: "rt-user",
				botId: CHIEF_BOT.id,
				name: "User Release Check",
				prompt: "Check tags",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: 1000 },
				enabled: true,
				nextRunAt: Date.now() + 60_000,
				createdAt: 1000,
				updatedAt: 1000,
			},
		];

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			routines,
			runs: [],
			listFileWatches: vi.fn(async () => []),
		});

		await mount(<RoutinesPanel bot={CHIEF_BOT} />);

		expect(document.body.textContent).toContain("Custom Standup Digest");
		expect(document.body.textContent).toContain("User Release Check");
		expect(document.body.textContent).not.toContain("Internal Heartbeat");
		expect(document.body.textContent).not.toContain("Internal Sleep Dream");
		expect(document.body.textContent).not.toContain("Internal Proactive Exec");
		expect(document.body.textContent).not.toContain("Internal Weekly Evolution");
	});
});
