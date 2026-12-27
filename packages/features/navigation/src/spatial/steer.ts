import { NULL_ENTITY, type EntityId, type Query, type ReadTerm, type World } from "@takten/ecs";
import { detAtan2, detHypot } from "@takten/math";
import { CharacterMotor3D, claimMotor3D, driveMotor3D } from "@takten/physics3d";
import type { Transform3D } from "@takten/transform";
import {
  geometry,
  getPortalPoints,
  moveAlongSurface,
  raycast,
  type QueryFilter,
  type Vec3,
} from "navcat";
import { AvoidanceVelocities, MAX_LINES, type AgentBody } from "../avoidance";
import { easeVelocity } from "../velocity";
import { nextRequest, publishWindow, replan, retryRoute, type NavAgent3D } from "./agent";
import { canRefill, legIndex } from "./continuation";
import { project, WALK_EPSILON, type Location3D, type Surface3D } from "./map";
import type { RouteLimits3D } from "./scheduler";
import { funnel, surfacePoint } from "./search";

const POSITION_TOLERANCE = 0.001;

// The next velocity must leave room to brake at a corner. Over n fixed steps,
// displacement is dt * (n * speed - n * (n - 1) * decrement / 2).
function approachSpeed(speed: number, acceleration: number, distance: number, dt: number) {
  if (acceleration <= 0) return speed;
  const decrement = acceleration * dt;
  const pace = distance / dt;
  const steps = Math.max(1, Math.ceil((Math.sqrt(1 + (8 * pace) / decrement) - 1) / 2));
  return Math.min(speed, pace / steps + ((steps - 1) * decrement) / 2);
}

type AgentQuery = Query<readonly [typeof NavAgent3D, ReadTerm<typeof Transform3D>]>;
interface Occupant extends AgentBody {
  location: Location3D;
  foot: number;
  next: number;
}

