/**
 * External-editor round trip for the composer editor dialog (ported from the
 * agent's utils/external-editor.ts): write the draft to a temp file, spawn
 * $VISUAL / $EDITOR (notepad on Windows), read the file back on a clean exit.
 */

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ConfigEditor } from "../shared/config-editor";
import { resolveEditorCommand, spawnPath } from "./shell-env";

const launch = promisify(execFile);
const TEXTEDIT_BUNDLE = "com.apple.TextEdit";
const SUBLIME_BUNDLES = ["com.sublimetext.4", "com.sublimetext.3"];
const MAC_CONFIG_EDITORS = {
	auto: [...SUBLIME_BUNDLES, TEXTEDIT_BUNDLE],
	sublime: SUBLIME_BUNDLES,
	textedit: [TEXTEDIT_BUNDLE],
};

async function launchMacEditor(bundleId: string, file: string): Promise<void> {
	await launch("/usr/bin/open", ["-b", bundleId, file]);
}

export async function openMacConfigEditor(
	file: string,
	editor: Exclude<ConfigEditor, "system">,
	open = launchMacEditor,
): Promise<boolean> {
	for (const app of MAC_CONFIG_EDITORS[editor]) {
		try {
			await open(app, file);
			return true;
		} catch {
			// Launch Services reports a missing app as a failed launch. Try the next editor.
		}
	}
	return false;
}

export interface EditorRoundTripResult {
	/** Edited text (exit 0), null when the editor exits non-zero (draft unchanged). */
	text: string | null;
}

/** Split a $VISUAL / $EDITOR command string into argv, honoring single/double quotes. */
export function parseEditorCommand(command: string, platform: NodeJS.Platform = process.platform): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let inToken = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else if (quote === '"' && ch === "\\" && i + 1 < command.length) {
				const next = command[i + 1]!;
				const isEscape =
					platform === "win32" ? next === '"' : next === '"' || next === "\\" || next === "$" || next === "`";
				if (isEscape) {
					current += next;
					i += 1;
				} else {
					current += ch;
				}
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
		} else if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
		} else {
			current += ch;
			inToken = true;
		}
	}
	if (inToken) tokens.push(current);
	return tokens;
}

export interface EditorSpawnSpec {
	command: string;
	args: string[];
	shell: boolean;
	windowsVerbatimArguments?: boolean;
}

function quoteWinShellArg(arg: string): string {
	if (arg.length > 0 && !/[\s"&|<>^()]/.test(arg)) return arg;
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** Build the spawn command/args for opening a temp file in an external editor without splitting Windows space paths. */
export function buildEditorSpawnSpec(
	editorCmd: string,
	tmpFile: string,
	platform: NodeJS.Platform = process.platform,
	comSpec: string = process.env.ComSpec || "cmd.exe",
): EditorSpawnSpec | null {
	const [editor, ...editorArgs] = parseEditorCommand(editorCmd, platform);
	if (!editor) return null;
	if (platform !== "win32" || /\.(?:exe|com)$/i.test(editor)) {
		return {
			command: editor,
			args: [...editorArgs, tmpFile],
			shell: false,
		};
	}
	const cmdLine = [editor, ...editorArgs, tmpFile].map(quoteWinShellArg).join(" ");
	return {
		command: comSpec,
		args: ["/d", "/s", "/c", `"${cmdLine}"`],
		shell: false,
		windowsVerbatimArguments: true,
	};
}

export async function openInExternalEditor(content: string): Promise<EditorRoundTripResult> {
	// Resolution order: process $VISUAL/$EDITOR → login-shell $VISUAL/$EDITOR →
	// notepad (win32). The shell probe covers Finder-launched apps, whose rc-file
	// editor settings never reach the GUI process env.
	const editorCmd = await resolveEditorCommand();
	if (!editorCmd) {
		throw new Error("Set $VISUAL or $EDITOR to use an external editor");
	}
	const tmpFile = path.join(os.tmpdir(), `omp-editor-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.md`);
	const spec = buildEditorSpawnSpec(editorCmd, tmpFile);
	if (!spec) {
		throw new Error("Set $VISUAL or $EDITOR to use an external editor");
	}
	try {
		await fs.writeFile(tmpFile, content, "utf8");
		const child = spawn(spec.command, spec.args, {
			stdio: ["ignore", "ignore", "ignore"],
			shell: spec.shell,
			...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
			// Bare editor names (code, zed, subl) resolve via the login-shell PATH.
			env: { ...process.env, PATH: await spawnPath() },
		});
		const { promise, reject, resolve } = Promise.withResolvers<number>();
		child.once("exit", (code, signal) => resolve(code ?? (signal ? -1 : 0)));
		child.once("error", error => reject(error));
		const exitCode = await promise;
		if (exitCode !== 0) return { text: null };
		// Read-back contract: strip exactly one trailing newline (LF or CRLF).
		const text = await fs.readFile(tmpFile, "utf8");
		return { text: text.replace(/\r?\n$/, "") };
	} finally {
		try {
			await fs.rm(tmpFile, { force: true });
		} catch {
			// ignore cleanup errors
		}
	}
}
