import { Box, Column, Grid, Row, Stack } from "./box";
import { For, Index, Show, Switch, ThemeProvider } from "./control";
import { Drawing } from "./drawing";
import { JSX_TAG, type JsxElement, type UiChild } from "./element";
import { Icon, Image, NineSlice } from "./image";
import type { UiNode } from "./node";
import { Scroll, VirtualList } from "./scroll";
import { isStyleKey } from "./style";
import { Text } from "./text";
import { Vector } from "./vector";
import { Draggable, DropTarget } from "./widgets/drag";
import { FloatingNumberLayer } from "./widgets/floatingNumbers";
import { Follow, Offscreen } from "./widgets/follow";
import { FocusScope } from "./widgets/overlay";
import { ViewportHud } from "./widgets/viewportHud";

/**
 * Component authoring conventions for `@takten/ui`:
 * - Render-callback components expect function `children`: `For`, `Index`, `VirtualList`, `ItemGrid`, `CardFan`, `ListBox`, `Tree`.
 * - Conditional / scoped containers accept either lazy JSX `children` or optional factory callbacks: `Show`, `Switch`, `Popover`, `Modal`, `ThemeProvider`, `Provide`, `RadioGroup`, `DragArea`, `FocusScope`.
 */
export namespace JSX {
  export type Element = UiChild;
  export type ElementType = (props: never) => UiChild;
  export interface ElementChildrenAttribute {
    children: {};
  }
  export interface IntrinsicAttributes {
    readonly key?: string | number | undefined;
  }
  export type LibraryManagedAttributes<_C, P> = "ref" extends keyof P
    ? P
    : P & { readonly ref?: (node: UiNode) => void };
  export type IntrinsicElements = Record<never, never>;
}

export type JsxComponent<P extends object = Record<string, unknown>> = (props: P) => UiChild;

export function Fragment(props: { readonly children?: UiChild }): UiChild {
  return props.children;
}

const GETTER_PREFIX = "__takten_get_";

const STYLE_OBJECT_PROPS = [
  "style",
  "hoverStyle",
  "focusStyle",
  "pressStyle",
  "disabledStyle",
] as const;

const REACTIVE_BOX_PROPS = new Set(["disabled", "focusable", "hit", "hitSlop", "label"]);

const BOX_PRIMITIVES = new Set<unknown>([
  Box,
  Row,
  Column,
  Grid,
  Stack,
  Text,
  Image,
  NineSlice,
  Icon,
  Drawing,
  Vector,
  Scroll,
  VirtualList,
  FocusScope,
  Draggable,
  DropTarget,
  Follow,
  Offscreen,
  FloatingNumberLayer,
  ViewportHud,
]);

const CONTROL_PRIMITIVES = new Set<unknown>([Show, Switch, For, Index, ThemeProvider]);

