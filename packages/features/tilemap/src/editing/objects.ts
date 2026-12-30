import {
  CommandError,
  defineCommand,
  readerKind,
  type DataKind,
  type Draft,
  dataEqual,
  getData,
  setAt,
} from "@takten/commands";
import {
  bindLevelObjects,
  entitiesOf,
  own,
  isObject,
  prefabFamily,
  type JsonValue,
  type JsonObject,
  type LevelRegion,
  type LevelBinding,
} from "@takten/scene";
import { Schema } from "effect";

export interface LevelPlan {
  readonly file: string;
  readonly sources: Readonly<Record<string, string>>;
  readonly rules: Readonly<Record<string, LevelBinding>>;
  readonly unitsPerPixel?: number;
}

/** Replay source changes field by field. Manual transforms are local until explicitly reset. */
function synchronize(
  id: string,
  previous: JsonObject,
  instance: JsonObject,
  origin: JsonObject,
  accept: Set<string>,
): JsonObject {
  const base = origin.baseline as JsonObject;
  const fields = instance.overrides as JsonObject;
  let doc: JsonObject = { entities: { [id]: previous } };
  for (const root of new Set([...Object.keys(base), ...Object.keys(fields)])) {
    const old = base[root] as JsonObject | undefined,
      incoming = fields[root] as JsonObject | undefined;
    for (const name of new Set([...Object.keys(old ?? {}), ...Object.keys(incoming ?? {})])) {
      const original = old?.[name] as JsonObject | undefined,
        next = incoming?.[name] as JsonObject | undefined;
      for (const key of new Set([...Object.keys(original ?? {}), ...Object.keys(next ?? {})])) {
        const before = original?.[key],
          value = next?.[key];
        const at = id + "." + name + "." + key;
        const path = ["entities", id, "overrides", root, name, key];
        const local = getData(doc, path);
        const accepted = accept.delete(at);
        if (dataEqual(local, value) || (!accepted && dataEqual(before, value))) continue;
        if (!accepted && !dataEqual(local, before)) {
          if (name === "Transform2D") continue;
          throw new CommandError({
            code: "CONFLICT",
            message:
              at +
              " changed locally to " +
              JSON.stringify(local) +
              ", incoming " +
              JSON.stringify(value) +
              ". Include the field in acceptSource to replace it.",
          });
        }
        const result = setAt(doc, path, value as JsonValue | undefined);
        if (!result?.document)
          throw new CommandError({
            code: "CONFLICT",
            message: "missing override destination " + at,
          });
        doc = result.document;
      }
    }
  }
  return { ...entitiesOf(doc)[id]!, placement: { ...origin, baseline: fields } };
}

