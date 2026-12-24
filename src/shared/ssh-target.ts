export interface ParsedSshTarget {
	username: string;
	host: string;
	port: number;
	identityFile?: string;
}

const SSH_FLAGS_WITH_VALUE = new Set([
	"-b",
	"-B",
	"-c",
	"-D",
	"-E",
	"-e",
	"-F",
	"-I",
	"-i",
	"-J",
	"-L",
	"-l",
	"-m",
	"-O",
	"-o",
	"-p",
	"-Q",
	"-R",
	"-S",
	"-W",
	"-w",
]);

function parsePortValue(raw: string): number {
	if (!/^\d{1,5}$/.test(raw)) return 22;
	const n = Number.parseInt(raw, 10);
	return n >= 1 && n <= 65535 ? n : 0;
}

/**
 * Parse a flexible SSH target string into `{ username, host, port, identityFile? }`.
 * Supports:
 * - `user@host`, `user@host:2222`, `user@[2001:db8::1]:2222`, `host`, `[::1]:2222`
 * - `ssh://user@host:2222`
 * - Pasted `ssh` commands with flags: `ssh -i ~/.ssh/key -p 2222 user@host`, `ssh -p2222 -l user host`
 */
export function parseSshTarget(raw: string, defaultUsername = "root"): ParsedSshTarget {
	let trimmed = raw.trim();
	let port = 22;
	let username = defaultUsername;
	let identityFile: string | undefined;

	if (/^ssh:\/\//i.test(trimmed)) {
		try {
			const parsed = new URL(trimmed);
			const urlPort = parsed.port ? parsePortValue(parsed.port) : 22;
			return {
				username: parsed.username ? decodeURIComponent(parsed.username) : defaultUsername,
				host: parsed.hostname.replace(/^\[|\]$/g, ""),
				port: urlPort,
			};
		} catch {
			// fall through to standard parsing
		}
	}

	if (/^ssh\s+/i.test(trimmed)) {
		const tokens = trimmed
			.replace(/^ssh\s+/i, "")
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		let destination = "";
		for (let i = 0; i < tokens.length; i += 1) {
			const tok = tokens[i]!;
			if (tok === "--") {
				destination = tokens[i + 1] ?? "";
				break;
			}
			if (tok === "-p" && tokens[i + 1]) {
				port = parsePortValue(tokens[i + 1]!);
				i += 1;
				continue;
			}
			if (/^-p\d{1,5}$/.test(tok)) {
				port = parsePortValue(tok.slice(2));
				continue;
			}
			if (tok === "-l" && tokens[i + 1]) {
				username = tokens[i + 1]!;
				i += 1;
				continue;
			}
			if (tok === "-i" && tokens[i + 1]) {
				identityFile = tokens[i + 1]!;
				i += 1;
				continue;
			}
			if (SSH_FLAGS_WITH_VALUE.has(tok)) {
				i += 1;
				continue;
			}
			if (tok.startsWith("-")) continue;
			destination = tok;
			break;
		}
		trimmed = destination;
	}

	const atIdx = trimmed.lastIndexOf("@");
	let hostPart = trimmed;
	if (atIdx > 0) {
		username = trimmed.slice(0, atIdx).trim();
		hostPart = trimmed.slice(atIdx + 1).trim();
	}
	let host = hostPart;
	const ipv6WithPort = /^\[([^\]]+)\]:(\d{1,5})$/.exec(hostPart);
	if (ipv6WithPort) {
		host = ipv6WithPort[1]!;
		port = parsePortValue(ipv6WithPort[2]!);
	} else if (hostPart.startsWith("[") && hostPart.endsWith("]")) {
		host = hostPart.slice(1, -1);
	} else {
		const colonIdx = hostPart.lastIndexOf(":");
		if (colonIdx > 0 && hostPart.indexOf(":") === colonIdx) {
			const maybePort = hostPart.slice(colonIdx + 1);
			if (/^\d{1,5}$/.test(maybePort)) {
				host = hostPart.slice(0, colonIdx);
				port = parsePortValue(maybePort);
			}
		}
	}
	return {
		username: username.trim(),
		host: host.trim(),
		port,
		...(identityFile ? { identityFile } : {}),
	};
}

export function formatSshTarget(username?: string | null, host?: string | null, port?: number | null): string {
	const cleanHost = host?.trim() ?? "";
	if (!cleanHost) return "";
	const userPrefix = username?.trim() ? `${username.trim()}@` : "";
	const hostPart = cleanHost.includes(":") && !cleanHost.startsWith("[") ? `[${cleanHost}]` : cleanHost;
	const portSuffix = port && port !== 22 ? `:${port}` : "";
	return `${userPrefix}${hostPart}${portSuffix}`;
}
