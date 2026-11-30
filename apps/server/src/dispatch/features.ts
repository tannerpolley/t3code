const workflows = new Set(["issue-pipeline", "issue-pipeline-poll", "merge-cleanup"]);

export const isDispatchWorkflow = (name: string) => workflows.has(name);

const issueTools = new Set([
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
]);

export const isDispatchTool = (name: string) =>
  issueTools.has(name) || name.startsWith("t3_project_artifacts_");
