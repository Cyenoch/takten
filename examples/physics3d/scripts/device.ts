import type { AppOptions } from "@takten/core";
import { hashString } from "@takten/math";
import { Physics3D } from "@takten/physics3d";
import { Platform } from "@takten/platform";
import {
  base64ToBytes,
  layoutHash,
  recordingFromBytes,
  replayPlugin,
  suspendInputHooks,
  writeInputs,
} from "@takten/replay";
import { Effect } from "effect";
import { Delivery } from "../src/harbor";
import { configure as play, inputs } from "../src/main";
import { part } from "../src/rules";
import { recordContacts } from "./events";

// The mini-game host owns the frame loop. Feed the recording through that loop
// so startup, rendering and the first solver step all use the released paths.
export function deviceReplay(
  data: string,
  expectedEvents: readonly [step: number, line: string][],
) {
  const recording = recordingFromBytes(base64ToBytes(data));
  const { seed, stepRate, steps } = recording;
  return Effect.fn("Sunshift.deviceReplay")(function* (
    options: AppOptions,
    start: import("@takten/build/runtime").GameStart,
  ) {
    const { clock, name } = yield* Platform;
    const started = clock.now();
    const builder = yield* play({ ...options, seed, stepRate }, start);
    return builder.use(replayPlugin).beforeStep("sunshift.replay", (app) => {
      const { world } = app;
      const physics = app.get(Physics3D);
      const events: string[] = [];
      const initialPairs: { a: number; b: number }[] = [];
      const stopContacts = recordContacts(app, (line, event) => {
        events.push(line);
        if (app.stepIndex === 0 && event.kind === "contactBegin")
          initialPairs.push({ a: event.a, b: event.b });
      });
      const resume = suspendInputHooks(app);
      const checkpoints: {
        step: number;
        hash: number;
        events: number;
        digest: number;
        elapsedMs: number;
      }[] = [];
      const run = { target: name, build: import.meta.env.BUILD_ID, checkpoints };
      let checked = 0;
      const fail = (step: number, message: string): never => {
        Object.assign(globalThis, { sunshiftReport: { ...run, status: "failed", step, message } });
        throw new Error(`Sunshift step ${step}: ${message}`);
      };
      const stop = app.onAfterStep(() => {
        const step = app.stepIndex;
        const checkpoint = step === 1 || step === 26 || step === steps.length;
        const elapsedMs = checkpoint ? clock.now() - started : 0;
        const hash = world.stateHash();
        const expected = steps[step - 1]!.hash;
        if (physics.stepIndex !== step || hash !== expected)
          fail(step, `physics ${physics.stepIndex}, expected hash ${expected}, got ${hash}`);
        // The World hash excludes the event queue. Check omissions on the exact
        // boundary even if another event will never arrive.
        while (checked < events.length || expectedEvents[checked]?.[0] === step) {
          const wanted = expectedEvents[checked];
          const actual = events[checked];
          if (wanted?.[0] !== step || wanted[1] !== actual)
            fail(
              step,
              `event ${checked + 1}, expected ${wanted?.[1] ?? "none"}, got ${actual ?? "none"}`,
            );
          checked++;
        }
        if (!checkpoint) return;
        const digest = hashString(events.join("\n"));
        const phase = world.getField(part(world, "courier"), Delivery, "phase");
        const result = { step, hash, events: events.length, digest, elapsedMs };
        checkpoints.push(result);
        if (step === 1) {
          const lift = part(world, "lift");
          for (const side of ["ramp", "roof"]) {
            const neighbor = part(world, side);
            if (
              !initialPairs.some(
                ({ a, b }) => a === Math.min(lift, neighbor) && b === Math.max(lift, neighbor),
              )
            )
              fail(step, "expected the lift to contact the " + side + " on the first step");
          }
        }
        const done = step === steps.length;
        if (done) {
          if (checked !== expectedEvents.length || phase !== "lit")
            fail(step, `finished in ${phase} with ${checked} of ${expectedEvents.length} events`);
          stopContacts();
          stop();
          resume();
        }
        Object.assign(globalThis, {
          sunshiftReport: {
            ...run,
            ...result,
            phase,
            firstPair: initialPairs[0],
            status: done ? "verified" : "running",
          },
        });
      });
      return () => {
        const step = app.stepIndex;
        if (
          step === 0 &&
          (layoutHash(app) !== recording.layoutHash || world.stateHash() !== recording.initialHash)
        )
          fail(step, "initial state differs from the Sunshift recording");
        const frame = steps[step];
        if (frame) writeInputs(world, inputs, frame.input);
      };
    });
  });
}
