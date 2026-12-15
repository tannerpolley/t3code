import type { ProjectBoardItem } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { mSource, msg } from "gt-react";
import { CircleDashedIcon } from "lucide-react";

import { issueStatePresentation } from "~/components/issue/issuePresentation";
import { PULL_REQUEST_STATE_PRESENTATION } from "~/components/pullRequest/pullRequestIcons";
import type { MessageResolver } from "~/i18n/messages";
import { formatFullTimestamp, formatRelativeTime, parseTimestampDate } from "~/timestampFormat";

const calendarDate = /^\d{4}-\d{2}-\d{2}$/;

export function cardFieldAbsoluteDate(
  value: string,
  dateFormat: Intl.DateTimeFormat,
  timestampFormat: TimestampFormat,
) {
  const date = parseTimestampDate(value);
  if (!date) return value;
  return calendarDate.test(value)
    ? dateFormat.format(date)
    : formatFullTimestamp(value, timestampFormat);
}

export function cardFieldRelativeDate(
  value: string,
  absolute: string,
  nowMs: number,
  resolve: MessageResolver = mSource,
) {
  if (calendarDate.test(value)) return absolute;
  const parts = formatRelativeTime(value, nowMs, resolve);
  if (!parts) return absolute;
  return parts.suffix === null ? resolve(msg({ context: "relative time" })`now`) : parts.value;
}

// Primer foreground tokens for the light and dark themes.
const projectColors: Readonly<Record<string, string>> = {
  GRAY: "light-dark(#59636e, #9198a1)",
  BLUE: "light-dark(#0969da, #4493f8)",
  GREEN: "light-dark(#1a7f37, #3fb950)",
  YELLOW: "light-dark(#9a6700, #d29922)",
  ORANGE: "light-dark(#bc4c00, #db6d28)",
  RED: "light-dark(#d1242f, #f85149)",
  PINK: "light-dark(#bf3989, #db61a2)",
  PURPLE: "light-dark(#8250df, #ab7df8)",
};

export const projectBoardColor = (color: string | null) =>
  color === null ? undefined : /^[a-f\d]{6}$/i.test(color) ? `#${color}` : projectColors[color];

export function projectBoardPullRequestPresentation(state: string, isDraft?: boolean) {
  switch (state.toLowerCase()) {
    case "merged":
      return PULL_REQUEST_STATE_PRESENTATION.merged;
    case "closed":
      return PULL_REQUEST_STATE_PRESENTATION.closed;
    default:
      return isDraft ? PULL_REQUEST_STATE_PRESENTATION.draft : PULL_REQUEST_STATE_PRESENTATION.open;
  }
}

export function projectBoardItemPresentation(
  item: Pick<ProjectBoardItem, "kind" | "state" | "pullRequest" | "closeReason">,
) {
  switch (item.kind) {
    case "draft":
      return {
        ...PULL_REQUEST_STATE_PRESENTATION.draft,
        Icon: CircleDashedIcon,
        label: msg`Draft issue`,
      };
    case "pr":
      return projectBoardPullRequestPresentation(item.state, item.pullRequest?.isDraft);
    case "issue": {
      const category = item.state === "open" ? "open" : "closed";
      const name =
        category === "open"
          ? msg({ context: "issue state" })`Open`
          : item.closeReason === "not-planned"
            ? msg`Closed as not planned`
            : item.closeReason === "completed"
              ? msg`Closed as completed`
              : msg({ context: "issue state" })`Closed`;
      return {
        ...issueStatePresentation({ category, name: "", closeReason: item.closeReason }),
        label: name,
      };
    }
  }
}
