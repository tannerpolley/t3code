import { useGT } from "gt-react";
import { EyeOffIcon } from "lucide-react";
import { Button } from "../../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../../components/ui/menu";

export function HiddenSidebarItems(props: {
  readonly items: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly environmentLabel?: string;
    readonly disabled: boolean;
    readonly unhide: () => void;
  }>;
}) {
  const gt = useGT();
  if (props.items.length === 0) return null;
  return (
    <Menu>
      <MenuTrigger render={<Button size="sm" variant="ghost-muted" />}>
        <EyeOffIcon aria-hidden />
        {gt("Hidden ({count})", { count: props.items.length })}
      </MenuTrigger>
      <MenuPopup side="top" align="start">
        {props.items.map((item) => (
          <MenuItem key={item.id} disabled={item.disabled} onClick={item.unhide}>
            {gt("Unhide {name}", { name: item.label })}
            {item.environmentLabel ? (
              <span className="text-muted-foreground">{item.environmentLabel}</span>
            ) : null}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
