import { closestCenter, type CollisionDetection, type Modifier } from "@dnd-kit/core";
import { arrayMove, type SortingStrategy } from "@dnd-kit/sortable";
import {
  folderProjectIds,
  moveProjectsToSection,
  reorderProjectsInSection,
  reorderSections,
  type ProjectSectionRow,
  type SidebarProjectLayout,
} from "@t3tools/client-runtime/state/sidebar-project-sections";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import {
  resolveSidebarDropTarget,
  sidebarListItemId,
  sidebarMarkerId,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
} from "./Sidebar.logic";

const stationary = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
const hidden = { ...stationary, scaleY: 0 };
type ThreadItem = Extract<SidebarListItem, { kind: "thread" }>;
type Layout = Parameters<SortingStrategy>[0];
const isShelfHeader = (item: SidebarListItem | undefined) =>
  item?.kind === "marker" &&
  (item.marker === "working-header" ||
    item.marker === "snoozed-header" ||
    item.marker === "settled-header");

export function restrictBelowSidebarLabel(
  { transform, containerNodeRect, draggingNodeRect }: Parameters<Modifier>[0],
  offset: number,
) {
  if (!containerNodeRect || !draggingNodeRect) return transform;
  const minimumY = containerNodeRect.top + offset - draggingNodeRect.top;
  return transform.y < minimumY ? { ...transform, y: minimumY } : transform;
}

/**
 * Collisions for dragging a project folder or section header. Everything but its targets is
 * left out before measuring, so a thread row or shelf marker can never swallow the drop.
 */
export function createSidebarLayoutCollisionDetection(
  isTarget: (id: string) => boolean,
): CollisionDetection {
  return (args) =>
    closestCenter({
      ...args,
      droppableContainers: args.droppableContainers.filter(
        ({ id }) => id === args.active.id || isTarget(String(id)),
      ),
    }).slice(0, 1);
}

export interface SidebarProjectSectionDrop {
  readonly environmentId: EnvironmentId;
  /** Where the line shows against the target, or "into" a section header. */
  readonly edge: "before" | "after" | "into";
  readonly edit: (layout: SidebarProjectLayout) => SidebarProjectLayout;
}

/**
 * Drops between the boring sidebar's folder and section headers, by tree row id. Projects drop
 * on a folder or section header, sections on another header, all within one environment.
 */
export function createSidebarProjectSectionDrag<
  F extends { readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef> },
