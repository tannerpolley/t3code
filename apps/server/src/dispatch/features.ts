const workflows = new Set(["issue-pipeline", "issue-pipeline-poll", "merge-cleanup"]);

export const isDispatchWorkflow = (name: string) => workflows.has(name);

export const isDispatchTool = (name: string) => name.startsWith("t3_project_artifacts_");
