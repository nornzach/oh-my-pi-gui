import { describe, expect, it } from "vitest";
import { parseGroupMentions } from "./bot-mentions";

describe("parseGroupMentions", () => {
	const members = [
		{ id: "chief", name: "Chief" },
		{ id: "dev", name: "Dev" },
		{ id: "devops", name: "DevOps" },
		{ id: "helper", name: "小助手" },
		{ id: "cpp", name: "C++" },
		{ id: "qa", name: "Bot (QA)" },
	];

	it("matches longest bot name first so @DevOps does not falsely trigger @Dev", () => {
		expect(parseGroupMentions("@DevOps check deploy and @DevOps verify", members)).toEqual({
			everyone: false,
			memberIds: ["devops"],
		});
		expect(parseGroupMentions("@DevOps and @Dev please sync", members)).toEqual({
			everyone: false,
			memberIds: ["dev", "devops"],
		});
	});

	it("ignores email addresses and finds later valid mentions of the same name", () => {
		expect(parseGroupMentions("ops@chief.com please ping @Chief now", members)).toEqual({
			everyone: false,
			memberIds: ["chief"],
		});
		expect(parseGroupMentions("contact ops@chief.com for details", members)).toEqual({
			everyone: false,
			memberIds: [],
		});
	});

	it("supports CJK punctuation, unspaced CJK chat text, and special regex characters in names", () => {
		expect(parseGroupMentions("@小助手，请看一下日志", members).memberIds).toEqual(["helper"]);
		expect(parseGroupMentions("请@小助手看下这份报告", members).memberIds).toEqual(["helper"]);
		expect(parseGroupMentions("@Chief帮我看看（@小助手）", members).memberIds).toEqual(["chief", "helper"]);
		expect(parseGroupMentions("@C++ 和 @Bot (QA)：请复查", members).memberIds).toEqual(["cpp", "qa"]);
	});

	it("detects @all, @everyone, and @所有人 with ASCII or CJK boundaries", () => {
		const allIds = members.map(m => m.id);
		expect(parseGroupMentions("@all，请同步状态", members)).toEqual({ everyone: true, memberIds: allIds });
		expect(parseGroupMentions("@everyone please check", members)).toEqual({ everyone: true, memberIds: allIds });
		expect(parseGroupMentions("通知@所有人开会", members)).toEqual({ everyone: true, memberIds: allIds });
		expect(parseGroupMentions("info@all.example.com", members)).toEqual({ everyone: false, memberIds: [] });
	});

	it("triggers all duplicate-named members on @Name while preserving member order (P1-58)", () => {
		const dupMembers = [
			{ id: "scout-1", name: "Scout" },
			{ id: "chief", name: "Chief" },
			{ id: "scout-2", name: "  scout " },
			{ id: "scout-pro", name: "Scout Pro" },
		];
		expect(parseGroupMentions("@Scout please report status", dupMembers)).toEqual({
			everyone: false,
			memberIds: ["scout-1", "scout-2"],
		});
		// Longest match (@Scout Pro) does not falsely trigger @Scout
		expect(parseGroupMentions("@Scout Pro please report status", dupMembers)).toEqual({
			everyone: false,
			memberIds: ["scout-pro"],
		});
	});
});
