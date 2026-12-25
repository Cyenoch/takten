import { expect, test } from "bun:test";
import {
  AnimationStateMachine,
  animationLayers,
  modelPoseOf,
  presentationAnimation,
} from "@takten/animation";
import { createTestGame } from "@takten/build/testing";
import { Model3D, Billboard3D, Surface3D, particleBindings3D } from "@takten/graphics3d";
import { Assets } from "@takten/assets";
import { defineScene, enterScene, registerScene } from "@takten/scene/runtime";
import { type ComponentInit } from "@takten/ecs";
import { affine3D } from "@takten/math";
import { Collider3D, RigidBody3D } from "@takten/physics3d";
import { effectLimits, Render } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";

import { Action, Aim, Motion } from "./control";
import { Life, Match, Member, RecoveryRight } from "./match";

async function deploy() {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/valley.scene",
    seed: 42,
    record: false,
  });
  const { world, presentation } = game.app;
  game.app.get(Render).setQuality("low");
  game.platform.input.emit({ type: "keydown", code: "Enter" });
  game.frame(2);
  game.app.setSystemEnabled("update", "royale.advance", false);
  const match = world.query(Match).first();
  const actors = world.get(match, Match).roster;
  expect(actors).toHaveLength(32);
  world.setField(match, Match, "phase", "active");
  for (const [slot, id] of actors.entries()) {
    world.set(id, Motion, { phase: "descending", yaw: 0 });
    world.set(id, Aim, { endZ: -200 });
    world.set(id, Transform3D, { x: slot * 1.5, y: 0.834, z: 22 });
  }
  game.frame(16);
  const animation = presentationAnimation(game.app);
  function poses() {
    const result = new Map<number, NonNullable<ReturnType<typeof modelPoseOf>>>();
    presentation.query(Model3D, AnimationStateMachine).each((id, model) => {
      if (model.visible) result.set(model.skin, modelPoseOf(animation, id)!);
    });
    return [...result.values()];
  }
  function lines(emitter: string) {
    const batch = [...particleBindings3D(game.app)].find(
      (b) => b.kind === "ribbon" && b.particles.emitter === emitter,
    );
    if (batch?.kind !== "ribbon") throw Error("Missing ribbon: " + emitter);
    return batch.particles;
  }
  function phase(patch: ComponentInit<typeof Motion.schema>, frames = 10) {
    for (const id of actors) world.set(id, Motion, { since: world.tick + 1, ...patch });
    game.frame(frames);
  }
  return { game, world, actors, poses, lines, phase };
}

