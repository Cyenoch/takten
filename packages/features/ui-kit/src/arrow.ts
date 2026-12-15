import { MeshWriter, type MeshData } from "@takten/render";
import {
  Box,
  computed,
  Drawing,
  onCleanup,
  read,
  signal,
  type BoxProps,
  type Color,
  type Reactive,
  type Style,
  type UiNode,
} from "@takten/ui";
import { onLayout } from "@takten/ui/compose";

import { usePositionerState, type Side } from "./positioner";
import { partStyle, type ArrowState, type PartStyle } from "./skin";

export interface ArrowProps extends Omit<BoxProps, "children"> {
  /** Side of the anchor the popup sits on. Defaults to the enclosing `Positioner` side or `"bottom"`. */
  readonly side?: Reactive<Side>;
  /**
   * Center offset along the popup edge facing the anchor, in UI units from the edge start.
   * Defaults to the enclosing `Positioner` anchor center.
   */
  readonly offset?: Reactive<number>;
  /** Arrow base width along the anchor edge in UI units. Default 12. */
  readonly width?: number;
  /** Arrow protrusion height toward the anchor in UI units. Default 6. */
  readonly height?: number;
  /** Minimum inset from the parent box corners in UI units. Default 8. */
  readonly edgePadding?: number;
  /** Fill color of the arrow. Defaults to `"surface"`. */
  readonly color?: Color;
  /** Optional border color along the two outer edges of the arrow. */
  readonly borderColor?: Color;
  /** Optional border width along the two outer edges of the arrow. Default 0. */
  readonly borderWidth?: number;
  /** Hides the arrow when true. Defaults to `docked() || hidden()` from enclosing `Positioner`. */
  readonly hidden?: Reactive<boolean>;
  /** Instance skin override (`skin.arrow`). */
  readonly skin?: { readonly arrow?: PartStyle<ArrowState> };
}

function triangleMesh(w: number, h: number, side: Side, inset: number): MeshData | undefined {
  if (!(w > 0 && h > 0)) return undefined;
  const writer = new MeshWriter();
  // `side` is where the popup sits relative to the anchor; the arrow points opposite toward the anchor.
  // Inner triangle shifts the angled edges inward by `inset` while keeping the base flush against the panel.
  const vertical = side === "top" || side === "bottom";
  const baseLen = vertical ? w : h;
  const protrudeLen = vertical ? h : w;
  const halfBase = baseLen * 0.5;
  const slant = Math.hypot(halfBase, protrudeLen);
  const tipDrop = inset > 0 && halfBase > 0 ? (inset * slant) / halfBase : 0;
  const baseInset = inset > 0 && protrudeLen > 0 ? (inset * slant) / protrudeLen : 0;
  if (inset > 0 && (baseInset >= halfBase || tipDrop >= protrudeLen)) return undefined;

  let ax: number;
  let ay: number;
  let bx: number;
  let by: number;
  let tx: number;
  let ty: number;

  if (side === "bottom") {
    // Sits on top edge, points up.
    ax = baseInset;
    ay = h;
    bx = w - baseInset;
    by = h;
    tx = halfBase;
    ty = tipDrop;
  } else if (side === "top") {
    // Sits on bottom edge, points down.
    ax = w - baseInset;
    ay = 0;
    bx = baseInset;
    by = 0;
    tx = halfBase;
    ty = h - tipDrop;
  } else if (side === "right") {
    // Sits on left edge, points left.
    ax = w;
    ay = h - baseInset;
    bx = w;
    by = baseInset;
    tx = tipDrop;
    ty = h * 0.5;
  } else {
    // Sits on right edge, points right.
    ax = 0;
    ay = baseInset;
    bx = 0;
    by = h - baseInset;
    tx = w - tipDrop;
    ty = h * 0.5;
  }

  const v0 = writer.vertex(ax, ay, 0, 0);
  const v1 = writer.vertex(tx, ty, 0.5, 0);
  const v2 = writer.vertex(bx, by, 1, 0);
  writer.triangle(v0, v1, v2);
  return writer.build();
}

/**
 * Reusable directional arrow part for anchored popovers and tooltips.
 * Automatically tracks the enclosing `Positioner` side and anchor center along the shared edge,
 * and supports `skin.arrow` and theme `kitParts` (`"arrow.root"`, `"popover.arrow"`, `"tooltip.arrow"`).
 */
