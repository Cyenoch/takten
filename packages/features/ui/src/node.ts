import type { AssetPath } from "@takten/assets";
import type { MeshData } from "@takten/render";
import type { TextLayout, TextOptions, TextStyle, TypewriterRevealEffect } from "@takten/text";

import type { Rgba } from "./color";
import { TRANSPARENT } from "./color";
import type { Push } from "./clearance";
import { invalidate } from "./layout/engine";
import {
  DEFAULT_LAYOUT,
  type LayoutBox,
  type LayoutCache,
  type LayoutNode,
  type LayoutStyle,
  type LeafMeasure,
} from "./layout/types";
import type { IconShape } from "./icons";
import type { Animate } from "./motion/animate";
import type { Track } from "./motion/track";
import {
  batch,
  currentNamedSources,
  getOwner,
  onCleanup,
  type Owner,
  type Signal,
} from "@takten/signals";
import type { ResolvedTransition, Style, UiMaterial } from "./style";
import type { Shadow, Theme } from "./theme";
import type { ThemeScope } from "./themeScope";
import type { Ui } from "./ui";
import type { VectorContent } from "./vector";

export type Direction = "up" | "down" | "left" | "right";

export interface UiPointerEvent {
  readonly type: "down" | "move" | "up" | "cancel";
  readonly id: number;
  readonly pointerType: "mouse" | "touch" | "pen";
  readonly buttons: number;
  /** UI units from the top-left corner of the screen. */
  readonly x: number;
  readonly y: number;
  readonly startX: number;
  readonly startY: number;
  /** Deepest node under the pointer when it went down. */
  readonly target: UiNode;
  /** Node whose handler is running. */
  readonly current: UiNode;
  /** The position inside `current`, from its top-left corner. */
  local(): { readonly x: number; readonly y: number };
  /** Ancestors do not get this event. */
  stop(): void;
  /** Only `current` gets the rest of this press; a button that was pressed is let go without `onPress`. */
  capture(): void;
}

export interface NodeHandlers {
  /** Click, tap, Enter, or the gamepad's confirm button. */
  onPress?: () => void;
  /** Whether the press may activate. Sampled once at the start of the gesture. */
  canPress?: () => boolean;
  /** While it is held. `mayActivate` carries the guard result from the original press start. */
  onPressStart?: (mayActivate: boolean) => void;
  onPressEnd?: () => void;
  /**
   * Held for half a second without moving, the right mouse button, the gamepad's west button or Shift + Enter.
   * `onPress` does not follow.
   */
  onLongPress?: (x: number, y: number) => void;
  onPointerDown?: (e: UiPointerEvent) => void;
  onPointerMove?: (e: UiPointerEvent) => void;
  onPointerUp?: (e: UiPointerEvent) => void;
  /** The press was taken over by another node or by the system. */
  onPointerCancel?: (e: UiPointerEvent) => void;
  onHoverChange?: (hovered: boolean) => void;
  onFocusChange?: (focused: boolean) => void;
  /** An arrow key or the stick while focused. Return true to keep the focus here. */
  onNavigate?: (direction: Direction) => boolean;
  /** Escape or the gamepad's back button, for the focused node and its ancestors. Return true when handled. */
  onBack?: () => boolean;
  /** Gamepad shoulder buttons, for the focused node and its ancestors. */
  onShoulder?: (step: -1 | 1) => boolean;
  /**
   * A key that writes or deletes something, or pastes, while focused. A `platform.textInput` opened in here gets that key
   * already.
   */
  onType?: () => void;
}

/** Signals that follow a node's state, for styling its children. */
export interface Interaction {
  readonly hovered: Signal<boolean>;
  readonly pressed: Signal<boolean>;
  /** Focused by keyboard or gamepad, so it should be visible. */
  readonly focused: Signal<boolean>;
}

/** Set by `Scroll` on the node that clips the content. */
export interface Scroller {
  /** Brings a rectangle of the content into view. */
  reveal(x: number, y: number, width: number, height: number): void;
  /** Returns whether there was anything left to scroll that way. */
  by(dx: number, dy: number): boolean;
}

/** Set by `DropTarget`. */
export interface DropHandler {
  accepts(data: unknown): boolean;
  drop(data: unknown): void;
  over(over: boolean): void;
}

/** Where the focus goes next: a `focusId`, or "none" to stay. */
export type NavOverrides = Partial<Record<Direction, string>>;