test("both skins keep planted boots, separate limbs and a rigid muzzle through the deployment and mobility layers", async () => {
  const { game, world, actors, poses, phase } = await deploy();
  try {
    const { Inventory, Weapon } = await import("./items");
    const { weapons } = await import("@project/tables");
    const { Tables } = await import("@takten/tables");
    const guns = game.app.get(Tables).all(weapons);
    const sockets = await Promise.all(
      guns.map(async (gun) => {
        const source = await Bun.file(
          import.meta.dir + "/../../motions/" + gun.id + ".motion3d.json",
        ).json();
        const [x, y, z] = source.sockets.muzzle.translation;
        return { id: gun.id, point: { x, y, z } };
      }),
    );
    for (const id of actors.slice(0, 2)) {
      const gun = world.spawn();
      world.add(gun, Weapon, { gun: "carbine" });
      world.set(id, Inventory, { active: "primary", guns: [gun] });
    }
    for (const id of actors.slice(2)) world.setField(id, Life, "phase", "eliminated");
    game.frame();
    const previous = new Map<string, number[]>();
    function sample(ground = false) {
      const pair = poses();
      expect(pair).toHaveLength(2);
      for (const [i, pose] of pair.entries()) {
        const joint = (name: string) => pose.byId.get(name)!.global;
        expect(pose.byId.get("root")!.local).toEqual(pose.byId.get("root")!.rest);
        for (const key of ["head", "leftHand", "rightHand", "boot.L", "boot.R"]) {
          const node = joint(key);
          const point = [node.m03, node.m13, node.m23];
          const last = previous.get(i + key);
          if (last)
            expect(Math.hypot(...point.map((v, index) => v - last[index]!))).toBeLessThan(0.33);
          previous.set(i + key, point);
        }
        expect(joint("calf.R").m03 - joint("calf.L").m03).toBeGreaterThan(0.12);
        if (ground)
          for (const side of ["L", "R"]) {
            const boot = joint("boot." + side);
            const sole =
              boot.m13 -
              0.105 * boot.m11 -
              0.09 * Math.abs(boot.m10) +
              Math.min(-0.21 * boot.m12, 0.09 * boot.m12);
            expect(Math.abs(sole)).toBeLessThan(0.012);
          }
        for (const { id, point } of sockets) {
          const end = affine3D.transformPoint(
            { x: 0, y: 0, z: 0 },
            pose.sockets.get("grip")!,
            point,
          );
          const muzzle = pose.sockets.get(id)!;
          expect(
            Math.hypot(end.x - muzzle.m03, end.y - muzzle.m13, end.z - muzzle.m23),
          ).toBeLessThan(0.000001);
        }
      }
    }
    function transition(patch: ComponentInit<typeof Motion.schema>, frames = 10, ground = false) {
      phase(patch, 0);
      for (let i = 0; i < frames; i++) {
        game.frame();
        sample(ground);
      }
    }
    sample();
    for (const p of poses()) {
      expect(p.byId.get("head")!.global.m23).toBeLessThan(-0.3);
      expect(p.byId.get("leftHand")!.global.m03).toBeLessThan(-0.6);
    }
    transition({ pitch: 32767 }, 26);
    for (const p of poses()) expect(p.byId.get("head")!.global.m13).toBeLessThan(0.65);
    for (const bank of [-1, 1]) {
      transition({ pitch: 0, bank }, 25);
      for (const p of poses()) expect(bank * p.byId.get("head")!.global.m03).toBeGreaterThan(0.24);
    }
    transition({ phase: "braking" }, 18);
    for (const p of poses()) expect(p.byId.get("head")!.global.m13).toBeGreaterThan(1.4);
    const saved = world.snapshot();
    const displayed = game.app.presentation.snapshot();
    function land() {
      transition({ phase: "touchdown", landedAt: world.tick + 1 }, 1, true);
      transition({ phase: "walking" }, 3, true);
      const low = poses().map((p) => p.byId.get("hips")!.global.m13);
      transition({ phase: "walking" }, 9, true);
      for (const [i, p] of poses().entries())
        expect(p.byId.get("hips")!.global.m13 - low[i]!).toBeGreaterThan(0.04);
      return low;
    }
    const compressed = land();
    world.restore(saved);
    game.app.presentation.restore(displayed);
    previous.clear();
    expect(land()).toEqual(compressed);
    transition({ phase: "crouching" }, 9, true);
    for (const p of poses()) {
      expect(p.byId.get("head")!.global.m13).toBeLessThan(1.08);
      expect(p.sockets.get("carbine")!.m13).toBeLessThan(1.08);
    }
    transition({ phase: "sliding" }, 10, true);
    for (const p of poses()) expect(p.byId.get("boot.L")!.global.m23).toBeLessThan(-0.6);
    transition({ phase: "jumping" });
    for (const p of poses()) expect(p.byId.get("boot.L")!.global.m13).toBeGreaterThan(0.25);
    transition({ phase: "vaulting" });
    for (const p of poses()) expect(p.byId.get("boot.R")!.global.m13).toBeGreaterThan(0.45);
    transition({ phase: "crawling" });
    sample(true);
    for (const p of poses()) expect(p.byId.get("head")!.global.m13).toBeLessThan(0.78);
    transition({ phase: "walking" }, 10, true);
    const hash = world.stateHash();
    game.app.frame(0);
    expect(world.stateHash()).toBe(hash);
  } finally {
    await game.close();
  }
}, 30000);

