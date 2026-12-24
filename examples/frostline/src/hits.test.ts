import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { NULL_ENTITY } from "@takten/ecs";
import { Collider3D, Physics3D, RigidBody3D } from "@takten/physics3d";
import { recordingFromBytes } from "@takten/replay";
import { currentSceneContext } from "@takten/scene/runtime";
import { addTransform3D } from "@takten/transform";
import { approveShotView, Targets, ShotViews } from "./hits";
import { Round, Shot, Soldier, relayEntity } from "./state";

test("placement and successful steps publish poses, a failed step and foreign timeline do not", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  const { app } = game;
  const { world } = app;
  const targets = world.getResource(Targets);
  try {
    expect(targets.history.has(0)).toBe(true);
    const start = world.snapshot();
    game.step(4);
    const ids: number[] = [];
    targets.history.sample(3, 64, (pose) => ids.push(pose.id));
    expect(ids).toHaveLength(32);
    expect(targets.history.has(4)).toBe(true);
    const step4 = world.snapshot();
    app.registerStepHook("fail", () => {
      throw new Error("aborted input");
    });
    expect(() => app.step()).toThrow("aborted input");
    expect(targets.history.has(5)).toBe(false);
    expect(targets.history.has(4)).toBe(true);
    app.setStepHookEnabled("fail", false);
    world.restore(step4);
    const stop = app.onAfterStep(() => {
      throw new Error("rejected boundary");
    });
    expect(() => app.step()).toThrow("rejected boundary");
    stop();
    expect(targets.history.has(5)).toBe(false);
    expect(targets.history.has(4)).toBe(true);
    world.restore(start);
    expect(targets.history.has(4)).toBe(false);
    expect(targets.history.has(0)).toBe(true);
  } finally {
    await game.close();
  }
  expect(targets.history.has(0)).toBe(false);
}, 30_000);

test("moving committed cover forces a current-time shot and stops every pellet", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  try {
    const { app, platform } = game;
    const { world } = app;
    const player = relayEntity(world, "player");
    const bot = currentSceneContext(world)!.instance!.entities.get("bot1")!;
    const physics = app.get(Physics3D);
    const wall = world.spawn();
    addTransform3D(world, wall, { x: 6, y: 1, z: 19 });
    world.add(wall, RigidBody3D, { type: "fixed" });
    world.add(wall, Collider3D, { hx: 2, hy: 1, hz: 0.5 });
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.step(2);
    physics.teleport(bot, { x: 0, y: 0.84, z: 23 }, "clear");
    world.set(player, Soldier, { aimX: 0, aimZ: 1, weapon: "scatter" });
    game.step();
    const tick = app.stepIndex;
    physics.teleport(wall, { x: 0, y: 1, z: 19 }, "clear");
    game.step(3);
    const decision = approveShotView(app, player, {
      kind: "measured",
      rttMs: 50,
      waitMs: 0,
      bufferMs: 0,
      jitterP95Ms: 0,
      requested: { tick, fraction: 0 },
    });
    expect(decision).toEqual({ tick: app.stepIndex, fraction: 0, reason: "cover-changed" });
    const shots: ReturnType<typeof Shot.factory>[] = [];
    app.onStepEvent(Shot, (shot) => {
      if (shot.owner === player) shots.push({ ...shot });
    });
    platform.input.emit({ type: "keydown", code: "Space" });
    game.step();
    expect(shots).toHaveLength(8);
    for (const pellet of shots) {
      expect(pellet).toMatchObject({
        victim: NULL_ENTITY,
        wall: true,
        damage: 0,
        hitReason: "cover-changed",
        hitTick: tick + 3,
        coverRevision: tick + 1,
      });
      expect(pellet.endZ).toBeCloseTo(18.5, 5);
    }
    expect(world.get(player, Soldier).scatter).toBe(5);
    expect(world.get(bot, Soldier).armor).toBe(50);
  } finally {
    await game.close();
  }
});

