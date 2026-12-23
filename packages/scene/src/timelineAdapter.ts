import { validateModelSelection3D, type ModelDescriptor3D } from "@takten/assets";
import {
  isNullEntity,
  utf8ByteLength,
  type AnyComponentDef,
  type AnyDataComponentDef,
  type AnyScalarFieldDef,
  type EntityId,
  type FieldAuthoringMetadata,
  type ScalarLogicalValue,
  type World,
} from "@takten/ecs";
import { affine3D, type Pose3D } from "@takten/math";
import { GlobalTransform2D, Transform2D, Transform3D } from "@takten/transform";

import { Library } from "./library";
import { nameIndices, type NameList, type ResolveAsset } from "./load";
import { sceneEntity } from "./scenes";
import {
  refreshSpatialTrees,
  refreshTransformTrees,
  registeredComponents,
  type SceneInstance,
} from "./spawn";

declare const ENGINE_SPATIAL_SCENE: boolean;

/** The same ownership rule applies to source tracks and live playback, including scrubbing. */
export function animationWriteError(
  field?: Pick<FieldAuthoringMetadata, "role" | "initialOnly">,
): string | undefined {
  if (field?.initialOnly) return "initial values cannot be animated";
  if (field?.role === "state" || field?.role === "derived")
    return "system-owned fields cannot be animated";
  return undefined;
}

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
  /** Model metadata for validating scene and clip selectors against the sampled source. */
  readonly model?: (handle: number) => ModelDescriptor3D | undefined;
  readonly missingTarget?: "error" | "ignore";
}

const COMPONENT_FIELD_RE = /^([^:.]+)\.([^:.]+)$/;

function buildComponentMap(
  input: ReadonlyMap<string, AnyComponentDef> | readonly AnyComponentDef[] | undefined,
): ReadonlyMap<string, AnyComponentDef> {
  if (!input) {
    const defaults = new Map<string, AnyComponentDef>([[Transform2D.name, Transform2D]]);
    if (typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE) {
      defaults.set(Transform3D.name, Transform3D);
    }
    return defaults;
  }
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

interface SpatialEdit {
  readonly location: string;
  pose?: Pose3D;
  readonly fields: Map<AnyDataComponentDef, Record<string, ScalarLogicalValue>>;
}

function applySpatialEdits(
  world: World,
  components: ReadonlyMap<string, AnyComponentDef>,
  edits: ReadonlyMap<EntityId, SpatialEdit>,
  model: EntityTimelineAdapterOptions["model"],
): void {
  const transforms: EntityId[] = [];
  for (const [id, edit] of edits) {
    if (edit.pose) {
      try {
        affine3D.normalizeRotation(edit.pose);
      } catch (cause) {
        throw new Error(`${edit.location} Transform3D: ${String(cause)}`, { cause });
      }
      transforms.push(id);
    }
    if (!model || !edit.fields.size) continue;
    const sampled = (name: string) => {
      const def = components.get(name);
      if (!def || def.storage === "tag" || !world.has(id, def)) return undefined;
      return { ...world.get(id, def), ...edit.fields.get(def) };
    };
    const selected = sampled("Model3D");
    if (!selected) throw new Error(`${edit.location} requires Model3D`);
    const descriptor = model(selected.source as number);
    if (!descriptor) continue;
    const scene = selected.scene as string;
    const playback = sampled("ModelAnimation3D");
    validateModelSelection3D(edit.location, descriptor, { scene, clip: playback?.clip as string });
    if (playback?.clip2) {
      validateModelSelection3D(edit.location + " ModelAnimation3D.clip2", descriptor, {
        scene,
        clip: playback.clip2 as string,
      });
    }
  }
  for (const [id, edit] of edits) {
    if (edit.pose) world.set(id, Transform3D, edit.pose);
    for (const [def, fields] of edit.fields) world.set(id, def, fields);
  }
  refreshSpatialTrees(world, transforms);
}

/**
 * Thin Entity Component target adapter plugging into `@takten/animation`'s unified timeline kernel.
 * Resolves entities by stable scene/prefab name or part ref, validates `enumField`/`shortString`/component
 * fields, and refreshes the affected hierarchies once all tracks have been sampled.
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
  const canRefreshTransforms = registeredComponents(world).has(GlobalTransform2D.name);
  const body = components.get("RigidBody3D");
  const hasBodies = registeredComponents(world).has("RigidBody3D");
  // A later pose conflict must also discard earlier scalar tracks from this sample.
  let staged: [EntityId, AnyDataComponentDef, string, ScalarLogicalValue][] | undefined;
  const touchedTransforms: EntityId[] = [];
  const seenTransforms = new Set<EntityId>();
  const spatial =
    typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE
      ? new Map<EntityId, SpatialEdit>()
      : undefined;

  function reset(): void {
    staged = undefined;
    touchedTransforms.length = 0;
    seenTransforms.clear();
    spatial?.clear();
  }

  return {
    beginApply(): void {
      reset();
      if (hasBodies) staged = [];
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
      const denied = animationWriteError(fieldDef.authoring);
      if (denied) return fail(denied);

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

      if (typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE) {
        if (
          dataDef === Transform3D ||
          componentName === "Model3D" ||
          componentName === "ModelAnimation3D"
        ) {
          let edit = spatial!.get(eid);
          if (!edit) {
            edit = {
              location: `[scene] ${context.timeline} entity "${target.id}"`,
              fields: new Map(),
            };
            spatial!.set(eid, edit);
          }
          if (dataDef === Transform3D) {
            if (hasBodies) {
              const kind =
                body && body.storage !== "tag"
                  ? world.has(eid, body) && world.get(eid, body).type
                  : world.inspect(eid)?.components.RigidBody3D?.type;
              if (kind === "dynamic") {
                return fail(
                  "RigidBody3D owns the dynamic pose. Use a kinematic target or teleport",
                );
              }
            }
            if (typeof writeVal !== "number" || !Number.isFinite(writeVal))
              return fail("expected a finite number");
            edit.pose ??= world.get(eid, Transform3D);
            edit.pose[fieldName as keyof Pose3D] = writeVal;
          } else {
            const fields = edit.fields.get(dataDef) ?? {};
            fields[fieldName] = writeVal;
            edit.fields.set(dataDef, fields);
          }
          return;
        }
      }
      if (staged) staged.push([eid, dataDef, fieldName, writeVal]);
      else world.setField(eid, dataDef, fieldName as never, writeVal as never);
      if (dataDef.id === Transform2D.id && !seenTransforms.has(eid)) {
        seenTransforms.add(eid);
        touchedTransforms.push(eid);
      }
    },

    endApply(context: EntityTimelineApplyContext): void {
      if (typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE) {
        if (spatial?.size) applySpatialEdits(world, components, spatial, options.model);
      }
      if (staged) {
        for (const [id, def, field, value] of staged)
          world.setField(id, def, field as never, value as never);
      }
      if (canRefreshTransforms && touchedTransforms.length > 0) {
        refreshTransformTrees(world, touchedTransforms, context.scrub);
      }
      reset();
    },

    reset,
  };
}
