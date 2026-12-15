import { describe, expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { v2 } from "@takten/math";
import {
  ChildOf,
  GlobalTransform2D,
  Inherit2D,
  Transform2D,
  addTransform,
  transformPlugin,
} from "@takten/transform";

import {
  AnimationPlayer,
  AnimationStateMachine,
  JiggleBone2D,
  RootMotion2D,
  SkinnedMesh2D,
  Skinner,
  animationPlugin,
  currentState,
  enterState,
  machineParameters,
  play,
  playOneShot,
  rootMotionOf,
  seek,
  spawnBone,
  type AnimationPluginOptions,
} from "./index";
import { compileSkin, stateMachine } from "./documents";
import { clip, machine as compile, setup, trace } from "./testing";

describe("capture", () => {
  test("fades from what the fields hold, along the curve of the fade", () => {
    const { app, world, anim, entity, x } = setup();
    const goal = anim.defineClip("goal", clip({ tracks: { "Transform2D.x": { keys: { 0: 0 } } } }));
    const e = entity();
    world.add(e, AnimationPlayer);
    world.setField(e, Transform2D, "x", 100);
    play(app, e, goal, { fade: 0.1, capture: true, ease: "quadOut" });
    for (let i = 1; i <= 6; i++) {
      app.step();
      expect(x(e)).toBeCloseTo(100 * (1 - i / 6) ** 2, 9);
    }
    expect(x(e)).toBe(0);
  });

  test("of a moving clip mixes its current pose with the fields as they were", () => {
    const { app, world, anim, entity, x } = setup();
    const ramp = { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } as const;
    const e = entity();
    world.add(e, AnimationPlayer);
    world.setField(e, Transform2D, "x", 100);
    play(app, e, anim.defineClip("ramp", clip({ tracks: ramp })), { fade: 0.5, capture: true });
    app.stepN(15);
    // Half way through the fade the clip has shown 14 steps of 1.
    expect(x(e)).toBeCloseTo(0.5 * 100 + 0.5 * 14, 9);
    const snapshot = world.snapshot();
    const first = trace(app, 20);
    world.restore(snapshot);
    expect(trace(app, 20)).toEqual(first);
    expect(x(e)).toBeCloseTo(34, 9);
  });
});

test("a clip can have a fade of its own from a particular clip", () => {
  const { app, world, anim, entity, x } = setup();
  const still = (value: number) => ({ "Transform2D.x": { keys: { 0: value } } }) as const;
  const idle = anim.defineClip("idle", clip({ loop: "loop", tracks: still(0) }));
  const run = anim.defineClip("run", clip({ loop: "loop", tracks: still(0) }));
  const stop = anim.defineClip(
    "stop",
    clip({ loop: "loop", tracks: still(60), fadeFrom: { run: 0.2 } }),
  );
  const after = (first: number, fade?: number) => {
    const e = entity();
    world.add(e, AnimationPlayer, { clip: first });
    app.step();
    play(app, e, stop, fade === undefined ? {} : { fade });
    app.step();
    return x(e);
  };
  expect(after(idle)).toBe(60);
  expect(after(run)).toBeCloseTo(60 / 12, 9);
  expect(after(run, 0)).toBe(60);
});

test("seeking a clip moves the clips it has started along, to any depth", () => {
  const { app, world, anim, entity, x } = setup();
  anim.defineClip("eye", clip({ tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } }));
  const face = clip({ length: 2, clips: { eye: { part: "eye", keys: { 0.25: "eye" } } } });
  anim.defineClip("face", face);
  const body = clip({ length: 4, clips: { face: { part: "face", keys: { 0.5: "face", 3: "" } } } });
  const whole = anim.defineClip("body", body);
  const root = entity();
  const head = entity(root, "face");
  const eye = entity(head, "eye");
  for (const e of [root, head, eye]) world.add(e, AnimationPlayer);
  play(app, root, whole);
  app.step();
  seek(app, root, 1.25);
  app.step();
  expect(x(eye)).toBe(30);
  app.step();
  expect(x(eye)).toBeCloseTo(31, 9);
  seek(app, root, 3.5);
  app.step();
  expect(world.getField(head, AnimationPlayer, "clip")).toBe(0);
  // Back to before any of them started.
  seek(app, root, 1.25);
  app.step();
  seek(app, root, 0.1);
  app.stepN(2);
  for (const e of [head, eye]) expect(world.getField(e, AnimationPlayer, "clip")).toBe(0);
});

