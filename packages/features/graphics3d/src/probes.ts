import { MODEL_SELECTOR_BYTES } from "@takten/assets";
import type { App } from "@takten/core";
import {
  bool,
  defineComponent,
  f32,
  i32,
  Read,
  shortString,
  u8,
  utf8ByteLength,
  type EntityId,
  type World,
} from "@takten/ecs";
import { affine3D, type Affine3D, type Vec3 } from "@takten/math";
import {
  projectionSpan3D,
  Render,
  showsLayer,
  trackRenderTimeline,
  type QualityTier,
  type SpatialLightingCapture,
  type SpatialReceiverReference,
  type View3D,
} from "@takten/render";
import { currentSceneContext, presentationRevision } from "@takten/scene/runtime";
import { sampleTransform3D } from "@takten/transform";
import { readLightProbeData, sampleLightProbe3D, type LightProbeData3D } from "./probesData";
import { extent, volumeGap, volumeInverse } from "./volumeFrustum";

export type { LightProbeData3D } from "./probesData";

/** A baked indirect diffuse field centered on the displayed Transform3D. */
export const LightProbeVolume3D = defineComponent(
  "LightProbeVolume3D",
  {
    /** Name of a local-space bake installed by graphics3D or replaceLightProbeSource. */
    source: shortString(MODEL_SELECTOR_BYTES),
    /** Index in the project's render layers. */
    layer: u8(0),
    /** Higher priorities win where volumes overlap. */
    priority: i32(0),
    /** Scale of reflected irradiance. Zero disables the contribution. */
    intensity: f32(1),
    /** Withdraw a changing region until its bake matches the visible geometry again. */
    enabled: bool(true),
  },
  { storage: "sparse", capacity: 1024 },
);

type Source = LightProbeData3D | symbol;
const bindVolumes = (world: World) => world.query(Read(LightProbeVolume3D));
const sources = new WeakMap<
  App,
  {
    entries: Map<string, Source>;
    world: World;
    query: ReturnType<typeof bindVolumes> | undefined;
  }
>();

/** Edit scenes merge both domains into the main World, even when Play has a separate one. */
export function probeWorld3D(app: App) {
  return app.hasPresentation && !app.isEditorPreview ? app.presentation : app.world;
}

export function registerLightProbes(app: App, initial?: Readonly<Record<string, Uint8Array>>) {
  const entries = new Map<string, Source>();
  const world = probeWorld3D(app);
  const components = world === app.world ? app.components : app.presentationComponents;
  const query = components.has(LightProbeVolume3D.name) ? bindVolumes(world) : undefined;
  sources.set(app, { entries, world, query });
  app.onDispose(() => {
    entries.clear();
    sources.delete(app);
  });
  if (initial) {
    for (const [name, bytes] of Object.entries(initial)) replaceLightProbeSource(app, name, bytes);
  }
}

export function validProbeName(name: string): boolean {
  return (
    !!name.trim() && utf8ByteLength(name) <= MODEL_SELECTOR_BYTES && !/[\ud800-\udfff]/u.test(name)
  );
}

function registry(app: App, name: string) {
  const entries = sources.get(app)?.entries;
  if (!entries) throw new Error("[graphics3D] register graphics3D before loading " + name);
  if (!validProbeName(name))
    throw new Error(
      "[graphics3D] expected a light probe name of 1–" + MODEL_SELECTOR_BYTES + " UTF-8 bytes",
    );
  return entries;
}

/** Missing and in-flight bakes both leave the receiver's ordinary lighting intact. */
export function tryLightProbeSource(app: App, name: string): LightProbeData3D | undefined {
  const entry = sources.get(app)?.entries.get(name);
  return typeof entry === "symbol" ? undefined : entry;
}

/** Withdraw the old field immediately, even if the replacement cannot be decoded. */
export function replaceLightProbeSource(
  app: App,
  name: string,
  bytes: Uint8Array | undefined,
): void {
  const entries = registry(app, name);
  entries.delete(name);
  if (bytes !== undefined) entries.set(name, readLightProbeData(bytes, name));
}

