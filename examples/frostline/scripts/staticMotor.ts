import { fullGC, heapStats, memoryUsage } from "bun:jsc";
import { loadavg } from "node:os";
import { createTestGame } from "@takten/build/testing";
import {
  CharacterMotor3D,
  Physics3D,
  type MotorState3D,
  type StaticMotor3D,
} from "@takten/physics3d";
import { Native } from "../../../packages/backends/physics3d-rapier/src/native";
import { Match } from "../src/royale/match";

const initial = Native.liveResources;
const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
let exceededBudget: boolean;
try {
  const { app, platform } = game;
  const { world, stepDt } = app;
  const player = world.get(world.query(Match).first(), Match).roster[0]!;
  const physics = app.get(Physics3D);
  platform.input.emit({ type: "keydown", code: "Enter" });
  game.step(202);
  platform.input.emit({ type: "keydown", code: "Space" });
  platform.input.emit({ type: "keydown", code: "KeyX" });
  game.step(600);
  platform.input.emit({ type: "keyup", code: "Space" });
  platform.input.emit({ type: "keydown", code: "KeyW" });
  game.step(26);
  const saved = world.snapshot();
  const before = physics.stats();
  const begin = Bun.nanoseconds();
  const motor = physics.staticMotor(player);
  const start = motor.checkpoint();
  const setupMs = (Bun.nanoseconds() - begin) / 1e6;
  const commands: [number, number, number][] = [];
  platform.input.emit({ type: "keydown", code: "ShiftLeft" });
  for (let i = 0; i < 12; i++) {
    game.step();
    const { desiredX, desiredZ, intentAcceleration } = world.get(player, CharacterMotor3D);
    commands.push([desiredX, desiredZ, intentAcceleration]);
  }
  const expected = motor.checkpoint();
  function replay(binding: StaticMotor3D) {
    let state = start;
    for (let i = 0; i < commands.length; i++) {
      const command = commands[i]!;
      state = binding.advance(state, command[0], command[1], command[2], stepDt);
    }
    return state;
  }
  function verify(predicted: MotorState3D) {
    if (
      predicted.geometryRevision !== expected.geometryRevision ||
      predicted.phase !== expected.phase ||
      predicted.grounded !== expected.grounded ||
      !Object.is(predicted.center.x, expected.center.x) ||
      !Object.is(predicted.center.y, expected.center.y) ||
      !Object.is(predicted.center.z, expected.center.z) ||
      !Object.is(predicted.velocity.x, expected.velocity.x) ||
      !Object.is(predicted.velocity.y, expected.velocity.y) ||
      !Object.is(predicted.velocity.z, expected.velocity.z)
    )
      throw new Error("Frostline correction diverged");
  }
  for (let i = 0; i < 300; i++) verify(replay(motor));
  const live = Native.liveResources;
  const warmedBytes = physics.stats().wasmBytes;
  const hash = world.stateHash();
  fullGC();
  const beforeTypes = heapStats().objectTypeCounts;
  for (let i = 0; i < 64; i++) verify(replay(motor));
  const afterTypes = heapStats().objectTypeCounts;
  const heapGrowthPerReplay = Object.fromEntries(
    ["Function", "Array", "JSLexicalEnvironment", "Object"].map((type) => [
      type,
      ((afterTypes[type] ?? 0) - (beforeTypes[type] ?? 0)) / 64,
    ]),
  );
  const samples = new Float64Array(2000);
  const cpu = new Float64Array(samples.length);
  const load = loadavg();
  const heaps = [fullGC()];
  const memoryBefore = memoryUsage();
  for (let i = 0; i < samples.length; i++) {
    const usage = process.cpuUsage();
    const then = Bun.nanoseconds();
    const predicted = replay(motor);
    samples[i] = (Bun.nanoseconds() - then) / 1e6;
    const elapsed = process.cpuUsage(usage);
    cpu[i] = (elapsed.user + elapsed.system) / 1000;
    verify(predicted);
    if ((i + 1) % 500 === 0) heaps.push(fullGC());
  }
  if (world.stateHash() !== hash || Native.liveResources !== live)
    throw new Error("replay changed authority or retained native resources");
  if (physics.stats().wasmBytes !== warmedBytes) throw new Error("WASM memory grew after warm-up");
  const memoryAfter = memoryUsage();
  function percentiles(times: Float64Array) {
    times.sort();
    return { p50: times[999]!, p95: times[1899]!, p99: times[1979]! };
  }
  const wallMs = percentiles(samples);
  const batches = [];
  for (let batch = 1; batch <= 3; batch++) {
    for (let i = 0; i < 40; i++) {
      world.restore(saved);
      verify(replay(physics.staticMotor(player)));
    }
    batches.push({
      restores: batch * 40,
      live: Native.liveResources,
      wasmBytes: physics.stats().wasmBytes,
      heap: fullGC(),
    });
  }
  const last = batches[2]!;
  if (last.live !== batches[0]!.live || last.wasmBytes !== batches[1]!.wasmBytes)
    throw new Error("restore and rebind did not stabilize");
  process.stdout.write(
    JSON.stringify({
      seed: 42,
      stepDt,
      colliders: before.colliders,
      beforeBytes: before.wasmBytes,
      warmedBytes,
      peakBefore: memoryBefore.peak,
      peakAfter: memoryAfter.peak,
      setupMs,
      live,
      heaps,
      batches,
      heapGrowthPerReplay,
      load,
      wallMs,
      cpuMs: percentiles(cpu),
    }) + "\n",
  );
  exceededBudget = wallMs.p95 > 1 || wallMs.p99 > 2;
} finally {
  await game.close();
}
if (Native.liveResources !== initial) throw new Error("native resources survived disposal");
process.stdout.write(`Live native resources after disposal: ${Native.liveResources}\n`);
if (exceededBudget) throw new Error("12-step correction exceeded budget");
