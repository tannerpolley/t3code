import {
  OrchestratorMcpFailure,
  ProjectMemoryEntry,
  ProjectMemoryEntryInput,
  ProjectMemoryIndex,
  ProjectMemoryIndexInput,
  ProjectMemoryKeyInput,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";
import {
  hiddenFromOutsideClients,
  McpInvocationContext,
} from "../../../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../../../orchestration-v2/ThreadManagementService.ts";
import { ProjectMemory } from "../../../project/ProjectMemory.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [ThreadManagementService, ProjectMemory, McpInvocationContext],
};

export const ProjectMemoryToolkit = Toolkit.make(
  Tool.make("t3_project_memory_index", {
    ...shared,
    description:
      "List keys, titles, and summaries in this thread's project's memory. Pass nextOffset as offset to continue.",
    parameters: ProjectMemoryIndexInput,
    success: ProjectMemoryIndex,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("t3_project_memory_read", {
    ...shared,
    description: "Read the full project memory entry matching a key from the index.",
    parameters: ProjectMemoryKeyInput,
    success: ProjectMemoryEntry,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("t3_project_memory_save", {
    ...shared,
    description:
      "Record a short project decision, constraint, or owner correction. Omit the key to create an entry, or pass the key of the entry to replace.",
    parameters: ProjectMemoryEntryInput,
    success: ProjectMemoryEntry,
  })
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("t3_project_memory_delete", {
    ...shared,
    description: "Delete a project memory entry by key.",
    parameters: ProjectMemoryKeyInput,
    success: Schema.Void,
  })
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
);
