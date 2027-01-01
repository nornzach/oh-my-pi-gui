import { CornerDownLeft, ShieldAlert, Sparkles, X } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { findMatchingSavedRemoteHost, getSavedHostCandidateUrls, normalizeHostUrl } from "../../../shared/bot-host-url";
import type { BotAttachment, BotEvent, BotProfile, SavedRemoteHost } from "../../../shared/bot-protocol";
import type { BotHostCredential, ScreenAskCapturePayload } from "../../../shared/ipc-types";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { watchSystemTheme } from "../../lib/theme";
import { applyThemeByName, getPersistedThemeSelection, type ThemeSelection } from "../../lib/themes";
import { initCustomThemes } from "../../stores/custom-themes";
import { Button } from "../common";
import { ScreenAskReplyCard } from "./ScreenAskReplyCard";
import { type ScreenAskTool, ScreenCanvasEditor } from "./ScreenCanvasEditor";
import {
	clampSelectionRect,
	renderScreenAskToDataUrl,
	type ScreenAnnotation,
	type ScreenSelectionRect,
} from "./screen-ask-canvas";

interface ScreenAskTargetOption {
	key: string;
	kind: "coding" | "local-bot" | "remote-bot";
	label: string;
	hostId?: string;
	botId?: string;
	resolvedBaseUrl?: string;
}

const DRAFT_RECOVERY_KEY = "omp:screen-ask:draft-v1";
const DRAFT_RECOVERY_TTL_MS = 60_000;
const ACTIVE_HOST_KEY_STORAGE_KEY = "omp.botHost.activeHostKey";
const MODE_PREFERENCE_KEY = "omp.bots.preferredMode";
const MAX_REMOTE_HOSTS_PROBE = 12;
const MAX_PENDING_STREAM_EVENTS = 500;
const WS_CLIENT_PING_INTERVAL_MS = 20_000;
const REMOTE_POST_TIMEOUT_MS = 30_000;

interface SavedDraft {
	captureToken?: string;
	prompt: string;
	targetKey: string;
	selection: ScreenSelectionRect | null;
	annotations: ScreenAnnotation[];
	savedAt: number;
}

interface HostWithFallbackUrls {
	fallbackUrls?: readonly string[];
}

function collectCandidateUrls(
	host: SavedRemoteHost | null | undefined,
	cred: (BotHostCredential & { host?: SavedRemoteHost }) | null | undefined,
): string[] {
	const seen = new Set<string>();
	const urls: string[] = [];
	const push = (raw: string | null | undefined) => {
		if (!raw?.trim()) return;
		const normalized = normalizeHostUrl(raw);
		if (!normalized || seen.has(normalized)) return;
		try {
			const parsed = new URL(normalized);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
			seen.add(normalized);
			urls.push(normalized);
		} catch {
			// ignore invalid candidate URL
		}
	};

	for (const url of getSavedHostCandidateUrls(cred?.host ?? host, cred?.baseUrl)) {
		push(url);
	}
	const credFallbacks = (cred as (BotHostCredential & HostWithFallbackUrls) | null | undefined)?.fallbackUrls;
	if (Array.isArray(credFallbacks)) {
		for (const url of credFallbacks) push(url);
	}
	const hostFallbacks = (host as (SavedRemoteHost & HostWithFallbackUrls) | null | undefined)?.fallbackUrls;
	if (Array.isArray(hostFallbacks)) {
		for (const url of hostFallbacks) push(url);
	}
	return urls;
}

function clampAnnotationToBounds(
	ann: ScreenAnnotation,
	boundsWidth: number,
	boundsHeight: number,
): ScreenAnnotation | null {
	if (
		!ann ||
		typeof ann.id !== "string" ||
		(ann.kind !== "arrow" && ann.kind !== "rect" && ann.kind !== "redact") ||
		typeof ann.x1 !== "number" ||
		!Number.isFinite(ann.x1) ||
		typeof ann.y1 !== "number" ||
		!Number.isFinite(ann.y1) ||
		typeof ann.x2 !== "number" ||
		!Number.isFinite(ann.x2) ||
		typeof ann.y2 !== "number" ||
		!Number.isFinite(ann.y2)
	) {
		return null;
	}
	const clampX = (v: number) => Math.max(0, Math.min(boundsWidth, v));
	const clampY = (v: number) => Math.max(0, Math.min(boundsHeight, v));
	return {
		...ann,
		x1: clampX(ann.x1),
		y1: clampY(ann.y1),
		x2: clampX(ann.x2),
		y2: clampY(ann.y2),
	};
}

function isValidSelectionRect(rect: unknown): rect is ScreenSelectionRect {
	if (!rect || typeof rect !== "object") return false;
	const r = rect as Partial<ScreenSelectionRect>;
	return (
		typeof r.x === "number" &&
		Number.isFinite(r.x) &&
		typeof r.y === "number" &&
		Number.isFinite(r.y) &&
		typeof r.width === "number" &&
		Number.isFinite(r.width) &&
		r.width > 0 &&
		typeof r.height === "number" &&
		Number.isFinite(r.height) &&
		r.height > 0
	);
}

function clearRecoverableDraft(): void {
	try {
		sessionStorage.removeItem(DRAFT_RECOVERY_KEY);
	} catch {
		// ignore
	}
}

