import type { EntityId, World } from "@takten/ecs";
import type { QualityTier } from "@takten/render";
import {
  type Box3,
  type Camera,
  type Frustum,
  MathUtils,
  Matrix4,
  PerspectiveCamera,
  Vector3,
} from "three";

import { type RoomGeometry, unit } from "./visibility";

const limits = {
  low: { rooms: 2, openings: 12 },
  medium: { rooms: 4, openings: 20 },
  high: { rooms: 8, openings: 32 },
} as const;
const openingsPerRoom = 12;
const transition = 0.6;
export const roomRows = 5;
export const indoorRows = 1 + limits.high.rooms * roomRows + limits.high.openings * 2;
export const surfaceOffset = 0.002;
export const maxPixelRadius = 0.025;

interface Opening {
  id: EntityId;
  distance: number;
  center: Vector3;
  halfSize: Vector3;
  reach: number;
  axis: number;
}

interface Room {
  world: World;
  id: EntityId;
  distance: number;
  visibility: number;
  geometry: RoomGeometry;
  eye: Vector3;
  closest: Vector3;
  coverage: number;
  demand: number;
  count: number;
  openings: Opening[];
}

function order(a: Room, b: Room) {
  return a.distance - b.distance || a.visibility - b.visibility || a.id - b.id;
}

// Measure separation from the transformed box itself. The world AABB can
// already touch the frustum while a rotated building is still out of view.
function separation({ center, x, y, z }: RoomGeometry, frustum: Frustum) {
  let gap = 0;
  for (const plane of frustum.planes) {
    const n = plane.normal;
    const radius = (Math.abs(n.dot(x)) + Math.abs(n.dot(y)) + Math.abs(n.dot(z))) * 0.5;
    gap = Math.max(gap, -plane.distanceToPoint(center) - radius);
  }
  return gap;
}

// A rival reserves a full slot before overtaking this room. Measure proximity
// to the bisector of the closest points: stacked storeys have nearly identical
// distances from the street even when the eye is well below the next floor.
function reservation(room: Room, other: Room) {
  const delta = other.distance - room.distance;
  if (delta === 0 && room.geometry.matrix.equals(other.geometry.matrix))
    return order(other, room) < 0 ? 1 : 0;
  if (delta <= 0) return other.coverage;
  if (delta >= 2 * transition) return 0;
  // At a shared wall the occupied room's distance stays at zero on one side.
  const width = transition + Math.max(0, transition - room.distance);
  const span = width * room.closest.distanceTo(other.closest);
  return other.coverage * Math.max(0, 1 - (delta * (room.distance + other.distance)) / span);
}

function displaced(openings: Opening[], index: number, slots: number) {
  if (index >= slots) return 1;
  const next = openings[slots];
  if (!next) return 0;
  const opening = openings[index]!;
  if (opening.center.equals(next.center) && opening.halfSize.equals(next.halfSize)) return 0;
  return Math.max(0, 1 - (next.distance - opening.distance) / transition);
}

/** The same view table serves all receivers, including instances spanning several rooms. */
export class IndoorSky {
  readonly table = new Float32Array(indoorRows * 4);
  // A scene with interiors uses the same program when every room is offscreen or fully open.
  enabled = false;
  private readonly rooms: Room[] = [];
  private readonly candidates: Room[] = [];
  private readonly rivals: Room[] = [];
  private budget: (typeof limits)[QualityTier] = limits.high;
  private readonly local = new Matrix4();
  private readonly point = new Vector3();

  get active() {
    return this.candidates.length > 0;
  }

  beginView(quality: QualityTier) {
    this.enabled = false;
    this.budget = limits[quality];
    this.rooms.length = 0;
    this.candidates.length = 0;
    this.rivals.length = 0;
  }

