import { MODEL_SELECTOR_BYTES } from "@takten/assets";
import type { App } from "@takten/core";
import {
  defineComponent,
  f32,
  Read,
  shortString,
  type ComponentSnapshot,
  type EntityId,
  type World,
} from "@takten/ecs";
import { detExp } from "@takten/math";
import { trackRenderTimeline, worldOfCamera, type View3D } from "@takten/render";
import { currentSceneContext, presentationRevision } from "@takten/scene/runtime";
import { smoothstep } from "@takten/tween";
import { sampleDrawable3D } from "./pose";
import type { WindField3D } from "./weather";

/** Animate plants in one material slot of a displayed model. Distances are in metres. */
export const Foliage3D = defineComponent(
  "Foliage3D",
  {
    /** Original glTF material name. Empty applies to the entire model. */
    slot: shortString(MODEL_SELECTOR_BYTES),
    /** Local ground of a single plant. Merged plants can carry _TAKTEN_FOLIAGE heights. */
    rootY: f32(),
    /** Local height at which a leaf responds fully to the field. */
    height: f32(1),
    /** Maximum lateral displacement by wind and contact, respectively. */
    sway: f32(0.12),
    bend: f32(0.28),
    /** Rigid sample in the base color atlas. Negative U disables the pin. */
    solidU: f32(-1),
    solidV: f32(),
    /** Camera distance at which short ground cover begins to recede. */
    fadeStart: f32(),
    /** Zero keeps all detail. */
    fadeEnd: f32(),
  },
  { storage: "sparse", capacity: 1024 },
);

/** Displace nearby plants away from this actor's displayed position. */
export const FoliageBender3D = defineComponent("FoliageBender3D", {
  /** Radius on the XZ plane. */
  radius: f32(0.65),
  /** Maximum fraction of the material's contact bend. */
  strength: f32(1),
});

export interface FoliageProfile3D {
  readonly key: string;
  readonly slot: string;
  readonly motion: Float32Array;
  readonly mask: Float32Array;
  readonly padding: number;
}

export function foliageProfile3D(
  data: ComponentSnapshot<typeof Foliage3D.schema>,
  previous?: FoliageProfile3D,
): FoliageProfile3D {
  const { rootY, height, sway, bend, solidU, solidV, fadeStart, fadeEnd } = data;
  if (
    previous &&
    previous.slot === data.slot &&
    previous.motion[0] === rootY &&
    previous.motion[1] === Math.fround(1 / height) &&
    previous.motion[2] === sway &&
    previous.motion[3] === bend &&
    previous.mask[0] === solidU &&
    previous.mask[1] === solidV &&
    previous.mask[2] === fadeStart &&
    previous.mask[3] === fadeEnd
  )
    return previous;
  if (!(
    height > 0 &&
    sway >= 0 &&
    bend >= 0 &&
    fadeStart >= 0 &&
    (fadeEnd === 0 || fadeEnd > fadeStart)
  ))
    throw new Error(
      "[graphics3D] invalid Foliage3D height, sway, bend or fade range on slot " + data.slot,
    );
  const extent = sway + bend;
  return {
    key: [rootY, height, sway, bend, solidU, solidV, fadeStart, fadeEnd, data.slot].join("/"),
    slot: data.slot,
    motion: new Float32Array([rootY, 1 / height, sway, bend]),
    mask: new Float32Array([solidU, solidV, fadeStart, fadeEnd]),
    padding: Math.SQRT2 * Math.max(extent, fadeEnd ? height : 0),
  };
}

/** Positive bands reach full detail before the coarse model exceeds either bound. */
export function detailBlend3D(
  {
    transition,
    minimumDistance,
    tolerance,
  }: { transition: number; minimumDistance: number; tolerance: number },
  distance: number,
  pixels: number,
) {
  if (distance === 0) return 1;
  const demand = Math.max(pixels / tolerance, minimumDistance ? 2 - distance / minimumDistance : 0);
  return smoothstep(1 - transition, 1, demand);
}