test("64 tinted strands, brake jets and retired world-space tails fit low quality", async () => {
  const { game, actors, world, lines, phase } = await deploy();
  try {
    for (let tick = 0; tick < 64; tick++) {
      for (const [slot, id] of actors.entries())
        world.set(id, Transform3D, {
          x: -210 + (slot % 8) * 60,
          y: 200 - tick * 0.38,
          z: -170 + Math.floor(slot / 8) * 90 - tick * 0.41,
        });
      game.frame();
    }
    phase({ phase: "braking" }, 3);
    const rows = lines("squad-trails");
    const jets = lines("brake-flare");
    const { worldPixelScale } = await import("./trails");
    const camera = game.app.get(Render).displayedViews.find((v) => v.kind === "3d");
    if (camera?.kind !== "3d" || camera.projection.kind !== "perspective")
      throw Error("Expected perspective valley");
    const lastBySegment = new Map<
      number,
      { a: { x: number; y: number; z: number }; bX: number; pixel: number }
    >();
    const segments = new Map<number, Set<string>>(),
      colors = new Set<number>();
    for (let i = 0; i < rows.count; i++) {
      const id = Number(rows.value("segment", i));
      const a = rows.worldPosition(i),
        b = rows.value("edge", i);
      if (typeof b === "number") throw Error("Expected a second ribbon edge");
      expect(b.x - a.x).toBeGreaterThanOrEqual(0.11 - 1e-5);
      const pixel = worldPixelScale(camera, a.x, a.y, a.z);
      lastBySegment.set(id, { a, bX: b.x, pixel });
      if (!segments.has(id)) segments.set(id, new Set());
      segments.get(id)!.add(JSON.stringify(a));
      colors.add(Number(rows.value("color", i)));
    }
    let wideSpreadVerified = false;
    for (const [id, tip] of lastBySegment) {
      expect((tip.bX - tip.a.x) / tip.pixel).toBeGreaterThan(1.8);
      if (id % 2 === 1) {
        const left = lastBySegment.get(id - 1)!;
        const gap = tip.a.x - left.bX;
        expect(gap).toBeGreaterThanOrEqual(-1e-6);
        if (tip.pixel > 0.16 && gap / tip.pixel > 2.8) wideSpreadVerified = true;
      }
    }
    expect(wideSpreadVerified).toBe(true);
    expect(segments.size).toBe(64);
    expect(Math.min(...[...segments.values()].map((s) => s.size))).toBeGreaterThanOrEqual(2);
    expect(colors.size).toBe(32);
    expect(jets.count).toBe(192);
    expect(rows.count).toBeLessThanOrEqual(64 * 14);
    expect(rows.count + jets.count).toBeLessThanOrEqual(effectLimits.low.trailPoints);
    expect((rows.count + jets.count - 128) * 2).toBeLessThanOrEqual(effectLimits.low.triangles);
    const last = { ...rows.worldPosition(rows.count - 1) };
    const paused = game.app.time.hold(0);
    game.frame(6);
    paused.release();
    expect(rows.worldPosition(rows.count - 1)).toEqual(last);
    phase({ phase: "walking" }, 2);
    expect(jets.count).toBe(0);
    expect(rows.worldPosition(rows.count - 1)).toEqual(last);
    expect(rows.value("opacity", rows.count - 1)).toBeLessThan(1);
    game.frame(45);
    expect(rows.count).toBe(0);
    world.setField(actors[1]!, Member, "squad", world.getField(actors[0]!, Member, "squad"));
    phase({ phase: "descending" }, 5);
    const colorsByLine = new Map<number, number>();
    for (let i = 0; i < rows.count; i++)
      colorsByLine.set(Number(rows.value("segment", i)), Number(rows.value("color", i)));
    expect(colorsByLine.size).toBe(64);
    expect(colorsByLine.get(0)).toBe(colorsByLine.get(3)!);
    const menu = defineScene({ id: "finish" });
    registerScene(game.app, menu);
    enterScene(game.app, menu);
    expect([...particleBindings3D(game.app)]).toHaveLength(0);
    expect(game.app.get(Render).effectUsage.drawables).toBe(0);
  } finally {
    await game.close();
  }
}, 30000);

test("slide surface, rescue eligibility and contact normal drive the live batches and clean up on interruption", async () => {
  const { game, actors, world, phase, lines } = await deploy();
  try {
    const { app } = game;
    const hero = actors[0]!;
    phase({ phase: "walking" });
    const { Touchdown } = await import("./contact");
    const anchor = world.get(hero, Transform3D);
    const saved = world.snapshot();
    const land = () => {
      world.events.emit(Touchdown, (e) =>
        Object.assign(e, {
          x: anchor.x,
          y: 0.016,
          z: anchor.z,
          actor: 1,
          life: 1,
          launch: 12,
          nx: 0.6,
          ny: 0.8,
        }),
      );
      game.frame();
    };
    land();
    const burst = lines("landing-dust");
    expect(burst.count).toBe(13);
    const rim = burst.worldPosition(0);
    expect((rim.x - anchor.x) * 0.6 + (rim.y - 0.016) * 0.8).toBeCloseTo(0.04, 5);
    const opacity = Number(burst.value("opacity", 0));
    world.restore(saved);
    game.step(5);
    land();
    expect(lines("landing-dust").count).toBe(13);
    expect(Number(lines("landing-dust").value("opacity", 0))).toBeLessThan(opacity);
    world.set(hero, Motion, { phase: "sliding", surface: "earth", tangentSpeed: 11, travelZ: -11 });
    game.frame(4);
    const furrows = lines("earth-trenches");
    expect(furrows.count).toBeGreaterThanOrEqual(4);
    expect(furrows.value("segment", 0)).not.toBe(furrows.value("segment", furrows.count - 1));
    const earthColor = lines("slide-dust").value("color", 0);
    world.setField(hero, Motion, "surface", "water");
    game.frame();
    expect(lines("water-splashes").count).toBe(6);
    expect(lines("slide-dust").count).toBe(0);
    world.set(hero, Motion, { surface: "hard", tangentSpeed: 16, travelZ: -16 });
    game.frame();
    expect(lines("water-splashes").count).toBe(0);
    expect(lines("slide-dust").value("color", 0)).not.toBe(earthColor);
    expect(lines("slide-dust").worldPosition(2).z - anchor.z).toBeCloseTo(1.6, 2);
    world.setField(hero, Motion, "phase", "slide_jump");
    game.frame();
    expect(lines("slide-dust").count).toBe(0);
    const box = world.spawn();
    addTransform3D(world, box, { x: anchor.x + 1, z: anchor.z });
    world.add(box, RecoveryRight, {
      squad: world.getField(hero, Member, "squad"),
      victim: 2,
      life: 4,
    });
    world.setField(hero, Motion, "phase", "walking");
    world.set(hero, Action, {
      kind: "recovering",
      target: box,
      targetLife: 4,
      generation: world.getField(hero, Member, "generation"),
      start: world.tick,
      completeAt: world.tick + 360,
    });
    const beacon = app.get(Assets).asset("model3d", "recovery-beacon.voxel");
    function active() {
      let count = 0;
      app.presentation.query(Model3D).each((_, m) => {
        if (m.visible && m.source === beacon) count++;
      });
      return count;
    }
    game.frame();
    expect(active()).toBe(1);
    const beam = lines("recovery-beam");
    const start = Number(beam.value("opacity", 0));
    game.frame(80);
    expect(Number(beam.value("opacity", 0))).toBeGreaterThan(start);
    expect(lines("earth-trenches").count).toBe(0);
    expect(lines("landing-dust").count).toBe(0);
    world.setField(box, RecoveryRight, "state", "revoked");
    game.frame();
    expect(active()).toBe(0);
    expect(beam.count).toBe(0);
    world.setField(box, RecoveryRight, "state", "available");
    game.frame();
    expect(active()).toBe(1);
    world.setField(hero, Action, "kind", "idle");
    game.frame();
    expect(active()).toBe(0);
    expect(beam.count).toBe(0);
  } finally {
    await game.close();
  }
}, 30000);

