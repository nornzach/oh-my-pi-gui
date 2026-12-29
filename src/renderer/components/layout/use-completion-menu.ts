/**
 * useCompletionMenu: derives the completion menu from the draft around the
 * caret. Provider chain (TUI getSuggestions order): slash-arg → github-ref →
 * slash names → @mention → emoji. First provider with items wins; async
 * providers (emoji buckets, dynamic arg RPC) resolve through a cancel token
 * + debounce. Extracted verbatim from InputArea.
 */

import { useEffect, useRef, useState } from "react";
import type { SessionKind } from "../../../shared/ipc-types";
import type { AvailableCommand, AvailableModelsResult, ModelInfo } from "../../../shared/rpc-types";
import { isCommandAvailable } from "../../lib/command-availability";
import { getEmojiSuggestions } from "../../lib/emoji";
import { translate, useT } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
import { useModelStore } from "../../stores/model";
import {
	fuzzyScore,
	fuzzyScoreLower,
	lowercasedMentionFiles,
	MAX_MENTION_FILE_ITEMS,
	MAX_MENU_ITEMS,
	MENTION_SCHEMES,
	SLASH_ARG_RE,
	SLASH_NAME_RE,
} from "./input-area-utils";

export interface CompletionItem {
	value: string;
	label: string;
	description?: string;
	hint?: string;
	/** Section the item sits under in the menu (slash commands: their source). */
	group?: string;
}

export const MENTION_SCOPES = [
	["", "settings.tabs.files"],
	["m", "stats.models"],
	["chat", "mention.chat"],
	["git", "Git"],
	["int", "mention.integrations"],
	["ssh", "SSH"],
	["s", "secrets.scope"],
] as const;

/** Order the `/` menu sections appear in; sources not listed sort last. */
export const COMMAND_GROUP_ORDER = ["builtin", "skill", "extension", "custom", "mcp_prompt", "file"] as const;

/**
 * Slash-command menu rows: every available command (no cap, the menu scrolls),
 * name-prefix matches before substring matches, then grouped by source so the
 * built-ins, skills and extension commands read as separate sections.
 */
export function slashCommandItems(commands: AvailableCommand[], query: string, tabKind: SessionKind): CompletionItem[] {
	const lower = query.toLowerCase();
	const rank = (command: AvailableCommand): number | null => {
		if (!lower) return 5;
		const primary = command.name.toLowerCase();
		const aliases = (command.aliases ?? []).map(alias => alias.toLowerCase());
		// Rank exact name > exact alias > name prefix > alias prefix > substring
		// so `/models` selects `/models` ahead of `/model`, and `/q` selects `/quit`
		// ahead of `/queue`.
		if (primary === lower) return 0;
		if (aliases.includes(lower)) return 1;
		if (primary.startsWith(lower)) return 2;
		if (aliases.some(alias => alias.startsWith(lower))) return 3;
		if (primary.includes(lower) || aliases.some(alias => alias.includes(lower))) return 4;
		return null;
	};
	const groupIndex = (command: AvailableCommand): number => {
		const index = COMMAND_GROUP_ORDER.indexOf((command.source ?? "builtin") as (typeof COMMAND_GROUP_ORDER)[number]);
		return index === -1 ? COMMAND_GROUP_ORDER.length : index;
	};
	const hasExplicitModels = commands.some(command => command.name.toLowerCase() === "models");
	const expandedCommands: AvailableCommand[] = [];
	for (const command of commands) {
		// Core advertises `/models` as an alias of `/model`; surface `/models` as its
		// own visible slash item and strip `"models"` from `/model`'s aliases so typing
		// `/models` + Enter selects `/models` directly instead of rewriting to `/model`.
		if (
			!hasExplicitModels &&
			command.name.toLowerCase() === "model" &&
			command.aliases?.some(alias => alias.toLowerCase() === "models")
		) {
			const remainingAliases = command.aliases.filter(alias => alias.toLowerCase() !== "models");
			expandedCommands.push({ ...command, aliases: remainingAliases.length > 0 ? remainingAliases : undefined });
			expandedCommands.push({
				name: "models",
				description: translate("cmd.modelRoles.desc"),
				source: "builtin",
			});
		} else {
			expandedCommands.push(command);
		}
	}
	const ranked: { command: AvailableCommand; rank: number; group: number }[] = [];
	for (const command of expandedCommands) {
		// Every surface shares one availability rule: never offer a command
		// that does nothing in this tab kind.
		if (!isCommandAvailable(tabKind, command.name)) continue;
		const matched = rank(command);
		if (matched !== null) ranked.push({ command, rank: matched, group: groupIndex(command) });
	}
	ranked.sort(
		(a, b) =>
			(lower ? a.rank - b.rank || a.group - b.group : a.group - b.group) ||
			a.command.name.localeCompare(b.command.name),
	);
	return ranked.map(({ command }) => ({
		value: `/${command.name} `,
		label: `/${command.name}`,
		description: command.description,
		hint: command.input?.hint,
		group: command.source ?? "builtin",
	}));
}

