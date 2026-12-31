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
import {
  Box2,
  Box3,
  DirectionalLight,
  Matrix4,
  SpotLight,
  Vector2,
  Vector3,
  type Camera,
  type Frustum,
} from "three";

import type { IndoorSky } from "./indoor";
import { shadowExtent, type ShadowProjection } from "./shadowAtlas";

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

/** All maps share a caster list. Use the finest active projection, excluding atlas guard texels. */
export function shadowError(projections: readonly ShadowProjection[], bounds: Box3, error: number) {
  if (bounds.isEmpty()) return Infinity;
  let density = 0;
  for (const { light, tiles } of projections) {
    if (light instanceof DirectionalLight) {
      for (let i = 0; i < tiles.length; i++) {
        const camera = light.shadow.getCamera(i);
        const span = Math.min(camera.right - camera.left, camera.top - camera.bottom);
        density = Math.max(density, shadowExtent(tiles[i]!) / span);
      }
      continue;
    }
    const distance = bounds.distanceToPoint(light.position);
    if (distance > light.distance) continue;
    const slope = light instanceof SpotLight ? Math.tan(Math.max(1e-6, light.angle)) : 1;
    // At a square face corner, the same secant bounds both the ray length
    // divided by forward depth and the off-axis projection derivative.
    const secantSquared = 1 + 2 * slope * slope;
    if (distance <= light.shadow.camera.near * Math.sqrt(secantSquared)) return Infinity;
    density = Math.max(density, (shadowExtent(tiles[0]!) * secantSquared) / (2 * slope * distance));
  }
  return density * error;
}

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
const near = new Box3();
const localBox = new Box3();
const faceBounds = new Box3();
const local = new Matrix4();
const wallInverse = new Matrix4();
const screen = new Box2(new Vector2(-1, -1), new Vector2(1, 1));

function faceBox(index: number, u = 0, v = 0, width = 1, height = 1) {
  openingBounds3D(faceBounds.min, faceBounds.max, index, u, v, width, height);
  return faceBounds;
}