describe("root motion", () => {
  function walker(doc = walk) {
    const s = setup();
    const e = s.entity();
    const handle = s.anim.defineClip("walk", doc);
    s.world.add(e, RootMotion2D);
    const motion = () => {
      const { x, y, rotation } = s.world.get(e, RootMotion2D);
      return [x, y, rotation] as const;
    };
    return { ...s, e, handle, motion };
  }
  const walk = clip({
    loop: "loop",
    tracks: { "Transform2D.x": { keys: { 0: 0, 0.5: 60 } } },
  });

  test("the entity stays, and the way covered adds up over every round", () => {
    const { app, world, e, handle, motion, x } = walker();
    world.add(e, AnimationPlayer, { clip: handle, speed: 2.5 });
    app.step();
    expect(motion()).toEqual([0, 0, 0]);
    let total = 0;
    for (let i = 0; i < 60; i++) {
      app.step();
      total += motion()[0];
    }
    // 2.5 seconds of the clip are five rounds of 60.
    expect(total).toBeCloseTo(300, 6);
    expect(x(e)).toBe(0);
    world.setField(e, AnimationPlayer, "playing", false);
    app.step();
    expect(motion()).toEqual([0, 0, 0]);
  });

  test("walking a curve ends where the clip ends, in steps relative to the root", () => {
    const turn = Math.PI / 2;
    const { app, world, e, handle, motion } = walker(
      clip({
        tracks: {
          "Transform2D.x": { keys: { 0: 10, 0.25: 40, 0.5: 40 } },
          "Transform2D.y": { keys: { 0: 0, 0.25: 0, 0.5: 30 } },
          "Transform2D.rotation": { keys: { 0: 0, 0.2: 0, 0.25: turn } },
        },
      }),
    );
    world.add(e, AnimationPlayer, { clip: handle });
    let angle = 0;
    const at = { x: 0, y: 0 };
    for (let i = 0; i <= 30; i++) {
      app.step();
      const [x, y, rotation] = motion();
      at.x += Math.cos(angle) * x - Math.sin(angle) * y;
      at.y += Math.sin(angle) * x + Math.cos(angle) * y;
      angle += rotation;
    }
    expect(at.x).toBeCloseTo(30, 6);
    expect(at.y).toBeCloseTo(30, 6);
    expect(angle).toBeCloseTo(turn, 9);
  });

  test("a state machine mixes it, a one-shot covers it, and it comes out turned like the entity", () => {
    const { app, world, anim, e, motion } = walker();
    anim.defineClip("idle", clip({ loop: "loop", length: 0.5 }));
    const machine = anim.defineMachine(
      "m",
      compile(
        stateMachine({
          parameters: { speed: 0.5 },
          start: "move",
          states: {
            move: {
              blend: {
                x: "speed",
                points: { a: { x: 0, clip: "idle" }, b: { x: 1, clip: "walk" } },
              },
            },
          },
        }),
      ),
    );
    world.add(e, AnimationStateMachine, { machine });
    world.set(e, Transform2D, { rotation: Math.PI / 2, scaleX: -2 });
    app.stepN(2);
    expect(motion()[0]).toBeCloseTo(1, 6);
    const way = rootMotionOf(world, e, v2.vec2());
    expect(way.x).toBeCloseTo(0, 6);
    expect(way.y).toBeCloseTo(-2, 6);
    const lunge = anim.defineClip(
      "lunge",
      clip({ tracks: { "Transform2D.x": { keys: { 0: 0, 1: 600 } } } }),
    );
    playOneShot(app, e, lunge);
    app.stepN(2);
    expect(motion()[0]).toBeCloseTo(10, 6);
  });
});

