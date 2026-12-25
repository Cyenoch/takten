import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Senses3D } from "@takten/ai/spatial";
import { NULL_ENTITY } from "@takten/ecs";
import { NavAgent3D } from "@takten/navigation/spatial";
import { AnimationStateMachine } from "@takten/animation";
import { Model3D } from "@takten/graphics3d";
import { detHypot } from "@takten/math";
import { Collider3D, Physics3D, RigidBody3D } from "@takten/physics3d";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Action, buttons, Intent, Motion } from "./control";
import { actorWithinHorizon } from "./display";
import { Inventory, Ordnance, Shield, Weapon } from "./items";
import { Bot } from "./layout";
import { Life, Match } from "./match";
import { localLaunch } from "./play";

test("Apex bots heal behind cover via request='use', lob ordnance via buttons.throw, and switch weapons by range", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app } = game;
    const { world } = app;
    const match = world.query(Match).first();
    world.setField(match, Match, "phase", "loading");
    localLaunch(app, match, "solo");

    const roster = world.get(match, Match).roster;
    const bot = roster[1]!;
    const enemy = roster[2]!;

    // Place bot and enemy on the flat patrol corridor [88..148] x [24..40] (y = 0)
    const setupGrounded = (id: typeof bot, x: number, z: number) => {
      world.set(id, Motion, { phase: "walking", landedAt: 1, launchedAt: 1 });
      world.set(id, Transform3D, { x, y: 0.84, z });
      if (!world.has(id, RigidBody3D)) world.add(id, RigidBody3D, { type: "kinematic" });
      if (!world.has(id, Collider3D))
        world.add(id, Collider3D, {
          shape: "capsule",
          radius: 0.44,
          halfHeight: 0.38,
          membership: 2,
          filter: 1,
        });
    };

    world.setField(match, Match, "phase", "active");
    // Step once so installBots equips Bot / NavAgent3D / Senses3D, then place grounded motor
    app.step();
    setupGrounded(bot, 100, 32);
    setupGrounded(enemy, 116, 32);
    app.step(); // play.ts place(bot) & place(enemy) attach CharacterMotor3D

    // 1. Cover Healing: wounded bot out of sightline triggers intent.request === "use" and crouches
    const evoId = world.getField(bot, Inventory, "evo");
    world.setField(evoId, Shield, "charge", 10);
    world.setField(bot, Life, "health", 50);
    world.mutate(bot, Inventory, (kit) => {
      kit.items.set(0, "cell");
      kit.quantities.set(0, 2);
      kit.items.set(1, "medkit");
      kit.quantities.set(1, 1);
    });
    // Ensure bot doesn't see enemy directly (look away & reset senses)
    world.set(bot, Senses3D, { known: false, visible: false, target: NULL_ENTITY });
    world.setField(bot, NavAgent3D, "footOffset", 0.84);

    // Freeze play.ts equipment consumption on this frame to inspect Intent directly
    app.setSystemEnabled("update", "royale.advance", false);
    app.step();

    expect(world.getField(bot, Intent, "request")).toBe("use");
    expect(world.getField(bot, Intent, "from")).toBe(0);
    expect(world.getField(bot, Intent, "levels") & buttons.crouch).toBeTruthy();

    // Verify with royale.advance enabled that the heal action actually starts ("using")
    world.setField(bot, Life, "health", 50);
    world.setField(evoId, Shield, "charge", 10);
    app.setSystemEnabled("update", "royale.advance", true);
    app.step();
    expect(world.getField(bot, Action, "kind")).toBe("using");

    // 2. Tactical Ordnance: restore bot health/shield, place cover wall between bot & enemy at 16m, give frag
    world.setField(bot, Action, "kind", "idle");
    world.setField(bot, Life, "health", 100);
    world.setField(evoId, Shield, "charge", 50);
    world.mutate(bot, Inventory, (kit) => {
      kit.items.set(0, "frag");
      kit.quantities.set(0, 1);
      kit.quantities.set(1, 0);
    });

    const coverWall = world.spawn();
    addTransform3D(world, coverWall, { x: 108, y: 1.5, z: 32 });
    world.add(coverWall, RigidBody3D, { type: "fixed" });
    world.add(coverWall, Collider3D, { hx: 0.4, hy: 1.5, hz: 4 });
    app.step();

    // Enemy is behind cover at 16m, known via noise memory (known = true, visible = false)
    world.set(bot, Senses3D, {
      known: true,
      visible: false,
      evidence: "noise",
      target: enemy,
      lastX: 116,
      lastY: 0.84,
      lastZ: 32,
      lastStep: world.tick,
    });
    app.setSystemEnabled("update", "royale.advance", false);
    app.step();

    expect(world.getField(bot, Intent, "levels") & buttons.throw).toBeTruthy();
    expect(world.getField(bot, Intent, "dirX")).toBeGreaterThan(0.5);
    expect(world.getField(bot, Intent, "dirY")).toBeGreaterThan(0);

    // Enable royale.advance to prime and release a live Ordnance projectile on the next step
    app.setSystemEnabled("update", "royale.advance", true);
    app.step(); // primes throwing
    expect(world.getField(bot, Action, "kind")).toBe("throwing");
    app.step(); // releases frag with computed arc
    expect(world.query(Ordnance).count()).toBe(1);

    // 3. Distance-band weapon switching + strafe cadence
    world.destroyImmediate(coverWall);
    const liveOrdnance: (typeof coverWall)[] = [];
    world.query(Ordnance).each((id) => liveOrdnance.push(id));
    for (const id of liveOrdnance) world.destroyImmediate(id);
    const shotgun = world.spawn();
    world.add(shotgun, Weapon, { gun: "breacher", loaded: 5 });
    const sniper = world.spawn();
    world.add(sniper, Weapon, { gun: "summit-bolt", optic: "optic-3x", loaded: 5 });
    world.mutate(bot, Inventory, (kit) => {
      kit.guns.set(0, shotgun);
      kit.guns.set(1, sniper);
      kit.active = "secondary";
    });
    app.setSystemEnabled("update", "royale.advance", false);
    const botPos = world.get(bot, Transform3D);
    app.get(Physics3D).teleport(enemy, { x: botPos.x + 8, y: 0.84, z: botPos.z }, "clear");
    app.step();
    app.setSystemEnabled("update", "royale.advance", true);
    world.set(bot, Senses3D, {
      known: true,
      visible: true,
      evidence: "sight",
      target: enemy,
      lastX: botPos.x + 8,
      lastY: 0.84,
      lastZ: botPos.z,
      lastStep: world.tick,
    });
    app.step();
    expect(world.getField(bot, Inventory, "active")).toBe("primary");
    expect(world.getField(bot, Bot, "mode")).toBe("fight");
    expect(Math.abs(world.getField(bot, Intent, "moveZ"))).toBeGreaterThan(1000);

    // Long range (48m) -> switches to sniper (secondary)
    app.setSystemEnabled("update", "royale.advance", false);
    app.get(Physics3D).teleport(enemy, { x: botPos.x + 48, y: 0.84, z: botPos.z }, "clear");
    app.step();
    app.setSystemEnabled("update", "royale.advance", true);
    world.set(bot, Senses3D, {
      known: true,
      visible: true,
      evidence: "sight",
      target: enemy,
      lastX: botPos.x + 48,
      lastY: 0.84,
      lastZ: botPos.z,
      lastStep: world.tick,
    });
    app.step();
    expect(world.getField(bot, Inventory, "active")).toBe("secondary");
  } finally {
    await game.close();
  }
}, 30000);

