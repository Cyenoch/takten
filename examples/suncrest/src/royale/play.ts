import { attachments, flight, motion, ordnance, sights, surfaces, weapons } from "@project/tables";
import { makeNoise3D } from "@takten/ai/spatial";
import type { App, Plugin } from "@takten/core";
import {
  defineBinaryResource,
  enumField,
  NULL_ENTITY,
  Read,
  type ComponentSnapshot,
  type EntityId,
  type World,
} from "@takten/ecs";
import { detAtan2, detCos, detHypot, detSin, v2 } from "@takten/math";
import { NavAgent3D } from "@takten/navigation/spatial";
import {
  CharacterMotor3D,
  CharacterController3D,
  RigidBody3D,
  Collider3D,
  createHitBuffer3D,
  Physics3D,
} from "@takten/physics3d";
import { onSceneEnter, requestScene, type SceneContext } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { addTransform3D, Transform3D } from "@takten/transform";
import { stepAds, stepRecoilView } from "./ads";
import { along, resolveAim } from "./aim";
import { draw, finishReload, startReload } from "./arsenal";
import { weaponStats } from "./attachments";
import { boardCarrier, carrierMap, carrierStep, seatPosition } from "./carrier";
import { occupancy, stationCover, terrain } from "./compound";
import { Action, Aim, buttons, Intent, Motion, OperatorView } from "./control";
import { Footstep } from "./contact";
import { Outcome } from "./events";
import { finishHeal, spawnProtection, startHeal } from "./evo";
import { HitFeedback, resolveFirefights, type AcceptedShot } from "./firefight";
import { bindHitboxes, Hitboxes } from "./hitboxes";
import { accessible, cancelAction, transfer, type LootContext } from "./inventory";
import { Inventory, Pickup, Weapon } from "./items";
import { Deployment, Source } from "./layout";
import { createLifecycle } from "./lifecycle";
import { driveOperator, operatorMotor } from "./locomotion";
import { lootContext, openBin } from "./loot";
import { entrants, Life, Match, Member, modes, RecoveryRight } from "./match";
import { operation } from "./orders";
import { ordnanceSystem } from "./ordnance";
import { freezeRoster, roster, type Entry } from "./roster";
import { flightCourse } from "./skydive";
import { valleyMap, valleyScene } from "./valley";

export const Selection = defineBinaryResource("RoyaleSelection", {
  mode: enumField(["lobby", ...modes]),
});
export function enlist(app: App, context: SceneContext, match: EntityId) {
  const { world } = app;
  const tables = app.get(Tables);
  const actors = Array.from({ length: entrants }, (_, slot) => {
    const actor = context.spawn();
    addTransform3D(world, actor, { y: 200 });
    world.add(actor, Member, { slot, actor: slot + 1 });
    world.add(actor, Life);
    world.add(actor, Action);
    world.add(actor, Aim);
    world.add(actor, Intent);
    world.add(actor, Motion);
    world.add(actor, OperatorView);
    world.add(actor, Inventory);
    spawnProtection({ world, tables }, actor);
    return actor;
  });
  world.set(match, Match, { phase: "loading", roster: actors });
  return actors;
}
export function launch(app: App, match: EntityId, places: ReturnType<typeof roster>) {
  const { world } = app;
  freezeRoster(world, match, places);
  const ship = boardCarrier(world, match, app.get(Tables), world.tick);
  for (const [slot, id] of world.get(match, Match).roster.entries())
    world.set(id, Transform3D, seatPosition(ship, slot));
}
export function localLaunch(app: App, match: EntityId, mode: Entry) {
  app.world.resource(Selection).mode = mode;
  launch(
    app,
    match,
    roster(mode, [{ members: ["local"], mode }], [{ seat: 1, playerId: "local" }]),
  );
}
export function replayMatch(world: World, lobby: boolean) {
  if (lobby) world.resource(Selection).mode = "lobby";
  requestScene(world, valleyScene);
}

