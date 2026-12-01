import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { Button } from "../../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../../components/ui/dialog";
import { Input } from "../../../components/ui/input";
import { Label } from "../../../components/ui/label";
import { toastManager } from "../../../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../../components/ui/tooltip";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useAtomQueryRunner } from "../../../state/use-atom-query-runner";

export function SidebarFolderProjectsOffer(props: {
  environmentId: EnvironmentId;
  sectionId: string;
  folderPath: string;
  depth: number;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(props.environmentId, AuthFilesystemReadScope);
  const canAdd = useAtomValue(
    serverEnvironment.addSidebarFolderProjects.permissionAtom(props.environmentId),
  );
  const scan = useEnvironmentQuery(
    canRead
      ? serverEnvironment.sidebarFolderProjects({
          environmentId: props.environmentId,
          input: { workspaceRoot: props.folderPath },
        })
      : null,
  );
  const add = useAtomCommand(serverEnvironment.addSidebarFolderProjects, { reportFailure: false });
  const [adding, setAdding] = useState(false);
  const projects = scan.data?.projects;
  if (!canRead || (!scan.error && !projects?.length)) return null;

  const confirm = async () => {
    if (!projects?.length || !canAdd || adding) return;
    setAdding(true);
    const result = await add({
      environmentId: props.environmentId,
      input: {
        sectionId: props.sectionId,
        folderPath: props.folderPath,
        paths: projects.map(({ path }) => path),
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt("Could not add the offered projects.") });
    } else if (result.value.failed > 0) {
      toastManager.add({
        type: "error",
        title: gt(
          "{count, plural, one {Could not add {count} project.} other {Could not add {count} projects.}}",
          {
            count: result.value.failed,
          },
        ),
      });
    }
    scan.refresh();
    setAdding(false);
  };

  return (
    <div
      className="flex flex-wrap items-center text-xs text-sidebar-muted-foreground"
      style={{
        paddingInlineStart: `calc(var(--sidebar-row-content-inset) + 20px + ${Math.min(props.depth, 3) * 10}px)`,
      }}
    >
      {scan.error ? (
        <>
          <T>Could not scan the section folder.</T>
          <Button variant="link" size="compact" disabled={scan.isPending} onClick={scan.refresh}>
            <T>Retry</T>
          </Button>
        </>
      ) : projects?.length ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="link"
                size="compact"
                disabled={adding || scan.isPending || !canAdd}
                onClick={() => void confirm()}
              />
            }
          >
            <PlusIcon />
            {adding
              ? gt("Adding projects…")
              : gt(
                  "{count, plural, one {{count} new project found} other {{count} new projects found}}",
                  {
                    count: projects.length,
                  },
                )}
          </TooltipTrigger>
          <TooltipPopup>{gt("Add the found projects to this section")}</TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

export function SidebarFolderLinkDialog(props: {
  environmentId: EnvironmentId;
  initialPath: string;
  onClose: () => void;
  onSave: (folderPath: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const pathId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState(props.initialPath);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scan = useAtomQueryRunner(serverEnvironment.sidebarFolderProjects, {
    refresh: true,
    reportFailure: false,
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup initialFocus={input} showCloseButton={!saving}>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!path.trim() || saving) return;
            setSaving(true);
            setError(null);
            const result = await scan({
              environmentId: props.environmentId,
              input: { workspaceRoot: path.trim() },
            });
            if (result._tag === "Failure")
              setError(gt("Could not read this folder. Check the path on this environment."));
            else if (await props.onSave(result.value.workspaceRoot)) props.onClose();
            setSaving(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Link section to folder</T>
            </DialogTitle>
            <DialogDescription>
              <T>The section offers projects found directly inside this folder.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <Label htmlFor={pathId}>
                <T>Folder path</T>
              </Label>
              <Input
                id={pathId}
                ref={input}
                value={path}
                disabled={saving}
                onChange={(event) => {
                  setPath(event.target.value);
                  setError(null);
                }}
                required
              />
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={saving || !path.trim()}>
              <T>Link folder</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
