// bun examples/suncrest/scripts/valley.ts
import { bakeDocumentMaps3D } from "@takten/build/navigation3d";
import { loadDocuments } from "@takten/scene";
import type { TablesApi } from "@takten/tables";
import { navigation3D, registry } from "../src/authoring";
import { serverTables } from "../src/server/catalog";
import { createRng, detCos, detHypot, detSin, v2 } from "@takten/math";

const root = import.meta.dir + "/../";
const readText = (path: string) => Bun.file(root + path).text();
const snapshot = serverTables() as unknown as Record<string, { readonly rows: readonly unknown[] }>;
const tables = {
  all: (ref: { readonly name: string }) => snapshot[ref.name]!.rows,
} as unknown as TablesApi;
const {
  anchors,
  binPosition,
  valleyMap,
  valleyScene,
  stationScale,
  elevation,
  basinMaskAt,
  padMaskAt,
  riverDistAt,
  roadMaskAt,
  bridgeCrossings,
  BASIN_X,
  BASIN_Z,
  BASIN_RADIUS,
  BASIN_SURFACE_Y,
} = await import("../src/royale/valley");
const map = valleyMap(tables);

// Human-scale 1.375x station overrides (2.2 m wide doorways & stairs, 3.2 m ceiling height)
const station: {
  entities: Record<
    string,
    {
      parent?: string;
      domain?: string;
      Transform3D: Record<string, number>;
      Collider3D?: Record<string, number>;
    }
  >;
} = JSON.parse(await readText("prefabs/station.prefab"));
const stationOverrides: Record<string, unknown> = {};
for (const [key, part] of Object.entries(station.entities)) {
  const Transform3D: Record<string, number> = {};
  for (const axis of ["x", "z"])
    if (part.Transform3D[axis]) Transform3D[axis] = part.Transform3D[axis]! * stationScale;
  if (part.domain && !key.startsWith("light-"))
    Transform3D.scaleX = Transform3D.scaleZ = stationScale;
  const Collider3D: Record<string, number> = {};
  if (part.Collider3D) {
    for (const axis of ["x", "z", "hx", "hz"])
      if (part.Collider3D[axis]) Collider3D[axis] = part.Collider3D[axis]! * stationScale;
    if (key.endsWith("-slab") && Collider3D.hz) Collider3D.hz += 0.004;
  }
  if (Object.keys(Transform3D).length || part.Collider3D)
    stationOverrides[key] = {
      ...(Object.keys(Transform3D).length && { Transform3D }),
      ...(part.Collider3D && { Collider3D }),
    };
}

const save = (file: string, data: object) =>
  Bun.write(root + file, JSON.stringify(data, null, 2) + "\n");

function eulerYXZ(yaw: number, pitch = 0, roll = 0) {
  const cy = detCos(yaw * 0.5),
    sy = detSin(yaw * 0.5);
  const cp = detCos(pitch * 0.5),
    sp = detSin(pitch * 0.5);
  const cr = detCos(roll * 0.5),
    sr = detSin(roll * 0.5);
  return {
    qx: cy * sp * cr + sy * cp * sr,
    qy: sy * cp * cr - cy * sp * sr,
    qz: cy * cp * sr - sy * sp * cr,
    qw: cy * cp * cr + sy * sp * sr,
  };
}