function readRecoverableDraft(): SavedDraft | null {
	try {
		const raw = sessionStorage.getItem(DRAFT_RECOVERY_KEY);
		clearRecoverableDraft();
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<SavedDraft>;
		if (
			!parsed ||
			typeof parsed.savedAt !== "number" ||
			!Number.isFinite(parsed.savedAt) ||
			Date.now() - parsed.savedAt > DRAFT_RECOVERY_TTL_MS
		) {
			return null;
		}
		return {
			...(typeof parsed.captureToken === "string" ? { captureToken: parsed.captureToken } : {}),
			prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
			targetKey: typeof parsed.targetKey === "string" ? parsed.targetKey : "",
			selection: isValidSelectionRect(parsed.selection) ? parsed.selection : null,
			annotations: Array.isArray(parsed.annotations) ? (parsed.annotations as ScreenAnnotation[]) : [],
			savedAt: parsed.savedAt,
		};
	} catch {
		clearRecoverableDraft();
		return null;
	}
}

async function resolvePreferredActiveHostKey(savedHosts: readonly SavedRemoteHost[]): Promise<string> {
	try {
		if (typeof localStorage !== "undefined") {
			const storedActive = localStorage.getItem(ACTIVE_HOST_KEY_STORAGE_KEY)?.trim();
			if (storedActive && storedActive !== "remote:unconfigured") {
				return storedActive;
			}
			const preferredMode = localStorage.getItem(MODE_PREFERENCE_KEY)?.trim();
			if (preferredMode === "remote") {
				const activeCred = await window.omp?.botHost?.getCredential?.().catch(() => null);
				if (activeCred?.baseUrl) {
					const matched = findMatchingSavedRemoteHost(savedHosts, activeCred.baseUrl);
					if (matched) return `remote:${matched.id}`;
				}
				const latestRemote = [...savedHosts].sort((a, b) => (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0))[0];
				if (latestRemote) return `remote:${latestRemote.id}`;
			}
		}
	} catch {
		// fall back to local host
	}
	return "local";
}

