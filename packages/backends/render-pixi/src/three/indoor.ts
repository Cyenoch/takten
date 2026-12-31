import type { EntityId, World } from "@takten/ecs";
import { IndoorSky3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import type { QualityTier } from "@takten/render";
import { type Box3, type Camera, type Frustum, Matrix4, PerspectiveCamera } from "three";
import type { RoomGeometry } from "./visibility";

export const { roomRows, indoorRows, surfaceOffset, maxPixelRadius } = IndoorSky3D;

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

type Room = Parameters<IndoorSky3D["countOpening"]>[0];

/** Share the portal walk's actual Camera and frustum, including view offsets. */
export class IndoorSky {
  private readonly sky = new IndoorSky3D();
  private readonly matrix = new Matrix4();
  private readonly box = affine3D.identity();
  readonly table = this.sky.table;
  enabled = false;
  weather = false;

  get active() {
    return this.sky.active;
  }

  beginView(quality: QualityTier, weather = false) {
    this.enabled = false;
    this.weather = weather;
    this.sky.beginView(quality);
  }

  addRoom(
    world: World,
    id: EntityId,
    visibility: number,
    room: RoomGeometry,
    camera: Camera,
    frustum: Frustum,
  ) {
    const e = this.matrix.multiplyMatrices(camera.matrixWorldInverse, room.matrix).elements;
    const box = this.box;
    box.m00 = e[0];
    box.m01 = e[4];
    box.m02 = e[8];
    box.m03 = e[12];
    box.m10 = e[1];
    box.m11 = e[5];
    box.m12 = e[9];
    box.m13 = e[13];
    box.m20 = e[2];
    box.m21 = e[6];
    box.m22 = e[10];
    box.m23 = e[14];
    this.sky.addRoom(
      world,
      id,
      visibility,
      box,
      separation(room, frustum),
      camera instanceof PerspectiveCamera,
    );
  }

  roomsIn(world: World): ReturnType<IndoorSky3D["roomsIn"]> {
    return this.sky.roomsIn(world);
  }

  countOpening(room: Room) {
    return this.sky.countOpening(room);
  }

  addOpening(room: Room, id: EntityId, face: Box3, reach: number, axis: number) {
    this.sky.addOpening(room, id, face.min, face.max, reach, axis);
  }

  pack(camera: Camera) {
    this.sky.pack(camera instanceof PerspectiveCamera);
  }
}
