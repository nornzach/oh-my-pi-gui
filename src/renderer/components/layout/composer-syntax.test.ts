import { describe, expect, it } from "vitest";
import type { AvailableCommand } from "../../../shared/rpc-types";
import { composerSyntaxTokens, MAX_COMPOSER_SYNTAX_TEXT_LENGTH } from "./composer-syntax";

const stats: AvailableCommand = { name: "stats", description: "Stats", aliases: ["st"] };
const commands = new Map<string, AvailableCommand>([
	["skill:Build", { name: "skill:Build", description: "Build", source: "skill" }],
	["skill:ns/generate", { name: "skill:ns/generate", description: "Generate", source: "skill" }],
	["stats", stats],
	["st", stats],
]);

function painted(text: string) {
	return composerSyntaxTokens(text, commands).map(({ from, to, kind }) => [kind, text.slice(from, to)]);
}

describe("composerSyntaxTokens", () => {
	it("returns exact UTF-16 ranges for adjacent known skills, commands, and aliases", () => {
		const text = "🧪 /skill:Build /skill:ns/generate\n/STATS /st";
		expect(composerSyntaxTokens(text, commands)).toEqual([
			{ from: 3, to: 15, kind: "skill" },
			{ from: 16, to: 34, kind: "skill" },
			{ from: 35, to: 41, kind: "command" },
			{ from: 42, to: 45, kind: "command" },
		]);
	});

	it("requires whole whitespace-delimited slash names and case-sensitive skill keys", () => {
		const text =
			"x/skill:Build /skill:build /SKILL:ns/generate /skill:Build-extra /skill:Build/skill:ns/generate /missing /stats, (/stats) /stats/extra";
		expect(painted(text)).toEqual([]);
	});

	it("keeps quoted paths intact and leaves surrounding prose punctuation unpainted", () => {
		const text = `Open @src/index.ts, (@"specs/new plan (final).md"), and @'a "quoted" file.txt'; then @/tmp/notes.md.`;
		expect(painted(text)).toEqual([
			["mention", "@src/index.ts"],
			["mention", '@"specs/new plan (final).md"'],
			["mention", `@'a "quoted" file.txt'`],
			["mention", "@/tmp/notes.md"],
		]);
	});

	it("distinguishes scoped mentions, secret IDs, models, issue numbers, and links", () => {
		const text =
			"Try @m:openai/model @chat:thread @git:HEAD @int:tool @ssh:host (@s:api_key.v2), ^model ^provider/model:high (#42), local://plan.md Git://HEAD and <https://example.org/@file#23>";
		expect(painted(text)).toEqual([
			["mention", "@m:openai/model"],
			["mention", "@chat:thread"],
			["mention", "@git:HEAD"],
			["mention", "@int:tool"],
			["mention", "@ssh:host"],
			["secret", "@s:api_key.v2"],
			["model", "^model"],
			["model", "^provider/model:high"],
			["reference", "#42"],
			["link", "local://plan.md"],
			["link", "Git://HEAD"],
			["link", "https://example.org/@file#23"],
		]);
	});

	it("keeps token-owned delimiters without painting prose closers or bare URL schemes", () => {
		const text = `Try (git://diff/stash@{0}), "ssh://[::1]", and (@docs/review(copy))) — not https:// or (local://).`;
		expect(painted(text)).toEqual([
			["link", "git://diff/stash@{0}"],
			["link", "ssh://[::1]"],
			["mention", "@docs/review(copy)"],
		]);
	});

	it("leaves escaped, embedded, empty, and incomplete constructs unpainted", () => {
		const text = [
			String.raw`\@file \#42 \^model \/stats \/skill:Build \local://plan.md/(#42) \@"escaped @file"`,
			`person@example.org "Jane Doe"@example.org x^model issue#42 ftp://example.org/(#42) #0 #42xyz #42.5 ^`,
			`@"unfinished @fake /stats`,
			`@'unfinished ^model #42`,
			`@"" @'' @s: @s:api/key @`,
		].join("\n");
		expect(painted(text)).toEqual([]);
	});

	it.each([
		[" !echo @file ^model #42", "!"],
		["!! printf '/skill:Build'", "!!"],
		["\t$ print('@file and #42')", "$"],
		["$$ print('^model /stats')", "$$"],
		["!", "!"],
		["$$", "$$"],
	])("only paints the mode prefix of a shell or Python draft: %s", (text, prefix) => {
		expect(painted(text)).toEqual([["mode", prefix]]);
	});

	it("lets BTW and queue prefixes coexist with prompt tokens", () => {
		expect(painted("  ?@path #42")).toEqual([
			["mode", "?"],
			["mention", "@path"],
			["reference", "#42"],
		]);
		expect(painted("=>/stats ^model")).toEqual([
			["mode", "=>"],
			["command", "/stats"],
			["model", "^model"],
		]);
		expect(painted("->")).toEqual([["mode", "->"]]);
	});

	it.each([" $HOME", ["$", "{value}"].join(""), "$$SEC1$$", "$ git status", "text ! !! $ $$ ? -> =>", "  -> draft"])(
		"does not treat ordinary prose or shell transcripts as a mode: %s",
		text => expect(painted(text)).toEqual([]),
	);

	it("never scans inside inline code or matching backtick and tilde fences", () => {
		const inline = "`` /skill:Build ` @file #42 ``";
		const multilineSpan = "`#42\n ^model`";
		const fence = "````ts\n@file ^provider/model:high\n```\n/stats #42\n````";
		const tildeFence = "~~~sh\nlocal://plan.md\n  ~~~~";
		const text = `${inline}\n${multilineSpan}\n${fence}\n  ${tildeFence}\n@real.md`;
		expect(painted(text)).toEqual([
			["code", inline],
			["code", multilineSpan],
			["code", fence],
			["code", tildeFence],
			["mention", "@real.md"],
		]);
	});

	it("keeps in-progress code literal and ignores escaped delimiters", () => {
		expect(painted("~~~\n#42 /stats @file")).toEqual([["code", "~~~\n#42 /stats @file"]]);
		expect(painted("~~~")).toEqual([["code", "~~~"]]);
		expect(painted("Start `\n#42")).toEqual([["reference", "#42"]]);
		expect(painted("see ` @real")).toEqual([["mention", "@real"]]);
		expect(painted("Show \\` @real \\`")).toEqual([["mention", "@real"]]);
	});

	it("skips syntax painting above MAX_COMPOSER_SYNTAX_TEXT_LENGTH to bound large-paste latency", () => {
		const huge = `${"a".repeat(MAX_COMPOSER_SYNTAX_TEXT_LENGTH)} @file.ts #42`;
		expect(painted(huge)).toEqual([]);
	});
});
