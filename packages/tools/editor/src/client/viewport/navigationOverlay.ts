import { Senses3D } from "@takten/ai/spatial";
import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import {
  NavAgent3D,
  type Endpoint3D,
  type Navigation3D,
  type NavigationAsset3D,
} from "@takten/navigation/spatial";
import { mapPage, openSurface, type MapRow3D } from "@takten/navigation/spatial/map";
import type { PixiRender } from "@takten/render-pixi";
import { Transform3D } from "@takten/transform";
import {
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Mesh,
  MeshBasicMaterial,
  Vector3,
} from "three";
import { ink, PhysicsShapes } from "./physicsShapes";

export type Navigation = Navigation3D["Service"];
export type Point = Endpoint3D["point"];
type Polygon = Extract<MapRow3D, { kind: "polygon" }>;

function center(polygon: Polygon): Point {
  const point = new Vector3();
  for (const vertex of polygon.vertices) point.add(new Vector3().fromArray(vertex));
  return point.divideScalar(polygon.vertices.length).toArray();
}

export function navigationMap(asset: NavigationAsset3D) {
  const surface = openSurface(asset);
  const { rows } = mapPage(surface);
  const polygons = new Map<number, Polygon>();
  const floors = new Set<number>();
  let last: Polygon | undefined;
  for (const row of rows) {
    if (row.kind !== "polygon") continue;
    polygons.set(row.polygon, row);
    last = row;
    floors.add(row.floor);
  }
  return {
    surface,
    polygons,
    first: center(polygons.values().next().value!),
    last: center(last!),
    floors: [...floors].sort((a, b) => a - b),
    links: rows.filter((row) => row.kind === "link"),
  };
}

export type NavigationMap = ReturnType<typeof navigationMap>;

export function inspectAgent(app: App, nav: Navigation, id: EntityId | undefined) {
  const { world } = app;
  if (
    id === undefined ||
    !world.isActive(id) ||
    !world.has(id, NavAgent3D) ||
    !world.has(id, Transform3D)
  )
    return;
  const agent = nav.inspect(id);
  const { x, y, z } = world.get(id, Transform3D);
  const foot: Point = [x, y - agent.footOffset, z];
  const senses =
    app.plugins.includes("perception3d") && world.has(id, Senses3D)
      ? world.get(id, Senses3D)
      : undefined;
  return { agent, foot, senses };
}

interface Trace {
  origin: Point;
  floor: number;
  polygons: readonly number[];
  path: readonly { point: Point; crossing?: number }[];
}

type View =
  | { kind: "query"; trace: Trace | undefined }
  | { kind: "play"; app: App; nav: Navigation; id: EntityId | undefined };

function outline(shapes: PhysicsShapes, polygon: Polygon, color: number) {
  let prev = new Vector3().fromArray(polygon.vertices.at(-1)!);
  for (const vertex of polygon.vertices) {
    const next = new Vector3().fromArray(vertex);
    shapes.line(prev, next, color);
    prev = next;
  }
}

/** Keep the corridor visible against both the authoring grid and lit game surfaces. */
function corridorFill(contours: PhysicsShapes, map: NavigationMap, floor: number | undefined) {
  const material = new MeshBasicMaterial({
    color: ink.selected,
    transparent: true,
    opacity: 0.28,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    side: DoubleSide,
  });
  const faces = new Map<number, Mesh>();
  function update(refs: readonly number[]) {
    for (const [ref, face] of faces) {
      if (refs.includes(ref)) continue;
      face.removeFromParent();
      face.geometry.dispose();
      faces.delete(ref);
    }
    for (const ref of refs) {
      if (faces.has(ref)) continue;
      const polygon = map.polygons.get(ref);
      if (!polygon || (floor !== undefined && polygon.floor !== floor)) continue;
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new Float32BufferAttribute(polygon.vertices.flat(), 3));
      // Walkable polygons are convex.
      const indices: number[] = [];
      for (let i = 2; i < polygon.vertices.length; i++) indices.push(0, i - 1, i);
      geometry.setIndex(indices);
      const face = new Mesh(geometry, material);
      face.renderOrder = 899;
      contours.group.add(face);
      faces.set(ref, face);
    }
  }
  return {
    update,
    dispose() {
      update([]);
      material.dispose();
    },
  };
}

function arrow(shapes: PhysicsShapes, from: Vector3, to: Vector3, color: number) {
  shapes.line(from, to, color);
  const back = from.clone().sub(to);
  const size = Math.min(0.22, back.length() * 0.35);
  if (!size) return;
  const side = new Vector3(-back.z, 0, back.x);
  if (!side.lengthSq()) side.x = 1;
  side.setLength(size * 0.55);
  const base = back.setLength(size).add(to);
  shapes.line(to, base.clone().add(side), color);
  shapes.line(to, base.sub(side), color);
}

