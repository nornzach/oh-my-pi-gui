import { describe, expect, it } from "vitest";
import {
	DEFAULT_BOT_HOST_PORT,
	findMatchingSavedRemoteHost,
	getSavedHostCandidateUrls,
	isLocalDockerHostUrl,
	matchesSavedRemoteHost,
	normalizeHostUrl,
} from "./bot-host-url";

describe("bot-host-url shared helpers", () => {
	it("normalizes host URLs consistently across schemes, casing, default ports, and trailing slashes", () => {
		expect(normalizeHostUrl("https://Bots.Example.COM:443///")).toBe("https://bots.example.com");
		expect(normalizeHostUrl("http://100.64.0.10:80/")).toBe("http://100.64.0.10");
		expect(normalizeHostUrl("100.64.0.10:8080/")).toBe("http://100.64.0.10:8080");
		expect(normalizeHostUrl("http://[::1]:4195///")).toBe("http://[::1]:4195");
		expect(normalizeHostUrl("   ")).toBe("");
		expect(normalizeHostUrl(null)).toBe("");
		expect(normalizeHostUrl(undefined)).toBe("");
	});

	it("builds ordered, deduplicated candidate URLs including baseUrl, publicUrl, and sshHost:hostPort", () => {
		expect(
			getSavedHostCandidateUrls({
				baseUrl: "https://expired.trycloudflare.com/",
				publicUrl: "https://bots.example.com/",
				sshHost: "100.90.162.47",
				hostPort: 8080,
			}),
		).toEqual(["https://expired.trycloudflare.com", "https://bots.example.com", "http://100.90.162.47:8080"]);

		// Defaults hostPort to 18780 when omitted, and brackets bare IPv6 sshHost.
		expect(DEFAULT_BOT_HOST_PORT).toBe(18780);
		expect(
			getSavedHostCandidateUrls({
				baseUrl: "https://tunnel.trycloudflare.com",
				sshHost: "fd7a:115c:a1e0::1",
			}),
		).toEqual(["https://tunnel.trycloudflare.com", "http://[fd7a:115c:a1e0::1]:18780"]);

		// Deduplicates equivalent canonical URLs and respects primaryUrl first.
		expect(
			getSavedHostCandidateUrls(
				{
					baseUrl: "https://BOTS.example.com:443/",
					publicUrl: "https://bots.example.com",
					sshHost: "100.90.162.47",
					hostPort: 8080,
				},
				"http://100.90.162.47:8080/",
			),
		).toEqual(["http://100.90.162.47:8080", "https://bots.example.com"]);
	});

	it("identifies loopback Local Docker URLs on default port 18780 and legacy ports 8080 and 4195", () => {
		expect(isLocalDockerHostUrl("http://127.0.0.1:18780")).toBe(true);
		expect(isLocalDockerHostUrl("http://localhost:18780/")).toBe(true);
		expect(isLocalDockerHostUrl("http://[::1]:18780")).toBe(true);
		expect(isLocalDockerHostUrl("http://127.0.0.1:8080")).toBe(true);
		expect(isLocalDockerHostUrl("http://localhost:8080/")).toBe(true);
		expect(isLocalDockerHostUrl("http://[::1]:8080")).toBe(true);
		expect(isLocalDockerHostUrl("http://127.0.0.1:4195")).toBe(true);
		expect(isLocalDockerHostUrl("http://localhost:4195")).toBe(true);
		expect(isLocalDockerHostUrl("http://[::1]:4195")).toBe(true);
		expect(isLocalDockerHostUrl("http://100.90.162.47:18780")).toBe(false);
		expect(isLocalDockerHostUrl("http://100.90.162.47:8080")).toBe(false);
		expect(isLocalDockerHostUrl("https://vps.example.com")).toBe(false);
		expect(isLocalDockerHostUrl("http://127.0.0.1:9999")).toBe(false);
	});

	it("matches saved hosts across baseUrl, publicUrl, and direct sshHost:hostPort failover URLs", () => {
		const host = {
			id: "mac-studio",
			name: "Mac Studio",
			baseUrl: "https://quick.trycloudflare.com/",
			publicUrl: "https://bots.my-domain.com:443/",
			sshHost: "100.64.0.10",
			hostPort: 8080,
		};

		expect(matchesSavedRemoteHost(host, "https://quick.trycloudflare.com")).toBe(true);
		expect(matchesSavedRemoteHost(host, "https://BOTS.my-domain.com/")).toBe(true);
		expect(matchesSavedRemoteHost(host, "http://100.64.0.10:8080/")).toBe(true);
		expect(matchesSavedRemoteHost(host, "http://100.64.0.10:4195")).toBe(false);
		expect(matchesSavedRemoteHost(host, "")).toBe(false);
		expect(matchesSavedRemoteHost(null, "https://quick.trycloudflare.com")).toBe(false);
	});

	it("finds matching saved hosts prioritizing exact baseUrl match before candidate failover match", () => {
		const hosts = [
			{
				id: "host-tunnel",
				name: "Tunnel Host",
				baseUrl: "https://old.trycloudflare.com",
				publicUrl: "https://shared.example.com",
				sshHost: "100.64.0.10",
				hostPort: 8080,
			},
			{
				id: "host-direct",
				name: "Direct Host",
				baseUrl: "http://100.64.0.10:8080",
				sshHost: "100.64.0.10",
				hostPort: 8080,
			},
		];

		// Exact baseUrl match wins over earlier host's sshHost:hostPort candidate.
		expect(findMatchingSavedRemoteHost(hosts, "http://100.64.0.10:8080/")?.id).toBe("host-direct");
		// Failover publicUrl matches host-tunnel.
		expect(findMatchingSavedRemoteHost(hosts, "https://shared.example.com:443/")?.id).toBe("host-tunnel");
		// Unrelated URL returns undefined.
		expect(findMatchingSavedRemoteHost(hosts, "http://100.64.0.99:4195")).toBeUndefined();
	});
});
