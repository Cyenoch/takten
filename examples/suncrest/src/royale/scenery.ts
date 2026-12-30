import {
  ammo,
  attachments,
  backpacks,
  evo,
  healing,
  helmets,
  knockdown,
  ordnance,
  props,
  weapons,
} from "@project/tables";

import { TERRAIN_SHADER } from "@project/shaders.gen";
import type { App } from "@takten/core";
import { NULL_ENTITY, Read, type EntityId } from "@takten/ecs";
import {
  Cutaway3D,
  Interior3D,
  Opening3D,
  Light3D,
  Model3D,
  Surface3D,
  Terrain3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { Render, surfaceHandle, type UniformWriter } from "@takten/render";
import {
  onInitialPresentation,
  presentationPartId,
  type SceneContext,
} from "@takten/scene/runtime";
import { Tables, type TablesApi } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import type { Models } from "../models";
import type { CanSee } from "../sight";
import { stationPart } from "./compound";
import { Pickup } from "./items";
import { Source } from "./layout";
import { RecoveryRight } from "./match";
import { storey, stationScale, type Valley } from "./valley";

export function catalog(tables: TablesApi) {
  const paths = new Map<string, string>();
  for (const row of [
    ...tables.all(ammo),
    ...tables.all(attachments),
    ...tables.all(backpacks),
    ...tables.all(evo),
    ...tables.all(healing),
    ...tables.all(helmets),
    ...tables.all(knockdown),
    ...tables.all(ordnance),
    ...tables.all(props),
    ...tables.all(weapons),
  ])
    if (row.model) paths.set(row.id, row.model);
  return paths;
}

export function scenery(app: App, context: SceneContext, models: Models, map: Valley) {
  const { world, node, model, assets } = models;
  const chunks = new Map<string, EntityId>();
  const paths = catalog(app.get(Tables));
  const handles = new Map([...paths].map(([id, path]) => [id, assets.byPath("model3d", path)]));
  const spruce = assets.asset("model3d", "spruce.voxel"),
    fir = assets.asset("model3d", "fir.voxel"),
    base = assets.asset("model3d", "spruce-far.voxel"),
    bush = assets.asset("model3d", "bush-cluster.voxel"),
    rock = assets.asset("model3d", "rock.voxel"),
    guardrail = assets.asset("model3d", "guardrail.voxel"),
    utilityPole = assets.asset("model3d", "utility-pole.voxel"),
    barricade = assets.asset("model3d", "barricade.voxel"),
    logs = assets.asset("model3d", "logs.voxel"),
    cliffSlab = assets.asset("model3d", "cliff-slab.voxel");
  function chunk(x: number, z: number) {
    const key = Math.floor(x / 32) + ":" + Math.floor(z / 32);
    let id = chunks.get(key);
    if (!id) {
      id = node({});
      chunks.set(key, id);
    }
    return id;
  }
  const stations = map.districts.map(({ x, y, z }) => {
    const far = model("station-far.voxel", {
      x,
      y,
      z,
      scaleX: stationScale,
      scaleZ: stationScale,
    });
    world.add(far, VisibilityRange3D, { chunk: chunk(x, z), near: 220, shadowFar: 65 });
    const roomW = 14.4 * stationScale;
    const roomD = 9.6 * stationScale;
    const rooms = [0, 1].map((floor) => {
      const room = node({
        x,
        y: y + storey * (floor + 0.5),
        z,
        scaleX: roomW,
        scaleY: storey,
        scaleZ: roomD,
      });
      world.add(room, Interior3D);
      for (const face of ["front", "back"] as const) {
        if (!floor)
          world.add(node({}), Opening3D, {
            from: room,
            face,
            width: 1.6 / 14.4,
            height: 2.4 / storey,
            v: -0.125,
          });
        for (const dx of [-4.8, 0, 4.8]) {
          if ((!floor && !dx) || (face === "back" && dx === 4.8)) continue;
          world.add(node({}), Opening3D, {
            from: room,
            face,
            u: dx / 14.4,
            width: 2.56 / 14.4,
            height: 1.36 / storey,
          });
        }
      }
      return room;
    });
    world.add(node({}), Opening3D, {
      from: rooms[0],
      to: rooms[1],
      face: "top",
      u: 1 / 3,
      width: 2.56 / 14.4,
      height: 6.4 / 9.6,
    });
    return rooms;
  });
  const scene = context.instance!;
  const render = app.get(Render);
  const terrainPending = new Set<EntityId>();
  const terrainWriters: UniformWriter<Record<string, never>>[] = [];
  const enqueueTerrain = (_: typeof world, id: EntityId) => {
    terrainPending.add(id);
  };
  context.onCleanup(world.observe(Terrain3D, { onAdd: enqueueTerrain }, { immediate: true }));
  context.onCleanup(() => {
    for (const writer of terrainWriters) writer.release();
    terrainWriters.length = 0;
  });
  // Scene bindings are published after their component writes. Resolve names
  // at the next presentation pass, including late and restored parts.
  const pending = new Set<EntityId>();
  const enqueue = (_: typeof world, id: EntityId) => {
    pending.add(id);
  };
  context.onCleanup(world.observe(Model3D, { onAdd: enqueue }, { immediate: true }));
  context.onCleanup(world.observe(Light3D, { onAdd: enqueue }, { immediate: true }));
  function bindParts() {
    if (terrainPending.size) {
      if (render.spatial.kind === "rendered") {
        const splat = assets.asset("texture", "terrain-splat.png");
        const handle = surfaceHandle(TERRAIN_SHADER);
        for (const id of terrainPending) {
          if (!world.isAlive(id) || !world.has(id, Terrain3D) || !world.has(id, Surface3D))
            continue;
          if (world.getField(id, Surface3D, "shader") === handle) continue;
          world.setField(id, Surface3D, "shader", handle);
          const writer = render.spatial.bindUniforms(
            { world: "presentation", entity: id },
            TERRAIN_SHADER,
          );
          writer.commit({ time: 0, map: splat, uniforms: {} });
          terrainWriters.push(writer);
        }
      }
      terrainPending.clear();
    }
    for (const id of pending) {
      if (!world.isAlive(id) || world.has(id, VisibilityRange3D)) continue;
      const key = presentationPartId(app, scene, id);
      if (!key) continue;
      const part = stationPart(key);
      const index = part ? map.districts.findIndex((s) => s.id === part.site) : -1;
      const site = map.districts[index];
      if (site && part) {
        const floor = key.includes("/light-") ? Number(key.slice(-1)) : part.floor;
        const zone = part.interior && floor < 2 ? stations[index]![floor] : NULL_ENTITY;
        const smallInterior =
          /\/(?:stores|bunk|freight|operations|stock)(?:-[a-z]+)*-mesh$/.test(key) ||
          /-\d-vent-mesh$/.test(key);
        world.add(id, VisibilityRange3D, {
          chunk: chunk(site.x, site.z),
          zone,
          far: smallInterior ? 85 : 220,
          shadowFar: 65,
        });
        if (floor && world.has(id, Model3D))
          world.add(id, Cutaway3D, {
            group: 1 << (index * 2 + floor - 1),
            mode: "clip",
            shadow: "keep",
          });
      } else if (world.has(id, Model3D)) {
        const x = world.getField(id, Transform3D, "x");
        const z = world.getField(id, Transform3D, "z");
        const src = world.getField(id, Model3D, "source");
        const tree = src === spruce || src === fir;
        const far =
          src === bush
            ? 120
            : src === rock ||
                src === guardrail ||
                src === utilityPole ||
                src === barricade ||
                src === logs
              ? 165
              : tree
                ? 360
                : src === cliffSlab
                  ? 300
                  : 0;
        world.add(id, VisibilityRange3D, {
          chunk: chunk(x, z),
          ...(far > 0 && { far }),
          shadowFar: 65,
          ...(tree && { base, minimumDistance: 95, deviation: 1.8, tolerance: 4, residence: 3 }),
        });
      }
    }
    pending.clear();
  }
  // Include the terrain shader and visibility ranges in the renderer's startup pass.
  onInitialPresentation(context, bindParts);
  const loose = app.world.query(Read(Pickup));
  const boxes = app.world.query(Read(RecoveryRight));
  const pool: EntityId[] = [];
  function drawPickups(canSee: CanSee, overview: boolean) {
    let count = 0;
    const place = (id: EntityId, source: number, offset: number) => {
      const { x, y, z } = app.world.get(id, Transform3D);
      if (!canSee(x, z, y + 0.45)) return;
      let display = pool[count];
      if (!display) {
        display = node({});
        world.add(display, Model3D);
        pool.push(display);
        world.add(display, VisibilityRange3D, { shadowFar: 45, far: 160 });
      }
      world.set(display, Model3D, { source, visible: true });
      world.set(display, Transform3D, { x: x + offset, y: y + 0.22, z });
      count++;
    };
    if (!overview) {
      loose.each((id, p) => {
        if (
          !p.quantity ||
          (p.source &&
            app.world.has(p.source, Source) &&
            app.world.getField(p.source, Source, "state") !== "open")
        )
          return;
        const handle = handles.get(p.item);
        if (handle) place(p.source || id, handle, p.slot * 0.48);
      });
      boxes.each((id) => place(id, handles.get("death-box")!, 0));
    }
    for (let i = count; i < pool.length; i++) world.setField(pool[i]!, Model3D, "visible", false);
  }
  return { bindParts, drawPickups };
}