test("later pellets can hit the next living target after the first pellet eliminates a nearer one", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  try {
    const { app, platform } = game;
    const { world } = app;
    const player = relayEntity(world, "player");
    const entities = currentSceneContext(world)!.instance!.entities;
    const near = entities.get("bot1")!;
    const far = entities.get("bot2")!;
    const physics = app.get(Physics3D);
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.step(2);
    physics.teleport(near, { x: 0, y: 0.84, z: 18 }, "clear");
    physics.teleport(far, { x: 0, y: 0.84, z: 19 }, "clear");
    world.set(near, Soldier, { health: 1, armor: 0 });
    world.set(player, Soldier, { aimX: 0, aimZ: 1, weapon: "scatter" });
    game.step();
    const shots: ReturnType<typeof Shot.factory>[] = [];
    app.onStepEvent(Shot, (shot) => {
      if (shot.owner === player) shots.push({ ...shot });
    });
    platform.input.emit({ type: "keydown", code: "Space" });
    game.step();
    expect(shots[0]).toMatchObject({ victim: near, damage: 1, lethal: true });
    expect(shots.slice(1).map((shot) => shot.victim)).toEqual(Array(7).fill(far));
    expect(world.get(world.query(Round).first(), Round).damage).toBe(127);
    expect(world.get(player, Soldier).scatter).toBe(5);
  } finally {
    await game.close();
  }
});

test("a recorded shot replays from its moving target prefix with the live muzzle and one ammo charge", async () => {
  const game = await createTestGame(import.meta.dir, { scene: "scenes/relay.scene", seed: 42 });
  try {
    const { app, platform } = game;
    const { world } = app;
    const player = relayEntity(world, "player");
    const bot = currentSceneContext(world)!.instance!.entities.get("bot1")!;
    const physics = app.get(Physics3D);
    const shots: ReturnType<typeof Shot.factory>[] = [];
    app.onStepEvent(Shot, (shot) => {
      if (shot.owner === player) shots.push({ ...shot });
    });
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.step(2);
    platform.input.emit({ type: "keyup", code: "Enter" });
    physics.teleport(bot, { x: 0, y: 0.84, z: 35 }, "clear");
    world.set(player, Soldier, { aimX: 0, aimZ: 1 });
    game.step();
    const first = app.stepIndex;
    const checkpoint = world.snapshot();
    const advance = () => {
      physics.teleport(bot, { x: 5, y: 0.84, z: 35 }, "clear");
      physics.teleport(player, { x: 0, y: 0.84, z: 18 }, "clear");
      game.step(10);
    };
    advance();
    const before = world.snapshot();
    const evidence = {
      kind: "measured",
      rttMs: 100,
      bufferMs: 50,
      waitMs: 1000 / 60,
      jitterP95Ms: 0,
      requested: { tick: first, fraction: 0 },
    } as const;
    const decision = approveShotView(app, player, evidence);
    expect(decision).toMatchObject({ tick: first, fraction: 0, reason: "requested" });
    const fire = () => {
      platform.input.emit({ type: "keydown", code: "Space" });
      game.step();
      platform.input.emit({ type: "keyup", code: "Space" });
    };
    fire();
    expect(shots).toHaveLength(1);
    expect(shots[0]).toMatchObject({
      victim: bot,
      damage: 24,
      z: 18,
      hitTick: first,
      hitReason: "requested",
    });
    expect(world.get(player, Soldier).rifle).toBe(29);
    expect(world.get(world.query(Round).first(), Round).damage).toBe(24);
    expect(world.get(world.query(Round).first(), Round).hitAt).toBe(0);
    expect(world.get(world.query(Round).first(), Round).hitSlot).toBe(0);
    expect(world.get(bot, Soldier).armor).toBe(26);
    const hash = world.stateHash();
    const recording = recordingFromBytes(game.recording());
    const index = recording.inputs.findIndex((input) => input.name === ShotViews.name);
    expect(index).toBeGreaterThanOrEqual(0);
    const start = recording.inputs
      .slice(0, index)
      .reduce((offset, input) => offset + input.byteLength, 0);
    const saved = recording.steps.at(-1)!.input.slice(start, start + ShotViews.byteLength);
    expect(saved).toEqual(world.rawResource(ShotViews).slice());

    world.restore(checkpoint);
    advance();
    approveShotView(app, player, { kind: "unavailable" });
    world.rawResource(ShotViews).set(saved);
    fire();
    expect(shots[1]).toEqual(shots[0]!);
    expect(world.stateHash()).toBe(hash);

    // The recorded timing is required even when the old and new views would agree.
    world.restore(checkpoint);
    advance();
    const command = world.rawResource(ShotViews);
    command.set(saved);
    command.fill(0, 6 * Float64Array.BYTES_PER_ELEMENT);
    expect(fire).toThrow(/missing hit evidence/);

    world.restore(before);
    world.restore(before);
    world.rawResource(ShotViews).set(saved);
    expect(fire).toThrow(/insufficient hit history/);
  } finally {
    await game.close();
  }
});