export function arrowPart(props: ArrowProps, parts: readonly string[]): UiNode {
  const {
    side: propSide,
    offset: propOffset,
    width = 12,
    height = 6,
    edgePadding = 8,
    color = "surface",
    borderColor,
    borderWidth = 0,
    hidden: propHidden,
    skin,
    style,
    ...box
  } = props;

  const pos = usePositionerState();
  const parentWidth = signal(0);
  const parentHeight = signal(0);

  const activeSide = (): Side =>
    propSide !== undefined ? read(propSide) : (pos?.side() ?? "bottom");
  const isHidden = (): boolean =>
    propHidden !== undefined
      ? Boolean(read(propHidden))
      : Boolean(pos && (pos.docked() || pos.hidden()));

  const partLook = computed(
    partStyle(parts, skin?.arrow, {}, () => ({
      side: activeSide(),
      docked: pos?.docked() ?? false,
      narrowed: pos?.narrowed() ?? false,
    })),
  );

  const baseW = (): number => {
    const w = partLook().width;
    return typeof w === "number" && w > 0 ? w : width;
  };
  const protrudeH = (): number => {
    const h = partLook().height;
    return typeof h === "number" && h > 0 ? h : height;
  };
  const verticalEdge = (): boolean => {
    const s = activeSide();
    return s === "top" || s === "bottom";
  };
  const boxW = (): number => (verticalEdge() ? baseW() : protrudeH());
  const boxH = (): number => (verticalEdge() ? protrudeH() : baseW());

  let nodeRef: UiNode | undefined;
  const startOffset = (): number => {
    const len = verticalEdge() ? parentWidth() : parentHeight();
    const w = baseW();
    const raw = propOffset !== undefined ? read(propOffset) : pos ? pos.anchorOffset() : len * 0.5;
    const border = nodeRef?.parent?.layout.border;
    const padStart = border ? (verticalEdge() ? border.left : border.top) : 0;
    if (len <= 0) return Math.round(raw - w * 0.5 - padStart);
    const minCenter = Math.min(len * 0.5, edgePadding + w * 0.5);
    const maxCenter = Math.max(minCenter, len - edgePadding - w * 0.5);
    const clamped = Math.max(minCenter, Math.min(maxCenter, raw));
    return Math.round(clamped - w * 0.5 - padStart);
  };

  const fillColor = (): Color => {
    const look = partLook();
    if (look.color !== undefined) return look.color;
    const bg = look.background;
    if (bg !== undefined && !(typeof bg === "object" && bg !== null && "kind" in bg)) {
      return bg as Color;
    }
    return color;
  };
  const strokeWidth = (): number => {
    const bw = partLook().borderWidth;
    return typeof bw === "number" ? Math.max(0, bw) : borderWidth;
  };
  const strokeColor = (): Color => partLook().borderColor ?? borderColor ?? "border";

  const wrapperStyle = (): Style => {
    const look = partLook();
    const {
      background: _bg,
      color: _c,
      borderColor: _bc,
      borderWidth: _bw,
      width: _w,
      height: _h,
      ...restLook
    } = look;
    return restLook;
  };

  const node = Box(
    {
      ...box,
      position: "absolute",
      hit: "ignoreAll",
      display: () => (isHidden() ? "none" : "flex"),
      width: boxW,
      height: boxH,
      left: () => {
        const s = activeSide();
        if (s === "right") return -protrudeH();
        if (s === "top" || s === "bottom") return startOffset();
        return undefined;
      },
      right: () => (activeSide() === "left" ? -protrudeH() : undefined),
      top: () => {
        const s = activeSide();
        if (s === "bottom") return -protrudeH();
        if (s === "left" || s === "right") return startOffset();
        return undefined;
      },
      bottom: () => (activeSide() === "top" ? -protrudeH() : undefined),
      style: [wrapperStyle, style].flat(),
    },
    [
      Drawing({
        position: "absolute",
        inset: 0,
        hit: "ignoreAll",
        display: () => (strokeWidth() > 0 ? "flex" : "none"),
        color: strokeColor,
        draw: (w, h) => triangleMesh(w, h, activeSide(), 0),
      }),
      Drawing({
        position: "absolute",
        inset: 0,
        hit: "ignoreAll",
        color: fillColor,
        draw: (w, h) => triangleMesh(w, h, activeSide(), strokeWidth()),
      }),
    ],
  );
  nodeRef = node;

  onCleanup(
    onLayout(node.ui, () => {
      const parent = node.parent;
      if (!parent) return;
      if (parent.box.width !== parentWidth.peek()) parentWidth.set(parent.box.width);
      if (parent.box.height !== parentHeight.peek()) parentHeight.set(parent.box.height);
    }),
  );

  return node;
}

/** Anchored triangle arrow part for `Positioner`, `Popover`, and `Tooltip` overlays. */
export function Arrow(props: ArrowProps = {}): UiNode {
  return arrowPart(props, ["arrow.root"]);
}
