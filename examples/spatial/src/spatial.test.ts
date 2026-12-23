import { expect, spyOn, test } from "bun:test";
import {
  AnimationStateMachine,
  currentState,
  modelAttachmentOf,
  modelSocketOf,
  SocketAttachment3D,
} from "@takten/animation";
import { createTestGame, type GameRun } from "@takten/build/testing";
import { Camera3D, CameraRig3D, LocalCamera } from "@takten/camera";
import type { EntityId } from "@takten/ecs";
import { Billboard3D, Model3D, sampleModelAnimation3D } from "@takten/graphics3d";
import {
  intersectPlane3D,
  project3D,
  Render,
  screenRay3D,
  viewAt,
  type SpatialPick,
} from "@takten/render";
import { recordingFromBytes, ReplayPlayer, replayPlugin } from "@takten/replay";
import { Sprite } from "@takten/sprite";
import { addTransform3D, Transform3D } from "@takten/transform";
import { UiApi, type InspectedNode } from "@takten/ui";
import { Effect } from "effect";

import { configure, inputs, type Mode } from "./main";
import { Caught, choice, goal, Hunt, seconds, stones } from "./rules";

const open = (mode: Mode = "simulation") =>
  createTestGame(import.meta.dir, {
    seed: 42,
    configure: (options, start) => configure(options, start, mode),
  });

function press(game: GameRun, code: string) {
  game.platform.input.emit({ type: "keydown", code });
  game.platform.input.emit({ type: "keyup", code });
}

async function replay(game: GameRun, mode: Mode) {
  const recording = recordingFromBytes(game.recording());
  const other = await createTestGame(import.meta.dir, {
    seed: recording.seed,
    record: false,
    configure: (options, start) =>
      Effect.map(configure(options, start, mode), (b) => b.use(replayPlugin)),
  });
  try {
    const { contentHash, codeHash } = recording;
    const player = new ReplayPlayer(other.app, recording, { inputs, contentHash, codeHash });
    try {
      expect(player.run({ stopAtDivergence: true })).toBeNull();
      expect(player.position).toBe(game.stepIndex);
      expect(other.stateHash).toBe(game.stateHash);
      press(other, "KeyR");
    } finally {
      player.dispose();
    }
    const fox = other.entities(Hunt)[0]!;
    other.step(2);
    expect(other.app.world.isAlive(fox)).toBe(true);
    press(other, "KeyR");
    other.step(2);
    expect(other.app.world.isAlive(fox)).toBe(false);
  } finally {
    await other.close();
  }
}

test("a displayed stone issues one command, and a pick across a seek never enters the recording", async () => {
  const game = await open();
  try {
    const { app, platform } = game;
    game.frame();
    const render = app.get(Render);
    const shown = app.presentation;
    const bugs = shown.query(Billboard3D);
    const visible = Array.from({ length: bugs.count() }, (_, i) => bugs.seek(i)).filter((id) =>
      shown.getField(id, Billboard3D, "visible"),
    );
    expect(visible).toHaveLength(1);
    const hit = { kind: "hit", world: shown, entity: visible[0]! } as const;
    let request = Promise.withResolvers<SpatialPick>();
    Object.assign(render, {
      spatial: { ...render.spatial, kind: "rendered", pick: () => request.promise },
    });
    function click() {
      const pointer = { id: 1, pointerType: "mouse", x: 872, y: 313 } as const;
      platform.input.emit({ ...pointer, type: "pointerdown", buttons: 1 });
      platform.input.emit({ ...pointer, type: "pointerup", buttons: 0 });
    }
    click();
    request.resolve(hit);
    await request.promise;
    game.step();
    expect(choice.read(app.world)).toBe(0);
    game.step();
    request = Promise.withResolvers<SpatialPick>();
    click();
    app.notifyTimelineSeek(-2);
    request.resolve(hit);
    await request.promise;
    game.step(28);
    const recording = recordingFromBytes(game.recording());
    expect(recording.steps.map((s) => s.input[0]).filter(Boolean)).toEqual([2]);
    expect(recording.steps[1]!.input[0]).toBe(2);
    expect(recording.steps[2]!.input[0]).toBe(0);
    expect(app.world.getField(game.entities(Hunt)[0]!, Hunt, "score")).toBe(1);
    await replay(game, "simulation");
  } finally {
    await game.close();
  }
});

