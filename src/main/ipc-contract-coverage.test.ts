import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { BOT_IPC_CONTRACT } from "../shared/bot-ipc-contract";
import { IPC_COMMANDS, IPC_EVENTS } from "../shared/ipc-types";

const SRC_ROOT = path.resolve(__dirname, "..");
const MAIN_DIR = path.join(SRC_ROOT, "main");
const PRELOAD_INDEX_PATH = path.join(SRC_ROOT, "preload", "index.ts");

function collectMainSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...collectMainSourceFiles(fullPath));
		} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
			out.push(fullPath);
		}
	}
	return out;
}

function isBotScopedCommandKey(key: string): boolean {
	return (
		key.startsWith("BOTS_") ||
		key.startsWith("BOT_HOST_") ||
		key.startsWith("SCREEN_ASK_") ||
		key === "PREFS_SCREEN_ASK_SHORTCUT_STATUS"
	);
}

function isBotScopedEventKey(key: string): boolean {
	return key.startsWith("BOT_") || key.startsWith("BOTS_") || key.startsWith("SCREEN_ASK_");
}

const REGEX_PREFIX_KEYWORDS = new Set([
	"return",
	"case",
	"throw",
	"in",
	"instanceof",
	"typeof",
	"void",
	"delete",
	"new",
	"of",
	"await",
	"yield",
	"else",
	"do",
]);

function isIdentifierStart(ch: string): boolean {
	return /[A-Za-z_$]/.test(ch);
}

function isIdentifierPart(ch: string): boolean {
	return /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Strip `//` line comments and block comments while preserving single-quoted,
 * double-quoted, template string literals (with `${...}` expressions), and regex literals.
 */
function stripComments(source: string): string {
	let out = "";
	let i = 0;
	const len = source.length;
	let canStartRegex = true;
	const templateBraceDepths: number[] = [];

	const consumeTemplateLiteral = (): void => {
		while (i < len) {
			const ch = source[i]!;
			if (ch === "\\") {
				out += source.slice(i, Math.min(i + 2, len));
				i += 2;
				continue;
			}
			if (ch === "`") {
				out += ch;
				i += 1;
				canStartRegex = false;
				return;
			}
			if (ch === "$" && source[i + 1] === "{") {
				out += "${";
				i += 2;
				templateBraceDepths.push(0);
				canStartRegex = true;
				return;
			}
			out += ch;
			i += 1;
		}
	};

	while (i < len) {
		const ch = source[i]!;
		const next = source[i + 1];

		if (ch === "/" && next === "/") {
			i += 2;
			while (i < len && source[i] !== "\n") {
				i += 1;
			}
			continue;
		}

		if (ch === "/" && next === "*") {
			i += 2;
			out += " ";
			while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
				if (source[i] === "\n") out += "\n";
				i += 1;
			}
			if (i < len) i += 2;
			continue;
		}

		if (ch === "'" || ch === '"') {
			const quote = ch;
			out += ch;
			i += 1;
			while (i < len) {
				const c = source[i]!;
				if (c === "\\") {
					out += source.slice(i, Math.min(i + 2, len));
					i += 2;
					continue;
				}
				out += c;
				i += 1;
				if (c === quote) break;
			}
			canStartRegex = false;
			continue;
		}

		if (ch === "`") {
			out += ch;
			i += 1;
			consumeTemplateLiteral();
			continue;
		}

		if (ch === "/" && canStartRegex) {
			let j = i + 1;
			let inCharClass = false;
			let closed = false;
			while (j < len) {
				const c = source[j]!;
				if (c === "\n" || c === "\r") break;
				if (c === "\\") {
					j += 2;
					continue;
				}
				if (c === "[") {
					inCharClass = true;
				} else if (c === "]") {
					inCharClass = false;
				} else if (c === "/" && !inCharClass) {
					closed = true;
					j += 1;
					while (j < len && /[a-z]/i.test(source[j]!)) j += 1;
					break;
				}
				j += 1;
			}
			if (closed) {
				out += source.slice(i, j);
				i = j;
				canStartRegex = false;
				continue;
			}
		}

		if (templateBraceDepths.length > 0) {
			if (ch === "{") {
				templateBraceDepths[templateBraceDepths.length - 1] += 1;
				out += ch;
				i += 1;
				canStartRegex = true;
				continue;
			}
			if (ch === "}") {
				const top = templateBraceDepths[templateBraceDepths.length - 1]!;
				if (top === 0) {
					templateBraceDepths.pop();
					out += ch;
					i += 1;
					consumeTemplateLiteral();
					continue;
				}
				templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
				out += ch;
				i += 1;
				canStartRegex = false;
				continue;
			}
		}

		if (isIdentifierStart(ch)) {
			let j = i + 1;
			while (j < len && isIdentifierPart(source[j]!)) j += 1;
			const word = source.slice(i, j);
			out += word;
			i = j;
			canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
			continue;
		}

		if (ch >= "0" && ch <= "9") {
			let j = i + 1;
			while (j < len && /[0-9a-fA-FxXoObB._eE]/.test(source[j]!)) j += 1;
			out += source.slice(i, j);
			i = j;
			canStartRegex = false;
			continue;
		}

		if (/\s/.test(ch)) {
			out += ch;
			i += 1;
			continue;
		}

		out += ch;
		i += 1;
		canStartRegex = !(ch === ")" || ch === "]" || ch === "}");
	}

	return out;
}