export function createSteering3D(
  world: World,
  surface: Surface3D,
  filter: QueryFilter,
  limits: RouteLimits3D,
) {
  const solver = new AvoidanceVelocities();
  const occupants = new Map<EntityId, Occupant>();
  const reserved = new Set<number>();
  const entrants = new Map<number, { id: EntityId; wait: number }>();
  const { mesh, profile } = surface;
  const vertical = profile.climb + 2 * profile.cellHeight;
  const out = { x: 0, y: 0 };
  const edge = geometry.createDistancePtSegSqr2dResult();
  const solvedFoot: Vec3 = [0, 0, 0];
  const left: Vec3 = [0, 0, 0],
    right: Vec3 = [0, 0, 0];
  // An eroded portal is the interval available to the centres of the two bodies.
  function waitingBay(self: Occupant) {
    const { polygon, point } = self.location;
    const r = profile.radius;
    if (self.next < 0 || !getPortalPoints(mesh, polygon, self.next, left, right)) return;
    const width = detHypot(left[0] - right[0], left[2] - right[2]);
    if (width === 0 || width >= 2 * r) return;
    const x = (left[0] + right[0]) / 2,
      z = (left[2] + right[2]) / 2;
    if (detHypot(self.x - x, self.y - z) > 6 * r) return;
    const dx = (right[0] - left[0]) / width,
      dz = (right[2] - left[2]) / width;
    for (const other of occupants.values()) {
      if (
        !other.walking ||
        other.next !== polygon ||
        other.location.polygon !== self.next ||
        !(self.mask & other.layers)
      )
        continue;
      if (
        other.priority < self.priority ||
        (other.priority === self.priority && other.entity > self.entity)
      )
        continue;
      if (detHypot(other.x - x, other.y - z) > 7 * r) continue;
      const side = Math.sign((self.x - x) * dz - (self.y - z) * dx);
      for (const offset of [4, 6, 8]) {
        for (const sign of [1, -1]) {
          const target: Vec3 = [
            x + r * (side * offset * dz + sign * 3 * dx),
            self.foot,
            z + r * (-side * offset * dx + sign * 3 * dz),
          ];
          const bay = project(
            surface,
            {
              point: target,
              horizontal: 0,
              vertical,
              floor: self.location.floor,
            },
            filter,
          );
          if (bay.status !== "located" || raycast(mesh, polygon, point, bay.point, filter).t < 1)
            continue;
          let free = true;
          for (const body of occupants.values()) {
            if (
              body !== self &&
              body.location.floor === self.location.floor &&
              detHypot(body.x - target[0], body.y - target[2]) < 2 * r
            ) {
              free = false;
              break;
            }
          }
          if (free) return { target, other: other.entity };
        }
      }
    }
    return undefined;
  }
  return (ids: EntityId[], indices: Map<EntityId, number>, agents: AgentQuery, dt: number) => {
    const [a, pose] = agents.cursors;
    const walkOrder = (ref: number) => legIndex(a, ref);
    const activeLeg: QueryFilter = {
      getCost: filter.getCost,
      passFilter: (ref) => walkOrder(ref) >= 0,
    };
    // A motor can overshoot a bend after we advance the waypoint. If the next
    // direction is blocked at the foot, steer back to the last reachable corner.
    function regainCorner(self: Occupant) {
      const previous = a.corner - 1;
      if (previous < 0 || a.crossings.get(previous) >= 0) return;
      const dx = a.xs.get(previous) - self.x;
      const dz = a.zs.get(previous) - self.y;
      const gap = detHypot(dx, dz);
      if (gap <= WALK_EPSILON || gap > profile.radius) return;
      const y = a.ys.get(previous);
      if (Math.abs(y - self.foot) > vertical) return;
      const { polygon, point } = self.location;
      const target: Vec3 = [a.xs.get(a.corner), a.ys.get(a.corner), a.zs.get(a.corner)];
      if (raycast(mesh, polygon, point, target, activeLeg).t > 0) return;
      const corner: Vec3 = [a.xs.get(previous), y, a.zs.get(previous)];
      const { position } = moveAlongSurface(mesh, polygon, point, corner, activeLeg);
      if (detHypot(position[0] - corner[0], position[2] - corner[2]) > WALK_EPSILON) return;
      return { dx, dz, gap };
    }
    // Inertia can carry a body off the straight path up to a wall beside
    // the next opening. Reach it along the current convex face.
    function approachPortal(self: Occupant, index: number, gap: number) {
      const { polygon, point } = self.location;
      if (
        self.next < 0 ||
        walkOrder(self.next) < 0 ||
        !getPortalPoints(mesh, polygon, self.next, left, right)
      )
        return;
      const { t, distSqr } = geometry.distancePtSegSqr2d(edge, point, left, right);
      if (distSqr <= WALK_EPSILON ** 2) return;
      const target: Vec3 = [a.xs.get(a.corner), a.ys.get(a.corner), a.zs.get(a.corner)];
      if (raycast(mesh, polygon, point, target, activeLeg).t * gap > WALK_EPSILON) return;
      if (distSqr > profile.radius ** 2) {
        // A long walk back along a slanted wall can increase the distance to
        // the original waypoint. Pull the remaining corridor from this foot
        // once and count progress toward its first reachable turn.
        if (a.stalled !== 1) return;
        const polygons = [];
        for (let i = index; i < a.length; i++) polygons.push(a.polygons.get(i));
        const end = a.count - 1;
        const route = funnel(
          surface,
          point,
          {
            status: a.incomplete ? "partial" : "complete",
            polygons,
            target: [a.xs.get(end), a.ys.get(end), a.zs.get(end)],
            cost: a.cost,
          },
          limits.corridor,
        );
        if (!("path" in route)) return;
        const turn = route.path[0]!.point;
        const dx = turn[0] - self.x;
        const dz = turn[2] - self.y;
        const distance = detHypot(dx, dz);
        if (distance <= WALK_EPSILON || distance >= a.remaining - WALK_EPSILON) return;
        publishWindow(a, route);
        // This correction spends the first stalled step even if the body never moves.
        a.stalled = 1;
        a.remaining = distance;
        return { dx, dz, gap: distance };
      }
      const inset = Math.min(0.5, WALK_EPSILON / detHypot(left[0] - right[0], left[2] - right[2]));
      const aim = Math.max(inset, Math.min(t, 1 - inset));
      const dx = left[0] + aim * (right[0] - left[0]) - self.x;
      const dz = left[2] + aim * (right[2] - left[2]) - self.y;
      return { dx, dz, gap: detHypot(dx, dz) };
    }
    // Avoidance and inertia can take a body past a bend without touching its
    // vertex. A surface ray checks XZ only, so verify the height at its end.
    function canContinue({ polygon, point }: Location3D) {
      const next = a.corner + 1;
      const target: Vec3 = [a.xs.get(next), a.ys.get(next), a.zs.get(next)];
      const ray = raycast(mesh, polygon, point, target, activeLeg);
      if (ray.t < 1) return false;
      const end = surfacePoint(mesh, ray.path.at(-1)!, target);
      return (
        Math.abs(end[1] - target[1]) <= vertical &&
        detHypot(end[0] - target[0], end[2] - target[2]) <= WALK_EPSILON
      );
    }
    occupants.clear();
    reserved.clear();
    entrants.clear();
    let retried = 0;
    const retry = () => {
      a.vx = a.vz = 0;
      if (retried >= limits.starts && a.retries < limits.retries) return;
      if (retryRoute(world, a, limits.retries)) retried++;
    };
    for (const id of ids) {
      agents.seek(indices.get(id)!);
      if (a.status === "traversing") reserved.add(a.crossings.get(a.corner));
      const frozen = a.motor !== 0 && world.getField(id, CharacterMotor3D, "frozen");
      if (!a.speed || frozen) a.vx = a.vz = 0;
      const foot = pose.y - a.footOffset;
      const location = project(
        surface,
        {
          point: [pose.x, foot, pose.z],
          horizontal: profile.radius,
          vertical,
        },
        filter,
        a.status === "walking" && a.yieldTo === NULL_ENTITY ? walkOrder : undefined,
      );
      if (location.status !== "located") {
        a.floor = -1;
        if (a.status === "walking" && !frozen) retry();
        continue;
      }
      if (a.status === "walking" && a.yieldTo !== NULL_ENTITY && a.floor !== location.floor)
        replan(world, a);
      a.floor = location.floor;
      if (!a.layers && !a.mask && !a.speed) continue;
      let next = -1;
      for (let i = 0; i + 1 < a.length; i++) {
        if (a.polygons.get(i) === location.polygon) {
          next = a.polygons.get(i + 1);
          break;
        }
      }
      occupants.set(id, {
        entity: id,
        location,
        foot,
        next,
        x: pose.x,
        y: pose.z,
        vx: a.motor ? world.getField(id, CharacterMotor3D, "relativeVx") : a.vx,
        vy: a.motor ? world.getField(id, CharacterMotor3D, "relativeVz") : a.vz,
        radius: profile.radius,
        layers: a.layers,
        priority: a.priority,
        walking: a.status === "walking" && !frozen && a.speed > 0,
        jammed: a.stalled > 8,
        arrived: a.status === "arrived",
        goalDistance: detHypot(a.goalX - pose.x, a.goalZ - pose.z),
        idle: a.status === "idle",
        yields: false,
        mask: a.mask,
        distance: profile.radius * 8,
        horizon: a.horizon,
        maxNeighbors: MAX_LINES,
      });
    }
    for (const [id, self] of occupants) {
      agents.seek(indices.get(id)!);
      if (!self.walking) continue;
      const solved =
        !a.motor ||
        (world.getField(id, CharacterMotor3D, "step") === world.tick &&
          world.getField(id, CharacterMotor3D, "phase") !== "placement" &&
          world.getField(id, CharacterMotor3D, "teleport") === "none");
      const { polygon, point } = self.location;
      let index = -1;
      if (a.yieldTo === NULL_ENTITY) {
        index = legIndex(a, polygon);
        if (index < 0) {
          retry();
          continue;
        }
        a.refill =
          a.suffixCount > 0 && a.length - index <= Math.min(8, Math.max(1, limits.corridor - 2));
        const bay = waitingBay(self);
        if (bay) {
          a.refill = false;
          a.yieldTo = bay.other;
          a.bayX = bay.target[0];
          a.bayZ = bay.target[2];
          a.wait = 0;
        }
      }
      const yielding = a.yieldTo !== NULL_ENTITY;
      if (yielding) {
        const winner = occupants.get(a.yieldTo);
        if (
          !winner?.walking ||
          winner.location.floor !== self.location.floor ||
          !(self.mask & winner.layers) ||
          detHypot(self.x - winner.x, self.y - winner.y) > profile.radius * 14 ||
          raycast(mesh, polygon, point, [a.bayX, self.foot, a.bayZ], filter).t < 1
        ) {
          replan(world, a);
          continue;
        }
        if (solved && ++a.wait >= limits.stallSteps * 4) {
          retry();
          continue;
        }
      }
      let dx = (yielding ? a.bayX : a.xs.get(a.corner)) - pose.x,
        dz = (yielding ? a.bayZ : a.zs.get(a.corner)) - pose.z;
      let gap = detHypot(dx, dz);
      const final = a.corner + 1 === a.count;
      // Turning early at a portal can leave the solved foot on the wrong side of the edge.
      const stopping = (final && !a.suffixCount) || a.crossings.get(a.corner) >= 0;
      const reach = stopping
        ? Math.max(POSITION_TOLERANCE, a.stopDistance)
        : final
          ? POSITION_TOLERANCE
          : WALK_EPSILON;
      if (yielding && gap <= a.stopDistance) {
        a.vx = a.vz = 0;
        continue;
      }
      if (
        !yielding &&
        Math.abs(a.ys.get(a.corner) - self.foot) <= vertical &&
        (gap <= reach ||
          (!final &&
            !stopping &&
            gap <= profile.radius &&
            gap >= a.remaining - WALK_EPSILON &&
            canContinue(self.location)))
      ) {
        const link = a.crossings.get(a.corner);
        if (link >= 0) {
          a.vx = a.vz = 0;
          // Resolve after all arrivals. Equal waits keep the first full entity ID.
          a.wait = Math.min(a.wait + 1, 65535);
          const first = entrants.get(link);
          if (!reserved.has(link) && (!first || a.wait > first.wait))
            entrants.set(link, { id, wait: a.wait });
          continue;
        }
        if (final) {
          a.vx = a.vz = 0;
          if (canRefill(world, mesh, a, index, limits.corridor)) a.refill = true;
          else if (a.suffixCount) retry();
          else if (a.incomplete) a.status = "partial";
          else if (
            self.goalDistance <= reach &&
            (a.goalFloor < 0 || a.floor === a.goalFloor) &&
            // Each polygon is convex. A zero-length ray on an angled boundary can miss it.
            (index === a.length - 1 ||
              raycast(
                mesh,
                polygon,
                point,
                [a.xs.get(a.corner), a.ys.get(a.corner), a.zs.get(a.corner)],
                filter,
              ).t >= 1)
          )
            a.status = "arrived";
          else retry();
          continue;
        }
        // Adjacent tiles can sample different heights at one horizontal turn.
        do {
          a.corner++;
          dx = a.xs.get(a.corner) - pose.x;
          dz = a.zs.get(a.corner) - pose.z;
          gap = detHypot(dx, dz);
        } while (
          gap <= WALK_EPSILON &&
          a.corner + 1 < a.count &&
          a.crossings.get(a.corner) < 0 &&
          Math.abs(a.ys.get(a.corner) - self.foot) <= vertical
        );
        a.remaining = Number.MAX_VALUE;
      }
      // Oscillating against an obstacle must not count the same advance twice.
      if (yielding || gap < a.remaining - WALK_EPSILON) {
        a.remaining = gap;
        a.stalled = 0;
      } else if (
        solved &&
        (!a.motor || world.getField(id, CharacterMotor3D, "intentStep") === world.tick) &&
        ++a.stalled >= limits.stallSteps
      ) {
        retry();
        continue;
      }
      const correction = a.stalled
        ? (regainCorner(self) ?? approachPortal(self, index, gap))
        : undefined;
      let offsetX = 0,
        offsetZ = 0;
      const previous = a.corner - 1;
      const lateral = (point[0] - self.x) * dz - (point[2] - self.y) * dx;
      if (correction) ({ dx, dz, gap } = correction);
      else if (!yielding && gap > a.speed * dt && Math.abs(lateral) > gap * WALK_EPSILON) {
        // Aim one step ahead on the walk, or straight inward after a stall.
        // Keep the corner's range for braking and turning even if the drift
        // itself is only a fraction of a millimetre.
        const step = a.speed * dt;
        const forward = a.stalled ? 0 : 1;
        const inward = a.stalled
          ? Math.sign(lateral)
          : (lateral * (gap - step)) / (gap * gap * step);
        const x = dx * forward + dz * inward;
        dz = dz * forward - dx * inward;
        dx = x;
      } else if (!yielding && previous >= 0 && a.crossings.get(previous) < 0) {
        // Near a straight edge, quantizing a tiny lateral correction can put
        // the foot across the wall. Stay parallel while within tolerance.
        solvedFoot[0] = self.x;
        solvedFoot[2] = self.y;
        left[0] = a.xs.get(previous);
        left[2] = a.zs.get(previous);
        right[0] = a.xs.get(a.corner);
        right[2] = a.zs.get(a.corner);
        const { t, distSqr } = geometry.distancePtSegSqr2d(edge, solvedFoot, left, right);
        // The remaining distance along the segment must still permit progress.
        if (distSqr <= WALK_EPSILON ** 2 && t < 1 && gap * gap - distSqr > WALK_EPSILON ** 2) {
          offsetX = left[0] + t * (right[0] - left[0]) - self.x;
          offsetZ = left[2] + t * (right[2] - left[2]) - self.y;
          dx -= offsetX;
          dz -= offsetZ;
        }
      }
      easeVelocity(
        {
          ...self,
          speed: approachSpeed(a.speed, a.acceleration, gap, dt),
          turnRate: a.turnRate,
          acceleration: a.acceleration,
          slowRadius: 0,
          stopDistance: a.stopDistance,
        },
        dx,
        dz,
        true,
        yielding || a.corner + 1 === a.count,
        dt,
        out,
      );
      solver.near.length = 0;
      for (const other of occupants.values()) {
        if (
          other === self ||
          !(self.mask & other.layers) ||
          other.location.floor !== a.floor ||
          Math.abs(self.foot - other.foot) >= profile.height
        )
          continue;
        const distance = detHypot(self.x - other.x, self.y - other.y);
        if (
          distance > self.distance ||
          raycast(mesh, polygon, point, other.location.point, filter).t < 1
        )
          continue;
        solver.near.push({ body: other, distance });
      }
      solver.near.sort((x, y) => x.distance - y.distance || x.body.entity - y.body.entity);
      if (solver.near.length > MAX_LINES) solver.near.length = MAX_LINES;
      const movement = a.suffixCount && !yielding ? activeLeg : filter;
      const trace = (x: number, z: number) =>
        raycast(mesh, polygon, point, [point[0] + x * dt, point[1], point[2] + z * dt], movement);
      solver.solve(
        self,
        out.x,
        out.y,
        a.speed,
        dt,
        (x, z, hit) => {
          const ray = trace(x, z);
          hit.fraction = ray.t;
          hit.nx = ray.hitNormal[0];
          hit.ny = ray.hitNormal[2];
          return ray.t < 1;
        },
        out,
      );
      const hit = trace(out.x, out.y);
      let fraction = Math.min(1, hit.t);
      // If the motor is across a shared edge, the ray starts on the walk
      // while the real step can run out of openings on the other side.
      let leavesWalk = false;
      if (fraction === 1 && (point[0] - self.x) * offsetX + (point[2] - self.y) * offsetZ > 0) {
        const after = project(
          surface,
          {
            point: [self.x + out.x * dt, self.foot, self.y + out.y * dt],
            floor: self.location.floor,
            horizontal: profile.radius,
            vertical,
          },
          filter,
          walkOrder,
        );
        leavesWalk = after.status !== "located" || walkOrder(after.polygon) < 0;
      }
      // Check a near-immediate wall hit on the walk before sliding. The
      // permitted turn error is smaller than the stopping radius at a goal.
      const atWall = fraction < 1 && fraction * dt * detHypot(out.x, out.y) <= WALK_EPSILON;
      if (!yielding && (leavesWalk || atWall)) {
        const end: Vec3 = [point[0] + out.x * dt, point[1], point[2] + out.y * dt];
        const canStep = (target: Vec3) => {
          const { position, visited } = moveAlongSurface(mesh, polygon, point, target, activeLeg);
          return (
            (leavesWalk || visited.length > 1 || !hit.path.length) &&
            detHypot(position[0] - target[0], position[2] - target[2]) <= WALK_EPSILON
          );
        };
        if (!leavesWalk && canStep(end)) {
          fraction = 1;
        } else {
          // A parallel step can still hit the end of a partial portal. Aim
          // inside by at most the turn tolerance and keep the speed limit.
          const offset = detHypot(offsetX, offsetZ);
          const length = detHypot(out.x, out.y) * dt;
          if (offset > 0 && length > 0) {
            // Leave half the tolerance for rounding, and never reverse the step.
            const shift = Math.min(length / 2, WALK_EPSILON, offset + WALK_EPSILON / 2) / offset;
            const vx = out.x * dt + offsetX * shift;
            const vz = out.y * dt + offsetZ * shift;
            const k = Math.min(1, length / detHypot(vx, vz));
            if (canStep([self.x + vx * k, point[1], self.y + vz * k])) {
              out.x = (vx * k) / dt;
              out.y = (vz * k) / dt;
              fraction = 1;
            }
          }
        }
        if (fraction < 1 && !hit.path.length) {
          // The ray missed its starting face and supplied no wall normal. The
          // segment to the closest point on this convex face stays inside it.
          const clipped = surfacePoint(mesh, polygon, end);
          const x = (clipped[0] - point[0]) / dt;
          const z = (clipped[2] - point[2]) / dt;
          if (x * dx + z * dz > 0) {
            const scale = Math.min(1, detHypot(out.x, out.y) / detHypot(x, z));
            out.x = x * scale;
            out.y = z * scale;
            fraction = 1;
          }
        }
      }
      if (fraction < 1) {
        const [nx, , nz] = hit.hitNormal;
        const normal = out.x * nx + out.y * nz;
        const x = out.x - normal * nx,
          z = out.y - normal * nz;
        if (x * dx + z * dz > fraction * (out.x * dx + out.y * dz)) {
          out.x = x;
          out.y = z;
          fraction = Math.min(1, trace(x, z).t);
        }
      }
      a.vx = out.x * fraction;
      a.vz = out.y * fraction;
      if (a.motor)
        driveMotor3D(world, id, a.motor, {
          x: a.vx,
          z: a.vz,
          heading: a.vx || a.vz ? detAtan2(a.vx, a.vz) : undefined,
        });
    }
    for (const { id } of entrants.values()) {
      agents.seek(indices.get(id)!);
      a.refill = false;
      a.status = "traversing";
      a.wait = 0;
      a.generation = nextRequest(world);
      if (a.motor) a.motor = claimMotor3D(world, id, 3);
    }
    return retried;
  };
}
