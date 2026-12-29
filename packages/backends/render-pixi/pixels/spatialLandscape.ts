import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import {
  Foliage3D,
  FoliageBender3D,
  Light3D,
  Model3D,
  Outline3D,
  Surface3D,
  Terrain3D,
  TerrainSurface3D,
  VisibilityRange3D,
  setFoliageWind3D,
  windField3D,
} from "@takten/graphics3d";
import { RenderTarget2D, targetTexture, type SurfaceProgram } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { check, shots } from "./report";
import { makeApp } from "./scene";

declare const TEST_GROUND: SurfaceProgram;

export async function spatialLandscape() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const s = await makeApp(256, 256, {
    published,
    graphics3D: "presentation",
    presentationEntities: 16,
    aa: "off",
    terrain: { bed: { columns: 2, rows: 2, width: 4, depth: 4, heights: Array(9).fill(0) } },
    terrainMaterial: TEST_GROUND,
  });
  const { app, assets, render } = s;
  const world = app.presentation;
  const { spatial } = render;
  if (spatial.kind !== "rendered") throw new Error("missing 3D renderer");
  try {
    s.world.remove(s.camera, Camera2D);
    const camera = () => {
      const eye = world.spawn();
      addTransform3D(world, eye, { x: 1.5, y: 1.5, z: 4 });
      world.add(eye, Camera3D, { projection: "orthographic", height: 4, clearColor: 0 });
      return eye;
    };
    const eye = camera();
    const plant = world.spawn();
    const source = assets.asset("model3d", "grove.glb");
    const base = assets.asset("model3d", "grove.lod");
    const layers = assets.texture("ground.layers.png");
    const paint = assets.texture("white.png");
    addTransform3D(world, plant);
    world.add(plant, Model3D, { source, scene: "Bank" });
    world.add(plant, Surface3D, {
      slot: "material_4",
      kind: "basic",
      color: 0x00ff00,
      alphaMode: "mask",
    });
    world.add(plant, Foliage3D, { solidU: 0, solidV: 0, rootY: 9, sway: 0.5, bend: 0.7 });
    await Effect.runPromise(assets.whenLoaded());
    const frame = async (name: string) => {
      s.frame();
      const image = await s.pixels();
      shots["landscape-" + name] = image.png;
      return image.all();
    };
    const still = await frame("still");
    world.add(plant, VisibilityRange3D, {
      base,
      deviation: 0.0234375,
      tolerance: 2,
      transition: 0.5,
    });
    const band = await frame("transition");
    const count = (image: Uint8ClampedArray) =>
      image.filter((v, i) => i % 4 === 1 && v > 200).length;
    check(
      "complementary masks retain both complete 64px squares at half detail",
      count(still) === 8192 && band.every((v, i) => v === still[i]),
      [count(still), count(band)],
    );
    setFoliageWind3D(app, windField3D(1, { x: 4, z: 0 }));
    const wind = await frame("wind");
    const half = still.length / 2;
    check(
      "authored heights lift only the exposed sheet and ignore a conflicting local anchor",
      wind.subarray(half).every((v, i) => v === still[i + half]) &&
        wind.some((v, i) => v !== still[i]),
      [count(still), count(wind)],
    );
    const contact = world.spawn();
    addTransform3D(world, contact, { x: 1.9 });
    world.add(contact, FoliageBender3D, { radius: 2.25 });
    const held = camera();
    const texture = targetTexture(assets, "reed");
    world.add(held, RenderTarget2D, { texture, width: 256, height: 256, everyFrames: 0 });
    await Effect.runPromise(assets.whenLoaded([texture]));
    setFoliageWind3D(app, windField3D(2, { x: 0, z: 0 }));
    const bent = await frame("bent");
    // The right tip starts at x=224. Contact sweeps it across this pixel.
    const x = 235,
      y = 48;
    world.remove(contact, FoliageBender3D);
    setFoliageWind3D(app, windField3D(4, { x: 0, z: 0 }));
    const free = await frame("recovered");
    check(
      "contact shifts the tip and lifting the actor restores the paint",
      bent[4 * (y * 256 + x) + 1]! > 200 && free.every((v, i) => v === still[i]),
      { x, y },
    );
    const frozen = render.displayedTarget(texture);
    const live = render.views[0];
    if (frozen?.kind !== "3d" || live?.kind !== "3d") throw new Error("missing plant views");
    const past = await spatial.pick(frozen, x, y);
    const now = await spatial.pick(live, x, y);
    check(
      "a held pick retains contact and detail while the live reed has sprung back",
      past.kind === "hit" && past.entity === plant && now.kind === "miss",
      [past.kind, now.kind, x, y],
    );
    world.destroyImmediate(held);
    world.add(plant, Outline3D, { color: 0xff0000, widthPixels: 3, part: "hedge" });
    const outlined = await frame("outlined");
    check(
      "the named outline follows both detail levels without interior seams",
      outlined[4 * (32 * 256 + 158)]! > 200 && count(outlined) === 8192,
      count(outlined),
    );
    world.destroyImmediate(plant);
    world.set(eye, Transform3D, { x: 0, y: 4, z: 0, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
    const bed = world.spawn();
    addTransform3D(world, bed);
    world.add(bed, Terrain3D, { source: "bed" });
    world.add(bed, Surface3D, { texture: paint, color: 0x806040 });
    const light = world.spawn();
    addTransform3D(world, light);
    world.add(light, Light3D, { kind: "ambient", intensity: Math.PI });
    const painted = await frame("base");
    world.add(bed, TerrainSurface3D, { layers, tileSize: 1 });
    const covered = await frame("ground");
    const red = covered.filter((_, i) => i % 4 === 0);
    check(
      "empty brush weights select the first relief page and preserve the base color",
      red.every((v) => v > 105 && v < 148) && red.some((v, i) => v !== painted[4 * i]),
      [Math.min(...red), Math.max(...red), painted[0]],
    );
    world.remove(bed, TerrainSurface3D);
    const back = await frame("removed");
    check(
      "removing the finish restores the previous paint",
      back.every((v, i) => v === painted[i]),
      back[0],
    );
  } finally {
    s.dispose();
  }
}
