import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  PROJECT_MEMORY_BODY_MAX_LENGTH,
  PROJECT_MEMORY_TITLE_MAX_LENGTH,
  type EnvironmentId,
  type ProjectId,
  type ProjectMemoryEntry,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { Plus } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { projectMemory } from "~/dispatch/state/projectMemory";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

type Editor = { key?: string; title: string; body: string };

export function ProjectMemoryPanel({
  environmentId,
  projectId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canSave = useAtomValue(projectMemory.save.permissionAtom(environmentId));
  const canDelete = useAtomValue(projectMemory.remove.permissionAtom(environmentId));
  const entries = useEnvironmentQuery(
    canRead ? projectMemory.entries({ environmentId, input: { projectId } }) : null,
    messages,
  );
  const save = useAtomCommand(projectMemory.save);
  const remove = useAtomCommand(projectMemory.remove);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [deleting, setDeleting] = useState<ProjectMemoryEntry | null>(null);
  const [pending, setPending] = useState(false);

  const saveEntry = async () => {
    if (editor === null || !canSave || pending) return;
    const title = editor.title.trim();
    const body = editor.body.trim();
    if (!title || !body) return;
    setPending(true);
    const result = await save({ environmentId, input: { ...editor, projectId, title, body } });
    setPending(false);
    if (result._tag === "Success") setEditor(null);
  };

  const deleteEntry = async () => {
    if (deleting === null || !canDelete || pending) return;
    setPending(true);
    const result = await remove({ environmentId, input: { projectId, key: deleting.key } });
    setPending(false);
    if (result._tag === "Success") setDeleting(null);
  };

  if (!canRead) {
    return <p className="p-4 text-sm text-muted-foreground">{gt("Project access is required.")}</p>;
  }

  return (
    <div className="h-full overflow-y-auto p-2">
      {canSave && entries.data !== null && (
        <div className="flex justify-end px-2 py-1">
          <Button size="sm" variant="outline" onClick={() => setEditor({ title: "", body: "" })}>
            <Plus />
            {gt("Add memory entry")}
          </Button>
        </div>
      )}
      {entries.error !== null ? (
        <p role="alert" className="p-2 text-sm text-muted-foreground">
          {entries.error}
        </p>
      ) : entries.data === null ? (
        <p role="status" className="p-2 text-sm text-muted-foreground">
          {gt("Loading project memory…")}
        </p>
      ) : entries.data.length === 0 ? (
        <p className="p-2 text-sm text-muted-foreground">
          {gt("Project memory is empty. Save decisions, constraints, and corrections here.")}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {entries.data.map((entry) => (
            <li key={entry.key}>
              <details>
                <summary className="cursor-pointer rounded-md px-2 py-2 text-sm font-medium wrap-anywhere transition-colors hover:bg-accent active:bg-accent/80">
                  {entry.title}
                </summary>
                <div className="space-y-2 px-2 pb-2">
                  <p className="text-sm whitespace-pre-wrap wrap-anywhere">{entry.body}</p>
                  {(canSave || canDelete) && (
                    <div className="flex gap-1">
                      {canSave && (
                        <Button size="compact" variant="ghost" onClick={() => setEditor(entry)}>
                          {gt("Edit")}
                        </Button>
                      )}
                      {canDelete && (
                        <Button size="compact" variant="ghost" onClick={() => setDeleting(entry)}>
                          {gt("Delete")}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={editor !== null} onOpenChange={(open) => !open && !pending && setEditor(null)}>
        <DialogPopup showCloseButton={!pending}>
          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void saveEntry();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {editor?.key ? gt("Edit memory entry") : gt("Add memory entry")}
              </DialogTitle>
            </DialogHeader>
            {editor !== null && (
              <DialogPanel>
                <div className="space-y-3">
                  <label className="block space-y-1 text-sm">
                    <span>{gt("Entry title")}</span>
                    <Input
                      value={editor.title}
                      required
                      maxLength={PROJECT_MEMORY_TITLE_MAX_LENGTH}
                      onChange={(event) => setEditor({ ...editor, title: event.target.value })}
                    />
                  </label>
                  <label className="block space-y-1 text-sm">
                    <span>{gt("Memory entry")}</span>
                    <Textarea
                      value={editor.body}
                      required
                      rows={6}
                      maxLength={PROJECT_MEMORY_BODY_MAX_LENGTH}
                      onChange={(event) => setEditor({ ...editor, body: event.target.value })}
                    />
                  </label>
                </div>
              </DialogPanel>
            )}
            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" />} disabled={pending}>
                {gt("Cancel")}
              </DialogClose>
              <Button
                type="submit"
                disabled={pending || !canSave || !editor?.title.trim() || !editor.body.trim()}
              >
                {gt("Save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => !open && !pending && setDeleting(null)}
      >
        <DialogPopup showCloseButton={!pending}>
          <DialogHeader>
            <DialogTitle>{gt("Delete memory entry?")}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <p className="text-sm wrap-anywhere">{deleting?.title}</p>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />} disabled={pending}>
              {gt("Cancel")}
            </DialogClose>
            <Button
              variant="destructive"
              disabled={pending || !canDelete}
              onClick={() => void deleteEntry()}
            >
              {gt("Delete")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
