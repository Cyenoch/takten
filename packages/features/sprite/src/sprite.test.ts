import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { transformPlugin } from "@takten/transform";

import { Sprite, SpriteAnimation, spritePlugin } from "./index";

const FRAMES = ["f0.png", "f1.png", "f2.png", "f3.png"];

function setup(init: { fps: number; loop?: boolean }) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 16 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin),
  );
  const { world } = app;
  const assets = app.get(Assets);
  const e = world.spawn();
  world.add(e, Sprite);
  world.add(e, SpriteAnimation, { sequence: assets.defineSequence("walk", FRAMES), ...init });
  const shown = () => FRAMES.indexOf(assets.nameOf(world.getField(e, Sprite, "texture")));
  return { app, world, e, shown };
}

describe("SpriteAnimation", () => {
  test("a presentation sequence holds its frame while time is held and stops on its final texture", () => {
    const app = buildTestApp(
      createApp({ presentationEntities: 4 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin),
    );
    const world = app.presentation;
    const assets = app.get(Assets);
    const e = world.spawn();
    const sequence = assets.defineSequence("walk", FRAMES);
    world.add(e, Sprite);
    world.add(e, SpriteAnimation, { sequence, fps: 8, loop: false });
    const shown = () => assets.nameOf(world.getField(e, Sprite, "texture"));

    app.frame(0);
    expect(shown()).toBe("f0.png");
    app.frame(0.125);
    expect(shown()).toBe("f1.png");
    const hold = app.time.hold(0);
    app.frame(0.25);
    expect(shown()).toBe("f1.png");
    hold.release();
    app.frame(0.125);
    expect(shown()).toBe("f2.png");
    app.frame(0.25);
    expect(shown()).toBe("f3.png");
    expect(world.getField(e, SpriteAnimation, "playing")).toBe(false);
  });

  test("each editor single-step advances a presentation sequence exactly once", () => {
    const app = buildTestApp(
      createApp({ presentationEntities: 4, stepRate: 60 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin),
    );
    const world = app.presentation;
    const assets = app.get(Assets);
    const e = world.spawn();
    world.add(e, Sprite);
    world.add(e, SpriteAnimation, { sequence: assets.defineSequence("walk", FRAMES), fps: 60 });

    app.setExecutionPhase("stepping_once");
    app.step();
    app.notifyTimelineSeek(1);
    app.frame(0.125);
    app.frame(0.125);
    expect(world.getField(e, Sprite, "texture")).toBe(assets.texture("f1.png"));
  });

  test("a looping animation shows floor(steps * fps / 60) mod length on every step", () => {
    // 10 fps at 60 Hz is 1/6 frame per step, which does not add up exactly in floating point.
    const { app, shown } = setup({ fps: 10 });
    for (let step = 1; step <= 2000; step++) {
      app.step();
      expect(shown()).toBe(Math.floor(step / 6) % 4);
    }
  });

  test("a non-looping animation shows its last frame for a full frame, then stops on it", () => {
    const { app, world, e, shown } = setup({ fps: 30, loop: false });
    app.stepN(7);
    expect(shown()).toBe(3);
    expect(world.getField(e, SpriteAnimation, "playing")).toBe(true);
    app.step();
    expect(shown()).toBe(3);
    expect(world.getField(e, SpriteAnimation, "playing")).toBe(false);
    app.stepN(10);
    expect(shown()).toBe(3);
  });

  test("replaying from a snapshot shows the same frame and gives the same state hash", () => {
    const { app, world, shown } = setup({ fps: 13 });
    app.stepN(17);
    const snapshot = world.snapshot();
    app.stepN(40);
    const frame = shown();
    const hash = world.stateHash();
    world.restore(snapshot);
    app.stepN(40);
    expect(shown()).toBe(frame);
    expect(world.stateHash()).toBe(hash);
  });

  test("an unknown sequence names the entity", () => {
    const { app, world, e } = setup({ fps: 10 });
    world.setField(e, SpriteAnimation, "sequence", 12345);
    expect(() => app.step()).toThrow(`entity ${e}`);
  });
});
