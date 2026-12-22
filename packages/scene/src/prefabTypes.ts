import { documentKind, PREFAB_SUFFIX } from "./ids";
import type { DocumentSet } from "./document";
import { DocumentError } from "./errors";
import { compareKeys, sortedKeys } from "./json";
import {
  fieldWriteError,
  type ComponentRegistry,
  type ComponentType,
  type FieldType,
  type ScalarFieldType,
} from "./registry";
import { resolveDocument } from "./resolve";

const HEADER = "// Generated from *.prefab. Do not edit.";

const key = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));

function scalar(type: ScalarFieldType): string {
  // Code passes `layers.index("ui")` or a bus, which are numbers.
  if (type.kind === "enum" && type.names !== undefined) return "number";
  if (type.kind === "enum" && type.symbols) {
    return sortedKeys(type.values)
      .map((v) => JSON.stringify(v))
      .join(" | ");
  }
  if (type.kind === "enum") return [...new Set(Object.values(type.values))].join(" | ");
  if (type.kind === "asset" && type.maxBytes !== undefined) return "string";
  if (type.kind === "entity") return "EntityId";
  // A mask: the bits of the names, as the component stores them.
  if (type.kind === "flags") return "number";
  return type.kind === "boolean" ? "boolean" : "number";
}

function field(type: FieldType): string {
  if (type.kind !== "list") return scalar(type);
  const item = scalar(type.item);
  return `readonly ${item.includes("|") ? `(${item})` : item}[]`;
}

const hasFields = (type: ComponentType | undefined): type is ComponentType =>
  type !== undefined &&
  [...type.fields.keys()].some((field) => fieldWriteError(type, field, "source") === null);

/** `prefabs/enemies/bat.prefab` is `prefabs["enemies/bat"]`. */
export function prefabName(file: string): string {
  return file.slice(0, -PREFAB_SUFFIX.length).replace(/^prefabs\//, "");
}

/**
 * The text of a TypeScript module that exports `prefabFiles`, to be passed to `compilePrefabs`. Its types
 * list what each prefab contains, so that `spawnPrefab` rejects wrong names and values at compile time.
 */
export function generatePrefabTypes(documents: DocumentSet, registry: ComponentRegistry): string {
  const used = new Map<string, ComponentType>();
  const files = new Map<string, string>();
  const shapes: string[] = [];
  const prefabs = [...documents.keys()].filter((file) => documentKind(file) === "prefab");
  for (const file of prefabs.sort((a, b) => compareKeys(prefabName(a), prefabName(b)))) {
    const name = prefabName(file);
    const other = files.get(name);
    if (other) throw new Error(`[scene] ${other} and ${file} would both be prefabs["${name}"]`);
    files.set(name, file);
    const { entities, diagnostics } = resolveDocument(documents, registry, file);
    const errors = diagnostics.filter((d) => d.severity === "error");
    if (errors.length > 0) throw new DocumentError({ issues: errors });
    const lines: string[] = [];
    for (const entity of entities.values()) {
      const types = sortedKeys(entity.components)
        .map((c) => registry.get(c))
        .filter(hasFields);
      if (types.length === 0) {
        lines.push(`    ${key(entity.id)}: never;`);
        continue;
      }
      for (const type of types) used.set(type.name, type);
      const names = types.map((type) => JSON.stringify(type.name)).join(" | ");
      lines.push(`    ${key(entity.id)}: Pick<Components, ${names}>;`);
    }
    shapes.push(`  ${key(name)}: {\n${lines.join("\n")}\n  };`);
  }
  const components = sortedKeys(Object.fromEntries(used)).map((name) => {
    const component = used.get(name)!;
    const fields = [...component.fields]
      .filter(([field]) => fieldWriteError(component, field, "source") === null)
      .map(([f, type]) => `    ${key(f)}: ${field(type)};`);
    return `  ${key(name)}: {\n${fields.join("\n")}\n  };`;
  });
  const block = (lines: readonly string[]) =>
    lines.length > 0 ? `{\n${lines.join("\n")}\n}` : "{}";
  const entries = [...files].map(([name, file]) => `  ${key(name)}: ${JSON.stringify(file)},`);
  const body = components.join("\n");
  return [
    HEADER,
    ...(body.includes("EntityId") ? [`import type { EntityId } from "@takten/ecs";`] : []),
    `import type { PrefabFiles } from "@takten/scene";`,
    "",
    ...(components.length > 0 ? [`interface Components ${block(components)}`, ""] : []),
    `export interface PrefabShapes ${block(shapes)}`,
    "",
    `export const prefabFiles: PrefabFiles<PrefabShapes> = ${block(entries)};`,
    "",
  ].join("\n");
}