// --- Pure-TS RGBA PNG encoder (zero external dependencies) ---
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function adler32(bytes: Uint8Array) {
  let a = 1,
    b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function encodePngRgba(width: number, height: number, rgba: Uint8Array) {
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }
  const deflated = Bun.deflateSync(raw);
  const compressed = new Uint8Array(2 + deflated.length + 4);
  compressed[0] = 0x78;
  compressed[1] = 0x9c;
  compressed.set(deflated, 2);
  new DataView(compressed.buffer).setUint32(2 + deflated.length, adler32(raw), false);
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", compressed);
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

// Bake 512x512 terrain-splat.png: R = road, G = hydro basin water, B = POI pad, A = macro AO [158..255]
{
  const W = 512,
    H = 512;
  const pixels = new Uint8Array(W * H * 4);
  const srgb = (lin: number) => Math.round(Math.pow(v2.clamp(lin, 0, 1), 1 / 2.2) * 255);
  for (let py = 0; py < H; py++) {
    const wz = -256 + ((py + 0.5) / H) * 512;
    for (let px = 0; px < W; px++) {
      const wx = -256 + ((px + 0.5) / W) * 512;
      const road = roadMaskAt(wx, wz);
      const y = elevation(wx, wz);
      const water = basinMaskAt(wx, wz);
      const pad = padMaskAt(wx, wz);
      const slopeDx = elevation(wx + 2, wz) - elevation(wx - 2, wz);
      const slopeDz = elevation(wx, wz + 2) - elevation(wx, wz - 2);
      const slope = detHypot(slopeDx, slopeDz) / 4;
      const macroAo = v2.clamp(0.96 - slope * 0.25 - (y < 0 ? 0.1 : 0), 0.62, 1);
      const idx = (py * W + px) * 4;
      pixels[idx] = srgb(road);
      pixels[idx + 1] = srgb(water);
      pixels[idx + 2] = srgb(pad);
      pixels[idx + 3] = Math.round(macroAo * 255);
    }
  }
  await Bun.write(root + "assets/terrain-splat.png", encodePngRgba(W, H, pixels));
}

const sunRotation = eulerYXZ(0.52, -0.95);
const entities: Record<string, unknown> = {
  match: { Transform3D: {} },
  overview: {
    domain: "presentation",
    Transform3D: { y: 400, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 },
    Camera3D: { projection: "orthographic", height: 528, near: 1, far: 500, layerMask: "world" },
  },
  terrain: {
    Transform3D: {},
    StaticTransform3D: {},
    RigidBody3D: { type: "fixed" },
    Collider3D: { shape: "heightfield", geometry: "valley", surface: 1 },
  },
  "terrain-mesh": {
    domain: "presentation",
    Transform3D: {},
    Terrain3D: { source: "valley", castShadow: false, receiveShadow: true, layer: "world" },
    Surface3D: {
      texture: "terrain-splat.png",
      color: "#E4E1D6",
      roughness: 0.78,
      uvScaleX: 1 / 512,
      uvScaleY: 1 / 512,
      uvOffsetX: 0.5,
      uvOffsetY: 0.5,
      wrapU: "clamp",
      wrapV: "clamp",
    },
  },
  "alpine-rim-mesh": {
    domain: "presentation",
    Transform3D: {},
    Terrain3D: { source: "alpine-rim", castShadow: false, receiveShadow: false, layer: "world" },
    Surface3D: {
      texture: "terrain-splat.png",
      color: "#E4E1D6",
      roughness: 0.78,
      uvScaleX: 1 / 1536,
      uvScaleY: 1 / 1536,
      uvOffsetX: 0.5,
      uvOffsetY: 0.5,
      wrapU: "clamp",
      wrapV: "clamp",
    },
  },
  sky: {
    domain: "presentation",
    Transform3D: {},
    Light3D: {
      kind: "hemisphere",
      intensity: 1.08,
      color: "#DCEEFF",
      groundColor: "#5E6E4F",
    },
  },
  sun: {
    domain: "presentation",
    Transform3D: sunRotation,
    Light3D: {
      kind: "directional",
      intensity: 2.35,
      color: "#FFF0D4",
      shadowBias: -0.0005,
      shadowNormalBias: 0.03,
    },
  },
};

// Shallow walkable Hydro Basin spillway / reservoir sheet (y = 0.0 m) spanning the -1.25 m recessed basin
entities["basin-water-sheet"] = {
  parent: "terrain",
  StaticTransform3D: {},
  Transform3D: { x: BASIN_X, y: BASIN_SURFACE_Y, z: BASIN_Z },
  Collider3D: {
    shape: "cylinder",
    radius: BASIN_RADIUS - 1,
    halfHeight: 0.25,
    y: -0.25,
    surface: 2,
  },
};
entities["basin-water-surface"] = {
  domain: "presentation",
  Transform3D: {
    x: BASIN_X,
    y: BASIN_SURFACE_Y - 0.09,
    z: BASIN_Z,
    scaleX: (BASIN_RADIUS - 1) * 2,
    scaleY: 0.04,
    scaleZ: (BASIN_RADIUS - 1) * 2,
  },
  Primitive3D: { kind: "cylinder", receiveShadow: true },
  Surface3D: {
    kind: "physical",
    color: "#0C5B6E",
    roughness: 0.09,
    metalness: 0.08,
    clearcoat: 0.88,
    clearcoatRoughness: 0.08,
    alphaMode: "blend",
    opacity: 0.82,
  },
};
// Hydro Dam retaining embankment & concrete spillway curb along the south-east basin rim
for (let i = 0; i < 5; i++) {
  const ang = -0.35 + i * 0.36;
  const dx = BASIN_X + detCos(ang) * (BASIN_RADIUS - 0.5);
  const dz = BASIN_Z + detSin(ang) * (BASIN_RADIUS - 0.5);
  entities["basin-dam-wall-" + i] = {
    domain: "presentation",
    Transform3D: {
      x: dx,
      y: BASIN_SURFACE_Y + 0.55,
      z: dz,
      ...eulerYXZ(-ang + Math.PI / 2),
      scaleX: 11.2,
      scaleY: 1.5,
      scaleZ: 2.2,
    },
    Primitive3D: { kind: "box", receiveShadow: true },
    Surface3D: { color: "#686E74", roughness: 0.85 },
  };
}

// Playable rim boundaries at ±255.875 m
for (const edge of [-1, 1]) {
  for (const axis of ["x", "z"]) {
    entities[axis + "-rim-" + edge] = {
      parent: "terrain",
      StaticTransform3D: {},
      Transform3D: { [axis]: edge * 255.875, y: 12 },
      Collider3D: { hx: axis === "x" ? 0.125 : 256, hy: 13, hz: axis === "z" ? 0.125 : 256 },
    };
  }
}

const voxelMeta = new Map<
  string,
  { size: [number, number, number]; pivot: [number, number, number]; cellSize: number }
>();
async function loadVoxelMeta(name: string) {
  let meta = voxelMeta.get(name);
  if (!meta) {
    meta = await Bun.file(root + "assets/" + name + ".voxel").json();
    voxelMeta.set(name, meta!);
  }
  return meta!;
}

interface PropOptions {
  readonly rotY?: number;
  readonly scale?: number;
  readonly solid?: boolean;
  readonly surface?: number;
  readonly passThrough?: "arch" | "gantry" | "bridge";
  readonly y?: number;
  readonly castShadow?: boolean;
}

const NO_SHADOW_PROPS = new Set([
  "bush-cluster",
  "rock",
  "guardrail",
  "barricade",
  "rail-track",
  "cliff-slab",
  "utility-pole",
  "bridge-deck",
  "helipad",
  "logs",
  "drum",
  "cargo-cover",
  "console",
  "field-cot",
]);

async function prop(key: string, name: string, x: number, z: number, opts: PropOptions = {}) {
  const { size, pivot, cellSize } = await loadVoxelMeta(name);
  const scale = opts.scale ?? 1;
  const [hx, hy, hz] = size.map((length) => (length * cellSize * scale) / 2) as [
    number,
    number,
    number,
  ];
  const trunk = name === "spruce" || name === "fir";
  const bin = name === "supply-bin";
  const rotY = opts.rotY ?? 0;
  const y = opts.y ?? elevation(x, z);
  const rot = rotY ? eulerYXZ(rotY) : undefined;
  const castShadow = opts.castShadow ?? !NO_SHADOW_PROPS.has(name);
  const Model3D = { source: name + ".voxel", castShadow, receiveShadow: true };

  if (opts.solid === false) {
    const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
    const rot4 = rot
      ? {
          qx: r4(rot.qx),
          qy: r4(rot.qy),
          qz: r4(rot.qz),
          qw: r4(rot.qw),
        }
      : undefined;
    const s4 = r4(scale);
    entities[key] = {
      domain: "presentation",
      Transform3D: {
        x,
        y: r4(y),
        z,
        ...rot4,
        ...(s4 !== 1 && { scaleX: s4, scaleY: s4, scaleZ: s4 }),
      },
      Model3D,
    };
    return;
  }

  if (bin) {
    entities[key + "-model"] = {
      domain: "presentation",
      parent: key,
      Transform3D: { z: pivot[2] * cellSize - 2 * hz },
      Model3D,
    };
  }

  if (opts.passThrough === "arch") {
    // Open walk-through hangar / med-tent: side wall colliders only
    entities[key] = {
      parent: "terrain",
      StaticTransform3D: {},
      Transform3D: { x, y, z, ...rot },
      presentation: {
        components: {
          Model3D,
          ...(scale !== 1 && { Transform3D: { scaleX: scale, scaleY: scale, scaleZ: scale } }),
        },
      },
    };
    const wallT = Math.max(0.25, hx * 0.1);
    for (const side of [-1, 1]) {
      entities[key + (side < 0 ? "-l" : "-r")] = {
        parent: key,
        StaticTransform3D: {},
        Transform3D: {},
        Collider3D: { x: side * (hx - wallT), y: hy * 0.65, hx: wallT, hy: hy * 0.65, hz },
      };
    }
    return;
  }

  if (opts.passThrough === "gantry" || opts.passThrough === "bridge") {
    // Walk-under crane gantry or elevated pipe bridge: leg colliders only
    entities[key] = {
      parent: "terrain",
      StaticTransform3D: {},
      Transform3D: { x, y, z, ...rot },
      presentation: { components: { Model3D } },
    };
    const legW = 0.45;
    for (const side of [-1, 1]) {
      entities[key + (side < 0 ? "-l" : "-r")] = {
        parent: key,
        StaticTransform3D: {},
        Transform3D: {},
        Collider3D: { x: side * (hx - legW), y: hy, hx: legW, hy, hz: hz * 0.85 },
      };
    }
    return;
  }

  if (scale !== 1) {
    entities[key + "-model"] = {
      domain: "presentation",
      parent: key,
      Transform3D: { scaleX: scale, scaleY: scale, scaleZ: scale },
      Model3D,
    };
  }

  entities[key] = {
    parent: "terrain",
    StaticTransform3D: {},
    Transform3D: { x, y, z, ...rot },
    Collider3D: {
      hx: trunk ? 0.55 : hx,
      hy,
      hz: trunk ? 0.55 : hz,
      y: hy,
      z: bin ? -hz : hz - pivot[2] * cellSize * scale,
      ...(opts.surface && { surface: opts.surface }),
    },
    ...(!bin && scale === 1 && { presentation: { components: { Model3D } } }),
  };
}

function surfaceMark(
  key: string,
  x: number,
  y: number,
  z: number,
  w: number,
  d: number,
  color: string,
  rotY = 0,
  roughness = 0.88,
) {
  entities[key] = {
    domain: "presentation",
    Transform3D: {
      x,
      y: y + 0.015,
      z,
      ...(rotY ? eulerYXZ(rotY) : {}),
      scaleX: w,
      scaleY: 0.02,
      scaleZ: d,
    },
    Primitive3D: { kind: "box", receiveShadow: true },
    Surface3D: { color, roughness },
  };
}

const ROOF_SLAB_MESHES = [
  "west-north-2-slab-mesh",
  "west-south-2-slab-mesh",
  "centre-north-2-slab-mesh",
  "centre-south-2-slab-mesh",
  "east-north-2-slab-mesh",
  "east-south-2-slab-mesh",
] as const;

const POI_VISUAL_THEME: Record<
  string,
  { readonly roof: string; readonly yard: string; readonly yardW: number; readonly yardD: number }
> = {
  airfield: { roof: "#6E8EA8", yard: "#373D44", yardW: 58, yardD: 34 },
  "rail-yard": { roof: "#8A735B", yard: "#49443C", yardW: 56, yardD: 34 },
  clinic: { roof: "#E6EDF4", yard: "#5B636B", yardW: 52, yardD: 34 },
  "solar-field": { roof: "#557CA6", yard: "#454944", yardW: 54, yardD: 34 },
  "tank-farm": { roof: "#C77D42", yard: "#4B4943", yardW: 52, yardD: 34 },
  sawmill: { roof: "#9E6C3E", yard: "#574837", yardW: 54, yardD: 34 },
  relay: { roof: "#788C6D", yard: "#484D47", yardW: 48, yardD: 30 },
  basin: { roof: "#4B939D", yard: "#465257", yardW: 46, yardD: 30 },
  "north-array": { roof: "#6C7785", yard: "#414851", yardW: 52, yardD: 34 },
  depot: { roof: "#B5583D", yard: "#3B4046", yardW: 56, yardD: 34 },
};

// 10 Distinct Voxel-Style POIs (human-scale 1.375x stations with 2.2 m doorways + bespoke landmark structures)
for (const site of map.districts) {
  const { id, x, y, z } = site;
  const theme = POI_VISUAL_THEME[id] ?? { roof: "#788492", yard: "#434C54", yardW: 48, yardD: 30 };
  const roofOverrides: Record<string, unknown> = {};
  for (const part of ROOF_SLAB_MESHES) {
    roofOverrides[part] = { SurfaceOverride3D: { fields: 1, tint: theme.roof } };
  }
  entities[id] = {
    prefab: "prefabs/station",
    overrides: {
      ...stationOverrides,
      ...roofOverrides,
      station: { Transform3D: { x, y, z } },
    },
  };
  // Roof tactical accent skylight / beacon pad (non-colliding presentation layer, unmistakable from 200 m)
  entities[id + "-roof-cap"] = {
    domain: "presentation",
    Transform3D: {
      x: x - 1.5,
      y: y + 6.52,
      z,
      scaleX: 7.4,
      scaleY: 0.16,
      scaleZ: 4.8,
    },
    Primitive3D: { kind: "box", receiveShadow: true },
    Surface3D: {
      color: id === "clinic" ? "#C9332A" : id === "depot" ? "#D4723B" : theme.roof,
      roughness: 0.65,
    },
  };
  // Architectural concrete foundation plinth (top at y - 0.02 m: strictly below floor slab, hides terrain recess)
  entities[id + "-plinth"] = {
    domain: "presentation",
    Transform3D: {
      x,
      y: y - 0.3,
      z,
      scaleX: 14.8 * stationScale,
      scaleY: 0.56,
      scaleZ: 10.0 * stationScale,
    },
    Primitive3D: { kind: "box", receiveShadow: true },
    Surface3D: { color: "#434C54", roughness: 0.88 },
  };
  // North & South doorway beveled concrete entry steps & exterior corner foliage trim
  for (const side of [-1, 1]) {
    const stepZ = z + side * (4.8 * stationScale + 1.05);
    entities[id + (side < 0 ? "-step-n" : "-step-s")] = {
      parent: "terrain",
      StaticTransform3D: {},
      Transform3D: { x, y: y - 0.09, z: stepZ },
      Collider3D: { hx: 1.85, hy: 0.08, hz: 1.25, surface: 260 },
    };
    entities[id + (side < 0 ? "-step-n-mesh" : "-step-s-mesh")] = {
      domain: "presentation",
      parent: id + (side < 0 ? "-step-n" : "-step-s"),
      Transform3D: { scaleX: 3.7, scaleY: 0.16, scaleZ: 2.1 },
      Primitive3D: { kind: "box", receiveShadow: true },
      Surface3D: { color: "#586168", roughness: 0.86 },
    };
    entities[id + (side < 0 ? "-apron-n" : "-apron-s")] = {
      domain: "presentation",
      Transform3D: {
        x,
        y: y - 0.2,
        z: z + side * (4.8 * stationScale + 1.6),
        scaleX: 4.3,
        scaleY: 0.12,
        scaleZ: 2.8,
      },
      Primitive3D: { kind: "box", receiveShadow: true },
      Surface3D: { color: "#495259", roughness: 0.88 },
    };
  }
  if (id !== "basin") {
    await prop(id + "-wall-shrub-nw", "bush-cluster", x - 11.2, z - 6.8, {
      solid: false,
      y: y - 0.24,
      scale: 0.9,
    });
    await prop(id + "-wall-shrub-ne", "bush-cluster", x + 11.2, z - 6.8, {
      solid: false,
      y: y - 0.24,
      scale: 0.85,
    });
    await prop(id + "-wall-shrub-sw", "bush-cluster", x - 11.6, z + 6.9, {
      solid: false,
      y: y - 0.14,
      scale: 0.72,
    });
    await prop(id + "-wall-shrub-se", "bush-cluster", x + 11.4, z + 6.9, {
      solid: false,
      y: y - 0.14,
      scale: 0.95,
    });
  }
  await prop(id + "-corner-rock-nw", "rock", x - 13.0, z - 8.0, {
    solid: false,
    rotY: 0.4,
    scale: 0.7,
    y: elevation(x - 13.0, z - 8.0) - 0.14,
  });
  await prop(id + "-corner-rock-se", "rock", x + 13.2, z + 8.4, {
    solid: false,
    rotY: 1.9,
    scale: 0.65,
    y: elevation(x + 13.2, z + 8.4) - 0.14,
  });
  for (const anchor of anchors(site)) {
    entities[id + "-" + anchor.name] = {
      Transform3D: { x: anchor.x, y: anchor.y, z: anchor.z },
      StaticTransform3D: {},
    };
  }
  const bin = binPosition(site);
  await prop(id + "-bin", "supply-bin", bin.x, bin.z, { y: bin.y });
  entities[id + "-bin-pad"] = {
    domain: "presentation",
    Transform3D: {
      x: bin.x,
      y: bin.y - 0.12,
      z: bin.z - 0.35,
      scaleX: 2.4,
      scaleY: 0.24,
      scaleZ: 1.8,
    },
    Primitive3D: { kind: "box", receiveShadow: true },
    Surface3D: { color: "#495259", roughness: 0.88 },
  };

  switch (id) {
    case "airfield": {
      // Extended tarmac runway + twin vaulted hangars + ATC watchtower + ops bunker + fuel & crash wreck
      surfaceMark(id + "-runway", x - 2, y + 0.045, z + 17, 64, 9.0, "#343A40", 0, 0.85);
      for (let s = -26; s <= 26; s += 8) {
        surfaceMark(id + "-stripe-" + (s + 26), x - 2 + s, y + 0.065, z + 17, 4, 0.38, "#DED6C6");
      }
      await prop(id + "-hangar-a", "hangar-arch", x - 18, z, {
        passThrough: "arch",
        rotY: Math.PI / 2,
      });
      await prop(id + "-hangar-b", "hangar-arch", x - 24, z, {
        passThrough: "arch",
        rotY: Math.PI / 2,
      });
      await prop(id + "-atc", "watchtower", x + 18, z - 8);
      await prop(id + "-ops", "bunker-shed", x + 22, z - 15, { rotY: -0.2 });
      await prop(id + "-radar", "watch", x - 14, z - 15, { rotY: 0.4 });
      await prop(id + "-fuel", "tank", x + 25, z + 3);
      await prop(id + "-wreck", "wreck", x - 26, z - 13, { rotY: 0.32 });
      await prop(id + "-tender", "truck", x + 16, z + 5, { rotY: -0.6 });
      await prop(id + "-cont", "container-teal", x - 27, z + 10, { rotY: 0.08 });
      await prop(id + "-bar-a", "barricade", x + 5, z + 11);
      await prop(id + "-bar-b", "barricade", x - 14, z + 11);
      await prop(id + "-rail-a", "guardrail", x + 20, z + 12, { solid: false });
      break;
    }
    case "rail-yard": {
      // Twin railway corridors + 4 coupled train cars + dual gantries + dispatch bunker + signal tower
      for (let i = 0; i < 4; i++) {
        await prop(id + "-track-n-" + i, "rail-track", x - 18 + i * 12, z - 11, {
          solid: false,
          y: y + 0.02,
        });
        await prop(id + "-track-s-" + i, "rail-track", x - 18 + i * 12, z + 12, {
          solid: false,
          y: y + 0.02,
        });
      }
      await prop(id + "-train-n1", "train", x - 15, z - 11);
      await prop(id + "-train-n2", "train", x + 9, z - 11);
      await prop(id + "-train-s1", "train", x + 12, z + 12);
      await prop(id + "-gantry-a", "gantry", x - 2, z - 11, {
        passThrough: "gantry",
        rotY: Math.PI / 2,
      });
      await prop(id + "-gantry-b", "gantry", x + 14, z + 12, {
        passThrough: "gantry",
        rotY: Math.PI / 2,
      });
      await prop(id + "-office", "bunker-shed", x - 23, z + 1, { rotY: Math.PI / 2 });
      await prop(id + "-tower", "watchtower", x + 23, z - 7);
      await prop(id + "-wtower", "water-tower", x + 23, z + 6);
      await prop(id + "-cargo-a", "container-teal", x - 16, z + 3, { rotY: 0.1 });
      await prop(id + "-cargo-b", "container-orange", x + 16, z - 3, { rotY: Math.PI / 2 });
      await prop(id + "-cover-a", "cargo-cover", x + 14, z + 3);
      await prop(id + "-truck", "truck", x + 4, z + 17, { rotY: 0.3 });
      break;
    }
    case "clinic": {
      // Triage bunker + 3 med tents + crimson/amber Helipad + water tower + beacon tower + ambulances
      await prop(id + "-helipad", "helipad", x + 21, z + 2, { solid: false, y: y + 0.02 });
      await prop(id + "-ward", "bunker-shed", x + 18, z - 10, { rotY: -0.25 });
      await prop(id + "-tent-a", "med-tent", x - 16, z - 3, { passThrough: "arch" });
      await prop(id + "-tent-b", "med-tent", x - 16, z + 4, { passThrough: "arch" });
      await prop(id + "-tent-c", "med-tent", x - 22, z - 10, {
        passThrough: "arch",
        rotY: Math.PI / 2,
      });
      await prop(id + "-cot-a", "field-cot", x - 16, z - 3);
      await prop(id + "-tower", "watchtower", x - 18, z + 14);
      await prop(id + "-wtower", "water-tower", x + 20, z + 13);
      await prop(id + "-amb-a", "truck", x + 12, z - 14, { rotY: 0.45 });
      await prop(id + "-amb-b", "truck", x - 4, z + 15, { rotY: -0.35 });
      await prop(id + "-gen", "generator", x - 21, z + 5);
      await prop(id + "-bar-a", "barricade", x + 5, z + 11);
      await prop(id + "-bar-b", "barricade", x - 4, z - 11);
      break;
    }
    case "solar-field": {
      // Expanded solar panel rows + inverter bunker + water tower + watchtower + substation
      for (let row = 0; row < 2; row++) {
        for (let col = 0; col < 4; col++) {
          await prop(
            id + "-panel-" + row + "-" + col,
            "solar",
            x - 19 + col * 8.0 + row * 30,
            z + (row === 0 ? -13 : 13),
          );
        }
      }
      await prop(id + "-shed", "bunker-shed", x - 20, z - 1, { rotY: Math.PI / 2 });
      await prop(id + "-tower", "watchtower", x - 22, z + 12);
      await prop(id + "-wtower", "water-tower", x + 22, z - 11);
      await prop(id + "-gen-a", "generator", x + 16, z - 2);
      await prop(id + "-gen-b", "generator", x - 15, z + 6);
      await prop(id + "-pylon-a", "sensor-pylon", x + 18, z + 12);
      await prop(id + "-pylon-b", "sensor-pylon", x - 18, z - 15);
      await prop(id + "-rail", "guardrail", x + 20, z + 4, { solid: false, rotY: Math.PI / 2 });
      break;
    }
    case "tank-farm": {
      // Clustered fuel silos + overhead pipe bridges + pump bunker + water tower + tanker truck
      await prop(id + "-tank-a", "tank", x + 15, z - 8);
      await prop(id + "-tank-b", "tank", x + 15, z + 4);
      await prop(id + "-tank-c", "tank", x - 15, z - 6);
      await prop(id + "-tank-d", "tank", x - 15, z + 6);
      await prop(id + "-bridge-a", "pipe-bridge", x + 15, z - 2, {
        passThrough: "bridge",
        rotY: Math.PI / 2,
      });
      await prop(id + "-bridge-b", "pipe-bridge", x - 15, z, {
        passThrough: "bridge",
        rotY: Math.PI / 2,
      });
      await prop(id + "-pump", "bunker-shed", x - 22, z - 13, { rotY: 0.2 });
      await prop(id + "-wtower", "water-tower", x + 22, z + 13);
      await prop(id + "-cont", "container-teal", x - 22, z + 13);
      await prop(id + "-truck", "truck", x + 4, z - 15, { rotY: 0.2 });
      await prop(id + "-drum-a", "drum", x + 4, z + 11);
      await prop(id + "-drum-b", "drum", x - 4, z + 11);
      await prop(id + "-bar-a", "barricade", x + 21, z - 2, { rotY: Math.PI / 2 });
      break;
    }
    case "sawmill": {
      // Mill workshop bunker + stacked lumber CQC lanes + timber log piles + loader gantry + fire tower
      await prop(id + "-mill", "bunker-shed", x + 20, z - 12, { rotY: -0.2 });
      await prop(id + "-tower", "watchtower", x + 22, z + 11);
      await prop(id + "-wtower", "water-tower", x - 22, z - 12);
      await prop(id + "-gantry", "gantry", x - 16, z - 1, { passThrough: "gantry" });
      await prop(id + "-lumber-a", "lumber-stack", x - 16, z - 6, { rotY: 0.15 });
      await prop(id + "-lumber-b", "lumber-stack", x - 16, z + 5, { rotY: -0.1 });
      await prop(id + "-lumber-c", "lumber-stack", x + 15, z - 3, { rotY: Math.PI / 2 });
      await prop(id + "-lumber-d", "lumber-stack", x + 10, z + 14, { rotY: 0.08 });
      await prop(id + "-logs-a", "logs", x + 15, z + 6);
      await prop(id + "-logs-b", "logs", x - 17, z + 12, { rotY: 0.4 });
      await prop(id + "-logs-c", "logs", x + 4, z - 12);
      await prop(id + "-truck-a", "truck", x + 18, z - 18, { rotY: -0.5 });
      await prop(id + "-truck-b", "truck", x - 21, z + 3, { rotY: 1.2 });
      break;
    }
    case "relay": {
      // Towering 12 m lattice comms mast + dual radar dishes + lookout tower + telemetry bunker
      await prop(id + "-mast", "comms-mast", x + 14, z - 3);
      await prop(id + "-tower", "watchtower", x - 14, z - 10);
      await prop(id + "-bunker", "bunker-shed", x + 18, z + 11, { rotY: 0.35 });
      await prop(id + "-dish-a", "dish", x - 18, z - 2, { rotY: 0.5 });
      await prop(id + "-dish-b", "dish", x + 14, z + 5, { rotY: -0.8 });
      await prop(id + "-dish-c", "dish", x - 14, z + 11, { rotY: 0.9 });
      await prop(id + "-gen", "generator", x - 19, z + 6);
      await prop(id + "-pylon", "sensor-pylon", x + 20, z - 12);
      await prop(id + "-term", "console", x + 5, z + 8);
      await prop(id + "-bar", "barricade", x - 4, z + 13);
      break;
    }
    case "basin": {
      // Hydro Basin research piers + spillway dam gates + hydro control bunker + water tower + lakeside cliffs
      await prop(id + "-pier-e", "basin-pier", x + 15, z + 1);
      await prop(id + "-pier-w", "basin-pier", x - 15, z - 2);
      await prop(id + "-pier-s", "basin-pier", x + 10, z + 15, { rotY: Math.PI / 2 });
      await prop(id + "-gate-a", "dam-gate", x - 18, z + 11, { rotY: 0.4 });
      await prop(id + "-gate-b", "dam-gate", x + 17, z - 12, { rotY: -0.6 });
      await prop(id + "-gate-c", "dam-gate", x - 18, z - 12, { rotY: 1.1 });
      await prop(id + "-gate-d", "dam-gate", x + 18, z + 12, { rotY: -0.25 });
      await prop(id + "-gate-e", "dam-gate", x + 1, z - 15, { rotY: 0.15 });
      await prop(id + "-control", "bunker-shed", x + 23, z - 14, { rotY: -0.3 });
      await prop(id + "-wtower", "water-tower", x - 24, z + 13);
      await prop(id + "-cont", "container-orange", x - 23, z - 13, { rotY: 0.2 });
      await prop(id + "-cliff-a", "cliff-slab", x + 24, z + 15, { rotY: -0.7 });
      break;
    }
    case "north-array": {
      // Deep-space listening dishes + comms mast + watchtower + bunker + sensor pylons
      await prop(id + "-dish-a", "dish", x - 15, z - 3, { rotY: 0.35 });
      await prop(id + "-dish-b", "dish", x + 15, z - 3, { rotY: -0.35 });
      await prop(id + "-dish-c", "dish", x, z - 13, { rotY: 0 });
      await prop(id + "-mast", "comms-mast", x + 19, z - 12);
      await prop(id + "-tower", "watchtower", x - 20, z - 13);
      await prop(id + "-bunker", "bunker-shed", x + 20, z + 12, { rotY: -0.2 });
      await prop(id + "-pylon-nw", "sensor-pylon", x - 19, z + 8);
      await prop(id + "-pylon-ne", "sensor-pylon", x + 19, z + 4);
      await prop(id + "-gen", "generator", x + 14, z + 8);
      await prop(id + "-bar", "barricade", x - 3, z + 13);
      break;
    }
    case "depot": {
      // Dual-bay container yard + stacked NW freight bay + dispatch bunker + water tower + 2 trucks
      await prop(id + "-cont-a", "container-teal", x + 15, z - 6, { rotY: Math.PI / 2 });
      await prop(id + "-cont-b", "container-orange", x + 15, z + 4, { rotY: Math.PI / 2 });
      await prop(id + "-cont-c", "container-teal", x - 15, z - 4, { rotY: Math.PI / 2 });
      await prop(id + "-cont-d", "container-orange", x - 15, z + 5, { rotY: Math.PI / 2 });
      await prop(id + "-cont-e", "container-orange", x + 21, z + 1, { rotY: Math.PI / 2 });
      await prop(id + "-bay-low", "container-teal", x - 6.5, z - 10.5);
      await prop(id + "-bay-high", "container-orange", x - 6.5, z - 10.5, { y: y + 2.6 });
      await prop(id + "-bay-gantry", "gantry", x - 6.5, z - 10.5, {
        passThrough: "gantry",
        y: y + 2.0,
      });
      await prop(id + "-office", "bunker-shed", x + 21, z - 13, { rotY: -0.15 });
      await prop(id + "-wtower", "water-tower", x - 21, z - 13);
      await prop(id + "-truck", "truck", x + 5, z + 11, { rotY: 0.25 });
      await prop(id + "-truck-b", "truck", x + 17, z + 14, { rotY: -0.7 });
      await prop(id + "-drum", "drum", x + 20, z - 5);
      await prop(id + "-cover", "cargo-cover", x - 20, z);
      await prop(id + "-bar", "barricade", x - 15, z + 14);
      // Immediate Depot west approach foreground tufts, mossy rocks & tactical cover (clear of (-10, -92) touchdown)
      for (const [k, fx, fz, sc, rot] of [
        ["a", x - 19, z - 7, 0.75, 0.4],
        ["b", x - 22, z - 17, 1.05, 1.7],
        ["c", x - 14, z - 15, 0.68, 2.5],
        ["d", x - 27, z - 6, 0.92, 0.9],
        ["e", x - 28, z + 7, 0.82, 2.1],
        ["f", x - 11, z + 16, 0.74, 1.2],
      ] as const) {
        if (isWaterExcluded(fx, fz)) continue;
        await prop(id + "-fg-shrub-" + k, "bush-cluster", fx, fz, {
          solid: false,
          rotY: rot,
          scale: sc,
          y: elevation(fx, fz) - 0.06,
        });
      }
      if (!isWaterExcluded(x - 24, z - 8)) {
        await prop(id + "-fg-rock-a", "rock", x - 24, z - 8, {
          solid: false,
          rotY: 0.8,
          scale: 0.85,
          y: elevation(x - 24, z - 8) - 0.14,
        });
      }
      if (!isWaterExcluded(x - 17, z - 16)) {
        await prop(id + "-fg-rock-b", "rock", x - 17, z - 16, {
          solid: false,
          rotY: 2.3,
          scale: 0.72,
          y: elevation(x - 17, z - 16) - 0.14,
        });
      }
      await prop(id + "-fg-cover-w", "barricade", x - 23, z - 12, { rotY: 0.35 });
      break;
    }
  }
}

// Upgraded roadside tactical waystations
for (const [i, site] of map.outposts.entries()) {
  await prop("post-" + i, "watch", site.x + 8, site.z);
  await prop("post-shed-" + i, "bunker-shed", site.x - 8, site.z - 5, { rotY: 0.35 });
  await prop("post-screen-" + i, "cargo-cover", site.x - 6, site.z + 3);
  await prop("post-bar-" + i, "barricade", site.x + 4, site.z + 5, { rotY: 0.2 });
  await prop("post-drum-" + i, "drum", site.x + 11, site.z - 4);
}

// Elevated steel-girder road bridges across the canyon river gorge
for (const [i, crossing] of bridgeCrossings().entries()) {
  await prop("river-bridge-" + i, "bridge-deck", crossing.x, crossing.z, {
    solid: false,
    rotY: crossing.rotY,
    y: elevation(crossing.x, crossing.z) + 0.06,
  });
}

// Seeded highland pine groves, lush slope forests, canyon cliffs, shrubs & roadside infrastructure
const forestRng = createRng(0x5a11fe);
function distToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number) {
  const vx = bx - ax,
    vz = bz - az;
  const lenSq = vx * vx + vz * vz;
  const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / lenSq)) : 0;
  return detHypot(px - (ax + t * vx), pz - (az + t * vz));
}
function isWaterExcluded(x: number, z: number) {
  return (
    detHypot(x - BASIN_X, z - BASIN_Z) < BASIN_RADIUS + 5.5 ||
    elevation(x, z) <= BASIN_SURFACE_Y + 0.15 ||
    basinMaskAt(x, z) > 0.22 ||
    riverDistAt(x, z) < 5.5
  );
}
const placedForest: { x: number; z: number; minGap: number }[] = [];
function isClearForProp(
  x: number,
  z: number,
  kind: string,
  roadMargin = 7.5,
  maxSlopeOverride?: number,
) {
  if (Math.abs(x) > 244 || Math.abs(z) > 244) return false;
  const padX = kind === "bush-cluster" ? 14 : kind === "rock" || kind === "cliff-slab" ? 22 : 27;
  const padZ = kind === "bush-cluster" ? 10 : kind === "rock" || kind === "cliff-slab" ? 17 : 21;
  if (map.districts.some((d) => Math.abs(d.x - x) < padX && Math.abs(d.z - z) < padZ)) return false;
  // Preserve every district's paired skydive landing points (x ± 1, z + 16) and doorway lanes
  if (map.districts.some((d) => Math.abs(d.x - x) < 6 && Math.abs(d.z + 16 - z) < 6)) return false;
  if (map.districts.some((d) => Math.abs(d.x - x) < 5 && Math.abs(d.z - z) < 13)) return false;
  if (map.outposts.some((o) => Math.abs(o.x - x) < 16 && Math.abs(o.z - z) < 12)) return false;
  if (isWaterExcluded(x, z)) return false;
  if (
    map.roads.some(({ from, to }) => distToSegment(x, z, from.x, from.z, to.x, to.z) < roadMargin)
  )
    return false;
  if (distToSegment(x, z, -184, -96, 0, -32) < (kind === "bush-cluster" ? 6 : 20)) return false;
  if (distToSegment(x, z, -200, -76, 0, -38) < (kind === "bush-cluster" ? 6 : 20)) return false;
  // Keep Depot west touchdown center open for skydive ground preview while framing edges richly
  if (detHypot(x - -10, z - -92) < 6) return false;
  const slopeX = Math.abs(elevation(x + 2, z) - elevation(x - 2, z)) / 4;
  const slopeZ = Math.abs(elevation(x, z + 2) - elevation(x, z - 2)) / 4;
  const maxSlope = maxSlopeOverride ?? (kind === "rock" || kind === "cliff-slab" ? 0.42 : 0.56);
  if (detHypot(slopeX, slopeZ) > maxSlope) return false;
  // Preserve rim-to-rim elevation probe column and patrol/rescue test corridors
  if (Math.abs(x - 220) < 6) return false;
  if (x >= 88 && x <= 148 && z >= 24 && z <= 40) return false;
  if (detHypot(x - -183, z - -80) < 8) return false;
  const gap = kind === "bush-cluster" ? 2.1 : kind === "rock" ? 3.4 : 4.2;
  if (placedForest.some((p) => detHypot(p.x - x, p.z - z) < Math.min(gap, p.minGap))) return false;
  return true;
}

