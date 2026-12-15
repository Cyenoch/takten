import { describe, expect, spyOn, test } from "bun:test";
import { Assets, assetsPlugin, createAssets } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import type { BusId, SoundLevels, VoiceId, VoiceStart } from "@takten/audio";
import { downloadError } from "@takten/platform";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";

import { Effects, webAudio, type LoadBytes } from "./index";
import { FakeContext } from "./testing";

const BUS_PARENTS = [0, 0, 0] as BusId[];

const setup = (
  hidden = false,
  levels: SoundLevels = {},
  loadBytes: LoadBytes = () => Effect.succeed(new Uint8Array(0)),
) =>
  Effect.gen(function* () {
    const ctx = new FakeContext();
    const gestures = new EventTarget();
    const page = Object.assign(new EventTarget(), { hidden });
    const ended: VoiceId[] = [];
    const app = yield* buildApp(createApp().use(assetsPlugin));
    const assets = app.get(Assets);
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
    const device = yield* webAudio({
      createContext: () => ctx as unknown as AudioContext,
      loadBytes,
      gestures,
      page,
    })
      .create({ busParents: BUS_PARENTS, levels, voiceEnded: (v) => ended.push(v) })
      .pipe(Effect.provideService(Assets, assets), Scope.provide(scope));
    const setHidden = (next: boolean) => {
      page.hidden = next;
      page.dispatchEvent(new Event("visibilitychange"));
    };
    const tap = () => gestures.dispatchEvent(new Event("pointerdown"));
    const start = (loop: boolean): VoiceStart => ({
      sound: assets.asset("sound", "hit.mp3"),
      path: "hit.mp3",
      bus: 2 as BusId,
      loop,
      from: 0,
      duration: undefined,
      volume: 1,
      pitch: 1,
      pan: 0,
    });
    const dispose = () => Scope.close(scope, Exit.void);
    return { assets, start, ctx, device, dispose, ended, setHidden, tap };
  });

const voice = (n: number) => n as VoiceId;

test("before the first gesture one-shots are dropped and loops wait; a gesture unlocks", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, ended, tap } = yield* setup();
      assets.asset("sound", "hit.mp3");
      yield* assets.whenLoaded();
      device.startVoice(voice(1), start(false));
      device.startVoice(voice(2), start(true));
      expect(ended).toEqual([voice(1)]);
      expect(ctx.sources).toHaveLength(1);

      tap();
      expect(ctx.state).toBe("running");
      device.startVoice(voice(3), start(false));
      expect(ctx.sources).toHaveLength(2);
      ctx.sources[1]?.onended?.();
      expect(ended).toEqual([voice(1), voice(3)]);
    }),
  );
});

test("a trimmed sound plays just its piece of the file", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, tap } = yield* setup();
      assets.asset("sound", "hit.mp3");
      yield* assets.whenLoaded();
      tap();
      device.startVoice(voice(1), { ...start(false), from: 0.5, duration: 0.2 });
      expect(ctx.sources[0]?.played).toEqual({ from: 0.5, duration: 0.2 });
      // Shorter than the fade at its end, on a context that has only just started.
      device.startVoice(voice(2), { ...start(false), duration: 0.004 });
      expect(ctx.sources[1]?.played).toEqual({ from: 0, duration: 0.004 });
    }),
  );
});

test("slowing a trimmed voice moves its end fade without replacing its volume fade", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, tap } = yield* setup();
      assets.asset("sound", "hit.mp3");
      yield* assets.whenLoaded();
      tap();
      const firstGain = ctx.gains.length;
      device.startVoice(voice(1), { ...start(false), duration: 0.75 });
      const voiceGain = ctx.gains[firstGain]!.gain;
      const cancelVolume = spyOn(voiceGain, "cancelScheduledValues");
      device.setVoice(voice(1), { volume: 0.2, pitch: 1, pan: 0 }, 1);
      expect(cancelVolume).toHaveBeenCalledTimes(1);
      const ramps = ctx.gains
        .slice(firstGain)
        .map((node) => spyOn(node.gain, "linearRampToValueAtTime"));
      ctx.currentTime = 0.25;
      device.setVoice(voice(1), { volume: 0.2, pitch: 0.5, pan: 0 }, 0.2);
      expect(cancelVolume).toHaveBeenCalledTimes(1);
      // 0.25 seconds played at 1x, 0.15 during the glide, then 0.35 at 0.5x.
      expect(ramps.flatMap((ramp) => ramp.mock.calls)).toContainEqual([
        0,
        expect.closeTo(1.15, 10),
      ]);
    }),
  );
});

