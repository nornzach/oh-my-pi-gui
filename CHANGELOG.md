# Changelog

## [Unreleased]

## [1.13.4] - 2027-01-02

### Added

- **Interactive Bot Terminal & Workspace File Management**:
  - Added an interactive xterm.js + Bun PTY terminal across Local, Native, and Docker Bot runtimes with resize, pause/resume, output coalescing, and clean process teardown.
  - Added workspace file browser CRUD (`mkdir`, rename, delete, drag-and-drop upload) and rich inline `attach_file` artifact previews (Markdown, CSV, SVG, PDF, and sandboxed HTML).
- **Zero-Public-URL Omnichannel Messaging & Telegram Enhancements**:
  - Added built-in zero-public-URL two-way WebSocket adapters for Slack Socket Mode, Discord Gateway v10, and Feishu/Lark WS (zero-dep `pbbp2` protobuf codec), alongside Telegram slash commands, safe media handling, chunked HTML/plain-text fallback, and interactive approval/human-request callbacks.
- **Bot Transparency, War-Room Controls & Companion Mesh**:
  - Added `BotBrainPanel`, `BotMemoryPanel` V2 inspector, `BotBriefingArchiveModal`, interactive `BotAutonomyMonitor`, speculative diff preview, Run Execution Waterfall with prompt cache-hit metrics, War-Room start/pause/resume/extend controls, message Edit & Fork, and `Cmd+E` multi-format conversation export.
  - Added bidirectional Companion `remote_bot_invoke` and 3-way `.conflict.*.md` brain sync, Health Doctor diagnostics with 1-click self-heal, External Vault CLI providers (`1Password op`, `Bitwarden bw`), MCP edit/logs/presets, symmetric migration export/import bundles, host spend caps, Bot voice auto-speak, and full 5-locale (`en`, `zh`, `ko`, `ru`, `th`) i18n parity.

### Fixed

- **Proxy, DNS, WebSocket Tunneling & `ECONNRESET` Retry Hardening**:
  - Removed hardcoded `223.5.5.5` (AliDNS) and `registry.npmmirror.com` mirror defaults from `scripts/install-bot-host.sh` (defaulting Linux stub/Tailscale/fake-ip Docker DNS to global `1.1.1.1,8.8.8.8`, excluding Clash `198.18.0.0/15`, and adding `OMP_BOT_DNS_CUSTOM=1` upgrade preservation).
  - Hardened Docker & Native Bot Host proxy handling: added `extra_hosts: ["host.docker.internal:host-gateway"]` across `compose.yml`, `install-bot-host.sh`, and bot containers, rewrote loopback proxies to `host.docker.internal` inside Docker/Podman, propagated `host.docker.internal`/loopback/IMDS into `NO_PROXY`, passed live `.env` proxy updates via `-e KEY` on `execOmp`, sanitized unsupported `socks*://` proxy schemes, added `PI_PROXY`-aware `fetch` and env-only `curl` fallback (zero credentials in argv), and enabled Bun `{ proxy }` WebSockets for remote channels.
  - Wired HTTP(S) `CONNECT` `ProxiedWebSocket` (with binary frame support and 15s connect timeout) into Local Bot's `ChannelManager` merging inherited `process.env` with GUI proxy settings, recycled idle/busy Local Bot sidecars and WS channels immediately on proxy changes, and raised `bot-retry.ts`'s large-body `ECONNRESET` session-poison threshold to `>= 400KB / 0.4MB` to stop false-positive `0.1MB` `Auto-healing session` wipes.
- **Memory, Performance, Token Efficiency & Security Isolation**:
  - Added CJK-bigram FTS5 memory recall, conflict detection, and deterministic pinned summaries; cut host tool schema tokens ~65% via `discoverable` mode, delta-gated `<situational-brief>` turns, and aligned `anthropic-5m` prompt caching; added 16ms lossless WS delta coalescing, memoized React transcript rows, and SQLite WAL/index/longevity GC.
  - Hardened Browser Secret Bubble & remote CDP TTL/runtime gating, CaMeL `quarantined` floor enforcement, strict symlink/ancestor path containment across Docker & Native file routes and `attach_file`, argv secret-leak elimination, non-root host container privilege drop, Xvfb/RFB hardening, and sanitized attachment preview/download URLs.

## [1.13.3] - 2027-01-01

### Added

- **OMP Core `v19.9.1` Upstream Sync (`fe252eb063356f2ddd727b2947a9ac8e2367060e`)**:
  - Synced 254 upstream commits including thinking level display/cycling in the `^` model selector, per-agent `/btw` & mid-turn asides with thinking output, silent `omp pass` reconnect recovery, print compaction recovery, and the macOS appearance observer immediate-stop hang fix (`pi_natives` `v19.9.1`).
- **Remote Bot Host Connection Resilience, Bidirectional Heartbeat & Multi-Path Failover**:
  - Implemented bidirectional `/api/events` WebSocket `ping`/`pong` keepalive (`20s` client & server pings, `40s` active silence probe, `70s` watchdog, immediate wake/online/focus liveness probes, `180s` Bun server `idleTimeout`, and `16 MiB` backpressure tolerance).
  - Upgraded event ticket probing to 2.5s hedged multi-path failover across primary, `publicUrl`, and direct `sshHost` endpoints, added automatic idempotent GET retries with 60s unhealthy-URL cooldown, expanded the server event replay ring from `2,000` to `10,000`, added inclusive `?after=<ms>` forward catch-up (limit up to `1000`), and added a 5-second silent reconnect grace window in `BotConnectionBanner` so brief Tailscale/Wi-Fi blips recover without banner flicker.

### Fixed

- **Zero-Message-Loss Remote Bot Reconnect & Automatic Offline Gap Bridging**:
  - Preserved `lastEventSeq` across manual `reconnectNow()` and auto-reconnect (sending `?afterSeq=` immediately) while enforcing retried post-open reconciliation (`runGuaranteedSync` + `syncEpoch` so in-flight stale syncs never swallow reconnect syncs), `seq`-gap detection, and incomplete-replay `resync_required` emission.
  - Added left-edge gap detection (`hasMessageWindowGap`) and multi-page backward gap bridging (`?before=<cursor + 1>`, up to 5 pages, same-millisecond safe and backward-compatible with older remote hosts) across DM, group, and branch threads so reconnects never stitch permanent middle holes—even when a live WebSocket message races ahead of `loadMessages`.
  - Preserved settled `runs`, `delegations`, `groupSessions`, `briefings`, and active branch threads (`activeThreadIdByBot` / `threadMessages`) across same-host reconnects and expanded `/api/bootstrap` windows (`250` runs/delegations, `60` group sessions, `100` briefings).
