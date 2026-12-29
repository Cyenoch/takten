import { isNullEntity, type EntityId, type Query, type SlotIndex, type World } from "@takten/ecs";
import { closestOnSegment, detHypot, v2, type Vec2 } from "@takten/math";
import { Transform2D } from "@takten/transform";

import {
  NAV_ARRIVED,
  NAV_IDLE,
  NAV_MOVING,
  NavAgent,
  NavAvoidance,
  NavObstacle,
} from "./components";
import type { TraceHit } from "./contract";
import type { NavSurroundings } from "./surroundings";

/** Others an agent can avoid at once. */
export const MAX_LINES = 32;
/** Walls an agent can run into at once, as in a corner. */
const MAX_WALLS = 2;
/**
 * Who has to give way leans a little to the right of where it wants to go, so a head-on meeting does not stall.
 * Leaning more would keep a crowd circling around its goal.
 */
const LEAN = 0.05;
/** Below this fraction of its speed, an agent that wants to walk is jammed. */
const JAM = 0.1;
/** Closer together than this fraction of their radii, two bodies are pressed into each other. */
const PRESSED = 0.95;
const EPSILON = 1e-9;

interface Body {
  entity: EntityId;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  layers: number;
  priority: number;
  /** It walks and will avoid others in turn. */
  walking: boolean;
  /** It wants to walk, but hardly moves. */
  jammed: boolean;
  arrived: boolean;
  /** Straight to its goal. */
  goalDistance: number;
  idle: boolean;
  /** Idle, but near one that is jammed: it gives way like one that has arrived. */
  yields: boolean;
}

export interface AgentBody extends Body {
  mask: number;
  distance: number;
  horizon: number;
  maxNeighbors: number;
}

interface Walker extends AgentBody {
  floor: number;
}

interface ObstacleBody extends Body {
  floor: number;
  /** Empty for a circle; else (x, y) is its closest point to the agent at hand. */
  outline: readonly number[];
}

const EMPTY_OUTLINE: readonly number[] = [];

function newAgentBody(): Walker {
  return {
    entity: 0 as EntityId,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    radius: 0,
    layers: 0,
    floor: 0,
    priority: 0,
    walking: false,
    jammed: false,
    arrived: false,
    goalDistance: 0,
    idle: false,
    yields: false,
    mask: 0,
    distance: 0,
    horizon: 0,
    maxNeighbors: 0,
  };
}

function newObstacleBody(): ObstacleBody {
  return {
    entity: 0 as EntityId,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    radius: 0,
    layers: 0,
    floor: 0,
    priority: 0,
    walking: false,
    jammed: false,
    arrived: false,
    goalDistance: 0,
    idle: false,
    yields: false,
    outline: EMPTY_OUTLINE,
  };
}

/**
 * Optimal reciprocal collision avoidance (van den Berg, Guy, Lin and Manocha, 2011). Every other body forbids a
 * half-plane of velocities; the result is the allowed velocity closest to the wanted one. All agents decide from
 * the positions and velocities at the start of the step, so their order does not matter.
 *
 * The half-planes and the three linear programs (`forbid`, `onLine`, `optimize`, `leastBad`) are adapted from the
 * RVO2 Library, Copyright 2008 University of North Carolina at Chapel Hill, Apache License 2.0; changed for this
 * engine. See THIRD_PARTY_NOTICES.md.
 */
export class Avoidance {
  private readonly agents: Query<
    readonly [typeof NavAgent, typeof NavAvoidance, typeof Transform2D]
  >;
  private readonly obstacleQuery: Query<readonly [typeof NavObstacle]>;
  private readonly bodies: Walker[] = [];
  private readonly byEntity = new Map<EntityId, Walker>();
  private obstacles: ObstacleBody[] = [];
  /** Agents by square of the plane, in lists: `head` by square, `next` by agent. */
  private readonly head = new Map<number, number>();
  private readonly next: number[] = [];
  private size = 1;
  private readonly velocities = new AvoidanceVelocities();
  private readonly near = this.velocities.near;

