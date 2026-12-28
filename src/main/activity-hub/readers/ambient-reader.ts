import type {
	ActivityItem,
	ActivityReaderResult,
	ActivityReadOptions,
	ActivitySourceHealth,
	ActivitySourcesConfig,
} from "../types";

export type ActivityFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const DEFAULT_SCREENPIPE_URL = "http://127.0.0.1:3030";
const DEFAULT_ACTIVITYWATCH_URL = "http://127.0.0.1:5600";
const HTTP_TIMEOUT_MS = 4_000;
const DEFAULT_LIMIT = 20;
const MAX_AW_BUCKETS = 12;
const AW_EVENT_LIMIT = "500";

interface ScreenpipeContent {
	id?: number | string;
	frame_id?: number | string;
	chunk_id?: number | string;
	app_name?: string;
	window_name?: string;
	text?: string;
	transcription?: string;
	device_name?: string;
	timestamp?: string;
	file_path?: string;
}

interface ScreenpipeEntry {
	type?: string;
	content?: ScreenpipeContent;
}

interface ScreenpipeResponse {
	data?: ScreenpipeEntry[];
}

interface AwBucket {
	id?: string;
	type?: string;
	client?: string;
	hostname?: string;
}

interface AwEvent {
	id?: number;
	timestamp?: string;
	duration?: number;
	data?: Record<string, unknown>;
}

function normalizeHttpBaseUrl(raw: string | undefined, fallback: string): string | null {
	const candidate = (raw?.trim() || fallback).replace(/\/+$/, "");
	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		return parsed.toString().replace(/\/+$/, "");
	} catch {
		return null;
	}
}

