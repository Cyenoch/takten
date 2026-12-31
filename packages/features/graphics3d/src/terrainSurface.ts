import type { App } from "@takten/core";
import type { ComponentSnapshot } from "@takten/ecs";
import type { SpatialMaterialValues, SurfaceProgram } from "@takten/render";
import type { TerrainSurface3D } from "./components";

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
