import { expect, test } from "bun:test";
import { parseData } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import { authoring as render } from "@takten/render/authoring";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

import { authoring } from "./authoring";
import { animationKinds } from "./kinds";

const names = { layer: ["ground"], bus: ["master", "sfx"] };
const registry = new ComponentRegistry({ names }).use(transform, render, sprite, authoring);

/** File names in what a file of the format says, in alphabetical order. */
function assetsIn(suffix: string, raw: object): string[] {
  const kind = animationKinds({ registry }).find((each) => each.suffix === suffix)!;
  const data = parseData(kind, JSON.stringify(raw), `x${suffix}`);
  return (kind.assets?.(data) ?? []).map(({ asset }) => asset).sort();
}

// What is missing here, `asset.rename` leaves with the old name.
test("clips, state machines and skin sets list the files they name, and no names of other things", () => {
  const clip = {
    length: 1,
    model: { source: "hero.glb", scene: "Stage", clip: "Walk", mask: ["hip"] },
    fadeFrom: { "run.clip.json": 0.2 },
    tracks: {
      "Sprite.texture": { keys: { 0: "a.png", 0.5: { value: "b.png" }, 1: "target:portrait" } },
      "Transform2D.x": { keys: { 0: 1 } },
    },
    sprites: { one: { keys: { 0: { sequence: "walk" } } } },
    sounds: { step: { keys: { 0: "step.wav", 0.5: { sound: "stone.wav", volume: 0.5 } } } },
    effects: { dust: { part: "foot", keys: { 0: "dust.particle.json" } } },
    clips: { wing: { part: "wing", keys: { 0: "flap.clip.json", 0.5: "" } } },
  };
  expect(assetsIn(".clip.json", clip).filter((asset) => asset !== "")).toEqual([
    "a.png",
    "b.png",
    "dust.particle.json",
    "flap.clip.json",
    "hero.glb",
    "run.clip.json",
    "step.wav",
    "stone.wav",
  ]);
  const machine = {
    parameters: { speed: 0 },
    start: "move",
    states: {
      move: { blend: { x: "speed", points: { clip: { x: 0, clip: "idle.clip.json" } } } },
      aim: { add: { base: { clip: "run.clip.json" }, delta: { clip: "aim.clip.json" } } },
      air: { machine: "air.machine.json" },
    },
  };
  expect(assetsIn(".machine.json", machine)).toEqual([
    "aim.clip.json",
    "air.machine.json",
    "idle.clip.json",
    "run.clip.json",
  ]);
  const skins = {
    parts: { body: { texture: "red.png" }, arm: { texture: null, skin: "arm.skin.json" } },
  };
  expect(assetsIn(".skinset.json", skins)).toEqual(["arm.skin.json", "red.png"]);
});

test("a texture track can switch between a camera and a file", () => {
  const target = { kind: "entity", id: "screen", property: "Sprite.texture" };
  const keys = { 0: "target:portrait", 10: "scene.png", 20: { value: "target:canvas" } };
  expect(assetsIn(".timeline.json", { tracks: [{ target, keys }] })).toEqual(["scene.png"]);
});