/** Only the current request in the same scene visit, presentation and timeline can publish once. */
export function beginLightProbeLoad(app: App, name: string): (bytes: Uint8Array) => boolean {
  const entries = registry(app, name);
  const request = Symbol(name);
  const current = trackRenderTimeline(app);
  const scene = currentSceneContext(app);
  const revision = presentationRevision(app);
  entries.set(name, request);
  return (bytes) => {
    if (entries.get(name) !== request) return false;
    entries.delete(name);
    if (!current() || scene !== currentSceneContext(app) || revision !== presentationRevision(app))
      return false;
    entries.set(name, readLightProbeData(bytes, name));
    return true;
  };
}

/** Per-view limit shared by the browser and native layouts. */
export const lightProbeLimits = { low: 2, medium: 4, high: 8 } as const;

export interface LightProbePlacement3D {
  id: EntityId;
  source: string;
  data: LightProbeData3D;
  matrix: Affine3D;
  inverse: Affine3D;
  intensity: number;
  priority: number;
  distanceSquared: number;
}

function localNormal(m: Readonly<Affine3D>, { x, y, z }: Readonly<Vec3>) {
  return {
    x: m.m00 * x + m.m10 * y + m.m20 * z,
    y: m.m01 * x + m.m11 * y + m.m21 * z,
    z: m.m02 * x + m.m12 * y + m.m22 * z,
  };
}

function project(m: Readonly<Affine3D>, x: number, y: number, z: number) {
  return {
    x: m.m00 * x + m.m01 * y + m.m02 * z,
    y: m.m10 * x + m.m11 * y + m.m12 * z,
    z: m.m20 * x + m.m21 * y + m.m22 * z,
  };
}

/** Inspect the first containing volume at a world-space receiver. A depth readback
 * can supply the world-space half interval along the camera ray. */
export function probeReference(
  volumes: readonly LightProbePlacement3D[],
  point: Readonly<Vec3>,
  normal: Readonly<Vec3>,
  skipped?: "material" | "limit",
  geometricNormal: Readonly<Vec3> = normal,
  depthError?: Readonly<Vec3>,
): SpatialReceiverReference["probe"] {
  for (const { data, inverse, matrix: m, intensity, id } of volumes) {
    // Cancel the shared world translation before projecting onto the inverse basis.
    const local = project(inverse, point.x - m.m03, point.y - m.m13, point.z - m.m23);
    const { size } = data;
    if (
      Math.abs(local.x) > size.x / 2 ||
      Math.abs(local.y) > size.y / 2 ||
      Math.abs(local.z) > size.z / 2
    )
      continue;
    const { irradiance, weights } = sampleLightProbe3D(
      data,
      local,
      localNormal(m, normal),
      localNormal(m, geometricNormal),
      depthError && project(inverse, depthError.x, depthError.y, depthError.z),
    );
    return {
      entity: id,
      weights,
      skipped,
      irradiance: [irradiance.x * intensity, irradiance.y * intensity, irradiance.z * intensity],
    };
  }
  return undefined;
}

function distanceSquared(eye: Readonly<Affine3D>, m: Affine3D, size: Readonly<Vec3>) {
  const x = Math.max(0, Math.abs(eye.m03 - m.m03) - extent(m, size, 1, 0, 0));
  const y = Math.max(0, Math.abs(eye.m13 - m.m13) - extent(m, size, 0, 1, 0));
  const z = Math.max(0, Math.abs(eye.m23 - m.m23) - extent(m, size, 0, 0, 1));
  return x * x + y * y + z * z;
}

function report(
  capture: SpatialLightingCapture,
  volume: Pick<LightProbePlacement3D, "id" | "source" | "data" | "intensity">,
  decision: "admitted" | "budget",
) {
  const { resolution, validCount } = volume.data;
  capture.probe({
    entity: volume.id,
    source: volume.source,
    decision,
    validCount,
    count: resolution.x * resolution.y * resolution.z,
    intensity: volume.intensity,
  });
}

