import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildGatewayModelsYaml,
	parseDockerMemoryMb,
	parseDockerStatsJson,
	type SupervisorContainerInspection,
	startSupervisor,
	updateAuthGatewayClientsFile,
	validateContainerFilePath,
	validateExecInitMessage,
	validateVncAssetPath,
} from "./supervisor";
import { isBotContainerName, timingSafeTokenEqual } from "./supervisor-client";

const originalSupervisorToken = process.env.SUPERVISOR_TOKEN;

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	if (originalSupervisorToken === undefined) delete process.env.SUPERVISOR_TOKEN;
	else process.env.SUPERVISOR_TOKEN = originalSupervisorToken;
});

function supervisorUrl(inspect: (name: string) => Promise<SupervisorContainerInspection>): {
	baseUrl: string;
	token: string;
} {
	const token = "s".repeat(43);
	const server = startSupervisor(0, { inspectContainer: inspect, token });
	cleanups.push(() => server.stop(true));
	return {
		baseUrl: `http://127.0.0.1:${server.port}`,
		token,
	};
}

const ROUTINE_TOKEN = "r".repeat(43);

function bearerHeaders(token: string, extra?: Record<string, string>): HeadersInit {
	return {
		authorization: `Bearer ${token}`,
		...(extra ?? {}),
	};
}

function execRequest(
	inspect: (name: string) => Promise<SupervisorContainerInspection>,
	container: string,
	extraHeaders?: Record<string, string>,
): { url: string; headers: HeadersInit } {
	const { baseUrl, token } = supervisorUrl(inspect);
	return {
		url: `${baseUrl}/exec?container=${encodeURIComponent(container)}`,
		headers: bearerHeaders(token, extraHeaders),
	};
}