  constructor(
    private readonly world: World,
    private readonly surroundings: NavSurroundings,
  ) {
    this.agents = world.query(NavAgent, NavAvoidance, Transform2D);
    this.obstacleQuery = world.query(NavObstacle);
  }

  /** Takes in where everyone is. Call it before anything moves. */
  begin(): void {
    const { world, agents, bodies, byEntity, head, next } = this;
    const ac = world.readColumns(NavAgent);
    const aVx = ac.vx;
    const aVy = ac.vy;
    const aRadius = ac.radius;
    const aFloor = ac.floor;
    const aStatus = ac.status;
    const aLink = ac.link;
    const aGoalX = ac.goalX;
    const aGoalY = ac.goalY;
    const aSpeed = ac.speed;
    const vc = world.readColumns(NavAvoidance);
    const vLayers = vc.layers;
    const vPriority = vc.priority;
    const vMask = vc.mask;
    const vDistance = vc.distance;
    const vHorizon = vc.horizon;
    const vMaxNeighbors = vc.maxNeighbors;
    const tc = world.readColumns(Transform2D);
    const tX = tc.x;
    const tY = tc.y;
    const slots = agents.slots();
    const count = slots.length;
    byEntity.clear();
    this.size = 1;
    for (let i = 0; i < count; i++) {
      const slot = slots[i]!;
      const entity = world.entityAtSlot(slot as SlotIndex);
      const aRow = world.indexOf(entity, NavAgent);
      const vRow = world.indexOf(entity, NavAvoidance);
      const body = (bodies[i] ??= newAgentBody());
      const x = tX[slot]!;
      const y = tY[slot]!;
      const vx = aVx[aRow]!;
      const vy = aVy[aRow]!;
      const status = aStatus[aRow]!;
      const link = aLink[aRow]! as EntityId;
      const hasNoLink = isNullEntity(link);
      const distance = vDistance[vRow]!;
      const maxNeighbors = vMaxNeighbors[vRow]!;
      body.entity = entity;
      body.x = x;
      body.y = y;
      body.vx = vx;
      body.vy = vy;
      body.radius = aRadius[aRow]!;
      body.layers = vLayers[vRow]!;
      body.floor = aFloor[aRow]!;
      body.priority = vPriority[vRow]!;
      body.walking =
        hasNoLink && (status === NAV_MOVING || status === NAV_ARRIVED || vx !== 0 || vy !== 0);
      body.goalDistance = detHypot(aGoalX[aRow]! - x, aGoalY[aRow]! - y);
      body.arrived = status === NAV_ARRIVED;
      body.jammed = status === NAV_MOVING && detHypot(vx, vy) < JAM * aSpeed[aRow]!;
      body.idle = status === NAV_IDLE && hasNoLink;
      body.yields = false;
      body.mask = vMask[vRow]!;
      body.distance = distance;
      body.horizon = vHorizon[vRow]!;
      body.maxNeighbors = maxNeighbors < MAX_LINES ? maxNeighbors : MAX_LINES;
      byEntity.set(entity, body);
      if (distance > this.size) this.size = distance;
    }
    head.clear();
    for (let i = count - 1; i >= 0; i--) {
      const b = bodies[i] as Body;
      const key = this.square(Math.floor(b.x / this.size), Math.floor(b.y / this.size));
      next[i] = head.get(key) ?? -1;
      head.set(key, i);
    }
    for (let i = 0; i < count; i++) {
      const b = bodies[i] as Walker;
      if (!b.jammed) continue;
      this.eachNear(b, (other, gap) => {
        if (!other.idle || other === b || gap > Math.min(b.distance, other.distance)) return;
        // Only one that sees it can make room.
        if ((other.layers & b.mask) === 0 || (b.layers & other.mask) === 0) return;
        if (other.maxNeighbors === 0) return;
        other.yields = true;
        other.walking = true;
        other.arrived = true;
      });
    }

    this.obstacles.length = 0;
    const obsSlots = this.obstacleQuery.slots();
    if (obsSlots.length > 0) {
      const oc = world.readColumns(NavObstacle);
      const oAvoid = oc.avoid;
      const oVx = oc.vx;
      const oVy = oc.vy;
      const oLayers = oc.layers;
      const oFloor = oc.floor;
      const oPointCount = oc.pointCount;
      const oRadius = oc.radius;
      for (let i = 0, n = obsSlots.length; i < n; i++) {
        const entity = world.entityAtSlot(obsSlots[i]! as SlotIndex);
        const oRow = world.indexOf(entity, NavObstacle);
        if (oAvoid[oRow] === 0) continue;
        const round = oPointCount[oRow] === 0;
        const radius = round ? oRadius[oRow]! : 0;
        const outline = round ? EMPTY_OUTLINE : this.surroundings.outline(entity);
        const center = this.surroundings.center(entity);
        const obs = newObstacleBody();
        obs.entity = entity;
        obs.x = center.x;
        obs.y = center.y;
        obs.vx = oVx[oRow]!;
        obs.vy = oVy[oRow]!;
        obs.radius = radius;
        obs.layers = oLayers[oRow]!;
        obs.floor = oFloor[oRow]!;
        obs.outline = outline;
        this.obstacles.push(obs);
      }
    }
  }

