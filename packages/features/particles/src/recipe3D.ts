import { DataReader } from "@takten/assets";
import { hashString, type Vec3 } from "@takten/math";
import { blendModes, type BlendOptions } from "@takten/render";
import type { ParticlePriority } from "./budget";
import type { BurstOptions } from "./playEffect";
import type { ParticleProgram, ProgramExpression, ProgramModule, Slot } from "./program/compile";

export type CurveKeys = readonly (readonly [age: number, value: number])[];
export type ParticleVisual3D = BlendOptions &
  (
    | { readonly kind: "billboard" | "plane"; readonly texture: string }
    | {
        readonly kind: "mesh";
        readonly model: string;
        readonly slot?: string;
        readonly lit: boolean;
      }
    | {
        readonly kind: "beam";
        readonly width: number;
        readonly endAttribute: string;
        readonly texture?: string;
      }
    | {
        readonly kind: "ribbon";
        readonly width: number;
        readonly length: number;
        readonly edgeAttribute: string;
        readonly texture?: string;
      }
  );
export interface ContactPlane {
  readonly normal: Readonly<Vec3>;
  readonly offset: number;
}
export type GroundMotion3D =
  | { readonly kind: "none" }
  | ({ readonly restitution: number; readonly friction: number } & (
      | ({ readonly kind: "plane" } & ContactPlane)
      | {
          readonly kind: "query";
          readonly radius: number;
          readonly layers: number;
          readonly alternative?: ContactPlane;
        }
    ));
export interface Effect3DRecipe {
  readonly space: "spatial";
  readonly seed: number;
  readonly maximum: number;
  readonly spawn:
    | { readonly kind: "burst"; readonly count: number }
    | { readonly kind: "rate"; readonly perSecond: number };
  readonly shape:
    | { readonly kind: "point" }
    | { readonly kind: "cone"; readonly direction: Readonly<Vec3>; readonly halfAngle: number }
    | { readonly kind: "sphere"; readonly radius: number };
  readonly lifetime: readonly [number, number];
  readonly speed: readonly [number, number];
  readonly gravity: Readonly<Vec3>;
  readonly drag: number;
  readonly ground: GroundMotion3D;
  readonly size: CurveKeys;
  readonly opacity: CurveKeys;
  readonly tint: number;
  readonly outputs: readonly ParticleVisual3D[];
  readonly priority: ParticlePriority;
}

export type SpatialOverrides = Pick<
  BurstOptions,
  "sizeScale" | "speedScale" | "countScale" | "tint"
>;

