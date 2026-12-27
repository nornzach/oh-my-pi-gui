/**
 * Composer message submission policy. Text-mode slash commands execute
 * server-side through the prompt RPC. Builtins that require an interactive
 * surface are resolved through the same GUI affordance registry as the
 * command palette, so they can never leak into model context as literal text.
 * Session-replacing commands are blocked while a turn runs. Local-only
 * server commands rehydrate after settlement so transcript/context state
 * reflects the mutation.
 */

import type { AudioContent, AvailableCommand, ImageContent, RpcResponse } from "../../shared/rpc-types";
import { hydrateSession } from "../hooks/use-rpc-events";
import { toast } from "../stores/toast";
import { buildCurrentCommandMenu, type CommandAffordance, reloadFromGui } from "./command-registry";
import { translate } from "./i18n";
import { parseComposerMode } from "./input-modes";
import { focusedTabRpc, type TabRpc } from "./tab-rpc";

export type ComposerSendMode = "prompt" | "steer" | "followUp";

/** Builtin slash commands that replace the session server-side. */
const SESSION_REPLACING_COMMANDS: Record<string, true> = { new: true, clear: true };
// The desktop requires a visible preview/start step even when Core exposes a
// directly executable text command, or command discovery has not completed.
// `drop` is a GUI alias for `delete`, no longer advertised by Core.
const GUI_CONFIRMATION_COMMANDS = new Set(["share", "live", "btw", "delete", "drop"]);
/**
 * GUI-native slash commands (and common aliases) backed by desktop windows/pickers
 * rather than Core text-mode prompt execution. Intercepting them prevents typed
 * commands from silently leaking into the LLM as literal user messages.
 */
const GUI_NATIVE_SLASH_COMMANDS = new Set([
	"models",
	"model-roles",
	"roles",
	"settings",
	"config",
	"theme",
	"hotkeys",
	"keybindings",
	"hooks",
	"modes",
	"precise",
	"model-compare",
	"compare",
	"benchmark",
	"bench",
	"search",
	"find",
	"conversations",
	"bots",
	"prs",
	"logs",
	"tools-hub",
	"feedback",
	"scheduled-tasks",
	"quick-launcher",
	"quick",
	"secrets",
	"auto-compact",
	"auto-retry",
	"aside",
	"steering-target",
	"reload",
	"refresh",
	"reload-plugins",
]);

export type ComposerSubmit =
	/** Session-replacing command while busy — draft stays, warning toasted. */
	| { kind: "blocked" }
	/** A nonempty `?` draft goes to the session's side-question history. */
	| { kind: "btw"; question: string }
	/** Mid-run `steeringTarget: aside` message: answered in the run's side conversation, falling back to steer. */
	| {
			kind: "aside";
			question: string;
			images: ImageContent[];
			request: () => Promise<RpcResponse>;
			fallbackSteer: () => Promise<RpcResponse>;
			fallbackPrompt: () => Promise<RpcResponse>;
	  }
	/** Exact `/clear` — native clear_context RPC path (lib/messages.clearSessionContext). */
	| { kind: "clear" }
	/** A GUI-native command opened/executed its affordance synchronously. */
	| { kind: "handled" }
	/** Exact `/compact` — its own RPC; a refusal ("nothing to compact") is an
	 * outcome to report, not a lost message to restore. */
	| { kind: "compact"; request: () => Promise<RpcResponse> }
	/** Dispatch this lazy request; on success call {@link settleComposerResponse}. */
	| { kind: "send"; isResume?: boolean; request: () => Promise<RpcResponse> };

function runGuiAffordance(affordance: CommandAffordance, args?: string): boolean {
	const reportFailure = (cause: unknown): void => {
		toast({ variant: "error", title: translate("palette.failed"), message: String(cause) });
	};
	switch (affordance.kind) {
		case "action":
			void Promise.resolve(affordance.run(args)).catch(reportFailure);
			return true;
		case "toggle": {
			const normalized = args?.trim().toLowerCase();
			let nextValue: boolean;
			if (!normalized) {
				nextValue = !affordance.get();
			} else if (
				normalized === "on" ||
				normalized === "true" ||
				normalized === "1" ||
				normalized === "enable" ||
				normalized === "enabled"
			) {
				nextValue = true;
			} else if (
				normalized === "off" ||
				normalized === "false" ||
				normalized === "0" ||
				normalized === "disable" ||
				normalized === "disabled"
			) {
				nextValue = false;
			} else {
				toast({ variant: "warning", message: translate("input.toggleInvalidArg", { value: args?.trim() ?? "" }) });
				return false;
			}
			void Promise.resolve(affordance.set(nextValue)).catch(reportFailure);
			return true;
		}
		case "picker":
		case "window":
			affordance.open();
			return true;
		case "unavailable":
			toast({ variant: "warning", message: affordance.reason || translate("unavailable.tuiOnly") });
			return false;
		case "submenu": {
			const lowerArgs = args?.trim().toLowerCase();
			const match = lowerArgs
				? affordance.items.find(sub => {
						const nameTail = sub.name.trim().toLowerCase().split(/\s+/).at(-1);
						const labelTail = sub.label.trim().toLowerCase().split(/\s+/).at(-1);
						return (
							nameTail === lowerArgs ||
							labelTail === lowerArgs ||
							sub.name.trim().toLowerCase() === lowerArgs ||
							sub.label.trim().toLowerCase() === lowerArgs
						);
					})
				: affordance.items[0];
			if (match) {
				return runGuiAffordance(match.affordance);
			}
			toast({ variant: "warning", message: translate("unavailable.tuiOnly") });
			return false;
		}
		case "prompt":
			toast({ variant: "warning", message: translate("unavailable.tuiOnly") });
			return false;
	}
}