test("active bots remain continuously visible behind poles/cover up to 180m and never teleport per step", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app } = game;
    const { world, presentation } = app;
    const { elevation } = await import("./valley");
    const match = world.query(Match).first();
    world.setField(match, Match, "phase", "loading");
    localLaunch(app, match, "solo");

    const roster = world.get(match, Match).roster;
    const human = roster[0]!;
    const trackedBots = [roster[2]!, roster[4]!, roster[6]!] as const;
    const placements = [
      { x: 100, z: 32 },
      { x: 100, z: -13 }, // 45 m north of player (beyond 24m/38m top-down reach!)
      { x: 210, z: 32 }, // 110 m east (perpendicular outside narrow sight cone!)
      { x: 100, z: 207 }, // 175 m south (behind player, within 260m 3D horizon)
    ] as const;

    world.setField(match, Match, "phase", "active");
    const placeOp = (id: typeof human, x: number, z: number) => {
      const y = elevation(x, z) + 0.84;
      world.set(id, Motion, { phase: "walking", landedAt: 1, launchedAt: 1 });
      world.set(id, Transform3D, { x, y, z });
    };
    placeOp(human, placements[0].x, placements[0].z);
    for (let i = 0; i < trackedBots.length; i++) {
      placeOp(trackedBots[i]!, placements[i + 1]!.x, placements[i + 1]!.z);
    }

    // Place a thin pole/pillar directly between player and the 45m bot that would fail waist-high raycasts
    const pole = world.spawn();
    addTransform3D(world, pole, { x: 100, y: elevation(100, 12) + 1.5, z: 12 });
    world.add(pole, RigidBody3D, { type: "fixed" });
    world.add(pole, Collider3D, { hx: 0.35, hy: 1.5, hz: 0.35 });

    // Initial step spawns motor bodies; ensure all other non-tracked entrants are eliminated so visible count reflects human + 3 bots
    app.step();
    for (const id of roster) {
      if (id !== human && !trackedBots.includes(id)) {
        world.setField(id, Life, "phase", "eliminated");
      }
    }
    game.frame();

    const prevPos = trackedBots.map((id) => ({ ...world.get(id, Transform3D) }));
    const visibleBodies = () => {
      let count = 0;
      presentation.query(Model3D, AnimationStateMachine).each((_, model) => {
        if (model.visible) count++;
      });
      return count;
    };

    // Run 180 live frames (3 seconds): zero bot blink/vanish and zero per-step teleports
    for (let f = 0; f < 180; f++) {
      game.frame();
      const playerPos = world.get(human, Transform3D);
      for (let i = 0; i < trackedBots.length; i++) {
        const id = trackedBots[i]!;
        if (world.getField(id, Life, "phase") === "eliminated") continue;
        const pos = world.get(id, Transform3D);
        const stepDist = detHypot(
          detHypot(pos.x - prevPos[i]!.x, pos.y - prevPos[i]!.y),
          pos.z - prevPos[i]!.z,
        );
        expect(stepDist).toBeLessThanOrEqual(0.35);
        expect(actorWithinHorizon(playerPos.x, playerPos.y, playerPos.z, pos.x, pos.y, pos.z)).toBe(
          true,
        );
        prevPos[i] = { ...pos };
      }
      // At least 4 operator bodies (plus equipped held/mag parts) stay continuously visible every frame
      expect(visibleBodies()).toBeGreaterThanOrEqual(4);
    }
  } finally {
    await game.close();
  }
}, 30000);
