<div align="center">

# omp GUI

**Parallel coding agents &amp; autonomous bot teams. One fast desktop app.**<br>
**并行编码 Agent 与自主机器人团队，尽在一个极速桌面端。**

<a href="https://github.com/nornzach/oh-my-pi-gui/releases"><img src="https://img.shields.io/github/v/release/nornzach/oh-my-pi-gui?style=flat&colorA=161b22&colorB=2dd4bf" alt="Release"></a>
<a href="https://github.com/nornzach/oh-my-pi-gui/releases"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fnornzach.github.io%2Foh-my-pi-gui%2Fdownloads.json&style=flat&cacheSeconds=3600" alt="Downloads"></a>
<a href="https://github.com/nornzach/oh-my-pi-gui/stargazers"><img src="https://img.shields.io/github/stars/nornzach/oh-my-pi-gui?style=flat&colorA=161b22&colorB=f59e0b" alt="Stars"></a>
<a href="https://github.com/nornzach/oh-my-pi-gui/issues"><img src="https://img.shields.io/github/issues/nornzach/oh-my-pi-gui?style=flat&colorA=161b22&colorB=818cf8" alt="Open issues"></a>
<a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-be185d?style=flat" alt="License: MIT"></a>
<img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-161b22?style=flat" alt="Platform: macOS | Windows | Linux">
<img src="https://img.shields.io/badge/Electron-36-47848F?style=flat&logo=electron&logoColor=white" alt="Electron">
<img src="https://img.shields.io/badge/React-19-61DAFB?style=flat&logo=react&logoColor=white" alt="React">