function findGuiOnlyBuiltin(message: string, commands: AvailableCommand[]): AvailableCommand | undefined {
	const match = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i.exec(message.trim());
	const name = match?.[1]?.toLowerCase();
	if (!name) return undefined;
	const hasArgs = Boolean(match?.[2]?.trim());
	const command = commands.find(
		candidate =>
			candidate.name.toLowerCase() === name || candidate.aliases?.some(alias => alias.toLowerCase() === name),
	);
	if (hasArgs && command?.allowArgs === false && name !== "models") {
		return undefined;
	}
	if (
		(GUI_CONFIRMATION_COMMANDS.has(name) || GUI_NATIVE_SLASH_COMMANDS.has(name) || (!hasArgs && name === "rename")) &&
		(!command || command.source === "builtin")
	) {
		return command ?? { name, source: "builtin", description: name, textModeExecutable: false };
	}
	return command?.source === "builtin" && command.textModeExecutable === false ? command : undefined;
}

export function isGuiOnlyBuiltinCommand(message: string, commands: AvailableCommand[]): boolean {
	return findGuiOnlyBuiltin(message, commands) !== undefined;
}

function runGuiOnlyBuiltin(message: string, commands: AvailableCommand[]): boolean | undefined {
	const wireCommand = findGuiOnlyBuiltin(message, commands);
	if (!wireCommand) return undefined;
	const match = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i.exec(message.trim());
	const name = match?.[1]?.toLowerCase() ?? wireCommand.name.toLowerCase();
	const args = match?.[2]?.trim() || undefined;
	const menu = buildCurrentCommandMenu(commands);
	const item =
		menu.find(
			candidate =>
				candidate.name.toLowerCase() === name || candidate.aliases?.some(alias => alias.toLowerCase() === name),
		) ?? menu.find(candidate => candidate.name.toLowerCase() === wireCommand.name.toLowerCase());
	if (!item) {
		toast({ variant: "warning", message: translate("unavailable.tuiOnly") });
		return false;
	}
	if (name === "reload" || name === "refresh" || name === "reload-plugins") {
		const tokens = args ? args.toLowerCase().split(/\s+/).filter(Boolean) : [];
		let keep = name === "reload-plugins";
		let tree = false;
		for (const token of tokens) {
			if (token === "keep") keep = true;
			else if (token === "tree") tree = true;
			else if (token !== "now") {
				toast({ variant: "warning", message: translate("reload.usage") });
				return false;
			}
		}
		void reloadFromGui(hydrateSession, keep || tree ? { keep, tree } : undefined).catch(cause => {
			toast({ variant: "error", title: translate("cmd.reload"), message: String(cause) });
		});
		return true;
	}
	if (name === "precise" && args) {
		// Pin the originating tab's RPC before awaiting so switching tabs mid-toggle
		// never sends the prompt to a different session.
		const originRpc = focusedTabRpc();
		void Promise.resolve(
			item.affordance.kind === "toggle" && !item.affordance.get() ? item.affordance.set(true) : undefined,
		)
			.then(() => originRpc.prompt(args))
			.then(res => {
				if (!res.success) {
					toast({
						variant: "error",
						title: translate("input.sendFailed"),
						message: res.error || translate("rpc.failed"),
					});
				}
			})
			.catch(cause => {
				toast({ variant: "error", title: translate("palette.failed"), message: String(cause) });
			});
		return true;
	}
	if ((name === "aside" || name === "steering-target") && args) {
		const normalized = args.trim().toLowerCase();
		const mapped = normalized === "aside" ? "on" : normalized === "steer" ? "off" : args;
		return runGuiAffordance(item.affordance, mapped);
	}
	if (name === "git" && args && item.affordance.kind === "submenu") {
		const trimmed = args.trim();
		const lowerArgs = trimmed.toLowerCase();
		if (lowerArgs !== "panel" && lowerArgs !== "tui") {
			const tuiItem = item.affordance.items.find(sub => sub.name === "git tui");
			const forwarded = lowerArgs.startsWith("tui ") ? trimmed.slice(4).trim() : trimmed;
			if (tuiItem) return runGuiAffordance(tuiItem.affordance, forwarded || undefined);
		}
	}
	return runGuiAffordance(item.affordance, args);
}

