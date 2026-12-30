import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { defineComponent, f64 } from "@takten/ecs";
import {
  button,
  defineActions,
  inputPlugin,
  inputResource,
  playerInput,
  readInput,
  writePointer3DSample,
} from "@takten/input";
import { Platform } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { recordingFromBytes } from "@takten/replay";
import { SCENE_DATA_VERSION } from "@takten/scene/runtime";
import { Effect, Scope } from "effect";

import { encodePlayInput } from "./playedGame";
import { hotReplay } from "./runtime/hotReload";
import { play } from "./runtime/play";
import { openRun } from "./runtime/gameRun";
import type { GameModule } from "./runtime/createGameApp";

const AimLog = defineComponent("AimLog", { x0: f64(0), x1: f64(0) });

const actions = defineActions(
  { fire: button({ keys: ["Space"] }) },
  {
    players: 2,
    worldPointer3D: {
      mode: "plane",
      plane: { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
    },
  },
);

const gameModule: GameModule = {
  inputs: [inputResource(actions)],
  configure(options) {
    return Effect.gen(function* () {
      const platform = yield* Platform;
      return createApp({ deterministic: true, rollback: true, ...options })
        .use(inputPlugin(actions, platform.input))
        .use({
          name: "aim-log",
          build(b) {
            b.component(AimLog);
            b.system("update", "aim.log", (app) => {
              const r0 = readInput(app, actions, 0);
              const r1 = readInput(app, actions, 1);
              const q = app.world.query(AimLog);
              const p0 = { x: 0, y: 0, z: 0 };
              const p1 = { x: 0, y: 0, z: 0 };
              return () => {
                q.each((_, log) => {
                  if (r0.pointer.point3D(p0)) log.x0 = p0.x;
                  if (r1.pointer.point3D(p1)) log.x1 = p1.x;
                });
              };
            });
          },
        });
    });
  },
};

const start = {
  documents: {
    "main.scene": {
      file: "main.scene",
      formatVersion: SCENE_DATA_VERSION,
      fields: {},
      entities: [],
      ui: [],
    },
  },
  names: {},
  startScene: "main.scene",
} as const;

test("GameRun.injectInputBlocks validates all seats atomically before publishing and records valid v5 blocks through the normal capture boundary", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        const platform = headlessForTests({ viewport: { width: 800, height: 600 } }, scope);
        const run = yield* openRun(
          gameModule,
          platform,
          start,
          { contentHash: "c", codeHash: "k" },
          { seed: 9, record: true },
        );
        const id = run.app.world.spawn();
        run.app.world.add(id, AimLog);

        const stride = actions.layout.stride;
        const off = actions.layout.worldPointer3D;
        const valid0 = new Uint8Array(stride);
        writePointer3DSample(valid0, new DataView(valid0.buffer), off, "plane", {
          kind: "point",
          position: { x: 7.5, y: 0, z: 1.25 },
        });
        const valid1 = new Uint8Array(stride);
        writePointer3DSample(valid1, new DataView(valid1.buffer), off, "plane", {
          kind: "point",
          position: { x: -4.25, y: 0, z: 3 },
        });

        const layout = actions.layout.signature;
        const first = { seat: 0, bytes: valid0, layout };
        expect(() => run.injectInputBlocks([first, first])).toThrow(/duplicate/i);
        expect(() => run.injectInputBlocks([first, first, first])).toThrow(/count|many/i);
        expect(() =>
          run.injectInputBlocks([{ ...first, layout: undefined as unknown as string }]),
        ).toThrow(/layout/i);
        expect(() => run.injectInputBlocks([{ ...first, bytes: "A".repeat(10000) }])).toThrow(
          /length/i,
        );
        const hold = run.app.time.hold(0);
        const before = run.stateHash;
        run.injectInputBlocks([first]);
        expect(run.stateHash).toBe(before);
        expect(run.stepIndex).toBe(0);
        hold.release();

        // Malformed second block (nonzero padding byte) MUST reject BEFORE seat 0 is mutated!
        const bad1 = valid1.slice();
        bad1[actions.layout.worldPointer3D + 1] = 1;
        const seat0Before = playerInput(run.app, actions, 0).slice();
        expect(() =>
          run.injectInputBlocks(
            [
              { seat: 0, bytes: valid0, layout: actions.layout.signature },
              { seat: 1, bytes: bad1, layout: actions.layout.signature },
            ],
            "step",
          ),
        ).toThrow(/malformed|invalid/i);
        expect(playerInput(run.app, actions, 0)).toEqual(seat0Before);
        expect(run.stepIndex).toBe(0);

        // Wrong layout signature MUST also reject atomically!
        expect(() =>
          run.injectInputBlocks([{ seat: 0, bytes: valid0, layout: "wrong-signature" }], "step"),
        ).toThrow(/layout/i);
        expect(run.stepIndex).toBe(0);

        // Valid injection flows through normal capture boundary and updates both seats!
        run.injectInputBlocks(
          [
            { seat: 0, bytes: valid0, layout: actions.layout.signature },
            { seat: 1, bytes: valid1, layout: actions.layout.signature },
          ],
          "step",
        );
        expect(run.stepIndex).toBe(1);
        expect(run.app.world.get(id, AimLog)).toEqual({ x0: 7.5, x1: -4.25 });

        // Captured bytes in recording match the injected per-seat blocks!
        const rec = recordingFromBytes(run.recording());
        expect(rec.steps).toHaveLength(1);
        const damaged = rec.steps[0]!.input.slice();
        damaged[off + 1] = 1;
        const recordedHash = run.stateHash;
        expect(() =>
          hotReplay({ ...rec, steps: [{ input: damaged, hash: 0 }] }, run.app, {
            inputs: gameModule.inputs,
            contentHash: "c",
            codeHash: "k",
          }),
        ).toThrow(/invalid input/);
        expect(run.stateHash).toBe(recordedHash);
        expect(rec.steps[0]!.input.subarray(0, stride)).toEqual(valid0);
        expect(rec.steps[0]!.input.subarray(stride, stride * 2)).toEqual(valid1);
        run.hold("fire");
        run.step();
        const seat0 = readInput(run.app, actions, 0);
        expect(seat0.justPressed("fire")).toBe(true);
        run.injectInputBlocks([{ seat: 1, layout, bytes: valid1 }], "step");
        expect(seat0.justPressed("fire")).toBe(false);
        expect(seat0.pressed("fire")).toBe(true);
        expect(stride).toBe(36);
        run.injectInputBlocks([{ seat: 1, layout, bytes: "A".repeat(48) }]);
        expect(playerInput(run.app, actions, 1)).toEqual(new Uint8Array(stride));
      }),
    ),
  );
});

