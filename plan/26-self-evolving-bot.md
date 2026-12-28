# Plan 26: True Self-Evolving Autonomous Bot — DeepSeek Harness + BotLab + Secret Vault + Human-as-a-Resource + Evolution Ledger

> Status: In Progress — Shared Core Engine Foundations (Plan 26 Wave 1)
> Scope: `packages/gui/` (Shared Bot Core, Local Bot, Remote Bot-Host, Preload/IPC, Renderer UX)
> Depends On: [Plan 25 — Personal Chief of Staff](./25-chief-of-staff-bot.md)
> Goal: Upgrade Chief of Staff from a fixed-tool autonomous executive into a **truly self-evolving autonomous agent** that safely authors its own prompt modules, scripts, managed background daemons, canary-verified OMP extensions & MCP bridges, encrypted secret workflows with structured human escalation, and hypothesis-tracked speculative self-patches.

---

## 1. Vision & Architectural Principle

Plan 25 gave Chief of Staff persistent memory, cross-tool awareness, a Git-backed brain, background tracks, and CaMeL security boundaries. Yet Chief's **capability surface remained static** — when a workflow lacked a tool, daemon, API key, or reusable prompt rubric, Chief had to fall back to ad-hoc shell commands or ask the user to wire everything manually.

Plan 26 closes that gap with **six graduated self-evolution layers (L1–L6)** designed around one invariant:

> **Every self-modification must be versioned, testable before activation, observable in an Evolution Ledger, isolated from plaintext secrets, and automatically recoverable if it degrades health.**

```mermaid
flowchart TB
    Chief["Chief of Staff & Specialist Swarm"]

    subgraph L1["L1 — Self-Tune & Dynamic Prompt Modules"]
        BrainPrompts["BotBrainFs: prompts/*.md\n(max 12 files / 16 KB, Git-versioned)"]
        HotReloadPrompt["isCoreBrainPromptFile()\nTriggers clean sidecar refresh"]
    end

    subgraph L2["L2 — BotLab Script & Daemon Space"]
        LabScripts["~/.omp/bot-lab/\nscripts/ · services/ · datasets/ · evals/"]
        LabDaemons["Managed Daemon Supervisor\n(cap 6, 200-line ring log, backoff 1s/3s/10s)"]
    end

    subgraph L3["L3 — self_extend Canary & Watchdog"]
        Canary["Isolated Subprocess Canary\n(syntax + default export + stub ExtensionAPI)"]
        LiveExt["~/.omp/agent/extensions/bot-*/\n+ mcp.json safe merge"]
        Watchdog["Self-Healing Watchdog\n(2 boot failures in 120s -> auto-quarantine)"]
    end

    subgraph L4["L4 — Self-Organizing Swarm & Topology"]
        Swarm["Specialist Spawning & Role Tuning"]
        Schedules["Dynamic Routines & Precheck Topology"]
    end

    subgraph L5["L5 — Human-as-a-Resource & Secret Vault"]
        HumanReq["bot_human_requests\n(secret | account_login | payment_budget | permission | decision)"]
        Vault["BotSecretVault\n(safeStorage / AES-256-GCM 0o600)\nMetadata-only to LLM, runtime env inject + redact"]
        AutoResume["Park & Auto-Resume\n(parkedTaskPrompt executes on fulfillment)"]
    end

    subgraph L6["L6 — Core Self-Patch & Evolution Ledger"]
        SpecPatch["Speculative Worktree Core Patches\n(tested diff -> user review)"]
        Ledger["bot_evolution_ledger\n(hypothesis -> active -> verified_kept | rolled_back)"]
        Scout["Capability Scout\n(audits friction & verifies outcomes)"]
    end

    Chief --> L1 & L2 & L3 & L4 & L5 & L6
    Vault -.->|"Runtime-only env + output redaction"| L2
    Vault -.->|"${VAR} references only"| L3
    HumanReq -->|"Fulfilled secret/decision"| Vault
    HumanReq --> AutoResume --> Chief
    L1 & L2 & L3 & L4 --> Ledger
    Scout --> Ledger
```

---

## 2. The Six Self-Evolution Layers (L1–L6)