  /** Whether an idle agent gives way this step. */
  yields(e: EntityId): boolean {
    return this.byEntity.get(e)?.yields === true;
  }

  private square(col: number, row: number): number {
    return col * 0x200000 + row;
  }

  /**
   * Writes the velocity closest to (vx, vy), at most `speed`, that avoids collisions within the agent's horizon.
   * False when (vx, vy) does so itself. `meetsWall` tells whether a velocity leads into a wall within the step: two
   * that meet in a narrow way have to stop, instead of sliding past each other along the walls.
   */
  solve(
    e: EntityId,
    vx: number,
    vy: number,
    speed: number,
    dt: number,
    meetsWall: (vx: number, vy: number, hit: TraceHit) => boolean,
    out: Vec2,
  ): boolean {
    const self = this.byEntity.get(e);
    if (self === undefined) return false;
    this.findNear(self);
    return this.velocities.solve(self, vx, vy, speed, dt, meetsWall, out);
  }

  eachLine(visit: (px: number, py: number, dx: number, dy: number) => void) {
    this.velocities.eachLine(visit);
  }

  /** Agents in the squares around a point, with the distance between the centres. */
  private eachNear({ x, y, floor }: Walker, visit: (body: Walker, gap: number) => void): void {
    const col = Math.floor(x / this.size);
    const row = Math.floor(y / this.size);
    for (let r = row - 1; r <= row + 1; r++) {
      for (let c = col - 1; c <= col + 1; c++) {
        let i = this.head.get(this.square(c, r)) ?? -1;
        for (; i >= 0; i = this.next[i] as number) {
          const b = this.bodies[i] as Walker;
          if (b.floor === floor) visit(b, detHypot(b.x - x, b.y - y));
        }
      }
    }
  }

  /** The closest bodies within `distance`; of equals, the one with the lower id. */
  private findNear(self: Walker): void {
    const { entity: e, x, y, floor, distance, mask, maxNeighbors: limit } = self;
    const { near } = this;
    near.length = 0;
    const add = (body: Body, gap: number) => {
      if (body.entity === e || (body.layers & mask) === 0 || gap > distance) return;
      let i = near.length;
      if (i === limit) {
        const last = near[i - 1];
        if (last === undefined || !isCloser(body, gap, last)) return;
        near.pop();
        i--;
      }
      while (i > 0 && isCloser(body, gap, near[i - 1] as (typeof near)[number])) i--;
      near.splice(i, 0, { body, distance: gap });
    };
    this.eachNear(self, add);
    for (const o of this.obstacles) {
      if (o.floor !== floor) continue;
      if (o.outline.length > 0) {
        // The closest point of the outline stands for all of it.
        if (!closestOnOutline(o.outline, x, y, o)) continue;
      }
      add(o, Math.max(0, detHypot(o.x - x, o.y - y) - o.radius));
    }
  }
}