[English](#english) · [中文](#中文) · [Website / 官网](https://nornzach.github.io/oh-my-pi-gui/) · [Releases / 下载](https://github.com/nornzach/oh-my-pi-gui/releases)

</div>

---

## English

Keep parallel coding sessions, Git diffs, terminals, and **autonomous multi-bot teams** in one responsive desktop home. Review uncommitted changes while another tab runs in its own Git worktree, compare two sessions in a split view, open a tool-free Chat to think through an idea, or coordinate a team of specialist AI bots with shared memory, routines, file watches, and MCP connectors.

Built on [omp](https://github.com/can1357/oh-my-pi), this Electron desktop app bundles its own compiled agent binary: **users of the DMG, NSIS, portable, AppImage, and `.deb`/`.rpm` packages do not need to install omp, Bun, or Node separately.** It complements the TUI and shares your `~/.omp` configuration and sessions.

[Autonomous Bots](#en-bots) · [What's new in 1.9.0](#en-recent) · [Features](#en-features) · [Gallery](#en-gallery) · [Install](#en-install) · [Shortcuts](#en-shortcuts) · [Themes](#en-themes) · [Development](#en-development) · [Help](#en-help)

> **v1.9.0** bundles updated OMP Core 19.8.14 ([Core commit](https://github.com/nornzach/oh-my-pi/commit/b8d3fb2c5ddf273a7c74bbbcf0e8f56cf9d8a4d6)) with **20× faster thin-shell sidecar startup (`183 ms`)**, **85% smaller eager startup JS**, a **single-row 36px chrome & unified Settings redesign**, and full **5-language localization** (`English`, `中文`, `한국어`, `Русский`, `ไทย`). [Downloads & release notes](https://github.com/nornzach/oh-my-pi-gui/releases/tag/v1.9.0)

<img src="docs/screenshots/en/01-conversation.png" alt="English omp GUI v1.9.0 conversation in the synthetic aurora-web project" width="100%">

**About the screenshots:** every image is a full-screen Electron GUI capture of a synthetic `aurora-web` project and fictional bot team (`Atlas`, `Nova`, `Scout`, `Pulse`). Conversations, delegations, model rosters, routines, and metrics are scripted demonstration data — not live provider benchmarks, accounts, or personal workspaces.

<a id="en-bots"></a>
### Autonomous Bots & Multi-Agent Teams

Beyond ad-hoc coding tabs, **Bots** gives you a persistent team of specialist AI agents that keep working across conversations, files, schedules, and servers:

| Chief Orchestrator, Delegations & Routines | Multi-Bot Group Room & Shared Memory |
|---|---|
| ![English Autonomous Bots workspace with Atlas orchestrating Nova and Scout delegations, Routine Proposal, and File Watch Triggers](docs/screenshots/en/22-bots.png) | ![English Multi-Bot Release Desk group room with Atlas, Nova, Scout, and Pulse beside pinned Group Persistent Memory](docs/screenshots/en/23-bots-group.png) |

- **Chief Orchestrator + Specialist Sub-Bots**: Define a Chief Orchestrator (`Atlas`) and specialist bots (`Nova` for UI & Accessibility, `Scout` for Security & QA, `Pulse` for Release & Ops) with individual models, instructions, approval modes, USD spend budgets, and expressive animated vector avatars.
- **Traceable Work Delegation (`#W1`, `#W2`)**: Ask the Chief once — it dispatches structured subtasks to specialists, renders live expandable delegation cards in chat, and synthesizes verified reports.
- **Multi-Bot Group Rooms & Persistent Memory**: Put multiple bots in one project channel with `@mention` routing, backed by pinned **Group**, **Team**, and **User** persistent memory scopes.
- **Quiet Routines, File Watches & Webhooks**: Describe recurring routines in natural language with one-click in-chat confirmation cards (`RoutineProposalCard`) and quiet-when-green suppression; trigger bots locally via filesystem globs (`src/**/*.css`) or remotely via rate-limited webhooks.
- **Local (Zero-Docker), Local Docker, or Remote VPS (Native & Docker)**: Run bots immediately on your machine without Docker, isolate them in local Docker containers, or deploy to a remote macOS/Linux host over SSH — with **one-click Local → Remote Migration** transferring bots, workspaces (with path rewriting), model auth, MCP headers, marketplace plugins, nested skills, and routines.
- **Per-Bot MCP & Plugin Connectors + Smart Risk Guard**: Bind MCP servers (with inline latency tests & OAuth) and omp plugins directly to bots or groups, guarded by `smart-auto` / `workspace-auto` / `full-auto` / `ask` policies and daily/per-run budgets.

<a id="en-recent"></a>
### What's new in 1.9.0

- **20× Faster Startup & Full-Stack Performance**: Thin-shell `rpc-ui` cold sidecar boot cut from `3.77 s` to **`183 ms`**; eager renderer bundle minified and code-split from `18.67 MB` to **`2.83 MB`** (`-85%`); 35+ read/cancel RPC commands moved off the serial queue; non-blocking session leases; compact `get_state` frames; fixed terminal frame compaction; LRU code highlighting; fast `.git/index`-reusing checkpoints; batched IPC frames; and SQLite `synchronous = NORMAL` for local/bot stores.
- **Refined Single-Row Chrome & Quiet Canvas**: Merged `TitleBar + TabBar` into one crisp **36px** top bar; auto-hiding idle `FloatingActivity` rail (~250px wider centered conversation when idle); non-jumping fixed-width Inspector tabs with a top-level **`Working tree | Session edits`** segmented diff toggle; split top-right `[◫]` drawer toggle (preserving your last tab) + `[N]` direct Git Diff jump badge; right-gutter faded `ConversationNavigator`; normalized `15px` user bubbles; and persistent top-bar chrome above every docked secondary page.
- **Grouped Settings & Unified `Settings → Providers`**: Semantic sidebar groups in `SettingsWindow`, instant 5-language switcher in `Settings → General` & sidebar footer, full OAuth / API key / custom provider setup directly inside `Settings → Providers`, multi-role toggle menu in `ModelCompare`, context-aware `Back to settings` / `Back to bots` navigation, and hardened Session Folder close/worktree lifecycle.

<a id="en-features"></a>
### A workspace for the whole workflow

| Area | What you can do | Scope & boundaries |
|---|---|---|
| **Autonomous Bots** | Orchestrate Chief + specialist bots, multi-bot group rooms, persistent memory, routines, file watches, webhooks, MCP connectors, and local/Docker/remote Native hosts with one-click migration. | Remote deployments require SSH access to a target Linux/macOS host; Docker mode requires Docker. |
| **Parallel sessions & worktrees** | Run unlimited tabs with independent sidecars and message queues; create isolated Git worktree tabs (`⌥T`), compare two sessions in a split view, or open tool-free Chat tabs (`⇧⌘T`). | Separate runtimes are process isolation, not an OS sandbox. Worktrees require Git. |
| **Session Folders (Spaces)** | Organize open tabs into nested workspace folders (like Arc Spaces); each folder remembers its own tab order without duplicating processes. | Closing a tab from its last visible folder prompts on live runs/worktrees and releases its sidecar cleanly. |
| **Diff, Editor, Terminal & Browser** | Review Git Working Tree vs Session Edits with native staging/commit/stash/revert, edit files in CodeMirror (`⌘S`), share live PTY terminals (`pty: true`), and drive an embedded DevTools browser with the agent. | Browser sign-ins persist across tabs so agent pages act as you. |
| **Checkpoints & Quick Launcher** | Automatic per-turn workspace checkpoints let you rewind code alongside conversation branches; hit `⇧⌘Space` from any desktop app to send prompts via the floating Quick Launcher. | Checkpoints reuse `.git/index` for fast per-turn capture. |
| **Scheduled Tasks & Insights** | Run recurring Cron, interval, or one-shot tasks in read-only or isolated Git worktree mode with optional shell verification (`bun test`), review queue, and 30-day cost & success analytics. | Desktop tasks run while omp is open; missed sleep slots are recorded, never replayed. |
| **Models, Roles & Providers** | Sign in via OAuth, manage API keys, add custom OpenAI/Anthropic endpoints with auto model fetch directly in `Settings → Providers`, assign multiple roles in `ModelCompare`, and control thinking/fast tiers. | OAuth and reasoning tiers depend on provider/model support. |
| **MCP, Skills, Plugins & Approvals** | Manage MCP servers, skills, plugins, marketplaces, hooks, and visual `bash.patterns` auto-approval rules (inline or modal), plus repository Security Center scans and SSH Hosts. | Approvals and security scans are guardrails, not an OS sandbox. |
| **PR Center, Context & Stats** | Review GitHub PR discussions/diffs/merges with AI handoff, inspect per-category context usage and live token/cost accounting, explore local usage statistics, and export HTML / Markdown / JSON / PDF. | Local statistics are distinct from provider billing statements. |
| **Voice, Collaboration & Debugger** | Dictate or talk in Live Voice mode, host or join relay collaboration sessions, inspect live debug stacks, and switch between 5 UI languages (`en`, `zh`, `ko`, `ru`, `th`) and 12+ custom themes. | Dictation/voice and relay collaboration require configured models/services. |

<a id="en-gallery"></a>
### Explore the interface

All captures below are full-screen v1.9.0 Electron renders in English using the synthetic `aurora-web` & bot showcase fixtures.

<details open>
<summary><b>Workspace Diff Review &amp; Two-Pane Split</b></summary>

| Segmented Diff & Git Review | Two-Pane Split View |
|---|---|
| ![English workspace diff panel](docs/screenshots/en/02-workspace.png) | ![English two-pane split view](docs/screenshots/en/11-split.png) |

</details>

<details>
<summary><b>Live Activity, Subagents &amp; Session Overview</b></summary>

| Live Task Activity & Subagents | Session Overview |
|---|---|
| ![English live task activity and subagents](docs/screenshots/en/21-activity.png) | ![English Overview tab](docs/screenshots/en/13-overview.png) |

</details>

<details>
<summary><b>Grouped Settings, Providers &amp; Models</b></summary>

| Grouped Settings & 5 Languages | Providers & Accounts |
|---|---|
| ![English grouped settings window](docs/screenshots/en/10-settings.png) | ![English provider management](docs/screenshots/en/04-providers.png) |

| Model Picker | Model Roles |
|---|---|
| ![English model picker](docs/screenshots/en/03-models.png) | ![English model role assignments](docs/screenshots/en/05-model-roles.png) |

</details>

<details>
<summary><b>Agent Hub, Scheduled Tasks &amp; Insights</b></summary>

| Scheduled Tasks | 30-Day Insights |
|---|---|
| ![English scheduled tasks](docs/screenshots/en/14-tasks.png) | ![English scheduled task insights](docs/screenshots/en/15-task-insights.png) |

![English Agent Hub](docs/screenshots/en/06-agent-hub.png)

</details>

<details>
<summary><b>Statistics, Usage, Context &amp; Command Palette</b></summary>

| Local Statistics | Provider Usage |
|---|---|
| ![English local statistics](docs/screenshots/en/07-statistics.png) | ![English usage view](docs/screenshots/en/12-usage.png) |

| Context Breakdown | Command Palette |
|---|---|
| ![English context breakdown](docs/screenshots/en/08-context.png) | ![English command palette](docs/screenshots/en/09-commands.png) |

</details>

<details>
<summary><b>Custom Themes, Model Fetcher, Voice, Collaboration &amp; Debugger</b></summary>

| Custom Theme Editor | Fetch Custom Provider Models |
|---|---|
| ![English theme editor](docs/screenshots/en/16-theme-editor.png) | ![English fetch provider models](docs/screenshots/en/17-fetch-models.png) |

| Live Voice | Collaboration |
|---|---|
| ![English live voice dialog](docs/screenshots/en/18-voice.png) | ![English collaboration dialog](docs/screenshots/en/19-collab.png) |

![English debugger console](docs/screenshots/en/20-debug.png)

</details>

<a id="en-install"></a>
### Install & start

**Download omp v1.9.0 for your platform.** [Release notes and all assets](https://github.com/nornzach/oh-my-pi-gui/releases/tag/v1.9.0)

| Platform | v1.9.0 Downloads |
|---|---|
| **macOS Apple Silicon (`arm64`)** | [omp-1.9.0-arm64.dmg](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0-arm64.dmg) |
| **macOS Intel (`x64`)** | [omp-1.9.0.dmg](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0.dmg) |
| **Windows `x64`** | [omp-1.9.0-setup.exe](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0-setup.exe) · [omp-1.9.0-portable.exe](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0-portable.exe) |
| **Linux `x64`** | [omp-1.9.0.AppImage](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0.AppImage) · [omp_1.9.0_amd64.deb](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp_1.9.0_amd64.deb) · [RPM](https://github.com/nornzach/oh-my-pi-gui/releases/tag/v1.9.0) |

> **First-launch note:** macOS packages and the bundled sidecar are ad-hoc signed (not notarized); Windows packages are unsigned. After verifying the download came from the official release page, macOS may require **right-click → Open** (or **System Settings → Privacy & Security → Open Anyway**), and Windows SmartScreen may require **More info → Run anyway**.

1. **Connect a provider:** press `⌘,` → **Providers** to sign in via OAuth, enter an API key, or add a custom OpenAI/Anthropic endpoint.
2. **Start coding or chatting:** `⌘T` opens a project Agent tab, `⇧⌘T` opens a tool-free Chat tab, and `⌥T` opens a fresh Git worktree tab.
3. **Launch your Bot team:** click **Bots** in the sidebar to run your Chief Orchestrator locally (zero Docker) or deploy to a remote host over SSH.

<a id="en-shortcuts"></a>
### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `⌘T` / `⇧⌘T` / `⌥T` | New Agent tab / tool-free Chat tab / Git worktree tab |
| `⌘N` | New session in current tab |
| `⌘K` / `⇧⌘F` / `⌘P` | Command palette / Search all conversations / Session picker |
| `⌘,` | Settings (including Providers, MCP, Skills, Shortcuts) |
| `⌘B` / `⌘J` | Toggle left sidebar / right inspector drawer |
| `⌘1`–`⌘9` / `⌃Tab` | Switch tabs (works even while viewing secondary pages) |
| `⇧⌘Space` | Floating Quick Launcher from any desktop app |
| `⇧⌘O` | Show or hide the omp window globally |
| `⌘/` | View or customize every shortcut |

<a id="en-themes"></a>
### Custom themes

Choose from **12 built-in themes** (`dark`, `light`, `titanium`, `nord`, `solarized`, `paper`, `dawn`, `latte`, `gruvbox`, `frost`, `matcha`, `rosePine`) or click **New theme** in the theme picker to generate contrast-checked custom themes visually (saved to `~/.omp/gui/themes/*.json` with live hot-reload).

<a id="en-development"></a>
### Development

<details>
<summary><b>Repository boundaries, build from source &amp; reproducing screenshots</b></summary>

This repository (`nornzach/oh-my-pi-gui`) nests inside the monorepo fork (`nornzach/oh-my-pi`) at `packages/gui/`. Never stage `packages/gui/` into the enclosing monorepo and never push to `upstream` (`can1357/oh-my-pi`). Read [AGENTS.md](./AGENTS.md) before making changes.

```bash
# Clone the monorepo fork, then nest the GUI repo inside packages/gui
git clone https://github.com/nornzach/oh-my-pi.git omp-monorepo
cd omp-monorepo
git remote add upstream https://github.com/can1357/oh-my-pi.git
bun install
git clone https://github.com/nornzach/oh-my-pi-gui.git packages/gui
cd packages/gui
bun install

bun run check                 # surface policy, Biome, TypeScript
bun run check:protocol        # RPC & stats wire conformance
bun run test                  # Vitest + bot-host suites
bun run build                 # main + preload + renderer -> out/
bun run build:omp             # compile bundled sidecar -> resources/omp
bun scripts/capture-showcase.ts  # reproduce all EN/ZH screenshots & site/assets/*.webp (requires cwebp)
```

Releases are hands-free via `.github/workflows/release.yml` when pushing `main` and a `vX.Y.Z` tag (and `.github/workflows/pages.yml` publishes `site/` automatically). See [AGENTS.md](./AGENTS.md#release-runbook).

</details>

<a id="en-help"></a>
### Troubleshooting

| Symptom | What to check |
|---|---|
| macOS / Windows blocks first launch | Confirm the download came from the official GitHub release, then use macOS right-click → Open (or Open Anyway) / Windows More info → Run anyway. |
| `Built-in omp not found` | In source checkouts, run `bun run build:omp` from `packages/gui/`. In installed apps, reinstall the matching official package. |
| `build:omp` cannot find the monorepo | Ensure the GUI repo is checked out at `packages/gui/` alongside `packages/coding-agent/` and `packages/natives/`. |
| Intel Mac sidecar exits immediately | Build Intel sidecar via `bun run build:omp:x64` and package with `bun run package:mac:x64`. |

---

## 中文

在一个极速响应的桌面应用中，同时驾驭**多标签并行编码 Agent**、Git Diff 审查、交互终端与**24 小时待命的自主机器人团队**。你可以一边审查代码差异，一边让另一段会话在独立 Git Worktree 中推进开发；也可以随时切到无工具纯对话整理思路，或把专项审查、定时巡检和群聊签核交给你的 AI 机器人团队。

基于 [omp](https://github.com/can1357/oh-my-pi) 构建，本桌面端内置完整编译好的 Agent 二进制：**通过 DMG、NSIS、便携版、AppImage 或 `.deb`/`.rpm` 安装的用户无需另装 omp、Bun 或 Node**，且与 TUI 无缝共享 `~/.omp` 配置与历史会话。

[自主机器人团队](#zh-bots) · [1.9.0 更新亮点](#zh-recent) · [功能全览](#zh-features) · [界面导览](#zh-gallery) · [下载安装](#zh-install) · [快捷键](#zh-shortcuts) · [开发与构建](#zh-development)

> **v1.9.0** 内置最新 OMP Core 19.8.14（[Core 提交](https://github.com/nornzach/oh-my-pi/commit/b8d3fb2c5ddf273a7c74bbbcf0e8f56cf9d8a4d6)），带来 **20 倍冷启动提速（`183 ms`）**、**首屏 JS 瘦身 85%**、**全新 36px 单层顶栏与分组设置改版**，并完整原生支持 **5 种界面与设置语言**（中文、English、한국어、Русский、ไทย）。[下载与完整更新日志](https://github.com/nornzach/oh-my-pi-gui/releases/tag/v1.9.0)

<img src="docs/screenshots/zh/01-conversation.png" alt="中文 omp GUI v1.9.0 合成 aurora-web 项目对话界面" width="100%">

**截图说明：** 全部图片均为全新 v1.9.0 真实全屏 Electron 渲染截图，使用合成的 `aurora-web` 项目与虚拟机器人团队（`Atlas`、`Nova`、`Scout`、`Pulse`）脚本数据，不含任何真实账号、密钥或个人工作区信息。

<a id="zh-bots"></a>
### 自主机器人团队（Autonomous Bots）

除了日常编码标签页，内置的 **机器人（Bots）** 模块让你组建一支有明确分工、共享记忆、可自动定时巡检并支持远程部署的 AI 协作团队：

| 主控总管、专家委派与定时提案 | 多机器人协作群聊与持久记忆 |
|---|---|
| ![中文自主机器人工作区：主控总管 Atlas 派发 Nova 与 Scout 专项任务、待确认定时提案与文件监听触发器](docs/screenshots/zh/22-bots.png) | ![中文发版协同室多机器人群聊：Atlas、Nova、Scout、Pulse 协同签核与群级置顶持久记忆](docs/screenshots/zh/23-bots-group.png) |

- **主控总管 + 下属专职机器人**：配置主控总管（`Atlas`）与多位专家机器人（界面与无障碍 `Nova`、安全与质量审计 `Scout`、发版与运维值守 `Pulse`），各自绑定独立模型、人设指令、审批风控、美元预算与动态矢量头像。
- **结构化任务委派（`#W1`、`#W2`）**：一句话交代主控总管，它自动拆分并派发给对应专家，在对话中展示可展开的委派树与验证结论，再汇总汇报。
- **多机器人协同群聊 + 分层持久记忆**：把多位机器人拉进同一个项目群组，支持 `@提及` 接力协作，并按 **当前群组 / 团队共享 / 用户偏好** 置顶关键规则与上下文。
- **静默例行巡检、文件监听与 Webhook**：用自然语言描述定时任务，机器人在对话里直接生成可一键确认的提案卡片，全绿时自动静默免打扰；本地支持监听目录文件变更（如 `src/**/*.css`），远程支持限流 Webhook 触发。
- **本地零 Docker / 本机 Docker / 远程服务器（Native 原生与 Docker 双模式）**：本地免 Docker 开箱即用，也可一键通过 SSH 部署到远程 macOS/Linux 服务器，并提供 **本地机器人一键迁移上云**（同步机器人、重写工作区路径、模型鉴权、MCP 认证头、插件、嵌套 Skills 与全部定时任务）。
- **机器人级 MCP 与插件连接器 + 智能风控**：为单个机器人或群聊按需绑定 MCP 工具（支持就地测速与 OAuth 授权）与市场插件，配合智能风控直通、每日与单次费用上限与完整审计日志。

<a id="zh-recent"></a>
### 1.9.0 更新亮点

- **全链路性能架构飞跃（提速 20 倍）**：薄壳 `rpc-ui` 冷启动从 `3.77 秒` 降至 **`183 毫秒`**；首屏热解析渲染包从 `18.67 MB` 压缩拆包至 **`2.83 MB`（−85%）**；35+ 只读/取消 RPC 命令移出串行队列；彻底消除会话租约同步阻塞；精简 `get_state` 冗余负载；修复终端帧压缩与懒编码；代码块高亮改用按语言 LRU 缓存；每轮检查点复用 `.git/index` 避免全仓重哈希；高频 IPC 流合批防风暴；本地/机器人 SQLite 启用 `synchronous = NORMAL`。
- **焕新 36px 单层顶栏与极致视野**：标题栏与标签栏合二为一压缩至 **36px**；空闲时自动隐藏右侧活动栏释放 ~250px 居中视野（有活跃待办/子代理/计划时自动浮现）；抽屉页签改为固定宽图标不乱跳，顶部直接提供 **`工作区 | 本次会话`** 两段式 Diff 切换；右上角拆分 `[◫]`（记住上次抽屉页签）与 `[数字]`（一键直达 Git Diff）；所有二级页下移到顶栏下方展开，后台标签、通知铃铛与切标签快捷键永不消失；刻度尺右移淡化，用户气泡字号统一为 `15px`。
- **分组设置与一站式供应商配置**：设置左侧恢复清晰语义分组，默认首屏归位常规页并内置 5 语言实时切换；在 **`设置 → 供应商`** 顶部直接提供 OAuth 登录、API Key 与自定义渠道配置（原底层协议开关折叠至下方高级区）；模型对比支持多角色独立勾选；修通 Bots 与设置跨层返回栈及会话文件夹最后引用关闭清理逻辑。

<a id="zh-features"></a>
### 功能全览

| 能力领域 | 核心体验 | 说明与边界 |
|---|---|---|
| **自主机器人团队** | 主控总管 + 专职子机器人、委派卡片、多人群聊 `@提及`、分层持久记忆、静默定时巡检、文件监听、Webhook 与一键迁移上云。 | 远程主机部署需目标机 SSH 权限；容器模式需安装 Docker。 |
| **并行标签与 Worktree** | 无限标签各自独立 Agent 进程与队列；`⌥T` 一键开隔离 Git Worktree，拖入标签双会话分屏，`⇧⌘T` 开无工具纯对话。 | 多进程隔离并非操作系统沙箱；Worktree 需本地 Git。 |
| **会话文件夹（空间编组）** | 像 Arc Spaces 一样按专案整理标签页，每个空间独立记忆标签顺序且不重复启动进程。 | 关闭某会话在最后一个可见空间的标签时会正常走运行/Worktree 确认并释放进程。 |
| **Diff、编辑器、终端与浏览器** | 工作区/会话分段 Diff（支持暂存/提交/撤回单次编辑）、CodeMirror 语法高亮编辑、共享交互 PTY 终端与内嵌 DevTools 浏览器。 | 内嵌浏览器登录态在标签间共享，便于 Agent 接手操作。 |
| **自动检查点与全局快捷浮窗** | 每轮对话自动极速保存工作区代码检查点，随分支一键回滚；任意应用下按 `⇧⌘Space` 呼出浮窗发送提示词。 | 检查点基于 `.git/index` 快速生成。 |
| **后台定时任务与 30 天洞察** | 支持 Cron/间隔/单次调度、独立 Worktree 改代码 + 自动跑测试校验、审查队列与 30 天成本/成功率分析。 | 桌面端定时任务在应用运行时执行，休眠错过的时段记为错过不补跑。 |
| **模型、角色与供应商** | 在 `设置 → 供应商` 直接 OAuth 登录、填 API Key 或接入自定义 OpenAI/Anthropic 渠道并自动拉取模型；支持多角色分配与思考等级调节。 | OAuth 与思考等级支持取决于对应供应商与模型。 |
| **MCP、Skills、插件与审批** | 图形化管理 MCP 服务、Skills、插件市场、Hooks、可视化 `bash.patterns` 放行规则（支持对话内联审批）、安全中心扫描与 SSH 主机。 | 审批与扫描属于研发护栏，不替代操作系统安全沙箱。 |
| **PR 中心、上下文与统计** | 查看 PR 讨论/变更/合并并交由 AI 审查，按维度剖析上下文占用，查看本地统计仪表盘，导出 HTML / Markdown / JSON / PDF。 | 本地统计数据不等同于供应商官方账单。 |
| **语音、协作与调试器** | 本地/云端语音听写与实时语音对话、中继多人协作共享会话、原生调用栈调试器、5 种界面语言与 12+ 可定制主题。 | 语音模型与中继协作需另行配置对应服务。 |

<a id="zh-gallery"></a>
### 界面导览

以下均为 v1.9.0 真实全屏中文渲染截图（采用合成 `aurora-web` 与虚拟机器人展示数据）。

<details open>
<summary><b>工作区 Diff 审查与双会话分屏</b></summary>

| 工作区 / 本次会话分段 Diff | 双面板并行分屏 |
|---|---|
| ![中文工作区 Diff 面板](docs/screenshots/zh/02-workspace.png) | ![中文双面板分屏](docs/screenshots/zh/11-split.png) |

</details>

<details>
<summary><b>实时子代理进度与会话概览</b></summary>

| 实时任务与子代理列表 | 会话概览抽屉 |
|---|---|
| ![中文实时任务与子代理](docs/screenshots/zh/21-activity.png) | ![中文会话概览](docs/screenshots/zh/13-overview.png) |

</details>

<details>
<summary><b>分组设置、供应商与模型角色</b></summary>

| 分组设置与 5 语言实时切换 | 供应商与账号管理 |
|---|---|
| ![中文分组设置窗口](docs/screenshots/zh/10-settings.png) | ![中文供应商管理](docs/screenshots/zh/04-providers.png) |

| 模型选择器 | 模型角色分配 |
|---|---|
| ![中文模型选择器](docs/screenshots/zh/03-models.png) | ![中文模型角色分配](docs/screenshots/zh/05-model-roles.png) |

</details>

<details>
<summary><b>Agent Hub、定时任务与 30 天洞察</b></summary>

| 后台定时任务 | 30 天运行与成本洞察 |
|---|---|
| ![中文定时任务](docs/screenshots/zh/14-tasks.png) | ![中文定时任务洞察](docs/screenshots/zh/15-task-insights.png) |

![中文 Agent Hub](docs/screenshots/zh/06-agent-hub.png)

</details>

<details>
<summary><b>统计、用量、上下文剖析与命令面板</b></summary>

| 本地统计仪表盘 | 供应商用量与配额 |
|---|---|
| ![中文本地统计](docs/screenshots/zh/07-statistics.png) | ![中文用量视图](docs/screenshots/zh/12-usage.png) |

| 上下文分类剖析 | 全局命令面板 |
|---|---|
| ![中文上下文剖析](docs/screenshots/zh/08-context.png) | ![中文命令面板](docs/screenshots/zh/09-commands.png) |

</details>

<details>
<summary><b>自定义主题、拉取模型、实时语音、协作与调试器</b></summary>

| 可视化主题编辑器 | 自定义渠道一键拉取模型 |
|---|---|
| ![中文主题编辑器](docs/screenshots/zh/16-theme-editor.png) | ![中文拉取自定义模型](docs/screenshots/zh/17-fetch-models.png) |

| 实时语音模式 | 多人协作会话 |
|---|---|
| ![中文实时语音](docs/screenshots/zh/18-voice.png) | ![中文多人协作](docs/screenshots/zh/19-collab.png) |

![中文调试器控制台](docs/screenshots/zh/20-debug.png)

</details>

<a id="zh-install"></a>
### 下载安装

**按平台下载 omp v1.9.0。** [发布说明与全部下载](https://github.com/nornzach/oh-my-pi-gui/releases/tag/v1.9.0)

| 平台 | v1.9.0 安装包 |
|---|---|
| **macOS Apple 芯片（`arm64`）** | [omp-1.9.0-arm64.dmg](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0-arm64.dmg) |
| **macOS Intel（`x64`）** | [omp-1.9.0.dmg](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0.dmg) |
| **Windows `x64`** | [omp-1.9.0-setup.exe](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0-setup.exe) · [omp-1.9.0-portable.exe](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0-portable.exe) |
| **Linux `x64`** | [omp-1.9.0.AppImage](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp-1.9.0.AppImage) · [omp_1.9.0_amd64.deb](https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.9.0/omp_1.9.0_amd64.deb) · [RPM](https://github.com/nornzach/oh-my-pi-gui/releases/tag/v1.9.0) |

> **首次启动提示：** macOS 应用与内置 sidecar 为 ad-hoc 签名（未公证），Windows 安装包当前未签名。确认来自官方发布页后，macOS 请使用**右键 → 打开**（或**系统设置 → 隐私与安全性 → 仍要打开**），Windows SmartScreen 请点击**更多信息 → 仍要运行**。

1. **配置供应商：** 按 `⌘,` 打开 **设置 → 供应商**，直接完成 OAuth 登录、填写 API Key 或添加自定义 OpenAI/Anthropic 渠道。
2. **开始并行工作：** `⌘T` 新建编码标签，`⇧⌘T` 新建无工具纯对话，`⌥T` 拉起隔离 Git Worktree。
3. **启动机器人团队：** 点击左侧栏 **机器人**，零 Docker 本地即刻运行你的主控总管与专家团队，或通过 SSH 一键部署迁移到远程服务器。

<a id="zh-shortcuts"></a>
### 常用快捷键

| 快捷键 | 功能 |
|---|---|
| `⌘T` / `⇧⌘T` / `⌥T` | 新建 Agent 标签 / 无工具 Chat 标签 / Git Worktree 标签 |
| `⌘N` | 当前标签新建会话 |
| `⌘K` / `⇧⌘F` / `⌘P` | 命令面板 / 全文搜索历史消息 / 会话选择器 |
| `⌘,` | 打开设置（含供应商、MCP、Skills、快捷键） |
| `⌘B` / `⌘J` | 收起或展开左侧栏 / 右侧检查抽屉 |
| `⌘1`–`⌘9` / `⌃Tab` | 切换标签（打开二级页面时同样可用） |
| `⇧⌘Space` | 在任意应用中呼出全局快捷浮窗 |
| `⇧⌘O` | 全局显示或隐藏 omp 窗口 |
| `⌘/` | 查看或自定义全部快捷键 |

<a id="zh-development"></a>
### 开发与构建

<details>
<summary><b>仓库结构、源码构建与复现展示截图</b></summary>

本仓库（`nornzach/oh-my-pi-gui`）嵌套在外层 monorepo fork（`nornzach/oh-my-pi`）的 `packages/gui/` 目录下。切勿把 `packages/gui/` 提交进外层 monorepo，也切勿向 `upstream`（`can1357/oh-my-pi`）推送。开发规范与完整发布流程见 [AGENTS.md](./AGENTS.md)。

```bash
git clone https://github.com/nornzach/oh-my-pi.git omp-monorepo
cd omp-monorepo
git remote add upstream https://github.com/can1357/oh-my-pi.git
bun install
git clone https://github.com/nornzach/oh-my-pi-gui.git packages/gui
cd packages/gui
bun install

bun run check                 # 表面策略、Biome 与 TypeScript 检查
bun run check:protocol        # RPC 与 stats 协议一致性检查
bun run test                  # Vitest 与 bot-host 全部测试
bun run build                 # 主进程 + preload + 渲染层生产构建
bun run build:omp             # 编译内置 sidecar -> resources/omp
bun scripts/capture-showcase.ts  # 全屏复现中英 46 张截图与官网 WebP（需安装 cwebp）
```

在 GUI 仓库推送 `main` 与 `vX.Y.Z` 标签后，`.github/workflows/release.yml` 会全自动完成 macOS / Windows / Linux 三端并行构建、校验与正式发布；推送 `site/**` 会通过 `.github/workflows/pages.yml` 自动更新官网页面。

</details>

---

<div align="center">
Built on <a href="https://github.com/can1357/oh-my-pi">oh-my-pi</a> · Website at <a href="https://nornzach.github.io/oh-my-pi-gui/">nornzach.github.io/oh-my-pi-gui</a> · Releases at <a href="https://github.com/nornzach/oh-my-pi-gui/releases">nornzach/oh-my-pi-gui</a><br>
基于 oh-my-pi · 与 TUI 无缝共存，共享 <code>~/.omp</code>
</div>
