import { perception3DPlugin } from "@takten/ai/spatial";
import type { AppBuilder } from "@takten/core";
import { navigation3DPlugin, type NavigationAsset3D } from "@takten/navigation/spatial";
import { physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { entrants } from "./royale/match";
import { valleyGeometryCatalog } from "./royale/valley";

export function spatialSimulation<E, R, Out>(
  builder: AppBuilder<E, R, Out>,
  map: NavigationAsset3D,
  limits: Parameters<typeof navigation3DPlugin>[1],
) {
  return builder
    .use(
      physics3dPlugin({
        backend: rapierPhysics3d(),
        motors: true,
        capacity: { characters: entrants },
        geometry: valleyGeometryCatalog,
        settings: { gravityY: -18, substeps: 1 },
      }),
    )
    .use(navigation3DPlugin(map, limits))
    .use(perception3DPlugin({ rays: 32, hearing: 24, queue: 64 }));
}