describe("supervisor exec container boundary", () => {
	test("accepts only exact omp-bot container names", () => {
		expect(isBotContainerName(`omp-bot-${"a".repeat(36)}`)).toBe(true);
		for (const invalid of [
			"default",
			`omp-bot-${"a".repeat(35)}`,
			`omp-bot-${"a".repeat(37)}`,
			`omp-bot-${"A".repeat(36)}`,
			`omp-bot-${"g".repeat(36)}`,
			`omp-bot-${"a".repeat(36)}-extra`,
		]) {
			expect(isBotContainerName(invalid)).toBe(false);
		}
	});

	test("rejects query-string token authentication and requires Authorization Bearer header", async () => {
		const { baseUrl, token } = supervisorUrl(async () => ({ exists: true, attached: true }));
		const id = "a".repeat(36);
		const queryOnly = await fetch(`${baseUrl}/containers/${id}?token=${encodeURIComponent(token)}`);
		expect(queryOnly.status).toBe(401);
		const execQueryOnly = await fetch(
			`${baseUrl}/exec?token=${encodeURIComponent(token)}&container=${encodeURIComponent(`omp-bot-${id}`)}`,
		);
		expect(execQueryOnly.status).toBe(401);
	});

	test("rejects an arbitrary container before inspection", async () => {
		let inspections = 0;
		const req = execRequest(async () => {
			inspections++;
			return { exists: true, attached: true };
		}, "default");
		const response = await fetch(req.url, { headers: req.headers });
		expect(response.status).toBe(400);
		expect(inspections).toBe(0);
	});

	test("does not let the container-scoped exec route override its canonical name", async () => {
		let inspections = 0;
		const { baseUrl, token } = supervisorUrl(async () => {
			inspections++;
			return { exists: true, attached: true };
		});
		const id = "a".repeat(36);
		const response = await fetch(`${baseUrl}/containers/${id}/exec?container=default`, {
			headers: bearerHeaders(token),
		});
		expect(response.status).toBe(400);
		expect(inspections).toBe(0);
	});

	test("rejects missing containers", async () => {
		const req = execRequest(async () => ({ exists: false, attached: false }), `omp-bot-${"a".repeat(36)}`);
		const response = await fetch(req.url, { headers: req.headers });
		expect(response.status).toBe(404);
	});

	test("rejects containers outside the omp-bot network", async () => {
		const req = execRequest(async () => ({ exists: true, attached: false }), `omp-bot-${"a".repeat(36)}`);
		const response = await fetch(req.url, { headers: req.headers });
		expect(response.status).toBe(403);
	});

	test("rejects command and file exec outside the omp-bot network", async () => {
		const { baseUrl, token } = supervisorUrl(async () => ({ exists: true, attached: false }));
		const id = "a".repeat(36);
		const command = await fetch(`${baseUrl}/containers/${id}/command`, {
			method: "POST",
			headers: bearerHeaders(token, { "content-type": "application/json" }),
			body: JSON.stringify({ args: ["true"] }),
		});
		expect(command.status).toBe(403);
		const file = await fetch(`${baseUrl}/containers/${id}/file?path=%2Fdata%2Ftest`, {
			method: "POST",
			headers: bearerHeaders(token),
			body: "test",
		});
		expect(file.status).toBe(403);
	});

	test("allows an attached container to reach the WebSocket upgrade with Bearer auth", async () => {
		const container = `omp-bot-${"b".repeat(36)}`;
		let inspected = "";
		const req = execRequest(
			async name => {
				inspected = name;
				return { exists: true, attached: true };
			},
			container,
			{ "x-omp-bot-routine-token": ROUTINE_TOKEN },
		);
		const response = await fetch(req.url, { headers: req.headers });
		expect(inspected).toBe(container);
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ error: "WebSocket upgrade failed" });
	});

	test("rejects malformed routine callback token header when provided", async () => {
		const req = execRequest(async () => ({ exists: true, attached: true }), `omp-bot-${"c".repeat(36)}`, {
			"x-omp-bot-routine-token": "bad!",
		});
		const response = await fetch(req.url, { headers: req.headers });
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "Invalid routine callback token." });
	});

	test("validates exec_init payload fields and VNC asset paths", () => {
		expect(
			validateExecInitMessage({
				type: "exec_init",
				model: "claude-sonnet-4",
				instructions: "A".repeat(12_000),
				actMode: "on",
				computerEnabled: true,
				computerTakeover: "fallback",
				crossInstance: false,
			}),
		).toMatchObject({ ok: true });
		expect(validateExecInitMessage({ type: "prompt" })).toMatchObject({ ok: false });
		expect(validateExecInitMessage({ type: "exec_init", actMode: "invalid" })).toMatchObject({ ok: false });
		expect(validateExecInitMessage({ type: "exec_init", computerTakeover: "bogus" })).toMatchObject({ ok: false });

		expect(validateVncAssetPath("")).toBe("vnc.html");
		expect(validateVncAssetPath("app/ui.js")).toBe("app/ui.js");
		expect(validateVncAssetPath("../etc/passwd")).toBeNull();
		expect(validateVncAssetPath("secret.txt")).toBeNull();
	});

	test("atomically mints and revokes per-bot scoped tokens in auth-gateway clients file", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gw-test-"));
		try {
			const clientsFile = path.join(tmpDir, "gateway-clients.json");
			const digest = "a".repeat(64);
			await updateAuthGatewayClientsFile(clientsFile, "bot-1", {
				tokenSha256: digest,
				models: ["anthropic/*"],
			});
			const first = JSON.parse(await fs.readFile(clientsFile, "utf8")) as Record<string, unknown>;
			expect(first["bot-1"]).toEqual({ tokenSha256: digest, models: ["anthropic/*"] });

			await updateAuthGatewayClientsFile(clientsFile, "bot-1", null);
			const second = JSON.parse(await fs.readFile(clientsFile, "utf8")) as Record<string, unknown>;
			expect(second["bot-1"]).toBeUndefined();

			const yaml = buildGatewayModelsYaml("http://gateway:4000/", "tok-123");
			expect(yaml).toContain('transport: "pi-native"');
			expect(yaml).toContain('baseUrl: "http://gateway:4000"');
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("fails closed when no supervisor token is configured", async () => {
		const server = startSupervisor(0, { token: "" });
		cleanups.push(() => server.stop(true));
		const response = await fetch(`http://127.0.0.1:${server.port}/containers`);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: "Supervisor token is not configured." });
	});

	test("purges the per-bot volume when deleting its container", async () => {
		const removed: string[] = [];
		const token = "s".repeat(43);
		const server = startSupervisor(0, {
			token,
			deleteVolume: async name => {
				removed.push(name);
			},
		});
		cleanups.push(() => server.stop(true));
		const id = "d".repeat(36);
		const response = await fetch(`http://127.0.0.1:${server.port}/containers/${id}`, {
			method: "DELETE",
			headers: bearerHeaders(token),
		});
		expect(response.status).toBe(200);
		expect(removed).toEqual([`omp-bot-${id}-data`]);
	});

	test("blocks container file path traversal in defense-in-depth and rejects via HTTP 400", async () => {
		expect(validateContainerFilePath("/data/workspace/app.ts")).toBe("/data/workspace/app.ts");
		expect(validateContainerFilePath("/data")).toBe("/data");
		expect(validateContainerFilePath("/data/workspace/../secret")).toBeNull();
		expect(validateContainerFilePath("/etc/passwd")).toBeNull();
		expect(validateContainerFilePath("/data/workspace/a\0b")).toBeNull();
		expect(validateContainerFilePath("relative/path")).toBeNull();

		const { baseUrl, token } = supervisorUrl(async () => ({ exists: true, attached: true }));
		const id = "e".repeat(36);
		const traversalRead = await fetch(
			`${baseUrl}/containers/${id}/file?path=${encodeURIComponent("/data/../etc/passwd")}`,
			{ headers: bearerHeaders(token) },
		);
		expect(traversalRead.status).toBe(400);
		const traversalList = await fetch(`${baseUrl}/containers/${id}/files?path=${encodeURIComponent("/etc")}`, {
			headers: bearerHeaders(token),
		});
		expect(traversalList.status).toBe(400);
	});

	test("parses Docker container stats units and uses constant-time token comparison", () => {
		expect(parseDockerMemoryMb("512MiB")).toBeCloseTo(512, 1);
		expect(parseDockerMemoryMb("2.5GiB")).toBeCloseTo(2560, 1);
		expect(parseDockerMemoryMb("1024KiB")).toBeCloseTo(1, 1);
		expect(parseDockerMemoryMb("invalid")).toBeNull();

		const stats = parseDockerStatsJson(
			"bot-1",
			{
				id: "cid",
				name: "omp-bot-1",
				state: "running",
				ip: "172.18.0.5",
				profile: "headless",
				image: "ghcr.io/nornzach/omp-bot-headless:latest",
				startedAt: Date.now() - 12_000,
			},
			JSON.stringify({ CPUPerc: "3.45%", MemUsage: "84.2MiB / 1GiB", MemPerc: "8.22%", PIDs: "14" }),
		);
		expect(stats.profile).toBe("headless");
		expect(stats.cpuPercent).toBe(3.5);
		expect(stats.memoryUsageMb).toBe(84.2);
		expect(stats.memoryLimitMb).toBe(1024);
		expect(stats.memoryPercent).toBe(8.2);
		expect(stats.pids).toBe(14);
		expect(stats.uptimeSec).toBeGreaterThanOrEqual(11);

		expect(timingSafeTokenEqual("abc", "abc")).toBe(true);
		expect(timingSafeTokenEqual("abc", "abd")).toBe(false);
		expect(timingSafeTokenEqual("abc", "abcd")).toBe(false);
		expect(timingSafeTokenEqual("", "")).toBe(false);
	});

	test("routes POST /containers/:id/extract-workspace and /apply-seed without 404", async () => {
		const { baseUrl, token } = supervisorUrl(async () => ({ exists: true, attached: true }));
		const botId = "11111111-1111-4111-8111-111111111111";

		const extractRes = await fetch(`${baseUrl}/containers/${botId}/extract-workspace`, {
			method: "POST",
			headers: bearerHeaders(token, { "content-type": "application/gzip" }),
			body: new Uint8Array(0),
		});
		expect(extractRes.status).toBe(200);

		const seedRes = await fetch(`${baseUrl}/containers/${botId}/apply-seed`, {
			method: "POST",
			headers: bearerHeaders(token, { "content-type": "application/gzip" }),
			body: new Uint8Array(0),
		});
		expect(seedRes.status).toBe(200);
	});
});
