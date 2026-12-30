import { CommandError, defineCommand } from "@takten/commands";
import {
  bindLevelObjects,
  entitiesOf,
  isLocalId,
  own,
  isObject,
  prefabFamily,
} from "@takten/scene";
import { Schema } from "effect";
import { scatterPoints } from "../sampling";
import { cellRandom } from "../seed";

const positive = Schema.Finite.check(Schema.isGreaterThan(0));
const bounds = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: positive,
  height: positive,
});

/** Stable cell IDs reserve hand-moved instances during regeneration. */
export const scatterObjects = defineCommand(
  "tilemap.scatterObjects",
  "Scatter prefab variants outside excluded regions, preserving existing instance edits.",
  Schema.Struct({
    file: Schema.String,
    group: Schema.NonEmptyString,
    seed: Schema.Int,
    area: bounds,
    spacing: positive,
    variants: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
    replace: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    exclude: Schema.optionalKey(Schema.Array(bounds)),
  }),
  (draft, { file, group, seed, area, spacing, variants, exclude = [], replace = {} }) => {
    const fail = (message: string): never => {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: file + " " + group + ": " + message,
      });
    };
    const cols = Math.ceil(area.width / spacing) + 1,
      rows = Math.ceil(area.height / spacing) + 1;
    if (
      !isLocalId(group) ||
      spacing < 1e-9 ||
      spacing > 1e9 ||
      cols * rows > 10000 ||
      [area.x, area.y, area.x + area.width, area.y + area.height].some(
        (v) => Math.abs(v / spacing) > 0x7fffffff,
      )
    )
      return fail("invalid group or area exceeds the 10000-cell placement limit");
    const scene = draft.document(file);
    const entities = { ...entitiesOf(scene) };
    const blocked = (x: number, y: number) =>
      exclude.some((r) => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height);
    const points = scatterPoints({ seed, spacing, density: (x, y) => (blocked(x, y) ? 0 : 1) })(
      area,
    );
    const reserved = new Set<string>();
    const resolved = draft.resolve(file);
    const selected = new Set(Object.keys(replace));
    for (const [id, root] of resolved.instances) {
      const placement = own(entities, id)?.placement;
      if (
        !isObject(placement) ||
        placement.kind !== "scatter" ||
        placement.source !== group ||
        id !== group + "-" + placement.id
      )
        continue;
      const transform = resolved.entities.get(root)?.components.Transform2D;
      if (transform)
        reserved.add(
          Math.floor(Number(transform.x ?? 0) / spacing) +
            "-" +
            Math.floor(Number(transform.y ?? 0) / spacing),
        );
    }
    const objects = points.flatMap(({ x, y }) => {
      const column = Math.floor(x / spacing),
        row = Math.floor(y / spacing);
      const id = "cell-" + column + "-" + row;
      const key = group + "-" + id;
      const existing = own(entities, key);
      if (existing) {
        const placement = existing.placement;
        if (
          !isObject(placement) ||
          placement.kind !== "scatter" ||
          placement.source !== group ||
          placement.id !== id ||
          typeof existing.prefab !== "string"
        )
          throw new CommandError({
            code: "CONFLICT",
            message: file + " " + key + " is occupied by an unrelated entity",
          });
        if (selected.delete(key)) {
          const variant = replace[key]!;
          if (
            !variants.includes(variant) ||
            prefabFamily(draft.documents, existing.prefab) !==
              prefabFamily(draft.documents, variant)
          )
            return fail(key + " requires a variant in the same prefab family");
          entities[key] = { ...existing, prefab: variant };
        }
        return [];
      }
      if (reserved.has(column + "-" + row)) return [];
      const type = String(Math.floor(cellRandom(seed, column, row, 4) * variants.length));
      return [{ id, type, x, y, rotation: 0, width: 0, height: 0, data: {} }];
    });
    if (selected.size) return fail("missing replacement targets: " + [...selected].join(", "));
    const rules = Object.fromEntries(variants.map((prefab, i) => [String(i), { prefab }]));
    const { instances, places } = bindLevelObjects(
      draft.registry,
      (path) => draft.resolve(path),
      { [group]: { x: 0, y: 0, objects } },
      rules,
    );
    for (const [id, instance] of Object.entries(instances))
      entities[id] = {
        ...instance,
        placement: {
          kind: "scatter",
          source: group,
          id: places.get(id)!.object.id,
          baseline: instance.overrides!,
        },
      };
    draft.replace(file, { ...scene, entities });
  },
);
