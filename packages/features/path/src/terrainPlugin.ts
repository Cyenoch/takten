import type { Plugin } from "@takten/core";
import { defineComponent, defineRuntimeResource, i32, u32, u8, type EntityId } from "@takten/ecs";
import { mat2d, type Mat2d } from "@takten/math";
import { NavigationMesh, type NavMeshSource } from "@takten/navigation";
import { frame, Frames, StaticGround2D } from "@takten/physics2d";
import { TextureWrap } from "@takten/render";
import { Mesh2D, Shapes, type MeshDef } from "@takten/shapes";
import { addTransform, ChildOf, Transform2D, worldMatrixNow } from "@takten/transform";

import { Paths } from "./paths";
import type { BakedTerrain } from "./terrain";

/** Static path geometry in local coordinates. Width and placement are authored in world units. */
export const PathTerrain2D = defineComponent(
  "PathTerrain2D",
  {
    path: u32(0),
    fillTexture: u32(0),
    edgeTexture: u32(0),
    fillTint: u32(0xffffff),
    edgeTint: u32(0xffffff),
    layer: u8(0),
    zIndex: i32(0),
  },
  { storage: "sparse", capacity: 256 },
);

interface PublishedSurface {
  terrain: BakedTerrain;
  fill: EntityId;
  edge: EntityId | undefined;
  placement?: { matrix: Mat2d; ground: NavMeshSource };
}

function worldGround(terrain: BakedTerrain, matrix: Mat2d): NavMeshSource {
  const region = terrain.closed ? terrain.contour : terrain.fill.positions;
  const points: number[] = [];
  const point = { x: 0, y: 0 };
  for (let i = 0; i < region.length; i += 2) {
    mat2d.transformPoint(point, matrix, region[i]!, region[i + 1]!);
    points.push(point.x, point.y);
  }
  const polygon = terrain.navigation.polygons[0];
  return polygon
    ? { polygons: [{ points, area: polygon.area }] }
    : { polygons: [], holes: [points] };
}

/** Generated child identities survive rollback. Runtime lookups are rebuilt from those identities. */
const TerrainPart = defineComponent(
  "PathTerrainPart",
  { edge: u8(0) },
  { storage: "sparse", capacity: 512 },
);
const Surfaces = defineRuntimeResource("PathTerrainSurfaces", {
  create: () => new Map<EntityId, PublishedSurface>(),
  onRestore: (surfaces) => surfaces.clear(),
});