  addRoom(
    world: World,
    id: EntityId,
    visibility: number,
    geometry: RoomGeometry,
    camera: Camera,
    frustum: Frustum,
  ) {
    const rooms = this.rooms;
    const furthest = rooms[this.budget.rooms - 1];
    const limit = furthest ? furthest.distance + 2 * transition : Infinity;
    const { bounds, center, inverse, size, matrix } = geometry;
    if (furthest && bounds.distanceToPoint(camera.position) > limit) return;
    const gap = separation(geometry, frustum);
    let coverage = 1;
    if (gap > 0) {
      if (!(camera instanceof PerspectiveCamera)) return;
      // A constant angular band lets the current rooms ease out before a turn
      // admits a nearer room. Only in-frustum rooms can occupy the table.
      coverage -= gap / (0.2 * center.distanceTo(camera.position));
      if (coverage <= 0) return;
    }
    const eye = new Vector3().copy(camera.position).applyMatrix4(inverse);
    const closest = unit.clampPoint(eye, new Vector3());
    const distance = this.point.subVectors(closest, eye).multiply(size).length();
    if (distance > limit) return;
    const room: Room = {
      world,
      id,
      distance,
      visibility,
      geometry,
      eye,
      closest: closest.applyMatrix4(matrix),
      coverage,
      demand: 0,
      count: 0,
      openings: [],
    };
    this.candidates.push(room);
    if (gap || (furthest && distance > furthest.distance)) return;
    rooms.push(room);
    rooms.sort(order);
    if (rooms.length > this.budget.rooms) rooms.pop();
  }

  roomsIn(world: World) {
    const selected = new Map<EntityId, Room>();
    const last = this.rooms[this.budget.rooms - 1];
    let count = 0;
    for (const room of this.candidates) {
      if (last && room.distance > last.distance + 2 * transition) continue;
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

  addOpening(room: Room, id: EntityId, face: Box3, reach: number, axis: number) {
    const {
      eye,
      geometry: { size },
      openings,
    } = room;
    const distance = face.clampPoint(eye, this.point).sub(eye).multiply(size).length();
    const center = face.getCenter(new Vector3()).multiply(size);
    const halfSize = face.getSize(new Vector3()).multiply(size).multiplyScalar(0.5);
    openings.push({ id, distance, center, halfSize, reach, axis });
    openings.sort((a, b) => a.distance - b.distance || a.id - b.id);
    // The first opening outside the budget defines the handoff distance.
    if (openings.length > openingsPerRoom + 1) openings.pop();
  }

  pack(camera: Camera) {
    const { table, rooms, rivals } = this;
    table[0] = rooms.length;
    let next = 1 + rooms.length * roomRows;
    const end = next + this.budget.openings * 2;
    const perspective = camera instanceof PerspectiveCamera;
    for (const [index, room] of rooms.entries()) {
      const row = (1 + index * roomRows) * 4;
      // Convert the displayed position directly from view space into room-local meters.
      const { inverse, size } = room.geometry;
      const { elements } = this.local.multiplyMatrices(inverse, camera.matrixWorld);
      for (let i = 0; i < 3; i++) {
        const scale = size.getComponent(i);
        for (let j = 0; j < 4; j++) table[row + i * 4 + j] = elements[j * 4 + i]! * scale;
        table[row + 12 + i] = scale * 0.5;
      }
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
      table[row + 15] = MathUtils.lerp(room.visibility, 1, loss);
      table[row + 16] = next;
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
        center.toArray(table, next * 4);
        // Move a retiring aperture out along the face normal. Even a sample on
        // the rectangle reaches the room's base lighting before the row leaves.
        if (lost > 0) {
          const at = next * 4 + axis;
          table[at] =
            table[at]! + Math.sign(center.getComponent(axis)) * lost * (reach + maxPixelRadius);
        }
        table[next * 4 + 3] = 1 / reach;
        halfSize.toArray(table, next * 4 + 4);
        next += 2;
      }
      table[row + 17] = next;
    }
  }
}
