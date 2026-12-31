import { Camera2D, Camera3D } from "@takten/camera";
import { Environment3D, Light3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

export async function spatialPbr() {
  const s = await makeApp(128, 128, {
    graphics3D: "presentation",
    published: await (await fetch("/published.json")).json(),
    presentationEntities: 12,
    aa: "off",
    deband: false,
  });
  const { assets, render } = s;
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2 });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const light = world.spawn();
    addTransform3D(world, light);
    world.add(light, Light3D, { kind: "ambient", intensity: Math.PI });
    const panel = world.spawn();
    addTransform3D(world, panel);
    const dense = assets.asset("model3d", "film.glb");
    const plain = assets.asset("model3d", "film-small.glb");
    const rgb = assets.texture("material-rgb.png");
    const black = assets.texture("material-black.png");
    const ramp = assets.texture("two-lights.png");
    world.add(panel, Model3D, { source: dense });
    await Effect.runPromise(assets.whenLoaded());
    const sample = async (name?: string) => {
      s.frame();
      if (render.pending) s.frame();
      const frame = await s.pixels();
      if (name) shots[name] = frame.png;
      return [frame.at(16, 64), frame.at(64, 64), frame.at(111, 64)];
    };
    const compressed = await sample("spatial-pbr-film");
    world.set(panel, Model3D, { source: plain });
    const uncompressed = await sample();
    check(
      "seven physical extensions render the same finish on compressed and ordinary grids",
      compressed.every(([r, g, b]) => r! > g! && g! > b! && b! > 15) &&
        close(compressed, uncompressed),
      { compressed, uncompressed },
    );
    world.set(panel, Model3D, { source: dense });
    world.add(panel, Surface3D, { slot: "Finish", kind: "basic", texture: ramp });
    const albedo = await sample();
    world.set(light, Light3D, { intensity: 0 });
    world.set(panel, Surface3D, {
      kind: "physical",
      texture: 0,
      lightMap: ramp,
      lightMapIntensity: Math.PI,
    });
    const baked = await sample("spatial-pbr-uv1");
    check(
      "the model override reads sRGB albedo on UV0 and mirrored lighting on UV1",
      albedo[0]![2]! > 200 &&
        albedo[2]![0]! > 200 &&
        close([albedo[0]!, albedo[2]!], [baked[2]!, baked[0]!]),
      { albedo, baked },
    );
    world.set(panel, Surface3D, { texture: ramp });
    const both = await sample();
    check(
      "a shared image keeps independent albedo and lightmap coordinates",
      close([both[0]!], [both[2]!]) && both[0]![0]! > 10,
      both,
    );
    world.set(panel, Surface3D, { texture: 0, lightMapIntensity: 0 });
    const unlit = await sample();
    check(
      "zero lightmap intensity removes all baked light",
      unlit[1]!.every((v) => v < 3),
      unlit,
    );
    const packed = async (name: string) => {
      world.set(light, Light3D, { kind: "directional", intensity: 0.85 });
      world.set(panel, Surface3D, {
        lightMap: 0,
        color: 0x9a7868,
        roughness: 1,
        metalness: 1,
        aoMap: 0,
        roughnessMap: rgb,
        metalnessMap: rgb,
      });
      const mapped = await sample();
      world.set(panel, Surface3D, {
        roughnessMap: 0,
        metalnessMap: 0,
        roughness: 151 / 255,
        metalness: 78 / 255,
      });
      const constant = await sample();
      world.set(panel, Surface3D, { roughness: 1, metalness: 1 });
      const bare = await sample();
      check(
        name + " multiplies roughness by linear green and metalness by linear blue",
        close(mapped, constant) && !close(mapped, bare) && mapped[1]![0]! > 10,
        { mapped, constant, bare },
      );
    };
    await packed("The physical model slot");
    world.remove(panel, Model3D);
    world.add(panel, Primitive3D, { kind: "plane" });
    world.set(panel, Surface3D, { slot: "", kind: "standard" });
    await packed("The standard primitive");
    world.set(panel, Surface3D, { color: 0xffffff, metalness: 0, aoMap: rgb });
    world.set(light, Light3D, { kind: "ambient", intensity: Math.PI });
    const occluded = await sample();
    // White surfaces bounce ambient light into crevices. Compare visibility
    // before that response using a black AO texture at the equivalent strength.
    world.set(panel, Surface3D, { aoMap: black, aoMapIntensity: 1 - 128 / 255 });
    const reference = await sample();
    world.set(panel, Surface3D, { aoMapIntensity: 0 });
    const open = await sample();
    check(
      "AO reads linear red and honors zero intensity",
      close(occluded, reference) && open[1]![0]! > occluded[1]![0]! + 5,
      { occluded, reference, open },
    );
  } finally {
    s.dispose();
  }
}
