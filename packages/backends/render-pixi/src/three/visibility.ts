import { Read, type ComponentSnapshot, type EntityId, type World } from "@takten/ecs";
import {
  detailBlend3D,
  Interior3D,
  interiorFaces3D as faces,
  openingBounds3D,
  Opening3D,
  Primitive3D,
  Surface3D,
  VisibilityRange3D,
  volumeInverse,
} from "@takten/graphics3d";
import { affine3D, type Affine3D } from "@takten/math";
import { projectionSpan3D, showsLayer, type View3D } from "@takten/render";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { Box2, Box3, Matrix4, Vector2, Vector3, type Camera, type Frustum, type Mesh } from "three";

import type { IndoorSky } from "./indoor";

export type Range = ComponentSnapshot<typeof VisibilityRange3D.schema>;
export interface DetailHistory {
  readonly exact: boolean;
  readonly blend?: number;
  readonly age: number;
  readonly revision: number;
  readonly source: object;
  readonly handle: number;
}

const axisX = new Vector3();
const axisY = new Vector3();
const axisZ = new Vector3();

/** sqrt(max row sum of absolute Gram matrix) bounds scale even under inherited shear. */
export function worldError(matrix: Matrix4, deviation: number) {
  axisX.setFromMatrixColumn(matrix, 0);
  axisY.setFromMatrixColumn(matrix, 1);
  axisZ.setFromMatrixColumn(matrix, 2);
  const xy = Math.abs(axisX.dot(axisY));
  const xz = Math.abs(axisX.dot(axisZ));
  const yz = Math.abs(axisY.dot(axisZ));
  const maxRow = Math.max(
    axisX.lengthSq() + xy + xz,
    xy + axisY.lengthSq() + yz,
    xz + yz + axisZ.lengthSq(),
  );
  return deviation * Math.sqrt(maxRow);
}

const projectedBounds = new Box3();

export function projectedError(
  view: View3D,
  cameraBounds: Box3,
  error: number,
  width: number,
  height: number,
) {
  const { projection, viewport } = view;
  const raster = Math.max(height, (width * viewport.height) / viewport.width);
  let pixels = (raster * error) / projectionSpan3D(projection, 1);
  const { min, max } = cameraBounds;
  if (projection.kind === "perspective") {
    const depth = -max.z;
    const lateral = Math.hypot(Math.max(-min.x, max.x), Math.max(-min.y, max.y));
    pixels =
      depth <= projection.near
        ? Infinity
        : (pixels * Math.sqrt(1 + (lateral / depth) ** 2)) / depth;
  }
  return pixels;
}

export function selectDetail(
  view: View3D,
  camera: Camera,
  bounds: Box3,
  error: number,
  range: Range,
  previous: DetailHistory | undefined,
  width: number,
  height: number,
) {
  const distance = bounds.distanceToPoint(camera.position);
  projectedBounds.copy(bounds).applyMatrix4(camera.matrixWorldInverse);
  const pixels = projectedError(view, projectedBounds, error, width, height);
  if (range.transition > 0) {
    const blend = detailBlend3D(range, distance, pixels);
    return { exact: blend > 0, blend, pixels, age: 1 };
  }
  const margin = previous?.exact ? range.hysteresis : 0;
  const exact =
    distance === 0 ||
    distance < range.minimumDistance * (1 + margin) ||
    pixels > range.tolerance * (1 - margin) ||
    !!(previous?.exact && previous.age < range.residence);
  return { exact, blend: undefined, pixels, age: previous?.exact === exact ? previous.age + 1 : 1 };
}

export const unit = new Box3(new Vector3(-0.5, -0.5, -0.5), new Vector3(0.5, 0.5, 0.5));
function faceBox(index: number, u = 0, v = 0, width = 1, height = 1) {
  const box = new Box3();
  openingBounds3D(box.min, box.max, index, u, v, width, height);
  return box;
}

function setAffine(matrix: Matrix4, m: Readonly<Affine3D>) {
  return matrix.set(
    m.m00,
    m.m01,
    m.m02,
    m.m03,
    m.m10,
    m.m11,
    m.m12,
    m.m13,
    m.m20,
    m.m21,
    m.m22,
    m.m23,
    0,
    0,
    0,
    1,
  );
}

function roomGeometry(matrix: Matrix4, inverse: Readonly<Affine3D>) {
  const x = new Vector3(),
    y = new Vector3(),
    z = new Vector3();
  matrix.extractBasis(x, y, z);
  return {
    matrix: matrix.clone(),
    inverse: setAffine(new Matrix4(), inverse),
    center: new Vector3().setFromMatrixPosition(matrix),
    x,
    y,
    z,
  };
}
export type RoomGeometry = ReturnType<typeof roomGeometry>;

