import { afterEach, describe, expect, test } from "bun:test";
import { type SupervisorContainerInspection, startSupervisor } from "./supervisor";
import { isBotContainerName } from "./supervisor-client";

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
	const server = startSupervisor(0, { inspectContainer: inspect, token: "s".repeat(43) });
	// Keep the helper's URL credential aligned with the server's configured token.
	cleanups.push(() => server.stop(true));
	return {
		baseUrl: `http://127.0.0.1:${server.port}`,
		token: encodeURIComponent("s".repeat(43)),
	};
}

const ROUTINE_TOKEN = "r".repeat(43);

function execUrl(inspect: (name: string) => Promise<SupervisorContainerInspection>, container: string): string {
	const { baseUrl, token } = supervisorUrl(inspect);
	return `${baseUrl}/exec?token=${token}&container=${encodeURIComponent(container)}`;
}

function execHeaders(): HeadersInit {
	return { "x-omp-bot-routine-token": ROUTINE_TOKEN };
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

	test("rejects an arbitrary container before inspection", async () => {
		let inspections = 0;
		const response = await fetch(
			execUrl(async () => {
				inspections++;
				return { exists: true, attached: true };
			}, "default"),
		);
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
		const response = await fetch(`${baseUrl}/containers/${id}/exec?token=${token}&container=default`);
		expect(response.status).toBe(400);
		expect(inspections).toBe(0);
	});

	test("rejects missing containers", async () => {
		const response = await fetch(
			execUrl(async () => ({ exists: false, attached: false }), `omp-bot-${"a".repeat(36)}`),
		);
		expect(response.status).toBe(404);
	});

	test("rejects containers outside the omp-bot network", async () => {
		const response = await fetch(
			execUrl(async () => ({ exists: true, attached: false }), `omp-bot-${"a".repeat(36)}`),
		);
		expect(response.status).toBe(403);
	});

	test("rejects command and file exec outside the omp-bot network", async () => {
		const { baseUrl, token } = supervisorUrl(async () => ({ exists: true, attached: false }));
		const id = "a".repeat(36);
		const command = await fetch(`${baseUrl}/containers/${id}/command?token=${token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ args: ["true"] }),
		});
		expect(command.status).toBe(403);
		const file = await fetch(`${baseUrl}/containers/${id}/file?token=${token}&path=%2Fdata%2Ftest`, {
			method: "POST",
			body: "test",
		});
		expect(file.status).toBe(403);
	});

	test("allows an attached container to reach the WebSocket upgrade", async () => {
		const container = `omp-bot-${"b".repeat(36)}`;
		let inspected = "";
		const response = await fetch(
			execUrl(async name => {
				inspected = name;
				return { exists: true, attached: true };
			}, container),
			{ headers: execHeaders() },
		);
		expect(inspected).toBe(container);
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ error: "WebSocket upgrade failed" });
	});

	test("rejects an attached container without a routine callback token", async () => {
		const response = await fetch(
			execUrl(async () => ({ exists: true, attached: true }), `omp-bot-${"c".repeat(36)}`),
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "A valid routine callback token is required." });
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
		const response = await fetch(`http://127.0.0.1:${server.port}/containers/${id}?token=${token}`, {
			method: "DELETE",
		});
		expect(response.status).toBe(200);
		expect(removed).toEqual([`omp-bot-${id}-data`]);
	});
});
