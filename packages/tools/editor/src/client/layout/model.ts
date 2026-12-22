/** Where panels can be. The canvas is always in the middle. */
export type Side = "left" | "right" | "bottom";

export const SIDES: readonly Side[] = ["left", "right", "bottom"];

/** Panels in the same place, as tabs. */
export interface Group {
  readonly panels: readonly string[];
  /** Its part of the region, compared with the other groups. */
  readonly share: number;
}

export interface Region {
  /** Width, or height for the bottom. */
  readonly size: number;
  /** It has this size in every window, e.g. because the user gave it one. */
  readonly sized?: true;
  /**
   * `open`: there whenever it has something to show. `auto`: only while one of its tools fits what is selected.
   * `edge`: folded to a strip. From one at the sides, a panel opens above the canvas.
   */
  readonly mode: "open" | "auto" | "edge";
  /** Below each other at the sides, next to each other at the bottom. */
  readonly groups: readonly Group[];
}

/** What the user has arranged. What is on the screen also depends on the selection and the window: `arrange`. */
export interface Layout {
  readonly regions: Readonly<Record<Side, Region>>;
  /** They only come back when the user opens them. */
  readonly closed: readonly string[];
  /** Tools that stay, whatever is selected. */
  readonly pinned: readonly string[];
}

/** What a layout has to know about a panel. */
export interface PanelPlace {
  readonly id: string;
  readonly area: Side;
  /** It is a tool for something, and only there while that is selected. */
  readonly isTool: boolean;
}

/** Where a dragged panel goes. `group` counts within the region as it is stored. */
export type Target =
  | { readonly side: Side; readonly group: number; readonly as: "tab"; readonly before?: string }
  | { readonly side: Side; readonly group: number; readonly as: "before" | "after" }
  | { readonly side: Side; readonly as: "new" };

/** The canvas never gets smaller than this, as long as there is something to fold. */
export const CANVAS = { width: 480, height: 320 };
// The compact transport needs 390px between the panel gaps.
export const PLAY_CANVAS_WIDTH = 390 + 16;
export const LIMITS = { left: [220, 560], right: [240, 640], bottom: [140, 700] } as const;
export const DEFAULT_PANE_SIZES: Readonly<Record<Side, number>> = {
  left: 256,
  right: 288,
  bottom: 260,
};
/** What the bottom takes of the height until the user gives it a size. */
const BOTTOM_PART = 0.3;

const withRegion = (layout: Layout, side: Side, change: Partial<Region>): Layout => ({
  ...layout,
  regions: { ...layout.regions, [side]: { ...layout.regions[side], ...change } },
});

const without = (list: readonly string[], id: string) => list.filter((other) => other !== id);

/** Puts panels that the layout does not know, e.g. of a new plugin, where they want to be. */
export function complete(layout: Layout, panels: readonly PanelPlace[]): Layout {
  const known = new Set(SIDES.flatMap((s) => layout.regions[s].groups.flatMap((g) => g.panels)));
  let next = layout;
  for (const { id, area } of panels) {
    if (known.has(id)) continue;
    const [first, ...others] = next.regions[area].groups;
    const group = first ? { ...first, panels: [...first.panels, id] } : { panels: [id], share: 1 };
    next = withRegion(next, area, { groups: [group, ...others] });
  }
  return next;
}

export function sideOf(layout: Layout, id: string): Side | undefined {
  return SIDES.find((side) => layout.regions[side].groups.some((g) => g.panels.includes(id)));
}

export function move(layout: Layout, id: string, target: Target): Layout {
  const { side } = target;
  const regions = Object.fromEntries(
    SIDES.map((name) => {
      const region = layout.regions[name];
      const groups: (Group | null)[] = region.groups.map((group, index) => {
        const isTarget = name === side && "group" in target && target.group === index;
        const panels = without(group.panels, id);
        if (isTarget && target.as === "tab") {
          if (target.before === id && group.panels.includes(id)) return group;
          const at = target.before === undefined ? -1 : panels.indexOf(target.before);
          const next =
            at === -1 ? [...panels, id] : [...panels.slice(0, at), id, ...panels.slice(at)];
          return { ...group, panels: next };
        }
        return panels.length === 0 ? null : { ...group, panels };
      });
      const added: Group = { panels: [id], share: 1 };
      if (name === side) {
        if (target.as === "new") groups.push(added);
        else if (target.as !== "tab") {
          groups.splice(target.group + Number(target.as === "after"), 0, added);
        }
      }
      return [name, { ...region, groups: groups.filter((group) => group !== null) }];
    }),
  ) as unknown as Layout["regions"];
  return unfold({ ...layout, regions, closed: without(layout.closed, id) }, side);
}