### L1 — Self-Tune & Dynamic Prompt Modules (`brain-fs.ts`)
- **Self-Authored Prompt Modules (`prompts/*.md`)**: Chief can author, refine, and retire modular operating rubrics inside `<brainRoot>/prompts/*.md` (e.g. `prompts/01-research-rubric.md`, `prompts/02-code-review-bar.md`), all automatically committed in Git via `BotBrainFs`.
- **Hard Context Guardrails**: `BotBrainFs.listPromptModules()` loads `prompts/*.md` sorted alphabetically and enforces a strict ceiling of **12 files** and **16 KB total UTF-8 bytes** so runaway self-authoring can never bloat or starve the system prompt.
- **Core Context Injection**: `buildCoreContextBlock()` injects loaded modules under `## Self-Authored Prompt Modules` inside `<brain-context>` while preserving fair-share budget allocation across `SOUL.md`, `USER.md`, `MEMORY.md`, and `SLEEP_PRECOMPUTE.md`.
- **Automatic Sidecar Refresh**: `isCoreBrainPromptFile(relPath)` returns `true` for `SOUL.md`, `USER.md`, `MEMORY.md`, `SLEEP_PRECOMPUTE.md`, and any `prompts/*.md` path, allowing `LocalBotRuntime` and `BotRuntime` to mark active sidecars stale and pick up updated prompts on the next clean boundary.

### L2 — BotLab Autonomous Script & Daemon Space (`bot-lab.ts`)
- **Dedicated Git-Versioned Lab (`~/.omp/bot-lab/`)**: Structured workspace containing `scripts/`, `services/`, `datasets/`, `evals/`, and `manifest.json` with automatic non-fatal `git init` and per-write versioning.
- **Strict Path Jail**: Blocks absolute paths, `..` traversal, `.git` metadata access, null bytes, and symlink escapes; restricts writes/deletes to `scripts/`, `services/`, `evals/`, and `datasets/`.
- **Cross-Runtime Script Runner (`runScript`)**:
  - Auto-detects runner cleanly across macOS, Linux, and Windows: `.ts`/`.js`/`.mjs` → `bun` (or `node` / `ELECTRON_RUN_AS_NODE=1` fallback), `.py` → `python3`, `.sh` → `bash`, executable binaries → direct spawn.
  - Always passes `windowsHide: true`, enforces bounded timeout (default 30s, max 120s) and bounded output cap (default 64 KB per stream).
  - Injects requested vault environment variables (`envKeys`) into the child process only, and passes both `stdout` and `stderr` through secret redaction BEFORE returning to the LLM.
- **Managed Daemon Supervisor (`startService` / `stopService` / `restartService` / `getServiceLogs` / `dispose`)**:
  - Enforces a concurrent service cap (`maxServices`, default 6).
  - Maintains a rolling **200-line redacted log ring buffer** per service.
  - Implements **exponential backoff auto-restart** (`1s → 3s → 10s`), capping at **3 crashes within 60s** before halting cleanly with an actionable `lastError`.
  - Tears down full process groups on `stopService()` / `dispose()` so zero orphan daemons survive shutdown.

### L3 — `self_extend` Canary-Gated Hot-Reload + Self-Healing Watchdog (`self-extend.ts`)
- **Dual-Stored Forged Extensions**:
  - Live runtime copy: `<agentDir>/extensions/bot-<slug>/index.ts`.
  - Git-versioned source mirror: `BotBrainFs` at `extensions/bot-<slug>/index.ts` so every revision has a Git commit SHA and supports targeted per-extension `rollback(slug, commitSha?)`.
  - Ownership registry: `<agentDir>/bot-extensions.json` tracks bot-managed extensions and MCP entries without mutating user-owned files or polluting `mcp.json` schema.
- **Mandatory Canary Gate (`validateExtensionCanary`)**:
  - Before touching live `extensions/`, stages the candidate code into an isolated temporary file and spawns a short-lived subprocess (`windowsHide: true`, 8s timeout, clean minimal env with zero vault secrets).
  - Verifies TS/JS syntax & import, confirms a default function export, executes `defaultExport(stubExtensionApi)` with an `ExtensionAPI` stub (`registerTool`, `registerCommand`, `on`, `registerFlag`, schema builders, etc.), and returns `{ ok, registeredTools, registeredCommands, error }`.
  - Any syntax error, runtime throw, async rejection, or timeout rejects the forge atomically without modifying live `extensions/`.
