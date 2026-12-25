import { motion, surfaces } from "@project/tables";
import type { App, FrameInfo } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { bindParticles3D, Model3D, type ParticleRows3D } from "@takten/graphics3d";
import type { Models } from "../models";
import { detHypot, detCos, detSin, type Vec3 } from "@takten/math";
import { Physics3D } from "@takten/physics3d";
import { projectionSpan3D, Render, trackRenderTimeline, type View3D } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import type { Team } from "../operators";
import { Action, Motion } from "./control";
import { Life, Member, RecoveryRight, Squad, entrants } from "./match";
import { onTouchdown, type Touchdown } from "./contact";
import type { CanSee } from "../sight";
import { createAmbientWindRig } from "./vfxPrograms";

// Keep each pair in one segmented strip. The renderer charges one draw per
// binding and reports its emitter, admitted points and any tier rejection.
const colors = [
  0xff5446, 0x39deff, 0xfaff45, 0xdb65ff, 0x3cff8d, 0xff9837, 0x548bff, 0xff54aa, 0x30edcc,
  0xc4ff46, 0x906aff, 0xffca5a, 0x4bac63, 0xff9abd, 0x68a1cb, 0xff7953, 0xbb6eee, 0x77f9ff,
  0xf89226, 0xff4477, 0x92ff67, 0x5786cb, 0xeaa4fa, 0xffed91, 0xff7140, 0x67ccab, 0x7a54ff,
  0xfbd743, 0x87a5ff, 0xb6f4dc, 0xffbc94, 0x9fd232,
];

interface Section {
  from: Vec3;
  edge: Vec3;
  segment: number;
  color: number;
  opacity: number;
}

/** World units per vertical logical pixel at `(x, y, z)` for both orthographic and perspective views. */
export function worldPixelScale(view: View3D | undefined, x: number, y: number, z: number): number {
  if (!view || view.kind !== "3d" || !(view.viewport.height > 0)) return 0;
  if (view.projection.kind === "orthographic") {
    return view.projection.height / view.viewport.height;
  }
  const { m02, m12, m22, m03, m13, m23 } = view.pose;
  const forwardDepth = -(x - m03) * m02 - (y - m13) * m12 - (z - m23) * m22;
  const distance = Math.max(
    view.projection.near,
    forwardDepth > 0 ? forwardDepth : detHypot(x - m03, detHypot(y - m13, z - m23)),
  );
  return projectionSpan3D(view.projection, distance) / view.viewport.height;
}

function strip(app: App, emitter: string) {
  const rows: Section[] = [];
  const particles: ParticleRows3D = {
    emitter,
    priority: "impact",
    get count() {
      return rows.length;
    },
    worldPosition: (i) => rows[i]!.from,
    value(name, i) {
      const row = rows[i]!;
      switch (name) {
        case "edge":
          return row.edge;
        case "segment":
          return row.segment;
        case "color":
          return row.color;
        case "opacity":
          return row.opacity;
        default:
          throw Error(emitter + ": unknown ribbon attribute " + name);
      }
    },
  };
  return {
    rows,
    bind: () =>
      bindParticles3D(app, particles, [
        { kind: "ribbon", edge: "edge", segment: "segment", color: "color", opacity: "opacity" },
      ]),
  };
}

interface Stamp extends Section {
  time: number;
}
interface Burst extends ReturnType<typeof Touchdown.factory> {
  time: number;
}