export class AvoidanceVelocities {
  readonly near: { body: Body; distance: number }[] = [];
  // Allowed velocities are to the left of each line through (px, py) along (dx, dy).
  private readonly px = new Float64Array(MAX_LINES + MAX_WALLS);
  private readonly py = new Float64Array(MAX_LINES + MAX_WALLS);
  private readonly dx = new Float64Array(MAX_LINES + MAX_WALLS);
  private readonly dy = new Float64Array(MAX_LINES + MAX_WALLS);
  private lines = 0;
  /** The first lines are walls, which must not be broken. */
  private walls = 0;
  private readonly hit: TraceHit = { fraction: 1, nx: 0, ny: 0 };
  private readonly line = {
    px: new Float64Array(MAX_LINES + MAX_WALLS),
    py: new Float64Array(MAX_LINES + MAX_WALLS),
    dx: new Float64Array(MAX_LINES + MAX_WALLS),
    dy: new Float64Array(MAX_LINES + MAX_WALLS),
  };

  solve(
    self: AgentBody,
    vx: number,
    vy: number,
    speed: number,
    dt: number,
    meetsWall: (vx: number, vy: number, hit: TraceHit) => boolean,
    out: Vec2,
  ): boolean {
    this.forbidAll(self, dt, false);
    let free = true;
    for (let i = 0; free && i < this.lines; i++) free = !this.breaks(i, vx, vy);
    if (free) return false;
    const wx = vx - vy * LEAN;
    const wy = vy + vx * LEAN;
    this.choose(speed, wx, wy, out);
    if (!meetsWall(out.x, out.y, this.hit)) return true;
    const { x: slideX, y: slideY } = out;
    const least = JAM * speed * detHypot(wx, wy);
    const stopped = () => out.x * wx + out.y * wy < least;
    this.chooseAtWalls(speed, wx, wy, meetsWall, out);
    if (!stopped()) return true;
    const { x, y } = out;
    this.forbidAll(self, dt, true);
    this.chooseAtWalls(speed, wx, wy, meetsWall, out);
    // Waiting only helps when the others give way as well. It slides along the wall past those who do not.
    const waits = this.lines > this.walls && stopped();
    out.x = waits ? x : slideX;
    out.y = waits ? y : slideY;
    return true;
  }

  /** Forbids the velocities that lead into others; with `walkers`, only into those who give way in the same way. */
  private forbidAll(self: AgentBody, dt: number, walkers: boolean): void {
    this.lines = 0;
    this.walls = 0;
    for (const { body } of this.near) {
      if (walkers && (!body.walking || body.arrived || body.priority !== self.priority)) continue;
      const share = shareOf(self, body);
      if (share > 0) this.forbid(self, body, share, dt);
    }
  }

  private choose(speed: number, wx: number, wy: number, out: Vec2): void {
    const failed = this.optimize(this.lines, speed, wx, wy, false, out);
    if (failed < this.lines) this.leastBad(failed, speed, out);
  }

  /** Like `choose`, but without walking into a wall. */
  private chooseAtWalls(
    speed: number,
    wx: number,
    wy: number,
    meetsWall: (vx: number, vy: number, hit: TraceHit) => boolean,
    out: Vec2,
  ): void {
    const { hit } = this;
    for (;;) {
      this.choose(speed, wx, wy, out);
      if (this.walls === MAX_WALLS || !meetsWall(out.x, out.y, hit)) return;
      const into = out.x * hit.nx + out.y * hit.ny;
      if (!(into < 0)) return;
      this.addWall(hit.nx, hit.ny, into * hit.fraction);
    }
  }

  /** Allows only velocities of at least `least` along the normal of a wall. */
  private addWall(nx: number, ny: number, least: number): void {
    const { px, py, dx, dy } = this;
    for (const values of [px, py, dx, dy]) values.copyWithin(1, 0, this.lines);
    px[0] = nx * least;
    py[0] = ny * least;
    dx[0] = ny;
    dy[0] = -nx;
    this.lines++;
    this.walls++;
  }

  /** For debug views: the lines of the last `solve`, as a point and a direction. Velocities to the left are allowed. */
  eachLine(visit: (px: number, py: number, dx: number, dy: number) => void): void {
    for (let i = 0; i < this.lines; i++) {
      visit(this.px[i] as number, this.py[i] as number, this.dx[i] as number, this.dy[i] as number);
    }
  }

