import { afterEach, describe, expect, test } from "bun:test";
import {
	BOT_EVENT_FILTER_TYPES,
	isBotContainerName,
	isSessionSettledFrame,
	normalizeCommandCallArgs,
	RequestBodyError,
	readLimitedBody,
	readLimitedJson,
	SupervisorClient,
	SupervisorHttpError,
	timingSafeTokenEqual,
	validateCommandEnv,
} from "./supervisor-client";

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

describe("supervisor-client Tier-1 security helpers & HTTP/WS client suite", () => {
	test("timingSafeTokenEqual and isBotContainerName validate strict auth & container name formats", () => {
		expect(timingSafeTokenEqual("tok-secret-123", "tok-secret-123")).toBe(true);
		expect(timingSafeTokenEqual("tok-secret-123", "tok-secret-124")).toBe(false);
		expect(timingSafeTokenEqual("short", "longer-token")).toBe(false);
		expect(timingSafeTokenEqual("", "")).toBe(false);

		expect(isBotContainerName("omp-bot-12345678-1234-4123-8123-123456789abc")).toBe(true);
		expect(isBotContainerName("omp-bot-not-a-uuid")).toBe(false);
		expect(isBotContainerName("other-12345678-1234-4123-8123-123456789abc")).toBe(false);
	});

	test("validateCommandEnv rejects reserved keys, invalid keys, NUL bytes, and oversized env maps", () => {
		expect(validateCommandEnv(undefined)).toBeUndefined();
		expect(validateCommandEnv({})).toBeUndefined();
		expect(validateCommandEnv({ MY_KEY_1: "ok-val" })).toEqual({ MY_KEY_1: "ok-val" });

		// Reserved keys rejected
		for (const reserved of ["PATH", "HOME", "LD_PRELOAD", "NODE_OPTIONS", "SUPERVISOR_TOKEN", "DOCKER_HOST"]) {
			expect(() => validateCommandEnv({ [reserved]: "evil" })).toThrow(RequestBodyError);
		}
		// Lowercase / bad format / NUL rejected
		expect(() => validateCommandEnv({ lowercase: "1" })).toThrow(RequestBodyError);
		expect(() => validateCommandEnv({ BAD_VAL: "has\0nul" })).toThrow(RequestBodyError);
		expect(() => validateCommandEnv(["not-an-object"])).toThrow(RequestBodyError);

		// > 128 entries rejected
		const tooMany: Record<string, string> = {};
		for (let i = 0; i < 129; i += 1) tooMany[`KEY_${i}`] = "1";
		expect(() => validateCommandEnv(tooMany)).toThrow(RequestBodyError);
	});

	test("normalizeCommandCallArgs, BOT_EVENT_FILTER_TYPES, and isSessionSettledFrame behave consistently", () => {
		expect(normalizeCommandCallArgs("hello", { timeoutMs: 5_000, env: { A: "1" } })).toEqual({
			stdin: "hello",
			timeoutMs: 5_000,
			env: { A: "1" },
		});
		expect(normalizeCommandCallArgs({ stdin: "hi", timeoutMs: 1_000 }, { timeoutMs: 9_000 })).toEqual({
			stdin: "hi",
			timeoutMs: 1_000,
			env: undefined,
		});
		expect(BOT_EVENT_FILTER_TYPES).toContain("manual_compaction_start");
		expect(BOT_EVENT_FILTER_TYPES).toContain("manual_compaction_end");
		expect(BOT_EVENT_FILTER_TYPES).toContain("tool_stream_update");
		expect(isSessionSettledFrame({ type: "session_settled" })).toBe(true);
		expect(isSessionSettledFrame({ type: "agent_end" })).toBe(false);
		expect(isSessionSettledFrame(null)).toBe(false);
	});

	test("readLimitedBody & readLimitedJson enforce Content-Length and streaming byte caps (413) and parse errors (400)", async () => {
		// Content-Length pre-check rejects immediately with 413
		const bigDeclared = new Request("http://127.0.0.1/test", {
			method: "POST",
			headers: { "content-length": "1000" },
			body: "small",
		});
		await expect(readLimitedBody(bigDeclared, 50)).rejects.toMatchObject({ status: 413 });

		// Streaming overflow without content-length rejects with 413
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(40));
				controller.enqueue(new Uint8Array(40));
				controller.close();
			},
		});
		const streamReq = new Request("http://127.0.0.1/test", { method: "POST", body: stream });
		await expect(readLimitedBody(streamReq, 50)).rejects.toMatchObject({ status: 413 });

		// Valid JSON parses cleanly; malformed JSON throws 400
		const okReq = new Request("http://127.0.0.1/test", {
			method: "POST",
			body: JSON.stringify({ ok: true, count: 3 }),
		});
		expect(await readLimitedJson<{ ok: boolean; count: number }>(okReq, 1024)).toEqual({ ok: true, count: 3 });

		const badJson = new Request("http://127.0.0.1/test", { method: "POST", body: "{not-json" });
		await expect(readLimitedJson(badJson, 1024)).rejects.toMatchObject({ status: 400 });
	});

	test("SupervisorClient sends Bearer auth, encodes query params, maps SupervisorHttpError status codes, and supports file CRUD + applyAgentSeed", async () => {
		const recorded: Array<{ method: string; path: string; auth: string | null; body?: string }> = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const url = new URL(req.url);
				const body = req.method === "POST" || req.method === "PUT" ? await req.text() : undefined;
				recorded.push({
					method: req.method,
					path: `${url.pathname}${url.search}`,
					auth: req.headers.get("authorization"),
					body,
				});
				if (url.pathname.endsWith("/file") && req.method === "GET") {
					return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
				}
				if (url.pathname.endsWith("/files") && req.method === "GET") {
					return Response.json({ entries: [{ name: "a.txt", path: "a.txt", kind: "file", size: 4, mtime: 1 }] });
				}
				if (url.pathname.endsWith("/stats")) {
					return Response.json({ error: "Container not running" }, { status: 409 });
				}
				if (url.pathname.endsWith("/apply-seed")) {
					return Response.json({ ok: true, seedDirUpdated: true });
				}
				return Response.json({ ok: true });
			},
		});
		cleanups.push(() => {
			void server.stop(true);
		});

		const client = new SupervisorClient(`http://127.0.0.1:${server.port}/`, "sup-secret-token");
		const botId = "12345678-1234-4123-8123-123456789abc";

		const entries = await client.listFiles(botId, "/data/workspace/my dir");
		expect(entries).toHaveLength(1);
		expect(recorded[0]?.auth).toBe("Bearer sup-secret-token");
		expect(recorded[0]?.path).toContain("path=%2Fdata%2Fworkspace%2Fmy%20dir");

		const bytes = await client.readFile(botId, "/data/workspace/a.txt");
		expect([...bytes]).toEqual([1, 2, 3, 4]);

		await client.mkdir(botId, "/data/workspace/sub");
		await client.renameFile(botId, "/data/workspace/a.txt", "/data/workspace/sub/b.txt");
		await client.deleteFile(botId, "/data/workspace/sub", { recursive: true });
		expect(recorded.some(r => r.method === "DELETE" && r.path.includes("recursive=1"))).toBe(true);

		const seedRes = await client.applyAgentSeed("H4sIAAAAAAAAAwMAAAAAAAAAAAA=", [botId], {
			preferSeed: true,
			removedProviders: ["good-prov", "bad/prov;rm"],
		});
		expect(seedRes.ok).toBe(true);
		const seedReq = recorded.find(r => r.path.includes("/apply-seed"));
		expect(seedReq?.path).toContain("preferSeed=1");
		expect(seedReq?.path).toContain("removedProviders=good-prov");
		expect(seedReq?.path).not.toContain("bad%2Fprov");

		// Non-2xx surfaces SupervisorHttpError with exact statusCode
		let caught: unknown = null;
		try {
			await client.getContainerStats(botId);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(SupervisorHttpError);
		expect((caught as SupervisorHttpError).status).toBe(409);
	});
});
