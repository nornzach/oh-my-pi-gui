# omp GUI — Plan Index

Complete planning documentation for the omp desktop GUI.
Source-verified against omp codebase (2026-08-01 audit).

## Documents

| # | Document | Content | Size |
|---|---|---|---|
| 00 | [Overview](./00-overview.md) | Philosophy, hard constraints, wire interfaces, v1 limitations | 3.3KB |
| 01 | [Architecture](./01-architecture.md) | Process model, modules, IPC, sidecar lifecycle, security | 9.2KB |
| 02 | [Features](./02-features.md) | 18 categories, 100+ features, all mapped to verified wire interfaces | 17.4KB |
| 03 | [UI Design](./03-ui-design.md) | Layout, 95-color theme, components, interactions, accessibility, shortcuts | 10.9KB |
| 04 | [Tech Stack](./04-tech-stack.md) | Electron 35 + React 19 + Tailwind 4, dependencies, package structure | 7.6KB |
| 05 | [Performance](./05-performance.md) | Targets, streaming batching, virtual scroll, memory, startup | 6.7KB |
| 06 | [Compatibility](./06-compatibility.md) | Platforms, binary resolution, CLI coexistence, signing, CI/CD | 5.7KB |
| 07 | [Sidecar Integration](./07-sidecar-integration.md) | Wire protocol spec: 42 commands, 24 events, 11 UI methods, 15 stats endpoints | 13.1KB |
| 08 | [Implementation Phases](./08-implementation-phases.md) | 8 phases, 15 weeks, task checklists, verification gates, risks | 10.5KB |
| 14 | [Parallel Sessions](./14-parallel-sessions.md) | Multi-window multi-sidecar pool (≤10), window↔sidecar 1:1, IPC/event routing, phases, risks | 18.7KB |
| 15 | [Parity Closeout](./15-parity-closeout.md) | TUI 对等收尾:三条 workstream、跨切面决策、5 阶段验证门、风险 |
| 16 | [Agent RPC Extensions](./16-agent-rpc-extensions.md) | 11 个新 RPC 命令的线路契约、插入点、错误语义 |
| 17 | [Composer & Input](./17-composer-input.md) | 队列简写、大粘贴、补全 provider 链、键位/重映射、渲染小项 |
| 19 | [Chat Sessions](./19-chat-sessions.md) | 无工具纯对话会话:SessionHeader.kind、--chat flag、类型隔离守卫、composer 裁剪、~2 天 | 12.6KB |
| 22 | [Felt Quality](./22-felt-quality.md) | 对话流畅、session 切换、色彩合同、动效尺、Chrome 去重 |
| 23 | [Scheduled Tasks](./23-scheduled-tasks.md) | Tasks from agent conversations: scheduler in main, headless run sidecars, structured reports, verification, review queue, insights; §14 as built |
| 24 | [Agents View](./24-agents-view.md) | Issue #23: a docked Agents drawer tab, working-first roster that keeps the spawn tree, rich subagent transcripts reusing the main renderers, frame coalescing; a layered visual contract with a light/dark prototype in `mockups/` |
| 25 | [Chief of Staff Bot](./25-chief-of-staff-bot.md) | 双轨自进化超级主 Bot：Git 透明大脑 (`SOUL.md`/`USER.md`/`MEMORY.md`)、Sleep-Time 预推演、双时间轴+A-MEM 融合记忆、全源感知 (OMP/Orca/Claude/Codex/GitHub/norn-m)、Goal/Loop/Advisor 编排与影子分支预执行、CaMeL 防注入隔离、远程↔本地多机伴侣桥、Pulse 晨报与全渠道触达 |
| 26 | [Self-Evolving Autonomous Bot](./26-self-evolving-bot.md) | 六层真正自进化自治 Bot（L1–L6）：动态自写 Prompt 模块 (`prompts/*.md`)、BotLab 脚本与托管常驻服务空间、Canary 沙箱门禁 `self_extend` 热扩展与自愈 Watchdog、自组织 Swarm/调度拓扑、`request_human_help` + 加密 Secret Vault + 挂起自动续跑、投机式核心自修补 + Evolution Ledger 演化账本 |
| 27 | [Shadow Divergent Advisor](./27-shadow-divergent-advisor.md) | 默认幕后思维扩散与元认知顾问（Option A）：复用 Core `btw` 零进程副作用只读旁路，静默优先自主决策是否介入，四维评估（发散扩展 / 边界校准 / 行为纠偏 / 有界 Loop 升级），Git 自进化 `ADVISOR.md` + CaMeL 污点防护 + 本地/远程全端对等 |
| 28 | [Autonomous Group War-Room](./28-autonomous-group-war-room.md) | 主 Bot 自主调度协作群聊全链路方案：`group_convene` 有界多轮专家圆桌（盲评→交叉质询→收敛/提前 `[PASS]`）、人类中途插话接管、`read_group`/`manage_group`/`post_to_group` 完整工具链、`<situational-brief>` 群感知与主/专才宪法、主对话内嵌作战室卡片 + 群内圆桌进度条/轮次分隔/静默芯片 + GPU 合成器微动效 + 防轰炸分级合并通知 |

## Key Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Shell | Electron 35 (not Tauri) | No Rust constraint; full TS; mature ecosystem |
| Frontend | React 19 + Tailwind 4 | Stats dashboard compatibility; team familiarity |
| State | Zustand 5 | Minimal, event-driven, selector-based |
| Agent interface | `omp --mode rpc-ui` (stdio NDJSON) | Process isolation; hasUI=true enables approval + extension UI |
| Coupling | Pure sidecar, zero runtime imports | Never modifies or imports existing code |
| Session data | Read-only file access + RPC mutations | GUI never writes session files (except delete) |
| Build | electron-vite 3 | Fast HMR, TS-native, main/preload/renderer split |
| Packaging | electron-builder 26 | Cross-platform, signing, auto-update |

## Hard Constraints

1. No Rust — all TypeScript/JavaScript
2. No source modification — `packages/gui/` is purely additive
3. No runtime imports of `@oh-my-pi/*` packages
4. No writes to `~/.omp/` (except `~/.omp/gui/` prefs + session delete)
5. omp binary is the only backend
6. `--mode rpc-ui` (not `rpc`) — enables extension UI + approval

## v1 Limitations (Verified)

- Plan/Goal/Vibe/Loop modes: handleTui-only, unreachable via RPC
- Arbitrary settings get/set: no RPC command
- Theme switching: setTheme errors in RPC
- Retry last turn: no RPC command (workaround: re-prompt)
- Rich askDialog: absent from RPC UI context

## Quick Start

```bash
cd packages/gui
bun install
bun run dev          # Development with HMR (requires omp in PATH)
bun run build        # Production build → out/
bun run package      # Platform installers → dist/
```