export interface Paint {
  opacity: number;
  x: number;
  y: number;
  scale: number;
  scaleX: number;
  scaleY: number;
  rotate: number;
  skewX: number;
  reveal: number;
  radius: number;
  radiusTopLeft: number;
  radiusTopRight: number;
  radiusBottomRight: number;
  radiusBottomLeft: number;
  borderWidth: number;
  borderTopWidth: number;
  borderRightWidth: number;
  borderBottomWidth: number;
  borderLeftWidth: number;
  outlineWidth: number;
  outlineOffset: number;
  background: Rgba;
  borderColor: Rgba;
  outlineColor: Rgba;
  /** Of text and icons. */
  color: Rgba;
  /** What is left of a layout transition: the drawn box minus the laid out one. */
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  /** On top of the others, so effects do not get in the way of what a node does otherwise. */
  shakeX: number;
  shakeY: number;
  shakeRotate: number;
  zoom: number;
  /** Covers the node and everything in it; its alpha says how much. */
  flash: Rgba;
}
export type PaintKey = keyof Paint;

export interface ResolvedGradientStop {
  readonly at: number;
  readonly color: Rgba;
}

export interface ResolvedGradient {
  readonly kind: "linear" | "radial" | "conic";
  /** Radians. */
  readonly angle: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly radiusX: number;
  readonly radiusY: number;
  readonly space: "oklab" | "srgb";
  readonly stops: readonly ResolvedGradientStop[];
}

export interface ResolvedShadow {
  readonly color: Rgba;
  readonly x: number;
  readonly y: number;
  readonly blur: number;
  readonly spread: number;
  readonly inset: boolean;
}

/** What children take over from their parent. */
export interface Inherited {
  readonly text: TextStyle;
  readonly textAlign: "start" | "center" | "end";
  readonly color: Rgba;
  readonly colorMotion: ResolvedTransition;
  readonly outline: { readonly color: Rgba; readonly width: number } | undefined;
  readonly shadow: { readonly color: Rgba; readonly x: number; readonly y: number } | undefined;
}

export type IconResolver = (name: string) => IconShape | AssetPath<"texture"> | number | undefined;

export interface TextContent {
  value: string;
  options: TextOptions;
  /** For the width the node has now; undefined until it was laid out. */
  layout: TextLayout | undefined;
  /** The width and font version `layout` was made for. */
  width: number;
  version: number;
  visibleCharacters: number;
  revealEffect: TypewriterRevealEffect;
  revealDuration: number;
  revealStarts: Map<number, number> | undefined;
  revealVersion: number;
  resolveIcon: IconResolver | undefined;
}

export interface ImageContent {
  /** Texture handle; 0 draws nothing. */
  texture: number;
  fit: "fill" | "contain" | "cover" | "none" | "tile";
  /** Borders in texture pixels that keep their size while the middle stretches. */
  slice:
    | {
        readonly top: number;
        readonly right: number;
        readonly bottom: number;
        readonly left: number;
      }
    | undefined;
  /** UI units per texture pixel of the slice borders, and of `none` and `tile`. */
  imageScale: number;
  flipX: boolean;
  flipY: boolean;
  width: number;
  height: number;
}

/** A short text that moves every frame. Lengths are units of the node that has it; (x, y) is its middle. */
export interface Label {
  visible: boolean;
  text: string;
  /** One of `fonts`. */
  font: number;
  x: number;
  y: number;
  scale: number;
  alpha: number;
  /** 0xRRGGBB. */
  color: number;
  /** Higher ones are drawn on top. */
  order: number;
}

/** Many labels in one node: nothing is laid out for them. They are read every frame. */
export interface LabelContent {
  readonly items: readonly Label[];
  /** All that their texts can have. */
  readonly characters: string;
  readonly fonts: readonly {
    readonly style: TextStyle;
    readonly outlineWidth: number;
    readonly outlineColor: number;
  }[];
}

/** Triangles in units of the node, multiplied with its colour. */
export interface DrawingContent {
  mesh: MeshData | undefined;
  version: number;
  /** Local ink extent shared by clipping and render ordering. */
  bounds: readonly [minX: number, minY: number, maxX: number, maxY: number] | undefined;
}

/** Styles by where they come from, weakest first. */
export interface StyleSources {
  style: Style;
  own: Style;
  hover: Style | undefined;
  focus: Style | undefined;
  press: Style | undefined;
  disabled: Style | undefined;
  /** Where `animate` sent it. Stays until something else is said. */
  animated: Style | undefined;
  /** Position computed from other nodes, for popovers and tab indicators. Wins over everything. */
  placed: Style | undefined;
  /** Non-destructive live override for debugging and editor inspection. */
  debug?: Style | undefined;
}

