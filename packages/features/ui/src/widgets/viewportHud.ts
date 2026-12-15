import type { EntityId } from "@takten/ecs";
import type { Rect } from "@takten/math";
import type { SafeArea } from "@takten/platform";
import {
  computed,
  createContext,
  onCleanup,
  read,
  signal,
  tryUseContext,
  untrack,
  type Reactive,
  type ReadSignal,
} from "@takten/signals";

import { bindBox, type BoxProps } from "../box";
import { Provide } from "../control";
import { createNode, useUi } from "../create";
import type { UiChild } from "../element";
import { mountChildren } from "../mount";
import type { UiNode } from "../node";
import type { Ui } from "../ui";

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

const ZERO_SAFE_AREA: SafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
const ZERO_RECT: Rect = { x: 0, y: 0, width: 0, height: 0 };

const SAFE_BOX_LAYOUT_KEYS = new Set<string>([
  "display",
  "direction",
  "wrap",
  "justify",
  "align",
  "alignContent",
  "gap",
  "rowGap",
  "columnGap",
  "columns",
  "rows",
  "autoRows",
  "autoColumns",
  "autoFlow",
  "padding",
  "paddingX",
  "paddingY",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
]);

function cleanNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isFinitePositiveRect(r: Readonly<Rect> | undefined): r is Rect {
  return (
    r !== undefined &&
    Number.isFinite(r.x) &&
    Number.isFinite(r.y) &&
    Number.isFinite(r.width) &&
    Number.isFinite(r.height) &&
    r.width > 0 &&
    r.height > 0
  );
}

function sanitizeRect(r: Readonly<Rect> | undefined): Rect {
  if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y)) return ZERO_RECT;
  const width = cleanNonNegative(r.width);
  const height = cleanNonNegative(r.height);
  if (width === 0 || height === 0) return { x: r.x, y: r.y, width: 0, height: 0 };
  return { x: r.x, y: r.y, width, height };
}

function sameRect(a: Readonly<Rect>, b: Readonly<Rect>): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function sameSafeArea(a: SafeArea, b: SafeArea): boolean {
  return a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left;
}

/**
 * Computes local `{ top, right, bottom, left }` safe-area insets inside `viewportRect` by intersecting
 * the global `safeArea` and any `occludedRects` (such as a mini-game top-right capsule) strictly against
 * `viewportRect`. Degenerate or non-finite bounds yield zero insets without `NaN` or negative values.
 */
export function intersectLocalSafeArea(
  viewportRect: Readonly<Rect>,
  screenSize: ViewportSize,
  safeArea: SafeArea,
  occludedRects: readonly Rect[] = [],
): SafeArea {
  if (!isFinitePositiveRect(viewportRect)) return ZERO_SAFE_AREA;
  if (
    !Number.isFinite(screenSize.width) ||
    !Number.isFinite(screenSize.height) ||
    screenSize.width <= 0 ||
    screenSize.height <= 0
  ) {
    return ZERO_SAFE_AREA;
  }

  const vx0 = viewportRect.x;
  const vy0 = viewportRect.y;
  const vw = viewportRect.width;
  const vh = viewportRect.height;
  const vx1 = vx0 + vw;
  const vy1 = vy0 + vh;
  const sw = screenSize.width;
  const sh = screenSize.height;

  let top = 0;
  let right = 0;
  let bottom = 0;
  let left = 0;

  const overlapsScreen =
    Math.min(vx1, sw) > Math.max(vx0, 0) && Math.min(vy1, sh) > Math.max(vy0, 0);
  if (overlapsScreen) {
    const sTop = Math.min(sh, cleanNonNegative(safeArea.top));
    const sRight = Math.min(sw, cleanNonNegative(safeArea.right));
    const sBottom = Math.min(sh, cleanNonNegative(safeArea.bottom));
    const sLeft = Math.min(sw, cleanNonNegative(safeArea.left));

    top = clamp(sTop - vy0, 0, vh);
    bottom = clamp(vy1 - Math.max(0, sh - sBottom), 0, vh);
    left = clamp(sLeft - vx0, 0, vw);
    right = clamp(vx1 - Math.max(0, sw - sRight), 0, vw);
  }

  for (let i = 0; i < occludedRects.length; i++) {
    const occ = occludedRects[i];
    if (!isFinitePositiveRect(occ)) continue;

    const ix0 = Math.max(vx0, occ.x);
    const iy0 = Math.max(vy0, occ.y);
    const ix1 = Math.min(vx1, occ.x + occ.width);
    const iy1 = Math.min(vy1, occ.y + occ.height);
    if (ix1 <= ix0 || iy1 <= iy0) continue;

    const safeLeft = vx0 + left;
    const safeRight = vx1 - right;
    const safeTop = vy0 + top;
    const safeBottom = vy1 - bottom;
    if (safeLeft >= safeRight || safeTop >= safeBottom) break;
    if (ix1 <= safeLeft || ix0 >= safeRight || iy1 <= safeTop || iy0 >= safeBottom) continue;

    const candTop = Math.min(vh, Math.max(top, iy1 - vy0));
    const candRight = Math.min(vw, Math.max(right, vx1 - ix0));
    const candBottom = Math.min(vh, Math.max(bottom, vy1 - iy0));
    const candLeft = Math.min(vw, Math.max(left, ix1 - vx0));

    const extraTop = candTop - top;
    const extraRight = candRight - right;
    const extraBottom = candBottom - bottom;
    const extraLeft = candLeft - left;

    let bestEdge: "top" | "right" | "bottom" | "left" = "top";
    let bestExtra = extraTop;
    if (extraRight < bestExtra) {
      bestEdge = "right";
      bestExtra = extraRight;
    }
    if (extraBottom < bestExtra) {
      bestEdge = "bottom";
      bestExtra = extraBottom;
    }
    if (extraLeft < bestExtra) {
      bestEdge = "left";
      bestExtra = extraLeft;
    }

    if (bestExtra <= 0) continue;
    if (bestEdge === "top") top = candTop;
    else if (bestEdge === "right") right = candRight;
    else if (bestEdge === "bottom") bottom = candBottom;
    else left = candLeft;
  }

  return { top, right, bottom, left };
}

