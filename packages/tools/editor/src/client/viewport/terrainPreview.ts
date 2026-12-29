import type { App } from "@takten/core";
import {
  type AttachmentSurface3D,
  terrainAttachments3D,
  terrainPlacements,
  Terrain3D,
  tryTerrainSource,
} from "@takten/graphics3d";
import { affine3D, type Affine3D, type Heightfield3D, type Vec3 } from "@takten/math";
import { buildResolvedScene, type ComponentRegistry, type ResolvedDocument } from "@takten/scene";
import type { SceneData } from "@takten/scene/runtime";
import { currentTransform3D } from "@takten/transform";

import type { ViewportOffsets3D } from "./types";

export interface TerrainPreview3D {
  /** A placement from terrainPlacements, or an external survey without a scene part. */
  readonly id?: string;
  readonly source: string;
  readonly transform: Readonly<Affine3D>;
  readonly feet?: Readonly<Record<string, Readonly<Vec3>>>;
  /** Presentation parts carrying the additional support planes. */
  readonly supportParts?: readonly string[];
  /** Select supports in the live merged World, including unsaved gestures. */
  readonly supports?: (frame: {
    readonly app: App;
    readonly source: string;
    readonly field: Heightfield3D;
    readonly pose: Readonly<Affine3D>;
    basis(id: string): Affine3D;
  }) => Pick<AttachmentSurface3D, "contains" | "planes">;
}

/** Register the result with editor.viewportOffsets3D. A skipped scene keeps its authored poses. */
export function terrainPreview3D(
  registry: ComponentRegistry,
  configure: (scene: SceneData) => TerrainPreview3D | undefined = (scene) =>
    terrainPlacements(scene)[0],
): ViewportOffsets3D {
  function compile(document: ResolvedDocument) {
    const scene = buildResolvedScene(document, registry);
    const rule = configure(scene);
    return (
      rule && { rule, plan: terrainAttachments3D(scene, rule.id, rule.feet, rule.supportParts) }
    );
  }
  let last: ResolvedDocument | undefined;
  let current: ReturnType<typeof compile>;
  return ({ app, document, entities, offset }) => {
    if (last !== document) {
      current = compile(document);
      last = document;
    }
    if (!current) return;
    const { rule, plan } = current;
    const { world } = app;
    const tile = rule.id === undefined ? undefined : entities.get(rule.id);
    if (rule.id !== undefined && tile === undefined) return;
    const source = tile === undefined ? rule.source : world.getField(tile, Terrain3D, "source");
    const field = tryTerrainSource(app, source);
    if (!field) return;
    const pose = tile === undefined ? rule.transform : currentTransform3D(world, tile);
    const basis = (id: string) => currentTransform3D(world, entities.get(id)!);
    const supports = rule.supports?.({ app, source, field, pose, basis });
    const local = affine3D.invert(affine3D.identity(), pose);
    const measure = plan.offsets({ field, local, ...supports }, basis);
    for (const id of plan.anchors) {
      if (entities.has(id)) offset(id, 0, measure(id, basis(id)), 0);
    }
  };
}
