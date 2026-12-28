# Plan 28 — Autonomous Group War-Room & Multi-Agent Roundtable Orchestration

> Status: **Designed (Ready for Implementation)**
> Scope: `packages/gui` (Local Bot + Remote Docker/Native Bot-Host + Shared Core + Renderer UI/UX + Notifications)
> Principle: **Zero user switches, chat-native first, 100% Local ↔ Remote parity, CaMeL-safe, GPU-compositor-only motion.**

---

## 1. Problem Diagnosis (Verified Against Codebase)

Before Plan 28, Collaboration Groups (`BotGroup`) exist as an isolated side-room disconnected from Chief's autonomous executive loop:

1. **`post_to_group` is a dead bulletin board** (`local-bot/runtime.ts:8568`, `bot-host/runtime.ts:8891`): inserting a `group_messages` row and returning `"Posted to group X"` **never wakes any member bot**, even when `intent: "request"` or `@mentions` are present.
2. **Chief is blind & crippled on groups**: no `read_group`, no `manage_group` (`update`/`add_members`/`remove_members`/`conclude`/`archive`/`delete`), no multi-round `group_convene`; remote `list_bots` even omits `memberIds` and `notice`.
3. **Zero group awareness in Chief's mind**: `CHIEF_LIVING_CONSTITUTION`, specialist constitutions, T1–T4 track prompts, and `<situational-brief>` contain **zero** group guidance or live group summaries.
4. **In-group collaboration is single-shot & fractured**: `everyone` mode fans out 1 static snapshot in parallel with zero cross-visibility; `admin` mode cannot convene peers inside the group (delegation routes sub-bots into private DM threads with `groupId: null`); remote `buildBotIdentityPrompt` passes `groupContext: null`; `bot_routine` lacks `target_group_id`.
5. **Notification storm risk**: both Electron Main (`index.ts:830`) and Renderer (`stores/bot-host.ts:3699`) fire an OS notification on every individual `group.message.created` from a bot — a 3-bot × 2-round roundtable would spam 6 OS notifications.

---

## 2. Product Philosophy & Decision Boundary

**Chief DM remains the primary human interface.** Collaboration Groups become Chief's **observable, interruptible War-Room / Roundtable** rather than a parallel manual chat silo.

### Chief's Autonomous Routing Ladder
1. **Direct 1-Turn Reply**: quick Q&A, direct opinions, lightweight checks, preference tuning.
2. **1:1 Specialist Delegation (`delegate_work` / `dispatch_work`)**: single clear execution track (quarantined web scout, isolated worktree bugfix, single-domain audit).
3. **Multi-Agent Group War-Room (`group_convene`)**:
   - **Multi-perspective clash / red-vs-blue review** (e.g., architecture design + security threat review + performance analysis);
   - **Cross-domain joint synthesis** where specialists must *see and challenge each other's evidence* rather than playing telephone through Chief;
   - **User explicitly asks to convene a group** or engage an existing standing group.

### Two Group Lifecycles (`kind`)
- **`persistent`** (default for human-created groups & standing topic teams): remains permanently in the sidebar; Chief may post/convene/update members/notice, and may archive only with care — **deleting a persistent group requires explicit approval**.
- **`mission`** (default when Chief spins up a task-specific war-room): tied to `originBotId` & `originRunId`. Auto-concludes after synthesis and can be cleanly archived into a collapsed "Archived War-Rooms" drawer so the sidebar never clutters while preserving full transcript history.

---

## 3. Data Schema, Protocol & Event Extensions

### 3.1 `BotGroup` (Backward-Compatible SQLite Migration)
Add nullable/defaulted columns to `bot_groups` in both `local-bot/store.ts` and `bot-host/store.ts`:
- `kind: "persistent" | "mission"` (default `"persistent"`)
- `originBotId: string | null`
- `originRunId: string | null`
- `archived: boolean` (default `false`)

### 3.2 First-Class `BotGroupSession` Table (`bot_group_sessions`)
Single source of truth powering Chief DM inline War-Room cards, Group header progress strips, Sidebar live indicators, and smart notification suppression:

```ts
export type BotGroupSessionStatus = "running" | "concluded" | "interrupted" | "cancelled" | "failed";

export interface BotGroupSession {
	id: string;
	groupId: string;
	groupName: string;
	initiatedByBotId: string | null;
	originRunId: string | null;
	topic: string;
	status: BotGroupSessionStatus;
	currentRound: number;
	maxRounds: number;
	participantIds: string[];
	activeSpeakerIds: string[];
	passedByRound: Record<number, string[]>;
	conclusionSummary: string | null;
	humanIntervened: boolean;
	startedAt: number;
	endedAt: number | null;
}
```

