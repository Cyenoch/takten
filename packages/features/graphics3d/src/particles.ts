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
  /** True when the program already owns its live slots in Render.effectUsage. */
  readonly reservedInstances?: boolean;
  /** Stable across compaction. Custom rows without birth IDs can only be inspected in the current capture. */
  birthId?(row: number): number;
  readonly priority?: "impact" | "secondary" | "ambient";
  readonly count: number;
  worldPosition(row: number): Readonly<Vec3>;
  /** Otherwise the velocity attribute is read in world space. */
  worldVelocity?(row: number): Readonly<Vec3>;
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
  /** Fade over this view-space depth gap in metres. Zero keeps ordinary depth testing. */
  readonly softDepthRange?: number;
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
      /** Rigid model geometry, optionally restricted to one material slot. */
      readonly model?: number;
      readonly slot?: string;
      readonly shape?: "box" | "sphere" | "cylinder";
      readonly size?: Scalar | Readonly<Vec3>;
      /** XYZ angles in radians. Billboards use the Z rotation about the view axis. */
      readonly rotation?: Readonly<Vec3> | Scalar;
      /** Velocity-stretched billboards align their height to projected world velocity. */
      readonly billboardMode?: "camera" | "velocityStretched";
      /** Seconds of projected motion added to the height. Defaults to 1. */
      readonly stretchScale?: number;
      /** Minimum stretched height in world units. */
      readonly minLength?: number;
      /** Texture cells are numbered from the top left, row by row. */
      readonly flipbookCols?: number;
      readonly flipbookRows?: number;
      /** Zero-based frame or scalar particle attribute. Clamped to the sheet. */
      readonly flipbookFrame?: Scalar;
      /** Cross-fade from the integer frame to its successor. */
      readonly flipbookBlend?: boolean;
      /** RG data sheet with signed motion encoded in [0, 1], positive Y up. */
      readonly flowMap?: number;
      /** Motion in tile UV units per frame. Defaults to 1. */
      readonly flowStrength?: number;
      readonly lit?: boolean;
      /** Diffuse wrap in [0, 1] for the primary directional light. */
      readonly wrap?: number;
      /** Henyey-Greenstein intensity for the primary directional light (g = 0.6). */
      readonly forwardScatter?: number;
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
      readonly maxPoints?: number;
      readonly segment?: string;
      readonly breakDistance?: number;
    } & (
        | {
            /** Other edge in world space. */ readonly edge: string;
            readonly edgeWidth?: number;
            readonly width?: never;
          }
        | {
            /** Camera-facing full width in world units. */ readonly width: Scalar;
            readonly edge?: never;
          }
      ))
  | {
      readonly kind: "light";
      readonly layer?: number;
      readonly color?: Scalar;
      readonly intensity: Scalar;
      readonly range: Scalar;
      readonly limit: number;
    };

