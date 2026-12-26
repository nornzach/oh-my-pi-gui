/**
 * Synthetic Bots team, multi-bot delegations, group room, routines, file watches,
 * and shared memories for the showcase capture, written through LocalBotStore into
 * the isolated profile's local-bots.db. No live network or credentials are touched.
 */

import { LocalBotStore } from "../src/main/local-bot/store";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

export interface ShowcaseBotHandles {
	chiefName: string;
	groupName: string;
}

export function seedShowcaseBots(
	dbPath: string,
	project: string,
	language: "en" | "zh",
	now: number,
): ShowcaseBotHandles {
	const text = (en: string, zh: string) => (language === "zh" ? zh : en);
	const store = new LocalBotStore(dbPath);
	try {
		const chief = store.createBot({
			name: "Atlas",
			avatar: "AT",
			role: text("Chief Orchestrator", "主协调官"),
			isMain: true,
			avatarShape: "brain",
			avatarColor: "#14B3A5",
			model: "claude-opus-4-6",
			approvalMode: "workspace-auto",
			workDir: project,
			pinned: true,
			dailyBudgetUsd: 12,
			maxRunCostUsd: 2.5,
			instructions: text(
				"Coordinate specialist bots for Aurora Web releases, delegate focused audits, and summarize verified results concisely.",
				"负责统筹 Aurora Web 版本交付，将专项审查派发给对应专家机器人，并汇总经过验证的结论。",
			),
		});

		const nova = store.createBot({
			name: "Nova",
			avatar: "NV",
			role: text("UI & Accessibility", "界面与无障碍专家"),
			avatarShape: "star",
			avatarColor: "#7C6CF6",
			model: "claude-sonnet-4-5",
			approvalMode: "workspace-auto",
			workDir: project,
			section: text("Specialists", "专项专家"),
			instructions: text(
				"Audit contrast tokens, keyboard focus rings, and component ergonomics.",
				"负责审查主题对比度、键盘焦点环与组件交互体验。",
			),
		});

		const scout = store.createBot({
			name: "Scout",
			avatar: "SC",
			role: text("Security & QA Auditor", "安全与质量审计"),
			avatarShape: "shield",
			avatarColor: "#4F7DF3",
			model: "gpt-5.4",
			approvalMode: "smart-auto",
			workDir: project,
			section: text("Specialists", "专项专家"),
			instructions: text(
				"Verify dependency integrity, CSP policies, and regression coverage.",
				"负责检查依赖漏洞、CSP 安全策略与回归测试覆盖。",
			),
		});

		const pulse = store.createBot({
			name: "Pulse",
			avatar: "PL",
			role: text("Release & Ops", "发版与运维值守"),
			avatarShape: "rocket",
			avatarColor: "#F07C41",
			model: "deepseek-v3.2",
			approvalMode: "workspace-auto",
			workDir: project,
			section: text("Operations", "运维值守"),
			instructions: text(
				"Monitor canary metrics, draft release changelogs, and watch build pipelines.",
				"负责监控灰度指标、整理版本更新日志并巡检构建流水线。",
			),
		});

		// --- 1. Chief DM conversation: user prompt + tool steps + 2 completed delegations + pending routine proposal ---
		store.addMessage(
			chief.id,
			"user",
			text(
				"Coordinate the Aurora Web v2.4 release check: have Nova verify contrast & keyboard traps, ask Scout to audit dependencies, and propose a weekday pre-release routine.",
				"帮我统筹 Aurora Web v2.4 发版前检查：让 Nova 核查对比度与键盘焦点，让 Scout 审计依赖安全，再提议一个工作日发版巡检例行任务。",
			),
		);

		const chiefRun = store.createRun(chief.id, "chat");
		store.updateRun(chiefRun.id, {
			state: "succeeded",
			startedAt: now - 4 * MINUTE,
			endedAt: now - 3 * MINUTE,
			model: "claude-opus-4-6",
			provider: "anthropic",
			inputTokens: 18_420,
			outputTokens: 1_260,
			cacheReadTokens: 12_800,
			costUsd: 0.042,
			turns: 3,
		});

		const step1 = store.createToolStep(chief.id, chiefRun.id, "delegate_work", {
			bot: "Nova",
			goal: text("Audit contrast & keyboard focus in Settings", "审查设置页对比度与键盘焦点"),
		});
		store.finishToolStep(
			step1.id,
			true,
			text("W1 succeeded: WCAG AA 7.4:1 verified, 0 focus traps.", "W1 已完成：WCAG AA 7.4:1 通过，0 处焦点陷阱。"),
		);

		const step2 = store.createToolStep(chief.id, chiefRun.id, "delegate_work", {
			bot: "Scout",
			goal: text("Run dependency CVE & CSP security check", "执行依赖漏洞与 CSP 安全审计"),
		});
		store.finishToolStep(
			step2.id,
			true,
			text("W2 succeeded: 0 high/critical CVEs, strict CSP intact.", "W2 已完成：0 个高危漏洞，严格 CSP 校验通过。"),
		);

		const step3 = store.createToolStep(chief.id, chiefRun.id, "propose_routine", {
			name: text("Pre-release a11y & security guard", "发版前无障碍与安全守卫"),
			schedule: "0 9 * * 1-5",
		});
		store.finishToolStep(step3.id, true, text("Proposal queued for approval.", "例行任务提案已生成，等待确认。"));

		const d1 = store.createDelegation(
			chief.id,
			nova.id,
			text("Audit focus rings and WCAG contrast across Settings & Dialogs", "审查设置页与弹窗的焦点环与对比度"),
			text(
				"Verify dark/light contrast ratio >= 4.5:1 and Escape order.",
				"核验明暗主题对比度 >= 4.5:1 及 Esc 关闭顺序。",
			),
			null,
			chiefRun.id,
		);
		store.updateDelegation(d1.id, {
			state: "done",
			result: text(
				"All 14 dialog surfaces passed WCAG AA (min 7.4:1); verified Escape chain across Settings and Model Picker.",
				"全部 14 处弹窗表面通过 WCAG AA（最低 7.4:1），已确认设置与模型选择器的 Esc 返回链路正常。",
			),
		});

		const d2 = store.createDelegation(
			chief.id,
			scout.id,
			text("Verify zero high-severity CVEs and strict CSP headers", "检查高危依赖漏洞与严格 CSP 响应头"),
			text("Inspect lockfile advisories and external script boundaries.", "核查锁文件漏洞公告与外部脚本边界。"),
			null,
			chiefRun.id,
		);
		store.updateDelegation(d2.id, {
			state: "done",
			result: text(
				"0 critical/high advisories across 412 packages; CSP blocks inline eval and untrusted origins.",
				"412 个依赖包 0 个严重/高危漏洞；CSP 已阻断内联 eval 与非信任源。",
			),
		});

		store.addMessage(
			chief.id,
			"assistant",
			text(
				"Both specialist audits are complete and **Aurora Web v2.4** is clear to tag:\n\n- **Nova (`W1`)**: All 14 dialog surfaces pass WCAG AA (`7.4:1` minimum) with clean Escape layering.\n- **Scout (`W2`)**: Zero critical or high advisories across 412 dependencies; strict CSP verified.\n\nI also drafted a quiet weekday **Pre-release a11y & security guard** routine below — approve it whenever you want it active.",
				"两位专家的专项审计均已完成，**Aurora Web v2.4** 已达到发版标准：\n\n- **Nova（`W1`）**：全部 14 处弹窗通过 WCAG AA（最低 `7.4:1`），Esc 层级返回无冲突。\n- **Scout（`W2`）**：412 个依赖 0 个高危漏洞，严格 CSP 边界校验通过。\n\n同时我起草了一项工作日静默巡检提案 **发版前无障碍与安全守卫**，确认即可自动启用。",
			),
			chiefRun.id,
		);

		store.createRoutineProposal({
			botId: chief.id,
			runId: chiefRun.id,
			action: "create",
			routineId: null,
			name: text("Pre-release a11y & security guard", "发版前无障碍与安全守卫"),
			prompt: text(
				"Run contrast checks and dependency audit on aurora-web; stay quiet if zero regressions are found.",
				"对 aurora-web 执行无障碍对比度与依赖安全巡检；若无回归保持静默。",
			),
			schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: TZ },
			enabled: true,
			expectedUpdatedAt: null,
			autoApplied: false,
			previousRoutine: null,
		});

		// --- 2. Routines & File Watches (nextRunAt far enough out so nothing fires during capture) ---
		store.createRoutine(
			{
				botId: chief.id,
				name: text("Morning PR & CI triage", "晨间 PR 与 CI 巡检"),
				prompt: text(
					"Summarize failing checks and PRs waiting more than 24h; stay quiet if all green.",
					"汇总失败的检查项和等待超过 24 小时的 PR；全绿时保持静默。",
				),
				schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: TZ },
				enabled: true,
				suppressNoop: true,
			},
			now + 6 * HOUR,
		);

		store.createRoutine(
			{
				botId: pulse.id,
				name: text("Canary p95 latency watchdog", "灰度 p95 延迟哨兵"),
				prompt: text(
					"Check staging error rate and p95 latency; escalate only if latency rises > 20%.",
					"检查预发布错误率与 p95 延迟；仅在延迟上升超过 20% 时告警。",
				),
				schedule: { kind: "interval", everyMs: 30 * MINUTE, anchor: now },
				enabled: true,
				suppressNoop: true,
			},
			now + 4 * HOUR,
		);

		store.createFileWatch({
			botId: chief.id,
			name: text("Design token contrast guard", "设计 Token 对比度监听"),
			watchPath: project,
			glob: "src/**/*.css",
			promptTemplate: text(
				"Check modified CSS tokens for dark/light WCAG AA contrast regressions.",
				"检查改动的 CSS token 是否引入深浅色对比度回归。",
			),
			enabled: true,
			cooldownSec: 60,
		});

		// --- 3. Pinned Team & Bot Memories ---
		store.addMemoryItem({
			scope: "team",
			scopeId: "team",
			kind: "procedure",
			pinned: true,
			author: "Atlas",
			content: text(
				"Every Aurora Web release requires Nova's WCAG AA pass and Scout's clean CVE check before Pulse tags main.",
				"每次 Aurora Web 发版前必须通过 Nova 无障碍验收与 Scout 漏洞零告警，再由 Pulse 打标签。",
			),
		});
		store.addMemoryItem({
			scope: "user",
			scopeId: "user",
			kind: "preference",
			pinned: true,
			author: "user",
			content: text(
				"Keep release briefs under 6 bullets and cite exact file paths.",
				"发版简报控制在 6 条要点以内，并附具体文件路径。",
			),
		});

		// --- 4. Multi-Bot Group Collaboration Room ---
		const groupName = text("Release Desk", "发版协同室");
		const group = store.createGroup({
			name: groupName,
			notice: text(
				"Aurora Web v2.4 sign-off channel — @mention any specialist or coordinate through Atlas.",
				"Aurora Web v2.4 发版签核频道 — 可直接 @ 任意专家或由 Atlas 统一派发。",
			),
			memberIds: [chief.id, nova.id, scout.id, pulse.id],
			adminBotId: chief.id,
			mode: "everyone",
			workDir: project,
			pinned: true,
		});

		store.addMemoryItem({
			scope: "group",
			scopeId: group.id,
			kind: "decision",
			pinned: true,
			author: "Atlas",
			content: text(
				"Release v2.4 sign-off requires WCAG AA >= 4.5:1 from Nova and 0 critical/high CVEs from Scout before Pulse tags.",
				"v2.4 发版门禁：需 Nova 确认 WCAG AA >= 4.5:1 且 Scout 确认高危漏洞清零后，再由 Pulse 打标。",
			),
		});
		store.addMemoryItem({
			scope: "group",
			scopeId: group.id,
			kind: "fact",
			pinned: true,
			author: "Pulse",
			content: text(
				"Tag pushes trigger parallel macOS (arm64/x64), Windows x64, and Linux x64 builds with automatic updater feeds.",
				"推送版本标签自动触发 macOS（arm64/x64）、Windows x64、Linux x64 三端并行构建并生成更新源。",
			),
		});

		store.addGroupMessage(
			group.id,
			"user",
			null,
			text(
				"@Atlas @Nova @Scout ready for final sign-off on Aurora Web v2.4 before @Pulse cuts the tag?",
				"@Atlas @Nova @Scout Aurora Web v2.4 最终签核准备好了吗？确认完让 @Pulse 打版本标签。",
			),
			[chief.id, nova.id, scout.id, pulse.id],
		);

		store.addGroupMessage(
			group.id,
			"bot",
			chief.id,
			text(
				"Collecting final green lights from @Nova and @Scout now — @Pulse hold the tag until both confirm.",
				"正在汇总 @Nova 和 @Scout 的最终确认 — @Pulse 先暂缓打标，等两位签核落地。",
			),
			[nova.id, scout.id, pulse.id],
		);

		store.addGroupMessage(
			group.id,
			"bot",
			nova.id,
			text(
				"Signed off on UI & accessibility: `SettingsDialog.tsx` and `ThemeTokens.css` pass **7.4:1** contrast in both themes, and all 42 interaction tests are green.",
				"界面与无障碍已签核：`SettingsDialog.tsx` 与 `ThemeTokens.css` 在深浅色下均达到 **7.4:1** 对比度，42 项交互测试全绿。",
			),
			[chief.id],
		);

		store.addGroupMessage(
			group.id,
			"bot",
			scout.id,
			text(
				"Signed off on security: zero high/critical advisories across 412 packages, strict CSP active, and sandboxed MCP headers verified.",
				"安全审计已签核：412 个依赖 0 个高危漏洞，严格 CSP 生效，MCP 鉴权隔离校验无误。",
			),
			[chief.id],
		);

		store.addGroupMessage(
			group.id,
			"bot",
			pulse.id,
			text(
				"All gates green. `v2.4.0` changelog is staged and cross-platform CI workflows (macOS, Windows, Linux) are ready to trigger on tag push.",
				"全部门禁已绿。`v2.4.0` 更新日志已就绪，推送标签即可自动触发 macOS / Windows / Linux 三端并行构建发布。",
			),
			[chief.id],
		);

		return { chiefName: chief.name, groupName };
	} finally {
		store.close();
	}
}