### 3.3 `BotGroupMessage` Lightweight Metadata
- `sessionId?: string | null` — links messages to their roundtable session
- `round?: number | null` — `1`, `2`, `3` for crisp inline round dividers
- `stance?: "opening" | "input" | "critique" | "synthesis" | null`

### 3.4 `BotRoutine` Group Support
- Optional `targetGroupId?: string | null` on `BotRoutine` & `bot_routine` (`target_group_id`), allowing Chief to schedule low-noise standing group reviews (`suppress_noop: true` → `[HEARTBEAT_OK]` stays completely silent).

### 3.5 New Protocol Events (`BotEvent`)
- `{ type: "group.session.updated"; session: BotGroupSession }`
- Included in `BotBootstrapSnapshot.groupSessions` (active + last 30 recent sessions) and REST/IPC APIs (`listGroupSessions`, `cancelGroupSession`, `archiveGroup`).

---

## 4. Orchestration & Scheduling Engine (100% Local ↔ Remote Parity)

### 4.1 Complete Host Tool Suite (`team-tools.ts`)

| Tool | Purpose | Key Parameters & Semantics |
| --- | --- | --- |
| `create_group` | Create a persistent or mission war-room | `name`, `members`, `notice`, `mode` (`admin` \| `everyone`), `kind` (`persistent` \| `mission`), `workDir`, `adminBotId`. Returns `resolvedMembers` & `unresolvedMembers` explicitly (no silent drops). |
| `group_convene` | **Core multi-round roundtable engine** | `group`, `topic`, `opening_message`, `participants?`, `rounds?` (`1..3`, default `2`), `mode?` (`sync` \| `async`, default `sync`), `auto_conclude?` (default `true` for `mission`), `executionMode?`. |
| `post_to_group` | Post into a group & optionally wake peers | `group`, `content`, `intent?` (`visible` \| `request`), `trigger?` (`none` \| `mentions` \| `members` \| `all`), `wait?` (default `false`). Default `trigger`: `"mentions"` when `@mentions` present or `"members"` when `intent === "request"`, else `"none"`. |
| `read_group` | Give Chief full read visibility into any group | `group`, `limit?` (default 30, max 100), `since?`, `include_sessions?`. |
| `manage_group` | Full lifecycle governance | `group`, `action`: `update` \| `add_members` \| `remove_members` \| `conclude` \| `archive` \| `unarchive` \| `delete`, plus `name`, `notice`, `mode`, `members`, `conclusion_summary`. Deleting a human-created `persistent` group requires approval; `mission` groups can be archived/deleted autonomously. |

### 4.2 Bounded Multi-Round Execution Loop (`#runGroupConvene`)
1. **Mutual Exclusion & Deadlock Prevention**:
   - At most **1 active `BotGroupSession` per group** (second concurrent convene fails cleanly with a descriptive busy error so transcripts never interleave).
   - Sync `group_convene` pauses Chief's run timeout, registers wait-for edges (`#addWaitEdge(chief.id, member.id)`) for every participant, and shares `rootKey` delegation/cost budgets so a participant cannot deadlock by delegating back to the waiting Chief.
   - If Chief's caller run is cancelled (`#getRunExitPromise`), the active `BotGroupSession` cancels immediately and aborts member runs.
2. **Round Progression (`1..maxRounds`, clamped `1..3`)**:
   - **Opening**: Posts Chief's `opening_message` (`intent: "call"`, `sessionId`, `round: 1`, `stance: "opening"`).
   - **Round 1 (Independent Blind Perspectives)**: All participants receive the same opening transcript + `<group-context>` concurrently (`MAX_PARALLEL_GROUP_BOTS = 4`). Each gives independent analysis & concrete evidence without groupthink anchoring.
   - **Round 2 (Cross-Examination & Convergence)**: Re-reads the full Round 1 transcript. Each participant is framed explicitly: *challenge blind spots, reconcile contradictions, verify unbacked claims, or reply `[PASS]` if prior replies already cover your stance*.
     - Members returning `[PASS]` are recorded in `session.passedByRound[round]` (no noisy bubble created, rendered as a subtle quiet chip).
     - **Early Convergence Exit**: If all participants `[PASS]` (or zero substantive new messages arrive in Round 2), the engine concludes immediately without wasting Round 3.
   - **Round 3 (Optional Final Alignment)**: Only executes when `maxRounds === 3` and Round 2 surfaced substantive unresolved divergence.
   - **Per-Member Fault Isolation**: A single member timeout or failure posts a soft system note and is recorded in the transcript without aborting healthy participants.
3. **Human Interrupt & Co-Steering (`sendGroupMessage` during an active `BotGroupSession`)**:
   - If the human posts a message into a group with a running `BotGroupSession`:
     - Sets `session.humanIntervened = true` and emits `group.session.updated`.
     - **Does not blindly kill in-flight tokens**, unless the human clicks **Pause / Take Over** (`cancelGroupSession`).
     - If the human `@mentions` specific member(s), routes immediately to those member(s); otherwise, the next round automatically prioritizes the human's steering message at the top of the round directive (and if the session was about to conclude, grants 1 fresh steering round).