// 1A. Solid tactical tree trunks & fallen logs (clean axis-aligned / low-slope cover for navmesh stability)
let forestCount = 0;
for (let attempt = 0; attempt < 560 && placedForest.length < 210; attempt++) {
  const gx = -236 + forestRng() * 472;
  const gz = -236 + forestRng() * 472;
  const clusterSize = 3 + Math.floor(forestRng() * 4);
  for (let m = 0; m < clusterSize && placedForest.length < 210; m++) {
    const r = m === 0 ? 0 : 4.8 + forestRng() * 13;
    const theta = forestRng() * Math.PI * 2;
    const x = Math.round(gx + detCos(theta) * r);
    const z = Math.round(gz + detSin(theta) * r);
    const roll = forestRng();
    const kind = roll < 0.56 ? "spruce" : roll < 0.86 ? "fir" : "logs";
    if (!isClearForProp(x, z, kind, 8.2, 0.34)) continue;
    placedForest.push({ x, z, minGap: 5.4 });
    const scale = kind === "logs" ? 0.95 + forestRng() * 0.25 : 0.82 + forestRng() * 0.46;
    await prop("grove-" + forestCount++, kind, x, z, {
      rotY: forestRng() * Math.PI * 2,
      scale,
      y: elevation(x, z) - 0.05,
      ...(kind === "spruce" || kind === "fir" ? { castShadow: detHypot(x, z) <= 155 } : {}),
    });
  }
}

