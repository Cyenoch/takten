import type { App } from "@takten/core";
import { NULL_ENTITY, Read, type EntityId } from "@takten/ecs";
import { Light3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { createRng, detAtan2, detCos, detHypot, detSin } from "@takten/math";
import { CharacterMotor3D } from "@takten/physics3d";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { blastRadius } from "./grenades";
import { type Models, saturate } from "./models";
import type { Team } from "./operators";
import { Frag, Soldier, fuseTicks, packs, type Shot } from "./state";

type Bullet = ReturnType<typeof Shot.factory>;

function along(x: number, z: number) {
  const half = detAtan2(-x, -z) * 0.5;
  const c = detCos(half) * Math.SQRT1_2;
  const s = detSin(half) * Math.SQRT1_2;
  return { qx: -c, qy: s, qz: s, qw: c };
}

// The throw animation gates subsequent launches, so at most three fuses overlap.
export function flight(app: App, view: Models) {
  const { world, node, model, decal } = view;
  const flying = app.world.query(Read(Frag));
  const pool = Array.from({ length: Math.ceil(fuseTicks / packs.grenade.duration) }, () => {
    const pivot = node({});
    const shell = model("frag.voxel", { x: 0.01, y: -0.01, z: -0.005 }, pivot);
    const shadow = decal("contact.png", { y: 0.025, scaleX: 0.62, scaleY: 0.55 }, 0xffffff, 0.98);
    const light = decal("glow.png", {}, 0xff5012, 0.73);
    function show(visible: boolean) {
      world.setField(shell, Model3D, "visible", visible);
      world.setField(shadow, Primitive3D, "visible", visible);
      world.setField(light, Primitive3D, "visible", visible);
    }
    show(false);
    return { show, pivot, shadow, light };
  });
  let count = 0;
  return (alpha: number, reduced: boolean) => {
    let used = 0;
    flying.each((id, frag) => {
      const item = pool[used]!;
      if (used >= count) item.show(true);
      used++;
      const { m03: x, m13: y, m23: z } = sampleTransform3D(app.world, id, alpha);
      const age = fuseTicks - frag.fuse + alpha;
      const spin = reduced ? 0 : Math.min(58, age) * 0.14;
      world.set(item.pivot, Transform3D, { x, y, z, qx: detSin(spin), qw: detCos(spin) });
      world.set(item.shadow, Transform3D, { x, z });
      const size = reduced ? 0.8 : (0.98 + 0.26 * detCos(0.74 * age)) * (1 + age / fuseTicks);
      world.set(item.light, Transform3D, {
        x,
        y: Math.max(0.04, y - 0.08),
        z,
        scaleX: size,
        scaleY: size,
      });
    });
    for (let i = used; i < count; i++) pool[i]!.show(false);
    count = used;
  };
}

export function effects(app: App, view: Models, player: EntityId, team: Team) {
  const { world, node, decal } = view;
  const random = createRng(472);
  // All effects are owned by the scene. Reuse the oldest slot in a firefight.
  function pool<T extends { id: EntityId }>(count: number, create: () => T) {
    const slots = Array.from({ length: count }, () => {
      const item = create();
      world.setField(item.id, Primitive3D, "visible", false);
      return { ...item, life: 0, age: 0 };
    });
    let index = 0;
    function spawn(life: number) {
      const item = slots[index]!;
      index = (index + 1) % count;
      world.setField(item.id, Primitive3D, "visible", true);
      item.life = life;
      item.age = 0;
      return item;
    }
    function update(dt: number, pose: (slot: (typeof slots)[number], t: number) => void) {
      for (const slot of slots) {
        if (!slot.life) continue;
        if (slot.age >= slot.life) {
          world.setField(slot.id, Primitive3D, "visible", false);
          slot.life = 0;
          continue;
        }
        pose(slot, slot.age / slot.life);
        slot.age += dt;
      }
    }
    return { spawn, update };
  }

  function path(enemy: boolean) {
    return {
      id: decal(enemy ? "incoming.png" : "tracer.png", {}, 0xffffff, 1),
      x: 0,
      y: 0,
      z: 0,
      dx: 0,
      dz: 0,
      distance: 0,
      width: 0,
      impact: undefined as Bullet | undefined,
    };
  }
  const quietBlast = pool(2, () => ({
    id: decal("pulse.png", { scaleX: blastRadius * 2, scaleY: blastRadius * 2 }, 0xff943d, 0.72),
  }));
  const tracers = pool(18, () => path(false));
  const incoming = pool(20, () => path(true));
  const flares = pool(14, () => ({ id: decal("flare.png", {}, 0xffffff, 1), size: 0 }));
  const vapor = pool(28, () => ({
    id: decal("mist.png", {}, 0xffffff, 0.58),
    x: 0,
    y: 0,
    z: 0,
    dx: 0,
    dz: 0,
    size: 0,
  }));
  const fragments = pool(86, () => {
    const id = node({});
    world.add(id, Primitive3D);
    world.add(id, Surface3D, { kind: "basic" });
    return { id, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, spin: 0, size: 0, ratio: 0 };
  });
  const flash = node({});
  world.add(flash, Light3D, { kind: "point", range: 4.5, color: 0xffac45, intensity: 0 });
  let energy = 0;
  let lastFoot = 0;
  let lastSlide = 0;

  function spark(x: number, y: number, z: number, size: number, dx: number, dz: number) {
    const f = flares.spawn(0.092);
    f.size = size;
    world.set(f.id, Transform3D, { x, y, z, ...along(dx, dz) });
  }
  function smoke(x: number, y: number, z: number, dx: number, dz: number, size: number) {
    const cloud = vapor.spawn(0.23 + random() * 0.24);
    Object.assign(cloud, { x, y, z, dx, dz, size });
  }
  function chip(
    x: number,
    y: number,
    z: number,
    color: number,
    size: number,
    life: number,
    ratio: number,
  ) {
    const part = fragments.spawn(life);
    world.setField(part.id, Surface3D, "color", color);
    const angle = random() * Math.PI * 2;
    const speed = 1.4 + random() * 4;
    Object.assign(part, {
      x,
      y,
      z,
      size,
      ratio,
      spin: angle,
      vx: detCos(angle) * speed,
      vz: detSin(angle) * speed,
      vy: 1.3 + random() * 3.1,
    });
    return part;
  }

  function fire(shot: Bullet, reduced: boolean) {
    const hero = shot.owner === player;
    const muzzle = team.socket(shot.owner, "muzzle");
    if (!muzzle && shot.victim !== player) return;
    const range = Math.max(shot.distance, 0.001);
    const dx = (shot.endX - shot.x) / range,
      dz = (shot.endZ - shot.z) / range;
    // A gun can extend into a nearby crate. Keep the flash on the shooter's side.
    const offset = muzzle ? (muzzle.m03 - shot.x) * dx + (muzzle.m23 - shot.z) * dz : 0;
    const reach = Math.max(0, range - 0.17);
    const start = muzzle ? Math.min(offset, reach) : Math.max(0, range - 3);
    const x = muzzle && offset <= reach ? muzzle.m03 : shot.x + dx * start;
    const y = muzzle ? muzzle.m13 : 1.06;
    const z = muzzle && offset <= reach ? muzzle.m23 : shot.z + dz * start;
    if (muzzle && shot.pellet === 0) {
      const aim = app.world.get(shot.owner, Soldier);
      spark(x, y, z, shot.heavy ? 2.1 : 1.45, aim.aimX, aim.aimZ);
      if (!reduced) {
        smoke(x, y, z, dx, dz, 1.3);
        const port = team.socket(shot.owner, "eject");
        if (port) {
          const shell = chip(
            port.m03,
            port.m13,
            port.m23,
            shot.heavy ? 0xe22e21 : 0xffc245,
            0.062,
            1.65,
            2.25,
          );
          const speed = 2.1 + random() * 1.5;
          shell.vx = -dz * speed - dx;
          shell.vz = dx * speed - dz;
        }
        if (hero) {
          energy = shot.heavy ? 22 : 13;
          world.set(flash, Transform3D, { x, y: y + 0.42, z });
        }
      }
    }
    const distance = detHypot(shot.endX - x, shot.endZ - z);
    if (distance > 0.25) {
      const trace = (hero ? tracers : incoming).spawn(0.07 + Math.min(0.09, distance * 0.005));
      Object.assign(trace, {
        x,
        y,
        z,
        dx: shot.endX - x,
        dz: shot.endZ - z,
        distance,
        width: shot.heavy ? 0.31 : 0.49,
        impact: shot.wall || shot.victim !== NULL_ENTITY ? shot : undefined,
      });
      world.set(trace.id, Transform3D, along(trace.dx, trace.dz));
    } else if (shot.wall || shot.victim !== NULL_ENTITY) {
      impact(shot, reduced);
    }
  }

  function impact(shot: Bullet, reduced: boolean) {
    if (shot.lethal && !reduced) return;
    const range = Math.max(0.001, shot.distance);
    const dx = (shot.endX - shot.x) / range,
      dz = (shot.endZ - shot.z) / range;
    const endX = shot.endX - dx * 0.1,
      endZ = shot.endZ - dz * 0.1;
    spark(endX, 1.09, endZ, shot.wall ? 0.72 : 1.08, -dz, dx);
    if (reduced) return;
    const count = shot.armorBroken ? 10 : shot.heavy ? 2 : 6;
    for (let i = 0; i < count; i++) {
      const color = i % 2 ? 0xfff6ca : shot.armorBroken ? 0x52edff : 0xffbd3b;
      const size = (shot.armorBroken ? 0.064 : 0.032) + random() * 0.036;
      const part = chip(endX, 1.11, endZ, color, size, 0.15 + random() * 0.16, 2.3);
      part.vx -= dx * 2;
      part.vz -= dz * 2;
    }
    if (shot.pellet === 0) smoke(endX, 1.1, endZ, -dx, -dz, 1.2);
  }

  function blast(x: number, y: number, z: number, reduced: boolean) {
    if (reduced) {
      const pulse = quietBlast.spawn(0.32);
      world.set(pulse.id, Transform3D, { x, y, z });
      return;
    }
    for (let i = 0; i < 18; i++) {
      const part = chip(x, y, z, i % 3 ? 0xff981b : 0xffeba4, 0.05 + random() * 0.06, 0.68, 2.1);
      part.vx *= 1.7;
      part.vy *= 1.42;
      part.vz *= 1.7;
    }
  }

  function powder() {
    const hero = app.world.get(player, Soldier);
    const foot = Math.floor(hero.stride * 2);
    if (hero.dash ? hero.dash === lastSlide : foot === lastFoot) return;
    lastFoot = foot;
    lastSlide = hero.dash;
    const { relativeVx: vx, relativeVz: vz, gait } = app.world.get(player, CharacterMotor3D);
    if (gait < 0.6) return;
    const at = app.world.get(player, Transform3D);
    const dx = vx / gait,
      dz = vz / gait;
    const side = foot ? 0.16 : -0.16;
    const x = at.x - dx * 0.33 + dz * side;
    const z = at.z - dz * 0.33 - dx * side;
    smoke(x, 0.12, z, -dx, -dz, hero.dash ? 2.55 : 1.34);
  }

  function streak(trace: ReturnType<typeof tracers.spawn>, t: number) {
    const head = saturate(t * 1.85 + Math.min(0.43, 2.5 / trace.distance));
    if (head === 1 && trace.impact) {
      impact(trace.impact, reducedMotion);
      trace.impact = undefined;
    }
    const tail = Math.max(0, head - 6 / trace.distance, (t - 0.23) / 0.77);
    const mid = (head + tail) * 0.5;
    world.set(trace.id, Transform3D, {
      x: trace.x + mid * trace.dx,
      z: trace.z + mid * trace.dz,
      y: trace.y + (1.06 - trace.y) * mid,
      scaleX: trace.width * (1 - t * t),
      scaleY: (head - tail) * trace.distance,
    });
  }
  let reducedMotion = false;
  function draw(dt: number, shots: readonly Bullet[], reduced: boolean) {
    if (!dt && !shots.length) return;
    reducedMotion = reduced;
    for (const shot of shots) fire(shot, reduced);
    if (!reduced) powder();
    world.setField(flash, Light3D, "intensity", energy);
    energy = Math.max(0, energy - dt * 248);
    quietBlast.update(dt, (pulse, t) =>
      world.setField(pulse.id, Surface3D, "opacity", 0.72 * (1 - t)),
    );
    tracers.update(dt, streak);
    incoming.update(dt, streak);
    flares.update(dt, (f, t) => {
      const size = f.size * (1 - t);
      world.set(f.id, Transform3D, { scaleX: size, scaleY: size * 1.3 });
    });
    vapor.update(dt, (v, t) => {
      const scale = v.size * (0.43 + t * 1.3);
      world.set(v.id, Transform3D, {
        x: v.x + t * v.dx * 0.55 + t * t * 0.32,
        z: v.z + t * v.dz * 0.55,
        y: v.y + t * 0.71,
        scaleX: scale,
        scaleY: scale,
      });
      world.setField(v.id, Surface3D, "opacity", Math.ceil((1 - t) * 6) / 9);
    });
    fragments.update(dt, (p, t) => {
      const size = p.size * saturate((1 - t) * 3);
      world.set(p.id, Transform3D, {
        x: p.x,
        y: p.y,
        z: p.z,
        scaleX: size,
        scaleY: size,
        scaleZ: size * p.ratio,
        qy: detSin(p.spin),
        qw: detCos(p.spin),
      });
      if (p.y <= 0.04 && !p.vy) return;
      p.spin += dt * 12;
      p.x += p.vx * dt;
      p.z += p.vz * dt;
      p.vy -= 20 * dt;
      p.y += p.vy * dt;
      if (p.y < 0.04) {
        p.y = 0.04;
        p.vy = p.vy < -1.6 ? -p.vy * 0.34 : 0;
        p.vx *= 0.55;
        p.vz *= 0.55;
      }
    });
  }
  return { draw, blast };
}