test("silence that the encoder added is cut off, if the host kept it", async () => {
  await runTest(
    Effect.gen(function* () {
      const level = { gain: 1, duration: 8, delay: 0.025 };
      const { assets, start, ctx, device, tap } = yield* setup(false, {
        "hit.mp3": level,
        "calm.mp3": level,
      });
      const loop = { volumes: [1], fadeIn: 0, loop: true, loopStart: 4, delay: 0, onEnded() {} };
      const ranges = () => ctx.sources.map((s) => [s.played?.from, s.loopStart, s.loopEnd]);
      assets.asset("sound", "hit.mp3");
      ctx.duration = 8.05;
      yield* assets.whenLoaded();
      tap();
      device.startVoice(voice(1), start(true));
      device.startVoice(voice(2), { ...start(false), from: 1, duration: 0.2 });
      const calm = yield* Effect.promise(() => device.openMusic(["calm.mp3"]));
      calm.start({ ...loop, loopEnd: undefined });
      expect(calm.duration).toBe(8);
      expect(ctx.sources[1]?.played).toEqual({ from: 1.025, duration: 0.2 });
      device.startVoice(voice(3), { ...start(false), from: 1 });
      const win = yield* Effect.promise(() => device.openMusic(["calm.mp3"]));
      win.start({ ...loop, loop: false, loopEnd: undefined });
      expect(ctx.sources.slice(3).map((s) => s.played)).toEqual([
        { from: 1.025, duration: 7 },
        { from: 0.025, duration: 8 },
      ]);
      expect([ranges()[0], ranges()[2]]).toEqual([
        [0.025, 0.025, 8.025],
        [0.025, 4.025, 8.025],
      ]);

      ctx.duration = 8;
      (yield* Effect.promise(() => device.openMusic(["calm.mp3"]))).start({
        ...loop,
        loopEnd: undefined,
      });
      expect(ranges()[5]).toEqual([0, 4, 8]);
    }),
  );
});

test("hiding the page suspends; showing it resumes only what a gesture had unlocked", async () => {
  await runTest(
    Effect.gen(function* () {
      const { ctx, setHidden, tap } = yield* setup();
      setHidden(true);
      setHidden(false);
      expect(ctx.state).toBe("suspended");
      tap();
      setHidden(true);
      expect(ctx.state).toBe("suspended");
      setHidden(false);
      expect(ctx.state).toBe("running");
    }),
  );
});

test("without a network a loop and music wait for their files, and a one-shot is dropped", async () => {
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runTest(
      Effect.gen(function* () {
        let online = false;
        const { assets, start, ctx, device, ended, tap } = yield* setup(false, {}, () =>
          online
            ? Effect.succeed(new Uint8Array(0))
            : Effect.fail(downloadError("network", "no answer")),
        );
        const flush = Effect.forEach(Array.from({ length: 10 }), () => Effect.yieldNow, {
          discard: true,
        });
        tap();
        assets.asset("sound", "hit.mp3");
        device.startVoice(voice(1), start(true));
        device.startVoice(voice(2), start(false));
        const music = device.openMusic(["calm.mp3"]);
        yield* flush;
        expect([ended, ctx.sources.length]).toEqual([[voice(2)], 0]);
        online = true;
        yield* TestClock.adjust("1 second");
        yield* flush;
        expect([ended, ctx.sources.length]).toEqual([[voice(2)], 1]);
        yield* Effect.promise(() => music);
      }),
    );
  } finally {
    log.mockRestore();
  }
});

test("a loop waits for its file; one stopped meanwhile never starts", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, tap } = yield* setup();
      tap();
      device.startVoice(voice(1), start(true));
      device.startVoice(voice(2), start(true));
      device.stopVoice(voice(1), 0);
      expect(ctx.sources).toHaveLength(0);
      yield* assets.whenLoaded();
      expect(ctx.sources).toHaveLength(1);
    }),
  );
});

test("a page that opens hidden stays silent until it is shown", async () => {
  await runTest(
    Effect.gen(function* () {
      const { ctx, setHidden, tap } = yield* setup(true);
      tap();
      expect(ctx.state).toBe("suspended");
      setHidden(false);
      expect(ctx.state).toBe("running");
    }),
  );
});

test("after dispose a gesture does not wake the closed context", async () => {
  await runTest(
    Effect.gen(function* () {
      const { ctx, dispose, tap } = yield* setup();
      yield* dispose();
      tap();
      expect(ctx.state).toBe("closed");
    }),
  );
});