export function planComposerSubmit(input: {
	message: string;
	wireMessage?: string;
	images: ImageContent[];
	audios?: AudioContent[];
	hasAudio?: boolean;
	hasAttachments?: boolean;
	isStreaming: boolean;
	mode: ComposerSendMode;
	commands: AvailableCommand[];
	continueShortcuts?: readonly string[];
	steeringTarget?: "steer" | "aside";
	rpc?: Pick<TabRpc, "compact" | "followUp" | "prompt" | "steer"> & Partial<Pick<TabRpc, "resume" | "btwAside">>;
}): ComposerSubmit {
	const {
		message,
		wireMessage = message,
		images,
		audios,
		hasAudio = false,
		hasAttachments = false,
		isStreaming,
		mode,
		commands,
		continueShortcuts,
		steeringTarget = "steer",
		rpc = window.omp.rpc,
	} = input;
	const hasAudioPayload = Boolean(audios && audios.length > 0);
	const audioAttached = hasAudio || hasAudioPayload;
	const shortcut = parseComposerMode(message);
	if (shortcut?.mode === "btw") {
		return shortcut.body
			? { kind: "btw", question: parseComposerMode(wireMessage)?.body ?? shortcut.body }
			: { kind: "blocked" };
	}
	const isSlashCommand = message.startsWith("/");
	if (isSlashCommand && isStreaming) {
		const commandName = /^\/([a-z-]+)/i.exec(message)?.[1]?.toLowerCase();
		if (commandName !== undefined && SESSION_REPLACING_COMMANDS[commandName]) {
			toast({ variant: "warning", message: translate("sessionSwitch.busyBlocked") });
			return { kind: "blocked" };
		}
	}
	// Typed `/clear` (no args) takes the native clear_context RPC — forwarding it
	// as prompt text would fall through the TUI-only builtin and reach the model
	// as a literal user message.
	if (isSlashCommand && message.trim() === "/clear") {
		return { kind: "clear" };
	}
	// Manual compaction can spend minutes in provider summarization. Route the
	// exact command through its dedicated RPC so it gets the compact timeout
	// instead of timing out as an 8s prompt while still blocking the RPC queue.
	if (isSlashCommand && message.trim() === "/compact") {
		return { kind: "compact", request: () => rpc.compact() };
	}
	const guiHandled = isSlashCommand ? runGuiOnlyBuiltin(message, commands) : undefined;
	if (guiHandled !== undefined) return { kind: guiHandled ? "handled" : "blocked" };
	// Continue shortcuts (`input.continueShortcuts`, default `.` / `c`) resume
	// the agent without sending a message when submitted alone without
	// attachments, interrupting a running turn (except explicit follow-up queue).
	const trimmed = message.trim();
	const resume = rpc.resume;
	if (
		!isSlashCommand &&
		!hasAttachments &&
		!audioAttached &&
		images.length === 0 &&
		mode !== "followUp" &&
		resume &&
		continueShortcuts?.includes(trimmed)
	) {
		return { kind: "send", isResume: true, request: () => resume() };
	}
	if (!isSlashCommand && isStreaming) {
		if (
			mode !== "followUp" &&
			steeringTarget === "aside" &&
			!audioAttached &&
			wireMessage.trim().length > 0 &&
			rpc.btwAside
		) {
			const btwAside = rpc.btwAside;
			return {
				kind: "aside",
				question: wireMessage,
				images,
				request: () => btwAside(wireMessage, images),
				fallbackSteer: () =>
					hasAudioPayload ? rpc.steer(wireMessage, images, audios) : rpc.steer(wireMessage, images),
				fallbackPrompt: () =>
					hasAudioPayload ? rpc.prompt(wireMessage, images, undefined, audios) : rpc.prompt(wireMessage, images),
			};
		}
		return {
			kind: "send",
			request: () =>
				mode === "followUp"
					? hasAudioPayload
						? rpc.followUp(wireMessage, images, audios)
						: rpc.followUp(wireMessage, images)
					: hasAudioPayload
						? rpc.steer(wireMessage, images, audios)
						: rpc.steer(wireMessage, images),
		};
	}
	return {
		kind: "send",
		request: () =>
			hasAudioPayload ? rpc.prompt(wireMessage, images, undefined, audios) : rpc.prompt(wireMessage, images),
	};
}

/** Post-success settle: rehydrate after local-only slash commands. */
export async function settleComposerResponse(
	response: RpcResponse,
	hydrate: () => Promise<void> = hydrateSession,
): Promise<void> {
	if (!response.success) return;
	const data: unknown = response.data;
	if (
		response.command === "compact" ||
		(data !== null && typeof data === "object" && "agentInvoked" in data && data.agentInvoked === false)
	) {
		await hydrate();
	}
}