describe("jiggle bones", () => {
  function tail(damping = 0.3) {
    const s = setup();
    const body = s.entity();
    const bones: EntityId[] = [];
    for (let i = 0; i < 2; i++) {
      const at = { name: `t${i}`, parent: bones[i - 1] ?? body, length: 20, x: i * 20 };
      const bone = spawnBone(s.world, at);
      s.world.add(bone, JiggleBone2D, { damping });
      bones.push(bone);
    }
    const angle = (i: number) => s.world.getField(bones[i] as EntityId, Transform2D, "rotation");
    return { ...s, body, bones, angle };
  }

  test("a strand stays at rest, lags behind a move, swings past and comes to rest again", () => {
    const { app, world, body, angle } = tail();
    app.stepN(60);
    expect([angle(0), angle(1)]).toEqual([0, 0]);
    world.setField(body, Transform2D, "y", 10);
    app.step();
    expect(angle(0)).toBeLessThan(-0.1);
    let highest = 0;
    for (let i = 0; i < 60; i++) {
      app.step();
      highest = Math.max(highest, angle(0));
    }
    expect(highest).toBeGreaterThan(0.01);
    app.stepN(600);
    expect(angle(0)).toBeCloseTo(0, 9);
    expect(angle(1)).toBeCloseTo(0, 9);
  });

  test("a strand that does not inherit the rotation above it hangs still while that turns", () => {
    const { app, world, body, bones, angle } = tail();
    world.add(bones[0] as EntityId, Inherit2D, { rotation: false });
    app.stepN(2);
    for (let i = 0; i < 20; i++) {
      world.setField(body, Transform2D, "rotation", i / 5);
      app.step();
      expect(angle(0)).toBeCloseTo(0, 9);
      expect(angle(1)).toBeCloseTo(0, 9);
    }
  });

  test("only damping takes energy out of it: without any it swings on", () => {
    const { app, world, body, angle } = tail(0);
    app.step();
    world.setField(body, Transform2D, "y", 2);
    const widest = (steps: number) => {
      let most = 0;
      for (let i = 0; i < steps; i++) {
        app.step();
        most = Math.max(most, Math.abs(angle(0)));
      }
      return most;
    };
    const first = widest(60);
    app.stepN(1200);
    expect(widest(60)).toBeGreaterThan(first * 0.95);
  });

  test("a strand swings the same at any step rate, whichever bone got its spring first", () => {
    /** Angles of two bones, a tenth of a second after the body was turned; with an ordinary entity between them. */
    const swing = (stepRate: number, childFirst: boolean) => {
      const app = buildTestApp(
        createApp({ stepRate }).use(transformPlugin).use(assetsPlugin).use(animationPlugin()),
      );
      const { world } = app;
      const body = world.spawn();
      addTransform(world, body);
      const upper = spawnBone(world, { name: "upper", parent: body, length: 20 });
      const link = world.spawn();
      addTransform(world, link, { x: 20 });
      world.relate(link, ChildOf, upper);
      const lower = spawnBone(world, { name: "lower", parent: link, length: 20 });
      for (const bone of childFirst ? [lower, upper] : [upper, lower]) {
        world.add(bone, JiggleBone2D, { frequency: 4 });
      }
      app.step();
      world.setField(body, Transform2D, "rotation", 0.3);
      app.stepN(stepRate / 10);
      return [upper, lower].map((bone) => world.getField(bone, Transform2D, "rotation"));
    };
    expect(swing(60, true)).toEqual(swing(60, false));
    const [slow, fast] = [swing(30, true), swing(120, true)];
    expect(slow[0]).toBeCloseTo(fast[0] as number, 9);
  });

  test("gravity pulls it down, a teleport does not turn it round, and rolling back repeats it", () => {
    const { app, world, body, bones, angle } = tail(1);
    for (const bone of bones) world.setField(bone, JiggleBone2D, "gravityY", 3000);
    app.stepN(200);
    expect(angle(0)).toBeGreaterThan(0.1);
    world.setField(body, Transform2D, "x", 5000);
    const snapshot = world.snapshot();
    const first = trace(app, 20);
    expect(Math.abs(angle(0))).toBeLessThan(Math.PI / 2);
    world.restore(snapshot);
    expect(trace(app, 20)).toEqual(first);
  });
});

test("a skin is drawn where its bones are between two steps, whatever it shares with others", () => {
  const { app, world, anim, entity } = setup();
  const skin = anim.defineSkin(
    "s",
    compileSkin(
      {
        vertices: {
          a: { x: 0, y: 0, u: 0, v: 0, bones: { b: 1 } },
          b: { x: 10, y: 0, u: 1, v: 0, bones: { b: 1 } },
          c: { x: 10, y: 5, u: 1, v: 1, bones: { b: 1 } },
        },
        triangles: { t: "a b c" },
      },
      "s.skin.json",
    ),
  );
  const make = (x: number) => {
    const root = entity();
    world.setField(root, Transform2D, "x", x);
    const bone = spawnBone(world, { name: "b", parent: root, length: 10 });
    world.add(root, SkinnedMesh2D, { skin });
    return { root, bone };
  };
  const still = make(50);
  const moving = make(100);
  app.stepN(2);
  world.setField(moving.root, Transform2D, "x", 120);
  world.setField(moving.bone, Transform2D, "rotation", Math.PI / 2);
  app.step();
  expect(world.get(moving.bone, GlobalTransform2D).tx).toBe(120);
  const skinner = new Skinner(app);
  const out = new Float32Array(6);
  skinner.inWorld(moving.root, 0.5, out);
  const diagonal = 10 * Math.SQRT1_2;
  expect([out[0], out[1], out[2], out[3]]).toEqual(
    [110, 0, 110 + diagonal, diagonal].map(Math.fround),
  );
  skinner.inWorld(still.root, 0.5, out);
  expect([...out]).toEqual([50, 0, 60, 0, 60, 5]);
});

