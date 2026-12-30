# Working on the tannerpolley/t3code fork

The fork is upstream `pingdotgg/main` plus the minimal keep list below. It was rebuilt from upstream on 2026-12-07; previous forks are tagged `archive/fork-main-2026-12-07` and `archive/fork-main-2026-12-08` (and the earlier rebuild is tagged `archive/fork-main-2026-11-25`). Prefer upstream behavior everywhere else.

This page owns the fork's rules for every agent and provider. Where it differs from [AGENTS.md](../../AGENTS.md), this page wins. Put new fork rules here, not in AGENTS.md or an agent's own memory.

## Where this page overrides AGENTS.md

- **Live database.** Never run `vp run migrate-dev-db`, `sqlite3 .backup`, `dbstat` or another long read against `~/.t3/userdata/statev2.sqlite`. It is over 10 GB, and a long reader blocks WAL checkpoints, which stalls every write in the running T3.
  - To look something up, open `file:$HOME/.t3/userdata/statev2.sqlite?mode=ro&immutable=1`, which takes no locks. It ignores the live WAL, so results can be stale and `COUNT(*)` can report "malformed". That is not corruption.
  - Test with unit tests, an empty schema or a database the worktree already has.
- **Process lifecycle.** Dev servers still start from your own shell. [Build desktop artifacts](#build-and-stage-the-linux-appimage) in a `systemd-run --user` unit, because a build in a plain shell dies with the agent's session. If the owner asks you to launch the live app, also use `systemd-run --user`, never your shell directly.
- **Checks before push.** Run only the test files you changed or that sit beside changed files (`vp test run <files>`), never `vp run check:changed`. GitHub CI runs the fast checks and full suites. Commit with the pre-commit hook on; never `--no-verify`.
- **Providers.** Codex, Claude and Antigravity (Gemini) are in use. For a fork-only change, record Cursor, Grok, OpenCode, Pi, Kiro, Muse Code and fx as "not handled".
- **Evals.** The owner uses subscriptions and has no Anthropic API key. Never ask for one with `request_secret` or wait on a paid eval.

## Keep list

Keep fork code in fork-owned files with small hooks in upstream files. When upstream ships something that covers an item, drop the fork code.

1. **Single live visual toggle (`forkVisualsEnabled`)** in **Settings → Appearance** (`packages/contracts/src/settings.ts`, `apps/web/src/fork/settings/ForkSidebarSettingsRows.tsx`, `apps/web/src/fork/settings/forkSettingsSearch.ts`, `apps/web/src/appInit.tsx`, with thin hooks in `AppearanceSettingsPanel.tsx` and `settingsSearch.ts`). Defaults to `true`; toggling `false` immediately turns off the sidebar child-agent tree, the question pop-up and inline math alignment with zero restart. Its nested `sidebarLineageAutoExpand` toggle (defaults to `false`) opens parents of live child agents on their own; otherwise the tree stays collapsed until the user expands it or opens a child thread.
2. **Boring sidebar project sections and drag-to-reorder**, the upstream-ready `upstream-feat/boring-sidebar-sections` implementation, isolated behind fork-owned modules (`apps/web/src/fork/sidebar/`, `apps/web/src/fork/settings/`, `apps/web/src/fork/fork.css`, `packages/client-runtime/src/fork/folderCardLayout.ts`, `apps/mobile/src/features/threads/fork-boring-sidebar.tsx`, `apps/mobile/src/fork/`, and `apps/mobile-nitro/src/fork/threadRow.tsx`). Stored in server settings, on web, desktop and mobile. Enable **Settings → General → Boring sidebar** to see **Project sections**, **Use custom thread row layout** and **Dynamic folder icons**. All three default **on** in this fork and work independently of `forkVisualsEnabled`. The old fork's `sidebar_layout` database table is no longer read, and its sections are not migrated.
3. **Inline math baseline alignment** (`apps/web/src/markdown/wordsHast.ts` `--math-ascent` variable + `[data-fork-visuals="true"] .chat-markdown [data-markdown-math="inline"]` rules in `apps/web/src/fork/fork.css`, imported from `apps/web/src/index.css`). Gated on `forkVisualsEnabled`.
4. **Merged-worktree cleanup** (`apps/server/src/vcs/worktreeCleanup.ts` and its minimal hook in `apps/server/src/storageCleanup.ts`): detects branches merged directly into the default branch via reflog + ancestry, upgrades `tracked-changes` to `uncommitted-changes` on merged worktrees, and cleans up integrated local/origin worktree branches after removal.
5. **Pinned files and PDF bookmarks** in the Files surface (`apps/web/src/components/files/pinnedFiles.ts`, `PinnedFilesSection.tsx`, `pdfBookmarks.ts`, `PdfBookmarksPopover.tsx`, and minimal hooks in `FileBrowserPanel.tsx`, `FilePreviewPanel.tsx` and `PdfViewer.tsx`). Stored in the client's local storage; web and desktop only.

6. **Desktop-idle phone alerts** (`apps/server/src/relay/DesktopIdleNotifications.ts`, `apps/web/src/components/settings/DesktopIdleNotificationsRow.tsx`, `apps/web/src/fork/settings/forkSettingsSearch.ts`, the `mobileNotifyAfterDesktopIdleMinutes` server setting, and small hooks in `AgentAwarenessRelay.ts`, `server.ts`, `SettingsPanels.tsx` and `settingsSearch.ts`). Defaults to `5` minutes in this fork. Reads the idle time the desktop app already reports; holds alerting T3 Connect publishes while the desktop is in use.

7. **GitHub Issues board** side-pane surface (`packages/contracts/src/dispatch/projectBoard.ts`, `packages/source-control-github/src/server/dispatch/` with its `projects.graphql`, `apps/web/src/dispatch/components/issue/`, `apps/web/src/dispatch/state/projectBoard.ts`, `apps/web/src/dispatch/issueBoardScope.ts`). Shows the repository's linked GitHub Project and moves cards between Status options. Hooks: the optional `projectBoard` port in `IssueTracker.ts`, two `IssueService` methods and `projectBoard.*` RPCs, and the `issues` right-panel surface. No server persistence; board view choices live in browser storage.

8. **Turn-1 thread orientation and inline project brief** (`fork/server/thread-orientation`: `apps/server/src/fork/ThreadOrientation.ts`, and hooks in `RunExecutionService.ts` and `server.ts`). Injects a `t3_thread_orientation` block with the thread's role and scope and its linked issues; coordinators also get the optional `.agents/overview.md` / `.t3/overview.md` brief inline and the project's active threads. No network calls and no migration.

9. **Unified `role-models.json` context** (`fork/server/role-models-file`: `RoleModelsFile.ts` and `RoleModelsContext.ts`). The repository's `.agents/role-models.json` (searched up to the git root), else `~/.agents/role-models.json`, is the sole source of truth. Injects `t3_role_models` on turn 1 for coordinators and again when the file changes. No migration.

10. **Per-thread Codex `autoCompactLimit` model option** (`fork/server/codex-auto-compact-limit`: `apps/server/src/codexModelOptions.ts`, `CodexProvider.ts`, `CodexChatGptModels.ts`, `CodexAdapter.ts`). Exposes a model-window-bounded `autoCompactLimit` select option (`default`, `120k`, `180k`, `240k`, plus `360k`/`450k` on 500k models) and forwards non-default limits as `config.model_auto_compact_token_limit` on `thread/start`, `thread/resume`, and `thread/fork`, reloading loaded threads when changed.

## Fork Feature Registry

Every isolated feature or upstream fix has its own [topic branch](#branch-and-build-workflow), grouped as `upstream-fix/*`, `upstream-feat/*`, `fork/ui/*`, `fork/server/*`, `fork/workflow/*` and `fork/infra/*` and pushed to `origin`. Update this table and [fork-features.html](fork-features.html) whenever a feature is added, dropped, or upstreamed.

### Upstream-bound (`upstream-fix/*`, `upstream-feat/*`)

| Feature / fix                                    | Branch                                           | Upstream PR                                                                          |
| ------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Grouped sidebar respects Created thread sort     | `upstream-fix/grouped-sidebar-created-sort`      | [#50868](https://github.com/pingdotgg/t3code/pull/50868), closed unmerged 2026-12-24 |
| Sidebar row editor Boring preview fix            | `upstream-fix/sidebar-row-editor-boring-preview` | [#50869](https://github.com/pingdotgg/t3code/pull/50869), closed unmerged 2026-12-08 |
| Sidebar row preview sample environment name      | `upstream-fix/sidebar-row-preview-sample-env`    | [#50870](https://github.com/pingdotgg/t3code/pull/50870), closed unmerged 2026-12-23 |
| Inline math baseline alignment                   | `upstream-fix/inline-math-baseline`              | queued                                                                               |
| Queue automatic wakes while awaiting human input | `upstream-fix/queue-wakes-during-human-input`    | [#51512](https://github.com/pingdotgg/t3code/pull/51512), closed unmerged 2026-12-24 |
| Right-panel project issues browser               | `upstream-feat/right-panel-project-issues`       | queued                                                                               |
| Boring sidebar project sections & folder reorder | `upstream-feat/boring-sidebar-sections`          | queued                                                                               |

The 2026-12-30 sync retains three fixes from closed PRs.

- **#50868.** [#55980](https://github.com/pingdotgg/t3code/pull/55980) keeps send order when groups are hidden. The fork also respects **Created** for working threads in project folders ([#49117](https://github.com/pingdotgg/t3code/issues/49117)).
- **#50870.** The PR closed after a merge conflict. The row preview still uses linked environment names and falls back to **Example Mac**.
- **#51512.** [#55295](https://github.com/pingdotgg/t3code/pull/55295) protects ACP questions and [#52085](https://github.com/pingdotgg/t3code/pull/52085) handles agent sends. Delegated results and notifications can still steer a running turn directly. The fork checks for pending questions, approvals and secret requests before that steer, including when a provider reports launch notice reads.

### Fork UI (`fork/ui/*`)

| Feature                                                   | Branch                                        | Base / notes                                                                                       |
| --------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Custom thread row layout in Boring sidebar                | `fork/ui/boring-sidebar-custom-rows`          | standalone; defaults on (`boringSidebarCustomRowLayout: true`), web/desktop & mobile               |
| Dynamic open/closed folder icons in Boring sidebar        | `fork/ui/boring-sidebar-dynamic-folder-icons` | standalone; defaults on (`boringSidebarDynamicFolderIcons: true`), web/desktop & mobile            |
| Live child-agent lineage tree in sidebar                  | `fork/ui/sidebar-lineage-tree`                | off `fork/infra/fork-visuals-toggle`; omits finished agents                                        |
| Icon-only thread status option                            | `fork/ui/icon-only-thread-status`             | standalone; optional form in Sidebar / Thread rows editor, web/desktop & mobile                    |
| Mobile Boring sidebar custom rows & icon-only status      | `fork/ui/mobile-boring-sidebar-visuals`       | off `main`; ports `boringSidebarCustomRowLayout` and `time:compact` to mobile                      |
| Auto-expand setting for the lineage tree                  | `fork/ui/sidebar-lineage-auto-expand`         | off `main`; defaults off (`sidebarLineageAutoExpand: false`)                                       |
| Default side panel tabs (Files, Changes, Issues, Project) | `fork/ui/right-panel-default-tabs`            | standalone; defaults empty (`rightPanelDefaultSurfaces: []`); seeds tabs without opening the panel |
| Bottom-right cross-thread question popup                  | `fork/ui/question-popup`                      | off `fork/infra/fork-visuals-toggle`                                                               |
| Files panel pinning (workspace, worktree, host)           | `fork/ui/files-pinning`                       | standalone                                                                                         |
| PDF bookmarks popover                                     | `fork/ui/pdf-bookmarks`                       | standalone                                                                                         |

### Fork Server & Desktop (`fork/server/*`)

| Feature                                      | Branch                                 | Base / notes                         |
| -------------------------------------------- | -------------------------------------- | ------------------------------------ |
| Desktop-idle mobile push alerts              | `fork/server/idle-mobile-alerts`       | standalone; defaults to 5 min        |
| Auto-redeem expiring reset credits           | `fork/server/expiring-reset-credits`   | standalone; defaults on              |
| Staged Linux AppImage updates & server drain | `fork/server/staged-updates-and-drain` | standalone                           |
| Safe stale worktree cleanup                  | `fork/server/worktree-cleanup`         | standalone                           |
| Turn-1 thread orientation & project brief    | `fork/server/thread-orientation`       | standalone; always on                |
| Unified `role-models.json` context           | `fork/server/role-models-file`         | standalone; always on                |
| Per-thread Codex `autoCompactLimit` option   | `fork/server/codex-auto-compact-limit` | standalone; defaults to model native |

### Fork Workflow & Infra (`fork/workflow/*`, `fork/infra/*`)

| Feature                                      | Branch                                 | Base / notes                                                    |
| -------------------------------------------- | -------------------------------------- | --------------------------------------------------------------- |
| GitHub Issues board side pane                | `fork/workflow/github-issues-board`    | standalone                                                      |
| Master `forkVisualsEnabled` toggle & CSS     | `fork/infra/fork-visuals-toggle`       | standalone; defaults on                                         |
| Fork guide, AGENTS pointer & feature catalog | `fork/infra/fork-docs-and-catalog`     | standalone                                                      |
| Upstream sync with custom frontends          | `fork/infra/custom-frontend-sync`      | merges upstream #51214                                          |
| Custom frontend follow-up, tests & docs      | `fork/infra/custom-frontend-followup`  | off the sync branch                                             |
| Sidebar thin fork-plugin & CSS seams         | `fork/infra/sidebar-thin-plugin-seams` | off `main`; isolates web, mobile & Nitro sidebar/settings seams |

### Temporary upstream cherry-picks

Open upstream PRs carried on `main` until upstream merges them. At the next sync, **drop** each one that has landed and take upstream's version.

None currently open:

- [#51326](https://github.com/pingdotgg/t3code/pull/51326) closed unmerged on 2026-12-11 without upstream landing IPv6 loopback support, so this fork retains its own numeric-loopback `127.0.0.1` → `[::1]` fallback for `http://localhost` dev servers in `apps/desktop/src/electron/FrontendServer.ts` (`fork/infra/custom-frontend-followup`).
- [#51426](https://github.com/pingdotgg/t3code/pull/51426) (a **Custom frontend** row in Settings → Appearance) closed unmerged on 2026-12-12 and was not carried here; upstream [#51722](https://github.com/pingdotgg/t3code/pull/51722) provides the **Custom frontend** Command Palette submenu (**Configure…** and **Restore bundled frontend**).

## Custom frontends on this fork

Upstream's [custom frontends guide](../user/custom-frontends.md) applies. A swapped frontend replaces only the UI; the installed app still supplies the desktop bridge and the local server.

### Compatibility matrix

What each fork feature needs when the frontend is built from this fork:

| Needs                       | Features                                                                                                                                                                                                                                                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **UI only** (stock or fork) | `forkVisualsEnabled` toggle, inline math baseline, Boring sidebar custom row layout, Boring sidebar dynamic folder icons, sidebar lineage tree, icon-only thread status, cross-thread question popup, Files pinning, PDF bookmarks, right-panel project issues browser, default side panel tabs                                                 |
| **Fork server**             | Boring sidebar project sections and drag-reorder, GitHub Projects board (`projectBoard.*`), desktop-idle phone alerts (`mobileNotifyAfterDesktopIdleMinutes`), auto-redeem expiring reset credits, queued wakes during human input, merged-worktree cleanup, turn-1 thread orientation, `role-models.json`, per-thread Codex `autoCompactLimit` |
| **Fork desktop and server** | Staged Linux AppImage updates and server drain (`drainAndInstallUpdate`, `cancelUpdateDrain`)                                                                                                                                                                                                                                                   |

- On a stock desktop, `forkVisualsEnabled`, `sidebarLineageAutoExpand`, `rightPanelDefaultSurfaces`, `boringSidebarCustomRowLayout`, `boringSidebarSectionsEnabled` and `boringSidebarDynamicFolderIcons` don't persist: its `ClientSettingsSchema` drops them on save, so they return to their default after a restart (`sidebarLineageAutoExpand` off, `rightPanelDefaultSurfaces` empty, the other four on).
- On a stock server, project sections offer no edits. Nothing else checks for the fork server: the Project pane, the phone alerts row and the reset credit switch can still appear and then fail or not save, and the other server features don't happen.
- A new `DesktopBridge` method must be optional and checked before use, because the desktop may be older than the frontend.

### Run a worktree UI on Linux

1. In a worktree based on `main`, run `vp run dev:web`.
2. In the installed app, tap **Alt** to open the menu, then **View → Use Custom Frontend…**.
3. Paste the Vite **Local** URL and click **Trust and Use**.
4. To go back, tap **Alt** and use **View → Restore Bundled Frontend**.

The installed app owns the Alt menu, so **Alt → View → Restore Bundled Frontend** (or **Use Custom Frontend…**) is the recovery route whenever the Command Palette can't help:

- the custom page is blank or stuck;
- a saved custom frontend failed to connect and the desktop fell back to the bundled UI, where **Restore bundled frontend** is disabled;
- the desktop is older than the frontend and lacks the chooser bridge, so the palette omits the **Custom frontend** submenu.

Otherwise the Command Palette's **Custom frontend** submenu offers **Configure…** and **Restore bundled frontend**.

The installed app must include `fork/infra/custom-frontend-followup` (`FrontendServer.ts` `[::1]` fallback) when the dev server listens on `[::1]`.

### Match the installed fork build

Fork AppImages are versioned `<upstream>-v<fork>`, such as `0.1.14-v2.13.46.16`, and tagged `release/v2.13.46.16`. No upstream tag has that name, so the upstream guide's `git rebase v<installed version>` doesn't work here.

- To match the installed build, base the worktree on `release/<fork version>`.
- To bring a topic branch up to date, rebase it onto `git merge-base main pingdotgg/main`, never onto a release tag, which carries the whole fork.

## Branch and build workflow

- `main` is the single live integration branch. New agent threads and desktop builds always target it.
- Every feature or upstream fix lives on its own topic branch (`upstream-fix/*`, `upstream-feat/*`, `fork/*`), cut from the upstream merge-base (`git merge-base main pingdotgg/main`), never from `main`. The exception is a branch the registry lists as stacked on another topic branch.
- Commit every feature edit on its topic branch first, then merge that branch into `main`. Never edit a feature directly on `main`. Upstream PRs stay clean and features never drift. Keep the topic branch after the merge.

### Build and stage the Linux AppImage

The old `~/.local/bin/t3-build` script is retired. From a clean checkout of `main` with dependencies installed (`vp i`), pick a release version higher than the newest `release/v*` tag and run:

```bash
release=vX.Y.Z # e.g. v2.13.47 or v2.13.46.16; the launcher expects v2.*
build="$(node -p 'require("./apps/desktop/package.json").version')-$release"
systemd-run --user --unit="t3-build-${release//./-}" --working-directory="$PWD" \
  --expand-environment=no bash -c '
    set -euo pipefail
    export PATH="$HOME/.local/share/vite-plus/fallback-bin:$PATH"
    node scripts/build-desktop-artifact.ts --platform linux --target AppImage --arch x64 --build-version "$1"
    image="T3-Code-$1-x86_64.AppImage"
    pending="$HOME/.local/opt/t3-code/pending"
    mkdir -p "$pending"
    cp "release/$image" "$pending/$image.part"
    chmod +x "$pending/$image.part"
    rm -f "$pending"/T3-Code-*.AppImage
    mv "$pending/$image.part" "$pending/$image"
  ' _ "$build"
```

- The build script runs `vp run build:desktop` itself; don't build first. It builds from this checkout, so the UI, server and desktop app come from the same commit.
- Follow it with `journalctl --user -u "t3-build-${release//./-}" -f`.
- Keep only one image in `pending/`: the launcher would install a leftover older one on a later start.
- After it succeeds, tag the built commit and push the tag: `git tag "release/$release" <commit> && git push origin "release/$release"`.
- Never restart or quit T3. The owner installs the staged build from the app or on the next launch.

## Syncing with upstream

Fetch `pingdotgg/main` and rebase or merge onto the fork. All fork code is isolated to the items above; upstream changes everywhere else should be taken as-is.
