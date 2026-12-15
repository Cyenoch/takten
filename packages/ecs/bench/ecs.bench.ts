import {
  Read,
  SnapshotRing,
  With,
  createWorld,
  defineBinaryResource,
  defineComponent,
  defineRelation,
  defineTag,
  f32,
  u16,
  u32,
  type EntityId,
} from "../src/index";

interface BenchStats {
  readonly avgMs: number;
  readonly medianMs: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

function measure(warmup: number, iterations: number, fn: () => void): BenchStats {
  for (let i = 0; i < warmup; i++) {
    fn();
  }
  const samples = new Float64Array(iterations);
  let sum = 0;
  let max = 0;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    fn();
    const dt = performance.now() - t0;
    samples[i] = dt;
    sum += dt;
    if (dt > max) max = dt;
  }
  samples.sort();
  const p99Idx = Math.min(iterations - 1, Math.floor(iterations * 0.99));
  return {
    avgMs: sum / iterations,
    medianMs: samples[iterations >> 1] as number,
    p99Ms: samples[p99Idx] as number,
    maxMs: max,
  };
}

function fmt(stats: BenchStats): string {
  return `median=${stats.medianMs.toFixed(4)}ms  avg=${stats.avgMs.toFixed(4)}ms  p99=${stats.p99Ms.toFixed(4)}ms  max=${stats.maxMs.toFixed(4)}ms`;
}

const hash = (value: number) => `0x${value.toString(16).padStart(8, "0")}`;

// ---- Shared game-agnostic component definitions ----
const Position = defineComponent("Position", { x: f32(0), y: f32(0) });
const Velocity = defineComponent("Velocity", { vx: f32(0), vy: f32(0) });
const Lifetime = defineComponent("Lifetime", { remaining: f32(10), speed: f32(1) });
const StatusEffect = defineComponent(
  "StatusEffect",
  { magnitude: f32(1), timer: f32(5), stacks: u16(1) },
  { storage: "sparse", capacity: 1024 },
);
const MoverTag = defineTag("Mover");
const ProjectileTag = defineTag("Projectile");
const ParentOf = defineRelation("ParentOf", { exclusive: true, onDeleteTarget: "orphan" });
const LinkedTo = defineRelation("LinkedTo", { exclusive: false, capacity: 1024 });
const SimClock = defineBinaryResource("SimClock", { frame: u32(0), dt: f32(1 / 60) });

const DT = 1 / 60;

