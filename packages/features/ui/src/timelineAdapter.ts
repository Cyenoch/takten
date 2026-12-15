import { v2 } from "@takten/math";

import { isInside, markPaint, type UiNode } from "./node";
import type { Ui } from "./ui";

export const UI_TIMELINE_PROPERTIES = [
  "x",
  "y",
  "scale",
  "scaleX",
  "scaleY",
  "rotation",
  "opacity",
  "color",
  "reveal",
  "visible",
] as const;

export type UiTimelineProperty = (typeof UI_TIMELINE_PROPERTIES)[number];

export type UiTimelineTargetResolver =
  | UiNode
  | Ui
  | { readonly nodesById: ReadonlyMap<string, UiNode> }
  | ReadonlyMap<string, UiNode>
  | Readonly<Record<string, UiNode>>
  | ((targetId: string) => UiNode | undefined);

export interface UiTimelineTargetRef {
  readonly kind: string;
  readonly id: string;
  readonly property: string;
}

export interface UiTimelineTargetContext {
  readonly timeline: string;
  readonly time: number;
  readonly scrub: boolean;
  readonly valueType: "number" | "integer" | "color" | "colorAlpha" | "discrete";
}

export interface UiNodeTimelineAdapterOptions {
  readonly targets?: UiTimelineTargetResolver;
  readonly ui?: Ui;
  /**
   * `"error"` (default): throw contextual error if a tracked node id cannot be resolved.
   * `"ignore"`: skip unresolved or disposed target nodes.
   */
  readonly missingTarget?: "error" | "ignore";
}

function isUiInstance(value: unknown): value is Ui {
  return value !== null && typeof value === "object" && "root" in value && "onFrame" in value;
}

function isUiNodeInstance(value: unknown): value is UiNode {
  return value !== null && typeof value === "object" && "ui" in value && "paint" in value;
}

function findNodeInSubtree(root: UiNode, targetId: string): UiNode | undefined {
  let focusFallback: UiNode | undefined;
  const stack: UiNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!node.disposed) {
      if (node.sourceId === targetId) return node;
      if (focusFallback === undefined && node.focusId === targetId) focusFallback = node;
    }
    const { children } = node;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!);
    }
  }
  return focusFallback;
}

type UiNumericPaintKey =
  "x" | "y" | "scale" | "scaleX" | "scaleY" | "rotate" | "opacity" | "reveal";

function resolveNumericPaintKey(property: string): UiNumericPaintKey | undefined {
  switch (property) {
    case "x":
    case "y":
    case "scale":
    case "scaleX":
    case "scaleY":
    case "opacity":
    case "reveal":
      return property;
    case "rotation":
      return "rotate";
    default:
      return undefined;
  }
}

type StoredPreStyleValue = number | boolean | readonly [number, number, number, number];

function isRgbaTuple(value: unknown): value is readonly [number, number, number, number] {
  return Array.isArray(value) && value.length === 4;
}

function clonePreStyleValue(
  value: number | boolean | string | readonly [number, number, number, number],
): StoredPreStyleValue {
  if (isRgbaTuple(value)) {
    return [value[0], value[1], value[2], value[3]] as const;
  }
  return value as number | boolean;
}

/**
 * Thin UI Node ID target adapter plugging into `@takten/animation`'s unified timeline kernel.
 * Drives TSX-produced `UiNode`s by stable `sourceId` (or `focusId` fallback) directly on
 * `node.paint` / `node.targets` / `node.concealed` with zero per-frame signal writes,
 * zero restyles, zero layout passes, and graceful mid-timeline unmount handling.
 */
