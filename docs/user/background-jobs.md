# Background jobs

Agents can run long commands, such as a 40-minute build, test campaign, or solver, as **background jobs** that keep running when T3 Code restarts or updates. When a job ends, T3 Code messages the thread with the exit code and the end of the log, and the agent carries on from there.

Ask for it in plain words: "run the full campaign as a background job and tell me what failed." Agents also choose a job themselves for work they expect to take 10 minutes or more. Short commands and dev servers stay in the agent's own shell.

## Requirements

- The machine running T3 Code must be **Linux with a systemd user session**. Elsewhere, agents don't get the job tools.
- The thread must use **Full access** and be outside plan mode, because a job runs without approvals.
- Signing out of the machine ends its jobs unless lingering is on. [Installing the background service](./background-service.md) turns it on, or run `loginctl enable-linger`. A reboot always ends them, and T3 Code tells the thread that the job was lost.

## What ends a job

- **Stopping a turn doesn't stop its jobs.** Ask the agent to stop a job.
- **Archiving or deleting the thread** stops its jobs. Deleting it also removes their logs.
- **Starting fresh** moves jobs to the new thread, which gets the message when they end.

A thread with a running job doesn't settle on its own, and its worktree isn't cleaned up. T3 Code deletes a finished job's log after 7 days.

## Limit jobs' CPU and memory

Jobs run in the `app-t3code-agents.slice` systemd user slice. To put them in a slice you have already limited, set `T3CODE_BACKGROUND_JOB_SLICE` in [`service.env`](./background-service.md#configure-the-service-environment) and restart the service:

```dotenv
T3CODE_BACKGROUND_JOB_SLICE=agents.slice
```