test("confirmed shield, head, Evo, rescue and ordnance plays survive corrections exactly once", async () => {
  const { game, world, actors, phase } = await deploy();
  try {
    const { app } = game;
    const { Outcome, Detonation } = await import("./events");
    const { damage } = await import("./evo");
    const { Tables } = await import("@takten/tables");
    const { Inventory, Shield } = await import("./items");
    const ctx = { world, tables: app.get(Tables) };
    const owner = actors[0]!,
      victim = actors[1]!;
    phase({ phase: "walking" });
    world.setField(world.getField(owner, Inventory, "evo"), Shield, "progress", 149);
    const at = world.get(owner, Transform3D);
    const identity = { actor: 1, life: 1, match: 7, generation: 1, sequence: 5 };
    const saved = world.snapshot();
    function fire() {
      const source = {
        ...identity,
        owner,
        squad: world.getField(owner, Member, "squad"),
        cause: "breacher" as const,
        zone: "head" as const,
      };
      damage(ctx, victim, source, 55);
      damage(ctx, victim, { ...source, pellet: 1 }, 5);
      for (const kind of ["knock", "revive", "respawn"])
        world.events.emit(Outcome, (e) =>
          Object.assign(e, identity, { kind, target: 2, targetLife: 1 }),
        );
      for (const [sequence, item] of ["frag", "cryo-arc", "thermite"].entries())
        world.events.emit(Detonation, (e) =>
          Object.assign(e, identity, { sequence, item, x: at.x, y: at.y, z: at.z }),
        );
      game.frame();
    }
    function colors() {
      const seen: number[] = [];
      app.presentation.query(Billboard3D, Surface3D).each((_, b, s) => {
        if (b.visible) seen.push(s.color);
      });
      return seen;
    }
    const usage = app.get(Render).effectUsage;
    fire();
    expect(usage.drawables).toBe(12);
    expect(colors().filter((c) => c === 0xffcf30)).toHaveLength(1);
    for (const tint of [0x51eaff, 0xbb7bff, 0xff4937, 0x7affb2, 0x55ffda, 0xffb445, 0x6dfaff])
      expect(colors()).toContain(tint);
    world.restore(saved);
    game.step(3);
    fire();
    world.events.emit(Outcome, (e) =>
      Object.assign(e, identity, { kind: "knock", target: 2, targetLife: 1 }),
    );
    const { Damage } = await import("./events");
    world.events.emit(Damage, (e) =>
      Object.assign(e, identity, {
        cause: "breacher",
        victim: 2,
        victimLife: 1,
        zone: "head",
        health: 1,
        pellet: 5,
      }),
    );
    game.frame();
    expect(usage.drawables).toBe(12);
    expect(colors().filter((c) => c === 0xffcf30)).toHaveLength(1);
    game.frame(45);
    expect(usage.drawables).toBe(2);
    for (let i = 0; i < 60; i++)
      world.events.emit(Outcome, (e) =>
        Object.assign(e, identity, { kind: "knock", target: 2, targetLife: 1, sequence: 100 + i }),
      );
    game.frame();
    const reserved = [...particleBindings3D(app)].filter((b) => b.kind === "ribbon").length;
    expect(usage.drawables + reserved).toBe(effectLimits.low.drawables);
    const menu = defineScene({ id: "finish" });
    registerScene(app, menu);
    enterScene(app, menu);
    expect(usage.drawables).toBe(0);
    expect(usage.triangles).toBe(0);
  } finally {
    await game.close();
  }
}, 30000);