const size = 256;
const span = 48;
const density = size / span;
let revision = 0;
interface Contact {
  x: number;
  z: number;
}

/** Keep the rolling field sparse until a contact reaches a visible texel. */
class BendMap {
  private readonly cells = new Map<number, Contact>();
  private pixels?: Uint8Array;
  private left = 0;
  private top = 0;
  private time = -Infinity;
  private version = 0;

  private splat(x: number, z: number, radius: number, strength: number) {
    const cx = x * density - this.left - 0.5;
    const cz = z * density - this.top - 0.5;
    const r = radius * density;
    const lastX = Math.min(size - 1, Math.floor(cx + r));
    const lastZ = Math.min(size - 1, Math.floor(cz + r));
    for (let row = Math.max(0, Math.ceil(cz - r)); row <= lastZ; row++) {
      for (let column = Math.max(0, Math.ceil(cx - r)); column <= lastX; column++) {
        const dx = column - cx;
        const dz = row - cz;
        const distance = Math.sqrt(dx * dx + dz * dz);
        if (distance >= r || distance === 0) continue;
        const magnitude = strength * (1 - smoothstep(0, r, distance));
        if (magnitude < 0.5 / 127) continue;
        const index = row * size + column;
        const current = this.cells.get(index);
        if (current && current.x * current.x + current.z * current.z >= magnitude * magnitude)
          continue;
        const value = current ?? { x: 0, z: 0 };
        value.x = (dx * magnitude) / distance;
        value.z = (dz * magnitude) / distance;
        if (!current) this.cells.set(index, value);
      }
    }
  }

  update(view: View3D, field: Field, world: World, alpha: number) {
    const { wind, actors, groundY } = field;
    const { pose, projection } = view;
    // Tilted and orthographic cameras can place the whole visible ground outside the eye's XZ cell.
    const depth = pose.m12 !== 0 ? (pose.m13 - groundY) / pose.m12 : 0;
    const aim = depth > 0 && depth <= projection.far ? depth : 0;
    const left = Math.round((pose.m03 - pose.m02 * aim) * density) - size / 2;
    const top = Math.round((pose.m23 - pose.m22 * aim) * density) - size / 2;
    const dx = this.left - left;
    const dz = this.top - top;
    const elapsed = wind.time - this.time;
    // After 1.2 seconds even a full bend rounds to neutral in RG8. A seek can span days.
    const decay = elapsed < 0 || elapsed >= 1.2 ? 0 : detExp(-5 * elapsed);
    const shifted = dx !== 0 || dz !== 0;
    const moved = shifted && this.cells.size ? new Map<number, Contact>() : undefined;
    let changed = false;
    for (const [index, value] of this.cells) {
      const x = (index % size) + dx;
      const z = Math.floor(index / size) + dz;
      value.x *= decay;
      value.z *= decay;
      const gone =
        x < 0 ||
        x >= size ||
        z < 0 ||
        z >= size ||
        Math.max(Math.abs(value.x), Math.abs(value.z)) < 0.5 / 127;
      if (shifted || gone) {
        const pixels = this.pixels!;
        if (pixels[2 * index] !== 128 || pixels[2 * index + 1] !== 128) changed = true;
        pixels[2 * index] = pixels[2 * index + 1] = 128;
        this.cells.delete(index);
        if (!gone) moved!.set(z * size + x, value);
      }
    }
    if (moved) for (const [index, value] of moved) this.cells.set(index, value);
    this.left = left;
    this.top = top;
    this.time = wind.time;
    actors.each((id, actor) => {
      if (!(
        actor.radius > 0 &&
        Number.isFinite(actor.radius) &&
        actor.strength >= 0 &&
        actor.strength <= 1
      ))
        throw new Error("[graphics3D] invalid FoliageBender3D radius or strength on entity " + id);
      if (!actor.strength) return;
      const pose = sampleDrawable3D(world, id, alpha);
      if (pose) this.splat(pose.m03, pose.m23, actor.radius, actor.strength);
    });
    let minX = size,
      minZ = size,
      maxX = -1,
      maxZ = -1;
    if (this.cells.size > 0) {
      const pixels = (this.pixels ??= new Uint8Array(size * size * 2).fill(128));
      for (const [index, value] of this.cells) {
        const x = 128 + Math.round(127 * value.x);
        const z = 128 + Math.round(127 * value.z);
        if (x !== 128 || z !== 128) {
          const col = index % size;
          const row = Math.floor(index / size);
          minX = Math.min(minX, col);
          minZ = Math.min(minZ, row);
          maxX = Math.max(maxX, col);
          maxZ = Math.max(maxZ, row);
        }
        if (pixels[2 * index] === x && pixels[2 * index + 1] === z) continue;
        pixels[2 * index] = x;
        pixels[2 * index + 1] = z;
        changed = true;
      }
    }
    if (changed) this.version = ++revision;
    return {
      wind: new Float32Array([wind.directionX, wind.directionZ, wind.speed + wind.gust, wind.time]),
      originX: left / density,
      originZ: top / density,
      bend: maxX >= 0 ? this.pixels : undefined,
      bounds:
        maxX >= 0
          ? {
              minX: (left + minX - 0.5) / density,
              minZ: (top + minZ - 0.5) / density,
              maxX: (left + maxX + 1.5) / density,
              maxZ: (top + maxZ + 1.5) / density,
              // Include a neutral texel for bilinear samples at either edge of a partial upload.
              firstRow: Math.max(0, minZ - 1),
              endRow: Math.min(size, maxZ + 2),
            }
          : undefined,
      revision: this.version,
    };
  }
}