export const LocalSafeAreaContext = createContext<ReadSignal<SafeArea>>("localSafeArea");

/** Reads the intersected local safe-area insets from the enclosing `ViewportHud` (or falls back to `ui.viewport().safeArea`). */
export function useLocalSafeArea(): ReadSignal<SafeArea> {
  const ctx = tryUseContext(LocalSafeAreaContext);
  if (ctx) return ctx;
  const ui = useUi();
  return () => ui.viewport().safeArea;
}

export type ViewportHudSource =
  | { readonly camera: EntityId; readonly viewport?: never }
  | { readonly viewport: Reactive<Rect>; readonly camera?: never };

export type ViewportHudChildren = UiChild | ((localSafeArea: ReadSignal<SafeArea>) => UiChild);

type OmittedBoxKeys = "position" | "left" | "top" | "width" | "height" | "overflow" | "children";

export type ViewportHudProps = ViewportHudSource &
  Omit<BoxProps, OmittedBoxKeys> & {
    /** Optional global safe-area signal override (defaults to `ui.viewport().safeArea`). */
    readonly safeArea?: Reactive<SafeArea>;
    /** Optional global occluded-rects signal override (defaults to `ui.viewport().occluded`). */
    readonly occluded?: Reactive<readonly Rect[]>;
    readonly children?: ViewportHudChildren;
  };

function readCameraViewViewport(ui: Ui, camera: EntityId): Rect {
  const views = ui.services.views?.() ?? [ui.services.mainView()];
  for (let i = 0; i < views.length; i++) {
    const view = views[i];
    if (view && view.camera === camera) return sanitizeRect(view.viewport);
  }
  return ZERO_RECT;
}

/**
 * Clipped (`overflow: "hidden"`) sub-viewport HUD container positioned and sized strictly to a live
 * camera view or reactive `viewport` rect. Intersects global `safeArea` and `occluded` rects against
 * its bounds and applies/exposes the resulting local safe-area insets to its children.
 * Mount inside `ui.mount(..., { safeArea: false })`.
 */
export function ViewportHud(props: ViewportHudProps, children?: ViewportHudChildren): UiNode {
  const ui = useUi();
  let rect: ReadSignal<Rect>;
  if (props.camera !== undefined) {
    const camera = props.camera;
    const rawViewRect = signal<Rect>(untrack(() => readCameraViewViewport(ui, camera)));
    onCleanup(
      ui.onFrame(() => {
        const next = readCameraViewViewport(ui, camera);
        if (!sameRect(rawViewRect.peek(), next)) rawViewRect.set(next);
      }),
    );
    rect = computed(
      () => {
        const r = rawViewRect();
        const s = ui.viewport().scale;
        const inv = Number.isFinite(s) && s > 0 ? 1 / s : 1;
        return sanitizeRect({
          x: r.x * inv,
          y: r.y * inv,
          width: r.width * inv,
          height: r.height * inv,
        });
      },
      { equals: sameRect },
    );
  } else {
    const viewportSource = props.viewport;
    rect = computed(() => sanitizeRect(read(viewportSource)), { equals: sameRect });
  }

  const localSafeArea = computed(
    () => {
      const r = rect();
      const vp = ui.viewport();
      const globalSafe = props.safeArea !== undefined ? read(props.safeArea) : vp.safeArea;
      const globalOccluded = props.occluded !== undefined ? read(props.occluded) : vp.occluded;
      return intersectLocalSafeArea(
        r,
        { width: vp.width, height: vp.height },
        globalSafe,
        globalOccluded,
      );
    },
    { equals: sameSafeArea },
  );

  const outerProps: Record<string, unknown> = {};
  const safeLayoutProps: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (
      value === undefined ||
      key === "camera" ||
      key === "viewport" ||
      key === "safeArea" ||
      key === "occluded" ||
      key === "children" ||
      key === "ref"
    ) {
      continue;
    }
    if (SAFE_BOX_LAYOUT_KEYS.has(key)) safeLayoutProps[key] = value;
    else outerProps[key] = value;
  }

  const node = createNode("ViewportHud");
  bindBox(node, {
    ...(outerProps as BoxProps),
    position: "absolute",
    left: () => rect().x,
    top: () => rect().y,
    width: () => rect().width,
    height: () => rect().height,
    overflow: "hidden",
  });

  const body = children ?? props.children;
  mountChildren(
    node,
    Provide(LocalSafeAreaContext, localSafeArea, () => {
      const safeBox = createNode("ViewportHudSafeArea");
      bindBox(safeBox, {
        ...(safeLayoutProps as BoxProps),
        position: "absolute",
        top: () => localSafeArea().top,
        right: () => localSafeArea().right,
        bottom: () => localSafeArea().bottom,
        left: () => localSafeArea().left,
        hit: "ignoreSelf",
      });
      mountChildren(safeBox, typeof body === "function" ? body(localSafeArea) : body);
      return safeBox;
    }),
  );

  props.ref?.(node);
  return node;
}