test("ADS, walking reload and healing keep both crouched rigs moving and their gear attached", async () => {
  const { game, world, actors, poses, phase } = await deploy();
  try {
    const { Inventory, Weapon } = await import("./items");
    const { app } = game;
    const layers = animationLayers(presentationAnimation(app));
    for (const id of actors.slice(2)) world.setField(id, Life, "phase", "eliminated");
    for (const id of actors.slice(0, 2)) {
      const gun = world.spawn();
      world.add(gun, Weapon, { gun: "flurry" });
      world.set(id, Inventory, { active: "primary", guns: [gun], lastHeal: "medkit" });
      world.setField(id, Aim, "ads", true);
    }
    phase({ phase: "crouching", tangentSpeed: 2.4, travelZ: -2.4, stride: 0 });
    const boots = poses().map((p) => p.byId.get("boot.L")!.global.m23);
    function state(expected: string) {
      const seen: string[] = [];
      app.presentation.query(Model3D, AnimationStateMachine).each((id, model) => {
        if (!model.visible) return;
        const status = { state: "", phase: 0, generation: 0, transition: 0, weight: 0 };
        expect(layers.readLayer(id, "equipment", status)).toBe(true);
        expect(status.weight).toBe(1);
        seen.push(status.state);
      });
      expect(seen).toEqual([expected, expected]);
    }
    state("carbine/aim");
    for (const kind of ["reloading", "using"] as const) {
      for (const id of actors.slice(0, 2))
        world.set(id, Action, { kind, start: world.tick - 20, completeAt: world.tick + 50 });
      phase({ phase: "crouching", stride: 0.5 }, 8);
      state(kind === "using" ? "medic/action" : "carbine/action");
      for (const [i, p] of poses().entries()) {
        expect(Math.abs(p.byId.get("boot.L")!.global.m23 - boots[i]!)).toBeGreaterThan(0.08);
        expect(p.byId.get("head")!.global.m13).toBeLessThan(1.08);
      }
    }
  } finally {
    await game.close();
  }
}, 30000);

test("F10 preserves movement and ring batches, contact receipts and live combat plays until a real seek", async () => {
  const { game, world, lines, phase } = await deploy();
  try {
    const { app } = game;
    const { Touchdown } = await import("./contact");
    const { Outcome } = await import("./events");
    const bindings = () => [...particleBindings3D(app)].filter((b) => b.kind === "ribbon");
    phase({ phase: "braking" }, 3);
    const landing = () =>
      world.events.emit(Touchdown, (e) =>
        Object.assign(e, { actor: 1, life: 1, launch: 4, z: 22 }),
      );
    landing();
    world.events.emit(Outcome, (e) =>
      Object.assign(e, { kind: "knock", target: 2, targetLife: 1, sequence: 7 }),
    );
    game.frame();
    expect(bindings()).toHaveLength(8);
    expect(lines("landing-dust").count).toBe(13);
    expect(app.get(Render).effectUsage.drawables).toBe(1);
    app.setExecutionPhase("stepping_once");
    app.step();
    app.notifyTimelineSeek(1);
    app.frame(0);
    app.setExecutionPhase("playing");
    landing();
    game.frame();
    expect(bindings()).toHaveLength(8);
    expect(lines("brake-flare").count).toBe(192);
    expect(lines("landing-dust").count).toBe(13);
    expect(app.get(Render).effectUsage.drawables).toBe(1);
    app.notifyTimelineSeek(-2);
    game.frame();
    expect(bindings()).toHaveLength(8);
    expect(lines("landing-dust").count).toBe(0);
    expect(app.get(Render).effectUsage.drawables).toBe(0);
  } finally {
    await game.close();
  }
}, 30000);

