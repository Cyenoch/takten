import {
  isNullEntity,
  utf8ByteLength,
  type AnyComponentDef,
  type AnyDataComponentDef,
  type AnyScalarFieldDef,
  type EntityId,
  type ScalarLogicalValue,
  type World,
} from "@takten/ecs";
import { GlobalTransform2D, Transform2D } from "@takten/transform";

import { Library } from "./library";
import { nameIndices, type NameList, type ResolveAsset } from "./load";
import { sceneEntity } from "./scenes";
import { refreshTransformTrees, type SceneInstance } from "./spawn";

export type SceneTimelineTargetResolver =
  | SceneInstance
  | ReadonlyMap<string, EntityId>
  | Readonly<Record<string, EntityId>>
  | ((targetId: string) => EntityId | undefined);

export interface EntityTimelineTargetRef {
  readonly kind: string;
  readonly id: string;
  readonly property: string;
}

export interface EntityTimelineApplyContext {
  readonly timeline: string;
  readonly time: number;
  readonly scrub: boolean;
}

export interface EntityTimelineTargetContext extends EntityTimelineApplyContext {
  readonly valueType: "number" | "integer" | "color" | "colorAlpha" | "discrete";
}

export interface EntityTimelineAdapterOptions {
  readonly world?: World;
  readonly app?: {
    readonly world: World;
    readonly components: ReadonlyMap<string, AnyComponentDef>;
  };
  readonly components?: ReadonlyMap<string, AnyComponentDef> | readonly AnyComponentDef[];
  readonly targets?: SceneTimelineTargetResolver;
  readonly names?: Readonly<Record<string, NameList>>;
  /** Optional `"Component.field" -> listName` map for resolving un-encoded enum/flag strings at runtime. */
  readonly fieldNames?: Readonly<Record<string, string>>;
  /** Optional `"Component.field" -> assetKind` map (e.g. `{ "Sprite.texture": "texture" }`) for resolving asset paths at runtime. */
  readonly fieldAssetKinds?: Readonly<Record<string, string>>;
  readonly flagFields?: ReadonlySet<string> | readonly string[];
  readonly resolveAsset?: ResolveAsset;
  readonly missingTarget?: "error" | "ignore";
}

const COMPONENT_FIELD_RE = /^([^:.]+)\.([^:.]+)$/;

function buildComponentMap(
  input: ReadonlyMap<string, AnyComponentDef> | readonly AnyComponentDef[] | undefined,
): ReadonlyMap<string, AnyComponentDef> {
  if (!input) return new Map([[Transform2D.name, Transform2D]]);
  if (input instanceof Map) return input;
  const map = new Map<string, AnyComponentDef>();
  for (const def of input as readonly AnyComponentDef[]) map.set(def.name, def);
  return map;
}

function resolveTargetEntity(
  resolver: SceneTimelineTargetResolver | undefined,
  world: World,
  targetId: string,
): EntityId | undefined {
  if (resolver === undefined) {
    return world.hasResource(Library) ? sceneEntity(world, targetId) : undefined;
  }
  if (typeof resolver === "function") return resolver(targetId);
  if (resolver instanceof Map) return resolver.get(targetId);
  if ("entities" in resolver && resolver.entities instanceof Map) {
    return resolver.entities.get(targetId);
  }
  const map = resolver as Readonly<Record<string, EntityId>>;
  return Object.hasOwn(map, targetId) ? map[targetId] : undefined;
}

