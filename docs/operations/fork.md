# Working on the tannerpolley/t3code fork

The fork is upstream `pingdotgg/main` plus the minimal keep list below. It was rebuilt from upstream on 2026-12-07; the previous fork is tagged `archive/fork-main-2026-12-07` (and the earlier rebuild is tagged `archive/fork-main-2026-11-25`). Prefer upstream behavior everywhere else.

This page owns the fork's rules for every agent and provider. Where it differs from [AGENTS.md](../../AGENTS.md), this page wins. Put new fork rules here, not in AGENTS.md or an agent's own memory.

## Where this page overrides AGENTS.md

- **Live database.** Never run `vp run migrate-dev-db`, `sqlite3 .backup`, `dbstat` or another long read against `~/.t3/userdata/statev2.sqlite`. It is over 10 GB, and a long reader blocks WAL checkpoints, which stalls every write in the running T3.
  - To look something up, open `file:$HOME/.t3/userdata/statev2.sqlite?mode=ro&immutable=1`, which takes no locks. It ignores the live WAL, so results can be stale and `COUNT(*)` can report "malformed". That is not corruption.
  - Test with unit tests, an empty schema or a database the worktree already has.
- **Process lifecycle.** Dev servers still start from your own shell. Run `t3-build` in its own `systemd-run --user` unit, because a build in a plain shell dies with the agent's session. If the owner asks you to launch the live app, also use `systemd-run --user`, never your shell directly.
- **Checks before push.** Run only the test files you changed or that sit beside changed files (`vp test run <files>`), never `vp run check:changed`. GitHub CI runs the fast checks and full suites. Commit with the pre-commit hook on; never `--no-verify`.
- **Providers.** Codex, Claude and Antigravity (Gemini) are in use. For a fork-only change, record Cursor, Grok, OpenCode, Pi, Kiro, Muse Code and fx as "not handled".
- **Evals.** The owner uses subscriptions and has no Anthropic API key. Never ask for one with `request_secret` or wait on a paid eval.

## Keep list

Keep fork code in fork-owned files with small hooks in upstream files. When upstream ships something that covers an item, drop the fork code.

1. **Single live visual toggle (`forkVisualsEnabled`)** in **Settings → Appearance** (`packages/contracts/src/settings.ts`, `apps/web/src/components/settings/AppearanceSettingsPanel.tsx`, `apps/web/src/components/settings/settingsSearch.ts`, `apps/web/src/appInit.tsx`). Defaults to `true`; toggling `false` immediately turns off the sidebar child-agent tree, the question pop-up and inline math alignment with zero restart.
2. **Boring sidebar project sections and drag-to-reorder**, the upstream-ready `upstream-feat/boring-sidebar-sections` implementation. Stored in server settings, on web, desktop and mobile. Controlled by the boring sidebar and its sections setting in **Settings → Labs** (defaults **on** in this fork; opt-in `false` on the standalone upstream PR branch), not by `forkVisualsEnabled`. The old fork's `sidebar_layout` database table is no longer read, and its sections are not migrated.
3. **Inline math baseline alignment** (`apps/web/src/markdown/wordsHast.ts` `--math-ascent` variable + `[data-fork-visuals="true"] .chat-markdown [data-markdown-math="inline"]` rules in `apps/web/src/index.css`). Gated on `forkVisualsEnabled`.
4. **Merged-worktree cleanup** (`apps/server/src/vcs/worktreeCleanup.ts` and its minimal hook in `apps/server/src/storageCleanup.ts`): detects branches merged directly into the default branch via reflog + ancestry, upgrades `tracked-changes` to `uncommitted-changes` on merged worktrees, and cleans up integrated local/origin worktree branches after removal.
5. **Pinned files and PDF bookmarks** in the Files surface (`apps/web/src/components/files/pinnedFiles.ts`, `PinnedFilesSection.tsx`, `pdfBookmarks.ts`, `PdfBookmarksPopover.tsx`, and minimal hooks in `FileBrowserPanel.tsx`, `FilePreviewPanel.tsx` and `PdfViewer.tsx`). Stored in the client's local storage; web and desktop only.

6. **Desktop-idle phone alerts** (`apps/server/src/relay/DesktopIdleNotifications.ts`, `apps/web/src/components/settings/DesktopIdleNotificationsRow.tsx`, the `mobileNotifyAfterDesktopIdleMinutes` server setting, and small hooks in `AgentAwarenessRelay.ts`, `server.ts`, `SettingsPanels.tsx` and `settingsSearch.ts`). Defaults to `5` minutes in this fork. Reads the idle time the desktop app already reports; holds alerting T3 Connect publishes while the desktop is in use.

