import { buildApp, createApp } from "@takten/core";
import {
  Collider3D,
  Physics3D,
  RigidBody3D,
  geometryCatalog3D,
  physics3dPlugin,
  type GeometryInput3D,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { rapierPhysics3d } from "../src/index";
import { Native } from "../src/native";

function machine(shape?: GeometryInput3D, imageBytes = 1048576) {
  const geometry = geometryCatalog3D(shape ? [shape] : []);
  return buildApp(
    createApp({ maxEntities: 16, deterministic: true, rollback: true })
      .use(transformPlugin)
      .use(physics3dPlugin({ backend: rapierPhysics3d({ imageBytes }), geometry })),
  );
}

const lifetime = Effect.gen(function* () {
  const machines = yield* Effect.all([machine(), machine()]);
  const scenes = machines.map((app) => {
    const { world } = app;
    for (let i = 0; i < 4; i++) {
      const id = world.spawn();
      addTransform3D(world, id, { y: i });
      world.add(id, RigidBody3D, { type: i === 0 ? "fixed" : "dynamic" });
      world.add(id, Collider3D);
    }
    app.stepN(120);
    return { world, physics: app.get(Physics3D), saved: world.snapshot() };
  });
  const baseline = Native.liveResources;
  const batches = [];
  for (let batch = 0; batch < 3; batch++) {
    for (let i = 0; i < 4000; i++) {
      const { world, physics, saved } = scenes[i % 2]!;
      world.restore(saved);
      if (
        physics.ray({ x: 0, y: 5, z: 0 }, { x: 0, y: -1, z: 0 }, 10).length !== 4 ||
        physics.pairs().length !== 3
      )
        throw new Error("restored scene is incomplete");
      if (Native.liveResources !== baseline) throw new Error("native ownership changed");
    }
    batches.push({
      restores: (batch + 1) * 4000,
      live: Native.liveResources,
      pages: scenes[0]!.physics.stats().wasmBytes / 65536,
    });
  }
  if (batches[1]!.pages !== batches[2]!.pages) throw new Error("WASM memory kept growing");
  return batches;
});

function grid(kind: "trimesh" | "heightfield"): GeometryInput3D {
  const cells = 128,
    edge = cells + 1;
  const heights = Float32Array.from({ length: edge * edge }, (_, i) => (i % 13) / 20);
  if (kind === "heightfield")
    return { name: "grid", kind, width: cells, depth: cells, rows: cells, columns: cells, heights };
  const vertices: number[] = [],
    indices: number[] = [];
  for (let x = 0; x <= cells; x++)
    for (let z = 0; z <= cells; z++) {
      const i = x * edge + z;
      vertices.push(x - cells / 2, heights[i]!, z - cells / 2);
      if (x < cells && z < cells) indices.push(i, i + 1, i + edge, i + 1, i + edge + 1, i + edge);
    }
  return { kind, name: "grid", vertices, indices };
}

function measure(kind: "trimesh" | "heightfield", limit: number) {
  return Effect.gen(function* () {
    const app = yield* machine(grid(kind), limit);
    const { world } = app;
    const initial = world.snapshot();
    const e = world.spawn();
    addTransform3D(world, e);
    world.add(e, RigidBody3D, { type: "fixed" });
    world.add(e, Collider3D, { shape: kind, geometry: 0 });
    try {
      app.step();
    } catch (error) {
      if (
        kind !== "trimesh" ||
        limit !== 1048576 ||
        !(error instanceof Error) ||
        !error.message.includes("image capacity")
      )
        throw error;
      world.restore(initial);
      app.step();
      return { kind, rejection: error.message };
    }
    if (kind === "trimesh" && limit === 1048576)
      throw new Error("expected the triangle mesh to exceed capacity");
    const stats = app.get(Physics3D).stats();
    return { kind, world: world.snapshotByteLength, ...stats };
  });
}
const program = Effect.gen(function* () {
  const batches = yield* Effect.scoped(lifetime);
  const terrain = [];
  for (const [shape, limit] of [
    ["trimesh", 1048576],
    ["trimesh", 4194304],
    ["heightfield", 1048576],
  ] as const)
    terrain.push(yield* Effect.scoped(measure(shape, limit)));
  if (Native.liveResources !== 0) throw new Error("scope leaked native resources");
  return { batches, terrain, afterDispose: Native.liveResources };
});
console.log(
  await Effect.runPromise(
    Effect.provide(program, headlessPlatform({ readFile: (path) => Bun.file(path).bytes() })),
  ),
);