>(input: {
  rows: ReadonlyArray<ProjectSectionRow<F>>;
  writable: ReadonlySet<EnvironmentId>;
  /** Only some projects are listed, so ordering the unsectioned ones would lift them. */
  scoped: boolean;
  folderRowId: (folder: F) => string;
}) {
  type List = { environmentId: EnvironmentId; sectionId: string | null; folders: F[] };
  const lists = new Map<string, List>();
  const folders = new Map<string, { list: List; folder: F }>();
  const sections = new Map<string, Extract<ProjectSectionRow<F>, { kind: "section" }>>();
  for (const row of input.rows) {
    if (row.environmentId === null || !input.writable.has(row.environmentId)) continue;
    if (row.kind === "section") {
      sections.set(row.id, row);
      continue;
    }
    const key = `${row.environmentId}:${row.sectionId ?? ""}`;
    const list = lists.get(key) ?? {
      environmentId: row.environmentId,
      sectionId: row.sectionId,
      folders: [],
    };
    lists.set(key, list);
    list.folders.push(row.folder);
    folders.set(input.folderRowId(row.folder), { list, folder: row.folder });
  }
  const sectionsIn = (environmentId: EnvironmentId) =>
    [...sections.values()].filter((row) => row.environmentId === environmentId);
  const idsOf = (list: ReadonlyArray<F>, environmentId: EnvironmentId) =>
    list.flatMap((folder) => folderProjectIds(folder, environmentId));

  const drop = (activeId: string, overId: string): SidebarProjectSectionDrop | null => {
    if (activeId === overId) return null;
    const overSection = sections.get(overId);
    const activeSection = sections.get(activeId);
    if (activeSection) {
      const { environmentId } = activeSection;
      if (overSection?.environmentId !== environmentId) return null;
      const ids = sectionsIn(environmentId).map((row) => row.section.id);
      const from = ids.indexOf(activeSection.section.id);
      const to = ids.indexOf(overSection.section.id);
      return {
        environmentId,
        edge: from < to ? "after" : "before",
        edit: (layout) => reorderSections(layout, arrayMove(ids, from, to)),
      };
    }
    const source = folders.get(activeId);
    if (!source) return null;
    const { environmentId } = source.list;
    const projectIds = idsOf([source.folder], environmentId);
    if (overSection) {
      const sectionId = overSection.section.id;
      return overSection.environmentId === environmentId && sectionId !== source.list.sectionId
        ? {
            environmentId,
            edge: "into",
            edit: (layout) => moveProjectsToSection(layout, projectIds, sectionId),
          }
        : null;
    }
    const target = folders.get(overId);
    if (target?.list.environmentId !== environmentId) return null;
    const { sectionId, folders: siblings } = target.list;
    const ordersTarget = sectionId !== null || !input.scoped;
    const to = siblings.indexOf(target.folder);
    if (target.list === source.list) {
      if (!ordersTarget) return null;
      const from = siblings.indexOf(source.folder);
      const ordered = idsOf(arrayMove(siblings, from, to), environmentId);
      return {
        environmentId,
        edge: from < to ? "after" : "before",
        edit: (layout) => reorderProjectsInSection(layout, sectionId, ordered),
      };
    }
    // shortcut: a project from another list lands before the target, so the end of the
    // unsectioned list takes a second drag; split the row in halves if that grates.
    const ordered = ordersTarget
      ? idsOf(siblings.toSpliced(to, 0, source.folder), environmentId)
      : undefined;
    return {
      environmentId,
      edge: "before",
      edit: (layout) => moveProjectsToSection(layout, projectIds, sectionId, ordered),
    };
  };

  return {
    drop,
    has: (id: string) => folders.has(id) || sections.has(id),
    canDragFolder: (id: string) => {
      const list = folders.get(id)?.list;
      return (
        list !== undefined && (list.folders.length > 1 || sectionsIn(list.environmentId).length > 0)
      );
    },
    canDragSection: (id: string) => {
      const row = sections.get(id);
      return row !== undefined && sectionsIn(row.environmentId).length > 1;
    },
  };
}

