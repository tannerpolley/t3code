# Workflows

Workflows (Labs) are durable TypeScript scripts that chain agents, code steps, schedules, webhooks, issue/PR triggers, and human approvals into multi-stage runs that survive server restarts. Each completed step is checkpointed so restarts resume where they left off.

Use a **scheduled task** for a single prompt on a timer or webhook; use a **workflow** for multi-stage pipelines (e.g., triage → fix → approval → release).

## Enable workflows

Turn on **Settings → Labs → Workflows** on the server that will run them (or set `"workflowsEnabled": true` in `~/.t3/userdata/settings.json` on headless servers). Existing runs pause while disabled and resume when re-enabled.

## Create a workflow

Place `.ts` files in `~/.t3/workflows/` (or the path in `T3CODE_WORKFLOWS`). The server watches the folder and hot-reloads valid edits.

- **With an agent (recommended)**: Copy the [`t3-workflows` skill](https://github.com/pingdotgg/t3code/blob/main/skills/t3-workflows/SKILL.md) into your agent's skills folder (e.g. `~/.claude/skills/` or `~/.agents/skills/`) and describe what you want.
- **Directly**: Edit files in `~/.t3/workflows/` or use **Definitions** on the Workflows page (**Open workflows** in the command palette; saving/deleting in the app requires terminal access).

Example (`~/.t3/workflows/release.ts`):

```ts
const { workflow, step, ask, stop, title } = T3;

export default workflow(
  "release",
  { version: 1, payload: Schema.Struct({ name: Schema.String }) },
  Effect.fn(function* (payload) {
    yield* title(`Release ${payload.name}`);
    const notes = yield* step("notes", { returns: Schema.String }, Effect.succeed("3 fixes"));
    const answer = yield* ask("ship", {
      title: `Ship ${payload.name}? ${notes}`,
      choices: ["Ship", "Hold"],
    });
    if (Option.isNone(answer) || answer.value.choice !== "Ship") return yield* stop("held back");
    return { shipped: payload.name };
  }),
);
```

- `T3`, `Effect`, `Schema`, and `Option` are globals—no imports needed.
- Filenames may use letters, digits, `-`, `_`, and `.`. Dot-files and subfolders are ignored (put shared helpers in a subfolder; restart the server after editing imported helpers).
- **Versioning**: Keep older workflow versions defined while they have unfinished runs; bump `version` to deploy new steps alongside active runs.

## CLI commands

```sh
t3 workflow start <name> --input '<json>' --key <key>
t3 workflow list [--status paused] [--tag <tag>] [--subject <url or id>]
t3 workflow show <run>
t3 workflow resume <run>
t3 workflow cancel <run> [--reason '<why>']
t3 workflow questions [--kind <kind>]
t3 workflow signal '{"choice":"yes"}' --run <run> --wait <name>
t3 workflow signal '<json>' --workflow <name> --channel <channel>
t3 workflow withdraw --run <run> --wait <name> [--reason '<why>']
t3 workflow hooks
t3 workflow store list
t3 workflow store set <key> '<json>'
```

- `--key` deduplicates starts across retries and version bumps.
- `signal` answers an open question or wakes a channel wait (signals sent before a channel wait are buffered for 7 days by default).
- `withdraw` cancels an open question so `ask` returns `None`.
- `store` reads/writes shared state persisted between runs.

## Questions, tags, and subjects

- **Question kinds & tags**: Declare `asks: { kindKey: "Label" }` in workflow options and pass `kind` to `ask(...)` to filter open questions under **Needs you** (and `t3 workflow questions --kind <kind>`). Use `tags([...])` to label runs for filtering.
- **Rich choices & links**: Pass `links: [{ label, url }]` and choice objects `{ value, description, requireReason }` to require an explanation before answering. Answers record `answeredAt` and `answeredBy`.
- **Subjects**: Call `subject(issueOrPrOrThreadOrUrl)` (or pass `{ subject }` to `start(...)`) to display and link the target item in run lists, issue/PR views, and `t3 workflow list --subject <url>`.

## Concurrency limits

- **Whole-workflow cap**: Set `concurrency: 4` in workflow options.
- **Step pools**: Wrap a section in `within("builders", { limit: 4 }, ...)` (`limit: 1` acts as a lock). Waiting runs show as **Queued** in FIFO order; resumed runs re-acquire their pools first.
- Avoid nesting `within` on the same pool name (or a workflow's own concurrency pool), and avoid holding a lock across `invoke` if the child needs the same pool. Step names starting with `@pool:` are reserved.

## Triggers

- **Schedules**: `every` runs on an interval; `daily` runs at a local time of day (skipped if missed by >10 minutes while offline).
- **Webhooks**: Run `t3 workflow hooks` to get each hook's secret path (prepend your server URL). Deduplicates retries by delivery header (e.g. `X-GitHub-Delivery`), rejects bodies >1 MiB, and rate-limits to 60 runs/min (`429`). Blocked if managed policy disables webhooks.
- **Issues & PRs**: Triggers automatically on new issues or PRs via **Settings → Source control & issues** (polled ~every minute; only items opened after the workflow first loads).

## Follow runs, agent threads, and failures

Open **Open workflows** from the command palette (web/desktop) to filter **Needs you**, **Running**, or **All**, inspect agent threads, answer questions, resume, or cancel runs.

- **Agent steps**: Each `agent` step runs in a regular thread (hidden from sidebar lists) that you can open live from the run. Supports custom `workspace`, `runtimeMode`, `interactionMode`, `title`, typed `returns`, and [linked environments](./remote-access.md#link-another-environment).
- **Retries & pausing**: Failed code steps auto-retry after 5, 20, and 80 minutes (or immediately on **Resume**). Failed or timed-out agent steps pause for manual resume (offline-start failures auto-retry). Cancelling stops active agent turns and child runs permanently.
- **Skipped runs**: Up to 500 skipped top-level runs are kept per workflow (configurable via **Settings → Labs → Skipped runs kept** or `"workflowSkippedRunsKept"` in `settings.json`).
- **Always-on requirement**: Runs only advance while the server that started them is online.

## Let delegated work move Project cards

With fork features enabled and a GitHub Project linked to the repository, T3 moves the card of an
issue you delegate:

- **In progress** while a delegated agent works on it.
- **In review** once a pull request that closes the issue, or names it (`#123`) in its title, is
  open and not a draft.
- **Needs you** 15 minutes after the last agent stops without one. If no status is mapped to
  that role, the card returns to where it was or to Backlog, never to Ready.
- **Done** when the issue closes.

T3 moves a card only when the work changes, so a card you drag stays where you put it. Issues
that were never delegated are left alone.

## Run the fork's GitHub issue pipeline

The fork ships [an issue pipeline](../../workflows/issue-pipeline.ts) for GitHub repositories.
When a GitHub Project is linked to the repository, the pipeline uses the workflow roles in
the board’s **Workflow settings**. The standard Status names work automatically. For other
layouts, choose the single-select field and map its statuses to the roles. You can also pick
a workflow template when creating a board in T3. The **Default** template files new issues in
Backlog. For an existing board, **Add missing statuses** adds Needs you and any other missing
default statuses while retaining the existing options and card values.
Repositories without a Project use GitHub’s repository-level issue statuses. If you sign
in with the GitHub App, you can provide a classic GitHub token with the `project` scope in
Source control settings for user-owned Projects. Enable fork features and Workflows
and register each repository as a T3 project. On the server, set `T3CODE_WORKFLOWS` to the
absolute path to the fork's `workflows` directory, and set `T3_ISSUE_PIPELINE_PROJECTS` to a
JSON array of the registered projects' absolute checkout paths. Leave the list empty to
disable intake. Each checkout needs a GitHub `origin`, authenticated `gh` and Git access,
and a `vp run check:changed` script. The server needs Codex with Sol and Astra available.

To have a coordinator pick up Ready issues, turn on **Coordinator Ready pickup** for every project
in **Settings → Labs → Fork**, or for one checkout in its project settings. On mobile, use
Threads settings, and select a project and environment to change only that project.
The project's main active thread (pinned first, otherwise oldest) receives a batch when it is
idle and the mapped active column is below its WIP limit, if one is configured.
Set or clear this limit in **Workflow settings**. The issue pipeline skips projects with pickup
enabled and an eligible active coordinator thread.

The poll runs each minute. Move issues to the mapped Ready status on the Project, or to Todo on a repository
without a Project. The **Needs you** and **Needs coordinator** labels hold an issue out of
the queue. Up to four issues run at a time, configurable with
`T3_ISSUE_PIPELINE_LIMIT`. An implementation runs in its own worktree and a fresh agent
reviews each committed revision. After review and local checks pass, the workflow opens a
PR as a record and submits the reviewed commit for merge without waiting for PR checks. It
uses the repository’s merge queue when required.

On this fork, the merge starts CI on `main`. A newer push to `main` cancels any CI run
still in progress for the previous push. You can see the result, including failures, in
the repository’s **Actions** tab on GitHub.

GitHub can pin the head commit in a merge request. The workflow checks the target branch
in a separate request, so retargeting a PR during submission can change where it merges.
Keep workflow PRs on their original target branch. The workflow checks the target again
after merging and asks you to intervene if it finds a different target.

A blocked review, local check, publication, or merge opens a question on the Workflows page
with the details. The question lets you acknowledge the handoff. The branch and any PR
are kept for you to resolve. To retry a stopped issue, return it to the mapped Ready status (or Todo without a Project) and start a new `issue-pipeline` run with a new key and an input containing
`project` (the registered checkout path) and `url` (the issue URL).

## Clean up after a delegated pull request merges

Enable fork features and Workflows, point `T3CODE_WORKFLOWS` at the fork's `workflows` directory,
and enable merged-worktree cleanup in Settings. The workflow watches registered projects
that have this rule enabled. To limit it to specific projects, set
`T3_MERGE_CLEANUP_PROJECTS` to a JSON array of their absolute repository roots. When a project
tracks several repositories, register each repository separately and run its implementation
children in that project.

The [merge cleanup workflow](../../workflows/merge-cleanup.ts) watches new pull requests.
After a merge and the creator's current turn, it archives the delegated thread and
removes its worktree if it meets the project's local file policy and is still at the merged
head. Merge cleanup keeps worktrees with untracked files that Git does not ignore.
The workflow deletes the remote head branch through the host and asks Git to delete the local
branch if its commit is on the remote default branch. Issue references in the PR title or
description identify the issues to complete. The run records any worktree it kept and why.
