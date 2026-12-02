# Feature Discovery Redesign

## Goal

Make omp GUI capabilities discoverable without turning the main interface into a wall of buttons.

## Self-audit decisions

- Do not expose every command as a top-level button. That would recreate the current overflow problem.
- Use three layers: high-frequency direct actions, a searchable Tools Hub, and Labs/Advanced for experimental or risky features.
- Keep the command palette as an accelerator, not the only catalog.
- Reuse the existing `capabilities` sidebar id for the Tools Hub so persisted navigation pins keep working.
- Preserve existing drag/pin behavior and the More overflow menu.
- Prefer one obvious entry per workflow; secondary entry points may remain where they are contextual.
- Every new user-visible string is localized in English, Chinese, Russian, and Thai.
- Narrow windows use icon-only titlebar actions with tooltips; the Tools Hub remains scrollable and searchable.

## Information architecture

### Default sidebar

- New session
- Commands
- Search
- Agent Hub
- Memory
- PR Center
- Scheduled Tasks
- Tools

Plugins, Providers, Usage, Stats, Hotkeys, and Feedback remain pinnable overflow items.

### Tools Hub groups

1. Models & Providers
2. Workspace
3. Collaboration
4. Observability
5. Automation
6. Extensions
7. System & Labs

The Hub supports search, pinned items, recent items, and direct actions. It is the canonical discovery surface for app-wide features.

### Contextual entries

- Titlebar: Connect menu (collaboration, join, share, live voice), Stats, and Tools when the sidebar is hidden.
- Model picker: Providers, Model roles, Model presets, Compare, Benchmark.
- Changes panel: Review and Annotate.
- Composer: existing Modes panel remains the home for Plan/Goal/Loop/Vibe; Tools Hub links to Ratchet/Autoresearch.
- Command palette: unchanged execution layer, with Tools Hub as the visual catalog.

## Delivery phases

1. Tools Hub, sidebar entry, titlebar Connect/Stats/Tools actions.
2. Model picker and Changes panel contextual actions.
3. Tests, localization, changelog, production build.
4. Real Electron manual UI/UX audit with screenshots and iteration.
5. Final acceptance.

## Non-goals

- No commit, push, tag, or release.
- No attempt to GUI-ify every TUI-only command in one change.
- No new backend/RPC contract.