export function setAffine(matrix: Matrix4, m: Readonly<Affine3D>) {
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

function roomGeometry() {
  return {
    matrix: new Matrix4(),
    inverse: new Matrix4(),
    center: new Vector3(),
    x: new Vector3(),
    y: new Vector3(),
    z: new Vector3(),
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
  const rectangles: Box2[] = [];
  let used = 0;
  const rectangle = () => (rectangles[used++] ??= new Box2());
  const hidden = new Map<EntityId, Matrix4>();
  const transforms = new Map<EntityId, RoomGeometry>();
  const concealed = (zone: EntityId, bounds: Box3) => {
    const inverse = hidden.get(zone);
    return (
      !!inverse &&
      unit.containsBox(localBox.copy(bounds).applyMatrix4(inverse).expandByScalar(1e-6))
    );
  };
  return (
    alpha: number,
    view: View3D,
    camera: Camera,
    frustum: Frustum,
    sky: IndoorSky,
    opaqueWall: (id: EntityId) => Matrix4 | undefined,
    report: { unsealedInteriors: number; portalOverflows: number },
  ) => {
    hidden.clear();
    transforms.clear();
    used = 0;
    const halfY = projectionSpan3D(view.projection, view.projection.near) / 2;
    const halfX = (halfY * view.viewport.width) / view.viewport.height;
    near.min.set(-halfX, -halfY, -view.projection.near);
    near.max.set(halfX, halfY, 0);
    if (!zones.isEmpty()) sky.enabled = true;
    zones.each((id, zone) => {
      report.unsealedInteriors++;
      if (!world.has(id, Transform3D)) return;
      const m = sampleTransform3D(world, id, alpha, sample);
      setAffine(current, m);
      const slot = transforms.size;
      let region = geometry[slot];
      if (!region?.matrix.equals(current)) {
        // A collapsed or unrepresentable box cannot prove portal occlusion.
        if (!volumeInverse(worldToRoom, m)) return;
        region = geometry[slot] ??= roomGeometry();
        region.matrix.copy(current);
        setAffine(region.inverse, worldToRoom);
        region.center.setFromMatrixPosition(current);
        current.extractBasis(region.x, region.y, region.z);
      }
      transforms.set(id, region);
      const { matrix, inverse } = region;
      if (zone.skyVisibility < 1 || sky.weather)
        sky.addRoom(world, id, zone.skyVisibility, region, camera, frustum);
      local.multiplyMatrices(inverse, camera.matrixWorld);
      if (localBox.copy(near).applyMatrix4(local).intersectsBox(unit)) {
        report.unsealedInteriors--;
        return;
      }
      for (let index = 0; index < faces.length; index++) {
        const wall = zone[faces[index]!];
        if (!wall || world.has(wall, VisibilityRange3D) || !world.has(wall, Primitive3D)) return;
        const primitive = world.get(wall, Primitive3D);
        if (!primitive.visible || primitive.kind !== "box" || !showsLayer(view, primitive.layer))
          return;
        if (world.has(wall, Surface3D)) {
          const material = world.get(wall, Surface3D);
          if (
            material.side === "back" ||
            material.alphaMode !== "opaque" ||
            (material.kind === "physical" && material.transmission > 0)
          )
            return;
        }
        const placement = opaqueWall(wall);
        if (!placement?.determinant()) return;
        wallInverse.copy(placement).invert();
        local.multiplyMatrices(wallInverse, camera.matrixWorld);
        if (localBox.copy(near).applyMatrix4(local).intersectsBox(unit)) return;
        local.multiplyMatrices(wallInverse, matrix);
        if (!unit.containsBox(faceBox(index).applyMatrix4(local))) return;
      }
      report.unsealedInteriors--;
      hidden.set(id, inverse);
    });
    // A screen rectangle encloses the projected polygon for either projection.
    // Distinct paths keep separate windows. Never use an occluded path to discard another.
    const litRooms = sky.active ? sky.roomsIn(world) : undefined;
    if (hidden.size || litRooms?.size) {
      type Window = { zone: EntityId; rect: Box2 };
      const edges = new Map<EntityId, Window[]>();
      const queue: Window[] = [];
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
          if (
            !hidden.size ||
            !frustum.intersectsBox(localBox.copy(box).applyMatrix4(region.matrix))
          )
            return;
          local.multiplyMatrices(camera.matrixWorldInverse, region.matrix);
          localBox.copy(box).applyMatrix4(local);
          // Projection through the near plane is ambiguous. Admit the whole incoming window.
          if (localBox.max.z < -view.projection.near) {
            // Only the outward-facing side of an exterior doorway can admit a hidden room.
            if (!portal.to && hidden.has(portal.from)) {
              const eye = wallInverse.multiplyMatrices(region.inverse, camera.matrixWorld).elements;
              const axis = index >> 1;
              const side = index & 1 ? 1 : -1;
              const facing =
                view.projection.kind === "perspective"
                  ? side * eye[12 + axis]! - 0.5
                  : side * eye[8 + axis]!;
              if (facing < -1e-6) return;
            }
            box.applyMatrix4(local.premultiply(camera.projectionMatrix));
            rect = rectangle();
            rect.min.set(box.min.x, box.min.y);
            rect.max.set(box.max.x, box.max.y);
            rect.expandByScalar(1e-6).intersect(screen);
            if (rect.isEmpty()) return;
          }
        }
        connect(portal.from, portal.to, rect);
        connect(portal.to, portal.from, rect);
      });
      const visited = new Map<EntityId, Box2[]>();
      for (let i = 0; i < queue.length; i++) {
        if (queue.length > 4096) {
          report.portalOverflows++;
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
            queue.push({ zone: edge.zone, rect: rectangle().copy(edge.rect).intersect(rect) });
        }
      }
      for (const zone of visited.keys()) hidden.delete(zone);
    }
    return concealed;
  };
}