export function ScreenAskOverlay() {
	const t = useT();
	const [themeSelection, setThemeSelection] = useState<ThemeSelection>("light");
	const [capture, setCapture] = useState<ScreenAskCapturePayload | null>(null);
	const [captureFailed, setCaptureFailed] = useState(false);
	const [selection, setSelection] = useState<ScreenSelectionRect | null>(null);
	const [annotations, setAnnotations] = useState<ScreenAnnotation[]>([]);
	const [redoStack, setRedoStack] = useState<ScreenAnnotation[]>([]);
	const [tool, setTool] = useState<ScreenAskTool>("select");
	const [prompt, setPrompt] = useState("");
	const [targets, setTargets] = useState<ScreenAskTargetOption[]>([]);
	const [selectedTargetKey, setSelectedTargetKey] = useState<string>("coding");
	const [submitting, setSubmitting] = useState(false);

	// Docked inline streaming reply state
	const [docked, setDocked] = useState(false);
	const [dockedQuestion, setDockedQuestion] = useState("");
	const [dockedPreview, setDockedPreview] = useState<string | null>(null);
	const [dockedAnswer, setDockedAnswer] = useState("");
	const [dockedStreaming, setDockedStreaming] = useState(false);
	const [dockedError, setDockedError] = useState<string | null>(null);
	const [dockedBotId, setDockedBotId] = useState<string | null>(null);
	const [dockedHostMode, setDockedHostMode] = useState<"local" | "remote" | null>(null);
	const [dockedHostId, setDockedHostId] = useState<string | null>(null);
	const [dockedTargetLabel, setDockedTargetLabel] = useState("");

	const imageRef = useRef<HTMLImageElement | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const streamCleanupRef = useRef<(() => void) | null>(null);
	const captureGenRef = useRef(0);
	const sessionGenRef = useRef(0);
	const targetsLoadGenRef = useRef(0);
	const lastHandledTokenRef = useRef<string | null>(null);
	const userPinnedTargetRef = useRef<string | null>(null);
	const suppressBlurSaveRef = useRef(false);

	useEffect(() => initCustomThemes(), []);

	// Ensure any active stream/WebSocket and buffered screenshot pixels are released on unmount.
	useEffect(
		() => () => {
			sessionGenRef.current += 1;
			captureGenRef.current += 1;
			targetsLoadGenRef.current += 1;
			streamCleanupRef.current?.();
			streamCleanupRef.current = null;
			imageRef.current = null;
		},
		[],
	);

	useEffect(() => {
		let cancelled = false;
		const syncTheme = () => {
			void getPersistedThemeSelection()
				.then(sel => {
					if (cancelled) return;
					setThemeSelection(sel);
					applyThemeByName(sel, { persist: false, remember: false });
				})
				.catch(() => {});
		};
		syncTheme();
		const stopWatch = watchSystemTheme(themeSelection === "system" ? "system" : "dark", () => {
			if (themeSelection === "system") applyThemeByName("system", { persist: false, remember: false });
		});
		return () => {
			cancelled = true;
			stopWatch();
		};
	}, [themeSelection]);

	const loadTargets = useCallback(async () => {
		const loadGen = ++targetsLoadGenRef.current;
		const codingOption: ScreenAskTargetOption = {
			key: "coding",
			kind: "coding",
			label: t("screenAsk.target.coding"),
		};
		const localOptions: ScreenAskTargetOption[] = [];
		let fallbackDefaultKey = "coding";
		try {
			const boot = await window.omp?.bots?.bootstrap();
			if (targetsLoadGenRef.current !== loadGen) return;
			const localBots: BotProfile[] = boot?.bots ?? [];
			const mainBot = localBots.find(b => b.isMain) ?? localBots[0];
			for (const bot of localBots) {
				localOptions.push({
					key: `local:${bot.id}`,
					kind: "local-bot",
					label: `${t("bots.mode.local")} · ${bot.name}`,
					botId: bot.id,
				});
			}
			if (mainBot) fallbackDefaultKey = `local:${mainBot.id}`;
		} catch {
			// local bots unavailable; continue with coding + remote hosts
		}
		if (targetsLoadGenRef.current !== loadGen) return;
		// Populate Local Bots + Active Coding Tab immediately so unreachable remote hosts never stall the picker.
		const immediateOptions = [...localOptions, codingOption];
		setTargets(immediateOptions);
		setSelectedTargetKey(prev => {
			const pinned = userPinnedTargetRef.current;
			if (pinned) {
				if (immediateOptions.some(o => o.key === pinned) || pinned.startsWith("remote:")) return pinned;
			}
			if (immediateOptions.some(o => o.key === prev)) return prev;
			return fallbackDefaultKey;
		});

		try {
			const savedHosts = (await window.omp?.botHost?.listSavedHosts?.()) ?? [];
			if (targetsLoadGenRef.current !== loadGen) return;
			const preferredActiveHostKey = await resolvePreferredActiveHostKey(savedHosts);
			if (targetsLoadGenRef.current !== loadGen) return;
			const preferredRemoteHostId = preferredActiveHostKey.startsWith("remote:")
				? preferredActiveHostKey.slice("remote:".length)
				: null;

			if (savedHosts.length === 0) {
				setSelectedTargetKey(prev => (immediateOptions.some(o => o.key === prev) ? prev : fallbackDefaultKey));
				return;
			}

			// Prioritize the active remote host first so it is never truncated by the probe cap.
			const orderedHosts = [...savedHosts].sort((a, b) => {
				if (preferredRemoteHostId && a.id === preferredRemoteHostId) return -1;
				if (preferredRemoteHostId && b.id === preferredRemoteHostId) return 1;
				return (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0);
			});

			let preferredRemoteChiefKey: string | null = null;
			const discoveredRemoteOptions: ScreenAskTargetOption[] = [];

			await Promise.all(
				orderedHosts.slice(0, MAX_REMOTE_HOSTS_PROBE).map(async host => {
					try {
						const cred = await window.omp?.botHost?.selectSavedHost?.(host.id, { commit: false });
						if (targetsLoadGenRef.current !== loadGen || !cred?.token) return;
						const candidateUrls = collectCandidateUrls(host, cred);
						if (candidateUrls.length === 0) return;

						let botsData: BotProfile[] | null = null;
						let resolvedBaseUrl: string | undefined;
						for (const base of candidateUrls) {
							if (targetsLoadGenRef.current !== loadGen) return;
							try {
								const res = await fetch(`${base}/api/bots`, {
									headers: { Authorization: `Bearer ${cred.token}` },
									signal: AbortSignal.timeout(2_500),
								});
								if (!res.ok) continue;
								const data = (await res.json()) as { bots?: BotProfile[] };
								botsData = data.bots ?? [];
								resolvedBaseUrl = base;
								break;
							} catch {
								// try next candidate URL
							}
						}
						if (!botsData || botsData.length === 0 || targetsLoadGenRef.current !== loadGen) return;
						const hostBots: ScreenAskTargetOption[] = botsData.map(bot => ({
							key: `remote:${host.id}:${bot.id}`,
							kind: "remote-bot",
							label: `${host.name || host.baseUrl} · ${bot.name}`,
							hostId: host.id,
							botId: bot.id,
							...(resolvedBaseUrl ? { resolvedBaseUrl } : {}),
						}));
						discoveredRemoteOptions.push(...hostBots);
						if (preferredRemoteHostId && host.id === preferredRemoteHostId) {
							const chief = botsData.find(b => b.isMain) ?? botsData[0];
							if (chief) preferredRemoteChiefKey = `remote:${host.id}:${chief.id}`;
						}
						setTargets(prev => {
							const existingKeys = new Set(prev.map(item => item.key));
							const fresh = hostBots.filter(item => !existingKeys.has(item.key));
							if (fresh.length === 0) return prev;
							const codingIdx = prev.findIndex(item => item.key === "coding");
							if (codingIdx === -1) return [...prev, ...fresh];
							return [...prev.slice(0, codingIdx), ...fresh, ...prev.slice(codingIdx)];
						});
						if (
							preferredRemoteHostId &&
							host.id === preferredRemoteHostId &&
							preferredRemoteChiefKey &&
							!userPinnedTargetRef.current
						) {
							setSelectedTargetKey(preferredRemoteChiefKey);
						}
					} catch {
						// unreachable remote host skipped silently
					}
				}),
			);

			if (targetsLoadGenRef.current !== loadGen) return;
			const allKnownKeys = new Set([...immediateOptions, ...discoveredRemoteOptions].map(item => item.key));
			const resolvedDefault = preferredRemoteChiefKey ?? fallbackDefaultKey;
			setSelectedTargetKey(prev => {
				const pinned = userPinnedTargetRef.current;
				if (pinned && allKnownKeys.has(pinned)) return pinned;
				if (!pinned && preferredRemoteChiefKey && allKnownKeys.has(preferredRemoteChiefKey)) {
					return preferredRemoteChiefKey;
				}
				if (allKnownKeys.has(prev)) return prev;
				return resolvedDefault;
			});
		} catch {
			// remote hosts optional
		}
	}, [t]);

	const resetOverlayState = useCallback(() => {
		sessionGenRef.current += 1;
		captureGenRef.current += 1;
		lastHandledTokenRef.current = null;
		userPinnedTargetRef.current = null;
		streamCleanupRef.current?.();
		streamCleanupRef.current = null;
		imageRef.current = null;
		setDocked(false);
		setDockedQuestion("");
		setDockedPreview(null);
		setDockedAnswer("");
		setDockedStreaming(false);
		setDockedError(null);
		setDockedBotId(null);
		setDockedHostMode(null);
		setDockedHostId(null);
		setDockedTargetLabel("");
		setCapture(null);
		setCaptureFailed(false);
		setSelection(null);
		setAnnotations([]);
		setRedoStack([]);
		setPrompt("");
		setSubmitting(false);
	}, []);

	const dismiss = useCallback(() => {
		suppressBlurSaveRef.current = true;
		clearRecoverableDraft();
		resetOverlayState();
		void window.omp?.screenAsk?.dismiss?.();
	}, [resetOverlayState]);

	const handleRetryCapture = useCallback(async () => {
		suppressBlurSaveRef.current = true;
		resetOverlayState();
		try {
			await window.omp?.screenAsk?.dismiss?.();
			await window.omp?.screenAsk?.open?.();
		} catch {
			// ignore retry error
		}
	}, [resetOverlayState]);

	const handleCaptureToken = useCallback(
		(token: string) => {
			if (!token || lastHandledTokenRef.current === token) return;
			lastHandledTokenRef.current = token;
			suppressBlurSaveRef.current = false;
			userPinnedTargetRef.current = null;
			sessionGenRef.current += 1;
			const gen = ++captureGenRef.current;
			streamCleanupRef.current?.();
			streamCleanupRef.current = null;
			imageRef.current = null;
			setDocked(false);
			setDockedQuestion("");
			setDockedPreview(null);
			setDockedAnswer("");
			setDockedError(null);
			setDockedStreaming(false);
			setDockedBotId(null);
			setDockedHostMode(null);
			setDockedHostId(null);
			setDockedTargetLabel("");
			setCaptureFailed(false);
			setSubmitting(false);
			setTool("select");
			void loadTargets();
			void window.omp?.screenAsk
				?.claimCapture?.(token)
				.then(payload => {
					if (captureGenRef.current !== gen) return;
					if (!payload) {
						setCapture(null);
						setCaptureFailed(true);
						return;
					}
					setCapture(payload);
					setCaptureFailed(false);
					if (payload.dataUrl && !payload.permissionDenied) {
						const recovered = readRecoverableDraft();
						if (recovered) {
							setPrompt(recovered.prompt);
							setSelection(
								recovered.selection
									? clampSelectionRect(recovered.selection, payload.displayWidth, payload.displayHeight)
									: null,
							);
							const clampedAnnotations = recovered.annotations
								.map(ann => clampAnnotationToBounds(ann, payload.displayWidth, payload.displayHeight))
								.filter((ann): ann is ScreenAnnotation => ann !== null);
							setAnnotations(clampedAnnotations);
							setRedoStack([]);
							if (recovered.targetKey) {
								userPinnedTargetRef.current = recovered.targetKey;
								setSelectedTargetKey(recovered.targetKey);
							}
						} else {
							setSelection(null);
							setAnnotations([]);
							setRedoStack([]);
							setPrompt("");
						}
					} else {
						setSelection(null);
						setAnnotations([]);
						setRedoStack([]);
						setPrompt("");
					}
					if (payload.dataUrl) {
						const img = new Image();
						img.onload = () => {
							if (captureGenRef.current !== gen) return;
							imageRef.current = img;
						};
						img.onerror = () => {
							if (captureGenRef.current !== gen) return;
							imageRef.current = null;
						};
						img.src = payload.dataUrl;
					} else {
						imageRef.current = null;
					}
				})
				.catch(() => {
					if (captureGenRef.current !== gen) return;
					setCapture(null);
					setCaptureFailed(true);
				});
		},
		[loadTargets],
	);

	// Claim one-time memory capture token whenever main triggers Screen Ask (plus pull-on-mount cold-start fallback).
	useEffect(() => {
		const unsubReady = window.omp?.screenAsk?.onCaptureReady?.(({ token }) => {
			handleCaptureToken(token);
		});
		const unsubReset = window.omp?.screenAsk?.onReset?.(() => {
			// Do NOT clear recoverable draft on reset (blur-triggered hide keeps the 60s draft intact).
			resetOverlayState();
		});
		void window.omp?.screenAsk?.claimPendingToken?.().then(pending => {
			if (pending?.token) handleCaptureToken(pending.token);
		});
		return () => {
			unsubReady?.();
			unsubReset?.();
		};
	}, [handleCaptureToken, resetOverlayState]);

	// Save 60-second recoverable draft on accidental window blur while editing.
	useEffect(() => {
		const onBlur = () => {
			if (suppressBlurSaveRef.current || docked || !capture || capture.permissionDenied || !capture.dataUrl) return;
			if (!prompt.trim() && !selection && annotations.length === 0) return;
			try {
				const draft: SavedDraft = {
					captureToken: capture.token,
					prompt,
					targetKey: selectedTargetKey,
					selection,
					annotations,
					savedAt: Date.now(),
				};
				sessionStorage.setItem(DRAFT_RECOVERY_KEY, JSON.stringify(draft));
			} catch {
				// ignore storage errors
			}
		};
		window.addEventListener("blur", onBlur);
		return () => window.removeEventListener("blur", onBlur);
	}, [annotations, capture, docked, prompt, selectedTargetKey, selection]);

	// Global Escape closes overlay cleanly.
	useEffect(() => {
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				dismiss();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [dismiss]);

	const selectedTarget = useMemo(
		() => targets.find(tOption => tOption.key === selectedTargetKey) ?? targets[0] ?? null,
		[selectedTargetKey, targets],
	);

	const handleSubmit = async () => {
		if (!capture?.dataUrl || submitting) return;
		const img = imageRef.current;
		if (!img) return;
		const submitGen = sessionGenRef.current;
		const effectiveSelection: ScreenSelectionRect = selection ?? {
			x: 0,
			y: 0,
			width: capture.displayWidth,
			height: capture.displayHeight,
		};
		const questionText = prompt.trim() || t("screenAsk.defaultPrompt");
		setSubmitting(true);
		suppressBlurSaveRef.current = true;
		clearRecoverableDraft();
		try {
			// Bake ONLY cropped selection + opaque solid pixel redactions into a brand-new PNG!
			const bakedDataUrl = renderScreenAskToDataUrl(
				img,
				img.naturalWidth || capture.displayWidth,
				img.naturalHeight || capture.displayHeight,
				capture.displayWidth,
				capture.displayHeight,
				effectiveSelection,
				annotations,
			);
			// Immediately drop unredacted full-screen pixels from renderer memory right after baking.
			setCapture(null);
			imageRef.current = null;

			const base64 = bakedDataUrl.replace(/^data:image\/png;base64,/, "");
			const target = selectedTarget;

			if (!target || target.kind === "coding") {
				await window.omp?.screenAsk?.submitToCoding?.({
					prompt: questionText,
					imageBase64: base64,
					mimeType: "image/png",
					autoSend: true,
				});
				return;
			}

			const attachment: BotAttachment = {
				id: `screen-ask-${Date.now()}`,
				kind: "image",
				name: "screen-ask.png",
				mimeType: "image/png",
				size: Math.round((base64.length * 3) / 4),
				data: base64,
				previewUrl: bakedDataUrl,
			};

			// Close any prior local/remote stream before starting a new bot turn.
			streamCleanupRef.current?.();
			streamCleanupRef.current = null;

			const isLocalBot = target.kind === "local-bot";
			setDockedBotId(target.botId ?? null);
			setDockedHostMode(isLocalBot ? "local" : "remote");
			setDockedHostId(target.kind === "remote-bot" ? (target.hostId ?? null) : null);
			setDockedQuestion(questionText);
			setDockedPreview(bakedDataUrl);
			setDockedAnswer("");
			setDockedError(null);
			setDockedStreaming(true);
			setDockedTargetLabel(target.label);
			setDocked(true);
			await window.omp?.screenAsk?.dock?.();
			if (submitGen !== sessionGenRef.current) return;

			const applyBotStreamEvent = (
				ev: BotEvent,
				expectedBotId: string,
				expectedRunId: string,
				state: { awaitingPostMessageDelta: boolean },
				onTerminal: () => void,
			): void => {
				if (submitGen !== sessionGenRef.current) return;
				if (ev.type === "message.delta" && ev.botId === expectedBotId && ev.runId === expectedRunId) {
					const startFresh = Boolean(ev.replace) || state.awaitingPostMessageDelta;
					state.awaitingPostMessageDelta = false;
					setDockedAnswer(prev => (startFresh ? ev.delta : `${prev}${ev.delta}`));
				} else if (
					ev.type === "message.created" &&
					ev.message.botId === expectedBotId &&
					ev.message.role === "assistant" &&
					ev.message.runId === expectedRunId
				) {
					// Update with the latest assistant message, but NEVER settle or close the stream on
					// message.created because tool-calling turns emit pre-tool assistant messages before finishing.
					if (ev.message.content) setDockedAnswer(ev.message.content);
					state.awaitingPostMessageDelta = true;
				} else if (ev.type === "run.updated" && ev.run.botId === expectedBotId && ev.run.id === expectedRunId) {
					if (ev.run.state === "failed" || ev.run.state === "cancelled" || ev.run.error) {
						setDockedStreaming(false);
						if (ev.run.error) setDockedError(ev.run.error);
						else if (ev.run.state === "failed") setDockedError("Run failed.");
						onTerminal();
					} else if (ev.run.state === "succeeded") {
						setDockedStreaming(false);
						onTerminal();
					}
				}
			};

			if (target.kind === "local-bot" && target.botId) {
				const targetBotId = target.botId;
				let localRunId: string | null = null;
				let settled = false;
				const pendingEvents: BotEvent[] = [];
				const deltaState = { awaitingPostMessageDelta: false };
				let unsubLocal: (() => void) | undefined;

				const cleanupLocal = () => {
					settled = true;
					if (streamCleanupRef.current === cleanupLocal) {
						streamCleanupRef.current = null;
					}
					unsubLocal?.();
					unsubLocal = undefined;
				};

				const handleLocalEvent = (ev: BotEvent) => {
					if (settled || submitGen !== sessionGenRef.current) return;
					if (localRunId === null) {
						if (pendingEvents.length < MAX_PENDING_STREAM_EVENTS) {
							pendingEvents.push(ev);
						}
						return;
					}
					applyBotStreamEvent(ev, targetBotId, localRunId, deltaState, cleanupLocal);
				};

				unsubLocal = window.omp?.bots?.onEvent?.(handleLocalEvent);
				streamCleanupRef.current = cleanupLocal;

				const run = await window.omp?.bots?.sendMessage(targetBotId, questionText, [attachment]);
				if (submitGen !== sessionGenRef.current) {
					cleanupLocal();
					return;
				}
				if (!run?.id) {
					cleanupLocal();
					setDockedStreaming(false);
					return;
				}
				localRunId = run.id;
				const buffered = pendingEvents.splice(0, pendingEvents.length);
				for (const ev of buffered) {
					if (settled) break;
					applyBotStreamEvent(ev, targetBotId, localRunId, deltaState, cleanupLocal);
				}
				if (
					!settled &&
					(run.state === "failed" || run.state === "cancelled" || run.state === "succeeded" || run.error)
				) {
					setDockedStreaming(false);
					if (run.error) setDockedError(run.error);
					else if (run.state === "failed") setDockedError("Run failed.");
					cleanupLocal();
				}
				return;
			}

			if (target.kind === "remote-bot" && target.hostId && target.botId) {
				const targetBotId = target.botId;
				const cred = await window.omp?.botHost?.selectSavedHost?.(target.hostId, { commit: false });
				if (submitGen !== sessionGenRef.current) return;
				if (!cred?.token) {
					throw new Error(t("bots.error.notConnected"));
				}
				const candidateUrls = [
					...(target.resolvedBaseUrl ? [normalizeHostUrl(target.resolvedBaseUrl)] : []),
					...collectCandidateUrls(cred.host, cred),
				].filter((url, idx, arr) => Boolean(url) && arr.indexOf(url) === idx);
				if (candidateUrls.length === 0) {
					throw new Error(t("bots.error.notConnected"));
				}

				// Mint a single-use WebSocket ticket via POST /api/events across candidate URLs so bearer token never enters a URL.
				let base = "";
				let ticket = "";
				let lastTicketErr: Error | null = null;
				for (const candidate of candidateUrls) {
					if (submitGen !== sessionGenRef.current) return;
					try {
						const ticketRes = await fetch(`${candidate}/api/events`, {
							method: "POST",
							headers: {
								Authorization: `Bearer ${cred.token}`,
							},
							signal: AbortSignal.timeout(8_000),
						});
						if (submitGen !== sessionGenRef.current) return;
						if (!ticketRes.ok) {
							lastTicketErr = new Error(`HTTP ${ticketRes.status}`);
							if (ticketRes.status === 401 || ticketRes.status === 403) break;
							continue;
						}
						const ticketData = (await ticketRes.json()) as { ticket?: string };
						if (submitGen !== sessionGenRef.current) return;
						if (ticketData?.ticket) {
							base = candidate;
							ticket = ticketData.ticket;
							break;
						}
					} catch (err) {
						lastTicketErr = err instanceof Error ? err : new Error(String(err));
					}
				}
				if (!base || !ticket) {
					throw lastTicketErr ?? new Error(t("bots.error.notConnected"));
				}

				const wsUrl = `${base.replace(/^http/i, "ws")}/api/events?ticket=${encodeURIComponent(ticket)}`;
				const ws = new WebSocket(wsUrl);
				const postAbortController = new AbortController();
				let pingTimer: number | null = null;
				let remoteRunId: string | null = null;
				const pendingEvents: BotEvent[] = [];
				const deltaState = { awaitingPostMessageDelta: false };
				let settled = false;
				let opened = false;
				const {
					promise: wsOpenPromise,
					resolve: resolveWsOpen,
					reject: rejectWsOpen,
				} = Promise.withResolvers<void>();
				const clearPingTimer = () => {
					if (pingTimer !== null) {
						window.clearInterval(pingTimer);
						pingTimer = null;
					}
				};
				const openTimer = setTimeout(() => {
					if (!opened) {
						settled = true;
						clearPingTimer();
						postAbortController.abort();
						try {
							ws.close();
						} catch {
							// ignore
						}
						rejectWsOpen(new Error(t("bots.error.notConnected")));
					}
				}, 8_000);

				const cleanupWs = () => {
					settled = true;
					clearTimeout(openTimer);
					clearPingTimer();
					postAbortController.abort();
					if (streamCleanupRef.current === cleanupWs) {
						streamCleanupRef.current = null;
					}
					try {
						ws.close();
					} catch {
						// ignore
					}
				};
				streamCleanupRef.current = cleanupWs;

				ws.onopen = () => {
					opened = true;
					clearTimeout(openTimer);
					clearPingTimer();
					pingTimer = window.setInterval(() => {
						if (settled || submitGen !== sessionGenRef.current || ws.readyState !== WebSocket.OPEN) return;
						try {
							ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
						} catch {
							// ignore send errors on closing socket
						}
					}, WS_CLIENT_PING_INTERVAL_MS);
					resolveWsOpen();
				};
				ws.onerror = () => {
					clearTimeout(openTimer);
					clearPingTimer();
					if (!opened) {
						settled = true;
						rejectWsOpen(new Error(t("bots.error.notConnected")));
						return;
					}
					if (!settled) {
						settled = true;
						if (submitGen === sessionGenRef.current) {
							setDockedStreaming(false);
							setDockedError(prev => prev ?? t("bots.error.notConnected"));
						}
						cleanupWs();
					}
				};
				ws.onclose = closeEvent => {
					clearTimeout(openTimer);
					clearPingTimer();
					if (!opened) {
						settled = true;
						rejectWsOpen(new Error(closeEvent.reason || t("bots.error.notConnected")));
						return;
					}
					if (!settled) {
						settled = true;
						if (streamCleanupRef.current === cleanupWs) {
							streamCleanupRef.current = null;
						}
						if (submitGen === sessionGenRef.current) {
							setDockedStreaming(false);
							setDockedError(prev => prev ?? (closeEvent.reason || t("bots.error.notConnected")));
						}
					}
				};
				ws.onmessage = msgEvent => {
					if (settled || submitGen !== sessionGenRef.current) return;
					try {
						const parsed = JSON.parse(String(msgEvent.data)) as {
							type?: string;
							ts?: number;
							event?: BotEvent;
						};
						if (parsed?.type === "ping") {
							if (ws.readyState === WebSocket.OPEN) {
								try {
									ws.send(
										JSON.stringify({
											type: "pong",
											ts: typeof parsed.ts === "number" ? parsed.ts : Date.now(),
										}),
									);
								} catch {
									// ignore send errors on closing socket
								}
							}
							return;
						}
						if (parsed?.type === "pong") return;
						const ev = parsed.event ?? (parsed as unknown as BotEvent);
						if (!ev || typeof ev.type !== "string") return;
						if (remoteRunId === null) {
							if (pendingEvents.length < MAX_PENDING_STREAM_EVENTS) {
								pendingEvents.push(ev);
							}
							return;
						}
						applyBotStreamEvent(ev, targetBotId, remoteRunId, deltaState, cleanupWs);
					} catch {
						// ignore malformed frames
					}
				};

				// Wait for WS handshake before POSTing the message so early streaming deltas are never dropped.
				await wsOpenPromise;
				if (submitGen !== sessionGenRef.current) {
					cleanupWs();
					return;
				}

				const timeoutSignal = AbortSignal.timeout(REMOTE_POST_TIMEOUT_MS);
				const postSignal =
					typeof AbortSignal.any === "function"
						? AbortSignal.any([postAbortController.signal, timeoutSignal])
						: timeoutSignal;
				let res: Response;
				try {
					res = await fetch(`${base}/api/bots/${encodeURIComponent(targetBotId)}/messages`, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${cred.token}`,
							"Content-Type": "application/json",
						},
						signal: postSignal,
						body: JSON.stringify({
							content: questionText,
							attachments: [attachment],
						}),
					});
				} catch (postErr) {
					cleanupWs();
					throw postErr;
				}
				if (submitGen !== sessionGenRef.current) {
					cleanupWs();
					return;
				}
				if (!res.ok) {
					cleanupWs();
					throw new Error(`HTTP ${res.status}`);
				}
				const data = (await res.json()) as { run?: { id?: string; state?: string; error?: string | null } };
				if (submitGen !== sessionGenRef.current) {
					cleanupWs();
					return;
				}
				if (!data.run?.id) {
					cleanupWs();
					setDockedStreaming(false);
					return;
				}
				remoteRunId = data.run.id;
				const buffered = pendingEvents.splice(0, pendingEvents.length);
				for (const ev of buffered) {
					if (settled) break;
					applyBotStreamEvent(ev, targetBotId, remoteRunId, deltaState, cleanupWs);
				}
				if (
					!settled &&
					(data.run.state === "failed" ||
						data.run.state === "cancelled" ||
						data.run.state === "succeeded" ||
						data.run.error)
				) {
					setDockedStreaming(false);
					if (data.run.error) setDockedError(data.run.error);
					else if (data.run.state === "failed") setDockedError("Run failed.");
					cleanupWs();
				}
			}
		} catch (err) {
			if (submitGen === sessionGenRef.current) {
				setDockedStreaming(false);
				setDockedError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			setSubmitting(false);
		}
	};

	const handlePromptKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (isImeKeyEvent(event)) return;
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			void handleSubmit();
		}
	};

	if (docked) {
		return (
			<ScreenAskReplyCard
				targetLabel={dockedTargetLabel}
				question={dockedQuestion}
				previewDataUrl={dockedPreview}
				answer={dockedAnswer}
				streaming={dockedStreaming}
				error={dockedError}
				canOpenInMain={Boolean(dockedBotId)}
				onOpenInMain={() => {
					if (dockedBotId) {
						void window.omp?.screenAsk?.openBotInMain?.({
							id: dockedBotId,
							...(dockedHostMode ? { hostMode: dockedHostMode } : {}),
							...(dockedHostId ? { hostId: dockedHostId } : {}),
						});
					}
				}}
				onClose={dismiss}
			/>
		);
	}

	const platform = typeof window !== "undefined" ? window.omp?.platform : undefined;
	const isMac = platform === "darwin";

	if (!capture && !captureFailed) {
		return null;
	}

	if (captureFailed || !capture || capture.permissionDenied || !capture.dataUrl) {
		if (isMac && capture && (capture.permissionDenied || !capture.dataUrl)) {
			return (
				<div
					data-screen-ask-permission=""
					className="flex h-screen w-screen flex-col justify-between rounded-2xl border border-(--omp-border) bg-(--omp-bg-elevated) p-5 text-(--omp-text) shadow-(--omp-shadow-lg)"
				>
					<div className="flex items-start gap-3">
						<ShieldAlert size={20} className="mt-0.5 shrink-0 text-(--omp-warning)" />
						<div className="min-w-0 flex-1">
							<h2 className="text-omp-md font-semibold">{t("screenAsk.permission.title")}</h2>
							<p className="mt-1.5 text-omp-xs leading-relaxed text-(--omp-muted)">
								{t("screenAsk.permission.body")}
							</p>
						</div>
						<button
							type="button"
							aria-label={t("common.close")}
							onClick={dismiss}
							className="rounded-lg p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg)"
						>
							<X size={14} />
						</button>
					</div>
					<div className="flex items-center justify-end gap-2">
						<Button size="sm" variant="ghost" onClick={dismiss}>
							{t("common.cancel")}
						</Button>
						<Button
							size="sm"
							variant="primary"
							onClick={() => {
								void window.omp?.screenAsk?.openPrivacySettings?.();
								dismiss();
							}}
						>
							{t("screenAsk.permission.openSettings")}
						</Button>
					</div>
				</div>
			);
		}
		return (
			<div
				data-screen-ask-unavailable=""
				className="flex h-screen w-screen flex-col justify-between rounded-2xl border border-(--omp-border) bg-(--omp-bg-elevated) p-5 text-(--omp-text) shadow-(--omp-shadow-lg)"
			>
				<div className="flex items-start gap-3">
					<ShieldAlert size={20} className="mt-0.5 shrink-0 text-(--omp-warning)" />
					<div className="min-w-0 flex-1">
						<h2 className="text-omp-md font-semibold">{t("screenAsk.captureUnavailableTitle")}</h2>
						<p className="mt-1.5 text-omp-xs leading-relaxed text-(--omp-muted)">
							{t("screenAsk.captureUnavailableBody")}
						</p>
					</div>
					<button
						type="button"
						aria-label={t("common.close")}
						onClick={dismiss}
						className="rounded-lg p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg)"
					>
						<X size={14} />
					</button>
				</div>
				<div className="flex items-center justify-end gap-2">
					<Button size="sm" variant="ghost" data-screen-ask-close="" onClick={dismiss}>
						{t("common.close")}
					</Button>
					<Button size="sm" variant="primary" data-screen-ask-retry="" onClick={() => void handleRetryCapture()}>
						{t("common.retry")}
					</Button>
				</div>
			</div>
		);
	}

	const promptBarTop = selection
		? Math.min(capture.displayHeight - 80, Math.max(68, selection.y + selection.height + 14))
		: capture.displayHeight - 92;
	const promptBarLeft = selection
		? Math.max(16, Math.min(capture.displayWidth - 540, selection.x))
		: Math.max(16, Math.round(capture.displayWidth / 2 - 260));

	return (
		<div className="relative h-screen w-screen overflow-hidden">
			<ScreenCanvasEditor
				imageDataUrl={capture.dataUrl}
				displayWidth={capture.displayWidth}
				displayHeight={capture.displayHeight}
				selection={selection}
				annotations={annotations}
				canUndo={annotations.length > 0}
				canRedo={redoStack.length > 0}
				tool={tool}
				onToolChange={setTool}
				onSelectionChange={rect => {
					setSelection(rect);
					if (rect) requestAnimationFrame(() => inputRef.current?.focus());
				}}
				onCommitAnnotation={ann => {
					setAnnotations(prev => [...prev, ann]);
					setRedoStack([]);
				}}
				onUndo={() => {
					setAnnotations(prev => {
						if (prev.length === 0) return prev;
						const popped = prev[prev.length - 1]!;
						setRedoStack(r => [...r, popped]);
						return prev.slice(0, -1);
					});
				}}
				onRedo={() => {
					setRedoStack(prev => {
						if (prev.length === 0) return prev;
						const popped = prev[prev.length - 1]!;
						setAnnotations(a => [...a, popped]);
						return prev.slice(0, -1);
					});
				}}
				onClearAnnotations={() => {
					setAnnotations([]);
					setRedoStack([]);
				}}
				onSelectFullScreen={() => {
					setSelection({ x: 0, y: 0, width: capture.displayWidth, height: capture.displayHeight });
					requestAnimationFrame(() => inputRef.current?.focus());
				}}
			/>

			{/* Floating Ask Bar */}
			<div
				data-screen-ask-ui=""
				data-screen-ask-composer=""
				style={{ left: promptBarLeft, top: promptBarTop }}
				className="absolute z-30 flex w-[min(520px,calc(100vw-32px))] items-center gap-2 rounded-2xl border border-(--omp-border) bg-(--omp-bg-elevated)/95 px-3 py-2 text-(--omp-text) shadow-(--omp-shadow-lg) backdrop-blur-md"
			>
				<Sparkles size={15} className="shrink-0 text-(--omp-accent)" />
				<select
					aria-label={t("screenAsk.targetLabel")}
					value={selectedTargetKey}
					onChange={e => {
						userPinnedTargetRef.current = e.target.value;
						setSelectedTargetKey(e.target.value);
					}}
					className="max-w-[165px] shrink-0 truncate rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-1 text-omp-xxs font-medium text-(--omp-text) outline-none focus:border-(--omp-accent)"
				>
					{targets.map(opt => (
						<option key={opt.key} value={opt.key}>
							{opt.label}
						</option>
					))}
				</select>
				<input
					ref={inputRef}
					type="text"
					value={prompt}
					disabled={submitting}
					onChange={e => setPrompt(e.target.value)}
					onKeyDown={handlePromptKeyDown}
					placeholder={t("screenAsk.placeholder")}
					className="min-w-0 flex-1 bg-transparent text-omp-xs text-(--omp-text) outline-none placeholder:text-(--omp-dim)"
				/>
				<button
					type="button"
					disabled={submitting}
					onClick={() => void handleSubmit()}
					className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-(--omp-accent) px-2.5 py-1 text-omp-xs font-medium text-white hover:brightness-110 disabled:opacity-45"
				>
					<CornerDownLeft size={12} />
					<span>{t("screenAsk.ask")}</span>
				</button>
				<button
					type="button"
					aria-label={t("common.close")}
					onClick={dismiss}
					className="rounded-lg p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg)"
				>
					<X size={14} />
				</button>
			</div>
		</div>
	);
}