// 1B. Lush GPU-instanced multi-scale hillside & foothill pine groves (solid: false, zero navmesh overhead)
let lushCount = 0;
for (let attempt = 0; attempt < 1600 && lushCount < 620; attempt++) {
  const gx = -240 + forestRng() * 480;
  const gz = -240 + forestRng() * 480;
  const clusterSize = 4 + Math.floor(forestRng() * 6);
  for (let m = 0; m < clusterSize && lushCount < 620; m++) {
    const r = m === 0 ? 0 : 3.2 + forestRng() * 15;
    const theta = forestRng() * Math.PI * 2;
    const x = Math.round(gx + detCos(theta) * r);
    const z = Math.round(gz + detSin(theta) * r);
    const kind = forestRng() < 0.62 ? "spruce" : "fir";
    if (!isClearForProp(x, z, kind, 6.4, 0.62)) continue;
    placedForest.push({ x, z, minGap: 3.8 });
    const scale = 0.8 + forestRng() * 0.48;
    await prop("lush-" + lushCount++, kind, x, z, {
      solid: false,
      castShadow: false,
      rotY: forestRng() * Math.PI * 2,
      scale,
      y: elevation(x, z) - 0.06,
    });
  }
}

// 2. Dense highland undergrowth & dry shoreline scrub (solid: false, GPU-instanced)
let bushCount = 0;
for (let i = 0; i < 32; i++) {
  const ang = (i / 32) * Math.PI * 2 + 0.15;
  const rad = BASIN_RADIUS + 5.5 + (i % 4) * 2.1;
  const sx = Math.round(BASIN_X + detCos(ang) * rad);
  const sz = Math.round(BASIN_Z + detSin(ang) * rad);
  if (detHypot(sx - BASIN_X, sz - (BASIN_Z + 16)) < 6) continue;
  if (map.roads.some(({ from, to }) => distToSegment(sx, sz, from.x, from.z, to.x, to.z) < 5.2))
    continue;
  if (isWaterExcluded(sx, sz)) continue;
  const shoreKind = i % 4 === 0 ? "rock" : "bush-cluster";
  await prop("basin-shore-shrub-" + i, shoreKind, sx, sz, {
    solid: false,
    rotY: ang * 1.7,
    scale: shoreKind === "rock" ? 0.72 + (i % 2) * 0.28 : 0.75 + (i % 3) * 0.28,
    y: elevation(sx, sz) - (shoreKind === "rock" ? 0.14 : 0.05),
  });
}
for (let attempt = 0; attempt < 3400 && bushCount < 1050; attempt++) {
  const bx = Math.round(-240 + forestRng() * 480);
  const bz = Math.round(-240 + forestRng() * 480);
  if (!isClearForProp(bx, bz, "bush-cluster", 4.6, 0.62)) continue;
  placedForest.push({ x: bx, z: bz, minGap: 2.1 });
  await prop("bush-" + bushCount++, "bush-cluster", bx, bz, {
    solid: false,
    rotY: forestRng() * Math.PI * 2,
    scale: 0.68 + forestRng() * 0.86,
    y: elevation(bx, bz) - 0.05,
  });
}