const EXTRA_PRIMITIVE_CONTROL_PROPS = new Map<unknown, readonly string[]>([
  [Image, ["src", "fit", "flipX", "flipY"]],
  [NineSlice, ["src"]],
  [Icon, ["name"]],
  [Text, ["textWrap", "maxLines", "visibleCharacters"]],
  [VirtualList, ["lanes"]],
  [ViewportHud, ["viewport", "safeArea", "occluded"]],
  [Follow, ["at", "visible"]],
  [Offscreen, ["at", "visible"]],
  [Vector, ["shape", "strokeWidth", "dashOffset"]],
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSignal(value: unknown): value is () => unknown {
  return typeof value === "function" && "peek" in value;
}

/**
 * Unwraps one thunk plus an optional inner `Signal`/`ReadSignal` for `Style`/`TextPart` values,
 * which are never callback functions.
 */
function resolveStylePropValue(fn: () => unknown): unknown {
  const value = fn();
  return typeof value === "function" ? (value as () => unknown)() : value;
}

function wrapStylePropValue(fn: () => unknown): () => unknown {
  return () => resolveStylePropValue(fn);
}

/**
 * Unwraps one thunk plus an explicit `Signal` (`peek` present), never invoking arbitrary callback values
 * stored inside signals (e.g., `<Show when={cbSignal}>`).
 */
function resolveControlInput(fn: () => unknown): unknown {
  const value = fn();
  return isSignal(value) ? value() : value;
}

function wrapControlInput(fn: () => unknown): () => unknown {
  return () => resolveControlInput(fn);
}

function flattenStyleInto(value: unknown, out: Record<string, unknown>): void {
  if (value === undefined || value === null || value === false) return;
  if (typeof value === "function") {
    const resolved = (value as () => unknown)();
    if (Array.isArray(resolved)) flattenStyleInto(resolved, out);
    else if (typeof resolved === "object" && resolved !== null) Object.assign(out, resolved);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      flattenStyleInto(value[i], out);
    }
    return;
  }
  if (typeof value === "object") {
    Object.assign(out, value);
  }
}

function resolveStyleThunk(fn: () => unknown): unknown {
  const raw = fn();
  const value = isSignal(raw) ? raw() : raw;
  if (!Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  flattenStyleInto(value, out);
  return out;
}

function wrapStyleThunk(fn: () => unknown): () => unknown {
  return () => resolveStyleThunk(fn);
}

function normalizeStyleObject(style: Record<string, unknown>): unknown {
  let hasFunction = false;
  for (const key in style) {
    if (Object.hasOwn(style, key) && typeof style[key] === "function") {
      hasFunction = true;
      break;
    }
  }
  if (!hasFunction) return style;

  const staticBase: Record<string, unknown> = {};
  const reactiveEntries: [string, () => unknown][] = [];
  let hasStatic = false;
  for (const key in style) {
    if (!Object.hasOwn(style, key)) continue;
    const value = style[key];
    if (typeof value === "function") {
      reactiveEntries.push([key, value as () => unknown]);
    } else {
      staticBase[key] = value;
      hasStatic = true;
    }
  }
  if (!hasStatic) {
    return () => {
      const out: Record<string, unknown> = {};
      for (let i = 0; i < reactiveEntries.length; i++) {
        const [key, fn] = reactiveEntries[i]!;
        out[key] = resolveStylePropValue(fn);
      }
      return out;
    };
  }
  return () => {
    const out: Record<string, unknown> = { ...staticBase };
    for (let i = 0; i < reactiveEntries.length; i++) {
      const [key, fn] = reactiveEntries[i]!;
      out[key] = resolveStylePropValue(fn);
    }
    return out;
  };
}

function normalizeStyleInput(value: unknown): unknown {
  if (typeof value === "function") {
    return wrapStyleThunk(value as () => unknown);
  }
  if (isPlainObject(value)) {
    return normalizeStyleObject(value);
  }
  return value;
}

function flattenAndNormalizeStyleArray(items: readonly unknown[], out: unknown[]): boolean {
  let changed = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (Array.isArray(item)) {
      changed = true;
      flattenAndNormalizeStyleArray(item, out);
    } else {
      const normalized = normalizeStyleInput(item);
      if (normalized !== item) changed = true;
      out.push(normalized);
    }
  }
  return changed;
}

function normalizeStyleArray(items: readonly unknown[]): unknown {
  const out: unknown[] = [];
  return flattenAndNormalizeStyleArray(items, out) ? out : items;
}

function normalizeTextChildren(value: unknown): unknown {
  if (typeof value === "function") {
    return wrapStylePropValue(value as () => unknown);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const normalized = normalizeTextChildren(item);
      if (normalized !== item) changed = true;
      return normalized;
    });
    return changed ? next : value;
  }
  return value;
}

