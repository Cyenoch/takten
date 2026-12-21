import { describe, expect, test } from "bun:test";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import type { EntityId } from "@takten/ecs";
import {
  BodyType,
  box,
  circle,
  Collider2D,
  Physics2D,
  physics2dPlugin,
  RigidBody2D,
  Velocity2D,
} from "@takten/physics2d";
import { headlessPlatform } from "@takten/platform/headless";
import { workersPlatform } from "@takten/platform/workers";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { backendOn, box2dPhysics2d, IMPORTS } from "./index";

const BOX2D_WASM_URL = new URL("../box2d.wasm", import.meta.url);
const BOX2D_WASM_BYTES = new Uint8Array(await Bun.file(BOX2D_WASM_URL).arrayBuffer());
const PRECOMPILED_BOX2D = new WebAssembly.Module(BOX2D_WASM_BYTES);

async function withWorkerdWasmGuard<T>(
  fn: (stats: { readonly dynamicCompileCalls: () => number }) => Promise<T>,
): Promise<T> {
  const originalCompile = WebAssembly.compile;
  const originalCompileStreaming = WebAssembly.compileStreaming;
  const originalInstantiate = WebAssembly.instantiate;
  const originalInstantiateStreaming = WebAssembly.instantiateStreaming;
  let dynamicCompileCalls = 0;

  const disallow = (): never => {
    dynamicCompileCalls += 1;
    throw new WebAssembly.CompileError("Wasm code generation disallowed by embedder");
  };

  WebAssembly.compile = (() => disallow()) as typeof WebAssembly.compile;
  WebAssembly.compileStreaming = (() => disallow()) as typeof WebAssembly.compileStreaming;
  WebAssembly.instantiateStreaming = (() => disallow()) as typeof WebAssembly.instantiateStreaming;
  WebAssembly.instantiate = ((
    source: BufferSource | WebAssembly.Module,
    imports?: WebAssembly.Imports,
  ) => {
    if (source instanceof WebAssembly.Module) {
      return imports === undefined
        ? originalInstantiate.call(WebAssembly, source)
        : originalInstantiate.call(WebAssembly, source, imports);
    }
    return disallow();
  }) as typeof WebAssembly.instantiate;

  try {
    return await fn({ dynamicCompileCalls: () => dynamicCompileCalls });
  } finally {
    WebAssembly.compile = originalCompile;
    WebAssembly.compileStreaming = originalCompileStreaming;
    WebAssembly.instantiate = originalInstantiate;
    WebAssembly.instantiateStreaming = originalInstantiateStreaming;
  }
}

interface SimulationDigest {
  readonly hashes: Readonly<Record<number, number>>;
  readonly rayHits: number;
}

/**
 * Spawns a deterministic arena (static floor + side walls + 16 falling/colliding dynamic bodies)
 * and steps 600 ticks with periodic seeded velocity impulses and raycast queries.
 */
function populateAndRunSimulation(
  app: App,
  totalSteps: number,
  extraImpulseX = 0,
): SimulationDigest {
  const { world } = app;
  const physics = app.get(Physics2D);

  // Static floor and retaining walls.
  const floor = world.spawn();
  addTransform(world, floor, { x: 0, y: 400 });
  world.add(floor, RigidBody2D, { type: BodyType.Static });
  world.add(floor, Velocity2D);
  world.add(floor, Collider2D, { ...box(600, 20), friction: 0.5, restitution: 0.25 });

  for (const wallX of [-290, 290] as const) {
    const wall = world.spawn();
    addTransform(world, wall, { x: wallX, y: 180 });
    world.add(wall, RigidBody2D, { type: BodyType.Static });
    world.add(wall, Velocity2D);
    world.add(wall, Collider2D, { ...box(16, 240), friction: 0.4, restitution: 0.3 });
  }

  // Dynamic boxes and circles dropped in staggered rows so they collide and stack.
  const bodies: EntityId[] = [];
  for (let i = 0; i < 16; i++) {
    const entity = world.spawn();
    const col = i % 4;
    const row = Math.floor(i / 4);
    const jitterX = (world.rng.nextFloat() - 0.5) * 18;
    const vx = (world.rng.nextFloat() - 0.5) * 90 + extraImpulseX;
    addTransform(world, entity, {
      x: -105 + col * 70 + jitterX,
      y: 40 + row * 48,
      rotation: (i % 3) * 0.15,
    });
    world.add(entity, RigidBody2D, { type: BodyType.Dynamic, mass: 1 + (i % 3) * 0.5 });
    world.add(entity, Velocity2D, { vx, vy: 0, angular: (i % 2 === 0 ? 1 : -1) * 0.4 });
    world.add(entity, Collider2D, {
      ...(i % 2 === 0 ? box(18, 18) : circle(16)),
      friction: 0.4,
      restitution: 0.35,
    });
    bodies.push(entity);
  }

  const checkpoints = new Set([1, 150, 300, totalSteps]);
  const hashes: Record<number, number> = {};
  let rayHits = 0;

  for (let step = 1; step <= totalSteps; step++) {
    if (step % 120 === 0) {
      const target = bodies[step % bodies.length]!;
      const kickX = (world.rng.nextFloat() - 0.5) * 160 + extraImpulseX;
      physics.applyImpulse(target, kickX, -140);
    }
    app.step();
    if (step % 30 === 0) {
      const hit = physics.raycast(-260, 378, 260, 378);
      if (hit) rayHits += 1;
    }
    if (checkpoints.has(step)) {
      hashes[step] = world.stateHash();
    }
  }

  return { hashes, rayHits };
}