export function movementEffects(app: App, context: SceneContext, team: Team, models: Models) {
  const { world } = app;
  const render = app.get(Render);
  const physics = app.get(Physics3D);
  const tables = app.get(Tables);
  const profile = tables.get(motion, "operator");
  const actors = world.query(Read(Member), Read(Motion), Read(Life), Read(Action));
  const trails = strip(app, "squad-trails");
  const jets = strip(app, "brake-flare");
  const earth = strip(app, "earth-trenches");
  const water = strip(app, "water-splashes");
  const dust = strip(app, "slide-dust");
  const contact = strip(app, "landing-dust");
  const beam = strip(app, "recovery-beam");
  const batches = [trails, jets, earth, water, dust, contact, beam];
  const wind = createAmbientWindRig(app);
  const flight = Array.from({ length: entrants * 2 }, () => [] as Stamp[]);
  const trenches = Array.from({ length: entrants * 2 }, () => [] as Stamp[]);
  const beacons: EntityId[] = [];
  context.onCleanup(
    models.assets.retain([models.assets.asset("model3d", "recovery-beacon.voxel")]),
  );

  const bursts: Burst[] = [];
  const lastEarth = new Int32Array(entrants).fill(-1);
  const earthSegment = new Uint32Array(entrants);
  let time = 0;
  let epoch = trackRenderTimeline(app);
  let releases = batches.map((b) => b.bind());
  function clear() {
    for (const release of releases) release();
    if (!models.world.disposed)
      for (const id of beacons) models.world.setField(id, Model3D, "visible", false);
    for (const b of batches) b.rows.length = 0;
    for (const line of [...flight, ...trenches]) line.length = 0;
    wind.clear();
    lastEarth.fill(-1);
  }
  context.onCleanup(() => {
    clear();
    wind.dispose();
  });
  context.onCleanup(
    app.onTimelineSeek((delta) => {
      if (delta === 1 && app.executionPhase === "stepping_once") return;
      clear();
      bursts.length = 0;
    }),
  );
  context.onCleanup(onTouchdown(app, (e) => bursts.push({ ...e, time })));

  function sample(line: Stamp[], point: Section, interval: number, limit: number) {
    const last = line.at(-1);
    if (
      last &&
      (last.segment !== point.segment ||
        time - last.time > 0.2 ||
        detHypot(last.from.x - point.from.x, last.from.z - point.from.z) > 8)
    )
      line.length = 0;
    if (line.length >= 2 && time - line.at(-2)!.time < interval) line.pop();
    if (line.length >= limit) line.shift();
    line.push({ ...point, time });
  }
  function drain(lines: Stamp[][], output: Section[], lifetime: number) {
    for (const line of lines) {
      while (line.length && time - line[0]!.time >= lifetime) line.shift();
      if (line.length < 2) continue;
      for (const point of line) {
        const u = Math.max(0, Math.min(1, (time - point.time) / lifetime));
        point.opacity = 0.72 * (1 - u) * (1 - u);
        output.push(point);
      }
    }
  }
  function draw({ dt, alpha }: FrameInfo, canSee: CanSee) {
    if (!epoch()) {
      clear();
      epoch = trackRenderTimeline(app);
      releases = batches.map((b) => b.bind());
    }
    for (const batch of batches) batch.rows.length = 0;
    time += dt;
    const view = render.displayedViews.find((v): v is View3D => v.kind === "3d");
    const low = render.quality === "low";
    if (view) {
      const { m02, m12, m22, m03, m13, m23 } = view.pose;
      const focusDist = view.projection.kind === "orthographic" ? 18 : 9;
      wind.sample(
        {
          x: m03 - m02 * focusDist,
          y: Math.max(1.5, m13 - m12 * focusDist),
          z: m23 - m22 * focusDist,
        },
        dt,
      );
    } else {
      wind.sample({ x: 0, y: 2, z: 0 }, dt);
    }
    let shown = 0;
    actors.each((id, member, travel, life, action) => {
      const { slot } = member;
      const { phase } = travel;
      if (life.phase !== "alive") return;
      if (phase === "descending" || phase === "braking") {
        const squad = world.getField(member.squad, Squad, "id");
        const color = colors[squad % colors.length]!;
        const dx = detCos(travel.yaw),
          dz = -detSin(travel.yaw);
        const backX = detSin(travel.yaw),
          backZ = detCos(travel.yaw);
        const diveFrac = Math.max(0, Math.min(1, travel.pitch / 32767));
        for (const side of [-1, 1]) {
          const socket = team.socket(id, side < 0 ? "jet.L" : "jet.R");
          if (!socket) continue;
          const segment = slot * 2 + (side > 0 ? 1 : 0);
          const x = socket.m03,
            y = socket.m13,
            z = socket.m23;
          const pixel = worldPixelScale(view, x, y, z);
          const width = Math.max(0.055, pixel * 0.92);
          const offset = side * Math.max(0, pixel * 2.4 - 0.16);
          const edge = (amount: number, height: number) => ({
            x: x + dx * amount,
            y: y + height,
            z: z + dz * amount,
          });
          const line = flight[segment]!;
          if (dt || !line.length)
            sample(
              line,
              {
                from: edge(offset - width, 0),
                edge: edge(offset + width, 0),
                segment,
                color,
                opacity: 1,
              },
              low ? 0.06 : 0.03,
              low ? 14 : 28,
            );
          if (phase === "descending") {
            const plumeLen =
              (0.46 + 0.44 * diveFrac) * (0.9 + 0.12 * detSin(time * 42 + slot + side));
            const backY = 0.36 + 0.44 * diveFrac;
            const plumeAt = (lateral: number, dist: number) => ({
              x: x + dx * lateral + backX * dist,
              y: y + backY * dist,
              z: z + dz * lateral + backZ * dist,
            });
            jets.rows.push(
              {
                from: plumeAt(-0.045, 0),
                edge: plumeAt(0.045, 0),
                segment,
                color: 0xfff3c4,
                opacity: 0.95,
              },
              {
                from: plumeAt(-0.072, plumeLen * 0.38),
                edge: plumeAt(0.072, plumeLen * 0.38),
                segment,
                color: 0xff8424,
                opacity: 0.72,
              },
              {
                from: plumeAt(-0.015, plumeLen),
                edge: plumeAt(0.015, plumeLen),
                segment,
                color: 0xe6380c,
                opacity: 0.05,
              },
            );
          } else {
            const length = 0.76 + 0.23 * detSin(time * 38 + slot);
            jets.rows.push(
              { from: edge(-0.065, 0), edge: edge(0.065, 0), segment, color: 0xffffce, opacity: 1 },
              {
                from: edge(-0.11, -length * 0.35),
                edge: edge(0.11, -length * 0.35),
                segment,
                color: 0xff9f26,
                opacity: 1,
              },
              {
                from: edge(-0.02, -length),
                edge: edge(0.02, -length),
                segment,
                color: 0xff4210,
                opacity: 0.1,
              },
            );
          }
        }
        return;
      }
      if (!team.visible(id)) return;
      if (action.kind === "recovering" && world.has(action.target, RecoveryRight)) {
        if (
          world.getField(action.target, RecoveryRight, "state") === "available" &&
          world.getField(action.target, RecoveryRight, "squad") === member.squad &&
          world.getField(action.target, RecoveryRight, "life") === action.targetLife &&
          action.generation === member.generation &&
          action.start <= world.tick &&
          action.completeAt > world.tick
        ) {
          const box = sampleTransform3D(world, action.target, alpha);
          const beacon = (beacons[shown] ??= models.model("recovery-beacon.voxel", {}));
          shown++;
          models.world.setField(beacon, Model3D, "visible", true);
          models.world.set(beacon, Transform3D, { x: box.m03, y: box.m13 + 0.45, z: box.m23 });
          const progress = (world.tick - action.start) / (action.completeAt - action.start);
          for (let i = 0; i <= 12; i++) {
            const a = (i * Math.PI) / 6 + time * 2;
            const point = (radius: number, h: number) => ({
              x: box.m03 + detCos(a) * radius,
              y: box.m13 + h,
              z: box.m23 + detSin(a) * radius,
            });
            beam.rows.push({
              from: point(0.72, 0.1),
              edge: point(0.16, 1.1 + progress * 2.4),
              segment: slot,
              color: 0x36ffca,
              opacity: 0.24 + progress * 0.5,
            });
          }
        }
      }
      if (phase !== "sliding" || !travel.tangentSpeed) return;
      const pose = sampleTransform3D(world, id, alpha);
      const support = physics.character(id);
      const n = support?.supportNormal;
      const y =
        pose.m13 - profile.radius - (support?.halfHeight ?? profile.crouchedHalfHeight) + 0.024;
      const speed = detHypot(travel.travelX, travel.travelZ);
      if (!speed) return;
      const dx = travel.travelX / speed,
        dz = travel.travelZ / speed;
      const effect = tables.get(surfaces, travel.surface).trail;
      const earthTrail = effect === "earth-trenches";
      const waterSplash = effect === "water-splashes";
      if (earthTrail) {
        if (lastEarth[slot] !== travel.since) {
          lastEarth[slot] = travel.since;
          earthSegment[slot]!++;
        }
      } else lastEarth[slot] = -1;
      for (const side of [-1, 1]) {
        const segment = slot * 2 + (side > 0 ? 1 : 0);
        function point(across: number, back: number, height: number) {
          const x = dz * across * side - dx * back,
            z = -dx * across * side - dz * back;
          const rise = n && n.y > 0 ? -(n.x * x + n.z * z) / n.y : 0;
          return { x: pose.m03 + x, y: y + height + rise, z: pose.m23 + z };
        }
        if (earthTrail) {
          const line = trenches[segment]!;
          if (dt || !line.length)
            sample(
              line,
              {
                from: point(0.095, 0.12, 0),
                edge: point(0.265, 0.12, 0),
                segment: earthSegment[slot]! * entrants * 2 + segment,
                color: 0x6b563c,
                opacity: 1,
              },
              0.04,
              32,
            );
        }

        const output = waterSplash ? water.rows : dust.rows;
        const color = waterSplash ? 0x3ec5d9 : earthTrail ? 0x8c7355 : 0xbf9272;
        const length = travel.tangentSpeed * 0.1;
        const lift = 0.12 + length * 0.25;
        output.push(
          { from: point(0.13, 0, 0.06), edge: point(0.21, 0, 0.02), segment, color, opacity: 0.8 },
          {
            from: point(0.34, length * 0.4, lift),
            edge: point(0.46, length * 0.5, 0.04),
            segment,
            color,
            opacity: waterSplash ? 1 : 0.5,
          },
          {
            from: point(0.62, length, lift),
            edge: point(0.68, length, lift * 0.9),
            segment,
            color,
            opacity: 0,
          },
        );
      }
    });
    for (let i = shown; i < beacons.length; i++)
      models.world.setField(beacons[i]!, Model3D, "visible", false);
    drain(flight, trails.rows, 0.5);
    drain(trenches, earth.rows, 1.2);
    while (bursts.length && time - bursts[0]!.time > 0.4) bursts.shift();
    for (const [segment, burst] of bursts.entries()) {
      const { x, y, z, nx, ny, nz } = burst;
      if (!canSee(x, z, y + 0.3)) continue;
      const t = (time - burst.time) / 0.4;
      for (let i = 0; i <= 12; i++) {
        const angle = (i * Math.PI) / 6;
        const dx = detCos(angle),
          dz = detSin(angle);
        const point = (radius: number, height: number) => ({
          x: x + radius * dx + nx * height,
          y: y - (radius * (nx * dx + nz * dz)) / ny + ny * height,
          z: z + radius * dz + nz * height,
        });
        contact.rows.push({
          segment,
          from: point(0.15 + t * 1.5, 0.04),
          edge: point(0.6 + t * 1.54, 0.16 + t * (i % 2 ? 0.57 : 0.23)),
          color: 0xd9c7a8,
          opacity: 1 - t,
        });
      }
    }
  }
  return { draw, batches: batches.length };
}