test("lethal trades show gold and cracked shields only for the exposed victim's current life", async () => {
  const { game, world, actors, phase } = await deploy();
  try {
    const { app } = game;
    const { damage } = await import("./evo");
    const { Tables } = await import("@takten/tables");
    const ctx = { world, tables: app.get(Tables) };
    const owner = actors[0]!,
      exposed = actors[1]!,
      covered = actors[2]!,
      replaced = actors[3]!;
    const wall = world.spawn();
    addTransform3D(world, wall, { x: -0.75, y: 1, z: 22 });
    world.add(wall, RigidBody3D, { type: "fixed" });
    world.add(wall, Collider3D, { hx: 0.05, hy: 1, hz: 0.6 });
    world.set(covered, Transform3D, { x: -1.5, y: 0.834, z: 22 });
    world.set(replaced, Transform3D, { x: 0, y: 0.834, z: 20 });
    phase({ phase: "walking" });
    const hit = {
      actor: 1,
      life: 1,
      match: 7,
      generation: 1,
      owner,
      squad: world.getField(owner, Member, "squad"),
      cause: "carbine" as const,
      zone: "head" as const,
    };
    for (const [sequence, id] of [exposed, covered, replaced].entries()) {
      expect(damage(ctx, id, { ...hit, sequence }, 150)).toMatchObject({
        health: 100,
        shieldBroken: true,
      });
      world.setField(id, Life, "phase", "eliminated");
    }
    world.set(replaced, Life, { phase: "alive", life: 2, health: 50 });
    world.set(owner, Life, { phase: "eliminated", health: 0 });
    game.frame();
    const flashes: number[] = [];
    app.presentation
      .query(Billboard3D, Surface3D, Transform3D)
      .each((_, billboard, surface, at) => {
        if (billboard.visible && (surface.color === 0xffcf30 || surface.color === 0x51eaff)) {
          expect(at.x).toBeCloseTo(1.5, 2);
          flashes.push(surface.color);
        }
      });
    expect(flashes.sort((a, b) => a - b)).toEqual([0x51eaff, 0xffcf30]);
  } finally {
    await game.close();
  }
}, 30000);

test("jumping, slide jumps, vaults and falls release the landing layer and boots immediately", async () => {
  const { game, world, phase, poses, actors } = await deploy();
  try {
    for (const id of actors.slice(2)) world.setField(id, Life, "phase", "eliminated");
    const layers = animationLayers(presentationAnimation(game.app));
    for (const next of ["jumping", "slide_jump", "vaulting", "falling"] as const) {
      phase({ phase: "braking" }, 16);
      phase({ phase: "touchdown", landedAt: world.tick + 1 }, 1);
      phase({ phase: "walking" }, 2);
      phase({ phase: next }, 1);
      game.app.presentation.query(Model3D, AnimationStateMachine).each((id, model) => {
        if (!model.visible) return;
        const status = { state: "", phase: 0, generation: 0, transition: 0, weight: 0 };
        expect(layers.readLayer(id, "landing", status)).toBe(true);
        expect(status.weight).toBe(0);
      });
      game.frame(5);
      expect(poses()).toHaveLength(2);
      for (const p of poses())
        for (const foot of ["boot.L", "boot.R"])
          expect(p.byId.get(foot)!.global.m13).toBeGreaterThan(0.16);
    }
  } finally {
    await game.close();
  }
}, 30000);

test("sprinting after touchdown keeps the recovery overlay and alternates feet during its twelve steps", async () => {
  const { game, world, phase, poses, actors } = await deploy();
  try {
    for (const id of actors.slice(2)) world.setField(id, Life, "phase", "eliminated");
    phase({ phase: "braking" }, 16);
    phase({ phase: "touchdown", landedAt: world.tick + 1 }, 1);
    phase({ phase: "sprinting", tangentSpeed: 9, travelZ: -9, stride: 0 }, 6);
    const layers = animationLayers(presentationAnimation(game.app));
    game.app.presentation.query(Model3D, AnimationStateMachine).each((id, model) => {
      if (!model.visible) return;
      const status = { state: "", phase: 0, generation: 0, transition: 0, weight: 0 };
      expect(layers.readLayer(id, "landing", status)).toBe(true);
      expect(status.weight).toBe(1);
    });
    function lift() {
      expect(poses()).toHaveLength(2);
      return poses().map(
        (p) => p.byId.get("boot.L")!.global.m13 - p.byId.get("boot.R")!.global.m13,
      );
    }
    const first = lift();
    for (const id of actors.slice(0, 2)) world.setField(id, Motion, "stride", 0.5);
    game.frame();
    const second = lift();
    for (const [i, delta] of first.entries()) {
      expect(Math.abs(delta)).toBeGreaterThan(0.08);
      expect(Math.sign(delta)).toBe(-Math.sign(second[i]!));
    }
  } finally {
    await game.close();
  }
}, 30000);

