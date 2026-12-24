import type { App } from "@takten/core";
import { NULL_ENTITY, Read, type EntityId } from "@takten/ecs";
import {
  Billboard3D,
  createRibbon3D,
  Light3D,
  Model3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import { createRng, detAtan2, detCos, detExp, detHypot, detSin } from "@takten/math";
import { CharacterMotor3D } from "@takten/physics3d";
import { onSceneLeave } from "@takten/scene/runtime";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { blastRadius } from "./grenades";
import { type Models, saturate } from "./models";
import type { Team } from "./operators";
import { entrants, Frag, Soldier, fuseTicks, packs, type Shot } from "./state";

type Bullet = ReturnType<typeof Shot.factory>;

export function along(x: number, z: number) {
  const half = detAtan2(-x, -z) * 0.5;
  const c = detCos(half) * Math.SQRT1_2;
  const s = detSin(half) * Math.SQRT1_2;
  return { qx: -c, qy: s, qz: s, qw: c };
}

// The throw animation gates subsequent launches, so normally at most three fuses overlap,
// but the pool grows dynamically if more live grenades appear simultaneously.
export function flight(app: App, view: Models) {
  const { world, node, model, decal, assets } = view;
  const flying = app.world.query(Read(Frag));
  const trailTexture = assets.texture("tracer.png");
  type Slot = {
    show(visible: boolean): void;
    releaseTrail(): void;
    sampleTrail(x: number, y: number, z: number, time: number, alpha: number, fresh: boolean): void;
    pivot: EntityId;
    shadow: EntityId;
    light: EntityId;
    lastId: EntityId;
    prevX: number;
    prevZ: number;
    axisX: number;
    axisZ: number;
  };
  function createSlot(): Slot {
    const pivot = node({});
    const shell = model("frag.voxel", { x: 0.01, y: -0.01, z: -0.005 }, pivot);
    const shadow = decal("contact.png", { y: 0.025, scaleX: 0.62, scaleY: 0.55 }, 0xffffff, 0.98);
    const light = decal("glow.png", {}, 0xff5012, 0.73);
    const from = { x: 0, y: 0, z: 0 };
    const to = { x: 0, y: 0, z: 0 };
    let ribbon: ReturnType<typeof createRibbon3D> | undefined;
    function releaseTrail() {
      ribbon?.release();
      ribbon = undefined;
    }
    function sampleTrail(
      x: number,
      y: number,
      z: number,
      time: number,
      alpha: number,
      fresh: boolean,
    ) {
      if (fresh) {
        releaseTrail();
        ribbon = createRibbon3D(app, {
          from,
          to,
          seconds: 0.24,
          maxPoints: 16,
          breakDistance: 1.8,
          texture: trailTexture,
          color: 0xffb35c,
          opacity: 0.74,
        });
      }
      if (!ribbon) return;
      from.x = x;
      from.y = y + 0.065;
      from.z = z;
      to.x = x;
      to.y = Math.max(0.02, y - 0.065);
      to.z = z;
      ribbon.sample(time, alpha, fresh);
    }
    function show(visible: boolean) {
      world.setField(shell, Model3D, "visible", visible);
      world.setField(shadow, Primitive3D, "visible", visible);
      world.setField(light, Primitive3D, "visible", visible);
      if (!visible) releaseTrail();
    }
    show(false);
    return {
      show,
      releaseTrail,
      sampleTrail,
      pivot,
      shadow,
      light,
      lastId: NULL_ENTITY,
      prevX: 0,
      prevZ: 0,
      axisX: 1,
      axisZ: 0,
    };
  }
  const pool: Slot[] = Array.from(
    { length: Math.ceil(fuseTicks / packs.grenade.duration) },
    createSlot,
  );
  let count = 0;
  let trailClock = 0;

  function clearTrails() {
    for (const item of pool) {
      item.releaseTrail();
      item.lastId = NULL_ENTITY;
    }
  }
  const detachSeek = app.onTimelineSeek((delta) => {
    if (delta === 1 && app.executionPhase === "stepping_once") return;
    clearTrails();
  });
  if (app.plugins.includes("scenes")) {
    const detachLeave = onSceneLeave(app, () => {
      clearTrails();
      detachSeek();
      detachLeave();
    });
  }

  return (alpha: number, reduced: boolean, dt: number) => {
    if (dt > 0) trailClock += dt;
    let used = 0;
    flying.each((id, frag) => {
      let item = pool[used];
      if (!item) {
        item = createSlot();
        pool.push(item);
      }
      const newlyShown = used >= count;
      if (newlyShown) item.show(true);
      used++;
      const { m03: x, m13: y, m23: z } = sampleTransform3D(app.world, id, alpha);
      const fresh = newlyShown || item.lastId !== id;
      if (fresh) {
        item.lastId = id;
        item.prevX = x;
        item.prevZ = z;
        item.axisX = 1;
        item.axisZ = 0;
      } else {
        const vx = x - item.prevX;
        const vz = z - item.prevZ;
        const speed = detHypot(vx, vz);
        if (speed > 0.002) {
          // Perpendicular horizontal axis so the frag tumbles end-over-end along its travel arc.
          item.axisX = -vz / speed;
          item.axisZ = vx / speed;
        }
        item.prevX = x;
        item.prevZ = z;
      }
      const age = fuseTicks - frag.fuse + alpha;
      const spin = reduced ? 0 : Math.min(58, age) * 0.14;
      const s = detSin(spin);
      world.set(item.pivot, Transform3D, {
        x,
        y,
        z,
        qx: item.axisX * s,
        qy: 0,
        qz: item.axisZ * s,
        qw: detCos(spin),
      });
      world.set(item.shadow, Transform3D, { x, z });
      const size = reduced ? 0.8 : (0.98 + 0.26 * detCos(0.74 * age)) * (1 + age / fuseTicks);
      world.set(item.light, Transform3D, {
        x,
        y: Math.max(0.04, y - 0.08),
        z,
        scaleX: size,
        scaleY: size,
      });
      if (reduced) item.releaseTrail();
      else item.sampleTrail(x, y, z, trailClock, alpha, fresh);
    });
    for (let i = used; i < count; i++) {
      pool[i]!.show(false);
      pool[i]!.lastId = NULL_ENTITY;
    }
    count = used;
  };
}

export function effects(app: App, view: Models, player: EntityId, team: Team) {
  const { world, node, decal, assets } = view;
  const random = createRng(472);
  const runners = app.world.query(Read(Soldier), Read(CharacterMotor3D), Read(Transform3D));

  function billboard(file: "flare.png" | "mist.png", color: number, opacity: number) {
    const id = node({});
    world.add(id, Billboard3D, {
      texture: assets.texture(file),
      width: 1,
      height: 1,
      visible: false,
    });
    world.add(id, Surface3D, { kind: "basic", alphaMode: "blend", color, opacity });
    return id;
  }

  // All effects are owned by the scene. Reuse the oldest slot in a firefight.
  function pool<T extends { id: EntityId }>(
    count: number,
    create: () => T,
    setVisible: (id: EntityId, visible: boolean) => void,
    onExpire?: (slot: T & { life: number; age: number }) => void,
  ) {
    const slots = Array.from({ length: count }, () => {
      const item = create();
      setVisible(item.id, false);
      return { ...item, life: 0, age: 0 };
    });
    let index = 0;
    function spawn(life: number) {
      const item = slots[index]!;
      index = (index + 1) % count;
      setVisible(item.id, true);
      item.life = life;
      item.age = 0;
      return item;
    }
    function update(dt: number, pose: (slot: (typeof slots)[number], t: number) => void) {
      for (const slot of slots) {
        if (!slot.life) continue;
        if (slot.age >= slot.life) {
          onExpire?.(slot);
          setVisible(slot.id, false);
          slot.life = 0;
          continue;
        }
        pose(slot, slot.age / slot.life);
        slot.age += dt;
      }
    }
    function clear() {
      for (const slot of slots) {
        if (!slot.life) continue;
        setVisible(slot.id, false);
        slot.life = 0;
        slot.age = 0;
      }
      index = 0;
    }
    return { spawn, update, clear };
  }

  const showPrimitive = (id: EntityId, visible: boolean) =>
    world.setField(id, Primitive3D, "visible", visible);
  const showBillboard = (id: EntityId, visible: boolean) =>
    world.setField(id, Billboard3D, "visible", visible);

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
  function flushImpact(trace: ReturnType<typeof path>) {
    if (!trace.impact) return;
    impact(trace.impact, reducedMotion);
    trace.impact = undefined;
  }

  const quietBlast = pool(
    2,
    () => ({
      id: decal("pulse.png", { scaleX: blastRadius * 2, scaleY: blastRadius * 2 }, 0xff943d, 0.72),
    }),
    showPrimitive,
  );
  const tracers = pool(20, () => path(false), showPrimitive, flushImpact);
  const incoming = pool(22, () => path(true), showPrimitive, flushImpact);
  const flares = pool(
    18,
    () => ({ id: billboard("flare.png", 0xffffff, 1), size: 0, aspect: 1.15 }),
    showBillboard,
  );
  const vapor = pool(
    36,
    () => ({
      id: billboard("mist.png", 0xffffff, 0.58),
      x: 0,
      y: 0,
      z: 0,
      dx: 0,
      dz: 0,
      size: 0,
      rise: 0.71,
    }),
    showBillboard,
  );
  const fragments = pool(
    86,
    () => {
      const id = node({});
      world.add(id, Primitive3D);
      world.add(id, Surface3D, { kind: "basic" });
      return { id, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, spin: 0, size: 0, ratio: 0 };
    },
    showPrimitive,
  );
  const flash = node({});
  world.add(flash, Light3D, { kind: "point", range: 5, color: 0xffac45, intensity: 0 });
  const burstLight = node({});
  world.add(burstLight, Light3D, { kind: "point", range: 11, color: 0xff8a24, intensity: 0 });
  let energy = 0;
  let flashLit = false;
  let burstEnergy = 0;
  let burstDecay = 10;
  let burstLit = false;
  const lastFoot = new Uint8Array(entrants);
  const lastSlide = new Uint8Array(entrants);

  function resetTransient() {
    quietBlast.clear();
    tracers.clear();
    incoming.clear();
    flares.clear();
    vapor.clear();
    fragments.clear();
    energy = 0;
    burstEnergy = 0;
    if (flashLit) {
      world.setField(flash, Light3D, "intensity", 0);
      flashLit = false;
    }
    if (burstLit) {
      world.setField(burstLight, Light3D, "intensity", 0);
      burstLit = false;
    }
    lastFoot.fill(0);
    lastSlide.fill(0);
  }

  const detachSeek = app.onTimelineSeek((delta) => {
    if (delta === 1 && app.executionPhase === "stepping_once") return;
    resetTransient();
  });
  if (app.plugins.includes("scenes")) {
    const detachLeave = onSceneLeave(app, () => {
      detachSeek();
      detachLeave();
    });
  }

  function spark(x: number, y: number, z: number, size: number, color = 0xffffff, aspect = 1.15) {
    const f = flares.spawn(0.095);
    f.size = size;
    f.aspect = aspect;
    world.set(f.id, Transform3D, { x, y, z });
    world.setField(f.id, Surface3D, "color", color);
  }
  function smoke(
    x: number,
    y: number,
    z: number,
    dx: number,
    dz: number,
    size: number,
    color = 0xedf6ff,
    rise = 0.71,
  ) {
    const cloud = vapor.spawn(0.24 + random() * 0.25);
    Object.assign(cloud, { x, y, z, dx, dz, size, rise });
    world.setField(cloud.id, Surface3D, "color", color);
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
      const flareSize = shot.heavy ? 2.35 : shot.precision ? 2.05 : 1.48;
      const flareColor = shot.precision ? 0xd8fbff : shot.heavy ? 0xffb350 : 0xffe08a;
      spark(x, y, z, flareSize, flareColor, shot.heavy ? 1.3 : 1.12);
      if (!reduced) {
        const smokeColor = shot.precision ? 0xd6eeff : shot.heavy ? 0xe4dcd2 : 0xdfe8f2;
        smoke(x, y, z, dx, dz, shot.heavy ? 1.65 : 1.28, smokeColor);
        if (shot.heavy || shot.precision) {
          smoke(
            x + dx * 0.45,
            y,
            z + dz * 0.45,
            dx * 1.4,
            dz * 1.4,
            shot.heavy ? 1.35 : 0.92,
            smokeColor,
            0.45,
          );
        }
        const port = team.socket(shot.owner, "eject");
        if (port) {
          const shell = chip(
            port.m03,
            port.m13,
            port.m23,
            shot.heavy ? 0xe22e21 : shot.precision ? 0xffe488 : 0xffc245,
            shot.precision ? 0.072 : 0.062,
            1.65,
            shot.precision ? 2.6 : 2.25,
          );
          const speed = 2.1 + random() * 1.5;
          shell.vx = -dz * speed - dx;
          shell.vz = dx * speed - dz;
        }
        if (hero) {
          energy = shot.heavy ? 26 : shot.precision ? 24 : 14;
          world.set(flash, Transform3D, { x, y: y + 0.42, z });
          world.setField(
            flash,
            Light3D,
            "color",
            shot.precision ? 0xc8f0ff : shot.heavy ? 0xff9636 : 0xffac45,
          );
        } else if (burstEnergy < 12) {
          // Dynamic flash light for visible enemy gunfire when no explosion light dominates.
          burstEnergy = shot.heavy ? 14 : 11;
          burstDecay = 26;
          world.set(burstLight, Transform3D, { x, y: y + 0.4, z });
          world.set(burstLight, Light3D, { color: 0xffaa44, range: 5 });
        }
      }
    }
    const distance = detHypot(shot.endX - x, shot.endZ - z);
    if (distance > 0.25) {
      const life = shot.precision
        ? 0.095 + Math.min(0.08, distance * 0.004)
        : 0.07 + Math.min(0.09, distance * 0.005);
      const trace = (hero ? tracers : incoming).spawn(life);
      const tracerColor = hero
        ? shot.precision
          ? 0xb8f6ff
          : shot.heavy
            ? 0xffcb66
            : 0xffe49a
        : shot.precision
          ? 0xff785a
          : 0xffffff;
      world.setField(trace.id, Surface3D, "color", tracerColor);
      Object.assign(trace, {
        x,
        y,
        z,
        dx: shot.endX - x,
        dz: shot.endZ - z,
        distance,
        width: shot.precision ? 0.25 : shot.heavy ? 0.29 : 0.42,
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
    const flareColor = shot.armorBroken ? 0x5ef2ff : shot.wall ? 0xe8f5ff : 0xffb354;
    const flareSize = shot.armorBroken ? 1.55 : shot.wall ? 0.82 : 1.15;
    spark(endX, 1.09, endZ, flareSize, flareColor, 1.05);
    if (reduced) return;
    const count = shot.armorBroken ? 11 : shot.heavy ? 3 : 6;
    for (let i = 0; i < count; i++) {
      const color = shot.armorBroken
        ? i % 2
          ? 0xfff6ca
          : 0x52edff
        : shot.wall
          ? i % 3 === 0
            ? 0xfff3c4
            : i % 2
              ? 0xeaf4ff
              : 0x8ca6c2
          : i % 2
            ? 0xfff6ca
            : 0xffbd3b;
      const size = (shot.armorBroken ? 0.066 : 0.034) + random() * 0.036;
      const part = chip(endX, 1.11, endZ, color, size, 0.16 + random() * 0.17, 2.3);
      part.vx -= dx * 2;
      part.vz -= dz * 2;
    }
    if (shot.pellet === 0) {
      const mistColor = shot.armorBroken ? 0x9cf8ff : shot.wall ? 0xdcecff : 0xf0e0d4;
      smoke(endX, 1.1, endZ, -dx, -dz, shot.armorBroken ? 1.5 : 1.2, mistColor);
    }
  }

  function blast(x: number, y: number, z: number, reduced: boolean) {
    if (reduced) {
      const pulse = quietBlast.spawn(0.32);
      world.set(pulse.id, Transform3D, { x, y, z });
      return;
    }
    burstEnergy = 46;
    burstDecay = 9;
    world.set(burstLight, Transform3D, { x, y: Math.max(0.85, y + 0.6), z });
    world.set(burstLight, Light3D, { color: 0xff8a24, range: 12 });
    for (let i = 0; i < 18; i++) {
      const part = chip(x, y, z, i % 3 ? 0xff981b : 0xffeba4, 0.05 + random() * 0.06, 0.68, 2.1);
      part.vx *= 1.7;
      part.vy *= 1.42;
      part.vz *= 1.7;
    }
  }

  function powder() {
    runners.each((id, actor, motor, at) => {
      if (!actor.health) return;
      const hero = id === player;
      // Only spawn puffs for the player or currently visible bots (avoids extra raycasts).
      if (!hero && !team.socket(id, "muzzle")) return;
      const slot = actor.slot;
      const foot = Math.floor(actor.stride * 2);
      const sliding = actor.dash > 0;
      const footChanged = foot !== lastFoot[slot];
      const slideChanged = actor.dash !== lastSlide[slot];
      if (sliding ? !slideChanged : !footChanged) return;
      lastFoot[slot] = foot;
      lastSlide[slot] = actor.dash;
      const { relativeVx: vx, relativeVz: vz, gait } = motor;
      if (gait < (hero ? 0.6 : 1.35)) return;
      const dx = vx / gait,
        dz = vz / gait;
      const side = foot ? 0.16 : -0.16;
      const x = at.x - dx * 0.33 + dz * side;
      const z = at.z - dz * 0.33 - dx * side;
      if (sliding) {
        // Slide rooster-tail: emit every 3 ticks for lush snow spray without flooding the pool.
        if (actor.dash % 3 === 0) {
          smoke(x, 0.16, z, -dx * 1.4, -dz * 1.4, hero ? 2.15 : 1.6, 0xeaf5ff, 0.52);
          if (hero) {
            const spray = chip(x, 0.18, z, 0xf2f9ff, 0.036 + random() * 0.024, 0.24, 1.4);
            spray.vx = -dx * 1.8 + (random() - 0.5) * 1.6;
            spray.vz = -dz * 1.8 + (random() - 0.5) * 1.6;
            spray.vy = 1.6 + random() * 1.2;
          }
        }
      } else {
        smoke(x, 0.14, z, -dx, -dz, hero ? 1.25 : 0.98, 0xe4f1ff, 0.56);
      }
    });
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
    if (energy > 0.05) {
      world.setField(flash, Light3D, "intensity", energy);
      flashLit = true;
      energy *= detExp(-dt * 28);
    } else if (flashLit) {
      energy = 0;
      world.setField(flash, Light3D, "intensity", 0);
      flashLit = false;
    }
    if (burstEnergy > 0.05) {
      world.setField(burstLight, Light3D, "intensity", burstEnergy);
      burstLit = true;
      burstEnergy *= detExp(-dt * burstDecay);
    } else if (burstLit) {
      burstEnergy = 0;
      world.setField(burstLight, Light3D, "intensity", 0);
      burstLit = false;
    }
    quietBlast.update(dt, (pulse, t) =>
      world.setField(pulse.id, Surface3D, "opacity", 0.72 * (1 - t)),
    );
    tracers.update(dt, streak);
    incoming.update(dt, streak);
    flares.update(dt, (f, t) => {
      const size = f.size * (1 - t * t);
      world.set(f.id, Billboard3D, { width: size, height: size * f.aspect });
    });
    vapor.update(dt, (v, t) => {
      const scale = v.size * (0.43 + t * 1.3);
      world.set(v.id, Transform3D, {
        x: v.x + t * v.dx * 0.55 + t * t * 0.32,
        z: v.z + t * v.dz * 0.55,
        y: v.y + t * v.rise,
      });
      world.set(v.id, Billboard3D, { width: scale, height: scale });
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