function rgbaToPacked(
  rgba: readonly [number, number, number, number],
  includeAlpha: boolean,
): number {
  const r = Math.max(0, Math.min(255, Math.round(rgba[0]))) & 0xff;
  const g = Math.max(0, Math.min(255, Math.round(rgba[1]))) & 0xff;
  const b = Math.max(0, Math.min(255, Math.round(rgba[2]))) & 0xff;
  if (!includeAlpha) return ((r << 16) | (g << 8) | b) >>> 0;
  const a = Math.max(0, Math.min(255, Math.round(rgba[3] * 255))) & 0xff;
  return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

function isIntegerStorageKind(kind: AnyScalarFieldDef["kind"]): boolean {
  return (
    kind === "i8" ||
    kind === "u8" ||
    kind === "i16" ||
    kind === "u16" ||
    kind === "i32" ||
    kind === "u32"
  );
}

/**
 * Thin Entity Component target adapter plugging into `@takten/animation`'s unified timeline kernel.
 * Resolves entities by stable scene/prefab name or part ref, validates `enumField`/`shortString`/component
 * fields, writes directly to ECS fields, and refreshes `GlobalTransform2D` hierarchies cleanly.
 */
export function createEntityTimelineAdapter(options: EntityTimelineAdapterOptions) {
  const world = options.world ?? options.app?.world;
  if (!world) {
    throw new Error("[scene] createEntityTimelineAdapter requires `world` or `app`");
  }
  const components = buildComponentMap(options.components ?? options.app?.components);
  const missingTarget = options.missingTarget ?? "error";
  const flagFields =
    options.flagFields instanceof Set ? options.flagFields : new Set(options.flagFields ?? []);
  const canRefreshTransforms = Object.hasOwn(world.stats().componentCounts, GlobalTransform2D.name);
  const touchedTransforms: EntityId[] = [];
  const seenTransforms = new Set<EntityId>();

  return {
    beginApply(): void {
      touchedTransforms.length = 0;
      seenTransforms.clear();
    },

    apply(
      target: EntityTimelineTargetRef,
      value: number | boolean | string | readonly [number, number, number, number],
      context: EntityTimelineTargetContext,
    ): void {
      const fail = (what: string): never => {
        throw new Error(
          `[scene] EntityTimelineAdapter(${context.timeline}): entity "${target.id}", ${target.property}: ${what}`,
        );
      };

      const eid = resolveTargetEntity(options.targets, world, target.id);
      if (eid === undefined || isNullEntity(eid)) {
        if (missingTarget === "ignore") return;
        throw new Error(
          `[scene] EntityTimelineAdapter(${context.timeline}): cannot resolve target entity "${target.id}"`,
        );
      }
      if (!world.isAlive(eid)) {
        if (missingTarget === "ignore") return;
        throw new Error(
          `[scene] EntityTimelineAdapter(${context.timeline}): target entity "${target.id}" (${eid}) is not alive`,
        );
      }

      const match = COMPONENT_FIELD_RE.exec(target.property);
      if (!match) {
        return fail('expected "<Component>.<field>" property path');
      }
      const componentName = match[1]!;
      const fieldName = match[2]!;
      const def = components.get(componentName);
      if (!def) {
        return fail(
          `the App has no component "${componentName}"; pass app or components to createEntityTimelineAdapter`,
        );
      }
      if (def.storage === "tag") {
        return fail(`"${componentName}" is a tag component and has no fields`);
      }
      const dataDef = def as AnyDataComponentDef;
      if (!world.has(eid, dataDef)) {
        return fail(`entity "${target.id}" does not have component "${componentName}"`);
      }
      const fieldDef = Object.hasOwn(dataDef.schema, fieldName)
        ? dataDef.schema[fieldName]
        : undefined;
      if (!fieldDef) {
        return fail(`${componentName} has no field "${fieldName}"`);
      }
      if (fieldDef.isFixedArray || fieldDef.kind === "eid") {
        return fail(`field type cannot be animated by timeline tracks`);
      }

      let writeVal: ScalarLogicalValue;
      if (Array.isArray(value)) {
        writeVal = rgbaToPacked(
          value as readonly [number, number, number, number],
          context.valueType === "colorAlpha",
        );
      } else if (fieldDef.symbols !== undefined) {
        if (typeof value !== "string" || !fieldDef.symbols.includes(value)) {
          return fail(`unknown symbol ${JSON.stringify(value)}`);
        }
        writeVal = value;
      } else if (fieldDef.stringBytes !== undefined) {
        if (typeof value !== "string") {
          return fail(`expected string, got ${JSON.stringify(value)}`);
        }
        const bytes = utf8ByteLength(value);
        if (bytes > fieldDef.stringBytes) {
          return fail(
            `string ${JSON.stringify(value)} is ${bytes} UTF-8 bytes, exceeding ${fieldDef.stringBytes}`,
          );
        }
        writeVal = value;
      } else if (typeof value === "string") {
        const listName = options.fieldNames?.[target.property];
        const assetKind = options.fieldAssetKinds?.[target.property];
        if (listName !== undefined) {
          const list = options.names?.[listName];
          if (!list) return fail(`missing names list "${listName}"`);
          const indices = nameIndices(listName, list);
          if (flagFields.has(target.property)) {
            let bits = 0;
            for (const item of value.split(" ")) {
              if (item === "") continue;
              const idx = indices.get(item);
              if (idx === undefined) return fail(`unknown ${listName} "${item}"`);
              bits |= 1 << idx;
            }
            writeVal = bits >>> 0;
          } else {
            const idx = indices.get(value);
            if (idx === undefined) return fail(`unknown ${listName} "${value}"`);
            writeVal = idx;
          }
        } else if (assetKind !== undefined) {
          if (!options.resolveAsset) {
            return fail(
              `asset field of kind "${assetKind}" requires resolveAsset on createEntityTimelineAdapter`,
            );
          }
          writeVal = value === "" ? 0 : options.resolveAsset(assetKind, value);
        } else {
          return fail(
            options.resolveAsset
              ? `missing asset kind for "${target.property}"; pass fieldAssetKinds to createEntityTimelineAdapter`
              : `un-encoded string value ${JSON.stringify(value)} for numeric field`,
          );
        }
      } else if (typeof value === "number" && isIntegerStorageKind(fieldDef.kind)) {
        writeVal = Math.round(value);
      } else {
        writeVal = value as ScalarLogicalValue;
      }

      world.setField(eid, dataDef, fieldName as never, writeVal as never);
      if (dataDef.id === Transform2D.id && !seenTransforms.has(eid)) {
        seenTransforms.add(eid);
        touchedTransforms.push(eid);
      }
    },

    endApply(context: EntityTimelineApplyContext): void {
      if (canRefreshTransforms && touchedTransforms.length > 0) {
        refreshTransformTrees(world, touchedTransforms, context.scrub);
      }
      touchedTransforms.length = 0;
      seenTransforms.clear();
    },

    reset(): void {
      touchedTransforms.length = 0;
      seenTransforms.clear();
    },
  };
}