// 2B. Riverbank boulder chains & canyon slope cliff-slab outcrops (solid: false, GPU-instanced)
let bankCount = 0;
for (let attempt = 0; attempt < 1800 && bankCount < 140; attempt++) {
  const rx = Math.round(-230 + forestRng() * 460);
  const rz = Math.round(-230 + forestRng() * 460);
  const rDist = riverDistAt(rx, rz);
  if (rDist < 5.8 || rDist > 13.5) continue;
  if (!isClearForProp(rx, rz, "rock", 5.8, 0.65)) continue;
  placedForest.push({ x: rx, z: rz, minGap: 3.4 });
  const kind = forestRng() < 0.72 ? "rock" : "cliff-slab";
  await prop("bank-" + bankCount++, kind, rx, rz, {
    solid: false,
    castShadow: false,
    rotY: forestRng() * Math.PI * 2,
    scale: kind === "rock" ? 0.85 + forestRng() * 0.85 : 0.88 + forestRng() * 0.55,
    y: elevation(rx, rz) - 0.16,
  });
}
let cliffCount = 0;
for (let attempt = 0; attempt < 1800 && cliffCount < 130; attempt++) {
  const cx = Math.round(-240 + forestRng() * 480);
  const cz = Math.round(-240 + forestRng() * 480);
  const slopeX = Math.abs(elevation(cx + 2, cz) - elevation(cx - 2, cz)) / 4;
  const slopeZ = Math.abs(elevation(cx, cz + 2) - elevation(cx, cz - 2)) / 4;
  if (detHypot(slopeX, slopeZ) < 0.14) continue;
  if (!isClearForProp(cx, cz, "cliff-slab", 6.2, 0.75)) continue;
  placedForest.push({ x: cx, z: cz, minGap: 4.5 });
  const kind = forestRng() < 0.62 ? "cliff-slab" : "rock";
  await prop("canyon-cliff-" + cliffCount++, kind, cx, cz, {
    solid: false,
    castShadow: false,
    rotY: forestRng() * Math.PI * 2,
    scale: kind === "cliff-slab" ? 0.95 + forestRng() * 0.65 : 1.05 + forestRng() * 0.85,
    y: elevation(cx, cz) - 0.18,
  });
}

