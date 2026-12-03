import { useAtomValue } from "@effect/atom-react";
import {
  defaultStatusField,
  DISPATCH_ROLES,
  dispatchTemplates,
  missingDispatchStatuses,
  projectWorkflow,
  resolveDispatchWorkflow,
  type DispatchTemplate,
  type DispatchWorkflowSettings,
  type EnvironmentId,
  type ProjectBoard,
  type ProjectId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useAtomCommand } from "~/state/use-atom-command";
import { projectBoard } from "../../state/projectBoard";

export function WorkflowTemplatePicker({
  template,
  onChange,
  disabled,
}: {
  template: DispatchTemplate;
  onChange: (template: DispatchTemplate) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const names = {
    dispatch: gt("Dispatch default"),
    simple: gt("Simple", { $context: "Project workflow template" }),
    linear: gt("Linear-style"),
    bugs: gt("Bug tracker"),
  };
  return (
    <div className="grid gap-1.5">
      <WorkflowSelect
        label={gt("Workflow template")}
        value={template}
        options={Object.keys(names).map((id) => ({ id, name: names[id as DispatchTemplate] }))}
        onChange={(value) => {
          if (value === "dispatch" || value === "simple" || value === "linear" || value === "bugs")
            onChange(value);
        }}
        disabled={disabled}
      />
      <p className="text-xs text-muted-foreground">
        {dispatchTemplates[template].statuses.join(" · ")}
      </p>
    </div>
  );
}

function WorkflowSelect({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  options: readonly { id: string; name: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="grid gap-1">
      <span className="text-xs font-medium">{label}</span>
      <Select
        value={value}
        items={options.map(({ id, name }) => ({ value: id, label: name }))}
        onValueChange={(change) => {
          if (change !== null) onChange(change);
        }}
        disabled={disabled}
      >
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {options.map(({ id, name }) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

export function ProjectBoardWorkflowSettings(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  board: ProjectBoard;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div>
        <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
          <T>Workflow settings</T>
        </Button>
      </div>
      {open && <WorkflowSettingsForm {...props} close={() => setOpen(false)} />}
    </>
  );
}

function WorkflowSettingsForm({
  board,
  environmentId,
  projectId,
  close,
}: {
  board: ProjectBoard;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  close: () => void;
}) {
  const gt = useGT();
  const canConfigure = useAtomValue(projectBoard.configure.permissionAtom(environmentId));
  const canAdd = useAtomValue(projectBoard.addStatuses.permissionAtom(environmentId));
  const configure = useAtomCommand(projectBoard.configure);
  const addStatuses = useAtomCommand(projectBoard.addStatuses);
  const [draft, setDraft] = useState<DispatchWorkflowSettings | null>(null);
  const [pending, setPending] = useState(false);
  const [needsAccess, setNeedsAccess] = useState(false);
  const status = defaultStatusField(board);
  const settings = draft ??
    projectWorkflow(board).settings ?? { fieldId: status?.id ?? "", roles: {}, limits: {} };
  const singleSelects = board.fields.filter(({ type }) => type === "SINGLE_SELECT");
  const field = singleSelects.find(({ id }) => id === settings.fieldId);
  const resolved = resolveDispatchWorkflow(board, settings);
  const roleNames = {
    intake: gt("Intake"),
    ready: gt("Ready", { $context: "Dispatch workflow role" }),
    active: gt("Active", { $context: "Dispatch workflow role" }),
    waiting: gt("Needs you", { $context: "Dispatch workflow role" }),
    review: gt("Review", { $context: "Dispatch workflow role" }),
    done: gt("Done", { $context: "Dispatch workflow role" }),
  };
  const canEdit = canConfigure && !pending;
  const missing = status?.options && missingDispatchStatuses(status.options);
  const shared =
    resolved.roles.intake.optionId !== null &&
    resolved.roles.intake.optionId === resolved.roles.ready.optionId;
  const conflicting = Object.values(resolved.roles).some(({ problem }) => problem === "conflict");

  return (
    <section className="grid gap-3 rounded-lg border p-3" aria-label={gt("Workflow settings")}>
      <WorkflowSelect
        label={gt("Status field")}
        value={settings.fieldId}
        options={[
          ...(field ? [] : [{ id: settings.fieldId, name: gt("Status field unavailable") }]),
          ...singleSelects,
        ]}
        onChange={(fieldId) => setDraft({ fieldId, roles: {}, limits: {} })}
        disabled={!canEdit}
      />
      {!field && (
        <p className="text-xs text-muted-foreground">
          <T>Choose an available single-select field to repair the workflow.</T>
        </p>
      )}
      {field && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-3">
          {DISPATCH_ROLES.map((role) => {
            const choice = settings.roles[role];
            const resolution = resolved.roles[role];
            const automatic =
              choice === undefined
                ? field.options.find(({ id }) => id === resolution.optionId)
                : null;
            return (
              <div className="grid content-start gap-1" key={role}>
                <WorkflowSelect
                  label={roleNames[role]}
                  value={
                    choice === undefined ? "auto" : choice === null ? "unmapped" : `id:${choice}`
                  }
                  options={[
                    {
                      id: "auto",
                      name: automatic
                        ? gt("Automatic ({status})", { status: automatic.name })
                        : gt("Automatic"),
                    },
                    { id: "unmapped", name: gt("Unmapped") },
                    ...field.options.map(({ id, name }) => ({ id: `id:${id}`, name })),
                    ...(choice && !field.options.some(({ id }) => id === choice)
                      ? [{ id: `id:${choice}`, name: gt("Status unavailable") }]
                      : []),
                  ]}
                  onChange={(value) => {
                    const roles = { ...settings.roles };
                    if (value === "auto") delete roles[role];
                    else roles[role] = value === "unmapped" ? null : value.slice(3);
                    setDraft({ ...settings, roles });
                  }}
                  disabled={!canEdit}
                />
                {resolution.problem === "missing-option" && (
                  <p className="text-xs text-muted-foreground">
                    <T>Choose a status to enable this role.</T>
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
      {conflicting && (
        <p className="text-xs text-destructive">
          <T>
            Choose distinct statuses, or explicitly select the same status for Intake and Ready.
          </T>
        </p>
      )}
      {shared && (
        <p className="text-xs text-muted-foreground">
          <T>New issues are eligible as soon as they are filed when automatic pickup is enabled.</T>
        </p>
      )}
      {field && field.options.length > 0 && (
        <fieldset className="grid gap-2">
          <legend className="text-sm font-medium">
            <T>Dispatch WIP limits</T>
          </legend>
          <p className="text-xs text-muted-foreground">
            <T>Limits apply to the whole column across views. Leave a limit blank to clear it.</T>
          </p>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-3">
            {field.options.map(({ id, name }) => (
              <label className="grid gap-1 text-xs" key={id}>
                {name}
                <Input
                  type="number"
                  min={1}
                  step={1}
                  disabled={!canEdit}
                  value={settings.limits[id] ?? ""}
                  onChange={(event) => {
                    const limits = { ...settings.limits };
                    const number = event.currentTarget.valueAsNumber;
                    if (event.currentTarget.value === "") delete limits[id];
                    else if (Number.isSafeInteger(number) && number > 0) limits[id] = number;
                    setDraft({ ...settings, limits });
                  }}
                />
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div className="flex flex-wrap gap-2">
        {canConfigure && (
          <Button
            size="sm"
            disabled={!canEdit || !draft || !field || conflicting}
            onClick={async () => {
              setPending(true);
              const result = await configure({
                environmentId,
                input: { projectId, boardId: board.id, settings },
              });
              setPending(false);
              if (result._tag === "Success") close();
            }}
          >
            <T>Save workflow</T>
          </Button>
        )}
        {canAdd && missing && missing.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={async () => {
              setPending(true);
              const result = await addStatuses({
                environmentId,
                input: { projectId, boardId: board.id },
              });
              setPending(false);
              setNeedsAccess(result._tag === "Success" && result.value.status === "grant-access");
            }}
          >
            <T>Add missing statuses</T>
          </Button>
        )}
      </div>
      {needsAccess && (
        <p className="text-xs text-destructive">
          <T>Grant Projects access</T>
        </p>
      )}
    </section>
  );
}
