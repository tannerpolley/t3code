// The fork's thread row behavior, kept out of ThreadListRow.tsx so that file stays close to upstream.
import {
  findSidebarRowToken,
  type SidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import { msg, type Msg } from "gt-i18n";
import type { ComponentProps } from "react";
import { Platform } from "nitro-ui-core";
import { Text } from "nitro-ui-renderer";

import type { MessageResolver } from "../i18n/messages.ts";
import { Icon } from "../ui/Icon.tsx";
import { Pressable } from "../ui/Pressable.tsx";

/**
 * The fork draws every card through ThreadRowLines, including the default layout: its narrow-row
 * and pull request tap-target fixes live there, not in upstream's defaultThreadCard.
 */
export const shouldForceThreadCardLines = (): boolean => true;

/** ThreadRowLines' title nudge, which it does not export; only upstream's default card reads it. */
export const TITLE_TEXT_LAYOUT =
  Platform.OS === "ios" ? ({ marginTop: -2, marginBottom: 2 } as const) : undefined;

/** The `time:compact` row layout form: the status shows as its icon only. */
export function isCompactStatus(layout: SidebarRowLayout) {
  return findSidebarRowToken(layout, "time")?.token.form === "compact";
}

const ROW_CENTER_LAYOUT = { flexDirection: "row" as const, alignItems: "center" as const };
const COMPACT_STATUS_A11Y_LAYOUT = {
  position: "absolute" as const,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
};

/** The icon-only status, or undefined when the card has none. */
export function renderCompactStatus(input: {
  readonly card: {
    readonly showsWoke: boolean;
    readonly entry?:
      | {
          readonly icon: ComponentProps<typeof Icon>["name"];
          readonly label: Msg | string;
        }
      | undefined;
  };
  readonly color: string;
  readonly opacity: number;
  readonly m: MessageResolver;
  /** Omitted for a sample in the Thread rows preview, whose status does nothing. */
  readonly onAcknowledgeWoke: (() => void) | undefined;
}) {
  const { card, color, opacity, m, onAcknowledgeWoke } = input;
  if (!card.showsWoke && card.entry === undefined) return undefined;
  return (
    <Pressable
      isUserInteractionEnabled={card.showsWoke && onAcknowledgeWoke !== undefined}
      onPress={() => {
        if (card.showsWoke) onAcknowledgeWoke?.();
      }}
      layout={ROW_CENTER_LAYOUT}
    >
      <Icon
        name={card.showsWoke ? "alarm.fill" : card.entry!.icon}
        size={13}
        color={color}
        opacity={opacity}
      />
      {/* Keyed so a change of form remounts the label instead of patching this layout. */}
      <Text key="compact" fontSize={1} color="transparent" layout={COMPACT_STATUS_A11Y_LAYOUT}>
        {card.showsWoke
          ? onAcknowledgeWoke !== undefined
            ? m(msg("Dismiss Woke notification"))
            : m(msg({ context: "thread came back from snooze" })`Woke`)
          : m(card.entry!.label)}
      </Text>
    </Pressable>
  );
}