test("200 characters with 4 jiggle bones each run with room for them; without it the error names the component", () => {
  const crowd = (options: AnimationPluginOptions) => {
    const app = buildTestApp(
      createApp({ stepRate: 60, rollback: true, deterministic: true })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(animationPlugin(options)),
    );
    const { world } = app;
    for (let i = 0; i < 200; i++) {
      let parent = world.spawn();
      addTransform(world, parent, { x: i * 10 });
      for (let k = 0; k < 4; k++) {
        parent = spawnBone(world, { name: `tail${k}`, parent, x: k === 0 ? 0 : 10, length: 10 });
        world.add(parent, JiggleBone2D);
      }
    }
    return app;
  };
  const app = crowd({ capacity: { JiggleBone2D: 800 } });
  app.stepN(10);
  const snapshot = app.world.snapshot();
  const first = trace(app, 10);
  app.world.restore(snapshot);
  expect(trace(app, 10)).toEqual(first);
  expect(() => crowd({})).toThrow('"JiggleBone2D" capacity (512)');
  expect(() => crowd({ capacity: { JiggleBone2D: 0 } })).toThrow("capacity.JiggleBone2D must be");
});

test("a clip can be replaced while a player and a state machine play it; they go on inside the new one", () => {
  const { app, world, anim, entity, x } = setup();
  const long = { tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } };
  const handle = anim.defineClip("run", clip(long));
  const player = entity();
  world.add(player, AnimationPlayer, { clip: handle });
  const actor = entity();
  const runner = anim.defineMachine(
    "runner",
    compile(stateMachine({ start: "run", states: { run: { clip: "run" } } })),
  );
  world.add(actor, AnimationStateMachine, { machine: runner });
  app.stepN(41);
  expect([x(player), x(actor)]).toEqual([40, 40]);

  const short = clip({ loop: "loop", tracks: { "Transform2D.x": { keys: { 0: 100, 0.5: 130 } } } });
  expect(() => anim.defineClip("run", short)).toThrow("already defined differently");
  expect(anim.replaceClip("run", short)).toBe(handle);
  // From the end into the next round.
  app.step();
  expect([x(player), x(actor)]).toEqual([101, 101]);
  app.stepN(30);
  expect([x(player), x(actor)]).toEqual([101, 101]);
});

test("a clip that is replaced shows on players that stand still, and a finished one goes on in a longer clip", () => {
  const { app, world, anim, entity, x } = setup();
  const ramp = (end: number, height: number) =>
    clip({ tracks: { "Transform2D.x": { keys: { 0: height, [end]: height + end * 60 } } } });
  const handle = anim.defineClip("run", ramp(0.5, 0));
  const [paused, finished] = [entity(), entity()];
  for (const e of [paused, finished]) world.add(e, AnimationPlayer, { clip: handle });
  app.stepN(11);
  world.setField(paused, AnimationPlayer, "playing", false);
  app.stepN(30);
  const shown = () => [x(paused), x(finished)];
  expect(shown()).toEqual([10, 30]);
  anim.replaceClip("run", ramp(0.5, 100));
  app.stepN(2);
  expect(shown()).toEqual([110, 130]);
  anim.replaceClip("run", ramp(1, 100));
  app.stepN(5);
  expect(shown()).toEqual([110, 135]);
});

test("a loop mode that a blend space in use cannot play is refused, and everything goes on", () => {
  const { app, world, anim, entity, x } = setup();
  const ramp = (loop: "loop" | "none") =>
    clip({ loop, tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } });
  for (const name of ["walk", "run"]) anim.defineClip(name, ramp("loop"));
  const points = { a: { x: 0, clip: "walk" }, b: { x: 1, clip: "run" } };
  const machine = anim.defineMachine(
    "hero",
    compile(
      stateMachine({
        parameters: { speed: 0 },
        start: "move",
        states: { move: { blend: { x: "speed", points } } },
      }),
    ),
  );
  const e = entity();
  world.add(e, AnimationStateMachine, { machine });
  app.stepN(5);
  expect(() => anim.replaceClip("run", ramp("none"))).toThrow('hero, state "move"');
  app.step();
  expect(x(e)).toBeCloseTo(5, 3);
});

