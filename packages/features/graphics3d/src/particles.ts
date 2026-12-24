import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import {
  Render,
  blendModes,
  sampleSpatialMaterial,
  trackRenderTimeline,
  type SurfaceProgram,
  type BlendOptions,
  type SpatialMaterialValues,
} from "@takten/render";
import { Transform3D, transform3DRevision } from "@takten/transform";
import { sampleDrawable3D, sampleSocket3D } from "./pose";

/** The read-only part of a particle program view used by spatial outputs. */
export interface ParticleRows3D {
  readonly emitter?: string;
  readonly priority?: "impact" | "secondary" | "ambient";
  readonly count: number;
  worldPosition(row: number): Readonly<Vec3>;
  value(attribute: string, row: number): number | Readonly<Vec3>;
}

export type ParticlePoint3D =
  | Readonly<Vec3>
  | {
      readonly world: World;
      readonly entity: EntityId;
      readonly socket?: string;
    };

type Scalar = number | string;
/** Strings read a live attribute. Ribbons take their uniform sample from the newest row. */
export interface ParticleMaterial3D extends BlendOptions {
  readonly shader: SurfaceProgram;
  /** Seconds. Defaults to particle age. */
  readonly time?: Scalar;
  readonly uniforms: Readonly<Record<string, Scalar | readonly number[]>>;
}

interface Appearance extends BlendOptions {
  readonly material?: ParticleMaterial3D;
  readonly layer?: number;
  readonly order?: number;
  readonly texture?: number;
  readonly color?: Scalar;
  readonly opacity?: Scalar;
}

export type ParticleOutput3D =
  | (Appearance & {
      readonly kind: "mesh" | "quad" | "billboard";
      /** Fraction of the current tier's drawable budget for individually drawn particles. */
      readonly drawableShare?: number;
      readonly shape?: "box" | "sphere" | "cylinder";
      readonly size?: Scalar | Readonly<Vec3>;
      /** XYZ angles in radians. Billboards use the Z rotation about the view axis. */
      readonly rotation?: Readonly<Vec3> | Scalar;
      readonly lit?: boolean;
      /** Upper bound on vertex displacement in world units, added to the culling sphere. */
      readonly displacement?: number;
    })
  | (Appearance & {
      readonly kind: "beam";
      /** Defaults to the particle's world position. Strings select world-space vector attributes. */
      readonly from?: ParticlePoint3D | string;
      readonly to: ParticlePoint3D | string;
      readonly width: Scalar;
    })
  | (Appearance & {
      readonly kind: "ribbon";
      /** Consecutive live rows form one strip between worldPosition and this world-space attribute. */
      readonly edge: string;
      readonly segment?: string;
      readonly breakDistance?: number;
    })
  | {
      readonly kind: "light";
      readonly layer?: number;
      readonly color?: Scalar;
      readonly intensity: Scalar;
      readonly range: Scalar;
      readonly limit: number;
    };

export interface Ribbon3DOptions extends BlendOptions {
  /** The sampler's clock drives uTime. */
  readonly material?: BlendOptions & {
    readonly shader: SurfaceProgram;
    readonly uniforms: SpatialMaterialValues["uniforms"];
  };
  readonly from: ParticlePoint3D;
  readonly to: ParticlePoint3D;
  readonly seconds: number;
  readonly maxPoints: number;
  readonly breakDistance?: number;
  readonly onLoss?: "cancel" | "drain";
  readonly texture?: number;
  readonly layer?: number;
  readonly order?: number;
  readonly color?: number;
  readonly opacity?: number;
}

export interface RibbonPoint3D {
  readonly from: Readonly<Vec3>;
  readonly to: Readonly<Vec3>;
  readonly segment: number;
  readonly color: number;
  opacity: number;
}

export type ParticleBinding3D =
  | (ParticleOutput3D & { readonly particles: ParticleRows3D })
  | (Ribbon3DOptions & {
      readonly kind: "strip";
      readonly points: readonly RibbonPoint3D[];
      readonly time: number;
    });

export function sampleParticleMaterial3D(
  binding: Exclude<ParticleBinding3D, { kind: "light" }>,
  row: number,
) {
  if (!binding.material) return;
  const { shader, uniforms } = binding.material;
  const map = binding.texture;
  if (binding.kind === "strip") {
    return {
      shader,
      values: sampleSpatialMaterial(shader, {
        time: binding.time,
        map,
        uniforms: binding.material.uniforms,
      }),
    };
  }
  const { particles } = binding;
  const input = (name: string) => {
    try {
      return particles.value(name, row);
    } catch (cause) {
      throw new Error(
        `[graphics3D] ${shader.sourceFile}: missing attribute "${name}" at row ${row}`,
        { cause },
      );
    }
  };
  const clock = binding.material.time ?? "age";
  const time = typeof clock === "string" ? input(clock) : clock;
  if (typeof time !== "number")
    throw new Error(
      `[graphics3D] ${shader.sourceFile}: expected scalar time "${clock}" at row ${row}`,
    );
  const values: Record<string, number | ArrayLike<number>> = {};
  for (const [key, value] of Object.entries(uniforms)) {
    if (typeof value === "string") {
      const result = input(value);
      values[key] = typeof result === "number" ? result : [result.x, result.y, result.z];
    } else values[key] = value;
  }
  return { shader, values: sampleSpatialMaterial(shader, { time, map, uniforms: values }) };
}

const outputs = new WeakMap<App, Map<ParticleBinding3D, () => boolean>>();

