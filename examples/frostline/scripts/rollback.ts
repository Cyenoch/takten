// NODE_ENV=production bun examples/frostline/scripts/rollback.ts
import { createTestGame, type BuildTarget } from "@takten/build/testing";
import { inspectSnapshot, SnapshotRing, SnapshotBuffer } from "@takten/ecs";
import { PhysicsTransition3D } from "@takten/physics3d";
import { Transform3D, transformStats3D } from "@takten/transform";
import { summarizeWindow, SPATIAL_RECIPE } from "../../../packages/features/debug/src/benchmark";
import { Outcome } from "../src/royale/events";
import { Member } from "../src/royale/match";

const { seed, steps, checkpoints, rounds } = SPATIAL_RECIPE;
const now = () => performance.now();
const digest = (values: unknown[]) => Bun.hash(JSON.stringify(values)).toString(16);

async function measure(target?: BuildTarget) {
  const game = await createTestGame(import.meta.dir, { seed, target, record: false });
  try {
    const { app } = game;
    const { world } = app;
    const history = new SnapshotRing(world, 60, { storage: "pages", maxBytes: 64 * 1024 ** 2 });
    const full = new SnapshotBuffer();
    let largest = 0;
    const events: unknown[] = [];
    const movement: number[] = [];
    app.onStepEvent(Outcome, (event) => events.push([app.stepIndex, Outcome.name, { ...event }]));
    app.onStepEvent(PhysicsTransition3D, (event) =>
      events.push([app.stepIndex, PhysicsTransition3D.name, { ...event }]),
    );
    const operators = world.query(Member, Transform3D);
    const systems = app.systems.filter((s) => s.name.startsWith("transform3D."));
    const propagate = app.systems.find((s) => s.name === "transform3D.propagate")!;
    const physics = app.systems.find((s) => s.name === "physics3d.step")!;
    const firstTransform: number[] = [];
    const steadyTransform: number[] = [];
    const firstPhysics: number[] = [];
    const steadyPhysics: number[] = [];
    const firstRecomposed: number[] = [];
    const frames = app.frames.filter((s) => s.name.startsWith("transform3D."));
    const transform: number[] = [];
    const display: number[] = [];
    const paged: number[] = [];
    const capture: number[] = [];
    const hash: number[] = [];
    const restore: number[] = [];
    const correction: number[] = [];
    const recapture: number[] = [];
    app.setProfiler(now);
    game.platform.input.emit({ type: "keydown", code: "Enter" });
    for (let step = 0; step < steps; step++) {
      game.step();
      transform.push(systems.reduce((sum, s) => sum + s.lastMs, 0));
      operators.each((id, _, pose) => movement.push(id, pose.x, pose.y, pose.z));
      const start = now();
      const entry = history.capture(world);
      paged.push(now() - start);
      largest = Math.max(largest, entry.byteLength);
    }
    const report = inspectSnapshot(world);
    const stats = history.stats();
    const stateHash = world.stateHash();
    const evidence = {
      layout: world.layoutHash,
      stateHash,
      movement: digest(movement),
      events: events.length,
      eventDigest: digest(events),
      work: transformStats3D(world),
    };
    if (
      report.fixedBytes + report.tables.reduce((sum, row) => sum + row.bytes, 0) !==
        world.snapshotByteLength ||
      stats.count !== 60 ||
      !systems.length ||
      !frames.length ||
      app.stepIndex !== steps ||
      movement.length !== steps * 32 * 4 ||
      evidence.movement !== "d9aa308690a350bc" ||
      evidence.eventDigest !== "21b494039da752eb"
    )
      throw new Error(JSON.stringify({ evidence, stats }));
    if (target) return evidence;

    for (let cycle = 0; cycle < checkpoints; cycle++) {
      const start = now();
      full.capture(world);
      const copied = now();
      const value = world.stateHash();
      const hashed = now();
      history.restoreLatest(world);
      const restored = now();
      if (value !== stateHash) throw new Error("Checkpoint diverged");
      capture.push(copied - start);
      hash.push(hashed - copied);
      restore.push(restored - hashed);
    }
    const earlier = history.getBuffer(world.tick - 10)!;
    for (let sample = 0; sample < 40; sample++) {
      const start = now();
      world.restore(earlier);
      game.step(10);
      correction.push(now() - start);
      if (world.stateHash() !== stateHash) throw new Error("Resimulation diverged");
      const before = now();
      if (!history.restore(world, world.tick - 10)) throw new Error("Missing history");
      for (let i = 0; i < 10; i++) {
        game.step();
        (i === 0 ? firstTransform : steadyTransform).push(propagate.lastMs);
        (i === 0 ? firstPhysics : steadyPhysics).push(physics.lastMs);
        if (i === 0) firstRecomposed.push(transformStats3D(world).recomposed);
        history.capture(world);
      }
      recapture.push(now() - before);
      if (world.stateHash() !== stateHash) throw new Error("Recapture diverged");
    }
    for (let frame = 0; frame < SPATIAL_RECIPE.headlessFrames; frame++) {
      game.frame();
      display.push(frames.reduce((sum, s) => sum + s.lastMs, 0));
    }
    return {
      ...evidence,
      largest,
      bytes: report.totalBytes,
      fixedBytes: report.fixedBytes,
      solver: report.tables.find((t) => t.owner.startsWith("resource:Physics3D:"))?.bytes,
      history: stats,
      transform: summarizeWindow(transform),
      display: summarizeWindow(display),
      paged: summarizeWindow(paged),
      capture: summarizeWindow(capture),
      hash: summarizeWindow(hash),
      restore: summarizeWindow(restore),
      correction: summarizeWindow(correction),
      recapture: summarizeWindow(recapture),
      firstTransform: summarizeWindow(firstTransform),
      steadyTransform: summarizeWindow(steadyTransform),
      firstPhysics: summarizeWindow(firstPhysics),
      steadyPhysics: summarizeWindow(steadyPhysics),
      firstRecomposed: Math.max(...firstRecomposed),
    };
  } finally {
    await game.close();
  }
}

for (let round = 0; round <= rounds; round++) {
  process.stdout.write(JSON.stringify({ round, ...(await measure()) }) + "\n");
}
for (const target of ["web", "wechat", "douyin"] as const) {
  process.stdout.write(JSON.stringify({ target, ...(await measure(target)) }) + "\n");
}