export function createSidebarCollisionDetection(
  isValidTarget: (id: string) => boolean,
  options: {
    items?: readonly SidebarListItem[];
    activationY?: number | null;
  } = {},
): CollisionDetection {
  const validity = new Map<string, boolean>();
  const { items, activationY } = options;
  const dividerId = sidebarMarkerId("pinned-divider");
  const divider = items?.findIndex((item) => sidebarListItemId(item) === dividerId) ?? -1;
  const shelf = items?.findIndex(isShelfHeader) ?? -1;
  const shelfId = items && shelf >= 0 ? sidebarListItemId(items[shelf]!) : null;
  let previousY = activationY;
  let previousTop: number | undefined;
  let section: "pinned" | "active" | undefined;
  return (args) => {
    const { active, pointerCoordinates: pointer, droppableRects: rects, collisionRect } = args;
    const source = items?.find((item) => item.kind === "thread" && item.key === active.id);
    const boundary = args.droppableContainers
      .find((container) => container.id === dividerId)
      ?.node.current?.querySelector(".sidebar-drag-boundary-label")
      ?.getBoundingClientRect();
    let nearest: string | number | undefined;
    if (items && pointer && boundary && source?.kind === "thread" && divider >= 0) {
      section ??= source.section === "pinned" ? "pinned" : "active";
      // Scroll moves the pointer through the list too. Opening a gap moves only the label.
      const top = rects.get(sidebarMarkerId("pinned-header"))?.top ?? 0;
      const delta = pointer.y - (previousY ?? pointer.y) - (top - (previousTop ?? top));
      previousY = pointer.y;
      previousTop = top;
      if (delta < 0 && pointer.y <= boundary.bottom) section = "pinned";
      else if (delta > 0 && pointer.y >= boundary.top) section = "active";

      const shelfTop =
        shelfId === null
          ? undefined
          : args.droppableContainers
              .find((container) => container.id === shelfId)
              ?.node.current?.getBoundingClientRect().top;
      // The divider itself is a slot on the far side of the source.
      const firstActive = divider + (source.section === "pinned" ? 0 : 1);
      const from = section === "pinned" ? 0 : firstActive;
      const fromShelf = source.section === "settled" || source.section === "snoozed";
      const to = section === "pinned" ? firstActive : shelf + (fromShelf ? 1 : 0);
      if (section === "pinned" || (shelfTop !== undefined && pointer.y < shelfTop)) {
        const y = collisionRect.top + collisionRect.height / 2;
        let distance = Infinity;
        for (let i = from; i < to; i++) {
          const id = sidebarListItemId(items[i]!);
          const rect = rects.get(id);
          if (!rect) continue;
          const next = Math.abs(rect.top + rect.height / 2 - y);
          if (next > distance) break;
          nearest = id;
          distance = next;
        }
      }
    }
    nearest ??= closestCenter(args)[0]?.id;
    if (nearest === undefined) return [];
    if (nearest === active.id) return [{ id: nearest }];
    const id = String(nearest);
    const valid = validity.get(id) ?? isValidTarget(id);
    validity.set(id, valid);
    return [{ id: valid ? nearest : active.id }];
  };
}

