import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { sidebarRoleLabels } from "@t3tools/client-runtime/sidebar-row-model";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type UsageActivityInput,
  type UsageActivityPeriod,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { providerClients } from "../settings/providerDriverMeta";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

type Period = "last24Hours" | "last7Days";

interface ActivityEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function UsageActivitySection({
  environments,
  input,
}: {
  readonly environments: readonly ActivityEnvironment[];
  readonly input: UsageActivityInput;
}) {
  const [period, setPeriod] = useState<Period>("last24Hours");
  const gt = useGT();
  const allowed = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const visible = environments.filter(({ environmentId }) => allowed.has(environmentId));
  if (visible.length === 0) return null;

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">
          <T>Recent run activity</T>
        </h2>
        <ToggleGroup
          aria-label={gt("Run activity period")}
          variant="segmented"
          value={[period]}
          onValueChange={([next]) => {
            if (next === "last24Hours" || next === "last7Days") setPeriod(next);
          }}
        >
          <Toggle value="last24Hours">{gt("Last 24h")}</Toggle>
          <Toggle value="last7Days">{gt("Last 7d")}</Toggle>
        </ToggleGroup>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>
          Runs and recorded tokens show activity in T3 Code. Quota usage comes from the provider.
        </T>
      </p>
      {visible.map(({ environmentId, label }) => (
        <UsageActivityEnvironment
          key={environmentId}
          environmentId={environmentId}
          label={visible.length > 1 ? label : undefined}
          input={input}
          period={period}
        />
      ))}
    </section>
  );
}

function UsageActivityEnvironment({
  environmentId,
  label,
  input,
  period,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | undefined;
  readonly input: UsageActivityInput;
  readonly period: Period;
}) {
  const result = useAtomValue(serverEnvironment.usageActivity({ environmentId, input }));
  const activity = AsyncResult.getOrElse(result, () => null);
  return (
    <div className="space-y-2">
      {label ? <h3 className="text-sm font-medium">{label}</h3> : null}
      {activity === null ? (
        <p className="text-xs text-muted-foreground" role="status">
          {result._tag === "Failure" ? (
            <T>This environment could not report recent run activity.</T>
          ) : (
            <T>Loading recent run activity…</T>
          )}
        </p>
      ) : (
        <>
          {result._tag === "Failure" ? (
            <p className="text-xs text-muted-foreground" role="status">
              <T>Could not refresh recent run activity.</T>
            </p>
          ) : null}
          <ActivityBreakdown environmentId={environmentId} activity={activity[period]} />
        </>
      )}
    </div>
  );
}

function ActivityBreakdown({
  environmentId,
  activity,
}: {
  readonly environmentId: EnvironmentId;
  readonly activity: UsageActivityPeriod;
}) {
  const gt = useGT();
  const m = useMessages();
  const number = new Intl.NumberFormat(useLocale());
  const roleLabel = (role: UsageActivityPeriod["breakdown"][number]["role"]) => {
    switch (role) {
      case "coordinator":
        return gt("Coordinator", { $context: "thread running work directly" });
      case "delegated":
        return gt("Delegated", { $context: "thread with unspecified delegated role" });
      case "general":
        return gt("General", { $context: "general-purpose delegated role" });
      case "orchestrator":
        return gt("Orchestrator", { $context: "delegated orchestration role" });
      default:
        return m(sidebarRoleLabels[role]);
    }
  };
  if (activity.breakdown.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>No runs in this period.</T>
      </p>
    );
  }
  return (
    <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <div className="min-w-0 rounded-lg border border-border/60">
        <Table aria-label={gt("Run activity by provider, model, and role")}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">
                <T>Provider</T>
              </TableHead>
              <TableHead scope="col">
                <T>Model and effort</T>
              </TableHead>
              <TableHead scope="col">
                <T>Role</T>
              </TableHead>
              <TableHead scope="col" className="text-end">
                <T>Runs</T>
              </TableHead>
              <TableHead scope="col" className="text-end">
                <T>Recorded tokens</T>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {activity.breakdown.map(({ driver, model, effort, role, runs, recordedTokens }) => (
              <TableRow key={JSON.stringify([driver, model, effort, role])}>
                <TableCell>{providerClients.get(driver)?.label ?? driver}</TableCell>
                <TableCell>
                  {model}
                  {effort ? <span className="text-muted-foreground"> {effort}</span> : null}
                </TableCell>
                <TableCell>{roleLabel(role)}</TableCell>
                <TableCell className="text-end">
                  <span className="tabular-nums">{number.format(runs)}</span>
                </TableCell>
                <TableCell className="text-end">
                  <span className="tabular-nums">
                    {recordedTokens === null
                      ? gt("Unavailable", { $context: "token count" })
                      : number.format(recordedTokens)}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="min-w-0 space-y-2 rounded-lg border border-border/60 p-3">
        <h4 className="text-xs font-medium">
          <T>Top threads by recorded tokens</T>
        </h4>
        <ol className="divide-y divide-border/60">
          {activity.topThreads.map(({ threadId, title, runs, recordedTokens }) => (
            <li key={threadId} className="flex items-baseline justify-between gap-2 py-2 text-xs">
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams({ environmentId, threadId })}
                className="min-w-0 truncate font-medium hover:underline"
                title={title}
              >
                {title}
              </Link>
              <span className="shrink-0 text-muted-foreground tabular-nums">
                {gt("{count, plural, one {{count} run} other {{count} runs}}", {
                  count: runs,
                })}
                {recordedTokens === null
                  ? null
                  : gt(" · {tokens} tokens", { tokens: number.format(recordedTokens) })}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