export function nearby(ctx: LootContext, actor: EntityId) {
  const { world } = ctx;
  const at = world.get(actor, Transform3D);
  let best = Infinity,
    anchor = NULL_ENTITY;
  function consider(id: EntityId, floor: number) {
    const p = world.get(id, Transform3D);
    const d = (at.x - p.x) ** 2 + (at.y - p.y) ** 2 + (at.z - p.z) ** 2;
    if (d < best && d <= 4 && accessible({ ...ctx, unlocked: () => true }, actor, id, floor)) {
      anchor = id;
      best = d;
    }
  }
  world.query(Read(RecoveryRight), Read(Inventory)).each((id, right) => consider(id, right.floor));
  world.query(Read(Source)).each((id, s) => {
    if (s.state === "sealed") consider(id, s.floor);
  });
  world.query(Read(Pickup)).each((id, p) => {
    if (p.quantity && (!p.source || ctx.unlocked(p.source))) consider(p.source || id, p.floor);
  });
  return anchor;
}
function interact(ctx: LootContext, actor: EntityId, sequence: number, step: number) {
  const { world } = ctx;
  const anchor = nearby(ctx, actor);
  if (!anchor || world.has(anchor, RecoveryRight)) return;
  if (world.has(anchor, Source) && openBin(ctx, actor, anchor)) return;
  const rows: EntityId[] = [];
  world.query(Read(Pickup)).each((id, p) => {
    if (p.quantity && (p.source || id) === anchor) rows.push(id);
  });
  rows.sort((a, b) => world.getField(a, Pickup, "slot") - world.getField(b, Pickup, "slot"));
  for (const id of rows) {
    const row = world.get(id, Pickup);
    const result = transfer(ctx, {
      actor,
      life: world.getField(actor, Life, "life"),
      generation: world.getField(actor, Member, "generation"),
      sequence,
      revision: world.getField(actor, Inventory, "revision"),
      operation: {
        kind: "take",
        slot: row.slot,
        source: id,
        quantity: row.quantity,
        revision: row.revision,
      },
    });
    if (
      result.ok &&
      result.inventory.active === "holstered" &&
      result.inventory.guns[0] &&
      world.getField(actor, Action, "kind") !== "using"
    )
      draw(ctx, actor, "primary", step);
  }
}

function equipment(
  ctx: LootContext,
  actor: EntityId,
  input: ComponentSnapshot<typeof Intent.schema>,
  sequence: number,
) {
  const { world, tables } = ctx;
  const step = world.tick + 1;
  const pressed = input.levels & ~world.getField(actor, Action, "previousLevels");
  const currentKind = world.getField(actor, Action, "kind");
  if (currentKind === "using") {
    const kitNow = world.get(actor, Inventory);
    const hasGrenade = kitNow.items.some(
      (item, idx) => kitNow.quantities[idx]! > 0 && tables.has(ordnance, item),
    );
    if (
      pressed & (buttons.fire | buttons.ads) ||
      (hasGrenade && pressed & buttons.throw) ||
      input.request === "draw" ||
      input.request === "holster" ||
      input.request === "inspect" ||
      pressed & buttons.cancel
    ) {
      cancelAction(world, actor);
    }
  }
  if (input.request === "inspect" || pressed & buttons.cancel) cancelAction(world, actor);
  if (input.request === "draw") draw(ctx, actor, input.to === 0 ? "primary" : "secondary", step);
  if (input.request === "holster") draw(ctx, actor, "holstered", step);
  if (input.request === "use") startHeal(ctx, actor, input.from, step, sequence);
  if (pressed & buttons.interact) interact(ctx, actor, sequence, step);
  if (input.levels & buttons.reload) startReload(ctx, actor, step, sequence);
  const op = operation(input);
  if (op)
    transfer(ctx, {
      actor,
      sequence,
      generation: world.getField(actor, Member, "generation"),
      life: world.getField(actor, Life, "life"),
      revision: input.destinationRevision,
      operation: op,
    });
  const kitAfter = world.get(actor, Inventory);
  if (
    !input.captured &&
    kitAfter.active === "holstered" &&
    world.getField(actor, Action, "kind") === "idle" &&
    !(input.levels & buttons.throw) &&
    input.request !== "holster" &&
    pressed & (buttons.fire | buttons.ads)
  ) {
    const fallback = kitAfter.guns[0] ? "primary" : kitAfter.guns[1] ? "secondary" : undefined;
    if (fallback) draw(ctx, actor, fallback, step);
  }
}

