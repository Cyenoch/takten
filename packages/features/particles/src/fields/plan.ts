import { DataReader } from "@takten/assets";

export interface FluidFieldOptions {
  readonly width: number;
  readonly height: number;
  /** A single slice is planar. Volumes require WebGPU. */
  readonly depth?: number;
  /** Row-major, X fastest. A nonzero byte closes all faces of that cell. */
  readonly obstacles?: Uint8Array;
  readonly pressureIterations?: number;
  /** Fraction lost per 60 Hz tick, including velocity. */
  readonly dissipation?: number;
  /** Positive heat accelerates towards +Y in cells per tick squared. */
  readonly buoyancy?: number;
}

export interface FluidFieldLimits {
  readonly cells?: number;
  readonly residentBytes?: number;
  /** Cell visits per tick, including every pressure iteration. */
  readonly work?: number;
}

/** One radial source per tick. Cell centers have integer coordinates.
 * Velocity increments are in [-1, 1] cells/tick. Each scalar saturates at one.
 */
export interface FluidInjection {
  readonly x: number;
  readonly y: number;
  readonly z?: number;
  readonly radius: number;
  readonly vx?: number;
  readonly vy?: number;
  readonly vz?: number;
  readonly dye?: number;
  readonly heat?: number;
  readonly density?: number;
}

export type FluidFieldPlan = ReturnType<typeof planFluidField>;

export function planFluidField(
  path: "portable" | "webgpu",
  options: FluidFieldOptions,
  limits: FluidFieldLimits = {},
) {
  const reader = new DataReader(options, "fluid").only(
    "width",
    "height",
    "depth",
    "pressureIterations",
    "buoyancy",
    "dissipation",
    "obstacles",
  );
  const width = reader.at("width").integer(1, 1024);
  const height = reader.at("height").integer(1, 1024);
  const depth = reader.optional("depth", (r) => r.integer(1, path === "portable" ? 1 : 256), 1);
  const cells = width * height * depth;
  const pressureIterations = reader.optional("pressureIterations", (r) => r.integer(1, 128), 20);
  const dissipation = reader.optional("dissipation", (r) => r.number(0, 1), 0.02);
  const buoyancy = reader.optional("buoyancy", (r) => r.number(-1, 1), 0);
  const { obstacles: inputMask } = options;
  if (
    inputMask !== undefined &&
    (!(inputMask instanceof Uint8Array) || inputMask.length !== cells)
  ) {
    reader.at("obstacles").fail("expected " + cells + " bytes");
  }
  // Two pairs of vec4 planes, two pressure planes and a u32 face mask.
  // Reserve both sampled textures and, on GPU, a single bounded inspection buffer.
  const residentBytes =
    cells * (76 + (path === "portable" ? 32 : 16 + 32)) + 48 + (inputMask?.byteLength ?? 0);
  const work = cells * (pressureIterations + 3);
  const budget = new DataReader(limits, "fluid.limits").only("cells", "residentBytes", "work");
  function check(key: keyof FluidFieldLimits, value: number, max: number) {
    const bound = budget.optional(key, (r) => r.integer(0, max), max);
    if (value > bound) budget.at(key).fail("requested " + value + " exceeds " + bound);
  }
  check("cells", cells, 1048576);
  check("residentBytes", residentBytes, 128 * 1024 * 1024);
  check("work", work, 4194304);
  // The same plan must reconstruct the same obstacle layout on a replacement device.
  const obstacles = inputMask?.slice();

  // One bit for each open face in -X, +X, -Y, +Y, -Z, +Z order.
  function faces() {
    const mask = new Uint32Array(cells);
    const slice = width * height;
    for (let i = 0; i < cells; i++) {
      if (obstacles?.[i]) continue;
      const x = i % width,
        y = Math.floor(i / width) % height;
      let open = 0;
      if (x > 0 && !obstacles?.[i - 1]) open |= 1;
      if (x + 1 < width && !obstacles?.[i + 1]) open |= 2;
      if (y > 0 && !obstacles?.[i - width]) open |= 4;
      if (y + 1 < height && !obstacles?.[i + width]) open |= 8;
      if (i >= slice && !obstacles?.[i - slice]) open |= 16;
      if (i + slice < cells && !obstacles?.[i + slice]) open |= 32;
      mask[i] = open | 64;
    }
    return mask;
  }

  function injection(target: Float32Array, source?: FluidInjection) {
    if (source === undefined) {
      target.fill(0);
      return;
    }
    const r = new DataReader(source, "fluid.injection").only(
      "x",
      "y",
      "z",
      "radius",
      "vx",
      "vy",
      "vz",
      "dye",
      "heat",
      "density",
    );
    const scalar = (v: DataReader) => v.number(0, 1);
    const speed = (v: DataReader) => v.number(-1, 1);
    target.set([
      r.at("x").number(0, width - 1),
      r.at("y").number(0, height - 1),
      r.optional("z", (v) => v.number(0, depth - 1), 0),
      r.at("radius").number(0.001, 1024),
      r.optional("vx", speed, 0),
      r.optional("vy", speed, 0),
      r.optional("vz", depth === 1 ? (v) => v.number(0, 0) : speed, 0),
      0,
      r.optional("dye", scalar, 0),
      r.optional("heat", scalar, 0),
      r.optional("density", scalar, 0),
      0,
    ]);
  }
  return Object.freeze({
    path,
    width,
    height,
    depth,
    cells,
    pressureIterations,
    dissipation,
    buoyancy,
    work,
    residentBytes,
    faces,
    injection,
  });
}
