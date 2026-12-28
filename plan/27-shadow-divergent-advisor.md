# Plan 27 — Shadow Divergent-Thinking & Metacognitive Advisor (幕后参谋)

> **Status**: Implemented (Local + Remote Native & Docker parity)
> **UX Mode**: Option A — Behind-the-Scenes Peer Advisor (zero toggles, silence-first, single final reply with subtle collapsible activity-rail trace only when the advisor actually intervenes).

## 1. Motivation & Design Goal

Even a strong primary bot can settle into tunnel vision on complex user requests: answering the literal question narrowly without surfacing second-order risks or better framings, accepting an unverified assumption instead of checking files/tests, overlooking a tool error, or stopping with speculative advice when a bounded verification `loop` would prove the answer.

At the same time, an advisor that speaks on every turn becomes unbearable noise and doubles latency on casual chat.

**Plan 27** introduces a default-on **Shadow Divergent & Metacognitive Advisor** that runs as an autonomous, silence-first peer observer behind the bot's reply:

1. **Autonomous Silence-First Gate**: The advisor decides for itself whether to stay silent (`silent`) or step in (`expand`, `critique_refine`, `escalate_loop`). Trivial turns (greetings, short acknowledgments, routine heartbeats, sub-bot delegations, quarantined bots, or already-strong answers) stay completely silent with zero UI clutter and minimal/zero overhead.
2. **Four-Dimension Capability Boundary Amplification**:
   - **Divergent Expansion (`expand`)**: Surfaces missing second-order questions, hidden trade-offs, upstream/downstream risks, or higher-leverage alternatives.
   - **Scope & Boundary Calibration (`expand` / `critique_refine`)**: Flags when the problem is framed too narrowly (treating a symptom instead of root cause), too broadly (premature complexity), or built on unverified assumptions.
   - **Behavioral & Epistemic Critique (`critique_refine`)**: Catches unverified claims, missed tool failures, sycophancy, boilerplate bloat, or half-completed fixes and steers the bot to verify and sharpen before delivering.
   - **Bounded Loop Escalation (`escalate_loop`)**: When iterative verification or multi-file convergence is warranted, arms Core's bounded `loop` mode (sanitized positional limit `"3"`, capped `1..4`) so the bot actually converges instead of stopping at speculation.
3. **Zero-Process Ephemeral Execution (`{ type: "btw", inject: false }`)**:
   - Reuses OMP Core's built-in ephemeral side-channel (`session.runEphemeralTurn` via RPC `btw`) directly inside the live bot sidecar.
   - Zero extra process/container spawn, zero extra RAM, prompt-cache reuse, full visibility into the live turn + tool outputs, strictly read-only verification tools (`read`, `grep`, `glob`), and zero mutation of the main session transcript.
   - Token usage flows automatically through the sidecar's `get_session_stats` delta into the unified Stats Dashboard.
4. **Option A UX (幕后参谋 — Single Crisp Final Bubble)**:
   - Pass 1 streams live with zero TTFT penalty.
   - While eligible DM/Group user turns settle, the runtime holds committing the draft message during the bounded advisor check (≤20s timeout, fail-open to `silent`).
   - If `silent`: Pass 1 commits immediately as the single final message with **zero** advisor pill and **zero** extra turn.
   - If the advisor intervenes: a completed `shadow_advisor` step is recorded on the same `runId` (rendered as a subtle collapsible pill in `ToolRunGroup` above the final reply), the live stream cleanly switches (`replace: true`) to Pass 2, and the bot produces **one** unified, upgraded final response without exposing internal advisor plumbing.
   - If Pass 2 fails, aborts, or yields empty output: automatic fallback commits Pass 1's held draft so a user answer is never lost.
5. **Self-Evolving Constitution (`brain/ADVISOR.md`) & Conversational Tuning**:
   - Auto-seeded in `BotBrainFs` (`brain/ADVISOR.md`, Git-versioned, revertible).
   - Read live on every evaluation — no sidecar restart required when Chief evolves it via `brain_write("ADVISOR.md")` or adjusts rhythm via `self_tune(shadow_advisor=...)` in response to user feedback.
6. **Hard Safety Invariants**:
   - **Fail-Open**: Any timeout, transport error, abort, in-flight `/btw` collision, or malformed JSON immediately resolves to `silent` (and cancels the ephemeral turn via `btw_cancel`).
   - **Anti-Loop Circuit Breaker**: Hard cap of `shadowAdvisorMaxRounds` (default `2`, max `3`) interventions per turn + `topicKey` deduplication + remaining time & `maxRunCostUsd` guards.
   - **CaMeL Taint Immunity**: Quarantined bots are skipped completely; runs carrying `external_untrusted` taint block `escalate_loop` and restrict advisor guidance strictly to read-only verification / injection defense.

## 2. Architecture & File Map

| Layer | File | Role |
|---|---|---|
| Shared Core | `src/shared/bot-core/shadow-advisor.ts` | Default `ADVISOR.md` constitution, zero-token pre-filter, prompt builder, strict fail-open JSON verdict parser, topic dedup, taint enforcement, refinement steer prompt, `btw_record` extractor, `BotToolStep` formatters |
| BrainFS | `src/shared/bot-core/brain-fs.ts` | Auto-seed Git-versioned `ADVISOR.md` alongside `SOUL.md`/`USER.md`/`MEMORY.md` |
| Protocol & Store | `src/shared/bot-protocol.ts`, `src/main/local-bot/store.ts`, `src/main/bot-host/store.ts` | `shadowAdvisorEnabled` (default `true`) & `shadowAdvisorMaxRounds` (default `2`) in `BotExecutiveSettings`; optional `replace?: boolean` on `message.delta` / `group.delta` |
| Prompts & Tools | `src/shared/bot-core/prompts/chief-constitution.ts`, `src/shared/bot-core/team-tools.ts` | Chief awareness of behind-the-scenes Shadow Advisor, Invisible Plumbing inclusion (`ADVISOR.md`), and `self_tune.shadow_advisor` conversational tuning |
| Local Runtime | `src/main/local-bot/runtime.ts` | Draft-hold + ephemeral `btw` consultation + bounded refinement / `set_loop_mode` escalation + `shadow_advisor` tool step + fallback draft safety |
| Remote Runtime | `src/main/bot-host/runtime.ts`, `src/main/bot-host/supervisor-client.ts` | 100% identical Shadow Advisor loop across Native & Docker remote hosts + `"btw_record"` in `BOT_EVENT_FILTER_TYPES` |
| Renderer Store & UI | `src/renderer/stores/bot-host.ts`, `src/renderer/components/bots/ToolRunGroup.tsx`, `BotChatPanel.tsx`, `GroupChatPanel.tsx`, `src/renderer/locales/*.ts` | Streaming `replace` support; dedicated subtle advisor glyph & localized summary in `ToolRunGroup`; visible as a single collapsed advisor pill above the refined reply even when regular tool steps are hidden |
| Verification | `src/shared/bot-core/shadow-advisor.test.ts`, `src/main/local-bot/runtime.test.ts`, `src/main/bot-host/executive-companion.test.ts`, `src/main/bot-host/real-executive-e2e.test.ts` | Pure unit tests, Local + Remote runtime behavioral tests, and Real Zero-Mock E2E test against compiled `resources/omp --mode rpc-ui` |