function clearance(shapes: PhysicsShapes, at: Vector3, radius: number, height: number) {
  for (const y of [at.y, at.y + height]) {
    let prev = new Vector3(at.x + radius, y, at.z);
    for (let i = 1; i <= 24; i++) {
      const angle = (i * Math.PI) / 12;
      const point = new Vector3(
        at.x + Math.cos(angle) * radius,
        y,
        at.z + Math.sin(angle) * radius,
      );
      shapes.line(prev, point, ink.preview);
      if (i % 6 === 0 && y === at.y)
        shapes.line(point, point.clone().setY(y + height), ink.preview);
      prev = point;
    }
  }
}

function tracePath(
  shapes: PhysicsShapes,
  map: NavigationMap,
  trace: Trace,
  floor: number | undefined,
) {
  const { radius, height } = map.surface.profile;
  for (const ref of trace.polygons) {
    const polygon = map.polygons.get(ref);
    if (polygon && (floor === undefined || floor === polygon.floor))
      outline(shapes, polygon, ink.selected);
  }
  let prev = new Vector3(...trace.origin);
  let current = trace.floor;
  if (floor === undefined || current === floor) clearance(shapes, prev, radius, height);
  for (const waypoint of trace.path) {
    const next = new Vector3(...waypoint.point);
    if (floor === undefined || current === floor) {
      shapes.line(prev, next, ink.preview);
      shapes.mark(next, ink.preview, radius * 0.6);
    }
    if (waypoint.crossing !== undefined)
      current = map.links.find((link) => link.index === waypoint.crossing)!.end.floor;
    prev = next;
  }
}

function drawAgent(
  shapes: PhysicsShapes,
  map: NavigationMap,
  actor: NonNullable<ReturnType<typeof inspectAgent>>,
  floor: number | undefined,
) {
  const { agent, foot, senses } = actor;
  const path: { point: Point; crossing?: number }[] = [];
  for (let i = agent.corner; i < agent.count; i++) {
    const crossing = agent.crossings[i]!;
    path.push({
      point: [agent.xs[i]!, agent.ys[i]!, agent.zs[i]!],
      crossing: crossing < 0 ? undefined : crossing,
    });
  }
  tracePath(
    shapes,
    map,
    { origin: foot, floor: agent.floor, polygons: agent.corridor, path },
    floor,
  );
  const origin = new Vector3(...foot);
  origin.y += map.surface.profile.height * 0.25;
  arrow(shapes, origin, origin.clone().add(new Vector3(agent.vx, 0, agent.vz)), ink.joint);
  origin.y += map.surface.profile.height * 0.25;
  if (agent.solved)
    arrow(
      shapes,
      origin,
      origin.clone().add(new Vector3(agent.solved[0], 0, agent.solved[1])),
      ink.solid,
    );
  if (senses?.known) {
    const target = new Vector3(senses.lastX, senses.lastY, senses.lastZ);
    shapes.joint(origin, target, senses.visible ? ink.solid : ink.sensor);
  }
}

/** Static contours stay on the GPU. Read mutable links and the selected lifetime at each displayed step. */
export function showNavigation(
  render: Pick<PixiRender, "addSpatialOverlay">,
  map: NavigationMap,
  floor: number | undefined,
  view: View,
) {
  const contours = new PhysicsShapes();
  const details = new PhysicsShapes();
  const fill = corridorFill(contours, map, floor);
  for (const polygon of map.polygons.values()) {
    if (floor !== undefined && floor !== polygon.floor) continue;
    outline(contours, polygon, polygon.area ? ink.sensor : ink.joint);
  }
  if (view.kind === "query" && view.trace) tracePath(contours, map, view.trace, floor);
  contours.finish();
  const detach = render.addSpatialOverlay((scene) => {
    let corridor: readonly number[] = [];
    if (view.kind === "play") {
      if (view.app.world.restoreStatus !== "ready") return;
      const actor = inspectAgent(view.app, view.nav, view.id);
      if (actor) corridor = actor.agent.corridor;
      if (actor && (floor === undefined || floor === actor.agent.floor))
        drawAgent(details, map, actor, floor);
    } else if (view.trace) corridor = view.trace.polygons;
    fill.update(corridor);
    for (const link of map.links) {
      if (floor !== undefined && link.start.floor !== floor && link.end.floor !== floor) continue;
      const open = view.kind === "query" || view.nav.isLinkOpen(link.name);
      arrow(
        details,
        new Vector3(...link.start.point),
        new Vector3(...link.end.point),
        open ? ink.solid : ink.contact,
      );
    }
    details.finish();
    scene.add(contours.group, details.group);
    return () => scene.remove(contours.group, details.group);
  });
  return () => {
    detach();
    fill.dispose();
    contours.dispose();
    details.dispose();
  };
}