- **Safe MCP Server Forging (`forgeMcpServer`)**:
  - Merges bot-forged local/HTTP MCP definitions into `<agentDir>/mcp.json` (`mcpServers[name]`), strictly preserving user-owned entries (such as `norn-m`) and refusing to overwrite any non-bot-managed server.
  - Emits environment secrets strictly as `${VAR}` template references — plaintext secret values are NEVER written into `mcp.json`.
- **Self-Healing Watchdog (`recordSidecarBootResult`)**:
  - Tracks `lastExtensionChangeAt` and consecutive sidecar boot failures.
  - If **2 consecutive sidecar boot failures** occur within **120 seconds** of an extension/MCP mutation, automatically quarantines the recently changed bot extension(s) (disables live copy, marks `quarantined: true` + `quarantineReason`, resets failure counter) and reports the quarantined slugs so Chief can diagnose and self-repair instead of bricking itself.

### L4 — Self-Organizing Swarm & Schedule Topology
- Builds on Plan 25's specialist delegation and routine proposal engine so Chief can dynamically evolve its team roster, routine cadences, precheck commands, and specialist prompts, logging every structural change in the Evolution Ledger (L6).
- Keeps CaMeL trust-zone isolation intact: quarantined scouts cannot mutate `SOUL.md`, `prompts/*.md`, `BotLab`, `BotSelfExtendManager`, or vault-backed actions.

### L5 — Human-as-a-Resource (`request_human_help`) + Encrypted Secret Vault + Park & Auto-Resume
- **Encrypted Secret Vault (`secret-vault.ts`)**:
  - Supports injected OS-keychain encryption (`encryptBytes`/`decryptBytes`, e.g. Electron `safeStorage`) AND automatic standalone `AES-256-GCM` with a generated 32-byte master key at `<vaultDir>/.vault.key` (`0o600`), with key-name AAD binding and atomic temp-file + `0o600` + rename writes to `secrets.enc.json`.
  - Validates key names strictly as env-safe identifiers (`/^[A-Z][A-Z0-9_]{1,63}$/`).
  - **Zero Plaintext to LLM**: `listSecrets()` returns only `BotVaultSecretMeta` (`keyName`, `description`, `scope`, `maskedHint`, timestamps). `getSecretValues()` is internal-only for `BotLab` subprocess env injection and MCP runtime env resolution.
  - **Universal Redaction**: `redactSecrets(text)` replaces every stored secret value (≥ 6 chars) with `[VAULT:${keyName}]` across script outputs, daemon logs, and diagnostics.
- **Structured Human Escalation (`bot_human_requests` in `memory-db.ts`)**:
  - Five structured request kinds: `secret | account_login | payment_budget | permission | decision`.
  - Captures `reason`, `minimalScope`, `estimatedCost`, `alternativesTried`, `secretKeyName`, `actionUrl`, and `parkedTaskPrompt`.
  - Atomic compare-and-swap resolution (`resolveHumanRequestIfPending`) prevents double-resume races across GUI and mobile channel callbacks; `expireStaleHumanRequests` cleans up stale requests.
  - When the user fulfills a request (e.g. saves the requested secret directly into `BotSecretVault` via the Needs-You card), the runtime automatically wakes the bot with `parkedTaskPrompt` while injecting only the secret's availability metadata — never the secret value in chat.

### L6 — Speculative Core Source Self-Patching + Evolution Ledger + Capability Scout
- **Evolution Ledger (`bot_evolution_ledger` in `memory-db.ts`)**:
  - Every autonomous change across `extension | mcp | prompt | soul | schedule | script | service | core_patch` is recorded with `target`, `hypothesis`, optional `commitSha`, `status` (`active | verified_kept | rolled_back`), and `outcomeNote`.
  - Enables scientific self-evolution: every change states *why* it should help and gets reviewed later to confirm `verified_kept` or `rolled_back`.
- **Speculative Core Self-Patching**: When Chief identifies a genuine engine/GUI limitation that cannot be solved at L1–L3, it prepares an isolated speculative worktree patch, runs full typecheck/tests, records a `core_patch` ledger entry, and surfaces the verified diff for one-click user review.
- **Capability Scout**: Periodic reflection pass auditing failed runs, repeated manual workarounds, quarantined extensions, and pending `active` ledger hypotheses to propose new L1–L3 improvements or roll back underperforming evolutions.