export type UiClipMode = "nothing" | "cut" | "sdf" | "mask";

export interface DebugSignalBinding {
  readonly name?: string;
  readonly peek: () => unknown;
}

/**
 * - `auto`: reacts if it has a handler, and lets everything else through to what is behind.
 * - `block`: also keeps touches from what is behind, the game included.
 * - `ignoreSelf`: the box does not react, what is in it does. For layers that only arrange things.
 * - `ignoreAll`: neither the box nor anything in it reacts. For pictures of things.
 */
export type HitMode = "auto" | "block" | "ignoreSelf" | "ignoreAll";

/** @internal Shared by a mounted view and its portals, including nodes animating out. */
export interface ViewLifetime {
  discarded: boolean;
}

/** @internal One sampled target, aligned again only when its coordinate system changes. */
export interface Follower {
  readonly place: (sample: boolean) => void;
  frame: number;
  aligned: number;
}

/**
 * One box of the retained tree: plain data that layout, input, focus, transitions and the renderer share.
 * It lives outside any World, so it can never be part of a snapshot or a state hash.
 */
export interface UiNode extends LayoutNode {
  readonly ui: Ui;
  readonly id: number;
  /**
   * Sends drawn properties somewhere, from where they are: `node.animate({ x: 40, scale: 1.1 }, "bouncy")`. They stay
   * there, whatever the style says, until `undefined` gives them back to it. `[from, to]` starts from another value.
   */
  readonly animate: Animate;
  /** Component name, for the inspector. */
  readonly name: string;
  parent: UiNode | null;
  children: readonly UiNode[];
  /** Children in drawing order, including those still animating out. */
  painted: readonly UiNode[];
  layout: LayoutStyle;
  /** Keeps it out from under what the host draws. */
  push: Push | undefined;
  measure: LeafMeasure | undefined;
  readonly box: LayoutBox;
  cache: LayoutCache | undefined;

  readonly sources: StyleSources;
  /** All sources merged. */
  resolved: Style;
  styled: boolean;
  styleDirty: boolean;
  /** Bound paint-only props that changed since the last update, drawn without a full restyle. */
  pendingPaint: Set<keyof Style> | undefined;
  enter: Style | false | undefined;
  exit: Style | false | undefined;
  /** Appeared while the interface was running, so it fades in unless `enter` says otherwise. */
  appeared: boolean;
  /** Which one it was of those that came into the parent together, and how long its children wait for each other. */
  enterIndex: number;
  stagger: number;
  sharedId: string | undefined;
  /** Keep previous holder visible while fading out during a shared-element transition. */
  crossfade: boolean;
  /** Hidden from drawing and input while retaining its layout space. */
  concealed: boolean;
  /** @internal Last change to the drawn pose, including layout and ancestor scroll. */
  paintVersion: number;
  /** @internal */
  follow?: Follower;
  inherited: Inherited | undefined;
  motion: ResolvedTransition;
  readonly theme: ThemeScope;
  appliedTheme: Theme | undefined;

  readonly paint: Paint;
  readonly targets: Paint;
  readonly tracks: Track[];
  /** What was asked of it before it was first styled. */
  queued: (() => void)[];
  shadow: Shadow | undefined;
  shadows: readonly ResolvedShadow[] | undefined;
  gradient: ResolvedGradient | undefined;
  backdropBlur: number;
  backdropFallback: Rgba | undefined;
  opacityMode: "group" | "cascade";
  material: UiMaterial | undefined;
  zIndex: number;
  clip: boolean;
  /** Resolved clipping path for the node: `"nothing" | "cut" | "sdf" | "mask"`. */
  clipMode: UiClipMode;
  /** True when opacity fading uses an offscreen `CanvasGroup` render target. */
  canvasGroup: boolean;
  revealFrom: NonNullable<Style["revealFrom"]>;
  /** Set when something drawn changed; the renderer resets them. */
  paintDirty: boolean;
  /** Follows something that moves, so it is drawn between pixels like that. */
  drifting: boolean;
  childPaintDirty: boolean;

  text: TextContent | undefined;
  image: ImageContent | undefined;
  icon: IconShape | undefined;
  labels: LabelContent | undefined;
  drawing: DrawingContent | undefined;
  vector: VectorContent | undefined;

