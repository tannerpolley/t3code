// Fork-owned Boring sidebar pieces; upstream thread list files only hook into these.
import { useAtomValue } from "@effect/atom-react";
import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import type {
  ProjectFolderDot,
  ThreadListV2Variant,
} from "@t3tools/client-runtime/state/thread-list";
import { folderCardSidebarRowLayout } from "@t3tools/client-runtime/fork/folder-card-layout";
import {
  findSidebarRowToken,
  type SidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { memo, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { projectIconColorClassNames } from "../../lib/projectIcon";
import { useServerConfigs } from "../../state/entities";
import { mobilePreferencesAtom } from "../../state/preferences";
import {
  selectedThreadRowColors,
  THREAD_LIST_V2_FOLDER_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_V2_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME,
} from "./thread-list-v2-row-appearance";
import type { ThreadListV2ListItem } from "./threadListV2";

export function useForkBoringSidebarPreferences() {
  const result = useAtomValue(mobilePreferencesAtom);
  const preferences = AsyncResult.isSuccess(result) ? result.value : null;
  return {
    customRowLayout: preferences?.boringSidebarCustomRowLayout !== false,
    sectionsEnabled:
      preferences?.boringSidebarEnabled === true &&
      preferences.boringSidebarSectionsEnabled === true,
    dynamicFolderIcons: preferences?.boringSidebarDynamicFolderIcons !== false,
  };
}

/** What a list needs so its folder threads use the card layout. Goes in the list's extraData. */
export function useForkFolderRows(rowLayout: SidebarRowLayout) {
  const { customRowLayout } = useForkBoringSidebarPreferences();
  return useMemo(() => {
    const folderRowLayout = customRowLayout ? folderCardSidebarRowLayout(rowLayout) : null;
    return {
      rowProps: (variant: ThreadListV2Variant) => ({
        rowLayout: variant === "folder" && folderRowLayout ? folderRowLayout : rowLayout,
        customFolderRowLayout: customRowLayout,
      }),
      /** Card and one-line folder rows must not recycle into each other. */
      recycleVariant: (variant: ThreadListV2Variant) =>
        variant === "folder" && customRowLayout ? "folder-card" : variant,
    };
  }, [customRowLayout, rowLayout]);
}

export function useForkProjectSections(input: {
  readonly filterScope: HomeProjectScope | null;
  readonly environmentId: EnvironmentId | null;
}) {
  const { filterScope, environmentId } = input;
  const { sectionsEnabled } = useForkBoringSidebarPreferences();
  const serverConfigs = useServerConfigs();
  // Sections are edited on web and desktop; a tap here closes one on this device only.
  const [collapseOverrides, setCollapseOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const sections = useMemo(() => {
    if (!sectionsEnabled) return null;
    const configs = [...serverConfigs].filter(
      ([id]) => environmentId === null || id === environmentId,
    );
    return {
      sectionsByEnv: new Map(
        configs.map(([id, config]) => [id, config.settings.sidebarProjectSections]),
      ),
      projectOrderByEnv: new Map(
        configs.map(([id, config]) => [id, config.settings.sidebarProjectOrder]),
      ),
      collapseOverrides,
      scoped: filterScope !== null,
    };
  }, [sectionsEnabled, serverConfigs, environmentId, collapseOverrides, filterScope]);
  return {
    sections,
    toggleSection: (rowId: string, collapsed: boolean) =>
      setCollapseOverrides((current) => new Map(current).set(rowId, !collapsed)),
  };
}

/** A project section header: the web app's name and colour, closed by tapping. */
const ProjectSectionHeader = memo(function ProjectSectionHeader(props: {
  readonly rowId: string;
  readonly name: string;
  readonly color: Parameters<typeof projectIconColorClassNames>[0] | undefined;
  readonly collapsed: boolean;
  readonly dotClassName: string | null;
  readonly dot: ProjectFolderDot | null;
  readonly pane: "screen" | "sidebar";
  readonly onToggle: (rowId: string, collapsed: boolean) => void;
}) {
  const gt = useGT();
  const sidebarPane = props.pane === "sidebar";
  const mutedTint = sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted";
  const label =
    props.dot === "attention"
      ? gt`${{ project: props.name }}, needs you`
      : props.dot === "failed"
        ? gt`${{ project: props.name }}, failed`
        : props.dot === "unread"
          ? gt`${{ project: props.name }}, done`
          : props.dot === "working"
            ? gt`${{ project: props.name }}, working`
            : props.name;
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ expanded: !props.collapsed }}
      className={cn(
        "mt-2 min-h-10 flex-row items-center gap-2",
        sidebarPane ? "pl-3 pr-3" : "pl-5 pr-5",
      )}
      onPress={() => props.onToggle(props.rowId, props.collapsed)}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <SymbolView
        name={props.collapsed ? "folder" : "folder.open"}
        size={18}
        tintColorClassName={props.color ? projectIconColorClassNames(props.color).tint : mutedTint}
        type="monochrome"
      />
      <Text
        className={cn(
          "min-w-0 flex-1 text-base font-t3-bold",
          sidebarPane ? "text-drawer-foreground" : "text-foreground",
        )}
        numberOfLines={1}
      >
        {props.name}
      </Text>
      {props.dotClassName ? (
        <View className={cn("h-1.5 w-1.5 rounded-full", props.dotClassName)} />
      ) : null}
      <SymbolView
        name="chevron.down"
        size={12}
        tintColorClassName={mutedTint}
        type="monochrome"
        style={{ transform: [{ rotate: props.collapsed ? "-90deg" : "0deg" }] }}
      />
    </Pressable>
  );
});