function resolveGetterProps(raw: Record<string, unknown>): Record<string, unknown> {
  let hasGetter = false;
  for (const key in raw) {
    if (Object.hasOwn(raw, key) && key.startsWith(GETTER_PREFIX)) {
      hasGetter = true;
      break;
    }
  }
  if (!hasGetter) return raw;

  const out: Record<string, unknown> = {};
  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) continue;
    if (key.startsWith(GETTER_PREFIX)) {
      const propName = key.slice(GETTER_PREFIX.length);
      Object.defineProperty(out, propName, {
        get: raw[key] as () => unknown,
        enumerable: true,
        configurable: true,
      });
    } else {
      Object.defineProperty(out, key, {
        value: raw[key],
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return out;
}

/**
 * Resolves lazy `__takten_get_*` property getters on all components and normalizes reactive style
 * objects, array style thunks, and forwarded reactive thunks exclusively on known `@takten/ui`
 * primitives, preserving zero overhead for static props and untouched callbacks on custom components.
 * @internal
 */
export function normalizeJsxProps<P extends object>(
  type: JsxComponent<P>,
  props: P,
): Record<string, unknown> {
  const raw = resolveGetterProps(props as Record<string, unknown>);
  const rawType = type as unknown;

  if (!BOX_PRIMITIVES.has(rawType) && !CONTROL_PRIMITIVES.has(rawType)) {
    return raw;
  }

  let cloned: Record<string, unknown> | undefined;
  const setProp = (key: string, value: unknown): void => {
    cloned ??= { ...raw };
    cloned[key] = value;
  };

  if (BOX_PRIMITIVES.has(rawType)) {
    for (let i = 0; i < STYLE_OBJECT_PROPS.length; i++) {
      const key = STYLE_OBJECT_PROPS[i]!;
      const current = raw[key];
      if (current === undefined) continue;
      const normalized =
        key === "style" && Array.isArray(current)
          ? normalizeStyleArray(current)
          : normalizeStyleInput(current);
      if (normalized !== current) setProp(key, normalized);
    }

    for (const key in raw) {
      if (!Object.hasOwn(raw, key)) continue;
      const value = raw[key];
      if (typeof value === "function" && (isStyleKey(key) || REACTIVE_BOX_PROPS.has(key))) {
        setProp(key, wrapStylePropValue(value as () => unknown));
      }
    }

    const extraControlProps = EXTRA_PRIMITIVE_CONTROL_PROPS.get(rawType);
    if (extraControlProps) {
      for (let i = 0; i < extraControlProps.length; i++) {
        const key = extraControlProps[i]!;
        if (typeof raw[key] === "function") {
          setProp(key, wrapControlInput(raw[key] as () => unknown));
        }
      }
    }

    if (rawType === Text && raw.children !== undefined) {
      const normalizedChildren = normalizeTextChildren(raw.children);
      if (normalizedChildren !== raw.children) setProp("children", normalizedChildren);
    } else if (rawType === VirtualList && typeof raw.each === "function") {
      setProp("each", wrapControlInput(raw.each as () => unknown));
    }
  } else if (rawType === Show && typeof raw.when === "function") {
    setProp("when", wrapControlInput(raw.when as () => unknown));
  } else if (rawType === Switch && typeof raw.value === "function") {
    setProp("value", wrapControlInput(raw.value as () => unknown));
  } else if ((rawType === For || rawType === Index) && typeof raw.each === "function") {
    setProp("each", wrapControlInput(raw.each as () => unknown));
  } else if (rawType === ThemeProvider && typeof raw.theme === "function") {
    setProp("theme", wrapControlInput(raw.theme as () => unknown));
  }

  return cloned ?? raw;
}

export function jsx<P extends object>(type: JsxComponent<P>, props: P, _key?: string): UiChild {
  if ((type as unknown) === Fragment) return (props as { readonly children?: UiChild }).children;
  return {
    [JSX_TAG]: type as (props: never) => UiChild,
    props: normalizeJsxProps(type, props),
  } satisfies JsxElement;
}

export const jsxs = jsx;
