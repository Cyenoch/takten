import {
  ammo,
  attachments,
  backpacks,
  evo,
  flight,
  healing,
  helmets,
  knockdown,
  motion,
  ordnance,
  rings,
  weapons,
  type WeaponsRow,
} from "@project/tables";
import { Senses3D } from "@takten/ai/spatial";
import type { App, AnyAppBuilder } from "@takten/core";
import { NULL_ENTITY, Read, type Cursor, type ComponentSnapshot, type EntityId } from "@takten/ecs";
import { detCos, detHypot, detSin, v2, type Vec3 } from "@takten/math";
import {
  Navigation3D,
  NavAgent3D,
  setDestination3D,
  stopAgent3D,
} from "@takten/navigation/spatial";
import { Tables, type TablesApi } from "@takten/tables";
import { Transform3D, GlobalTransform3D } from "@takten/transform";
import { draw, reserves } from "./arsenal";
import { fit, weaponStats } from "./attachments";
import { Action, Intent, Motion, buttons } from "./control";
import {
  accessible,
  canAct,
  capacity,
  stackLimit,
  resolveTransfers,
  type Transfer,
  type Kit,
  type LootContext,
} from "./inventory";
import { Inventory, Ordnance, Pickup, Shield, Weapon } from "./items";
import { Bot, Deployment, Source } from "./layout";
import { lootContext, openBin, rolls } from "./loot";
import { Life, Match, Member, RecoveryRight, Ring, Squad } from "./match";
import { valleyMap, elevation, operatorFootOffset, binApproach, type Valley } from "./valley";

const distance = (a: Vec3, b: Vec3) => detHypot(a.x - b.x, a.z - b.z);
function equipBot(app: App, actor: EntityId) {
  const { world } = app;
  const body = app.get(Tables).get(motion, "operator");
  const footOffset = operatorFootOffset(app.get(Tables));
  world.add(actor, Bot);
  world.add(actor, NavAgent3D, {
    continuation: true,
    drive: !app.plugins.includes("royale.play"),
    speed: body.pace,
    acceleration: 0,
    turnRate: 0,
    footOffset,
    stopDistance: 0.025,
  });
  world.add(actor, Senses3D, { footOffset, sightRange: 24, hearAlongPaths: true });
}