function bindMatch(app: App, match: EntityId) {
  const { world } = app,
    tables = app.get(Tables),
    physics = app.get(Physics3D);
  const map = valleyMap(tables),
    ctx = lootContext(app, map);
  const body = tables.get(motion, "operator"),
    sky = tables.get(flight, "skydive");
  const game = world.get(match, Match);
  const life = createLifecycle(app, world, match, terrain(app, map));
  const targets = bindHitboxes(app);
  const projectiles = ordnanceSystem({ ...ctx, match: game.id });
  const shots: AcceptedShot[] = [];
  const aimHit = createHitBuffer3D();
  const lake = map.districts.find((site) => site.id === "basin")!;
  const cover = stationCover(world, map);
  function ground(id: EntityId) {
    const step = world.tick + 1;
    const member = world.get(id, Member),
      input = world.get(id, Intent),
      view = world.get(id, OperatorView);
    const sequence = member.controller === "human" && view.sequence ? view.sequence : step;
    if (member.controller === "bot" && world.has(id, NavAgent3D)) {
      const { vx, vz } = world.get(id, NavAgent3D);
      if (vx || vz) {
        input.moveX = Math.round(v2.clamp(vx / body.pace, -1, 1) * 32767);
        input.moveZ = Math.round(v2.clamp(vz / body.pace, -1, 1) * 32767);
      }
    }
    if (input.captured) {
      input.levels &= buttons.sprint | buttons.crouch | buttons.jump | buttons.cancel;
      input.aim = "none";
      input.lurch = 0;
    }
    const health = world.get(id, Life);
    if (health.phase === "alive") equipment(ctx, id, input, sequence);
    const kit = world.get(id, Inventory);
    const gunId =
      kit.active === "holstered" ? NULL_ENTITY : kit.guns[kit.active === "primary" ? 0 : 1]!;
    const gun = gunId ? world.get(gunId, Weapon) : undefined;
    const stats = gun
      ? weaponStats(tables, gun, input.zoom || world.getField(id, Aim, "zoom"))
      : undefined;
    const at = world.get(id, Transform3D);
    const half = physics.character(id)?.halfHeight ?? body.standingHalfHeight;
    const feet = {
      ...at,
      y: at.y - body.radius - half,
    };
    const eyeHeight = at.y + half + body.radius - 0.15;
    const place = occupancy(map, feet);
    const aim = world.get(id, Aim);
    const axis = { x: input.dirX, y: input.dirY, z: input.dirZ };
    const ray =
      input.aim === "ray"
        ? {
            origin: { x: input.originX, y: input.originY, z: input.originZ },
            direction: axis,
            x: input.pointerX,
            y: input.pointerY,
            edge: input.edge,
            metres: 1200,
          }
        : undefined;
    const hip = tables.get(sights, "hip");
    let dx = 0;
    let dy = 0;
    let dz = 0;
    if (ray) {
      const exclude = cover[place.index]?.[place.floor]
        ? [id, ...cover[place.index]![place.floor]!]
        : id;
      const blocked = physics.rayFirst(ray.origin, axis, 1200, aimHit, { layers: 1, exclude });
      const target =
        blocked && !aimHit.initialOverlap
          ? aimHit.point
          : along(ray.origin, axis, stats?.range ?? hip.reach);
      dx = target.x - at.x;
      dy = target.y - eyeHeight;
      dz = target.z - at.z;
    } else if (input.aim === "direction" && (axis.x || axis.y || axis.z)) {
      dx = axis.x;
      dy = axis.y;
      dz = axis.z;
    } else {
      dx = input.moveX;
      dz = input.moveZ;
    }
    if (dx || dz) world.setField(id, Motion, "yaw", detAtan2(-dx, -dz));
    const yaw = world.getField(id, Motion, "yaw");
    const throwing = world.getField(id, Action, "kind") === "throwing";
    if (input.captured && throwing) cancelAction(world, id);
    else if (input.levels & buttons.throw) {
      const index = kit.items.findIndex(
        (item, idx) => kit.quantities[idx]! > 0 && tables.has(ordnance, item),
      );
      if (index >= 0) {
        if (world.getField(id, Action, "kind") === "reloading") cancelAction(world, id);
        projectiles.prime(id, index, step, sequence);
      }
    } else if (throwing) {
      const dirLen = detHypot(detHypot(axis.x, axis.y), axis.z);
      const launchVel =
        (input.aim === "direction" || input.aim === "ray") && dirLen > 1e-4
          ? {
              x: (axis.x / dirLen) * 20,
              y: Math.max(2.5, (axis.y / dirLen) * 20 + 4.5),
              z: (axis.z / dirLen) * 20,
            }
          : { x: -detSin(yaw) * 14, y: 6, z: -detCos(yaw) * 14 };
      const launched = projectiles.release(id, step, launchVel);
      if (launched && kit.active !== "holstered") {
        world.setField(id, Action, "weaponReadyAt", step + 6);
      }
    }
    const action = world.get(id, Action);
    const previous = action.previousLevels;
    const sight =
      gun && stats
        ? stepAds(
            tables,
            aim,
            action,
            {
              gun: tables.get(weapons, stats.id),
              stock: tables.tryGet(attachments, gun.stock),
              optic: tables.tryGet(attachments, gun.optic),
              barrel: tables.tryGet(attachments, gun.barrel),
            },
            {
              levels: input.levels,
              allowed:
                health.phase === "alive" &&
                world.getField(id, Motion, "phase") !== "sliding" &&
                !(input.levels & buttons.reload),
              ownership: input.captured ? "captured" : "play",
              mode: input.toggle ? "toggle" : "hold",
              zoom: input.zoom,
            },
          )
        : undefined;
    if (!sight) {
      aim.ads = false;
      aim.blend = 0;
      aim.zoom = 1;
    }
    action.previousLevels = previous;
    if (input.captured) {
      action.bufferedGun = NULL_ENTITY;
      action.bufferedSequence = 0;
    }
    world.set(id, Action, action);
    world.set(id, Aim, aim);
    const viewUpdate: Partial<ComponentSnapshot<typeof OperatorView.schema>> = {
      sightHeight: sight?.height ?? hip.height,
      reach: sight?.reach ?? hip.reach,
      cone: sight?.cone ?? hip.cone,
      spread: sight?.spread ?? 0,
      toggle: input.toggle,
    };
    if (member.controller !== "human" || view.wireGeneration > 0 || input.aim === "ray") {
      const planar = detHypot(dx, dz);
      if (planar > 1e-6) viewUpdate.heading = detAtan2(-dx, -dz);
      if (input.aim === "direction" || input.aim === "ray") {
        viewUpdate.pitch = v2.clamp(detAtan2(dy, planar), -0.65, 0.8);
      }
    }
    world.set(id, OperatorView, viewUpdate);
    const sample = ray ?? (input.aim === "direction" ? { direction: axis } : undefined);
    const solution = resolveAim(
      targets,
      id,
      {
        range: stats?.range ?? hip.reach,
        spread: sight?.spread ?? 0,
        reach: sight?.reach ?? hip.reach,
        cone: sight?.cone ?? hip.cone,
        recoilX: gun?.recoilX ?? 0,
        recoilY: gun?.recoilY ?? 0,
        visible: () => true,
        cutaway: cover[place.index]?.[place.floor],
      },
      sample,
      { kind: "server" },
      member.controller === "human" &&
        view.wireGeneration &&
        view.viewTick >= targets.placement &&
        view.viewTick >= targets.revision
        ? {
            tick: view.viewTick,
            fraction: view.viewFraction,
            reason: "requested",
            revision: targets.revision,
          }
        : undefined,
    );
    const surface =
      place.index >= 0
        ? "hard"
        : Math.abs(at.x - lake.x) < 22 && Math.abs(at.z - lake.z) < 22
          ? "water"
          : "earth";
    const stride = world.getField(id, Motion, "stride");
    const result = driveOperator(
      world,
      id,
      world.getField(id, CharacterMotor3D, "generation"),
      physics,
      physics.staticMotor(id),
      body,
      {
        frame: {
          step,
          sequence,
          view: solution?.view ?? { tick: world.tick, fraction: 0 },
          generation: member.generation,
          input,
          controlled: member.controller === "bot" || member.controller === "human",
          canFire: !!solution,
          sightResolved: true,
          gun:
            gun && stats
              ? { id: gunId, weapon: gun, stats: { ...stats, strafe: sight!.strafe } }
              : undefined,
          surface: tables.get(surfaces, surface),
        },
      },
    );
    const nextStride = world.getField(id, Motion, "stride");
    if (result && Math.floor(nextStride * 2) !== Math.floor(stride * 2)) {
      world.events.emit(Footstep, (e) =>
        Object.assign(e, {
          actor: id,
          surface,
          tag: world.getField(id, CharacterController3D, "groundSurface"),
          support: world.getField(id, CharacterMotor3D, "support"),
          x: at.x,
          y: feet.y,
          z: at.z,
          weight: Math.min(1, world.getField(id, Motion, "tangentSpeed") / body.pace),
        }),
      );
    }
    const recoilState = {
      recoilPitch: view.recoilPitch,
      recoilYaw: view.recoilYaw,
    };
    if (gun && stats && sight) {
      stepRecoilView(
        recoilState,
        stats.recovery,
        sight.verticalKick,
        sight.lateralKick,
        Boolean(result?.shot && solution),
        result?.shot?.sequence ?? sequence,
      );
    } else {
      stepRecoilView(recoilState, 6, 0, 0, false, sequence);
    }
    world.set(id, OperatorView, recoilState);
    if (!gun || !stats || !sight) return;
    if (action.kind === "reloading" && action.start === step) {
      world.events.emit(Outcome, (e) =>
        Object.assign(e, {
          kind: "reload",
          match: game.id,
          actor: member.actor,
          generation: member.generation,
          life: health.life,
          step,
          sequence,
          weapon: stats.id,
          empty: gun.loaded === 0,
        }),
      );
    }
    const decay = Math.max(0, 1 - 1 / stats.recovery);
    gun.recoilX *= decay;
    gun.recoilY *= decay;
    if (result?.shot && solution) {
      const { sequence } = result.shot;
      gun.recoilY += sight.verticalKick;
      gun.recoilX += sight.lateralKick * (sequence % 2 ? 1 : -1);
      world.setField(id, Inventory, "revision", kit.revision + 1);
      world.setField(id, Life, "protectedUntil", 0);
      makeNoise3D(world, at, stats.range);
      shots.push({ aim: solution, gun: stats, sequence });
      world.events.emit(Outcome, (e) =>
        Object.assign(e, {
          kind: "shot",
          weapon: stats.id,
          actor: member.actor,
          match: game.id,
          generation: member.generation,
          life: health.life,
          sequence,
          step,
          revision: kit.revision + 1,
        }),
      );
    }
    world.set(gunId, Weapon, gun);
  }
  function place(actor: EntityId) {
    world.add(actor, RigidBody3D, { type: "kinematic" });
    world.add(actor, Collider3D, {
      shape: "capsule",
      radius: body.radius,
      halfHeight: body.standingHalfHeight,
      membership: 2,
      filter: 1,
    });
    world.add(actor, CharacterController3D, {
      skin: 0.016,
      snap: 0.28,
      stepHeight: 0.33,
      stepWidth: 0.2,
    });
    world.add(actor, CharacterMotor3D, operatorMotor(body));
  }
  function step() {
    const tick = world.tick + 1;
    const launches = carrierStep(world, match, tick);
    for (const { actor, position } of launches) {
      world.set(actor, Transform3D, position);
      place(actor);
    }
    const ship = carrierMap(world.get(match, Deployment), tick);
    const courses = new Map<EntityId, ReturnType<typeof flightCourse>>();
    for (const actor of game.roster) {
      const { phase, launchedAt } = world.get(actor, Motion);
      if (phase === "aboard")
        world.set(actor, Transform3D, seatPosition(ship, world.getField(actor, Member, "slot")));
      if ((phase === "descending" || phase === "braking") && launchedAt < tick)
        courses.set(actor, flightCourse(world, actor));
    }
    shots.length = 0;
    for (const actor of game.roster) {
      if (
        !world.has(actor, CharacterMotor3D) ||
        world.getField(actor, Life, "phase") === "eliminated"
      )
        continue;
      const course = courses.get(actor);
      if (course)
        driveOperator(
          world,
          actor,
          world.getField(actor, CharacterMotor3D, "generation"),
          physics,
          physics.staticMotor(actor),
          body,
          { course, flight: sky },
        );
      else if (world.getField(actor, Motion, "launchedAt") < tick) ground(actor);
    }
    life.step([], (apply) => {
      resolveFirefights(targets, tables, game, shots, apply);
      projectiles.advance(tick, apply);
    });
    for (const actor of game.roster) {
      if (world.getField(actor, Life, "phase") === "eliminated") {
        if (world.has(actor, CharacterMotor3D)) {
          world.remove(actor, CharacterMotor3D);
          world.remove(actor, CharacterController3D);
          world.remove(actor, Collider3D);
          world.remove(actor, RigidBody3D);
        }
        continue;
      }
      if (!world.has(actor, CharacterMotor3D)) {
        if (world.getField(actor, Motion, "phase") === "walking") place(actor);
        continue;
      }
      finishHeal(ctx, actor, tick);
      finishReload(ctx, actor, tick);
    }
  }
  return { step, match, restore: world.restoreCount };
}

export function playable(mode?: Entry, host = false): Plugin {
  return {
    name: "royale.play",
    build(b) {
      b.resource(Hitboxes, Selection).event(HitFeedback);
      b.startup((app) => {
        if (mode) app.world.resource(Selection).mode = mode;
        onSceneEnter(app, ({ file, context, reason, instance, world }) => {
          if (file !== valleyScene || reason !== "enter") return;
          const match = instance!.entities.get("match")!;
          enlist(app, context, match);
          if (host) return;
          const entry = world.resource(Selection).mode;
          if (entry === "lobby") world.setField(match, Match, "phase", "selecting");
          else localLaunch(app, match, entry);
        });
      });
      b.system("update", "royale.advance", (app) => {
        const { world } = app;
        const matches = world.query(Read(Match));
        let state: ReturnType<typeof bindMatch> | undefined;
        return () => {
          const match = matches.first();
          if (!match) return;
          const phase = world.getField(match, Match, "phase");
          if (phase !== "carrier" && phase !== "active") return;
          if (state?.match !== match || state.restore !== world.restoreCount)
            state = bindMatch(app, match);
          state.step();
        };
      });
    },
  };
}
