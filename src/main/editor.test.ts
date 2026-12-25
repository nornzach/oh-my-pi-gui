import { describe, expect, it } from "vitest";
import { buildEditorSpawnSpec, parseEditorCommand } from "./editor";

describe("parseEditorCommand", () => {
	it("preserves quoted executable paths containing spaces and collapses extra whitespace", () => {
		expect(
			parseEditorCommand(
				'"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"   --wait  --new-window',
				"darwin",
			),
		).toEqual(["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code", "--wait", "--new-window"]);
	});

	it("handles single-quoted arguments and escaped quotes inside double quotes", () => {
		expect(parseEditorCommand('zed --wait \'my arg\' "say \\"hi\\""', "darwin")).toEqual([
			"zed",
			"--wait",
			"my arg",
			'say "hi"',
		]);
	});

	it("preserves Windows path backslashes inside double quotes and UNC paths", () => {
		expect(parseEditorCommand('"C:\\Tools\\vim.exe" -f', "win32")).toEqual(["C:\\Tools\\vim.exe", "-f"]);
		expect(parseEditorCommand('"C:\\Program Files\\VS Code\\Code.exe" --wait', "win32")).toEqual([
			"C:\\Program Files\\VS Code\\Code.exe",
			"--wait",
		]);
		expect(parseEditorCommand('"\\\\server\\share\\vim.exe" --wait', "win32")).toEqual([
			"\\\\server\\share\\vim.exe",
			"--wait",
		]);
		expect(parseEditorCommand('"C:\\Tools\\vim.exe" "say \\"hi\\""', "win32")).toEqual([
			"C:\\Tools\\vim.exe",
			'say "hi"',
		]);
	});

	it("preserves non-special backslashes inside double quotes on POSIX", () => {
		expect(parseEditorCommand('"C:\\Tools\\vim.exe" "\\$HOME" "a\\\\b"', "linux")).toEqual([
			"C:\\Tools\\vim.exe",
			"$HOME",
			"a\\b",
		]);
	});

	it("returns empty array for whitespace-only commands", () => {
		expect(parseEditorCommand("   \t  ")).toEqual([]);
	});
});

describe("buildEditorSpawnSpec", () => {
	it("spawns Windows .exe editors directly without shell splitting on space-containing paths", () => {
		const spec = buildEditorSpawnSpec(
			'"C:\\Program Files\\VS Code\\Code.exe" --wait',
			"C:\\Users\\John Doe\\AppData\\Local\\Temp\\omp-editor.md",
			"win32",
		);
		expect(spec).toEqual({
			command: "C:\\Program Files\\VS Code\\Code.exe",
			args: ["--wait", "C:\\Users\\John Doe\\AppData\\Local\\Temp\\omp-editor.md"],
			shell: false,
		});
	});

	it("quotes space-containing paths when invoking Windows .cmd or bare CLI shims via cmd.exe", () => {
		const spec = buildEditorSpawnSpec(
			'"C:\\Program Files\\VS Code\\bin\\code.cmd" --wait',
			"C:\\Users\\John Doe\\AppData\\Local\\Temp\\omp-editor.md",
			"win32",
			"C:\\Windows\\System32\\cmd.exe",
		);
		expect(spec).toEqual({
			command: "C:\\Windows\\System32\\cmd.exe",
			args: [
				"/d",
				"/s",
				"/c",
				'""C:\\Program Files\\VS Code\\bin\\code.cmd" --wait "C:\\Users\\John Doe\\AppData\\Local\\Temp\\omp-editor.md""',
			],
			shell: false,
			windowsVerbatimArguments: true,
		});
	});
});
