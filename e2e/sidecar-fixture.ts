#!/usr/bin/env bun
/// <reference types="bun" />
import * as fs from "node:fs";
import { createInterface } from "node:readline";
import type {
	AgentMessage,
	ExtensionUIResponse,
	RpcCommand,
	RpcSecurityDashboardResult,
	RpcSessionState,
} from "../src/shared/rpc-types";

// A local protocol peer. No provider credentials, external network, or user session files.
if (process.argv.includes("stats")) {
	// Like the real server: a test that force-kills or times out the app must not leave this behind.
	const owner = Number(process.env.PI_STATS_OWNER_PID);
	if (owner > 0) {
		setInterval(() => {
			try {
				process.kill(owner, 0);
			} catch {
				process.exit(0);
			}
		}, 250);
	}
	const binary = process.env.OMP_GUI_TEST_STATS_BINARY;
	if (binary) {
		const child = Bun.spawn([binary, ...process.argv.slice(2)], {
			stdout: "inherit",
			stderr: "inherit",
			env: process.env,
		});
		process.on("SIGTERM", () => child.kill());
		process.on("exit", () => child.kill());
		await child.exited;
	} else {
		// The routes that contract a bare JSON array must actually receive one, so the
		// dashboard renders rows instead of its empty/error state.
		const lists: Record<string, unknown[]> = {
			"/api/stats/errors": [
				{
					id: 1,
					entryId: "err-1",
					sessionFile: "/home/dev/.omp/agent/sessions/2026-09-21-workspace-alpha.jsonl",
					folder: "/home/dev/projects/workspace-alpha",
					model: "claude-opus-4-1",
					provider: "anthropic",
					timestamp: 1758451200000,
					stopReason: "error",
					errorMessage:
						"stream disconn…fter 3 retries: upstream provider returned 529 overloaded_state for this deployment",
					usage: { totalTokens: 18_432 },
				},
			],
			"/api/stats/folders": [
				{
					folder: "/home/dev/projects/workspace-alpha",
					totalRequests: 142,
					failedRequests: 4,
					errorRate: 0.028,
					totalInputTokens: 921_400,
					totalOutputTokens: 148_220,
					totalCacheReadTokens: 4_812_000,
					totalCacheWriteTokens: 302_400,
					totalCost: 41.27,
					avgDuration: 8421,
					avgTokensPerSecond: 61.4,
				},
				{
					folder: "/home/dev/projects/a/much/longer/nested/repository/path/that/should/not/overflow/the/column",
					totalRequests: 9,
					failedRequests: 0,
					errorRate: 0,
					totalInputTokens: 12_400,
					totalOutputTokens: 2_220,
					totalCacheReadTokens: 0,
					totalCacheWriteTokens: 0,
					totalCost: 0.42,
					avgDuration: null,
					avgTokensPerSecond: null,
				},
			],
		};
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				const { pathname } = new URL(request.url);
				return Response.json(lists[pathname] ?? {}, { headers: { "x-omp-stats-dashboard": "1" } });
			},
		});
		process.stdout.write(`http://localhost:${server.port}\n`);
		process.on("SIGTERM", () => {
			server.stop(true);
			process.exit(0);
		});
	}
} else {
	const messages: AgentMessage[] = [];
	const count = Math.min(50_000, Number(process.env.OMP_GUI_TEST_HISTORY ?? 0));
	for (let index = 0; index < count; index++) {
		const common = { timestamp: 1700000000000 + index * 1000, entryId: `history-${index}` };
		if (index > 0 && index % 1000 === 0)
			messages.push({
				...common,
				role: "compactionSummary",
				summary: `Compacted history ${index}`,
				tokensBefore: 90000,
				tokensAfter: 12000,
			});
		else if (index % 1000 === 2)
			messages.push({
				...common,
				role: "user",
				content: [
					{ type: "text", text: `Image question ${index}` },
					{
						type: "image",
						mimeType: "image/png",
						data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6VQAAAAASUVORK5CYII=",
					},
				],
			});
		else if (index % 10 === 5)
			messages.push({
				...common,
				role: "assistant",
				content: [{ type: "toolCall", id: `tool-${index}`, name: "read", arguments: { path: "example.ts" } }],
				stopReason: "toolUse",
			});
		else if (index % 10 === 6)
			messages.push({
				...common,
				role: "toolResult",
				toolCallId: `tool-${index - 1}`,
				toolName: "read",
				content: [{ type: "text", text: `Result ${index}\nconst value = ${index};` }],
				isError: false,
			});
		else if (index % 2 === 0)
			messages.push({ ...common, role: "user", content: [{ type: "text", text: `History question ${index}` }] });
		else
			messages.push({
				...common,
				role: "assistant",
				content: [
					{ type: "thinking", thinking: `Consider context ${index}.` },
					{ type: "text", text: `History answer ${index}. This is a bounded local performance fixture.` },
				],
				stopReason: "stop",
			});
	}

	const model = {
		id: "local-fixture",
		name: "Local fixture",
		provider: "fixture",
		reasoning: true,
		contextWindow: 128000,
		maxTokens: 4096,
		input: ["text"],
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			// A discount with no peak windows is off-peak at every instant, so the
			// Token Meter's tariff row is deterministic whenever the suite runs.
			timeBased: { offPeakMultiplier: 0.5, peakWindows: [] },
		},
	};
	const state: RpcSessionState = {
		model,
		thinkingLevel: "medium",
		availableThinkingLevels: ["low", "medium", "high"],
		isStreaming: false,
		isCompacting: false,
		steeringMode: "all",
		followUpMode: "all",
		interruptMode: "immediate",
		sessionFile: null,
		cwd: process.cwd(),
		sessionId: `fixture-${process.pid}`,
		sessionName: "Audit session",
		fastModeEnabled: false,
		fastModeActive: false,
		tokensPerSecond: null,
		autoCompactionEnabled: true,
		autoRetryEnabled: true,
		messageCount: messages.length,
		queuedMessageCount: 0,
		todoPhases: [],
		systemPrompt: [],
		dumpTools: [],
		contextUsage: { tokens: 74_800, contextWindow: 128_000, percent: 58 },
		planModeEnabled: false,
		agentsPaused: false,
	};
	const folderGate = process.env.OMP_GUI_TEST_FOLDER_GATE;
	const loadFolderSession = (file: string) => {
		const lines = fs.readFileSync(file, "utf8").trim().split("\n");
		const [title, header, ...entries] = lines.map(line => JSON.parse(line));
		state.sessionFile = file;
		state.sessionName = title.title;
		state.sessionId = header.id;
		state.cwd = header.cwd;
		if (count === 0) {
			messages.length = 0;
			for (const entry of entries) messages.push({ ...entry.message, entryId: entry.id });
		}
		state.messageCount = messages.length;
	};
	const resumeFile = process.argv.includes("--session")
		? process.argv[process.argv.indexOf("--session") + 1]
		: undefined;
	if (folderGate && resumeFile) loadFolderSession(resumeFile);
	if (process.env.OMP_GUI_TEST_NO_DEFAULT_MODEL) {
		state.model = null;
		state.thinkingLevel = undefined;
		state.availableThinkingLevels = [];
	}
	let queue: { id: string; text: string; lane: string }[] = [];
	const snapshot = () => ({
		steering: queue.filter(item => item.lane === "steering"),
		followUp: queue.filter(item => item.lane === "followUp"),
	});
	let securityMode = "disabled";
	let streamTimer: Timer | null = null;
	let streamChunks = 0;
	let holdSettings = false;
	let releaseSettings: (() => void) | undefined;
	let dockVisible = false;
	const write = (data: unknown) => process.stdout.write(`${JSON.stringify(data)}\n`);
	const values: Record<string, unknown> = {
		"approval.mode": "ask",
		"theme.dark": "dark",
		"theme.light": "light",
		"theme.mode": "dark",
		"security.enabled": false,
		"compaction.reserveTokens": 8192,
	};
	const stats = {
		sessionId: state.sessionId,
		userMessages: 0,
		assistantMessages: 0,
		toolCalls: 0,
		toolResults: 0,
		totalMessages: 0,
		tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		cost: 0,
		premiumRequests: 0,
	};
	write({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });
	const lines = createInterface({ input: process.stdin });
	lines.on("line", line => {
		const command = JSON.parse(line) as RpcCommand | ExtensionUIResponse;
		if (process.env.OMP_GUI_TEST_RECORD)
			fs.appendFileSync(process.env.OMP_GUI_TEST_RECORD, `${JSON.stringify(command)}\n`);
		const ok = (data: unknown = {}) =>
			write({ type: "response", id: command.id, command: command.type, success: true, data });
		switch (command.type) {
			case "set_model":
				state.model = model;
				state.availableThinkingLevels = ["low", "medium", "high"];
				ok(model);
				break;
			case "set_thinking_level":
				state.thinkingConfigured = command.level;
				state.thinkingLevel = command.level === "auto" ? "medium" : command.level;
				ok({ thinkingConfigured: state.thinkingConfigured, thinkingLevel: state.thinkingLevel });
				break;
			case "get_state":
				ok(state);
				break;
			case "switch_session":
				if (command.sessionPath === process.env.OMP_GUI_TEST_RESTORE && !command.modelId) {
					write({
						type: "response",
						id: command.id,
						command: command.type,
						success: false,
						error: "Could not restore model fixture/retired",
					});
					break;
				}
				if (command.modelId === model.id && command.provider === model.provider) state.model = model;
				if (folderGate) loadFolderSession(command.sessionPath);
				ok();
				break;
			case "get_messages":
			case "get_transcript":
				ok({ messages });
				break;
			case "get_subagents":
				ok({
					subagents: dockVisible
						? [
								{
									id: "sub-1",
									index: 0,
									agent: "Explore",
									agentSource: "builtin",
									description: "fixture scout",
									status: "running",
									lastUpdate: Date.now(),
									spawnedAt: Date.now(),
								},
							]
						: [],
				});
				break;
			case "get_queue":
				ok({ ...snapshot(), entries: queue });
				break;
			case "get_available_models":
				ok({ models: [model], discoveryStates: [], refreshPending: false, generation: 1 });
				break;
			case "get_providers":
				ok({
					providers: [{ id: "fixture", name: "Local fixture", hasAuth: true, authenticated: true, modelCount: 1 }],
					models: [model],
					discoveryStates: [],
					refreshPending: false,
					generation: 1,
				});
				break;
			case "get_login_providers":
				ok({ providers: [] });
				break;
			case "get_settings":
				if (holdSettings && !command.paths) {
					holdSettings = false;
					const snapshot = { ...values };
					releaseSettings = () => ok({ values: snapshot, advisorEnabled: false, advisorActive: false });
					break;
				}
				ok({ values, advisorEnabled: false, advisorActive: false });
				break;
			case "set_setting":
				values[command.path] = command.value;
				ok({ path: command.path, value: command.value });
				break;
			case "get_settings_schema":
				ok({
					tabs: ["context", "model", "providers", "tasks", "files", "shell", "tools", "memory", "interaction"].map(
						id => ({ id, label: id, groups: [] }),
					),
					entries: [
						...["context", "model", "providers", "tasks", "files", "shell", "tools", "memory", "interaction"].map(
							tab => ({
								path: tab === "context" ? "compaction.enabled" : `fixture.${tab}`,
								type: "boolean",
								tab,
								label: tab === "context" ? "Auto compaction" : `Fixture ${tab}`,
								description: "Isolated audit setting",
								default: true,
							}),
						),
						{
							path: "compaction.reserveTokens",
							type: "number",
							tab: "context",
							label: "Reserve tokens",
							description: "Isolated numeric audit setting",
							default: 8192,
						},
					],
				});
				break;
			case "get_goal":
				ok({ enabled: false, status: "none" });
				break;
			case "get_loop_mode":
				ok({ enabled: false, state: "off" });
				break;
			case "get_vibe_mode":
				ok({ enabled: false });
				break;
			case "get_gui_themes":
			case "get_themes":
				ok({ themes: [] });
				break;
			case "get_available_commands":
				ok({
					commands: [
						"jobs",
						"share",
						"live",
						"btw",
						"settings",
						"stats",
						"theme",
						"benchmark",
						"collab",
						"import",
						"context",
						"debug",
						"tools",
						"models",
						"providers",
						"modes",
						"hotkeys",
					]
						.map(name => ({ name, source: "builtin", textModeExecutable: false, description: name }))
						.concat(
							["skill:adversarial-expert-review", "skill:fixture/deep-review"].map(name => ({
								name,
								source: "skill",
								textModeExecutable: false,
								description: name,
							})),
						),
				});
				break;
			case "get_context_report":
				ok({
					contextWindow: 128_000,
					model: model.id,
					breakdown: {
						contextWindow: 128_000,
						anchored: true,
						usedTokens: 74_800,
						systemPromptTokens: 4_100,
						systemToolsTokens: 6_900,
						systemContextTokens: 1_450,
						skillsTokens: 820,
						messagesTokens: 61_530,
					},
				});
				break;
			case "get_session_stats":
				ok(stats);
				break;
			case "get_git_changes":
				ok({ isRepo: false, root: null, base: null, files: [], truncated: false });
				break;
			case "get_git_status":
				ok({ isRepo: false, branch: null, staged: 0, unstaged: 0, untracked: 0 });
				break;
			case "pr_repo":
				ok({ available: true, repo: "fixture/local", defaultBranch: "main" });
				break;
			case "pr_list":
				ok([]);
				break;
			case "get_active_tools":
				ok({ tools: [] });
				break;
			case "get_jobs":
				ok({
					jobs: [
						{
							id: "done",
							type: "bash",
							label: "Completed local job",
							status: "completed",
							startTime: 1000,
							endedAt: 3000,
						},
					],
				});
				break;
			case "inspect_job_output":
				ok({
					streams: [{ id: "file:1", kind: "file", producer: "printf", consumer: "local-output.txt" }],
					text: command.streamId === "file:1" ? "Redirected fixture output" : "Command fixture output",
					truncated: false,
				});
				break;
			case "preview_share_session":
				ok({
					snapshotId: "fixture",
					preview: JSON.stringify({ messages }),
					serverUrl: "http://127.0.0.1/local-share",
					store: "blob",
					redactionEnabled: true,
				});
				break;
			case "share_session":
				ok({ url: "http://127.0.0.1/shared#local" });
				break;
			case "live_start":
				write({ type: "live_phase", phase: "connecting" });
				write({ type: "live_phase", phase: "listening" });
				ok({ voice: command.voice ?? "marin" });
				break;
			case "live_mute":
				ok({ muted: command.muted ?? true });
				break;
			case "live_stop":
				write({ type: "live_end" });
				ok();
				break;
			case "btw":
				ok({ question: command.question, replyText: "Local side answer", canBranch: false });
				break;
			case "get_plugins":
				ok({ plugins: [] });
				break;
			case "get_marketplaces":
				ok({ marketplaces: [] });
				break;
			case "get_prompt_templates":
				ok({ templates: [] });
				break;
			case "get_hooks":
				ok({ hooks: [] });
				break;
			case "get_mcp_servers":
				ok({ servers: [] });
				break;
			case "get_skills":
				ok({ skills: [] });
				break;
			case "get_security_dashboard": {
				if (securityMode === "unavailable") {
					write({
						type: "response",
						id: command.id,
						command: command.type,
						success: false,
						error: "Isolated dashboard unavailable",
					});
					break;
				}
				const dashboard: RpcSecurityDashboardResult = {
					enabled: securityMode !== "disabled",
					modelReady: true,
					modelLabel: "Local fixture",
					repositoryRoot: process.cwd(),
					scans: [],
					operations: [],
				};
				if (!["disabled", "unscanned"].includes(securityMode)) {
					const now = new Date().toISOString();
					const scan = {
						id: "scan",
						status:
							securityMode === "failed"
								? ("failed" as const)
								: securityMode === "incomplete"
									? ("partial" as const)
									: ("completed" as const),
						createdAt: now,
						producer: "fixture",
						findingCount: securityMode === "findings" ? 1 : 0,
						target: { kind: "working_tree" as const, displayName: "Working tree" },
					};
					dashboard.scans = [scan];
					dashboard.latest = {
						scan,
						findings:
							securityMode === "findings"
								? [
										{
											id: "f1",
											scanId: "scan",
											title: "Untrusted path reaches file access",
											summary: "Isolated finding",
											severity: "high",
											confidence: "high",
											disposition: "open",
											validation: "unvalidated",
											evidence: [],
										},
									]
								: [],
					};
					if (securityMode === "running")
						dashboard.operations = [
							{
								operationId: "op",
								planId: "plan",
								scanId: "scan",
								phase: "reviewing",
								createdAt: now,
								updatedAt: now,
								findingCount: 0,
							},
						];
				}
				ok(dashboard);
				break;
			}
			case "set_subagent_subscription":
			case "set_host_tools":
			case "set_host_uri_schemes":
				ok();
				break;
			case "extension_ui_response":
				if ("actionId" in command && command.id === "custom-e2e") {
					ok();
					if (command.actionId === "advance")
						write({
							type: "extension_ui_request",
							method: "customView",
							id: "custom-e2e",
							rows: [
								{ kind: "text", text: "Second extension step" },
								{ kind: "button", id: "finish", text: "Finish extension", disabled: false },
							],
						});
					else write({ type: "extension_ui_request", method: "cancel", id: "custom-end", targetId: "custom-e2e" });
					break;
				}
				state.isStreaming = false;
				ok();
				write({ type: "agent_end", messages: [], isTerminal: true });
				break;
			case "get_collab_state":
				ok(state.collab ?? { role: null, readOnly: false, participants: [] });
				break;
			case "bash": {
				if (command.command === "fixture:progress") {
					ok({ chunks: streamChunks });
					break;
				}
				if (command.command === "fixture:large-tool") {
					const tool = { toolCallId: "large-tool", toolName: "bash" };
					write({ type: "tool_execution_start", ...tool, args: { command: "local audit fixture" } });
					write({
						type: "tool_execution_end",
						...tool,
						result: { content: [{ type: "text", text: "bounded output line\n".repeat(25000) }] },
						isError: false,
					});
					ok();
					break;
				}
				if (command.command.startsWith("fixture:security:")) {
					securityMode = command.command.slice("fixture:security:".length);
					ok();
					break;
				}
				state.collab = {
					role: command.command === "fixture:readonly" ? "guest" : null,
					readOnly: command.command === "fixture:readonly",
					participants: [],
				};
				ok();
				write({ type: "collab_state", state: state.collab });
				break;
			}
			case "get_ssh_hosts":
				ok({ hosts: [], warnings: [], openSshAvailable: true });
				break;
			case "list_foreign_sessions":
				ok({ sessions: [] });
				break;
			case "set_plan_mode":
				state.planModeEnabled = command.enabled;
				ok({ enabled: command.enabled });
				break;
			case "plan_approval":
				ok({});
				break;
			case "steer":
			case "follow_up":
				queue = [
					...queue,
					{
						id: crypto.randomUUID(),
						text: command.message,
						lane: command.type === "steer" ? "steering" : "followUp",
					},
				];
				write({ type: "queue_update", ...snapshot() });
				ok();
				break;
			case "abort_and_restore_queue":
			case "abort_and_deliver_queue": {
				ok(command.type === "abort_and_restore_queue" ? snapshot() : { aborted: true });
				queue = [];
				write({ type: "queue_update", ...snapshot() });
				if (streamTimer) clearInterval(streamTimer);
				streamTimer = null;
				state.isStreaming = false;
				write({ type: "agent_end", messages: [], isTerminal: true });
				break;
			}
			case "abort":
				if (streamTimer) clearInterval(streamTimer);
				streamTimer = null;
				state.isStreaming = false;
				ok();
				write({ type: "agent_end", messages: [], isTerminal: true });
				break;
			case "prompt": {
				// A local builtin answers without a run; the deferred prompt_result is
				// what makes the GUI rehydrate the transcript (rpc-prompt-results.ts).
				const localBuiltin = () => {
					ok({ agentInvoked: false });
					setImmediate(() => {
						write({
							type: "prompt_result",
							id: command.id,
							agentInvoked: false,
							status: "completed",
							sessionSettled: true,
						});
						write({ type: "session_settled" });
					});
				};
				if (command.message === "fixture builtin") {
					write({ type: "command_output", text: "mysql | stdio | enabled [user]" });
					localBuiltin();
					break;
				}
				if (command.message === "fixture custom") {
					ok({ agentInvoked: false });
					write({
						type: "extension_ui_request",
						method: "customView",
						id: "custom-e2e",
						rows: [
							{ kind: "text", text: "First extension step" },
							{ kind: "button", id: "advance", text: "Advance extension", disabled: false },
						],
					});
					break;
				}
				if (command.message === "fixture form") {
					ok({ agentInvoked: false });
					write({
						type: "extension_ui_request",
						id: "form-e2e",
						method: "form",
						sections: [
							{
								title: [{ text: "Deploy" }],
								blocks: [
									{
										kind: "field",
										field: {
											kind: "choice",
											name: "strategy",
											label: [],
											multi: false,
											other: true,
											select: false,
											required: false,
											options: [
												{
													value: "internal-blue",
													label: [{ text: "Blue" }, { text: " environment", style: "strong" }],
													checked: false,
													disabled: false,
												},
											],
										},
									},
									{
										kind: "field",
										field: {
											kind: "text",
											name: "target",
											type: "text",
											multiline: false,
											label: [{ text: "Target" }],
											value: "",
											placeholder: "",
											required: true,
											pattern: "[a-z]+",
											rows: 1,
										},
									},
								],
							},
						],
					});
					break;
				}
				if (command.message === "fixture dock") {
					dockVisible = true;
					state.todoPhases = [
						{ name: "Release", tasks: [{ content: "Review the workflow", status: "in_progress" }] },
					];
					messages.push(
						{
							role: "assistant",
							timestamp: Date.now(),
							content: [
								{ type: "text", text: "Checking the release." },
								{ type: "toolCall", id: "record-task", name: "todo", arguments: { op: "init" } },
							],
						},
						{
							role: "toolResult",
							toolCallId: "record-task",
							toolName: "todo",
							details: { phases: state.todoPhases },
							content: [],
						},
					);
					localBuiltin();
					break;
				}
				if (command.message === "fixture hold settings") {
					holdSettings = true;
					ok();
					break;
				}
				if (command.message === "fixture release settings") {
					releaseSettings?.();
					releaseSettings = undefined;
					ok();
					break;
				}
				if (command.message === "fixture uncertain")
					write({
						type: "response",
						id: command.id,
						command: command.type,
						success: false,
						code: "rpc_delivery_unknown",
						error: "Isolated lost acknowledgement",
					});
				else ok();
				state.isStreaming = true;
				const user: AgentMessage = {
					role: "user",
					content: [{ type: "text", text: command.message }],
					timestamp: Date.now(),
					entryId: crypto.randomUUID(),
				};
				messages.push(user);
				write({ type: "agent_start" });
				write({ type: "message_end", message: user });
				if (command.message === "fixture folder background" && folderGate) {
					streamTimer = setInterval(() => {
						if (!fs.existsSync(folderGate)) return;
						if (streamTimer) clearInterval(streamTimer);
						streamTimer = null;
						const answer: AgentMessage = {
							role: "assistant",
							content: [{ type: "text", text: "Completed in the background" }],
							timestamp: Date.now(),
							entryId: crypto.randomUUID(),
							stopReason: "stop",
						};
						messages.push(answer);
						state.messageCount = messages.length;
						state.isStreaming = false;
						write({ type: "message_end", message: answer });
						write({ type: "agent_end", messages: [answer], isTerminal: true });
					}, 30);
				} else if (command.message === "fixture stream") {
					const answer: AgentMessage = {
						role: "assistant",
						content: [],
						timestamp: Date.now(),
						entryId: crypto.randomUUID(),
					};
					write({ type: "message_start", message: answer });
					streamChunks = 0;
					if (streamTimer) clearInterval(streamTimer);
					streamTimer = setInterval(() => {
						streamChunks++;
						write({
							type: "message_update",
							message: answer,
							assistantMessageEvent: {
								type: "text_delta",
								contentIndex: 0,
								// One paragraph per chunk: the live tail renders as Markdown, where
								// single newlines are soft breaks that join lines into one paragraph.
								delta: `Stream chunk ${streamChunks}.\n\n`,
								partial: answer,
							},
						});
					}, 16);
				} else if (command.message === "fixture slow") {
					const answer: AgentMessage = {
						role: "assistant",
						content: [],
						timestamp: Date.now(),
						entryId: crypto.randomUUID(),
					};
					write({ type: "message_start", message: answer });
					write({
						type: "message_update",
						message: answer,
						assistantMessageEvent: {
							type: "text_delta",
							contentIndex: 0,
							delta: "Working slow step...",
							partial: answer,
						},
					});
				} else if (command.message === "fixture approval") {
					write({
						type: "extension_ui_request",
						id: "approval",
						method: "select",
						title: `Allow tool: bash\n${"x".repeat(2200)}\ncritical final argument`,
						options: ["Approve", "Deny"],
					});
				} else if (command.message !== "fixture running") {
					if (command.message === "fixture background notification") {
						const batch: AgentMessage[] = [
							{
								role: "assistant",
								entryId: crypto.randomUUID(),
								timestamp: Date.now(),
								content: [
									{ type: "toolCall", id: "build-arm", name: "bash", arguments: { command: "build desktop" } },
								],
							},
							{
								role: "custom",
								customType: "async-notify",
								entryId: crypto.randomUUID(),
								timestamp: Date.now(),
								display: true,
								content:
									"<system-notice>Background job bg_1 (INTERNAL_BUILD_COMMAND) is still running. Its output matched /PRIVATE_MATCH_PATTERN/: building arm64 DMG</system-notice>",
								details: {
									reports: [
										{
											id: "bg_1",
											type: "bash",
											pattern: "PRIVATE_MATCH_PATTERN",
											lines: ["building arm64 DMG"],
											omitted: 0,
											running: true,
											stopped: false,
										},
									],
								},
							},
						];
						for (const message of batch) {
							messages.push(message);
							write({ type: "message_end", message });
						}
					}
					const answer: AgentMessage = {
						role: "assistant",
						content: [
							{
								type: "text",
								text:
									command.message === "fixture math"
										? `只有统计口径相同时，才有：

\\[\\boxed{TPM = TPS \\times 60}\\]

- \\(P\\)：参数数量，例如 \\(8\\times10^9\\)。

那么，纯权重带宽模型下：

\\[
\\boxed{TPS_{\\text{decode}}\\approx \\frac{\\text{显存有效带宽，byte/s}}{\\text{每步读取的权重，byte}}}
\\]

纯生成阶段 TPS：

\\[
TPS_{\\text{decode}}
=
\\frac{500-1}{12-2}
=
49.9
\\]

减 1 是因为，第一个 token 已经在第 2 秒收到。

\\[
T_{\\text{请求}} = T_{\\text{排队等待}} + T_{\\text{网络传输}} + T_{\\text{输入预处理}} + T_{\\text{输入分词}} + T_{\\text{首令牌等待}} + \\frac{N_{\\text{输出令牌总数}}-1}{TPS_{\\text{decode}}} + T_{\\text{结果后处理}}
\\]`
										: "Local fixture reply",
							},
						],
						timestamp: Date.now(),
						entryId: crypto.randomUUID(),
						stopReason: "stop",
					};
					messages.push(answer);
					write({ type: "message_end", message: answer });
					state.isStreaming = false;
					write({ type: "agent_end", messages: [answer], isTerminal: true });
					if (process.env.OMP_FIXTURE_EMIT_PROMPT_RESULT === "1") {
						write({ type: "prompt_result", id: command.id, status: "completed" });
					}
				}
				break;
			}
			case "review_foreign_config":
				ok({ sources: [], kept: 0, skipped: [] });
				break;
			default:
				write({
					type: "response",
					id: command.id,
					command: command.type,
					success: false,
					error: `Fixture does not implement ${command.type}`,
				});
		}
	});
}
