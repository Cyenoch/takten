import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import { Environment3D, Light3D, Model3D, Primitive3D } from "@takten/graphics3d";
import { addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { check } from "./report";
import { makeApp } from "./scene";
import { capture, patch } from "./spatialLighting";

declare const TEST_LIGHTING_MASKS: readonly { name: string; covered: boolean }[];

export async function lightingMask() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const s = await makeApp(192, 128, { graphics3D: true, published });
  const { world, render, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 2 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 1.6, far: 8 });
    world.add(eye, Environment3D, { localLights: "clustered", toneMapping: "linear" });
    const wall = world.spawn();
    addTransform3D(world, wall, { scaleX: 3, scaleY: 2 });
    world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", color: 0x00ff00, intensity: 0.1 });
    for (const kind of ["point", "spot"] as const) {
      const lamp = world.spawn();
      addTransform3D(world, lamp, { x: -1.05, z: 1 });
      world.add(lamp, Light3D, {
        kind,
        color: kind === "point" ? 0xff0000 : 0x0000ff,
        intensity: 7,
        range: 4,
        angle: 1.2,
        castShadow: true,
        occlusion: "required",
      });
    }

    // The black sheet at (-0.35, 0, 0.5) hides the green wall at x=68.
    // Both lamps project its center onto (+0.35, 0, 0) at x=124.
    const cases = TEST_LIGHTING_MASKS.map((test) => ({
      ...test,
      source: assets.asset("model3d", test.name + ".glb"),
    }));
    await Effect.runPromise(assets.whenLoaded());
    const samples = (image: Awaited<ReturnType<typeof capture>>) => [
      patch(image, 68, 64, 3, 1),
      patch(image, 124, 64),
      patch(image, 124, 64, 3, 2),
    ];
    const open = await capture(s, "mask-background");
    const reference = samples(open);
    const signals = reference.map((values) => Math.min(...values));
    check(
      "the bare wall receives ambient, point and spot light",
      signals.every((v) => v > 0.02),
      signals,
    );
    const sheet = world.spawn();
    addTransform3D(world, sheet, { x: -0.35, scaleX: 0.1, scaleY: 0.1 });
    world.add(sheet, Model3D, { source: cases[0]!.source, castShadow: true });
    for (const test of cases) {
      world.setField(sheet, Model3D, "source", test.source);
      const image = await capture(s, "mask-" + test.name);
      const view = render.views[0];
      if (render.spatial.kind !== "rendered" || view?.kind !== "3d")
        throw new Error("missing mask view");
      const hit = await render.spatial.pick(view, 68, 64);
      const picked = hit.kind === "hit" ? hit.entity : hit.kind;
      const expected = test.covered ? sheet : wall;
      const response = samples(image).map((values, k) => {
        const fraction = values.map((v, i) => v / reference[k]![i]!);
        return { min: Math.min(...fraction), max: Math.max(...fraction) };
      });
      const [face, point, spot] = response;
      const mapped = image.diagnostic.spatial!.views[0]!.lighting!.shadows.length;
      check(
        test.name + " agrees in color, picking and both local shadows",
        picked === expected &&
          mapped === 2 &&
          response.every(({ min, max }) => (test.covered ? max < 0.03 : min > 0.97 && max < 1.03)),
        { test, face, point, spot, picked, expected, mapped },
      );
    }
  } finally {
    s.dispose();
  }
}
