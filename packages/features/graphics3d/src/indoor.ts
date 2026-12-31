import { Read, type EntityId, type World } from "@takten/ecs";
import { affine3D, type Affine3D, type Vec3 } from "@takten/math";
import { projectionSpan3D, type QualityTier, type View3D } from "@takten/render";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { Interior3D, Opening3D, interiorFaces3D } from "./components";
import { openingBounds3D } from "./buildingOpenings";
import { volumeGap, volumeInverse } from "./volumeFrustum";

const unit = { x: 1, y: 1, z: 1 };
const limits = {
  low: { rooms: 2, openings: 12 },
  medium: { rooms: 4, openings: 20 },
  high: { rooms: 8, openings: 32 },
} as const;
const openingsPerRoom = 12;
const transition = 0.6;
const roomRows = 5;
const indoorRows = 1 + limits.high.rooms * roomRows + limits.high.openings * 2;
const surfaceOffset = 0.002;
const maxPixelRadius = 0.025;

interface Opening {
  id: EntityId;
  distance: number;
  center: Vec3;
  halfSize: Vec3;
  reach: number;
  axis: number;
}

interface Room {
  world: World;
  id: EntityId;
  distance: number;
  visibility: number;
  inverse: Affine3D;
  size: Vec3;
  closest: Vec3;
  coverage: number;
  demand: number;
  count: number;
  openings: Opening[];
}

function order(a: Room, b: Room) {
  // A fully sky-lit room only needs a slot for weather. It must never
  // displace a room that contributes to the view's indirect illumination.
  return (
    Number(a.visibility === 1) - Number(b.visibility === 1) ||
    a.distance - b.distance ||
    a.visibility - b.visibility ||
    a.id - b.id
  );
}

function distance(x: number, y: number, z: number) {
  return Math.sqrt(x * x + y * y + z * z);
}

