import type { ProjectTask, ProjectTaskKind } from "@t3tools/client-runtime/state/project-tasks";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { MonitorIcon, TerminalIcon, WorkflowIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { PullRequestChecksPopover } from "../../../components/pullRequest/PullRequestChecksPopover";
import { pullRequestPanelReference } from "../../../components/pullRequest/usePullRequestDetail";
import { SidebarRunningCount } from "../../../components/sidebar/SidebarRunningCount";
import { SidebarCollapsibleSection } from "./SidebarCollapsibleSection";

const sections: readonly { kind: ProjectTaskKind; label: string }[] = [
  { kind: "commands", label: msg("Commands", { $context: "project tasks subsection" }) },
  { kind: "monitors", label: msg("Monitors", { $context: "project tasks subsection" }) },
  { kind: "terminals", label: msg("Terminals", { $context: "project tasks subsection" }) },
  { kind: "workflows", label: msg("Workflows", { $context: "project tasks subsection" }) },
];

export function SidebarProjectTasks(props: {
  readonly id: string;
  readonly parent: string;
  readonly depth: number;
  readonly tasks: readonly ProjectTask[];
  readonly hideTitle?: boolean;
  readonly now: number;
  readonly collapsed: boolean;
  readonly isExpanded: (id: string) => boolean;
  readonly onToggle: (id: string, all: boolean) => void;
  readonly onOpen: (task: ProjectTask) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (props.tasks.length === 0) return null;
  const inset = `calc(var(--sidebar-row-content-inset) + 44px + ${Math.min(props.depth + 1, 3) * 10}px)`;
  return (
    <li className="list-none">
      <SidebarCollapsibleSection
        id={props.id}
        parent={props.parent}
        depth={props.depth}
        familyDepth={1}
        collapsed={props.collapsed}
        onToggle={props.onToggle}
        label={gt("Tasks", { $context: "project sidebar section" })}
      >
        <SidebarRunningCount
          kind="task"
          count={props.tasks.length}
          label={gt("{count} running", { count: props.tasks.length })}
          className="ms-auto"
        />
      </SidebarCollapsibleSection>
      {!props.collapsed &&
        sections.map((section) => {
          const tasks = props.tasks.filter((task) => task.kind === section.kind);
          if (tasks.length === 0) return null;
          const Icon =
            section.kind === "monitors"
              ? MonitorIcon
              : section.kind === "workflows"
                ? WorkflowIcon
                : TerminalIcon;
          // "task-kind:" ids default to expanded; "tasks:" ids default to collapsed.
          const id = `task-kind:${props.id}:${section.kind}`;
          const collapsed = !props.isExpanded(id);
          return (
            <div key={section.kind}>
              <SidebarCollapsibleSection
                id={id}
                parent={props.id}
                depth={props.depth + 1}
                familyDepth={1}
                collapsed={collapsed}
                onToggle={props.onToggle}
                label={messages(section.label)}
              >
                <SidebarRunningCount
                  kind="task"
                  count={tasks.length}
                  label={gt("{count} running", { count: tasks.length })}
                  className="ms-auto"
                />
              </SidebarCollapsibleSection>
              {!collapsed &&
                tasks.map((task) => {
                  const key = `${task.thread.environmentId}:${task.thread.id}:${task.id}`;
                  const rowProps = {
                    type: "button",
                    "data-sidebar-parent": id,
                    style: { paddingInlineStart: inset },
                    className:
                      "flex w-full items-center gap-2 rounded-(--control-radius) py-1 pe-2 text-left text-xs hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  } as const;
                  const content = (
                    <>
                      <Icon
                        aria-hidden
                        className="size-3.5 shrink-0 text-sidebar-muted-foreground"
                      />
                      <span className="min-w-0 flex-1 truncate">{task.description}</span>
                      {props.hideTitle ? null : (
                        <span className="max-w-20 truncate text-sidebar-muted-foreground">
                          {task.thread.title}
                        </span>
                      )}
                      {task.startedAt && (
                        <time
                          className="shrink-0 tabular-nums text-sidebar-muted-foreground"
                          dateTime={task.startedAt}
                        >
                          {Math.max(
                            0,
                            Math.floor((props.now - Date.parse(task.startedAt)) / 60000),
                          )}
                          m
                        </time>
                      )}
                    </>
                  );
                  const link = task.pullRequest;
                  // A PR watch shows its CI checks in place, even when another thread is open.
                  return link ? (
                    <PullRequestChecksPopover
                      key={key}
                      checksState={link.snapshot?.checksState ?? "pending"}
                      environmentId={task.thread.environmentId}
                      reference={pullRequestPanelReference({
                        projectId: task.thread.projectId,
                        repository: link.repository,
                        number: link.number,
                        host: link.host.toLowerCase(),
                      })}
                      threadRef={scopeThreadRef(task.thread.environmentId, task.thread.id)}
                      variant="count"
                      render={<button {...rowProps} />}
                    >
                      {content}
                    </PullRequestChecksPopover>
                  ) : (
                    <button key={key} {...rowProps} onClick={() => props.onOpen(task)}>
                      {content}
                    </button>
                  );
                })}
            </div>
          );
        })}
    </li>
  );
}
