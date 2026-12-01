import type {
  ProjectBoard,
  ProjectBoardItem,
} from "../../../packages/contracts/src/dispatch/projectBoard.ts";
import {
  projectStatusValue,
  projectWorkflow,
} from "../../../packages/contracts/src/dispatch/projectWorkflow.ts";

export const ISSUE_PIPELINE_POLL = "issue-pipeline-poll";

export const githubRepository = (remote: string) => {
  const repository =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+)$/i
      .exec(remote)?.[1]
      ?.replace(/\.git$/i, "");
  if (!repository) throw new Error("Expected exactly one GitHub origin URL");
  return repository.toLowerCase();
};

export const issueNumber = (url: string, repository: string) => {
  const prefix = `https://github.com/${repository}/issues/`;
  const number = url.toLowerCase().startsWith(prefix) ? url.slice(prefix.length) : "";
  if (!/^[1-9]\d*$/.test(number)) throw new Error("Issue is outside the configured repository");
  return number;
};

export const hasHold = (labels: ReadonlyArray<{ readonly name: string }>) =>
  labels.some(({ name }) =>
    ["needs you", "needs coordinator", "needs orchestrator"].includes(name.toLowerCase()),
  );

const trackerStatuses = { ready: "Todo", active: "In progress" };

export const eligible = (
  status: string | undefined,
  labels: Parameters<typeof hasHold>[0],
  stages: { readonly ready: string; readonly active: string } = trackerStatuses,
) => status === stages.ready && !hasHold(labels);

export function boardAdmission(board: ProjectBoard) {
  const { fieldId, roles } = projectWorkflow(board);
  const ready = roles.ready.optionId;
  const active = roles.active.optionId;
  return fieldId && ready && active ? { fieldId, ready, active } : null;
}

export const projectStatus = (
  stages: { readonly fieldId: string },
  item: ProjectBoardItem | undefined,
) => {
  const value = projectStatusValue(item, stages.fieldId);
  return typeof value === "string" ? value : undefined;
};

export const admissionKey = (url: string, previous?: { id: string; status: string }) => {
  if (previous && previous.status !== "skipped") return undefined;
  return `${url}/${previous?.id ?? "initial"}`;
};

export const claimDecision = (
  status: string | undefined,
  labels: Parameters<typeof hasHold>[0],
  runId: string,
  claim?: { runId: string; applied: boolean },
  stages: { readonly ready: string; readonly active: string } = trackerStatuses,
) => {
  if ((claim && claim.runId !== runId) || hasHold(labels)) return "skip";
  if (eligible(status, labels, stages)) return "claim";
  if (status !== stages.active || claim?.runId !== runId) return "skip";
  return claim.applied ? "resume" : "uncertain";
};

type PullRequest = {
  id: string;
  state: string;
  baseRefName: string;
  headRefOid: string;
  isInMergeQueue: boolean;
  isMergeQueueEnabled: boolean;
};
type Target = { head: string; base: string };
type MergeMethod = "SQUASH" | "REBASE" | "MERGE";
export type MergePolicy = {
  squashMergeAllowed: boolean;
  rebaseMergeAllowed: boolean;
  mergeCommitAllowed: boolean;
};

export function verifyReviewedTarget(pr: PullRequest, { head, base }: Target) {
  if (pr.headRefOid !== head) throw new Error("PR head changed after review");
  if (pr.baseRefName !== base) throw new Error("PR target branch changed after review");
}

export async function submitReviewed(
  read: () => Promise<{ pr: PullRequest; policy: MergePolicy }>,
  submit: (id: string, head: string, method: MergeMethod | "QUEUE") => Promise<unknown>,
  target: Target,
) {
  const { pr, policy } = await read();
  verifyReviewedTarget(pr, target);
  if (pr.state !== "OPEN" && pr.state !== "MERGED") throw new Error("PR is no longer open");
  if (pr.state === "MERGED") return "merged";
  if (pr.isInMergeQueue) return "queued";
  if (pr.isMergeQueueEnabled) {
    await submit(pr.id, target.head, "QUEUE");
    return "queued";
  }

  const method = policy.squashMergeAllowed
    ? "SQUASH"
    : policy.rebaseMergeAllowed
      ? "REBASE"
      : policy.mergeCommitAllowed
        ? "MERGE"
        : undefined;
  if (!method) throw new Error("GitHub repository enables no merge method");
  await submit(pr.id, target.head, method);
  return "submitted";
}

export function verifyReviewedMerge(pr: PullRequest, target: Target) {
  verifyReviewedTarget(pr, target);
  if (pr.state !== "MERGED") throw new Error("Merge at the reviewed head could not be verified");
}