export function createSidebarSortingStrategy(input: {
  items: readonly SidebarListItem[];
  enabled?: boolean;
  settledOrder: readonly string[];
  settledExpanded: boolean;
  settledVisibleCount?: number;
  routeThreadKey?: string | null;
  snoozedThreadCount?: number;
  cardHeight?: number;
  slimHeight?: number;
}): SortingStrategy {
  if (input.enabled === false) return () => stationary;
  const { items } = input;
  const indices = new Map(items.map((item, index) => [sidebarListItemId(item), index]));
  let previous: Pick<Layout, "rects" | "activeIndex" | "overIndex"> | undefined;
  let transforms: ReturnType<SortingStrategy>[] = [];

  function project({ rects, activeIndex, overIndex }: Layout) {
    const active = items[activeIndex];
    const over = items[overIndex] ?? active;
    if (active?.kind !== "thread" || !over || !rects[0]) return [];
    const target = resolveSidebarDropTarget(items, active.key, sidebarListItemId(over));
    if (!target) return [];
    const groups: Record<SidebarSection, ThreadItem[]> = {
      pinned: [],
      active: [],
      working: [],
      snoozed: [],
      settled: [],
    };
    let cardHeight = input.cardHeight;
    let slimHeight = input.slimHeight;
    let headerScale: number | undefined;
    for (const [index, item] of items.entries()) {
      if (item.kind === "marker") {
        if (isShelfHeader(item)) {
          const height = rects[index]?.height;
          if (height) headerScale ??= height / 32;
        }
        continue;
      }
      if (item.section === "pinned" || item.section === "active" || item.section === "working")
        cardHeight ??= rects[index]?.height;
      else slimHeight ??= rects[index]?.height;
      if (item.key !== active.key) groups[item.section].push(item);
    }
    const scale =
      slimHeight !== undefined ? slimHeight / 36 : (headerScale ?? (cardHeight ?? 82) / 82);
    cardHeight ??= 82 * scale;
    slimHeight ??= 36 * scale;
    const group = groups[target.section];
    const order =
      target.section === "pinned"
        ? target.pinnedOrder
        : target.section === "settled"
          ? input.settledOrder
          : target.activeOrder;
    const ranks = new Map(order.map((key, index) => [key, index]));
    const rank = ranks.get(active.key) ?? Number.POSITIVE_INFINITY;
    const index = group.findIndex(
      (item) => (ranks.get(item.key) ?? Number.POSITIVE_INFINITY) > rank,
    );
    group.splice(index < 0 ? group.length : index, 0, { ...active, section: target.section });
    const settledOrder = (
      input.settledOrder.length > 0 ? input.settledOrder : groups.settled.map((item) => item.key)
    ).filter((key) => key !== active.key || target.section === "settled");
    const visible = input.settledExpanded
      ? settledOrder.slice(0, input.settledVisibleCount ?? settledOrder.length)
      : [];
    const routeKey = input.routeThreadKey;
    if (routeKey && settledOrder.includes(routeKey) && !visible.includes(routeKey)) {
      visible.push(routeKey);
    }
    groups.settled = visible.map((key) => ({ kind: "thread", key, section: "settled" }));
    const projected: SidebarListItem[] = [];
    const marker = (name: SidebarListMarker) => projected.push({ kind: "marker", marker: name });
    const section = (name: "active" | "settled") => {
      if (groups[name].length > 0) projected.push(...groups[name]);
      else marker(`${name}-placeholder`);
    };
    marker("pinned-header");
    projected.push(...groups.pinned);
    marker("pinned-divider");
    section("active");
    if (items.some((item) => item.kind === "marker" && item.marker === "working-header")) {
      marker("working-header");
      projected.push(...groups.working);
    }
    if (
      groups.snoozed.length > 0 ||
      ((active.section !== "snoozed" || (input.snoozedThreadCount ?? 0) > 1) &&
        items.some((item) => item.kind === "marker" && item.marker === "snoozed-header"))
    ) {
      marker("snoozed-header");
      projected.push(...groups.snoozed);
    }
    marker("settled-header");
    section("settled");
    const heights = projected.map((item) => {
      const index = indices.get(sidebarListItemId(item));
      const rect = index === undefined ? undefined : rects[index];
      const fallback =
        item.kind === "thread" &&
        (item.section === "pinned" || item.section === "active" || item.section === "working")
          ? cardHeight
          : slimHeight;
      const moved =
        item.kind === "thread" && item.key === active.key && active.section !== item.section;
      if (
        item.kind === "marker" &&
        (item.marker === "pinned-header" || item.marker === "pinned-divider")
      ) {
        // Each boundary cancels the list's 1px gap with a negative margin.
        return (rect?.height ?? 0) - 1;
      }
      return item.kind === "marker" && item.marker.endsWith("placeholder")
        ? slimHeight
        : moved
          ? fallback
          : (rect?.height ?? fallback);
    });
    const firstShelf = items.findIndex(isShelfHeader);
    const shelfRect = rects[firstShelf];
    const beforeShelf = rects[firstShelf - 1];
    const lastRect = rects.at(-1);
    let shelfSpace =
      shelfRect && beforeShelf && lastRect && shelfRect.top > beforeShelf.bottom + 1
        ? Math.max(
            0,
            lastRect.bottom - rects[0].top - heights.reduce((sum, height) => sum + height + 1, -1),
          )
        : 0;
    const result = items.map(() => hidden);
    let top = rects[0].top;
    for (const [projectedIndex, item] of projected.entries()) {
      if (isShelfHeader(item)) {
        top += shelfSpace;
        shelfSpace = 0;
      }
      const index = indices.get(sidebarListItemId(item));
      const rect = index === undefined ? undefined : rects[index];
      if (index !== undefined && rect) result[index] = { ...stationary, y: top - rect.top };
      top += heights[projectedIndex]! + 1;
    }
    result[activeIndex] = stationary;
    return result;
  }

  return (args) => {
    if (
      previous?.rects !== args.rects ||
      previous.activeIndex !== args.activeIndex ||
      previous.overIndex !== args.overIndex
    ) {
      previous = args;
      transforms = project(args);
    }
    return transforms[args.index] ?? stationary;
  };
}