test("enginePlay validates the complete call before advancing or emitting actions", async () => {
  const saved = { ...console };
  const globals = globalThis as typeof globalThis & {
    enginePlay?: (name: string, args: unknown[]) => Promise<string>;
  };
  const prior = globals.enginePlay;
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const platform = headlessForTests({}, yield* Scope.Scope);
          let viewportOfInput: (() => ReturnType<typeof platform.getViewport>) | undefined;
          const capture: GameModule = {
            ...gameModule,
            configure(options, launch) {
              return Effect.gen(function* () {
                const owner = yield* Platform;
                viewportOfInput = () => owner.input.getViewport();
                return yield* gameModule.configure(options, launch);
              });
            },
          };
          yield* play(capture, start, { contentHash: "c", codeHash: "k" }, 9).pipe(
            Effect.provideService(Platform, platform),
          );
          platform.setViewport({ width: 412, height: 736, devicePixelRatio: 2 });
          expect(viewportOfInput!()).toBe(platform.getViewport());
          const frames = async (input: unknown, n: number) =>
            JSON.parse(await globals.enginePlay!("frames", [input, n]));
          const inputBlocks = [
            {
              seat: 1,
              layout: actions.layout.signature,
              bytes: "00".repeat(actions.layout.stride),
            },
          ];
          const before = yield* Effect.promise(() => frames({}, 0));
          expect(before.value.step).toBe(0);
          expect((yield* Effect.promise(() => frames({ inputBlocks }, 0))).value.hash).toBe(
            before.value.hash,
          );
          expect(
            (yield* Effect.promise(() =>
              frames({ inputBlocks, actions: { fire: true, missing: true } }, 1),
            )).error,
          ).toContain("missing");
          const invalid = yield* Effect.promise(() =>
            frames(
              { inputBlocks, actions: { fire: true }, pointer: [{ type: "click", x: NaN, y: 20 }] },
              1,
            ),
          );
          expect(invalid.error).toContain("invalid");
          expect((yield* Effect.promise(() => frames({}, 0))).value.step).toBe(0);
          const encoded = encodePlayInput({
            inputBlocks: [
              {
                seat: 1,
                layout: actions.layout.signature,
                bytes: new Uint8Array(actions.layout.stride),
              },
            ],
          });
          const result = yield* Effect.promise(() =>
            frames(JSON.parse(JSON.stringify(encoded)), 1),
          );
          expect(result.value.step).toBe(1);
        }),
      ),
    );
  } finally {
    Object.assign(console, saved);
    if (prior) globals.enginePlay = prior;
    else delete globals.enginePlay;
  }
});