  readonly on: NodeHandlers;
  hit: HitMode;
  /** Makes small things easier to touch. */
  hitSlop: number;
  /** In place of the theme's. */
  pressSound: AssetPath<"sound"> | false | undefined;
  disabled: boolean;
  /** Pressing it once too often does no harm, so a confirm that brings the focus back to it also presses it. */
  harmless: boolean;
  focusable: boolean | "menu";
  autoFocus: boolean;
  /** The name that `nav` and `ui.focusById` use. */
  focusId: string | undefined;
  /** Optional stable authoring/source identifier (from JSX `sourceId` prop). */
  sourceId?: string | undefined;
  nav: NavOverrides | undefined;
  hovered: boolean;
  pressed: boolean;
  focused: boolean;
  interaction: Interaction | undefined;
  /** Children are drawn shifted by this much; mark them with `markPaint` when it changes. */
  scrollX: number;
  scrollY: number;
  clipFade: { top: number; right: number; bottom: number; left: number } | undefined;
  scroller: Scroller | undefined;
  drop: DropHandler | undefined;
  /** Its component is gone; at most its exit animation is still visible. */
  disposed: boolean;
  /** Called after the layout changed this node's size. */
  onResize: ((width: number, height: number) => void) | undefined;
  /** Optional dev-only JSX source location attached by `jsxDEV`. */
  debugSource?: { readonly file: string; readonly line: number; readonly column: number };
  /** Reactive owner that created this node, used to scope focus bindings. */
  owner?: Owner | undefined;
  /** @internal Survives disposal of the component that created this node. */
  lifetime?: ViewLifetime | undefined;
  /** Per-binding named/dev signals active on this node, for runtime inspection. */
  signalBindings?: Map<object, readonly DebugSignalBinding[]> | undefined;
  /** Named/dev signals attached or bound to this node, for runtime inspection. */
  signals?: DebugSignalBinding[];

  role: string | undefined;
  label: string | undefined;
  /** For the inspector and assistive technology: "50%", "on". */
  valueText: (() => string) | undefined;
}

export const makePaint = (): Paint => ({
  opacity: 1,
  x: 0,
  y: 0,
  scale: 1,
  scaleX: 1,
  scaleY: 1,
  rotate: 0,
  skewX: 0,
  reveal: 1,
  radius: 0,
  radiusTopLeft: 0,
  radiusTopRight: 0,
  radiusBottomRight: 0,
  radiusBottomLeft: 0,
  borderWidth: 0,
  borderTopWidth: 0,
  borderRightWidth: 0,
  borderBottomWidth: 0,
  borderLeftWidth: 0,
  outlineWidth: 0,
  outlineOffset: 0,
  background: TRANSPARENT,
  borderColor: TRANSPARENT,
  outlineColor: TRANSPARENT,
  color: TRANSPARENT,
  dx: 0,
  dy: 0,
  dw: 0,
  dh: 0,
  shakeX: 0,
  shakeY: 0,
  shakeRotate: 0,
  zoom: 1,
  flash: TRANSPARENT,
});

export const NO_MOTION: ResolvedTransition = {
  duration: 0,
  ease: "linear",
  spring: undefined,
  fps: 0,
  delay: 0,
  layout: false,
};

let nextId = 1;

export function makeNode(ui: Ui, theme: ThemeScope, name: string, animate: Animate): UiNode {
  return {
    ui,
    id: nextId++,
    animate,
    name,
    parent: null,
    children: [],
    painted: [],
    layout: DEFAULT_LAYOUT,
    push: undefined,
    measure: undefined,
    box: { x: 0, y: 0, width: 0, height: 0 },
    cache: undefined,
    sources: {
      style: {},
      own: {},
      hover: undefined,
      focus: undefined,
      press: undefined,
      disabled: undefined,
      animated: undefined,
      placed: undefined,
    },
    resolved: {},
    styled: false,
    styleDirty: false,
    pendingPaint: undefined,
    enter: undefined,
    exit: undefined,
    appeared: false,
    enterIndex: 0,
    stagger: 0,
    sharedId: undefined,
    crossfade: false,
    concealed: false,
    inherited: undefined,
    motion: NO_MOTION,
    theme,
    appliedTheme: undefined,
    paint: makePaint(),
    targets: makePaint(),
    tracks: [],
    queued: [],
    shadow: undefined,
    shadows: undefined,
    gradient: undefined,
    backdropBlur: 0,
    backdropFallback: undefined,
    opacityMode: "group",
    material: undefined,
    zIndex: 0,
    clip: false,
    clipMode: "nothing",
    canvasGroup: false,
    revealFrom: "left",
    paintDirty: true,
    paintVersion: 0,
    drifting: false,
    childPaintDirty: true,
    text: undefined,
    image: undefined,
    icon: undefined,
    labels: undefined,
    drawing: undefined,
    vector: undefined,
    on: {},
    hit: "auto",
    hitSlop: 0,
    pressSound: undefined,
    disabled: false,
    harmless: false,
    focusable: false,
    autoFocus: false,
    focusId: undefined,
    nav: undefined,
    hovered: false,
    pressed: false,
    focused: false,
    interaction: undefined,
    scrollX: 0,
    scrollY: 0,
    clipFade: undefined,
    scroller: undefined,
    drop: undefined,
    disposed: false,
    onResize: undefined,
    role: undefined,
    label: undefined,
    valueText: undefined,
  };
}