- **Windows & Linux Platform-Native Shortcut Labels ([#158](https://github.com/nornzach/oh-my-pi-gui/issues/158))**:
  - Formatted shortcut badges, keycaps, menus, and tooltips as readable `Ctrl+...` / `Alt+...` / `Shift+...` / `Win+...` (`Super+...` on Linux) off macOS across `Sidebar`, `HotkeysDialog`, `ShortcutsSettingsPage`, `CommandPalette`, `TabBar`, `InputArea`, `ViewControlsPopover`, `DictationStrip`, and inline hint strings, while preserving Apple glyphs (`⌘`/`⌥`/`⇧`/`⌃`) on macOS and keeping canonical keymap storage unchanged.
- **Chief Bot Language Alignment with GUI & Host Locale ([#159](https://github.com/nornzach/oh-my-pi-gui/issues/159))**:
  - Aligned newly bootstrapped Chief instructions and welcome messages to the configured GUI language (`en`, `zh`, `ko`, `ru`, `th`) on local runtimes and `OMP_BOT_LANG`/`LANG` on remote hosts instead of hardcoding Chinese.
  - Automatically aligned existing untouched default Chief instructions and untouched initial welcome messages on startup and live language switches (`PREFS_SET`), and localized untouched default Chief welcome bubbles and sidebar previews to the active UI language without modifying customized prompts or conversations.

## [1.13.2] - 2026-12-31

### Added

- **Composer Syntax Highlighting & Magic Keywords ([#152](https://github.com/nornzach/oh-my-pi-gui/pull/152))**:
  - Highlights OMP composer tokens (`@` file mentions, `@s:` secret IDs, slash commands, `^model` selectors, `#issue` references, links, composer modes, inline/fenced code) and standalone prose magic keywords (`ultrathink`, `chillax`, `orchestrate`, `workflowz`, `jevify`) using Core's static TUI gradients with 50k large-paste bounds. Known `/skill:name` commands show a compact lightbulb pill when they fit on one line while editing, selection, and submission remain on the raw draft. Thanks [@vivekmyers](https://github.com/vivekmyers)!
- **VS Code-Style Sidebar Terminal Shell Selector & Switcher ([#157](https://github.com/nornzach/oh-my-pi-gui/issues/157))**:
  - Upgraded the sidebar terminal `+` button to a `+ | ▾` split button with cross-platform shell auto-detection (Windows PowerShell 7, Git Bash including custom install drives while excluding WSL shims, Windows PowerShell, `cmd.exe`, and POSIX `$SHELL` / `/etc/shells` / Homebrew paths), a GUI-local default shell preference decoupled from Core's agent `shellPath`, custom executable browsing, and right-click shell switching on user shell tabs preserving `cwd` and terminal `cols`/`rows`, backed by Core RPC `terminal_open` explicit `shell` support (`c3bfd5cd7a9e44da82aad6f363c34954194a3fa9`).

### Fixed

- **Restored Composer Session Working Directory Switcher ([#154](https://github.com/nornzach/oh-my-pi-gui/issues/154))**:
  - Restored `CurrentWorkspaceControl` in the composer controls for agent tabs (disabled while streaming/compacting, hidden in tool-free chat tabs) so users can move or switch the active session's working directory directly from the composer.
- **Antigravity CLI GUI Login & External CLI Auth Sync ([#155](https://github.com/nornzach/oh-my-pi-gui/issues/155))**:
  - Added opt-in `allowSecretPrompt` RPC login support with masked input and reveal toggle in `ExtensionDialog`, watched `<agentDir>/agent.db` (`auth_credentials` WAL-safe digest) so external `omp login`/`omp logout` automatically refreshes providers and available models without restarting the app, and merged `authStorage.credentials.generation` into Core's catalog generation snapshot (`c3bfd5cd7a9e44da82aad6f363c34954194a3fa9`).
- **Unified `/btw` Enter-to-Send Behavior ([#156](https://github.com/nornzach/oh-my-pi-gui/issues/156))**:
  - Aligned `BtwDialog`, `BtwPanel`, and `BotSideQuestionPanel` with the user's `shiftEnterToSend` setting (Enter sends by default, Shift+Enter inserts a newline, `Ctrl/Cmd+Enter` remains supported, IME-safe).
- **Bot CaMeL Taint & Mid-Run Model Switch Sync**:
  - Bypassed CaMeL taint approval popups under user-owned `full-auto` mode and kept mid-run model switches synchronized across Local and Remote Bot Host runtimes.

## [1.13.1] - 2026-12-30

### Fixed

- **Immediate `auto_retry_start` Short-Circuiting (Eliminates `(5/10)` Stalls on Old & New Sidecars)**:
  - Both Local (`local-bot/runtime.ts`) and Remote (`bot-host/runtime.ts`) runtimes now detect oversized-body `ECONNRESET` / `413` / session-poison errors right on `auto_retry_start` Attempt 1 (and ordinary failover-eligible retries at Attempt 3 when `fallbackModels` are configured), immediately sending RPC `abort_retry` to break out of 10-round sidecar retry loops while preserving the underlying error (never misclassifying Core's `"Retry cancelled"` as a user cancel) so Tier 1 Session Auto-Heal or Tier 2 Model Failover runs within seconds.
- **Unblocked Mid-Run Tier 1 Session Auto-Heal & Tier 2 Model Failover on Long Runs**:
  - Removed the over-strict `!hadAssistantMessage && !hadDelegation && !hadOrphanedToolSteps` guards on Tier 1 Auto-Heal and Tier 2 Model Failover across main and parallel-branch runs, narrowed approval blocking strictly to `pending`/`denied` approvals (never blocking on previously approved steps), expanded long-run healing up to 3 progress-gated heals (`MAX_SESSION_HEALS_PER_RUN = 3`), dropped bloated inline images on large-body resets while keeping disk attachments, and injected `[Partial Output Already Produced]` plus mid-run idempotency guidance so long Chief tasks continue seamlessly without duplicating completed tool steps or delegations.
- **Core Fresh-Socket `Connection: close` Retry & Large-Body Fast-Fail (`652757fedf5fd20d6fcbf257ce120616752b0185`)**:
  - Added `shouldRetryError` to `fetchWithRetry` and updated `postOpenAIStream` to force `Connection: close` on retries after socket resets (busting stale keep-alive sockets immediately) while stopping persistent `>= 400KB` `ConnectionLostBeforeResponseError` retries after 2 attempts (normal + fresh socket) and capping `TurnRecovery` large-body pre-response retries at 1.
- **Reliable macOS arm64 `sidecar-latest` Publishing in CI**:
  - Wired `release-macos.yml` to publish verified `omp-darwin-arm64` / `omp-darwin-amd64` (+ `.sha256`) binaries straight to `sidecar-latest` during every tag release, skipped competing macOS sidecar builds in `bot-host-images.yml` on `release(gui): v*` commits, and updated `publish-macos-sidecars` to upload whichever architecture succeeds independently.

## [1.13.0] - 2026-12-30

### Added

- **OMP Core `v19.9.0` Sync & GUI Feature Parity (`3d4dcc233d9891be7e537cc9790fc6192542f939`)**:
  - **Inline `eval` Media Previews (`details.mediaPaths`) & Owner-Scoped Local Audio Streaming**: Extended `VideoFiles` (`omp-video://`) with strict magic-byte audio sniffing (`WAV`, `MP3` ID3/raw frame, `OGG`/`Opus`, `FLAC`, `M4A`/`MP4`, `WebM`, `AAC` ADTS) and HTTP `206` Range streaming behind `FS_OPEN_AUDIO` / `FS_RELEASE_AUDIO`, added `InlineAudioFileAttachment` & `InlineImageFileAttachment`, wired `EvalRenderer` to preview saved video, audio, raster/SVG image, 3D mesh (`.glb`/`.obj.gz`/etc.), and PDF outputs live during streaming and completion, and enabled inline audio/video previews inside `FilesPanel`.
  - **`help://` Internal URI Rendering & Historical `generate_media` Parity**: Added `help` to `ReadRenderer`'s internal URI schemes so `@media` docs (`help://eval/media*`) render with the internal URI badge instead of broken file paths, and registered `generate_media` in the tool registry & `ImageRenderer` (`details.files` saved-file links + op-aware headers) for saved sessions.
  - **4-Locale Settings Schema Parity**: Added `media.enabled` translations across `zh`, `ko`, `ru`, and `th` (`734/734` bundled settings covered), removed retired `generate_image.enabled` / `speechgen.enabled`, and updated `tts.localSpeed` copy to reflect `media.speech.speak` (`0.8–1.3`).
- **3-Tier Phoenix Resilience Engine & Ordered Fallback Models (Local & Remote Bot-Host)**:
  - **Tier 1 — Session-Poison & Oversized-Payload Auto-Heal**: Automatically detects poisoned multimodal/tool-pairing/role-order/thinking-signature histories plus `413` / large-body `ECONNRESET` drops at Attempt 0, recycles into a clean session carrying bounded sanitized context, and clears stale partial UI streams via `run.updated`.
  - **Tier 2 — Ordered `fallbackModels` Failover**: Added persisted per-bot `fallbackModels` (up to 5 backup models) across Local, Remote, migration export/import, and `BotSettingsPanel` (`ModelValueSelect` duplicate exclusion + accessible reorder/remove controls), failing over live via `set_model` without mutating the configured primary, tracking 5-minute per-model cooldowns (including default/empty primaries via sentinel keys), and restoring the primary cleanly once cooldown expires.
  - **Tier 3 — Phoenix Watchdog & Zombie `running` Run Reaper**: Automatically schedules bounded background resurrection (`15s → 45s → 120s`, max 3 attempts) on recoverable terminal failures and reaps orphaned `running` runs after restarts, while strictly preserving CaMeL taint, provenance, trust zones, execution modes, and workspace overrides, excluding external MCP and internal swarm-wave runs, disarming before slow attachment staging on manual user retry, and surfacing `run.session_healed` / `run.model_failover` / `run.phoenix_resurrected` / `run.orphan_reaped` in `BotAutonomyMonitor` across all 5 locales (`en`, `zh`, `ko`, `ru`, `th`).

### Fixed

- **Core Multimodal Placeholder Sanitization & 132× Pre-Response `ECONNRESET` Retry Elimination**:
  - Neutralized VLM control tokens (`<|image_pad|>`, `<|vision_pad|>`, `<|begin_of_image|>`, `<start_of_image>`, `<IMG_CONTEXT>`, etc.) across all `openai-completions`, `openai-shared` (Responses), and `ollama` text, reasoning, tool-call argument, and unsigned `reasoning_details` replay paths while preserving bare XML/SVG `<image>` tags and degrading empty/blob/double-prefixed image payloads safely.
  - Stopped `withReplaySafeStreamRetry` from doubling `fetchWithRetry` attempts on pre-response `ConnectionLostBeforeResponseError` in `openai-completions` and `azure-openai-responses` and capped `TurnRecovery` same-model retries for pre-response socket resets at 2, eliminating 7–12 minute stall loops.
- **Stencil 30-Day Media Quota Guard**: Excluded pure media-budget windows (`omp pass media` / `stencil:30d`) from primary tray ring and `splitQuotaRows` urgency selection whenever chat windows remain available so exhausting monthly media quota never turns chat quota rings red.
- **Tree-Bus Delegation Pulse Lanes & Bot UI Hardening**:
  - Replaced overlapping sibling arcs in `BotCallPulseOverlay` with shared vertical tree-bus lanes, prevented Depth-1/2 trunks from slicing across intervening Depth-0 cards, separated cross-machine and intra-host rails (including collapsed hosts), deduplicated shared target dots/ripples, and replaced all undefined `--omp-bg` tokens across Bot panels.
  - Preserved `run.threadId` on `BotActivityPanel` retries, cleared active-host `failedAttention` on `running`/`queued` updates, forwarded `fallbackModels` on local `createBot()`, prevented `#applyModelOnSession` 55s hangs on displaced sessions, and fenced quarantined/tainted group messages during session-heal recovery.

## [1.12.2] - 2026-12-30

### Added

- **Autonomous Fractal Swarm Engine (`swarm_fanout`, Fractal Ownership & Non-Blocking Waves)**:
  - Added atomic `swarm_fanout` across both Local (`local-bot`) and Remote (`bot-host`) runtimes for spawning or reusing up to 12 parallel workers in a single tool call with optional team-group auto-creation/linking, event-driven completion wakes (`wake_each`, `wake_all`, `silent`), per-task/batch `timeout_sec`, automatic ephemeral twin cloning on duplicate `to` targets, immediate sidecar release + 120s grace `auto_retire`, and oldest-idle ephemeral reclamation at the 32-bot ceiling.
  - Promoted every privileged non-quarantined specialist to both orchestrator and executor (`swarm_fanout`, `create_bot`, `create_group`, `group_convene`, `manage_group`, and scoped `retire_bot`/`stop_bot` backed by SQLite `parentBotId` lineage), raised swarm limits (`MAX_DELEGATION_DEPTH = 6`, `MAX_DELEGATIONS_PER_ROOT = 64`, `DEFAULT_MAX_CACHED_SESSIONS = 12`, `DEFAULT_MAX_CONCURRENT_BOOTS = 6`, `MAX_PARALLEL_GROUP_BOTS = 8`), and added `wait_work(mode="any" | "all", timeout_sec=...)`.
  - Implemented **fractal delegated sub-swarm continuation**: when a delegated specialist launches non-blocking sub-workers via `swarm_fanout`, its parent delegation stays live until sub-swarm waves finish and deliver the final synthesis instead of settling prematurely or orphaning results in private DM.
- **Team-Group Collaboration Pipeline & Swarm Controls**:
  - Connected `delegate_work` / `dispatch_work` / `swarm_fanout` to persistent and mission team groups (`<team-group>` context injection, automatic member addition, passive `post_to_group(trigger="none")` milestone updates, and `intent = 'result'` deduplicated final deliverable auto-sync).
  - Exposed individual **Stop** and batch **Stop all** delegation controls across `DelegationCard` and `DelegationChainCard` backed by `POST /api/delegations/:workRef/cancel` and Local IPC `bots:local-cancel-delegation`, plus superseded recovery badges (`Retried → #W…`) and preserved `toBotName` snapshots after ephemeral worker retirement.
- **Cross-Host Live Sidebar & Background Observer Pool**:
  - Added background WebSocket observer pool and persistent Local IPC routing in `useBotHostStore` so live working dots, failure subtitles, approval indicators, group war-room pulses, and intra-/cross-host SVG delegation arcs render across **all** hosts (Local, Local Docker, Remote A/B) without switching active host, with automatic 45s offline host re-probing.
  - Upgraded `BotRosterSidebar` with fractal child-bot indentation, bottom-up subtree urgency sorting, collapsible ephemeral swarm worker clusters (`>= 4` workers, auto-expanded on approval/error), 68px collapsed-rail alert rollups, and collapsed host anchor pulse rings.
- **4-Layer Worker Resilience, Stall Watchdog & Chief Auto-Recovery**:
  - Made uncancelled `prompt_result { status: "aborted" }` retryable (Layer 1), added bounded 1-shot mid-run continuation after tool steps preserving live sessions and `[Original Task Context]` (Layer 2, including Remote parallel branch threads), added early failure wakeup in multi-ref `wait_work` (Layer 3), and added unwatched async failure auto-recovery waking Chief with preserved partial progress & worktree hints (Layer 4, capped at 2 recoveries).
  - Added inactivity stall watchdogs (default 12m, bounded `auto_retry_start` pause cap), `Retry-After` + `±25%` jittered backoff, resource-lock release during retry sleeps, and `layer1RetryExhausted` guards preventing retry amplification.

### Fixed

- **Scheduling, Queue Coalescing & Restart Hygiene**:
  - Coalesced wave completions while the parent bot is busy into a single fresh wake instead of N-turn wake storms, enforced strict 3-tier queue priority (`chat` > `handoff`/`manual` > `routine`) so human DMs are never starved by swarm waves, and silenced `[PASS]` / `[HEARTBEAT_OK]` orchestration replies across both DM and group chats.
  - Reaped orphaned `ephemeral: true` bots during startup reconciliation (before `reconcileComputers()` in Remote Docker mode so zombie containers never boot), protected active `wake_all` batch workers from capacity reclamation, fixed Remote `bot-host` boot semaphore release timing and Docker provisioning concurrency throttling, prioritized ephemeral bots ahead of Chief during LRU session eviction, and prevented `stop_bot`/`resetSession` zombie wakes.
  - Hardened CaMeL dynamic taint propagation across `delegate_work`, `wait_work`, swarm wave wakes, and Local Layer 4 recovery; restricted `manage_group`/`group_convene` so non-Chief bots cannot remove Chief or hijack group admin; enforced Chief/non-quarantined checks and `isCompanionInvoke` preservation on `local_bot_invoke`.
- **Cross-Host Sync, Chat Timeline & Render-Storm Prevention**:
  - Fixed DM-originated group-linked `swarm_fanout` delegations being hidden from Chief's DM (`BotChatPanel`), prevented ephemeral `auto_retire` from deleting settled delegation cards, eliminated phantom `"Queued follow-up message"` bubbles on queued `handoff`/`manual` runs, and ensured Chief's swarm/recovery syntheses (`workRef: null`) increment unread counts while remote companion handoffs (`workRef: "companion:..."`) stay silent.
  - Eliminated Chief flash, Chief unread wipe, and dropped clicks on inactive Remote / `local-docker` targets via atomic `pendingHostSelection` + awaited `local-docker` `sync()`.
  - Persisted background WS `latestSeq` with bounded unread deduplication across Coding ↔ Bots tab toggles, preserved live `crossCallLinks` across host switches and `group.deleted` endpoints, hydrated `activeCompanionCalls` and pinned active runs/delegations in `/api/bootstrap`, batched branch-thread deltas at 32ms RAF, stabilized `BotCallPulseOverlay` observers to mount-only, and deduplicated `swarm_fanout` / localized all swarm & retry labels in `BotAutonomyMonitor` across all 5 locales (`en`, `zh`, `ko`, `ru`, `th`).

## [1.12.1] - 2026-12-30

### Added

- **OMP Core `v19.8.16` Sync & GUI Feature Parity (`0b0ebd8c0d75804f5e238497e682531a4e7365cf`)**:
  - **10-Category Context Breakdown & Authoritative Compaction Boundaries**: Wired Core's `get_context_breakdown` (10 categories: system prompt, instruction files, skills, built-in tools, custom tools, user/assistant messages, assistant thinking, tool calls, tool output, plus auto-compact buffer & free space, with seamless `get_context_report` fallback for unknown windows and older sidecars) and `compactionBoundaries` (authoritative auto-compact & background pre-summary tick markers) across `ContextBreakdown`, `ContextUsagePopover`, `ContextReportDialog`, `ContextStrategyBar`, `OverviewPanel`, `SessionInfoDialog`, and `AgentHubWindow` subagent progress bars.
  - **New StepFun Providers & Claude OAuth Login Expiry Warnings**: Added `stepfun-cn`, `stepfun-plan`, and `stepfun-plan-cn` with dedicated `"SF"` brand marks in `ProvidersWindow`, and exposed OAuth grant expiry notices (`loginExpiry`, 3-day warning window + expired state) with a one-click **Renew login** action.
  - **Codex Purchased Credits & `cacheReadMissing` Accuracy**: Forwarded `UsageReport.credits` over RPC to display credit balances and paying/overage/spend-cap/blocked pills in `UsageWindow` and `SidebarQuotas`; handled `Usage.cacheReadMissing` in `UsageRow` and `session-metrics` so unreported cache reads are never misrepresented as `0%` cache hits.
  - **Quick Model Presets & Extension Hot-Reload**: Surfaced `modelPresets` from `get_state` for one-click preset chips in `ModelPicker` and read-only host preset visibility in `CollabDialog`; wired `/reload` and `reload_plugins` to Core's `session.reloadSources(true)` for real extension & standalone custom-tool hot-reload without duplicate refreshes.
  - **Full 5-Locale Coverage**: Added all 64 new Core setting & option translations across `zh`, `ko`, `ru`, and `th` (`735/735` bundled settings covered) plus 27 new GUI locale keys (`6,524` keys synced across all 5 languages), hid inert TUI/Tern-only settings (`btw.ternActions`, `features.yieldToAsk`) in Electron Settings, and removed deprecated `aside.holdLatest`.

### Changed

- **Conflict-Free Default Screen Ask Shortcut**: Changed the default global Screen Ask shortcut from `Option+Space` (`Alt+Q` off macOS) to `⌥⇧S` (`Alt+Shift+S` across all platforms) to avoid conflicting with Spotlight, Raycast, input method switchers, and editor shortcuts.

### Fixed

- **macOS Dock Disappearance on Screen Ask / Quick Launcher**: Created Screen Ask and Quick Launcher overlay windows on macOS as `type: "panel"` and passed `skipTransformProcessType: true` to `setVisibleOnAllWorkspaces`, preventing Electron from switching `omp` into `UIElement` mode and hiding it from the macOS Dock and `⌘Tab`.
- **Unified App Font Scale & `btw:frame` React Error #185 ([#153](https://github.com/nornzach/oh-my-pi-gui/issues/153))**:
  - Keyed `InlineAsideDock`'s `foldOverrides` cleanup effect on a stable `asideIdsKey` so streaming `btw_aside_delta` bursts never trigger cascading React 19 `SyncLane` updates (`Minified React error #185`).
  - Removed the conflicting `document.body.style.fontSize` override in `theme.ts`, harmonized `--text-omp-*` chrome-to-chat multipliers, unified main chat prose/user bubbles with Bot chat and composer (`--text-omp-md`), made `.markdown-body` inherit its container size, synced Bot/Group composers with `composerFontScale`, and replaced hardcoded pixel sizes in editor/extension dialogs.
- **Keep Emoji Whole When Copying Long Transcripts ([#150](https://github.com/nornzach/oh-my-pi-gui/pull/150))**: Backed off `truncate()` by one UTF-16 code unit when a truncation boundary splits a surrogate pair so copied transcripts never end with broken emoji characters. Thanks [@monlex13](https://github.com/monlex13)!

## [1.12.0] - 2026-12-30

### Added

- **Multi-Machine Bot Host Tree, Live Delegation Pulse & Multi-Peer Mesh**:
  - Upgraded `BotRosterSidebar` into a unified multi-machine tree (Local + named Remote hosts with custom descriptions, live status/version pills, quick-action icons, and one-click jumping across machines) with a subtle animated cross-machine delegation pulse overlay when a bot on one machine invokes a bot on another, backed by multi-peer Companion Mesh support and silent background-run status isolation.
- **Bot Experience & Chat Quality Suite (M1–M4)**:
  - **Unified Interactive Cards & Auto-Collapse (`BotChatCard`)**: Unified approval, human-request, and routine-proposal cards with automatic 1-line settled pill collapse and expandable history.
  - **Cross-Host Needs-Attention Popover (`BotWaitingPopover`)**: Top-level sidebar counter and unified popover surfacing pending approvals, human requests, routine proposals, and waiting delegations across Local, Local Docker, and all saved Remote hosts.
  - **Smooth Streaming, Bookmark Rail & Browser-Style Navigation**: Added word-paced smooth streaming reveal (`streaming-reveal.ts`) with UTF-16 surrogate-pair safety and resilient incremental Markdown closing, a Bot conversation anchor rail, and Back/Forward history navigation.
  - **Live Context Ring, True RPC `/compact` & Ghost Prompt Suggestions**: Added `BotContextRing` with real Core RPC compaction + saved-token feedback, `/compact` slash interception, and prompt-cache-warm `Tab` next-prompt ghost suggestions (toggleable in Bot settings, mutex-protected against `/btw`).
- **Desktop Zero-Friction Integration & Multi-Agent Coordination (M5–M8)**:
  - **Global `Option+Space` Screen Ask (`ScreenAskOverlay`)**: System-wide region capture with built-in redaction brush and annotation canvas, 60s blur draft preservation, active-host Chief targeting across up to 12 saved hosts, and live streaming floating reply card.
  - **Side-Question Drawer (`/btw`), Live Teammate Split & In-Place Branch Threads**: Added `BotSideQuestionPanel` (capability-gated, promote-to-DM support), `BotTeammateSplitPanel` for live delegation and group-chat teammate observation, and in-place conversation branches (`ThreadTabStrip`) with summary handoff back to Main DM.
  - **Group War-Room Ownership, Resource Locks & Bounded Inter-Bot Replies**: Added single-owner tracking and `transfer_ownership` handoffs, cross-bot resource mutex locks (`resource-locks.ts`), and strict `#interBotReplyRunIds` loop containment across `delegate_work`, `dispatch_work`, `reply_to_bot`, `group_convene`, `post_to_group`, `transfer_ownership`, and `local_bot_invoke`.
  - **Persistent Async Waits (`agent_waits`) & Structured Zero-Token Prechecks**: Added durable `webhook` (including local loopback `/hooks/wait/:token`) and `check_back` async waits with group-scoped wakeups, plus shell-free `precheckArgv` routine prechecks and Windows Native `cmd.exe` support.
- **Production Hardening, Controlled MCP Server & Zero-Plaintext Browser Secret Bubble (M9–M11)**:
  - **Remote Host Safe Mode & Downgrade-Safe Storage**: Added `BotHostSafeModeServer` with boot-crash tracking (auto-reset on version/commit change), `upgradeStatus` reporting, workspace Safe Mode banner, SQLite `PRAGMA user_version` downgrade guard (`NewerDatabaseSchemaError`), and `VersionedJsonStore` (`.last-good` recovery + downgrade sidecars) across credentials, prefs, custom themes, and local host profile.
  - **Scoped `omp-bot` MCP Server (`mcp-server-core.ts`, `mcp-http.ts`, `server.ts`)**: Exposes local and remote bots over Streamable HTTP MCP with per-grant Bearer tokens, rate/concurrency/strict `$0.00` daily budget caps, idempotency keys, HTTP `202` `notifications/initialized`, non-blocking defer-only approvals, automatic non-`yolo` enforcement on `full-auto` bots, delegation `mcpGrantId` propagation, and hard blocks against modifying `SOUL.md`/`ADVISOR.md`, mutating `SecretVault`, or escalating to `full-auto`.
  - **Zero-Plaintext Browser Credential Injection & Secret Protection Bubble**: Added encrypted login metadata (`kind`, `username`, `allowedOrigins`, `totpSecret`) in `SecretVault` & `HostSettingsModal`, `vault_list_logins` (blocked for quarantined bots), and host-side `browser_fill_secret` across both Local Electron `BrowserHost` (external sidecar attach/detach, screenshot blocking, title redaction, navigation echo scan) and Remote Native/Docker Chromium CDP (per-bot container stdin injection with zero plaintext in argv/env, atomic `targetId` pinning, and 30s dynamic redaction retention).
- **Warm-Cache Pre-Compaction, Foreground Queue Controls & Single-Source IPC Contract (M12–M14)**:
  - **Provider-Aware Cache-Expiry Pre-Compaction**: Added provider TTL tiers (`anthropic-5m`, `anthropic-1h`, `openai`, `gemini`, `default`) executing silent pre-compaction before idle sidecar eviction.
  - **Foreground Queue Mastery & True Parallel Branch Forking**: Added queued DM steering, inline editing, drag-and-drop reordering, and true concurrent `forkQueuedRunToBranch` execution on isolated per-thread sidecars/ephemeral sessions with strict Main DM vs branch streaming isolation.
  - **Compile-Time Single-Source `BOT_IPC_CONTRACT`**: Unified all 135 Bot/Host/Screen Ask IPC commands and events across `src/shared/bot-ipc-contract.ts`, `src/preload/index.ts`, and `src/main/ipc.ts` with bidirectional compile-time parity verification.

### Fixed

- **Bot DM Context Isolation & Noise-Cleanup**:
  - Eliminated cold-start / idle-eviction `--continue` hijacking of DM sessions by background routines across both Remote (`bot-host`) and Local (`local-bot`) runtimes (`currentScope: null` until explicitly scoped via `session_file:<botId>:<scope>`, isolated routine session directories, `fresh_session_pending` persistence across restarts, `#withScopeSwitchLock` serialization, Windows `path.win32.dirname` handling, and legacy `open_session` model fallback).
  - Reduced per-turn `<situational-brief>` and auto-extracted memory noise on short DM turns, and prevented Shadow Advisor behind-the-scenes refinement passes from polluting main conversation transcripts.
  - Fixed `closeWait(waitId, note)` preload parameter forwarding, `get_context_report` 1-strike timeout blacklisting (now 60s transient cooldown), and full 5-locale (`en`, `zh`, `ko`, `ru`, `th`) key parity across all 6,497 keys.

## [1.11.0] - 2026-12-29

### Added

- **Read-Only Autonomy Monitor Drawer Tab (`BotAutonomyMonitor`, `GET /api/autonomy/snapshot`, `autonomy-monitor` capability)**:
  - Promoted a first-class **Autonomy** tab into the `BotWindow` right inspector drawer (beside `Settings | Routines | Activity`, available in both Bot DMs and Group chats, keeping `BotActivityPanel` cleanly at 5 tabs) with live Watchdog-quarantine / circuit-breaker alert badges and a top alert banner.
  - Monitors all background self-running, self-iterating, and self-evolving activity across Local, Native Remote, and Remote/Local Docker hosts: all 4 subconscious tracks (`T1 Heartbeat` / `T2 Sleep-Dream` / `T3 Proactive` / `T4 Weekly Evolution`) with in-place tool-step & full error expansion and safe manual `Run now` trigger, SQL-indexed autonomous call timeline (`listToolStepsByNames` + `listRoutineRuns` immune to chat volume eviction), `Self-Extend` forged extensions/MCPs with Watchdog quarantine reasons, `Evolution Ledger` entries, recent `BrainFS` self-edit commits, `BotLab` managed daemons with expandable redacted logs & scripts, 10-source `ActivityHub` health (60s TTL cached + on-demand force refresh), `Companion Mesh` nodes, and inspectable pending confirmations / `Open Loops` / `Inner Thoughts` — with graceful partial-snapshot synthesis for older remote hosts and full 5-locale localization.
- **Automatic Live Model & Credential Sync for Local & Remote Bots**:
  - Added a compact `POST /api/agent-seed/sync` endpoint (`model-catalog-sync` capability) and `buildLocalModelAuthSeed()` deterministic SHA-256 fingerprinting (`agent.db` + `models.yml` + `auth.json` only, rejecting any unauthorized archive entries with HTTP 400) so edits to `models.yml`, external editor changes, API key updates, and OAuth login/logout automatically propagate to running Local Bot sidecars and connected Remote Bot Hosts (plus catch up automatically on connect).
  - Upgraded `mergeModelsYamlStrings`, `mergeAgentDbCredentials`, and `mergeAuthJsonStrings` with `preferSeed` and `removedProviders` support across both Native and Docker hosts so local edits to `baseUrl`, `apiKey`, headers, and model lists (including deleted models/providers) sync cleanly while preserving unrelated remote-only providers.
  - Added `GET /api/models?refresh=1` cache-bypass force-refresh (`get_available_models({ forceRefresh: true })`), `models.updated` WebSocket invalidation, automatic `set_model` refresh-on-miss retry on both Local and Remote runtimes, a refresh icon inside `ModelValueSelect`, and a 1-click **Sync models** action in `HostSettingsModal`.

### Fixed

- **End-to-End Autonomous Bot Hardening (3-Round Deep Security, Isolation & Reliability Audit)**:
  - **Encrypted At-Rest Bot Secrets (`LocalSecretEnvelope`)**: Encrypted messaging channel secrets, companion bridge tokens, and webhook secrets at rest in SQLite with AES-256-GCM (OS keychain or `0600` keyfile) with automatic legacy plaintext migration and zero plaintext leakage in logs or UI.
  - **Docker Sandbox & Native Upgrade Hardening**: Executed Docker `self_extend` Canary checks and `bot_lab` scripts/daemons strictly inside isolated bot containers (using `docker exec -e` so secrets never leak in `/proc/*/cmdline`, POSIX `dash`-compatible `setsid` process groups, and clean `kill -TERM "-$pgid"` teardown), hardened native `install-bot-host.sh` upgrades (`git fetch` + `git reset --hard`, clean `bun install`, explicit `systemctl`/process restarts, and safe `syncModelAuthSeed` idle session recycling before seed flush).
  - **Self-Planning, BrainFS, Native `ActivityHub`, CaMeL & Speculative Worktrees**: Added full `ActivityHub` readers on Native remote hosts, enforced strict CaMeL taint propagation across companion/group/sub-agent boundaries, fixed quiet-hours suppression and foreground bypasses, hardened deferred approval resolution & expiry races, and preserved uncommitted edits during speculative worktree merge/discard.
  - **Self-Evolution Watchdog, Shadow Advisor & Non-Blocking Omnichannel / Companion Mesh**: Prevented stale pre-mutation sidecar boots from disarming the Watchdog, ensured `self_extend` respects `kind` and injects Vault `env_keys` without double MCP reload storms, fixed Shadow Advisor `escalate_loop` draft merging, eliminated Telegram polling head-of-line blocking with immediate offset persistence and `chatId`-scoped live approval callbacks, hardened Companion Bridge reconnect/cancellation propagation, and ensured archiving a group concludes active war-room sessions cleanly.

## [1.10.2] - 2026-12-28

### Fixed

- **Accurate Remote Bot Host Version Tracking & Always-Accessible Upgrades**: Added single-source `BOT_HOST_APP_VERSION` (drift-checked against `package.json`) and optional short `gitCommit` reporting on `/health`, `/api/bootstrap`, and `/api/host/info`; replaced the capability-only upgrade check with real semver comparison (`evaluateHostUpgradeStatus`) that also flags live hosts predating `appVersion` reporting; displayed the remote host's live version pill on every host card; kept a quiet manual upgrade action always available even when up to date; enabled in-place HTTP upgrades for online non-active saved hosts without disrupting the active connection; and immediately re-probed host health after upgrade completes.

## [1.10.1] - 2026-12-28

### Changed

- **Streamlined Bot Header & Context-Aware Inspector Drawer**: Replaced the 4-tab top-right segmented bar (`Computer | Routines | Activity | Settings`) in `BotWindow` with a single minimal Settings icon toggle (showing a subtle dot only on unread error logs or pending routine proposals), tucked `Settings | Routines | Activity` neatly inside the inspector drawer header, and removed the unused legacy `Computer` panel (UUID workspace path, empty file uploader, clipboard, and single-line shell box) on Local and Native Remote hosts while keeping container/VNC desktop controls available in Docker isolation mode.

### Fixed

- **Silent Scheduled Task Execution Without Preset Prompt Bubbles**: Stopped persisting internal wrapper prompts (`[Scheduled Routine: ...]`, `[Inbound Webhook: ...]`, `[File Watch Trigger: ...]`, `[Check-back Reminder]`) as fake `role: "user"` chat bubbles across both Local and Remote Bot runtimes so scheduled tasks run quietly and deliver only the bot's real output; automatically filtered legacy stored routine prompt rows from Bot transcripts, queued follow-up bubbles, sidebar previews, and cross-bot search, and hid external Scheduled Tasks harness prompts (`run.md` / `run-round.md`) when opening scheduled task sessions in `ChatStream`.

## [1.10.0] - 2026-12-28

### Added

- **Bundled OMP Core Update (`d3be8167ceb543396ad2b00686bacaa562e82de5`)**: Added backward-compatible `ephemeral` and `maxReadRounds` support to Core RPC `/btw` so behind-the-scenes peer advisor evaluations reuse the live bot sidecar's prompt cache without writing `btw-history` to disk or polluting the main session.

- **Personal Chief of Staff — Chat-Native Self-Evolving Autonomous Super Bot (Plan 25)**:
  - **Zero-Harness Chat-Native Experience**: Removed internal plumbing drawers (Briefings, Brain, Memory, Needs-You Inbox) and Executive toggle walls; everything operates automatically out of the box and manifests naturally inside the Bot conversation stream (`BotInlineExecutiveCard` for proactive discoveries, interactive HTML previews, speculative branch Merge/Discard, optional voice playback, subtle implicit/explicit feedback, and rare inline confirmation cards). Chief's raw prompt and trust-zone plumbing are hidden from Settings so style, rhythm, and focus evolve naturally through conversation.
  - **Deep Multi-Thread Prompt Architecture (`src/shared/bot-core/prompts/`)**: Built a modular, prompt-cache-stable constitution library covering Chief's 10-pillar living constitution (~15 KB), 4 distinct subconscious background thread protocols (Situational Awareness, Sleep-Time Pre-Computation & Auto-Dream, Autonomous Research & Speculative Prototyping, Metacognitive Self-Evolution & Living Mirror), and 4 distinct specialist sub-agent constitutions (`researcher`, `prototyper`, `code_watcher`, `archivist`), layered with Chief's Git-versioned self-evolving mind (`SOUL.md`, `USER.md`, `MEMORY.md`, `SLEEP_PRECOMPUTE.md`, `daily/`, `skills/`, `reflections/`) auto-initialized silently on boot.
  - **Bi-Temporal + A-MEM Memory & Three-Layer Fusion**: Upgraded memory engine (`supersedes_id`/`invalidated_at`, A-MEM associative links on auto-recall, open loops with overdue snooze wake-up, inner thoughts pool, implicit feedback weights, skill execution telemetry, `executive_telemetry`, bidirectional Chief-remapped sync deltas), strict Core `RpcMemoryEdit` validation, and live `norn-m` / Memory MCP discovery via `get_mcp_servers`.
  - **9-Source Read-Only `ActivityHub`**: Real on-disk readers for OMP, Orca, Claude Code, Codex, Gemini CLI, GitHub (`users/{login}/events`), Local Git, and optional Screenpipe / ActivityWatch with cleanly-closed WAL SQLite `immutable=1` recovery, adaptive 32–256 KB head/tail JSONL scanning, per-source watermarks, proxy support, secret redaction, path jail, and per-source timeout fault isolation.
  - **Core Execution Mode Orchestration, Speculative Worktrees & Two-Tier CaMeL**: Full `goal` (`op: "create"`), `loop`, `advisor` (`syncBacklog: "strict"`), and `session_settled` orchestration with clean mode reset; isolated `bot/speculative-*` worktrees with uncommitted-change preservation and clean `git merge --abort` on conflict; two-tier CaMeL provenance (`digest_metadata` vs `external_untrusted`) with quarantined sub-agent isolation and one-shot pre-approved deferred execution.
  - **Multi-Computer Companion Mesh & Omnichannel Gateway**: Outbound zero-inbound `/api/companion-bridge` WebSocket mesh with pure-Node HTTP/HTTPS `CONNECT` proxy tunneling, ping/pong zombie eviction, and offline cached snapshot fallback; optional Telegram/Feishu/Discord/Slack/Webhook messaging gateway with `net.fetch` proxy support, `409`/`429 Retry-After` backoff, persistent offsets & Quiet-Hours queue flush, two-way Telegram replies, and outcome-verified inline approval callbacks.

- **True Self-Evolving Autonomous Super Bot (Plan 26 — DeepSeek-Harness Architecture)**:
  - **Self-Tuning & Dynamic Modular Prompts (`self_tune`, `resolve_confirmation`, `speculative_branch`, `retire_bot`)**: Chief can tune quiet hours, excluded paths, activity sources, track cadences, proactive quotas, voice settings, thinking levels, Core model roles (`set_model_role`), modular `brain/prompts/*.md` prompt extensions, and worker lifecycle directly through conversation — with natural-language closure of pending confirmations and speculative worktree branches.
  - **Autonomous Lab Workspace & Managed Daemon Supervisor (`BotLab`, `bot_lab`)**: Git-versioned `~/.omp/bot-lab/` (`scripts/`, `services/`, `datasets/`, `evals/`, `manifest.json`) with path-jail & symlink protection, bounded script execution, vault env injection, mandatory `[VAULT:KEY]` stdout/stderr/log redaction, and crash-backoff managed background services with clean process-group teardown.
  - **Self-Extension Engine, Canary Gate, Real Core Hot-Reload & Self-Healing Watchdog (`BotSelfExtendManager`, `self_extend`)**: Chief can forge live OMP TypeScript extensions (`~/.omp/agent/extensions/bot-<slug>/index.ts`, mirrored to Git BrainFS) and local/HTTP MCP servers (`mcp.json` using `${VAR}` refs only without clobbering user MCPs like `norn-m`), gated by isolated subprocess Canary validation, live Core RPC hot-reload (`reload_plugins` + `reload({ tree: true, keep: true })`) with clean sidecar recycle for TS extension modules, full Native (`agentDir`-aligned) & Docker (automatic container `/data/.omp/agent/` sync, pruning, and boot hydration + `git` in control image) remote host parity, and a Watchdog that auto-quarantines newly mutated bot extensions after 2 consecutive sidecar boot failures within 120s.
  - **Human-as-a-Resource Escalation & Encrypted Secret Vault (`BotSecretVault`, `request_human_help`, `BotInlineHumanRequestCard`)**: When self-service is exhausted, Chief renders a sleek inline request card in chat (password-masked secret input saving directly into encrypted OS-keychain / `0600` AES-256-GCM vault with zero plaintext in chat/SQLite/Git, or action cards for login/budget/permission/decision) and automatically wakes and resumes its parked task upon fulfillment.
  - **Evolution Ledger, Safe Core Self-Patching Discovery & Chat-Native UX Fixes**: Added SQLite `bot_evolution_ledger` (`evolution_ledger` tool) for hypothesis-driven 3–7 day self-evolution reviews, read-only `hostSourceRepo` discovery for speculative worktree self-patching, sidebar preview/unread sorting for proactive discoveries & attention dots, interactive `sandbox="allow-scripts"` HTML briefing artifacts, `migration.chief_prompt_v3` automatic Chief upgrade, and foreground chat `deliver_briefing` quiet-hours bypass.
  - **Unified Session + Bot Token & Cost Statistics**: Merged Local Bot (`bots-local:list-usage-runs`) and Remote Bot (`GET /api/usage-runs`, with automatic `GET /api/runs` fallback on older hosts) run telemetry directly into `StatsDashboard` (`Overview`, `Models`, `Providers`, `Costs`, `Projects`, `Errors`) with `All | Sessions | Local Bots | Remote Bots` source filtering and a compact 24h Bot usage summary inside `UsageWindow`, keeping Bot JSONL sessions cleanly isolated from `~/.omp/agent/sessions/`.

- **Shadow Divergent & Metacognitive Peer Advisor for Bots (Plan 27 — Behind-the-Scenes Option A)**:
  - **Autonomous Silence-First Peer Observer (`src/shared/bot-core/shadow-advisor.ts`)**: Enabled by default with zero toggle walls across Local and Remote (Native & Docker) Bot runtimes. Uses OMP Core's built-in read-only ephemeral side-channel (`{ type: "btw", inject: false }` + `btw_record` + `btw_cancel`) inside the live bot sidecar (zero extra process/container spawn, prompt-cache reuse, zero transcript pollution, automatic token accounting via `get_session_stats` delta) to decide autonomously whether to stay silent (`silent`) or intervene across four dimensions: divergent second-order expansion (`expand`), scope/boundary & behavioral critique (`critique_refine`), or bounded Core `loop` escalation (`escalate_loop`, sanitized Core positional iteration cap `1..4`, default `3`).
  - **Clean Single-Bubble Option A UX & Fail-Open Safety**: Trivial turns, background routines, delegations, quarantined bots, and near-budget runs skip in 0 ms / 0 tokens. On substantive turns, draft persistence holds cleanly during bounded advisor evaluation (≤20s timeout, fail-open to `silent`); when the advisor intervenes, it records a subtle collapsible `shadow_advisor` pill in `ToolRunGroup` (localized across all 5 languages, visible above the refined reply even when regular tool steps are collapsed), cleanly switches the live stream (`replace: true` across `BotEventCoalescer` and `useBotHostStore`), delivers one unified upgraded reply, and falls back to the verified Pass-1 draft if refinement errors.
  - **Self-Evolving Constitution (`brain/ADVISOR.md`) & CaMeL Taint Guard**: Auto-seeded and Git-versioned in `BotBrainFs` (`ADVISOR.md`, read live without sidecar restart), tunable in conversation via `brain_write("ADVISOR.md")` or `self_tune(shadow_advisor=...)`, with strict CaMeL taint protection blocking `external_untrusted` writes to `ADVISOR.md` and autonomous `escalate_loop` escalation.

- **Autonomous Group War-Rooms & Cross-Machine Hybrid Multi-Agent Roundtables (Plan 28)**:
  - **Chief-Orchestrated Multi-Round Roundtables (`group_convene`, `read_group`, `manage_group`, upgraded `create_group`/`post_to_group`/`bot_routine`)**: Full Local & Remote (`bot-host` Native + Docker) parity for bounded 1–3 round specialist war-rooms (`kind: "mission" | "persistent"`). Round 1 collects independent blind perspectives concurrently; Round 2+ enables cross-examination and early `[PASS]` consensus convergence; Chief synthesizes one decisive answer while users watch live, chime in mid-session to co-steer the next round (including an automatic extra steering round if input arrives on the final round), pause/take over (`Escape` or Pause button), or archive concluded mission war-rooms.
  - **Cross-Machine Hybrid Collaboration (Remote War-Rooms Invoking Paired Local Companion Bots)**: Remote Chief can invite online paired desktop machines directly into a remote roundtable via `participants: [..., "local:Chief"]` / `local:<node>:<bot>` or `companion_participants` over `/api/companion-bridge` WebSocket, persisting `participantLabels` and `companionLabel` across SQLite restarts, preserving companion attribution in `read_group` and cross-bot search, propagating `bot.cancel` on roundtable cancellation, and enforcing strict bidirectional CaMeL isolation (blocking local desktop execution once `external_untrusted` data enters a roundtable and CaMeL-fencing any quarantined/tainted companion output returning to remote peers).
  - **War-Room UI/UX, GPU-Compositor Motion & Anti-Spam Smart Notifications**: Added `BotGroupSessionCard` inside Chief DM (live progress rail, speaking avatar rings, ticker, one-click Jump/Stop, and collapsed per-round transcript disclosure when concluded), sticky live Roundtable banner / round dividers / `[PASS]` chips / `<Laptop>` local companion badges in `GroupChatPanel`, collapsible archived war-rooms drawer in `BotRosterSidebar`, smart notification suppression during active sessions with single merged conclusion notifications and 5s trailing coalescing for standalone group replies, and full 5-locale parity (`en`, `zh`, `ko`, `ru`, `th`).

### Fixed

- **Silent Background Heartbeat Pre-Tool Narration Leakage**: Suppressed transient pre-tool narration text (e.g. `"I'll run the incremental perception sweep."`) from being persisted into chat during `suppressNoop: true` background routines (T1 Heartbeat Patrol, sleep consolidation, group heartbeats) across both Local and Remote Bot runtimes unless the run finishes with a genuine non-`[HEARTBEAT_OK]` reply without delivering via `deliver_briefing`, and hid internal `T1`–`T4` routine badges in Bot DM message headers.

## [1.9.1] - 2026-12-27

### Added

- **Optional Project Name on Tab Chips ([#148](https://github.com/nornzach/oh-my-pi-gui/pull/148))**: Added an opt-in **Show project name on tabs** preference (in Settings, tab context menu, search, and portable settings transfer across all 5 locales) to show the workspace name below each agent tab's session title while keeping compact tabs by default. Thanks [@upcyoung](https://github.com/upcyoung)!

### Fixed

- **Multi-Row Tab Bar Hover Oscillation & Layout Reflow ([#146](https://github.com/nornzach/oh-my-pi-gui/issues/146))**: Kept inactive tab and subagent-page close buttons laid out via `opacity` + `pointer-events` instead of toggling `display: none` (`hidden group-hover:flex`) so hovering chips in multi-row mode never mutates width or bounces tabs between rows; also eliminated matching hover width shifts in `ContextStrategyBar`, `CommandPalette`, and `Sidebar` session disclosure icons.
- **False `/wt` Timeout & Full-Stack Timeout/Latency Resilience ([#147](https://github.com/nornzach/oh-my-pi-gui/issues/147))**:
  - Unified RPC timeouts onto `RPC_COMMAND_TIMEOUTS` / `timeoutForCommand()` across both renderer and main process (removing 21+ downgrading hardcoded overrides in `createSessionRpcClient`, `WorktreeCloseDialog`, `BtwStore`, and main callers), raising the global default to `20s`, plain prompts to `60s` (`120s` with audio), general slash commands to `300s`, and heavy git/worktree/compaction/plugin/auth commands (`/wt`, `/worktree`, `/reload`, `/compact`, `/handoff`, `/commit`, `/login`, `/mcp`) to `660s`.
  - Added out-of-band late-settlement reconciliation for uncertain submissions across slash commands, prompts, `bash`, `eval`, `compact`, `aside`, `resume`, attachment-only prompts, and `cwd` relocations (auto-clearing the lock and untouched auto-restored draft while preserving user edits), plus background-tab `command_output` / `prompt_result` forwarding in `SidecarPool` and `SESSION_CHANGING_COMMANDS` coverage for `plan_approval` and session-switching slash commands.
  - Hardened Core sidecar (`1cc8ef7f26e2f3f22860e47665d2573433dc11a3`) with bounded, abortable `post-checkout` hook execution (`stdin: "ignore"`, 120s timeout, `AbortSignal`, Windows `path.delimiter`), non-blocking async MCP reload on `move_session`, bounded `clear_context` compaction abort waits, immediate builtin cancellation on `abort`, and enriched `session_info_update` frames carrying `cwd`, `sessionFile`, and `worktree` metadata.
  - Hardened sidecar boot/health/teardown and slow-disk/slow-network subsystems: bounded retries on main and renderer ready health checks, `SidecarManager` boot watchdog + resilient `negotiate_protocol` fallback + `SIGKILL` teardown escalation, consecutive-failure heartbeat gating that pauses during in-flight long RPCs, bounded proxy PAC & retryable `shell-env` probing, stall/connect watchdogs in `updater.ts`, wider timeouts across `StatsServer`/`StatsClient`, `ConversationIndex`, `Scheduler`, `Checkpoints` (with pre-delete `git read-tree` verification and `windowsHide: true`), `git-ops`/`pr-ops`, local/remote Bot runtimes, `OmpEcosystemBridge`, Docker/Supervisor/VNC, and `MemoryWindow` error recovery.
- **Sidebar Hover Title Width & Rename Ergonomics ([#149](https://github.com/nornzach/oh-my-pi-gui/pull/149))**: Removed the hovered session row's model badge from flex layout (`display: none`) so long titles expand across the freed width, constrained the inline rename input with `basis-0`, and hid the delete action while renaming. Thanks [@upcyoung](https://github.com/upcyoung)!

## [1.9.0] - 2026-12-26

### Added

- **20× Faster Thin-Shell Sidecar Startup & Full-Stack Performance Architecture**:
  - Bundled updated OMP Core (`b8d3fb2c5ddf273a7c74bbbcf0e8f56cf9d8a4d6`) with thin-shell `--mode rpc-ui` lazy startup (cold sidecar boot cut from `3,771 ms` to `183 ms`), non-blocking background execution for 35+ read/cancel RPC commands, async non-blocking session lease queries (removing main-thread `Atomics.wait`), compact `get_state` payloads (omitting unused `systemPrompt` and `dumpTools` by default), lazy delta encoding in `RpcOutputWriter`, fixed `RpcFrameEncoder` terminal frame compaction, and shared in-flight provider/catalog refresh coalescing.
  - Enabled renderer esbuild minification and heavy-module code-splitting (Mermaid, CodeMirror, xterm, Chart.js, non-active locale bundles, and schema translations), shrinking eager startup JS from `18.67 MB` to `2.83 MB` (`-85%`) and Quick Launcher to `876 KB`.
  - Replaced uncached 36-language `hljs.highlightAuto` scanning in `CodeBlock` with explicit-language LRU caching, batched high-frequency `terminalFrame` / `btwFrame` / `subagentFrame` / `liveFrame` IPC streams, upgraded per-turn `checkpoints.ts` to reuse `.git/index` instead of re-hashing the whole repository, bounded `SessionIndex` directory concurrency and tail reads, moved tar/export `gzip` off the synchronous main thread, and enabled SQLite `PRAGMA synchronous = NORMAL` for local and remote bot stores.
- **Refined Desktop Chrome, Quiet Canvas & Unified Navigation**:
  - Merged `TabBar` directly into a single-row **36px `TitleBar`** with macOS traffic-light clearance, tucked the sidebar toggle into the top-left sidebar caption, compressed sidebar typography and row heights, pared the default primary nav to 4 core destinations (`Commands`, `Search messages`, `Bots`, `Scheduled Tasks`), streamlined the `···` session menu to 7 focused actions (including relocated `Change workspace folder…`), surfaced `NotificationBell` directly on the top-right bar, and split the right-drawer control into `[◫]` (preserving the user's last active drawer tab) + numeric uncommitted-file badge `[N]` (jumping directly to `Changes → Working tree`).
  - Made `FloatingActivity` automatically hide when idle (reclaiming ~250px of horizontal reading space on quiet sessions while still appearing automatically for live Todos, Subagents, Plan, or Goal activity), fixed Inspector header tabs to uniform non-jumping icon widths with a dedicated active title label, surfaced `Working tree | Session edits` as a top-level segmented toggle in `DiffPanel`, and mounted docked secondary pages (`workspacePage`) **below** the 36px `TitleBar + TabBar` so running tabs, notifications, shortcuts, and window dragging always stay accessible.
  - **Grouped Settings & Unified `Settings → Providers`**: Rendered semantic navigation groups in `SettingsWindow`, restored `General` as the default tab with a live 5-language selector (`English`, `中文`, `한국어`, `Русский`, `ไทย`), embedded full OAuth login / API key / custom provider management directly at the top of `Settings → Providers` (folding low-level protocol parameters into a collapsible disclosure underneath), added centered `max-w-5xl` layouts with sticky toolbars for Providers / Model Roles / Usage / ToolsHub, upgraded `ModelCompare` to a multi-role toggle menu, and added context-aware `Back to settings` / `Back to bots` return navigation.
- **Refreshed v1.9.0 Showcase, Bots Documentation & Redesigned Bilingual Landing Page**:
  - Added synthetic `showcase-bots.ts` fixtures (Chief Orchestrator Atlas, specialist sub-bots Nova/Scout/Pulse, `#W1/#W2` delegations, pending routine proposals, file watch triggers, multi-bot group room, and pinned persistent memory) and recaptured all 46 full-screen EN & ZH screenshots (`01`–`23`) plus 25 landing-page WebP assets.
  - Redesigned the GitHub Pages site (`site/index.html`) with live EN/中文 switching, interactive Hero and Workspace preview switchers, full-screen lightbox zoom, and a dedicated Autonomous Bots showcase, and updated both languages of `README.md` for `v1.9.0`.

### Fixed

- Fixed `TitleBar` permanent 1 Hz re-render loop after aborting a tool call, closed-modal hot-path re-renders, `ConversationNavigator` left-edge rail clutter and orphaned `⌘F` find-bar offset, oversized `17px` user prompt bubbles (normalized to `15px`), `ThinkingBlock` duplicate count CSS override, `ReadGroupCard` completed accent-dot confusion, and duplicate `HH:MM` timestamps when `UsageRow` is enabled.
- Fixed Session Folder visual collision with project directories (now using `Layers` icons), empty-folder `New session` losing the recent project `cwd`, and closing a tab from its last visible folder silently skipping close/worktree confirmation and stranding a hidden background sidecar.
- Fixed Bots-to-Settings `z-index` black hole when launching workspace pages from Settings while Bots is active, native menu `open-hotkeys` opening an invalid `"hotkeys"` tab in Bots mode (now `"shortcuts"`), `BotConnectorPopover` `"Open MCP Settings"` routing to `"capabilities"` and closing Bots (now opens `"mcp"` cleanly over Bots), and double-list entry friction when adding a first custom provider.

## [1.8.0] - 2026-12-25

### Added

- **OMP Core v19.8.14 Sync & Upstream Feature Parity**:
  - Bundled OMP Core `19.8.14` (`185e80f25e72ddf5903ad1200121ebe2e6818ce5`) with verified bidirectional RPC wire conformance (`AudioContent`, `VideoReferenceContent`, `UserContent`) and unified `cacheRate` accounting across CLI, stats web dashboard, and GUI.
  - **Mid-Turn Asides & Double-Enter Direct Steer**: Added 400ms double-Enter direct-steer staging (`DIRECT_DOUBLE_ENTER_MS`) with per-tab serialized dispatch, stop/abort draft restoration, verbatim `<inject/>` resolution, `aside.holdLatest` setting support, inline `Retry steer` recovery, and `<ZoomableImage>` attachment rendering in `/btw` panels and dialogs.
  - **Model Capabilities, Quota Recovery & Neuron Doses**: Added `video` modality badges in `ModelPicker` and `ModelCompare`, full `audio`/`video` round-trip support in `models.yml` and `ModelEditor`, live `preferredModel` auto-return / manual-return recovery banners with countdown ticking, `/dose` dynamic argument completions, and an active composer `/dose` pill with one-click `/dose off`.
  - **Native Media & Diagrams**: Added QuickTime `.mov` / compatible-brand MP4 streaming playback (`fs-video`), native audio & video rendering in `ReadRenderer` and `MessageBubble`, script-safe DOM-sanitized ```` ```svg ```` fenced diagram previews with light-canvas lightbox support, `VibeRenderer` live `completionPercent` & `stage` indicators, and uncapped credit usage display (e.g. Devin ACU) in `UsageWindow`.
  - Updated `compaction.methodOrder` defaults (`handoff` before `snapcompact`), `steeringTarget` default (`steer`), and synchronized all 5 UI locales (`en`, `zh`, `ko`, `ru`, `th`) plus all 4 Core settings schema translations.
- **Remote Native Host Mode & Full Local-to-Remote Bot Migration**:
  - Added **Native Host** remote execution alongside Docker sandboxing so remote macOS/Linux hosts can run bots directly against host apps and tools, with automatic fork `omp` sidecar provisioning (`get_mcp_servers` / `get_plugins` / `get_marketplaces` RPC parity).
  - Added one-click **Local-to-Remote Bot Migration** syncing bots, workspaces (with path rewriting), provider auth/models, MCP auth headers, marketplace plugins, nested skills, and routines, plus resilient non-blocking host switching and default Bot Host port moved to `18780` to avoid common port conflicts.

### Fixed

- **75-Bug Full-Surface Desktop Hardening (Non-Bot)**:
  - Hardened main-process IPC/lifecycle, multi-tab hydration & switch-back races, Settings schema/provider editing, Workspace file editor/CRUD, Terminal PTYs, Scheduler, PR Center, Stats dashboard, and overlay/dialog focus & Escape handling across two full audit-and-expansion passes.
- **20-Round Bot, Remote Host & Upgrade Reliability Pass**:
  - Hardened remote SSH deploy/upgrade flows (Docker/Native backend switching, portable systemd logging, `OS_KERNEL_INIT` unbound variable fix, Docker DNS auto-fallback on Tailscale/stub hosts, `seed-merge-v2` capability negotiation, `extract-workspace` / `apply-seed` supervisor routing, hidden upgrade button when already current), isolated local Plugins/MCP shortcuts on remote/Docker hosts, and aligned Core `rpc-btw` dual-lane concurrency, store locking, and cancellation semantics.

## [1.7.3] - 2026-12-24

### Added

- **OMP Core v19.8.12 Sync & Bot Architecture Overhaul**:
  - Bundled OMP Core `19.8.12` (`6ef4d3d16d0e11ff0d2cea5ee84bf917f240b509`) with full protocol parity.
  - Overhauled Bot UX, multi-bot delegation topology & animated handoffs, self-configuration with escalation guardrails (`configure_self`, `create_bot`), and end-to-end Bot plugin & MCP connector lifecycle management (shared `OmpEcosystemBridge`, full `McpServerWizard` modal reuse, live per-bot connector store, GroupChat connector entry, inline OAuth manual-code submit & `mcp_reauth_cancel`, `activation: "restart-required"` auto-recycle, raw `mcp.json` rollback on in-place `update_mcp`, cross-view Settings MCP refresh, and sanitized container seed `mcp.json`).
- **Inline Tool & Bash Pattern Approval ([#125](https://github.com/nornzach/oh-my-pi-gui/issues/125))**:
  - Added a persisted **Show tool approvals inline in the chat** (`approvalInline`) setting (localized across all 5 languages and included in portable settings export/import) with `InlineApprovalCard` in `ChatStream` sharing `ApprovalBody` (full Bash single/compound pattern rules, session grants, and timeout countdown) so tool prompts stay docked in their conversation without blocking Settings or other tabs.
  - Extended background awaiting-confirmation status dots across `TabBar` and `Sidebar` for tabs paused on inline approvals, inline asks, or plan proposals.
- **Silent Background Switching in Single-Tab Mode ([#130](https://github.com/nornzach/oh-my-pi-gui/issues/130))**:
  - Switching sessions in Single-Tab Mode while the current session is streaming, compacting, queued, or awaiting confirmation now silently keeps the active session running in the background instead of popping an abort dialog; clicking it again from the Sidebar or `⌘P` switches straight back and prunes idle temporary tabs.

### Fixed

- **Instant, Tear-Free Light/Dark Theme Switching ([#138](https://github.com/nornzach/oh-my-pi-gui/issues/138))**:
  - Froze CSS transitions atomically during theme flips (`data-theme-switching`), isolated `watchSystemTheme` out of `App()` to prevent full-tree React re-renders, eliminated redundant inline token churn, retained previous Mermaid SVGs while re-rendering, synced xterm on custom style updates, and updated Electron `win.setBackgroundColor`.
- **Chat Scroll Flash When Returning From Secondary Pages ([#137](https://github.com/nornzach/oh-my-pi-gui/issues/137))**:
  - Kept the conversation wrapper laid out beneath workspace and Bot overlays (`invisible pointer-events-none inert aria-hidden`) with `BrowserPanel` WebView occlusion so Chromium preserves `scrollTop` (both pinned and scrolled-up), and synchronously aligned pinned tail scroll in `ChatStream`'s `useLayoutEffect` before first paint.
- **Settings Reopen Stale-Tab Flash ([#136](https://github.com/nornzach/oh-my-pi-gui/issues/136))**:
  - Replaced post-paint `useEffect` resets with render-time state sync in `SettingsWindow` (preserving cached schema), `InventoryPanel`, `AgentHubWindow`, `ExtensionsPanel`, `ModesPanel`, and `ThemePickerDialog` so reopened panels commit directly on their default tab with zero highlight bounce.
- **Sidebar Navigation Drag-and-Drop Sorting & Drop Feedback ([#135](https://github.com/nornzach/oh-my-pi-gui/issues/135))**:
  - Added midpoint `before`/`after` placement in `pinNavItemId` and `Sidebar`, suppressed no-op adjacent seams, added `contains(relatedTarget)`-guarded `onDragLeave`, and replaced the inset ring with a `2px` accent top/bottom insertion indicator bar.
- **Dark-Mode `<select>` Dropdown Readability ([#134](https://github.com/nornzach/oh-my-pi-gui/issues/134))**:
  - Added global `@layer base` `select`/`option`/`optgroup` theme rules, persisted `root.style.colorScheme`, and styled bare/transparent `<select>` elements in `WorkspaceDialog` and `ArrayChipEditor`.
- **Skill Prompt History & Optimistic Echo Fixes ([#131](https://github.com/nornzach/oh-my-pi-gui/issues/131), [#133](https://github.com/nornzach/oh-my-pi-gui/issues/133))**:
  - Reconciled user-attributed `skill-prompt` rows (including collision-namespaced and secret-masked prompts) against optimistic user echoes in place so subsequent turns never duplicate bubbles.
  - Separated the original user prompt (always readable with independent expand, copy, and `ZoomableImage` attachments) from collapsible `SKILL.md` instructions in `SkillCard`, added legacy/autoload/`bodyRichText` recovery, and included user skill turns in `ConversationNavigator`.
- **ProvidersWindow First-Frame Logout Flash ([#132](https://github.com/nornzach/oh-my-pi-gui/issues/132))**:
  - Cached global `models.yml` custom providers in `useCustomProvidersStore` (synced from `ProviderConfigDialog` load/save/delete) and gated non-OAuth `Logout` buttons and keyless grouping until hydrated.
- **Bot Connector & Escalation Polish**:
  - Kept Bot connector test feedback mounted in-place with elapsed ms, check timestamp, and tool chips while removing heavy marketplace refreshes on read-only probes; prevented bogus `full-auto → full-auto` escalation prompts on Chief `create_bot` while tightening non-desktop `computerEnabled` and inherited `full-auto` pinning guards.

## [1.7.2] - 2026-12-23

### Added

- **In-App Unread Badge Toggle & Scheduled Tasks Badge Isolation ([#127](https://github.com/nornzach/oh-my-pi-gui/issues/127))**:
  - Added a searchable **In-app unread badges** toggle under `Settings → Notifications` (included in portable settings export/import and localized across all 5 languages) to suppress unread indicator dots on both the top-bar Notification Bell and the sidebar **Scheduled Tasks** entry independently of OS desktop notifications.
  - Isolated the sidebar **Scheduled Tasks** unread badge (`useSchedulerUnreadNoticeCount`) so regular session-completion notices no longer light up the Scheduled Tasks icon.
- **OMP Core v19.8.9+ Sync & Upstream Feature Parity**:
  - Bundled OMP Core `19.8.9+` (`adb8063530ee4d12ccfd577e06d47f57d9edef98`), bringing `fireworks-nexus`, `neuralwatt`, `sarvam`, and `ollama-systemone` provider contract support, updated provider brand marks (`sarvam`, `neuralwatt`, `subq`, `devin`), 724 localized settings & options across all 4 non-English schema maps (`zh`, `ru`, `th`, `ko`), and 5-locale UI localization (`en`, `zh`, `ru`, `th`, `ko`).
  - **Live Loop & Todo Streaming**: Wired upstream `todo_updated` and `loop_updated` live RPC events, unified Core `RpcLoopController` / `RpcGoalController`, added declarative `set_loop_mode` reconfiguration, and surfaced `--while` / `--until` loop conditions with inline refusal feedback in `ModesPanel` and `ComposerModes`.
  - **Thinking & Model Controls**: Honored `get_state.thinkingLevels` ceilings and `canTurnThinkingOff` in `ThinkingControl` and collaboration guest commands, added empty-delta live reasoning pulse (`omitThinking` / pre-summary thinking) and structured `thinkingTitles` header/list display in `ThinkingBlock`, and surfaced `modelRoleStorage` (`session` / `project` / `global`) persistence receipts across `ModelRolesWindow`, `DefaultModelSetting`, `ModelPicker`, and `ModelCompare`.
  - **Usage, Live Voice & Inline Asides**: Enhanced `UsageWindow` with Neuralwatt 4-decimal `kwh` formatting, over-100% usage error bars, overdrawn USD debt formatting, and per-grant reset credit breakdowns with confirmation details; added `live.model` selection (`GPT-Live 1.1` / `Grok Voice 3.0`), model descriptions, and Grok voice picker parity in `LiveVoiceDialog`; added collapsible cards and automatic folding of older completed asides in `InlineAsideDock`; streamed progressive provider catalog discovery via `onCatalogLanded`; and kept cached plugins intact by default on `/reload-plugins`.

### Fixed

- **View & Reading Controls Popover Highlight Alignment ([#128](https://github.com/nornzach/oh-my-pi-gui/issues/128))**:
  - Divided `Glide` measurements by ancestor CSS scale transforms, snapped subpixel Blink edge rounding within `1.05px`, and re-measured on `.omp-pop-in` / `.omp-scale-in` `animationend` so active Appearance and Reading Width segmented pills align cleanly as soon as the popover opens.
- **Windows Terminal Spurious Trailing `R` After Git Bash Prompt ([#129](https://github.com/nornzach/oh-my-pi-gui/issues/129))**:
  - Stripped Windows ConPTY's one-shot startup `ESC[6n]` cursor-position query (including chunk-split and leading DEC private-mode prefixes) inside `RpcTerminalHost` before forwarding output to xterm.js while preserving subsequent in-session DSR queries, preventing Git Bash from echoing an unwanted `R` after `$ `.
- **RPC Queue, Goal, Catalog & Settings Hardening**:
  - Wired `dequeue`, `queue_remove`, and `queue_clear` through `promptResults.withdraw()` so removing queued loop prompts restores loop state cleanly; hardened `btw_branch` with session-change lifecycle hooks and `promptResults.abortOpen()`; scoped `guided_goal` async tool rollback by start generation and transcript ID; prevented same-generation stale catalog reads from reverting settled `model_catalog_update` snapshots; deduplicated `"inherit"` in `DefaultModelSetting`; and preserved `innerText` layout line breaks in `quote-selection.ts`.

## [1.7.1] - 2026-12-22

### Added

- **Better Bash Auto-Approval & Visual Pattern Editor ([#125](https://github.com/nornzach/oh-my-pi-gui/issues/125))**:
  - **Save command rules directly from the Bash approval dialog**: Single-command approval prompts now offer allowlist-guided safe pattern suggestions (e.g. `git status *`, `bun test *`, keeping destructive/script-running commands exact-match by default), an editable glob pattern field, and one-click **Always allow** / **Always deny** actions that save directly to `bash.patterns` and resolve the prompt immediately.
  - **Compound Bash command breakdown**: Compound commands (including Core's `&&` approval breakdown and multi-command shell chains) are split per sub-command with Core-authoritative status badges, per-segment pattern inputs, **Skip / Allow / Deny** toggles, an **Allow all unmatched** shortcut, and an optional one-click checkbox to enable `bash.allowCompoundCommands` for `&&` chains.
  - **Visual `bash.patterns` Settings editor**: Replaced the raw JSON textarea for `bash.patterns` with an ordered row editor featuring move up/down priority controls, inline pattern and `Allow` / `Prompt` / `Deny` editing, duplicate detection, inline per-rule `env` allowlist editing, read-only higher-layer (`project` / `overlay` / `runtime`) rule visibility so edits never promote project rules into global operator config, and a **Raw JSON** toggle for power users.
  - Localized all new Bash approval and pattern editor strings across all 5 languages (`en`, `zh`, `ru`, `ko`, `th`).

### Fixed

- **Anthropic Progress Updates (`ThinkingContent.narration`) Render as Assistant Text ([#124](https://github.com/nornzach/oh-my-pi-gui/issues/124))**:
  - Rendered `thinking` blocks flagged `narration: true` as regular assistant Markdown prose instead of collapsible thinking blocks across finalized messages (including when `hideThinkingBlock` is enabled), compact-mode process folding, emoji reaction lifting, transcript copy, Markdown/HTML/PDF export (preserving narration when thinking is excluded), transcript find, conversation search (`⇧⌘F`, with FTS index schema bump), Session Picker search snippets, subagent transcripts, and bot runtimes—without mutating persisted session messages or thinking signatures.
  - Promoted streaming `thinking_end` narration blocks into live assistant text immediately when the signature resolves, while keeping subsequent thinking blocks live and preserving multi-block paragraph separation.

## [1.7.0] - 2026-12-21

### Added

- **Session References & Deep-Link Sharing ([#123](https://github.com/nornzach/oh-my-pi-gui/issues/123))**:
  - Added `session://<id>` and `omp://session/<id>` reference helpers across the Sidebar, Session Picker, Session Info dialog, and Markdown renderer: copy session ID / deep link / file path, insert or drag-and-drop session references straight into the composer, and click inline `session://` chips to jump directly to the referenced session.
- **OMP Core v19.8.6+ Sync & Upstream Parity**:
  - Bundled OMP Core `19.8.6+` (`3ece9f70d4a1baf41d859c4fb57c6786c6c6993a`), bringing `task.capEffortAtParent`, `task.promptCacheFanout`, `providers.deltaTunnel`, `subq` / `subq-systemone` provider contract support, Spotlight condition gating (`spotlightEnabled`), 4-locale settings schema translations (`zh`, `ru`, `th`, `ko`), and 5-locale UI localization (`en`, `zh`, `ru`, `th`, `ko`).
  - Added **Local Handoff** (`handoff.local`) in `HandoffDialog`, **Cache Warming** mode selector (`off` / `streaming` / `idle`) in `SessionInfoDialog`, active **Stop job** controls in `JobsDialog` (including running descendant subagent jobs), subagent thinking-level selectors and quick commands in `AgentPage`, extended-context status indicators, and unified internal URL completion (`local://`, `session://`, `skill://`, `rule://`, `memory://`).
- **Syntax-Highlighted File Editor & Workspace File CRUD**:
  - Upgraded `WorkspaceFileEditor` with CodeMirror language highlighting (JS/TS, Python, Rust, HTML, CSS, JSON, Markdown, SQL, YAML), in-editor Find/Replace (`⌘F` / `Ctrl+F`), line-wrap toggle, and external-change conflict resolution (**Reload** / **Overwrite**).
  - Added workspace file and folder creation, rename, and trash deletion in `FilesPanel` with unsaved-draft protection across relative and absolute tab paths.
- **Native Git Operations & Per-Edit Revert**:
  - Added branch switcher, new-branch creation, stage/unstage/discard per file, commit & amend composer, AI `/commit` shortcut, pull/push sync (with proxy env), and stash push/pop in `RepositoryChanges`.
  - Added one-click **Revert edit** (`git apply -R`) on `EditRenderer` cards for reversible diffs.
- **Automatic Per-Turn Workspace Checkpoints**:
  - Added scoped Git-tree and explicit-file workspace checkpoints captured before each turn, bound to the turn's committed `entryId`, and restorable directly from `BranchPickerDialog` (standalone or alongside rewinding a branch).
- **Floating Quick Launcher (`⇧⌘Space` / `Ctrl+Shift+Space`)**:
  - Added an always-on-top global Quick Launcher scratchpad (via global shortcut, tray menu, and Command Palette) to fire prompts into the active conversation from any desktop app without switching contexts first.
- **PR Center Reviews, Discussions & Merge**:
  - Added PR discussion threads (reviews + comments), **Approve** / **Request changes** / **Comment** review submission, **Squash / Merge / Rebase** controls, and **Review with AI** handoff in `PrDetailPane`.
- **Multi-Format Session Export (HTML / Markdown / JSON / PDF)**:
  - Added `ExportSessionDialog` supporting HTML, Markdown, JSON, and print-ready PDF export with optional Thinking and Tool Output filters.
- **Prompt Templates Studio & Productivity Upgrades**:
  - Added visual Prompt Template CRUD (user & project scopes, preserving custom YAML frontmatter), template preview, and interactive `{{var}}` / `$1` / `$@` variable fill forms in `InventoryPanel`.
  - Added terminal search (`⌘F` / `Ctrl+F`), **Quote to Chat**, clear buffer, and font zoom controls in `TerminalPanel`.
  - Added inline Todo add/delete, progress bar, and cross-phase drag-and-drop in `TodoDockCard`; transcript entry bookmarks (`entry-labels`) synced via `set_entry_label`; sidebar custom session tags & quick filter; configurable session/daily spend and low-quota alerts; and a unified Notification Center in `NotificationBell`.

### Fixed

- **Core RPC Collaboration & Plan Mode Hardening**:
  - Enforced `session.setCollabReplica` for RPC collaboration guests, guarded `/plan` slash commands and `set_plan_mode` / `plan_approval` / model presets / OAuth account pinning for guests, synchronized guest `cycle_model` `thinkingLevel` from host replies, and reconciled `RpcPlanApprovalController` across `new_session`, `switch_session`, `navigate_tree`, `switch_leaf`, and `handoff` without mutating collab replica journals.
- **Desktop Security, Filesystem & State Hardening**:
  - Hardened workspace checkpoints to isolate monorepo subdirectories, preserve pre-existing large untracked files (>2 MiB) on restore, and handle tracked-but-ignored files and glob-character paths (e.g. `[id]`).
  - Blocked symlink traversal escapes across `workspace-file-editor`, `workspace-fs-crud`, `prompt-templates`, and `gitDiscard` (including `.GIT/config` and symlinks pointing into `.git`).
  - Fixed global shortcut conflict canonicalization between `window.toggle` and Quick Launcher, cold-start Quick Launcher tab reconciliation and listener leaks, PDF export partition reuse and CSP `<head>` injection, and sequence-safe entry-label rollbacks.

## [1.6.3] - 2026-12-18

### Added

- **Model Picker Recent Models, Role Badges & Default Model Shortcut ([#122](https://github.com/nornzach/oh-my-pi-gui/issues/122))**:
  - Added a top **Recent** section and `@role` quick-role search (`get_model_picker` RPC with localStorage fallback) in `ModelPicker`, displaying role badges (`default`, `smol`, `slow`, `plan`, etc.) inline on model rows.
  - Added one-click **Set as default model** star actions and a cross-platform `Alt+D` / `⌥D` keyboard shortcut (handling macOS `Option+D` composed keys cleanly) with footer shortcut hints.
- **OMP Core v19.8.1+ Sync (`steeringTarget: aside`, `omp pass`, Audio Input & `/wrapped`)**:
  - Bundled OMP Core `19.8.1+` (`2b6c6d390acec98f02d5c2cd4097068c6422e509`), including 4-locale settings schema coverage (`zh`, `ru`, `th`, `ko`) and 5-locale UI localization (`en`, `zh`, `ru`, `th`, `ko`).
  - **Mid-Run Aside Conversations (`steeringTarget: aside`)**: Added a live streaming **`Steer ↔ Aside`** toggle pill in the composer bar, `/aside [on|off|aside|steer]` (and `/steering-target` alias) command/palette support, an anchored `InlineAsideDock` above the composer with `<inject>` preview, **Copy**, and **Open in Side Questions (`/btw`)** actions, dedicated `btw → main` transcript cards, and background-tab `btwFrame` persistence so aside cards and unjudged restores never drop when switching tabs.
  - **End-to-End WAV/MP3 Inline Audio Attachments**: Added file-picker, drag-and-drop, and clipboard paste support for WAV/MP3 clips (20 MiB per file / 24 MiB aggregate budget), CSP-safe revocable `blob:` `<audio controls>` preview cards in the composer, Audio capability badges in `ModelPicker` and `ModelCompare`, and full audio preservation across `prompt`/`steer`/`follow_up`/`abort_and_prompt`, inline Edit & Resend, Retry, `Alt+Up` dequeue, Stop & Restore Queue, yield-queue (`->`/`=>`), and prompt-refusal recovery.
  - **`omp pass` / Stencil Integration**: Pinned Stencil first among unauthenticated login providers, surfaced `subscriptionPlan` badges and clickable `N resets available` buttons in `UsageWindow`, added `(included)` pricing indicators with struck-through list prices across `ModelPicker`, `ModelCompare`, `ModelFrontierChart`, `TitleBar`, `TokenMeterPopover`, and `UsageWindow`, and added Stencil `ultrafast` service-tier support.
  - **`/wrapped` Command**: Added `/wrapped` to the slash menu and Command Palette to launch `omp wrapped` (including interactive animated GIF export) in the tab terminal.

### Fixed

- **RPC Transport & Sidecar Hardening**:
  - Added strict server-side `sanitizeRpcAudios` validation (stripping untrusted `sourcePath` and enforcing count/size limits), 64 MiB pre-send fail-fast framing in Electron main (`rpc_payload_too_large` instead of 8s `rpc_delivery_unknown` stalls), extended 30s timeouts for audio prompts, and cleanup guards around `RpcClient.fire()` in `LocalBotRuntime` and `SchedulerRunner`.
  - Fixed `RpcBtwController` multi-turn follow-up cancellation to patch the latest turn without corrupting Turn 0 or leaking `BtwHistoryStore` locks, prevented background-tab `btwFrame` leakage before runtime mount, and ensured chat-tab `steeringTarget: aside` controls and `/wrapped` availability stay consistent.

## [1.6.2] - 2026-12-17

### Added

- **Conversation Search Refinements ([#121](https://github.com/nornzach/oh-my-pi-gui/issues/121))**:
  - Added **Match case** (`Aa`), **Use regular expression** (`.*`), and **Sort oldest first / newest first** toggles to the conversation search dialog (`⇧⌘F`), persisted across sessions and localized across all 5 languages (`en`, `zh`, `ru`, `th`, `ko`).
  - Added inline regular expression syntax validation (with clean error messages instead of generic search failures), multiline anchor support, Unicode/UTF-16 surrogate-safe snippet highlighting, wall-time scan budget guards with a partial-results footer indicator, and metadata-first SQLite streaming to keep the main process responsive.
- **Session Picker Full-Text Match Snippets ([#121](https://github.com/nornzach/oh-my-pi-gui/issues/121))**:
  - Displayed one-line highlighted match snippets underneath full-content-matched rows in the Session Picker (backed by the conversation index with bounded JSONL fallback covering tool output, `toolCall` arguments, and `title_change` entries).
- **OMP Core v19.7.1+ Sync**:
  - Bundled OMP Core `19.7.1+` (`2cd01a82e2193911b173e12fc5cb876ff016b16c`), bringing built-in pure-Rust PDF page rendering (`hayro`), `xiaomi-tts` provider contract support, custom live-voice endpoint control actions, batch subagent `wake: "all"`, models catalog ETag caching, and `SelectUiRequest` `toolCallId`/`parentToolCallId` protocol typing.

### Fixed

- **Clickable `esc` Close Chips ([#121](https://github.com/nornzach/oh-my-pi-gui/issues/121))**:
  - Made the header `esc` chip an interactive button across `SessionPickerDialog`, `ConversationSearchDialog`, `BranchPickerDialog`, and `CommandPalette` (backing out of submenus with proper `Back` labeling and focus restoration in `CommandPalette`).
- **Search & Picker Dialog Stability & Accessibility**:
  - Prevented stale in-flight full-text search responses from polluting the Session Picker when backspacing below 2 characters, switching scope, or editing queries during the debounce window.
  - Hardened `ConversationSearchDialog` keyboard Tab trapping (including multi-folder `<select>`), responsive header wrapping for narrow viewports and longer locales, and toggle button accessibility.

## [1.6.1] - 2026-12-16

### Added

- **Hardware Acceleration Status & One-Click Recovery ([#119](https://github.com/nornzach/oh-my-pi-gui/issues/119))**:
  - Added a searchable **Hardware acceleration** status row under `Settings → General` (localized across `en`, `zh`, `ru`, `th`, `ko`) showing whether GPU compositing or software rendering is active, with a one-click **Re-enable & restart** action when fallback mode is active.

### Fixed

- **Prevent Windows Shutdown from Permanently Disabling Hardware Acceleration ([#119](https://github.com/nornzach/oh-my-pi-gui/issues/119))**:
  - Ignored OS shutdown/logoff process exits (`reason: "killed"`, `clean-exit`, and Windows `DBG_TERMINATE_PROCESS` `0x40010004`) in both GPU fallback and renderer crash recovery, and hooked `session-end` (Windows), `powerMonitor("shutdown")` (macOS/Linux), and `will-quit` so OS shutdown approves teardown cleanly without writing markers or popping crash modals.
  - Added automatic self-healing for existing false-positive shutdown markers, corrupt markers, and 7-day expired markers on startup so previously affected users recover hardware acceleration automatically upon updating.
  - Changed single real GPU crashes to a temporary one-launch fallback (`active: false` on recovery boot, auto-cleared after 30s of healthy GPU operation on the next launch), staying sticky only after 3 consecutive crashes, and prevented `--enable-gpu` relaunch loops and second-instance marker mutations.
- **Eliminate High CPU Usage While Agents Work & In Background Windows ([#120](https://github.com/nornzach/oh-my-pi-gui/issues/120))**:
  - Replaced main-thread repainting `@property --omp-loading-angle` and `background-position` shimmer animations across `.omp-working-dot`, `.omp-signal-light--active`, `.omp-loading-mark`, `.omp-composer-box[data-working="true"]`, `.omp-shimmer-text`, `.omp-thinking-shimmer`, and `.omp-skeleton` with pure GPU-compositor `transform` / `opacity` animations.
  - Replaced the per-frame `backdrop-filter: blur(3px)` edge strip over live-streaming transcripts with a pure gradient fade, disabled remaining blurs under software rendering (`data-software-rendering="true"`), and paused all CSS animations (including Tailwind `.animate-spin` / `.animate-pulse`) whenever the window is hidden or minimized (`data-window-hidden="true"`).
  - Eliminated hot-path renderer CPU churn and forced reflows: made session `eventVersion` non-reactive (preventing ~1,800/s subscriber evaluations during streaming), consolidated all `useSessionList` callers onto a shared visibility-aware cache, isolated `TitleBar` / `TabBar` / `StreamingRows` / `DiffPanel` / `TokenMeter` subscriptions, skipped streaming partial-path disk probes and duplicate `CodeBlock` highlighting, gated `BrowserPanel`'s `MutationObserver` and cached `Glide` geometry, coalesced auto-scrolls into `rAF`, paused shared `useNowTick`/`useMinuteTick` and polling intervals while hidden, and restricted `useGitStatus` polling to active visible streaming turns.
  - Reduced main-process background IO/IPC overhead: eliminated `LogWatcher` idle-file `stat` loops and ring-buffer clones, removed `SessionIndex` 100ms `awaitWriteFinish` polling in favor of trailing debounce + visible-window broadcasts, batched local-bot `text_delta` frames, debounced `persistTabLayouts` (flushing before close), deduplicated concurrent login-shell probes, and silenced idle 30s SQLite heartbeats in `Scheduler` when no tasks are active.

## [1.6.0] - 2026-12-16

### Added

- **Core v19.7.0+ Upgrade & Full Upstream Capability Parity**:
  - Bundled OMP Core 19.7.0+ (`8cca0ef2a1e1beb878109453f5ea996c644d92d0`) with 5-locale (`en`, `zh`, `ru`, `th`, `ko`) UI localization and 4-locale (`zh`, `ru`, `th`, `ko`) Core settings schema coverage across all 710 bundled settings and options.
  - **`/reload` Command (`keep` & `tree` modes)**: Replaced `/reload-plugins` with `/reload` (`reload now`, `reload keep`, `reload tree`, `/reload keep tree`, and `/refresh` / `/reload-plugins` aliases) with serialized head-fold reporting, agent discovery refresh, subagent reload summaries, and automatic fallback to `reload_plugins` on older sidecars.
  - **Live Voice (`/live`) Parity**: Added pre-call microphone/speaker selectors, echo cancellation, noise suppression, and auto-gain toggles persisted via `set_setting`, account-default voice support, automatic transcript hydration on call end, and dedicated `live-transcript` and `live-delegation` chat cards.
  - **Friendly Provider Labels**: Surfaced human-friendly catalog provider names (`Amazon Bedrock`, `SingularityAPI Lanes`, etc.) across `ModelPicker` (group headers + search) and `ProviderConfigDialog` / `ProviderConfigRow`.
  - **Expired `wait` Folding & Subagent Click-Through**: Folded consecutive expired waits without absorbing subsequent `async-notify` frames, styled expired waits neutrally with strikethrough, and enabled clicking subagent job/agent rows (resolving `agentUrlId`) to jump directly to the subagent view.
  - **SVG Drawing Previews**: Rendered complete `.svg` reads (≤256 KiB) as safe `<img>` previews over a light canvas with a one-click toggle to raw XML source and automatic source fallback on decode errors.
  - **Batched File-Changes Summary Card**: Automatically collapsed `bash` / `eval` edits touching 10 or more files into an expandable summary card displaying total files, common directory prefix, and aggregate `+added / -removed` counts.
  - **`/btw` Steer & Copy Conversation**: Added **Steer with this** (`btw_steer`, synced across dialog and drawer via `BtwStore`, with multi-turn support and deferred-extension/session-switch guards) and **Copy conversation** for multi-turn side questions.
  - **Ask Form Unchosen Option Notes**: Displayed `unchosen` notes keyed by Core's `name` field with a muted badge and preserved multiline formatting.
  - **Markdown Commit SHA & Protocol Chips**: Styled standard git commit hashes (click-to-copy full SHA) and `agent://` / `proc://` URIs as inline chips, with clickable `agent://` chips jumping directly to known subagents.
  - **Extension Select Dialog Icons**: Mapped Core's symbolic `optionDetails.icon` identifiers to Lucide icons in `SelectDialog`.
- **Auto-Fold Long Session Lists per Section ([#117](https://github.com/nornzach/oh-my-pi-gui/pull/117))**:
  - Automatically folded long project session lists per sidebar section with a clean expand/collapse toggle while keeping active, selected, or inline-editing overflow sessions visible.
- **Hands-Free Automated Desktop Release Pipeline**:
  - Added tag-triggered cross-platform GitHub Actions release orchestration (`.github/workflows/release.yml`) with SHA-256 verified cross-tag native addon caching, automated 17-asset + 3-feed verification, and safe atomic promotion to `latest`.

### Fixed

- **Settings Schema Controls**: Allowed clearing string dropdowns back to `""` / `undefined` (avoiding phantom reset buttons on default audio devices) and enabled preset dropdown selection for numeric choice settings (`images.evictionStep`).
- **Native Audio Device Enumeration**: Made input and output audio device probing fail independently so a single-direction host error does not blank both device lists.

## [1.5.0] - 2026-12-14

### Added

- **Core v19.6.1 Upgrade & Upstream Capability Integration**:
  - Bundled OMP Core 19.6.1 (`ae2b0a8fe526e87a827e28f673e3241446740c01`) with full 5-locale (`en`, `zh`, `ru`, `th`, `ko`) UI translations and 4-locale (`zh`, `ru`, `th`, `ko`) Core settings schema coverage across all 448 UI settings.
  - **Precise Mode (`/precise`)**: Added toggle in Composer Modes, Modes Panel, and slash commands with Core RPC mutual exclusion across Plan, Goal, Vibe, and Loop modes.
  - **Extension Search-Select Dialog (`SearchSelectDialog`)**: Added searchable, paginated extension picker UI backed by non-blocking background `search_select_query` RPC with IME composition safety.
  - **Model Presets & Sampling Controls**: Added model preset apply/save/delete flows in Model Roles & Default Model settings, plus per-model sampling controls and provider concurrency limit editors.
  - **Rich Markdown Directives & Diff Blocks**: Added support for `:::tab`, `:::column`, `:::card`, `:::steps`, `:::stats`, `:::tree`, and diff fence directives with safe streaming segmentation and source-path preservation.
  - **Folded Wait Runs, `/tan` Dispatch Cards & Video Read Renderer**: Consecutive `wait` tool calls fold into compact summaries with elapsed time and count badges; `/tan` dispatches render dedicated status cards; video reads render playable previews with accurate timestamps.
  - **`/btw` Image Attachments & Approval Grant Options**: Supported validated image attachments in `/btw` dialogs and branch forwarding, and surfaced scoped approval grant options in `ApprovalDialog`.
  - **`@chat:` Mention Scope**: Aligned composer `@` mention namespaces with Core's 7 active namespaces, replacing obsolete scopes and adding `@chat:`.
- **Middle-Click to Close Tabs ([#116](https://github.com/nornzach/oh-my-pi-gui/pull/116), closes [#115](https://github.com/nornzach/oh-my-pi-gui/issues/115), thanks [@Richeir](https://github.com/Richeir))**:
  - Middle-clicking session tabs in `TabBar` reuses the exact close flow (immediate close when idle, inline confirm when running, worktree cleanup prompt when bound to a worktree, guarded at the single-tab floor) and prevents Chromium's middle-click autoscroll cursor.
  - Middle-clicking workspace file tabs in `FileTabStrip` triggers the same unsaved-draft-aware close flow (guarded while saving).

### Fixed

- **Closing the Last Tab Resets to a Blank Tab ([#112](https://github.com/nornzach/oh-my-pi-gui/issues/112))**:
  - Closing the single remaining tab via `⌘W` / `File → Close Tab` resets to a fresh blank tab instead of quitting the app (explicit window close stays on `⇧⌘W` / window close button), with an in-flight lock preventing duplicate blank tabs and full state cleanup across session, composer, modes, and `/btw`.
- **Bot Host & Local Bot Reliability Hardening ([#114](https://github.com/nornzach/oh-my-pi-gui/issues/114))**:
  - Hardened transient retry backoff, process/IPC error recovery, supervisor reconnection, and runtime lifecycle handling across `bot-host`, `local-bot`, and bot chat panels.
- **Multi-Tab, Streaming & Tool Renderer Fixes**:
  - Fixed stale config snapshot races across tabs, `ProviderLimitsEditor` Escape-on-blur commits, `TaskRenderer` stale partial details masking errors, `VideoReadRenderer` timestamp rounding carry, and `UsageRow` local override/cost formatting edge cases.

## [1.4.4] - 2026-12-12

### Added

- **Close Window to System Tray ([#111](https://github.com/nornzach/oh-my-pi-gui/issues/111))**:
  - Added a **Close window to system tray** toggle under `Settings → General` on Windows and Linux (included in settings backup & transfer and localized across all 5 languages).
  - Closing the last visible window hides it to the system tray instead of quitting; clicking the tray icon, tray **Show / Hide**, global window toggle, deep links, or relaunching the app restores hidden/minimized windows cleanly.
  - Added `File → Quit` on Windows and Linux, guarded `autoUpdater.quitAndInstall()` with the active-work and unsaved-drafts confirmation prompts, and prevented minimized/hidden quit events from overwriting saved window bounds.

### Fixed

- **macOS 26+ Daemon Local Network TCC After App Upgrades ([#109](https://github.com/nornzach/oh-my-pi-gui/issues/109))**:
  - Switched macOS daemon upgrades from in-place `execve` to exit-and-respawn (with parallel unit shutdown and automatic retirement of pre-fix in-place resumed daemons), so upgraded apps always spawn a fresh daemon PID inheriting the new bundle's Local Network TCC responsibility chain.
  - Bundled OMP Core 19.4.11 + daemon/RPC fixes (`5320c1979b9a454e812c31b2fca79c0c16e26227`).
- **Large-Session Background Tab Switching Performance ([#110](https://github.com/nornzach/oh-my-pi-gui/issues/110))**:
  - Added a revision-stamped Core transcript projection cache (`sessionId`, entries reference, length, `leafId`, `bodyRevision`) and self-describing incremental `get_transcript_page` delta fetching (`afterEntryId`, `expectedSessionId`, `expectedBodyRevision`).
  - Switching back to a background tab now fetches only new committed entries instead of re-fetching the entire transcript, skips redundant store/tool/todo re-hydration when unchanged, and allows paging during streaming and async compaction without falling back to monolithic `get_transcript`.

## [1.4.3] - 2026-12-10

### Added

- **Core v19.4.11 Upgrade**:
  - Bundled OMP Core 19.4.11 (`4673ea2b6468d5fdb194aeb87f26056a63573d88`) with 5-locale (`en`, `zh`, `ru`, `th`, `ko`) coverage across all 699 bundled settings and options.
  - Added the **Spotlight** and **Smolscan** compaction methods to the context strategy menu, compaction summaries, and the status row.
  - The chat says when a run is waiting for its advisors to finish reviewing, with their names and the elapsed time.
  - Idle compactions appear in the conversation as one row with the method and the context size before and after.

### Changed

- Bash commands and eval cells that run longer than 60 seconds always move to the background. Core removed the settings for this: Async Execution, Bash Auto-Background, and Eval Auto-Background.
- Bash and eval cards list at most 32 changed files per call and count the rest.

### Fixed

- Choosing a result in Settings search scrolls to that setting instead of back to the top of its page.
- **Wait Idle Timeout** and **Live Voice** in Settings are picked from their list of choices instead of typed.
- Scrolling back down to a fast-streaming reply follows it again.
- `/tan` shows its background agent's progress.
- `omp://` links work when they start the app ([#106](https://github.com/nornzach/oh-my-pi-gui/issues/106)).
- A session of another project opens in a new tab from `omp://` links, the ⌘P picker, and Memory sources instead of not opening.

## [1.4.2] - 2026-12-08

### Added

- **Korean Interface Localization ([#107](https://github.com/nornzach/oh-my-pi-gui/pull/107), thanks [@Miibaru](https://github.com/Miibaru))**:
  - Added full Korean (`ko`) desktop UI localization, Core settings schema translations, native menu labels, Korean CJK font fallback (`Apple SD Gothic Neo`, `Malgun Gothic`), and dynamic language validation in settings transfer.
- **Core v19.4.9 Upgrade & Upstream Feature Compatibility**:
  - Bundled OMP Core 19.4.9 (`151816b9ffce30ee9f34c10abd5dcb5b52ae10a4`) with 5-locale (`en`, `zh`, `ru`, `th`, `ko`) coverage across all 695 bundled settings and options.
  - Wired `input.continueShortcuts` and the RPC `resume` command in the composer so configured continue shortcuts (default `.` / `c`) resume the agent without sending a literal message when submitted alone without attachments.
  - Added `extension` async job labels and live `completionPercent` progress indicators in `/jobs`.
  - Handled `Usage.tokensMissing` in per-turn usage rows and surfaced `SessionStats.tokensMissingCalls` in `Session Info`.
- **Deep Link Message Anchors ([#106](https://github.com/nornzach/oh-my-pi-gui/issues/106))**:
  - Supported `omp://session/<id>?message=<entry-id>` deep links across cold launches, active windows, and cross-window session owner handoffs to scroll to and highlight the target transcript entry without changing chat mode.

### Fixed

- **Subagent Naming & `Untitled` Sidebar Rows ([#105](https://github.com/nornzach/oh-my-pi-gui/issues/105))**:
  - Extended subagent transcript head scanning up to 1 MB when large `session_init` prompts exceed 32 KB, added `session_init` task and `title_change` fallbacks, and displayed distinct short subagent handles ahead of verbose summaries consistently for both live and on-disk rows.
- **Sidebar Hover Signal-Dot Alignment**:
  - Moved `.omp-signal-light` into `@layer components` and vertically centered session row icons so Tailwind `group-hover:hidden` hides the pulsing running dot cleanly instead of overlapping the expand chevron.
- **Windows Native Build Parity & Sidecar Crash Visibility ([#108](https://github.com/nornzach/oh-my-pi-gui/issues/108))**:
  - Switched Windows release CI to cross-build `pi_natives.win32-x64.node` via the canonical Bazel `win32-x64` pipeline on Ubuntu 22.04 instead of a separate Windows Cargo `ci` build.
  - Surfaced a 10-second warning toast with the exit reason and `~/.omp/logs/` path whenever the bundled sidecar recovers from an unexpected crash.

## [1.4.1] - 2026-12-07

### Added

- **Single-JSON Settings Export & Cross-Platform Import (#104)**:
  - Added **Settings Backup & Transfer** under `Settings → General` with Export / Import modals and 4-locale coverage (`en`, `zh`, `ru`, `th`).
  - Exports GUI preferences, keyboard shortcuts, custom GUI themes, Core global `config.yml` overrides, credentials & custom providers (unsealed `agent.db` credentials, `models.yml`, secret Core settings — default-checked with a plaintext-credentials warning and `0o600` atomic file permissions), and local environment config (`mcp.json`, `ssh.json`, workspaces, launch profiles, trusted plugin catalogs, macOS `configEditor`).
  - Import preview detects cross-platform transfers (e.g., macOS ↔ Windows ↔ Linux), automatically converts home-relative paths and `⌘` ↔ `Ctrl` shortcuts where possible, validates numeric/schema bounds and shortcut conflicts, skips unsupported or missing entries, and presents a detailed summary modal of imported, converted, skipped (with exact reasons), and warning items.
- **Inline Chat Message Editing (#103)**:
  - Clicking **Edit** on a user message bubble now opens an inline editor with **Cancel** (`Esc`) and **Send** (`Enter` / `Shift+Enter`, ignoring `Alt+Enter`) buttons instead of immediately forking or moving text to the bottom composer.
  - Branching/forking happens only when you submit the edited message, preserving attached images and keeping edits intact if branching fails.
- **Sidebar Session Model Badge Toggle (#102)**:
  - Added a **Show model badge on sessions** toggle under `Settings → General` (enabled by default), allowing users to hide model badges in the sidebar session list for extra title space while restoring fork-trigger badges when hidden.

### Fixed

- **Sequential Task Steps Subagent Naming (#105)**: Stopped subagent sidebar rows, graph cards, and headers from displaying bare sequential-step scaffolding (`Step 1`, `Step 1 of N`, or `Complete assignment thoroughly:`), falling back to actual task content or the assigned subagent handle.
- **Branch Draft Preservation (#103)**: Fixed a race where an in-place `replaceTabRuntime()` triggered by `branch` cleared the restored draft/images in the composer, and prevented duplicate image insertion on prompt-failure fallback.

## [1.4.0] - 2026-12-06

### Added

- **Core v19.4.4 upgrade & 4-locale parity**: Bundled OMP Core 19.4.4 (`731cbae481f220f2e768daa5e926694054f208ec`) with full English, Chinese, Russian, and Thai coverage across all 691 settings and options.
- **Native Secrets UX & `/secrets` manager**:
  - Dedicated `/secrets` dialog to view, add (Saved in OS keychain / `agent.db` or Session-only), overwrite with confirmation, insert `@s:<name>` mentions, and delete secrets without ever returning raw secret values over RPC.
  - Real-time paste-secret detection banner above the composer (including collapsed multi-line pastes and large paste menu insertions) with 1-click **Hide for session** or **Save as `@s:<name>`** redaction and automatic name-collision suffixing.
  - `@s:` Secrets scope pill in composer `@` mentions with atomic backspace and `/secrets` + credential scrubbing from persisted prompt history.
- **Typed Wire-Reference Chips (`$$IMGn$$`, `$$VIDn$$`, `$$ATTn$$`, `$$MDLn$$`, `$$SECn$$`)**: Render Core wire references inline in Markdown as interactive compact chips with metadata tooltips and click-to-preview for images/videos, without affecting KaTeX math or code blocks.
- **Rewind / Edit / Retry Session Family Folding**: Automatically promote the newest automatic rewind/edit/retry continuation to the visible family head in the sidebar and `/resume` picker, fold superseded turns behind a collapsible history counter (respecting manual `/fork` boundaries), and display fork-trigger badges.
- **Session Info Runtime Controls (`/sampling`, Slow Mode & Account Pinning)**:
  - Edit session-only `temperature`, `top_p`, and `top_k` sampling overrides directly in `Session Info` with override indicators and one-click reset.
  - Toggle `/slow` mode and pin/unpin the session's provider OAuth account directly from `Session Info` or the Command Palette (`/session unpin`).
- **Model Picker Speed Tiers & Model Comparison Frontier Chart**:
  - Support `:fast` / `:std` / `:ultra` / `:slow` query suffixes and inline speed-tier pills in `ModelPicker`, highlighting the active speed tier on the current model.
  - Added a **Frontier** scatter chart view (3:1 blended price on log scale vs intelligence score with upper-left Pareto frontier line) in Model Comparison with live theme switching and click-to-switch model actions.
- **Provider Engine Type, Image Budget & MCP Target Platforms**:
  - Configure provider serving engine/gateway `type`, tri-state model `compat.supportsNoneToolChoice`, and root `fallbackImageCountBudget` (`Default` / `Custom` / `Off`) in Provider Configuration (`models.yml`).
  - Configure optional OS `platforms` filters (`macOS`, `Linux`, `Windows`) in the MCP Server Wizard and show incompatible-OS servers clearly in the MCP card list.
- **Configurable Quota Refresh Cadence (`usage.refreshInterval`)**: Respect `30s`, `1m`, `5m`, and `off` settings in background quota polling (zero background requests when set to `off`, with explicit Refresh forcing live reads).
- **omp Bots Resilience, Timeline & Grok-Inspired UX Polish**:
  - Multi-layer automatic retry with exponential backoff across local, remote, group, and delegated worker runs, preserving retry metadata and cancelling cleanly on human takeover.
  - Unread message indicators, active-run timeline cues, desktop notifications, refined Bot team roster hover actions, unified bot auto-approval handling, and terminal secret masking.

### Fixed

- Fixed large/collapsed paste secret redaction to redact inside in-memory paste blobs as well as plain draft text, preventing raw PEM keys or `.env` blocks from leaking on submit.
- Fixed `listedSessions` to clear `branchOf` on promoted rewind heads so `buildSessionTree` never forms parent-child cycles, and stopped automatic promotion at manual `/fork` boundaries.
- Fixed `useQuotaPolling` to wait for display-settings hydration before initial polling so `usage.refreshInterval: "off"` never triggers a startup fetch, and added sequence guards against stale overwrites.
- Fixed `setFallbackImageCountBudget(null)` on missing or empty `models.yml` files, preserved hand-written endpoint `type` aliases on edit, and eliminated `node="[object Object]"` attribute leaks on Markdown/KaTeX `<span>` elements.
- Fixed `ModelPicker` `:std` mode to clear both fast and slow tiers, hardened ARIA combobox/listbox focus handling in `ModelPicker` and `SessionPickerDialog`, and aligned Core `SEC<N>` wire reference numbers with actual `SecretWireNumbers` projections.

## [1.3.1] - 2026-12-04

### Added

- **Default Model selector in Settings & `/models` command** ([#101](https://github.com/nornzach/oh-my-pi-gui/issues/101)): Choose the global default model (`modelRoles.default`) and optional default thinking level directly from `Settings → Model`, with a quick link to full Model Roles; typing `/models` in the composer now ranks exact slash command matches first and opens Model Roles directly while keeping `/model` for quick model switching.
- **Per-session Context Strategy & composer quick controls** ([#99](https://github.com/nornzach/oh-my-pi-gui/issues/99)): Changing context condensing/compaction options from the Context Strategy bar (strategy, auto-compact, threshold, keep-recent, promotion) or quick toggles in the composer (`ComposerModes`) and Command Palette (`/auto-compact`, `/auto-retry`, `/advisor`, `/computer`) now applies only to the active session (`runtime` scope) without altering global defaults, with a session-override indicator and one-click reset to global defaults.
- **Docker Bot Host overhaul & Remote Host parity**:
  - Auto-bootstrap a default primary orchestrator (`Chief`) with orchestration tools on newly connected remote Bot Hosts so remote hosts match local host behavior out of the box.
  - Persist connected remote Bot Hosts in a multi-host saved server library for one-click reconnect and management.
  - Seed active unsealed model credentials and custom provider definitions (`agent.db`, `models.yml`, and legacy `auth.json`) into both local Docker and SSH-deployed remote Bot containers, plus preflight checks (Docker, network, permissions), headless profile support, container lifecycle/stats controls, inline OMP connectors, and Tailscale one-click deploy.

### Changed

- **Eliminated macOS Keychain password prompts on ad-hoc builds**: Replaced `safeStorage` Keychain prompts for Bot Host tokens with an owner-only (`0600`) AES-256-GCM key file and `--use-mock-keychain`, surfacing a one-click re-pair flow for legacy Keychain-encrypted entries.
- Updated the desktop app icon to the new B-White mark and added native slash command interception for common GUI commands and aliases (`/models`, `/roles`, `/config`, `/theme`, `/keybindings`, `/hooks`, `/modes`, `/search`, `/bots`, `/prs`, `/logs`, `/schedule`).

### Fixed

- **Forked & child session recency and status** ([#94](https://github.com/nornzach/oh-my-pi-gui/issues/94)): Opening forked or child sessions no longer jumps them to `now` in the sidebar or Conversation Search. Fixed hyphenated `eval-state-context` filtering, ignored non-message bookkeeping entries (`label`, `title_change`, `model_change`, `thinking_level_change`, `compaction`) when deriving session status and timestamps, preserved untouched fork header timestamps (including `birthtimeMs === 0` on Linux and >32 KB headers), preferred earlier message timestamps on synthetic abort recovery entries, and stabilized subagent deduplication by parent creation time.
- **Remote Bot Host reliability**: Fixed a legacy supervisor DNS conflict causing `401 Unauthorized` on fresh remote pairings, displayed the live pairing code for connected remote hosts, and fixed an unhandled rejection crash when disconnecting from a remote Bot Host.
- **Settings & composer polish**: Fixed split-pane live config updates for runtime overrides, cleared chat system prompt drafts on session switch, fixed `methodOrder: []` compaction handling, enabled multi-word Settings search tokenization, and fixed `/git` submenu execution from composer completion.

## [1.3.0] - 2026-12-03

### Added

- **omp Bots workspace**: Added local Zero-Docker, local Docker, and Remote Host (SSH + Cloudflare Tunnel/TLS) Bot workspaces with multi-bot team collaboration, group chats (`@mentions`, shared activity & approvals), natural-language routines with confirmation cards, desktop takeover & VNC watch/control, terminal, clipboard, workspace files, and per-bot Capabilities & Safety controls (Semantic Act, host desktop control, takeover policy, cross-instance Agent Mesh, and approval timeout).
- **Scheduled prompts (`/schedule`)**: Schedule prompts directly from the composer popover or `/schedule` commands with preset times, live countdown strip, and one-click cancellation.
- **Swipe Deck & declinable forms**: Interactive yes/no/skip card decks (`<booldeck>`) with keyboard navigation, undo, draft persistence, `mermaid` blocks, and Decline support.
- **Per-session Tool Approval** ([#99](https://github.com/nornzach/oh-my-pi-gui/issues/99)): Changing approval mode from the composer applies only to the current session without modifying global defaults, with a session-override indicator and one-click reset to global default.
- **Provider grouping & brand marks**: Group multi-method vendor login flows in Providers with brand monograms, shared-credential deduplication, and revocation warning feedback.
- **Richer transcript & session cues**: Display reasoning duration on thinking blocks, compaction count (`×N`) in context usage, inline diff cards for Bash/Eval file changes, dedicated slash-command output cards, last-used model badges in the sidebar & session picker, skill provenance/origin with Forget for auto-learned skills, and quick slash commands (`/tools`, `/context`, `/stats`, `/fast`) on child agent pages.
- Added a searchable Tools hub with pinned and recent features, plus direct entry points for collaboration, voice, statistics, model comparison, benchmarking, review, annotation, SSH, and workspace management.
- Expand, edit, or remove folded long pastes from a compact tray above the composer ([#98](https://github.com/nornzach/oh-my-pi-gui/issues/98)).

### Changed

- Updated the bundled omp Core to 19.4.1 (`6b5d0c7cdc47251a0a76ccf0e7c5bf066e3954a4`) with full 4-locale coverage across all 670 bundled settings.
- Unified native addon release builds (`linux-x64`, `darwin-arm64`, `darwin-x64`, `win32-x64`) while enforcing the `GLIBC_2.17` ABI gate on Linux x64 ([#96](https://github.com/nornzach/oh-my-pi-gui/issues/96)).

### Fixed

- Paused and budget-limited goals now remain visible in the Goal dock bar and `Modes → Goal` tab so they can be resumed or dropped from the GUI ([#100](https://github.com/nornzach/oh-my-pi-gui/issues/100)).
- Tool approval, confirmation, and selection dialogs focus the dialog panel instead of auto-focusing Approve or option 0, preventing Spacebar from blindly approving or dismissing prompts while typing; also fixed `always-ask-cached` Approve Once matching ([#99](https://github.com/nornzach/oh-my-pi-gui/issues/99)).
- Renamed or missing project folders now fail fast with a localized missing-folder error instead of retrying 3 times and reporting the bundled agent as uninstalled ([#97](https://github.com/nornzach/oh-my-pi-gui/issues/97)).
- Opening or closing an existing session without sending new messages preserves its conversation-activity timestamp, order in the session list, and completion status ([#94](https://github.com/nornzach/oh-my-pi-gui/issues/94)).
- Bot Host credentials stay in OS-backed secure storage, and desktop tickets expire and revoke when control is released.
- History recall resends the full content of long pastes instead of their temporary markers.
- Read-only collaboration blocks alternate draft edits, including history recall and the full-screen editor.
- Closing tabs or replacing sessions releases unused long-paste data.
- Fallback file previews cap rendered lines to keep large files responsive.
- Closing a tab in a session folder selects the adjacent tab instead of the first tab.
- Wrapped session tabs use the full width on later rows when session folders are enabled.
- Dismissed configuration warnings stay hidden when opening other conversations in the same window.
- Configuration and update warnings follow the selected interface language, including after language switches.

## [1.2.1] - 2026-11-30

### Fixed

- Opening a session for viewing keeps its position and last modified time in session lists ([#94](https://github.com/nornzach/oh-my-pi-gui/issues/94)).
- Linux x64 packages build native addons against glibc 2.17 and verify that the packaged agent can start on Ubuntu 22.04 ([#96](https://github.com/nornzach/oh-my-pi-gui/issues/96)).
- Incomplete installations show a reinstall instruction when the bundled agent is missing or unusable. macOS releases verify the agent inside both the DMG and update ZIP ([#97](https://github.com/nornzach/oh-my-pi-gui/issues/97)).

## [1.2.0] - 2026-11-30

### Added

- Search for files, models, agents across workspaces, sessions, Git references, pull requests, issues, MCP resources and SSH hosts from the composer’s `@` menu.
- Review previously inherited configuration in Settings, choose a model preset when opening a workspace session from Session actions, and select a voice before a live call.
- Preview GitLab merge request changes and CI output in the conversation and see reported Copilot AI credits and missing billing records in session usage.

- Play MP4/WebM videos inline with native controls and seeking. Use `![label](clip.mp4)` or `<video src="clip.webm" title="label"></video>`; relative paths resolve in the session workspace, and Windows drive paths work in both forms. File paths follow the existing image-preview policy, including network shares. Playback streams without base64 copies, stays manual unless HTML `autoplay` is explicitly supplied, does not automatically fetch HTTP(S) video, and depends on Electron's codec and autoplay policies. ([#95](https://github.com/nornzach/oh-my-pi-gui/pull/95) by [@nirvash](https://github.com/nirvash))

### Changed

- Updated the bundled omp Core to 19.3.0. Clearing a provider credential from the desktop app still signs out only on this device.
- Scheduled tasks can run directly in ordinary folders, with Git worktree isolation available separately for tasks that edit files.

### Fixed

- Keep the selected `@` suggestion during refresh, respect Escape, complete quoted file paths, and delete pasted references one character at a time.
- Show the selected folder before opening a workspace session and reject incompatible model protocols before saving provider configuration.
- Restore a conversation’s model preset when reopening it, use workspace defaults for the next new session, and retry only unresolved configuration migrations.

## [1.1.0] - 2026-11-28

### Added

- Inspect live background-job output streams, change a running child agent's model or reasoning from its page, and control the host model from writable collaboration sessions.
- See extension working messages and extension header, footer, and widget content in the desktop app.
- Open the artifacts folder from Session actions and copy its path in Session Info. Inspect shell traces and extension activity, mark up draft images, and quote selected plan passages in review feedback.
- Send a running child agent instructions, summarize a branch with a custom focus or cancel its summary, and choose whether stopping a turn sends or restores queued input.

- Sidebar folder icons show a pulsing dot while a session in the folder or one of its subfolders is running.
- Adjust the composer’s starting height and text size independently in Appearance & typography.
- Choose Enter or Shift+Enter to send messages in Keyboard shortcuts ([#92](https://github.com/nornzach/oh-my-pi-gui/issues/92)).
- Choose whether clicking a text file previews it in the Files panel or opens it with the system default app ([#88](https://github.com/nornzach/oh-my-pi-gui/issues/88)).
- Group sessions from any workspace in nested folders, share session shortcuts between folders, and switch between independent tab strips while work continues in the background.
- Drag a tab or sidebar session onto a sidebar folder, or hover over the top folder switcher to drop into its menu. Right-click either source to add it to several folders at once.
- Create and rename folders in the sidebar, and use `/rename` to edit the session title in place. Confirm individual folder, session, scheduled task, SSH host and theme deletions beside their controls.

### Changed

- Choose reply suggestions with the mouse or Tab. Enable automatic model discovery next to the provider's model list.

- Sidebar selection and footer controls now use consistent icon buttons; hover over the globe to see the current language.
- Create a folder and file the selected sessions or tab directly from “Add to folders”, even before the first folder exists.
- Continue a recent session directly from an empty folder tab strip, and choose a single destination folder without an extra confirmation. Multi-folder selection remains available.
- Distinguish the sidebar action for finding a session from the one that searches individual messages.
- If a session's saved model is unavailable and no current model is set, choose an available model to open that session directly.

### Fixed

- Submit Ask forms with advisory field warnings, and edit an earlier message during a running turn without sending queued input first.
- Preserve provider discovery settings during edits and offer OpenRouter discovery. Extension paste respects the selection and no longer replaces an entire draft.
- Configure composer predictions and cycle alternatives with Tab. Glob cards show both scope and pattern, model switches include the fallback reason, and terminal-only controls are hidden.

- Search settings by their displayed Thai titles. Core settings, tool process details, and scheduled task failures now use the selected language, and sign-out warnings show the provider name.

- Background output notifications stay in the process view and expand to show just the matching logs, not internal commands or notification rules.
- Align conversation and desktop display switches with the other settings and label the action that restores the terminal setting.
- Switching conversations restores each conversation’s right panel, including whether it was closed and whether it showed Browser, Files or another view.
- Return to the current folder from a tool page, keep the Plugins page when visiting catalog settings, and preserve scheduled task and pull request drafts when dismissing their editors in the same window.
- Prevent opening stale conversation search results while a query or workspace changes, and retry a failed search in place.
- Align single reads and grouped reads with other tool rows in the transcript.
- Give progress narration the same inset and density-aware spacing as surrounding tool steps.
- Quit an idle application on the first request, including when restoring multiple windows on the next launch.

## [1.0.6] - 2026-11-28

### Changed

- Open images in the conversation and composer in a zoomable popup by default. Switch back to the Files panel in GUI settings; right-click a file attachment to open it with its default app ([#88](https://github.com/nornzach/oh-my-pi-gui/issues/88)).
- Suggested replies now show a small inline Tab keycap instead of a separate instruction below the input.

### Fixed

- The desktop app can host and join collaboration rooms again ([#91](https://github.com/nornzach/oh-my-pi-gui/issues/91)).
- Collaboration rooms closed by the relay can be reopened with a fresh invitation.
- Images linked from a Markdown file preview open in the Files panel, and full-window image previews keep keyboard focus on their controls.
- Long custom Ask answers wrap and grow, and you can select part of an option without choosing it ([#90](https://github.com/nornzach/oh-my-pi-gui/issues/90), [#82](https://github.com/nornzach/oh-my-pi-gui/issues/82)).
- Font settings show the full placeholder, option labels fit their buttons, and typed chat drafts are easier to read ([#87](https://github.com/nornzach/oh-my-pi-gui/issues/87)).
- Zoomed Mermaid diagrams retain their theme background ([#86](https://github.com/nornzach/oh-my-pi-gui/issues/86)).
- Keep intermediate explanations with their tool calls in the collapsed process, separate from the final reply.
- Give collapsed process summaries more room before the reply and keep the step status readable beside long commands.
- Show the right-hand activity rail as soon as a session has a workspace, model, or title, without waiting for a task or subagent.
- Recover the composer’s model and reasoning levels after an interrupted startup state read or a manual model selection that emits no change event.

## [1.0.5] - 2026-11-27

### Added

- Copy an ask option into a custom answer from an inline form or dialog ([#82](https://github.com/nornzach/oh-my-pi-gui/issues/82)).

### Fixed

- Expand a background task once to read its delivered result, without an extra line-count toggle or the agent-facing delivery instructions.
- Background completions now use the same spacing as tool steps and show the job name once. Stopping a reply no longer repeats the generic interruption reason.
- Dynamic view folds reasoning and tool steps as soon as answer text appears. The last line has room above the composer, with a soft fade at the scroll edge.
- The command menu no longer competes with subagent headers for space or clicks ([#73](https://github.com/nornzach/oh-my-pi-gui/issues/73)).
- Live reasoning follows new lines until you scroll up to read earlier text ([#79](https://github.com/nornzach/oh-my-pi-gui/issues/79)).
- Live reasoning counts and rates use provider-reported token usage instead of estimating tokens from text bytes; hidden and expanded reasoning use the same presentation, and completed reasoning uses the same token-count format ([#80](https://github.com/nornzach/oh-my-pi-gui/issues/80)).
- Single-session sidebar deletion honors the same confirmation preference as `/delete` ([#81](https://github.com/nornzach/oh-my-pi-gui/issues/81)).
- Task activity stays available after work finishes and shows saved tasks and subagents when a session is reopened.
- Incomplete extension form payloads show a recoverable error instead of crashing the window ([#84](https://github.com/nornzach/oh-my-pi-gui/issues/84)).
- Structured extension forms render inline `<mark>` highlights from the bundled agent.
- Linux releases include an RPM package for Fedora-compatible distributions ([#83](https://github.com/nornzach/oh-my-pi-gui/issues/83)).

### Changed

- Update the bundled agent to OMP Core 19.2.1 ([Core source](https://github.com/nornzach/oh-my-pi/commit/70a2c82fd617848114362f2e0f4904c40e0600e0)).
- The right activity rail lists individual agents and tasks alongside workspace context. Select an agent to open its session.
- Keep assistant narration visible in compact conversations, show terminal operations with their targets, and apply interface spacing to reasoning and tool rows.
- The message field starts at one line and grows with the draft, with smaller text and toolbar labels. Task activity stays on the right, and conversation jump markers sit on the left.
- Compact conversations keep new steps folded, give reasoning its own row, and show the tool and its target in the process header.
- Build and verify Apple Silicon and Intel installers automatically on release, with one update feed covering both architectures.
- Interface and code font families can be set independently in GUI settings ([#85](https://github.com/nornzach/oh-my-pi-gui/issues/85)).

## [1.0.4] - 2026-11-24

### Added

- Add Settings → GUI → "Auto-collapse reasoning and tools after reply" to keep reasoning and tool steps expanded while generating and fold them automatically once the reply finishes ([#77](https://github.com/nornzach/oh-my-pi-gui/issues/77)).

### Changed

- Render builtin command output in structured cards and polish transcript and app chrome ([#75](https://github.com/nornzach/oh-my-pi-gui/issues/75)).
- Update the bundled agent to OMP Core 19.1.1, built from [Core fork commit `51d35277c3`](https://github.com/nornzach/oh-my-pi/commit/51d35277c33401ccc2426f75fe5810a46a5dbf05).

### Fixed

- Keep inline ask forms on the transcript surface.
- Keep follow-up and background-session `ask` prompts inline when inline ask is enabled instead of popping a modal, and keep answered `ask` selections and custom answers visible in the conversation transcript ([#78](https://github.com/nornzach/oh-my-pi-gui/issues/78)).
- Let the Token Meter's live rate follow the GUI font size.

## [1.0.3] - 2026-11-23

### Added

- Connect directly without any proxy — the system proxy included — via Settings → System & advanced → Advanced → HTTP proxy ([#69](https://github.com/nornzach/oh-my-pi-gui/issues/69)).
- Optional inline ask forms: Settings → GUI → "Show ask forms inline in the chat" renders the agent's question at the end of the conversation instead of a modal, keeping the surrounding context visible; typed answers survive tab switches, and forms in background tabs still open as a dialog ([#74](https://github.com/nornzach/oh-my-pi-gui/issues/74)).
- Token Meter: clicking the title-bar token/cost readout opens a live throughput panel — streaming rate with a rolling 60 s sparkline, per-turn t/s and TTFT, the session token grid (in/out/think/cache/cache-hit/consumed), cost economics including effective $/1M, and the model's peak/off-peak tariff with its discount, current rate card and next UTC change ([#71](https://github.com/nornzach/oh-my-pi-gui/issues/71)).

### Changed

- Update the bundled agent and native addon to OMP Core 19.1.0. The agent is built from [Core fork commit `c463607250`](https://github.com/nornzach/oh-my-pi/commit/c4636072505e4da5100bfe77405f40a8849a5bc5).

### Fixed

- Local and private-network model servers stay reachable with a configured, inherited, or system proxy ([#69](https://github.com/nornzach/oh-my-pi-gui/issues/69)).
- A `NO_PROXY` bypass list exported in your shell profile is kept instead of discarded.
- Queued inline questions keep separate drafts and fall back to a dialog when the conversation is out of view ([#74](https://github.com/nornzach/oh-my-pi-gui/issues/74)).
- The open Token Meter refreshes when peak hours begin or end or when a new rate card takes effect ([#71](https://github.com/nornzach/oh-my-pi-gui/issues/71)).
- Sidebar quotas show one row per account and organization even when the provider reports the quota through multiple routes ([#72](https://github.com/nornzach/oh-my-pi-gui/issues/72)).
- Typed builtin commands (`/mcp list`, `/usage`, `/tools`, …) keep their reply on screen instead of it being wiped by the transcript refresh that follows the command ([#75](https://github.com/nornzach/oh-my-pi-gui/issues/75)).
- Projects with no sessions can be removed from the sidebar via right-click → "Remove project from list"; the folder on disk is untouched, and deleting a project's sessions no longer leaves an undeletable empty row ([#76](https://github.com/nornzach/oh-my-pi-gui/issues/76)).
- The slash-command and paste menus now paint above the Agents/Todo/Plan dock card headers instead of being covered by their title bars ([#73](https://github.com/nornzach/oh-my-pi-gui/issues/73)).

## [1.0.2] - 2026-11-21

### Added

- Collapse each expanded process, thinking block, tool output, read group, or context detail from its own bottom button, including after a reply finishes ([#68](https://github.com/nornzach/oh-my-pi-gui/issues/68)).

### Changed

- Update the bundled agent and native modules to OMP Core 19.0.1 plus upstream changes through `2be72551c1`.

### Fixed

- Forms opened by startup extensions use the same desktop dialog as forms opened during a conversation.
- Session statistics include cache writes when calculating the prompt cache hit rate.

## [1.0.1] - 2026-11-19

### Added

- Choose whether plain left-clicks on web links open in the built-in browser panel or the system default browser in Settings → Appearance & Display ([#65](https://github.com/nornzach/oh-my-pi-gui/issues/65)).
- Toggle whether long pastes (>10 lines or >1,000 characters) collapse into `[Paste #N]` markers or insert verbatim in Settings → Appearance & Display ([#64](https://github.com/nornzach/oh-my-pi-gui/issues/64)).
- Drag or pin items between the top-left "More" menu and the primary sidebar navigation, reorder pinned entries, or reset to defaults ([#67](https://github.com/nornzach/oh-my-pi-gui/issues/67)).

### Changed

- Sync the GUI's built-in provider ID table with all OMP Core 19.0.0 catalog and auth providers so newly added Core 19 providers are recognized as built-ins rather than custom overrides.

## [1.0.0] - 2026-11-19

### Added

- Ask a side question from the composer by starting the draft with `?` ([#63](https://github.com/nornzach/oh-my-pi-gui/pull/63) by [@y26s4824k264](https://github.com/y26s4824k264)).
- Preview Core 19 session-local output files and open legacy artifact links from conversation history.
- Show cache warming outcomes, Claude subscription plans, and the new daemon service states.
- After a reply, the empty composer suggests your likely next message; Tab inserts it without sending (turn it off in Settings → Interaction → Composer Predictions).

### Changed

- Upgrade the bundled agent and its native addon to OMP Core 19.0.0.
- Run handoff in the current conversation and keep its cancellation separate from the active reply.
- Core 19 settings (MCP built-in transforms and eval namespaces, cache warming strategy, cross-instance agent messaging, composer predictions) are translated in Chinese and Russian.
- Release builds take the bundled agent only from the project's own Core repository.

### Fixed

- Plan approval works again with Core 19: approving, saving or refining a proposed plan no longer fails with "No plan is awaiting approval".

## [0.9.46] - 2026-11-18

### Added

- View or change the current task’s workspace beside the model picker, keeping the conversation in the destination project ([#62](https://github.com/nornzach/oh-my-pi-gui/issues/62)).
- Preview and open attachments from the composer or sent messages, including macOS Quick Look previews for supported Office documents ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).
- Open and edit multiple workspace files in tabs alongside the directory tree, with Markdown source and preview views ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).
- Create conversations within projects or without a project, and rename projects in the sidebar ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).
- Choose response speed on ChatGPT sign-in models, with Ultrafast available when both the sidecar and model support it ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).

### Changed

- The bundled agent uses stable omp 18.22.2 and its matching native addon ([#59](https://github.com/nornzach/oh-my-pi-gui/issues/59)).

- Task, plan and agent cards use the conversation's scroll area and expand with their contents ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).
- Consecutive thinking summaries appear together in one expandable block ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).
- Utility pages and settings use the main work area, and the composer adapts its controls to the window width ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).

### Fixed

- Codex cybersecurity blocks explain the reason, link to OpenAI guidance, and keep the original event under Technical details ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).
- The Memory page opens across projects, and its scope selector responds to clicks in the window header ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).
- Sent attachments appear as file cards without exposing their full paths in the message body ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).
- Remote image previews reject loopback and private network addresses, including redirect destinations ([#61](https://github.com/nornzach/oh-my-pi-gui/pull/61) by [@y26s4824k264](https://github.com/y26s4824k264)).

## [0.9.45] - 2026-11-18

### Added

- Configure a self-hosted OpenAI Realtime-compatible endpoint and its API key for live voice.

### Changed

- Bundled agent updated to omp 18.22.0 with native addon 18.22.0, built from the monorepo commit recorded in `sidecar-source.json` ([#59](https://github.com/nornzach/oh-my-pi-gui/issues/59)).

### Fixed

- Sending an image no longer leaves a duplicate message at the end of the transcript ([#58](https://github.com/nornzach/oh-my-pi-gui/issues/58)).

## [0.9.44] - 2026-11-17

### Added

- Select text in a settled transcript message to quote it into your draft at the caret; formulas keep their TeX source ([#54](https://github.com/nornzach/oh-my-pi-gui/issues/54)).
- Sort workspaces by name in the sidebar's Recent section; the order stays put when you open a session ([#55](https://github.com/nornzach/oh-my-pi-gui/issues/55)).
- Settings → GUI offers a switch to skip confirmation for `/delete` and `/drop` ([#57](https://github.com/nornzach/oh-my-pi-gui/issues/57)).

### Changed

- Bundled agent updated to omp 18.21.0, with native addon 18.21.0; built from the monorepo commit recorded in `sidecar-source.json`.
- Dialog and drop overlays on Windows and Linux dim the background without blurring it, keeping large windows responsive ([#52](https://github.com/nornzach/oh-my-pi-gui/issues/52)).

### Fixed

- Terminal-only spinner timing is no longer offered as a GUI setting.
- Removing a global settings override works with the updated core and restores the remaining configuration layers.
- Exported HTML sessions include their viewer, so this build no longer depends on an unavailable upstream viewer release. The shared Markdown and highlighting libraries still need internet access.
- Explicit queue shorthand keeps targeting the agent while a `/btw` question has focus, and model discovery keeps unknown reasoning support available for capability detection.
- A late idle state clears a stale auto-compaction status row.

## [0.9.43] - 2026-11-13

### Added
- Thai interface ([#50](https://github.com/nornzach/oh-my-pi-gui/pull/50) by [@T5ive](https://github.com/T5ive)).
- Every command in the command palette has its own icon, so a section of a dozen commands no longer reads as one repeated mark.
- The selection mark slides to the next item instead of fading out and in again: the tab underline, the segmented switches (Code/Work, inspector tabs, diff layout, log level) and the selected session in the sidebar.

### Changed
- Bundled agent: monorepo `3d754e99c6`, upstream omp 18.20.0: prepend project and overlay bash pattern arrays onto global rules, visually indicate covered vs prompted segments in compound bash approval prompts, compound bash approval row judgment with env allowlists, TUI diff-line parsing optimisations.
- The agents dock gives way to the conversation in a short window, so the transcript keeps room to read.
- Quiet agent states (paused, pending, idle, cancelled) draw the same outlined pill as running and completed, and only an agent that is working has the blue rail.
- Diagrams in replies take their colors from the interface theme, and tables keep short columns on one line.

### Fixed
- A reply no longer jumps apart when it finishes: headings and lists keep the same spacing while streaming as once the message settles.
- The transcript, agents dock, composer and context bar share the same left and right edges.
- Diagrams in replies are shown at their natural size instead of stretched to the full column.
- The tasks window has a single primary button; model descriptions and the title bar's usage figures no longer set Chinese text in a monospace face.
- Finished sub-agents no longer pile up in the Agents card above the composer. The card lists only the task calls still at work, so completed, failed, cancelled and stale agents from earlier tasks drop out of it. The drawer's Agents tab still lists every one.
- An expanded step group no longer runs off the right edge of the transcript: with a long one-line command inside, the group and the text around it overflowed the column and the transcript scrolled sideways. Thinking blocks and tool details opened the same way are fixed too.
- A running turn no longer shows a reply twice, once without its tool rows and once with them. Each reply now appears once, with its tool rows, while its tools run.
- Letter shortcuts follow your keyboard layout: under Colemak, Dvorak or AZERTY, ⇧⌘O is the key that types O rather than the key in O's place on a US keyboard. This applies to the system-wide show/hide shortcut, keys recorded in Settings → Keyboard shortcuts, the app's own shortcuts and the built-in browser's keys; layouts without Latin letters keep US positions ([#49](https://github.com/nornzach/oh-my-pi-gui/issues/49)).

## [0.9.42] - 2026-11-12

### Added
- **Settings → Keyboard shortcuts** lists every shortcut. Click one to record new keys, or turn it off with its switch. This covers the system-wide ⇧⌘O show/hide shortcut, the menu shortcuts (⌘N, ⌘E, ⇧⌘N, ⇧⌘W, ⌘F) and the composer's ⌃R and ⌃G, none of which could be changed before, and it warns when another app already holds the show/hide keys ([#49](https://github.com/nornzach/oh-my-pi-gui/issues/49)).

### Changed
- The Keyboard Shortcuts panel (⌘/) is now a reference that shows the keys in effect; its **Customize** button opens the settings page.
- Bundled agent unchanged from 0.9.41: monorepo `4b67dcb3`, upstream omp 18.19.0.

## [0.9.41] - 2026-11-11

### Added
- Task cards list a spawn's ordered steps when the agent's **Sequential Task Steps** setting is on, and the context breakdown shows instruction files (AGENTS.md and the like) as their own category.
- The composer's `/` menu lists every command grouped by source (built-in, skills, extensions, custom, MCP prompts, files) with prefix matches first, instead of cutting off at eight; a new **Commands** entry in the composer's `+` menu opens it.
- Providers: **Use API key** signs a provider in with a key you paste, with no browser sign-in to finish or cancel. It also works for providers whose sign-in needs a secret, which the browser flow could not complete.
- Moving parts now have weight: dialogs and toasts settle with a spring, and tool, thinking and step groups open and close smoothly instead of snapping.
- One mark for live work: a breathing dot with an orbiting arc replaces the pulsing dots in the status bar, tabs, sidebar and task lists, and an arc circles the composer while the agent runs.
- Settings toggles confirm with a brief "Saved", and the composer hints that `/` lists commands.
- Settings say when a saved change is not in effect yet: a row overridden by the project's config or a launch setting says so and shows the value that still applies, and settings that need a restart show a pending notice with a **Restart session** button pinned at the top of Settings.

### Changed

- Bundled agent rebuilt from monorepo `4b67dcb3`, on upstream omp 18.19.0 with its native addon from npm 18.19.0: multi-step tasks, omp's own WebKit browser, auto-parallel task splitting, per-model system prompt templates and the rest of 18.18.7–18.19.0; the new settings are translated into Chinese and Russian.
- Todos no longer offer **Mark as blocked**: omp 18.19 removed the status, and a blocked task from an older session reads as pending.
- New logo: a π that reads as a π (the old mark read as "TJ"), on a navy tile, in the app icon, favicon and sidebar badge.
- The accent now leads the interface: your messages, the focused composer, primary buttons, the active tab and the active settings page carry it; signed-in providers get a green edge.
- Settings pages open each section with a real heading, an accent tick and a divider; dialogs get a blurred backdrop and an accent edge.
- Cleaner type scale in whole pixels (11 / 12 / 13 / 14 / 15 / 17 / 20), so neighbouring sizes look different.
- All text follows the Font size preference: about 180 labels, menus and dialog lines used fixed sizes that ignored it. Settings rows share one label size and one control height, and transcript labels drop from bold to semibold.
- Scheduled task results render as Markdown, and each run in the history shows its outcome as a coloured edge.
- Scheduled Tasks: each task page opens with its last 30 days (last run, runs, success rate, median duration, cost and a per-day strip), its setup in a compact grid, and a history where streaks of "Nothing new" runs fold into one row.
- Scheduled Tasks: run lists show each run's summary with `code` and **bold** rendered rather than raw Markdown, run pages lead with the task name and one line of facts, the Runs filters show how many need attention, and the Insights chart starts at the first run instead of a mostly empty month.

### Fixed

- A sign-in dialog no longer stays open after the sign-in has finished.
- Settings no longer show "Saved" for a save that failed, on agent toggles and GUI preferences alike.
- Restarting a new session before its first message (from Settings or the launch profile) starts a new session instead of leaving the agent in an error state.

### Removed

- The Smithery commands in the command palette: Smithery shut down its API and omp removed them.

## [0.9.40] - 2026-11-11

### Changed

- Bundled agent rebuilt from monorepo `04c428a4`, on upstream omp 18.18.6 with its native addon from npm 18.18.6. The agent asks through forms, with a free-text answer on every choice (a picture in a form shows as its description for now). Auto-compaction warns once instead of repeating every turn when the system prompt and tools alone exceed the budget, and a late usage-limit error from a previous provider no longer blocks the one you selected.

### Fixed

- When the agent asks several questions, they appear together in one form again instead of one dialog per question.
- Questions the agent asks now show in the chat with their options and your answers, instead of a generic "Question" and raw JSON; password answers are masked.
- Signing in to DeepSeek, Exa and other API-key providers no longer sticks at "Waiting for your browser…": the sign-in dialog now has a masked field to paste the key ([#48](https://github.com/nornzach/oh-my-pi-gui/issues/48)).

## [0.9.39] - 2026-11-09

### Added

- A Plugins page in the left sidebar: browse plugins as cards with a logo and description, search or filter by category, see what a plugin adds before installing it, and install in one click. The first install from a catalog asks you to trust it once. Logos and previews load from GitHub; plugins from a personal account show a coloured letter rather than that person's photo. Eight plugin catalogs are added the first time the page opens, so there is something to browse right away. Only their addresses ship with the app: nothing is pre-installed, and a plugin downloads when you install it. You can still add your own in Settings, and a catalog you remove stays removed.

### Changed

- Bundled agent rebuilt from monorepo `7915e9b9`, on upstream omp 18.18.2 with its native addon from npm 18.18.2. Overlapping `bash` calls run in a copy of the session shell, the shell ships `sd`, the `sloppy` edit tool applies what matches and lists the rest, Markdown highlights Zig, and on Windows commands get their own console so progress bars and password prompts no longer garble the output.

### Fixed

- The usage dashboard's background server no longer keeps running after the app crashes or is force-quit.
- Gemini no longer rejects every request in a session with `enum[0]: cannot be empty` when a tool offers an empty string as a choice ([#46](https://github.com/nornzach/oh-my-pi-gui/issues/46), [#47](https://github.com/nornzach/oh-my-pi-gui/pull/47) by [@justlearnwithme314-ops](https://github.com/justlearnwithme314-ops)).
- On Windows and Linux, the side panel's tabs and close button no longer slide under the window's minimize, maximize and close buttons when the panel is narrow ([#44](https://github.com/nornzach/oh-my-pi-gui/issues/44)).

## [0.9.38] - 2026-11-07

### Added

- The Files panel now previews images (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO and SVG) instead of saying "binary file". Click one to zoom in ([#45](https://github.com/nornzach/oh-my-pi-gui/issues/45)).

### Changed

- Bundled agent rebuilt from monorepo `3b1f13b1`, on upstream omp main 115 commits after 18.17.0, with its native addon from npm 18.17.0, so upstream's newest native fixes (filesystem walks on their own runtime, `find()` searching 64 levels deep) are not in this build. Among upstream's changes: Keenable as a web search engine; `devin-cli` and `devin-windsurf` logins for the Devin provider; MCP OAuth login and token refresh work against GitHub's token endpoint and request tokens for the MCP server's own resource; subagents keep the blank lines and table spacing in their task instructions, and no longer fail when their model comes from an extension's provider; and a session whose first message has nothing to title it from, such as a greeting or an attached file, is named from the reply.
- Error messages now say what went wrong and what to do about it, in your language, instead of showing raw text such as `HTTP 401 from http://…`, `getaddrinfo ENOTFOUND`, `Sidecar not connected` or a web page's HTML. Chat errors, the agent banner and crash screens still show the original text in a tooltip or under Technical details, and the Logs panel keeps it in full.

### Fixed

- Fixed toasts covering the Restart, Show all and dismiss buttons on banners at the top of the window.
- A reply that failed while the agent is still retrying now says so, instead of showing a final "The request failed".
- Long error messages are no longer cut off in chat, and the original error text is under "Technical details" there and in scheduled task runs.
- Starting a new session while a queued message is being prepared now cancels it, so that message can't stay stuck in the queue of the new session.
- A SOCKS proxy no longer breaks Fetch models and chat with `UnsupportedProxyProtocol`. The agent can only use HTTP and HTTPS proxies, so the HTTP proxy setting refuses anything else with an explanation, and a SOCKS proxy from a saved setting, the environment or the system is skipped with a warning.

## [0.9.37] - 2026-11-06

### Added

- Custom providers have a **Fetch models** button: pull the list from your endpoint, pick the models you want, then edit any row before saving. Keeping the list updated automatically is now a separate choice under Advanced options ([#40](https://github.com/nornzach/oh-my-pi-gui/issues/40)).

### Changed

- Bundled agent rebuilt from monorepo `4f05e213`, on upstream omp main 22 commits after 18.17.0, with its native addon from npm 18.17.0. Among upstream's changes: answers are shorter by default (Text Verbosity is now low; set `textVerbosity` to `medium` for the old length); `wait` with nothing new returns after 5 seconds instead of blocking for up to 30 minutes; ovnfs turns on by itself when its binary is found; local speech models and the tiny model install their runtimes on first use, which needs network access; and Hindsight `retain` and `learn` memories are kept on disk and retried instead of being lost when delivery fails. Upstream's native fixes since 18.17.0, such as `grep -e "--pattern"` in the bash tool, arrive with the next native addon.
- The window header looks the same on macOS, Windows and Linux: it lines up with the window controls, the panel and settings headers match its height and drag the window, and Windows and Linux open the app menu from a header button instead of a menu bar ([#44](https://github.com/nornzach/oh-my-pi-gui/issues/44)).
- The sidebar keeps forks one level under their first session, labels subagents by their task instead of "# Target", and folds a subagent's row once it finishes ([#42](https://github.com/nornzach/oh-my-pi-gui/issues/42)).

### Fixed

- Joining a shared collaboration session from the GUI works again; an earlier upstream sync had left it failing as the join started.
- New sessions get a generated title in the sidebar and the tab, instead of keeping their first message ([#41](https://github.com/nornzach/oh-my-pi-gui/issues/41)).
- A session that moved to a new file shows as one row with its pin and archive state, and deleting it removes both files ([#42](https://github.com/nornzach/oh-my-pi-gui/issues/42)).
- The provider form no longer opens with the previous form's values, which saving would have written over the provider you were editing ([#40](https://github.com/nornzach/oh-my-pi-gui/issues/40)).

## [0.9.36] - 2026-11-04

### Added

- Theme editor: click **New theme** in the theme picker to make a theme without writing JSON. Pick colors for the background, text, accent, sidebar, title bar, borders, your messages and the status colors, and every other color follows, with a live preview; text stays readable and a warning marks a color that is hard to read on. **Generate from accent** builds matching surfaces from one color. Saved themes appear under Custom themes, and the pencil beside one changes or deletes it ([#38](https://github.com/nornzach/oh-my-pi-gui/issues/38)).
- Session Info says whether your next message reads the prompt cache: until when, or why not (another model or thinking level, changed tools or system prompt, an expired cache, compaction), and how many tokens it reads or re-sends.

### Changed

- Bundled agent rebuilt from monorepo `44d44921`, on upstream omp main 290 commits after 18.16.0, with its native addon from npm 18.16.0. Among upstream's changes: when many subagents run at once they move into worker threads, so they no longer slow the main session (`task.workerThreads`, default 4); an out-of-credit provider error ends the turn with that error instead of waiting out a 30-minute retry, and Retry tries again at once; a large session exports to HTML without running out of memory; and a subagent closing all its browser tabs no longer closes its parent's. Upstream's own bash engine (bash 5.3 semantics), its fix for garbled Windows output on non-UTF-8 code pages, and case-insensitive file extensions in `ast_grep` landed in the native addon after 18.16.0 and are not in this build.

### Fixed

- Pressing Enter on **Open folder** in the theme picker opens the folder instead of applying the highlighted theme.
- When a dialog opens another in its place, such as the theme picker opening the theme editor, closing them returns keyboard focus to where you were instead of losing it.

## [0.9.35] - 2026-11-03

### Added

- Custom themes: add `.json` files to `~/.omp/gui/themes` and pick them from the theme picker. A theme starts from a built-in one (`"extends": "nord"`) and overrides any of the GUI's colors, from the accent to the sidebar and title bar; edits apply while the app runs, and colors that are not valid are skipped and listed in the picker. A file saved with a typo keeps the theme's last working version on screen, and the picker says when the theme you picked is broken or its file is gone. **Open folder** at the bottom of the picker creates the folder. See the README's Custom themes section ([#38](https://github.com/nornzach/oh-my-pi-gui/issues/38)).
- The window opens on the chosen theme's background instead of plain dark or light, custom themes included.
- Bash cards say when the agent's output minimizer shortened a command's output, with the filter that ran and the size before and after (`Minimized: git 120.4 KB → 3.2 KB`).

### Changed

- Bundled agent rebuilt from monorepo `6f004615`, on upstream omp main after 18.15.0 (156 commits), with its native addon from npm 18.15.0. Among upstream's changes: `write` refuses to save the output of a `read` whose long lines were shown cut, browser tabs left open with `persist: true` stay in your Chrome when the session ends, right-clicks and double-clicks in browser tabs press the button and count asked for, and a session resumed on a later day keeps its earlier messages' dates, so Claude keeps its earlier thinking and the prompt cache. Upstream's new native SQLite lock protection and macOS front-app hold need a newer native addon and are not in this build.

### Fixed

- Sessions in the sidebar line up again, each row with one arrow. A session's subagent sessions, forks and continuations start folded behind a count, so the list shows your main sessions; hover the row and click the arrow to open them, and the family of the session you are in opens by itself. A session open in a tab lists its agents once, not again as subagent sessions, and nested sessions hang from tree lines ([#36](https://github.com/nornzach/oh-my-pi-gui/issues/36), [#39](https://github.com/nornzach/oh-my-pi-gui/issues/39)).
- Archiving a session in the sidebar archives the sessions started from it too, and unarchiving any of them brings the whole family back.
- Subagent sessions no longer show up on their own in the session picker, the workspace list, the tray's recent sessions or Memory's project list.

## [0.9.34] - 2026-11-02

### Added

- Click an image pasted into the composer to see it full-size, as with images in the conversation ([#36](https://github.com/nornzach/oh-my-pi-gui/issues/36)).
- With **/btw Steering Inject** on (Settings → Interaction), a side answer that drafts a steering prompt shows it on its own rail with **Send to main session**, which steers the running turn or starts a new one. It turns green once sent and can be sent only once.
- Background jobs (the Jobs dialog) lead with what the agent said each one is for, then a one-line caption of what a long command does and when it ends, ahead of the command line.
- Chat tabs can use your own system prompt and limit what each message sends. Click the row under a chat's composer to pick **Continuous** or **Single turn**, cap how many earlier turns go with each message, and write a system prompt that replaces the default one. The chat still shows every turn. Each chat keeps its own settings; Settings → Context → Chat sets the defaults for chats that have not changed theirs.
- A bell at the top right of the window lists scheduled runs that finished, with a red count of the ones you have not opened. Click one to see its run, or mark them all read. Scheduled Tasks in the sidebar shows a red dot while any are unread.

### Changed

- Bundled agent rebuilt from monorepo `27cd662e`, on upstream omp 18.15.0, with its native addon from npm 18.15.0. Among upstream's changes: a model whose provider has no usable credential switches to the first fallback that has one, `/compact` queued as a follow-up runs when the agent yields, Hindsight memories can be global, and session titles can refresh every few prompts. New settings are translated in Chinese and Russian.
- The composer's Steer/Follow-up switch is gone. While a turn runs, Enter steers it and ⌘Enter (Ctrl+Enter on Windows and Linux) queues a follow-up for when it ends. Hold ⌘ (or Ctrl) with a message typed to see **Follow-up** beside the send button. On macOS ⌃Enter still queues a follow-up, as in the terminal.

### Fixed

- Text boxes that grow with their text, in Settings, Memory, Modes and plugin details, no longer show a scrollbar while their text fits.
- A message sent right after opening a tab no longer shows twice while its reply streams.
- Chat tabs no longer behave like the coding agent: they send only the chat system prompt, with no tools and no working directory.
- ⌘A (Ctrl+A on Windows and Linux) in an open file's preview selects only the file's text, not the rest of the window.
- Subagent sessions in the sidebar sit under the session that started them, with a chevron to fold each family, instead of as unrelated sessions at the top level. Forks and continuations nest under their parent too ([#36](https://github.com/nornzach/oh-my-pi-gui/issues/36)).

## [0.9.33] - 2026-10-29

### Added

- **Notify while focused** in Settings → GUI: desktop notifications now have a companion switch for the case they always skipped, so a turn that finishes while you are looking at the window still announces itself. It stays off by default, and the master switch still silences everything.
- The agent can work in terminal sessions you watch in the Terminal panel, on this machine or over SSH, instead of uploading one-off scripts. Each command runs as you would type it and its directory and environment carry over. A password, passphrase or new-host question waits for you to answer in the terminal, and the agent never sees what you type. A session's tab shows when it is running a command or waiting for you, and a root session is marked. Session commands follow the approval mode you picked, like every other command.
- Ask the agent to list, change, pause, resume or delete the scheduled tasks of the workspace you are in, and it does so in the conversation. Only you can let a task's runs edit files, in Scheduled Tasks.
- Click an image in the conversation to see it full-window. Click it, press + or −, or pinch to zoom, and drag or scroll to look around. Escape or a click beside it closes the view.
- Scheduled tasks have a depth that sets how far each run goes. **Check** takes one pass. **Goal** keeps working until the task is done, instead of stopping at suggested next steps. **Research** digs deeper over several rounds (3 by default). Each run decides from its own report whether to start another round, within its time limit. Set the depth in the task editor, or ask the agent. A run's page shows how many rounds it took.

### Changed

- Bundled agent rebuilt from monorepo `4d2b93cd`, on upstream omp main after v18.13.3 (`91f7e627`), with its native addon from npm 18.13.3. Among upstream's changes: a model named in settings or roles must match an exact id or alias (a near miss fails and suggests close ids), session startup does more work in parallel, language-server diagnostics no longer time out or report "no issues" before the server answers, and HTML exports have a new design.
- Sessions you click in the sidebar open right away instead of after up to a few seconds. A blank tab, or a tab you opened from the sidebar and have not sent a message in, shows the next session you click instead of starting another tab ([#29](https://github.com/nornzach/oh-my-pi-gui/issues/29)).
- A scheduled task you ask the agent for is created right away and reported in the conversation, with its first run, instead of waiting for you to confirm a card. Runs stay read-only, and a model you name is used for them.

### Fixed

- On Windows and Linux, shortcuts shown with ⌘ use Ctrl. Ctrl+T and Ctrl+Shift+T open an agent or chat tab, Ctrl+W closes a tab, Ctrl+1–Ctrl+9 select one, Ctrl+Alt+Shift+← / → move it, and Ctrl+Shift+F searches conversations; before, these took the Windows key and did nothing. Show or hide thinking, which was Ctrl+T there, is now Alt+Shift+T. The shortcuts list and the new-tab buttons' tooltips show the Ctrl keys ([#30](https://github.com/nornzach/oh-my-pi-gui/issues/30)).
- Links in Chinese replies no longer swallow the text after them: a bare address ends at full-width punctuation such as `，` or `。`, or where Chinese text runs straight into its host or port, and a bold address renders bold with the link inside ([#35](https://github.com/nornzach/oh-my-pi-gui/issues/35)).
- Model Roles keeps a role's thinking level when you change its model, shows the saved model as selected, and lets you pick the level, including Off ([#34](https://github.com/nornzach/oh-my-pi-gui/issues/34)).
- Settings search results for GUI and Advanced settings name their page ("GUI", "Advanced") instead of showing `settings.tab.gui` or `settings.tab.advanced`.
- The model dropdown in the scheduled-task editor opens again. Model dropdowns also stay open while you scroll their list, and Escape inside a dialog closes only the dropdown.

## [0.9.32] - 2026-10-28

### Added

- Drag a tab to reorder the tab bar; the order is kept after a restart, and a split pair moves as one ([#30](https://github.com/nornzach/oh-my-pi-gui/issues/30)).
- **Tab bar** settings in Settings → GUI: compact, default or wide tabs, and an option to wrap tabs onto up to three rows instead of scrolling ([#30](https://github.com/nornzach/oh-my-pi-gui/issues/30)).
- An all-tabs button at the end of the tab bar counts the tabs scrolled out of view and opens a searchable list of every tab ([#30](https://github.com/nornzach/oh-my-pi-gui/issues/30)).
- Tab shortcuts: ⌘1–⌘9 select a tab (⌘9 the last), ⌃Tab and ⌃⇧Tab go to the next or previous tab, and ⌥⇧⌘← / ⌥⇧⌘→ move the current tab ([#30](https://github.com/nornzach/oh-my-pi-gui/issues/30)).

### Changed

- Bundled agent rebuilt from monorepo `e1df76a4`, on upstream omp v18.13.3 (`7a3f804f`). Among upstream's changes: one Esc no longer stops a session from waking on its own background job results, `!` commands on zsh or fish no longer hang at interactive prompts, resuming after a prewalk handoff keeps the model it switched to, and auto-compaction no longer fires early on OpenAI-compatible models that don't replay past reasoning.
- Split view keeps its pairs: two split tabs merge into one chip in the tab bar and one frame in the sidebar, and selecting either shows both. Selecting another tab shows it alone without undoing the pair, a window can hold several pairs, and all of them come back after a restart. Right-click a tab for **Split with…** to pick its partner or **Separate pair** to undo it, and drop a tab on one pane of a shown pair to put it there instead ([#30](https://github.com/nornzach/oh-my-pi-gui/issues/30)).
- Opening a session from the sidebar, or a new tab with ⌘T, in a workspace you already have open no longer waits for omp to start: an idle agent is kept running there and the tab takes it over instead of starting its own. A session whose saved model is gone still opens, on the default model ([#29](https://github.com/nornzach/oh-my-pi-gui/issues/29)).

## [0.9.31] - 2026-10-28

### Added

- Right-click a file in the Files panel or in the Changes panel's working tree to reveal it in Finder, open or preview it, or copy its path ([#27](https://github.com/nornzach/oh-my-pi-gui/issues/27)). A file that no longer exists, such as a deleted one, offers only **Copy path**, here and on file links.
- Provider quotas in the tray menu: clicking the omp icon in the menu bar, system tray or panel shows, at the top, a row per provider with each time window's used share (`Anthropic — 5h 42%, 7d 60%`) and a ring that turns yellow, then red, near the limit. Hover a row for every limit and when it resets. With more than five subscriptions, the five nearest their limit stay on top and the rest sit under More quotas ([#28](https://github.com/nornzach/oh-my-pi-gui/issues/28)).
- Quotas in the sidebar, off by default: turn on **Quotas in the sidebar** in Settings → GUI for a strip above Settings with a row per provider and a ring for each time window. Hover a row for every limit and when it resets, click it to open Usage & quotas, or right-click to refresh or hide the strip. With more than four subscriptions, the four nearest their limit show and the rest are counted under More quotas ([#28](https://github.com/nornzach/oh-my-pi-gui/issues/28)).

### Changed

- Bundled agent rebuilt from monorepo `59e27303`, on upstream omp main after v18.13.1 (`6163dff1`). Among upstream's changes: pressing Esc on a busy session keeps queued messages from extensions and agents, resuming a conversation that continued in a new file opens the copy with the newest turn, `@` mentions of PDF, Word, Excel, PowerPoint and EPUB files attach their text, and image descriptions use the least expensive vision model instead of the first one in the catalog.

### Fixed

- On Windows, file links to another drive open the file. A `file:///E:/…` link previewed `C:\E:\…` and failed to read, and a link written as `E:\…` or `E:/…` did nothing when clicked ([#27](https://github.com/nornzach/oh-my-pi-gui/issues/27)).

## [0.9.30] - 2026-10-27

### Added

- **Rosé Pine** theme: the dark Rosé Pine palette for the whole window, in Settings → Theme. — thanks [@ItsLemmy](https://github.com/ItsLemmy) ([#24](https://github.com/nornzach/oh-my-pi-gui/pull/24))
- Web addresses and file paths in replies and tool output are links. A click opens a web page in the Browser panel and a file in the Files preview at the named line (`src/app.ts:42`, `#L42`); ⌘/Ctrl-click opens it in your browser or default app. Right-click opens, reveals in Finder, or copies the link or path. Paths become links only when they exist ([#27](https://github.com/nornzach/oh-my-pi-gui/issues/27)).
- Right-clicking selected text in a reply or tool output offers **Copy**.

### Changed

- Clicking a file path in a tool card previews it in the Files panel; ⌘/Ctrl-click opens it in the default app as a plain click did before.
- Bundled agent rebuilt from monorepo `b5a2c108`, on upstream omp v18.13.1 plus the fork's sign-in fixes for Open in Browser and MCP re-authorization. Among upstream's changes: `tools.restrictedFolders` makes every action on a listed folder ask for approval in every mode, `/pause` shows what is still running across subagents, advisors wait out timed rate limits instead of dropping their review, and task subagents no longer receive `AGENTS.md` files when the session has extra workspace roots.

### Fixed

- The Agents card above the message box shows only while an agent is working, and **Pinned Agents** in Settings now applies to it: Off hides it, Collapsed shows the summary, Full lists every agent. Finished agents stay in the Agents tab ([#25](https://github.com/nornzach/oh-my-pi-gui/issues/25)).
- Usage reset times read like the CLI's, such as `resets in 5d 2h` instead of `resets in 7328m 42s`. Other times over an hour, such as job and goal timers, also show hours and days ([#26](https://github.com/nornzach/oh-my-pi-gui/issues/26)).
- Signing in from **Open in Browser** no longer asks for a pasted code after you press Done: the dialog waits for the browser and closes by itself once you're signed in. If the browser can't reach the app, paste the code into the same dialog.
- Cancelling **Open in Browser** while re-authorizing an MCP server stops the re-authorization, without an error message.

## [0.9.29] - 2026-10-26

### Added

- Each row in the Agents tab says the agent's type and number, its model with the reasoning level, and its tokens and cost, as the agents card above the message box does ([#23](https://github.com/nornzach/oh-my-pi-gui/issues/23)).

### Fixed

- **All** in the Agents tab lists agents in the order they were spawned, so new agents land at the end instead of mixing in with the agents of earlier task calls ([#23](https://github.com/nornzach/oh-my-pi-gui/issues/23)).
- **This turn** keeps every agent spawned since your last message after it finishes, including agents spawned by an agent from an earlier turn ([#23](https://github.com/nornzach/oh-my-pi-gui/issues/23)).
- The bundled agent runs on Bun 1.4.4, so it no longer trusts certificates from the compromised eMudhra intermediate CAs (CVE-2026-91403) and no longer carries the Brotli decoder out-of-bounds write (CVE-2026-111497).

### Changed

- Bundled agent rebuilt from monorepo `08a26683`, on upstream omp v18.13.0 plus the fork's RPC queue fix and the saved subagents of reopened sessions. Among upstream's changes: a subagent's result up to 11,500 characters reaches its parent whole, waiting on a subagent shows its run time, cost and stage, `grep` can leave paths out with `!`, and compaction no longer repeats on small context windows.

## [0.9.28] - 2026-10-26

### Added

- **Subagent pages**: click a subagent anywhere to open its page in a tab beside its session. It shows the agent's conversation, live while it works, with Stop, Revive, Open beside and Keep open, and the title bar shows its parents, status and facts. A page only reads: it never acts on the session.
- **Agents in the sidebar**: each open session lists this turn's agents under its row, background tabs included: five at most, then a count of the hidden working and failed ones. Once a later turn starts none, the session keeps its earlier agents behind a closed arrow with a count. Resting on an agent row shows its status, current step and last steps.
- **Agents tab in the right drawer**: this turn's agents or all of them, as a list or a graph, with pause, stop and expand, and a dot for a working agent or an unseen failure.

### Fixed

- Closing a session and reopening it keeps its agents, with their names, outcome, model, tokens and conversations, and its "Todos updated" rows. An agent still running when the session closed shows as aborted.
- Finished agents no longer vanish from the sidebar, and parked agents no longer count as running.
- Launching the installed app with a folder (`omp ~/code/x`, or `open -a omp --args ~/code/x`) opens that folder instead of Work mode.
- On a fresh profile, new sessions appear in the sidebar without a restart.
- Deleting a session no longer leaves an empty "Untitled" row in its place.
- Pressing Escape at the "Close tab?" prompt for a running tab no longer stops the run it was protecting.
- A split pane's ✕ removes that pane instead of the other one.
- Clicking a session's row while one of its agent pages is shown returns to the conversation.

### Changed

- A session's menu has one Open action; "Open in new tab" and the hover + are gone.
- Bundled agent rebuilt from monorepo `79e6760b`: upstream main has no new commits since 0.9.27 (still past v18.12.6), plus the fork's RPC queue fix and the saved subagents of reopened sessions.

## [0.9.27] - 2026-10-25

### Added

- **Scheduled tasks**: ask the agent to do something on a schedule ("check the dashboard every weekday at 9") and it drafts a task you confirm, edit or decline, or create one from **Scheduled tasks** in the sidebar. Tasks run on their own in the background, read-only or in their own git worktree, end with a short report, can run a shell check, and land in a review queue when they changed files. Runs, reviews and an insights page (success rate, cost, runs per day, recent failures) live in the same window, with notifications and a dock badge for what needs you. Slots the computer slept through are recorded as missed, never replayed.
- **Overview tab in the right drawer**: opening the drawer now lands on an overview of the session. It shows how full the context is, the folder, branch and model, uncommitted files, what is running (the agent, subagents, side questions, todo progress), and the state of each MCP server, with links to the full views. Chat tabs show only context, workspace and running work.
- **Context breakdown by category**: `/context` and the usage popover beside Send now show one stacked bar and a row per category (messages, tool schemas, system prompt, system context, skills) with tokens and share of the window, plus the auto-compact buffer and free space, matching the compaction threshold the strategy bar shows.
- **Side questions in the right drawer**: a Side questions tab lists this session's `/btw` topics and shows each full thread, where you can follow up, stop, copy, or branch an answer into the main conversation. `/btw` on its own opens the tab, and closing the `/btw` window no longer stops the answer: it keeps streaming in the drawer. — thanks [@Sakura1618](https://github.com/Sakura1618) ([#21](https://github.com/nornzach/oh-my-pi-gui/pull/21))
- **Select sessions in bulk**: turn on Select in the sidebar, or ⌘-click and ⇧-click sessions, then archive, unarchive or delete them together. ⌘A selects every shown session and ⌫ deletes; deleting asks first, counts off its progress and leaves running sessions alone. Archived sessions move to their own collapsible section.
- **Find in the conversation**: Edit → Find (⌘F) opens a find bar over the transcript with a match count; Enter and ⇧Enter (or ⌘G and ⇧⌘G) step through the matches. In the browser panel ⌘F still searches the page.

### Fixed

- Sessions no longer drop out of the sidebar when a slow list read answers after a newer one.
- A session whose first line is longer than 4 KB keeps its folder instead of landing in a nameless group.
- The sidebar no longer holds thousands of files open: it watches session files only and lets go of logs older than a day.
- Opening a global search result lands on the matching message instead of stopping short of it.

### Changed

- The shortcuts window labels the menu-bar shortcuts and lists the find and session-selection keys.
- Bundled agent rebuilt from monorepo `6484c767`, with no change in behavior: upstream main has no new commits since 0.9.26 (still past v18.12.6), plus the fork's RPC queue fix.

## [0.9.26] - 2026-10-24

### Fixed

- **A manual `/compact` or handoff no longer makes the agent look unavailable**: slow commands (compaction, handoff, a compacting plan approval, sign-in, MCP and plugin actions) no longer hold every later command in a queue, so state reads, transcript loads and Stop keep answering while they run. Moving to another point in the conversation is refused until a compaction or handoff finishes, instead of moving the session under it ([#19](https://github.com/nornzach/oh-my-pi-gui/issues/19)).
- **An auto-retried run keeps your prompt**: the prompt and the failed attempt no longer vanish from the transcript after a retry, and the "retrying" row clears as soon as the retried run starts.
- **Add row works for number maps** such as `task.agentSoftRequestBudget`: the new row stays a draft until it has a key and a value instead of saving an empty value the setting rejects ([#20](https://github.com/nornzach/oh-my-pi-gui/issues/20)).
- A reply you stopped reads "Stopped" with Retry instead of a red "Request failed" card.
- Failed and interrupted tool steps are colored in the transcript and named for screen readers.
- Checklist items no longer show a bullet next to their checkbox; unlabeled code blocks no longer claim "plaintext" or show an empty header.

### Changed

- **Slow operations show their progress**: compaction, handoff, provider sign-in and a summarizing branch switch show an animated status with the elapsed time, a hint when the wait runs long, and Stop where it can be cancelled. A manual compaction or handoff gets a card in the chat with a progress track, and the title bar reads "Working" while it runs.
- **Opening a tab shows a proper loading screen** instead of a small spinner at the top of a blank page: an animated mark, what is happening, the elapsed time, and placeholder rows shaped like the conversation.
- Your message's time, copy, edit and fork buttons sit under the bubble and appear when you hover the message.
- Bundled agent built from monorepo `fbde92e4`: upstream main past v18.12.6 (no new upstream commits since 0.9.25) plus the fork's RPC queue fix above.

## [0.9.25] - 2026-10-23

### Fixed

- **The app no longer freezes when several agents stream at once**: the GUI now asks the agent for incremental streaming updates instead of a full copy of the reply so far on every token, and subagents report progress instead of every token they stream. Long or parallel streams could flood the app until commands timed out and the window stopped responding ([#19](https://github.com/nornzach/oh-my-pi-gui/issues/19)).
- **Background tabs no longer look stuck after you switch back**: a tab shown again resets its "waiting for the model" timer instead of counting thousands of seconds from before you left, and a tab whose run finished while it sat in the background settles within about 15 seconds instead of showing a live run forever.

### Changed

- While a tool call's arguments stream in, its card reads "tool call" until the agent names the tool.
- Bundled agent rebuilt from upstream main past v18.12.6 (monorepo `290010dc`): `/resume` cancels the previous session's background jobs; `/memory clear` no longer wipes other projects' memory; `grep` says when it trims matches; web `read` retries with another user agent on 403/429; a project-wide LSP rename no longer corrupts files edited outside omp; llama.cpp discovery also finds llama-server's new default port 9931; and `dd … of=/dev/null` no longer triggers the critical-command prompt.

## [0.9.24] - 2026-10-22

### Added

- **Ask and remember approvals**: a fourth approval mode. Permission prompts can remember a file or folder grant for this session or across sessions, shown as their own rows in the dialog; `/forget-approvals` clears remembered grants.
- **Live job widgets**: background jobs render a live card in the Jobs window — sparklines with reference lines, progress meters, stage text and stat blocks, driven by the agent's `widget` model role.
- Subagent task rows show the step the subagent reports working on plus a self-estimated completion percentage.
- **Collapsible providers in the model picker**: each provider is now a dropdown. The current model's provider opens with the picker, and providers you expand stay open across opens. While you search, every matching provider is open and can be collapsed for that query. A collapsed provider that holds the current model shows a check mark. — thanks [@jtmano](https://github.com/jtmano) ([#18](https://github.com/nornzach/oh-my-pi-gui/pull/18))

### Fixed

- **Blocking prompts raised in a background tab are no longer lost**: approvals, confirmations, host-tool calls and plan proposals emitted while a tab is parked now reach the app — previously the request was dropped in the main process and the agent waited forever on a dialog nobody saw. Blocking dialogs from any tab now surface globally; editor-text and title mutations still apply to their owning tab.
- **Dialogs can no longer hide under full-screen surfaces**: modal overlays (approvals, command palette, conversation search) now sit on a dedicated z tier above settings and PR-center windows — a confirmation could pop beneath an opaque page and look like it never appeared.
- A stale response can no longer be routed into a restarted sidecar that never asked for it.

### Changed

- Bundled agent rebuilt from upstream through **v18.12.6** (monorepo `566a0d96`): Esc no longer revives the agent when a background job completes; in-flight tool results survive compaction and session switches; `set_todos` persists across restore and compaction; MCP tools can no longer run twice after a reconnect; `/mcp reauth` works over RPC so a broken OAuth server can be repaired without restart; startup defers tool-only extensions so the composer accepts input sooner; killed and timed-out subagents can be revived by messaging them; mistyped slash commands no longer trigger similar ones; GitLab merge requests work with `/review` and `/annotate`; and `providers.cacheRetention` can extend the OpenAI prompt cache to 12 hours.

## [0.9.23] - 2026-10-19

### Added

- **Russian interface localization**: a third interface language joining English and 中文, chosen from an explicit language picker. Covers all renderer strings, settings schema labels, and native menus/tray; technical terms (MCP, model names, tool ids) stay English per `docs/localization/ru.md`. — thanks [@AG-albino](https://github.com/AG-albino) ([#16](https://github.com/nornzach/oh-my-pi-gui/pull/16))
- PR CI: a `localization` workflow now runs typecheck, the test suite, and a production build on every pull request. — thanks [@AG-albino](https://github.com/AG-albino) ([#16](https://github.com/nornzach/oh-my-pi-gui/pull/16))
- **Config warning banner**: problems in `settings.json` that the terminal app shows as a banner now surface in the app too, so a mistyped key or dead credential stops failing silently.
- **Drag files into the composer**: dropping files on the input area inserts them as `@`-mentions (paths with spaces are quoted).
- **Edit & resend from a message**: user message bubbles offer an edit action that puts the text back into the composer and forks the session from that point — the terminal's history-edit flow without leaving the window.
- **Command palette parity**: the palette now covers `/effort`, `/slow`, `/pin`, `/wt`, `/seance`, `/cleanse`, `/trace`, `/open`, `/ratchet`, `/modelpreset`, `/skillful`, `/extended-context` and `/record`, and adds missing MCP / marketplace / advisor / git subcommands. `/git` keeps the diff view and can also open the full terminal git UI; `/advisor configure` opens the shared configuration screen in a terminal overlay.
- **Window recording**: `/record` captures the window to a WebM video — the desktop counterpart of the terminal's session recording. A REC chip in the title bar stops and saves the take.
- **Usage reset credits**: the usage window can redeem banked provider resets — the `/usage` reset picker from the terminal.
- **Advisor badge**: a status eye next to the model chip shows when the advisor is watching (and when it has yielded), with live cost in the title bar.
- **Dedicated tool cards** for `checkpoint`, `rewind`, `context_notes`, `new_context`, `learn`, `manage_skill`, `security_scan` and `ida` replace the generic key/value dump.
- Extensions that open their own interactive screens now work in the app: they run in a terminal overlay instead of silently doing nothing.

### Changed

- Bundled agent rebuilt from upstream through **v18.12.2** (monorepo `72ca21f9`): paged file reads keep content at the spill threshold, resumed edits reject column-cut lines, native web reads keep collapsed sections, finalized reasoning survives providers that stream no deltas, and image/video chips render with proper emoji glyphs.
- The config-source disclosure under each setting now appears only when a project/launch/runtime layer actually overrides the value — "default" and "set globally" no longer repeat under every row.
- Chinese copy audit: agent terminology unified to 代理 across the interface, a mistranslated sidebar button ("New task" was "新对话"), full-width punctuation, and 96 unused locale keys removed.

### Fixed

- Stopping a window recording no longer hangs when the capture already ended, and a denied screen-recording permission explains where to enable it instead of showing a raw DOMException.
- `/wt` can create a worktree on the default branch with no arguments — previously the palette forced a branch prompt the terminal doesn't require.
- The `manage_skill` tool card no longer announces a created/updated/deleted skill while the operation is still running.
- Settings that can never take effect in the app no longer appear: Vim editing mode, Markdown read previews, stream server/redaction, and cleared-draft recall.

## [0.9.22] - 2026-10-17

### Added

- **Approve for this session**: when a tool call can be approved for the rest of the session, the approval dialog adds a button for it, so matching calls stop asking until you start a new session.
- The Jobs window shows subagent jobs nested under the task that runs them, like `/jobs` in the terminal, with a running count.
- `/seance <session id|path>` consults a saved session without resuming it, using the session's saved model unless you add `--model`.
- Chinese labels for the new **Auto Prewalk**, **Auto-prewalk target** and LSP **Request Timeout** settings.

### Changed

- Bundled agent rebuilt from upstream through **v18.11.3** (monorepo `8c0ef7e5`): three-way tool approval, automatic prewalk (`prewalk.auto`), a configurable LSP request timeout, and assorted fixes.

## [0.9.21] - 2026-10-15

### Added

- **Terminal in the side panel**: the ⌘J panel gains a **Terminal** view that opens a shell in the tab's folder (**+** opens more). Agent commands that wait for input (`pty: true`) open there with a hint, so you type the answer and the agent gets the result.
- **The agent works with your terminals**: ask about "the error in my terminal" and it reads what your shell shows; dev servers and watchers it starts run in their own terminal (robot icon) that you can watch or close, and it can stop them again.
- **Browser in the side panel**: a **Browser** view with an address bar (a URL, a local port like `localhost:5173`, a file path, or a search), back/forward/reload, several pages, DevTools and open-in-default-browser. The agent's `browser` tool opens and drives its pages there instead of a separate Chromium, so you can watch it work or take over; the panel switches to a page the agent opens in front, while pages it opens in the background leave your view alone. Sign-ins persist across restarts.
- **The agent can work on the page you have open**: ask it to "check this page" and it uses your page in the panel instead of opening a copy, then hands it back. Pages the agent is driving show an **Agent** badge.
- **Links open beside your work**: links in replies and tool output open in the Browser view; ⌘-click (Ctrl-click) opens them in your default browser.
- The side panel widens to fit the Browser view, and a dialog or menu over the panel shows a still of the page instead of being hidden behind it.
- **Browser keys work like a browser**: with a page focused, ⌘R reloads the page (not the app), ⌘L jumps to the address bar, ⌘[ / ⌘] go back and forward, and ⌥⌘I opens DevTools (Ctrl/Alt/F5/F12 equivalents elsewhere); app shortcuts such as ⌘J keep working.
- Web addresses a command prints in the Terminal view, like a dev server's `Local:` URL, are links that open in the Browser view.
- Notifications move beside the Browser view instead of appearing behind the page.
- **Find in page**: ⌘F (Edit → Find in Page…) searches the page the Browser view shows, with a match count; Enter / ⇧Enter or ⌘G / ⇧⌘G (F3 / ⇧F3) step through matches and Esc closes the bar. A web app with its own ⌘F, like an online editor, keeps it.
- **Pages rest when out of sight**: pages you are not looking at — in the background, with the side panel closed, or with the window minimized or covered — sleep like a browser's background tabs and stop using CPU. A page the agent is working in stays awake until it has been idle for 30 seconds, even with the window covered or minimized.
- Pages the agent works in behind the scenes get a desktop-size window (1280×800 at least), so a narrow side panel never hands it a phone layout.
- **Memory**: a window (sidebar, or ⌥⇧M) shows what omp remembers about a project. Turning it on reads the project's idle sessions with live progress; then write notes omp follows as standing instructions, keep or edit the lessons it captured, see which sessions it learned from (forget or restore any of them), update on demand, or erase the project's memory. A meter shows how much of it fits in each session.
- **Learned skills to review**: skills omp writes for itself are active straight away and wait in Memory → Skills with a count in the sidebar. Review each, see exactly what changed since you last looked, edit, switch off or remove it.
- **Search conversations** (⇧⌘F, sidebar or command palette): finds what you or omp said in any session — never tool output — answered per message with the matches highlighted, in this project or all of them. ↵ opens the session scrolled to that message and marks it; ⌘↵ opens it in a new tab. Recent searches are one keystroke away.
- **Live dictation**: words appear as you speak and land at the caret as each phrase ends, with the live-streaming Nemotron model, the local Whisper and Parakeet models, or a cloud dictation model. The first use shows the model download. Enter or **Done** finishes, Esc discards, and Send waits until dictation is over.

### Changed

- Bundled agent rebuilt from upstream through **v18.11.0** (monorepo `e3270da6`): session entries record which omp build wrote them, agent `structured: true` frontmatter, and assorted fixes. An auto-cleared todo list is now hidden rather than erased, and a tab can cancel or steer only the subagents it started itself.

### Fixed

- Signed builds could be denied the microphone for dictation; the app now carries the macOS microphone entitlement.
- In narrow windows the side panel drawer was see-through over the title bar, and its header buttons could drag the window instead of responding to clicks.

## [0.9.20] - 2026-10-12

### Changed

- Bundled agent rebuilt from upstream through **v18.10.1** (monorepo `c0b153d8`): codex gpt-6.1-sol default window raised to 500k, running agents and jobs merged into one status counter, model catalog refresh, and assorted fixes.

- **No more tab limit**: open as many tabs and windows as you like — the old 10-tab ceiling is gone, a restored session brings back every tab, and a restored tab only starts its process when you open it.
- **Background tabs speak up**: when a run finishes in a tab you are not looking at you get a short "“…” finished" notice, and a failure shows its error; desktop notifications follow the same completion/error settings as the visible tab. A tab retrying after a provider error shows an amber dot, a failed one a red dot until you open it.
- The tab strip keeps **⋯**, **+** and the chat/worktree buttons pinned at its end however many tabs are open, scrolls to the tab you switch to, takes the mouse wheel, and no longer shows a scrollbar.
- A run that retries after the same provider error shows one error card with the attempt count instead of a stack of identical cards.
- The model picker ends with **Add models or providers…**, which opens Providers.
- The queue chip above the composer lists only lanes that hold messages ("Steering 1", not "Queued 0 · Steering 1").
- **New look**: neutral graphite (dark) and white (light) default themes with one clear blue accent, the system font (SF Pro on macOS), and larger reading text — replies at 15px, interface text no smaller than 11px.
- Your messages appear as right-aligned bubbles; step summaries read as one line ("3 steps complete ›") with a slim guide when expanded; tables, code blocks and inline code are lighter and use sentence-case labels instead of all-caps headers.
- The composer is a single rounded surface with round controls and a round send/stop button.
- **Composer never wraps**: attach, full-screen editor (⌃G) and prompt history (⌃R) live behind one **+** button, the send/stop cluster keeps its place at every window width, and while a task runs Stop stands alone until you type a follow-up. In narrow windows the model picker keeps its name instead of collapsing to a bare arrow.
- The line under the composer pairs the context strategy with how full the context is ("6% of 128k"); the model is named once, in the picker.
- **Waiting and errors**: the wait for a reply is one quiet "Waiting for the model" line (elapsed time after 5s, a Stop button once it stalls) instead of a terminal-style Esc hint; provider retries show a countdown, the attempt and Stop; a failed reply is a clear error card with **Retry**. Retry and failure toasts now appear only for tabs you are not looking at.
- After a run that edited files, the conversation ends with "N files changed +x −y · Review", which opens those edits in the review panel.
- The title bar's usage figures are one quiet readout (tokens · cost · time, zeros left out) with the full breakdown on hover.
- The turn map sits beside the scrollbar, appears from three turns on, and steps aside in narrow windows; turns are evenly spaced.
- Sidebar, tabs and the Workspace panel are calmer: status shows as a small dot (finished past sessions show none), keyboard shortcuts appear on hover, and tabs are single-line pills.
- **Redesigned sidebar**: Code and Work switch with one click from a segmented control, **New task** leads the list, app-wide tools (capabilities, providers, usage, stats, shortcuts, feedback) open from a single **More** menu instead of pushing your tasks down, and every task shows how recently it was used. Project folders turn into a disclosure arrow on hover, and row actions take the place of the time only while you point at them.
- **Review toggle in the title bar** (top right, mirrors the sidebar toggle; ⌘J still works) shows how many files the checkout has changed and replaces the sidebar's "Open workspace" row.
- **Redesigned review panel**: it holds **Changes** and **Files** only, and Working tree refreshes itself when a run finishes. Changes has one menu for Working tree, Session edits, Edit history and Artifacts. Each changed file is a card with its status letter, name, folder and +/− counts; small change sets open fully, larger ones expand per file or all at once, headers stay pinned while you scroll a long diff, and unified/split applies everywhere.
- **Files** preview shows line numbers and offers copy path, @mention and open externally as compact buttons; search shows file name and folder separately.
- **Logs** moved out of the side panel into their own window (title bar **⋯** menu or the `logs` command). They read as time, level and message, with each record's extra fields folded into one dim line you can click to expand; level filters show their counts, and records are filed by their real level instead of by any "error" word inside them.
- Settings forms sit on a centered column so each switch stays beside its label; all switches share one size and glide when toggled.
- Motion is smoother: dialogs, menus and toasts settle in on a single long-deceleration curve, new turns rise gently into place, and live work labels ("Thinking", running steps) shimmer instead of flashing color.

### Fixed

- A long draft or an opening dock card no longer pushes the latest turn under the composer.
- A tab you open while it is retrying shows its retry countdown and attempt instead of "Waiting for the model".
- `/compact` on a session too small to compact says so as a notice and no longer puts `/compact` back in the composer as if the message were lost.
- Step summaries read "1 step complete", not "1 steps complete".
- The welcome screen no longer clips under the tab strip in windows around 720–820px tall, and an empty composer in a narrow split pane no longer shows a scrollbar.
- Working-tree diffs no longer show git's `index …` header line as part of the file.
- Working-tree diffs now load for projects opened through a symlinked folder (such as `/tmp` on macOS); every file used to fail with "File resolves outside this checkout".
- Slash-command completion accepts digits and `:` in the query, so `/p4` finds `skill:p4-case-rename` (and argument completion works for digit-named commands) instead of never opening.

## [0.9.19] - 2026-10-11

### Changed

- Bundled agent rebuilt from upstream through **v18.9.1** (monorepo `bfe63c0b`, ~1,100 commits since v18.8.6): configurable extra context files (`contextFiles.extra`, e.g. `AGENTS.local.md`), `retry.fallbackOn` to restrict model fallback to quota errors only or to non-quota errors, saved Codex/Claude rate-limit resets can be listed and redeemed (`omp usage reset`) with expiry warnings and background auto-redeem, structured async job metadata, and judge improvements including new OpenAI Decisions and Workers AI judges. Fixes that matter to the GUI include RPC sessions no longer keeping stale MCP tool lists after servers change, sessions no longer stuck busy when a retry-related session write fails, plugins installing from non-GitHub Git URLs, the first prompt keeping prompt-cache coverage while MCP servers start up, `grep` finding matches past the first 512 bytes of long lines, and snapcompaction no longer leaving too little context room.
- **Settings page**: complete Simplified Chinese coverage — every visible setting label, description, group title and enum option now renders in Chinese (about 200 strings added), including the settings introduced by this upstream range.
- **Settings page hides controls that only affect the terminal UI** and did nothing in the GUI: composer predictions, OSC 7501 program status, bare exit/bare slash commands, thinking-block expansion, subagent live preview, SVG figures and auto-graph tables.

## [0.9.18] - 2026-10-09

### Changed

- Bundled agent rebuilt from upstream through **v18.8.6** (monorepo `ba05fea6`, ~500 commits since v18.8.0): Claude Haiku 5.5 joins the smol tier, per-model compaction limits can be set from the model hub, sessions recorded inside a removed worktree reopen in the checkout that owns them, and resumed Claude sessions keep their thinking configuration and prompt cache.
- No GUI-side changes; this release carries the upstream agent update.

## [0.9.17] - 2026-10-08

### Added

- **Streaming `/btw` side questions**: the Side Question dialog streams the answer as it is written, keeps follow-ups in the same side conversation, and offers **Stop answer** while it runs. Answers are saved to the session's shared `/btw` history, so the terminal UI and the GUI see the same topics. Closing the dialog mid-answer stops it, so the next question is no longer rejected as "still running"; a turn that fails or is stopped before any text shows why instead of an endless spinner.
- **Context strategy row under the composer**: one line shows the running model, its window, the compaction strategy and the method that will really run for that model (for example "Kimi K3 256K 262.1k · Balanced · Image archive at 222.8k"). Click it to switch between Balanced, Preserve detail and the experimental Notes-backed mode, tune the compaction threshold and how much recent history is kept verbatim, and toggle automatic compaction and larger-model promotion. A quiet dot recommends Preserve detail for models without server-side compaction, whose defaults would otherwise archive history as images and truncate old tool output.

### Changed

- Bundled agent rebuilt from upstream through **v18.8.0** (monorepo `97990a6c`, merge `185562f4`): upstream's `/btw` history and streaming protocol (`btw_delta`/`btw_record`, `get_btw_history`, `btw_cancel`), per-credential logout (`get_logout_accounts`), and the native addon now embedded in memory at compile time. Upstream published the 18.8.0 natives for every platform, so no target compiles natives from source this release.
- **Sign out** in Providers follows upstream's per-credential logout: it lists the provider's stored accounts and removes each, so the row's meaning ("log out of this provider") is unchanged.
- Calmer motion throughout: transcript turns, tool cards, panels and empty states appear in place instead of sliding or cascading in; dialogs, menus and toasts use short fades without bounce or backdrop blur; hover and press change color only.
- Streaming replies render formatted as they arrive — bold, inline code, lists, tables and code blocks take their final shape immediately instead of flashing raw Markdown and reflowing when each paragraph completes. The caret is a thin, softly blinking bar at the end of the live line.
- The sidebar keeps Commands, Agent Hub, PR Center and Workspace in view and folds the app-wide tools under **More**; Settings moved to the sidebar footer and opens on the GUI preferences page.
- The composer keeps model, thinking, approval and modes inline at narrower widths (labels collapse to icons first), so opening the workspace panel no longer hides them behind "…".
- Command Center rows show an icon for their category instead of the same slash on every row.
- New tabs show their start screen while the agent starts, instead of a spinner on a blank page; tabs resuming a session still wait for its history.
- The conversation column is narrower (about 110 characters of prose per line) and the composer aligns with it; a prompt's copy/branch actions float on its edge on hover instead of reserving empty space under every message.
- The title bar hides usage figures until a session has spent something, and gives the session title priority in narrow windows.
- The Modes menu describes each mode in one line; Agent Hub's model override and prewalk read as clickable fields.
- Settings: switches are legible in both themes, the per-row "Reading the existing Agent setting" note is gone (the section intro explains it), the paste threshold is a compact field, and the capabilities page no longer leaves a gap beside Quick actions.

### Fixed

- Text fields drew a second focus ring inside their focused border: global focus and transition styles now sit below Tailwind utilities in the cascade.
- The title bar showed "New session" after the first prompt while the tab and sidebar already showed the conversation title.
- Long tab titles no longer scroll on hover; the full title is in the tab tooltip.
- PR Center no longer repeats its title inside its own header, and the Diff panel's empty states use the panel's text size.
- Providers no longer shows a red "model lists could not be refreshed" warning on a fresh install; refresh problems are reported, in amber, only for providers you signed in to or configured.
- The selected session in the sidebar is a filled row instead of an outlined box that looked like a focus ring.
- **Session tree dialog crashed on long sessions** (`Maximum call stack size exceeded`): the tidy-tree layout recursed once per message depth and computed each node's depth with an O(n²) walk-up, so opening the tree on a tens-of-thousands-entry session overflowed the call stack and froze the renderer. Both the depth pass and the layout walk are now linear iterative passes. Same fix applied to the subagent DAG layout the code was ported from.
- **Branch into conversation** from `/btw` inserted the provider's raw reply (duplicate text parts, redacted reasoning) instead of the answer shown in the dialog, and an answer that arrived after being stopped could still be branched. It now branches exactly the visible answer, and only from a completed turn.

## [0.9.16] - 2026-10-06

### Added

- **Windows release CI** (`.github/workflows/release-windows.yml`): builds the NSIS installer, portable exe, and `latest.yml` on `windows-latest` at release publish — dispatchable for existing tags — smoke-tests the sidecar, verifies the PE architecture, guards the locale-pak set (issue #12 regression guard), and launches the packaged GUI to fail on a dying renderer. — thanks [@mwyborski](https://github.com/mwyborski) ([#14](https://github.com/nornzach/oh-my-pi-gui/pull/14))
- **Session model recovery.** Upstream now refuses to resume a session on a different model when its saved model is gone (provider removed, signed out, model retired). Opening such a session from the sidebar, ⌘P picker, or a deep link shows a dialog naming the missing model and offering to reopen it bound to your current model, instead of a dead-end error. A sidecar restart onto such a session — which upstream now aborts at boot — respawns once on your default model (`--model @default`) with a warning toast, instead of crash-looping the tab.
- **Live voice transcript history**: the Live Voice dialog keeps a scrolling transcript of the call (incremental turns shown dimmed until final) and shows the active voice, instead of only the latest line.

### Changed

- Bundled agent rebuilt from upstream `main` through v18.6.2 (monorepo `ca3a7196`, merge `f8bcc259` + a build-tooling commit): RPC `open_session`/`switch_session` accept an explicit `provider`/`modelId`, resumed sessions fail closed on an unavailable model, `/thinking` level picker, attachment-only session titles, `models.yml` `compat.statefulResponses`, and Windows bash cancellation fixes.
- Live voice now speaks upstream's wire protocol (`live_phase`/`live_levels`/`live_transcript`/`live_end` frames, `live_mute`); the fork's `live_update` snapshots, `live_toggle_mute`, and `get_live_state` are retired. Cancelling while connecting ends the call without an error toast.
- `build:omp` recognizes the natives addon's post-link version stamp through the loader's own `version-sentinel.js`, so a locally built or newly stamped addon is no longer mistaken for a stale one.
- Windows and Linux release CI no longer depend on upstream publishing the `@oh-my-pi/pi-natives-*` npm leaf: when the pinned version is absent, the runner compiles the addon from `crates/pi-natives` (both x64 ISA variants) before building the sidecar.

## [0.9.15] - 2026-10-02

### Changed

- Bundled agent rebuilt from upstream `main` at monorepo merge `a859518c`: RPC user input now flows through a single ordered pipeline (`dispatchOrderedUserInput`) that hooks extension `input` handlers, skills, and built-in slash commands before admission; a new `goal` command and goal-mode state land in `get_state`; `fork` accepts an optional `entryId` and refuses while the session is busy; session-change commands (new/switch/drop/branch/fork) quiesce pending goal continuations before switching.

### Fixed

- **Blank window on Windows (issue #12)**: `electronLanguages: [en]` in the electron-builder configs matched none of Electron's `locales/*.pak` basenames (`en-US.pak`, not `en.pak`), so the build stripped **every** Chromium locale file. Chromium hard-requires `locales/en-US.pak` and aborts the renderer without it — the window drew for an instant, then stayed black. Removed `electronLanguages` from all three configs, so packages ship Electron's stock locale set again (verified: the shipped v0.9.14 payloads have an empty `locales/`; the same binaries run with paks restored). — thanks [@mwyborski](https://github.com/mwyborski) ([#13](https://github.com/nornzach/oh-my-pi-gui/pull/13))
- `bun run build` failed after `electron-vite build` on Windows: `check-main-bundle.ts` resolved its bundle with `URL.pathname`, which keeps a leading slash (`/E:/…`) on Windows. Now uses `fileURLToPath`. — thanks [@mwyborski](https://github.com/mwyborski) ([#13](https://github.com/nornzach/oh-my-pi-gui/pull/13))

## [0.9.14] - 2026-10-01

### Added

- **Feedback dialog** reachable from the sidebar, the Help menu, the command palette, and the crash page — collects a detailed report and opens a prefilled GitHub issue in the browser. No token is embedded; sign-in happens on github.com. Optional environment info and the recent-error log tail are previewable before anything leaves the app.

### Fixed

- **Black screen on Windows** (and any GPU crash): a dead GPU process now relaunches the app with software rendering, and a renderer that crashes past the reload cooldown offers a native restart dialog instead of a black window. `--disable-gpu` / `--enable-gpu` force the mode. (issue #12)

### Changed

- Bundled agent rebuilt from upstream `main` (monorepo merges `ae326c53`, `5abd0e9f`), adding queued-message promote/remove commands, `predict_word` completion, `cancel_subagent`/`steer_subagent`, native Windows clipboard paste, and session-file ownership fixes; RPC `prompt` responses now acknowledge at admission.
- The GUI opts into upstream's `set_ask_dialog` protocol so extension ask dialogs keep working under the new wire contract.

## [0.9.13] - 2026-10-01

### Changed

- Bundled agent rebuilt from upstream `main` (monorepo merge `4e3ed70b`), adding Factory Droid login and fixing role fallback chains and queued prompts during rewind.
- The stats dashboard's Behavior page is now **Frustration**, matching the redesigned stats API: annoyed / at-the-assistant / angry rates overall and per model version.

### Fixed

- Stats **Sync** no longer fails with `405 Method Not Allowed`, and its toast now reports the finished sync's real message and file counts instead of an instant "0 messages".
- The Providers page shows the subscription-window table again.

## [0.9.12] - 2026-09-30

### Changed

- Bundled agent rebuilt from upstream `main` beyond omp 18.4.4 (monorepo merge `a8ee6852`), adding model presets, live queue-update events, delta message updates for RPC hosts, and cache-warming controls.

### Fixed

- Large conversations now restore correctly when switching tabs.

## [0.9.11] - 2026-09-30

### Added

- Native capability panels expose model roles, extensions, MCP, SSH, security, and session controls.

### Changed

- Bundled agent upgraded to omp 18.4.4.
- Background sessions remain active until the agent reports that all work has settled.
- Platform download links now resolve explicitly to the matching macOS or Windows build.

### Fixed

- Large session transcripts now restore through bounded pages instead of overflowing the RPC response.
- Bundled macOS sidecars are executable-signed for reliable app packaging.

## [0.9.10] - 2026-09-24

### Added

- **Windows x64 packaging**: download an NSIS installer or portable executable with the bundled `omp/18.3.0` sidecar.

### Changed

- **Cross-platform sidecar startup**: Windows resolves `omp.exe`, keeps the inherited tool environment, hides sidecar consoles, and registers the `omp://` protocol in installed builds.
- **Windows release metadata**: NSIS update metadata and blockmaps are generated alongside the installer and portable artifact.

### Fixed

- **Cross-platform icon generation**: Windows `.ico` output no longer requires macOS `iconutil`; macOS `.icns` generation remains unchanged.

## [0.9.9] - 2026-09-24

### Added

- **Coordination tool views**: `wait`, `read proc://…`, `write agent://…`, and process control writes now render as compact, structured cards instead of generic text or file operations.

### Changed

- **Bundled agent upgraded to omp 18.3.0**, including background-job coordination, wait/protocol support, explicit process cancellation, and Apple Foundation Models discovery on supported Apple Silicon systems.
- **Execution details stay bounded**: coordination cards summarize status and expose focused scrollable details without taking over the transcript.

### Fixed

- **Upstream protocol parity**: GUI tool dispatch now recognizes the current `wait` and internal `proc://`/`agent://` protocols while retaining legacy `hub` transcript rendering.

## [0.9.8] - 2026-09-22

### Added

- **Bilingual feature tour**: refreshed English and Chinese documentation includes 24 matching-language screenshots captured with isolated, synthetic demo data.

### Changed

- **Bundled agent upgraded to omp 18.2.8** with expanded browser automation, buffered cloud transcription, faster credential scanning, and more reliable aborted LSP requests.
- **Smoother interactions**: streaming Markdown, common dialogs, popovers, hover feedback, and panel entrances stay visually stable as content updates.

### Fixed

- **Model and provider refresh**: switching models, signing in or out, and adding, editing, or removing custom providers update the originating session's model and account views without stale responses undoing newer state.
- **Live accounting**: context, cost, and cache values refresh during runs; measured context usage remains visible when model capacity is unknown.
- **Conversation follow**: new output follows the viewport at the bottom without pulling readers out of scrollback, and jump-to-latest reliably resumes following.
- **Settings and dialogs**: IME-safe keyboard handling, layered Escape behavior, focus recovery, confirmation dialogs, and scrollable layouts make controls more predictable.
- **Packaged startup and recovery**: bundled configuration dependencies are available at launch, custom-provider writes are atomic, and off-screen saved windows recover to usable bounds.
- **Statistics resilience**: unexpected list responses no longer crash the statistics view.

## [0.9.7] - 2026-09-21

### Added

- **Bundled agent upgraded to omp 18.2.7**: semantic `find` search, `^model` delegation, configurable specialist model roles, batch evaluation/judgment, and `omp stream` livestreaming in the bundled Core.
- **Model Roles window** now lists backend-filtered eligible models grouped by kind, split into chat and specialized sections, and hides roles the backend marks hidden.
- **Delegation chips**: models tagged with `^` in a message render as chips on your message in the transcript.
- **Chinese labels** for all Core settings and options newly added upstream (find, generation rate, stream, judgment, title spinner, spelling, and more).

### Changed

- The `/drop` session command is now `/delete` in the command menu (the `drop` alias still works).

### Fixed

- **Stats dashboard** no longer shows a dead-end "stats unavailable" error while the bundled stats server finishes its first-time re-index after an upgrade; it now stays in a loading state and recovers on its own.

## [0.9.6] - 2026-09-14

### Changed

- **Bundled agent upgraded to omp 18.1.20** with the latest upstream provider, collaboration, speculative execution, and tool interaction updates.

### Fixed

- **Model switching**: slow switches have more time to finish, and connection failures display an error.
- **Quota display**: Kimi and other providers with unspecified quota units show the known usage percentage instead of an internal `unknown` label.
- **Math rendering**: TeX formulas render correctly in replies and restored history, stay together while streaming, and scroll within narrow windows.

## [0.9.5] - 2026-09-07

### Fixed

- **History restoration**: reloading a restored task shows its transcript even when task metadata arrives before the ready event.
- **Preference reliability**: slow startup reads cannot undo a chosen theme or font; failed proxy and launch-profile saves preserve edits and never trigger a premature restart.
- **Concurrent task updates**: completed subtasks and live goal state survive delayed refreshes, and retired tasks cannot send commands to their replacements.
- **Settings navigation**: search results for proxy and launch parameters open Advanced; concurrent workspace profile edits preserve each other.
- **Desktop navigation**: workspace links cannot replace the application with an untrusted document.
- **Rule editing**: empty Bash approval and interception rules use an object editor; terminal-only spelling controls are hidden and new Core settings have Chinese labels.

- **Task isolation**: delayed replies, queued input, modes and collaboration updates stay with the task that requested them.
- **Reliable input**: running tasks retain send and stop controls; uncertain delivery preserves the draft and prevents accidental duplicate submission.
- **Settings and dialogs**: eight searchable settings groups remain accessible at narrow widths, with consistent focus and truthful security states.
- **Session actions**: sharing previews match uploads; imports and handoff retries avoid duplicates; file changes distinguish repository state from edit history and virtual output.
- **Statistics**: request history supports stable pagination, and usage separates current context from the complete session journal.
- **Desktop boundaries**: typed sharing, voice and side questions retain their preview or start step; unavailable context limits show as unknown, and statistics connect only to the bundled service.
- **Startup and recovery**: delayed setup checks no longer cover an open dialog, and restarting the core preserves unsent drafts even when its session identity changes.
- **Notifications**: transient notifications stay clear of the composer's send and stop controls.

- **Formatted write previews**: overwrite diffs match the final file after automatic formatting.
- **Extension choices**: selection dialogs display option descriptions while returning the original choice to the agent.
- **Continuous conversation rendering**: replies, steering, and follow-ups keep their content and order when multiple lifecycle events arrive together.
- **Context maintenance**: automatic compaction refreshes history without clearing resumed work, and long context summaries open on demand.
- **Transcript continuity**: switching tasks restores the reading position and expanded process groups; earlier errors remain available in history.
- **Appearance controls**: GUI fonts scale transcript text consistently, density no longer zooms the page, and terminal palettes apply only when explicitly enabled without leaking across tasks.

### Changed

- **Redesigned GUI themes**: eleven coordinated palettes with clearer text, quieter surfaces, and matching transcript and terminal colors.

- **Bundled agent upgraded to omp 18.1.13**: includes Muse Code subscription support, memory scope isolation, corrected Astra context windows, and more reliable tool calls and retries.
- **Retry and shell settings**: GUI settings include waiting for quota resets and per-command approval of simple `&&` chains; long retry waits show a scheduled time and keep notifications brief.
- **GUI settings**: theme, density, and accessible colors use application preferences; terminal-only display options are hidden, and proxy and launch configuration live under Advanced.

## [0.9.4] - 2026-09-04

### Added

- **Bash terminal images**: Kitty and Sixel graphics returned by the bundled agent render alongside command output, including multiple images.
- **Richer model and session details**: the model picker shows catalog names, descriptions, release badges, intelligence, and speed, while session info shows routed models and credit usage.

### Changed

- **Clone-first worktrees**: worktree tabs now honor omp's configured copy-on-write backend and fall back to a normal checkout when cloning is unavailable.
- **Current omp settings**: Settings includes Chinese labels for the new provider, reaction, skill, eval, image-question, and isolation controls.
- **Bundled agent upgraded to omp 18.1.10**: packaged sidecars include current Codex V2 metadata and cache handling, disabled-reasoning preservation, Plan Review mouse input, and subagent yield updates from monorepo commit `36732cf5ed`.

### Fixed

- **Agent reactions**: opening reaction emoji render as a badge on the preceding user message instead of ordinary assistant prose.
- **Eval image output**: images returned by eval-backed browser, computer, JavaScript, and Python runs render alongside their text output.

### Removed

- **Obsolete vision controls**: removed the retired `/vision` menu and legacy `inspect_image` settings after omp moved image questions to `read <image>?q=<question>`.

## [0.9.3] - 2026-09-01

### Added

- **Sharpshooter memory controls**: Settings now exposes the model, consolidation interval, and context injection limit for project decision memory.

### Changed

- **Clearer session navigation**: workspace folders, chat icons, nested task alignment, and stronger active states make the sidebar hierarchy easier to scan.
- **Bundled agent upgraded to omp 18.0.11**: packaged sidecars include the latest provider compatibility, model discovery, Anthropic context management, and z.ai OAuth fixes from monorepo commit `6655097656`.

### Fixed

- **Work conversation settlement**: streamed turns stay visible until the persisted transcript replaces them by entry ID, preventing replies from disappearing or rendering twice.
- **Immediate prompt feedback**: user prompts render locally before a slow RPC settles and hand off to the persisted transcript exactly once.
- **Workspace creation intent**: choosing a workspace from New task always opens an agent task instead of occasionally creating a chat.
- **Modal Escape handling**: Escape closes the topmost dialog after IME composition ends instead of being ignored by stale key-code state.
- **Theme overlays**: session theme accents are reapplied consistently after changing or restoring the global theme.

## [0.9.2] - 2026-08-27

### Added

- **Two-session split view**: drag a tab onto the workspace or use its context menu to run two isolated sessions side by side or stacked, with a resizable, keyboard-accessible divider and restored layout.

### Changed

- **Bundled agent upgraded to omp 18.0.6**: packaged sidecars now include current provider, browser, task, streaming, TUI, and runtime fixes from monorepo commit `ef0bd7d84a`.

### Fixed

- **Completed-turn reconciliation**: a reply that finalizes while streaming now remains one conversation turn instead of appearing twice.
- **Provider configuration cancellation**: cancelling an edit exits the provider configuration flow instead of repeatedly reopening it.
- **Recovered conversation errors**: reactivating a conversation keeps partial output but removes stale interruption and network error boxes from older turns.
- **Todo transcript progress**: status updates replace the existing Todo history row instead of stacking one row per progress step.

## [0.9.1] - 2026-08-23

### Added

- **Branch to a new tab**: user and assistant message footers can copy the conversation through that exact turn into an independent session and open it in the current window without changing the source session.
- **Plan save-only review**: plan approval suggests a topic filename, saves the reviewed Markdown, exits plan mode, and reports when a fresh session is cancelled or fails instead of claiming success.
- **Context cleanup and image publishing controls**: `/shake thinking` removes reasoning history, while Settings exposes usable nested JSON configuration for the complete image URL broker with masked credentials.
- **Native writing assistance**: the composer and expanded editor enable platform spelling, autocorrect, sentence capitalization, and native replacement suggestions.
- **Shared session pins**: pinning a GUI session keeps the bundled agent's pinned-session list in sync without losing concurrent updates from other windows or the CLI.
- **Model benchmark**: run the bundled omp TTFT, prefill, and decode benchmark from a native GUI results table.

### Changed

- **Bundled agent upgraded to omp 18.0.0**: packaged sidecars now include the current upstream runtime plus RPC plan-save, thinking-only context shake, entry-id branching, and race-safe shared session pins from monorepo commit `d9e6bdaa2d`.

### Fixed

- **Independent conversation navigation**: expanding task or agent docks no longer compresses the left-side turn navigator or extends it behind the composer.

## [0.9.0] - 2026-08-22

### Changed

- **Bundled agent upgraded**: packaged sidecars now carry omp 17.4.0 plus the marketplace RPC features from monorepo commit `a7b2784898` — plugin metadata/themes on the catalog, and post-mutation activation verdicts computed from the installed-plugin runtime snapshot.
- **Assisted updates for unsigned macOS builds**: ad-hoc-signed apps now download the architecture-matched DMG, show progress, verify its release-metadata SHA-512, open it in Finder, and explain the safe manual replacement flow. Certificate-signed builds retain Squirrel's restart-and-install path ([#3](https://github.com/nornzach/oh-my-pi-gui/issues/3)).

### Added

- **Plugin marketplace**: browse plugins with author/license/category/tags metadata and clickable repository/homepage links; installs ask for confirmation before granting local execution rights, and executable plugin changes restart their originating tab when idle (or after the running turn) before refreshing state.
- **Declarative plugin themes**: plugins can ship a `gui.theme` token map; tokens are validated against the transcript palette and layered over the active theme, with the agent theme winning conflicts.

### Fixed

- **Manual compaction RPC**: submitting `/compact` now uses the long-running compaction channel instead of falsely failing after the prompt RPC's 8-second timeout while compaction continues.
- **Cold-start theme flash**: a pre-paint script applies the saved color scheme before first render — dark-theme users no longer see a white flash on launch.
- **IME-safe abort**: Escape during CJK candidate composition dismisses the IME instead of aborting the running turn.
- **Session stats staleness**: switching sessions clears the previous session's token/cost readout immediately, and a late response from the old session can no longer repaint it.
- **External-link scheme guard**: links opening a new window only launch http(s) URLs, blocking arbitrary protocol handlers from renderer surfaces.
- **Sidebar performance**: collapsed workspace groups no longer build their session rows into the DOM on every background refresh.

## [0.8.4] - 2026-08-21

### Changed

- **Bundled agent upgraded to omp 17.4.0**: packaged sidecars now include the latest upstream context-maintenance, provider, tool, and runtime fixes from monorepo commit `8a4f72647a`.
- **Context-maintenance parity**: settings now expose current compaction ordering, asynchronous compaction, extended-context, and eval background options, while transcript summaries show the selected method and before/after token counts.

### Fixed

- **Session and extension recovery**: aborting an active retry clears its pending UI and server retry state, and fire-and-forget extension UI updates no longer retain stale tab ownership.
- **macOS first-launch override**: release bundles are now completely ad-hoc signed, preserving Gatekeeper's user-override flow instead of being rejected as a corrupted bundle when no Developer ID certificate is available ([#2](https://github.com/nornzach/oh-my-pi-gui/pull/2) by [@Brandon168](https://github.com/Brandon168)).

## [0.8.3] - 2026-08-20

### Changed

- **Bundled agent upgraded to omp 17.3.8**: packaged sidecars now include Qwen reasoning-effort fallback handling, catalog routing fixes, compaction boundary hardening, MCP OAuth reauthentication discovery, model and provider refreshes, and updated usage aggregation from monorepo commit `943bb49462`.
- **Code / Work navigation**: the sidebar now switches between project-bound Code sessions and a full-agent Work lane backed by a GUI-managed default workspace; the main sidebar action creates an Agent, its adjacent quick-chat action creates a tool-free Chat, and saved Chats remain visible in their global sidebar section. Chat creation also remains available from the tab strip, shortcuts, command palette, and native menu.
- **Unified session search entry**: the sidebar header now opens the existing global session picker with metadata, fuzzy, project-path, recency, and full-transcript matching instead of maintaining a weaker duplicate inline filter.
- **In-app file preview**: local file links in rendered responses now open the Files drawer; Markdown renders as formatted content, while SQL and other text files use the code view with external-open and @mention actions retained.
- **Live session metrics**: the title bar now shows total tokens, cost, cache-hit rate, and actual execution time for the active session, while management actions move into the collapsible sidebar navigation.
- **Context usage meter**: the composer shows live used/available tokens and the popover adds an accessible progress bar plus explicit used and remaining totals.
- **Opt-in provider discovery**: new custom providers no longer fetch `/v1/models` automatically; model discovery is an explicit choice, preventing a single manually configured model from expanding into hundreds of upstream entries.
- **Simplified settings navigation**: removed the decorative workspace/logo header so settings navigation starts directly with its useful sections.

### Fixed

- **Wide click targets**: press feedback no longer scales full-row buttons away from the pointer, so execution summaries, task/agent disclosures, and other wide menu rows reliably receive their click at either edge.
- **Workspace dock disclosures**: task and multi-agent card headers now collapse from the full row or right chevron even after entering focused "view all" mode; the separate back action remains available for returning to the summary without collapsing.
- **Workspace drawer resizing**: the right-side divider now measures from the window edge instead of recursively shrinking against the drawer's own width, so dragging left grows it and dragging right reduces it without snapping closed.
- **Stable execution disclosures**: reasoning/tool summaries now stay exactly where the user leaves them across live status updates, virtualization, and live-to-final row replacement instead of auto-opening and auto-closing during a run.
- **Extension status output**: transient extension status pills no longer float over composer controls; extension widget text still uses the shared terminal-output renderer instead of exposing raw escape codes.
- **Model pricing input**: zero, leading-zero decimals, and arbitrary fractional prices such as `0.014` remain editable instead of being erased or rewritten mid-entry.
- **Transcript action placement**: user-message timestamps and copy actions render below the bubble instead of escaping into the right side of wide layouts.

## [0.8.2] - 2026-08-18

### Changed

- **Bundled agent upgraded to omp 17.3.7**: packaged sidecars now include brokered extension file-write/delete fallbacks, restored configurable stats-dashboard binding, refreshed GPT context/pricing data, paid xAI/SuperGrok defaults for Grok 4.6, and the corrected xAI chat User-Agent from monorepo commit `e9e2fa8b10`.
- **Frame-paced streaming presentation**: live replies now coalesce IPC bursts onto browser frames, promote complete Markdown paragraphs/code/math into parse-once blocks, keep only the unfinished suffix lightweight, and reveal new text with a subtle fade plus a smooth breathing caret instead of 200ms chunk jumps. Agent-event delivery now runs at a stable ~30 Hz, while finalized content and manual scroll positions remain unchanged.
- **Responsive composer controls**: thinking level, fast mode, approval mode, and session modes now stay expanded across the toolbar whenever its measured width can hold them; only narrow composers fall back to the compact overflow menu, including live transitions when sidebars or the window resize.
- **Compact composer placement**: removed the redundant keyboard-shortcut caption below the composer and tightened its outer spacing so the input sits closer to the window footer.
- **Simplified window chrome**: removed the redundant bottom status strip and moved the keyboard-shortcuts entry into the top toolbar, giving the transcript and composer the full window height.

### Fixed

- **Tool-card path links**: clicking a path whose file no longer exists now surfaces an error toast instead of failing silently (`openPath`/reveal both no-op on missing paths).
- **Bash trailer stripping**: the wall-time notice is removed wherever it sits (the agent appends it before intermediate notices like timeout-clamp and pty fallback) instead of leaking into the output block when it is not the final line.
- **Escape-sequence gate**: output carrying only OSC escapes (window titles, hyperlinks) is parsed and stripped now too, instead of printing raw `\x1b]…` bytes.
- **Undefined theme tokens**: the conversation-navigator focus ring referenced `--omp-focus-ring` and the security finding detail referenced `--omp-shadow` — neither token exists; both now map to defined tokens (`--omp-accent`, `--omp-shadow-md`).
- **Sidebar interactions**: the dragged sidebar width persists across sessions; clicking elsewhere or pressing Escape cancels a pending inline delete confirm; Escape clears the search box; session status dots carry translated tooltips (previously raw English status strings).

## [0.8.1] - 2026-08-16

### Changed

- **Bundled agent upgraded to omp 17.3.5**: the packaged sidecars now use the native PDF backend, updated provider/model catalog, one-shot retry hardening, stale Agent Hub activity signals, and extension-handler timeout settings from monorepo commit `0107a9eb22`.
- **Native macOS menu-bar mark**: the generic colored status dot is replaced by a crisp Retina π template icon that automatically follows light, dark and selected menu-bar states.
- **Recent-first navigation**: sidebar sessions and workspace groups now move dynamically by last use, persist that MRU order across restarts and package updates, retain pinned-first priority, and preserve relevance ordering while searching.
- **Quieter execution history**: each reasoning/tool run now folds into one lightweight inline activity summary instead of a stack of nested cards and scroll boxes; active work opens for progress, then both successful and failed runs collapse to an outcome summary with full details available on demand.

### Fixed

- **OMP 17.3.5 GUI parity**: PDF page screenshots returned by the upgraded native `read` tool now render inline, stale Agent Hub registrations are labeled as having no active turn and remain cancellable, and the new extension-handler timeout setting is localized instead of silently degrading to raw schema text.
- **omp 17.3.5 sidecar builds**: the GUI packager now follows upstream's native PDF implementation and no longer calls the removed MuPDF generation/reset scripts, so upstream syncs can rebuild the bundled agent instead of failing before compilation.
- **Live provider catalog**: login, logout, and custom provider/model add, edit, or delete operations now invalidate and refresh every provider/model selector; slow discovery finishes update the GUI automatically, upstream failures are shown in Providers, explicit refresh bypasses the cache, settings dropdowns no longer retain process-lifetime option caches, and custom OpenAI or Anthropic Messages providers can populate models directly from `/v1/models` without a manual model row.
- **Clean, consistent tabs**: the disposable empty startup chat now disappears after a real tab opens (including layouts saved by older builds), while drafts and genuine sessions remain protected; restored tabs carry their transcript path before delayed session metadata arrives, so labels reliably use the same renamed-title/first-message fallback as the sidebar and truncate long text with the full title available on hover.
- **Persistent tab workspace**: the open top-tab order and active session now survive app restarts and package replacement; stale workspaces are discarded and missing transcripts fall back safely instead of reopening a random project.
- **Single waiting indicator**: model-response, retry, and compaction waiting rows now show one loading animation instead of duplicating it in the transcript timeline.
- **Single execution indicator**: each active turn or execution phase now owns at most one loading animation; timeline groups, expanded tools, read previews, todo rows, PR checks, the title bar, and the active tab use static status dots instead of stacking duplicate spinners and pulses.
- **Thinking level selection**: nested effort options now dispatch before the parent runtime-settings menu dismisses them, and explicit picker/cycle changes synchronize both the configured selector and effective effort from the authoritative RPC receipt instead of leaving stale state behind.
- **Fresh local packages**: every packaging command now rebuilds the Electron app first instead of silently reusing an old `out/` directory.
- **Default startup tab**: untargeted launches and new windows now open a fresh, unnamed global chat without inheriting a random recent workspace or auto-resuming its session; the chat's internal process cwd is no longer presented as a selected workspace.
- **Streaming transcript reading position**: any manual scroll-up releases tail following immediately; live-row growth no longer competes with native browser anchoring, and finalizing a streamed response preserves the virtual row identity instead of snapping an unpinned reader to the bottom.

## [0.8.0] - 2026-08-14

### Changed

- **Felt-quality visual language** (plan 22): one accent family — dark mode is the night version of the light theme instead of a separate cobalt-blue product; surfaces get a clear hierarchy (warm paper canvas, sidebar one step darker, user bubbles with a visible hairline border, code blocks that read as inset rather than page); card borders strengthened; hover/press states change only color and alpha with shared motion tokens (`--omp-motion-fast` / `--omp-motion-med`), now lint-enforced so layout never shifts on interaction.
- **Session switching feels like turning a page**: the outgoing transcript stays on screen until the new session's transcript is ready — no blank flash; sidecar events arriving mid-switch are dropped instead of appending onto the outgoing transcript; hydrated transcripts patch in place when delivery identities match, eliminating the second paint after tab restore.
- **Conversation navigator**: a stack of anchor buttons (timestamp + preview) along the transcript lets you jump between turns in long sessions; it compacts beyond 32 anchors and collapses into a dense rail beyond 64.
- **Execution groups**: completed reasoning/tool phases collapse to a single-line disclosure, while live and failed work auto-opens so current progress and actionable errors are never hidden.
- **Goal control strip**: a compact persistent bar in the dock carries the session's active goal and its controls.
- **Context usage popover**: the token/context readout moved out of the title bar and status footer into a popover anchored to the composer (accent-dot indicator on its button); the status footer's minimal mode is now path-only.
- **Markdown**: user-authored prompts no longer parse single-dollar inline math, so SQL/JSONPath expressions like `$.field` stay literal; display math (`$$…$$`) still renders.
- **Settings schema labels**: updated for omp 17.3.x — per-agent advisor (`task.agentAdvisor`) label added, stale `advisor.subagents` label removed.
- **Sidebar rows**: session and workspace titles no longer compress into scrolling labels on hover; full-row titles stay readable with overflow-aware action buttons.
- **Bundled agent**: the sidecar is rebuilt from the monorepo fork tracking upstream omp 17.3.3.

### Fixed

- Session-switch races: events could append onto the outgoing transcript while the new one hydrates, and tab restore could repaint the entire transcript a second time.
- Model thinking display: reasoning level and context usage no longer duplicate across the title bar, status footer, and composer surfaces.

## [0.7.5] - 2026-08-13

### Changed

- **Agent and chat navigation**: chat history now lives in a dedicated global section instead of appearing under workspace projects; workspace groups, counts, delete operations, and “new here” actions are agent-only, while saved chats preserve their chat kind when opened in a tab.
- **Large execution-dock summaries**: Todo and Agents share one scroll owner, summarize large collections into bounded previews, preserve actionable and urgent rows, and expand one card into a focused full-list view without squeezing the composer behind nested scrollbars.
- **Codex-style sidebar tasks**: workspace and session titles use the full row until hover compresses them into overflow-aware scrolling labels beside their action buttons, workspace rows reveal a one-click new-agent button on hover, session clicks open in tabs by default, and idle background tasks can be renamed or deleted while other tabs continue running.
- **Secondary text hierarchy**: session-list titles now use smaller, quieter typography, expanded reasoning content renders smaller, dimmer, and without bold emphasis, and the sidebar utility bar now aligns with the main status footer height.
- **Model token accounting**: the model stats table now shows exact uncached input, output, cache-read, and cache-write token counts plus cache hit rate for cost analysis.
- **English and Chinese GUI localization**: completed bilingual coverage for native menus, settings and dynamic schema options, onboarding, notifications, accessibility text, tool renderers, and shared application surfaces, with persisted language selection synchronized across renderer and main processes.

### Fixed

- **Fresh agent sessions**: new agent tabs now start with empty session state even when the project enables CLI auto-resume; replaced background sessions discard their old transcript, draft, title, approval, and extension UI snapshots; and old subagents no longer reappear after an in-place session reset.
- **Safe sidebar task actions**: saved chat sessions now open in chat tabs, and automatic compaction is treated as busy so affected tasks cannot be renamed or deleted mid-operation.

## [0.7.4] - 2026-08-12

### Fixed

- **Edit tool summaries**: freeform hashline and apply-patch invocations now derive edited paths from their payload headers, so collapsed transcript rows and streaming fallback headers no longer render without a target file.
- **Transcript timeline spacing**: timestamped phase markers now reserve enough row height and use a tighter marker-to-time stack, preventing adjacent completion and background-task markers from overlapping.
- **Transcript delivery identity**: `agent_end` payloads that contain post-maintenance rewrites of already streamed tool results are now deduplicated by stable delivery fields, preventing a full result and its `[Shaken]` replacement from rendering as separate conversation rows.
- **Conversation hierarchy**: composer mode controls now collapse into one stateful menu, prompt bubbles size to their content, queue management uses a wider layout with full-size controls, and repeated identical notices coalesce into a counted toast.
- **Provider credential editing**: provider-row edit actions now resolve the exact editable resource. Custom `models.yml` providers open their own configuration, while registered API-key providers such as Tavily and DeepSeek reopen their credential flow instead of opening an unrelated custom-provider form or exposing no edit action.
- **Todo transcript snapshots**: automatic cleanup after all todos complete now clears only the live state and preserves the final completed snapshot instead of appending a contradictory "Todos cleared" row.
- **Live todo transcript updates**: successful todo tool results now update the active todo state and append the transcript snapshot immediately, without waiting for the run to finish or the session to be reopened.
- **Editable, sortable pending messages**: the message-queue panel now edits plain steering and follow-up text in place, keeps reorder controls visible without hover, persists the visible order through the agent queue RPCs, and rolls back optimistic changes when RPC responses or transport calls fail.

## [0.7.3] - 2026-08-11

### Changed

- **Global surface unification**: content surfaces are now colorless by policy — cards, rows, chips, panels, and page sections render transparent over the canvas and separate with hairline borders, while paint is reserved for the canvas, navigation chrome, floating overlays (modals/menus/toasts), interaction states, semantic fills, code blocks, and form fields. The policy is written into `styles/global.css` and enforced by `scripts/lint-surfaces.mjs` (wired into `bun run check`), so static grey fills can no longer creep back in.
- **Unified content column**: the transcript, composer, dock, settings, and management pages now share one centered, viewport-adaptive container (`omp-column-reading` / `omp-column-workspace` in `styles/components.css`) with a fluid gutter — replacing the transcript's asymmetric left-rail gutters and the settings window's per-tab max-widths, so every page aligns the same way at every resolution.
- **Unified type scale**: UI text across chat, tools, panels, settings, dialogs, and layout now uses the six-step `text-omp-*` scale (defined in `global.css`, enforced by the surface lint) instead of ~990 ad-hoc raw pixel classes.
- **Live execution state moved into the conversation**: todos, plan review, subagents, and the message queue now render as collapsible live cards in a dock between the transcript and the composer instead of hiding behind the workspace drawer. Todo editing (status cycle, inline edit, drag reorder), plan review (steps/raw, approve, per-step feedback), the subagent roster (list/graph, expandable transcripts), and queue management (reorder/remove/clear in a modal from the dock chip) keep their full capabilities; queued messages continue to render as inline bubbles at the transcript tail. The workspace drawer now carries only Diff, Files, and Logs, and command-palette entries (`todo edit`, `plan-review`) deep-link the matching dock card.

### Added

- **Todo change archive in the transcript**: every semantic todo-list change after session hydration inserts a compact snapshot row at its position in the conversation (expandable, read-only), so the evolution of the work plan is reviewable alongside the messages that drove it.
- **Cross-lane queue moves**: queue entries can switch between the steering and follow-up lanes from the queue manager (appended to the target lane's end via the extended `queue_move` RPC).
- **Dock height budget**: the dock region caps at 45% of the window height with its own scroll, so simultaneous plan/todo/agents cards can't squeeze the transcript away.

### Fixed

- **Responsive conversation sizing**: the starter cards, transcript, composer, and title bar now shrink from the workspace's actual available width, switch to compact controls at constrained widths, and cannot expand the main canvas past the viewport or clip its right edge.

### Removed

- **Workspace drawer tabs**: Todo, Plan, Agents, and Queue tabs (and the composer activity strip) are gone; their surfaces live in the center dock. Existing `defaultPanelTab` preferences pointing at removed tabs fall back to Diff.

## [0.7.2] - 2026-08-10

### Added

- **Native management surfaces**: Settings now exposes dedicated Skills, MCP, Security Center, SSH Hosts, and Updates pages backed by native RPC instead of hiding these workflows behind commands.
- **Skills and operations controls**: inspect installed skills, enable or disable them by scope, preview their full instructions, audit the active repository, and manage reusable SSH targets from the GUI.

### Changed

- **Responsive application shell**: settings pages, center content, dialogs, drawers, tabs, and activity panels now size from the available viewport instead of fixed desktop measurements; wide displays use the space without stretching content into unreadable lines, while compact windows reflow controls and columns.
- **Quieter visual hierarchy**: management pages use the window surface as their canvas, reserve tint for selection and status, remove nested grey/green panel fills, reduce decorative borders, and let long previews grow with the page instead of clipping them into a short inset box.
- **Settings information architecture**: OMP capabilities, extensions, operations, configuration, and application concerns are separated into discoverable left-navigation groups with localized labels and search support.

### Fixed

- **Auto-update release discovery**: update errors are normalized into actionable UI state, and the release pipeline now publishes `latest-mac.yml`, ZIP payloads, and blockmaps alongside both DMGs so packaged clients can actually resolve and download the newest version.
- **Dialog and drawer containment**: stacked overlays share a single top-layer contract, preserve focus ownership, fit narrow windows, and keep every tab and footer action reachable without overflowing the viewport.
- **Skills, MCP, and inventory layouts**: removed fixed preview heights and oversized tinted containers that left most of the window empty or made content look disabled; empty, loading, error, and populated states now share the same responsive geometry.
- **Renderer presentation regressions**: compacted message/tool rows no longer reserve blank bands, and status, badges, cards, and navigation keep consistent contrast without unexplained dark or colored backgrounds.

## [0.7.1] - 2026-08-10

### Added

- **Six designed light themes**: Porcelain, Linen, Sage Paper, Sakura Mist, Glacier, and Sandstone add distinct low-glare palettes while preserving the complete GUI token contract.
- **Markdown image rendering**: assistant output can display remote, data/blob, and local image sources; local files are read through the bounded preload bridge and failures degrade to an explicit fallback instead of an empty block.

### Changed

- **Subagent workspace views**: the Agents drawer now presents a real parent/child spawn tree plus a graph view, uses the sidecar's concise UI label instead of dumping the full delegated prompt into the heading, keeps completed rows legible, exposes expandable transcripts, and derives elapsed time from the agent's own runtime sample so opening the drawer never restarts the clock.
- **Lower-churn streaming renderer**: text/thinking updates are throttled at the presentation edge, hidden or empty rows stay out of the virtual layout, and the transcript follows appended content only while the reader remains near the end.

### Fixed

- **Active-tab routing and hydration races**: tab status, session hydration, queue/subagent state, approvals, extension UI, composer drafts, and streaming snapshots are now applied only to the tab and session that own them. Fresh tabs can become usable even when their ready event beats the full route wiring, and rapid switches discard stale hydration replies.
- **Long-transcript session switching**: switching to a session anchors the transcript at its real end instead of an arbitrary virtualized position, while intentional user scrolling is preserved during subsequent streaming.
- **Composer dispatch isolation**: delayed submits, queued shorthand, paste blobs, and restored failures keep their originating tab/session identity and cannot leak into a tab selected after Enter.
- **Chat-tab workspace safety**: agent-only drawer tabs and modes are clamped out of tool-free chat sessions instead of showing stale data from the previous agent tab.
- **Unknown subagent statuses**: future or provider-specific status strings now degrade to a muted label instead of dereferencing missing metadata and crashing the renderer.

## [0.7.0] - 2026-08-08

### Added

- **Tab × worktree binding (plan/20)**: any tab can run in its own git worktree — parallel tabs never step on each other's files. Create via the tab strip's third button (⌥T) or a workspace group's menu: names a branch `omp/gui/<name>` checked out at `~/.omp/wt/gui-<name>-<hash7>` (swept by `omp worktree clear`). Bound tabs carry a branch marker, label by worktree name, and — on close — prompt to delete a clean worktree or force-delete/keep a dirty one (per-tab status reads ride a new tab-addressed RPC channel, never forcing a switch).
- **Git status segment in the footer**: branch plus `*unstaged`/`+staged`/`?untracked` indicators (TUI parity), live-polled from the active session and refreshed on run end / tab / cwd change; click to refresh.
- **PR Center (plan/21, ⌥P)**: a fullscreen panel for GitHub pull requests — rich list (CI health badges, author initial avatars, diff stats), markdown detail with per-check status, per-file lazily-loaded syntax-highlighted diffs, an AI-drafted create flow (title/body from the branch's commits, editable before submit), and one-click checkout that opens the PR in its own worktree-bound tab.
- **Upstream v17.2.10+ sync (112 commits)**: Chinese quota-exhaustion classification, ANTHROPIC_BASE_URL for chat, OAuth org re-login fix, concurrent extension imports, ACP legacy session resolution, hook-refusal and fallback-commit exit-code fixes, and more — all inherited via the bundled sidecar.

### Changed

- **Editorial execution timeline**: rebuilt the conversation renderer around narrated phases, stable virtual-row identities, compact status markers, quieter read/tool cards, refined typography, spacing, borders, light/dark colors, and clearer collapsed reasoning controls. Consecutive filler-only tool messages now merge into the surrounding phase instead of producing repetitive visual blocks.

### Fixed

- **White screen after replacing a running app**: packaged windows now fingerprint `app.asar` at launch and relaunch Electron when an installed update replaces those resources, preventing Chromium from mixing an old archive index with new bytes. The condition is recorded in the bounded runtime JSONL log with its trigger and resource identity.
- **Blank transcript bands and unstable streaming rows**: hidden tool results, punctuation-only deltas, and other zero-height messages no longer reserve virtualized space; tool-only live turns still appear immediately, and existing rows keep stable keys when history changes.
- **New-session and workspace menus**: outside dismissal now begins on the next pointer press, after the opening click has completed, so the sidebar `+` menu and workspace actions stay open and remain clickable.
- **Stacked dialog focus and Escape handling**: opening a dialog moves focus inside it, closing restores the trigger, and only the visually topmost modal/settings layer handles Escape or focus trapping.
- **Tab chip tracks the session's workspace**: switching a session re-roots the chip's cwd (previously frozen at the app's launch project for the tab's whole life).
- **Idle-tab close bypass**: clicking × on an idle tab skipped the confirm handler entirely — it now routes through it, so the worktree cleanup prompt can't be missed.

## [0.6.1] - 2026-08-07

### Added

- **Persistent runtime diagnostics**: React render failures, global JavaScript errors, unhandled promises, preload failures, failed page loads, renderer console errors, unresponsive windows, and renderer/GPU/utility process exits are now recorded as bounded, rotating JSONL at `~/Library/Application Support/@oh-my-pi/omp-gui/logs/gui-runtime.jsonl`. A root-level error surface shows the failure and log path instead of leaving an unexplained blank window.

### Fixed

- **White-screen recovery after renderer exit**: when Chromium's renderer process disappears while the Electron main process and sidecars remain alive, the window now records the exit reason/code and reloads the renderer automatically. Recovery is rate-limited to prevent a boot crash from becoming an infinite reload loop.
- **Packaged font loading**: the renderer CSP now permits bundled data fonts, removing a noisy startup error that could rapidly fill the new runtime log.

## [0.6.0] - 2026-08-07

### Added

- **Chat sessions — tool-free conversations**: new session type (`kind: "chat"` in session headers) for pure dialogue without tool access. Chat sessions isolate from agent sessions in the sidebar and switch dialogs, spawn with `--chat` flag, and render a trimmed composer (no slash commands, file refs, or queue syntax). New-tab menu offers Agent (workspace chooser) or Chat (direct tab) modes.
- **Workspace group management**: right-click any workspace header to pin/unpin (pinned groups float to top in pin order), rename (inline edit with check/cancel), or delete (with confirmation and session-file cleanup). Workspace aliases persist across restarts via `sidebar-prefs` store.
- **Session tabs — full parallel system**: tabs own independent sidecar processes with complete state isolation (session, run, queue, subagents). Background tabs execute autonomously with streaming dots and done badges; switching snapshots and restores full UI state. Type-isolated switching refuses cross-kind attaches (agent ↔ chat) and routes to a new tab of the correct type instead.
- **Session kind guards**: SessionIndex exposes `kindFor(path)` to distinguish agent/chat sessions; switch/open flows check kind compatibility and refuse or redirect mismatches (e.g., clicking a chat session while an agent tab is active opens a new chat tab instead of breaking the current run).

### Fixed

- **ContextMenu click-through race**: menu items now fire their `onSelect` handlers reliably — the dismiss listener switched from `pointerdown` to `click` so it no longer races menu item interactions and closes the portal before the action executes.
- **Session list churn**: SessionIndex watcher events debounce to 350ms trailing (one refresh max per burst) and swap silently — no loading spinner on background updates, no animation churn while agents stream session files.
- **Sidebar ghosting during reorder**: removed all View Transitions CSS rules; pin/rename/delete operations now update immediately without snapshot overlays or crossfade artifacts.

## [0.5.1] - 2026-08-06

### Fixed

- **Session-tabs hardening pass** (full architecture audit + click-through repro): session-file ownership is now tracked pool-wide and duplicate attaches are refused/redirected on every open path — spawn-tab, sidebar/session-picker switch, session-tree "switch to this point", and "open in new window" (a foreign owner's window is focused instead) — closing the double-attach that silently forked transcripts when two sidecars shared one session file. Extension-UI/approval and host tool/URI responses now route to the sidecar that RAISED the request (never the currently-active tab), so answering an approval while viewing another tab can no longer approve the wrong session. Resuming a session into a new tab skips the redundant `switch_session` when the sidecar already holds it, removing an unconditional-abort hazard for the first typed message. Closing a tab whose sidecar is mid-run now inline-confirms (✓/✕, 3s auto-cancel) instead of silently killing the work; `retryPending` clears on tab switch; a failed `SET_ACTIVE_TAB` surfaces an error toast and re-converges from `GET_TABS`; hydrate clears the zombie streaming bubble when returning to a background-settled tab and re-asserts the subagent subscription; tab chips label by session title with an `#n` suffix for untitled duplicates.

## [0.5.0] - 2026-08-06

### Added

- **Session tabs — multi-session parallelism inside ONE window**: each tab owns its own sidecar process (independent session, run, queue, and subagents), so a running task no longer forces a new window — press `+` in the new tab strip (below the title bar) to start a parallel session next to the current one, exactly the Claude Code / Codex model. Background tabs keep executing autonomously (a tab's streaming dot shows activity; a done badge appears when its run finishes while you're elsewhere); switching tabs snapshots and restores the full session state (transcript, todos, subagents, queue lanes, model state, composer draft) and reattaches the renderer to that tab's sidecar with zero duplicated event listeners. Tabs close individually (releasing their sidecar; pool cap of 10 is now shared across tabs and windows), the busy-session switch dialog now offers "open in a new tab" as the recommended parallel path, and sessions can be opened straight into a new tab.

## [0.4.1] - 2026-08-06

### Added

- **Auto-update flow**: the app now discovers, stages, and applies updates from GitHub Releases end to end. A banner announces new versions ("新版本 x.y.z 已发布") with per-version dismissal; downloads run user-initiated (`autoDownload` stays off) with a live progress bar (percent + transferred/total, differential via release blockmaps); a "重启安装" prompt applies the staged update via quit-and-install. Settings → 界面 gains an 应用更新 row (current version + manual check + live status). The main-process updater drives a single status machine (idle/checking/available/downloading/downloaded/not-available/error) replayed to every window; `OMP_DEV_UPDATE_CHECK=1` + `dev-app-update.yml` enables the same flow from `electron-vite preview` for development.

## [0.4.0] - 2026-08-06

### Added

- **Activity Dock — execution state is now visible**. A persistent ActivityStrip above the composer shows `➤ 队列 N · 引导 M` while messages are queued and `🤖 N 个子代理 ▾` while subagents run, each jumping to its drawer tab; queued messages also render as grey pending bubbles at the stream tail with one-click removal. A new **队列** drawer tab (riding the new `get_queue`/`queue_remove`/`queue_move`/`queue_clear` RPCs with stable per-lane queue ids) manages both lanes: dnd-kit reorder plus hover-revealed ▲/▼ move buttons and per-item × delete, per-lane clear, count badges. Queue state is pushed live over a new `queue_update` frame emitted on every queue mutation (enqueue/drain/remove/move/clear), so the strip, panel, and bubbles track drains instantly instead of going stale until the next prompt. Composer mode chips are now stateful (accent + check + live tooltips: plan state, goal objective, loop limit) and the footer gains active-mode badges (计划/目标/循环/vibe/暂停). The agents tab's instance cards are labeled by task/assignment instead of bare type names, with status badges, elapsed time, model, and view-messages/abort/revive actions.
- **Realtime voice, collaboration, and debugger windows** complete the last three previously TUI-only interactive surfaces. Voice mode now starts the sidecar's native live controller, streams phase/transcript/audio-level updates, supports mute, and tears down on close; collaboration can host or join editable/read-only relay sessions, display/copy/open share links and live participants, leave cleanly, and expose `/collab`/`join`/`leave`; the debugger console sends the complete DAP action schema through the agent's existing debug tool and renders structured results.
- **Native `/btw`, `/tan`, `/omfg`, and agent pause flows**: ephemeral side questions stream outside the transcript and can be copied or promoted into a branch, tangential work dispatches through the background-agent controller, repeated-behavior complaints run the interactive TTSR rule forge, and pause/resume uses a process-wide gate shared by the main turn and subagents.

- **Queue shorthand in the composer** (TUI `queue-input.ts` parity): drafts starting with `->` or `=>` show a "➤ Queue" chip, enumerated lists (`1.` / `i.` / `a.` sequences with uniform indent and punctuation) preview a "splits into N" badge, and submitting dispatches one queued message per item — first item prompts with `streamingBehavior:"followUp"` when idle, the rest follow up, images ride on the first item only. Bare `->` with no images warns instead of enqueueing; partial dispatch failures restore the remainder as a renumbered queue draft. The composer auto-inserts a newline after a bare prefix, and items that name extension commands route through `prompt` (the `followUp` path would reject them server-side).
- **Backward model cycling (⇧⌃P)** now truly cycles backward via the new `cycle_model.direction` RPC arg (previously it rode the forward cycle as a wire gap).
- **Retry last failed turn (⌥R / palette "Retry Last Turn")** now uses the new `retry` RPC — the server knows what "failed turn" means — replacing the client-side re-send, which remains available as the distinct palette action "Resend Last Message".
- **Native `/clear`**: typed `/clear` and the palette "Clear Context" action now drop the conversation context in place via the new `clear_context` RPC (keeping the session id), with the dropped-message count toasted and the transcript/context bar rehydrated. Previously `/clear` was an alias for starting a new session, and a typed `/clear` could fall through to the model as literal text while idle.
- **Per-agent abort and revive** in the Agent Hub (TUI hub `x`/`r` parity): live rows get an inline-confirmed abort, parked rows get a revive, both riding the new `abort_subagent`/`revive_subagent` RPCs with translated refusal reasons (advisor read-only, main agent, not found, not parked).
- **Paste "Save as file"**: the large-paste card's third action now persists the blob into the session's `local://` store via the new `write_local_paste` RPC (agent-side name allocation, multi-window safe) and inserts the `local://paste-N.md` reference for the agent to read on demand. Falls back to the inline marker on write failure.
- **Large-paste handling** (TUI editor parity): pasted text over 10 lines or 1000 chars collapses to a `[Paste #N]` marker with the blob held in memory and expanded inline at submit time on every dispatch path (prompt, bash, python, queue items). Past `paste.largeMenuThreshold` lines (default 100) an inline card offers "paste inline" or "attach as wrapped block" (`<attachment>`) with a head/tail preview; Esc takes the default.
- **Keyboard shortcut top-up**: ⌃T toggles thinking-block visibility (via `hideThinkingBlock`), ⌃Enter sends as follow-up, ⌥M opens the model picker, ⌥A opens the agent hub, and ⌘/ opens a new searchable keyboard-shortcuts panel — which is also the new native home of `/hotkeys` in the command palette (previously TUI-only).
- **Usage row segments**: TTFT (when the message carries it) and an HH:MM message time now render alongside tokens/cost/duration/throughput, honoring `display.showTokenUsage`.
- GFM task-list checkboxes now render in markdown (readonly), closing the sanitize gap that stripped `<input>` tags.
- **Session tree node actions**: every node now offers three actions via its corner menu — "Switch to this point" (`switch_leaf` RPC, TUI tree-selector Enter parity, works on any node and restores the target's draft into the composer), "Branch from here" (user nodes), and "Open in new window" (`fork_from` RPC: an independent session file containing only the path to that node, opened in a parallel window). Keyboard Enter switches (Shift+Enter summarizes the abandoned branch first).
- **Foreign session import** (⌘K → "Import External Session"): a wizard lists Claude/Codex sessions (titles, workspaces, times, message counts), multi-selects, and imports each as a fresh OMP copy via the new `list_foreign_sessions`/`import_foreign_session` RPCs — a single import opens it immediately. Sources are never modified; unavailable sources are greyed with the reason.
- **Composer completion chain**: the autocomplete menu is now a provider chain (TUI `getSuggestions` order) adding slash-command argument completion (static subcommands + usage hints, dynamic MCP-server-name/directory candidates via `get_command_arg_completions`), GitHub `#123` → `pr://`/`issue://` completion, and emoji completion (`:smi` popup from a lazily loaded shortcode table, `:name:` inline replace on the closing colon, western emoticons on a terminator, submit-time expansion of stragglers — all gated by `emojiAutocomplete`). Commands with `allowArgs: false` close the menu after the name, and a contextual usage hint row shows the command's/subcommand's usage while you type.
- **Ctrl+G editor dialog**: a fullscreen CodeMirror editor (markdown, history, soft wrap) for the draft — ⌘↵/Save writes back (expanded paste markers resolve to inline text and their blobs are consumed), Esc with unsaved changes arms a double-Esc discard guard, and an optional button round-trips the content through `$VISUAL`/`$EDITOR` via a main-process temp-file bridge.
- **Read-tool grouping** (TUI read-tool-group parity): consecutive collapsible reads fold into one card (`Read (N)` with a `├─/└─` tree, same-file selector merges like `path:1-5,7`, single reads render `● Read <path:sel>`), accreting across assistant messages until visible text/thinking, a non-read tool, or a user message breaks the run. Applies to both finalized history and the live streaming path in full-detail mode (compact mode's ProcessGroup still wins); expanding reveals the individual read cards with full content.
- **MCP server management** (Extensions panel): an add-server wizard (stdio/http/sse transports, per-transport fields with validation parity — names may contain `:`, optional pre-flight connection test) plus upgraded server cards (scope/transport/auth-state badges, command or URL, tool count, expandable last error) with per-card 测试连接 and 重新授权 actions riding the new `mcp_add`/`mcp_test`/`mcp_reauth` RPCs. Connection tests use a throwaway manager and never disturb the live set; reauth drives the existing browser/code dialogs and rejects concurrent flows with `oauth_busy`.
- **Marketplace management** (Inventory panel): add marketplaces by source (https/git/ssh/`owner/repo`/local path — bare names rejected client-side), refresh with cache-freshness notes, remove behind inline confirm, and install/upgrade/uninstall plugins from an expandable per-marketplace list — all via the new `marketplace_action` RPC with in-flight states and copyable failure detail.
- **Plugin config editor** (Inventory panel): plugin rows open a detail drawer with enable toggle, feature checkboxes, and a schema-driven settings form (enum/chip/KV editors, validated JSON fallback). Server validation errors render under the field without losing your input; secret values are write-only (never echoed); per-field reset restores defaults.
- **Keybinding remapping**: the shortcuts panel (⌘/) is now editable — click any remappable row and press a new chord, with user-user conflict errors and shadow-vs-default warnings, per-row reset and reset-all. Overrides are GUI-local prefs (never `keybindings.yml`), take effect immediately, and survive restarts. Chords require a real modifier so typing is never hijacked.
- **Launch profiles** (Settings → 启动配置): per-workspace sidecar launch flags — system prompt / append prompt, extra directories (native picker), tool whitelist, no-rules / no-LSP / plan-yolo, profile, session dir, config overlay — with a truthful effective-command-line preview and a busy-aware "restart now" action. A 12-flag denylist guarantees code-controlled flags (`--session`, `--mode`, …) can never be smuggled in.
- **Markdown code line numbers**: an optional gutter for code blocks in assistant messages (Settings → GUI), sharing the tool renderers' gutter component.

### Changed

- **Prompt-passthrough commands are now native GUI flows**: the last batch of palette entries that injected `/cmd` text and rendered TUI-style text replies has been replaced with real affordances — Workspace Directories dialog (list/add via native picker/remove/move-session, riding new `get_directories`/`add_directory`/`remove_directory`/`move_session` RPCs), Context Report dialog (per-category token bars, `get_context_report`), Active Tools dialog (grouped searchable list, `get_active_tools`), Share Session dialog (encrypted link with copy/open, `share_session`), Background Jobs dialog (`get_jobs`), Force Tool picker (`set_force_tool`/`get_force_tool`), and a bundled Changelog dialog. One-shot actions (`/prewalk`, `/fresh`, `/shake elide|images`, `/reload-plugins`) run new RPCs with toasts; `/dump` formats the transcript client-side into the clipboard; `/queue` prefills the composer's `->` shorthand; advisor/computer/vision/browser/todo submenus map to their real toggles/panels; mcp enable/disable/remove/reconnect and marketplace/plugin install actions ride the existing `mcp_action`/`marketplace_action` RPCs with refreshes. Remaining prompts are intentional: skill/custom/MCP-prompt text expansions, security subsystem (own panel round), `/session pin/delete`, and text-report leftovers (advisor status/dump, mcp resources/prompts) pending structured RPCs. `ssh list/add/remove` is honestly `unavailable` until an SSH surface exists.
- The debug console is now a structured debugger UI instead of a raw-JSON REPL: a sessions strip (auto-refreshed, selectable, status badges, guided empty state with launch/attach examples), an action bar (Threads/Stack/Continue/Pause/Step Over/In/Out/Output/Terminate with state-aware enablement), and typed result rendering (thread tables, numbered stack frames, session snapshot cards, output scrollback). The raw JSON request editor survives behind a collapsed "Advanced" disclosure.
- The command palette is fully localized: all 159 built-in commands and submenu items resolve labels/descriptions through the locale (zh + en) at menu-construction time and rebuild on locale switch, and category headers render via the existing `category.*` keys.

### Fixed

- **MCP servers, shell-exported API keys, and CLI tools configured by bare name now work in the packaged app**: the sidecar spawn merges the user's login-shell environment (dumped once via `$SHELL -ilc env` with marker-delimited extraction — rc-exported provider keys like `ANTHROPIC_API_KEY`, locale, and tool config fill gaps the launch env lacks, while PATH merges the probed shell PATH with existence-checked well-known bin dirs as fallback). Finder-launched apps previously inherited launchd's bare env, so `mcp:codegraph`-style servers died with ENOENT and rc-only API keys showed providers as unauthenticated while the terminal TUI worked. Proxy vars keep the v0.3.1 precedence chain, and an explicitly exported launch env always wins. The external-editor round trip resolves `$VISUAL`/`$EDITOR` through the same probe and spawns with the merged PATH.
- **Auto-update and Help → Documentation now point at the GUI repo** (`nornzach/oh-my-pi-gui`) instead of the upstream CLI repo — update checks previously 404'd against `can1357/oh-my-pi` releases, and a future upstream macOS artifact could have offered a cross-product "update".
- The title bar no longer shows "新建会话" (or blank) for sessions whose auto-title never ran: empty-string title slots now fall through to the session-list title / first message at every layer (RPC state hydration, session switch, main-process session index).
- The `->` queue shorthand now works while streaming: the prefix parse runs before the streaming→steer fallback, so queued drafts enqueue as followUps with the prefix stripped instead of landing in the steer lane as literal `> text`.
- The bundled GUI sidecar build now generates and embeds the stats dashboard and MuPDF assets (alongside native and collaboration assets) before compilation, then restores every temporary source artifact. `omp --smoke-test` now passes on the shipped self-contained binary instead of the stats route failing with HTTP 500.
- The `prompt` RPC call now passes `streamingBehavior` through the preload bridge (the field existed on the wire but was dropped), which queue shorthand dispatch depends on for first-item semantics.
- Fixed a white-screen renderer crash on any session containing a read group: the group card's status selector allocated a new Map inside the zustand selector, so the snapshot was never referentially stable and React threw error #185 in a forceStoreRerender loop. Statuses now derive via useMemo from the stable store map reference.
- Thinking blocks now render reasoning as Markdown — bold headers, inline code, links, and fenced code blocks (TUI parity) — instead of showing literal `**` markers in monospace plain text. The live streaming caret behavior is unchanged, and the markdown pipeline is still sanitized for untrusted model output.

### Security

- Task-list checkbox rendering is two-layer hardened against untrusted model output: the sanitize schema value-pins `input` to `type="checkbox"` (raw `<input type="password">` / `type="file"` / `type="text"` in model output lose the attribute) and the component forces `disabled readOnly tabindex=-1` regardless of input attributes.

## [0.3.1] - 2026-08-05

### Added

- **Proxy support for the agent sidecar.** Provider requests (OAuth, streaming, usage) no longer depend on shell env the Finder-launched app never had: the sidecar now spawns with proxy env resolved per spawn — explicit GUI pref (Settings → GUI → HTTP proxy) → inherited env (terminal launch) → macOS system proxy (auto-detected via Chromium's PAC resolution). Applies on agent restart, done automatically when idle; a busy run is never killed to change proxy. This fixes codex/OAuth models hanging silently on proxy-only networks, where the TUI worked only because the terminal shell exported HTTPS_PROXY.
- Switching sessions while the attached session is streaming or compacting now opens a confirmation dialog offering "open in a new window" (the parallel path, recommended), "abort & switch", or cancel — instead of silently killing the in-flight run. Covers the sidebar, ⌘P session picker, and `omp://session/<id>` deep links; idle sessions still switch straight through.
- The model picker now flags over-context models (live session tokens exceed the model's context window) with a warning badge and tooltip, mirroring the TUI's grayed rows; picking one compacts with the current model first, then switches, with toasts at each stage.
- Failed turns now raise an in-app error toast in addition to the chat error bubble — desktop error notifications default off, so a provider failure (e.g. right after a model switch) no longer looks like a silent no-op. Deferred mid-run settles, live auto-retries, and user aborts stay quiet.
- The waiting-for-model row gains a second escalation tier: after 90s without a first response it explains the likely network cause, the ~5-minute automatic timeout/retry, and that Esc aborts immediately (previously only a generic 30s "slow response" hint).

### Changed

- The schema-driven Settings window now omits entries marked TUI-only from tabs, empty groups, Advanced, and global search instead of showing controls that cannot affect the GUI. Shared settings with real GUI behavior remain visible and now describe both clients honestly (themes, color-blind palette, status footer, native progress, title state, compact density, Mermaid, token usage, and compaction display).
- Settings now opens on an action-oriented **OMP Capabilities** home instead of generic runtime toggles, surfacing TTSR mid-stream correction, parallel subagents, role-based model routing, the second-model advisor, goal/loop modes, cross-session memory, and the native toolchain with direct configure/open actions; ordinary runtime controls remain available in the next tab.

### Fixed

- `/compact` (and the Command Palette "Compact Context" action) now shows success/failure feedback and refreshes the transcript and context-usage bar on completion — previously it resolved silently with no UI update.
- Boolean settings now use the full row as one switch, keep save-state text out of the hit target, immediately reflect the persisted value, and rehydrate after a sidecar reconnect instead of looking unclickable or reverting on restart.
- Capability-home toggles now expose their real runtime state: TTSR restarts the idle sidecar and resumes the current session so cached rule buckets actually change, busy sessions get an explicit next-restart notice, toggle buttons show in-flight state, and enabling Advisor without a resolvable advisor model now shows a persistent not-running badge plus the missing model-role warning instead of appearing to succeed silently.
- Slash commands **typed into the composer** ("/compact", "/model", …) no longer vanish without feedback: they always route through the prompt RPC (never steer/followUp while streaming, which would inject the text as a user steer), and local-only resolutions (`agentInvoked:false`, no agent events) now rehydrate the transcript — so the compaction summary, model change, and context bar actually appear, matching the TUI re-render.
- Session-replacing actions are now guarded everywhere while a turn is running, closing the paths that silently killed the run: the sidebar "+" workspace dialog (new session here / jump workspace / open project), the `/new` and `/clear` command-palette entries, and `/new` or `/clear` typed into the composer. All block with a warning toast (Esc to abort first, or use ⌘⇧N for a parallel window), consistent with the existing menu and deep-link guards; session switching itself already offered the new-window/abort/cancel dialog.
- Fixed a crash in language detection when `navigator.language` is unavailable (e.g. under the test runner), which took down the entire renderer test suite (52 failures).
- Fixed transcript noise in tool-heavy runs: punctuation-only text blocks (".", "…", "---" — model filler between tool calls) no longer render as stray glyphs and ghost bubbles, and tool-call-only messages drop the hover footer row and use compact padding, removing the ~60px-per-message blank bands between consecutive tool cards.
- Fixed the awaiting-model test harness missing `sessions.consumePendingOpen`, matching the boot contract added with parallel sessions.

## [0.3.0] - 2026-08-05

### Added

- Added true parallel sessions: up to 10 windows, each with its own independent agent sidecar process. Opening a session "in a new window" (per-session row button, ⌘⇧N / File → New Window, tray, deep link) spawns a dedicated sidecar for that window, so a session running in one window is never disturbed by switching or creating sessions in another. The sidecar manager is now a per-window pool (cap 10) instead of a global singleton; all IPC routes by `event.sender` to the calling window's sidecar, and each sidecar's events forward only to its owning window. Desktop notifications dedupe within a window but no longer collapse distinct windows' notifications, and the tray/dock indicator aggregates across windows (any error > streaming > waiting > idle).
- Added a per-row "open in new window" action in the session sidebar for explicit parallelism; the default click/`+` behavior (replace the current window's session, server aborts first) is unchanged.

### Changed

- Reworked session/workspace deletion to inline confirm: the first click swaps the trash button for an in-place ✓/✕ pair (confirm sits exactly where delete was), a second click deletes, ✕ or clicking away cancels — no more modal dialog in the center of the screen. Applies to both single sessions and whole workspace groups.
- Rebalanced sidebar visual hierarchy: session titles are now larger and bolder while workspace group headers are smaller and muted, so the session (the thing you act on) reads as the primary row and the workspace as a quiet grouping label.
- Made the left session sidebar resizable by dragging its right edge (mirrors the existing right-panel drag), clamped to 180–420 px.
- The rename (pencil) button on the active session row is now always visible instead of hover-only, so it can no longer be squeezed out of view by neighboring content.
- Upgraded `bun scripts/gen-types.ts` from a command-name-only comparison to a structural shape check: it now parses every `Rpc*` interface in the agent's `rpc-types.ts` and fails (`--check`) when the GUI's same-named interface drifts in field names. The host-tool, subagent, and `toolcall_delta` drifts below all slipped through the old name-only check.

### Fixed

- Fixed the Handoff, plan-approval, and session-tree label dialogs losing focus on every keystroke. The Modal component re-ran its focus-capture effect whenever the caller's `onClose` closure identity changed (on each `setState`), yanking focus from the input back to the dialog's close button; focus capture now runs once per open transition, and close-time focus restore no longer blurs an element inside a freshly opened dialog.
- Fixed the chat not following long streaming replies: the pinned-to-bottom effect only re-ran on row-count changes, so text accumulating inside the constant streaming row and the final message swap never scrolled. It now also tracks streaming text/thinking length so content growth snaps back to the bottom.
- Fixed the agent's `ask` tool (askDialog) leaving no waiting signal: `BLOCKING_UI_METHODS` omitted `askDialog`, so the title marker, sidebar signal light, tray waiting state, and unfocused-window notification all stayed off while the agent waited for an answer.
- Fixed spurious "RPC timeout" errors on long-running `!cmd` bash, `$ code` python, `/compact`, and HTML export. The sidecar only answers these after the work finishes, but every command shared an 8s timeout, so anything longer errored out while actually running; these commands now get generous windows and `window.omp.rpc.command` accepts a per-call timeout.
- Fixed streaming tool cards never showing their accumulating arguments: the `toolcall_delta` wire shape had drifted (`{contentIndex, delta, partial}` vs the assumed `{toolCallId, name, argsDelta}`), so the attribution id was always undefined and every delta overwrote one undefined-key phantom entry. Tool-call deltas are now attributed by the real id from `partial.content[contentIndex]`.
- Fixed live subagent updates attributing to the wrong (or a single undefined-key) entry: `subagent_lifecycle`/`progress`/`event` frames arrive nested as `{type, payload}`, but the GUI read flat fields off the top level, so `id`/`index` were always undefined. Lifecycle frames are now read from `payload`, and progress frames attribute by `payload.progress.id` (the batch-local `index` repeats across task batches).
- Fixed opening a session in a new window showing a blank conversation instead of the target session: the sidecar switch raced the window's boot hydration. The switch now happens in the new window's renderer on boot (it pulls a `pendingSessionPath` and runs `switch_session` + hydrate itself), which both orders the hydration correctly and surfaces switch failures in that window.
- Removed the `gui_open_url`/`gui_notify`/`gui_clipboard_read` host-tool registrations. They were deadlocked end-to-end: the agent emits `{id, toolName, arguments}` frames, the main-process executor read the drifted `{callId, name, args}` fields (always undefined), the renderer had zero `onHostToolCall` consumers, and the agent-side call has no timeout — a model call to any of these hung the turn until the sidecar restarted. Registration is removed until the host-tool pipeline is properly wired; the main-process executor stays in place.

## [0.2.1] - 2026-08-04

### Fixed

- Fixed a renderer crash (white screen) when opening the Agents or Diff workspace tab while the agent was running. Live subagent frames carry runtime statuses the panels' status table never mapped (`running`, `pending`, `aborted`, `parked`, `idle`), so `STATUS_META[status]` was `undefined` and reading `.live`/`.variant` off it tore down the whole React tree; progress payloads also arrived without the assumed shape, spraying `reading 'description'` errors mid-run. Status metadata now covers every runtime status with a safe fallback, "is this agent live" is a single shared predicate instead of scattered `status === "started"` checks, and each workspace panel is wrapped in an error boundary so a future panel-local failure degrades to an inline retry card instead of blanking the window.

## [0.2.0] - 2026-08-04

### Added

- Added the Electron desktop GUI with session navigation, conversation and tool rendering, model controls, settings, workspace panels, stats, light and dark themes, and compact-window support.
- Added voice features driven by the agent's speech/STT pipelines: a composer microphone (honors `stt.enabled`, `stt.modelName`, `stt.submitTrigger`, `stt.language`) that records, resamples to 16 kHz mono WAV, and transcribes server-side via the new `transcribe_audio` RPC, and auto-speak of assistant output (honors `speech.enabled`, `speech.mode`, `speech.voice`, `tts.localModel`) via the new `synthesize_speech` RPC with local TTS synthesis. Packaged builds carry the macOS microphone usage description and audio-input entitlement.
- Added dock/tray run progress honoring `terminal.showProgress`: dock badge (● working, ! waiting) and window progress bar, plus an amber waiting state in the tray icon.
- Added unified themes: the GUI now honors the agent's `theme.dark`/`theme.light` theme names by resolving them server-side (`get_theme_colors` RPC) and layering the colors over the active GUI theme, re-applied on config updates and theme switches.
- Added a status footer bar honoring `statusLine.preset` (default/minimal/compact/full/nerd/ascii) with model + thinking level, cwd, context meter, and session name segments.
- Added compact density (`tui.tight`, root zoom) and a color-blind-safe palette (`colorBlindMode`, Okabe-Ito tokens) — both formerly TUI-only.
- The GUI now honors four settings that were previously TUI-only: `display.showTokenUsage` (per-turn usage row on assistant messages — note the schema default is off, so usage rows now follow the setting and stay hidden until enabled), `display.collapseCompacted` (pre-compaction history folds behind an expandable divider), `tui.titleState` (run-state marker in the window title: `●` working, `!` waiting on you, `›` your turn), and `goal.statusInFooter` (composer goal chip).
- Added a signal light to session rows in the sidebar: a pulsing green dot for sessions that are currently running (live store state for the attached session, the session file's tail status for others), and a pulsing yellow warning when the attached session is blocked on a confirmation (plan approval, ask, or permission prompt) — visible at a glance while juggling multiple sessions.
- Added an explicit thinking-level picker in the composer (Codex/Claude Code style): the chip now opens a menu listing `off`, `auto`, and exactly the effort levels the active model supports, with the current selector checked — replacing the blind click-to-cycle that jumped to an unspecified next value. The get_state wire now carries `thinkingConfigured` and `availableThinkingLevels`, and `set_thinking_level` accepts `auto`.
- Added a Settings → GUI toggle to expand reasoning (thinking) blocks by default; blocks can still be collapsed individually and the preference persists across launches.

### Fixed

- Fixed settings edited from the GUI settings window not taking effect in the running session for runtime-cached keys (sampling parameters, default thinking level, advisor, memory backend, vision mode, provider search/image orders, MCP notifications, conversation-flow modes, omit-thinking, mermaid prompt refresh) — `set_setting` now applies them live via the shared runtime-apply path.
- Fixed the settings window showing stale values after a setting was changed elsewhere (TUI, composer controls, another window); it now refreshes on config_update while open, without clobbering an in-progress row edit.
- TUI-chrome-only settings (status line, terminal images, boot screens, speech/audio, …) are now badged "TUI only" in the settings window so it's clear they have no GUI effect.
- Settings cached at session construction (tool/prompt registration, thinking budgets, autolearn, LSP pool, …) are now badged "restart required" — edits take effect after a sidecar restart in every client.
- Fixed `plan.defaultOnStartup` never applying to GUI sessions, and closed todos never auto-clearing (`tasks.todoClearDelay` now runs in the agent session, not the TUI).
- Fixed the chat showing no feedback while the agent was busy but nothing had streamed yet. A live status row now mirrors the TUI's loader line: waiting for the model's first event (elapsed seconds, escalating slow-response hint after 30s), auto-retry delay/attempt with a live countdown and failure detail, and auto-compaction maintenance with the TUI's reason/action text — each carrying an Esc-interrupt hint. The row also appears when attaching to a session that is already streaming (launch/reconnect/session switch), and stays visible through the user-prompt echo and the empty assistant shell that precede the first streamed token.
- Fixed the composer sending the message when Enter was pressed while an IME candidate window was open (e.g. Chinese pinyin); Enter now commits the composition instead.
- Fixed packaged applications crashing at startup because main-process dependencies were externalized while `node_modules` was excluded from the application archive.
- Fixed RPC extension UI subscriptions so interactive ask and approval dialogs appear and return user responses.
- Fixed historical tool calls and results rendering as empty assistant messages after session hydration.