  /** Whether a velocity is on the forbidden side of a line. */
  private breaks(i: number, vx: number, vy: number): boolean {
    const { px, py, dx, dy } = this;
    const x = (px[i] as number) - vx;
    const y = (py[i] as number) - vy;
    return (dx[i] as number) * y - (dy[i] as number) * x > 0;
  }

  private forbid(self: AgentBody, other: Body, share: number, dt: number): void {
    const rx = other.x - self.x;
    const ry = other.y - self.y;
    const rvx = self.vx - other.vx;
    const rvy = self.vy - other.vy;
    const radius = self.radius + other.radius;
    const d2 = rx * rx + ry * ry;
    const r2 = radius * radius;
    let dirX: number;
    let dirY: number;
    let ux: number;
    let uy: number;
    const touching = d2 <= r2;
    // Velocities that collide within `time` form a cone with a round tip.
    const time = touching ? dt : Math.max(self.horizon, dt);
    const wx = rvx - rx / time;
    const wy = rvy - ry / time;
    const w = detHypot(wx, wy);
    const along = wx * rx + wy * ry;
    if (touching || (along < 0 && along * along > r2 * w * w)) {
      // Closest to the tip. In the very same spot with the same velocity, the ids decide who goes where.
      const nx = w > EPSILON ? wx / w : self.entity < other.entity ? 1 : -1;
      const ny = w > EPSILON ? wy / w : 0;
      dirX = ny;
      dirY = -nx;
      ux = (radius / time - w) * nx;
      uy = (radius / time - w) * ny;
    } else {
      const leg = Math.sqrt(d2 - r2);
      if (rx * wy - ry * wx > 0) {
        dirX = (rx * leg - ry * radius) / d2;
        dirY = (rx * radius + ry * leg) / d2;
      } else {
        dirX = -(rx * leg + ry * radius) / d2;
        dirY = -(-rx * radius + ry * leg) / d2;
      }
      const dot = rvx * dirX + rvy * dirY;
      ux = dot * dirX - rvx;
      uy = dot * dirY - rvy;
    }
    const i = this.lines++;
    this.px[i] = self.vx + share * ux;
    this.py[i] = self.vy + share * uy;
    this.dx[i] = dirX;
    this.dy[i] = dirY;
  }

  /** Best velocity on line `i` that respects the lines before it; false when there is none. */
  private onLine(
    i: number,
    speed: number,
    wx: number,
    wy: number,
    direction: boolean,
    out: Vec2,
  ): boolean {
    const { px, py, dx, dy } = this;
    const x = px[i] as number;
    const y = py[i] as number;
    const ax = dx[i] as number;
    const ay = dy[i] as number;
    const dot = x * ax + y * ay;
    const room = dot * dot + speed * speed - (x * x + y * y);
    if (room < 0) return false;
    const root = Math.sqrt(room);
    let from = -dot - root;
    let to = -dot + root;
    for (let j = 0; j < i; j++) {
      const bx = dx[j] as number;
      const by = dy[j] as number;
      const denominator = ax * by - ay * bx;
      const numerator = bx * (y - (py[j] as number)) - by * (x - (px[j] as number));
      if (Math.abs(denominator) <= EPSILON) {
        if (numerator < 0) return false;
        continue;
      }
      const t = numerator / denominator;
      if (denominator >= 0) to = Math.min(to, t);
      else from = Math.max(from, t);
      if (from > to) return false;
    }
    const t = direction
      ? wx * ax + wy * ay > 0
        ? to
        : from
      : v2.clamp(ax * (wx - x) + ay * (wy - y), from, to);
    out.x = x + t * ax;
    out.y = y + t * ay;
    return true;
  }

  /**
   * Velocity closest to (wx, wy), or farthest in that direction, that respects the first `count` lines. Returns
   * the line that made it impossible, or `count`.
   */
  private optimize(
    count: number,
    speed: number,
    wx: number,
    wy: number,
    direction: boolean,
    out: Vec2,
  ): number {
    const length = detHypot(wx, wy);
    const scale = direction ? speed : length > speed ? speed / length : 1;
    out.x = wx * scale;
    out.y = wy * scale;
    for (let i = 0; i < count; i++) {
      if (!this.breaks(i, out.x, out.y)) continue;
      const { x, y } = out;
      if (!this.onLine(i, speed, wx, wy, direction, out)) {
        out.x = x;
        out.y = y;
        return i;
      }
    }
    return count;
  }

