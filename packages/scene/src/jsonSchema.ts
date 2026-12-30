import { LOCAL_ID, PREFAB_REF } from "./ids";
import { sortedKeys } from "./json";
import {
  F32_MAX,
  colorPattern,
  fieldWriteError,
  type ComponentRegistry,
  type ComponentType,
  type FieldType,
  type ScalarFieldType,
} from "./registry";

type Schema = { readonly [key: string]: unknown };

const ID = LOCAL_ID.source;
const ENTITY_PATH = `^${ID.slice(1, -1)}(/${ID.slice(1, -1)})*$`;

const object = (properties: Schema, required: readonly string[] = []): Schema => ({
  type: "object",
  properties,
  ...(required.length > 0 && { required }),
  additionalProperties: false,
});
const map = (pattern: string, value: Schema): Schema => ({
  type: "object",
  propertyNames: { pattern },
  additionalProperties: value,
});
const ENTITY: Schema = { type: "string", pattern: ENTITY_PATH };
const ref = (name: string): Schema => ({ $ref: `#/$defs/${name}` });

function scalar(type: ScalarFieldType): Schema {
  switch (type.kind) {
    case "boolean":
      return { type: "boolean" };
    case "enum":
      return { enum: sortedKeys(type.values) };
    case "flags": {
      const name = `(${sortedKeys(type.values).join("|")})`;
      return {
        type: "string",
        pattern: `^(${name}( ${name})*)?$`,
        description: `${type.names} names`,
      };
    }
    case "color":
      return {
        type: "string",
        pattern: colorPattern(type.alpha),
        description: type.alpha ? "#rrggbb or #rrggbbaa" : "#rrggbb",
      };
    case "asset":
      return type.maxBytes !== undefined
        ? {
            type: "string",
            maxLength: type.maxBytes,
            description: `Short UTF-8 string (max ${type.maxBytes} bytes)`,
          }
        : { type: "string", description: `Path of a ${type.asset}, or "" for none` };
    case "entity":
      return { anyOf: [ENTITY, { type: "null" }] };
    default:
      return {
        type: type.kind,
        ...(type.min > -F32_MAX && { minimum: type.min }),
        ...(type.max < F32_MAX && { maximum: type.max }),
      };
  }
}

function field(type: FieldType, mode: "full" | "override"): Schema {
  if (type.kind !== "list") return { ...scalar(type), default: type.default };
  const item = scalar(type.item);
  const items = map(ID, mode === "full" ? item : { anyOf: [item, { type: "null" }] });
  // In an override removed items (null) do not count towards the capacity, which a schema cannot express.
  return mode === "full" ? { ...items, maxProperties: type.capacity } : items;
}

function component(type: ComponentType, mode: "full" | "override"): Schema {
  if (type.relation && !type.relation.optional) {
    return object({ target: ENTITY }, mode === "full" ? ["target"] : []);
  }
  const properties: Record<string, Schema> = {};
  for (const [name, of] of type.fields) {
    if (fieldWriteError(type, name, "source")) continue;
    const label = type.labels.get(name)!;
    properties[name] = {
      ...field(of, mode),
      ...(label.description && { description: label.description }),
      ...(label.hidden && { "x-takten-hidden": true }),
      ...(label.unit && { "x-takten-unit": label.unit.en }),
      ...("step" in of && { "x-takten-step": of.step }),
    };
  }
  return object(properties);
}

/**
 * JSON Schema (2020-12) of `*.scene` or `*.prefab`, for completion and checks in text editors.
 * It describes documents at the current component versions; run `migrateDocuments` on older ones.
 * Rules between parts of a file (a parent that exists, the root of a prefab) are only checked by the parser.
 */
export function generateJsonSchema(kind: "scene" | "prefab", registry: ComponentRegistry): string {
  const types = registry.list();
  const mentions = (mode: "full" | "override"): Schema =>
    Object.fromEntries(types.map((t) => [t.name, ref(`${mode}.${t.name}`)]));
  const prefab: Schema = {
    type: "string",
    pattern: PREFAB_REF.source,
    description: "Prefab path without .prefab",
  };
  const authored = (mode: "full" | "override") => ({
    ...mentions(mode),
    components: object(mentions(mode)),
    presentation: object({ components: object(mentions(mode)) }, ["components"]),
  });
  const domain = { enum: ["game", "presentation"] };
  const dynamicBinding = object(
    {
      sources: { type: "array", items: ENTITY, minItems: 1, uniqueItems: true },
      appearances: { type: "array", items: { type: "string", pattern: ID }, uniqueItems: true },
    },
    ["sources"],
  );
  const placement = object(
    {
      kind: { enum: ["map", "scatter"] },
      source: { type: "string", minLength: 1 },
      id: { type: "string", pattern: ID },
      baseline: { type: "object" },
    },
    ["kind", "source", "id", "baseline"],
  );
  const layer: Schema = {
    overrides: map(ENTITY_PATH, object(authored("override"))),
    added: map(ENTITY_PATH, {
      anyOf: [
        object(authored("full")),
        object({ parent: ENTITY, domain, ...authored("full") }, ["parent"]),
        object({ parent: ENTITY, prefab, placement, ...layerRefs() }, ["parent", "prefab"]),
      ],
    }),
    removed: map(ENTITY_PATH, {
      anyOf: [{ const: true }, { type: "object", additionalProperties: { const: true } }],
    }),
  };
  const versions = map(ID, { type: "integer", minimum: 1 });
  const entities = map(ID, {
    anyOf: [
      object({ parent: ENTITY, domain, ...authored("full") }),
      object({ parent: ENTITY, prefab, placement, ...layerRefs() }, ["prefab"]),
    ],
  });
  const ui = map(
    ID,
    object(
      {
        id: { type: "string", minLength: 1 },
        layer: { type: "string", minLength: 1 },
        order: { type: "number" },
        props: { type: "object" },
      },
      ["id"],
    ),
  );
  const root =
    kind === "scene"
      ? object({ entities, ui, versions }, ["entities"])
      : {
          anyOf: [
            object({ root: { type: "string", pattern: ID }, entities, dynamicBinding, versions }, [
              "root",
              "entities",
            ]),
            object({ base: prefab, ...layerRefs(), dynamicBinding, versions }, ["base"]),
          ],
        };
  const $defs: Record<string, unknown> = { ...layer };
  for (const type of types) {
    $defs[`full.${type.name}`] = component(type, "full");
    $defs[`override.${type.name}`] = component(type, "override");
  }
  const $schema = "https://json-schema.org/draft/2020-12/schema";
  return `${JSON.stringify({ $schema, ...root, $defs }, null, 2)}\n`;
}

function layerRefs(): Schema {
  return { overrides: ref("overrides"), added: ref("added"), removed: ref("removed") };
}
