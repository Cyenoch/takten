import { logger } from "@takten/log";
import { currentNamedSources } from "@takten/signals";

import type { UiNode } from "./node";
import type { Ui } from "./ui";

const log = logger("ui");

/** Consecutive frames of signal-driven UI restyles/updates before emitting a dev warning. */
export const SIGNAL_WRITE_WARN_THRESHOLD = 12;

interface Tracker {
  lastFrame: number;
  consecutiveFrames: number;
  warned: boolean;
}

const trackersByUi = new WeakMap<Ui, WeakMap<object, Tracker>>();

function isVisibleInTree(node: UiNode): boolean {
  if (node.disposed || !node.styled) return false;
  if (node.paint.opacity <= 0) return false;
  let top: UiNode | null = null;
  for (let n: UiNode | null = node; n; n = n.parent) {
    if (n.disposed || n.layout.display === "none" || n.concealed || n.ui.leaving.has(n)) {
      return false;
    }
    top = n;
  }
  return top === node.ui.root;
}

/**
 * Dev-only detector for per-frame signal writes driving visible UI bindings.
 * Compiles away when `process.env.NODE_ENV === "production"`.
 */
export function recordSignalBindingWrite(
  node: UiNode,
  bindingKey: object,
  prop: string,
  sourceHint?: unknown,
): void {
  if (process.env.NODE_ENV === "production") return;
  const { ui } = node;
  if (ui.internalSignalWrites > 0 || !isVisibleInTree(node)) return;

  const named = currentNamedSources();
  const namedSource = named?.[0];
  const trackerKey: object =
    namedSource?.peek ??
    (typeof sourceHint === "function" && "peek" in sourceHint ? sourceHint : bindingKey);

  let map = trackersByUi.get(ui);
  if (!map) {
    map = new WeakMap();
    trackersByUi.set(ui, map);
  }
  let entry = map.get(trackerKey);
  if (!entry) {
    entry = { lastFrame: ui.frameSeq, consecutiveFrames: 1, warned: false };
    map.set(trackerKey, entry);
    return;
  }
  if (entry.warned) return;

  const frame = ui.frameSeq;
  if (entry.lastFrame === frame) return;
  entry.consecutiveFrames = entry.lastFrame === frame - 1 ? entry.consecutiveFrames + 1 : 1;
  entry.lastFrame = frame;

  if (entry.consecutiveFrames < SIGNAL_WRITE_WARN_THRESHOLD) return;
  entry.warned = true;

  if (!log.isEnabledFor("warning")) return;
  const signalName =
    namedSource?.name ??
    (typeof sourceHint === "function" &&
    "name" in sourceHint &&
    typeof (sourceHint as { readonly name?: unknown }).name === "string" &&
    (sourceHint as { readonly name: string }).name.length > 0
      ? (sourceHint as { readonly name: string }).name
      : prop);
  const nodeName = node.label ?? node.focusId ?? node.name;
  log.warn(
    "signal {signal} updated visible node {node} ({prop}) on {frames} consecutive frames; prefer animate(), transition, or Follow instead of per-frame signal writes",
    {
      signal: signalName,
      node: nodeName,
      prop,
      frames: entry.consecutiveFrames,
      ...(node.debugSource && {
        source: `${node.debugSource.file}:${node.debugSource.line}:${node.debugSource.column}`,
      }),
    },
  );
}
