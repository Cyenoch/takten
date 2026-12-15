import { describe, expect, test } from "bun:test";
import { FRAME_ORDER, createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import {
  PresentationTweens,
  backOutWith,
  createMotionPool,
  cubicBezier,
  invertEase,
  presentationTweensPlugin,
  smoothstep,
  tween,
  tweenPlugin,
  type ColorReadBuffer,
  type Curve,
  type MotionHandle,
  type MutableColorTuple,
} from "./index";

describe("MotionPool", () => {
  test("zero-GC steady-state: 500+ active tweens/springs/colors/timelines across 1000 frames and completion wave allocate 0 Promises or splice arrays", () => {
    const pool = createMotionPool({ capacity: 640 });
    const RealPromise = globalThis.Promise;
    const realSplice = Array.prototype.splice;
    let promiseCount = 0;
    let spliceCount = 0;

    const TrackedPromise = new Proxy(RealPromise, {
      construct(target, args, newTarget) {
        promiseCount++;
        return Reflect.construct(target, args, newTarget);
      },
    });
    Array.prototype.splice = function patchedSplice(...args: Parameters<typeof realSplice>) {
      spliceCount++;
      return realSplice.apply(this, args);
    };

    const outValues = new Float64Array(500);
    const outColors: MutableColorTuple = [0, 0, 0, 1];
    const seenTuples = new Set<object>();

    globalThis.Promise = TrackedPromise;
    try {
      // Sustained 500 concurrent motions spanning >= 1,000 frames at 60 Hz plus timeline completion waves.
      for (let i = 0; i < 200; i++) {
        const idx = i;
        pool.to(
          0,
          100,
          (v) => {
            outValues[idx] = v;
          },
          { duration: 20, ease: "quadOut" },
        );
      }
      for (let i = 200; i < 350; i++) {
        const idx = i;
        pool.spring(
          0,
          100,
          (v) => {
            outValues[idx] = v;
          },
          { frequency: 0.6, damping: 0.15, precision: 1e-4 },
        );
      }
      for (let i = 350; i < 500; i++) {
        pool.color(
          [255, 0, 0, 1],
          [0, 128, 255, 1],
          (rgba) => {
            seenTuples.add(rgba);
          },
          { duration: 20, out: outColors },
        );
      }

      // Pre-warm timelines whose completions occur inside the sustained frame loop without .finished reads.
      for (let t = 0; t < 20; t++) {
        pool.timeline([
          { from: 0, to: 10, onUpdate: () => {}, duration: 0.5 },
          { kind: "call", call: () => {} },
        ]);
      }

      expect(pool.activeCount).toBe(520);
      for (let frame = 0; frame < 1000; frame++) {
        pool.step(1 / 60);
      }
      // All 20 timelines completed mid-run without splice or Promise allocations, while 500 long motions ran continuously.
      expect(pool.activeCount).toBe(500);

      // Completion wave: finish remaining active slots + a fresh batch of completing timelines.
      for (let t = 0; t < 20; t++) {
        pool.timeline([{ from: 0, to: 1, onUpdate: () => {}, duration: 0.1 }]);
      }
      for (let frame = 0; frame < 700; frame++) {
        pool.step(1 / 60);
      }
      expect(pool.activeCount).toBe(0);
      expect(promiseCount).toBe(0);
      expect(spliceCount).toBe(0);
      expect(pool.capacity).toBe(640);
      expect(seenTuples.size).toBe(1);
    } finally {
      globalThis.Promise = RealPromise;
      Array.prototype.splice = realSplice;
    }
  });

  test("supports EaseName, EaseFn (cubicBezier/invertEase/smoothstep/backOutWith), and Curve", () => {
    const pool = createMotionPool();
    const bezier = cubicBezier(0.25, 0.1, 0.25, 1);
    const back = backOutWith(2.5);
    const inverted = (t: number) => invertEase(bezier, t);
    const smooth = (t: number) => smoothstep(0.1, 0.9, t);
    const curve: Curve = [
      { t: 0, v: 0 },
      { t: 0.5, v: 2, ease: "quadOut" },
      { t: 1, v: 1 },
    ];

    let vBezier = 0;
    let vBack = 0;
    let vInverted = 0;
    let vSmooth = 0;
    let vCurve = 0;

    pool.to(0, 100, (v) => (vBezier = v), { duration: 1, ease: bezier });
    pool.to(0, 100, (v) => (vBack = v), { duration: 1, ease: back });
    pool.to(0, 100, (v) => (vInverted = v), { duration: 1, ease: inverted });
    pool.to(0, 100, (v) => (vSmooth = v), { duration: 1, ease: smooth });
    pool.to(0, 50, (v) => (vCurve = v), { duration: 1, ease: curve });

    pool.step(0.5);
    expect(vBezier).toBeCloseTo(100 * bezier(0.5), 6);
    expect(vBack).toBeGreaterThan(100);
    expect(vInverted).toBeCloseTo(100 * inverted(0.5), 6);
    expect(vSmooth).toBeCloseTo(50, 6);
    expect(vCurve).toBeCloseTo(100, 6);

    pool.step(0.5);
    expect(vBezier).toBe(100);
    expect(vBack).toBe(100);
    expect(vInverted).toBe(100);
    expect(vSmooth).toBe(100);
    expect(vCurve).toBe(50);
    expect(pool.activeCount).toBe(0);
  });

  test("frame admission boundary: mid-frame replacements and timelines defer to next step, nested step throws", () => {
    // Stop B and spawn C in capacity-2 pool during A's update; C must wait until next frame.
    const pool = createMotionPool({ capacity: 2 });
    const log: string[] = [];
    let handleB: MotionHandle;
    let handleC: MotionHandle | undefined;
    let spawnedTl: MotionHandle | undefined;

    pool.to(
      0,
      1,
      (v) => {
        log.push(`A:${v.toFixed(1)}`);
        if (!handleC) {
          handleB.stop();
          handleC = pool.to(
            0,
            1,
            (vc) => {
              log.push(`C:${vc.toFixed(1)}`);
            },
            { duration: 1 },
          );
          spawnedTl = pool.timeline([
            {
              from: 0,
              to: 1,
              onUpdate: (vt) => log.push(`TL:${vt.toFixed(1)}`),
              duration: 1,
            },
          ]);
        }
      },
      { duration: 1 },
    );
    handleB = pool.to(
      0,
      1,
      (v) => {
        log.push(`B:${v.toFixed(1)}`);
      },
      { duration: 1 },
    );

    pool.step(0.1);
    expect(log).toEqual(["A:0.1"]);
    expect(handleC?.isActive()).toBe(true);
    expect(spawnedTl?.isActive()).toBe(true);

    pool.step(0.1);
    expect(log).toEqual(["A:0.1", "A:0.2", "C:0.1", "TL:0.1"]);

    // Nested pool.step() throws explicitly.
    const pool2 = createMotionPool();
    pool2.to(
      0,
      1,
      () => {
        pool2.step(0.1);
      },
      { duration: 1 },
    );
    expect(() => pool2.step(0.1)).toThrow(/nested/);
  });

  test("lifecycle transitions: self-finish is idempotent, timeline stop halts remaining cues, post-terminal retarget is no-op", async () => {
    // Self-finish inside onUpdate does not recurse or throw RangeError.
    const pool = createMotionPool();
    const seen: number[] = [];
    let hFinish!: MotionHandle;
    hFinish = pool.to(
      0,
      10,
      (v) => {
        seen.push(v);
        hFinish.finish();
      },
      { duration: 1 },
    );
    pool.step(0.2);
    expect(seen).toEqual([2, 10]);
    expect(hFinish.isActive()).toBe(false);
    expect(await hFinish.finished).toBe(true);

    // Time-zero timeline call calling stop() prevents later cues in the same frame from firing.
    let laterCalled = false;
    let tl!: MotionHandle;
    tl = pool.timeline([
      { kind: "call", call: () => tl.stop(), at: 0 },
      { kind: "call", call: () => (laterCalled = true), at: 0.2 },
    ]);
    pool.step(0.5);
    expect(laterCalled).toBe(false);
    expect(tl.isActive()).toBe(false);
    expect(await tl.finished).toBe(false);

    // Post-terminal retarget() on inactive spring is a safe no-op.
    const sp = pool.spring(0, 1, () => {}, { frequency: 4, damping: 1, duration: 0.2 });
    pool.step(0.2);
    expect(sp.isActive()).toBe(false);
    sp.retarget(99);
    expect(sp.isActive()).toBe(false);
    expect(await sp.finished).toBe(true);
  });

  test("standalone spring clock unifies step, seek, speed, reverse, and retarget", async () => {
    const pool = createMotionPool();
    let stepped = 0;
    let sought = 0;
    const hStep = pool.spring(0, 1, (v) => (stepped = v), {
      frequency: 1,
      damping: 1,
      speed: 2,
    });
    const hSeek = pool.spring(0, 1, (v) => (sought = v), {
      frequency: 1,
      damping: 1,
      speed: 2,
    });

    pool.step(0.25); // local time = 0.5 for hStep
    hSeek.seek(0.5);
    expect(stepped).toBeCloseTo(sought, 10);

    // Retarget rebases local clock: seek(0) reproduces retarget origin, seek(0.2) matches step(0.1) at speed 2.
    hStep.retarget(5);
    const originVal = hStep.value;
    const originVel = hStep.velocity;
    const hCopy = pool.spring(originVal, 5, (v) => (sought = v), {
      frequency: 1,
      damping: 1,
      velocity: originVel,
      speed: 2,
    });
    hStep.seek(0);
    expect(hStep.value).toBeCloseTo(originVal, 10);
    expect(hStep.velocity).toBeCloseTo(originVel, 10);

    pool.step(0.1);
    hCopy.seek(0.2);
    expect(hStep.value).toBeCloseTo(sought, 10);

    // Reverse pulls smoothly back toward rebased origin while preserving velocity.
    const velBeforeReverse = hStep.velocity;
    hStep.reverse();
    expect(hStep.velocity).toBeCloseTo(velBeforeReverse, 10);
    for (let i = 0; i < 600; i++) pool.step(1 / 60);
    expect(hStep.value).toBe(originVal);
    expect(await hStep.finished).toBe(true);
  });

  test("zero-duration delay arrival, delayed reverse contract, and empty timeline state are consistent", async () => {
    const pool = createMotionPool();

    let vZero = -1;
    const hZero = pool.to(0, 100, (v) => (vZero = v), { duration: 0, delay: 1 });
    pool.step(0.5);
    expect(hZero.isActive()).toBe(true);
    expect(vZero).toBe(-1);

    // seek(1) on duration-0 + delay-1 hits exact target `to`.
    let vSeek = -1;
    const hSeek = pool.to(0, 100, (v) => (vSeek = v), { duration: 0, delay: 1 });
    hSeek.seek(1);
    expect(vSeek).toBe(100);

    // step(0.5) reaching elapsed = 0 on duration-0 settles immediately at `to`.
    pool.step(0.5);
    expect(vZero).toBe(100);
    expect(hZero.isActive()).toBe(false);
    expect(await hZero.finished).toBe(true);

    // Delayed motion reversed while still delayed completes at `from` on next positive step.
    let vDelayed = -1;
    const hDelayed = pool.to(10, 50, (v) => (vDelayed = v), { duration: 1, delay: 1 });
    pool.step(0.25);
    hDelayed.reverse();
    pool.step(0.1);
    expect(vDelayed).toBe(10);
    expect(hDelayed.isActive()).toBe(false);
    expect(await hDelayed.finished).toBe(true);

    // Empty timeline is inactive immediately and resolves `true`.
    const empty = pool.timeline([]);
    expect(empty.isActive()).toBe(false);
    expect(pool.activeCount).toBe(0);
    expect(await empty.finished).toBe(true);
  });

  test("generational handle controls: pause, resume, setSpeed, seek, reverse, finish, stop, and lazy finished", async () => {
    const pool = createMotionPool({ capacity: 4 });
    let val = 0;
    const h1 = pool.to(0, 100, (v) => (val = v), { duration: 1, ease: "linear" });

    expect(h1.isActive()).toBe(true);
    pool.step(0.25);
    expect(val).toBeCloseTo(25, 6);

    h1.pause();
    pool.step(0.5);
    expect(val).toBeCloseTo(25, 6);

    h1.resume();
    h1.setSpeed(2);
    pool.step(0.125);
    expect(val).toBeCloseTo(50, 6);

    h1.seek(0.2);
    expect(val).toBeCloseTo(20, 6);

    h1.reverse();
    h1.setSpeed(1);
    pool.step(0.1);
    expect(val).toBeCloseTo(10, 6);

    const p1 = h1.finished;
    expect(h1.finished).toBe(p1);
    h1.finish();
    expect(val).toBe(0);
    expect(h1.isActive()).toBe(false);
    expect(await p1).toBe(true);

    // Slot reuse with stale handle must not affect new tween.
    let val2 = 0;
    const h2 = pool.to(10, 20, (v) => (val2 = v), { duration: 1, ease: "linear" });
    h1.stop();
    h1.pause();
    h1.seek(0.9);
    h1.setSpeed(5);
    expect(h2.isActive()).toBe(true);
    pool.step(0.5);
    expect(val2).toBeCloseTo(15, 6);

    const p2 = h2.finished;
    h2.stop();
    expect(h2.isActive()).toBe(false);
    expect(val2).toBeCloseTo(15, 6);
    expect(await p2).toBe(false);
  });

  test("mid-flight spring retargeting preserves C1 velocity continuity across 10x retargets", async () => {
    const pool = createMotionPool();
    let current = 0;
    const handle = pool.spring(0, 100, (v) => (current = v), { frequency: 3.5, damping: 0.55 });
    const goals = [220, -80, 310, 15, 190, -140, 420, 60, -25, 250];
    const eps = 1e-7;

    for (let i = 0; i < goals.length; i++) {
      for (let s = 0; s < 5; s++) pool.step(1 / 60);
      const posBefore = handle.value;
      const velBefore = handle.velocity;
      expect(Math.abs(velBefore)).toBeGreaterThan(1);

      handle.retarget(goals[i]!);
      const posAfter = handle.value;
      const velAfter = handle.velocity;
      expect(Math.abs(posAfter - posBefore)).toBeLessThan(1e-9);
      expect(Math.abs(velAfter - velBefore)).toBeLessThan(1e-6);

      // Finite-difference derivative across infinitesimal step confirms zero visual pop.
      pool.step(eps);
      const slope = (handle.value - posBefore) / eps;
      expect(Math.abs(slope - velBefore)).toBeLessThan(0.05);
    }

    for (let s = 0; s < 300; s++) pool.step(1 / 60);
    expect(handle.isActive()).toBe(false);
    expect(current).toBe(250);
    expect(await handle.finished).toBe(true);
  });

  test("Oklab vs sRGB color interpolation accuracy and 0-tuple-allocation callbacks", () => {
    const pool = createMotionPool();
    const okOut = new Float32Array(4);
    let srgbOut: [number, number, number, number] = [0, 0, 0, 0];
    const reusedRefs = new Set<object>();

    pool.color(
      [255, 0, 0, 1],
      [0, 255, 0, 1],
      (rgba) => {
        reusedRefs.add(rgba);
      },
      { duration: 1, out: okOut },
    );

    pool.color(
      [255, 0, 0, 1],
      [0, 255, 0, 1],
      (rgba) => {
        reusedRefs.add(rgba);
        srgbOut = [rgba[0]!, rgba[1]!, rgba[2]!, rgba[3]!];
      },
      { duration: 1, colorSpace: "srgb" },
    );

    pool.step(0.5);
    expect(srgbOut[0]).toBeCloseTo(127.5, 6);
    expect(srgbOut[1]).toBeCloseTo(127.5, 6);
    expect(srgbOut[2]).toBeCloseTo(0, 6);
    expect(srgbOut[3]).toBeCloseTo(1, 6);

    expect(okOut[0]).toBeGreaterThan(170);
    expect(okOut[1]).toBeGreaterThan(135);
    expect(okOut[2]).toBeLessThan(50);
    expect(okOut[3]).toBeCloseTo(1, 6);

    pool.step(0.5);
    expect([okOut[0], okOut[1], okOut[2], okOut[3]]).toEqual([0, 255, 0, 1]);
    expect(srgbOut).toEqual([0, 255, 0, 1]);
    expect(reusedRefs.size).toBe(2);

    // Premultiplied Oklab alpha fade from transparent preserves pure red hue.
    let fadeOut: ColorReadBuffer = [0, 0, 0, 0];
    pool.color(
      [0, 0, 0, 0],
      [255, 0, 0, 1],
      (rgba) => {
        fadeOut = [rgba[0]!, rgba[1]!, rgba[2]!, rgba[3]!];
      },
      { duration: 1 },
    );
    pool.step(0.5);
    expect(fadeOut[0]).toBeCloseTo(255, 2);
    expect(fadeOut[1]).toBeCloseTo(0, 2);
    expect(fadeOut[2]).toBeCloseTo(0, 2);
    expect(fadeOut[3]).toBeCloseTo(0.5, 6);
  });

  test("timeline evaluator unifies clock, ownership, directed calls, springs, colors, and stop", async () => {
    const pool = createMotionPool();

    // 1. Timeline spring delay/speed unit parity between step() and seek().
    let spStep = 0;
    let spSeek = 0;
    const tlSpringStep = pool.timeline([
      {
        kind: "spring",
        from: 0,
        to: 1,
        onUpdate: (v) => (spStep = v),
        spring: { frequency: 1, damping: 1 },
        delay: 0.5,
        speed: 2,
        duration: 1,
      },
    ]);
    const tlSpringSeek = pool.timeline([
      {
        kind: "spring",
        from: 0,
        to: 1,
        onUpdate: (v) => (spSeek = v),
        spring: { frequency: 1, damping: 1 },
        delay: 0.5,
        speed: 2,
        duration: 1,
      },
    ]);
    pool.step(0.25);
    expect(spStep).toBe(0); // Still inside 0.5s timeline delay!
    pool.step(0.5); // Total t = 0.75
    tlSpringSeek.seek(0.75);
    expect(spStep).toBeCloseTo(spSeek, 10);
    tlSpringStep.stop();
    tlSpringSeek.stop();

    // 2. Sequential cues sharing one setter never leak future cue's start value on seek().
    let shared = -1;
    const tlSeq = pool.timeline([
      { from: 0, to: 10, onUpdate: (v) => (shared = v), duration: 1 },
      { from: 10, to: 20, onUpdate: (v) => (shared = v), duration: 1 },
    ]);
    tlSeq.seek(0.5);
    expect(shared).toBeCloseTo(5, 10);
    tlSeq.seek(1.5);
    expect(shared).toBeCloseTo(15, 10);
    tlSeq.seek(0.5);
    expect(shared).toBeCloseTo(5, 10);
    tlSeq.stop();
    expect(tlSeq.isActive()).toBe(false);
    expect(await tlSeq.finished).toBe(false);

    // 3. Directed call order on reverse finish + immediate finish on time-zero call.
    const calls: number[] = [];
    const tlRev = pool.timeline([
      { kind: "call", call: () => calls.push(0.25), at: 0.25 },
      { kind: "call", call: () => calls.push(0.5), at: 0.5 },
      { from: 0, to: 1, onUpdate: () => {}, duration: 1, at: 0 },
    ]);
    tlRev.seek(0.75);
    tlRev.reverse();
    tlRev.finish();
    expect(calls).toEqual([0.5, 0.25]);

    let zeroFired = 0;
    const tlZeroCall = pool.timeline([{ kind: "call", call: () => zeroFired++, at: 0 }]);
    tlZeroCall.finish();
    expect(zeroFired).toBe(1);
    expect(await tlZeroCall.finished).toBe(true);

    // 4. Multi-feature timeline with overlap, stagger, spring, color, and stop().
    let a = 0;
    let b = 0;
    const s = [0, 0, 0];
    let cA = 0;
    let springVal = 0;
    const tlFull = pool.timeline([
      { from: 0, to: 100, onUpdate: (v) => (a = v), duration: 1 },
      { from: 0, to: 50, onUpdate: (v) => (b = v), duration: 0.5, overlap: 0.25 },
      {
        kind: "stagger",
        stagger: 0.1,
        at: "with",
        steps: [0, 1, 2].map((i) => ({
          from: 0,
          to: 10,
          onUpdate: (v: number) => {
            s[i] = v;
          },
          duration: 0.2,
        })),
      },
      {
        kind: "spring",
        from: 0,
        to: 20,
        onUpdate: (v) => (springVal = v),
        spring: { frequency: 3, damping: 0.8 },
        at: 0,
      },
      {
        kind: "color",
        from: [0, 0, 0, 0],
        to: [200, 100, 50, 1],
        onUpdate: (rgba) => (cA = rgba[3]!),
        duration: 0.2,
        at: 0.95,
      },
    ]);
    pool.step(0.85);
    expect(a).toBeCloseTo(85, 6);
    expect(b).toBeCloseTo(10, 6);
    expect(s[0]).toBeCloseTo(5, 6);
    expect(springVal).toBeGreaterThan(10);
    tlFull.pause();
    pool.step(0.5);
    expect(a).toBeCloseTo(85, 6);
    tlFull.resume();
    const pFull = tlFull.finished;
    tlFull.stop();
    expect(tlFull.isActive()).toBe(false);
    expect(cA).toBe(0);
    expect(await pFull).toBe(false);
  });

  test("rejects invalid inputs, NaN cues, repeat wraparound, instant repeats, derived non-finite intervals, undamped springs, and small color buffers", () => {
    const pool = createMotionPool();
    expect(() => pool.to(0, 1, () => {}, { duration: 1, repeat: 4294967295 })).toThrow(/repeat/);
    expect(() => pool.to(0, 1, () => {}, { duration: 0, delay: 1, repeat: -1 })).toThrow(/instant/);
    expect(() =>
      pool.color([0, 0, 0, 1], [255, 255, 255, 1], () => {}, { duration: 0, repeat: 1 }),
    ).toThrow(/instant/);
    expect(() => pool.to(Number.NaN, 1, () => {}, { duration: 1 })).toThrow(/from/);
    expect(() =>
      pool.color([0, 0, 0, 0], [255, 255, 255, 1], () => {}, {
        duration: 1,
        out: new Float32Array(2),
      }),
    ).toThrow(/4 elements/);
    expect(() => pool.timeline([{ kind: "call", call: () => {}, at: Number.NaN }])).toThrow(/at/);
    expect(() =>
      pool.timeline([
        {
          kind: "spring",
          from: 0,
          to: 1,
          onUpdate: () => {},
          spring: { frequency: 2, damping: 0 },
        },
      ]),
    ).toThrow(/damping > 0/);
    expect(() =>
      pool.timeline([
        {
          from: 0,
          to: 1,
          onUpdate: () => {},
          duration: 1,
          speed: Number.MIN_VALUE,
        },
      ]),
    ).toThrow(/finite/);
    expect(() =>
      pool.timeline([
        {
          from: 0,
          to: 1,
          onUpdate: () => {},
          duration: 1e308,
          repeat: 10,
        },
      ]),
    ).toThrow(/finite/);
    expect(() =>
      pool.timeline([
        { from: 0, to: 1, onUpdate: () => {}, duration: 1, at: Number.MAX_VALUE },
        { kind: "call", call: () => {}, at: "+1.7976931348623157e+308" },
      ]),
    ).toThrow(/finite/);
    expect(() =>
      pool.timeline([
        { kind: "call", call: () => {}, at: Number.MAX_VALUE },
        {
          kind: "stagger",
          at: "with",
          stagger: Number.MAX_VALUE,
          steps: [
            { kind: "call", call: () => {} },
            { kind: "call", call: () => {} },
          ],
        },
      ]),
    ).toThrow(/finite/);
  });

  test("timeline call cue control changes take effect for subsequent steps", async () => {
    const pool = createMotionPool();
    const fired: number[] = [];
    let tl!: MotionHandle;
    tl = pool.timeline([
      {
        kind: "call",
        call: () => {
          fired.push(0.1);
          tl.pause();
        },
        at: 0.1,
      },
      { kind: "call", call: () => fired.push(0.3), at: 0.3 },
      { kind: "call", call: () => fired.push(0.5), at: 0.5 },
    ]);

    pool.step(0.4);
    expect(fired).toEqual([0.1]);
    expect(tl.isActive()).toBe(true);

    tl.resume();
    pool.step(0.2);
    expect(fired).toEqual([0.1, 0.3]);

    pool.step(0.2);
    expect(fired).toEqual([0.1, 0.3, 0.5]);
    expect(tl.isActive()).toBe(false);
    expect(await tl.finished).toBe(true);

    // reverse() inside a call cue reverses subsequent steps back toward 0.
    let val = 0;
    let tlRev!: MotionHandle;
    tlRev = pool.timeline([
      { from: 0, to: 100, onUpdate: (v) => (val = v), duration: 1 },
      { kind: "call", call: () => tlRev.reverse(), at: 0.5 },
    ]);
    pool.step(0.8);
    expect(val).toBeCloseTo(50, 6);
    pool.step(0.25);
    expect(val).toBeCloseTo(25, 6);
    pool.step(0.25);
    expect(val).toBeCloseTo(0, 6);
    expect(tlRev.isActive()).toBe(false);
    expect(await tlRev.finished).toBe(true);

    // Multiple call cues at at: 0 fire in order under both step() and finish().
    const stepZeroCalls: number[] = [];
    const tlZeroStep = pool.timeline([
      { kind: "call", call: () => stepZeroCalls.push(1), at: 0 },
      { kind: "call", call: () => stepZeroCalls.push(2), at: 0 },
    ]);
    pool.step(0.5);
    expect(stepZeroCalls).toEqual([1, 2]);
    expect(tlZeroStep.isActive()).toBe(false);

    const finishZeroCalls: number[] = [];
    const tlZeroFinish = pool.timeline([
      { kind: "call", call: () => finishZeroCalls.push(1), at: 0 },
      { kind: "call", call: () => finishZeroCalls.push(2), at: 0 },
    ]);
    tlZeroFinish.finish();
    expect(finishZeroCalls).toEqual([1, 2]);
    expect(tlZeroFinish.isActive()).toBe(false);

    // pause() and reverse() inside timeline onUpdate commit playhead at the sampled timestamp.
    const pausedVals: number[] = [];
    let didPause = false;
    let tlPauseUpdate!: MotionHandle;
    tlPauseUpdate = pool.timeline([
      {
        from: 0,
        to: 100,
        onUpdate: (v) => {
          pausedVals.push(v);
          if (!didPause && v >= 60) {
            didPause = true;
            tlPauseUpdate.pause();
          }
        },
        duration: 1,
      },
    ]);
    pool.step(0.6);
    tlPauseUpdate.resume();
    pool.step(0.1);
    expect(pausedVals.map((v) => Math.round(v))).toEqual([60, 70]);
    tlPauseUpdate.stop();

    const revVals: number[] = [];
    let didReverse = false;
    let tlRevUpdate!: MotionHandle;
    tlRevUpdate = pool.timeline([
      {
        from: 0,
        to: 100,
        onUpdate: (v) => {
          revVals.push(v);
          if (!didReverse && v >= 60) {
            didReverse = true;
            tlRevUpdate.reverse();
          }
        },
        duration: 1,
      },
    ]);
    pool.step(0.6);
    expect(tlRevUpdate.isActive()).toBe(true);
    pool.step(0.1);
    expect(revVals.map((v) => Math.round(v))).toEqual([60, 50]);
    expect(tlRevUpdate.isActive()).toBe(true);
    tlRevUpdate.stop();
  });

  test("throwing terminal onUpdate frees slot and resets stepping guard for subsequent steps", () => {
    const pool = createMotionPool();
    const h = pool.to(
      0,
      1,
      (v) => {
        if (v === 1) throw new Error("boom");
      },
      { duration: 0.2 },
    );
    expect(() => pool.step(0.2)).toThrow("boom");
    expect(pool.activeCount).toBe(0);
    expect(h.isActive()).toBe(false);

    let ok = 0;
    pool.to(0, 10, (v) => (ok = v), { duration: 1 });
    pool.step(0.1);
    expect(ok).toBeCloseTo(1, 6);
  });

  test("timeline sampling is direction-independent across gaps and overlaps on one setter", () => {
    const pool = createMotionPool();

    // Gap probe: [0, 1] (0->10) + [2, 3] (100->200)
    let gapVal = -1;
    const tlGap = pool.timeline([
      { from: 0, to: 10, onUpdate: (v) => (gapVal = v), duration: 1, at: 0 },
      { from: 100, to: 200, onUpdate: (v) => (gapVal = v), duration: 1, at: 2 },
    ]);
    tlGap.seek(1.5);
    expect(gapVal).toBeCloseTo(10, 10);
    tlGap.seek(2.5);
    expect(gapVal).toBeCloseTo(150, 10);
    tlGap.seek(1.5);
    expect(gapVal).toBeCloseTo(10, 10);
    tlGap.stop();

    // Overlap probe: [0, 2] (0->10) + [0.5, 1.0] (100->200)
    let overlapVal = -1;
    const tlOverlap = pool.timeline([
      { from: 0, to: 10, onUpdate: (v) => (overlapVal = v), duration: 2, at: 0 },
      { from: 100, to: 200, onUpdate: (v) => (overlapVal = v), duration: 0.5, at: 0.5 },
    ]);
    tlOverlap.seek(0.6);
    expect(overlapVal).toBeCloseTo(120, 10);
    tlOverlap.seek(1.5);
    expect(overlapVal).toBeCloseTo(7.5, 10);
    tlOverlap.seek(0.6);
    expect(overlapVal).toBeCloseTo(120, 10);
    tlOverlap.seek(2.5);
    expect(overlapVal).toBeCloseTo(10, 10);
    tlOverlap.seek(1.5);
    expect(overlapVal).toBeCloseTo(7.5, 10);
    tlOverlap.seek(0.6);
    expect(overlapVal).toBeCloseTo(120, 10);
    tlOverlap.stop();

    // Enclosed cue probe: [0, 1.0] (0->10) finishes after [0.2, 0.5] (100->200)
    let enclosedVal = -1;
    const tlEnclosed = pool.timeline([
      { from: 0, to: 10, onUpdate: (v) => (enclosedVal = v), duration: 1, at: 0 },
      { from: 100, to: 200, onUpdate: (v) => (enclosedVal = v), duration: 0.3, at: 0.2 },
    ]);
    tlEnclosed.seek(0.3);
    expect(enclosedVal).toBeCloseTo(133.3333333333, 8);
    tlEnclosed.seek(1.5);
    expect(enclosedVal).toBeCloseTo(10, 10);
    tlEnclosed.seek(0.3);
    expect(enclosedVal).toBeCloseTo(133.3333333333, 8);
    tlEnclosed.stop();
  });

  test("fixed-duration and zero-duration springs agree across standalone step(), seek(), and timelines", async () => {
    const pool = createMotionPool();

    let vStandaloneZero = -1;
    const hZero = pool.spring(0, 1, (v) => (vStandaloneZero = v), {
      frequency: 1,
      damping: 1,
      duration: 0,
      delay: 1,
    });
    pool.step(1);
    expect(vStandaloneZero).toBe(1);
    expect(hZero.isActive()).toBe(false);
    expect(await hZero.finished).toBe(true);

    let vTimelineZero = -1;
    const tlZero = pool.timeline([
      {
        kind: "spring",
        from: 0,
        to: 1,
        onUpdate: (v) => (vTimelineZero = v),
        spring: { frequency: 1, damping: 1 },
        duration: 0,
        delay: 1,
      },
    ]);
    pool.step(1);
    expect(vTimelineZero).toBe(1);
    expect(tlZero.isActive()).toBe(false);
    expect(await tlZero.finished).toBe(true);

    // Seek to exact fixed duration emits exact `to` without settling handle.
    let vSeekEnd = -1;
    const hFixed = pool.spring(0, 1, (v) => (vSeekEnd = v), {
      frequency: 1,
      damping: 1,
      duration: 1,
    });
    hFixed.seek(1);
    expect(vSeekEnd).toBe(1);
    expect(hFixed.isActive()).toBe(true);
    hFixed.stop();

    // Decimal delay + duration matches exact endpoint without subtraction drift (0.9 - 0.8 < 0.1).
    let vDecimalStep = -1;
    const hDecStep = pool.spring(0, 1, (v) => (vDecimalStep = v), {
      frequency: 1,
      damping: 1,
      delay: 0.8,
      duration: 0.1,
    });
    pool.step(0.9);
    expect(vDecimalStep).toBe(1);
    expect(hDecStep.velocity).toBe(0);
    expect(hDecStep.isActive()).toBe(false);
    expect(await hDecStep.finished).toBe(true);

    let vDecimalSeek = -1;
    const hDecSeek = pool.spring(0, 1, (v) => (vDecimalSeek = v), {
      frequency: 1,
      damping: 1,
      delay: 0.8,
      duration: 0.1,
    });
    hDecSeek.seek(0.9);
    expect(vDecimalSeek).toBe(1);
    expect(hDecSeek.velocity).toBe(0);
    expect(hDecSeek.isActive()).toBe(true);
    hDecSeek.stop();

    let vDecimalTl = -1;
    const tlDec = pool.timeline([
      {
        kind: "spring",
        from: 0,
        to: 1,
        onUpdate: (v) => (vDecimalTl = v),
        spring: { frequency: 1, damping: 1 },
        delay: 0.8,
        duration: 0.1,
      },
    ]);
    pool.step(0.9);
    expect(vDecimalTl).toBe(1);
    expect(tlDec.isActive()).toBe(false);
    expect(await tlDec.finished).toBe(true);
  });

  test("presentationTweensPlugin advances on realDt at FRAME_ORDER.draw - 2 without affecting ECS stateHash", async () => {
    let observedInDrawMinus1 = -1;
    let hudAlpha = 0;
    const app = buildTestApp(
      createApp({ stepRate: 60, rollback: true, deterministic: true })
        .use(transformPlugin)
        .use(tweenPlugin({ targets: [Transform2D] }))
        .use(presentationTweensPlugin())
        .use({
          name: "probe-order",
          build(b) {
            b.presentationFrame(
              "probe.ui",
              () => () => {
                observedInDrawMinus1 = hudAlpha;
              },
              FRAME_ORDER.draw - 1,
            );
          },
        }),
    );
    const e = app.world.spawn();
    addTransform(app.world, e);
    tween(app, e, Transform2D, "x", { to: 60, duration: 1 });

    const baselineSnap = app.world.snapshot();
    const pool = app.get(PresentationTweens);
    const hudHandle = pool.to(0, 1, (v) => (hudAlpha = v), { duration: 0.5, ease: "linear" });

    // Even while simulation is paused (`app.time.hold(0)`), presentationTweensPlugin advances on realDt before FRAME_ORDER.draw - 1.
    const hold = app.time.hold(0);
    app.frame(0.25);
    expect(hudAlpha).toBeCloseTo(0.5, 6);
    expect(observedInDrawMinus1).toBeCloseTo(0.5, 6);
    expect(app.world.getField(e, Transform2D, "x")).toBe(0);
    hold.release();

    // Deterministic world snapshot/hash is untouched by presentation tweens.
    const appClean = buildTestApp(
      createApp({ stepRate: 60, rollback: true, deterministic: true })
        .use(transformPlugin)
        .use(tweenPlugin({ targets: [Transform2D] })),
    );
    const e2 = appClean.world.spawn();
    addTransform(appClean.world, e2);
    tween(appClean, e2, Transform2D, "x", { to: 60, duration: 1 });
    expect(app.world.stateHash()).toBe(appClean.world.stateHash());

    app.world.restore(baselineSnap);
    app.frame(0.25);
    expect(hudAlpha).toBeCloseTo(1, 6);
    expect(hudHandle.isActive()).toBe(false);
    expect(await hudHandle.finished).toBe(true);
  });
});