/** Reserve existing squad drops first. A takeover can happen after another squad has landed. */
function planLandings(app: App, match: EntityId, map: Valley, ctx: LootContext) {
  const { world } = app;
  const { roster, seed } = world.get(match, Match),
    route = world.get(match, Deployment);
  const tuning = ctx.tables.get(flight, "skydive");
  const dx = route.endX - route.startX,
    dz = route.endZ - route.startZ;
  const now = world.tick + 1;
  const progress =
    route.route === "pending"
      ? 0
      : v2.clamp((now - route.departure) / (route.arrival - route.departure), 0, 1);
  const pressure = new Map<string, number>();
  type Plan = Pick<ComponentSnapshot<typeof Bot.schema>, "landingSite" | "landingX">;
  const assignments = new Map<EntityId, Plan>();
  function reserve(squad: EntityId, plan: Plan) {
    if (plan.landingSite === "local" || assignments.has(squad)) return;
    assignments.set(squad, plan);
    pressure.set(plan.landingSite, (pressure.get(plan.landingSite) ?? 0) + 1);
  }
  const pending: EntityId[] = [];
  for (const actor of roster) {
    if (!actor || !world.isActive(actor) || !world.has(actor, Bot) || !world.has(actor, Member))
      continue;
    if (world.getField(actor, Member, "controller") !== "bot") continue;
    if (world.getField(actor, Bot, "launch"))
      reserve(world.getField(actor, Member, "squad"), {
        landingSite: world.getField(actor, Bot, "landingSite"),
        landingX: world.getField(actor, Bot, "landingX"),
      });
    else if (["aboard", "descending", "braking"].includes(world.getField(actor, Motion, "phase")))
      pending.push(actor);
  }
  for (const actor of pending) {
    const squad = world.getField(actor, Member, "squad");
    const leader = assignments.get(squad);
    const phase = world.getField(actor, Motion, "phase");
    const launchedAt = world.getField(actor, Motion, "launchedAt");
    const at = {
      x: world.getField(actor, Transform3D, "x"),
      y: world.getField(actor, Transform3D, "y"),
      z: world.getField(actor, Transform3D, "z"),
    };
    const aboard = phase === "aboard";
    if (aboard && route.route === "pending")
      throw Error("Missing carrier route for operator " + actor);
    const random = rolls(seed, "bots/landing", world.getField(squad, Squad, "id"));
    const candidates = map.districts.flatMap((site) => {
      const paired = leader?.landingSite === site.id;
      const x = site.x + (paired && leader.landingX < site.x ? 1 : -1),
        z = site.z + 16,
        y = elevation(z);
      const reach =
        (((aboard ? route.altitude : at.y) - y - tuning.flare) * tuning.forward) / tuning.descent -
        28;
      let launch = launchedAt || now;
      if (aboard) {
        const projection =
          ((site.x - route.startX) * dx + (z - route.startZ) * dz) / (dx * dx + dz * dz);
        const t = v2.clamp(projection, progress, 1);
        const across = detHypot(route.startX + dx * t - site.x, route.startZ + dz * t - z);
        if (across > reach) return [];
        const glide = Math.min(reach, 180);
        const lead = Math.sqrt(Math.max(0, glide * glide - across * across)) / detHypot(dx, dz);
        launch =
          route.departure +
          Math.round(Math.max(progress, t - lead) * (route.arrival - route.departure));
      } else if (phase === "braking" || detHypot(x - at.x, z - at.z) > reach) return [];
      const cover = map.outposts.some((post) => distance(post, site) < 90) ? 0.5 : 0;
      const value =
        site.id === route.hotZone ? 3 : site.tier === "high" ? 2 : site.tier === "mid" ? 1 : 0;
      const score = value + cover + random() * 2 - 5 * (pressure.get(site.id) ?? 0);
      return [{ x, y, z, launch, id: site.id, score, paired }];
    });
    const site =
      candidates.find((c) => c.paired) ?? candidates.sort((a, b) => b.score - a.score)[0];
    if (site) {
      world.set(actor, Bot, {
        mode: "flight",
        landingSite: site.id,
        landingX: site.x,
        landingY: site.y,
        landingZ: site.z,
        launch: site.launch,
      });
      reserve(squad, { landingSite: site.id, landingX: site.x });
    } else {
      // Below flare height the motor only brakes. Use the actual support below the diver,
      // including rooftops, when no district is in gliding range.
      const support = ctx.physics.ray(at, { x: 0, y: -1, z: 0 }, 512, { layers: 1 })[0]?.point;
      if (!support) throw Error("No landing support below operator " + actor);
      const local = app
        .get(Navigation3D)
        .locate({ point: [support.x, support.y, support.z], horizontal: 2, vertical: 0.65 });
      const [landingX, landingY, landingZ] =
        local.status === "located" ? local.point : ([support.x, support.y, support.z] as const);
      world.set(actor, Bot, {
        mode: "flight",
        landingSite: "local",
        landingX,
        landingY,
        landingZ,
        launch: launchedAt || now,
      });
    }
  }
}

function canStore(tables: TablesApi, kit: Kit, item: Exclude<Kit["items"][number], "none">) {
  const slots = capacity(tables, kit);
  const limit = stackLimit(tables, item);
  for (let i = 0; i < slots; i++) {
    if (kit.items[i] === "none" || (kit.items[i] === item && kit.quantities[i]! < limit))
      return true;
  }
  return false;
}

