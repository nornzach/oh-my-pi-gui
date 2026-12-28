import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { BOT_HOST_APP_VERSION } from "../../shared/bot-host-version";

export interface BotHostBuildInfo {
	appVersion: string;
	gitCommit: string | null;
}

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function normalizeShortCommit(raw: string | null | undefined): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!HEX_SHA_RE.test(trimmed)) return null;
	return trimmed.slice(0, 7).toLowerCase();
}

function resolveGitDir(startDir: string): string | null {
	let current = path.resolve(startDir);
	for (let depth = 0; depth < 7; depth += 1) {
		const candidate = path.join(current, ".git");
		try {
			const stat = fs.statSync(candidate);
			if (stat.isDirectory()) return candidate;
			if (stat.isFile()) {
				const text = fs.readFileSync(candidate, "utf8").trim();
				const match = /^gitdir:\s*(.+)$/i.exec(text);
				if (match?.[1]) {
					return path.resolve(current, match[1].trim());
				}
			}
		} catch {
			// continue walking up
		}
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return null;
}

function readCommitFromRef(gitDir: string, refName: string): string | null {
	const directRefPath = path.join(gitDir, ...refName.split("/"));
	try {
		const direct = normalizeShortCommit(fs.readFileSync(directRefPath, "utf8"));
		if (direct) return direct;
	} catch {
		// fall back to packed-refs or commondir
	}

	const readPackedRefs = (dir: string): string | null => {
		try {
			const packed = fs.readFileSync(path.join(dir, "packed-refs"), "utf8");
			for (const line of packed.split(/\r?\n/)) {
				if (!line || line.startsWith("#") || line.startsWith("^")) continue;
				const spaceIdx = line.indexOf(" ");
				if (spaceIdx <= 0) continue;
				const sha = line.slice(0, spaceIdx).trim();
				const name = line.slice(spaceIdx + 1).trim();
				if (name === refName) {
					return normalizeShortCommit(sha);
				}
			}
		} catch {
			// ignore missing packed-refs
		}
		return null;
	};

	const packedLocal = readPackedRefs(gitDir);
	if (packedLocal) return packedLocal;

	try {
		const commonRel = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
		if (commonRel) {
			const commonDir = path.resolve(gitDir, commonRel);
			try {
				const commonDirect = normalizeShortCommit(
					fs.readFileSync(path.join(commonDir, ...refName.split("/")), "utf8"),
				);
				if (commonDirect) return commonDirect;
			} catch {
				// try packed-refs in commonDir
			}
			return readPackedRefs(commonDir);
		}
	} catch {
		// no commondir
	}

	return null;
}

export function resolveGitCommitFromDir(startDir: string): string | null {
	const gitDir = resolveGitDir(startDir);
	if (!gitDir) return null;
	try {
		const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
		const detached = normalizeShortCommit(head);
		if (detached) return detached;
		const refMatch = /^ref:\s*(.+)$/i.exec(head);
		if (refMatch?.[1]) {
			return readCommitFromRef(gitDir, refMatch[1].trim());
		}
	} catch {
		// ignore unreadable HEAD
	}
	return null;
}

export function readBotHostBuildInfo(options?: { envCommit?: string | null; startDir?: string }): BotHostBuildInfo {
	const envCommit = normalizeShortCommit(options?.envCommit ?? process.env.OMP_BOT_GIT_COMMIT);
	const defaultDir = path.dirname(fileURLToPath(import.meta.url));
	const gitCommit = envCommit ?? resolveGitCommitFromDir(options?.startDir ?? defaultDir);
	return {
		appVersion: BOT_HOST_APP_VERSION,
		gitCommit,
	};
}

let cachedBuildInfo: BotHostBuildInfo | null = null;

export function getBotHostBuildInfo(): BotHostBuildInfo {
	if (!cachedBuildInfo) {
		cachedBuildInfo = readBotHostBuildInfo();
	}
	return cachedBuildInfo;
}
