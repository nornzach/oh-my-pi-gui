/**
 * The settings check and the spawn guard both trust this split, so it has to
 * match what Bun's fetch does. Each row was run against Bun 1.4.4: the refused
 * forms fail with UnsupportedProxyProtocol, the rest reach the network.
 */
import { describe, expect, it } from "vitest";
import {
	isSupportedHttpProxyUrl,
	isUnsupportedProxyUrl,
	LOCAL_NO_PROXY,
	mergeNoProxy,
	resolveHttpProxyForUrl,
	rewriteLoopbackProxyForDocker,
} from "./proxy";

describe("isUnsupportedProxyUrl", () => {
	it.each([
		"socks5://127.0.0.1:1085",
		"socks5h://127.0.0.1:1085",
		"socks4://127.0.0.1:1085",
		"socks://127.0.0.1:1085",
		"SOCKS5://127.0.0.1:1085",
		"  socks5://127.0.0.1:1085",
		"ftp://127.0.0.1:1085",
	])("refuses %s", value => {
		expect(isUnsupportedProxyUrl(value)).toBe(true);
	});

	it.each([
		"http://127.0.0.1:7890",
		"https://127.0.0.1:7890",
		"HTTP://127.0.0.1:7890",
		"127.0.0.1:7890",
		"localhost:7890",
		"",
	])("accepts %j", value => {
		expect(isUnsupportedProxyUrl(value)).toBe(false);
	});
});

describe("isSupportedHttpProxyUrl", () => {
	it.each([
		"http://127.0.0.1:7890",
		"https://proxy.example.com:8443",
		"http://user:pass@127.0.0.1:7890/path",
		"HTTP://[::1]:7890",
		"  http://127.0.0.1:7890  ",
	])("accepts valid HTTP/HTTPS proxy URL %s", value => {
		expect(isSupportedHttpProxyUrl(value)).toBe(true);
	});

	it.each([
		"socks5://127.0.0.1:1080",
		"socks5h://127.0.0.1:1080",
		"socks4://127.0.0.1:1080",
		"ftp://proxy.example.com:21",
		"127.0.0.1:7890",
		"http://",
		"http://127.0.0.1:7890\nX-Injected: 1",
		"http://127.0.0.1:7890 extra",
		"",
		"   ",
	])("rejects unsupported or invalid proxy URL %j", value => {
		expect(isSupportedHttpProxyUrl(value)).toBe(false);
	});
});

describe("rewriteLoopbackProxyForDocker", () => {
	it("rewrites loopback hostnames while preserving credentials, port, and path", () => {
		expect(rewriteLoopbackProxyForDocker("http://127.0.0.1:7890")).toEqual({
			url: "http://host.docker.internal:7890",
			rewritten: true,
		});
		expect(rewriteLoopbackProxyForDocker("http://user:secret@localhost:7890/proxy")).toEqual({
			url: "http://user:secret@host.docker.internal:7890/proxy",
			rewritten: true,
		});
		expect(rewriteLoopbackProxyForDocker("https://[::1]:8443")).toEqual({
			url: "https://host.docker.internal:8443",
			rewritten: true,
		});
		expect(rewriteLoopbackProxyForDocker("http://0.0.0.0:7890")).toEqual({
			url: "http://host.docker.internal:7890",
			rewritten: true,
		});
		expect(rewriteLoopbackProxyForDocker("http://127.0.0.2:7890", "172.17.0.1")).toEqual({
			url: "http://172.17.0.1:7890",
			rewritten: true,
		});
		// IPv4-mapped IPv6 loopback, trailing-dot localhost., and *.localhost subdomains
		expect(rewriteLoopbackProxyForDocker("http://[::ffff:127.0.0.1]:7890")).toEqual({
			url: "http://host.docker.internal:7890",
			rewritten: true,
		});
		expect(rewriteLoopbackProxyForDocker("http://localhost.:7890")).toEqual({
			url: "http://host.docker.internal:7890",
			rewritten: true,
		});
		expect(rewriteLoopbackProxyForDocker("http://proxy.localhost:7890")).toEqual({
			url: "http://host.docker.internal:7890",
			rewritten: true,
		});
	});

	it("leaves non-loopback and unparseable proxy URLs untouched", () => {
		expect(rewriteLoopbackProxyForDocker("http://192.168.1.50:7890")).toEqual({
			url: "http://192.168.1.50:7890",
			rewritten: false,
		});
		expect(rewriteLoopbackProxyForDocker("http://[::ffff:192.168.1.50]:7890")).toEqual({
			url: "http://[::ffff:192.168.1.50]:7890",
			rewritten: false,
		});
		expect(rewriteLoopbackProxyForDocker("http://notlocalhost:7890")).toEqual({
			url: "http://notlocalhost:7890",
			rewritten: false,
		});
		expect(rewriteLoopbackProxyForDocker("https://proxy.corp.example:3128")).toEqual({
			url: "https://proxy.corp.example:3128",
			rewritten: false,
		});
		expect(rewriteLoopbackProxyForDocker("not-a-url")).toEqual({
			url: "not-a-url",
			rewritten: false,
		});
		expect(rewriteLoopbackProxyForDocker("")).toEqual({
			url: "",
			rewritten: false,
		});
	});
});