function desirability(
  ctx: LootContext,
  kit: Kit,
  item: ComponentSnapshot<typeof Pickup.schema>["item"],
) {
  const { world, tables } = ctx;
  if (tables.has(weapons, item)) return !kit.guns[0] ? 100 : !kit.guns[1] ? 40 : 0;
  if (tables.has(ammo, item))
    return kit.guns.some(
      (id) => id && tables.tryGet(weapons, world.getField(id, Weapon, "gun"))?.ammo === item,
    ) &&
      reserves(kit, item) < tables.get(ammo, item).stack * 2 &&
      canStore(tables, kit, item)
      ? 65
      : 0;
  const part = tables.tryGet(attachments, item);
  if (part)
    return kit.guns.some((id) => id && fit(tables, world.get(id, Weapon), part) !== undefined)
      ? 50 + part.level
      : 0;
  const pack = tables.tryGet(backpacks, item);
  if (pack) return pack.level > tables.get(backpacks, kit.backpack).level ? 55 : 0;
  const helmet = tables.tryGet(helmets, item);
  if (helmet) return helmet.level > (tables.tryGet(helmets, kit.helmet)?.level ?? 0) ? 54 : 0;
  const core = tables.tryGet(evo, item) ?? tables.tryGet(knockdown, item);
  if (core) {
    const slot = tables.has(evo, item) ? kit.evo : kit.knockdown;
    const before = slot ? world.getField(slot, Shield, "item") : "none";
    const old = tables.tryGet(evo, before) ?? tables.tryGet(knockdown, before);
    return core.level > (old?.level ?? 0) ? 60 : 0;
  }
  if (tables.has(healing, item) && canStore(tables, kit, item)) return 25;
  if (tables.has(ordnance, item) && canStore(tables, kit, item)) {
    let carried = 0;
    const slots = capacity(tables, kit);
    for (let i = 0; i < slots; i++) {
      if (kit.quantities[i] && tables.has(ordnance, kit.items[i]!)) carried += kit.quantities[i]!;
    }
    return carried < 2 ? 22 : 0;
  }
  return 0;
}

function pickHealSlot(ctx: LootContext, actor: EntityId, kit: Kit): number {
  const { world, tables } = ctx;
  const life = world.get(actor, Life);
  const shield = kit.evo && world.has(kit.evo, Shield) ? world.get(kit.evo, Shield) : undefined;
  const shieldMax = shield ? (tables.tryGet(evo, shield.item)?.hp ?? 0) : 0;
  const shieldCharge = shield?.charge ?? 0;
  const needHealth = life.health < 75;
  const needShield = shieldMax > 0 && shieldCharge < shieldMax * 0.5;
  if (!needHealth && !needShield) return -1;

  let cell = -1;
  let battery = -1;
  let syringe = -1;
  let medkit = -1;
  let phoenix = -1;
  const slots = capacity(tables, kit);
  for (let i = 0; i < slots; i++) {
    if (!kit.quantities[i]) continue;
    const item = kit.items[i];
    if (item === "cell" && cell < 0) cell = i;
    else if (item === "battery" && battery < 0) battery = i;
    else if (item === "syringe" && syringe < 0) syringe = i;
    else if (item === "medkit" && medkit < 0) medkit = i;
    else if (item === "phoenix" && phoenix < 0) phoenix = i;
  }
  if (needHealth && needShield && life.health < 45 && phoenix >= 0) return phoenix;
  if (needShield) {
    if (shieldMax - shieldCharge > 35 && battery >= 0) return battery;
    if (cell >= 0) return cell;
    if (battery >= 0) return battery;
  }
  if (needHealth) {
    if (life.health < 50 && medkit >= 0) return medkit;
    if (syringe >= 0) return syringe;
    if (medkit >= 0) return medkit;
  }
  if (phoenix >= 0) return phoenix;
  return -1;
}

function weaponBandBonus(role: WeaponsRow["role"], range: number): number {
  if (range <= 12) {
    if (role === "shotgun") return 420;
    if (role === "smg") return 360;
    if (role === "assault") return 180;
    if (role === "sniper") return -250;
    return 0;
  }
  if (range <= 36) {
    if (role === "assault") return 360;
    if (role === "marksman") return 240;
    if (role === "smg") return range <= 24 ? 220 : 80;
    if (role === "shotgun") return -200;
    return 100;
  }
  if (role === "sniper") return 420;
  if (role === "marksman") return 350;
  if (role === "assault") return 140;
  return -350;
}

function ballisticArcDirection(dx: number, dy: number, dz: number): Vec3 {
  const horiz = Math.max(0.1, detHypot(dx, dz));
  const t = horiz / 18.5;
  const targetVy = dy / t + 9 * t;
  const sinTheta = v2.clamp((targetVy - 4.5) / 20, -0.35, 0.72);
  const cosTheta = Math.sqrt(Math.max(0.05, 1 - sinTheta * sinTheta));
  return {
    x: (dx / horiz) * cosTheta,
    y: sinTheta,
    z: (dz / horiz) * cosTheta,
  };
}

type Eyes = Cursor<typeof Senses3D.schema>;
type Sound = Pick<Eyes, "target" | "lastX" | "lastY" | "lastZ" | "lastStep">;

