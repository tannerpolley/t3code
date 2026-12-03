import { isDispatchEnabled } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  isReasoningControl,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import { sidebarRoleLabels } from "@t3tools/client-runtime/sidebar-row-model";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AuthSettingsWriteScope,
  DelegationComplexity,
  DelegationModelRole,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type RoleModel,
  type ServerProvider,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CircleHelpIcon, WorkflowIcon } from "lucide-react";
import { type ReactElement, useState } from "react";
import { useMergedSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { roleModelChoices } from "~/modelSelection";
import { useEnvironment } from "~/state/environments";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { Button } from "~/components/ui/button";
import { ProviderInstanceIcon } from "../../../components/chat/ProviderInstanceIcon";
import {
  Popover,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../../../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select";
import { SharedTooltipTrigger } from "../../../components/ui/shared-tooltip";

function RoleSelect({
  label,
  value,
  choices,
  disabled,
  selectedLabel,
  selectedIcon,
  onPick,
}: {
  label: string;
  value: string;
  choices: ReadonlyArray<{ id: string; label: string }>;
  disabled: boolean;
  selectedLabel?: string;
  selectedIcon?: ReactElement;
  onPick: (value: string) => void;
}) {
  const displayLabel =
    selectedLabel ?? choices.find((choice) => choice.id === value)?.label ?? value;
  const trigger = (
    <SelectTrigger size="compact" variant="ghost" aria-label={label} icon={selectedIcon}>
      {selectedIcon ? null : <SelectValue title={displayLabel}>{displayLabel}</SelectValue>}
    </SelectTrigger>
  );
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null && next !== value) onPick(next);
      }}
    >
      {selectedIcon ? (
        <SharedTooltipTrigger
          render={<span className="flex justify-self-center" />}
          label={displayLabel}
        >
          {trigger}
        </SharedTooltipTrigger>
      ) : (
        <div className="grid min-w-0 grid-cols-1">{trigger}</div>
      )}
      <SelectPopup alignItemWithTrigger={false}>
        {choices.map((choice) => (
          <SelectItem key={choice.id} value={choice.id}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function RoleModelRow({
  roleLabel,
  level,
  providers,
  choices,
  pick,
  hasRoutine = false,
  readOnly,
  onSave,
}: {
  roleLabel: string;
  level?: DelegationComplexity;
  providers: ReadonlyArray<ServerProvider>;
  choices: ReturnType<typeof roleModelChoices>;
  pick: RoleModel | undefined;
  hasRoutine?: boolean;
  readOnly: boolean;
  onSave: (pick: RoleModel | null, onSettled: () => void) => void;
}) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const levelLabels = {
    light: gt("Light", { $context: "delegation complexity" }),
    routine: gt("Routine", { $context: "delegation complexity" }),
    complex: gt("Complex", { $context: "delegation complexity" }),
  };
  const levelLabel = level === undefined ? undefined : levelLabels[level];
  const provider = providers.find((entry) => entry.instanceId === pick?.instanceId);
  const model = provider?.models.find((entry) => entry.slug === pick?.model);
  const providerChoice = choices.find(({ entry }) => entry.instanceId === pick?.instanceId);
  const models = providerChoice?.models ?? [];
  const selected = models.find((entry) => entry.slug === pick?.model);
  const unavailable = pick && !selected;
  const effort = selected
    ? model?.capabilities?.optionDescriptors?.find(isReasoningControl)
    : undefined;
  const effortChoices =
    effort?.type === "select"
      ? selectableProviderOptionChoices(effort)
      : effort?.type === "boolean"
        ? [
            { id: "true", label: gt("On", { $context: "option state" }) },
            { id: "false", label: gt("Off", { $context: "option state" }) },
          ]
        : [];
  const pickedEffort = pick?.effort;
  const effortValue =
    pickedEffort === "orchestrator"
      ? "orchestrator"
      : pickedEffort !== undefined && pickedEffort.id === effort?.id
        ? `option:${pickedEffort.value}`
        : "";
  const coordinatorDecides = gt("Coordinator decides");
  const unsetProvider =
    level === undefined
      ? gt("Use thread model")
      : level === "light" && hasRoutine
        ? gt("Same as Routine")
        : coordinatorDecides;
  const providerName = provider
    ? resolveProviderInstanceDisplayName(provider)
    : (pick?.instanceId ?? unsetProvider);
  const providerIcon = provider ? (
    <ProviderInstanceIcon
      driverKind={provider.driver}
      displayName={providerName}
      accentColor={providerChoice?.entry.accentColor}
      acpRegistryAgentId={providerChoice?.entry.acpRegistryAgentId}
      acpRegistryIconUrl={providerChoice?.entry.acpRegistryIconUrl}
      showBadge={Boolean(providerChoice?.entry.accentColor)}
      size="compact"
    />
  ) : pick ? (
    <CircleHelpIcon aria-hidden />
  ) : (
    <WorkflowIcon aria-hidden />
  );
  const disabled = readOnly || saving;
  const save = (next: RoleModel | null) => {
    setSaving(true);
    onSave(next, () => setSaving(false));
  };
  return (
    <div className="col-span-full grid grid-cols-subgrid items-center">
      {levelLabel === undefined ? (
        <div className="text-xs font-medium">{roleLabel}</div>
      ) : (
        <div className="text-muted-foreground text-xs">{levelLabel}</div>
      )}
      <RoleSelect
        label={
          levelLabel === undefined
            ? gt("{role} provider: {provider}", { role: roleLabel, provider: providerName })
            : gt("{role} ({level}) provider: {provider}", {
                role: roleLabel,
                level: levelLabel,
                provider: providerName,
              })
        }
        value={pick?.instanceId ?? ""}
        disabled={disabled}
        selectedLabel={providerName}
        selectedIcon={providerIcon}
        choices={[
          { id: "", label: unsetProvider },
          ...choices.map(({ entry }) => ({ id: entry.instanceId, label: entry.displayName })),
        ]}
        onPick={(id) => {
          if (id === "") {
            save(null);
            return;
          }
          const next = choices.find(({ entry }) => entry.instanceId === id);
          const nextModel = next?.models.find((model) => model.isDefault) ?? next?.models[0];
          if (next && nextModel)
            save({
              instanceId: next.entry.instanceId,
              model: nextModel.slug,
              ...(level === undefined ? {} : { effort: "orchestrator" }),
            });
        }}
      />
      {pick ? (
        <RoleSelect
          label={
            levelLabel === undefined
              ? gt("{role} model", { role: roleLabel })
              : gt("{role} ({level}) model", { role: roleLabel, level: levelLabel })
          }
          value={pick.model}
          disabled={disabled || models.length === 0}
          {...(unavailable
            ? { selectedLabel: `${model?.name ?? pick.model} · ${gt("Unavailable")}` }
            : {})}
          choices={models.map((entry) => ({
            id: entry.slug,
            label: entry.name,
          }))}
          onPick={(model) =>
            save({
              instanceId: pick.instanceId,
              model,
              // Another model's effort values may not apply; a model default choice still does.
              ...(level !== undefined && pick.effort !== undefined
                ? { effort: "orchestrator" }
                : {}),
            })
          }
        />
      ) : null}
      {pick && selected ? (
        <RoleSelect
          label={
            levelLabel === undefined
              ? gt("{role} effort", { role: roleLabel })
              : gt("{role} ({level}) effort", { role: roleLabel, level: levelLabel })
          }
          value={effortValue}
          disabled={disabled}
          choices={[
            { id: "", label: gt("Model default") },
            ...(level === undefined ? [] : [{ id: "orchestrator", label: coordinatorDecides }]),
            ...effortChoices.map(({ id, label }) => ({ id: `option:${id}`, label })),
          ]}
          onPick={(id) => {
            const option = effortChoices.find((choice) => `option:${choice.id}` === id);
            const nextEffort =
              id === "orchestrator"
                ? id
                : effort && option
                  ? {
                      id: effort.id,
                      value: effort.type === "boolean" ? option.id === "true" : option.id,
                    }
                  : undefined;
            save({
              instanceId: pick.instanceId,
              model: pick.model,
              ...(nextEffort === undefined ? {} : { effort: nextEffort }),
            });
          }}
        />
      ) : null}
    </div>
  );
}

function RoleModelsEditor({
  environmentId,
  readOnly,
}: {
  environmentId: EnvironmentId;
  readOnly: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const environmentLabel = useEnvironment(environmentId)?.label;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const pickerSettings = useMergedSettings(settings ?? DEFAULT_SERVER_SETTINGS);
  const choices = settings ? roleModelChoices(pickerSettings, providers) : [];
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const picksReadOnly = readOnly || !canWrite || settings === null;
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [expandedLight, setExpandedLight] = useState<Partial<Record<DelegationModelRole, boolean>>>(
    {},
  );
  const setLightExpanded = (role: DelegationModelRole, expanded: boolean) =>
    setExpandedLight((previous) => ({ ...previous, [role]: expanded }));
  const saveRoleModel = (
    role: DelegationModelRole,
    level: DelegationComplexity,
    pick: RoleModel | null,
    onSettled: () => void,
  ) => {
    updateSettings(
      { roleModels: { [role]: { [level]: pick } } },
      {
        onSaved: () => {
          onSettled();
          if (level === "light") setLightExpanded(role, pick !== null);
        },
        onFailed: onSettled,
      },
    );
  };
  return (
    <>
      {environmentLabel ? (
        <div className="mt-1 truncate text-muted-foreground text-xs">{environmentLabel}</div>
      ) : null}
      <div className="mt-2 grid max-h-[min(32rem,calc(var(--available-height)-3rem))] grid-cols-[max-content_max-content_minmax(0,1.2fr)_minmax(0,1fr)] gap-x-2 divide-y divide-border/60 overflow-y-auto">
        <div className="col-span-full grid grid-cols-subgrid pb-1 text-xs font-medium text-muted-foreground">
          <div className="col-start-2 px-1 text-center">{gt("Provider")}</div>
          <div className="ps-3">{gt("Model")}</div>
          <div className="ps-3">
            {gt("Effort", { $context: "heading for reasoning effort levels" })}
          </div>
        </div>
        <div className="col-span-full grid grid-cols-subgrid py-1">
          <RoleModelRow
            roleLabel={gt("Coordinator", { $context: "role that receives a Start fresh handoff" })}
            providers={providers}
            choices={choices}
            pick={settings?.roleModels.coordinator}
            readOnly={picksReadOnly}
            onSave={(pick, onSettled) =>
              updateSettings(
                { roleModels: { coordinator: pick } },
                { onSaved: onSettled, onFailed: onSettled },
              )
            }
          />
        </div>
        {DelegationModelRole.literals.map((role) => {
          const roleLabel = messages(sidebarRoleLabels[role]);
          const levels = settings?.roleModels[role];
          const lightExpanded = levels?.light !== undefined || expandedLight[role] === true;
          return (
            <div
              key={role}
              role="group"
              aria-label={roleLabel}
              className="col-span-full grid grid-cols-subgrid py-1"
            >
              <div className="col-span-full flex items-center justify-between text-xs font-medium">
                {roleLabel}
                {levels?.light === undefined && !picksReadOnly ? (
                  <Button
                    size="micro"
                    variant="ghost-muted"
                    aria-expanded={lightExpanded}
                    onClick={() => setLightExpanded(role, !lightExpanded)}
                  >
                    {lightExpanded ? gt("− Light") : gt("+ Light")}
                  </Button>
                ) : null}
              </div>
              {DelegationComplexity.literals
                .filter((level) => level !== "light" || lightExpanded)
                .map((level) => (
                  <RoleModelRow
                    key={level}
                    roleLabel={roleLabel}
                    level={level}
                    providers={providers}
                    choices={choices}
                    pick={levels?.[level]}
                    hasRoutine={levels?.routine !== undefined}
                    readOnly={picksReadOnly}
                    onSave={(pick, onSettled) => saveRoleModel(role, level, pick, onSettled)}
                  />
                ))}
            </div>
          );
        })}
      </div>
    </>
  );
}

export function RoleModelsPopover({
  environmentId,
  trigger,
  readOnly = false,
  tooltip = false,
}: {
  environmentId: EnvironmentId;
  trigger: ReactElement;
  readOnly?: boolean;
  tooltip?: boolean;
}) {
  const gt = useGT();
  const dispatchEnabled = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    isDispatchEnabled,
  );
  if (!dispatchEnabled) return null;
  const label = gt("Role models");
  const popoverTrigger = <PopoverTrigger render={trigger} aria-label={label} />;
  return (
    <Popover>
      {tooltip ? <SharedTooltipTrigger render={popoverTrigger} label={label} /> : popoverTrigger}
      <PopoverPopup side="top" align="end" width="xl" padding="compact">
        <PopoverTitle>{label}</PopoverTitle>
        <RoleModelsEditor key={environmentId} environmentId={environmentId} readOnly={readOnly} />
      </PopoverPopup>
    </Popover>
  );
}