test("worldPixelScale supports both orthographic and perspective cameras and gunplay/beacon VFX remain strictly bounded", async () => {
  const { worldPixelScale } = await import("./trails");
  const { affine3D, detSin, detCos } = await import("@takten/math");
  const { view3D } = await import("@takten/render");
  const { Decal3D, Primitive3D } = await import("@takten/graphics3d");
  const { Outcome, Detonation } = await import("./events");
  const { Inventory, Weapon } = await import("./items");
  const { Source } = await import("./layout");

  // 1. Dual-projection pixel scale check
  const ortho = view3D({
    viewport: { x: 0, y: 0, width: 1280, height: 720 },
    clearColor: 0,
    pose: affine3D.identity(),
    projection: { kind: "orthographic", height: 24, near: 0.1, far: 200 },
  });
  expect(worldPixelScale(ortho, 0, 0, -20)).toBeCloseTo(24 / 720, 6);

  const fovY = Math.PI / 3;
  const persp = view3D({
    viewport: { x: 0, y: 0, width: 1280, height: 720 },
    clearColor: 0,
    pose: affine3D.identity(),
    projection: { kind: "perspective", fovY, near: 0.1, far: 500 },
  });
  const expectedAt30 = (2 * (detSin(fovY / 2) / detCos(fovY / 2)) * 30) / 720;
  expect(worldPixelScale(persp, 0, 0, -30)).toBeCloseTo(expectedAt30, 6);
  expect(worldPixelScale(persp, 0, 0, -60)).toBeCloseTo(expectedAt30 * 2, 6);

  // 2. Muzzle flash, point light fade, tracers, casings, bounded Decal3D pool & beacon beams
  const { game, world, actors, phase } = await deploy();
  try {
    const { app } = game;
    const owner = actors[0]!;
    const gun = world.spawn();
    world.add(gun, Weapon, { gun: "carbine", loaded: 24 });
    world.set(owner, Inventory, { active: "primary", guns: [gun] });
    world.set(owner, Aim, { endX: 0, endY: 1, endZ: -20 });
    phase({ phase: "walking" }, 2);

    const match = world.query(Match).first();
    const id = {
      match: world.getField(match, Match, "id"),
      actor: 1,
      life: 1,
      generation: world.getField(owner, Member, "generation"),
    };
    world.events.emit(Outcome, (e) =>
      Object.assign(e, id, { kind: "shot", weapon: "carbine", sequence: 101 }),
    );
    game.frame();

    const tracerBatch = [...particleBindings3D(app)].find(
      (b) => b.kind === "beam" && b.particles.emitter === "bullet-tracers",
    );
    const casingBatch = [...particleBindings3D(app)].find(
      (b) => b.kind === "mesh" && b.particles.emitter === "shell-casings",
    );
    const flashLightBatch = [...particleBindings3D(app)].find(
      (b) => b.kind === "light" && b.particles.emitter === "flash-lights",
    );
    const emberBatch = [...particleBindings3D(app)].find(
      (b) => b.kind === "billboard" && b.particles.emitter === "muzzle-embers",
    );
    const windBatch = [...particleBindings3D(app)].find(
      (b) => b.kind === "billboard" && b.particles.emitter === "wind-motes",
    );
    if (tracerBatch?.kind !== "beam") throw Error("Missing bullet-tracers");
    if (casingBatch?.kind !== "mesh") throw Error("Missing shell-casings");
    if (flashLightBatch?.kind !== "light") throw Error("Missing flash-lights");
    if (emberBatch?.kind !== "billboard") throw Error("Missing muzzle-embers");
    if (windBatch?.kind !== "billboard") throw Error("Missing wind-motes");
    expect(tracerBatch.particles.count).toBe(1);
    expect(casingBatch.particles.count).toBe(1);
    expect(flashLightBatch.particles.count).toBe(1);
    expect(flashLightBatch.particles.value("intensity", 0)).toBeGreaterThan(0.5);
    expect(emberBatch.particles.count).toBeGreaterThanOrEqual(1);

    // Muzzle flash native light particle fades out within 5 frames
    game.frame(5);
    expect(flashLightBatch.particles.count).toBe(0);

    // Emit 30 visible detonations -> Decal3D ring buffer remains strictly bounded <= 20
    const at = world.get(owner, Transform3D);
    for (let s = 1; s <= 30; s++) {
      world.events.emit(Detonation, (e) =>
        Object.assign(e, id, {
          sequence: 200 + s,
          item: "frag",
          x: at.x + (s % 5) * 0.25,
          y: at.y,
          z: at.z - 5,
        }),
      );
      game.frame();
    }
    expect(app.presentation.query(Decal3D).count()).toBe(20);

    // Care package & recovery beacon sky-pillar beams + rising motes appear when active
    const pkg = world.spawn();
    addTransform3D(world, pkg, { x: 10, y: 0, z: 10 });
    world.add(pkg, Source, {
      kind: "package",
      state: "falling",
      key: "package-test",
      landing: world.tick + 300,
    });
    const recovery = world.spawn();
    addTransform3D(world, recovery, { x: 14, y: 0, z: 10 });
    world.add(recovery, RecoveryRight, {
      match,
      squad: world.getField(owner, Member, "squad"),
      victim: 2,
      life: 1,
      state: "available",
    });
    game.frame(2);
    let pillars = 0;
    app.presentation.query(Primitive3D).each((_, prim) => {
      if (prim.kind === "cylinder" && prim.visible) pillars++;
    });
    expect(pillars).toBeGreaterThanOrEqual(4);
    const beaconMoteBatch = [...particleBindings3D(app)].find(
      (b) => b.kind === "billboard" && b.particles.emitter === "beacon-motes",
    );
    if (beaconMoteBatch?.kind !== "billboard") throw Error("Missing beacon-motes");
    expect(beaconMoteBatch.particles.count).toBeGreaterThanOrEqual(1);
  } finally {
    await game.close();
  }
}, 30000);

