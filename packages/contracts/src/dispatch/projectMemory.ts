import * as Schema from "effect/Schema";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "../baseSchemas.ts";

export const PROJECT_MEMORY_TITLE_MAX_LENGTH = 120;
export const PROJECT_MEMORY_BODY_MAX_LENGTH = 2_000;

const ProjectMemoryKey = TrimmedNonEmptyString.check(Schema.isMaxLength(36));

const entryFields = {
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_TITLE_MAX_LENGTH)),
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_BODY_MAX_LENGTH)),
};

export const ProjectMemoryEntry = Schema.Struct({ key: ProjectMemoryKey, ...entryFields });
export type ProjectMemoryEntry = typeof ProjectMemoryEntry.Type;

export const ProjectMemoryScope = Schema.Struct({ projectId: ProjectId });

export const ProjectMemoryIndexInput = Schema.Struct({
  offset: Schema.optionalKey(NonNegativeInt),
});
export const ProjectMemoryIndex = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({ key: ProjectMemoryKey, title: entryFields.title, summary: Schema.String }),
  ),
  nextOffset: Schema.NullOr(NonNegativeInt),
});
export type ProjectMemoryIndex = typeof ProjectMemoryIndex.Type;

export const ProjectMemoryKeyInput = Schema.Struct({ key: ProjectMemoryKey });

export const ProjectMemoryEntryInput = Schema.Struct({
  key: Schema.optionalKey(ProjectMemoryKey),
  ...entryFields,
});

export const ProjectMemorySaveInput = Schema.Struct({
  ...ProjectMemoryScope.fields,
  ...ProjectMemoryEntryInput.fields,
});
export type ProjectMemorySaveInput = typeof ProjectMemorySaveInput.Type;

export const ProjectMemoryDeleteInput = Schema.Struct({
  ...ProjectMemoryScope.fields,
  ...ProjectMemoryKeyInput.fields,
});
export type ProjectMemoryDeleteInput = typeof ProjectMemoryDeleteInput.Type;

export class ProjectMemoryError extends Schema.TaggedError<ProjectMemoryError>()(
  "ProjectMemoryError",
  {
    reason: Schema.Literals(["dispatch-disabled", "storage", "missing-project", "missing-entry"]),
  },
) {
  override get message() {
    switch (this.reason) {
      case "dispatch-disabled":
        return "Fork features are disabled on this environment.";
      case "storage":
        return "Could not access project memory.";
      case "missing-project":
        return "The project was not found.";
      case "missing-entry":
        return "The memory entry was not found.";
    }
  }
}
