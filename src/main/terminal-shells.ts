/**
 * Cross-platform terminal shell detection for the sidebar TerminalPanel picker (#157).
 *
 * Probes real executable shell binaries on Windows, macOS, and Linux so users
 * can open or switch sidebar terminals independently of the agent's `shellPath`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TerminalShellOption } from "../shared/ipc-types";

export interface TerminalShellProbeDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	homedir?: () => string;
	isExecutable?: (filePath: string) => boolean;
	readFileSync?: (filePath: string) => string;
	realpathSync?: (filePath: string) => string;
}

function defaultIsExecutable(filePath: string, platform: NodeJS.Platform): boolean {
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile()) return false;
		if (platform !== "win32") {
			fs.accessSync(filePath, fs.constants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

function defaultReadFile(filePath: string): string {
	return fs.readFileSync(filePath, "utf8");
}

function defaultRealpath(filePath: string): string {
	try {
		return fs.realpathSync(filePath);
	} catch {
		return filePath;
	}
}

function isWslWindowsBash(filePath: string): boolean {
	const normalized = filePath.replace(/\//g, "\\").toLowerCase();
	return (
		normalized.endsWith("\\system32\\bash.exe") ||
		normalized.endsWith("\\sysnative\\bash.exe") ||
		normalized.endsWith("\\syswow64\\bash.exe") ||
		normalized.includes("\\microsoft\\windowsapps\\bash.exe")
	);
}

function splitPathEntries(rawPath: string | undefined, platform: NodeJS.Platform): string[] {
	if (!rawPath) return [];
	const sep = platform === "win32" ? ";" : ":";
	return rawPath
		.split(sep)
		.map(entry => entry.trim().replace(/^"(.*)"$/, "$1"))
		.filter(Boolean);
}

function normalizeDedupKey(filePath: string, platform: NodeJS.Platform): string {
	if (platform === "win32") return filePath.replace(/\//g, "\\").toLowerCase();
	return filePath;
}

function findInPath(
	filename: string,
	pathDirs: readonly string[],
	platform: NodeJS.Platform,
	isExec: (p: string) => boolean,
): string[] {
	const joinPath = platform === "win32" ? path.win32.join : path.posix.join;
	const found: string[] = [];
	for (const dir of pathDirs) {
		const candidate = joinPath(dir, filename);
		if (isExec(candidate)) found.push(candidate);
	}
	return found;
}

function posixShellLabel(filePath: string): string {
	const base = (filePath.split(/[\\/]/).pop() ?? filePath).toLowerCase();
	switch (base) {
		case "zsh":
			return "zsh";
		case "bash":
			return "bash";
		case "fish":
			return "fish";
		case "pwsh":
			return "PowerShell";
		case "nu":
			return "Nushell";
		case "sh":
			return "sh";
		case "dash":
			return "dash";
		case "ksh":
			return "ksh";
		case "tcsh":
			return "tcsh";
		case "csh":
			return "csh";
		default:
			return filePath.split(/[\\/]/).pop() || filePath;
	}
}

const POSIX_POPULARITY: readonly string[] = ["zsh", "bash", "fish", "pwsh", "nu", "sh"];

function detectWindowsShells(
	env: NodeJS.ProcessEnv,
	home: string,
	isExec: (filePath: string) => boolean,
): TerminalShellOption[] {
	const joinWin = path.win32.join;
	const pathDirs = splitPathEntries(env.PATH ?? env.Path, "win32");
	const programFiles = env.ProgramFiles || "C:\\Program Files";
	const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
	const localAppData = env.LOCALAPPDATA || joinWin(home, "AppData", "Local");
	const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
	const scoopRoot = env.SCOOP || joinWin(home, "scoop");

	const results: TerminalShellOption[] = [];
	const seen = new Set<string>();
	const add = (candidate: string | undefined, label: string, kind: TerminalShellOption["kind"]) => {
		if (!candidate) return;
		const trimmed = candidate.trim();
		if (!trimmed || !path.win32.isAbsolute(trimmed)) return;
		if (!isExec(trimmed)) return;
		const key = normalizeDedupKey(trimmed, "win32");
		if (seen.has(key)) return;
		seen.add(key);
		results.push({ path: trimmed, label, kind });
	};

	// 1. PowerShell 7 (pwsh.exe)
	const pwshCandidates = [
		joinWin(programFiles, "PowerShell", "7", "pwsh.exe"),
		joinWin(programFiles, "PowerShell", "7-preview", "pwsh.exe"),
		joinWin(programFilesX86, "PowerShell", "7", "pwsh.exe"),
		joinWin(localAppData, "Microsoft", "WindowsApps", "pwsh.exe"),
		joinWin(scoopRoot, "apps", "pwsh", "current", "pwsh.exe"),
		...findInPath("pwsh.exe", pathDirs, "win32", isExec),
	];
	for (const candidate of pwshCandidates) {
		add(candidate, "PowerShell 7", "pwsh");
	}

	// 2. Git Bash — probe standard install locations, scoop, `git.exe` on PATH
	// (catches custom install drives like D:\Program Files\Git), and non-WSL bash.exe on PATH.
	const gitRoots: string[] = [
		joinWin(programFiles, "Git"),
		joinWin(programFilesX86, "Git"),
		joinWin(localAppData, "Programs", "Git"),
		joinWin(scoopRoot, "apps", "git", "current"),
	];
	for (const gitExe of findInPath("git.exe", pathDirs, "win32", isExec)) {
		const dir = path.win32.dirname(gitExe);
		const parent = path.win32.dirname(dir);
		const dirBase = path.win32.basename(dir).toLowerCase();
		if (dirBase === "cmd" || dirBase === "bin" || dirBase === "mingw64") {
			gitRoots.push(parent);
			if (dirBase === "bin" && path.win32.basename(parent).toLowerCase() === "usr") {
				gitRoots.push(path.win32.dirname(parent));
			}
		}
	}
	for (const root of gitRoots) {
		const binBash = joinWin(root, "bin", "bash.exe");
		const usrBinBash = joinWin(root, "usr", "bin", "bash.exe");
		if (isExec(binBash)) {
			add(binBash, "Git Bash", "git-bash");
		} else if (isExec(usrBinBash)) {
			add(usrBinBash, "Git Bash", "git-bash");
		}
	}
	for (const bashExe of findInPath("bash.exe", pathDirs, "win32", isExec)) {
		if (isWslWindowsBash(bashExe)) continue;
		add(bashExe, "Git Bash", "git-bash");
	}

	// 3. Windows PowerShell (5.1)
	const winPsCandidates = [
		joinWin(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
		...findInPath("powershell.exe", pathDirs, "win32", isExec),
	];
	for (const candidate of winPsCandidates) {
		add(candidate, "Windows PowerShell", "powershell");
	}

	// 4. Command Prompt (cmd.exe)
	const cmdCandidates = [env.ComSpec, joinWin(systemRoot, "System32", "cmd.exe")];
	for (const candidate of cmdCandidates) {
		add(candidate, "Command Prompt", "cmd");
	}

	return results;
}

function detectPosixShells(
	env: NodeJS.ProcessEnv,
	isExec: (filePath: string) => boolean,
	readFile: (filePath: string) => string,
	realpath: (filePath: string) => string,
): TerminalShellOption[] {
	const candidates: string[] = [];
	const userShell = env.SHELL?.trim();
	if (userShell && path.posix.isAbsolute(userShell)) {
		candidates.push(userShell);
	}
	try {
		const raw = readFile("/etc/shells");
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			if (path.posix.isAbsolute(trimmed)) candidates.push(trimmed);
		}
	} catch {
		// /etc/shells may be absent in minimal containers.
	}
	for (const wellKnown of [
		"/opt/homebrew/bin/zsh",
		"/opt/homebrew/bin/bash",
		"/opt/homebrew/bin/fish",
		"/opt/homebrew/bin/nu",
		"/opt/homebrew/bin/pwsh",
		"/usr/local/bin/zsh",
		"/usr/local/bin/bash",
		"/usr/local/bin/fish",
		"/usr/local/bin/nu",
		"/usr/local/bin/pwsh",
		"/bin/zsh",
		"/usr/bin/zsh",
		"/bin/bash",
		"/usr/bin/bash",
		"/usr/bin/fish",
		"/usr/bin/pwsh",
		"/bin/sh",
	]) {
		candidates.push(wellKnown);
	}

	const seenPath = new Set<string>();
	const seenReal = new Set<string>();
	const found: TerminalShellOption[] = [];
	for (const candidate of candidates) {
		if (seenPath.has(candidate) || !isExec(candidate)) continue;
		const resolved = realpath(candidate);
		if (seenReal.has(resolved)) continue;
		seenPath.add(candidate);
		seenReal.add(resolved);
		const base = (candidate.split("/").pop() ?? candidate).toLowerCase();
		found.push({
			path: candidate,
			label: posixShellLabel(candidate),
			kind: base === "pwsh" ? "pwsh" : "posix",
		});
	}

	const userShellReal = userShell ? realpath(userShell) : null;
	found.sort((a, b) => {
		const aIsUser = userShellReal !== null && (a.path === userShell || realpath(a.path) === userShellReal);
		const bIsUser = userShellReal !== null && (b.path === userShell || realpath(b.path) === userShellReal);
		if (aIsUser !== bIsUser) return aIsUser ? -1 : 1;
		const aBase = (a.path.split("/").pop() ?? a.path).toLowerCase();
		const bBase = (b.path.split("/").pop() ?? b.path).toLowerCase();
		const aRank = POSIX_POPULARITY.indexOf(aBase);
		const bRank = POSIX_POPULARITY.indexOf(bBase);
		if (aRank !== bRank) {
			if (aRank === -1) return 1;
			if (bRank === -1) return -1;
			return aRank - bRank;
		}
		return a.path.localeCompare(b.path);
	});

	return found;
}

/** Detect executable terminal shells available on the host machine. */
export function detectAvailableTerminalShells(deps: TerminalShellProbeDeps = {}): TerminalShellOption[] {
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	const home = deps.homedir ? deps.homedir() : os.homedir();
	const isExec = deps.isExecutable ?? (filePath => defaultIsExecutable(filePath, platform));
	if (platform === "win32") {
		return detectWindowsShells(env, home, isExec);
	}
	return detectPosixShells(env, isExec, deps.readFileSync ?? defaultReadFile, deps.realpathSync ?? defaultRealpath);
}
