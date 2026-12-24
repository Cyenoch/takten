import type { AssetPath } from "@takten/assets";

import { createNode } from "./create";
import type { UiChild } from "./element";
import { mountChildren } from "./mount";
import {
  markPaint,
  markStyle,
  recordBoundSignals,
  walk,
  type Interaction,
  type NavOverrides,
  type NodeHandlers,
  type StyleSources,
  type UiNode,
  type HitMode,
} from "./node";
import { read, signal, watch, type Reactive } from "@takten/signals";
import { isPaintOnlyKey, mergeStyles, queuePaint } from "./restyle";
import { recordSignalBindingWrite } from "./signalWarn";
import { isStyleKey, type Style } from "./style";

export type StyleInput = Reactive<Style | undefined>;

/** Every style key is also a prop, and every one of them may be a binding. */
export type StyleProps = { readonly [K in keyof Style]?: Reactive<Style[K]> };

export interface BoxProps extends StyleProps, Readonly<NodeHandlers> {
  /** Merged in order; style props win over all of them. */
  readonly style?: StyleInput | readonly StyleInput[];
  readonly hoverStyle?: StyleInput;
  /** While focused by keyboard or gamepad. */
  readonly focusStyle?: StyleInput;
  readonly pressStyle?: StyleInput;
  readonly disabledStyle?: StyleInput;
  /**
   * The state it appears from. Default: a fade, when it appears later than its surroundings. False: none. A
   * `transition` in here says how it appears; the same goes for `exit`.
   */
  readonly enter?: Style | false;
  /** The state it disappears into. Default: a fade for whatever is removed. False: none. */
  readonly exit?: Style | false;
  /** Children that appear together with an `enter` start this many seconds after one another. */
  readonly stagger?: number;
  /**
   * Elements with the same one are the same thing on two screens, or in a list and in the dialog it opens. Only the
   * newest is shown, and it moves from where the one before was. `transition` says how; default "spring".
   */
  readonly sharedId?: string;
  /** Keep previous holder visible while fading it out during a shared-element transition. */
  readonly crossfade?: boolean;
  readonly disabled?: Reactive<boolean | undefined>;
  /** Can be reached by keyboard and gamepad; `menu`: only in a `FocusScope`. Default: when it has `onPress` or `onNavigate`. */
  readonly focusable?: Reactive<boolean | "menu">;
  /** Takes the focus when it appears. */
  readonly autoFocus?: boolean;
  /** The name that `nav` and `ui.focusById` use. */
  readonly focusId?: string;
  /** Optional stable authoring/timeline identifier attached to the compiled `UiNode`. */
  readonly sourceId?: string;
  /** Overrides where the arrow keys lead from here. */
  readonly nav?: NavOverrides;
  /** Whether touches, clicks, keyboard and gamepad find it. Default "auto". */
  readonly hit?: Reactive<HitMode>;
  /** Reacts this many units beyond its edges. */
  readonly hitSlop?: Reactive<number>;
  /** For `onPress`, in place of the theme's; false is silent. */
  readonly pressSound?: AssetPath<"sound"> | false;
  /** Gets its state, so children can react to it. */
  readonly interaction?: Interaction;
  readonly onResize?: (width: number, height: number) => void;
  readonly role?: string;
  /** For assistive technology and the inspector, when the content does not say it. */
  readonly label?: Reactive<string | undefined>;
  readonly children?: UiChild;
  readonly ref?: (node: UiNode) => void;
}

export function createInteraction(): Interaction {
  return { hovered: signal(false), pressed: signal(false), focused: signal(false) };
}

const HANDLERS = [
  "onPress",
  "canPress",
  "onPressStart",
  "onPressEnd",
  "onLongPress",
  "onPointerDown",
  "onPointerMove",
  "onPointerUp",
  "onPointerCancel",
  "onHoverChange",
  "onFocusChange",
  "onNavigate",
  "onBack",
  "onShoulder",
  "onType",
] as const satisfies readonly (keyof NodeHandlers)[];

const STATES = [
  ["hoverStyle", "hover"],
  ["focusStyle", "focus"],
  ["pressStyle", "press"],
  ["disabledStyle", "disabled"],
] as const satisfies readonly (readonly [keyof BoxProps, keyof StyleSources])[];

/** Runs `apply` now, and again when the prop is a binding and changes. */
function bind<T>(node: UiNode, value: Reactive<T>, apply: (value: T) => void, prop: string): void {
  if (typeof value === "function") {
    const bindingKey = {};
    let initialized = false;
    let prev: T | undefined;
    watch(() => {
      const next = read(value);
      if (initialized && (typeof next !== "object" || next === null) && Object.is(next, prev)) {
        return;
      }
      prev = next;
      apply(next);
      recordBoundSignals(node, bindingKey);
      if (process.env.NODE_ENV !== "production") {
        if (initialized) recordSignalBindingWrite(node, bindingKey, prop, value);
        else initialized = true;
      }
    });
  } else {
    apply(value);
  }
}

