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

1. **Single live visual toggle (`forkVisualsEnabled`)** in **Settings → Appearance** (`packages/contracts/src/settings.ts`, `apps/web/src/components/settings/AppearanceSettingsPanel.tsx`, `apps/web/src/components/settings/settingsSearch.ts`, `apps/web/src/appInit.tsx`). Defaults to `true`; toggling `false` immediately restores stock upstream sidebar and inline math rendering with zero restart.
2. **Named sidebar sections and project drag-to-reorder** (`packages/contracts/src/dispatch/sidebarLayout.ts`, `apps/server/src/dispatch/sidebarLayout.ts`, `apps/web/src/dispatch/state/sidebarLayout.ts`, `apps/web/src/dispatch/components/SidebarProjectSections.tsx`, and minimal hooks in `Sidebar.tsx` / `SidebarProjectFolderHeader.tsx`). Preserves compatibility with existing `sidebar_layout` rows in `statev2.sqlite` via lazy `CREATE TABLE IF NOT EXISTS sidebar_layout` with zero `effect_sql_migrations` changes. Gated on `forkVisualsEnabled`.
3. **Inline math baseline alignment** (`apps/web/src/markdown/wordsHast.ts` `--math-ascent` variable + `[data-fork-visuals="true"] .chat-markdown [data-markdown-math="inline"]` rules in `apps/web/src/index.css`). Gated on `forkVisualsEnabled`.
4. **Merged-worktree cleanup** (`apps/server/src/vcs/worktreeCleanup.ts` and its minimal hook in `apps/server/src/storageCleanup.ts`): detects branches merged directly into the default branch via reflog + ancestry, upgrades `tracked-changes` to `uncommitted-changes` on merged worktrees, and cleans up integrated local/origin worktree branches after removal.
5. **Pinned files and PDF bookmarks** in the Files surface (`apps/web/src/components/files/pinnedFiles.ts`, `PinnedFilesSection.tsx`, `pdfBookmarks.ts`, `PdfBookmarksPopover.tsx`, and minimal hooks in `FileBrowserPanel.tsx`, `FilePreviewPanel.tsx` and `PdfViewer.tsx`). Stored in the client's local storage; web and desktop only.

6. **Desktop-idle phone alerts** (`apps/server/src/relay/DesktopIdleNotifications.ts`, `apps/web/src/components/settings/DesktopIdleNotificationsRow.tsx`, the `mobileNotifyAfterDesktopIdleMinutes` server setting, and small hooks in `AgentAwarenessRelay.ts`, `server.ts`, `SettingsPanels.tsx` and `settingsSearch.ts`). Defaults to `0` (upstream behavior). Reads the idle time the desktop app already reports; holds alerting T3 Connect publishes while the desktop is in use.

7. **GitHub Issues board** side-pane surface (`packages/contracts/src/dispatch/projectBoard.ts`, `packages/source-control-github/src/server/dispatch/` with its `projects.graphql`, `apps/web/src/dispatch/components/issue/`, `apps/web/src/dispatch/state/projectBoard.ts`, `apps/web/src/dispatch/issueBoardScope.ts`). Shows the repository's linked GitHub Project and moves cards between Status options. Hooks: the optional `projectBoard` port in `IssueTracker.ts`, two `IssueService` methods and `projectBoard.*` RPCs, and the `issues` right-panel surface. No server persistence; board view choices live in browser storage.

## Syncing with upstream

Fetch `pingdotgg/main` and rebase or merge onto the fork. All fork code is isolated to the items above; upstream changes everywhere else should be taken as-is.