export const pathTerrainPlugin: Plugin = {
  name: "path.terrain",
  requires: ["path", "shapes", "physics2d"],
  build(b) {
    b.component(PathTerrain2D, TerrainPart).resource(Surfaces);
    b.system("first", "path.terrain", (app) => {
      const { world } = app;
      const paths = app.get(Paths);
      const shapes = app.get(Shapes);
      const surfaces = world.getResource(Surfaces);
      const owners = world.query(PathTerrain2D, Transform2D);
      const source = (e: EntityId) => {
        const path = world.getField(e, PathTerrain2D, "path");
        if (!path || paths.isRemoved(path)) return undefined;
        const terrain = paths.terrain(path);
        if (!terrain) throw new Error(`[path] entity ${e}: path ${path} has no terrain profile`);
        return terrain;
      };
      const physics = app.get(StaticGround2D).addSource({
        shapesOf: (owner) => source(owner)?.colliders ?? [],
      });
      const matrix = mat2d.identity();
      const frames = new Frames(world);
      const physical = frame();
      const rigid = mat2d.identity();
      const navigation = app.tryGet(NavigationMesh);
      const ground = (owner: EntityId) => {
        const terrain = source(owner);
        if (!terrain) return undefined;
        worldMatrixNow(world, owner, matrix);
        const cached = surfaces.get(owner);
        if (!cached || cached.terrain !== terrain) return worldGround(terrain, matrix);
        const m = cached.placement?.matrix;
        if (
          !m ||
          m.a !== matrix.a ||
          m.b !== matrix.b ||
          m.c !== matrix.c ||
          m.d !== matrix.d ||
          m.tx !== matrix.tx ||
          m.ty !== matrix.ty
        ) {
          cached.placement = { matrix: { ...matrix }, ground: worldGround(terrain, matrix) };
        }
        return cached.placement!.ground;
      };
      let revision = 0;
      navigation?.addFeed({
        watch(out) {
          out.push(revision);
          for (let i = 0; i < owners.count(); i++) {
            const owner = owners.seek(i);
            worldMatrixNow(world, owner, matrix);
            out.push(
              owner,
              world.getField(owner, PathTerrain2D, "path"),
              matrix.a,
              matrix.b,
              matrix.c,
              matrix.d,
              matrix.tx,
              matrix.ty,
            );
          }
        },
        read() {
          const ids = Array.from({ length: owners.count() }, (_, i) => owners.seek(i));
          return ids.sort((a, b) => a - b).flatMap((id) => ground(id) ?? []);
        },
      });
      const clear = (owner: EntityId) => {
        physics.remove(owner, 0, 0);
        surfaces.delete(owner);
        const children: EntityId[] = [];
        world.eachSource(owner, ChildOf, (child) => {
          if (world.has(child, TerrainPart)) children.push(child);
        });
        for (const child of children) world.destroyImmediate(child);
        revision++;
      };
      world.onRemove(PathTerrain2D, (_, owner) => clear(owner));
      world.onRemove(Transform2D, (_, owner) => {
        if (world.has(owner, PathTerrain2D)) clear(owner);
      });
      const [profile] = owners.cursors;
      const paint = (id: EntityId, texture: number, tint: number, zIndex: number) => {
        if (
          world.getField(id, Mesh2D, "texture") !== texture ||
          world.getField(id, Mesh2D, "tint") !== tint ||
          world.getField(id, Mesh2D, "layer") !== profile.layer ||
          world.getField(id, Mesh2D, "zIndex") !== zIndex
        ) {
          world.set(id, Mesh2D, { texture, tint, zIndex, layer: profile.layer });
        }
      };
      const part = (owner: EntityId, mesh: MeshDef, edge: boolean, existing?: EntityId) => {
        const child = existing ?? world.spawn();
        if (existing === undefined) {
          addTransform(world, child);
          world.relate(child, ChildOf, owner);
          world.add(child, TerrainPart, { edge: Number(edge) });
          world.add(child, Mesh2D, {});
        }
        world.set(child, Mesh2D, { mesh: shapes.meshes.inline(mesh), wrap: TextureWrap.Repeat });
        return child;
      };
      return () => {
        for (let i = 0; i < owners.count(); i++) {
          const owner = owners.seek(i);
          const terrain = source(owner);
          let current = surfaces.get(owner);
          if (!terrain) {
            if (current || physics.isLoaded(owner, 0, 0)) clear(owner);
            else {
              // A restored non-solid road can have children before the runtime cache is rebuilt.
              let hasParts = false;
              world.eachSource(owner, ChildOf, (child) => {
                if (world.has(child, TerrainPart)) hasParts = true;
              });
              if (hasParts) clear(owner);
            }
            continue;
          }
          worldMatrixNow(world, owner, matrix);
          frames.of(owner, physical);
          mat2d.fromTRS(rigid, physical.x, physical.y, physical.rotation, 1, 1);
          if (
            Math.abs(matrix.a - rigid.a) > 1e-8 ||
            Math.abs(matrix.b - rigid.b) > 1e-8 ||
            Math.abs(matrix.c - rigid.c) > 1e-8 ||
            Math.abs(matrix.d - rigid.d) > 1e-8 ||
            Math.abs(matrix.tx - rigid.tx) > 1e-8 ||
            Math.abs(matrix.ty - rigid.ty) > 1e-8
          ) {
            throw new Error(`[path] entity ${owner}: PathTerrain2D requires unit scale`);
          }
          if (current?.terrain !== terrain) {
            let fill = current?.fill;
            let edge = current?.edge;
            if (!current)
              world.eachSource(owner, ChildOf, (child) => {
                if (!world.has(child, TerrainPart)) return;
                if (world.getField(child, TerrainPart, "edge")) edge = child;
                else fill = child;
              });
            if (terrain.colliders.length) physics.put(owner, 0, 0);
            else physics.remove(owner, 0, 0);
            fill = part(owner, terrain.fill, false, fill);
            if (terrain.edge) edge = part(owner, terrain.edge, true, edge);
            else if (edge !== undefined) {
              world.destroyImmediate(edge);
              edge = undefined;
            }
            current = { terrain, fill, edge };
            surfaces.set(owner, current);
            revision++;
          }
          paint(current.fill, profile.fillTexture, profile.fillTint, profile.zIndex);
          if (current.edge !== undefined)
            paint(current.edge, profile.edgeTexture, profile.edgeTint, profile.zIndex + 1);
        }
      };
    });
  },
};
