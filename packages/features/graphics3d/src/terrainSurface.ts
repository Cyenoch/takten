import { MODEL_SELECTOR_BYTES } from "@takten/assets";
import type { App } from "@takten/core";
import { defineComponent, f32, shortString, u32, type ComponentSnapshot } from "@takten/ecs";
import type { SpatialMaterialValues, SurfaceProgram } from "@takten/render";

/** Blend a repeating material stack over the painted base of a heightfield or a model slot. */
export const TerrainSurface3D = defineComponent(
  "TerrainSurface3D",
  {
    /** Original glTF material name. Leave empty on a Terrain3D tile. */
    slot: shortString(MODEL_SELECTOR_BYTES),
    /** Packed detail layers from one linear *.layers.png texture. */
    layers: u32(),
    /** Local metres covered by one repeat. */
    tileSize: f32(1.8),
    /** Strength of the tangent-space relief. */
    relief: f32(0.45),
    /** Width of the transition between layers of similar height. */
    blendWidth: f32(0.35),
    /** Fraction of the detailed finish applied to the original paint. */
    strength: f32(1),
  },
  { storage: "sparse", capacity: 512 },
);

const programs = new WeakMap<App, SurfaceProgram>();

export function registerTerrainMaterial3D(app: App, shader: SurfaceProgram) {
  const { spatial, uniforms } = shader;
  if (
    shader.lighting !== "pbr" ||
    !spatial.map ||
    !spatial.layers ||
    spatial.detail ||
    spatial.color ||
    spatial.depth ||
    spatial.discards !== false ||
    uniforms.terrainSettings !== "vec4" ||
    Object.keys(uniforms).length !== 1
  ) {
    throw new Error(
      `[graphics3D] ${shader.sourceFile}: terrainMaterial requires an opaque PBR surface reading map and layers with one vec4 terrainSettings uniform`,
    );
  }
  programs.set(app, shader);
  app.onDispose(() => {
    programs.delete(app);
  });
}

/** The backend binds the original base texture and UV transform from the selected primitive. */
export function prepareTerrainMaterial3D(
  app: App,
  data: ComponentSnapshot<typeof TerrainSurface3D.schema>,
): {
  shader: SurfaceProgram;
  values: SpatialMaterialValues;
} {
  const shader = programs.get(app);
  if (!shader)
    throw new Error("[graphics3D] TerrainSurface3D needs graphics3D({ terrainMaterial })");
  const { layers, tileSize, relief, blendWidth, strength } = data;
  if (
    !layers ||
    !(
      tileSize >= Math.fround(1e-6) &&
      Number.isFinite(tileSize) &&
      relief >= 0 &&
      Number.isFinite(relief) &&
      blendWidth >= Math.fround(1e-6) &&
      blendWidth <= 1 &&
      strength >= 0 &&
      strength <= 1
    )
  )
    throw new Error(
      "[graphics3D] invalid TerrainSurface3D layers or settings on slot " + data.slot,
    );
  return {
    shader,
    values: {
      time: 0,
      layers,
      uniforms: { terrainSettings: [tileSize, relief, blendWidth, strength] },
    },
  };
}
