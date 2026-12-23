import type { ComponentType, FieldType } from "@takten/scene";

import { t, titleText } from "./messages";

/** One line of a component: a field, or two that belong together. */
export interface FieldLine {
  readonly fields: readonly [string] | readonly [string, string];
  readonly label: string;
  /** Short names of the two. */
  readonly axes: readonly [string, string] | null;
  readonly unit: string | null;
  readonly group: string | null;
  readonly advanced: boolean;
  /** Shown only in the live Inspector. */
  readonly playOnly: boolean;
  /** Everything it can be found by, in lower case. */
  readonly text: string;
}

const PAIRS: readonly [RegExp, (stem: string) => string, "xy" | "size"][] = [
  [/^(.*)X$/, (stem) => `${stem}Y`, "xy"],
  [/^(.*V)x$/, (stem) => `${stem}y`, "xy"],
  [/^(|v|n)x$/, (stem) => `${stem}y`, "xy"],
  [/^(.*)Width$/, (stem) => `${stem}Height`, "size"],
  [/^()width$/, () => "height", "size"],
];

const isPairable = (type: FieldType | undefined) =>
  type?.kind === "number" || type?.kind === "integer" || type?.kind === "boolean";

/** The field that stands on the same line. */
function partnerOf(
  { fields, labels, name: component }: ComponentType,
  name: string,
  taken: ReadonlySet<string>,
) {
  // Keep each axis of a 3D pose independent of the two-axis aspect lock.
  if (component === "Transform3D") return null;
  for (const [first, second, axes] of PAIRS) {
    const stem = first.exec(name)?.[1];
    if (stem === undefined) continue;
    const other = second(stem);
    if (taken.has(other)) continue;
    const [a, b] = [labels.get(name), labels.get(other)];
    const fits =
      isPairable(fields.get(name)) &&
      fields.get(name)?.kind === fields.get(other)?.kind &&
      a?.group === b?.group &&
      a?.advanced === b?.advanced &&
      a?.role === b?.role &&
      a?.initialOnly === b?.initialOnly &&
      a?.hidden === b?.hidden &&
      a?.debug === b?.debug;
    if (fits) return { other, axes };
  }
  return null;
}

/** What "Anchor X" and "Anchor Y" have in common. */
function commonName(a: string, b: string): string {
  let length = 0;
  while (length < a.length && a[length] === b[length]) length++;
  return a.slice(0, length).trim();
}

/** Collapses paired size titles (e.g. `Display width` + `Display height` -> `Display size`) so labels stay on one line. */
function sizePairName(first: string, second: string): string {
  if (/width$/i.test(first) && /height$/i.test(second)) {
    const prefix = commonName(first.replace(/width$/i, ""), second.replace(/height$/i, ""));
    return prefix ? `${prefix} size` : "Size";
  }
  return `${first} × ${second}`;
}

function lineOf(
  type: ComponentType,
  fields: FieldLine["fields"],
  axes: "xy" | "size" | null,
): FieldLine {
  const titles = fields.map((field) => titleText(type.labels.get(field)?.title, field));
  const [first = "", second = ""] = titles;
  const both = axes === "size" ? sizePairName(first, second) : commonName(first, second);
  const english = fields.map((field) => type.labels.get(field)?.title.en ?? "");
  const label = type.labels.get(fields[0]);
  const playOnly = label?.role !== "authored" || label.hidden;
  // Numbers without names say little, and there can be many.
  const isRaw = playOnly && type.fields.get(fields[0])?.kind === "list";
  const resolvedLabel = axes ? both || `${first} / ${second}` : first;
  return {
    fields,
    label: resolvedLabel,
    axes: axes && (axes === "size" ? t.components.sizeAxes : ["X", "Y"]),
    unit: label?.unit?.en ?? null,
    group: label?.group ?? null,
    advanced: isRaw || (label?.advanced ?? false),
    playOnly,
    text: [...fields, ...titles, ...english, resolvedLabel].join(" ").toLowerCase(),
  };
}

function linesOf(type: ComponentType): readonly FieldLine[] {
  const lines: FieldLine[] = [];
  const taken = new Set<string>();
  for (const name of type.fields.keys()) {
    const label = type.labels.get(name);
    if (!label || taken.has(name)) continue;
    const pair = partnerOf(type, name, taken);
    const fields = pair ? ([name, pair.other] as const) : ([name] as const);
    for (const field of fields) taken.add(field);
    lines.push(lineOf(type, fields, pair?.axes ?? null));
  }
  return lines;
}

const known = new WeakMap<ComponentType, readonly FieldLine[]>();

export function fieldLines(type: ComponentType): readonly FieldLine[] {
  let lines = known.get(type);
  if (!lines) known.set(type, (lines = linesOf(type)));
  return lines;
}

/** The part of a line whose fields are `wanted`; null if none is. */
export function partOf(
  type: ComponentType,
  line: FieldLine,
  wanted: (field: string) => boolean,
): FieldLine | null {
  const fields = line.fields.filter(wanted);
  const [field] = fields;
  if (field === undefined) return null;
  return fields.length === line.fields.length ? line : lineOf(type, [field], null);
}