/** Prove coverage against the actual submitted opaque boxes. Any gap admits the zone. */
export function interiors(world: World) {
  const zones = world.query(Read(Interior3D));
  const openings = world.query(Read(Opening3D));
  const sample = affine3D.identity();
  const worldToRoom = affine3D.identity();
  const current = new Matrix4();
  // Retain the derived geometry of unchanged sampled transforms across views.
  // Rebuild the ID map on every walk, including after a restore or a removal.
  const geometry: RoomGeometry[] = [];
  return (
    alpha: number,
    view: View3D,
    camera: Camera,
    frustum: Frustum,
    sky: IndoorSky,
    walls: ReadonlyMap<EntityId, Mesh>,
    custom: (id: EntityId) => boolean,
  ) => {
    const hidden = new Map<EntityId, Matrix4>();
    const transforms = new Map<EntityId, RoomGeometry>();
    const halfY = projectionSpan3D(view.projection, view.projection.near) / 2;
    const halfX = (halfY * view.viewport.width) / view.viewport.height;
    const near = new Box3(
      new Vector3(-halfX, -halfY, -view.projection.near),
      new Vector3(halfX, halfY, 0),
    );
    if (!zones.isEmpty()) sky.enabled = true;
    zones.each((id, zone) => {
      if (!world.has(id, Transform3D)) return;
      const m = sampleTransform3D(world, id, alpha, sample);
      setAffine(current, m);
      const slot = transforms.size;
      let region = geometry[slot];
      if (!region?.matrix.equals(current)) {
        // A collapsed or unrepresentable box cannot prove portal occlusion.
        if (!volumeInverse(worldToRoom, m)) return;
        region = geometry[slot] = roomGeometry(current, worldToRoom);
      }
      transforms.set(id, region);
      const { matrix, inverse } = region;
      if (zone.skyVisibility < 1)
        sky.addRoom(world, id, zone.skyVisibility, region, camera, frustum);
      if (!faces.every((face) => zone[face])) return;
      if (
        near.clone().applyMatrix4(inverse.clone().multiply(camera.matrixWorld)).intersectsBox(unit)
      )
        return;
      for (const [index, face] of faces.entries()) {
        const wall = zone[face];
        const mesh = walls.get(wall);
        if (
          !mesh ||
          !mesh.matrixWorld.determinant() ||
          custom(wall) ||
          world.has(wall, VisibilityRange3D) ||
          !world.has(wall, Primitive3D)
        )
          return;
        const primitive = world.get(wall, Primitive3D);
        if (primitive.kind !== "box" || !showsLayer(view, primitive.layer)) return;
        if (world.has(wall, Surface3D)) {
          const material = world.get(wall, Surface3D);
          if (
            material.side === "back" ||
            material.alphaMode !== "opaque" ||
            material.texture ||
            material.normalMap ||
            material.emissiveMap
          )
            return;
        }
        const wallInverse = mesh.matrixWorld.clone().invert();
        if (
          near
            .clone()
            .applyMatrix4(wallInverse.clone().multiply(camera.matrixWorld))
            .intersectsBox(unit)
        )
          return;
        const local = wallInverse.multiply(matrix);
        if (!unit.containsBox(faceBox(index).applyMatrix4(local))) return;
      }
      hidden.set(id, inverse);
    });
    geometry.length = transforms.size;
    // A screen rectangle encloses the projected polygon for either projection.
    // Distinct paths keep separate windows. Never use an occluded path to discard another.
    const litRooms = sky.active ? sky.roomsIn(world) : undefined;
    if (hidden.size || litRooms?.size) {
      type Window = { zone: EntityId; rect: Box2 };
      const edges = new Map<EntityId, Window[]>();
      const queue: Window[] = [];
      const screen = new Box2(new Vector2(-1, -1), new Vector2(1, 1));
      const connect = (from: EntityId, zone: EntityId, rect: Box2) => {
        const edge = { zone, rect };
        if (!hidden.has(from)) queue.push(edge);
        const outgoing = edges.get(from);
        if (outgoing) outgoing.push(edge);
        else edges.set(from, [edge]);
      };
      openings.each((id, portal) => {
        const room = litRooms?.get(portal.from);
        const aperture = room && !portal.to && portal.skyReach > 0 && sky.countOpening(room);
        if (!aperture && !hidden.size) return;
        const region = transforms.get(portal.from);
        let rect = screen;
        if (region) {
          const index = faces.indexOf(portal.face);
          const box = faceBox(index, portal.u, portal.v, portal.width, portal.height);
          if (aperture) sky.addOpening(room, id, box, portal.skyReach, index >> 1);
          if (!hidden.size || !frustum.intersectsBox(box.applyMatrix4(region.matrix))) return;
          box.applyMatrix4(camera.matrixWorldInverse);
          // Projection through the near plane is ambiguous. Admit the whole incoming window.
          if (box.max.z < -view.projection.near) {
            box.applyMatrix4(camera.projectionMatrix);
            rect = new Box2(new Vector2(box.min.x, box.min.y), new Vector2(box.max.x, box.max.y))
              .expandByScalar(1e-6)
              .intersect(screen);
          }
        }
        connect(portal.from, portal.to, rect);
        connect(portal.to, portal.from, rect);
      });
      const visited = new Map<EntityId, Box2[]>();
      for (let i = 0; i < queue.length; i++) {
        if (queue.length > 4096) {
          hidden.clear();
          break;
        }
        const { zone, rect } = queue[i]!;
        if (!hidden.has(zone)) continue;
        const windows = visited.get(zone);
        if (windows?.some((previous) => previous.containsBox(rect))) continue;
        if (windows) windows.push(rect);
        else visited.set(zone, [rect]);
        for (const edge of edges.get(zone) ?? []) {
          if (edge.rect.intersectsBox(rect))
            queue.push({ zone: edge.zone, rect: edge.rect.clone().intersect(rect) });
        }
      }
      for (const zone of visited.keys()) hidden.delete(zone);
    }
    return (zone: EntityId, bounds: Box3) => {
      const inverse = hidden.get(zone);
      return (
        !!inverse && unit.containsBox(bounds.clone().applyMatrix4(inverse).expandByScalar(1e-6))
      );
    };
  };
}
