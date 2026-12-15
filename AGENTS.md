# GUI Development Rules

This file governs the **omp GUI sub-repository**. Read it before any edit here — the directory layout (a repo nested inside the omp monorepo) is unusual and getting it wrong breaks builds or leaks commits into the wrong remote.

## Repository Identity

- **This repo is the real product repo:** [`nornzach/oh-my-pi-gui`](https://github.com/nornzach/oh-my-pi-gui). It owns all GUI code, commits, tags, and GitHub Releases.
- **Remote layout:** `origin` = `nornzach/oh-my-pi-gui` (push here). The surrounding monorepo's remotes are NOT this repo's remotes — never `git push` from inside `packages/gui/` expecting monorepo changes to go anywhere, and never push anything to `can1357`.

### The three repos — never confuse them

| Repo | Role | Push? | Pull/sync from? |
|---|---|---|---|
| [`nornzach/oh-my-pi-gui`](https://github.com/nornzach/oh-my-pi-gui) | **This repo** — GUI product, releases. | ✅ all GUI work | only own commits |
| [`nornzach/oh-my-pi`](https://github.com/nornzach/oh-my-pi) | **Monorepo fork** (`origin` of the enclosing checkout) — agent source; the only sidecar build source, and the monorepo the README's build-from-source flow clones. | ✅ (from the monorepo root, not from here) | only own commits |
| [`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi) | **Upstream** (`upstream` of the enclosing checkout) — where new omp features come from. | ❌ **NEVER** | ✅ `scripts/sync-upstream.sh` |

- GUI changes belong to this repo and its `origin`. Before syncing, committing, or packaging, check status, active ref, and remote in each repository separately. Preserve existing changes and nested checkouts; stage paths explicitly. Do not commit, push, or release unless the task authorizes it.
- Agent-side work (RPC commands, session logic, `packages/agent|coding-agent|ai|…`) belongs to the **monorepo**, commits at the monorepo root, and pushes to `nornzach/oh-my-pi` (fork) — it does not exist in this repo's history even though the files sit above this directory.

### Upstream sync (pulling new omp features)

Run the script from the monorepo root; it performs the rebuild and verification a plain merge misses:

```bash
bash packages/gui/scripts/sync-upstream.sh
# fetch upstream → incoming list → merge upstream/main → bun install →
# pi_natives re-provision on version bump → gen:stats → build:omp → GUI build + tests
```

- Conflicts: resolve, commit the merge, re-run with `SKIP_MERGE=1`.
- The script ends by writing `sidecar-source.json` from the current fork commit. Recheck that pin if any Core changes are committed after the sync; its value must match the source that actually builds the release binaries.

## Nested Checkout Layout

This repo lives at `packages/gui/` inside a clone of the omp monorepo:

```
oh-my-pi/                    ← monorepo (upstream sync + sidecar source)
├── packages/coding-agent/   ← agent source compiled into the sidecar
├── packages/natives/        ← native addon compiled into the sidecar
└── packages/gui/            ← THIS repo (own .git, tags, releases)
    ├── .git/                ← GUI repo — do not confuse with monorepo .git
    ├── src/                 ← GUI code (commits land here)
    └── resources/omp*       ← sidecar binaries (gitignored, built locally)
```

- The monorepo is the Core source and upstream integration point. The GUI repo owns the desktop installer releases.
- `git status` / `git log` / `git push` run inside `packages/gui/` act on the GUI repo. Anything outside `packages/gui/` acts on the monorepo.
- Do not move this directory out of the monorepo: `scripts/build-bundled-omp.ts` resolves `../../coding-agent` relative to it. If you clone standalone, building the sidecar requires the monorepo next to it (see README → Build from source).

## Sidecar & Packaging Rules

The GUI runs the agent as a **bundled sidecar** (`resources/omp`, a compiled `Bun.build --compile` binary of `packages/coding-agent`). Rules that keep packaging sane:

- `resources/omp` and `resources/omp.*` are **gitignored build artifacts** (~120 MB each). Never commit them; never hand-edit them.
- Build the arm64 sidecar with `bun run build:omp`; cross-build Intel with `bun run build:omp:x64` (outputs `resources/omp.x64`). The script auto-stages the matching `pi_natives` addon — including replacing stale addons whose version sentinel doesn't match — downloads it from npm when missing, and restores the natives directory afterwards. It requires the monorepo neighbors and fails with setup instructions when they're absent.
- The sidecar embeds the `pi_natives` native addon. After syncing the monorepo with upstream (version bump), re-provision natives **before** `build:omp` — `scripts/sync-upstream.sh` automates this.
- Packaging reads the sidecar via `extraResources` (`electron-builder.yml` → `resources/omp` for arm64, `electron-builder.x64.yml` → `resources/omp.x64` for Intel). Building x64 from the default config ships the wrong-arch sidecar — always package Intel with `bun run package:mac:x64` (the x64 config), never plain `package:mac`.
- A packaged GUI never consults a system-installed `omp`. `src/main/index.ts` (`resolveBundledOmp`) only accepts the bundled binary; missing binary = actionable error, not a fallback.

## Release Runbook

Follow these steps for an authorized GUI release. Keep the previous complete release as `latest` while the candidate is built and verified. A local test package uses the matching source and architecture without creating a tag or uploading any assets.

**Default release rule (hands-free CI):** Normal GUI releases are fully hosted by GitHub Actions (`.github/workflows/release.yml`). After pushing any Core changes and verifying `package.json`, `CHANGELOG.md`, and `sidecar-source.json`, simply commit, tag `vX.Y.Z`, and push `origin main vX.Y.Z` in `packages/gui/`. **Do NOT build release installers locally, do NOT download/upload release payloads over the local network, and do NOT block waiting on CI after pushing the tag** unless the user explicitly asks to monitor the run or asks for a local test package — once the tag is pushed, the user can shut down their machine and let GitHub Actions create the draft, build/verify all platforms, validate all 17 assets + 3 updater feeds, and publish `latest` automatically.

### 1. Select and verify the candidate

- Check status, active refs, and remotes in the GUI and Core repositories separately. Fast-forward clean tracking branches with `git pull --ff-only` where needed. Use a clean checkout or an isolated build directory and preserve unrelated changes and ignored binaries. The nested GUI and wiki checkouts can appear as untracked at the Core root.
- Keep the verified Core pin for GUI-only releases. When the release includes an upstream update, use `scripts/sync-upstream.sh` and verify compatibility with the selected Core. Use `UPSTREAM_TAG=vX.Y.Z` when intentionally targeting a published Core release.

```bash
bash packages/gui/scripts/sync-upstream.sh
# After resolving and committing any merge conflicts at the monorepo root:
# SKIP_MERGE=1 bash packages/gui/scripts/sync-upstream.sh
```

- Push any Core changes to the fork first. Generate the full SHA with `git rev-parse HEAD`, verify it resolves locally and on GitHub, and check that it is reachable from the intended fork ref. Record that SHA and repository in `sidecar-source.json`.
- Set `package.json` to `X.Y.Z`, finalize the changelog, and update version notes or fixed links in both README languages where applicable. Run `bun run test`, `bun run check`, `bun run check:protocol`, and `bun run build` from the GUI repo. Run targeted Electron tests for changed interactions.
- Check the candidate's workflow triggers before tagging. Never add `release: published` triggers that rebuild/upload with `--clobber` (they would overwrite verified assets when the draft goes public). Only `release.yml` (`push: tags: ['v*']` + `workflow_dispatch`) orchestrates releases, calling the three platform workflows via `workflow_call`.
- Commit in the GUI repo with `release(gui): vX.Y.Z`. Check the tag's `package.json` and `sidecar-source.json` with `git show` and compare them with the intended version and verified full Core SHA. Push GUI `main` and the tag to its `origin`, and read back the remote tag's commit. Keep pushed tags immutable. Once the tag is pushed, hand off to GitHub Actions (share the Actions run URL if helpful; do not stay polling unless requested).

### 2. Stage and build (automated via tag push)

- Pushing a version tag `vX.Y.Z` automatically triggers `.github/workflows/release.yml` (hands-free end-to-end):
  1. `prepare` validates `package.json`, `sidecar-source.json`, and Core SHA reachability on GitHub, extracts release notes from `CHANGELOG.md` via `scripts/extract-release-notes.ts`, and creates a private Draft Release.
  2. `release-macos.yml` (arm64 + x64), `release-windows.yml` (x64), and `release-linux.yml` (x64) run in parallel via `workflow_call`, reusing SHA-256 verified native addon caches (`.github/actions/native-cache-restore` + `scripts/native-cache.ts`) when the exact Core native source tree and toolchain match, rebuilding the sidecar and running all packaging/ABI/codesign/smoke gates.
  3. `publish` runs only after all 3 platforms succeed, verifies all 17 assets and all 3 updater feeds via `scripts/verify-release-draft.ts`, publishes the draft as `latest` (or prerelease for `-` tags), and verifies HTTP 200 on all 3 public feeds. Any failure leaves the draft private and keeps the previous `latest` untouched.
- For manual recovery, staging-only (`auto_publish=false`), forced native rebuild (`force_rebuild_natives=true`), or an authorized backfill of an existing tag, dispatch `release.yml` or individual `release-{macos,windows,linux}.yml` workflows with `workflow_dispatch`. Check the workflow revision, GUI checkout, and Core checkout in each run before accepting its artifacts.
- Start macOS arm64, macOS x64, Windows x64, and Linux x64 jobs in parallel. Resolve both checkouts and version metadata, check the lockfiles and actual toolchain versions, and run type and generated protocol checks on the target platform before expensive native builds. Use the same recorded Bun version for candidate builds and retries, respecting the Core minimum. Preserve LF for exact generated-file comparisons on Windows.
- Reuse verified native outputs when the native build inputs match. Compare the native source and dependency closure, build scripts and flags, Rust toolchain and target SDK or sysroot, platform, architecture, and CPU variant. Check the artifact digest and keep its source and toolchain provenance. A Core version string or addon version sentinel alone cannot establish that match. Rebuild affected outputs on a mismatch or cache miss and recompile the sidecar whenever its inputs change. For GUI-only changes, an already verified sidecar can be reused when its source, toolchain, target, and embedded assets match the candidate. Package the exact verified binary and record its digest.
- Linux uses the explicit `linux-x64` Bazel target and requires the addon to pass the `GLIBC_2.17` symbol-version gate. Use isolated output directories and `--publish never` during installer creation.

### 3. Verify the packaged applications

For local Mac builds, stage the verified native inputs before building the sidecar:

```bash
bun run build:omp          # → resources/omp     (darwin-arm64)
bun run build:omp:x64      # → resources/omp.x64 (darwin-x64)
bun scripts/smoke-sidecar.mjs resources/omp
bun run package:mac:arm64 -- --publish never
bun run package:mac:x64   -- --publish never
```

- Run `scripts/smoke-sidecar.mjs` against the packaged binary on a compatible host and require a successful RPC handshake and settings round trip. Use an isolated app data directory and Agent profile for packaged GUI startup checks. Unset `ELECTRON_RUN_AS_NODE` before launching the GUI. Report native-host, Rosetta, static, runtime smoke, and full interaction results at the level actually verified.
- On macOS, verify DMG integrity with `hdiutil verify`. For both the DMG-mounted app and the updater ZIP-extracted app, check `codesign --verify --deep --strict`, the app version, the GUI and sidecar architectures, and the packaged sidecar smoke. Signing is ad-hoc and the app is unnotarized. Use `scripts/merge-mac-feeds.ts` to produce one `latest-mac.yml` covering both architectures and to check SHA-512 and size against the payloads.
- On Windows, check x64 PE, locale `.pak` files, renderer startup, and sidecar smoke. On Linux, smoke-test the `.deb`-extracted sidecar on Ubuntu 22.04 and retain the addon ABI check results. When changing updater behavior, test an upgrade from the previous supported release with an isolated profile and check that the updated app can start its bundled sidecar.

### 4. Verify the draft and publish

Verify the following files are uploaded and nonempty in the same draft. Upload payloads and blockmaps before publishing their updater metadata.

| Platform | Release assets |
|---|---|
| [macOS](.github/workflows/release-macos.yml) | `omp-X.Y.Z-arm64.dmg`, `omp-X.Y.Z-arm64-mac.zip`, `omp-X.Y.Z.dmg`, `omp-X.Y.Z-mac.zip`, their four `.blockmap` files, and `latest-mac.yml` |
| [Windows](.github/workflows/release-windows.yml) | `omp-X.Y.Z-setup.exe`, `omp-X.Y.Z-setup.exe.blockmap`, `omp-X.Y.Z-portable.exe`, and `latest.yml` |
| [Linux](.github/workflows/release-linux.yml) | `omp-X.Y.Z.AppImage`, `omp_X.Y.Z_amd64.deb`, `omp-X.Y.Z-x86_64.rpm`, and `latest-linux.yml`. Include any separately generated blockmap. |

- In normal tag-push releases, `release.yml`'s `publish` job executes `scripts/verify-release-draft.ts` automatically after all three platforms succeed, publishes the verified draft as `latest` (or prerelease for `-` tags), and verifies HTTP 200 on all 3 public updater feeds.
- For manual staging (`auto_publish=false`) or recovery/backfill: query the assets through the authenticated release API, run `scripts/verify-release-draft.ts` against the downloaded feeds, and publish with `gh release edit vX.Y.Z --draft=false --latest --repo nornzach/oh-my-pi-gui`. Read back `/releases/latest`, check public download links and updater feeds for that exact tag, and report the verified targets. The site reads these links from GitHub. Update other docs and post issue replies only when requested, following the enclosing GitHub rules.

### 5. Recover a failed build or release

- Keep the draft private on any failed gate. Read the failed job step and log before retrying. Retry only the failed target or step when inputs match, preserve passing artifacts, and resume failed transfers where possible. Check the asset state and digest before retrying a quiet upload.
- Fix source or pin errors in a new candidate commit. An existing pushed tag stays immutable. For an already published tag, prefer a new version when shipped behavior changes. For an authorized asset backfill with a corrected pin, dispatch the fixed workflow with `tag=vX.Y.Z`, `gui_ref=refs/tags/vX.Y.Z`, and `monorepo_sha=<verified full SHA>`. Record the actual build inputs and reason in the release notes. A plain rerun still uses the old pin. Reverify the affected artifacts and the combined feeds.
- When public packages are confirmed broken, restore the previous verified release as `latest` while preparing the fix and verify the actual public URLs and update behavior. Users already on a bad version may need a newer fixed release or manual reinstall. Never silently replace payload bytes under an existing version without updating and verifying the matching hashes and blockmaps.
- Fork drills publish only to the triggering GUI repository. To use a different Core fork, set `OMP_CORE_REPO` and commit its matching `sidecar-source.json`.

## Local Verification

- `bun run check` runs the surface policy, Biome, and GUI type checks. Use `bun run check:types` for a focused type pass. The nested checkout can use hoisted tools from the fork; if lint results differ from a standalone clone, check the resolved tool version against the relevant lockfile before changing the rules.
- `bun run test` runs Vitest; `bun run build` creates `out/` and checks that the packaged main bundle does not rely on hoisted dependencies. `bun run check:protocol` checks RPC and stats contracts against the adjacent Core checkout and also runs during `build:omp`.
- `bun run test:e2e e2e/issues-fixes.e2e.ts` checks the Electron UI with an isolated profile and a synthetic sidecar after `bun run build`. `e2e/real-core.e2e.ts` exercises the actual sidecar. Give each case its own state; use semantic locators, real clicks, keyboard input, and overlap or focus checks. A DOM node existing does not prove it is visible or clickable.
- Respect the enclosing commit convention: no AI attribution trailers.

## Code Conventions

- Follow the enclosing monorepo's `AGENTS.md` for TypeScript style (no `any`, no inline imports, `#private` fields, Bun APIs over Node where cleaner).
- Keep code at its owner. Core owns provider policy, account identity, and persisted session events. Electron main owns filesystem/process work and settings that affect sidecar spawn. Expose typed IPC via `src/shared/ipc-types.ts` and the preload bridge; the renderer owns interaction and display state. Update the Core producer and GUI consumer together for wire changes; keep `scripts/protocol/` checking the shapes the GUI consumes.
- Reuse the owning helper and export only what another module consumes. During cleanup trace Electron and HTML entrypoints, lazy imports, IPC/RPC registration, configuration, packaging hooks, test fixtures, and CSS/locale name families. A static scan is a candidate list. Keep compatibility code for released preferences and session formats until its migration path is proven.
- Keep comments that explain an invariant, race, protocol constraint, or platform workaround. Remove commented-out implementations, stale plan references, and descriptions that repeat the next line. Put durable conventions here and product history in the changelog.
- i18n: every user-visible string goes through `useT()` (components) or `translate()` (services). Update `src/renderer/locales/{en,zh,ru,th,ko}.ts` together and run the locale tests for key and placeholder parity. Native menus and Core settings-schema labels have separate localization maps.
- Keep normal content surfaces transparent, using borders, `text-omp-*` and the shared motion tokens in `src/renderer/styles/global.css`. Use the existing overlay primitives and layer helpers for real overlays; menus must paint and receive clicks above dock headers. A focused overlay must handle Escape before the turn abort handler.
- Rendering model output: sanitize through `MarkdownRenderer` (rehype-sanitize schema in `src/renderer/lib/markdown.tsx`) — never `dangerouslySetInnerHTML` with raw model text.
- Tool-rendered text follows the monorepo's TUI sanitization rules (tabs, truncation, path shortening) via the helpers in `src/renderer/lib/format.ts`.
- Preview ceilings come from the tiers in `src/renderer/lib/preview.ts` (`PREVIEW_SCROLL_*` + line caps) — don't invent new `max-h-*` values in tool renderers. Captured subprocess output renders through `AnsiText` (`src/renderer/lib/ansi.tsx`), never raw (ANSI escapes would print literally).
- Tests use the linkedom harness pattern (see `src/renderer/components/chat/ThinkingBlock.test.tsx`). Mount through `I18nProvider`; restore mocks and reset stores after each test. Exercise observable changes and races; never use `mock.module()` or source-text assertions.

## Interaction and State Patterns

- **Session and transcript:** Use `SessionRuntime` and tab-addressed RPC for work that can cross an `await`; recheck the same tab/session and event version before applying a fetched snapshot. Keep persisted entries, optimistic/live messages, and local builtin replies distinct. Reconcile using `mergeFetchedTranscript`/message identity helpers; preserve local command output across refresh, and compare image content by digest when base64 and blob references represent the same image. Verify streaming, `message_end`/`agent_end`, tab switches, hydration, and reopening.
- **Disclosures and scroll:** Every expanded process, thinking block, tool output, read group, or context detail has its own bottom `CollapseButton`. Bind it to the same open state as the header; it stays clickable after the turn ends, collapses only that block, and does not depend on being the last block, hover, or live state. Exercise click and scroll anchoring with multiple rows open, during streaming and after finalization.
- **Requests and drafts:** Queue extension UI by tab/request ID, reuse the form body and response handler for inline/modal rendering, and keep one draft per request across tab switches. Use the dialog when the owning conversation is out of view. Keep composer transformations shared between preview and submit; paste-marker folding and the large-paste menu are independent settings.
- **Quotas, proxy, and project actions:** Merge repeated quota reports by provider/account/organization before display; keep distinct organizations separate and distinguish unknown usage from exhausted allowance. Preserve local/private endpoints and `NO_PROXY` when applying a proxy; explicit direct mode ignores the system proxy. Removing a sidebar project only changes registration; deleting sessions or files is a separate action.
