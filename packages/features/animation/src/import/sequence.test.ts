import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render } from "@takten/render";
import { Sprite, spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";

import { compileClip } from "../documents";
import {
  AnimationPlayer,
  Animations,
  animationPlugin,
  presentationAnimation,
  seek,
} from "../index";
import { schema } from "../testing";
import { imageSequenceClip } from "./index";

test("an image sequence holds each frame, repeats its cues in order and seeks silently", async () => {
  // Original 3×1 PNGs: opaque red, half-transparent blue and clear, then the reverse.
  const images: Record<string, string> = {
    "left.png":
      "iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWP4z8AAQg0MDAwMAB1yA34bRDyLAAAAAElFTkSuQmCC",
    "right.png":
      "iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWNgAIP/Df8ZGP4DAA2CA37U7YsVAAAAAElFTkSuQmCC",
  };
  const platform = headlessForTests({
    readFile: async (path) => Uint8Array.from(atob(images[path]!), (c) => c.charCodeAt(0)),
  });
  const seen: string[] = [];
  const app = buildTestApp(
    createApp({ presentationEntities: 4 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headlessRender({ platform }))
      .use(animationPlugin({ onPresentationMarker: ({ name }) => seen.push(name) })),
  );
  const sequence = imageSequenceClip([
    { texture: "left.png", milliseconds: 70, markers: ["start"] },
    { texture: "right.png", milliseconds: 190, markers: ["tap", "land", "tap"] },
  ]);
  const data = compileClip({ ...sequence, loop: "loop" }, "move.clip.json", schema);
  const clip = app.get(Animations).defineClip("move", data);
  const assets = app.get(Assets);
  await runTest(assets.whenLoaded([clip]));
  const world = app.presentation;
  const actor = world.spawn();
  world.add(actor, Sprite);
  world.add(actor, AnimationPlayer, { clip });
  const frame = (dt: number) => {
    app.frame(dt);
    const texture = world.getField(actor, Sprite, "texture");
    expect(app.get(Render).textureSize(texture)).toEqual({ width: 3, height: 1 });
    return assets.nameOf(texture);
  };

  expect(frame(0)).toBe("left.png");
  expect(frame(0.069)).toBe("left.png");
  expect(seen).toEqual(["start"]);
  expect(frame(0.001)).toBe("right.png");
  expect(seen).toEqual(["start", "tap", "land", "tap"]);
  expect(frame(0.189)).toBe("right.png");
  expect(frame(0.001)).toBe("left.png");
  seek(presentationAnimation(app), actor, 0.1);
  expect(frame(0)).toBe("right.png");
  expect(seen).toEqual(["start", "tap", "land", "tap", "start"]);
});
