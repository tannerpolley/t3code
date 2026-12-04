import { isDispatchEnabled } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  isReasoningControl,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import { getProviderClient, resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import { sidebarRoleLabels } from "@t3tools/client-runtime/sidebar-row-model";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AuthSettingsWriteScope,
  DelegationComplexity,
  type DelegationModelRole,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ProviderDriverKind,
  type RoleModel,
  type ServerProvider,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { CircleHelpIcon, WorkflowIcon } from "lucide-react";
import { type ReactElement, useState } from "react";
import { useMergedSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { roleModelChoices } from "~/modelSelection";
import { useEnvironment } from "~/state/environments";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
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

// The section names the domain; each role's full name labels its group and controls.
const ROLE_SECTIONS: ReadonlyArray<{
  id: "software" | "science" | "shared";
  title: string;
  roles: ReadonlyArray<{ role: DelegationModelRole; title: string }>;
}> = [
  {
    id: "software",
    title: msg("Software", { $context: "group of agent roles" }),
    roles: [
      { role: "implementation", title: msg("Implementor", { $context: "agent role" }) },
      { role: "review", title: msg("Reviewer", { $context: "agent role" }) },
      { role: "research", title: msg("Researcher", { $context: "agent role" }) },
    ],
  },
  {
    id: "science",
    title: msg("Science", { $context: "group of agent roles" }),
    roles: [
      { role: "scientific", title: msg("Implementor", { $context: "agent role" }) },
      { role: "scientific_review", title: msg("Reviewer", { $context: "agent role" }) },
      { role: "scientific_research", title: msg("Researcher", { $context: "agent role" }) },
    ],
  },
  {
    id: "shared",
    title: msg("Shared", { $context: "group of agent roles" }),
    roles: [
      { role: "design", title: sidebarRoleLabels.design },
      { role: "test", title: sidebarRoleLabels.test },
      { role: "writer", title: sidebarRoleLabels.writer },
    ],
  },
];

/** Drops only the provider's own name: "Opus 5.5" beside Claude, but "GPT-…" beside Codex. */
function roleModelName(name: string, driver: ProviderDriverKind | undefined) {
  const providerLabel = getProviderClient(driver)?.label;
  return providerLabel !== undefined && name.startsWith(`${providerLabel} `)
    ? (resolveModelShortName({ name }, driver) ?? name)
    : name;
}

function RoleProviderIcon({
  driver,
  displayName,
  entry,
}: {
  driver: ProviderDriverKind;
  displayName: string;
  entry: ReturnType<typeof roleModelChoices>[number]["entry"] | undefined;
}) {
  return (
    <ProviderInstanceIcon
      driverKind={driver}
      displayName={displayName}
      accentColor={entry?.accentColor}
      acpRegistryAgentId={entry?.acpRegistryAgentId}
      acpRegistryIconUrl={entry?.acpRegistryIconUrl}
      showBadge={Boolean(entry?.accentColor)}
      size="compact"
    />
  );
}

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
  choices: ReadonlyArray<{ id: string; label: string; icon?: ReactElement }>;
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
            {choice.icon ? (
              <span className="flex items-center gap-2">
                <span aria-hidden className="flex shrink-0">
                  {choice.icon}
                </span>
                {choice.label}
              </span>
            ) : (
              choice.label
            )}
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
  const unsetIcon = <WorkflowIcon aria-hidden className="size-3.5" />;
  const providerIcon = provider ? (
    <RoleProviderIcon
      driver={provider.driver}
      displayName={providerName}
      entry={providerChoice?.entry}
    />
  ) : pick ? (
    <CircleHelpIcon aria-hidden />
  ) : (
    unsetIcon
  );
  const disabled = readOnly || saving;
  const save = (next: RoleModel | null) => {
    setSaving(true);
    onSave(next, () => setSaving(false));
  };
  return (
    <div className="col-span-full grid grid-cols-subgrid items-center">
      {levelLabel === undefined ? (
        <div className="ps-2 text-xs font-medium">{roleLabel}</div>
      ) : (
        <div className="ps-2 text-muted-foreground text-xs">{levelLabel}</div>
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
          { id: "", label: unsetProvider, icon: unsetIcon },
          ...choices.map(({ entry }) => ({
            id: entry.instanceId,
            label: entry.displayName,
            icon: (
              <RoleProviderIcon
                driver={entry.driverKind}
                displayName={entry.displayName}
                entry={entry}
              />
            ),
          })),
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
            ? {
                selectedLabel: `${roleModelName(model?.name ?? pick.model, provider?.driver)} · ${gt("Unavailable")}`,
              }
            : {})}
          choices={models.map((entry) => ({
            id: entry.slug,
            label: roleModelName(entry.name, provider?.driver),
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
  const [expandedSections, setExpandedSections] = useState({
    software: true,
    science: false,
    shared: false,
  });
  return (
    <>
      {environmentLabel ? (
        <div className="mt-1 truncate text-muted-foreground text-xs">{environmentLabel}</div>
      ) : null}
      <div className="mt-2 grid max-h-[min(32rem,calc(var(--available-height)-3rem))] grid-cols-[max-content_max-content_minmax(0,1fr)_minmax(0,1fr)] gap-x-2 overflow-y-auto">
        <div className="col-span-full grid grid-cols-subgrid border-b border-border/60 pb-1 text-xs font-medium text-muted-foreground">
          <div className="col-start-2 px-1 text-center">{gt("Provider")}</div>
          <div className="text-center">{gt("Model")}</div>
          <div className="text-center">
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
        {ROLE_SECTIONS.map((section) => {
          const expanded = expandedSections[section.id];
          return (
            <div key={section.id} className="col-span-full grid grid-cols-subgrid">
              <div className="col-span-full">
                <CollapsibleSectionHeader
                  tone="emphasized"
                  expanded={expanded}
                  onClick={() =>
                    setExpandedSections((previous) => ({ ...previous, [section.id]: !expanded }))
                  }
                >
                  {messages(section.title)}
                </CollapsibleSectionHeader>
              </div>
              {expanded
                ? section.roles.map(({ role, title }) => {
                    const roleLabel = messages(sidebarRoleLabels[role]);
                    const levels = settings?.roleModels[role];
                    return (
                      <div
                        key={role}
                        role="group"
                        aria-label={roleLabel}
                        className="col-span-full grid grid-cols-subgrid py-1"
                      >
                        <div className="col-span-full ps-2 text-xs font-medium">
                          {messages(title)}
                        </div>
                        {DelegationComplexity.literals.map((level) => (
                          <RoleModelRow
                            key={level}
                            roleLabel={roleLabel}
                            level={level}
                            providers={providers}
                            choices={choices}
                            pick={levels?.[level]}
                            hasRoutine={levels?.routine !== undefined}
                            readOnly={picksReadOnly}
                            onSave={(pick, onSettled) =>
                              updateSettings(
                                { roleModels: { [role]: { [level]: pick } } },
                                { onSaved: onSettled, onFailed: onSettled },
                              )
                            }
                          />
                        ))}
                      </div>
                    );
                  })
                : null}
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