7. **GitHub Issues board** side-pane surface (`packages/contracts/src/dispatch/projectBoard.ts`, `packages/source-control-github/src/server/dispatch/` with its `projects.graphql`, `apps/web/src/dispatch/components/issue/`, `apps/web/src/dispatch/state/projectBoard.ts`, `apps/web/src/dispatch/issueBoardScope.ts`). Shows the repository's linked GitHub Project and moves cards between Status options. Hooks: the optional `projectBoard` port in `IssueTracker.ts`, two `IssueService` methods and `projectBoard.*` RPCs, and the `issues` right-panel surface. No server persistence; board view choices live in browser storage.

## Fork Feature Registry

Every isolated feature or upstream fix lives on its own branch off the upstream merge-base, organized into five branch groups (`upstream-fix/*`, `upstream-feat/*`, `fork/ui/*`, `fork/server/*`, `fork/workflow/*`, `fork/infra/*`) and pushed to `origin`. Update this table and [fork-features.html](fork-features.html) whenever a feature is added, dropped, or upstreamed.

### Upstream-bound (`upstream-fix/*`, `upstream-feat/*`)

| Feature / fix                                    | Branch                                           | Upstream PR                                              |
| ------------------------------------------------ | ------------------------------------------------ | -------------------------------------------------------- |
| Grouped sidebar respects Created thread sort     | `upstream-fix/grouped-sidebar-created-sort`      | [#50868](https://github.com/pingdotgg/t3code/pull/50868) |
| Sidebar row editor Boring preview fix            | `upstream-fix/sidebar-row-editor-boring-preview` | [#50869](https://github.com/pingdotgg/t3code/pull/50869) |
| Sidebar row preview sample environment name      | `upstream-fix/sidebar-row-preview-sample-env`    | [#50870](https://github.com/pingdotgg/t3code/pull/50870) |
| Inline math baseline alignment                   | `upstream-fix/inline-math-baseline`              | queued                                                   |
| Queue automatic wakes while awaiting human input | `upstream-fix/queue-wakes-during-human-input`    | queued                                                   |
| Right-panel project issues browser               | `upstream-feat/right-panel-project-issues`       | queued                                                   |
| Boring sidebar project sections & folder reorder | `upstream-feat/boring-sidebar-sections`          | queued                                                   |

### Fork UI (`fork/ui/*`)

| Feature                                         | Branch                               | Base / notes                                                   |
| ----------------------------------------------- | ------------------------------------ | -------------------------------------------------------------- |
| Custom thread row layout in Boring sidebar      | `fork/ui/boring-sidebar-custom-rows` | standalone; defaults on (`boringSidebarCustomRowLayout: true`) |
| Live child-agent lineage tree in sidebar        | `fork/ui/sidebar-lineage-tree`       | off `fork/infra/fork-visuals-toggle`; omits finished agents    |
| Icon-only thread status option                  | `fork/ui/icon-only-thread-status`    | standalone; optional form in Sidebar thread rows editor        |
| Bottom-right cross-thread question popup        | `fork/ui/question-popup`             | off `fork/infra/fork-visuals-toggle`                           |
| Files panel pinning (workspace, worktree, host) | `fork/ui/files-pinning`              | standalone                                                     |
| PDF bookmarks popover                           | `fork/ui/pdf-bookmarks`              | standalone                                                     |

### Fork Server & Desktop (`fork/server/*`)

| Feature                                      | Branch                                 | Base / notes                  |
| -------------------------------------------- | -------------------------------------- | ----------------------------- |
| Desktop-idle mobile push alerts              | `fork/server/idle-mobile-alerts`       | standalone; defaults to 5 min |
| Auto-redeem expiring reset credits           | `fork/server/expiring-reset-credits`   | standalone; defaults on       |
| Staged Linux AppImage updates & server drain | `fork/server/staged-updates-and-drain` | standalone                    |
| Safe stale worktree cleanup                  | `fork/server/worktree-cleanup`         | standalone                    |

### Fork Workflow & Infra (`fork/workflow/*`, `fork/infra/*`)

| Feature                                      | Branch                              | Base / notes            |
| -------------------------------------------- | ----------------------------------- | ----------------------- |
| GitHub Issues board side pane                | `fork/workflow/github-issues-board` | standalone              |
| Master `forkVisualsEnabled` toggle & CSS     | `fork/infra/fork-visuals-toggle`    | standalone; defaults on |
| Fork guide, AGENTS pointer & feature catalog | `fork/infra/fork-docs-and-catalog`  | standalone              |

## Syncing with upstream

Fetch `pingdotgg/main` and rebase or merge onto the fork. All fork code is isolated to the items above; upstream changes everywhere else should be taken as-is.