// ---- Scenario A: 4096 slots, 1000 movers + 2000 projectiles + 200 sparse statuses ----
function runScenarioA(): void {
  const buildWorld = () => {
    const world = createWorld({
      maxEntities: 4096,
      seed: 1337,
      components: [Position, Velocity, Lifetime, StatusEffect, MoverTag, ProjectileTag],
      relations: [ParentOf, LinkedTo],
      resources: [SimClock],
    });

    for (let i = 0; i < 1000; i++) {
      const e = world.spawn();
      world.add(e, Position, { x: (i % 100) * 10, y: Math.floor(i / 100) * 10 });
      world.add(e, Velocity, { vx: 20 + (i & 7), vy: -15 + (i & 3) });
      world.addTag(e, MoverTag);
      if (i < 200) {
        world.add(e, StatusEffect, { magnitude: 1.5, timer: 10, stacks: 2 });
      }
    }

    for (let i = 0; i < 2000; i++) {
      const e = world.spawn();
      world.add(e, Position, { x: i * 0.5, y: i * 0.25 });
      world.add(e, Velocity, { vx: 120, vy: -80 });
      world.add(e, Lifetime, { remaining: 5, speed: 144 });
      world.addTag(e, ProjectileTag);
    }

    return world;
  };

  // A1: Cursor query.each
  const worldCursor = buildWorld();
  const moversQ = worldCursor.query(Position, Read(Velocity), With(MoverTag));
  const projQ = worldCursor.query(Position, Read(Velocity), Lifetime, With(ProjectileTag));
  const statusQ = worldCursor.query(Position, StatusEffect);

  const cursorStats = measure(50, 300, () => {
    moversQ.each((_eid, pos, vel) => {
      pos.x += vel.vx * DT;
      pos.y += vel.vy * DT;
    });
    projQ.each((_eid, pos, vel, life) => {
      pos.x += vel.vx * DT;
      pos.y += vel.vy * DT;
      life.remaining -= DT;
      if (life.remaining <= 0) life.remaining = 5;
    });
    statusQ.each((_eid, pos, st) => {
      pos.x += st.magnitude * DT;
      st.timer -= DT;
      if (st.timer <= 0) st.timer = 10;
    });
  });

  // A1b: Cursor seek loop (same cursors, loop owned by the caller)
  const worldSeek = buildWorld();
  const moversSeekQ = worldSeek.query(Position, Read(Velocity), With(MoverTag));
  const projSeekQ = worldSeek.query(Position, Read(Velocity), Lifetime, With(ProjectileTag));
  const statusSeekQ = worldSeek.query(Position, StatusEffect);
  const [mPos, mVel] = moversSeekQ.cursors;
  const [pPos, pVel, pLife] = projSeekQ.cursors;
  const [sPos, sStatus] = statusSeekQ.cursors;

  const seekStats = measure(50, 300, () => {
    for (let i = 0, n = moversSeekQ.count(); i < n; i++) {
      moversSeekQ.seek(i);
      mPos.x += mVel.vx * DT;
      mPos.y += mVel.vy * DT;
    }
    for (let i = 0, n = projSeekQ.count(); i < n; i++) {
      projSeekQ.seek(i);
      pPos.x += pVel.vx * DT;
      pPos.y += pVel.vy * DT;
      pLife.remaining -= DT;
      if (pLife.remaining <= 0) pLife.remaining = 5;
    }
    for (let i = 0, n = statusSeekQ.count(); i < n; i++) {
      statusSeekQ.seek(i);
      sPos.x += sStatus.magnitude * DT;
      sStatus.timer -= DT;
      if (sStatus.timer <= 0) sStatus.timer = 10;
    }
  });

  // A2: Fast-Path forEachSlot + world.col
  const worldFast = buildWorld();
  const moversFastQ = worldFast.query(Position, Read(Velocity), With(MoverTag));
  const projFastQ = worldFast.query(Position, Read(Velocity), Lifetime, With(ProjectileTag));
  const statusFastQ = worldFast.query(Position, StatusEffect);

  const px = worldFast.col(Position, "x");
  const py = worldFast.col(Position, "y");
  const vx = worldFast.col(Velocity, "vx");
  const vy = worldFast.col(Velocity, "vy");
  const rem = worldFast.col(Lifetime, "remaining");
  const mag = worldFast.col(StatusEffect, "magnitude");
  const tim = worldFast.col(StatusEffect, "timer");

  const fastStats = measure(50, 300, () => {
    moversFastQ.forEachSlot((slot) => {
      px[slot] = (px[slot] as number) + (vx[slot] as number) * DT;
      py[slot] = (py[slot] as number) + (vy[slot] as number) * DT;
    });
    projFastQ.forEachSlot((slot) => {
      px[slot] = (px[slot] as number) + (vx[slot] as number) * DT;
      py[slot] = (py[slot] as number) + (vy[slot] as number) * DT;
      const nextRem = (rem[slot] as number) - DT;
      rem[slot] = nextRem <= 0 ? 5 : nextRem;
    });
    statusFastQ.forEachSlot((slot, eid) => {
      const idx = worldFast.indexOf(eid, StatusEffect);
      px[slot] = (px[slot] as number) + (mag[idx] as number) * DT;
      const nextTim = (tim[idx] as number) - DT;
      tim[idx] = nextTim <= 0 ? 10 : nextTim;
    });
  });

  console.log(
    "=== Scenario A: 1000 Movers + 2000 Projectiles + 200 Sparse Status (4096 slots) ===",
  );
  console.log(`  Cursor (query.each):          ${fmt(cursorStats)}`);
  console.log(`  Cursor (cursors + seek):      ${fmt(seekStats)}`);
  console.log(`  Fast-Path (forEachSlot+col):  ${fmt(fastStats)}`);
  console.log(
    `  Hashes (each, seek, slots):    ${[worldCursor, worldSeek, worldFast].map((world) => hash(world.stateHash())).join(" ")}`,
  );
  console.log(
    `  Fast-Path speedup:            ${(cursorStats.avgMs / Math.max(fastStats.avgMs, 1e-9)).toFixed(2)}x`,
  );
}