describe("resolveHttpProxyForUrl", () => {
	it("respects PI_PROXY > protocol-specific > ALL_PROXY precedence across https/wss and http/ws", () => {
		const env = {
			PI_PROXY: "http://pi.proxy:7890",
			HTTPS_PROXY: "http://https.proxy:8080",
			HTTP_PROXY: "http://http.proxy:8081",
			ALL_PROXY: "http://all.proxy:8082",
		};
		expect(resolveHttpProxyForUrl("https://api.anthropic.com/v1/messages", env)).toBe("http://pi.proxy:7890");
		expect(resolveHttpProxyForUrl("wss://gateway.discord.gg/?v=10", env)).toBe("http://pi.proxy:7890");

		const noPi = { ...env, PI_PROXY: "" };
		expect(resolveHttpProxyForUrl("https://api.openai.com/v1", noPi)).toBe("http://https.proxy:8080");
		expect(resolveHttpProxyForUrl("wss://wss-primary.slack.com/link", noPi)).toBe("http://https.proxy:8080");
		expect(resolveHttpProxyForUrl("http://example.com/api", noPi)).toBe("http://http.proxy:8081");
		expect(resolveHttpProxyForUrl("ws://example.com/socket", noPi)).toBe("http://http.proxy:8081");

		expect(
			resolveHttpProxyForUrl("https://open.feishu.cn/open-apis", {
				https_proxy: "http://lower-https.proxy:8080",
				all_proxy: "http://lower-all.proxy:8082",
			}),
		).toBe("http://lower-https.proxy:8080");

		expect(resolveHttpProxyForUrl("wss://open.larksuite.com/ws", { all_proxy: "http://all.proxy:8082" })).toBe(
			"http://all.proxy:8082",
		);
	});

	it("skips unsupported SOCKS proxy URLs and falls back to supported HTTP/HTTPS proxies", () => {
		expect(
			resolveHttpProxyForUrl("https://api.anthropic.com", {
				HTTPS_PROXY: "socks5://127.0.0.1:1080",
				ALL_PROXY: "http://127.0.0.1:7890",
			}),
		).toBe("http://127.0.0.1:7890");

		expect(
			resolveHttpProxyForUrl("https://api.anthropic.com", {
				PI_PROXY: "socks5h://127.0.0.1:1080",
				HTTPS_PROXY: "socks4://127.0.0.1:1080",
				ALL_PROXY: "socks5://127.0.0.1:1080",
			}),
		).toBeNull();
	});

	it("honors NO_PROXY / no_proxy exact hosts, .suffix/bare suffixes, wildcard *, IPv4/IPv6 CIDR, ports, and loopback", () => {
		const proxyEnv = { HTTPS_PROXY: "http://127.0.0.1:7890", HTTP_PROXY: "http://127.0.0.1:7890" };

		// Wildcard *
		expect(resolveHttpProxyForUrl("https://api.anthropic.com", { ...proxyEnv, NO_PROXY: "*" })).toBeNull();

		// Exact host, .suffix, bare suffix, non-matching similar suffix
		const domainEnv = { ...proxyEnv, NO_PROXY: "internal.corp,.example.com,api.port.test:8443" };
		expect(resolveHttpProxyForUrl("https://internal.corp/health", domainEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("https://sub.internal.corp/health", domainEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("https://sub.example.com/v1", domainEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("https://example.com/v1", domainEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("https://notexample.com/v1", domainEnv)).toBe("http://127.0.0.1:7890");
		expect(resolveHttpProxyForUrl("https://api.port.test:8443/v1", domainEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("https://api.port.test:9443/v1", domainEnv)).toBe("http://127.0.0.1:7890");

		// LOCAL_NO_PROXY covers loopback, RFC1918, Tailscale CGNAT, IPv6 loopback & ULA/link-local
		const localEnv = { ...proxyEnv, no_proxy: LOCAL_NO_PROXY };
		expect(resolveHttpProxyForUrl("http://127.0.0.1:3000/api", localEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("http://localhost:11434/v1", localEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("http://[::1]:8080/health", localEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("http://192.168.1.42:8080", localEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("http://100.88.1.2:4000", localEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("https://my-host.tail1234.ts.net/api", localEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("http://[fd00::1]:8080", localEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("https://api.openai.com/v1/responses", localEnv)).toBe("http://127.0.0.1:7890");

		// Invalid or non-HTTP/WS schemes return null
		expect(resolveHttpProxyForUrl("ftp://files.example.com", proxyEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("not a url", proxyEnv)).toBeNull();
	});

	it("unconditionally bypasses loopback, link-local, and cloud IMDS even when NO_PROXY is unset, and splits space-separated NO_PROXY (#148 #2a & #5)", () => {
		const envWithoutNoProxy = { PI_PROXY: "http://proxy.corp:8080" };
		for (const localOrMeta of [
			"http://127.0.0.1:7800/health",
			"http://localhost:11434/v1",
			"http://localhost.:11434/v1",
			"http://api.localhost:3000/v1",
			"http://[::1]:8080/health",
			"http://[::ffff:127.0.0.1]:7800/health",
			"http://0.0.0.0:8080/",
			"http://169.254.169.254/latest/meta-data/",
			"http://[::ffff:169.254.169.254]/latest/meta-data/",
			"http://[fe80::1]:8080/status",
			"http://metadata.google.internal/computeMetadata/v1/",
			"ws://127.0.0.1:9222/devtools/browser",
		]) {
			expect(resolveHttpProxyForUrl(localOrMeta, envWithoutNoProxy), localOrMeta).toBeNull();
		}

		// Public external URLs still use proxy when NO_PROXY is unset
		expect(resolveHttpProxyForUrl("https://api.anthropic.com/v1/messages", envWithoutNoProxy)).toBe(
			"http://proxy.corp:8080",
		);

		// Space-separated and mixed comma+space NO_PROXY lists are split & deduplicated cleanly
		expect(mergeNoProxy("foo.com  bar.com", "bar.com, baz.com\tqux.com")).toBe("foo.com,bar.com,baz.com,qux.com");
		const spaceNoProxyEnv = { PI_PROXY: "http://proxy.corp:8080", NO_PROXY: "foo.com api.example.com" };
		expect(resolveHttpProxyForUrl("https://foo.com/health", spaceNoProxyEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("https://api.example.com/v1", spaceNoProxyEnv)).toBeNull();
		expect(resolveHttpProxyForUrl("https://other.example.com/v1", spaceNoProxyEnv)).toBe("http://proxy.corp:8080");
	});
});