4. **Human-Initiated `sendGroupMessage` Upgrade**:
   - In `admin` mode, Chief receives live `<group-context>` reminding it that calling `group_convene` or `post_to_group(trigger="mentions")` lets teammates speak visibly inside the group rather than hiding work in private DMs.
   - Both Local and Remote inject fresh `<group-context>` dynamically per turn (fixing Remote's hardcoded `groupContext = null` and Local's stale cold-boot baking).

### 4.3 CaMeL Security Invariants
- `external_untrusted` taint blocks `create_group`, `group_convene`, `post_to_group`, and `manage_group` (`isTaintedActionBlocked` + `QUARANTINED_STRIPPED_TOOLS`).
- When any `trustZone === "quarantined"` specialist speaks inside a `BotGroupSession`:
  - Their contribution is wrapped in `<untrusted-member-data speaker="...">...</untrusted-member-data>` in subsequent rounds;
  - Subsequent privileged participants and the returning Chief run inherit `external_untrusted` taint so prompt injection fetched by a quarantined researcher can **never** pivot through a group chat into privileged writes, `SOUL.md`/`ADVISOR.md` edits, or Vault requests.

---

## 5. Chief Brain, Constitution & Situational Awareness

1. **`<situational-brief>` (`buildSituationalBrief`)**:
   - Adds compact `active-groups` block (up to 6 non-archived groups): name, `kind`, `mode`, member names, active session round status (if running), and recent activity preview/unread count.
2. **`CHIEF_LIVING_CONSTITUTION` (`§7.5 Autonomous Multi-Agent Group War-Rooms`)**:
   - Explicit routing criteria (1-turn vs 1:1 delegation vs multi-round group war-room).
   - Scout & compose first (`list_bots` → spawn missing specialists via `create_bot` if genuinely needed → convene `mission` war-room → synthesize one decisive voice back to the user in DM → archive/retire when done).
   - **Invisible Plumbing Rule**: Add `group_convene`, `read_group`, `manage_group`, `post_to_group`, `BotGroupSession`, and `mission group` to forbidden internal jargon — speak naturally ("我拉了架构和安全两位搭档碰了两轮，结论和主要分歧在这里…").
3. **Specialist Constitutions (`specialist-constitutions.ts`)**:
   - Add crisp roundtable etiquette: bring role-specific evidence in Round 1; challenge assumptions or reply `[PASS]` in Round 2+; zero sycophancy or repetition.

---

## 6. UI/UX, Rendering & Motion Specification

### 6.1 Chief DM Inline War-Room Card (`BotGroupSessionCard`)
Rendered chronologically inside `BotChatPanel` anchored to `session.originRunId` (reusing `.omp-bot-card` / `.omp-bot-surface-subtle` visual hierarchy alongside `DelegationChainCard`):
- **Running State**:
  - Stacked mini `BotAvatar` cluster (up to 4) with live GPU speaking halo (`.omp-bot-node-live`) on active speakers;
  - Title + round progress pill (`Round 1/2 · Independent Takes` → `Round 2/2 · Cross-Review`) with smooth `scaleX` progress track;
  - Single-line live ticker showing who is speaking + latest condensed excerpt (zero transcript spam inside DM);
  - Action buttons: **Open War-Room ↗** (switches straight to `GroupChatPanel` so user can watch live or chime in) + **Stop**.
- **Concluded / Interrupted State**:
  - Smoothly settles into a compact collapsible summary row (`✓ War-Room · 2 rounds · 3 specialists · 1 quiet agree · 18s`) so Chief's unified final reply stays the visual hero;
  - Expanding reveals a clean per-round timeline of stances + one-click jump to the full group transcript.

### 6.2 Upgraded `GroupChatPanel` ("Expert Roundtable" Experience)
- **Live Roundtable Banner** (mounted only while `activeSession?.status === "running"`, 0px height when idle):
  - Sticky subtle glass bar below header showing: Topic + Round stepper (`R1` → `R2` → `Synthesize`) + live participant avatar strip (speaking pulse / done check / muted `[PASS]` dot) + **Pause & Take Over** button.
  - When user sends a message mid-session, shows a brief calm pill: *"You joined — next round will follow your direction"*.
- **Round Dividers & Quiet `[PASS]` Chips**:
  - Centered hairline divider between rounds (`Round 1 · Independent Perspectives`, `Round 2 · Cross-Examination & Convergence`).
  - Quiet `[PASS]` participants render as an understated inline pill at the end of a round (`Archivist agreed · no additions`), eliminating "did this bot hang?" ambiguity without adding chat clutter.
