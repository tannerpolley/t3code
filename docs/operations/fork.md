# Working on the tannerpolley/t3code fork

The fork is upstream `pingdotgg/main` plus the keep list below. It was rebuilt from upstream on 2026-11-25 (#690); the previous fork is tagged `archive/fork-main-2026-11-25`. Prefer upstream behavior everywhere else.

This page owns the fork's rules for every agent and provider. Where it differs from [AGENTS.md](../../AGENTS.md), this page wins. Put new fork rules here, not in AGENTS.md or an agent's own memory.

## Where this page overrides AGENTS.md

- **Live database.** Never run `vp run migrate-dev-db`, `sqlite3 .backup`, `dbstat` or another long read against `~/.t3/userdata/statev2.sqlite`. It is over 10 GB, and a long reader blocks WAL checkpoints, which stalls every write in the running T3.
  - `migrate-dev-db` refuses a source over 2 GiB. `--force` is only for a database no server uses.
  - To look something up, open `file:$HOME/.t3/userdata/statev2.sqlite?mode=ro&immutable=1`, which takes no locks. It ignores the live WAL, so results can be stale and `COUNT(*)` can report "malformed". That is not corruption.
  - Test with unit tests, an empty schema or a database the worktree already has.
- **Process lifecycle.** Dev servers still start from your own shell. Run `t3-build` in its own `systemd-run --user` unit ([below](#building-and-installing)), because a build in a plain shell dies with the agent's session. If the owner asks you to launch the live app, also use `systemd-run --user`, never your shell directly: T3's agents would inherit your `CLAUDE_CODE_*` variables.
- **Checks before push.** Run only the test files you changed or that sit beside changed files (`vp test run <files>`), never `vp run check:changed`. GitHub CI runs the fast checks and full suites. Commit with the pre-commit hook on; never `--no-verify`. The hook formats and lints the staged files. The fork removed upstream's repo-wide `knip:check` from it; CI still runs that.
- **Providers.** Codex, Claude and Antigravity (Gemini) are in use, and Role models decides which one a delegated role gets. For a fork-only change, record Cursor, Grok, OpenCode, Pi, Kiro, Muse Code and fx as "not handled".
- **Evals.** The owner uses subscriptions and has no Anthropic API key. Never ask for one with `request_secret` or wait on a paid eval. Run the free checks on the cases you touched (`--context` sizes and `--dry-run`) before and after, report both numbers, and note once that the paid run was skipped.
- **Pull requests.** Group ready branches into one batch branch and open one non-draft PR on `origin` (`tannerpolley/t3code`), so CI runs once for the group. When CI fails, the failing job's files point to the branch responsible. Merge once CI is green, at the head CI checked. Then archive the batch's worker threads and report the build state: installed version, staged version, `main` and the latest `release/` tag.
- **UI changes.** Check them in T3's in-app browser against a dev server, without asking, not in the owner's own browser. Give a batch one live check, not one per branch. Reuse one tab, and close what you opened (`t3_preview_list`, `t3_preview_close`). Show the owner before and after side by side with the `visual-summary` skill (`html_preview`, then `html_render`).

## Keep list

Keep fork code in fork-owned files with small hooks in upstream files. When upstream ships something that covers an item, drop the fork code. [`forkKeepList.test.ts`](../../apps/server/src/dispatch/forkKeepList.test.ts) fails if a path below disappears.

**Fork features (coordinator, board & project tools)** live in `apps/web/src/dispatch/`, `apps/mobile/src/dispatch/`, `apps/server/src/dispatch/`, `packages/client-runtime/src/dispatch/` and `packages/contracts/src/dispatch/`, with workflow helpers in `workflows/dispatch/`. The entry files `workflows/issue-pipeline.ts` and `workflows/merge-cleanup.ts` stay at the root of `workflows/` for the loader. Shared routes, settings, provider and orchestration services hold the integration points. The `dispatchEnabled` server setting (**Settings → Labs → Fork**) defaults on; switching it off hides the controls and pauses the automations but keeps saved layouts, links and workflow records. The app is still named T3 Code (#860). Fork features cover:

- The GitHub Issues board and pipeline, and issue and PR links on delegated work.
- Ready pickup by an idle coordinator, delegated-task verification, and their global switches (`coordinatorReadyPickup`, `verifyDelegatedTasks`).
- Role models and their complexity tiers. The single source of truth is the repository's `.agents/role-models.json`, falling back to `~/.agents/role-models.json`, the same files `role-start` reads. Coordinators get it injected on turn 1, and T3's Role models popover shows it read-only.
- The turn-1 thread orientation block (`t3_thread_orientation`), built without network calls.
- The reserved `"overview"` project memory entry, included inline.
- The life ring, Start fresh and coordinator auto-retirement (`apps/server/src/orchestration-v2/ThreadAutoRetirement.ts`).
- Project overview, coordinator project memory and project Artifacts.
- Project icons, named sidebar sections, sidebar text-size settings and drag-to-reorder.

**Everything else:**

- Inline math on the text line (`data-markdown-math="inline"` in `apps/web/src/index.css`).
- Codex Default speed (`codexDefaultSpeed`) and per-thread Codex context windows (`apps/server/src/provider/CodexProvider.ts`).
- Automatic redemption of expiring credits (`autoUseExpiringResetCredits`, `apps/server/src/provider/ResetCreditExpiry.ts`).
- Weekly quota pace and recent burn by model and role (`apps/server/src/usage/usageActivity.ts`).
- The desktop tray (`apps/desktop/src/app/DesktopTray.ts`): it shows provider usage and keeps the app running when the main window closes, on Windows and on Linux with a supported tray host.
- The Linux AppImage build and staged install (`apps/desktop/src/updates/ForkStagedUpdates.ts`), and the drain before a planned update restarts the server (`apps/server/src/orchestration-v2/ServerDrain.ts`).
- ntfy phone alerts, sent only while the phone is away (`notificationNtfyTopic`, `apps/server/src/relay/NtfyAlerts.ts`).
- Background jobs (`apps/server/src/backgroundJobs/`).
- Merged-worktree cleanup (`apps/server/src/vcs/worktreeCleanup.ts`).
- The fork's own migration ledger (`apps/server/src/persistence/ForkMigrations.ts`); see [Fork migrations](#fork-migrations).

**Platforms:**

- Linux desktop runs the AppImage.
- The Windows laptop uses the web app over Tailscale, installed from the browser at the server's Tailscale HTTPS URL. Don't build a Windows installer.
- Android runs the fork's own [app](#android-app). Mobile is in scope for the thread list, project identity and questions.

## Fork migrations

Fork schema changes go in `apps/server/src/persistence/ForkMigrations/` and are registered in `ForkMigrations.ts`, never in upstream's `Migrations.ts`. They record into `t3_fork_migrations` with their own ids, so they can't take an id upstream uses next. Ids 1–37 are retired from the pre-rebuild fork (converted databases still keep them in `t3_fork_migrations`), so rebuilt fork migrations start at 101. Keep their SQL idempotent.

Fork builds up to v2.13.44 recorded ids 122–124 in upstream's `effect_sql_migrations`. Startup moves exactly those rows, matched by id and name, before upstream's migrations run.

## Branches and CI

- `main` is the only long-lived branch. Work on short-lived branches from `origin/main`, with a worktree next to the checkout only for parallel work.
- CI runs on GitHub-hosted `ubuntu-24.04` runners, which are free for this public repository. In the repository's Actions settings, every workflow except `ci.yml` is disabled. Keep it that way: the others release, deploy or comment for upstream.
- Pass `issue` to `delegate_task` when the work belongs to an issue, so the board follows it.
- `delegate_task` with `isolation: "worktree"` branches from the parent checkout's local `HEAD`, which is often behind. A worktree task first fetches and resets or rebases onto `origin/main`. Before a live check or PR, confirm `git merge-base --is-ancestor origin/main HEAD`.
- Start test agents as children with `delegate_task`, never with `t3_thread_launch` or in the scratch project. Spending Codex credits is approved.

## Testing on this machine

- **Node version.** The repo pins Node 26.13.1, but `/usr/bin/node` is v22 and causes false SQLite failures. Prefix test and typecheck commands with `PATH="$HOME/.local/share/vite-plus/fallback-bin:$PATH"`.
- **Global Git hooks.** The owner's global `core.hooksPath` also applies in the temporary repositories that tests create, where its hooks make many push, commit and worktree tests fail. Run tests that use Git with `GIT_CONFIG_GLOBAL=/dev/null`.
- **Typecheck** one package at a time with `nice -n 10 vp run typecheck` from that package. It can use 5–7 GB, so check free memory first. Keep `WsRpcGroup` in `packages/contracts/src/rpc.ts` one flat `RpcGroup.make`; building it with `.merge` or `.add` made the web typecheck take over 20 minutes.
- **React Compiler.** Production web builds run it and unit tests don't. A component that reads a mutable store during render passes its tests, then freezes at its first value in the build. Read such state with `useSyncExternalStore`, and check a render-timing fix in a real build.
- **Query plans.** A test that asserts a SQLite plan must not run `ANALYZE`. `apps/server/src/persistence/Sqlite.ts` deletes planner statistics at startup, so the live plan never has them.
- **Failing on `main`.** To prove a test fails there, use a scratch `git worktree add <path> main` and run the bare command in it. Don't overwrite tracked files or wrap the command in `bash -lc`, which triggers an approval prompt.

## Building and installing

`~/.local/bin/t3-update` (the dock icon's **Build & install update**) and `~/.local/bin/t3-build` (the same steps without dialogs, for agents) build the AppImage from `main`, stage it in `~/.local/opt/t3-code/pending/` and push a `release/vX.Y.Z` tag. The launcher `~/.local/bin/t3-code` installs a staged build on the next start. These scripts live outside Git; when you change a build step in one of the first two, change the other.

After every merge to `main`, build and stage the next version without asking:

```sh
systemd-run --user --wait --collect --unit=t3-build-vX-Y-Z \
  -p WorkingDirectory="$HOME/Workspaces/Applications/t3code" \
  bash -c 'set -o pipefail; ~/.local/bin/t3-build X.Y.Z <previous> > /tmp/t3-build-vX.Y.Z.log 2>&1'
```

- **Version.** Raise the last number for a normal build (`v2.13.44` → `v2.13.45`) and add a level for a tiny follow-up (`v2.13.45.1`). The launcher picks the newest with `sort -V`.
- **Verify** both the AppImage in `pending/` and the pushed tag. A zero exit code alone has hidden failures.
- **Never install or restart T3 yourself.** The owner decides when; a restart ends running agent turns.
- Keep no database backups and no old AppImages.
- The launcher sets the live app's `T3CODE_*` variables, and `CLAUDE_CODE_DISABLE_ARTIFACT=1` for T3's Claude only. Its update path starts the app through `systemd-run`, so a new variable also needs a `--setenv` there.
- Scripts send desktop notifications with `gdbus`; `notify-send` is broken on this machine.

### Android app

The Play Store app can speak a different protocol version than this server, so the owner's Pixel runs a fork APK built on this PC.

- `scripts/fork-android/build-apk.sh [commit]` (default `origin/main`) builds a release APK in `~/Workspaces/Applications/t3code/.worktrees/android-build` and writes `~/.local/opt/t3-code/android/t3code-fork-<sha>.apk`, with `latest.apk` pointing at it. It skips a commit that is already built. It needs `~/Android/Sdk`, a JDK and about 12 GB of free memory for a clean build; Gradle downloads the NDK on the first run.
- `scripts/fork-android/install-apk.sh [apk]` installs it with `adb install -r` on the Pixel (`49191FDAQ001KZ`) over USB, and says so when the phone is not connected. Use `adb` on no other device.
- The app is `com.tannerpolley.t3code` ("T3 Code"), so it installs beside upstream's `com.t3tools.t3code`. Its versionCode is the commit count, so newer `main` builds install over older ones.
- It is signed with a key made on the first build at `~/.local/share/t3-android/fork-release.p12` (password in `.pass` beside it). Losing that key means uninstalling the app, and its pairings, before the next install.
- Over-the-air updates are off, or upstream's update channel would replace the fork's JavaScript.
- Pair it with the desktop server over Tailscale. Upstream's push notifications can't reach it, because they go through upstream's Firebase project. The ntfy alerts replace them.

## The live install

You are probably running inside the T3 you are changing. It is one desktop app with a built-in server on port 3773, published on the tailnet with the `tailscaleServeEnabled` desktop setting.

- Never start a second server against `~/.t3/userdata`: two servers overwrite each other's rows. Before any action on the server or database, see who has it open with `find /proc/[0-9]*/fd -lname '*userdata/statev2.sqlite' 2>/dev/null`.
- Never stop an `app-com.t3tools.T3Code-*.scope`. It also holds the owner's Chrome and file manager. Act on one specific PID, with the owner's approval.
- `~/.t3/provider-homes/codex/config.toml` is a symlink to `~/.codex/config.toml`, and every T3 Codex worker shares one app-server that reads it. Write a temp file and `mv` it over `~/.codex/config.toml`; an in-place write has broken every worker. If all Codex workers fail at once, look for a recent change to that file and for "workspace requirements" errors in `~/.t3/provider-homes/codex/logs_2.sqlite`; rewriting the file makes the app-server reload it.
- T3's Codex binary is `~/.local/share/codex-npm/bin/codex`. The terminal's `codex` is a different install.
- Never run `claude plugin ... --scope project` from `$HOME`. There the project settings file is the owner's global `~/.claude/settings.json`.

When live T3 misbehaves:

- **Slow or reconnecting:** check whether agents hit their memory cap (`memory.events` under `/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/agents.slice/`), then who has the database open.
- **Traces:** read `~/.t3/userdata/logs/server.trace.ndjson*` right away. Under load the files cover only about 8 minutes. A large `db.lock_wait_ms` marks a span that waited; a long span with almost none is the one holding the lock. [Observability](04_observability.md) has the details.
- **Hung while `/.well-known/t3/environment` still answers:** take a [heap snapshot](04_observability.md#heap-snapshots) before anything restarts. First confirm bit 12 of `SigCgt` in `/proc/<pid>/status` is set, or `SIGUSR2` kills the server. The snapshot can contain secrets, so delete it after reading.
- **Won't open after an update:** read `journalctl --user --since -30min` for `t3-code`. A stale `PATH` in `~/.t3/userdata/shell-environment-cache.json` caused this once; the app rebuilds that file when it is missing.

## Upstream syncs

Merge `pingdotgg/main` on a short-lived `sync/upstream-<date>` branch as a real merge; don't rebase or squash it. Upstream's version wins by default. Measure conflicts first with `git merge-tree --write-tree --name-only --no-messages main pingdotgg/main`. `git rerere` is on and replays earlier resolutions. Sync from GitHub only; the old Forgejo server on port 3000 is a read-only archive.

Before opening the sync PR:

1. Upstream's `Migrations.ts` has no fork entry, and the fork's migrations still record into `t3_fork_migrations`.
2. `ForkMigrations.test.ts`, `Migrations.test.ts` and `forkKeepList.test.ts` pass.
3. Keep-list code that upstream now covers is gone, from the code and from this page.
4. The `mcpServers` setting in T3 can replace separate provider setup. If Serena and Codebase Memory are still configured per provider, move them into T3's settings, then confirm each provider sees each server once.
5. The "This fork" section at the end of AGENTS.md still gives this page precedence.

### Sending fixes upstream

Every issue, comment and PR on `pingdotgg/t3code` is public and needs the owner's approval each time. Search upstream for the bug first. Cut `upstream-fix/<name>` from `pingdotgg/main`, push it to `origin`, and follow upstream's [CONTRIBUTING.md](../../CONTRIBUTING.md). Keep the branch until its PR closes.
