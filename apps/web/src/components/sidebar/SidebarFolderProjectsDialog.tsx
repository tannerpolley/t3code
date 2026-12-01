import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SidebarFolderProjects } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";

export function SidebarFolderProjectsDialog({
  environmentId,
  sectionId,
  folderPath,
  projects,
  onClose,
}: {
  environmentId: EnvironmentId;
  sectionId: string;
  folderPath: string;
  projects: SidebarFolderProjects | "loading" | "error";
  onClose: () => void;
}) {
  const gt = useGT();
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [adding, setAdding] = useState(false);
  const canAdd = useAtomValue(
    serverEnvironment.addSidebarFolderProjects.permissionAtom(environmentId),
  );
  const addProjects = useAtomCommand(serverEnvironment.addSidebarFolderProjects, {
    reportFailure: false,
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !adding) onClose();
      }}
    >
      <DialogPopup showCloseButton={!adding}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!canAdd || adding || selected.size === 0) return;
            setAdding(true);
            const result = await addProjects({
              environmentId,
              input: { sectionId, folderPath, paths: [...selected] },
            });
            if (result._tag === "Failure") {
              toastManager.add({ type: "error", title: gt("Could not add the offered projects.") });
              setAdding(false);
              return;
            }
            const count = result.value.skipped;
            if (count > 0) {
              toastManager.add({
                type: "warning",
                title: gt(
                  "{count, plural, one {Could not add {count} project.} other {Could not add {count} projects.}}",
                  { count },
                ),
              });
            }
            onClose();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Add projects from folder</T>
            </DialogTitle>
            <DialogDescription>
              <span className="break-all">{folderPath}</span>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {projects === "loading" ? (
              <p role="status" className="text-sm text-muted-foreground">
                <T>Scanning folder…</T>
              </p>
            ) : projects === "error" ? (
              <p role="alert" className="text-sm text-destructive">
                <T>Could not scan the section folder.</T>
              </p>
            ) : projects.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>No projects found in this folder.</T>
              </p>
            ) : (
              <ul className="space-y-1">
                {projects.map((project) => (
                  <li key={project.path}>
                    <label className="flex min-h-9 items-center gap-3 text-sm">
                      <Checkbox
                        checked={project.alreadyAdded || selected.has(project.path)}
                        disabled={!canAdd || adding || project.alreadyAdded}
                        onCheckedChange={(checked) =>
                          setSelected((previous) => {
                            const next = new Set(previous);
                            if (checked) next.add(project.path);
                            else next.delete(project.path);
                            return next;
                          })
                        }
                      />
                      <span className="min-w-0 flex-1 break-all">{project.name}</span>
                      {project.alreadyAdded ? (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          <T>Already added</T>
                        </span>
                      ) : null}
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={adding}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canAdd || adding || selected.size === 0}>
              {adding ? <T>Adding projects…</T> : <T>Add projects</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
