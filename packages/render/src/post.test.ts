import { describe, expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import {
  Bloom,
  ChromaticAberration,
  ColorAdjust,
  Crt,
  headlessRender,
  pickQuality,
  Pixelate,
  planPost,
  postChain,
  Quality,
  Render,
  Vignette,
} from "./index";

function setup() {
  const app = buildTestApp(createApp({ maxEntities: 16 }).use(headlessRender()));
  const { world } = app;
  return { app, world, camera: world.spawn() };
}

describe("post chain", () => {
  test("effects run by `order`, not by when they were added", () => {
    const { world, camera } = setup();
    world.add(camera, Crt);
    world.add(camera, Vignette, { order: 5 });
    world.add(camera, Bloom);
    world.add(camera, Pixelate, { order: 100 });
    const kinds = postChain(world, camera, "high").map((p) => p.kind);
    expect(kinds).toEqual(["vignette", "bloom", "crt", "pixelate"]);
  });

  test("disabled effects, effects without any influence and effects above the tier cost nothing", () => {
    const { world, camera } = setup();
    world.add(camera, Bloom, { enabled: false });
    world.add(camera, ColorAdjust);
    world.add(camera, Vignette, { strength: 0 });
    world.add(camera, ChromaticAberration, { minQuality: Quality.Medium });
    expect(postChain(world, camera, "low")).toEqual([]);
    expect(postChain(world, camera, "medium").map((p) => p.kind)).toEqual(["aberration"]);
  });

  test("bloom, grading and vignette share one full-screen draw; effects that resample need their own", () => {
    const { world, camera } = setup();
    world.add(camera, Crt);
    world.add(camera, Vignette);
    world.add(camera, Bloom);
    world.add(camera, ColorAdjust, { exposure: 1 });
    const stages = planPost(postChain(world, camera, "high"));
    expect(stages.map((s) => [s.reader?.kind, ...s.colors.map((c) => c.kind)])).toEqual([
      ["bloom", "color", "vignette"],
      ["crt"],
    ]);
  });
});

test("phones start on the low tier, and a chosen tier stays until it is set back to auto", () => {
  expect(pickQuality({ mobile: true, halfFloatTargets: true })).toBe("low");
  expect(pickQuality({ mobile: false, halfFloatTargets: false })).toBe("medium");
  expect(pickQuality({ mobile: false, halfFloatTargets: true })).toBe("high");
  const render = setup().app.get(Render);
  const automatic = render.quality;
  render.setQuality("high");
  expect(render.quality).toBe("high");
  render.setQuality("auto");
  expect(render.quality).toBe(automatic);
});
