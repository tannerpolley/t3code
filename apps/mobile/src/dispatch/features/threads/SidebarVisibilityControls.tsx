import { useGT } from "gt-react-native";
import { Pressable, Text, View } from "react-native";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { Menu } from "../../../components/ui/Menu";
import type { useSidebarVisibility } from "../../state/sidebarVisibility";

export function SidebarVisibilityControls({
  hiddenItems,
  hideableItems,
  showHidden,
}: ReturnType<typeof useSidebarVisibility>) {
  const gt = useGT();
  const canShowHidden = hiddenItems.some((item) => item.writable);
  if (hiddenItems.length === 0 && hideableItems.length === 0) return null;
  const hiddenLabel = gt("Hidden ({count})", { count: hiddenItems.length });
  const optionsLabel = gt("Sidebar options");
  const labelFor = (item: {
    readonly label: string;
    readonly environmentLabel?: string | undefined;
  }) =>
    item.environmentLabel
      ? gt("{name} on {environment}", { name: item.label, environment: item.environmentLabel })
      : item.label;
  return (
    <View className="flex-row items-center justify-between px-4 py-2">
      {hiddenItems.length > 0 ? (
        <Menu
          title={hiddenLabel}
          actions={hiddenItems.map((item) => ({
            id: item.id,
            title: gt("Unhide {name}", { name: labelFor(item) }),
            attributes: { disabled: !item.writable },
          }))}
          onPressAction={({ nativeEvent }) =>
            hiddenItems.find((item) => item.id === nativeEvent.event)?.run()
          }
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={hiddenLabel}
            className="flex-row items-center gap-2 py-2"
          >
            <SymbolView name="eye.slash" size={15} tintColorClassName="accent-icon-muted" />
            <Text className="text-sm text-muted-foreground">{hiddenLabel}</Text>
          </Pressable>
        </Menu>
      ) : (
        <View />
      )}
      {canShowHidden || hideableItems.length > 0 ? (
        <Menu
          title={optionsLabel}
          actions={[
            ...(canShowHidden ? [{ id: "show-hidden", title: gt("Show hidden") }] : []),
            ...hideableItems.map((item) => ({
              id: `menu:${item.id}`,
              title: labelFor(item),
              subactions: [{ id: item.id, title: gt("Hide") }],
            })),
          ]}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "show-hidden") showHidden();
            else hideableItems.find((item) => item.id === nativeEvent.event)?.run();
          }}
        >
          <Pressable accessibilityRole="button" accessibilityLabel={optionsLabel} className="p-2">
            <SymbolView name="ellipsis" size={18} tintColorClassName="accent-icon-muted" />
          </Pressable>
        </Menu>
      ) : null}
    </View>
  );
}