/** Completion menu state: the winning provider's items + replace range. */
const INTERNAL_URL_TOKEN_RE =
	/(?:^|\s)((?:session|skill|memory|rule|git|pr|mr|issue|agent|proc|history|local|cfg|ssh|security|vault|conflict|mcp|omp):\/\/[^\s]*)$/i;

export interface CompletionMenu {
	source: "slash-arg" | "github-ref" | "command" | "mention" | "internal-url" | "model" | "emoji";
	rangeStart: number;
	rangeEnd: number;
	items: CompletionItem[];
	index: number;
	keyboardSelection?: string;
}

/** Replace only the provider's prefix; never consume text after the live caret. */
export function applyCompletion(text: string, cursor: number, menu: CompletionMenu, item: CompletionItem) {
	if (cursor !== menu.rangeEnd) return null;
	return {
		text: `${text.slice(0, menu.rangeStart)}${item.value}${text.slice(cursor)}`,
		caret: menu.rangeStart + item.value.length,
	};
}

export function useCompletionMenu({
	text,
	sessionId,
	filePaths,
	commands,
	emojiAutocomplete,
	tabKind,
	textareaRef,
	setMenu,
}: {
	text: string;
	sessionId: string | null | undefined;
	filePaths: string[];
	commands: AvailableCommand[];
	emojiAutocomplete: boolean;
	tabKind: SessionKind;
	textareaRef: React.RefObject<HTMLTextAreaElement | null>;
	setMenu: React.Dispatch<React.SetStateAction<CompletionMenu | null>>;
}) {
	const t = useT();
	const rpc = useTabRpc();
	const models = useModelStore(state => state.availableModels);
	const isChat = tabKind === "chat";
	const [selectionRev, setSelectionRev] = useState(0);
	const lastObservedSelectionRef = useRef("");
	const dismissed = useRef<{ text: string; cursor: number; sessionId: typeof sessionId } | null>(null);
	function dismissMenu() {
		const el = textareaRef.current;
		const value = el?.value ?? text;
		const alreadyDismissed = dismissed.current?.text === value && dismissed.current.sessionId === sessionId;
		dismissed.current = { text: value, cursor: el?.selectionStart ?? value.length, sessionId };
		setMenu(null);
		return !alreadyDismissed;
	}
	useEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		const update = () => {
			const next = `${el.selectionStart}:${el.selectionEnd}`;
			// Skip redundant state updates when keyup reports the same caret already observed during onChange.
			if (next === lastObservedSelectionRef.current) return;
			lastObservedSelectionRef.current = next;
			setSelectionRev(rev => rev + 1);
		};
		el.addEventListener("select", update);
		el.addEventListener("keyup", update);
		el.addEventListener("click", update);
		return () => {
			el.removeEventListener("select", update);
			el.removeEventListener("keyup", update);
			el.removeEventListener("click", update);
		};
	}, [textareaRef]);
	// Derive the completion menu from the draft around the caret. Provider
	// chain (TUI getSuggestions order): slash-arg → github-ref → slash names →
	// @mention → emoji. First provider with items wins; async providers (emoji
	// buckets, dynamic arg RPC) resolve through a cancel token + debounce.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `selectionRev` is the caret-change signal; the effect reads `el.selectionStart` directly and records the observed range.
	useEffect(() => {
		const el = textareaRef.current;
		if (!el) {
			setMenu(null);
			return;
		}
		lastObservedSelectionRef.current = `${el.selectionStart}:${el.selectionEnd}`;
		let cancelled = false;
		let timer: number | undefined;
		const cursor = el.selectionStart ?? text.length;
		const last = dismissed.current;
		if (last && !last.sessionId && sessionId) last.sessionId = sessionId;
		if (el.value !== text || (last && last.text === text && last.cursor === cursor && last.sessionId === sessionId))
			return;
		dismissed.current = null;
		const before = text.slice(0, cursor);
		const apply = (result: Omit<CompletionMenu, "index" | "rangeEnd"> | null) => {
			if (cancelled || dismissed.current || el.value !== text || el.selectionStart !== cursor) return;
			setMenu(previous => {
				if (!result || (!result.items.length && (result.source !== "mention" || isChat))) return null;
				const selected =
					previous?.source === result.source &&
					previous.rangeStart === result.rangeStart &&
					previous.rangeEnd === cursor
						? previous.keyboardSelection
						: undefined;
				return {
					...result,
					rangeEnd: cursor,
					keyboardSelection: selected,
					index: Math.max(
						0,
						result.items.findIndex(item => item.value === selected),
					),
				};
			});
		};
		if (el.selectionEnd !== cursor) {
			apply(null);
			return;
		}

		// 1. Slash-command ARGUMENTS: "/cmd <args>" with the slash at buffer start.
		const argMatch = SLASH_ARG_RE.exec(before);
		if (argMatch) {
			const name = (argMatch[1] ?? "").toLowerCase();
			const command = commands.find(
				candidate =>
					candidate.name.toLowerCase() === name || candidate.aliases?.some(alias => alias.toLowerCase() === name),
			);
			if (command && command.allowArgs === false) {
				apply(null); // args not accepted — hard close (TUI parity)
				return () => {
					cancelled = true;
				};
			}
			if (command) {
				const argPrefix = argMatch[2] ?? "";
				const rangeStart = cursor - argPrefix.length;
				if (!argPrefix.includes(" ")) {
					// Still typing the subcommand (or a one-word arg): static list first.
					if (command.subcommands?.length) {
						const lower = argPrefix.toLowerCase();
						const items = command.subcommands
							.filter(sub => sub.name.startsWith(lower))
							.map(sub => ({
								value: `${sub.name} `,
								label: sub.name,
								description: sub.description,
								hint: sub.usage,
							}));
						if (items.length > 0) {
							apply({ source: "slash-arg", rangeStart, items });
							return () => {
								cancelled = true;
							};
						}
					}
				}
				if (command.hasDynamicArgCompletion) {
					timer = window.setTimeout(() => {
						void rpc
							.getCommandArgCompletions(command.name, argPrefix)
							.then(response => {
								if (!response.success) {
									apply(null);
									return;
								}
								const data = response.data as { items?: CompletionItem[] } | undefined;
								apply(data?.items?.length ? { source: "slash-arg", rangeStart, items: data.items } : null);
							})
							.catch(() => {
								if (!cancelled) apply(null);
							});
					}, 120);
					return () => {
						cancelled = true;
						clearTimeout(timer);
					};
				}
				// Free-form arguments (for example, skills) still get prompt completions.
			}
		}

		// 2. GitHub #ref: standalone #<positive-int> at a token boundary (no network).
		const refMatch = /(?:^|[\s"'`(<=])(?:(pr|pull|issue)(\s+))?#([1-9]\d*)$/i.exec(before);
		if (refMatch) {
			const qualifier = refMatch[1]?.toLowerCase();
			const number = refMatch[3] ?? "";
			const rangeStart = cursor - number.length - 1; // include the '#'
			const items =
				qualifier === "pr" || qualifier === "pull"
					? [{ value: `pr://${number} `, label: `pr://${number}` }]
					: qualifier === "issue"
						? [{ value: `issue://${number} `, label: `issue://${number}` }]
						: [
								{
									value: `pr://${number} `,
									label: `pr://${number}`,
									description: t("input.githubPullRequest"),
								},
								{
									value: `issue://${number} `,
									label: `issue://${number}`,
									description: t("input.githubIssue"),
								},
							];
			apply({ source: "github-ref", rangeStart, items });
			return () => {
				cancelled = true;
			};
		}

		// 3. Slash command NAMES at a word boundary.
		const cmdMatch = SLASH_NAME_RE.exec(before);
		if (cmdMatch) {
			const query = (cmdMatch[2] ?? "").toLowerCase();
			const items = slashCommandItems(commands, query, tabKind);
			apply({ source: "command", rangeStart: cursor - query.length - 1, items });
			return () => {
				cancelled = true;
			};
		}

		// 4. @ mention: workspace files (fuzzy) above internal URL schemes.
		const token = mentionToken(before);
		if (token) {
			const q = token.slice(token.startsWith('@"') ? 2 : 1);
			const lowerQuery = q.toLowerCase();
			const rangeStart = cursor - token.length;
			const items: CompletionItem[] = [];
			const loweredPaths = lowercasedMentionFiles(filePaths);
			const scored: { path: string; score: number }[] = [];
			for (let index = 0; index < filePaths.length; index++) {
				const path = filePaths[index]!;
				const score = fuzzyScoreLower(lowerQuery, loweredPaths[index]!);
				if (score !== null) scored.push({ path, score });
			}
			scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
			for (const { path } of scored.slice(0, MAX_MENTION_FILE_ITEMS)) {
				items.push({
					value: token.startsWith('@"') || /\s/u.test(path) ? `@"${path}" ` : `@${path} `,
					label: path,
				});
			}
			for (const scheme of MENTION_SCHEMES) {
				if (scheme.toLowerCase().includes(lowerQuery)) items.push({ value: scheme, label: scheme });
			}
			apply({ source: "mention", rangeStart, items });
			if (!isChat && rpc.getMentionCandidates)
				timer = window.setTimeout(() => {
					void rpc
						.getMentionCandidates(token)
						.then(result => {
							if (!result.success || !result.data) return;
							const candidates = (result.data as { items: CompletionItem[] }).items;
							const schemes = items.filter(item => MENTION_SCHEMES.includes(item.value));
							apply({
								source: "mention",
								rangeStart,
								items: [...candidates, ...schemes],
							});
						})
						.catch(() => {});
				}, 100);
			return () => {
				cancelled = true;
				window.clearTimeout(timer);
			};
		}

		// 4b. Bare internal URL scheme completion (`skill://`, `session://`, `git://`, `memory://`, …).
		const internalUrlMatch = INTERNAL_URL_TOKEN_RE.exec(before);
		if (internalUrlMatch && !isChat && rpc.getInternalUrlCandidates) {
			const token = internalUrlMatch[1];
			timer = window.setTimeout(() => {
				void rpc
					.getInternalUrlCandidates(token)
					.then(result => {
						if (cancelled) return;
						if (!result.success || !result.data) {
							apply(null);
							return;
						}
						const data = result.data as { prefix?: string; items?: CompletionItem[] };
						const candidates = data.items ?? [];
						const prefixLen = data.prefix ? data.prefix.length : token.length;
						apply(
							candidates.length > 0
								? { source: "internal-url", rangeStart: cursor - prefixLen, items: candidates }
								: null,
						);
					})
					.catch(() => {
						if (!cancelled) apply(null);
					});
			}, 100);
			return () => {
				cancelled = true;
				window.clearTimeout(timer);
			};
		}

		// 5. Model delegation uses the same whitespace-delimited ^selector syntax
		// as tui/prompt/model-mention-syntax.ts. The sidecar owns model scope and
		// identity policy; never infer selectors from display names in the GUI.
		const modelMatch = /(?:^|\s)(\^[^\s^]*)$/.exec(before);
		if (modelMatch) {
			const prefix = modelMatch[1];
			const rangeStart = cursor - prefix.length;
			const query = prefix.slice(1);
			const showModels = (available: ModelInfo[]) => {
				const scored = available.flatMap(model => {
					const selector = `${model.provider}/${model.id}`;
					const score = fuzzyScore(query, `${selector} ${model.name ?? ""}`);
					return score === null ? [] : [{ model, selector, score }];
				});
				scored.sort((a, b) => b.score - a.score);
				apply({
					source: "model",
					rangeStart,
					items: scored.slice(0, MAX_MENU_ITEMS).map(({ model, selector }) => ({
						value: `^${selector} `,
						label: `^${selector}`,
						description: model.name || model.id,
					})),
				});
			};
			// Tool-free chats cannot delegate tasks.
			if (isChat) apply(null);
			else if (models.length > 0) showModels(models);
			else {
				apply(null);
				timer = window.setTimeout(() => {
					// Forced: a non-forced read is answered by a still-fresh cache row,
					// which hides the model a just-added provider contributed.
					void rpc
						.getAvailableModels(true)
						.then(response => {
							if (cancelled) return;
							const data = response.success ? (response.data as AvailableModelsResult | undefined) : undefined;
							showModels(data?.models ?? []);
						})
						.catch(() => {
							if (!cancelled) apply(null);
						});
				}, 120);
			}
			return () => {
				cancelled = true;
				window.clearTimeout(timer);
			};
		}

		// 6. Emoji (async; the bucket JSON lazy-loads on first trigger).
		if (emojiAutocomplete) {
			void getEmojiSuggestions(before)
				.then(result => {
					if (!result) {
						apply(null);
						return;
					}
					apply({ source: "emoji", rangeStart: cursor - result.prefix.length, items: result.items });
				})
				.catch(() => {
					if (!cancelled) apply(null);
				});
			return () => {
				cancelled = true;
			};
		}

		apply(null);
		return () => {
			cancelled = true;
		};
	}, [
		text,
		sessionId,
		selectionRev,
		models,
		filePaths,
		commands,
		emojiAutocomplete,
		tabKind,
		textareaRef,
		setMenu,
		t,
		rpc,
	]);
	return dismissMenu;
}

export function mentionToken(before: string): string | undefined {
	return /(?:^|\s)(@(?:"[^"\n]*|[^\s@"]*))$/u.exec(before)?.[1];
}