// Perception samples every collider on layer 2. A closer squadmate can replace
// last step's noise in preUpdate, even when the shooter is behind cover.
export function installBots(b: AnyAppBuilder) {
  const heard = new Map<EntityId, Sound>();
  b.system("input", "valley.senses", (app) => {
    const { world } = app,
      tables = app.get(Tables);
    const bots = world.query(Read(Bot), Senses3D, Read(Inventory));
    const matches = world.query(Read(Match));
    return () => {
      // Scratch only between input and preUpdate. Senses3D owns the Arena memory.
      heard.clear();
      const match = matches.first();
      if (!match) return;
      const { phase, roster } = world.get(match, Match);
      if (phase !== "carrier" && phase !== "active") return;
      for (const actor of roster) {
        if (!actor || !world.isActive(actor) || !world.has(actor, Member)) continue;
        if (world.getField(actor, Member, "controller") === "bot") {
          if (!world.has(actor, Bot)) equipBot(app, actor);
        } else if (world.has(actor, Bot)) {
          world.remove(actor, NavAgent3D);
          world.remove(actor, Senses3D);
          world.remove(actor, Bot);
        }
      }

      bots.each((id, _, eyes, kit) => {
        if (eyes.known && eyes.evidence === "noise") {
          const { target, lastX, lastY, lastZ, lastStep } = eyes;
          heard.set(id, { target, lastX, lastY, lastZ, lastStep });
        }
        let reach = 0;
        for (let i = 0; i < kit.guns.length; i++) {
          const gun = kit.guns.get(i);
          if (gun)
            reach = Math.max(
              reach,
              world.read(gun, Weapon, (w) => weaponStats(tables, w).sight.reach),
            );
        }
        eyes.sightRange = Math.max(24, reach);
      });
    };
  });
  b.system("preUpdate", "valley.bots", (app) => botSystem(app, heard));
}

function filterTarget(
  ctx: LootContext,
  id: EntityId,
  squad: EntityId,
  roster: readonly EntityId[],
  at: Vec3,
  eyes: Eyes,
  sound?: Sound,
) {
  const { world, physics } = ctx;
  function hostile(target: EntityId) {
    return (
      target &&
      target !== id &&
      world.isActive(target) &&
      world.has(target, Member) &&
      (!squad || world.getField(target, Member, "squad") !== squad) &&
      world.getField(target, Life, "phase") === "alive" &&
      !["aboard", "descending", "braking"].includes(world.getField(target, Motion, "phase"))
    );
  }
  if (!eyes.target || hostile(eyes.target)) return;
  eyes.visible = eyes.known = false;
  eyes.target = NULL_ENTITY;
  eyes.evidence = "none";
  let { lookX, lookY, lookZ } = eyes;
  if (!lookX && !lookY && !lookZ) {
    const pose = world.get(id, GlobalTransform3D);
    lookX = -pose.m02;
    lookY = -pose.m12;
    lookZ = -pose.m22;
  }
  const forward = detHypot(lookX, lookZ),
    horizontal = forward * detCos(eyes.sightAngle),
    vertical = detHypot(forward, lookY) * detCos(eyes.verticalAngle);
  let nearest = Infinity;
  for (const candidate of roster) {
    if (!hostile(candidate) || !world.has(candidate, GlobalTransform3D)) continue;
    const x = world.getField(candidate, GlobalTransform3D, "m03"),
      y = world.getField(candidate, GlobalTransform3D, "m13"),
      z = world.getField(candidate, GlobalTransform3D, "m23");
    const dx = x - at.x,
      dy = y - at.y,
      dz = z - at.z;
    const d = detHypot(detHypot(dx, dy), dz);
    if (d > eyes.sightRange || d >= nearest) continue;
    const flat = detHypot(dx, dz);
    if (dx * lookX + dz * lookZ < flat * horizontal || flat * forward + dy * lookY < d * vertical)
      continue;
    if (
      d &&
      physics.occluded(at, { x: dx, y: dy, z: dz }, d, {
        layers: eyes.blockers,
        exclude: [id, candidate],
      })
    )
      continue;
    nearest = d;
    eyes.target = candidate;
    eyes.known = eyes.visible = true;
    eyes.evidence = "sight";
    eyes.lastX = x;
    eyes.lastY = y;
    eyes.lastZ = z;
    eyes.lastStep = world.tick;
  }
  if (
    !eyes.visible &&
    sound &&
    world.tick - sound.lastStep <= eyes.memory &&
    (!sound.target || hostile(sound.target))
  ) {
    eyes.known = true;
    eyes.evidence = "noise";
    eyes.target = sound.target;
    eyes.lastX = sound.lastX;
    eyes.lastY = sound.lastY;
    eyes.lastZ = sound.lastZ;
    eyes.lastStep = sound.lastStep;
  }
}

