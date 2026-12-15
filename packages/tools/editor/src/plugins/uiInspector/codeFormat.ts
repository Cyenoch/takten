import { logger } from "@takten/log";
import type { InspectedNode, Style, UiNode } from "@takten/ui";

import type { EditorService } from "../../client/editor";
import type { PlayRun } from "../../client/play/run";

const log = logger("editor");

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const INDENT = "  ";

export interface FormatStyleOverridesOptions {
  /** Output style: `"object"` produces `{ ... }`, `"jsxProp"` produces `style={{ ... }}`. Default `"object"`. */
  readonly mode?: "object" | "jsxProp";
}

export interface UiStyleWritebackTarget {
  readonly nodeId: number;
  readonly nodeName: string;
  readonly debugSource?: { readonly file: string; readonly line: number; readonly column: number };
  readonly overrides: Style;
  readonly code: string;
  readonly liveNode: UiNode;
  readonly inspectedNode: InspectedNode;
  readonly run?: PlayRun;
}

export interface UiStyleWritebackResult {
  readonly applied: boolean;
  readonly message?: string;
}

/**
 * Pluggable writeback adapter for live UI Inspector style overrides (for example `.ui.json` or JSX source targets).
 * Registered via `EditorService.uiWriteback(adapter, owner)`.
 */
export interface UiStyleWritebackAdapter {
  readonly id: string;
  readonly title: string;
  /** Higher priority wins when multiple adapters match; ties break in favor of the latest registered adapter. */
  readonly order?: number;
  canWriteBack(target: UiStyleWritebackTarget, editor: EditorService): boolean;
  writeBack(
    target: UiStyleWritebackTarget,
    editor: EditorService,
  ): UiStyleWritebackResult | void | Promise<UiStyleWritebackResult | void>;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasDefinedValue(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return true;
  if (isPlainRecord(value)) {
    return Object.values(value).some(hasDefinedValue);
  }
  return typeof value === "string" || typeof value === "boolean" || value === null;
}

function formatKey(key: string): string {
  return IDENTIFIER_RE.test(key) ? key : JSON.stringify(key);
}

function formatValue(value: unknown, depth: number): string | null {
  if (value === undefined) return null;
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items = value
      .map((item) => formatValue(item, depth + 1))
      .filter((entry): entry is string => entry !== null);
    if (items.length === 0) return "[]";
    const singleLine = `[${items.join(", ")}]`;
    if (!singleLine.includes("\n") && singleLine.length <= 64) return singleLine;
    const childPad = INDENT.repeat(depth + 1);
    const closePad = INDENT.repeat(depth);
    return `[\n${items.map((item) => `${childPad}${item},`).join("\n")}\n${closePad}]`;
  }
  if (isPlainRecord(value)) {
    return formatRecord(value, depth);
  }
  return null;
}

function formatRecord(record: Readonly<Record<string, unknown>>, depth: number): string | null {
  const keys = Object.keys(record)
    .filter((key) => hasDefinedValue(record[key]))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.length === 0) return null;
  const childPad = INDENT.repeat(depth + 1);
  const closePad = INDENT.repeat(depth);
  const lines: string[] = [];
  for (const key of keys) {
    const formatted = formatValue(record[key], depth + 1);
    if (formatted === null) continue;
    lines.push(`${childPad}${formatKey(key)}: ${formatted},`);
  }
  if (lines.length === 0) return null;
  return `{\n${lines.join("\n")}\n${closePad}}`;
}

/**
 * Formats active non-destructive UI style overrides into deterministic, paste-ready TypeScript/JSX code.
 * Returns `null` when `overrides` is empty or contains only `undefined` / cleared entries.
 */
export function formatStyleOverridesAsCode(
  overrides: Style | undefined,
  options: FormatStyleOverridesOptions = {},
): string | null {
  if (!overrides || !isPlainRecord(overrides)) return null;
  const formatted = formatRecord(overrides as Readonly<Record<string, unknown>>, 0);
  if (formatted === null) return null;
  return options.mode === "jsxProp" ? `style={${formatted}}` : formatted;
}

/** Selects the highest-priority writeback adapter eligible for `target`, or `null` when none matches. */
export function selectUiWritebackAdapter(
  adapters: readonly UiStyleWritebackAdapter[],
  target: UiStyleWritebackTarget,
  editor: EditorService,
  onError?: (adapter: UiStyleWritebackAdapter, error: unknown) => void,
): UiStyleWritebackAdapter | null {
  let chosen: UiStyleWritebackAdapter | null = null;
  let chosenOrder = -Infinity;
  for (const adapter of adapters) {
    const rawOrder = adapter.order;
    if (rawOrder !== undefined && (typeof rawOrder !== "number" || !Number.isFinite(rawOrder))) {
      log.warn("Ignoring UI writeback adapter {id} with non-finite order {order}", {
        id: adapter.id,
        order: String(rawOrder),
      });
      continue;
    }
    let eligible = false;
    try {
      eligible = Boolean(adapter.canWriteBack(target, editor));
    } catch (error) {
      log.warn("UI writeback adapter {id} threw in canWriteBack: {message}", {
        id: adapter.id,
        message: error instanceof Error ? error.message : String(error),
      });
      onError?.(adapter, error);
      continue;
    }
    if (!eligible) continue;
    const order = rawOrder ?? 0;
    if (chosen === null || order >= chosenOrder) {
      chosen = adapter;
      chosenOrder = order;
    }
  }
  return chosen;
}

/** Dispatches a UI style override writeback through `adapter` and normalizes the result. */
export async function dispatchUiWriteback(
  adapter: UiStyleWritebackAdapter,
  target: UiStyleWritebackTarget,
  editor: EditorService,
): Promise<UiStyleWritebackResult> {
  const raw = await adapter.writeBack(target, editor);
  if (raw && typeof raw === "object" && typeof raw.applied === "boolean") {
    return raw;
  }
  return { applied: true };
}
