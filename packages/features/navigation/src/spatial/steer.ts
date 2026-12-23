import { NULL_ENTITY, type EntityId, type Query, type ReadTerm, type World } from "@takten/ecs";
import { detAtan2, detHypot } from "@takten/math";
import { CharacterMotor3D, claimMotor3D, driveMotor3D } from "@takten/physics3d";
import type { Transform3D } from "@takten/transform";
import {
  getNodeByRef,
  NodeType,
  getPortalPoints,
  raycast,
  type QueryFilter,
  type Vec3,
} from "navcat";
import { AvoidanceVelocities, MAX_LINES, type AgentBody } from "../avoidance";
import { easeVelocity } from "../velocity";
import { nextRequest, replan, retryRoute, type NavAgent3D } from "./agent";
import { project, type Location3D, type Surface3D } from "./map";
import type { RouteLimits3D } from "./scheduler";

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
  const out = { x: 0, y: 0 };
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
              vertical: profile.climb + profile.cellHeight * 2,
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
    occupants.clear();
    reserved.clear();
    entrants.clear();
    let retried = 0,
      queued = 0;
    const invalidate = () => {
      queued++;
      replan(world, a);
    };
    const retry = () => {
      a.vx = a.vz = 0;
      if (retried >= limits.starts && a.retries < limits.retries) return;
      if (retryRoute(world, a, limits.retries)) {
        retried++;
        queued++;
      }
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
          vertical: profile.climb + profile.cellHeight * 2,
        },
        filter,
      );
      if (location.status !== "located") {
        a.floor = -1;
        if (a.status === "walking" && !frozen) retry();
        continue;
      }
      if (a.status === "walking" && a.yieldTo !== NULL_ENTITY && a.floor !== location.floor)
        invalidate();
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
      if (a.yieldTo === NULL_ENTITY) {
        // Only the walk between the last and next action belongs to this leg.
        let leg = 0;
        for (let i = 0; i < a.corner; i++) if (a.crossings.get(i) >= 0) leg++;
        let inCorridor = false;
        for (let i = 0; i < a.length; i++) {
          const ref = a.polygons.get(i);
          if (getNodeByRef(mesh, ref).type === NodeType.OFFMESH) {
            if (leg === 0) break;
            leg--;
          } else if (leg === 0 && ref === polygon) {
            inCorridor = true;
            break;
          }
        }
        if (!inCorridor) {
          retry();
          continue;
        }
        const bay = waitingBay(self);
        if (bay) {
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
          invalidate();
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
      if (yielding && gap <= a.stopDistance) {
        a.vx = a.vz = 0;
        continue;
      }
      if (
        !yielding &&
        gap <= Math.max(0.001, a.stopDistance) &&
        Math.abs(a.ys.get(a.corner) - self.foot) <= profile.climb + 2 * profile.cellHeight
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
          if (a.incomplete) a.status = "partial";
          else if (
            self.goalDistance <= Math.max(0.001, a.stopDistance) &&
            (a.goalFloor < 0 || a.floor === a.goalFloor) &&
            raycast(
              mesh,
              polygon,
              point,
              [a.xs.get(a.corner), a.ys.get(a.corner), a.zs.get(a.corner)],
              filter,
            ).t >= 1
          )
            a.status = "arrived";
          else retry();
          continue;
        }
        a.corner++;
        a.remaining = Number.MAX_VALUE;
        dx = a.xs.get(a.corner) - pose.x;
        dz = a.zs.get(a.corner) - pose.z;
        gap = detHypot(dx, dz);
      }
      if (yielding || gap < a.remaining - 0.0001) a.stalled = 0;
      else if (
        solved &&
        (!a.motor || world.getField(id, CharacterMotor3D, "intentStep") === world.tick) &&
        ++a.stalled >= limits.stallSteps
      ) {
        retry();
        continue;
      }
      a.remaining = gap;
      easeVelocity(
        {
          ...self,
          speed: a.speed,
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
      const trace = (x: number, z: number) =>
        raycast(mesh, polygon, point, [point[0] + x * dt, point[1], point[2] + z * dt], filter);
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
        driveMotor3D(world, id, a.motor, { x: a.vx, z: a.vz, heading: detAtan2(a.vx, a.vz) });
    }
    for (const { id } of entrants.values()) {
      agents.seek(indices.get(id)!);
      a.status = "traversing";
      a.wait = 0;
      a.generation = nextRequest(world);
      if (a.motor) a.motor = claimMotor3D(world, id, 3);
    }
    return { retried, queued };
  };
}