// 2C. Dense POI compound perimeter dressing (tactical cover crates, barrels, logs, poles, boulders & framing trees)
let dressCount = 0;
const dressSlots: readonly (readonly [number, number, string])[] = [
  [-28, -14, "spruce"],
  [28, -14, "fir"],
  [-29, 12, "fir"],
  [29, 12, "spruce"],
  [-18, -19, "cargo-cover"],
  [18, -19, "barricade"],
  [-21, 18, "logs"],
  [21, 18, "cargo-cover"],
  [-31, -2, "utility-pole"],
  [31, 2, "utility-pole"],
  [-26, -19, "rock"],
  [26, -19, "rock"],
  [-27, 17, "rock"],
  [27, 17, "rock"],
  [-14, -17, "bush-cluster"],
  [14, -17, "bush-cluster"],
  [-15, 17, "bush-cluster"],
  [15, 17, "bush-cluster"],
  [-25, -7, "drum"],
  [25, 7, "drum"],
];
for (const site of map.districts) {
  for (const [dx, dz, kind] of dressSlots) {
    const px = Math.round(site.x + dx);
    const pz = Math.round(site.z + dz);
    if (Math.abs(px) > 244 || Math.abs(pz) > 244) continue;
    if (detHypot(px - site.x, pz - (site.z + 16)) < 6.5) continue;
    if (detHypot(px - (site.x - 5.5 * stationScale), pz - (site.z + 7.5 * stationScale)) < 4.5)
      continue;
    if (Math.abs(px - 220) < 6 || (px >= 88 && px <= 148 && pz >= 24 && pz <= 40)) continue;
    if (detHypot(px - -183, pz - -80) < 8 || detHypot(px - -10, pz - -92) < 6) continue;
    if (map.roads.some(({ from, to }) => distToSegment(px, pz, from.x, from.z, to.x, to.z) < 4.8))
      continue;
    if (isWaterExcluded(px, pz)) continue;
    const isTree = kind === "spruce" || kind === "fir";
    const scale = isTree
      ? 0.84 + forestRng() * 0.42
      : kind === "bush-cluster"
        ? 0.78 + forestRng() * 0.55
        : kind === "rock"
          ? 0.75 + forestRng() * 0.5
          : 1.0;
    await prop("poi-dress-" + dressCount++, kind, px, pz, {
      solid: false,
      castShadow: false,
      rotY: forestRng() * Math.PI * 2,
      scale,
      y: elevation(px, pz) - (kind === "rock" ? 0.14 : 0.04),
    });
  }
}