export function createUiNodeTimelineAdapter(options: UiNodeTimelineAdapterOptions = {}) {
  const resolver = options.targets ?? options.ui;
  const missingTarget = options.missingTarget ?? "error";
  const treeCache = new Map<string, WeakRef<UiNode>>();
  const resolvedOnce = new Set<string>();
  const retiredTargets = new Set<string>();
  const queuedPreStyle = new WeakSet<UiNode>();
  const pendingPreStyle = new Map<UiNode, Map<string, StoredPreStyleValue>>();
  let hasActivePose = false;
  let disposed = false;

  const resolveTarget = (targetId: string): UiNode | undefined => {
    if (retiredTargets.has(targetId) || resolver === undefined) return undefined;

    let node: UiNode | undefined;
    if (typeof resolver === "function") {
      node = resolver(targetId);
    } else if (resolver instanceof Map) {
      node = resolver.get(targetId);
    } else if ("nodesById" in resolver && resolver.nodesById instanceof Map) {
      node = resolver.nodesById.get(targetId);
    } else if (isUiInstance(resolver) || isUiNodeInstance(resolver)) {
      const root = isUiInstance(resolver) ? resolver.root : resolver;
      const cached = treeCache.get(targetId)?.deref();
      if (cached !== undefined) {
        if (cached.disposed) {
          treeCache.delete(targetId);
          retiredTargets.add(targetId);
          return undefined;
        }
        if (cached === root || isInside(cached, root)) {
          return cached;
        }
        treeCache.delete(targetId);
      } else {
        treeCache.delete(targetId);
      }
      const found = findNodeInSubtree(root, targetId);
      if (found) {
        treeCache.set(targetId, new WeakRef(found));
        resolvedOnce.add(targetId);
        return found;
      }
      if (resolvedOnce.has(targetId)) {
        retiredTargets.add(targetId);
      }
      return undefined;
    } else {
      const record = resolver as Readonly<Record<string, UiNode>>;
      node = Object.hasOwn(record, targetId) ? record[targetId] : undefined;
    }

    if (node) {
      if (node.disposed) {
        retiredTargets.add(targetId);
        return undefined;
      }
      resolvedOnce.add(targetId);
    } else if (resolvedOnce.has(targetId)) {
      retiredTargets.add(targetId);
    }
    return node;
  };

  const applyPropertyToNode = (
    node: UiNode,
    property: string,
    value: StoredPreStyleValue,
    timeline: string,
    targetId: string,
  ): void => {
    if (property === "visible") {
      if (typeof value !== "boolean") {
        throw new Error(
          `[ui] UiNodeTimelineAdapter(${timeline}): target "${targetId}".visible expects boolean, got ${typeof value}`,
        );
      }
      const concealed = !value;
      if (node.concealed !== concealed) {
        node.concealed = concealed;
        markPaint(node);
      }
      return;
    }

    if (property === "reveal") {
      const val =
        typeof value === "boolean"
          ? value
            ? 1
            : 0
          : typeof value === "number"
            ? v2.clamp(value, 0, 1)
            : Number.NaN;
      if (!Number.isFinite(val)) {
        throw new Error(
          `[ui] UiNodeTimelineAdapter(${timeline}): target "${targetId}".reveal expects boolean or number`,
        );
      }
      node.paint.reveal = val;
      node.targets.reveal = val;
      markPaint(node);
      return;
    }

    if (property === "color") {
      if (!isRgbaTuple(value)) {
        throw new Error(
          `[ui] UiNodeTimelineAdapter(${timeline}): target "${targetId}".color expects RGBA color value`,
        );
      }
      node.paint.color = [value[0], value[1], value[2], value[3]];
      node.targets.color = [value[0], value[1], value[2], value[3]];
      markPaint(node);
      return;
    }

    const paintKey = resolveNumericPaintKey(property);
    if (!paintKey || typeof value !== "number") {
      throw new Error(
        `[ui] UiNodeTimelineAdapter(${timeline}): unsupported UI property "${property}" or non-numeric value for "${targetId}"`,
      );
    }
    const finalVal = paintKey === "opacity" ? v2.clamp(value, 0, 1) : value;
    node.paint[paintKey] = finalVal;
    node.targets[paintKey] = finalVal;
    markPaint(node);
  };

  return {
    beginApply(): void {
      if (!disposed) hasActivePose = true;
    },

    apply(
      target: UiTimelineTargetRef,
      value: number | boolean | string | readonly [number, number, number, number],
      context: UiTimelineTargetContext,
    ): void {
      if (disposed) return;
      const node = resolveTarget(target.id);
      if (!node || node.disposed) {
        if (retiredTargets.has(target.id) || missingTarget === "ignore") return;
        throw new Error(
          `[ui] UiNodeTimelineAdapter(${context.timeline}): cannot resolve target UI node "${target.id}"`,
        );
      }

      const coerced = value as StoredPreStyleValue;
      applyPropertyToNode(node, target.property, coerced, context.timeline, target.id);

      if (!node.styled) {
        let map = pendingPreStyle.get(node);
        if (!map) {
          map = new Map();
          pendingPreStyle.set(node, map);
        }
        map.set(target.property, clonePreStyleValue(value));
        if (!queuedPreStyle.has(node)) {
          queuedPreStyle.add(node);
          node.queued.push(() => {
            queuedPreStyle.delete(node);
            const props = pendingPreStyle.get(node);
            pendingPreStyle.delete(node);
            if (disposed || !hasActivePose || node.disposed || !props) return;
            for (const [prop, val] of props) {
              applyPropertyToNode(node, prop, val, context.timeline, target.id);
            }
          });
        }
      }
    },

    reset(): void {
      hasActivePose = false;
      retiredTargets.clear();
      pendingPreStyle.clear();
    },

    dispose(): void {
      disposed = true;
      hasActivePose = false;
      treeCache.clear();
      resolvedOnce.clear();
      retiredTargets.clear();
      pendingPreStyle.clear();
    },
  };
}