interface RibbonSettings extends BlendOptions {
  readonly softDepthRange?: number;
  /** The sampler's clock drives uTime. */
  readonly material?: BlendOptions & {
    readonly shader: SurfaceProgram;
    readonly uniforms: SpatialMaterialValues["uniforms"];
  };
  readonly from: ParticlePoint3D;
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

export type Ribbon3DOptions = RibbonSettings &
  (
    | { readonly to: ParticlePoint3D; readonly width?: never }
    | { readonly width: number; readonly to?: never }
  );

export interface RibbonPoint3D {
  readonly from: Readonly<Vec3>;
  readonly to: Readonly<Vec3>;
  readonly segment: number;
  readonly color: number;
  opacity: number;
}

export type ParticleLightBinding3D = Extract<ParticleOutput3D, { kind: "light" }> & {
  readonly particles: ParticleRows3D;
  readonly bindingId: number;
};

export type ParticleBinding3D =
  | ParticleLightBinding3D
  | (Exclude<ParticleOutput3D, { kind: "light" }> & { readonly particles: ParticleRows3D })
  | (Ribbon3DOptions & {
      readonly kind: "strip";
      readonly points: readonly RibbonPoint3D[];
      readonly time: number;
    });

/** An explicit edge can give a direction at a fixed world width or a second endpoint. */
export function sampleParticleRibbon3D(
  binding: Extract<ParticleBinding3D, { kind: "strip" | "ribbon" }>,
  row: number,
): RibbonPoint3D {
  if (binding.kind === "strip") return binding.points[row]!;
  const { particles, edge, segment, color, opacity } = binding;
  const from = particles.worldPosition(row);
  let to = from;
  if (edge !== undefined) {
    const target = particles.value(edge, row);
    if (typeof target === "number")
      throw new Error("[graphics3D] expected a vector for " + edge + " at row " + row);
    to = target;
    if (binding.edgeWidth !== undefined) {
      const x = target.x - from.x,
        y = target.y - from.y,
        z = target.z - from.z;
      const length = Math.sqrt(x * x + y * y + z * z);
      const scale = length ? binding.edgeWidth / length : 0;
      to = { x: from.x + x * scale, y: from.y + y * scale, z: from.z + z * scale };
    }
  }
  function scalar(value: Scalar) {
    const n = typeof value === "number" ? value : particles.value(value, row);
    if (typeof n !== "number" || !Number.isFinite(n))
      throw new Error("[graphics3D] expected a finite scalar for " + value + " at row " + row);
    return n;
  }
  return {
    from,
    to,
    segment: scalar(segment ?? 0),
    color: scalar(color ?? 0xffffff),
    opacity: scalar(opacity ?? 1),
  };
}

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
const lightBindings = new WeakMap<App, number>();

/** Stable identities are independent of renderer object allocation and reused output slots. */
export function particleLightIdentity(
  binding: ParticleLightBinding3D,
  row: number,
  ordinal: number,
) {
  const { particles, bindingId } = binding;
  const birth = particles.birthId?.(row);
  return { entity: birth === undefined ? ordinal : bindingId, birth, emitter: particles.emitter };
}

function validateOutput(binding: Exclude<ParticleBinding3D, { kind: "light" }>) {
  const label = binding.kind === "strip" ? "strip" : (binding.particles.emitter ?? binding.kind);
  const invalid = (field: string, message: string) => {
    throw new RangeError(`[graphics3D] ${label}.${field} ${message}`);
  };
  const { softDepthRange } = binding;
  if (softDepthRange !== undefined) {
    if (!Number.isFinite(softDepthRange) || softDepthRange < 0)
      invalid("softDepthRange", "must be finite and nonnegative");
    if (softDepthRange > 0 && binding.material)
      invalid(
        "softDepthRange",
        "requires a standard particle material. Custom materials can read depthGap",
      );
  }
  if (binding.kind === "ribbon" || binding.kind === "strip") {
    if (binding.kind === "ribbon") {
      if (
        binding.maxPoints !== undefined &&
        (!Number.isInteger(binding.maxPoints) || binding.maxPoints < 2)
      )
        invalid("maxPoints", "must be at least two points");
      if (
        binding.edge !== undefined &&
        binding.edgeWidth !== undefined &&
        (!Number.isFinite(binding.edgeWidth) || binding.edgeWidth <= 0)
      )
        invalid("edgeWidth", "must be a finite positive distance");
    }
    const edge = binding.kind === "ribbon" ? binding.edge : binding.to;
    const { width } = binding;
    if ((edge === undefined) === (width === undefined))
      invalid("width", "provide exactly one width or second edge");
    if (
      width !== undefined &&
      !(typeof width === "number"
        ? Number.isFinite(width) && width > 0
        : binding.kind === "ribbon" && typeof width === "string" && width.length)
    )
      invalid("width", "must be a finite positive distance or a named width attribute");
  }
  if (binding.kind === "billboard" || binding.kind === "quad" || binding.kind === "mesh") {
    const { billboardMode, stretchScale, minLength } = binding;
    if (
      billboardMode !== undefined &&
      billboardMode !== "camera" &&
      billboardMode !== "velocityStretched"
    )
      invalid("billboardMode", "must be camera or velocityStretched");
    for (const [field, value] of Object.entries({ stretchScale, minLength })) {
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value < 0) invalid(field, "must be finite and nonnegative");
      if (billboardMode !== "velocityStretched") invalid(field, "requires velocityStretched");
    }
    if (billboardMode !== undefined && binding.kind !== "billboard")
      invalid("billboardMode", "requires a billboard");
    if (
      billboardMode === "velocityStretched" &&
      (binding.material || binding.blend === "multiply" || binding.blend === "subtract")
    )
      invalid("billboardMode", "velocityStretched requires a standard instanced billboard");
    const {
      flipbookCols = 1,
      flipbookRows = 1,
      flipbookFrame = 0,
      flipbookBlend = false,
    } = binding;
    for (const [field, value] of Object.entries({ flipbookCols, flipbookRows }))
      if (!Number.isSafeInteger(value) || value < 1) invalid(field, "must be a positive integer");
    if (typeof flipbookFrame === "string" ? !flipbookFrame.length : !Number.isFinite(flipbookFrame))
      invalid("flipbookFrame", "must be a finite number or a named scalar attribute");
    if (typeof flipbookBlend !== "boolean") invalid("flipbookBlend", "must be boolean");
    const { flowMap, flowStrength, wrap, forwardScatter } = binding;
    if (flowMap !== undefined) {
      if (!Number.isSafeInteger(flowMap) || flowMap < 1)
        invalid("flowMap", "requires a texture handle");
      if (!flipbookBlend) invalid("flowMap", "requires flipbookBlend");
    }
    if (flowStrength !== undefined) {
      if (!flowMap) invalid("flowStrength", "requires flowMap");
      if (!Number.isFinite(flowStrength) || flowStrength < 0)
        invalid("flowStrength", "must be finite and nonnegative");
    }
    for (const [field, value] of Object.entries({ wrap, forwardScatter })) {
      if (value === undefined) continue;
      if (
        !binding.lit ||
        binding.material ||
        binding.blend === "multiply" ||
        binding.blend === "subtract"
      )
        invalid(field, "requires a standard lit instanced material");
      if (!Number.isFinite(value) || value < 0) invalid(field, "must be finite and nonnegative");
    }
    if (wrap !== undefined && wrap > 1) invalid("wrap", "must be at most 1");
    if (flipbookCols > 1 || flipbookRows > 1) {
      if (!binding.texture)
        invalid(flipbookCols > 1 ? "flipbookCols" : "flipbookRows", "requires a texture");
      if (binding.material || binding.blend === "multiply" || binding.blend === "subtract")
        invalid("flipbookFrame", "requires a standard instanced particle material");
    } else if (binding.flipbookFrame !== undefined || flipbookBlend)
      invalid(
        binding.flipbookFrame !== undefined ? "flipbookFrame" : "flipbookBlend",
        "requires a sheet with more than one cell",
      );
  }
}

/** Check offscreen output bindings without publishing them to any view. */
export function validateParticleBindings3D(app: App, bindings: readonly ParticleBinding3D[]) {
  const layers = app.get(Render).layers;
  for (const binding of bindings) {
    if (layers.defs[binding.layer ?? 0]?.space !== "world")
      throw new Error(`[graphics3D] ${binding.kind} requires a world layer`);
    if (binding.kind !== "light") {
      validateOutput(binding);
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
}

function register(app: App, bindings: ParticleBinding3D[]) {
  validateParticleBindings3D(app, bindings);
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
    descriptions.map((output) => {
      if (output.kind !== "light") return { ...output, particles };
      const bindingId = (lightBindings.get(app) ?? 0) + 1;
      lightBindings.set(app, bindingId);
      return { ...output, particles, bindingId };
    }),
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
      const b = to ? sampleParticlePoint3D(app, to, alpha) : a;
      if (!a || !b) {
        if (options.onLoss === "cancel" || !points.length) stop();
        else state = "draining";
        return;
      }
      const start = revision(from);
      const end = to ? revision(to) : start;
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