// 3. Roadside power utility poles, guardrails, tactical barriers & verge cover
let barrierCount = 0;
let poleCount = 0;
let railCount = 0;
let vergeCount = 0;
for (const [idx, { from, to }] of map.roads.entries()) {
  const dx = to.x - from.x,
    dz = to.z - from.z;
  const len = detHypot(dx, dz);
  const nx = -dz / len;
  const nz = dx / len;
  const roadYaw = Math.atan2(dx, dz);

  // Utility poles & verge dressing along every ~30 m of road (solid: false -> crisp road lines without bot snags)
  const steps = Math.max(2, Math.floor(len / 30));
  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    const px = Math.round(from.x + dx * t + nx * 6.2);
    const pz = Math.round(from.z + dz * t + nz * 6.2);
    if (
      Math.abs(px - 220) < 6 ||
      (px >= 88 && px <= 148 && pz >= 24 && pz <= 40) ||
      detHypot(px - -183, pz - -80) < 8 ||
      map.districts.some((d) => Math.abs(d.x - px) < 33 && Math.abs(d.z - pz) < 25) ||
      isWaterExcluded(px, pz)
    )
      continue;
    await prop("pole-" + poleCount++, "utility-pole", px, pz, {
      solid: false,
      rotY: roadYaw + Math.PI / 2,
    });
    if (s % 2 === 1) {
      const rx = Math.round(from.x + dx * t - nx * 4.4);
      const rz = Math.round(from.z + dz * t - nz * 4.4);
      if (
        Math.abs(rx - 220) >= 6 &&
        !(rx >= 88 && rx <= 148 && rz >= 24 && rz <= 40) &&
        detHypot(rx - -183, rz - -80) >= 8 &&
        !map.districts.some((d) => Math.abs(d.x - rx) < 34 && Math.abs(d.z - rz) < 26) &&
        !isWaterExcluded(rx, rz)
      ) {
        await prop("guard-" + railCount++, "guardrail", rx, rz, {
          solid: false,
          rotY: roadYaw + Math.PI / 2,
        });
      }
    }
    const vx = Math.round(from.x + dx * t + nx * (s % 2 === 0 ? -7.2 : 8.0));
    const vz = Math.round(from.z + dz * t + nz * (s % 2 === 0 ? -7.2 : 8.0));
    if (
      Math.abs(vx - 220) >= 6 &&
      !(vx >= 88 && vx <= 148 && vz >= 24 && vz <= 40) &&
      detHypot(vx - -183, vz - -80) >= 8 &&
      !map.districts.some((d) => Math.abs(d.x - vx) < 32 && Math.abs(d.z - vz) < 24) &&
      !isWaterExcluded(vx, vz)
    ) {
      const vKind = s % 3 === 0 ? "logs" : s % 2 === 0 ? "rock" : "bush-cluster";
      await prop("road-verge-" + vergeCount++, vKind, vx, vz, {
        solid: false,
        castShadow: false,
        rotY: roadYaw + (s % 3) * 0.4,
        scale: vKind === "bush-cluster" ? 0.85 : vKind === "rock" ? 0.78 : 1.0,
        y: elevation(vx, vz) - (vKind === "rock" ? 0.14 : 0.04),
      });
    }
  }

  if (len < 70) continue;
  const t = 0.44 + ((idx % 3) - 1) * 0.08;
  const mx = from.x + dx * t;
  const mz = from.z + dz * t;
  const side = idx % 2 === 0 ? 1 : -1;
  const bx = Math.round(mx + nx * 5.8 * side);
  const bz = Math.round(mz + nz * 5.8 * side);
  if (
    Math.abs(bx - 220) < 6 ||
    (bx >= 88 && bx <= 148 && bz >= 24 && bz <= 40) ||
    detHypot(bx - -183, bz - -80) < 8 ||
    map.districts.some((d) => Math.abs(d.x - bx) < 34 && Math.abs(d.z - bz) < 26) ||
    detHypot(bx - BASIN_X, bz - BASIN_Z) < BASIN_RADIUS + 4
  )
    continue;
  await prop("road-cover-" + barrierCount++, "barricade", bx, bz, {
    castShadow: false,
    rotY: roadYaw + Math.PI / 2,
  });
}