---

## 3. Shared Protocol & Storage Contracts

### 3.1 Protocol Types (`src/shared/bot-protocol.ts`)
- `BotHumanRequestKind`, `BotHumanRequestStatus`, `BotHumanRequest`
- `BotEvolutionKind`, `BotEvolutionStatus`, `BotEvolutionEntry`
- `BotVaultSecretMeta`, `BotManagedExtensionInfo`, `BotLabServiceStatus`
- `BotEvent` additions:
  - `{ type: "human_request.created"; request: BotHumanRequest }`
  - `{ type: "human_request.resolved"; request: BotHumanRequest }`
  - `{ type: "evolution.recorded"; entry: BotEvolutionEntry }`
- `BotBootstrapSnapshot`: optional `humanRequests?: BotHumanRequest[]`

### 3.2 SQLite Schema Additions (`src/shared/bot-core/memory-db.ts`)
- `bot_human_requests` (indexed on `(status, created_at DESC)` and `(bot_id, status, created_at DESC)`)
- `bot_evolution_ledger` (indexed on `(bot_id, created_at DESC)` and `(status, kind, created_at DESC)`)
- Exposed identically on `BotExecutiveEngine` and delegated on `BotMemoryEngine`.

---

## 4. Security & Reliability Invariants

1. **Secret Non-Exfiltration**: Plaintext vault values never appear unencrypted on disk (`secrets.enc.json` ciphertext only), never enter LLM tool results or prompts, never land in `mcp.json` (`${VAR}` only), and are replaced with `[VAULT:${keyName}]` in all `BotLab` stdout/stderr/service logs.
2. **Canary Before Activation**: No bot-authored extension is ever written to live `extensions/` without first passing the isolated subprocess Canary check.
3. **Automatic Boot Self-Healing**: Watchdog guarantees that a subtle runtime crash introduced by a new extension is automatically quarantined after 2 consecutive boot failures within 120s.
4. **Cross-Runtime & Cross-Platform Parity**: All shared core modules (`secret-vault.ts`, `bot-lab.ts`, `self-extend.ts`, `brain-fs.ts`, `memory-db.ts`) rely exclusively on Node built-ins (`node:crypto`, `node:fs`, `node:path`, `node:child_process`, `node:os`), run identically in Electron (Node) and standalone `bot-host` (Bun), set `windowsHide: true` on every subprocess spawn, and enforce bounded timeouts and memory caps.
5. **Atomic State Transitions**: Vault writes use temp-file + `chmod(0o600)` + `rename`; human request resolution uses SQLite compare-and-swap (`WHERE id = ? AND status = 'pending'`).

---

## 5. Implementation Waves & Verification Gates

- **Wave 1 (Core Shared Foundations — Plan 26 Core Engine)**:
  - Protocol types (`bot-protocol.ts`)
  - Encrypted Secret Vault (`secret-vault.ts` + tests)
  - Autonomous BotLab & Managed Daemons (`bot-lab.ts` + tests)
  - Canary-Gated Self-Extend & Watchdog (`self-extend.ts` + tests)
  - Dynamic Prompt Modules in `brain-fs.ts` + tests
  - `bot_human_requests` & `bot_evolution_ledger` in `memory-db.ts` + tests
- **Wave 2 (Tools, Runtime Wiring & Park/Auto-Resume)**:
  - Wire `bot_lab`, `self_extend`, `request_human_help`, `evolution_ledger` tools into `team-tools.ts`, `LocalBotRuntime`, and remote `BotRuntime`.
  - Wire Electron `safeStorage` into `BotSecretVault` and Watchdog hooks into sidecar boot lifecycle.
- **Wave 3 (IPC, Renderer UX & i18n)**:
  - Vault management panel, Needs-You Human Request cards (secret input / approve / decline + auto-resume status), BotLab script/service monitor, Managed Extensions & Quarantine viewer, Evolution Ledger timeline.
- **Verification Gate**:
  - `cd packages/gui && bunx vitest run src/shared/ && bunx biome check src/shared/ && bunx tsc --noEmit` — zero errors, 100% passing unit & real subprocess integration tests.
