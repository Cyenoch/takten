import { rings, sites } from "@project/tables";
import type { App } from "@takten/core";
import { Read, type World, type EntityId } from "@takten/ecs";
import { detHypot, type Vec3 } from "@takten/math";
import { Navigation3D } from "@takten/navigation/spatial";
import { Physics3D } from "@takten/physics3d";
import { Tables } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import { Source } from "./layout";
import { rolls } from "./loot";
import { Match, Ring } from "./match";
import { elevation } from "./valley";

export function announcedDrops(world: World) {
  const points: (Vec3 & { id: EntityId; landing: number; round: number })[] = [];
  world.query(Read(Source), Read(Transform3D)).each((id, s, p) => {
    if (s.kind === "package" && s.state !== "scheduled")
      points.push({ id, x: p.x, y: p.y, z: p.z, round: s.round, landing: s.landing });
  });
  return points;
}

function landingSite(app: App, match: EntityId, round: 2 | 4) {
  const { world } = app,
    nav = app.get(Navigation3D),
    physics = app.get(Physics3D);
  const ring = world.get(match, Ring);
  const cx = ring.targetX[round - 1]!,
    cz = ring.targetZ[round - 1]!;
  const radius = app.get(Tables).get(rings, round).radius;
  const random = rolls(world.getField(match, Match, "seed"), "landing", round);
  const candidates: Vec3[] = [];
  const relay = app.get(Tables).get(sites, "relay");
  const spawn = nav.locate({
    point: [relay.valleyX, elevation(relay.valleyZ), relay.valleyZ],
    horizontal: 0.5,
    vertical: 0.4,
  });
  if (spawn.status !== "located") throw Error("valley.scene: missing Relay route origin");
  for (let x = -248; x <= 248; x += 8)
    for (let z = -248; z <= 248; z += 8) {
      if (
        detHypot(cx - x, cz - z) > radius - 3 ||
        detHypot(ring.centerX - x, ring.centerZ - z) > ring.radius - 3
      )
        continue;
      if (elevation(z - 2) !== elevation(z + 2)) continue;
      candidates.push({ x, y: elevation(z), z });
    }
  while (candidates.length) {
    const index = Math.floor(random() * candidates.length);
    const point = candidates[index]!;
    candidates[index] = candidates[candidates.length - 1]!;
    candidates.pop();
    const { x, y, z } = point;
    if (
      physics.overlap({ shape: "box", hx: 2, hy: 44, hz: 2 }, { x, y: y + 44.03, z }, { layers: 1 })
        .length
    )
      continue;
    const target = nav.locate({ point: [x, y, z], horizontal: 0.25, vertical: 0.4 });
    if (target.status === "located" && target.floor === spawn.floor) return point;
  }
  throw Error("valley.scene: round " + round + " has no outdoor landing in preview");
}

export function packageSystem(app: App) {
  const { world } = app;
  const matches = world.query(Read(Match), Read(Ring));
  const sources = world.query(Source, Transform3D);
  return () => {
    const match = matches.first();
    if (!match || world.getField(match, Match, "phase") !== "active") return;
    const phase = world.getField(match, Ring, "phase");
    const round = world.getField(match, Ring, "round");
    const step = world.tick + 1;
    sources.each((_, s, p) => {
      if (s.kind !== "package") return;
      if (s.state === "falling" && step >= s.landing) s.state = "open";
      if (
        s.state !== "scheduled" ||
        phase !== "waiting" ||
        round !== s.round ||
        (round !== 2 && round !== 4)
      )
        return;
      const point = landingSite(app, match, round);
      p.x = point.x;
      p.y = point.y;
      p.z = point.z;
      s.state = "falling";
      s.landing = step + 300;
    });
  };
}
