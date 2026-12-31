import { describe, expect, it } from "vitest";
import { detectAvailableTerminalShells } from "./terminal-shells";

describe("detectAvailableTerminalShells", () => {
	it("detects PowerShell 7, custom-drive Git Bash via PATH git.exe, Windows PowerShell, and cmd while excluding WSL bash.exe", () => {
		const existing = new Set(
			[
				"C:\\Program Files\\PowerShell\\7\\pwsh.exe",
				"D:\\Program Files\\Git\\cmd\\git.exe",
				"D:\\Program Files\\Git\\bin\\bash.exe",
				"C:\\Windows\\System32\\bash.exe",
				"C:\\Windows\\Sysnative\\bash.exe",
				"C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
				"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
				"C:\\Windows\\System32\\cmd.exe",
			].map(p => p.toLowerCase()),
		);

		const shells = detectAvailableTerminalShells({
			platform: "win32",
			homedir: () => "C:\\Users\\dev",
			env: {
				ProgramFiles: "C:\\Program Files",
				"ProgramFiles(x86)": "C:\\Program Files (x86)",
				LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
				SystemRoot: "C:\\Windows",
				ComSpec: "C:\\Windows\\System32\\cmd.exe",
				PATH: "D:\\Program Files\\Git\\cmd;C:\\Windows\\System32;C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps",
			},
			isExecutable: filePath => existing.has(filePath.replace(/\//g, "\\").toLowerCase()),
		});

		expect(shells).toEqual([
			{ path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", label: "PowerShell 7", kind: "pwsh" },
			{ path: "D:\\Program Files\\Git\\bin\\bash.exe", label: "Git Bash", kind: "git-bash" },
			{
				path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
				label: "Windows PowerShell",
				kind: "powershell",
			},
			{ path: "C:\\Windows\\System32\\cmd.exe", label: "Command Prompt", kind: "cmd" },
		]);
		expect(shells.some(item => item.path.toLowerCase().includes("system32\\bash.exe"))).toBe(false);
		expect(shells.some(item => item.path.toLowerCase().includes("windowsapps\\bash.exe"))).toBe(false);
	});

	it("detects POSIX shells from $SHELL, /etc/shells, and Homebrew while deduplicating symlink aliases", () => {
		const existing = new Set(["/bin/zsh", "/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/fish", "/bin/sh"]);
		const realMap = new Map<string, string>([["/usr/bin/bash", "/bin/bash"]]);

		const shells = detectAvailableTerminalShells({
			platform: "darwin",
			env: { SHELL: "/opt/homebrew/bin/fish" },
			isExecutable: filePath => existing.has(filePath),
			readFileSync: () => "# comment\n/bin/sh\n/bin/bash\n/usr/bin/bash\n/bin/zsh\n/nonexistent/shell\n",
			realpathSync: filePath => realMap.get(filePath) ?? filePath,
		});

		// Active $SHELL is ordered first, followed by zsh, bash (deduped), sh.
		expect(shells).toEqual([
			{ path: "/opt/homebrew/bin/fish", label: "fish", kind: "posix" },
			{ path: "/bin/zsh", label: "zsh", kind: "posix" },
			{ path: "/bin/bash", label: "bash", kind: "posix" },
			{ path: "/bin/sh", label: "sh", kind: "posix" },
		]);
	});
});