function samePoint(a: Vec3, b: Vec3) {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function sameRoom(a: Affine3D, b: Affine3D) {
  return (
    a.m00 === b.m00 &&
    a.m01 === b.m01 &&
    a.m02 === b.m02 &&
    a.m03 === b.m03 &&
    a.m10 === b.m10 &&
    a.m11 === b.m11 &&
    a.m12 === b.m12 &&
    a.m13 === b.m13 &&
    a.m20 === b.m20 &&
    a.m21 === b.m21 &&
    a.m22 === b.m22 &&
    a.m23 === b.m23
  );
}

function nearest(value: number) {
  return Math.max(-0.5, Math.min(0.5, value));
}

// A rival reserves a full slot before overtaking this room. Measure proximity
// to the bisector of the closest points: stacked storeys have nearly identical
// distances from the street even when the eye is well below the next floor.
function reservation(room: Room, other: Room) {
  if ((room.visibility === 1) !== (other.visibility === 1))
    return other.visibility === 1 ? 0 : other.coverage;
  const delta = other.distance - room.distance;
  if (delta === 0 && sameRoom(room.inverse, other.inverse)) return order(other, room) < 0 ? 1 : 0;
  if (delta <= 0) return other.coverage;
  if (delta >= 2 * transition) return 0;
  // At a shared wall the occupied room's distance stays at zero on one side.
  const width = transition + Math.max(0, transition - room.distance);
  const a = room.closest,
    b = other.closest;
  const span = width * distance(a.x - b.x, a.y - b.y, a.z - b.z);
  return other.coverage * Math.max(0, 1 - (delta * (room.distance + other.distance)) / span);
}

function displaced(openings: Opening[], index: number, slots: number) {
  if (index >= slots) return 1;
  const next = openings[slots];
  if (!next) return 0;
  const opening = openings[index]!;
  if (samePoint(opening.center, next.center) && samePoint(opening.halfSize, next.halfSize))
    return 0;
  return Math.max(0, 1 - (next.distance - opening.distance) / transition);
}

/** The same view table serves all receivers, including instances spanning several rooms. */
export class IndoorSky3D {
  static readonly roomRows = roomRows;
  static readonly indoorRows = indoorRows;
  static readonly maxPixelRadius = maxPixelRadius;
  static readonly surfaceOffset = surfaceOffset;

  /** Diagnostic sample at the offset receiver in view space. Raster derivatives
   * widen the room boundary by up to maxPixelRadius on the GPU. */
  static visibility(table: Float32Array, point: Readonly<Vec3>) {
    const coordinate = (i: number) =>
      table[i]! * point.x + table[i + 1]! * point.y + table[i + 2]! * point.z + table[i + 3]!;
    let sky = 1;
    for (let i = 0; i < table[0]!; i++) {
      const row = (1 + i * roomRows) * 4;
      const x = coordinate(row);
      const y = coordinate(row + 4);
      const z = coordinate(row + 8);
      if (
        Math.abs(x) > table[row + 12]! ||
        Math.abs(y) > table[row + 13]! ||
        Math.abs(z) > table[row + 14]!
      )
        continue;
      let nearest = 1;
      for (let at = table[row + 16]! * 4; at < table[row + 17]! * 4; at += 8) {
        const gap = distance(
          Math.max(0, Math.abs(x - table[at]!) - table[at + 4]!),
          Math.max(0, Math.abs(y - table[at + 1]!) - table[at + 5]!),
          Math.max(0, Math.abs(z - table[at + 2]!) - table[at + 6]!),
        );
        nearest = Math.min(nearest, gap * table[at + 3]!);
      }
      sky = Math.min(sky, 1 + (table[row + 15]! - 1) * nearest * nearest * (3 - 2 * nearest));
    }
    return sky;
  }

  readonly table = new Float32Array(indoorRows * 4);
  private readonly rooms: Room[] = [];
  private readonly candidates: Room[] = [];
  private readonly rivals: Room[] = [];
  private budget: (typeof limits)[QualityTier] = limits.high;
  private readonly selected = new Map<EntityId, Room>();

  get active() {
    return this.candidates.length > 0;
  }

  beginView(quality: QualityTier) {
    this.budget = limits[quality];
    this.rooms.length = 0;
    this.candidates.length = 0;
    this.rivals.length = 0;
    this.selected.clear();
  }

  addRoom(
    world: World,
    id: EntityId,
    visibility: number,
    box: Readonly<Affine3D>,
    gap: number,
    perspective: boolean,
  ) {
    const rooms = this.rooms;
    const furthest = rooms[this.budget.rooms - 1];
    if (furthest && furthest.visibility < 1 && visibility === 1) return;
    const limit =
      furthest && (furthest.visibility === 1) === (visibility === 1)
        ? furthest.distance + 2 * transition
        : Infinity;
    let coverage = 1;
    if (gap > 0) {
      if (!perspective) return;
      // A constant angular band lets the current rooms ease out before a turn
      // admits a nearer room. Only in-frustum rooms can occupy the table.
      coverage -= gap / (0.2 * distance(box.m03, box.m13, box.m23));
      if (coverage <= 0) return;
    }
    const inverse = volumeInverse(affine3D.identity(), box);
    if (!inverse) return;
    const size = {
      x: distance(box.m00, box.m10, box.m20),
      y: distance(box.m01, box.m11, box.m21),
      z: distance(box.m02, box.m12, box.m22),
    };
    const closest = { x: nearest(inverse.m03), y: nearest(inverse.m13), z: nearest(inverse.m23) };
    const d = distance(
      (closest.x - inverse.m03) * size.x,
      (closest.y - inverse.m13) * size.y,
      (closest.z - inverse.m23) * size.z,
    );
    if (d > limit) return;
    const room: Room = {
      world,
      id,
      distance: d,
      visibility,
      inverse,
      size,
      closest: affine3D.transformPoint(closest, box, closest),
      coverage,
      demand: 0,
      count: 0,
      openings: [],
    };
    this.candidates.push(room);
    if (gap || (furthest && order(room, furthest) > 0)) return;
    rooms.push(room);
    rooms.sort(order);
    if (rooms.length > this.budget.rooms) rooms.pop();
  }

  roomsIn(world: World) {
    const selected = this.selected;
    selected.clear();
    const last = this.rooms[this.budget.rooms - 1];
    let count = 0;
    for (const room of this.candidates) {
      if (last && last.visibility < 1 && room.visibility === 1) continue;
      if (
        last &&
        (last.visibility === 1) === (room.visibility === 1) &&
        room.distance > last.distance + 2 * transition
      )
        continue;
      this.candidates[count++] = room;
      if (room.world === world) selected.set(room.id, room);
    }
    this.candidates.length = count;
    return selected;
  }

  // Nearby competitors only need a slot count. Build rectangles for the
  // selected rooms and for the independent portal visibility walk.
  countOpening(room: Room) {
    room.count = Math.min(openingsPerRoom, room.count + 1);
    return this.rooms.includes(room);
  }

  addOpening(
    room: Room,
    id: EntityId,
    min: Readonly<Vec3>,
    max: Readonly<Vec3>,
    reach: number,
    axis: number,
  ) {
    const { inverse, size, openings } = room;
    const center = {
      x: (min.x + max.x) * size.x * 0.5,
      y: (min.y + max.y) * size.y * 0.5,
      z: (min.z + max.z) * size.z * 0.5,
    };
    const halfSize = {
      x: (max.x - min.x) * size.x * 0.5,
      y: (max.y - min.y) * size.y * 0.5,
      z: (max.z - min.z) * size.z * 0.5,
    };
    const d = distance(
      Math.max(0, Math.abs(inverse.m03 * size.x - center.x) - halfSize.x),
      Math.max(0, Math.abs(inverse.m13 * size.y - center.y) - halfSize.y),
      Math.max(0, Math.abs(inverse.m23 * size.z - center.z) - halfSize.z),
    );
    openings.push({ id, distance: d, center, halfSize, reach, axis });
    openings.sort((a, b) => a.distance - b.distance || a.id - b.id);
    // The first opening outside the budget defines the handoff distance.
    if (openings.length > openingsPerRoom + 1) openings.pop();
  }

  pack(perspective: boolean) {
    const { table, rooms, rivals } = this;
    table[0] = rooms.length;
    let next = 1 + rooms.length * roomRows;
    const end = next + this.budget.openings * 2;
    for (const [index, room] of rooms.entries()) {
      const row = (1 + index * roomRows) * 4;
      // Convert the displayed position directly from view space into room-local meters.
      const { inverse: m, size: s } = room;
      table[row] = m.m00 * s.x;
      table[row + 1] = m.m01 * s.x;
      table[row + 2] = m.m02 * s.x;
      table[row + 3] = m.m03 * s.x;
      table[row + 4] = m.m10 * s.y;
      table[row + 5] = m.m11 * s.y;
      table[row + 6] = m.m12 * s.y;
      table[row + 7] = m.m13 * s.y;
      table[row + 8] = m.m20 * s.z;
      table[row + 9] = m.m21 * s.z;
      table[row + 10] = m.m22 * s.z;
      table[row + 11] = m.m23 * s.z;
      table[row + 12] = s.x * 0.5;
      table[row + 13] = s.y * 0.5;
      table[row + 14] = s.z * 0.5;
      // The Kth strongest claim sets the fade in a K-room view. The same
      // ordered claims tell us how many windows would still fit at each step.
      rivals.length = 0;
      if (perspective) {
        for (const other of this.candidates) {
          if (other === room) continue;
          other.demand = reservation(room, other);
          if (other.demand > 0) rivals.push(other);
        }
        rivals.sort((a, b) => b.demand - a.demand);
      }
      const last = rivals[this.budget.rooms - 1];
      // Narrow the room transition on approach. Keep the occupant's base
      // lighting even when adjacent rooms share a window budget at the door.
      const loss =
        last && room.distance > 0
          ? Math.max(0, 1 - (1 - last.demand) * Math.max(1, transition / room.distance))
          : 0;
      table[row + 15] = room.visibility + loss * (1 - room.visibility);
      table[row + 16] = next;
      // Exterior openings admit weather even when the room has its own sky light.
      table[row + 18] = loss;
      for (let i = 0; i < room.count && next < end; i++) {
        const opening = room.openings[i]!;
        const { center, halfSize, reach, axis } = opening;
        let lost = perspective ? displaced(room.openings, i, openingsPerRoom) : 0;
        let slots: number = this.budget.openings;
        for (const other of rivals) {
          if (other.demand <= lost) break;
          slots -= other.count;
          lost = Math.max(lost, Math.min(other.demand, displaced(room.openings, i, slots)));
        }
        if (lost === 1) continue;
        table[next * 4] = center.x;
        table[next * 4 + 1] = center.y;
        table[next * 4 + 2] = center.z;
        // Move a retiring aperture out along the face normal. Even a sample on
        // the rectangle reaches the room's base lighting before the row leaves.
        if (lost > 0) {
          const at = next * 4 + axis;
          table[at] = table[at]! + Math.sign(table[at]!) * lost * (reach + maxPixelRadius);
        }
        table[next * 4 + 3] = 1 / reach;
        table[next * 4 + 4] = halfSize.x;
        table[next * 4 + 5] = halfSize.y;
        table[next * 4 + 6] = halfSize.z;
        next += 2;
      }
      table[row + 17] = next;
    }
    return next;
  }

  /** Bind once per World. Renderers with an existing portal walk can instead
   * pass their sampled boxes and apertures directly to the same table. */
  bind(world: World) {
    const zones = world.query(Read(Interior3D));
    const openings = world.query(Read(Opening3D));
    const toView = affine3D.identity();
    const box = affine3D.identity();
    const min = { x: 0, y: 0, z: 0 },
      max = { x: 0, y: 0, z: 0 };
    return (view: View3D, quality: QualityTier, alpha: number) => {
      this.beginView(quality);
      if (zones.isEmpty()) return;
      const perspective = view.projection.kind === "perspective";
      const halfHeight = projectionSpan3D(view.projection, 1) * 0.5;
      affine3D.invert(toView, view.pose);
      zones.each((id, zone) => {
        if (zone.skyVisibility === 1 || !world.has(id, Transform3D)) return;
        sampleTransform3D(world, id, alpha, box);
        affine3D.multiply(box, toView, box);
        this.addRoom(
          world,
          id,
          zone.skyVisibility,
          box,
          volumeGap(view, box, unit, halfHeight),
          perspective,
        );
      });
      if (!this.rooms.length) return;
      const regions = this.roomsIn(world);
      openings.each((id, portal) => {
        const room = regions.get(portal.from);
        if (!room || portal.to || !portal.skyReach || !this.countOpening(room)) return;
        const index = interiorFaces3D.indexOf(portal.face);
        const axis = openingBounds3D(
          min,
          max,
          index,
          portal.u,
          portal.v,
          portal.width,
          portal.height,
        );
        this.addOpening(room, id, min, max, portal.skyReach, axis);
      });
      return this.table.subarray(0, this.pack(perspective) * 4);
    };
  }
}