  /** Too crowded for any safe velocity: the one that breaks the lines from `first` on the least, but no wall. */
  private leastBad(first: number, speed: number, out: Vec2): void {
    const { line, lines } = this;
    for (const k of ["px", "py", "dx", "dy"] as const) line[k].set(this[k]);
    let depth = 0;
    for (let i = first; i < lines; i++) {
      const ix = line.px[i] as number;
      const iy = line.py[i] as number;
      const ax = line.dx[i] as number;
      const ay = line.dy[i] as number;
      if (ax * (iy - out.y) - ay * (ix - out.x) <= depth) continue;
      // Where line i is broken exactly as much as each line before it.
      let n = this.walls;
      for (let j = n; j < i; j++) {
        const jx = line.px[j] as number;
        const jy = line.py[j] as number;
        const bx = line.dx[j] as number;
        const by = line.dy[j] as number;
        const determinant = ax * by - ay * bx;
        if (Math.abs(determinant) <= EPSILON) {
          if (ax * bx + ay * by > 0) continue;
          this.px[n] = (ix + jx) / 2;
          this.py[n] = (iy + jy) / 2;
        } else {
          const t = (bx * (iy - jy) - by * (ix - jx)) / determinant;
          this.px[n] = ix + t * ax;
          this.py[n] = iy + t * ay;
        }
        const lx = bx - ax;
        const ly = by - ay;
        const l = detHypot(lx, ly);
        this.dx[n] = lx / l;
        this.dy[n] = ly / l;
        n++;
      }
      const { x, y } = out;
      if (this.optimize(n, speed, -ay, ax, true, out) < n) {
        out.x = x;
        out.y = y;
      }
      depth = ax * (iy - out.y) - ay * (ix - out.x);
    }
    this.px.set(line.px);
    this.py.set(line.py);
    this.dx.set(line.dx);
    this.dy.set(line.dy);
  }
}

/** How much of the way around each other is up to `self`. */
function shareOf(self: Body, other: Body): number {
  // Who does not walk does not give way either.
  if (!other.walking) return 1;
  if (other.priority !== self.priority) return other.priority > self.priority ? 1 : 0;
  // Two that block each other in a gap would both wait forever: the one farther from its goal backs out.
  if (self.jammed && other.jammed) {
    const ahead = other.goalDistance - self.goalDistance;
    if (ahead < 0 || (ahead === 0 && self.entity > other.entity)) return 1;
    // It does not push into one that has no room to back out.
    const gap = detHypot(self.x - other.x, self.y - other.y);
    return gap < PRESSED * (self.radius + other.radius) ? 0.5 : 0;
  }
  // Who has arrived has time.
  if (self.arrived && other.jammed) return 1;
  if (self.jammed && other.arrived) return 0;
  return 0.5;
}

function isCloser(body: Body, distance: number, than: { body: Body; distance: number }): boolean {
  return distance < than.distance || (distance === than.distance && body.entity < than.body.entity);
}

/** Writes the closest point of a polygon's border; false when the position is inside it. */
function closestOnOutline(outline: readonly number[], x: number, y: number, out: Vec2): boolean {
  let inside = false;
  let best = Infinity;
  const p = { x: 0, y: 0 };
  for (let i = 0, j = outline.length - 2; i < outline.length; j = i, i += 2) {
    const ax = outline[j] as number;
    const ay = outline[j + 1] as number;
    const bx = outline[i] as number;
    const by = outline[i + 1] as number;
    if (ay > y !== by > y && x < ax + ((y - ay) * (bx - ax)) / (by - ay)) inside = !inside;
    const d = closestOnSegment(p, x, y, ax, ay, bx, by);
    if (d >= best) continue;
    best = d;
    out.x = p.x;
    out.y = p.y;
  }
  return !inside;
}