const placeObjects = defineCommand(
  "tilemap.placeObjects",
  "Place or update linked objects. Use replace for selected variants and acceptSource for conflicting object.Component.field values.",
  Schema.Struct({
    file: Schema.String,
    sources: Schema.Record(Schema.String, Schema.String),
    rules: Schema.Record(
      Schema.String,
      Schema.Struct({
        prefab: Schema.String,
        fields: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
    unitsPerPixel: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
    selection: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1))),
    acceptSource: Schema.optionalKey(Schema.Array(Schema.String)),
    replace: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  (draft, { file, sources, rules, unitsPerPixel, replace = [], selection, acceptSource = [] }) => {
    const seen = new Set<string>();
    const regions = Object.fromEntries(
      Object.entries(sources).map(([region, path]) => {
        if (draft.kindOf(path)?.suffix !== ".objects.json")
          throw new CommandError({
            code: "INVALID_INPUT",
            message: path + " is not an object layer export",
          });
        const level = draft.dataFile(path) as unknown as LevelRegion;
        if (seen.has(path) || (level.region !== undefined && level.region !== region))
          throw new CommandError({
            code: "CONFLICT",
            message: path + " must occur once under its region key " + (level.region ?? region),
          });
        seen.add(path);
        return [region, level];
      }),
    );
    const { instances, places } = bindLevelObjects(
      draft.registry,
      (path) => draft.resolve(path),
      regions,
      rules,
      unitsPerPixel,
    );
    const scene = draft.document(file);
    const entities = { ...entitiesOf(scene) };
    const selected = new Set(replace);
    const accept = new Set(acceptSource);
    const chosen = selection && new Set(selection);
    for (const [id, instance] of Object.entries(instances)) {
      if (chosen && !chosen.delete(id)) continue;
      const previous = own(entities, id);
      const place = places.get(id)!;
      const source = sources[place.region]!;
      const placement = { kind: "map", source, id: place.object.id, baseline: instance.overrides! };
      if (!previous) {
        entities[id] = { ...instance, placement };
        continue;
      }
      const origin = previous.placement;
      if (
        typeof previous.prefab !== "string" ||
        !isObject(origin) ||
        origin.kind !== "map" ||
        origin.source !== source ||
        origin.id !== place.object.id
      ) {
        if (dataEqual(previous, instance)) {
          entities[id] = { ...instance, placement };
          continue;
        }
        throw new CommandError({
          code: "CONFLICT",
          message: file + " " + id + " is occupied by another entity",
        });
      }
      const prefab = place.binding.prefab;
      if (prefabFamily(draft.documents, previous.prefab) !== prefabFamily(draft.documents, prefab))
        throw new CommandError({
          code: "CONFLICT",
          message: id + " needs a variant from the same prefab family as " + previous.prefab,
        });
      const next = synchronize(id, previous, instance, origin, accept);
      entities[id] = selected.delete(id) ? { ...next, prefab } : next;
    }
    if (accept.size)
      throw new CommandError({
        code: "CONFLICT",
        message: "Missing source fields: " + [...accept].join(", "),
      });
    if (chosen?.size)
      throw new CommandError({
        code: "CONFLICT",
        message: "Missing source objects: " + [...chosen].join(", "),
      });
    if (selected.size)
      throw new CommandError({
        code: "CONFLICT",
        message: "Missing replacement targets: " + [...selected].join(", "),
      });
    const priorIssues = new Set(draft.resolve(file).diagnostics.map((d) => JSON.stringify(d)));
    draft.replace(file, { ...scene, entities });
    const issues = draft
      .resolve(file)
      .diagnostics.filter((d) => !priorIssues.has(JSON.stringify(d)));
    if (issues.length)
      throw new CommandError({ code: "CONFLICT", message: issues[0]!.message, issues });
  },
  { kinds: [".objects.json"] },
);

export const mapObjectsKind: DataKind = {
  ...readerKind({
    suffix: ".objects.json",
    commands: [placeObjects],
    read(r) {
      if (r.has("imported")) r.at("imported").at("source").string();
      if (r.has("region")) r.at("region").string();
      r.at("x").number();
      r.at("y").number();
      for (const object of r.at("objects").list()) {
        object.at("id").string();
        object.at("type").string();
        const data = object.at("data");
        if (typeof data.value !== "object" || data.value === null || Array.isArray(data.value))
          data.fail("expected an object");
        for (const key of ["x", "y", "rotation", "width", "height"]) object.at(key).number();
      }
    },
  }),
  importSource(data) {
    const imported = (data as { imported?: { source?: string } }).imported;
    return imported?.source ? { owner: imported.source, commands: [placeObjects.name] } : undefined;
  },
  checkWrite(file) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: file + " belongs to its map source. Use tilemap.placeObjects to edit instances.",
    });
  },
};

/** Share one set of mappings between the panel, the CLI and MCP. */
export function mapObjectsKindWithBindings(plan: LevelPlan) {
  const bound = {
    ...placeObjects,
    apply(draft: Draft, raw: unknown) {
      const input = raw as typeof placeObjects.input.Type;
      if (
        input.file !== plan.file ||
        !dataEqual(input.sources, plan.sources) ||
        (input.unitsPerPixel ?? 1) !== (plan.unitsPerPixel ?? 1) ||
        Object.keys(input.rules).length !== Object.keys(plan.rules).length
      )
        throw new CommandError({
          code: "CONFLICT",
          message: "Expected the complete placement plan for " + plan.file,
        });
      for (const [type, rule] of Object.entries(plan.rules)) {
        const next = own(input.rules, type);
        if (
          !next ||
          !dataEqual(next.fields, rule.fields) ||
          prefabFamily(draft.documents, next.prefab) !== prefabFamily(draft.documents, rule.prefab)
        )
          throw new CommandError({
            code: "CONFLICT",
            message:
              type +
              " needs its registered field bindings and a variant from the " +
              rule.prefab +
              " family",
          });
      }
      placeObjects.apply(draft, input);
    },
  };
  return { ...mapObjectsKind, commands: [bound], levelPlan: plan };
}