/** The header for a folder list item that is a project section. */
export function renderForkProjectSectionRow(
  item: Extract<ThreadListV2ListItem, { readonly type: "v2-project-folder" }>,
  input: {
    readonly pane: "screen" | "sidebar";
    readonly onToggleSection: (rowId: string, collapsed: boolean) => void;
  },
  dotClassNames: Readonly<Record<ProjectFolderDot, string>>,
) {
  return (
    <ProjectSectionHeader
      rowId={item.folderKey}
      name={item.section!.name}
      color={item.section!.color}
      collapsed={item.collapsed}
      dot={item.dot}
      dotClassName={item.dot ? dotClassNames[item.dot] : null}
      pane={input.pane}
      onToggle={input.onToggleSection}
    />
  );
}

export function isCompactStatusLayout(layout: SidebarRowLayout): boolean {
  return findSidebarRowToken(layout, "time")?.token.form === "compact";
}

/** `time:compact`: the status icon alone, labelled for screen readers. */
export function ForkCompactThreadRowStatus(props: {
  readonly selected: boolean;
  readonly value:
    | { readonly kind: "woke"; readonly onDismiss: () => void }
    | {
        readonly kind: "run";
        readonly label: {
          readonly label: Parameters<ReturnType<typeof useMessages>>[0] | null;
          readonly icon: ComponentProps<typeof SymbolView>["name"];
          readonly iconTintClassName: string;
        };
      };
}) {
  const gt = useGT();
  const m = useMessages();
  const { selected, value } = props;
  if (value.kind === "woke") {
    return (
      <Pressable
        className="-m-2.5 flex-row items-center gap-1 p-2.5"
        accessibilityRole="button"
        accessibilityLabel={gt`Dismiss Woke notification`}
        onPress={value.onDismiss}
        onLongPress={() => undefined}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <SymbolView
          name="alarm.fill"
          size={13}
          tintColorClassName={
            selected ? selectedThreadRowColors.iconTintClassName : "accent-adaptive-sky-600-400"
          }
          type="monochrome"
          weight="semibold"
        />
      </Pressable>
    );
  }
  const { label } = value;
  return (
    <View
      className="flex-row items-center gap-1"
      accessibilityLabel={label.label === null ? undefined : m(label.label)}
    >
      <SymbolView
        name={label.icon}
        size={13}
        tintColorClassName={
          selected ? selectedThreadRowColors.iconTintClassName : label.iconTintClassName
        }
        type="monochrome"
        weight="semibold"
      />
    </View>
  );
}

export function ForkPendingStatus(props: {
  readonly compact: boolean;
  readonly label: string;
  readonly tone: { readonly time: string; readonly icon: string };
}) {
  if (!props.compact) {
    return <Text className={cn("text-xs", props.tone.time)}>{props.label}</Text>;
  }
  return (
    <View accessible accessibilityLabel={props.label} className="flex-row items-center">
      <SymbolView
        name="clock"
        size={12}
        tintColorClassName={props.tone.icon}
        type="monochrome"
        weight="semibold"
      />
    </View>
  );
}

/** Cards, outlines, and folder threads using the Thread rows layout. */
export function isForkCardLayout(
  variant: ThreadListV2Variant,
  outline: unknown,
  customFolderRowLayout: boolean | undefined,
): boolean {
  return (
    variant === "card" || Boolean(outline) || (variant === "folder" && !!customFolderRowLayout)
  );
}

export function forkSidebarCardContent(inFolder: boolean, content: ReactNode) {
  if (!inFolder) return content;
  return (
    <View className={cn("py-2", THREAD_LIST_V2_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME)}>
      {content}
    </View>
  );
}

export function forkCardContentClassName(inFolder: boolean) {
  return inFolder
    ? cn("py-2", THREAD_LIST_V2_FOLDER_ROW_CONTENT_CLASS_NAME)
    : THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME;
}

export function forkCardDividerClassName(inFolder: boolean) {
  return cn("h-px bg-border-subtle", inFolder ? "ml-[45px]" : "ml-5");
}
