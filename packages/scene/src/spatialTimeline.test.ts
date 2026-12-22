import { expect, test } from "bun:test";
import { assetsPlugin, readModelDescriptor3D } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  GlobalTransform3D,
  sampleTransform3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";

import { createUnifiedTimelinePlayer } from "../../features/animation/src/index";
import { compileTimelineDoc } from "../../features/animation/src/documents";
import { Camera3D, cameraPlugin } from "../../features/camera/src/index";
import { graphics3D, sampleModelAnimation3D } from "../../features/graphics3d/src/index";
import { authoring } from "../../features/graphics3d/src/authoring";
import { spritePlugin } from "../../features/sprite/src/index";
import {
  ComponentRegistry,
  compileScene,
  createEntityTimelineAdapter,
  parseDocument,
  spawnScene,
} from "./index";

const registry = new ComponentRegistry({ names: { layer: ["world"] } })
  .register(Transform3D)
  .register(Camera3D)
  .use(authoring);
const descriptor = readModelDescriptor3D("hero.glb", {
  version: 1,
  defaultScene: "Hero",
  scenes: ["Hero"],
  clips: [{ name: "Walk", duration: 2 }],
  bounds: null,
  materials: [],
  resources: [],
  nodeNames: ["body"],
  gltf: {
    asset: { version: "2.0" },
    scenes: [{ name: "Hero", nodes: [0] }],
    nodes: [{ name: "body" }],
    animations: [{ name: "Walk", channels: [{ target: { node: 0 } }] }],
  },
});

test("a timeline applies a single normalized parent pose and the child's held sample, silently on scrub", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D()),
  );
  const world = app.world;
  const files = {
    "body.prefab": {
      root: "body",
      entities: {
        body: {
          Transform3D: { x: 2 },
          Model3D: { source: "hero.glb" },
          ModelAnimation3D: { playing: false, playing2: false },
        },
      },
    },
    "hero.prefab": {
      root: "turn",
      entities: { turn: { Transform3D: {} }, rig: { parent: "turn", prefab: "body" } },
    },
    "cast.scene": { entities: { hero: { prefab: "hero" } } },
  };
  const documents = new Map(
    Object.entries(files).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, registry),
    ]),
  );
  const targets = spawnScene(
    world,
    compileScene("cast.scene", { registry, documents, resolveAsset: () => 7 }),
  );
  const part = "hero/rig/body";
  const root = targets.entities.get("hero/turn")!;
  const body = targets.entities.get(part)!;
  const adapter = createEntityTimelineAdapter({
    app,
    targets,
    model: (handle) => (handle === 7 ? descriptor : undefined),
  });
  let cues = 0;
  const playerFor = (clip: string, clip2 = "Walk", turn = 1) => {
    const tracks = [
      ...["qx", "qy", "qz", "qw"].map((field) => ({
        target: { kind: "entity", id: "hero/turn", property: "Transform3D." + field },
        keys: { "0": field === "qw" ? 1 : 0, "1": field === "qz" ? turn : 0 },
      })),
      {
        target: { kind: "entity", id: part, property: "ModelAnimation3D.seconds" },
        keys: { "0": 0, "1": 1 },
      },
      {
        target: { kind: "entity", id: part, property: "ModelAnimation3D.clip" },
        keys: { "0": clip },
      },
      {
        target: { kind: "entity", id: part, property: "ModelAnimation3D.clip2" },
        keys: { "0": clip2 },
      },
      {
        target: { kind: "entity", id: part, property: "ModelAnimation3D.seconds2" },
        keys: { "0": 1, "1": 2 },
      },
      {
        target: { kind: "entity", id: part, property: "ModelAnimation3D.weight" },
        keys: { "0": 0.25 },
      },
    ];
    const compiled = compileTimelineDoc(
      {
        duration: 1,
        tracks,
        cues: [{ time: 0.25, target: { kind: "audio", id: "step", property: "play" } }],
      },
      "turn.timeline.json",
      { registry },
    );
    return createUnifiedTimelinePlayer(compiled, {
      adapters: { entity: adapter },
      onCue: () => cues++,
    });
  };
  const player = playerFor("Walk");
  const pose = () => ({
    sample: sampleModelAnimation3D(app, world, body, 0, () => 2),
    matrix: world.get(body, GlobalTransform3D),
    drawn: sampleTransform3D(world, body, 0),
  });
  player.advance(0.5);
  const played = pose();
  expect(world.get(root, Transform3D).qw).toBeCloseTo(Math.SQRT1_2, 12);
  expect(played.matrix.m13).toBeCloseTo(2, 12);
  expect(played.drawn.m13).toBeCloseTo(2, 12);
  expect(played.sample).toMatchObject({
    clip: "Walk",
    seconds: 0.5,
    clip2: "Walk",
    seconds2: 1.5,
    weight: 0.25,
  });
  player.seek(0, { scrub: true });
  player.seek(0.5, { scrub: true });
  expect(cues).toBe(1);
  expect(pose()).toEqual(played);
  const before = world.snapshot();
  expect(() => playerFor("Gone").seek(1, { scrub: true })).toThrow(
    /turn.timeline.json.*hero\/rig\/body.*ModelAnimation3D.clip.*Gone/,
  );
  expect(() => playerFor("Walk", "Missing").seek(1, { scrub: true })).toThrow(
    /turn.timeline.json.*hero\/rig\/body.*ModelAnimation3D.clip2.*Missing/,
  );
  expect(() => playerFor("Walk", "Walk", 0).seek(1, { scrub: true })).toThrow(
    /turn.timeline.json.*hero\/turn.*Transform3D.*quaternion/,
  );
  expect(world.snapshot()).toEqual(before);
  player.seek(0, { scrub: true });
  expect(pose().drawn.m03).toBe(2);
});
