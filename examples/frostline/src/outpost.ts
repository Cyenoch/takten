import { CRUST_SHADER } from "@project/shaders.gen";
import type { App } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { Billboard3D, Light3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { detCos, detSin } from "@takten/math";
import { Collider3D, createOverlapBuffer3D, Physics3D } from "@takten/physics3d";
import { Render } from "@takten/render";
import { sourceOfPresentation, type SceneContext } from "@takten/scene/runtime";
import { Transform3D } from "@takten/transform";
import { Cover3D, flat, yaw, saturate, type Models } from "./models";
import { foregroundLayer } from "./layers";
import type { CanSee } from "./sight";
import { foreshortening, mapSize, pitch, Supply, type Item } from "./state";

export type Cover = {
  x: number;
  z: number;
  hx: number;
  hz: number;
  height: number;
  type: string;
};

export function canopyHeight(part: Cover) {
  if (part.type === "relay") return 7.3;
  if (part.type === "lodge") return 4.8;
  return part.height;
}

const projection = detCos(pitch) / foreshortening;
const apron = 8;

export function outpost(app: App, context: SceneContext, view: Models) {
  const { node, model, decal, billboard, world, assets } = view;
  const physics = app.get(Physics3D);
  const span = mapSize + 48;
  const snow = node({ ...flat, scaleX: span, scaleY: span });
  world.add(snow, Primitive3D, { kind: "plane", receiveShadow: true });
  world.add(snow, Surface3D, {
    texture: assets.asset("texture", "snow.jpg"),
    color: 0xb5ccef,
    roughness: 0.96,
  });
  const { spatial } = app.get(Render);
  if (spatial.kind === "rendered") {
    const crust = node({ ...flat, y: 0.003, scaleX: span, scaleY: span });
    world.add(crust, Primitive3D, { kind: "plane" });
    spatial.setMaterial(world, crust, CRUST_SHADER, { time: 0, uniforms: { span } });
  }
  // Repeat the close-up paint at full resolution instead of enlarging the valley texture.
  for (const [x, z, diameter] of [
    [0, 31, 16.5],
    [-111, -89, 18],
    [113, 84, 18],
  ] as const) {
    const span = (diameter * 320) / 292;
    const paint = node({ ...flat, x, z, y: 0.008, scaleX: span, scaleY: span });
    world.add(paint, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(paint, Surface3D, {
      texture: assets.asset("texture", "landing.png"),
      color: 0xe2ebff,
      alphaMode: "blend",
      roughness: 1,
    });
  }
  const lamps = Array.from({ length: 3 }, () => {
    const id = node({ y: 4.32 });
    world.add(id, Light3D, { kind: "point", color: 0xffa44e, intensity: 0, range: 11.5 });
    const glow = billboard("glow.png", { y: 5 }, 4, 3.6, 0xffb852, 0.84);
    world.setField(glow, Billboard3D, "visible", false);
    return { id, glow };
  });
  const loot = app.world.query(Read(Supply), Read(Transform3D));
  const items = {
    medic: { file: "medic.voxel", color: 0x67ff9a, scale: 0.78 },
    plate: { file: "armor.voxel", color: 0x59efff, scale: 0.78 },
    grenade: { file: "grenade.voxel", color: 0xffb73a, scale: 1.65 },
  } as const;
  function itemNodes(kind: Item) {
    const { file, color, scale } = items[kind];
    const body = model(file, { scaleX: scale, scaleY: scale, scaleZ: scale });
    const halo = decal("glow.png", { y: 0.035, scaleX: 2.15, scaleY: 2.15 }, color, 0.74);
    const mark = decal("pulse.png", { y: 0.04, scaleX: 1.53, scaleY: 1.53 }, color, 0.82);
    return { body, halo, mark };
  }
  const supplies: Record<Item, ReturnType<typeof itemNodes>[]> = {
    medic: [],
    plate: [],
    grenade: [],
  };
  const counts = { medic: 0, plate: 0, grenade: 0 };
  const props = world.query(Read(Cover3D));
  const placements = new Map<EntityId, { id: EntityId; type: string }>();
  let changed = true;
  const invalidate = () => {
    changed = true;
  };
  context.onCleanup(world.onAdd(Cover3D, invalidate));
  context.onCleanup(world.onRemove(Cover3D, invalidate));
  const cover: Cover[] = [];
  const lights: Cover[] = [];
  const active = new Set<EntityId>();
  const foreground: (Cover & { id: EntityId; alpha: number })[] = [];
  const dish = model("dish.voxel", { y: 3.84 });
  world.setField(dish, Model3D, "layer", foregroundLayer);
  const beacon = billboard("glow.png", { y: 3.52, z: 0.4 }, 1.5, 1.5, 0xff3018, 1, dish);
  world.setField(beacon, Billboard3D, "layer", foregroundLayer);
  let lastBeaconAlpha = 1;
  let lastX = Infinity,
    lastZ = Infinity,
    lastWidth = 0,
    lastHeight = 0;
  const regionShape = { shape: "box" as const, hx: 0, hy: 1, hz: 0 };
  const regionPose = { x: 0, y: 1.1, z: 0 };
  const coverFilter = { layers: 1 } as const;
  let regionHits = createOverlapBuffer3D(64);
  const region = new Set<EntityId>();

  function refresh(x: number, z: number, width: number, height: number) {
    if (physics.stepIndex === undefined) return;
    if (changed) {
      placements.clear();
      active.clear();
      props.each((id, { kind }) => {
        const binding = sourceOfPresentation(app, id);
        if (!binding) return;
        placements.set(binding.source, { id, type: kind });
        if (kind !== "tail") active.add(binding.source);
      });
      lastX = Infinity;
      changed = false;
    }
    if (
      Math.abs(x - lastX) < 4 &&
      Math.abs(z - lastZ) < 4 &&
      width === lastWidth &&
      height === lastHeight
    )
      return;
    lastX = x;
    lastZ = z;
    lastWidth = width;
    lastHeight = height;
    const radius = 0.5 * Math.sqrt(width ** 2 + (height / foreshortening) ** 2) + apron;
    regionShape.hx = radius;
    regionShape.hz = radius;
    regionPose.x = x;
    regionPose.z = z;
    if (physics.overlapInto(regionShape, regionPose, regionHits, coverFilter) === "overflow") {
      regionHits = createOverlapBuffer3D(regionHits.required);
      physics.overlapInto(regionShape, regionPose, regionHits, coverFilter);
    }
    region.clear();
    for (let i = 0; i < regionHits.count; i++) region.add(regionHits.colliders[i]! as EntityId);
    for (const source of active) {
      const { id } = placements.get(source)!;
      if (region.has(source)) continue;
      world.setField(id, Model3D, "visible", false);
      if (world.has(id, Surface3D)) world.remove(id, Surface3D);
      active.delete(source);
    }
    cover.length = lights.length = foreground.length = 0;
    let relayVisible = false;
    for (const source of region) {
      const placement = placements.get(source);
      if (!placement) continue;
      const { type, id } = placement;
      const positionX = app.world.getField(source, Transform3D, "x");
      const positionZ = app.world.getField(source, Transform3D, "z");
      const part = app.world.read(source, Collider3D, (box) => {
        const round = box.shape === "cylinder";
        return {
          x: positionX,
          z: positionZ,
          hx: round ? box.radius : box.hx,
          hz: round ? box.radius : box.hz,
          height: 2 * (round ? box.halfHeight : box.hy),
          type,
        };
      });
      cover.push(part);
      if (type === "tail") continue;
      if (type === "relay") {
        world.set(dish, Transform3D, { x: part.x, z: part.z });
        relayVisible = true;
      }
      if (type === "light") lights.push(part);
      const tree = type === "tree";
      const offset = world.getField(id, Transform3D, "x");
      const tall = part.height > 1.55;
      if (!active.has(source)) {
        world.setField(id, Model3D, "visible", true);
        active.add(source);
      }
      // Only tall structures (> 1.55m) occlude the player and participate in roof fading.
      if (tall) {
        const canopy = tree ? part.height * 0.25 : type === "light" ? 1 : part.hx + offset;
        foreground.push({
          ...part,
          x: part.x + offset,
          hx: canopy,
          hz: tree ? canopy : part.hz,
          id,
          alpha: world.has(id, Surface3D) ? world.getField(id, Surface3D, "opacity") : -1,
        });
      }
    }
    world.setField(dish, Model3D, "visible", relayVisible);
    world.setField(beacon, Billboard3D, "visible", relayVisible);
  }

  const nearest: (Cover | undefined)[] = [undefined, undefined, undefined];
  const nearestDist = [Infinity, Infinity, Infinity];

  function draw(
    x: number,
    z: number,
    width: number,
    height: number,
    time: number,
    c: number,
    s: number,
    canSee: CanSee,
  ) {
    refresh(x, z, width, height);
    nearest[0] = nearest[1] = nearest[2] = undefined;
    nearestDist[0] = nearestDist[1] = nearestDist[2] = Infinity;
    for (const light of lights) {
      const d = (light.x - x) ** 2 + (light.z - z) ** 2;
      if (d < nearestDist[0]!) {
        nearest[2] = nearest[1];
        nearestDist[2] = nearestDist[1]!;
        nearest[1] = nearest[0];
        nearestDist[1] = nearestDist[0]!;
        nearest[0] = light;
        nearestDist[0] = d;
      } else if (d < nearestDist[1]!) {
        nearest[2] = nearest[1];
        nearestDist[2] = nearestDist[1]!;
        nearest[1] = light;
        nearestDist[1] = d;
      } else if (d < nearestDist[2]!) {
        nearest[2] = light;
        nearestDist[2] = d;
      }
    }
    const maxLampDist2 = (Math.max(width, height) / 2 + 9) ** 2;
    lamps.forEach(({ id, glow }, i) => {
      const light = nearest[i];
      const dist2 = nearestDist[i]!;
      const on = light !== undefined && dist2 < maxLampDist2;
      world.setField(id, Light3D, "intensity", on ? 36 + detCos(time * 8 + i) * 1.35 : 0);
      if (!on) {
        world.setField(glow, Billboard3D, "visible", false);
        return;
      }
      world.set(id, Transform3D, { x: light.x, z: light.z });
      world.set(glow, Transform3D, { x: light.x - s * 0.52, y: 5, z: light.z + c * 0.52 });
      world.setField(
        glow,
        Billboard3D,
        "visible",
        Math.abs((light.x - x) * c + (light.z - z) * s) > 1.45 ||
          (light.z - z) * c - (light.x - x) * s < 0 ||
          dist2 > 25,
      );
    });
    // A foreground roof becomes a translucent outline of the same volume.
    // Keep the silhouette, light source and physical obstruction at full size.
    for (const part of foreground) {
      const xDist = part.x - x,
        zDist = part.z - z;
      const dx = Math.abs(c * xDist + s * zDist);
      const depth = c * zDist - s * xDist;
      const halfWidth = part.hx * Math.abs(c) + part.hz * Math.abs(s);
      const halfDepth = part.hz * Math.abs(c) + part.hx * Math.abs(s);
      const top = canopyHeight(part);
      const reach = top * projection;
      const clearance = Math.min(
        halfWidth + 0.76 - dx,
        depth,
        reach + halfDepth - depth,
        part.hx + 0.76 + (Math.abs(s) * reach) / 2 - Math.abs(xDist + (s * reach) / 2),
        part.hz + 0.76 + (Math.abs(c) * reach) / 2 - Math.abs(zDist - (c * reach) / 2),
      );
      const covered = clearance > 0;
      if (covered) {
        const alpha = Math.round((0.72 - 0.59 * saturate(clearance / 0.67)) * 16) / 16;
        if (part.alpha < 0) {
          world.add(part.id, Surface3D, {
            slot: "Surface",
            alphaMode: "blend",
            color: 0x96b4ce,
            opacity: alpha,
          });
          part.alpha = alpha;
        } else if (part.alpha !== alpha) {
          world.setField(part.id, Surface3D, "opacity", alpha);
          part.alpha = alpha;
        }
      } else if (part.alpha >= 0) {
        world.remove(part.id, Surface3D);
        part.alpha = -1;
      }
      if (part.type === "relay") {
        world.setField(dish, Model3D, "visible", !covered);
        world.setField(beacon, Billboard3D, "visible", !covered);
      }
    }
    const used = { medic: 0, plate: 0, grenade: 0 };
    loot.each((source, { kind }, at) => {
      if (!canSee(at.x, at.z, 0.36)) return;
      const index = used[kind]++;
      const nodes = (supplies[kind][index] ??= itemNodes(kind));
      const { body, halo, mark } = nodes;
      if (index >= counts[kind]) {
        world.setField(body, Model3D, "visible", true);
        world.setField(halo, Primitive3D, "visible", true);
        world.setField(mark, Primitive3D, "visible", true);
      }
      const position = { x: at.x, z: at.z };
      world.set(halo, Transform3D, position);
      world.set(mark, Transform3D, position);
      world.set(body, Transform3D, {
        ...position,
        y: 0.12 + 0.056 * detSin(time * 3.1 + source),
        ...yaw(0.41 + 0.13 * detSin(time * 2.24)),
      });
    });
    for (const kind of ["grenade", "medic", "plate"] as const) {
      for (let n = used[kind]; n < counts[kind]; n++) {
        const { body, halo, mark } = supplies[kind][n]!;
        world.setField(body, Model3D, "visible", false);
        world.setField(halo, Primitive3D, "visible", false);
        world.setField(mark, Primitive3D, "visible", false);
      }
      counts[kind] = used[kind];
    }
    world.set(dish, Transform3D, yaw(0.75 * detSin(time * 0.31)));
    const beaconAlpha = Math.round((0.3 + 0.7 * Math.max(0, detSin(time * 5))) * 16) / 16;
    if (beaconAlpha !== lastBeaconAlpha) {
      lastBeaconAlpha = beaconAlpha;
      world.setField(beacon, Surface3D, "opacity", beaconAlpha);
    }
  }
  return { cover, foreground, draw };
}
