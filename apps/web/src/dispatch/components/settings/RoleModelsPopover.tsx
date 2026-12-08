import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  isDispatchEnabled,
  type ProjectId,
  type RoleModel,
  type ServerProvider,
  WorkerComplexity,
  WorkerRole,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import type { ReactElement } from "react";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { ProviderInstanceIcon } from "../../../components/chat/ProviderInstanceIcon";
import { Badge } from "../../../components/ui/badge";
import {
  Popover,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../../../components/ui/popover";
import { SharedTooltipTrigger } from "../../../components/ui/shared-tooltip";
import { roleModelsTable } from "../../state/roleModels";

const ROLE_LABELS: Record<WorkerRole, string> = {
  scout: msg("Scout", { $context: "agent role" }),
  operator: msg("Operator", { $context: "agent role" }),
  designer: msg("Designer", { $context: "agent role" }),
  tester: msg("Tester", { $context: "agent role" }),
  builder: msg("Builder", { $context: "agent role" }),
  reviewer: msg("Reviewer", { $context: "agent role" }),
  researcher: msg("Researcher", { $context: "agent role" }),
  architect: msg("Architect", { $context: "agent role" }),
  writer: msg("Writer", { $context: "agent role" }),
};

function RoleSlot({
  pick,
  providers,
}: {
  pick: RoleModel | undefined;
  providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  if (pick === undefined) {
    return (
      <div className="text-muted-foreground">{gt("Not set", { $context: "role model slot" })}</div>
    );
  }
  const provider = providers.find((entry) => entry.instanceId === pick.instanceId);
  const providerName = provider ? resolveProviderInstanceDisplayName(provider) : pick.instanceId;
  const effort =
    pick.effort === undefined
      ? gt("Model default")
      : pick.effort === "orchestrator"
        ? gt("Coordinator decides")
        : String(pick.effort.value);
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {provider ? (
        <SharedTooltipTrigger render={<span className="flex shrink-0" />} label={providerName}>
          <ProviderInstanceIcon
            driverKind={provider.driver}
            displayName={providerName}
            size="compact"
          />
        </SharedTooltipTrigger>
      ) : (
        <span className="shrink-0 text-muted-foreground">{pick.instanceId}</span>
      )}
      <span className="min-w-0 truncate">{pick.model}</span>
      <span className="shrink-0 text-muted-foreground">{effort}</span>
    </div>
  );
}

function RoleModelsTableView({
  environmentId,
  projectId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const environmentLabel = useEnvironment(environmentId)?.label;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const query = useEnvironmentQuery(
    canRead
      ? roleModelsTable({
          environmentId,
          input: projectId === undefined ? {} : { projectId },
        })
      : null,
    messages,
  );
  const table = query.data;
  const levelLabels: Record<WorkerComplexity, string> = {
    routine: gt("Routine", { $context: "delegation complexity" }),
    complex: gt("Complex", { $context: "delegation complexity" }),
  };
  return (
    <div className="mt-1 flex flex-col gap-2 text-xs">
      {environmentLabel ? (
        <div className="truncate text-muted-foreground">{environmentLabel}</div>
      ) : null}
      {query.error ? <div className="text-destructive-foreground">{query.error}</div> : null}
      {table === null ? null : table.path === null ? (
        <div className="text-muted-foreground">{gt("No role-models.json was found.")}</div>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-2">
            <Badge variant={table.source === "repo" ? "info" : "secondary"} size="sm">
              {table.source === "repo"
                ? gt("Repo", { $context: "role models table source" })
                : gt("Global", { $context: "role models table source" })}
            </Badge>
            <SharedTooltipTrigger
              render={<span className="min-w-0 truncate font-mono text-muted-foreground" />}
              label={table.path}
            >
              {table.path}
            </SharedTooltipTrigger>
          </div>
          <div className="grid max-h-[min(32rem,calc(var(--available-height)-8rem))] grid-cols-[max-content_minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 overflow-y-auto">
            <div />
            {WorkerComplexity.literals.map((level) => (
              <div key={level} className="font-medium text-muted-foreground">
                {levelLabels[level]}
              </div>
            ))}
            <div className="font-medium">
              {gt("Coordinator", { $context: "role that receives a Start fresh handoff" })}
            </div>
            <div className="col-span-2">
              <RoleSlot pick={table.coordinator ?? undefined} providers={providers} />
            </div>
            {WorkerRole.literals.map((role) => (
              <div
                key={role}
                role="group"
                aria-label={messages(ROLE_LABELS[role])}
                className="col-span-full grid grid-cols-subgrid"
              >
                <div className="font-medium">{messages(ROLE_LABELS[role])}</div>
                {WorkerComplexity.literals.map((level) => (
                  <RoleSlot key={level} pick={table.roles[role]?.[level]} providers={providers} />
                ))}
              </div>
            ))}
          </div>
        </>
      )}
      <p className="text-muted-foreground">
        {gt(
          "Edit role models in {globalPath} or the GNOME Roles menu; a repository's {repoPath} overrides it there.",
          { globalPath: "~/.agents/role-models.json", repoPath: ".agents/role-models.json" },
        )}
      </p>
    </div>
  );
}

export function RoleModelsPopover({
  environmentId,
  projectId,
  trigger,
  tooltip = false,
}: {
  environmentId: EnvironmentId;
  projectId?: ProjectId | undefined;
  trigger: ReactElement;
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
        <RoleModelsTableView
          key={`${environmentId}:${projectId ?? ""}`}
          environmentId={environmentId}
          projectId={projectId}
        />
      </PopoverPopup>
    </Popover>
  );
}