function botSystem(app: App, heard: ReadonlyMap<EntityId, Sound>) {
  const { world } = app,
    nav = app.get(Navigation3D),
    tables = app.get(Tables);
  const map = valleyMap(tables),
    ctx = lootContext(app, map);
  const bots = world.query(
    Bot,
    Read(Member),
    Read(Transform3D),
    Read(NavAgent3D),
    Intent,
    Senses3D,
  );
  const matches = world.query(Read(Match));
  const hazards = world.query(Read(Ordnance), Read(Transform3D));
  const boxes = world.query(Read(RecoveryRight), Read(Transform3D));
  const pickups = world.query(Read(Pickup));
  const claims: Transfer[] = [];
  const tune = tables.get(flight, "skydive");
  return () => {
    if (ctx.physics.stepIndex === undefined) return;
    const match = matches.first();
    if (!match) return;
    const { roster, phase } = world.get(match, Match);
    if (phase !== "active" && phase !== "carrier") {
      bots.each((id, _, member, _at, agent, input) => {
        if (member.controller === "bot") {
          if (agent.motor) stopAgent3D(world, id);
          input.levels = 0;
          input.moveX = input.moveZ = 0;
        }
      });
      return;
    }
    if (bots.isEmpty()) return;
    const step = world.tick + 1,
      ring = world.get(match, Ring);
    claims.length = 0;
    bots.each((id, bot, member, at, agent, input, eyes) => {
      if (member.controller !== "bot") return;
      input.levels = 0;
      input.request = "none";
      input.aim = "none";
      input.source = 0;
      input.moveX = 0;
      input.moveZ = 0;
      input.pitch = 0;
      const stage = world.getField(id, Motion, "phase");
      if (!bot.launch && (stage === "aboard" || stage === "descending" || stage === "braking"))
        planLandings(app, match, map, ctx);
      if (stage === "aboard") {
        if (agent.motor) stopAgent3D(world, id);
        if (step >= bot.launch) input.levels = buttons.jump;
        return;
      }
      if (stage === "descending" || stage === "braking") {
        const dx = bot.landingX - at.x,
          dz = bot.landingZ - at.z;
        const range = Math.max(0.001, detHypot(dx, dz));
        input.moveX = Math.round((32767 * dx) / range);
        input.moveZ = Math.round((32767 * dz) / range);
        const slope = Math.max(0, at.y - bot.landingY - tune.flare) / range;
        input.pitch = Math.round(
          32767 *
            v2.clamp(
              (slope * tune.forward - tune.descent) /
                Math.max(1, tune.diveGain - slope * tune.forwardGain),
              0,
              1,
            ),
        );
        return;
      }
      if (!canAct(world, id)) {
        if (agent.motor) stopAgent3D(world, id);
        return;
      }
      filterTarget(ctx, id, member.squad, roster, at, eyes, heard.get(id));
      const foot = at.y - agent.footOffset;
      function walk(mode: typeof bot.mode, x: number, y: number, z: number, period = 30) {
        const moving = agent.status === "walking" || agent.status === "pending";
        if (bot.mode === mode && step < bot.planAt) return;
        if (
          bot.mode === mode &&
          ["blocked", "capacity", "unreachable", "outside"].includes(agent.status) &&
          detHypot(agent.goalX - x, agent.goalZ - z) < 0.6
        )
          return;
        if (
          bot.mode === mode &&
          moving &&
          detHypot(agent.goalX - x, agent.goalZ - z) < 0.6 &&
          Math.abs(agent.goalY - y) < 0.5
        ) {
          bot.planAt = step + period;
          return;
        }
        bot.mode = mode;
        bot.planAt = step + period;
        const goal = nav.locate({ point: [x, y, z], horizontal: 2, vertical: 0.65 });
        if (goal.status === "located") setDestination3D(world, id, goal.point, goal.floor);
        else stopAgent3D(world, id);
      }
      function hold(mode: typeof bot.mode) {
        if (agent.status !== "idle") stopAgent3D(world, id);
        bot.mode = mode;
      }
      let threat: Vec3 | undefined;
      let nearest = Infinity;
      let ownOrdnanceActive = false;
      hazards.each((_, hazard, p) => {
        if (hazard.actor === member.actor && hazard.expiresAt > step) ownOrdnanceActive = true;
        const row = tables.tryGet(ordnance, hazard.item);
        const d = distance(at, p);
        if (
          row &&
          hazard.expiresAt > step &&
          d < nearest &&
          d < row.radius + 1.5 &&
          Math.abs(at.y - p.y) < 2 &&
          ctx.floorAt(p) === ctx.floorAt(at)
        ) {
          nearest = d;
          threat = { x: p.x, y: p.y, z: p.z };
        }
      });
      function backOff(mode: "evade" | "space" | "heal", p: Vec3, radius: number) {
        const d = distance(at, p);
        walk(
          mode,
          at.x + (d ? (at.x - p.x) / d : 1) * radius,
          foot,
          at.z + (d ? (at.z - p.z) / d : 0) * radius,
          8,
        );
      }
      if (threat) return backOff("evade", threat, 8);
      const next = tables.tryGet(rings, ring.round);
      if (next && (ring.phase === "closing" || ring.phase === "waiting")) {
        const x = ring.targetX[ring.round - 1]!,
          z = ring.targetZ[ring.round - 1]!;
        const gap = detHypot(at.x - x, at.z - z) - next.radius;
        if (
          gap > -Math.min(5, next.radius / 2) &&
          (ring.phase === "closing" || ring.until - step < 180 + Math.max(0, gap) * 14)
        )
          return walk("rotate", x, elevation(x, z), z);
      }
      const dx = eyes.lastX - at.x,
        dz = eyes.lastZ - at.z,
        dy = eyes.lastY - at.y;
      const range = detHypot(dx, dz);
      const actionKind = world.getField(id, Action, "kind");
      const kit = world.get(id, Inventory);

      // Cover Healing: break sightline / duck behind cover and trigger request = "use".
      if (actionKind === "using") {
        if (eyes.known && eyes.visible && range < 12) {
          return backOff("heal", { x: eyes.lastX, y: eyes.lastY, z: eyes.lastZ }, 8);
        }
        hold("heal");
        input.levels = buttons.crouch;
        return;
      }
      const healSlot = actionKind === "idle" ? pickHealSlot(ctx, id, kit) : -1;
      if (healSlot >= 0) {
        if (!eyes.known || !eyes.visible) {
          hold("heal");
          input.levels = buttons.crouch;
          input.request = "use";
          input.from = healSlot;
          return;
        }
        // Enemy has LOS while wounded: seek occluded cover point away from enemy.
        const awayX = range > 0.01 ? -dx / range : 1;
        const awayZ = range > 0.01 ? -dz / range : 0;
        let coverPoint: Vec3 | undefined;
        for (const angle of [0, 0.95, -0.95]) {
          const ca = detCos(angle);
          const sa = detSin(angle);
          const cx = at.x + (awayX * ca - awayZ * sa) * 7.5;
          const cz = at.z + (awayX * sa + awayZ * ca) * 7.5;
          const cy = elevation(cx, cz);
          const toEnemy = { x: eyes.lastX - cx, y: eyes.lastY - (cy + 1.2), z: eyes.lastZ - cz };
          const distToEnemy = detHypot(detHypot(toEnemy.x, toEnemy.y), toEnemy.z);
          if (
            distToEnemy > 0.5 &&
            ctx.physics.occluded({ x: cx, y: cy + 1.2, z: cz }, toEnemy, distToEnemy, {
              layers: 1,
              exclude: [id, eyes.target],
            })
          ) {
            coverPoint = { x: cx, y: cy, z: cz };
            break;
          }
        }
        if (coverPoint) return walk("heal", coverPoint.x, coverPoint.y, coverPoint.z, 10);
        return backOff("heal", { x: eyes.lastX, y: eyes.lastY, z: eyes.lastZ }, 8);
      }

      // Partner rescue / revive / banner recovery awareness.
      const partner =
        member.squad &&
        roster.find(
          (e) =>
            e &&
            e !== id &&
            world.isActive(e) &&
            world.has(e, Member) &&
            world.getField(e, Member, "squad") === member.squad,
        );
      const immediateThreat = eyes.known && eyes.visible && range < 10 && kit.guns.some(Boolean);
      if (
        partner &&
        (!immediateThreat || actionKind === "reviving" || actionKind === "recovering")
      ) {
        const life = world.get(partner, Life);
        let anchor = life.phase === "downed" && step < life.bleedOutAt ? partner : NULL_ENTITY;
        if (life.phase === "eliminated")
          boxes.each((box, right) => {
            if (
              right.match === match &&
              right.squad === member.squad &&
              right.victim === world.getField(partner, Member, "actor") &&
              right.life === life.life &&
              right.state === "available"
            )
              anchor = box;
          });
        if (anchor) {
          const point = world.get(anchor, Transform3D);
          if (accessible(ctx, id, anchor, ctx.floorAt(point))) {
            hold("rescue");
            input.levels = buttons.interact;
            input.source = anchor;
            return;
          }
          return walk(
            "rescue",
            point.x,
            point.y - (anchor === partner ? agent.footOffset : 0),
            point.z,
            12,
          );
        }
      }

      // Release primed ordnance along computed ballistic arc on the tick after priming.
      if (actionKind === "throwing") {
        const arc = ballisticArcDirection(dx, dy, dz);
        if (range > 0.01) {
          eyes.lookX = dx / range;
          eyes.lookZ = dz / range;
        }
        input.aim = "direction";
        input.dirX = arc.x;
        input.dirY = arc.y;
        input.dirZ = arc.z;
        hold("fight");
        return;
      }

      if (eyes.known && range > 0.01) {
        eyes.lookX = dx / range;
        eyes.lookZ = dz / range;
        input.aim = "direction";
        const length = Math.sqrt(range * range + dy * dy);
        input.dirX = dx / length;
        input.dirZ = dz / length;
        input.dirY = dy / length;

        // Tactical Ordnance: throw frag / thermite / cryo-arc at enemies behind cover or clustered within [8m, 28m].
        const ordSlot = kit.items.findIndex(
          (item, idx) => kit.quantities[idx]! > 0 && tables.has(ordnance, item),
        );
        if (
          actionKind === "idle" &&
          ordSlot >= 0 &&
          !ownOrdnanceActive &&
          range >= 8 &&
          range <= 28
        ) {
          let clustered = 0;
          for (const candidate of roster) {
            if (
              !candidate ||
              candidate === id ||
              !world.isActive(candidate) ||
              !world.has(candidate, Member) ||
              !world.has(candidate, Transform3D)
            )
              continue;
            if (member.squad && world.getField(candidate, Member, "squad") === member.squad)
              continue;
            if (world.getField(candidate, Life, "phase") !== "alive") continue;
            const cp = world.get(candidate, Transform3D);
            if (detHypot(cp.x - eyes.lastX, cp.z - eyes.lastZ) <= 6) clustered++;
          }
          if (!eyes.visible || clustered >= 2) {
            const arc = ballisticArcDirection(dx, dy, dz);
            const launchCheckLen = Math.min(2.6, range * 0.5);
            if (
              !ctx.physics.occluded(
                { x: at.x, y: at.y + 0.5, z: at.z },
                { x: arc.x, y: Math.max(0.15, arc.y), z: arc.z },
                launchCheckLen,
                { layers: 1, exclude: id },
              )
            ) {
              input.dirX = arc.x;
              input.dirY = arc.y;
              input.dirZ = arc.z;
              input.levels = buttons.throw;
              hold("fight");
              return;
            }
          }
        }

        if (eyes.visible && eyes.target && kit.guns.some(Boolean)) {
          const [primary, secondary] = kit.guns;
          const score = (gun: EntityId) => {
            const w = world.get(gun, Weapon);
            const role = tables.tryGet(weapons, w.gun)?.role ?? "assault";
            const stats = weaponStats(tables, w);
            return (
              (w.loaded ? 1000 : 0) +
              (stats.sight.reach >= length ? 500 : 0) +
              weaponBandBonus(role, range)
            );
          };
          const slot =
            secondary && (!primary || score(secondary) > score(primary)) ? "secondary" : "primary";
          if (kit.active !== slot) draw(ctx, id, slot);
          const gun = world.get(kit.guns[slot === "primary" ? 0 : 1]!, Weapon),
            stats = weaponStats(tables, gun);
          if (
            length <= stats.sight.reach &&
            !ctx.physics.occluded(at, { x: dx, y: dy, z: dz }, length, {
              layers: 1,
            })
          ) {
            input.levels = gun.loaded
              ? buttons.ads | (step >= gun.nextShot ? buttons.fire : 0)
              : buttons.reload;
            if (range < 4)
              return backOff("space", { x: eyes.lastX, y: eyes.lastY, z: eyes.lastZ }, 3);
            hold("fight");
            const strafeSign = Math.floor((step + member.actor * 17) / 48) % 2 === 0 ? 1 : -1;
            const perpX = -eyes.lookZ * strafeSign;
            const perpZ = eyes.lookX * strafeSign;
            input.moveX = Math.round(perpX * 32767 * 0.78);
            input.moveZ = Math.round(perpZ * 32767 * 0.78);
            if (gun.loaded && range < 20 && (step + member.actor * 11) % 72 < 14) {
              input.levels |= buttons.crouch;
            }
            return;
          }
        }
        if (range > 2)
          return walk("investigate", eyes.lastX, eyes.lastY - agent.footOffset, eyes.lastZ);
      }
      if (agent.vx || agent.vz) {
        eyes.lookX = agent.vx;
        eyes.lookZ = agent.vz;
      }
      if (partner && world.has(partner, Transform3D)) {
        const p = world.get(partner, Transform3D);
        if (distance(at, p) < 2.5 && Math.abs(p.y - at.y) < 1.64) return backOff("space", p, 3);
      }
      if (step < bot.planAt && bot.mode === "scavenge") return;
      if (actionKind !== "idle") return;
      let best = 0,
        chosen = NULL_ENTITY,
        source = NULL_ENTITY;
      pickups.each((row, pickup) => {
        if (!pickup.quantity || !pickup.source || !world.has(pickup.source, Source)) return;
        const src = world.get(pickup.source, Source);
        if (src.state === "scheduled") return;
        if (src.state === "falling") {
          if (src.kind === "package" && src.landing - step <= 240) {
            const cost = world.read(pickup.source, Transform3D, (p) => 1 + distance(at, p) * 0.6);
            const score = 75 / cost;
            if (score > best) {
              best = score;
              chosen = NULL_ENTITY;
              source = pickup.source;
            }
          }
          return;
        }
        const cost = world.read(
          pickup.source,
          Transform3D,
          (p) => 1 + distance(at, p) + Math.abs(foot - p.y) * 3,
        );
        if (cost * best >= 180) return;
        if (src.state === "sealed" && pickup.slot !== 0) return;
        const baseValue = src.state === "sealed" ? 30 : desirability(ctx, kit, pickup.item);
        const value = src.kind === "package" ? baseValue * 1.8 : baseValue;
        const score = value / cost;
        if (score > best) {
          best = score;
          chosen = row;
          source = pickup.source;
        }
      });
      if (source) {
        const p = world.get(source, Transform3D),
          s = world.get(source, Source);
        if (s.state === "falling") return walk("scavenge", p.x, p.y, p.z, 20);
        if (s.state === "sealed" && openBin(ctx, id, source)) return hold("scavenge");
        if (chosen && accessible(ctx, id, source, s.floor)) {
          const row = world.get(chosen, Pickup);
          claims.push({
            actor: id,
            generation: member.generation,
            life: world.getField(id, Life, "life"),
            revision: kit.revision,
            sequence: step,
            operation: {
              kind: "take",
              source: chosen,
              quantity: row.quantity,
              slot: row.slot,
              revision: row.revision,
            },
          });
          hold("scavenge");
          bot.planAt = step + 1;
          return;
        }
        const goal = s.kind === "bin" ? binApproach(p) : p;
        return walk("scavenge", goal.x, goal.y, goal.z, 12);
      }

      hold("idle");
    });
    if (claims.length) resolveTransfers(ctx, claims);
  };
}
