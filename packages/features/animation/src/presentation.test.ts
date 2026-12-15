import { expect, test } from "bun:test";
import { type EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { buildScene, compilePrefab, parseDocument, spawnPrefab } from "@takten/scene";
import { loadPrefab } from "@takten/scene/runtime";
import { Sprite, spritePlugin } from "@takten/sprite";
import { ChildOf, Transform2D, addTransform, transformPlugin } from "@takten/transform";

import {
  AnimationFinished,
  AnimationPart,
  AnimationPlayer,
  AnimationStateMachine,
  Animations,
  SkinSet,
  animationPlugin,
  currentState,
  onEntityMarker,
  partId,
  play,
  presentationAnimation,
  seek,
} from "./index";
import { compileClip, compileSkinSet } from "./documents";
import { showPose } from "./editing";
import { Glow, Hit, clip, machine, registry, setup } from "./testing";

test("an authored presentation-only track leaves simulation snapshots and hashes identical", () => {
  const builder = (presentationEntities?: number) =>
    createApp({ presentationEntities, maxEntities: 8, rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin());
  const plain = buildTestApp(builder());
  const headless = buildTestApp(builder().presentationComponent(Glow));
  const shown = buildTestApp(builder(8).presentationComponent(Glow));
  const anim = shown.get(Animations);
  const glow = clip({ tracks: { "Glow.amount": { keys: { 0: 0, 1: 8 } } } });
  anim.defineClip("glow", glow);
  headless.get(Animations).defineClip("glow", glow);
  const world = shown.presentation;
  const file = "glow.prefab";
  const document = parseDocument(
    JSON.stringify({
      root: "glow",
      entities: { glow: { Glow: {}, AnimationPlayer: { clip: "glow" } } },
    }),
    file,
    registry,
  );
  const data = buildScene(file, { documents: new Map([[file, document]]), registry });
  expect(() =>
    loadPrefab(data, {
      components: shown.components,
      relations: shown.relations,
      resolveAsset: anim.resolveAsset,
    }),
  ).toThrow(/glow.prefab.*Glow.*presentation-only.*app\.presentation/);
  const prefab = loadPrefab(data, {
    components: shown.presentationComponents,
    relations: shown.relations,
    resolveAsset: anim.resolveAsset,
  });
  const { root: e } = spawnPrefab({ world }, prefab);
  world.flush();
  seek(presentationAnimation(shown), e, 0.5);
  shown.frame(0);
  plain.step();
  headless.step();
  shown.step();

  expect(world.getField(e, Glow, "amount")).toBe(4);
  expect(shown.presentationComponents.get(Glow.name)).toBe(Glow);
  expect(shown.components.has(Glow.name)).toBe(false);
  expect(shown.world.stateHash()).toBe(plain.world.stateHash());
  expect(headless.world.stateHash()).toBe(shown.world.stateHash());
  expect(shown.world.snapshot()).toEqual(plain.world.snapshot());
});

function display(clock: "real" | "scaled") {
  const app = buildTestApp(
    createApp({ presentationEntities: 8, maxEntities: 8, rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin({ presentationClock: clock })),
  );
  const anim = app.get(Animations);
  const handle = anim.defineClip(
    "look",
    clip({ tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } }),
  );
  const sim = app.world.spawn();
  addTransform(app.world, sim, { x: 91 });
  const e = app.presentation.spawn();
  addTransform(app.presentation, e);
  app.presentation.add(e, AnimationPlayer, { clip: handle });
  const x = () => app.presentation.getField(e, Transform2D, "x");
  return { app, e, x, sim };
}

test("presentation clips follow their frame clock and accept an external seek while time is held", () => {
  const real = display("real");
  const scaled = display("scaled");
  real.app.time.hold(0);
  scaled.app.time.hold(0);
  for (const { app } of [real, scaled]) {
    app.frame(0);
    app.frame(0.125);
  }
  expect(real.x()).toBeCloseTo(7.5);
  expect(scaled.x()).toBe(0);
  seek(presentationAnimation(scaled.app), scaled.e, 0.5);
  scaled.app.frame(0);
  expect(scaled.x()).toBe(30);
  expect(real.app.world.getField(real.sim, Transform2D, "x")).toBe(91);
  expect(scaled.app.world.getField(scaled.sim, Transform2D, "x")).toBe(91);
  expect(real.app.stepIndex).toBe(0);
  expect(scaled.app.stepIndex).toBe(0);
});

test("presentation playback sends markers in time order and seeking only shows the pose", () => {
  const markers: string[] = [];
  const app = buildTestApp(
    createApp({ presentationEntities: 4, rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(
        animationPlugin({ events: [Hit], onPresentationMarker: ({ name }) => markers.push(name) }),
      ),
  );
  const world = app.presentation;
  const anim = app.get(Animations);
  const handle = anim.defineClip(
    "marked",
    clip({
      tracks: { "face:Transform2D.x": { keys: { 0: 0, 1: 10 } } },
      markers: { beats: { keys: { 0.25: "land", 0.75: "show" } } },
      events: { hit: { event: "Hit", keys: { 0.2: { damage: 20 } } } },
    }),
  );
  const file = "preview.prefab";
  const document = parseDocument(
    JSON.stringify({
      root: "root",
      entities: {
        root: { Transform2D: {}, AnimationPlayer: { clip: "marked" } },
        face: { parent: "root", Transform2D: {}, AnimationPart: { id: "face" } },
      },
    }),
    file,
    registry,
  );
  const { root: e, entities } = spawnPrefab(
    { world },
    compilePrefab(file, {
      documents: new Map([[file, document]]),
      registry,
      resolveAsset: anim.resolveAsset,
    }),
  );
  world.flush();
  const face = entities.get("face")!;
  const target = presentationAnimation(app);
  let gameEvents = 0;
  app.onStepEvent(Hit, () => gameEvents++);
  seek(target, e, 0.125);
  app.frame(0);
  expect(world.getField(face, Transform2D, "x")).toBe(1.25);
  play(target, e, handle, { restart: true });
  app.frame(0);
  app.frame(1);
  expect(markers).toEqual(["land", "show"]);
  expect(gameEvents).toBe(0);
  expect(world.events.peek(Hit, () => {})).toBe(0);
  expect(world.events.peek(AnimationFinished, () => {})).toBe(0);
  seek(target, e, 0.5);
  app.frame(0);
  expect(world.getField(face, Transform2D, "x")).toBe(5);
  showPose(target, e, "marked", 0.125);
  expect(world.getField(face, Transform2D, "x")).toBe(1.25);
  expect(markers).toEqual(["land", "show"]);
});

test("a presentation state machine changes pose with frame time while the simulation is held", () => {
  const { app } = display("real");
  app.time.hold(0);
  const anim = app.get(Animations);
  anim.defineClip("pose", clip({ tracks: { "Transform2D.x": { keys: { 0: 42 } } } }));
  const handle = anim.defineMachine(
    "view",
    machine({
      start: "enter",
      states: { enter: { clip: "look" }, hold: { clip: "pose" } },
      transitions: { entered: { from: "enter", to: "hold", after: 0.125 } },
    }),
  );
  const e: EntityId = app.presentation.spawn();
  addTransform(app.presentation, e);
  app.presentation.add(e, AnimationStateMachine, { machine: handle });
  app.frame(0);
  expect(currentState(presentationAnimation(app), e)).toBe("enter");
  app.frame(0.15);
  expect(currentState(presentationAnimation(app), e)).toBe("hold");
  expect(app.presentation.getField(e, Transform2D, "x")).toBe(42);
  expect(app.stepIndex).toBe(0);
});

test.each(["player", "machine"] as const)(
  "a paused presentation %s emits markers only across an opted-in forward seek",
  (kind) => {
    const seen: [string, number][] = [];
    const app = buildTestApp(
      createApp({ presentationEntities: 4 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(
          animationPlugin({
            events: [Hit],
            onPresentationMarker: ({ name, entity }) => {
              seen.push([name, app.presentation.getField(entity, Transform2D, "x")]);
            },
          }),
        ),
    );
    const world = app.presentation;
    const anim = app.get(Animations);
    const handle = anim.defineClip(
      "beats",
      clip({
        tracks: { "Transform2D.x": { keys: { 0: 0, 1: 8 } } },
        markers: { beats: { keys: { 0: "start", 0.25: "first", 0.75: "second", 1: "end" } } },
        events: { hit: { event: "Hit", keys: { 0.5: { damage: 20 } } } },
      }),
    );
    const e = world.spawn();
    addTransform(world, e);
    if (kind === "player") world.add(e, AnimationPlayer, { playing: false, clip: handle });
    else
      world.add(e, AnimationStateMachine, {
        playing: false,
        machine: anim.defineMachine(
          "view",
          machine({ start: "view", states: { view: { clip: "beats" } } }),
        ),
      });
    const target = presentationAnimation(app);
    seek(target, e, 0.75, { emitMarkers: true });
    expect(seen).toEqual([]);
    app.frame(0);
    expect(seen).toEqual([
      ["first", 6],
      ["second", 6],
    ]);
    seek(target, e, 1, { emitMarkers: true });
    seek(target, e, 0.75, { emitMarkers: true });
    app.frame(0);
    expect(seen).toHaveLength(2);
    seek(target, e, 0.75, { emitMarkers: true });
    seek(target, e, 2, { emitMarkers: true });
    app.frame(0);
    expect(seen).toEqual([
      ["first", 6],
      ["second", 6],
      ["end", 8],
    ]);
    seek(target, e, 0, { emitMarkers: true });
    app.frame(0);
    seek(target, e, 1);
    app.frame(0);
    expect(seen).toHaveLength(3);
    expect(world.events.peek(Hit, () => {})).toBe(0);
    expect(app.world.events.peek(Hit, () => {})).toBe(0);
  },
);

test("a sub-clip started inside a long frame advances for the time remaining and orders its markers", () => {
  const markers: string[] = [];
  const app = buildTestApp(
    createApp({ presentationEntities: 8 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin({ onPresentationMarker: ({ name }) => markers.push(name) })),
  );
  const world = app.presentation;
  const anim = app.get(Animations);
  anim.defineClip(
    "child",
    clip({
      tracks: { "Transform2D.x": { keys: { 0: 0, 1: 100 } } },
      markers: { beats: { keys: { 0.03: "child" } } },
    }),
  );
  const outer = anim.defineClip(
    "parent",
    clip({
      length: 1,
      clips: { start: { part: "child", keys: { 0.1: "child" } } },
      markers: { beats: { keys: { 0.11: "before", 0.2: "after" } } },
    }),
  );
  const root = world.spawn();
  const child = world.spawn();
  addTransform(world, root);
  addTransform(world, child);
  world.relate(child, ChildOf, root);
  world.add(child, AnimationPart, { id: partId("child") });
  world.add(child, AnimationPlayer);
  world.add(root, AnimationPlayer, { clip: outer });
  app.frame(0);
  app.frame(0.25);
  expect(world.getField(child, Transform2D, "x")).toBeCloseTo(15);
  expect(markers).toEqual(["before", "child", "after"]);
  showPose(presentationAnimation(app), root, "parent", 0.25);
  expect(world.getField(child, Transform2D, "x")).toBeCloseTo(15);

  const target = presentationAnimation(app);
  world.setField(root, AnimationPlayer, "playing", false);
  world.setField(child, AnimationPlayer, "speed", 2);
  seek(target, root, 0);
  app.frame(0);
  markers.length = 0;
  seek(target, root, 0.25, { emitMarkers: true });
  app.frame(0);
  expect(world.getField(child, Transform2D, "x")).toBeCloseTo(30);
  expect(markers).toEqual(["before", "child", "after"]);
});

test("code and clip keys select named textures on a presentation sprite part", () => {
  const app = buildTestApp(
    createApp({ presentationEntities: 8 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(animationPlugin()),
  );
  const world = app.presentation;
  const anim = app.get(Animations);
  const calm = anim.defineSkinSet(
    "calm",
    compileSkinSet({ parts: { face: { texture: "calm.png" } } }, "calm"),
  );
  anim.defineSkinSet(
    "alert",
    compileSkinSet({ parts: { face: { texture: "alert.png" } } }, "alert"),
  );
  const root = world.spawn();
  const face = world.spawn();
  world.relate(face, ChildOf, root);
  world.add(face, AnimationPart, { id: partId("face") });
  world.add(face, Sprite);
  world.add(root, SkinSet);
  world.setField(root, SkinSet, "set", calm);
  app.frame(0);
  expect(world.getField(face, Sprite, "texture")).toBe(anim.resolveAsset("texture", "calm.png"));

  const expression = anim.defineClip(
    "expression",
    compileClip(
      {
        tracks: { "SkinSet.set": { keys: { 0: "calm", 0.25: "alert" } } },
      },
      "expression",
      { registry },
    ),
  );
  world.add(root, AnimationPlayer, { clip: expression });
  app.frame(0);
  app.frame(0.25);
  expect(world.getField(face, Sprite, "texture")).toBe(anim.resolveAsset("texture", "alert.png"));
});

test("timeline scrubbing applies the authored skin set and its keyed switch without a step", () => {
  const { app, world, anim, assets, entity } = setup();
  const root = entity();
  const face = entity(root, "face");
  world.add(face, Sprite);
  const calm = anim.defineSkinSet(
    "calm",
    compileSkinSet({ parts: { face: { texture: "calm.png" } } }, "calm"),
  );
  anim.defineSkinSet(
    "alert",
    compileSkinSet({ parts: { face: { texture: "alert.png" } } }, "alert"),
  );
  world.add(root, SkinSet, { set: calm });
  anim.defineClip("hold", clip({ length: 1 }));
  anim.defineClip(
    "expression",
    compileClip(
      { tracks: { "SkinSet.set": { keys: { 0: "calm", 0.25: "alert" } } } },
      "expression",
      { registry },
    ),
  );
  showPose(app, root, "hold", 0);
  expect(world.getField(face, Sprite, "texture")).toBe(assets.texture("calm.png"));
  showPose(app, root, "expression", 0.25);
  expect(world.getField(face, Sprite, "texture")).toBe(assets.texture("alert.png"));
  expect(app.stepIndex).toBe(0);
});

test("onEntityMarker delivers entity-scoped markers, supports manual dispose, and auto-cleans on destroy", () => {
  const app = buildTestApp(
    createApp({ presentationEntities: 8 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin()),
  );
  const world = app.presentation;
  const anim = app.get(Animations);
  const handle = anim.defineClip(
    "beats",
    clip({
      tracks: { "Transform2D.x": { keys: { 0: 0, 1: 10 } } },
      markers: {
        root: { keys: { 0.25: "step", 0.75: "land" } },
        arm: { part: "arm", keys: { 0.5: "swing" } },
      },
    }),
  );
  const spawnActor = () => {
    const root = world.spawn();
    const arm = world.spawn();
    addTransform(world, root);
    addTransform(world, arm);
    world.relate(arm, ChildOf, root);
    world.add(arm, AnimationPart, { id: partId("arm") });
    world.add(root, AnimationPlayer, { clip: handle });
    return { root, arm };
  };
  const a = spawnActor();
  const b = spawnActor();
  const target = presentationAnimation(app);

  const aMarkers: string[] = [];
  const aArmMarkers: string[] = [];
  const bMarkers: string[] = [];
  const offA = onEntityMarker(target, a.root, ({ name }) => aMarkers.push(name));
  onEntityMarker(target, a.arm, ({ name }) => aArmMarkers.push(name));
  onEntityMarker(target, b.root, ({ name }) => bMarkers.push(name));

  // Simulation target and dead entities are rejected explicitly.
  expect(() => onEntityMarker(app, a.root, () => {})).toThrow(/presentation target/);
  const dead = world.spawn();
  world.destroyImmediate(dead);
  expect(() => onEntityMarker(target, dead, () => {})).toThrow(/not alive/);

  app.frame(0);
  app.frame(0.6);
  expect(aMarkers).toEqual(["step"]);
  expect(aArmMarkers).toEqual(["swing"]);
  expect(bMarkers).toEqual(["step"]);

  // Destroy `b.root` immediately and manually dispose `a.root`.
  world.destroyImmediate(b.root);
  offA();
  offA(); // idempotent
  app.frame(0.4);
  expect(aMarkers).toEqual(["step"]);
  expect(bMarkers).toEqual(["step"]);
  // `a.arm` is still alive and subscribed.
  expect(aArmMarkers).toEqual(["swing"]);

  // Deferred destroy via commands also auto-unsubscribes before the next frame's marker pass.
  const c = spawnActor();
  const cMarkers: string[] = [];
  onEntityMarker(target, c.root, ({ name }) => cMarkers.push(name));
  world.commands.destroy(c.root);
  app.frame(0);
  app.frame(0.5);
  expect(cMarkers).toEqual([]);
});

test.each(["player", "machine"] as const)(
  "seek with sampleNow: true poses %s, sub-clips, SkinSet, and emits forward markers synchronously without double-firing",
  (kind) => {
    const app = buildTestApp(
      createApp({ presentationEntities: 8 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(animationPlugin()),
    );
    const world = app.presentation;
    const anim = app.get(Animations);
    const calm = anim.defineSkinSet(
      "calm",
      compileSkinSet({ parts: { face: { texture: "calm.png" } } }, "calm"),
    );
    anim.defineSkinSet(
      "alert",
      compileSkinSet({ parts: { face: { texture: "alert.png" } } }, "alert"),
    );
    anim.defineClip(
      "sub",
      clip({
        tracks: { "Transform2D.y": { keys: { 0: 0, 1: 40 } } },
        markers: { sub: { keys: { 0.15: "sub-hit" } } },
      }),
    );
    const main = anim.defineClip(
      "main",
      compileClip(
        {
          length: 1,
          tracks: {
            "Transform2D.x": { keys: { 0: 0, 1: 20 } },
            "SkinSet.set": { keys: { 0: "calm", 0.5: "alert" } },
          },
          clips: { sub: { part: "face", keys: { 0.25: "sub" } } },
          markers: { beats: { keys: { 0.2: "early", 0.6: "mid", 0.9: "late" } } },
        },
        "main",
        { registry },
      ),
    );
    const root = world.spawn();
    const face = world.spawn();
    addTransform(world, root);
    addTransform(world, face);
    world.relate(face, ChildOf, root);
    world.add(face, AnimationPart, { id: partId("face") });
    world.add(face, AnimationPlayer);
    world.add(face, Sprite);
    world.add(root, SkinSet, { set: calm });
    if (kind === "player") {
      world.add(root, AnimationPlayer, { playing: false, clip: main });
    } else {
      world.add(root, AnimationStateMachine, {
        playing: false,
        machine: anim.defineMachine(
          "view",
          machine({ start: "view", states: { view: { clip: "main" } } }),
        ),
      });
    }
    const target = presentationAnimation(app);
    const seen: [string, number, number][] = [];
    onEntityMarker(target, root, ({ name }) => {
      seen.push([
        name,
        world.getField(root, Transform2D, "x"),
        world.getField(face, Transform2D, "y"),
      ]);
    });
    onEntityMarker(target, face, ({ name }) => {
      seen.push([
        name,
        world.getField(root, Transform2D, "x"),
        world.getField(face, Transform2D, "y"),
      ]);
    });

    seek(target, root, 0.75, { emitMarkers: true, sampleNow: true });
    // Updated synchronously before any frame() call, and markers observed the updated pose.
    expect(world.getField(root, Transform2D, "x")).toBeCloseTo(15);
    expect(world.getField(face, Transform2D, "y")).toBeCloseTo(20);
    expect(world.getField(face, Sprite, "texture")).toBe(anim.resolveAsset("texture", "alert.png"));
    expect(seen).toEqual([
      ["early", 15, 20],
      ["sub-hit", 15, 20],
      ["mid", 15, 20],
    ]);

    // Subsequent frame does not re-emit already consumed markers.
    app.frame(0);
    expect(seen).toHaveLength(3);

    // Backward seek with sampleNow updates pose immediately and emits no markers.
    seek(target, root, 0.1, { emitMarkers: true, sampleNow: true });
    expect(world.getField(root, Transform2D, "x")).toBeCloseTo(2);
    expect(seen).toHaveLength(3);

    // Deferred seek followed by silent sampleNow cancels the deferred marker delivery.
    seek(target, root, 0.5, { emitMarkers: true });
    seek(target, root, 0.95, { emitMarkers: false, sampleNow: true });
    expect(world.getField(root, Transform2D, "x")).toBeCloseTo(19);
    app.frame(0);
    expect(seen).toHaveLength(3);
  },
);