describe("Declarative IPC contract coverage (M14)", () => {
	const mainFiles = collectMainSourceFiles(MAIN_DIR);
	const mainSourceCorpus = mainFiles.map(filePath => stripComments(fs.readFileSync(filePath, "utf8"))).join("\n");
	const preloadSource = stripComments(fs.readFileSync(PRELOAD_INDEX_PATH, "utf8"));

	it("strips line and block comments without corrupting string or template literals", () => {
		const sample = [
			`// ipcMain.handle(IPC_COMMANDS.BOTS_LIST, () => {});`,
			`/* win.webContents.send(IPC_EVENTS.BOT_EVENT, payload); */`,
			`const a = "bots:list // keep /* inside double */";`,
			`const b = 'screen-ask:open // keep';`,
			`const c = \`bot-host:status // \${/* inner comment */ 'ok'} /* keep */\`;`,
			`const re = /^https?:\\/\\//; // trailing comment`,
		].join("\n");
		const stripped = stripComments(sample);
		expect(stripped).not.toContain("IPC_COMMANDS.BOTS_LIST");
		expect(stripped).not.toContain("IPC_EVENTS.BOT_EVENT");
		expect(stripped).not.toContain("inner comment");
		expect(stripped).not.toContain("trailing comment");
		expect(stripped).toContain(`"bots:list // keep /* inside double */"`);
		expect(stripped).toContain(`'screen-ask:open // keep'`);
		expect(stripped).toContain(`\`bot-host:status // \${  'ok'} /* keep */\``);
		expect(stripped).toContain(`const re = /^https?:\\/\\//;`);
	});

	it("has zero duplicate channel string values in IPC_COMMANDS and IPC_EVENTS", () => {
		const commandByChannel = new Map<string, string>();
		const duplicateCommands: Array<{ channel: string; keys: [string, string] }> = [];
		for (const [key, channel] of Object.entries(IPC_COMMANDS)) {
			const existing = commandByChannel.get(channel);
			if (existing) {
				duplicateCommands.push({ channel, keys: [existing, key] });
			} else {
				commandByChannel.set(channel, key);
			}
		}
		expect(duplicateCommands).toEqual([]);

		const eventByChannel = new Map<string, string>();
		const duplicateEvents: Array<{ channel: string; keys: [string, string] }> = [];
		for (const [key, channel] of Object.entries(IPC_EVENTS)) {
			const existing = eventByChannel.get(channel);
			if (existing) {
				duplicateEvents.push({ channel, keys: [existing, key] });
			} else {
				eventByChannel.set(channel, key);
			}
		}
		expect(duplicateEvents).toEqual([]);
	});

	it("keeps BOT_IPC_CONTRACT.commands in exact 1:1 parity with Bot, Bot Host, and Screen Ask IPC_COMMANDS", () => {
		const scopedCommandKeys = Object.keys(IPC_COMMANDS).filter(isBotScopedCommandKey).sort();
		const contractCommandKeys = Object.keys(BOT_IPC_CONTRACT.commands).sort();
		expect(contractCommandKeys).toEqual(scopedCommandKeys);

		const mismatchedChannels: Array<{ key: string; expected: string; actual: string | undefined }> = [];
		for (const key of scopedCommandKeys) {
			const expected = IPC_COMMANDS[key as keyof typeof IPC_COMMANDS];
			const actual = BOT_IPC_CONTRACT.commands[key as keyof typeof BOT_IPC_CONTRACT.commands]?.channel;
			if (actual !== expected) {
				mismatchedChannels.push({ key, expected, actual });
			}
		}
		expect(mismatchedChannels).toEqual([]);
	});

	it("registers every BOT_IPC_CONTRACT.commands entry exactly once in main IPC and invokes it from preload", () => {
		const missingMainHandlers: string[] = [];
		const duplicateMainHandlers: Array<{ key: string; count: number }> = [];
		const missingPreloadInvokes: string[] = [];

		for (const key of Object.keys(BOT_IPC_CONTRACT.commands)) {
			const handleMatches = [
				...mainSourceCorpus.matchAll(new RegExp(`ipcMain\\.handle\\(\\s*IPC_COMMANDS\\.${key}\\b`, "g")),
			];
			if (handleMatches.length === 0) {
				missingMainHandlers.push(key);
			} else if (handleMatches.length > 1) {
				duplicateMainHandlers.push({ key, count: handleMatches.length });
			}

			const invokePattern = new RegExp(`ipcRenderer\\.invoke\\(\\s*IPC_COMMANDS\\.${key}\\b`);
			if (!invokePattern.test(preloadSource)) {
				missingPreloadInvokes.push(key);
			}
		}

		expect(missingMainHandlers).toEqual([]);
		expect(duplicateMainHandlers).toEqual([]);
		expect(missingPreloadInvokes).toEqual([]);
	});

	it("has zero raw string-literal IPC bypasses for bots, bots-local, bot-host, or screen-ask namespaces", () => {
		const rawMainBypasses = [
			...mainSourceCorpus.matchAll(/ipcMain\.(?:handle|on)\(\s*["'`](?:bots|bots-local|bot-host|screen-ask):/g),
			...mainSourceCorpus.matchAll(/\.send\(\s*["'`](?:bots|bots-local|bot-host|screen-ask):/g),
		].map(m => m[0]);
		const rawPreloadBypasses = [
			...preloadSource.matchAll(
				/(?:ipcRenderer\.(?:invoke|on|send)|subscribe(?:<[^>]*>)?)\(\s*["'`](?:bots|bots-local|bot-host|screen-ask):/g,
			),
		].map(m => m[0]);

		expect(rawMainBypasses).toEqual([]);
		expect(rawPreloadBypasses).toEqual([]);
	});

	it("covers every BOT_* and SCREEN_ASK_* IPC_EVENTS key in contract, preload subscription, and main emission", () => {
		const scopedEventKeys = Object.keys(IPC_EVENTS).filter(isBotScopedEventKey).sort();
		const contractEventKeys = Object.keys(BOT_IPC_CONTRACT.events).sort();
		expect(contractEventKeys).toEqual(scopedEventKeys);

		const mismatchedEventChannels: Array<{ key: string; expected: string; actual: string | undefined }> = [];
		const missingPreloadSubscribers: string[] = [];
		const missingMainEmitters: string[] = [];

		for (const key of scopedEventKeys) {
			const expected = IPC_EVENTS[key as keyof typeof IPC_EVENTS];
			const actual = BOT_IPC_CONTRACT.events[key as keyof typeof BOT_IPC_CONTRACT.events]?.channel;
			if (actual !== expected) {
				mismatchedEventChannels.push({ key, expected, actual });
			}

			const preloadSubPattern = new RegExp(
				`(?:subscribe(?:<[^>]*>)?|ipcRenderer\\.on)\\(\\s*IPC_EVENTS\\.${key}\\b`,
			);
			if (!preloadSubPattern.test(preloadSource)) {
				missingPreloadSubscribers.push(key);
			}
			const mainSendPattern = new RegExp(`\\.send\\(\\s*IPC_EVENTS\\.${key}\\b`);
			if (!mainSendPattern.test(mainSourceCorpus)) {
				missingMainEmitters.push(key);
			}
		}

		expect(mismatchedEventChannels).toEqual([]);
		expect(missingPreloadSubscribers).toEqual([]);
		expect(missingMainEmitters).toEqual([]);
	});
});