const benders = (world: World) => world.query(Read(FoliageBender3D));
interface Field {
  readonly current: () => boolean;
  readonly actors: ReturnType<typeof benders>;
  readonly cameras: Map<World, Map<EntityId, Map<number, BendMap>>>;
  wind: WindField3D;
  groundY: number;
}
const fields = new WeakMap<App, Field>();

/** Center contact on the ground under the center ray. Passing undefined clears contact history. */
export function setFoliageWind3D(app: App, wind: WindField3D | undefined, groundY = 0) {
  if (!wind) {
    fields.delete(app);
    return;
  }
  const prior = fields.get(app);
  if (prior?.current()) {
    prior.wind = wind;
    prior.groundY = groundY;
    return;
  }
  const scene = currentSceneContext(app);
  const revision = presentationRevision(app);
  const timeline = trackRenderTimeline(app);
  const world = app.hasPresentation ? app.presentation : app.world;
  fields.set(app, {
    current: () =>
      timeline() && scene === currentSceneContext(app) && revision === presentationRevision(app),
    actors: benders(world),
    cameras: new Map(),
    wind,
    groundY,
  });
}

/** Each view consumes the same wind time and its own world-aligned signed field. */
export function sampleFoliage3D(app: App, view: View3D, alpha: number) {
  const field = fields.get(app);
  if (!field?.current()) return;
  const world = app.hasPresentation ? app.presentation : app.world;
  const owner = worldOfCamera(view, app.world);
  let cameras = field.cameras.get(owner);
  if (!cameras) field.cameras.set(owner, (cameras = new Map()));
  for (const id of cameras.keys()) if (id && !owner.isAlive(id)) cameras.delete(id);
  let seats = cameras.get(view.camera);
  if (!seats) cameras.set(view.camera, (seats = new Map()));
  const seat = view.seat ?? 0;
  let map = seats.get(seat);
  if (!map) seats.set(seat, (map = new BendMap()));
  return map.update(view, field, world, alpha);
}

export type FoliageSample3D = NonNullable<ReturnType<typeof sampleFoliage3D>>;
