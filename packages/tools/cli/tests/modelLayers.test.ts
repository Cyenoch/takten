import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordingFromBytes } from "@takten/replay";
import { cliIn, connectAgent } from "./testbed";

const motionFixtures = join(import.meta.dir, "fixtures/motion");
const mediaFixtures = join(import.meta.dir, "../../media/tests/fixtures");

async function writeMotionProject(project: string): Promise<void> {
  await Bun.write(
    join(project, "takten.json"),
    JSON.stringify({
      name: "motion-layers",
      startScene: "scenes/clearing.scene",
      plugins: [{ use: "@takten/media/models" }],
    }),
  );
  for (const file of [
    "owl.voxel",
    "owl.machine.json",
    "watch.clip.json",
    "flutter.clip.json",
    "cheer.clip.json",
  ]) {
    await Bun.write(join(project, "assets", file), Bun.file(join(motionFixtures, file)));
  }
  await Bun.write(join(project, "assets/Fox.glb"), Bun.file(join(mediaFixtures, "Fox.glb")));
  await Bun.write(join(project, "assets/head.voxel"), Bun.file(join(mediaFixtures, "head.voxel")));
  for (const file of ["owl.motion3d.json", "fox.motion3d.json"]) {
    await Bun.write(join(project, "motions", file), Bun.file(join(motionFixtures, file)));
  }
  await Bun.write(join(project, "scenes/clearing.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(
    join(project, "scenes/roost.scene"),
    JSON.stringify({
      entities: {
        owl: {
          Transform3D: { x: -4.45, y: 0.1 },
          AnimationStateMachine: { machine: "owl.machine.json" },
        },
      },
    }),
  );
  await Bun.write(
    join(project, "src/authoring.ts"),
    `import { animationCommands, animationKinds, authoring as animation } from "@takten/animation/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((l) => l.name) },
}).use(transform, sprite, camera, graphics, animation);
export const dataKinds = animationKinds({ registry, events: [] });
export const commands = animationCommands;
`,
  );
  await Bun.write(
    join(project, "src/main.ts"),
    `import { animationPlugin, Animations, AnimationStateMachine, machineParameters } from "@takten/animation";
import { Assets, assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { defineBinaryResource, f64, u8 } from "@takten/ecs";
import { graphics3D, Model3D, ModelAnimation3D } from "@takten/graphics3d";
import { Platform } from "@takten/platform";
import { DEFAULT_LAYERS, headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { defineRecordedCommand } from "@takten/replay";
import { loadScene, onSceneEnter, providedScene, scenesPlugin, spawnScene } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

const names = { layer: DEFAULT_LAYERS.defs.map((l) => l.name) };
const choice = defineRecordedCommand("ChooseStone");
const State = defineBinaryResource("State", { moving: u8(0), stride: f64(0) });

export const inputs = [choice.resource];

export const configure = Effect.fn("MotionLayers.configure")(function* (options: AppOptions) {
  const platform = yield* Platform;
  const builder = createApp({
    maxEntities: 64,
    presentationEntities: 64,
    deterministic: true,
    rollback: true,
    ...options,
  })
    .resource(State)
    .use(choice.plugin)
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(graphics3D({ storage: "simulation" }))
    .use(animationPlugin({ names, readText: platform.fetchText }))
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender());

  let pending = 0;
  builder.beforeStep("input.sample", (app) => {
    app.onDispose(
      platform.input.onEvent((event) => {
        if (event.type === "keydown" && event.code === "Digit1") pending = 1;
      }),
    );
    return () => {
      if (pending) {
        choice.send(app.world, pending);
        pending = 0;
      }
    };
  });

  builder.system("update", "motion.step", (app) => {
    const { world } = app;
    const animations = app.get(Animations);
    const assets = app.get(Assets);
    const params = machineParameters(app, animations.machine("owl.machine.json"));
    const owls = world.query(AnimationStateMachine);
    const foxActors: number[] = [];
    onSceneEnter(app, (event) => {
      if (event.reason === "enter" && event.file === "scenes/clearing.scene") {
        const roost = loadScene(providedScene(world, "scenes/roost.scene"), {
          components: app.components,
          relations: app.relations,
          resolveAsset: animations.resolveAsset,
          names,
        });
        const { entities } = spawnScene(world, roost);
        const owl = entities.get("owl");
        if (owl) world.add(owl, Model3D, { source: assets.asset("model3d", "owl.voxel") });
      }
      const pres = app.presentation;
      const source = assets.asset("model3d", "Fox.glb");
      foxActors.length = 0;
      for (const x of [0, 2]) {
        const id = pres.spawn();
        addTransform3D(pres, id, { x });
        pres.add(id, Model3D, { source });
        pres.add(id, ModelAnimation3D, { clip: "Survey", clip2: "Run", seconds2: 0.22 });
        foxActors.push(id);
      }
      event.context.onCleanup(() => {
        if (!pres.disposed) for (const id of foxActors) pres.destroyImmediate(id);
        foxActors.length = 0;
      });
    });
    return (_, dt) => {
      const state = world.resource(State);
      if (choice.read(world) === 1) state.moving = 1;
      state.stride = state.moving ? Math.min(1, state.stride + 6 * dt) : 0;
      if (owls.count()) params.set(owls.first(), "moving", state.moving === 1);
      for (const id of foxActors) {
        if (app.presentation.isAlive(id)) {
          app.presentation.setField(id, ModelAnimation3D, "weight", state.stride);
        }
      }
    };
  });

  return builder;
});
`,
  );
}

test("motion layers agree across CLI, a pinned MCP run and recorded simulation steps", async () => {
  const temp = await mkdtemp(join(tmpdir(), "takten-active-layers-"));
  const project = join(temp, "spatial");
  const { succeed } = cliIn(() => temp);
  const tool = "motion.inspect";
  const owl = { topic: "layers", model: "owl.voxel" };
  const request = join(temp, "layers.json");
  const recording = "owl.replay";
  try {
    await writeMotionProject(project);
    await Bun.write(request, JSON.stringify({ ...owl, step: 3 }));
    const simulation = JSON.parse(
      await succeed("motion", "inspect", request, project, "--json"),
    ).result;
    expect(simulation).toMatchObject({
      stage: "active",
      playback: "simulation",
      step: 3,
      source: "disk",
      items: [
        {
          component: "AnimationStateMachine",
          machine: "owl.machine.json",
          state: "watch",
          source: "owl.voxel",
          gameClip: "watch.clip.json",
          clip: "Watch",
          weight: 1,
          world: "game",
        },
      ],
    });
    expect(simulation.items[0].time).toBeCloseTo(2 / 60);
    const path = join(project, recording);
    await succeed("run", project, "--steps", "4", "--record", path);
    const recordedHash = recordingFromBytes(await Bun.file(path).bytes()).steps[2]!.hash;
    const { client, json, call } = await connectAgent(project);
    try {
      expect((await json(tool, owl)).stage).toBe("authored");
      const playback = await json(tool, { ...owl, recording, step: 3 });
      expect(playback).toMatchObject({
        stage: "active",
        playback: "recording",
        step: 3,
        hash: recordedHash,
        coverage: { worlds: ["game"] },
        observed: { through: 3 },
      });
      expect(playback.items).toEqual(simulation.items);
      const { handle } = await json("replay_open", { file: recording });
      const replayed = await json("replay_query", {
        handle,
        query: { op: "motion.layers", step: 3, query: { model: owl.model } },
      });
      expect(replayed.rows).toEqual(playback.items);
      expect(replayed.hash).toBe(recordedHash);
      await json("replay_close", { handle });
      const { run } = await json("run_start");
      const current = await json("run_frames", { run, frames: 3 });
      const live = await json(tool, { ...owl, run });
      expect(live).toMatchObject({
        stage: "active",
        playback: "live",
        step: 3,
        hash: parseInt(current.hash, 16),
      });
      expect(live.items).toEqual(simulation.items);
      expect((await call(tool, { ...owl, run, model: "missing.voxel" })).text).toContain(
        "Unknown model",
      );
      const fox = { topic: "layers", model: "Fox.glb", run, limit: 1 };
      const first = await json(tool, fox);
      expect(first.items[0]).toMatchObject({
        world: "presentation",
        component: "ModelAnimation3D",
        field: "clip",
        clip: "Survey",
        weight: 1,
      });
      expect(first.complete).toBeFalse();
      const next = { ...fox, cursor: first.nextCursor };
      const second = await json(tool, next);
      expect(second.hash).toBe(live.hash);
      expect(second.items[0].lifetime).not.toBe(first.items[0].lifetime);
      const filter = { ...fox, layer: second.items[0].id, fields: ["weight", "time"] };
      expect((await json(tool, filter)).items).toEqual([
        { id: filter.layer, weight: 1, time: second.items[0].time },
      ]);
      for (const change of [
        { step: 1 },
        { expectedRevision: "stale" },
        { recording },
        { model: owl.model },
        { clip: "Survey" },
      ])
        expect((await call(tool, { ...next, ...change })).failed).toBeTrue();
      await json("run_back", { run, step: 1 });
      await json("run_frames", { run, frames: 2 });
      expect((await call(tool, next)).failed).toBeTrue();
      expect((await json(tool, { ...owl, run })).items).toEqual(live.items);
      await json("run_frames", { run, frames: 2, keys: { Digit1: true } });
      const fade = await json(tool, { ...owl, run });
      expect(fade.items.map((item: { state: string }) => item.state)).toEqual(["watch", "flutter"]);
      expect(fade.items[0].weight + fade.items[1].weight).toBeCloseTo(1);
      expect(fade.items[1].transition).toBe("chase");
      const blend = await json(tool, { ...fox, ids: [first.items[0].entity], limit: 2 });
      expect(blend.items).toMatchObject([
        { field: "clip", clip: "Survey" },
        { field: "clip2", clip: "Run" },
      ]);
      expect(blend.items[0].weight + blend.items[1].weight).toBeCloseTo(1);
      expect(blend.items[1].time).toBeGreaterThan(0.22);
      await Bun.write(join(project, "takten.json"), "{");
      expect(await json(tool, { ...owl, run, source: "disk" })).toEqual(fade);
      await call("run_close", { run });
    } finally {
      await client.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);