export function markPaint(node: UiNode): void {
  node.paintDirty = true;
  node.paintVersion = ++node.ui.paintVersion;
  for (let p = node.parent; p && !p.childPaintDirty; p = p.parent) p.childPaintDirty = true;
}

/** Hide or reveal a retained subtree without changing its layout. */
export function setConcealed(node: UiNode, concealed: boolean): void {
  if (node.concealed === concealed) return;
  node.concealed = concealed;
  markPaint(node);
  if (!concealed) return;
  batch(() => {
    node.ui.pointer.releaseSubtree(node);
    for (const child of walk(node)) node.ui.releaseFocusNode(child);
  });
}

/** Includes concealment inherited from a retained ancestor. */
export function isConcealed(node: UiNode): boolean {
  for (let n: UiNode | null = node; n; n = n.parent) if (n.concealed) return true;
  return false;
}

export function markStyle(node: UiNode): void {
  if (node.styleDirty) return;
  node.styleDirty = true;
  node.ui.dirtyStyles.add(node);
  // The full pass takes in the bound values too.
  if (node.pendingPaint?.size) {
    node.pendingPaint.clear();
    node.ui.dirtyPaints.delete(node);
  }
}

export function markLayout(node: UiNode): void {
  invalidate(node);
}

/** Records any named signals read in the active computation onto `node` for inspection. */
export function recordBoundSignals(node: UiNode, bindingKey?: object): void {
  const named = currentNamedSources();
  if (bindingKey !== undefined) {
    if (!named || named.length === 0) {
      node.signalBindings?.delete(bindingKey);
      return;
    }
    let map = node.signalBindings;
    if (!map) {
      map = new Map();
      node.signalBindings = map;
    }
    const had = map.has(bindingKey);
    map.set(bindingKey, named);
    if (!had && getOwner()) {
      onCleanup(() => {
        node.signalBindings?.delete(bindingKey);
      });
    }
    return;
  }
  if (!named) return;
  const list = (node.signals ??= []);
  for (let i = 0; i < named.length; i++) {
    const entry = named[i]!;
    let seen = false;
    for (let j = 0; j < list.length; j++) {
      if (list[j]!.peek === entry.peek) {
        seen = true;
        break;
      }
    }
    if (!seen) list.push(entry);
  }
}

/** The node and everything below it, parents first. Nodes on their way out are not included. */
export function* walk(node: UiNode): Generator<UiNode> {
  yield node;
  for (const child of node.children) yield* walk(child);
}

export function isInside(node: UiNode | null, ancestor: UiNode): boolean {
  for (let n = node; n; n = n.parent) if (n === ancestor) return true;
  return false;
}

export const isUiNode = (value: unknown): value is UiNode =>
  value !== null && typeof value === "object" && "ui" in value && "paint" in value;

/** Drawing order: by `zIndex`, then as written. Nodes on their way out keep their place between the others. */
export function updatePainted(parent: UiNode, before: readonly UiNode[]): void {
  const order = [...parent.children];
  for (let i = 0; i < before.length; i++) {
    const node = before[i] as UiNode;
    if (node.parent !== parent || parent.children.includes(node)) continue;
    const previous = before[i - 1];
    const at = previous ? order.indexOf(previous) : -1;
    order.splice(at + 1, 0, node);
  }
  parent.painted = order.sort((a, b) => a.zIndex - b.zIndex);
  markPaint(parent);
}