// ---- Scenario B: High-frequency structural churn ----
function runScenarioB(): void {
  const world = createWorld({
    maxEntities: 4096,
    seed: 42,
    components: [Position, Velocity, StatusEffect, MoverTag],
    relations: [ParentOf, LinkedTo],
    commandCapacity: 8192,
  });

  const anchors: EntityId[] = [];
  for (let i = 0; i < 16; i++) {
    const a = world.spawn();
    world.add(a, Position, { x: i * 50, y: 0 });
    anchors.push(a);
  }

  const pool: EntityId[] = [];
  for (let i = 0; i < 600; i++) {
    const e = world.spawn();
    world.add(e, Position, { x: i, y: i });
    world.add(e, Velocity, { vx: 1, vy: 2 });
    world.addTag(e, MoverTag);
    if (i < 300) {
      world.add(e, StatusEffect, { magnitude: 2, timer: 4, stacks: 1 });
    }
    pool.push(e);
  }

  const statusQ = world.query(Read(Position), StatusEffect);
  let cursor = 0;

  const churnStats = measure(30, 200, () => {
    // 1. Destroy & respawn 200 entities via Commands
    for (let i = 0; i < 200; i++) {
      const idx = (cursor + i) % pool.length;
      const victim = pool[idx] as EntityId;
      world.commands.destroy(victim);
      const reborn = world.commands.spawn();
      world.commands.add(reborn, Position, { x: idx, y: cursor });
      world.commands.add(reborn, Velocity, { vx: 3, vy: -2 });
      world.commands.addTag(reborn, MoverTag);
      const anchor = anchors[idx & 15] as EntityId;
      world.commands.relate(reborn, ParentOf, anchor);
      world.commands.relate(reborn, LinkedTo, anchor);
      pool[idx] = reborn;
    }
    world.flush();

    // 2. Dynamically toggle 300 sparse status components
    for (let i = 0; i < 300; i++) {
      const e = pool[(cursor + i) % pool.length] as EntityId;
      if (world.has(e, StatusEffect)) {
        world.remove(e, StatusEffect);
      } else {
        world.add(e, StatusEffect, { magnitude: 1.25, timer: 3, stacks: 1 });
      }
    }

    // 3. Re-sync sparse query after structural churn
    statusQ.count();
    cursor = (cursor + 200) % pool.length;
  });

  console.log(
    "\n=== Scenario B: Structural Churn (200 destroy+spawn + 300 sparse toggles + 400 relations / step) ===",
  );
  console.log(
    `  Churn step:                   ${fmt(churnStats)}  (hash=${hash(world.stateHash())})`,
  );
}

// ---- Scenario C: SnapshotRing capture / restore & stateHash + Arena footprint ----
function runScenarioC(): void {
  const world = createWorld({
    maxEntities: 4096,
    seed: 9001,
    components: [Position, Velocity, Lifetime, StatusEffect, MoverTag, ProjectileTag],
    relations: [ParentOf, LinkedTo],
    resources: [SimClock],
  });

  const anchor = world.spawn();
  world.add(anchor, Position, { x: 0, y: 0 });
  for (let i = 0; i < 3000; i++) {
    const e = world.spawn();
    world.add(e, Position, { x: i * 0.5, y: -i * 0.25 });
    world.add(e, Velocity, { vx: 10, vy: -5 });
    world.add(e, Lifetime, { remaining: 3, speed: 12 });
    world.addTag(e, i < 1000 ? MoverTag : ProjectileTag);
    if (i < 256) {
      world.add(e, StatusEffect, { magnitude: 1.5, timer: 4, stacks: 2 });
      world.relate(e, ParentOf, anchor);
    }
  }

  const ring = new SnapshotRing(world, 64);
  const captureStats = measure(50, 500, () => {
    world.advanceTick();
    ring.capture(world);
  });

  const targetTick = ring.latestTick;
  const captured = world.stateHash();
  world.advanceTick();
  const restoreStats = measure(50, 500, () => {
    ring.restore(world, targetTick);
  });
  if (world.stateHash() !== captured) throw new Error("restored state differs from capture");

  let lastHash = 0;
  const hashStats = measure(50, 500, () => {
    lastHash = world.stateHash();
  });

  const kib = world.arenaByteLength / 1024;
  const snapshotBytes = world.snapshotByteLength;
  const captureGiBs =
    snapshotBytes / (1024 * 1024 * 1024) / (Math.max(captureStats.avgMs, 1e-9) / 1000);
  const restoreGiBs =
    snapshotBytes / (1024 * 1024 * 1024) / (Math.max(restoreStats.avgMs, 1e-9) / 1000);

  console.log("\n=== Scenario C: Single-Arena SnapshotRing & xxHash32 ===");
  console.log(
    `  Arena size:                   ${world.arenaByteLength} bytes (${kib.toFixed(2)} KiB), snapshot ${snapshotBytes} bytes`,
  );
  console.log(
    `  SnapshotRing.capture():       ${fmt(captureStats)}  (${captureGiBs.toFixed(2)} GiB/s)`,
  );
  console.log(
    `  SnapshotRing.restore():       ${fmt(restoreStats)}  (${restoreGiBs.toFixed(2)} GiB/s)`,
  );
  console.log(`  world.stateHash():            ${fmt(hashStats)}  (hash=${hash(lastHash)})`);
}

runScenarioA();
runScenarioB();
runScenarioC();
