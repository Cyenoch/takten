import { textOf, type DocumentSet } from "./document";
import { DocumentError, jsonPointer } from "./errors";
import { isLocalId, prefabFile } from "./ids";
import { compareKeys, isObject, own, type JsonObject, type JsonValue } from "./json";
import { fieldWriteError, normalizeField, type ComponentRegistry } from "./registry";
import type { ResolvedDocument } from "./resolve";

/** Source coordinates use the top-left map origin, in pixels. Rotation is clockwise in radians. */
export interface LevelObject {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  readonly data: Readonly<Record<string, unknown>>;
}
export interface LevelRegion {
  readonly region?: string;
  readonly x: number;
  readonly y: number;
  readonly objects: readonly LevelObject[];
}
export type LevelBinding = {
  readonly prefab: string;
  readonly fields?: Readonly<Record<string, string>>;
};

/** All variants of a base prefab share the same authoring contract. */
export function prefabFamily(documents: DocumentSet, ref: string): string {
  const visited = new Set<string>();
  while (!visited.has(ref)) {
    visited.add(ref);
    const file = prefabFile(ref);
    const doc = documents.get(file);
    if (!doc)
      throw new DocumentError({ issues: [{ file, path: "/base", message: "missing prefab" }] });
    const parent = textOf(doc, "base");
    if (!parent) return ref;
    ref = parent;
  }
  throw new DocumentError({
    issues: [{ file: prefabFile(ref), path: "/base", message: "cyclic prefab family" }],
  });
}

/** Resolve every source key before evaluating a single field, including links to later regions. */
export function bindLevelObjects(
  registry: ComponentRegistry,
  resolve: (file: string) => ResolvedDocument,
  regions: Readonly<Record<string, LevelRegion>>,
  rules: Readonly<Record<string, LevelBinding>>,
  unitsPerPixel = 1,
) {
  if (!Number.isFinite(unitsPerPixel) || unitsPerPixel <= 0)
    throw new Error("unitsPerPixel must be positive");
  const places = new Map<string, { region: string; object: LevelObject; binding: LevelBinding }>();
  const unbound: string[] = [];
  const key = (region: string, id: string) => region + "-" + id;
  const sourceIds = new Set<string>();
  for (const [region, level] of Object.entries(regions)) {
    for (const object of level.objects) {
      const id = key(region, object.id);
      if (!isLocalId(region) || sourceIds.has(id))
        throw new DocumentError({
          issues: [
            {
              file: region,
              path: "/objects",
              message: "invalid or duplicate object identity " + id,
            },
          ],
        });
      sourceIds.add(id);
      const binding = own(rules, object.type);
      if (!binding) {
        unbound.push(id);
        continue;
      }
      if (!isLocalId(object.id))
        throw new DocumentError({
          issues: [{ file: region, path: "/objects", message: "invalid bound object ID " + id }],
        });
      places.set(id, { region, object, binding });
    }
  }
  const instances = Object.fromEntries(
    [...places]
      .sort(([a], [b]) => compareKeys(a, b))
      .map(([id, { region, object, binding }]) => {
        const file = prefabFile(binding.prefab);
        const fail = (property: string, to: string, reason: string): never => {
          throw new DocumentError({
            issues: [
              {
                file,
                path: jsonPointer(["objects", id, property]),
                message:
                  id + " property " + property + " to " + binding.prefab + " " + to + ": " + reason,
              },
            ],
          });
        };
        const prefab = resolve(file);
        const root = prefab.root ?? fail("type", binding.prefab, "missing prefab root");
        const components = prefab.entities.get(root)?.components;
        if (!components?.Transform2D) fail("position", "Transform2D", "missing component on root");
        const level = regions[region]!;
        const fields: Record<string, Record<string, JsonValue>> = Object.create(null);
        fields.Transform2D = {
          x: (level.x + object.x) * unitsPerPixel,
          y: (level.y + object.y) * unitsPerPixel,
          rotation: object.rotation,
        };
        for (const [property, to] of Object.entries(binding.fields ?? {})) {
          const [component = "", field = ""] = to.split(".");
          const type = registry.get(component);
          const target = type?.fields.get(field);
          if (!type || !target || !own(components, component) || to !== component + "." + field)
            return fail(property, to, "unknown prefab field");
          const denied = fieldWriteError(type, field, "source");
          if (denied) fail(property, to, denied);
          const out = (fields[component] ??= {});
          if (Object.hasOwn(out, field)) fail(property, to, "duplicate assignment");
          let value: unknown =
            property === "$width"
              ? object.width * unitsPerPixel
              : property === "$height"
                ? object.height * unitsPerPixel
                : own(object.data, property);
          if (target.kind === "entity") {
            const dest = isObject(value) ? value.entityIid : value;
            const scope = isObject(value) ? value.levelIid : region;
            if (
              typeof scope !== "string" ||
              !(typeof dest === "string" || typeof dest === "number")
            )
              return fail(property, to, "expected an object ID or LDtk entity reference");
            const ref = key(scope, String(dest));
            const place = places.get(ref);
            if (!place || place.region !== scope || place.object.id !== String(dest))
              return fail(property, to, "unresolved object " + ref);
            value = ref;
          }
          const normalized = normalizeField(target, value, "full", (reason) =>
            fail(property, to, reason),
          );
          if (normalized !== undefined) out[field] = normalized;
        }
        const instance: JsonObject = { prefab: binding.prefab, overrides: { [root]: fields } };
        return [id, instance] as const;
      }),
  );
  return { instances, places, unbound: unbound.sort(compareKeys) };
}
