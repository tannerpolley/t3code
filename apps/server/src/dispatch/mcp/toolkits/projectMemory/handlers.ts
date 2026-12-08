import { OrchestratorMcpFailure, type ProjectMemoryError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as McpToolAccess from "../../../../mcp/McpToolAccess.ts";
import { assertNotLinked } from "../../../../mcp/linkOrigin.ts";
import { readCaller } from "../../../../mcp/threadAccess.ts";
import { canWriteProjectMemory, ProjectMemory } from "../../../project/ProjectMemory.ts";
import { ProjectMemoryToolkit } from "./tools.ts";

const canChangeMemory = { what: "change this environment's project memory" };

const targetProject = Effect.fn("ProjectMemory.targetProject")(function* (write = false) {
  const context = yield* readCaller();
  const { caller, scope } = context;
  if (caller === undefined || scope.dispatchEnabled === false) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Project memory is available to threads with fork features enabled.",
    });
  }
  yield* assertNotLinked(context, "access this environment's project memory");
  if (
    write &&
    (!canWriteProjectMemory(caller) ||
      scope.thread?.leafWorker === true ||
      scope.thread?.subagent === true)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only the project coordinator can change project memory.",
    });
  }
  return caller.projectId;
});

const failure = (error: ProjectMemoryError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "storage" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

export const layer = McpToolAccess.toLayer(ProjectMemoryToolkit, {
  t3_project_memory_index: McpToolAccess.readsAsCaller(({ offset }) =>
    Effect.gen(function* () {
      const projectId = yield* targetProject();
      const memory = yield* ProjectMemory;
      return yield* memory.index(projectId, offset).pipe(Effect.mapError(failure));
    }),
  ),
  t3_project_memory_read: McpToolAccess.readsAsCaller(({ key }) =>
    Effect.gen(function* () {
      const projectId = yield* targetProject();
      const memory = yield* ProjectMemory;
      const entry = yield* memory.read({ projectId, key }).pipe(Effect.mapError(failure));
      return (
        entry ??
        (yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The memory entry was not found.",
        }))
      );
    }),
  ),
  t3_project_memory_save: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const projectId = yield* targetProject(true);
        const memory = yield* ProjectMemory;
        return yield* memory.save({ ...input, projectId }).pipe(Effect.mapError(failure));
      }),
    canChangeMemory,
  ),
  t3_project_memory_delete: McpToolAccess.writes(
    ({ key }) =>
      Effect.gen(function* () {
        const projectId = yield* targetProject(true);
        const memory = yield* ProjectMemory;
        yield* memory.remove({ projectId, key }).pipe(Effect.mapError(failure));
      }),
    canChangeMemory,
  ),
});