describe("a state machine that is replaced while it runs", () => {
  const ramp = (from: number) =>
    clip({ loop: "loop", tracks: { "Transform2D.x": { keys: { 0: from, 1: from + 60 } } } });

  function running() {
    const s = setup();
    const { world, anim, entity } = s;
    for (const [name, from] of Object.entries({ idle: 1000, run: 0, jump: 2000 })) {
      anim.defineClip(name, ramp(from));
    }
    const before = compile(
      stateMachine({
        parameters: { moving: false, speed: 1 },
        start: "idle",
        states: { idle: { clip: "idle" }, jump: { clip: "jump" }, run: { clip: "run" } },
        transitions: { go: { from: "idle", to: "run", when: "moving", duration: 0.5 } },
      }),
    );
    const handle = anim.defineMachine("hero", before);
    const parameters = machineParameters(s.app, handle);
    const actor = () => {
      const e = entity();
      world.add(e, AnimationStateMachine, { machine: handle });
      return e;
    };
    return { ...s, parameters, actor, handle };
  }

  // Every index is another one: `air` and `armed` come first. `jump` is gone.
  const after = () =>
    compile(
      stateMachine({
        parameters: { armed: true, moving: false, speed: 1 },
        start: "idle",
        states: { air: { clip: "jump" }, idle: { clip: "idle" }, run: { clip: "run" } },
        transitions: { go: { from: "run", to: "idle", when: "!moving" } },
      }),
    );

  test("the current state, a running crossfade and the parameters go on by name", () => {
    const start = () => {
      const s = running();
      const e = s.actor();
      s.app.step();
      s.parameters.set(e, "moving", true);
      s.parameters.set(e, "speed", 3);
      s.app.stepN(16);
      return { ...s, e };
    };
    const [control, replaced] = [start(), start()];
    const { app, anim, parameters, e, handle } = replaced;
    expect(anim.replaceMachine("hero", after())).toBe(handle);
    expect([currentState(app, e), parameters.get(e, "speed")]).toEqual(["run", 3]);
    for (let i = 0; i < 20; i++) {
      app.step();
      control.app.step();
      expect(replaced.x(e)).toBe(control.x(control.e));
    }
    // A transition that only the new machine has.
    parameters.set(e, "moving", false);
    app.step();
    expect(currentState(app, e)).toBe("idle");
  });

  test("where the current state is gone, the machine starts over and keeps its parameters", () => {
    const { app, anim, parameters, actor, x } = running();
    const e = actor();
    parameters.set(e, "speed", 3);
    enterState(app, e, "jump");
    app.stepN(5);
    expect(x(e)).toBe(2004);
    anim.replaceMachine("hero", after());
    app.step();
    expect([currentState(app, e), parameters.get(e, "speed"), x(e)]).toEqual(["idle", 3, 1000]);
  });

  test("one that names a clip which has not loaded is refused, and the old one goes on", () => {
    const { app, anim, actor, x } = running();
    const e = actor();
    app.stepN(5);
    const missing = { clip: "nowhere" };
    for (const idle of [
      missing,
      { add: { base: { clip: "idle" }, delta: missing } },
      {
        blend: {
          x: "speed",
          points: { a: { x: 0, clip: "idle" }, b: { x: 1, ...missing, at: "speed" } },
        },
      },
    ]) {
      const broken = compile(
        stateMachine({ parameters: { speed: 0 }, start: "idle", states: { idle } } as never),
      );
      expect(() => anim.replaceMachine("hero", broken)).toThrow('"nowhere" cannot be used');
    }
    app.step();
    expect(x(e)).toBe(1005);
  });
});

test("what plays past both ways of a shorter ping-pong clip goes to its far end", () => {
  const { app, world, anim, entity, x } = setup();
  const tracks = (end: number) => ({ "Transform2D.x": { keys: { 0: 0, [end]: end * 60 } } });
  const e = entity();
  world.add(e, AnimationPlayer, { clip: anim.defineClip("sway", clip({ tracks: tracks(2) })) });
  app.stepN(101);
  anim.replaceClip("sway", clip({ loop: "pingPong", tracks: tracks(0.5) }));
  app.step();
  expect(x(e)).toBe(29);
});