/** Match authored recipes and registered CPU programs regardless of object key order. */
export function effect3DRevision(recipe: Effect3DRecipe) {
  const key = JSON.stringify(recipe, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
  return (hashString(key) >>> 0).toString(16);
}

export function effect3DAssets(outputs: readonly ParticleVisual3D[]) {
  const roots = new Map<string, { asset: string; path: string }>();
  for (const output of outputs) {
    const path = output.kind === "mesh" ? output.model : output.texture;
    const asset = output.kind === "mesh" ? "model3d" : "texture";
    if (path) roots.set(asset + "/" + path, { asset, path });
  }
  return [...roots.values()];
}

function vector(r: DataReader, direction = false) {
  r.only("x", "y", "z");
  const x = r.at("x").number(),
    y = r.at("y").number(),
    z = r.at("z").number();
  const length = Math.sqrt(x * x + y * y + z * z);
  if (direction && (!length || !Number.isFinite(length))) r.fail("expected a nonzero direction");
  return direction ? { x: x / length, y: y / length, z: z / length } : { x, y, z };
}

function range(r: DataReader, min: number): ProgramExpression {
  if (r.list().length !== 2) r.fail("expected [min, max]");
  const a = r.item(0).number(min),
    b = r.item(1).number(a);
  if (a === b) return a;
  return {
    op: "add",
    left: a,
    right: { op: "multiply", left: b - a, right: { op: "random", lane: 0 } },
  };
}

function ageCurve(r: DataReader, max = Infinity): ProgramExpression {
  let previous = -1;
  const keys = r.list().map((key) => {
    if (key.list().length !== 2) key.fail("expected [normalized age, value]");
    const t = key.item(0).number(0, 1);
    if (t <= previous) key.item(0).fail("expected strictly increasing ages");
    previous = t;
    return { t, v: key.item(1).number(0, max) };
  });
  if (!keys.length) r.fail("expected one or more keys");
  return { op: "ageCurve", keys };
}

function plane(r: DataReader): ContactPlane {
  return { normal: vector(r.at("normal"), true), offset: r.at("offset").number() };
}

function groundMotion(r: DataReader) {
  const kind = r.at("kind").oneOf(["none", "plane", "query"]);
  if (kind === "none") {
    r.only("kind");
    return;
  }
  const common = {
    bounce: r.at("restitution").number(0, 1),
    friction: r.at("friction").number(0, 1),
  };
  if (kind === "plane") {
    r.only("kind", "normal", "offset", "restitution", "friction");
    return { ...common, plane: plane(r) };
  }
  r.only("kind", "radius", "layers", "restitution", "friction", "alternative");
  return {
    ...common,
    source: "ground",
    radius: r.at("radius").number(0),
    layers: r.at("layers").integer(0, 0xffffffff),
    alternative: r.optional("alternative", (v) => plane(v.only("normal", "offset")), undefined),
  };
}

export function validateVisuals(
  r: DataReader,
  slots: ReadonlyMap<string, Pick<Slot, "width" | "unit" | "space">>,
  space: string,
) {
  const outputs = r.list();
  if (!outputs.length) r.fail("expected one or more outputs");
  for (const output of outputs) {
    const kind = output.at("kind").oneOf(["billboard", "plane", "mesh", "beam", "ribbon"]);
    const fields = ["kind", "sourceAlpha", "blend"];
    output.optional("blend", (v) => v.oneOf(Object.keys(blendModes)), undefined);
    output.optional("sourceAlpha", (v) => v.oneOf(["straight", "premultiplied"]), undefined);
    if (kind === "mesh") {
      output.only(...fields, "model", "slot", "lit");
      output.at("lit").boolean();
      if (!output.at("model").string().trim()) output.at("model").fail("expected a model path");
      if (output.has("slot") && !output.at("slot").string().trim())
        output.at("slot").fail("expected a named material");
      continue;
    }
    fields.push("texture");
    if (kind === "beam" || kind === "ribbon") {
      const field = kind === "beam" ? "endAttribute" : "edgeAttribute";
      fields.push(field, "width");
      output.at("width").number(Number.MIN_VALUE);
      if (kind === "ribbon") {
        fields.push("length");
        output.at("length").integer(2, 65536);
      }
      const attribute = output.at(field).string();
      if (attribute === "position")
        output.at(field).fail("expected a second endpoint distinct from position");
      const slot = slots.get(attribute);
      if (!slot || slot.width !== 3 || slot.unit !== "m" || slot.space !== space)
        output
          .at(field)
          .fail(
            "expected an initialized position vector in metres in emitter space; use a full program for custom attributes",
          );
    }
    output.only(...fields);
    if (
      (kind === "plane" || kind === "billboard" || output.has("texture")) &&
      !output.at("texture").string().trim()
    )
      output.at("texture").fail("expected a texture path");
  }
}

/** Lower recipe data to the same serializable stages used by full emitter programs. */
export function defineEffect3D(
  recipe: Effect3DRecipe,
  id = "effect",
  space: "local" | "world" = "world",
): ParticleProgram {
  const r = new DataReader(recipe, id).only(
    "space",
    "seed",
    "maximum",
    "spawn",
    "shape",
    "lifetime",
    "speed",
    "gravity",
    "drag",
    "ground",
    "size",
    "opacity",
    "tint",
    "outputs",
    "priority",
  );
  r.at("space").oneOf(["spatial"]);
  const seed = r.at("seed").integer(0, 0xffffffff);
  const capacity = r.at("maximum").integer(1, 65536);
  const spawn = r.at("spawn");
  const schedule =
    spawn.at("kind").oneOf(["burst", "rate"]) === "burst"
      ? { bursts: [{ at: 0, count: spawn.only("kind", "count").at("count").integer(1, 65536) }] }
      : {
          rate: spawn
            .only("kind", "perSecond")
            .at("perSecond")
            .number(0, 65536 * 60),
        };
  const shape = r.at("shape");
  const kind = shape.at("kind").oneOf(["point", "cone", "sphere"]);
  if (kind === "point") shape.only("kind");
  if (kind === "sphere") shape.only("kind", "radius").at("radius").number(0);
  if (kind === "cone") {
    shape.only("kind", "direction", "halfAngle").at("halfAngle").number(0, Math.PI);
    vector(shape.at("direction"), true);
  }
  const birth: ProgramModule[] = [
    { id: "life", write: "lifetime", value: range(r.at("lifetime"), Number.MIN_VALUE) },
    {
      id: "speed",
      write: "velocity",
      value: { op: "multiply", left: "velocity", right: range(r.at("speed"), 0) },
    },
    { id: "origin", write: "origin", value: "position" },
  ];
  const slots = new Map([
    ["position", { width: 3, unit: "m", space }],
    ["origin", { width: 3, unit: "m", space }],
  ]);
  validateVisuals(r.at("outputs"), slots, space);
  const collision = groundMotion(r.at("ground"));
  return {
    emitters: [
      {
        id,
        space,
        capacity,
        seed,
        ...schedule,
        shape: recipe.shape,
        lifetime: recipe.lifetime[1],
        speed: 1,
        priority: r.at("priority").oneOf(["impact", "secondary", "ambient"]),
        spawn: birth,
        collision,
        update: [
          { id: "gravity", op: "gravity", acceleration: vector(r.at("gravity")) },
          { id: "drag", op: "drag", rate: r.at("drag").number(0) },
        ],
        render: [
          { id: "size", write: "size", unit: "m", value: ageCurve(r.at("size")) },
          { id: "coverage", write: "opacity", value: ageCurve(r.at("opacity"), 1) },
          { id: "tint", write: "color", value: r.at("tint").integer(0, 0xffffff) },
        ],
        outputs: recipe.outputs,
      },
    ],
  };
}