function cleanLine(text: string, maxLen: number): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxLen) return collapsed;
	return `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function extractDomain(rawUrl: string): string {
	try {
		return new URL(rawUrl).hostname || rawUrl;
	} catch {
		return rawUrl;
	}
}

function formatDuration(seconds: number): string {
	const total = Math.max(0, Math.round(seconds));
	if (total < 60) return `${total}s`;
	const mins = Math.floor(total / 60);
	const remSec = total % 60;
	if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
	const hrs = Math.floor(mins / 60);
	const remMin = mins % 60;
	return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
}

function buildScreenpipeHeaders(): Record<string, string> {
	const headers: Record<string, string> = { Accept: "application/json" };
	const apiKey = process.env.SCREENPIPE_API_KEY?.trim();
	if (apiKey) {
		headers.Authorization = `Bearer ${apiKey}`;
	}
	return headers;
}

function makeUniqueScreenpipeId(base: string, usedIds: Set<string>, index: number): string {
	let id = base;
	if (usedIds.has(id)) {
		id = `${base}:${index}`;
	}
	let suffix = 2;
	while (usedIds.has(id)) {
		id = `${base}:${index}:${suffix++}`;
	}
	usedIds.add(id);
	return id;
}

export async function readScreenpipeActivity(
	config: ActivitySourcesConfig,
	options: ActivityReadOptions = {},
	fetchFn: ActivityFetchFn = globalThis.fetch,
): Promise<ActivityReaderResult> {
	const enabled = config.enabledSources.screenpipe;
	if (!enabled) {
		return {
			items: [],
			warnings: [],
			health: { source: "screenpipe", enabled: false, available: false },
		};
	}

	const baseUrl = normalizeHttpBaseUrl(config.screenpipeUrl, DEFAULT_SCREENPIPE_URL);
	if (!baseUrl) {
		return {
			items: [],
			warnings: ["Invalid Screenpipe URL configured"],
			health: {
				source: "screenpipe",
				enabled: true,
				available: false,
				error: "Invalid Screenpipe URL",
			},
		};
	}

	const limit = Math.min(50, Math.max(1, options.limit ?? DEFAULT_LIMIT));
	const params = new URLSearchParams({ limit: String(limit) });
	if (options.sinceMs !== undefined) {
		params.set("start_time", new Date(options.sinceMs).toISOString());
	}

	try {
		const res = await fetchFn(`${baseUrl}/search?${params.toString()}`, {
			method: "GET",
			headers: buildScreenpipeHeaders(),
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		if (!res.ok) {
			return {
				items: [],
				warnings: [`Screenpipe returned HTTP ${res.status}`],
				health: {
					source: "screenpipe",
					enabled: true,
					available: false,
					error: `HTTP ${res.status}`,
				},
			};
		}

		const payload = (await res.json()) as ScreenpipeResponse;
		const rows = Array.isArray(payload.data) ? payload.data : [];
		const items: ActivityItem[] = [];
		const usedIds = new Set<string>();

		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			if (!row?.content) continue;
			const c = row.content;
			const kind = (row.type ?? "OCR").toUpperCase();
			const ts = c.timestamp && Number.isFinite(Date.parse(c.timestamp)) ? c.timestamp : new Date().toISOString();
			const tsMs = Date.parse(ts);
			if (options.sinceMs !== undefined && tsMs < options.sinceMs) continue;

			if (kind === "AUDIO") {
				const text = (c.transcription ?? c.text ?? "").trim();
				if (!text) continue;
				const device = c.device_name?.trim() || "Audio";
				const id = makeUniqueScreenpipeId(`audio:${c.chunk_id ?? `${ts}:${i}`}`, usedIds, i);
				items.push({
					source: "screenpipe",
					id,
					title: cleanLine(`Audio (${device})`, 120),
					summary: cleanLine(text, 320),
					timestamp: ts,
					updatedAt: ts,
					metadata: { kind: "audio", device, chunkId: c.chunk_id },
				});
			} else if (kind === "UI") {
				const app = c.app_name?.trim() || "Screen";
				const win = c.window_name?.trim() || "";
				const text = (c.text ?? "").trim();
				if (!win && !text) continue;
				const id = makeUniqueScreenpipeId(`ui:${c.id ?? c.frame_id ?? `${ts}:${i}`}`, usedIds, i);
				items.push({
					source: "screenpipe",
					id,
					title: cleanLine(win ? `${app} — ${win}` : app, 140),
					summary: cleanLine(text || win || app, 320),
					project: app,
					timestamp: ts,
					updatedAt: ts,
					metadata: { kind: "ui", app, window: win, ...(c.id !== undefined ? { uiId: c.id } : {}) },
				});
			} else {
				const app = c.app_name?.trim() || "Screen";
				const win = c.window_name?.trim() || "";
				const text = (c.text ?? "").trim();
				if (!win && !text) continue;
				const id = makeUniqueScreenpipeId(`ocr:${c.frame_id ?? `${ts}:${i}`}`, usedIds, i);
				items.push({
					source: "screenpipe",
					id,
					title: cleanLine(win ? `${app} — ${win}` : app, 140),
					summary: cleanLine(text || win || app, 320),
					project: app,
					timestamp: ts,
					updatedAt: ts,
					metadata: { kind: "ocr", app, window: win, frameId: c.frame_id },
				});
			}
		}

		items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
		const capped = items.slice(0, limit);
		return {
			items: capped,
			warnings: [],
			health: {
				source: "screenpipe",
				enabled: true,
				available: true,
				itemCount: capped.length,
			},
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			items: [],
			warnings: [`Screenpipe unavailable: ${cleanLine(msg, 120)}`],
			health: {
				source: "screenpipe",
				enabled: true,
				available: false,
				error: msg,
				permissionHint: `Ensure Screenpipe is running at ${baseUrl}`,
			},
		};
	}
}

export async function checkScreenpipeHealth(
	config: ActivitySourcesConfig,
	fetchFn: ActivityFetchFn = globalThis.fetch,
): Promise<ActivitySourceHealth> {
	if (!config.enabledSources.screenpipe) {
		return { source: "screenpipe", enabled: false, available: false };
	}
	const baseUrl = normalizeHttpBaseUrl(config.screenpipeUrl, DEFAULT_SCREENPIPE_URL);
	if (!baseUrl) {
		return { source: "screenpipe", enabled: true, available: false, error: "Invalid Screenpipe URL" };
	}
	try {
		const res = await fetchFn(`${baseUrl}/health`, {
			method: "GET",
			headers: buildScreenpipeHeaders(),
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		if (!res.ok) {
			return {
				source: "screenpipe",
				enabled: true,
				available: false,
				error: `HTTP ${res.status}`,
			};
		}
		const body = (await res.json().catch(() => null)) as { status?: unknown; message?: unknown } | null;
		if (body && typeof body.status === "string" && body.status.toLowerCase() === "error") {
			return {
				source: "screenpipe",
				enabled: true,
				available: false,
				error:
					typeof body.message === "string" && body.message.trim() ? body.message.trim() : "Screenpipe unhealthy",
			};
		}
		return {
			source: "screenpipe",
			enabled: true,
			available: true,
		};
	} catch (err) {
		return {
			source: "screenpipe",
			enabled: true,
			available: false,
			error: err instanceof Error ? err.message : String(err),
			permissionHint: `Ensure Screenpipe is running at ${baseUrl}`,
		};
	}
}

function isRelevantAwBucket(bucketId: string, bucket: AwBucket): boolean {
	const type = (bucket.type ?? "").toLowerCase();
	const id = bucketId.toLowerCase();
	return (
		type === "currentwindow" ||
		type === "web.tab.current" ||
		id.startsWith("aw-watcher-window") ||
		id.startsWith("aw-watcher-web")
	);
}

export async function readActivityWatchActivity(
	config: ActivitySourcesConfig,
	options: ActivityReadOptions = {},
	fetchFn: ActivityFetchFn = globalThis.fetch,
): Promise<ActivityReaderResult> {
	const enabled = config.enabledSources.activitywatch;
	if (!enabled) {
		return {
			items: [],
			warnings: [],
			health: { source: "activitywatch", enabled: false, available: false },
		};
	}

	const baseUrl = normalizeHttpBaseUrl(config.activityWatchUrl, DEFAULT_ACTIVITYWATCH_URL);
	if (!baseUrl) {
		return {
			items: [],
			warnings: ["Invalid ActivityWatch URL configured"],
			health: {
				source: "activitywatch",
				enabled: true,
				available: false,
				error: "Invalid ActivityWatch URL",
			},
		};
	}

	const limit = Math.min(50, Math.max(1, options.limit ?? DEFAULT_LIMIT));
	const warnings: string[] = [];

	try {
		const bucketsRes = await fetchFn(`${baseUrl}/api/0/buckets/`, {
			method: "GET",
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		if (!bucketsRes.ok) {
			return {
				items: [],
				warnings: [`ActivityWatch returned HTTP ${bucketsRes.status}`],
				health: {
					source: "activitywatch",
					enabled: true,
					available: false,
					error: `HTTP ${bucketsRes.status}`,
				},
			};
		}

		const bucketsObj = (await bucketsRes.json()) as Record<string, AwBucket>;
		const bucketEntries = Object.entries(bucketsObj)
			.filter(([id, meta]) => isRelevantAwBucket(id, meta ?? {}))
			.slice(0, MAX_AW_BUCKETS);

		const aggregated = new Map<
			string,
			{
				key: string;
				label: string;
				kind: "window" | "web";
				durationSec: number;
				eventCount: number;
				firstMs: number;
				lastMs: number;
				sampleTitles: Set<string>;
			}
		>();

		const eventFetches = await Promise.allSettled(
			bucketEntries.map(async ([bucketId, meta]) => {
				const params = new URLSearchParams({ limit: AW_EVENT_LIMIT });
				if (options.sinceMs !== undefined) {
					params.set("start", new Date(options.sinceMs).toISOString());
				}
				const url = `${baseUrl}/api/0/buckets/${encodeURIComponent(bucketId)}/events?${params.toString()}`;
				const res = await fetchFn(url, {
					method: "GET",
					headers: { Accept: "application/json" },
					signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
				});
				if (!res.ok) return { bucketId, meta, events: [] as AwEvent[] };
				const events = (await res.json()) as AwEvent[];
				return { bucketId, meta, events: Array.isArray(events) ? events : [] };
			}),
		);

		for (const settled of eventFetches) {
			if (settled.status !== "fulfilled") continue;
			const { bucketId, meta, events } = settled.value;
			const isWeb = (meta?.type ?? "").includes("web") || bucketId.toLowerCase().includes("web");
			for (const ev of events) {
				if (!ev?.data) continue;
				const tsMs = ev.timestamp ? Date.parse(ev.timestamp) : Number.NaN;
				if (!Number.isFinite(tsMs)) continue;
				if (options.sinceMs !== undefined && tsMs < options.sinceMs) continue;
				const durationSec =
					typeof ev.duration === "number" && Number.isFinite(ev.duration) ? Math.max(0, ev.duration) : 0;

				const app = typeof ev.data.app === "string" ? ev.data.app.trim() : "";
				const url = typeof ev.data.url === "string" ? ev.data.url.trim() : "";
				const title = typeof ev.data.title === "string" ? ev.data.title.trim() : "";

				const kind: "window" | "web" = isWeb || url ? "web" : "window";
				const label = kind === "web" ? extractDomain(url || title || "web") : app || title || "App";
				const key = `${kind}:${label.toLowerCase()}`;

				const existing = aggregated.get(key);
				if (!existing) {
					const sampleTitles = new Set<string>();
					if (title) sampleTitles.add(cleanLine(title, 80));
					aggregated.set(key, {
						key,
						label,
						kind,
						durationSec,
						eventCount: 1,
						firstMs: tsMs,
						lastMs: tsMs,
						sampleTitles,
					});
				} else {
					existing.durationSec += durationSec;
					existing.eventCount += 1;
					existing.firstMs = Math.min(existing.firstMs, tsMs);
					existing.lastMs = Math.max(existing.lastMs, tsMs);
					if (title && existing.sampleTitles.size < 4) existing.sampleTitles.add(cleanLine(title, 80));
				}
			}
		}

		const items: ActivityItem[] = [...aggregated.values()]
			.sort((a, b) => b.durationSec - a.durationSec || b.lastMs - a.lastMs)
			.slice(0, limit)
			.map(block => {
				const titlesPreview = [...block.sampleTitles].join("; ");
				return {
					source: "activitywatch",
					id: block.key,
					title: cleanLine(
						`${block.kind === "web" ? "Web" : "App"}: ${block.label} (${formatDuration(block.durationSec)})`,
						140,
					),
					summary: cleanLine(
						titlesPreview
							? `${formatDuration(block.durationSec)} across ${block.eventCount} event(s) — ${titlesPreview}`
							: `${formatDuration(block.durationSec)} across ${block.eventCount} event(s)`,
						320,
					),
					project: block.label,
					timestamp: new Date(block.firstMs).toISOString(),
					updatedAt: new Date(block.lastMs).toISOString(),
					metadata: {
						kind: block.kind,
						label: block.label,
						durationSec: Math.round(block.durationSec),
						eventCount: block.eventCount,
					},
				} satisfies ActivityItem;
			});

		return {
			items,
			warnings,
			health: {
				source: "activitywatch",
				enabled: true,
				available: true,
				itemCount: items.length,
			},
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			items: [],
			warnings: [`ActivityWatch unavailable: ${cleanLine(msg, 120)}`],
			health: {
				source: "activitywatch",
				enabled: true,
				available: false,
				error: msg,
				permissionHint: `Ensure ActivityWatch server is running at ${baseUrl}`,
			},
		};
	}
}

export async function checkActivityWatchHealth(
	config: ActivitySourcesConfig,
	fetchFn: ActivityFetchFn = globalThis.fetch,
): Promise<ActivitySourceHealth> {
	if (!config.enabledSources.activitywatch) {
		return { source: "activitywatch", enabled: false, available: false };
	}
	const baseUrl = normalizeHttpBaseUrl(config.activityWatchUrl, DEFAULT_ACTIVITYWATCH_URL);
	if (!baseUrl) {
		return { source: "activitywatch", enabled: true, available: false, error: "Invalid ActivityWatch URL" };
	}
	try {
		const res = await fetchFn(`${baseUrl}/api/0/buckets/`, {
			method: "GET",
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		return {
			source: "activitywatch",
			enabled: true,
			available: res.ok,
			...(res.ok ? {} : { error: `HTTP ${res.status}` }),
		};
	} catch (err) {
		return {
			source: "activitywatch",
			enabled: true,
			available: false,
			error: err instanceof Error ? err.message : String(err),
			permissionHint: `Ensure ActivityWatch server is running at ${baseUrl}`,
		};
	}
}
