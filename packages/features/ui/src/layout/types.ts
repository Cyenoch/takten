/**
 * The input and output of the layout engine. Follows CSS Flexbox and Grid with `box-sizing: border-box`;
 * the parts left out are listed in the package README.
 */

export interface Percent {
  /** 1 is 100%. */
  readonly fraction: number;
}

/** Pixels, a share of the containing block, or undefined for `auto`. */
export type Dim = number | Percent | undefined;

export interface Edges<T> {
  readonly top: T;
  readonly right: T;
  readonly bottom: T;
  readonly left: T;
}

export type ItemAlign = "start" | "center" | "end" | "stretch" | "baseline";
export type ContentAlign = "start" | "center" | "end" | "stretch" | "between" | "around" | "evenly";

export type TrackMin = number | Percent | "auto" | "min-content" | "max-content";
export type TrackMax = TrackMin | { readonly fr: number };
export interface TrackSize {
  readonly min: TrackMin;
  readonly max: TrackMax;
}
/** `repeat(auto-fill, tracks)`: as many as fit the container. */
export interface AutoFill {
  readonly fill: readonly TrackSize[];
}
export type TrackList = readonly (TrackSize | AutoFill)[];

/** Grid lines count from 1; negative ones from the end of the explicit tracks. */
export interface GridPlacement {
  readonly start: number | undefined;
  readonly end: number | undefined;
  readonly span: number;
}

export interface LayoutStyle {
  /** `stack` puts every child into the same cell, on top of each other. */
  readonly display: "flex" | "grid" | "stack" | "none";
  readonly absolute: boolean;
  readonly inset: Edges<Dim>;
  readonly width: Dim;
  readonly height: Dim;
  readonly minWidth: Dim;
  readonly minHeight: Dim;
  readonly maxWidth: Dim;
  readonly maxHeight: Dim;
  /** Of both directions. Wins over all other sizes. */
  readonly leastSize: number;
  /** Width divided by height. */
  readonly aspectRatio: number | undefined;
  readonly margin: Edges<number | "auto">;
  readonly padding: Edges<number>;
  /** Set only when at least one padding edge uses a percentage, resolved against containing-block width. */
  readonly paddingSpec?: Edges<number | Percent>;
  readonly border: Edges<number>;
  /** Content may be larger than the box, so the box may shrink below its content. */
  readonly clips: boolean;

  readonly column: boolean;
  readonly reverse: boolean;
  readonly wrap: boolean;
  readonly wrapReverse: boolean;
  readonly grow: number;
  readonly shrink: number;
  readonly basis: Dim;

  readonly justifyContent: ContentAlign;
  readonly alignContent: ContentAlign;
  readonly alignItems: ItemAlign;
  readonly alignSelf: ItemAlign | undefined;
  readonly justifyItems: ItemAlign;
  readonly justifySelf: ItemAlign | undefined;
  readonly rowGap: number;
  readonly columnGap: number;

  readonly columns: TrackList;
  readonly rows: TrackList;
  readonly autoColumns: readonly TrackSize[];
  readonly autoRows: readonly TrackSize[];
  /** Auto-placed items fill columns first. */
  readonly flowByColumn: boolean;
  readonly dense: boolean;
  readonly gridColumn: GridPlacement;
  readonly gridRow: GridPlacement;
}

/** Sizes of a leaf's content (text, image), without its padding and border. */
export interface LeafMeasure {
  /** Narrowest width without overflow. */
  minWidth(): number;
  /** Width when nothing wraps. */
  maxWidth(): number;
  height(width: number): number;
  /** Distance from the top of the content box to its first baseline at `width`. */
  baseline?(width: number): number;
}

/** Border box, relative to the parent's border box. A `Rect` that layout writes. */
export interface LayoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutCache {
  minWidth: number | undefined;
  maxWidth: number | undefined;
  /** Content heights by width; a node is rarely measured at more than two. */
  readonly heights: { readonly width: number; readonly height: number }[];
  /** The children are placed for exactly this size. */
  placed:
    { readonly width: number; readonly height: number; readonly definite: boolean } | undefined;
}

export interface LayoutNode {
  readonly parent: LayoutNode | null;
  readonly children: readonly LayoutNode[];
  readonly layout: LayoutStyle;
  readonly measure: LeafMeasure | undefined;
  readonly box: LayoutBox;
  /** Undefined means dirty: something in this subtree changed since the last layout. */
  cache: LayoutCache | undefined;
}

const AUTO_EDGES: Edges<Dim> = {
  top: undefined,
  right: undefined,
  bottom: undefined,
  left: undefined,
};
const ZERO_EDGES: Edges<number> = { top: 0, right: 0, bottom: 0, left: 0 };
const AUTO_PLACEMENT: GridPlacement = { start: undefined, end: undefined, span: 1 };
export const AUTO_TRACK: TrackSize = { min: "auto", max: "auto" };

export const DEFAULT_LAYOUT: LayoutStyle = {
  display: "flex",
  absolute: false,
  inset: AUTO_EDGES,
  width: undefined,
  height: undefined,
  minWidth: undefined,
  minHeight: undefined,
  maxWidth: undefined,
  maxHeight: undefined,
  leastSize: 0,
  aspectRatio: undefined,
  margin: ZERO_EDGES,
  padding: ZERO_EDGES,
  border: ZERO_EDGES,
  clips: false,
  column: true,
  reverse: false,
  wrap: false,
  wrapReverse: false,
  grow: 0,
  shrink: 1,
  basis: undefined,
  justifyContent: "start",
  alignContent: "stretch",
  alignItems: "stretch",
  alignSelf: undefined,
  justifyItems: "stretch",
  justifySelf: undefined,
  rowGap: 0,
  columnGap: 0,
  columns: [],
  rows: [],
  autoColumns: [AUTO_TRACK],
  autoRows: [AUTO_TRACK],
  flowByColumn: false,
  dense: false,
  gridColumn: AUTO_PLACEMENT,
  gridRow: AUTO_PLACEMENT,
};
