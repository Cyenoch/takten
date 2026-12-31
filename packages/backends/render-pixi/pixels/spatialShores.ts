import { Camera2D, Camera3D } from "@takten/camera";
import {
  bindWeatherSurface3D,
  buildingPlane3D,
  buildingSpaces3D,
  Cutaway3D,
  Decal3D,
  Ink3D,
  Light3D,
  Primitive3D,
  ShoreRipples3D,
  Surface3D,
  WeatherSurface3D,
  waterPlane3D,
  weatherGround3D,
  windField3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { surfaceHandle, type SurfaceProgram } from "@takten/render";
import { addTransform3D, currentTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

declare const TEST_SHORE: SurfaceProgram;
declare const TEST_SHORE_DEPTH: SurfaceProgram;

export async function spatialShores() {
  const s = await makeApp(192, 64, { graphics3D: true });
  const { world, assets, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const down = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
    const camera = world.spawn();
    addTransform3D(world, camera, { ...down, y: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const light = world.spawn();
    addTransform3D(world, light);
    world.add(light, Light3D, { kind: "ambient", intensity: Math.PI });
    const floor = world.spawn();
    addTransform3D(world, floor, { ...down, scaleX: 6, scaleY: 2 });
    world.add(floor, Primitive3D, { kind: "plane" });
    world.add(floor, Surface3D, { kind: "standard", color: 0x947a62 });
    const sheet = world.spawn();
    addTransform3D(world, sheet, { ...down, x: -2, y: 0.3, scaleX: 2, scaleY: 2 });
    world.add(sheet, Primitive3D, { kind: "plane" });
    world.add(sheet, Surface3D, {
      kind: "basic",
      shader: surfaceHandle(TEST_SHORE),
      alphaMode: "blend",
      sourceAlpha: "premultiplied",
    });
    const mark = world.spawn();
    addTransform3D(world, mark, { ...down, y: 0.1 });
    world.add(mark, Decal3D, { texture: assets.texture("white"), width: 0.5, tint: 0x7c1010 });
    await Effect.runPromise(assets.whenLoaded());
    if (render.spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    const cover = bindWeatherSurface3D(world, camera);
    const writer = render.spatial.bindUniforms({ world: "game", entity: sheet }, TEST_SHORE);
    const water = waterPlane3D({
      id: "pool",
      height: 0.3,
      edges: [-3, -1, -1, -1, -1, -1, -1, 1, -1, 1, -3, 1, -3, 1, -3, -1],
    });
    const roof = buildingPlane3D(
      { id: "roof", kind: "board", building: "hut", material: "wood", floor: 1 },
      affine3D.identity(),
      { x: 2.5, z: 0, w: 1, d: 2 },
      2,
    );
    const ground = weatherGround3D([water], buildingSpaces3D({ slabs: roof.slabs }), {
      porosity: {},
    });
    const rings = new ShoreRipples3D();
    const wind = windField3D(2, { x: 1, z: 0 });
    async function sample(name: string, wetness: number, snowCover: number, ring = false) {
      rings.begin();
      if (ring) rings.add(-2, 0, 0.45, 1, 1.2);
      writer.commit({ uniforms: rings.uniforms(currentTransform3D(world, sheet), wind) });
      cover.update({ wind, wetness, snowCover, rain: 0, snow: 0 }, ground, { x: 0, y: 0, z: 0 });
      s.frame();
      const image = await s.pixels();
      shots["shore-" + name] = image.png;
      return {
        water: image.at(45, 32),
        paint: image.at(96, 32),
        land: image.at(146, 32),
        sheltered: image.at(176, 32),
      };
    }
    const dry = await sample("dry", 0, 0);
    const rain = await sample("rain", 1, 0);
    const snow = await sample("snow", 0, 1);
    const ring = await sample("ring", 0, 1, true);
    const replay = await sample("replay", 0, 0);
    check(
      "the bank darkens in rain and holds snow under the projected mark",
      rain.land[0]! < dry.land[0]! &&
        dry.land[0]! < snow.land[0]! &&
        close([dry.sheltered, dry.sheltered], [rain.sheltered, snow.sheltered]) &&
        [dry, rain, snow].every(({ paint }) => paint[0]! > 2 * paint[1]!),
      { dry, rain, snow },
    );
    check(
      "a ring disturbs the sheet above the sheltered bed and clears on rewind",
      close([dry.water, dry.water], [rain.water, snow.water]) &&
        !close([snow.water], [ring.water]) &&
        close([dry.water, dry.land], [replay.water, replay.land]),
      { dry, ring, replay },
    );
    world.add(camera, WeatherSurface3D, { snow: 1, snowColor: 0x90d8ff });
    world.add(camera, Ink3D);
    const authored = await sample("weather", 0, 0);
    check(
      "authored snow uses the physical roof and water height under projected marks and ink",
      close([authored.sheltered, authored.water], [dry.sheltered, dry.water]) &&
        authored.land[2]! > dry.land[2]! + 100 &&
        authored.paint[0]! > 2 * authored.paint[1]!,
      { dry, authored },
    );
    world.remove(camera, Ink3D);
    world.remove(camera, WeatherSurface3D);
    cover.release();
    writer.release();

    // The sheet is 0.30 m above the bed. A nearby solid rises 0.40 m above it.
    const post = world.spawn();
    addTransform3D(world, post, { ...down, y: 0.7 });
    world.add(post, Primitive3D, { kind: "plane" });
    world.add(post, Surface3D, { kind: "basic" });
    world.set(sheet, Surface3D, { shader: surfaceHandle(TEST_SHORE_DEPTH), color: 0x00ff00 });
    const reader = render.spatial.bindUniforms({ world: "game", entity: sheet }, TEST_SHORE_DEPTH);
    reader.commit({ uniforms: {} });
    for (const projection of ["orthographic", "perspective"] as const) {
      world.set(camera, Camera3D, { projection, fovY: 2 * Math.atan(1 / 3.7) });
      s.frame();
      const image = await s.pixels();
      shots["shore-depth-" + projection] = image.png;
      const sample = image.at(32, 32);
      check(
        projection + " resolves signed scene depth and applies the selected tint once",
        sample.every((component) => component > 220),
        sample,
      );
    }
    world.add(post, Cutaway3D, { mode: "stencil", fallback: "require", feather: 0 });
    render.spatial.setCutaway(
      { world: "game", entity: camera, seat: 0 },
      {
        groups: 1,
        at: { x: 0, y: 0.2, z: 0 },
        radiusPixels: 7,
        fadeSeconds: 0,
      },
    );
    s.frame();
    const aperture = await s.pixels("display");
    shots["shore-depth-stencil"] = aperture.png;
    const through = aperture.at(32, 32),
      solid = aperture.at(44, 32);
    check(
      "a scene-depth reader sees the exposed bed through the stencil and the post on either side",
      close(
        [through, solid],
        [
          [255, 0, 255],
          [255, 255, 255],
        ],
      ),
      { through, solid },
    );
    reader.release();
  } finally {
    s.dispose();
  }
}