- **Role-Tagged Live Turns**:
  - `GroupLiveTurns` displays each streaming member's role tag alongside their name (e.g., `Security · Threat Audit`) and preserves isolated 60fps delta subscriptions.

### 6.3 Sidebar `BotRosterSidebar`
- Active war-room groups bubble to top of the Groups section with a gentle pulsing accent dot and live subtitle (`Round 2/2 · Cross-reviewing…`).
- Archived `mission` groups tuck cleanly into a collapsed `Archived war-rooms (N)` disclosure at the bottom of the Groups section (zero sidebar bloat, instant recall).

### 6.4 GPU-Compositor-Only Motion Contract
Every new animation MUST satisfy `compositor-animations.test.ts`:
- Allowed animated properties: **`transform`, `opacity`, `stroke-dashoffset`** ONLY (never `width`, `height`, `background-position`, `box-shadow`).
- Mandatory pauses on `:root[data-window-hidden="true"]` and `@media (prefers-reduced-motion: reduce)`.
- 4 motion primitives:
  1. **Speaking Halo** — reuses `.omp-bot-node-live::after` (`scale(1 → 1.24)` + `opacity`).
  2. **Round Progress Rail** — `.omp-group-round-bar` (`transform: scaleX(...)`, 240ms `var(--omp-ease-enter)`).
  3. **Card State Settle** — `.omp-msg-enter` (`translateY(4px) → 0` + `opacity`) when transitioning from live to concluded.
  4. **Human Co-Steer Pulse** — one-shot border opacity pulse (`.omp-group-costeer-flash`) when the user joins mid-round.

---

## 7. Anti-Spam Smart Notification Policy

Fix the current notification storm in BOTH Electron Main (`main/index.ts:830`) and Renderer (`stores/bot-host.ts:3699`):

| Event | OS Notification | Sidebar Unread | Rationale |
| --- | --- | --- | --- |
| Intermediate `group.message.created` with `sessionId` while session is `running` | **Suppressed** | Live pulsing dot (no raw unread spam) | Avoids 6× OS popups during a 3-bot × 2-round debate |
| `approval.requested` / `human_request.created` inside a group | **Immediate high-priority OS alert** (click → jump to group & approval) | Amber attention dot | Never hide human blockers |
| `group.session.updated` → `concluded` (async/background & user not actively viewing group or origin Chief DM) | **1 single merged summary alert** (`<Group> · Roundtable concluded: <summary>`) | +1 unread summary | Calm, actionable signal |
| `group.session.updated` → `concluded` during **sync** Chief DM wait | **Suppressed** (Chief's unified DM reply handles notification once) | Auto-cleared for `mission` groups | Zero double-notify |
| Normal non-session `group.message.created` (human chatted directly in persistent group) | Coalesced per `groupId` with 5s debounce when unfocused/inactive | Normal unread counter | Preserves responsive persistent group chat |

---

## 8. Implementation Phases & Verification Plan

1. **Phase 1 — Shared Protocol, Risk & Prompts**: `bot-protocol.ts`, `bot-risk.ts` (CaMeL guards for new group tools), `team-tools.ts` (`group_convene`, `read_group`, `manage_group`, upgraded `post_to_group`/`create_group`, `buildSituationalBrief`), `routine-tool.ts` (`target_group_id`), `chief-constitution.ts`, `specialist-constitutions.ts`.
2. **Phase 2 — Dual Runtime & Storage Parity**: SQLite schema migrations (`bot_groups` + `bot_group_sessions`) + `#runGroupConvene` multi-round orchestrator + human interrupt co-steering + wait-edge cycle safety + quarantined taint propagation + `target_group_id` routines across BOTH `local-bot` and `bot-host` (REST/WS + Electron IPC/preload).
3. **Phase 3 — Store, Notifications & UI/UX**: `stores/bot-host.ts` (`groupSessions`, smart notification policy), `main/index.ts` (suppressed mid-session OS alerts + merged conclusion alert), `BotGroupSessionCard.tsx` (in Chief DM), `GroupChatPanel.tsx` (Roundtable banner, round dividers, quiet `[PASS]` chips, human co-steer banner), `BotRosterSidebar.tsx` (live war-room row + archived drawer), `components.css` (GPU compositor motion), 5 locales (`en`/`zh`/`ko`/`ru`/`th`).
4. **Phase 4 — Verification Gate & Real Zero-Mock E2E**:
   - Unit tests for multi-round convergence, early `[PASS]` exit, human interrupt co-steering, deadlock/cycle prevention, quarantined member taint propagation, persistent group delete guard, and anti-spam notification deduplication;
   - UI component tests (`BotGroupSessionCard`, `GroupChatPanel` roundtable UI, `BotRosterSidebar` archived missions, `compositor-animations.test.ts`);
   - Real Zero-Mock E2E test with compiled `resources/omp` verifying Chief autonomously convening a live multi-bot group session end-to-end.