function register(app: App, bindings: ParticleBinding3D[]) {
  const layers = app.get(Render).layers;
  for (const binding of bindings) {
    if (layers.defs[binding.layer ?? 0]?.space !== "world")
      throw new Error(`[graphics3D] ${binding.kind} requires a world layer`);
    if (binding.kind !== "light") {
      const blend = binding.material?.blend ?? binding.blend ?? "normal";
      if (!Object.hasOwn(blendModes, blend))
        throw new Error("[graphics3D] " + binding.kind + " unsupported blend: " + blend);
    }
    if (binding.kind === "beam" || binding.kind === "strip") {
      for (const end of [binding.from, binding.to]) {
        if (
          end &&
          typeof end !== "string" &&
          "world" in end &&
          end.world !== app.world &&
          (!app.hasPresentation || end.world !== app.presentation)
        )
          throw new Error(`[graphics3D] ${binding.kind} endpoint belongs to another app`);
      }
    }
    if (binding.kind === "light" && (!Number.isInteger(binding.limit) || binding.limit < 1))
      throw new RangeError("[graphics3D] light.limit must be a positive integer");
    if (
      "drawableShare" in binding &&
      binding.drawableShare !== undefined &&
      !(binding.drawableShare > 0 && binding.drawableShare <= 1)
    )
      throw new RangeError("[graphics3D] drawableShare must be in (0, 1]");
    if (
      "displacement" in binding &&
      binding.displacement !== undefined &&
      (!Number.isFinite(binding.displacement) || binding.displacement < 0)
    )
      throw new RangeError(
        `[graphics3D] ${binding.kind}.displacement must be a finite nonnegative distance`,
      );
    if (
      (binding.kind === "strip" || binding.kind === "ribbon") &&
      binding.breakDistance !== undefined &&
      !(binding.breakDistance > 0)
    )
      throw new RangeError("[graphics3D] ribbon.breakDistance must be positive");
  }
  let entries = outputs.get(app);
  if (!entries) outputs.set(app, (entries = new Map()));
  const current = trackRenderTimeline(app);
  for (const binding of bindings) entries.set(binding, current);
  return () => {
    for (const binding of bindings) entries.delete(binding);
  };
}

/** Register once for a play. Release at cancellation or scene cleanup. */
export function bindParticles3D(
  app: App,
  particles: ParticleRows3D,
  descriptions: readonly ParticleOutput3D[],
) {
  return register(
    app,
    descriptions.map((output) => ({ ...output, particles })),
  );
}

/** Shared by preparation and drawing, including a replacement device. */
export function* particleBindings3D(app: App): Iterable<ParticleBinding3D> {
  const entries = outputs.get(app);
  if (!entries) return;
  for (const [binding, current] of entries) {
    if (current()) yield binding;
    else entries.delete(binding);
  }
}

export function sampleParticlePoint3D(
  app: App,
  point: ParticlePoint3D,
  alpha: number,
): Readonly<Vec3> | undefined {
  if (!("world" in point)) return point;
  const { world, entity, socket } = point;
  if (!world.isActive(entity) || !world.has(entity, Transform3D)) return;
  const interpolation = world === app.world ? alpha : undefined;
  const m =
    socket !== undefined
      ? sampleSocket3D(world, entity, socket, interpolation)
      : sampleDrawable3D(world, entity, interpolation);
  return m ? { x: m.m03, y: m.m13, z: m.m23 } : undefined;
}

function revision(point: ParticlePoint3D) {
  return "world" in point ? transform3DRevision(point.world, point.entity) : 0;
}

/** Sample after the two sockets have been posed, once per presentation time. */
export function createRibbon3D(app: App, options: Ribbon3DOptions) {
  const { seconds, maxPoints, from, to, color = 0xffffff, opacity = 1 } = options;
  if (
    !Number.isFinite(seconds) ||
    seconds <= 0 ||
    !Number.isSafeInteger(maxPoints) ||
    maxPoints < 2
  )
    throw new RangeError("[graphics3D] ribbon requires positive seconds and at least two points");
  const points: (RibbonPoint3D & { time: number })[] = [];
  let lastTime = -1;
  const release = register(app, [
    {
      ...options,
      kind: "strip",
      points,
      get time() {
        return lastTime;
      },
    },
  ]);
  let segment = 0;
  let startRevision = 0;
  let endRevision = 0;
  let state: "following" | "draining" | "released" = "following";
  function stop() {
    state = "released";
    points.length = 0;
    release();
  }
  return {
    release: stop,
    sample(time: number, alpha = 1, teleport = false) {
      if (state === "released") return;
      if (!Number.isFinite(time) || time < 0 || time < lastTime)
        throw new RangeError("[graphics3D] ribbon time must advance monotonically");
      if (time === lastTime) return;
      lastTime = time;
      while (points.length && time - points[0]!.time >= seconds) points.shift();
      for (const point of points) point.opacity = opacity * (1 - (time - point.time) / seconds);
      if (state === "draining") {
        if (!points.length) stop();
        return;
      }
      const a = sampleParticlePoint3D(app, from, alpha);
      const b = sampleParticlePoint3D(app, to, alpha);
      if (!a || !b) {
        if (options.onLoss === "cancel" || !points.length) stop();
        else state = "draining";
        return;
      }
      const start = revision(from);
      const end = revision(to);
      if (teleport || start !== startRevision || end !== endRevision) segment++;
      startRevision = start;
      endRevision = end;
      const last = points[points.length - 1];
      if (
        last &&
        last.segment === segment &&
        last.from.x === a.x &&
        last.from.y === a.y &&
        last.from.z === a.z &&
        last.to.x === b.x &&
        last.to.y === b.y &&
        last.to.z === b.z
      ) {
        last.time = time;
        last.opacity = opacity;
        return;
      }
      if (points.length === maxPoints) points.shift();
      points.push({ from: { ...a }, to: { ...b }, segment, time, color, opacity });
    },
  };
}
