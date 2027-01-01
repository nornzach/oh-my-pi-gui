import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotEvent } from "../bot-protocol";
import { ConnectorOAuthTracker, type ConnectorOAuthUiResponse } from "./connector-oauth";

interface FakeTransport {
	name: string;
}

function createHarness() {
	const events: BotEvent[] = [];
	const responses: Array<{ transport: FakeTransport; response: ConnectorOAuthUiResponse }> = [];
	const openedUrls: Array<{ botId: string; url: string }> = [];
	const cancelReauth = vi.fn(
		async (_botId: string, _connectorId: string, _transports: ReadonlySet<FakeTransport>) => {},
	);
	const tracker = new ConnectorOAuthTracker<FakeTransport>({
		sendUiResponse: (transport, response) => {
			responses.push({ transport, response });
		},
		emit: event => {
			events.push(event);
		},
		openUrl: (botId, url) => {
			openedUrls.push({ botId, url });
		},
		cancelReauth,
	});
	return { tracker, events, responses, openedUrls, cancelReauth };
}

describe("ConnectorOAuthTracker", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("isolates colliding request IDs across bots and transports for open_url, input, submit, and cancel", () => {
		const { tracker, events, responses } = createHarness();
		const transportA: FakeTransport = { name: "sidecar-a" };
		const transportB: FakeTransport = { name: "sidecar-b" };

		tracker.handleExtensionUi("bot-a", transportA, {
			type: "extension_ui_request",
			id: "open-1",
			method: "open_url",
			url: "https://auth.example.com/bot-a",
		});
		tracker.handleExtensionUi("bot-b", transportB, {
			type: "extension_ui_request",
			id: "open-1",
			method: "open_url",
			url: "https://auth.example.com/bot-b",
		});

		tracker.handleExtensionUi("bot-a", transportA, {
			type: "extension_ui_request",
			id: "req-1",
			method: "input",
			title: "OAuth code A",
			authCodeFor: "open-1",
		});
		tracker.handleExtensionUi("bot-b", transportB, {
			type: "extension_ui_request",
			id: "req-1",
			method: "input",
			title: "OAuth code B",
			authCodeFor: "open-1",
		});

		const pendingA = events.find(e => e.type === "oauth.pending" && e.botId === "bot-a");
		const pendingB = events.find(e => e.type === "oauth.pending" && e.botId === "bot-b");
		expect(pendingA && pendingA.type === "oauth.pending" ? pendingA.url : undefined).toBe(
			"https://auth.example.com/bot-a",
		);
		expect(pendingB && pendingB.type === "oauth.pending" ? pendingB.url : undefined).toBe(
			"https://auth.example.com/bot-b",
		);

		// Cancel from bot-a transport must NOT affect bot-b's identical request ID.
		tracker.handleExtensionUi("bot-a", transportA, {
			type: "extension_ui_request",
			id: "cancel-1",
			method: "cancel",
			targetId: "req-1",
		});
		expect(events.some(e => e.type === "oauth.resolved" && e.botId === "bot-a")).toBe(true);
		expect(events.some(e => e.type === "oauth.resolved" && e.botId === "bot-b")).toBe(false);

		// Submitting for bot-b still succeeds cleanly.
		expect(tracker.submit("req-1", "  code-b  ", "bot-b")).toEqual({ ok: true });
		expect(responses).toContainEqual({
			transport: transportB,
			response: { id: "req-1", value: "code-b" },
		});
	});

	it("enforces MAX_RECENT_OPEN_URLS FIFO cap within TTL and rejects non-http URLs on backfill", () => {
		const { tracker, events, openedUrls } = createHarness();
		const transport: FakeTransport = { name: "sidecar-a" };

		// Emit 70 open_url events within the same millisecond (cap is 64).
		for (let i = 1; i <= 70; i++) {
			tracker.handleExtensionUi("bot-a", transport, {
				type: "extension_ui_request",
				id: `open-${i}`,
				method: "open_url",
				url: `https://auth.example.com/${i}`,
			});
		}

		// Oldest entry (open-1) was evicted; newest entry (open-70) is retained.
		tracker.handleExtensionUi("bot-a", transport, {
			type: "extension_ui_request",
			id: "input-old",
			method: "input",
			title: "OAuth old",
			authCodeFor: "open-1",
		});
		tracker.handleExtensionUi("bot-a", transport, {
			type: "extension_ui_request",
			id: "input-new",
			method: "input",
			title: "OAuth new",
			authCodeFor: "open-70",
		});

		const pendingOld = events.find(e => e.type === "oauth.pending" && e.requestId === "input-old");
		const pendingNew = events.find(e => e.type === "oauth.pending" && e.requestId === "input-new");
		expect(pendingOld && pendingOld.type === "oauth.pending" ? pendingOld.url : undefined).toBeUndefined();
		expect(pendingNew && pendingNew.type === "oauth.pending" ? pendingNew.url : undefined).toBe(
			"https://auth.example.com/70",
		);

		// Non-http(s) URL must never open externally or backfill pending input.
		const openedBefore = openedUrls.length;
		tracker.handleExtensionUi("bot-a", transport, {
			type: "extension_ui_request",
			id: "open-js",
			method: "open_url",
			url: "javascript:alert(1)",
		});
		expect(openedUrls.length).toBe(openedBefore);
		tracker.handleExtensionUi("bot-a", transport, {
			type: "extension_ui_request",
			id: "input-js",
			method: "input",
			title: "OAuth js",
			authCodeFor: "open-js",
		});
		const pendingJs = events.find(e => e.type === "oauth.pending" && e.requestId === "input-js");
		expect(pendingJs && pendingJs.type === "oauth.pending" ? pendingJs.url : undefined).toBeUndefined();
	});

	it("rejects blank submit codes, scopes cancel(requestId) away from unrelated open_url entries, and matches connectorId case-insensitively", async () => {
		const { tracker, responses, cancelReauth } = createHarness();
		const transport: FakeTransport = { name: "sidecar-a" };

		await tracker.withReauthTracking("bot-a", "Slack", async () => {
			tracker.handleExtensionUi("bot-a", transport, {
				type: "extension_ui_request",
				id: "open-slack",
				method: "open_url",
				url: "https://auth.slack.com/1",
			});
			tracker.handleExtensionUi("bot-a", transport, {
				type: "extension_ui_request",
				id: "input-slack",
				method: "input",
				title: "OAuth Slack",
				authCodeFor: "open-slack",
			});
			// Another unrelated open_url for the same bot
			tracker.handleExtensionUi("bot-a", transport, {
				type: "extension_ui_request",
				id: "open-other",
				method: "open_url",
				url: "https://auth.other.com/2",
			});

			// Blank code is rejected and preserves pending entry.
			expect(tracker.submit("input-slack", "   ", "bot-a")).toEqual({
				ok: false,
				error: "Authorization code is required.",
			});

			// Cancelling specifically input-slack must NOT send cancel for open-other!
			const cancelRes = await tracker.cancel("bot-a", "slack", "input-slack");
			expect(cancelRes.ok).toBe(true);
			expect(responses.some(r => r.response.id === "input-slack" && r.response.cancelled)).toBe(true);
			expect(responses.some(r => r.response.id === "open-slack" && r.response.cancelled)).toBe(true);
			expect(responses.some(r => r.response.id === "open-other")).toBe(false);
			expect(cancelReauth).toHaveBeenCalledWith("bot-a", "slack", expect.any(Set));
			return { ok: false };
		});
	});

	it("sends cancel UI responses on failed withReauthTracking and TTL expiry, and clears activeReauth on clearForBot", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));

		const { tracker, responses, events, cancelReauth } = createHarness();
		const transport: FakeTransport = { name: "sidecar-a" };

		await expect(
			tracker.withReauthTracking("bot-a", "slack", async () => {
				expect(tracker.activeReauthConnector("bot-a")).toBe("slack");
				tracker.handleExtensionUi("bot-a", transport, {
					type: "extension_ui_request",
					id: "input-fail",
					method: "input",
					title: "OAuth code",
				});
				throw new Error("RPC timeout");
			}),
		).rejects.toThrow("RPC timeout");

		// Failed reauth must send cancel UI response so sidecar does not hang waiting for input.
		expect(responses).toContainEqual({
			transport,
			response: { id: "input-fail", cancelled: true },
		});
		expect(tracker.activeReauthConnector("bot-a")).toBeUndefined();

		// Expired pending input sends cancel UI response on next sweep.
		tracker.handleExtensionUi("bot-a", transport, {
			type: "extension_ui_request",
			id: "input-expire",
			method: "input",
			title: "OAuth expire",
		});
		vi.advanceTimersByTime(16 * 60_000);
		expect(tracker.submit("input-expire", "late-code", "bot-a").ok).toBe(false);
		expect(responses).toContainEqual({
			transport,
			response: { id: "input-expire", cancelled: true },
		});

		// clearForBot clears activeReauth even while tracked.
		const gate = Promise.withResolvers<{ ok: boolean }>();
		const pendingRun = tracker.withReauthTracking("bot-a", "notion", () => gate.promise);
		expect(tracker.activeReauthConnector("bot-a")).toBe("notion");
		tracker.clearForBot("bot-a");
		expect(tracker.activeReauthConnector("bot-a")).toBeUndefined();
		gate.resolve({ ok: false });
		await pendingRun;

		// P1-08: When cancelReauth throws, cancel() returns { ok: false, error }, MUST NOT emit oauth.resolved,
		// and preserves the pending entry so a retry can succeed cleanly.
		tracker.handleExtensionUi("bot-a", transport, {
			type: "extension_ui_request",
			id: "input-retry-cancel",
			method: "input",
			title: "OAuth Notion",
		});
		cancelReauth.mockRejectedValueOnce(new Error("host unreachable"));
		const errRes = await tracker.cancel("bot-a", "notion", "input-retry-cancel");
		expect(errRes).toEqual({ ok: false, error: "host unreachable" });
		expect(events.some(e => e.type === "oauth.resolved" && e.requestId === "input-retry-cancel")).toBe(false);
		expect(tracker.hasActiveForBot("bot-a")).toBe(true);

		// Subsequent retry succeeds and THEN emits oauth.resolved and sends cancelled UI response.
		const retryRes = await tracker.cancel("bot-a", "notion", "input-retry-cancel");
		expect(retryRes).toEqual({ ok: true });
		expect(events.some(e => e.type === "oauth.resolved" && e.requestId === "input-retry-cancel")).toBe(true);
		expect(responses).toContainEqual({
			transport,
			response: { id: "input-retry-cancel", cancelled: true },
		});
	});

	it("prefers real external provider url over localhost launchUrl for remote OAuth compatibility", () => {
		const { tracker, events, openedUrls } = createHarness();
		const transport: FakeTransport = { name: "remote-sidecar" };

		tracker.handleExtensionUi("bot-remote", transport, {
			type: "extension_ui_request",
			id: "open-slack-remote",
			method: "open_url",
			url: "https://slack.com/oauth/v2_user/authorize?client_id=123",
			launchUrl: "http://localhost:3118/launch",
		});
		tracker.handleExtensionUi("bot-remote", transport, {
			type: "extension_ui_request",
			id: "input-slack-remote",
			method: "input",
			title: "Slack OAuth",
			authCodeFor: "open-slack-remote",
		});

		expect(openedUrls).toEqual([
			{ botId: "bot-remote", url: "https://slack.com/oauth/v2_user/authorize?client_id=123" },
		]);
		const pendingEvt = events.find(e => e.type === "oauth.pending" && e.requestId === "input-slack-remote");
		expect(pendingEvt && pendingEvt.type === "oauth.pending" ? pendingEvt.url : undefined).toBe(
			"https://slack.com/oauth/v2_user/authorize?client_id=123",
		);
	});

	it("reports hasActiveForBot across pending inputs, recent open_url, active reauth, and TTL expiry", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-25T10:00:00Z"));
		const { tracker } = createHarness();
		const transport: FakeTransport = { name: "sidecar-a" };

		expect(tracker.hasActiveForBot("bot-a")).toBe(false);

		tracker.handleExtensionUi("bot-a", transport, {
			type: "extension_ui_request",
			id: "open-1",
			method: "open_url",
			url: "https://auth.example.com/start",
		});
		expect(tracker.hasActiveForBot("bot-a")).toBe(true);
		expect(tracker.hasActiveForBot("bot-b")).toBe(false);

		tracker.handleExtensionUi("bot-a", transport, {
			type: "extension_ui_request",
			id: "input-1",
			method: "input",
			title: "OAuth code",
			authCodeFor: "open-1",
		});
		expect(tracker.hasActiveForBot("bot-a")).toBe(true);

		expect(tracker.submit("input-1", "code-123", "bot-a")).toEqual({ ok: true });
		expect(tracker.hasActiveForBot("bot-a")).toBe(false);

		// Active reauth marks the bot active until completion.
		const gate = Promise.withResolvers<{ ok: boolean }>();
		const run = tracker.withReauthTracking("bot-a", "github", () => gate.promise);
		expect(tracker.hasActiveForBot("bot-a")).toBe(true);
		gate.resolve({ ok: true });
		await run;
		expect(tracker.hasActiveForBot("bot-a")).toBe(false);

		// Expired open_url / pending entries stop reporting active after TTL.
		tracker.handleExtensionUi("bot-a", transport, {
			type: "extension_ui_request",
			id: "open-expire",
			method: "open_url",
			url: "https://auth.example.com/expire",
		});
		expect(tracker.hasActiveForBot("bot-a")).toBe(true);
		vi.advanceTimersByTime(16 * 60_000);
		expect(tracker.hasActiveForBot("bot-a")).toBe(false);
	});
});
