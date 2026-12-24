import { rings, sites } from "@project/tables";
import type { App } from "@takten/core";
import type { ComponentSnapshot, EntityId, World } from "@takten/ecs";
import { createRng, detHypot, hashString } from "@takten/math";
import { Tables } from "@takten/tables";
import { Match, Ring, ringRounds } from "./match";

type Disc = Pick<ComponentSnapshot<typeof Ring.schema>, "centerX" | "centerZ" | "radius" | "phase">;
type Point = { x: number; z: number };

export function exposed(ring: Disc, at: Point) {
  return ring.phase === "final" || detHypot(at.x - ring.centerX, at.z - ring.centerZ) > ring.radius;
}

/** Bind once after roster freeze. Only the Ring component advances across steps. */
export function createStorm(
  app: App,
  world: World,
  match: EntityId,
  reachable: (at: Point) => boolean,
) {
  const tables = app.get(Tables);
  const rounds = [...tables.all(rings)].sort((a, b) => a.id - b.id);
  // Dividing the side length by sqrt(2) rounds one ULP below a corner's distance.
  const opening = detHypot(256, 256);
  const last = rounds[ringRounds - 1];
  if (rounds.length !== ringRounds || last?.radius !== 0) {
    throw new Error("rings.csv: expected six rounds ending at radius zero");
  }
  function forecast() {
    const seed = world.getField(match, Match, "seed");
    const random = createRng(hashString("frostline/rings/1", seed));
    const anchors = tables
      .all(sites)
      .map(({ id, valleyX: x, valleyZ: z }) => ({ id, x, z }))
      .filter(reachable)
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    let x = 0;
    let z = 0;
    let radius = opening;
    const targetX = [];
    const targetZ = [];
    for (const row of rounds) {
      const candidates = anchors.filter(
        (site) => detHypot(site.x - x, site.z - z) + row.radius <= radius,
      );
      const anchor = candidates[Math.floor(random() * candidates.length)];
      if (!anchor || row.radius >= radius) {
        throw new Error("rings.csv: no nested reachable forecast at round " + row.id);
      }
      x = anchor.x;
      z = anchor.z;
      radius = row.radius;
      targetX.push(x);
      targetZ.push(z);
    }
    return { targetX, targetZ };
  }

  function prepare() {
    if (world.getField(match, Ring, "round") === 0) {
      world.set(match, Ring, { ...forecast(), radius: opening, round: 1 });
    }
    if (world.getField(match, Match, "phase") !== "active") return;
    const phaseStart = world.getField(match, Match, "phaseStart");
    world.set(match, Ring, {
      phase: "waiting",
      until: phaseStart + rounds[0]!.wait,
      nextPulse: phaseStart + rounds[0]!.pulse,
    });
  }

  if (world.getField(match, Ring, "phase") === "pending") prepare();

  function advance(step: number) {
    if (world.getField(match, Ring, "phase") === "pending") prepare();
    if (world.getField(match, Match, "phase") !== "active") return 0;
    let damage = 0;
    world.mutate(match, Ring, (ring) => {
      const i = ring.round - 1;
      let row = rounds[i]!;
      if (ring.phase === "waiting" && step === ring.until) {
        ring.phase = "closing";
        ring.until += row.close;
      }
      if (ring.phase === "closing") {
        const x = ring.targetX.get(i);
        const z = ring.targetZ.get(i);
        if (step === ring.until) {
          ring.centerX = x;
          ring.centerZ = z;
          ring.radius = row.radius;
          if (row === last) {
            ring.phase = "final";
          } else {
            row = rounds[ring.round]!;
            ring.round++;
            ring.phase = "waiting";
            ring.until += row.wait;
          }
        } else {
          const t = 1 - (ring.until - step) / row.close;
          const fromX = i === 0 ? 0 : ring.targetX.get(i - 1);
          const fromZ = i === 0 ? 0 : ring.targetZ.get(i - 1);
          const radius = rounds[i - 1]?.radius ?? opening;
          ring.centerX = fromX + (x - fromX) * t;
          ring.centerZ = fromZ + (z - fromZ) * t;
          ring.radius = radius + (row.radius - radius) * t;
        }
      }
      if (step === ring.nextPulse) {
        damage = row.damage;
        ring.nextPulse += row.pulse;
      }
    });
    return damage;
  }

  function preview() {
    const ring = world.get(match, Ring);
    // A frame can read a pre-bind snapshot before the next simulation step.
    const targets = ring.round === 0 ? forecast() : ring;
    const i = Math.max(1, ring.round) - 1;
    return {
      centerX: targets.targetX[i]!,
      centerZ: targets.targetZ[i]!,
      radius: rounds[i]!.radius,
    };
  }
  return { advance, preview };
}