test("the projected number keeps its touch target across resize and consumes the tap before picking", async () => {
  const game = await open("presentation");
  try {
    const { app, platform } = game;
    const ui = app.get(UiApi);
    const render = app.get(Render);
    let picks = 0;
    Object.assign(render, {
      spatial: {
        ...render.spatial,
        kind: "rendered",
        pick: async () => {
          picks++;
          return { kind: "miss" };
        },
      },
    });
    const flatten = (node: InspectedNode): InspectedNode[] => [
      node,
      ...node.children.flatMap(flatten),
    ];
    game.frame();
    platform.setViewport({ width: 844, height: 390 });
    render.resize(844, 390, 3);
    game.frame(2);
    const stoneBefore = flatten(ui.inspect()).find((node) => node.label === "Stone 2")!.rect;
    platform.setViewport({
      safeArea: { top: 0, right: 47, bottom: 21, left: 47 },
      occluded: [{ x: 746, y: 12, width: 88, height: 32 }],
    });
    game.frame(2);
    const phone = flatten(ui.inspect());
    const restart = phone.find((node) => node.label === "Restart")!.rect;
    const stone = phone.find((node) => node.label === "Stone 2")!.rect;
    const unit = ui.viewport.peek().scale;
    expect((restart.x + restart.width) * unit).toBeLessThan(746);
    expect(stone).toEqual(stoneBefore);
    platform.setViewport({
      width: 1920,
      height: 800,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      occluded: [],
    });
    render.resize(1920, 800, 1);
    game.frame(2);
    const { rect } = flatten(ui.inspect()).find((node) => node.label === "Stone 2")!;
    const scale = ui.viewport.peek().scale;
    const pointer = {
      id: 1,
      pointerType: "touch",
      x: (rect.x + rect.width / 2) * scale,
      y: (rect.y + rect.height / 2) * scale,
    } as const;
    expect(pointer.x).toBeCloseTo(1218, 0);
    expect(pointer.y).toBeCloseTo(229, 0);
    platform.input.emit({ ...pointer, type: "pointerdown", buttons: 1 });
    platform.input.emit({ ...pointer, type: "pointerup", buttons: 0 });
    game.frame(30);
    expect(picks).toBe(0);
    expect(app.world.getField(game.entities(Hunt)[0]!, Hunt, "score")).toBe(1);
  } finally {
    await game.close();
  }
});

test("presentation-only play and restart replay every step on a planar host", async () => {
  const game = await open("presentation");
  try {
    const { app } = game;
    const shown = app.presentation;
    game.frame();
    const old = shown.query(Camera3D).first();
    const oldIcon = shown.query(Sprite).first();
    const oldActor = shown.query(Model3D).first();
    const count = shown.query(Transform3D).count();
    expect(app.components.has("Model3D")).toBe(false);
    expect(app.get(Render).targetViews).toMatchObject([{ everyFrames: 4, clearAlpha: 0 }]);
    press(game, "Digit2");
    game.frame(30);
    expect(app.world.getField(game.entities(Hunt)[0]!, Hunt, "score")).toBe(1);
    press(game, "KeyR");
    game.frame(3);
    expect(app.world.getField(game.entities(Hunt)[0]!, Hunt, "phase")).toBe("ready");
    for (const id of [old, oldIcon, oldActor]) expect(shown.isAlive(id)).toBe(false);
    expect(shown.query(Transform3D).count()).toBe(count);
    expect(shown.query(Camera3D).count()).toBe(2);
    expect(shown.query(Model3D).count()).toBe(2);
    expect(shown.query(Sprite).count()).toBe(1);
    press(game, "Digit2");
    game.frame(31);
    await replay(game, "planar");
  } finally {
    await game.close();
  }
});