// 4. Outer canyon ridge pine forests & rugged sandstone cliff shelves (solid: false, GPU-instanced)
let ridgeCount = 0;
for (let attempt = 0; attempt < 1500 && ridgeCount < 340; attempt++) {
  const rx = Math.round(-248 + forestRng() * 496);
  const rz = Math.round(-248 + forestRng() * 496);
  if (detHypot(rx / 256, rz / 256) < 0.52) continue;
  if (!isClearForProp(rx, rz, "spruce", 5.8, 0.72)) continue;
  const kind = forestRng() < 0.54 ? "spruce" : forestRng() < 0.78 ? "fir" : "cliff-slab";
  await prop("ridge-" + ridgeCount++, kind, rx, rz, {
    solid: false,
    castShadow: false,
    rotY: forestRng() * Math.PI * 2,
    scale: kind === "cliff-slab" ? 1.0 + forestRng() * 0.65 : 0.82 + forestRng() * 0.46,
    y: elevation(rx, rz) - 0.08,
  });
}

for (const round of [2, 4]) {
  entities["package-" + round] = {
    Transform3D: {},
    presentation: {
      components: { Model3D: { source: "care-package.voxel", visible: false, castShadow: true } },
    },
  };
}

await save(valleyScene, { entities });
const { documents } = await loadDocuments({ readText }, registry, [valleyScene]);
const { valley } = bakeDocumentMaps3D(navigation3D, documents, registry);
process.stdout.write(valley!.digest + "\n");
