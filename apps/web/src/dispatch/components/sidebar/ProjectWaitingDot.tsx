import { T } from "gt-react";

export function ProjectWaitingDot() {
  return (
    <span className="size-1.5 shrink-0 rounded-full bg-warning">
      <span className="sr-only">
        <T>Waiting on you</T>
      </span>
    </span>
  );
}