test("unarmed sprint, hand-over-hand climbing, vaulting and skydive drive crisp upper-body 3D IK and poses", async () => {
  const { game, world, actors, poses, phase } = await deploy();
  try {
    const { Inventory } = await import("./items");
    const { app } = game;
    const layers = animationLayers(presentationAnimation(app));
    const hero = actors[0]!;
    for (const id of actors.slice(1)) world.setField(id, Life, "phase", "eliminated");
    world.set(hero, Inventory, { active: "holstered", guns: [] });

    // 1. Unarmed Sprint: opposite-phase arm-leg pump across stride = 0, 0.25, 0.5
    phase({ phase: "sprinting", tangentSpeed: 6, travelX: 0, travelZ: -6, yaw: 0, stride: 0 }, 10);
    const s0 = poses()[0]!;
    const l0z = s0.byId.get("leftHand")!.global.m23;
    const r0z = s0.byId.get("rightHand")!.global.m23;
    expect(l0z - r0z).toBeGreaterThan(0.35);
    const status = { state: "", phase: 0, generation: 0, transition: 0, weight: 0 };
    app.presentation.query(Model3D, AnimationStateMachine).each((id, model) => {
      if (model.visible && layers.readLayer(id, "equipment", status)) {
        expect(status.weight).toBe(0);
      }
    });

    phase(
      { phase: "sprinting", tangentSpeed: 6, travelX: 0, travelZ: -6, yaw: 0, stride: 0.25 },
      2,
    );
    const s25 = poses()[0]!;
    expect(s25.byId.get("leftHand")!.global.m23).toBeLessThan(l0z);
    expect(s25.byId.get("rightHand")!.global.m23).toBeGreaterThan(r0z);

    phase({ phase: "sprinting", tangentSpeed: 6, travelX: 0, travelZ: -6, yaw: 0, stride: 0.5 }, 2);
    const s50 = poses()[0]!;
    const l50z = s50.byId.get("leftHand")!.global.m23;
    const r50z = s50.byId.get("rightHand")!.global.m23;
    expect(r50z - l50z).toBeGreaterThan(0.35);

    // 2. Wall Climbing: alternating hand-over-hand overhead climb > 1.55m
    phase(
      {
        phase: "climbing",
        tangentSpeed: 0,
        travelX: 0,
        travelZ: 0,
        yaw: 0,
        climbNormalX: 0,
        climbNormalZ: 1,
        climbTicks: 20,
        climbStamina: 48,
      },
      10,
    );
    let maxHandY = 0;
    let minDiff = Infinity;
    let maxDiff = -Infinity;
    for (let f = 0; f < 30; f++) {
      game.frame(1);
      const p = poses()[0]!;
      const ly = p.byId.get("leftHand")!.global.m13;
      const ry = p.byId.get("rightHand")!.global.m13;
      maxHandY = Math.max(maxHandY, ly, ry);
      minDiff = Math.min(minDiff, ly - ry);
      maxDiff = Math.max(maxDiff, ly - ry);
    }
    expect(maxHandY).toBeGreaterThan(1.55);
    expect(minDiff).toBeLessThan(-0.18);
    expect(maxDiff).toBeGreaterThan(0.18);

    // 3. Vaulting: both hands reach down/forward onto the ledge lip
    phase({ phase: "vaulting", tangentSpeed: 4, travelZ: -4, yaw: 0 }, 12);
    const vaultPose = poses()[0]!;
    expect(vaultPose.byId.get("leftHand")!.global.m23).toBeLessThan(-0.2);
    expect(vaultPose.byId.get("rightHand")!.global.m23).toBeLessThan(-0.2);
    expect(vaultPose.byId.get("leftHand")!.global.m13).toBeLessThan(1.18);

    // 4. Skydive: swept-back athletic Glide vs streamlined Dive
    phase({ phase: "descending", yaw: 0, pitch: 0, bank: 0, tangentSpeed: 28, travelZ: -28 }, 14);
    const glide = poses()[0]!;
    expect(glide.byId.get("head")!.global.m23).toBeLessThan(-0.3);
    expect(glide.byId.get("leftHand")!.global.m03).toBeLessThan(-0.6);
    expect(
      glide.byId.get("leftHand")!.global.m23 - glide.byId.get("shoulder.left")!.global.m23,
    ).toBeGreaterThan(0.18);

    phase(
      { phase: "descending", yaw: 0, pitch: 32767, bank: 0, tangentSpeed: 42, travelZ: -24 },
      14,
    );
    const dive = poses()[0]!;
    expect(dive.byId.get("head")!.global.m13).toBeLessThan(0.65);
  } finally {
    await game.close();
  }
}, 30000);
