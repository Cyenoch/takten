import { detHypot } from "@takten/math";
import { openingRadius, type Match } from "./state";

// Uplink, train yard, crash site, sawmill, field hospital and fuel depot.
// Each finish is open ground. Successive discs fit inside their predecessors.
const routes = [
  [0, 5],
  [69, -38],
  [-106, -82],
  [-53, 54],
  [111, 82],
  [4, -72],
] as const;
const phases = [
  { wait: 16, close: 29, radius: 138, progress: 0.3 },
  { wait: 13, close: 24, radius: 82, progress: 0.6 },
  { wait: 10, close: 18, radius: 47, progress: 0.81 },
  { wait: 8, close: 15, radius: 22, progress: 0.94 },
  { wait: 6, close: 11, radius: 9, progress: 1 },
  { wait: 5, close: 9, radius: 0, progress: 1 },
];

export function forecast(round: Match) {
  if (round.ring === "final") return;
  if (round.countdown === 0) {
    if (round.ring === "waiting") {
      round.countdown = phases[round.stage]!.close * 60;
      round.ring = "closing";
    } else if (round.stage === phases.length - 1) {
      round.ring = "final";
      round.radius = 0;
      return;
    } else {
      round.stage++;
      round.countdown = phases[round.stage]!.wait * 60;
      round.ring = "waiting";
    }
  }
  const [endX, endZ] = routes[round.route]!;
  const phase = phases[round.stage]!;
  const prior = phases[round.stage - 1];
  const previous = prior?.radius ?? openingRadius;
  const start = prior?.progress ?? 0;
  const x = endX * phase.progress,
    z = endZ * phase.progress;
  round.nextX = x;
  round.nextZ = z;
  round.nextRadius = phase.radius;
  round.countdown--;
  const t = round.ring === "waiting" ? 0 : 1 - round.countdown / (phase.close * 60);
  round.radius = previous + (phase.radius - previous) * t;
  const progress = start + (phase.progress - start) * t;
  round.centerX = endX * progress;
  round.centerZ = endZ * progress;
}

export function startStorm(round: Match, dice: number) {
  round.route = Math.floor(dice * routes.length);
  round.countdown = phases[0]!.wait * 60;
}

export function exposed(round: Match, at: { x: number; z: number }) {
  return (
    round.ring === "final" || detHypot(at.x - round.centerX, at.z - round.centerZ) > round.radius
  );
}
