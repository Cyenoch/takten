import { detCos, detHypot, detSin, type Vec2 } from "@takten/math";
/** The part of its speed an agent keeps when it slows down for its goal, so that it gets there. */
const SLOWEST = 0.1;
export function easeVelocity(
  a: {
    speed: number;
    acceleration: number;
    turnRate: number;
    slowRadius: number;
    stopDistance: number;
    vx: number;
    vy: number;
  },
  dx: number,
  dy: number,
  exact: boolean,
  goal: boolean,
  dt: number,
  point: Vec2,
) {
  const { speed, acceleration, turnRate, slowRadius } = a;
  const d = detHypot(dx, dy);
  let pace = exact || goal ? Math.min(speed, d / dt) : speed;
  if (goal) {
    const left = Math.max(d - a.stopDistance, 0);
    if (slowRadius > 0) pace = Math.min(pace, speed * Math.max(left / slowRadius, SLOWEST));
    // What can still be braked in time.
    if (acceleration > 0) {
      pace = Math.min(pace, Math.max(Math.sqrt(2 * acceleration * d), acceleration * dt));
    }
  }
  let ux = d > 0 ? dx / d : 0;
  let uy = d > 0 ? dy / d : 0;
  const now = detHypot(a.vx, a.vy);
  if (turnRate > 0 && now > 0 && d > 0) {
    const hx = a.vx / now;
    const hy = a.vy / now;
    const along = hx * ux + hy * uy;
    const across = hx * uy - hy * ux;
    const most = Math.min(turnRate * dt, Math.PI);
    const cos = detCos(most);
    if (along < cos) {
      const sin = across < 0 ? -detSin(most) : detSin(most);
      ux = hx * cos - hy * sin;
      uy = hx * sin + hy * cos;
      // At full speed it would swing far out, into the next wall of a narrow way and back again.
      pace = Math.min(pace, speed * Math.max(along, SLOWEST));
      // On a wider arc it would circle around the point.
      const bend = along > 0 ? Math.abs(across) : 1;
      pace = Math.min(pace, (turnRate * d) / (2 * bend));
    }
  }
  let vx = ux * pace;
  let vy = uy * pace;
  if (acceleration > 0) {
    const change = detHypot(vx - a.vx, vy - a.vy);
    const most = acceleration * dt;
    if (change > most) {
      vx = a.vx + ((vx - a.vx) * most) / change;
      vy = a.vy + ((vy - a.vy) * most) / change;
    }
  }
  point.x = vx;
  point.y = vy;
}
