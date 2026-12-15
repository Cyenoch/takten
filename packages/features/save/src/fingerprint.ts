import { hashString } from "@takten/math";
import { Schema as EffectSchema } from "effect";

import { kindInternal } from "./internal";
import { isObject } from "./json";
import type { SaveKind } from "./kind";
import type { Schema } from "./parse";

/**
 * For tests: notices a released version whose schema was edited. `released` has the fingerprint of every version that
 * players have. Each problem says what to do; empty if all is well. Defaults may change without a new version and do
 * not count. The code of refinements, transforms and migrations is not seen: `checkSamples` runs it.
 */
export function checkSchemas<S extends Schema>(
  kind: SaveKind<S>,
  released: Readonly<Record<number, string>>,
): string[] {
  const problems: string[] = [];
  for (const { version, schema } of kindInternal(kind).versions) {
    const now = fingerprint(schema);
    const before = released[version];
    if (before === undefined) {
      problems.push(`"${kind.name}" version ${version} is new: add ${version}: "${now}"`);
    } else if (before !== now) {
      problems.push(
        `"${kind.name}" version ${version} was changed (now "${now}"): undo that and add version ${kind.version + 1}`,
      );
    }
  }
  for (const version of Object.keys(released).map(Number)) {
    if (version > kind.version) {
      problems.push(`"${kind.name}" version ${version} was released and is gone`);
    }
  }
  return problems;
}

const IGNORED_META = new Set(["default", "title", "description", "examples"]);
const MAP_KEYWORDS = new Set(["properties", "definitions", "$defs", "dependentRequired"]);

function fingerprint(schema: Schema): string {
  const doc = EffectSchema.toJsonSchemaDocument(schema, {
    onExcessProperty: "error",
  });
  return hashString(JSON.stringify(sorted({ schema: doc.schema, definitions: doc.definitions })))
    .toString(16)
    .padStart(8, "0");
}

/** The order in which fields are written down means nothing, nor do metadata annotations. */
function sorted(value: unknown, isEntryMap = false): unknown {
  if (Array.isArray(value)) return value.map((item) => sorted(item));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => isEntryMap || !IGNORED_META.has(key))
      .sort()
      .map((key) => {
        const entry = value[key];
        if (!isEntryMap && key === "required" && Array.isArray(entry)) {
          return [key, [...entry].sort()];
        }
        return [key, sorted(entry, !isEntryMap && MAP_KEYWORDS.has(key))];
      }),
  );
}