test("layers start together, and the next section starts on the beat with the old one silent by then", async () => {
  await runTest(
    Effect.gen(function* () {
      const { ctx, device, tap } = yield* setup();
      tap();
      ctx.duration = 8;
      const music = {
        volumes: [1, 1],
        fadeIn: 0,
        loop: true,
        loopStart: 4,
        loopEnd: 8,
        onEnded() {},
      };
      const calm = yield* Effect.promise(() => device.openMusic(["pads.mp3", "drums.mp3"]));
      ctx.currentTime = 1;
      calm.start({ ...music, delay: 0 });
      expect(ctx.sources.map((s) => s.startAt)).toEqual([1, 1]);
      ctx.currentTime = 10.9; // 9.9 seconds in, of which the loop took back 4
      expect(calm.position).toBeCloseTo(5.9);

      const fight = yield* Effect.promise(() => device.openMusic(["fight.mp3"]));
      calm.stop(0, 0.1);
      fight.start({ ...music, delay: 0.1 });
      expect(ctx.sources[2]?.startAt).toBeCloseTo(11);
      for (const layer of ctx.sources.slice(0, 2)) expect(layer.stopAt).toBeCloseTo(11);
      expect(fight.position).toBe(0);
    }),
  );
});

test("DecodedMusic repeated seek() reuses GainNodes without leaking, and pause()/resume() silences BGM while SFX plays", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, tap } = yield* setup();
      assets.asset("sound", "hit.mp3");
      yield* assets.whenLoaded();
      tap();
      ctx.duration = 16;

      const calm = yield* Effect.promise(() => device.openMusic(["pads.mp3", "drums.mp3"]));
      calm.start({
        volumes: [0.8, 0.6],
        fadeIn: 0,
        loop: true,
        loopStart: 2,
        loopEnd: 16,
        delay: 0,
        onEnded() {},
      });

      const gainsAfterStart = ctx.gains.length;
      const baseSources = ctx.sources.slice();
      expect(baseSources).toHaveLength(2);

      // 1. 15 consecutive seeks MUST NOT allocate new GainNodes and MUST disconnect superseded sources.
      for (let i = 1; i <= 15; i++) {
        ctx.currentTime = i * 0.5;
        calm.seek?.(1 + i * 0.25);
      }
      expect(ctx.gains.length).toBe(gainsAfterStart);
      expect(baseSources.every((s) => s.stopAt !== undefined && !s.connected)).toBe(true);
      expect(calm.position).toBeCloseTo(1 + 15 * 0.25, 5);

      // 2. Simulate stepping_once (F10): pause() silences BGM while AudioContext stays running for one-shot SFX!
      ctx.currentTime = 10;
      const posAtPause = calm.position;
      expect(calm.pause).toBeDefined();
      calm.pause?.();
      device.setTimelineSuspended?.(false);

      const sourcesBeforeSfx = ctx.sources.length;
      device.startVoice(voice(1), start(false));
      expect(ctx.state).toBe("running");
      expect(ctx.sources.length).toBe(sourcesBeforeSfx + 1);
      // All looping music sources are stopped while paused, and position stays frozen at posAtPause!
      expect(ctx.sources.filter((s) => s.loop === true && s.stopAt === undefined)).toHaveLength(0);
      ctx.currentTime = 12.5;
      expect(calm.position).toBeCloseTo(posAtPause, 5);

      // 3. resume() restarts music from exact paused position without allocating new GainNodes!
      const gainsBeforeResume = ctx.gains.length;
      calm.resume?.();
      expect(ctx.sources.filter((s) => s.loop === true && s.stopAt === undefined)).toHaveLength(2);
      expect(calm.position).toBeCloseTo(posAtPause, 5);
      ctx.currentTime = 13.5;
      expect(calm.position).toBeCloseTo(posAtPause + 1, 5);
      calm.seek?.(6.5);
      expect(ctx.gains.length).toBe(gainsBeforeResume);
    }),
  );
});

