import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { PinOffIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";

import { pinnedFileLookup, pinnedFileStatus, usePinnedFiles } from "./pinnedFiles";

function PinnedFileRow(props: {
  environmentId: EnvironmentId;
  cwd: string;
  path: string;
  selected: boolean;
  onOpen: () => void;
  onUnpin: () => void;
}) {
  const gt = useGT();
  const { name, directoryLabel, listCwd, listDirectoryPath, matchPath } = pinnedFileLookup(
    props.cwd,
    props.path,
  );
  const result = useAtomValue(
    projectEnvironment.listEntries({
      environmentId: props.environmentId,
      input: { cwd: listCwd, directoryPath: listDirectoryPath },
    }),
  );
  const status = pinnedFileStatus(
    matchPath,
    Option.getOrNull(AsyncResult.value(result)),
    AsyncResult.isFailure(result),
  );
  return (
    <li
      className={cn(
        "group flex items-center gap-1 rounded-md pr-1 hover:bg-muted/60",
        props.selected && "bg-muted",
      )}
    >
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-current={props.selected || undefined}
            className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 rounded-md px-2 py-1 text-left text-xs focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset"
            onClick={props.onOpen}
          />
        }
        label={props.path}
      >
        <span className={cn("truncate", status !== "ok" && "text-muted-foreground line-through")}>
          {name}
        </span>
        <span className="min-w-0 flex-1 truncate text-2xs text-muted-foreground">
          {status === "missing"
            ? gt`Not found`
            : status === "unavailable"
              ? gt`Unavailable`
              : directoryLabel}
        </span>
      </SharedTooltipTrigger>
      <span className="flex shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Unpin ${{ name }}`}
              onClick={props.onUnpin}
            />
          }
          label={gt`Unpin file`}
        >
          <PinOffIcon />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
}

export function PinnedFilesSection(props: {
  environmentId: EnvironmentId;
  cwd: string;
  projectKey: string;
  selectedPath: string | null;
  onOpenFile: (path: string) => void;
}) {
  const gt = useGT();
  const { paths, setPinned } = usePinnedFiles(props.projectKey);
  const [expanded, setExpanded] = useLocalStorage(
    "t3code.pinnedFilesExpanded",
    true,
    Schema.Boolean,
  );
  if (paths.length === 0) return null;
  return (
    <section
      aria-label={gt`Pinned files`}
      className="flex max-h-2/5 shrink-0 flex-col border-b border-border/60 px-1 pb-1"
    >
      <CollapsibleSectionHeader expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {gt`Pinned`}
      </CollapsibleSectionHeader>
      {expanded ? (
        <ul className="min-h-0 overflow-y-auto">
          {paths.map((path) => (
            <PinnedFileRow
              key={path}
              environmentId={props.environmentId}
              cwd={props.cwd}
              path={path}
              selected={path === props.selectedPath}
              onOpen={() => props.onOpenFile(path)}
              onUnpin={() => setPinned(path, false)}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