/** Connects props to a node. Only the bindings among them cost anything later. */
export function bindBox(node: UiNode, props: BoxProps): void {
  const { sources, ui } = node;
  const own: Record<string, unknown> = {};
  sources.own = own;
  for (const [key, value] of Object.entries(props)) {
    if (!isStyleKey(key) || value === undefined) continue;
    const paintOnly = typeof value === "function" && isPaintOnlyKey(key);
    bind(
      node,
      value as Reactive<unknown>,
      (v) => {
        own[key] = v;
        if (!paintOnly || !queuePaint(node, key, v)) markStyle(node);
      },
      key,
    );
  }
  const { style } = props;
  if (style !== undefined) {
    const list = (Array.isArray(style) ? style : [style]) as readonly StyleInput[];
    const styleBindingKey = {};
    const reactive = list.some((s) => typeof s === "function");
    let initialized = false;
    const apply = () => {
      sources.style = mergeStyles(...list.map((s) => read(s)));
      markStyle(node);
      if (reactive) {
        recordBoundSignals(node, styleBindingKey);
        if (process.env.NODE_ENV !== "production") {
          if (initialized) recordSignalBindingWrite(node, styleBindingKey, "style");
          else initialized = true;
        }
      }
    };
    if (reactive) watch(apply);
    else apply();
  }
  for (const [prop, source] of STATES) {
    const value = props[prop];
    if (value === undefined) continue;
    bind<Style | undefined>(
      node,
      value,
      (v) => {
        sources[source] = v;
        markStyle(node);
      },
      prop,
    );
  }
  for (const key of HANDLERS) {
    if (props[key]) Object.assign(node.on, { [key]: props[key] });
  }
  node.enter = props.enter;
  node.exit = props.exit;
  node.stagger = props.stagger ?? 0;
  node.sharedId = props.sharedId;
  node.crossfade = props.crossfade ?? false;
  node.focusId = props.focusId;
  if (props.sourceId !== undefined) node.sourceId = props.sourceId;
  node.nav = props.nav;
  if (props.hitSlop !== undefined)
    bind(node, props.hitSlop, (v) => void (node.hitSlop = v), "hitSlop");
  node.pressSound = props.pressSound;
  if (props.pressSound) ui.services.prepareSound(props.pressSound);
  node.interaction = props.interaction;
  node.onResize = props.onResize;
  node.role = props.role;
  if (props.label !== undefined) bind(node, props.label, (v) => void (node.label = v), "label");
  node.focusable = Boolean(props.onPress ?? props.onNavigate);
  if (props.focusable !== undefined) {
    bind(
      node,
      props.focusable,
      (v) => {
        node.focusable = v;
        if (!v) ui.releaseFocusNode(node);
      },
      "focusable",
    );
  }
  if (props.hit !== undefined) {
    bind(
      node,
      props.hit,
      (v) => {
        if (v === node.hit) return;
        node.hit = v;
        if (!v.startsWith("ignore")) return;
        for (const n of v === "ignoreAll" ? walk(node) : [node]) {
          ui.pointer.release(n);
          ui.releaseFocusNode(n);
        }
      },
      "hit",
    );
  }
  if (props.disabled !== undefined) {
    bind(
      node,
      props.disabled,
      (v) => {
        const disabled = v ?? false;
        if (disabled === node.disabled) return;
        node.disabled = disabled;
        if (disabled) ui.releaseNode(node);
        markStyle(node);
        markPaint(node);
      },
      "disabled",
    );
  }
  if (props.autoFocus) {
    node.autoFocus = true;
    ui.focusWhenReady(node);
  }
  props.ref?.(node);
}

function container(name: string, base: Style) {
  return (props: BoxProps = {}, children?: UiChild): UiNode => {
    const node = createNode(name);
    const { ref } = props;
    const boxProps = base === NONE ? props : { ...props, style: [base, props.style ?? {}].flat() };
    bindBox(node, ref ? { ...boxProps, ref: undefined } : boxProps);
    mountChildren(node, children ?? props.children);
    ref?.(node);
    return node;
  };
}
const NONE: Style = {};

/** Children from top to bottom, as wide as the box. */
export const Box = container("Box", NONE);
/** Children side by side, vertically centred. */
export const Row = container("Row", { direction: "row", align: "center" });
export const Column = container("Column", NONE);
export const Grid = container("Grid", { display: "grid" });
/** Children on top of each other. `justify` and `align` place them horizontally and vertically. */
export const Stack = container("Stack", { display: "stack" });

/** Takes the free space between its neighbours. */
export function Spacer(): UiNode {
  const node = createNode("Spacer");
  bindBox(node, { grow: 1 });
  return node;
}
