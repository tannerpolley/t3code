import type { SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";

import {
  ThreadRowStatus,
  threadRowStatusLabel,
  type ThreadRowItemContent,
} from "../features/threads/thread-list-v2-items";

/** The Thread rows editor's sample of a `time` form: a working status, icon-only when compact. */
export function ForkTimeFormPreview(props: {
  readonly form: SidebarRowToken["form"];
  readonly content: ThreadRowItemContent;
}) {
  return (
    <ThreadRowStatus
      environmentId={props.content.environmentId}
      selected={false}
      compact={props.form === "compact"}
      value={{
        kind: "run",
        label: threadRowStatusLabel("working", { goalActive: false, unread: false })!,
        timerStartedAt: null,
      }}
    />
  );
}