/** Frame-local selection. Each camera owns its list; only immutable source data is shared. */
export class LightProbeView3D {
  private readonly toView = affine3D.identity();
  private readonly scratch = affine3D.identity();
  private readonly pose = affine3D.identity();
  private readonly selected: LightProbePlacement3D[] = [];
  readonly volumes: readonly LightProbePlacement3D[] = this.selected;
  enabled = false;
  missing = 0;
  culled = 0;
  omitted = 0;

  /** Drop the last camera's source references when spatial views are held or retired. */
  clear(): void {
    this.selected.length = 0;
    this.enabled = false;
    this.missing = this.culled = this.omitted = 0;
  }

  collect(
    app: App,
    view: View3D,
    alpha: number,
    quality: QualityTier,
    capture?: SpatialLightingCapture,
  ) {
    const source = sources.get(app);
    const query = source?.query;
    const count = query?.count() ?? 0;
    if (!query || !count) return this.clear();
    this.enabled = true;
    this.missing = this.culled = this.omitted = 0;
    const { world } = source;
    const domain = world === app.world ? undefined : "presentation";
    const render = app.tryGet(Render);
    const limit = lightProbeLimits[quality];
    const [volume] = query.cursors;
    const halfHeight = projectionSpan3D(view.projection, 1) / 2;
    affine3D.invert(this.toView, view.pose);
    let used = 0;
    for (let i = 0; i < count; i++) {
      const id = query.seek(i);
      const intensity = volume.intensity;
      if (!Number.isFinite(intensity) || intensity < 0)
        throw new Error("[graphics3D] entity " + id + " invalid LightProbeVolume3D.intensity");
      if (!volume.enabled || !intensity || render?.isEntityVisible?.(id, domain) === false) {
        capture?.probe({ entity: id, source: volume.source, intensity, decision: "disabled" });
        continue;
      }
      if (!showsLayer(view, volume.layer)) {
        capture?.probe({ entity: id, source: volume.source, intensity, decision: "layer" });
        continue;
      }
      const source = volume.source;
      const data = tryLightProbeSource(app, source);
      if (!data) {
        this.missing++;
        capture?.probe({ entity: id, source, intensity, decision: "missing" });
        continue;
      }
      const matrix = sampleTransform3D(world, id, alpha, this.pose);
      const box = affine3D.multiply(this.scratch, this.toView, matrix);
      if (volumeGap(view, box, data.size, halfHeight) > 0) {
        this.culled++;
        capture?.probe({ entity: id, source, intensity, decision: "frustum" });
        continue;
      }
      // An animated scale can pass through zero, including on an ancestor.
      const inverse = volumeInverse(this.scratch, matrix);
      if (!inverse) {
        capture?.probe({ entity: id, source, intensity, decision: "degenerate" });
        continue;
      }
      const priority = volume.priority;
      const distance = distanceSquared(view.pose, matrix, data.size);
      let at = used;
      while (at > 0) {
        const before = this.selected[at - 1]!;
        if (
          (before.priority - priority || distance - before.distanceSquared || id - before.id) >= 0
        )
          break;
        at--;
      }
      if (used === limit) {
        this.omitted++;
        if (at === limit) {
          if (capture) report(capture, { id, source, data, intensity }, "budget");
          continue;
        }
        if (capture) report(capture, this.selected[used - 1]!, "budget");
      } else used++;
      // Reuse the last slot, evicting only after the incoming box wins selection.
      const slot = this.selected[used - 1] ?? {
        matrix: affine3D.identity(),
        inverse: affine3D.identity(),
        id,
        data,
        source,
        priority,
        intensity,
        distanceSquared: distance,
      };
      for (let j = used - 1; j > at; j--) this.selected[j] = this.selected[j - 1]!;
      slot.id = id;
      slot.data = data;
      slot.source = source;
      slot.intensity = intensity;
      slot.priority = priority;
      slot.distanceSquared = distance;
      Object.assign(slot.matrix, matrix);
      Object.assign(slot.inverse, inverse);
      this.selected[at] = slot;
    }
    this.selected.length = used;
    if (capture) for (const volume of this.selected) report(capture, volume, "admitted");
  }
}