for (const mode of ["simulation", "presentation"] as const) {
  test(
    mode + " playback keeps both views in phase through late loading, pause and scrub",
    async () => {
      const game = await open(mode);
      try {
        const { app } = game;
        const world = app.presentation;
        const { spatial } = app.get(Render);
        if (spatial.kind !== "inspection") throw new Error("Expected headless model inspection");
        const actors: EntityId[] = [];
        world.query(Model3D).each((id, model) => {
          actors[model.layer] = id;
        });
        const actor = actors[0]!;
        const portrait = actors[1]!;
        const clips = spatial.model(world.getField(actor, Model3D, "source"))!.clips;
        expect(clips.map((clip) => clip.name)).toEqual(["Survey", "Walk", "Run", "Head turn"]);
        const duration = (name: string) => clips.find((c) => c.name === name)?.duration;
        const frame = (steps: number) => {
          const { alpha } = app.frame(steps * app.stepDt);
          const pose = sampleModelAnimation3D(app, world, actor, alpha, duration)!;
          expect(sampleModelAnimation3D(app, world, portrait, alpha, duration)).toEqual(pose);
          return pose;
        };
        let cues = 0;
        app.onceEvent(
          Caught,
          (e) => e.stone,
          () => {
            cues++;
          },
        );
        const loading = spyOn(spatial, "model").mockReturnValue(undefined);
        press(game, "Digit2");
        app.frame(2.5 * app.stepDt);
        loading.mockRestore();
        const late = frame(2.25);
        expect(late.seconds).toBeCloseTo((mode === "simulation" ? 3.75 : 4.75) * app.stepDt, 9);
        expect(late.seconds2).toBeCloseTo(0.22 + late.seconds, 9);
        expect(late.weight).toBeGreaterThan(0);
        expect(late.weight).toBeLessThan(1);
        app.setExecutionPhase("paused_idle");
        const paused = frame(0);
        expect(frame(40)).toEqual(paused);
        app.setExecutionPhase("stepping_once");
        app.step();
        app.notifyTimelineSeek(1);
        const single = frame(40);
        expect(single.seconds).toBeCloseTo(paused.seconds + app.stepDt, 9);
        expect(frame(40)).toEqual(single);
        app.setExecutionPhase("playing");
        const slow = app.time.hold(0.5);
        const scaled = frame(1);
        slow.release();
        expect(scaled.seconds).toBeCloseTo(
          single.seconds + (mode === "simulation" ? 0 : app.stepDt / 2),
          9,
        );

        const before = app.world.snapshot();
        game.frame(30);
        app.setExecutionPhase("paused_idle");
        const tail = frame(0);
        expect(single.clip).toBe("Survey");
        expect(tail.clip).toBe("Head turn");
        const hash = game.stateHash;
        expect(cues).toBe(1);
        app.setExecutionPhase("scrub_resim");
        app.world.restore(before);
        app.notifyTimelineSeek(-30);
        // The selected take and stride follow Hunt even when the presentation clock holds.
        expect(frame(20)).toEqual(
          mode === "simulation" ? single : { ...tail, clip: single.clip, weight: single.weight },
        );
        game.step(30);
        app.notifyTimelineSeek(30);
        app.setExecutionPhase("playing");
        expect(frame(0)).toEqual(tail);
        expect(game.stateHash).toBe(hash);
        expect(cues).toBe(1);
      } finally {
        await game.close();
      }
    },
  );
}