export function resize(layout: Layout, side: Side, size: number): Layout {
  const [min, max] = LIMITS[side];
  const within = Math.min(max, Math.max(min, Math.round(size)));
  return withRegion(layout, side, { size: within, sized: true });
}

/** Two groups of a region divide the space they have together: `part` is what the second one gets. */
export interface Split {
  readonly side: Side;
  readonly first: number;
  readonly second: number;
  readonly part: number;
}

export function split(layout: Layout, { side, first, second, part }: Split): Layout {
  const { groups } = layout.regions[side];
  const both = (groups[first]?.share ?? 0) + (groups[second]?.share ?? 0);
  const shares = new Map([
    [first, both * (1 - part)],
    [second, both * part],
  ]);
  return withRegion(layout, side, {
    groups: groups.map((group, index) => ({ ...group, share: shares.get(index) ?? group.share })),
  });
}

/**
 * Folds a region to its edge. While it shows a tool because of the selection, that tool stops opening it: the user does
 * not want to see it. Otherwise the next tool opens it again.
 */
export const fold = (layout: Layout, side: Side, hasTool: boolean): Layout =>
  withRegion(layout, side, { mode: hasTool ? "edge" : "auto" });

export const unfold = (layout: Layout, side: Side): Layout =>
  withRegion(layout, side, { mode: "open" });

export function close(layout: Layout, id: string): Layout {
  return {
    ...layout,
    closed: [...without(layout.closed, id), id],
    pinned: without(layout.pinned, id),
  };
}

export const reopen = (layout: Layout, id: string): Layout =>
  layout.closed.includes(id) ? { ...layout, closed: without(layout.closed, id) } : layout;

export const pin = (layout: Layout, id: string, pinned: boolean): Layout => ({
  ...layout,
  pinned: pinned ? [...without(layout.pinned, id), id] : without(layout.pinned, id),
});

const sameStrings = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

const sameRegion = (a: Region, b: Region) =>
  a.size === b.size &&
  a.sized === b.sized &&
  a.mode === b.mode &&
  a.groups.length === b.groups.length &&
  a.groups.every((group, index) => {
    const other = b.groups[index];
    return (
      other !== undefined && group.share === other.share && sameStrings(group.panels, other.panels)
    );
  });

/** Whether two layouts produce the exact same stored structure. */
export function sameLayout(a: Layout, b: Layout): boolean {
  if (a === b) return true;
  return (
    sameStrings(a.closed, b.closed) &&
    sameStrings(a.pinned, b.pinned) &&
    SIDES.every((side) => sameRegion(a.regions[side], b.regions[side]))
  );
}

/** One group as it is on the screen. */
export interface ShownGroup {
  /** In the stored region. */
  readonly index: number;
  readonly tabs: readonly string[];
  readonly shown: string;
  readonly share: number;
}

export interface ShownRegion {
  readonly size: number;
  /** Empty while it takes no space, or only that of its strip. */
  readonly groups: readonly ShownGroup[];
  /** Panels on the strip at the edge; null if there is none. */
  readonly strip: readonly string[] | null;
  /** The window is too small for it. It would be there otherwise. */
  readonly squeezed: boolean;
  /** One of its panels is there because of the selection. */
  readonly hasTool: boolean;
}

export interface Situation {
  readonly panels: readonly PanelPlace[];
  /** Tools that fit what is selected. */
  readonly relevant: ReadonlySet<string>;
  /** Panels that have nothing to show now. */
  readonly empty: ReadonlySet<string>;
  /** Panels that are in windows of their own. */
  readonly away: ReadonlySet<string>;
  /** Panels the user has opened, the latest first. They stay, whatever is selected and also without content. */
  readonly choices: readonly string[];
  readonly canvasWidth?: number;
  readonly width: number;
  readonly height: number;
}

