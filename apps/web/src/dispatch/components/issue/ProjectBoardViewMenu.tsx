import { T, useGT } from "gt-react";
import {
  ArrowDownUpIcon,
  Columns3Icon,
  FilterIcon,
  ListIcon,
  Rows3Icon,
  Settings2Icon,
  SigmaIcon,
} from "lucide-react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";

import type { BoardView, ViewOverrides } from "./projectBoardView";

type Field = { id: string; name: string; type?: string; groupable?: boolean };

function Submenu({
  label,
  value,
  Icon,
  children,
}: {
  label: string;
  value: string;
  Icon: typeof ListIcon;
  children: React.ReactNode;
}) {
  return (
    <MenuSub>
      <MenuSubTrigger>
        <Icon aria-hidden />
        <span className="shrink-0">{label}</span>
        <span className="ms-auto max-w-36 truncate text-muted-foreground">{value}</span>
      </MenuSubTrigger>
      <MenuSubPopup
        collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
        sideOffset={2}
      >
        {children}
      </MenuSubPopup>
    </MenuSub>
  );
}

export function ProjectBoardViewMenu({
  builtInFields,
  projectFields,
  view,
  hasOverrides,
  onChange,
  onReset,
}: {
  builtInFields: readonly Field[];
  projectFields: readonly Field[];
  view: BoardView;
  hasOverrides: boolean;
  onChange: (patch: ViewOverrides) => void;
  onReset: () => void;
}) {
  const gt = useGT();
  const fields = [...builtInFields, ...projectFields];
  const none = gt("None");
  const vertical = gt("Vertical", { $context: "Project board layout" });
  const horizontal = gt("Horizontal", { $context: "Project board layout" });
  const nameOf = (key: string | null) => fields.find(({ id }) => id === key)?.name ?? none;
  const sumFields = projectFields.filter(({ type }) => type === "NUMBER");
  const chooseGroup = (key: "columnBy" | "swimlanes" | "sliceBy", excluded?: string | null) => (
    <MenuRadioGroup value={view[key] ?? ""} onValueChange={(id) => onChange({ [key]: id || null })}>
      <MenuRadioItem value="">{none}</MenuRadioItem>
      {fields
        .filter(({ id, groupable }) => id !== excluded && (groupable || id === view[key]))
        .map(({ id, name }) => (
          <MenuRadioItem key={id} value={id}>
            {name}
          </MenuRadioItem>
        ))}
    </MenuRadioGroup>
  );
  const fieldCheckbox = ({ id, name }: Field) => (
    <MenuCheckboxItem
      key={id}
      checked={id === "title" || view.fields.includes(id)}
      disabled={id === "title"}
      closeOnClick={false}
      onCheckedChange={(checked) =>
        onChange({
          fields: checked ? [...view.fields, id] : view.fields.filter((key) => key !== id),
        })
      }
    >
      {name}
    </MenuCheckboxItem>
  );
  return (
    <Menu>
      <MenuTrigger render={<Button size="sm" variant="outline" />}>
        <Settings2Icon aria-hidden />
        <T context="Project board settings menu">View</T>
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuCheckboxItem
          checked={view.showThreadIndicators}
          closeOnClick={false}
          onCheckedChange={(showThreadIndicators) => onChange({ showThreadIndicators })}
        >
          <T>Show thread indicators</T>
        </MenuCheckboxItem>
        <Submenu
          label={gt("Layout", { $context: "Project board layout" })}
          value={view.layout === "horizontal" ? horizontal : vertical}
          Icon={view.layout === "horizontal" ? Columns3Icon : Rows3Icon}
        >
          <MenuRadioGroup
            value={view.layout}
            onValueChange={(layout) => {
              if (layout === "horizontal" || layout === "vertical") onChange({ layout });
            }}
          >
            <MenuRadioItem value="vertical" closeOnClick>
              {vertical}
            </MenuRadioItem>
            <MenuRadioItem value="horizontal" closeOnClick>
              {horizontal}
            </MenuRadioItem>
          </MenuRadioGroup>
        </Submenu>
        <Submenu
          label={gt("Fields")}
          value={["title", ...view.fields.filter((id) => id !== "title")].map(nameOf).join(", ")}
          Icon={ListIcon}
        >
          <MenuGroup>{builtInFields.map(fieldCheckbox)}</MenuGroup>
          {projectFields.length > 0 && (
            <MenuGroup>
              <MenuGroupLabel>
                <T>Project fields</T>
              </MenuGroupLabel>
              {projectFields.map(fieldCheckbox)}
            </MenuGroup>
          )}
        </Submenu>
        <Submenu label={gt("Column by")} value={nameOf(view.columnBy)} Icon={Columns3Icon}>
          {chooseGroup("columnBy", view.swimlanes)}
        </Submenu>
        <Submenu label={gt("Swimlanes")} value={nameOf(view.swimlanes)} Icon={Rows3Icon}>
          {chooseGroup("swimlanes", view.columnBy)}
        </Submenu>
        <Submenu
          label={gt("Sort by")}
          value={
            view.sortBy
              .map(({ field, descending }) => `${descending ? "↓" : "↑"} ${nameOf(field)}`)
              .join(", ") || gt("Project order")
          }
          Icon={ArrowDownUpIcon}
        >
          <MenuItem disabled={view.sortBy.length === 0} onClick={() => onChange({ sortBy: [] })}>
            <T>Project order</T>
          </MenuItem>
          <MenuSeparator />
          {fields.map(({ id, name }) => {
            const selected = view.sortBy.find(({ field }) => field === id);
            return (
              <Submenu
                key={id}
                label={name}
                value={selected ? (selected.descending ? gt("Descending") : gt("Ascending")) : ""}
                Icon={ArrowDownUpIcon}
              >
                <MenuRadioGroup
                  value={selected ? (selected.descending ? "desc" : "asc") : ""}
                  onValueChange={(direction) => {
                    const sort = { field: id, descending: direction === "desc" };
                    onChange({
                      sortBy: !direction
                        ? view.sortBy.filter(({ field }) => field !== id)
                        : selected
                          ? view.sortBy.map((entry) => (entry.field === id ? sort : entry))
                          : [...view.sortBy, sort],
                    });
                  }}
                >
                  <MenuRadioItem value="">{none}</MenuRadioItem>
                  <MenuRadioItem value="asc">
                    <T>Ascending</T>
                  </MenuRadioItem>
                  <MenuRadioItem value="desc">
                    <T>Descending</T>
                  </MenuRadioItem>
                </MenuRadioGroup>
              </Submenu>
            );
          })}
        </Submenu>
        <Submenu
          label={gt("Field sum")}
          value={
            [
              ...(view.showCount ? [gt("Count", { $context: "Project board field summary" })] : []),
              ...sumFields.filter(({ id }) => view.fieldSum.includes(id)).map(({ name }) => name),
            ].join(", ") || none
          }
          Icon={SigmaIcon}
        >
          <MenuCheckboxItem
            checked={view.showCount}
            closeOnClick={false}
            onCheckedChange={(showCount) => onChange({ showCount })}
          >
            {gt("Count", { $context: "Project board field summary" })}
          </MenuCheckboxItem>
          {sumFields.length === 0 && (
            <MenuItem disabled>
              <T>No number fields</T>
            </MenuItem>
          )}
          {sumFields.map(({ id, name }) => (
            <MenuCheckboxItem
              key={id}
              checked={view.fieldSum.includes(id)}
              closeOnClick={false}
              onCheckedChange={(checked) =>
                onChange({
                  fieldSum: checked
                    ? [...view.fieldSum, id]
                    : view.fieldSum.filter((key) => key !== id),
                })
              }
            >
              {name}
            </MenuCheckboxItem>
          ))}
        </Submenu>
        <Submenu label={gt("Slice by")} value={nameOf(view.sliceBy)} Icon={FilterIcon}>
          {chooseGroup("sliceBy")}
        </Submenu>
        <MenuSeparator />
        <MenuItem disabled={!hasOverrides} onClick={onReset}>
          <T>Reset to view</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