describe("Effects", () => {
  const setupEffects = (maxDecodedBytes?: number) =>
    Effect.gen(function* () {
      const ctx = new FakeContext();
      ctx.state = "running";
      ctx.frames = 100; // 400 bytes
      const assets = yield* createAssets;
      const ended: VoiceId[] = [];
      const loaded: string[] = [];
      const effects = yield* Effects.make({
        name: "test",
        context: ctx as unknown as AudioContext,
        host: { busParents: BUS_PARENTS, levels: {}, voiceEnded: (v) => ended.push(v) },
        assets,
        loadBytes: (path) =>
          Effect.sync(() => {
            loaded.push(path);
            return new Uint8Array(0);
          }),
        now: () => 0,
        ...(maxDecodedBytes !== undefined && { maxDecodedBytes }),
      });
      for (const path of ["a", "b", "c"]) {
        assets.asset("sound", path);
        yield* assets.whenLoaded();
      }
      const start = (n: number, path: string, loop = false) =>
        effects.startVoice(voice(n), {
          sound: assets.asset("sound", path),
          path,
          bus: 2 as BusId,
          loop,
          from: 0,
          duration: undefined,
          volume: 1,
          pitch: 1,
          pan: 0,
        });
      loaded.length = 0;
      return { ctx, assets, effects, ended, loaded, start };
    });

  const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve)));

  test("over the memory limit the sound unused for longest is decoded again when played", async () => {
    await runTest(
      Effect.gen(function* () {
        const { ctx, loaded, start } = yield* setupEffects(800);
        start(1, "b");
        start(2, "c");
        expect(ctx.sources).toHaveLength(2);
        start(3, "a");
        expect(ctx.sources).toHaveLength(2);
        yield* settle;
        expect(ctx.sources).toHaveLength(3);
        expect(loaded).toEqual(["a"]);

        // All three play, so nothing could be dropped until one of them ended.
        ctx.sources[0]?.onended?.();
        start(4, "c");
        start(5, "a");
        yield* settle;
        expect(loaded).toEqual(["a"]);
        start(6, "b");
        yield* settle;
        expect(loaded).toEqual(["a", "b"]);
      }),
    );
  });

  test("a sound larger than the whole limit plays but is not kept", async () => {
    await runTest(
      Effect.gen(function* () {
        const { ctx, loaded, start } = yield* setupEffects(300);
        start(1, "a");
        yield* settle;
        expect(ctx.sources).toHaveLength(1);
        start(2, "a");
        expect(loaded).toEqual(["a"]);
        for (const source of ctx.sources) source.onended?.();
        start(3, "a");
        yield* settle;
        expect(loaded).toEqual(["a", "a"]);
      }),
    );
  });

  test("a replaced context brings back loops with their latest volume and ends one-shots", async () => {
    await runTest(
      Effect.gen(function* () {
        const { effects, ended, start } = yield* setupEffects();
        start(1, "a", true);
        start(2, "b");
        effects.setVoice(voice(1), { volume: 0.25, pitch: 1, pan: 0 }, 0);
        const next = new FakeContext();
        next.state = "running";
        effects.replaceContext(next as unknown as AudioContext);
        expect(ended).toEqual([voice(2)]);
        yield* settle;
        expect(next.decodes).toBe(3);
        expect(next.sources.map((s) => s.loop)).toEqual([true]);
        start(3, "c");
        expect(next.sources).toHaveLength(2);
      }),
    );
  });

  test("a file that was decoding when the context was replaced still loads", async () => {
    await runTest(
      Effect.gen(function* () {
        const { assets, effects } = yield* setupEffects();
        const next = new FakeContext();
        const handle = assets.asset("sound", "late");
        effects.replaceContext(next as unknown as AudioContext);
        yield* assets.whenLoaded();
        expect(assets.status(handle).state).toBe("loaded");
      }),
    );
  });

  test("replacing a hung context with maxConcurrentDecodes 1 interrupts the stuck decode and finishes on the new context", async () => {
    await runTest(
      Effect.gen(function* () {
        const stuck = new FakeContext();
        stuck.state = "running";
        const decodeStarted = yield* Deferred.make<void>();
        let queuedCalls = 0;
        let oldInterrupted = false;
        (stuck as { decodeAudioData: () => Promise<unknown> }).decodeAudioData = () => {
          Deferred.doneUnsafe(decodeStarted, Effect.void);
          return new Promise(() => {});
        };
        const assets = yield* createAssets;
        const ended: VoiceId[] = [];
        const effects = yield* Effects.make({
          name: "test",
          context: stuck as unknown as AudioContext,
          host: { busParents: BUS_PARENTS, levels: {}, voiceEnded: (v) => ended.push(v) },
          assets,
          loadBytes: (path) =>
            path === "queued.mp3" && ++queuedCalls === 1
              ? Effect.never.pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      oldInterrupted = true;
                    }),
                  ),
                )
              : Effect.succeed(new Uint8Array(0)),
          now: () => 0,
          maxConcurrentDecodes: 1,
        });

        const stuckHandle = assets.asset("sound", "stuck.mp3");
        const queuedHandle = assets.asset("sound", "queued.mp3");
        effects.startVoice(voice(1), {
          sound: stuckHandle,
          path: "stuck.mp3",
          bus: 2 as BusId,
          loop: true,
          from: 0,
          duration: undefined,
          volume: 1,
          pitch: 1,
          pan: 0,
        });
        const waiting = yield* Effect.forkChild(assets.whenLoaded([stuckHandle, queuedHandle]));
        yield* Deferred.await(decodeStarted);
        yield* Effect.yieldNow;

        const next = new FakeContext();
        next.state = "running";
        effects.replaceContext(next as unknown as AudioContext);
        expect(oldInterrupted).toBe(true);

        yield* Fiber.join(waiting);
        yield* settle;
        expect(next.decodes).toBe(2);
        expect([assets.status(stuckHandle).state, assets.status(queuedHandle).state]).toEqual([
          "loaded",
          "loaded",
        ]);
        expect(next.sources.map((s) => s.loop)).toEqual([true]);
        expect(ended).toEqual([]);
      }),
    );
  });
});
