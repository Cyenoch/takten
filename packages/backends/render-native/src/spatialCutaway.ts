import type { ComponentSnapshot } from "@takten/ecs";
import { CutawayFoci, type Cutaway3D } from "@takten/graphics3d";
import { projectUnclipped3D, resolveVisualPoint3D, type ViewRef } from "@takten/render";
import type { SpatialCutaway, SpatialMaterial } from "./spatialGpu";
import type { Visibility } from "./spatialVisibility";

type Mark = ComponentSnapshot<typeof Cutaway3D.schema>;
interface Mask {
  readonly cutaway: SpatialCutaway;
  readonly materials: Map<SpatialMaterial, SpatialMaterial>;
}
export type CutawaySample = (mark: Mark, bounded: boolean) => Mask | undefined;

/** A camera's clip circle is shared by all instances of the same material. */
export function clipped(material: SpatialMaterial, mask?: Mask) {
  if (!mask) return material;
  let result = mask.materials.get(material);
  if (!result) {
    result = { ...material, cutaway: mask.cutaway };
    mask.materials.set(material, result);
  }
  return result;
}

export class NativeCutaways extends CutawayFoci {
  project(ref: ViewRef, projection: Visibility, alpha: number): CutawaySample | undefined {
    const entry = this.active(ref);
    if (!entry) return;
    const { view, width, height } = projection;
    const scaleX = width / view.viewport.width,
      scaleY = height / view.viewport.height;
    const worlds = {
      game: this.app.world,
      presentation: this.app.hasPresentation ? this.app.presentation : undefined,
    };
    const samples = entry.foci.map((focus) => {
      const at = resolveVisualPoint3D(focus.at, worlds, alpha);
      const point = at && projectUnclipped3D(view, at);
      if (point?.kind !== "inside" && point?.kind !== "outside") {
        focus.amount = 0;
        return { groups: focus.groups };
      }
      if (!focus.fadeSeconds) focus.amount = 1;
      return {
        groups: focus.groups,
        circle: {
          x: (point.x - view.viewport.x) * scaleX,
          y: (point.y - view.viewport.y) * scaleY,
          depth: point.depth,
          radius: focus.radiusPixels * scaleY,
          amount: focus.amount,
        },
      };
    });
    const masks = new Map<string, Mask>();
    return (mark, bounded) => {
      let selected: (typeof samples)[number] | undefined;
      for (const focus of samples) {
        if (!(focus.groups & mark.group)) continue;
        if (selected)
          throw new Error(
            "[render-native] view " +
              entry.id +
              " group " +
              mark.group +
              " matches multiple cutaway masks",
          );
        selected = focus;
      }
      if (!selected) return;
      if (mark.mode === "stencil" && mark.fallback !== "dither")
        throw new Error(
          "[render-native] view " +
            entry.id +
            " group " +
            mark.group +
            " requires a stencil attachment or explicit dither fallback",
        );
      if (!selected.circle?.amount) return;
      const { x, y, depth, radius, amount } = selected.circle;
      if (bounded && !projection.overlaps(x, y, depth, radius)) return;
      const key = [selected.groups, mark.feather, mark.minCoverage, mark.mode, mark.shadow].join(
        "/",
      );
      const prior = masks.get(key);
      if (prior) return prior;
      const cutaway = {
        x,
        y,
        depth,
        radius,
        feather: mark.feather,
        amount: (1 - mark.minCoverage) * amount,
        clip: mark.mode === "clip",
        shadow: mark.shadow === "match",
      };
      const mask = { cutaway, materials: new Map<SpatialMaterial, SpatialMaterial>() };
      masks.set(key, mask);
      return mask;
    };
  }
}