/** Wide windows have room for longer names. */
function sideSize(side: "left" | "right", { size, sized }: Region, width: number): number {
  const [min, max] = LIMITS[side];
  const raw = sized ? size : Math.round(size * Math.min(1.25, Math.max(1, width / 1920)));
  const clamped = Math.min(max, Math.max(min, raw));
  return width > 0 ? Math.min(clamped, width) : clamped;
}

/** It never lies over the canvas. In a low window it gets smaller instead. */
function bottomSize({ size, sized }: Region, height: number): number {
  const [min, max] = LIMITS.bottom;
  const wanted = sized ? size : Math.min(size, Math.round(height * BOTTOM_PART));
  const clamped = Math.min(max, Math.max(min, Math.min(wanted, height - CANVAS.height)));
  return height > 0 ? Math.min(clamped, height) : clamped;
}

/** What is on the screen. Nothing of it goes back into the layout. */
export function arrange(layout: Layout, now: Situation): Readonly<Record<Side, ShownRegion>> {
  const { panels, relevant, empty, away, choices } = now;
  const known = new Map(panels.map((panel) => [panel.id, panel]));
  /** It is there because of the selection. */
  const isTool = (id: string) =>
    known.get(id)?.isTool === true && relevant.has(id) && !layout.pinned.includes(id);
  const shown = (side: Side): ShownRegion => {
    const { mode, groups } = layout.regions[side];
    const isThere = (id: string) => known.has(id) && !layout.closed.includes(id) && !away.has(id);
    const offered = groups.flatMap((group, index): ShownGroup[] => {
      const tabs = group.panels.filter(
        (id) =>
          isThere(id) && (!known.get(id)?.isTool || relevant.has(id) || layout.pinned.includes(id)),
      );
      const [first] = tabs;
      if (first === undefined) return [];
      const shown =
        choices.find((id) => tabs.includes(id)) ??
        tabs.find((id) => layout.pinned.includes(id)) ??
        tabs.find((id) => isTool(id) && !empty.has(id)) ??
        (mode === "auto" ? tabs.find(isTool) : undefined) ??
        tabs.find((id) => !empty.has(id)) ??
        tabs.find(isTool) ??
        first;
      return [{ index, tabs, shown, share: group.share }];
    });
    const hasTool = offered.some(({ tabs }) => tabs.some(isTool));
    const isWanted = offered.length > 0 && (mode === "open" || (mode === "auto" && hasTool));
    // Space for nothing: its tabs are enough.
    const isEmpty = offered.every(
      ({ shown: id }) => empty.has(id) && !choices.includes(id) && !layout.pinned.includes(id),
    );
    const isOpen = isWanted && !isEmpty;
    // The strip at the bottom has the same names as the tabs that it opens.
    const strip =
      side === "bottom"
        ? offered.flatMap((group) => group.tabs)
        : groups.flatMap((group) => group.panels.filter(isThere));
    return {
      size:
        side === "bottom"
          ? bottomSize(layout.regions.bottom, now.height)
          : sideSize(side, layout.regions[side], now.width),
      groups: isOpen ? offered : [],
      strip:
        isOpen || (mode === "open" && offered.length === 0) || strip.length === 0 ? null : strip,
      squeezed: false,
      hasTool: isOpen && hasTool,
    };
  };
  const regions: Record<Side, ShownRegion> = {
    left: shown("left"),
    right: shown("right"),
    bottom: shown("bottom"),
  };
  // What is needed least goes first.
  const squeeze = (side: Side, others: Side[]) => {
    const taken = [side, ...others].reduce(
      (sum, name) => sum + (regions[name].groups.length > 0 ? regions[name].size : 0),
      0,
    );
    const region = regions[side];
    if (region.groups.length === 0 || now.width - taken >= (now.canvasWidth ?? CANVAS.width))
      return;
    const strip = region.groups.flatMap((group) => group.tabs);
    regions[side] = { ...region, groups: [], strip, squeezed: true };
  };
  squeeze("left", ["right"]);
  squeeze("right", ["left"]);
  return regions;
}
