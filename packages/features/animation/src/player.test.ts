import { describe, expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { PlaySound, type AudioBackend } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { configureLogging, ringSink } from "@takten/log";
import { compileScene, decodeDocument, spawnScene } from "@takten/scene";
import { Sprite } from "@takten/sprite";
import { ChildOf, Transform2D, addTransform, transformPlugin } from "@takten/transform";
import { Particles, PlayEffect, type ParticleEffectDef } from "@takten/particles";
import { advanceTween, tween, tweenPlugin } from "@takten/tween";
import { Deferred, Effect, Fiber, Context, Layer } from "effect";

import {
  AnimationFinished,
  AnimationOneShot,
  AnimationPart,
  AnimationPlayer,
  AnimationStateMachine,
  Animations,
  animationPlugin,
  animationTime,
  enterState,
  isOneShotPlaying,
  machineParameters,
  missingTargets,
  partId,
  play,
  playOneShot,
  queueClip,
  resetPose,
  seek,
  stopAnimation,
  stopOneShot,
  type MachineHandle,
  type PlayOptions,
} from "./index";
import { compileClip, serializeClip, type TrackDoc } from "./documents";
import {
  FRAMES,
  Glow,
  Hit,
  clip,
  clipDoc,
  machine,
  record,
  registry,
  schema,
  setup,
  trace,
} from "./testing";

const second = { 0: 0, 1: 60 };

const DUST: ParticleEffectDef = {
  max: 5,
  lifetime: 10,
  loop: false,
  bursts: [{ at: 0, count: 5 }],
};

/** Plays one clip on a fresh entity. */
function playing(doc: Parameters<typeof clip>[0], options?: PlayOptions) {
  const s = setup();
  const e = s.entity();
  s.world.add(e, AnimationPlayer);
  const handle = s.anim.defineClip("test", clip(doc));
  play(s.app, e, handle, options);
  return { ...s, e, handle, at: () => s.x(e) };
}

/** Values of `Transform2D.x` over the first `steps` steps of a track. */
function sampled(track: TrackDoc<number | string>, steps: number, loop?: "loop"): number[] {
  const { app, at } = playing({ loop, tracks: { "Transform2D.x": track } });
  return Array.from({ length: steps }, () => {
    app.step();
    return at();
  });
}

describe("keyframes", () => {
  test("every key is hit exactly on its step, and linear values are exact in between", () => {
    const values = sampled({ keys: { 0: 0.1, 0.1: 0.7, 0.5: -3.3, 1: 60 } }, 70);
    expect(values[0]).toBe(0.1);
    expect(values[6]).toBe(0.7);
    expect(values[30]).toBe(-3.3);
    expect(values[60]).toBe(60);
    expect(values[69]).toBe(60);
    expect(values[3]).toBeCloseTo(0.4, 12);
    expect(values[45]).toBeCloseTo(28.35, 12);
  });

  test("a step key holds its value until the very next key", () => {
    const values = sampled({ ease: "step", keys: { 0: 1, 0.1: 2, 0.2: 3 } }, 13);
    expect(values).toEqual([1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 3]);
  });

  test("an ease on a key shapes only the segment after it", () => {
    const values = sampled({ keys: { 0: { value: 0, ease: "quadIn" }, 0.1: 6, 0.2: 12 } }, 13);
    expect(values[3]).toBeCloseTo(1.5, 12);
    expect(values[9]).toBeCloseTo(9, 12);
  });

  test("bezier handles on the straight line give the straight line; flat ones ease in and out", () => {
    const straight = sampled(
      {
        keys: {
          0: { value: 0, ease: "bezier", out: { time: 0.3, value: 18 } },
          1: { value: 60, in: { time: -0.5, value: -30 } },
        },
      },
      61,
    );
    straight.forEach((v, i) => expect(v).toBeCloseTo(i, 9));
    const flat = sampled({ ease: "bezier", keys: second }, 61);
    expect(flat[30]).toBeCloseTo(30, 9);
    expect(flat[6]).toBeLessThan(3);
    expect(flat[54]).toBeGreaterThan(57);
  });

  test("smooth passes through its keys without a corner", () => {
    const values = sampled({ ease: "smooth", keys: { 0: 0, 0.5: 30, 1: 0 } }, 61);
    expect(values[30]).toBe(30);
    expect(Math.abs((values[31] as number) - (values[29] as number))).toBeLessThan(0.01);
    expect(30 - (values[29] as number)).toBeLessThan(0.2);
  });

  test("a loop runs from its last key back into its first", () => {
    const values = sampled({ keys: { 0: 0, 0.1: 6 } }, 8, "loop");
    expect(values.slice(5, 8)).toEqual([5, 0, 1]);
    const { app, at } = playing({
      loop: "loop",
      length: 0.2,
      tracks: { "Transform2D.x": { keys: { 0: 0, 0.1: 6 } } },
    });
    app.stepN(10);
    expect(at()).toBeCloseTo(3, 12);
  });

  test("angles take the shorter way between keys only where the track says so", () => {
    const turn = (shortest: boolean) => {
      const { app, world, e } = playing({
        tracks: { "Transform2D.rotation": { shortest, keys: { 0: 3, 1: -3 } } },
      });
      app.stepN(31);
      return world.getField(e, Transform2D, "rotation");
    };
    expect(turn(false)).toBeCloseTo(0, 12);
    expect(turn(true)).toBeCloseTo(Math.PI, 12);
  });

  test("flags switch, colours mix by channel, integer fields are rounded once", () => {
    const { app, world, e } = playing({
      tracks: {
        "Sprite.visible": { keys: { 0: true, 0.05: false } },
        "Sprite.tint": { keys: { 0: "#ff0000", 0.1: "#0000ff" } },
        "Sprite.zIndex": { keys: { 0: 0, 0.1: 3 } },
      },
    });
    world.add(e, Sprite);
    app.stepN(3);
    expect(world.getField(e, Sprite, "visible")).toBe(true);
    app.step();
    const { visible, tint, zIndex } = world.get(e, Sprite);
    expect({ visible, tint, zIndex }).toEqual({ visible: false, tint: 0x800080, zIndex: 2 });
  });

  test("a sprite track shows the frames of its sequences at their speed", () => {
    const { app, world, e } = playing({
      length: 1,
      sprites: { body: { keys: { 0: { sequence: "walk", fps: 10, loop: true } } } },
    });
    world.add(e, Sprite);
    const assets = app.get(Assets);
    for (let step = 0; step <= 60; step++) {
      app.step();
      const shown = FRAMES.indexOf(assets.nameOf(world.getField(e, Sprite, "texture")));
      expect(shown).toBe(Math.floor(step / 6) % 4);
    }
  });
});

describe("playback", () => {
  const ramp = { tracks: { "Transform2D.x": { keys: second } } };

  test("ping-pong goes there and back and shows each end for one step", () => {
    const { app, at } = playing({
      loop: "pingPong",
      tracks: { "Transform2D.x": { keys: { 0: 0, 0.05: 3 } } },
    });
    const values = Array.from({ length: 13 }, () => {
      app.step();
      return at();
    });
    expect(values).toEqual([0, 1, 2, 3, 2, 1, 0, 1, 2, 3, 2, 1, 0]);
  });

  test("a tenth of the speed takes exactly ten times as long", () => {
    const { app } = playing(
      { tracks: { "Transform2D.x": { keys: { 0: 0, 0.1: 6 } } } },
      { speed: 0.1 },
    );
    expect(record(app, 100)).toEqual(["61:end "]);
  });

  test("negative speed plays from the end to the start", () => {
    const { app, at } = playing(ramp, { speed: -2 });
    app.step();
    expect(at()).toBe(60);
    app.step();
    expect(at()).toBe(58);
    expect(record(app, 40)).toEqual(["29:end "]);
    expect(at()).toBe(0);
  });

  test("setting `clip` on the component plays it; playing it again does not start it over", () => {
    const { app, world, anim, entity, x } = setup();
    const ramped = anim.defineClip("ramp", clip(ramp));
    const e = entity();
    world.add(e, AnimationPlayer, { clip: ramped });
    app.stepN(11);
    expect(x(e)).toBe(10);
    play(app, e, ramped);
    app.step();
    expect(x(e)).toBe(11);
    play(app, e, ramped, { restart: true });
    app.step();
    expect(x(e)).toBe(0);
  });

  test("a finished clip leaves the field alone; a paused one can still be scrubbed", () => {
    const { app, world, e, at } = playing(ramp);
    app.stepN(62);
    world.setField(e, Transform2D, "x", 999);
    app.step();
    expect(at()).toBe(999);
    world.setField(e, AnimationPlayer, "playing", false);
    seek(app, e, 0.25);
    app.stepN(3);
    expect(at()).toBe(15);
    expect(animationTime(app, e)).toBeCloseTo(0.25, 12);
  });

  test("queued clips follow the end of a clip and the end of a loop's round", () => {
    const { app, anim, e, at } = playing({
      loop: "loop",
      tracks: { "Transform2D.x": { keys: { 0: 1, 0.1: 1 } } },
    });
    const hold = (value: number) =>
      anim.defineClip(
        `hold${value}`,
        clip({ tracks: { "Transform2D.x": { keys: { 0: value, 0.1: value } } } }),
      );
    app.stepN(3);
    queueClip(app, e, hold(2));
    queueClip(app, e, hold(3));
    const values = Array.from({ length: 20 }, () => {
      app.step();
      return at();
    });
    expect(values).toEqual([...Array(4).fill(1), ...Array(7).fill(2), ...Array(9).fill(3)]);
  });

  test("stopping with reset goes back to the rest pose", () => {
    const { app, world, anim, e, at } = playing(ramp);
    const rest = anim.defineClip(
      "RESET",
      clip({ tracks: { "Transform2D.x": { keys: { 0: 7 } } } }),
    );
    world.setField(e, AnimationPlayer, "reset", rest);
    app.stepN(10);
    stopAnimation(app, e, { reset: true });
    expect(at()).toBe(7);
    app.stepN(2);
    expect(at()).toBe(7);
    world.setField(e, Transform2D, "x", 1);
    resetPose(app, e);
    expect(at()).toBe(7);
  });
});

describe("crossfades", () => {
  function fading() {
    const s = setup();
    const { world, anim, entity } = s;
    const hold = (name: string, value: number) =>
      anim.defineClip(
        name,
        clip({ loop: "loop", length: 1, tracks: { "Transform2D.x": { keys: { 0: value } } } }),
      );
    const clips = { zero: hold("zero", 0), ten: hold("ten", 10), hundred: hold("hundred", 100) };
    const e = entity();
    world.add(e, AnimationPlayer, { clip: clips.zero });
    s.app.step();
    return { ...s, ...clips, e };
  }

  test("the new clip's share grows evenly and is complete after the fade", () => {
    const { app, e, x, ten } = fading();
    play(app, e, ten, { fade: 10 / 60 });
    for (let step = 1; step <= 12; step++) {
      app.step();
      expect(x(e)).toBeCloseTo(Math.min(step, 10), 12);
    }
    expect(x(e)).toBe(10);
  });

  test("a fade that interrupts another one starts from the mixed pose", () => {
    const { app, e, x, ten, hundred } = fading();
    play(app, e, ten, { fade: 10 / 60 });
    app.stepN(5);
    expect(x(e)).toBeCloseTo(5, 12);
    play(app, e, hundred, { fade: 10 / 60 });
    app.step();
    // 0 and 10 go on fading (to 6), and 100 covers a tenth of it.
    expect(x(e)).toBeCloseTo(6 * 0.9 + 10, 12);
    app.stepN(9);
    expect(x(e)).toBe(100);
  });

  test("a field only the old clip animates fades to its rest value", () => {
    const { app, world, anim, e, x, ten, zero } = fading();
    const other = anim.defineClip(
      "other",
      clip({ loop: "loop", length: 1, tracks: { "Transform2D.y": { keys: { 0: 5 } } } }),
    );
    world.setField(e, AnimationPlayer, "reset", zero);
    play(app, e, ten, { fade: 0 });
    app.step();
    play(app, e, other, { fade: 10 / 60 });
    app.stepN(4);
    expect(x(e)).toBeCloseTo(6, 12);
    app.stepN(6);
    expect(x(e)).toBe(0);
  });

  test("rotations mix by the shorter way round", () => {
    const { app, world, anim, entity } = setup();
    const at = (rotation: number) =>
      anim.defineClip(
        `at${rotation}`,
        clip({ loop: "loop", tracks: { "Transform2D.rotation": { keys: { 0: rotation } } } }),
      );
    const e = entity();
    world.add(e, AnimationPlayer, { clip: at(3) });
    app.step();
    play(app, e, at(-3), { fade: 10 / 60 });
    app.stepN(5);
    expect(world.getField(e, Transform2D, "rotation")).toBeCloseTo(Math.PI, 12);
  });

  test("the clip that fades out no longer sends events", () => {
    const { app, anim, e, zero } = fading();
    const attack = anim.defineClip(
      "attack",
      clip({ length: 1, events: { hit: { event: "Hit", keys: { 0.1: { damage: 1 } } } } }),
    );
    play(app, e, attack);
    app.step();
    play(app, e, zero, { fade: 0.5 });
    expect(record(app, 30)).toEqual([]);
  });
});

describe("events", () => {
  const cues = {
    events: {
      hit: { event: "Hit", keys: { 0: { damage: 1 }, 0.05: { damage: 2 }, 0.1: { damage: 3 } } },
    },
  } as const;

  test("each one is sent once, on the step that shows its time", () => {
    const { app } = playing(cues);
    expect(record(app, 20)).toEqual(["1:hit 1", "4:hit 2", "7:hit 3", "7:end "]);
  });

  test("a step that jumps over several times sends all of them in order", () => {
    const { app } = playing(cues, { speed: 100 });
    expect(record(app, 5)).toEqual(["1:hit 1", "2:hit 2", "2:hit 3", "2:end "]);
  });

  test("a loop sends each once per round, however many rounds fit in a step", () => {
    const normal = playing({ ...cues, loop: "loop" });
    const sent = record(normal.app, 14);
    expect(sent).toEqual([
      "1:hit 1",
      "4:hit 2",
      "7:hit 3",
      "7:hit 1",
      "10:hit 2",
      "13:hit 3",
      "13:hit 1",
    ]);
    const fast = playing({ ...cues, loop: "loop" }, { speed: 15 });
    // 15 steps of a 6 step loop: to the middle of the third round.
    expect(
      record(fast.app, 2)
        .map((s) => s.slice(-1))
        .join(""),
    ).toBe("1" + "231" + "231" + "2");
  });

  test("a ping-pong sends inner events on both ways and the ones at the ends once per turn", () => {
    const normal = playing({ ...cues, loop: "pingPong" });
    const order = (sent: string[]) => sent.map((s) => s.slice(-1)).join("");
    expect(order(record(normal.app, 25))).toBe("1" + "2321" + "2321");
    const fast = playing({ ...cues, loop: "pingPong" }, { speed: 8 });
    expect(order(record(fast.app, 4))).toBe("1" + "2321" + "2321");
  });

  test("backwards, they are sent in reverse", () => {
    const { app } = playing(cues, { speed: -1 });
    expect(record(app, 20)).toEqual(["1:hit 3", "4:hit 2", "7:hit 1", "7:end "]);
  });

  test("a loop played backwards sends each once per round too, the two at the seam together", () => {
    const { app } = playing({ ...cues, loop: "loop" }, { speed: -1 });
    expect(record(app, 14)).toEqual([
      "1:hit 3",
      "4:hit 2",
      "7:hit 1",
      "7:hit 3",
      "10:hit 2",
      "13:hit 1",
      "13:hit 3",
    ]);
  });

  test("an impossible speed names the entity instead of running forever", () => {
    for (const speed of [Infinity, NaN]) {
      const { app, world, e } = playing({ ...cues, loop: "loop" });
      world.setField(e, AnimationPlayer, "speed", speed);
      expect(() => app.stepN(2)).toThrow(`entity ${e} plays at an impossible speed`);
    }
  });

  test("they name the part, and sounds come from where the part is in that step", () => {
    const { app, entity, world, anim } = setup();
    const e = entity();
    const hand = entity(e, "hand");
    world.setField(e, Transform2D, "x", 100);
    world.add(e, AnimationPlayer, {
      clip: anim.defineClip(
        "swing",
        clip({
          tracks: { "hand:Transform2D.y": { keys: { 0: 0, 0.1: 60 } } },
          events: { on: { event: "Hit", part: "hand", keys: { 0.05: { on: true } } } },
          sounds: { whoosh: { part: "hand", keys: { 0.05: "whoosh.mp3" } } },
        }),
      ),
    });
    const hits: unknown[] = [];
    const sounds: unknown[] = [];
    app.onStepEvent(Hit, (ev) => hits.push({ ...ev }));
    app.onStepEvent(PlaySound, ({ x, y }) => sounds.push({ x, y }));
    app.stepN(3);
    expect(hits.length + sounds.length).toBe(0);
    app.step();
    expect(hits).toEqual([{ entity: hand, damage: 0, on: true }]);
    expect(sounds).toEqual([{ x: 100, y: 30 }]);
  });

  describe("a sound that stops with its clip", () => {
    type Start = (s: ReturnType<typeof setup>, e: EntityId, charge: number) => void;

    /** Plays a clip of 12 steps until its sound is heard. `heard` returns what the device has been told to do. */
    function charging(start: Start) {
      const device = silentAudio();
      // Its voices end at once; real ones last.
      const lasting: AudioBackend<never, Assets> = {
        ...device,
        create: (host) => device.create({ ...host, voiceEnded() {} }),
      };
      const s = setup({}, undefined, undefined, lasting);
      const { app, anim } = s;
      const e = s.entity();
      const sounds = { hum: { stopWithClip: true, keys: { 0.05: "hum.mp3" } } };
      start(s, e, anim.defineClip("charge", clip({ length: 0.2, sounds })));
      const heard = () =>
        device.calls.map(({ type }) => type).filter((type) => type === "start" || type === "stop");
      const draw = (steps: number) => {
        for (let i = 0; i < steps; i++) app.frame(app.stepDt);
        app.frame(0);
        return heard();
      };
      expect(draw(5)).toEqual(["start"]);
      return { ...s, e, draw };
    }
    const inPlayer = () =>
      charging(({ world }, e, charge) => void world.add(e, AnimationPlayer, { clip: charge }));

    test("plays to the end of the clip, and no longer if that is paused, replaced or gone", () => {
      const ends = inPlayer();
      expect(ends.draw(6)).toEqual(["start"]);
      expect(ends.draw(3)).toEqual(["start", "stop"]);

      const paused = inPlayer();
      paused.world.setField(paused.e, AnimationPlayer, "playing", false);
      expect(paused.draw(1)).toEqual(["start", "stop"]);

      const replaced = inPlayer();
      const other = replaced.anim.defineClip("other", clip({ length: 1 }));
      play(replaced.app, replaced.e, other, { fade: 0.5 });
      expect(replaced.draw(1)).toEqual(["start", "stop"]);

      const gone = inPlayer();
      gone.world.destroyImmediate(gone.e);
      expect(gone.draw(1)).toEqual(["start", "stop"]);
    });

    test("ends when a rollback brings an interruption, and is not cut off by one that does not", () => {
      for (const interrupted of [false, true]) {
        const { app, world, e, draw } = inPlayer();
        const before = world.snapshot();
        draw(2);
        world.restore(before);
        if (interrupted) stopAnimation(app, e);
        app.stepN(2);
        expect(draw(0)).toEqual(interrupted ? ["start", "stop"] : ["start"]);
      }
    });

    test("ends with the state of a machine, whichever clip of its blend space leads", () => {
      let data!: MachineHandle<{ power: number }>;
      const { app, e, draw } = charging(({ world, anim }, entity) => {
        anim.defineClip("weak", clip({ length: 0.2 }));
        anim.defineClip("idle", clip({ length: 1 }));
        const points = { weak: { x: 0, clip: "weak" }, full: { x: 1, clip: "charge" } };
        data = anim.defineMachine(
          "m",
          machine({
            parameters: { power: 1 },
            start: "charge",
            states: { charge: { blend: { x: "power", points } }, idle: { clip: "idle" } },
          }),
        );
        world.add(entity, AnimationStateMachine, { machine: data });
      });
      machineParameters(app, data).set(e, "power", 0);
      expect(draw(1)).toEqual(["start"]);
      enterState(app, e, "idle", { fade: 0.5 });
      expect(draw(1)).toEqual(["start", "stop"]);
    });

    test("ends with a one-shot, not with another one", () => {
      let shot = 0;
      const { app, anim, e, draw } = charging((s, entity, charge) =>
        playOneShot(s.app, entity, (shot = charge)),
      );
      playOneShot(app, e, anim.defineClip("hit", clip({ length: 1 })));
      expect(draw(1)).toEqual(["start"]);
      stopOneShot(app, e, shot);
      expect(draw(1)).toEqual(["start", "stop"]);
    });
  });

  test("an effect is turned, mirrored and scaled like its part, and needs the particles plugin", () => {
    const dust = clip({
      length: 1,
      effects: { dust: { part: "foot", scale: 1.5, zIndex: 2, keys: { 0: "dust.particle.json" } } },
    });
    const { app, entity, world, anim, assets } = setup({}, undefined, {
      "dust.particle.json": DUST,
    });
    const e = entity();
    const foot = entity(e, "foot");
    world.set(e, Transform2D, { x: 100, scaleX: -2, scaleY: 2 });
    world.set(foot, Transform2D, { x: 10 });
    world.add(e, AnimationPlayer, { clip: anim.defineClip("walk", dust) });
    const effects: object[] = [];
    app.onStepEvent(PlayEffect, (ev) => effects.push({ ...ev }));
    app.stepN(3);
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({
      effect: assets.byPath("particle", "dust.particle.json"),
      key: foot,
      x: 80,
      scale: 3,
      zIndex: 2,
      layer: 0,
    });
    expect(Math.abs((effects[0] as { rotation: number }).rotation)).toBeCloseTo(Math.PI, 12);
    expect(() => setup().anim.defineClip("walk", dust)).toThrow("needs particlesPlugin");
  });

  test("its particles start at the part and turned with it, and a rollback past the key shows them once", async () => {
    const { app, entity, world, anim, assets } = setup({}, undefined, {
      "dust.particle.json": { ...DUST, speed: 6, zIndex: 4 },
    });
    const e = entity();
    const foot = entity(e, "foot");
    world.set(e, Transform2D, { x: 100, rotation: Math.PI / 2 });
    world.set(foot, Transform2D, { x: 10 });
    const step = clip({
      length: 1,
      effects: { dust: { part: "foot", keys: { 0.1: "dust.particle.json" } } },
    });
    world.add(e, AnimationPlayer, { clip: anim.defineClip("walk", step) });
    await runTest(assets.whenLoaded());
    /** Each burst: how many particles, and where one is and moves to. */
    const shown = () =>
      app.get(Particles).views.map((view) => {
        if (!("columns" in view)) throw new Error("Expected a dust burst");
        const { count, base, columns } = view;
        const at = [columns.x, columns.y, columns.vx, columns.vy];
        return [count, ...at.map((column) => Math.round(column[base] as number))];
      });
    const run = (steps: number) => {
      for (let i = 0; i < steps; i++) app.frame(app.stepDt);
    };
    run(3);
    expect(shown()).toEqual([]);
    const before = world.snapshot();
    run(4);
    // 10 to the right of the body is below it, and to the right is down.
    expect(shown()).toEqual([[5, 100, 10, 0, 6]]);
    expect(app.get(Particles).views[0]?.zIndex).toBe(4);

    world.restore(before);
    world.setField(e, Transform2D, "x", 104);
    app.stepN(4);
    app.frame(0);
    expect(shown()).toEqual([[5, 100, 10, 0, 6]]);
  });
});

test("a clip starts clips on its parts, in step whichever entity was created first", async () => {
  for (const childFirst of [true, false]) {
    const { app, entity, world, anim, x } = setup();
    const first = entity();
    const second = entity();
    const [owner, eye] = childFirst ? [second, first] : [first, second];
    world.relate(eye, ChildOf, owner);
    world.add(eye, AnimationPart, { id: partId("eye") });
    world.add(eye, AnimationPlayer);
    const look = clip({ length: 1, clips: { eye: { part: "eye", keys: { 0.05: "blink" } } } });
    world.add(owner, AnimationPlayer, { clip: anim.defineClip("look", look) });
    // Defined after the clip that names it.
    anim.defineClip("blink", clip({ tracks: { "Transform2D.x": { keys: { 0: 1, 0.1: 7 } } } }));
    await runTest(app.get(Assets).whenLoaded());
    app.stepN(3);
    expect(x(eye)).toBe(0);
    app.step();
    expect(x(eye)).toBe(1);
    app.step();
    expect(x(eye)).toBeCloseTo(2, 12);
  }
});

describe("one-shots", () => {
  function withBase() {
    const s = playing({
      loop: "loop",
      length: 1,
      tracks: { "Transform2D.x": { keys: { 0: 10 } }, "Transform2D.y": { keys: { 0: 20 } } },
    });
    const { anim, world, app, e } = s;
    app.step();
    return { ...s, anim, y: () => world.getField(e, Transform2D, "y") };
  }

  test("covers only the fields it animates, fades both ways and gives them back", () => {
    const { app, anim, e, at, y } = withBase();
    const punch = anim.defineClip(
      "punch",
      clip({ length: 10 / 60, tracks: { "Transform2D.x": { keys: { 0: 20 } } } }),
    );
    playOneShot(app, e, punch, { fadeIn: 2 / 60, fadeOut: 4 / 60 });
    const values = Array.from({ length: 13 }, () => {
      app.step();
      expect(y()).toBe(20);
      return at();
    });
    expect(values).toEqual([15, 20, 20, 20, 20, 20, 20, 17.5, 15, 12.5, 10, 10, 10]);
  });

  test("without fades its last pose does not stick, even on a player that has finished", () => {
    const { app, anim, e, at } = playing({ tracks: { "Transform2D.x": { keys: { 0: 10 } } } });
    app.stepN(5);
    playOneShot(
      app,
      e,
      anim.defineClip("jolt", clip({ tracks: { "Transform2D.x": { keys: { 0: 1, 0.05: 2 } } } })),
    );
    app.stepN(4);
    expect(at()).toBe(2);
    app.stepN(2);
    expect(at()).toBe(10);
  });

  test("an additive one adds its change; a looping one ends by stopping it", () => {
    const { app, anim, e, at } = withBase();
    const shake = anim.defineClip(
      "shake",
      clip({ loop: "loop", length: 1, tracks: { "Transform2D.x": { keys: { 0: 100, 1: 160 } } } }),
    );
    playOneShot(app, e, shake, { additive: true });
    app.stepN(4);
    expect(at()).toBeCloseTo(13, 12);
    stopOneShot(app, e);
    app.stepN(2);
    expect(at()).toBe(10);
  });

  /** A clip that adds or shows `value` on one field from its second step until it ends. */
  const shot = (axis: "x" | "y", value: number, length: number) => {
    const track = { keys: { 0: 0, [1 / 60]: value } };
    return clip({
      length,
      tracks: axis === "x" ? { "Transform2D.x": track } : { "Transform2D.y": track },
    });
  };

  test("a hit during the recoil: both are visible, each ends on its own, and then nothing is left", () => {
    const { app, world, anim, e, at, y } = withBase();
    const recoil = anim.defineClip("recoil", shot("x", -4, 8 / 60));
    const hit = anim.defineClip("hit", shot("x", 30, 4 / 60));
    const flinch = anim.defineClip("flinch", shot("y", 5, 4 / 60));
    playOneShot(app, e, recoil, { additive: true });
    app.stepN(2);
    expect(at()).toBe(6);
    playOneShot(app, e, hit);
    playOneShot(app, e, flinch);
    app.stepN(2);
    const snapshot = world.snapshot();
    expect([at(), y()]).toEqual([26, 5]);
    app.stepN(4);
    expect([at(), y()]).toEqual([6, 20]);
    app.stepN(4);
    expect([at(), y(), world.has(e, AnimationOneShot)]).toEqual([10, 20, false]);
    const end = world.stateHash();
    world.restore(snapshot);
    app.stepN(8);
    expect(world.stateHash()).toBe(end);
  });

  test("the higher priority covers, and the lowest, then the oldest, gives way to a fourth", () => {
    const { app, anim, e, at, y } = withBase();
    const x = (value: number) => anim.defineClip(`x${value}`, shot("x", value, 1));
    const lift = anim.defineClip("lift", shot("y", 50, 1));
    const start = (c: number, priority: number) => {
      playOneShot(app, e, c, { priority });
      app.stepN(2);
      return at();
    };
    expect(start(x(1), 2)).toBe(1);
    expect(start(x(2), 1)).toBe(1);
    start(lift, 1);
    // Lower than all three: not played.
    expect(start(x(3), 0)).toBe(1);
    // `x2` is as low as `lift`, and older.
    expect(start(x(4), 1)).toBe(1);
    expect(y()).toBe(50);
    stopOneShot(app, e, x(1));
    app.stepN(2);
    expect(at()).toBe(4);
    stopOneShot(app, e, x(4));
    app.stepN(2);
    expect([at(), y()]).toEqual([10, 50]);
  });

  test("of those that start in one step, the first one gives way to a fourth", () => {
    const { app, anim, e, at, y } = withBase();
    const x = (value: number) => anim.defineClip(`x${value}`, shot("x", value, 1));
    playOneShot(app, e, anim.defineClip("lift", shot("y", 50, 1)), { additive: true });
    for (const value of [1, 2, 3]) playOneShot(app, e, x(value));
    app.stepN(2);
    expect([at(), y()]).toEqual([3, 20]);
    expect([1, 2, 3].map((value) => isOneShotPlaying(app.world, e, x(value)))).toEqual([
      true,
      true,
      true,
    ]);
  });

  test("one has ended when its event says so, and the next can start in any part of a step", () => {
    let act = () => {};
    const app = buildTestApp(
      createApp({ stepRate: 60, rollback: true, deterministic: true, maxEntities: 16 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(animationPlugin())
        .use({
          name: "late",
          build: (b) => void b.system("postUpdate", "late", () => () => act()),
        }),
    );
    const { world } = app;
    const e = world.spawn();
    addTransform(world, e);
    const track = { "Transform2D.x": { keys: { 0: 1, [2 / 60]: 3 } } };
    const jolt = app.get(Animations).defineClip("jolt", clip({ tracks: track }));
    const playing: boolean[] = [];
    app.onStepEvent(AnimationFinished, () => void playing.push(isOneShotPlaying(world, e, jolt)));
    playOneShot(app, e, jolt);
    app.stepN(3);
    expect(playing).toEqual([false]);
    // The step that removes the first one.
    act = () => playOneShot(app, e, jolt);
    app.step();
    act = () => {};
    app.stepN(2);
    expect([isOneShotPlaying(world, e, jolt), world.getField(e, Transform2D, "x")]).toEqual([
      true,
      2,
    ]);
  });

  test("a clip that already plays starts again and takes no second slot", () => {
    const { app, anim, e, at } = withBase();
    const shake = anim.defineClip(
      "shake",
      clip({ length: 1, tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } }),
    );
    const other = anim.defineClip("other", shot("y", 1, 1));
    playOneShot(app, e, shake, { additive: true });
    playOneShot(app, e, other);
    app.stepN(6);
    expect(at()).toBeCloseTo(15, 12);
    playOneShot(app, e, shake, { additive: true });
    app.stepN(3);
    expect(at()).toBeCloseTo(12, 12);
  });
});

describe("documents", () => {
  test("a file is canonical after writing, whatever defaults it spelled out", () => {
    const verbose = {
      loop: "none" as const,
      tracks: {
        "Transform2D.x": {
          ease: "linear" as const,
          keys: { 0.5: { value: 3 }, 0: { value: 1, ease: "backOut" as const } },
        },
      },
    };
    const text = serializeClip(verbose, "a.json", schema);
    expect(JSON.parse(text)).toEqual({
      tracks: { "Transform2D.x": { keys: { 0: { ease: "backOut", value: 1 }, 0.5: 3 } } },
    });
    expect(serializeClip(JSON.parse(text), "a.json", schema)).toBe(text);
  });

  test("a file keeps what an import noted about its work, and games do not get it", () => {
    const imported = {
      length: 1,
      tracks: { "Transform2D.x": "a1" },
      frames: { 0: "b2", 0.5: "c3" },
    };
    const clip = { tracks: { "Transform2D.x": { keys: { 0: 1 } } } };
    const text = serializeClip({ ...clip, imported }, "a.json", schema);
    expect(JSON.parse(text).imported).toEqual(imported);
    const compiled = compileClip(JSON.parse(text), "a.json", schema);
    expect(compiled).toEqual(compileClip(clip, "a.json", schema));
  });

  test("every mistake in a file is reported with its place", () => {
    const bad = {
      tracks: {
        "Transform2D.z": { keys: { 0: 0 } },
        "Sprite.visible": { ease: "linear", keys: { "0.10": 3 } },
      },
      events: { e: { event: "Hit", keys: { 0: { damge: 1 } } } },
    };
    let message = "";
    try {
      serializeClip(bad as never, "bad.json", schema);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("bad.json#/tracks/Transform2D.z: Transform2D has no field");
    expect(message).toContain("bad.json#/tracks/Sprite.visible/ease: this field switches");
    expect(message).toContain(`#/tracks/Sprite.visible/keys/0.10: expected a time`);
    expect(message).toContain(`#/events/e/keys/0/damge: Hit has no field "damge"`);
  });

  test("clip JSON validation gives actionable track-wrapper and keyframe type errors with field paths and examples", () => {
    const capture = (raw: unknown) => {
      try {
        serializeClip(raw as never, "bad.clip.json", schema);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected serializeClip to throw");
    };

    const unwrappedTrack = capture({
      tracks: { "Transform2D.x": { 0: 0, 0.5: 10 } },
      markers: { beats: { 0.25: "land" } },
    });
    expect(unwrappedTrack).toContain(
      'bad.clip.json#/tracks/Transform2D.x: track must wrap keyframes inside "keys"',
    );
    expect(unwrappedTrack).toContain('{ "keys": { "0": 0 } }');
    expect(unwrappedTrack).toContain(
      'bad.clip.json#/markers/beats: track must wrap keyframes inside "keys"',
    );

    const arrayKeys = capture({
      tracks: { "Transform2D.x": { keys: [0, 1] } },
    });
    expect(arrayKeys).toContain(
      "bad.clip.json#/tracks/Transform2D.x/keys: expected an object mapping time in seconds to keyframes",
    );

    const badValues = capture({
      tracks: {
        "Sprite.visible": { keys: { 0: 1, 0.5: { value: true, ease: "linear" } } },
        "Transform2D.x": { keys: { 0: true } },
        "Transform2D.y": { keys: { 0: { y: 1 } } },
      },
    });
    expect(badValues).toContain(
      "bad.clip.json#/tracks/Sprite.visible/keys/0: expected boolean true or false (numeric 0/1 keyframes are not supported",
    );
    expect(badValues).toContain('discrete fields switch at each key and only support "value"');
    expect(badValues).toContain(
      "bad.clip.json#/tracks/Transform2D.x/keys/0: expected a finite number keyframe value",
    );
    expect(badValues).toContain(
      'bad.clip.json#/tracks/Transform2D.y/keys/0: keyframe object must have a "value" field',
    );
  });

  test("a clip from a file plays once it is loaded, and not before", async () => {
    const { app, world, anim, entity, x } = setup({
      "ramp.clip.json": `{ "tracks": { "Transform2D.x": { "keys": { "0": 5 } } } }`,
    });
    const e = entity();
    world.add(e, AnimationPlayer, { clip: anim.clip("ramp.clip.json") });
    expect(() => app.step()).toThrow(`"ramp.clip.json" cannot be used: it is still loading`);
    await runTest(app.get(Assets).whenLoaded());
    app.step();
    expect(x(e)).toBe(5);
  });

  test("waiting for a clip waits for the files it names, also for a clip defined in code", async () => {
    const step = clip({ length: 1, sounds: { step: { keys: { 0: "step.wav" } } } });
    const file = clipDoc({ length: 1, sounds: { step: { keys: { 0: "run.wav" } } } });
    const { anim, assets } = setup({ "run.clip.json": JSON.stringify(file) });
    const loaded: string[] = [];
    assets.setLoader("sound", {
      load: (path) =>
        Effect.yieldNow.pipe(Effect.tap(() => Effect.sync(() => void loaded.push(path)))),
      unload() {},
    });
    await runTest(assets.whenLoaded([anim.defineClip("step", step)]));
    expect(loaded).toEqual(["step.wav"]);
    await runTest(assets.whenLoaded([anim.clip("run.clip.json")]));
    expect(loaded).toEqual(["step.wav", "run.wav"]);
  });

  test("a refused definition leaves nothing behind that would fail to load", async () => {
    const { anim, assets } = setup();
    expect(() => anim.defineClip("bad", { kind: "clip" } as never)).toThrow("build the project");
    await runTest(assets.whenLoaded());
  });

  test("waiting for a clip that was replaced waits for what it names now", async () => {
    await runTest(
      Effect.gen(function* () {
        const { anim, assets } = setup();
        const held = yield* Deferred.make<void>();
        assets.setLoader("sound", {
          load: (path) => (path === "new.wav" ? Deferred.await(held) : Effect.void),
          unload() {},
        });
        const step = (file: string) =>
          clip({ length: 1, sounds: { step: { keys: { 0: file } } } } as never);
        const handle = anim.defineClip("step", step("old.wav"));
        yield* assets.whenLoaded([handle]);
        anim.replaceClip("step", step("new.wav"));
        let loaded = false;
        const wait = yield* assets.whenLoaded([handle]).pipe(
          Effect.tap(() => Effect.sync(() => void (loaded = true))),
          Effect.forkScoped,
        );
        for (let i = 0; i < 6; i++) yield* Effect.yieldNow;
        expect(loaded).toBe(false);
        yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(wait);
      }),
    );
  });

  test("a scene document names clips and parts, and they play from the first step", () => {
    const { app, world, anim } = setup();
    anim.defineClip(
      "wave",
      clip({ tracks: { "arm:Transform2D.rotation": { keys: { 0: 0.5, 1: 1 } } } }),
    );
    const scene = {
      entities: {
        hero: { Transform2D: {}, AnimationPlayer: { clip: "wave" } },
        limb: { parent: "hero", Transform2D: {}, AnimationPart: { id: "arm" } },
      },
    };
    const file = "a.scene";
    const documents = new Map([[file, decodeDocument(scene, file, registry)]]);
    const { resolveAsset } = anim;
    const compiled = compileScene(file, { documents, registry, resolveAsset });
    const limb = spawnScene(world, compiled).entities.get("limb") as EntityId;
    app.step();
    expect(world.getField(limb, Transform2D, "rotation")).toBe(0.5);
  });

  test("tracks without a target are skipped, and can be listed", () => {
    const { app, anim, e, at } = playing({
      tracks: { "Transform2D.x": { keys: { 0: 5 } }, "amr:Transform2D.x": { keys: { 0: 5 } } },
    });
    app.step();
    expect(at()).toBe(5);
    expect(missingTargets(app, e, anim.clip("test"))).toEqual(["amr:Transform2D.x"]);
  });

  test("the compiler rejects wrong paths, values, events and payloads", () => {
    const keys = { 0: 0 };
    clipDoc({ tracks: { "Transform2D.x": { keys }, "arm/hand:Glow.amount": { keys } } });
    // @ts-expect-error no such field
    clipDoc({ tracks: { "Transform2D.z": { keys } } });
    // @ts-expect-error no such component, on a part
    clipDoc({ tracks: { "arm:Transfrom2D.x": { keys } } });
    // @ts-expect-error a boolean field
    clipDoc({ tracks: { "Sprite.visible": { keys: { 0: 1 } } } });
    // @ts-expect-error no such event
    clipDoc({ events: { a: { event: "Hti", keys: { 0: {} } } } });
    // @ts-expect-error wrong payload type
    clipDoc({ events: { a: { event: "Hit", keys: { 0: { damage: "1" } } } } });
    expect(Glow.name).toBe("Glow");
  });
});

test("rolling back in the middle of a fade replays the same hashes and events", () => {
  const { app, world, anim, entity } = setup();
  const e = entity();
  const hand = entity(e, "hand");
  const walk = anim.defineClip(
    "walk",
    clip({
      loop: "pingPong",
      tracks: {
        "Transform2D.x": { ease: "sineInOut", keys: { 0: 0, 0.3: 17 } },
        "hand:Transform2D.rotation": { ease: "smooth", keys: { 0: 0, 0.1: 2, 0.3: -2 } },
      },
      events: { step: { event: "Hit", keys: { 0.1: { damage: 1 }, 0.3: { damage: 2 } } } },
    }),
  );
  const hit = anim.defineClip(
    "hit",
    clip({
      tracks: { "hand:Transform2D.rotation": { ease: "elasticOut", keys: { 0: 0, 0.5: 3 } } },
      events: { hit: { event: "Hit", part: "hand", keys: { 0.2: { damage: 9 } } } },
    }),
  );
  world.add(e, AnimationPlayer, { clip: walk, speed: 1.37, fade: 0.2 });
  app.stepN(20);
  play(app, e, hit, { fade: 0.3 });
  queueClip(app, e, walk);
  playOneShot(app, e, hit, { additive: true, fadeIn: 0.1, speed: 0.7 });
  app.stepN(7);
  const snapshot = world.snapshot();
  const first = trace(app, 90);
  expect(first.some((s) => s.includes("hit 9"))).toBe(true);
  world.restore(snapshot);
  expect(trace(app, 90)).toEqual(first);
  expect(world.has(hand, Transform2D)).toBe(true);
});

test("a field that a tween and an animation both write in one step is reported once per entity and field", () => {
  const recent = ringSink();
  configureLogging({ level: "warning", sinks: [recent] });
  try {
    // The tween plugin comes after the animation's: it is looked up while stepping.
    const app = buildTestApp(
      createApp({ stepRate: 60, rollback: true, deterministic: true, maxEntities: 64 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(animationPlugin())
        .use(tweenPlugin({ targets: [Transform2D] }))
        .use({
          name: "game",
          build: (b) => void b.system("preUpdate", "game", () => () => skip()),
        }),
    );
    const { world } = app;
    let skip = () => {};
    const slide = app
      .get(Animations)
      .defineClip("slide", clip({ loop: "loop", tracks: { "Transform2D.x": { keys: second } } }));
    const spawn = (animated: boolean) => {
      const e = world.spawn();
      addTransform(world, e);
      if (animated) world.add(e, AnimationPlayer, { clip: slide });
      return e;
    };
    const [once, often, still] = [spawn(true), spawn(true), spawn(false)];
    tween(app, once, Transform2D, "x", { to: 500, duration: 1 / 60 });
    tween(app, once, Transform2D, "y", { to: 500, duration: 1 });
    tween(app, often, Transform2D, "x", { to: 500, duration: 1 });
    tween(app, still, Transform2D, "x", { to: 500, duration: 1 });
    app.stepN(30);
    const said = (e: EntityId) =>
      `entity ${e}: Transform2D.x is written by a tween and by an animation in the same step; the animation's value is kept`;
    expect(recent.records().map((r) => r.message.join(""))).toEqual([said(once), said(often)]);
    expect(world.getField(often, Transform2D, "x")).toBe(29);

    // A tween that a game system plays to its end before `update`.
    const skipped = spawn(true);
    const jump = tween(app, skipped, Transform2D, "x", { to: 500, duration: 1 });
    skip = () => advanceTween(app, jump, 1);
    app.step();
    expect(recent.records().at(-1)?.message.join("")).toBe(said(skipped));
  } finally {
    configureLogging({ level: "warning" });
  }
});

test("the animation scene resolver can look up a file without starting a load", async () => {
  const { anim, assets } = setup();
  const texture = anim.resolveAsset("texture", "detail.png", true);
  expect(assets.status(texture).state).toBe("released");
  expect(anim.resolveAsset("sequence", "walk", true)).toBe(assets.sequence("walk"));
  expect(anim.resolveAsset("texture", "detail.png")).toBe(texture);
  await runTest(assets.whenLoaded([texture]));
  expect(assets.status(texture).state).toBe("loaded");
});

test("Animations.resolveAsset resolves string assets via Text service instead of Assets.byPath", () => {
  const TextKey = Context.Service<{ readonly pin: (text: string) => number }>("@takten/text/Text");
  const pinned: string[] = [];
  const withText = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin())
      .use({
        name: "text",
        build: (b) =>
          void b.provide(TextKey, {
            backend: "test",
            capabilities: { deterministic: false, rollback: false, presentationOnly: true },
            layer: Layer.succeed(TextKey, { pin: (text) => pinned.push(text) }),
          }),
      }),
  );
  expect(withText.get(Animations).resolveAsset("string", "xiaoshuiguai.cn")).toBe(1);
  expect(pinned).toEqual(["xiaoshuiguai.cn"]);

  const { anim } = setup();
  expect(() => anim.resolveAsset("string", "xiaoshuiguai.cn")).toThrow(
    'Text2D "string" asset requires textPlugin() in the App',
  );
});