describe("Box2D 3.2 on Cloudflare Workers (precompiled WebAssembly.Module)", () => {
  test("600-step simulation on workersPlatform matches Bun headless bit-for-bit with dynamic WASM disabled", async () => {
    const TOTAL_STEPS = 600;
    const SEED = 0x51a7_2026;

    // 1. Reference run: standard Bun headlessPlatform with file-backed box2d.wasm.
    const headlessDigest = await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp({ stepRate: 60, seed: SEED })
            .use(transformPlugin)
            .use(physics2dPlugin({ backend: box2dPhysics2d(), settings: { gravityY: 600 } })),
        );
        return populateAndRunSimulation(app, TOTAL_STEPS);
      }),
      headlessPlatform({
        readFile: async () => BOX2D_WASM_BYTES.slice(),
      }),
    );

    // 2. Workers run A: workersPlatform with precompiled wasmModules registry + default box2dPhysics2d().
    // 3. Workers run B: workersPlatform with direct precompiled WebAssembly.Module passed to box2dPhysics2d({ wasm }).
    await withWorkerdWasmGuard(async ({ dynamicCompileCalls }) => {
      const workersRegistryDigest = await runTest(
        Effect.gen(function* () {
          const app = yield* buildApp(
            createApp({ stepRate: 60, seed: SEED })
              .use(transformPlugin)
              .use(physics2dPlugin({ backend: box2dPhysics2d(), settings: { gravityY: 600 } })),
          );
          return populateAndRunSimulation(app, TOTAL_STEPS);
        }),
        workersPlatform({
          wasmModules: { "wasm/box2d.wasm": PRECOMPILED_BOX2D },
        }),
      );

      const workersDirectDigest = await runTest(
        Effect.gen(function* () {
          const app = yield* buildApp(
            createApp({ stepRate: 60, seed: SEED })
              .use(transformPlugin)
              .use(
                physics2dPlugin({
                  backend: box2dPhysics2d({ wasm: PRECOMPILED_BOX2D }),
                  settings: { gravityY: 600 },
                }),
              ),
          );
          return populateAndRunSimulation(app, TOTAL_STEPS);
        }),
        workersPlatform(),
      );

      expect(dynamicCompileCalls()).toBe(0);
      expect(headlessDigest.rayHits).toBeGreaterThan(0);
      expect(workersRegistryDigest).toEqual(headlessDigest);
      expect(workersDirectDigest).toEqual(headlessDigest);
    });
  });

  test("concurrent Apps on workersPlatform maintain strict per-App Box2D WASM instance isolation", async () => {
    const SEED = 9001;

    await withWorkerdWasmGuard(async ({ dynamicCompileCalls }) => {
      await runTest(
        Effect.gen(function* () {
          // Build two Apps concurrently within the same workersPlatform layer.
          const appA = yield* buildApp(
            createApp({ stepRate: 60, seed: SEED })
              .use(transformPlugin)
              .use(physics2dPlugin({ backend: box2dPhysics2d(), settings: { gravityY: 600 } })),
          );
          const appB = yield* buildApp(
            createApp({ stepRate: 60, seed: SEED })
              .use(transformPlugin)
              .use(
                physics2dPlugin({
                  backend: box2dPhysics2d({ wasm: PRECOMPILED_BOX2D }),
                  settings: { gravityY: 600 },
                }),
              ),
          );

          // Step App A with an extra impulse, then step App B cleanly without extra impulse.
          const digestA = populateAndRunSimulation(appA, 180, 120);
          const digestB = populateAndRunSimulation(appB, 180, 0);

          // Build a fresh third App matching App B's exact inputs to prove App A did not leak state into App B.
          const referenceB = yield* buildApp(
            createApp({ stepRate: 60, seed: SEED })
              .use(transformPlugin)
              .use(
                physics2dPlugin({
                  backend: box2dPhysics2d({ wasm: PRECOMPILED_BOX2D }),
                  settings: { gravityY: 600 },
                }),
              ),
          );
          const refDigestB = populateAndRunSimulation(referenceB, 180, 0);

          expect(digestA.hashes[180]).not.toBe(digestB.hashes[180]);
          expect(digestB).toEqual(refDigestB);
          expect(dynamicCompileCalls()).toBe(0);
        }),
        workersPlatform({
          wasmModules: { "wasm/box2d.wasm": PRECOMPILED_BOX2D },
        }),
      );
    });
  });

  test("exports backendOn and IMPORTS cleanly for manual precompiled instantiation", async () => {
    await withWorkerdWasmGuard(async ({ dynamicCompileCalls }) => {
      const instance = await WebAssembly.instantiate(PRECOMPILED_BOX2D, IMPORTS);
      const digest = await runTest(
        Effect.gen(function* () {
          const app = yield* buildApp(
            createApp({ stepRate: 60, seed: 42 })
              .use(transformPlugin)
              .use(physics2dPlugin({ backend: backendOn(instance), settings: { gravityY: 600 } })),
          );
          return populateAndRunSimulation(app, 120);
        }),
      );
      expect(digest.hashes[120]).toBeNumber();
      expect(dynamicCompileCalls()).toBe(0);
    });
  });
});