test("the owl follows the hunt and carries its painted head through a restored crossfade", async () => {
  const game = await open();
  try {
    const { app } = game;
    const owl = game.entities(AnimationStateMachine, Model3D)[0]!;
    const head = game.entities(SocketAttachment3D, Model3D)[0]!;
    game.step();
    expect(currentState(app, owl)).toBe("watch");
    const perch = modelSocketOf(app, owl, "head");
    press(game, "Digit2");
    game.step(10);
    expect(currentState(app, owl)).toBe("flutter");
    game.step(18);
    expect(currentState(app, owl)).toBe("cheer");
    const transition = game.stepIndex;
    game.step(10);
    const peak = modelSocketOf(app, owl, "head");
    expect(peak.m13).toBeGreaterThan(perch.m13 + 0.25);
    expect(modelAttachmentOf(app, head)).toEqual(peak);
    const hash = game.stateHash;
    game.goTo(transition);
    game.frame(10);
    expect(game.stateHash).toBe(hash);
    expect(modelAttachmentOf(app, head)).toEqual(peak);
    game.step(30);
    expect(currentState(app, owl)).toBe("watch");
    expect(modelSocketOf(app, owl, "head").m13).toBeCloseTo(perch.m13);
    press(game, "KeyR");
    game.step(2);
    expect(app.world.isAlive(owl)).toBe(false);
    expect(app.world.isAlive(head)).toBe(false);
    expect(game.entities(Model3D)).toHaveLength(2);
  } finally {
    await game.close();
  }
});

test("only the first move starts the countdown and a new round can be won after a timeout", async () => {
  const game = await open();
  try {
    const state = () => game.app.world.get(game.entities(Hunt)[0]!, Hunt);
    game.frame(4);
    expect(state().elapsed).toBe(0);
    press(game, "Digit1");
    game.step(Math.round(seconds / game.app.stepDt) - 1);
    expect(state().phase).toBe("running");
    game.frame();
    expect(state().phase).toBe("lost");
    press(game, "KeyR");
    game.frame(2);
    expect(state().phase).toBe("ready");
    for (let i = 0; i < goal; i++) {
      press(game, "Digit" + state().gold);
      game.step(56);
    }
    expect(state()).toMatchObject({ phase: "won", score: goal });
    await replay(game, "simulation");
  } finally {
    await game.close();
  }
});

test("a blended split ray records one stone choice and replays without sampling the camera", async () => {
  const game = await open();
  try {
    const { app } = game;
    const shown = app.presentation;
    const local = app.get(LocalCamera).presentation;
    const render = app.get(Render);
    const actor = shown.spawn();
    addTransform3D(shown, actor);
    function shot(x: number) {
      const camera = shown.spawn();
      addTransform3D(shown, camera);
      shown.add(camera, Camera3D, { viewportX: 0.5, viewportWidth: 0.5 });
      shown.add(camera, CameraRig3D, { subject: actor, pivotX: x, offsetY: 8, offsetZ: 9 });
      local.setSeat(camera, 1);
      return camera;
    }
    const a = shot(-2),
      b = shot(2);
    local.show(a);
    game.frame();
    local.show(b, { seconds: 1 });
    game.frame(31);
    const view = render.displayedViews[0]!;
    if (view.kind !== "3d") throw Error("expected a spatial view");
    expect(view.pose.m03).toBeCloseTo(0, 6);
    const pixel = project3D(view, { ...stones[1]!, y: 0 });
    if (pixel.kind !== "visible") throw Error("stone outside split");
    expect(viewAt(render.displayedViews, pixel.x, pixel.y, 1)).toBe(view);
    expect(viewAt(render.displayedViews, pixel.x, pixel.y, 0)).toBeUndefined();
    const ray = screenRay3D(view, pixel.x, pixel.y)!;
    const hit = intersectPlane3D(ray, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 })!;
    const index = stones.findIndex((s) => Math.hypot(hit.x - s.x, hit.z - s.z) < 0.1);
    expect(index).toBe(1);
    choice.send(app.world, index + 1);
    game.step(32);
    const recording = recordingFromBytes(game.recording());
    expect(recording.steps.map((s) => s.input[0]).filter(Boolean)).toEqual([2]);
    expect(app.world.getField(game.entities(Hunt)[0]!, Hunt, "score")).toBe(1);
    await replay(game, "simulation");
  } finally {
    await game.close();
  }
});
