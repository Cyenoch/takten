// bun examples/frostline/scripts/valley.ts
import { createTestGame } from "@takten/build/testing";
import { bakeDocumentMaps3D } from "@takten/build/navigation3d";
import { loadDocuments } from "@takten/scene";
import { Tables } from "@takten/tables";
import { navigation3D, registry } from "../src/authoring";
import { createRng, detAtan2, detCos, detHypot, detSin } from "@takten/math";

const root = import.meta.dir + "/../";
const readText = (path: string) => Bun.file(root + path).text();
const game = await createTestGame(import.meta.dir, { record: false });
const { anchors, binPosition, valleyMap, valleyScene, stationScale, relief, elevation } =
  await import("../src/royale/valley");
const map = valleyMap(game.app.get(Tables));
await game.close();

// Broaden the footprint for a 0.5 m outdoor raster while keeping the 3.2 m storey,
// exact riser heights and model/solid alignment. Physical transforms must be rigid.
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
const overrides: Record<string, unknown> = {};
for (const [key, part] of Object.entries(station.entities)) {
  const Transform3D: Record<string, number> = {};
  for (const axis of ["x", "z"])
    if (part.Transform3D[axis]) Transform3D[axis] = part.Transform3D[axis]! * stationScale;
  if (part.domain && !key.startsWith("light-"))
    Transform3D.scaleX = Transform3D.scaleZ = stationScale;
  const Collider3D: Record<string, number> = {};
  if (part.Collider3D)
    for (const axis of ["x", "z", "hx", "hz"])
      if (part.Collider3D[axis]) Collider3D[axis] = part.Collider3D[axis]! * stationScale;
  if (Object.keys(Transform3D).length || part.Collider3D)
    overrides[key] = {
      ...(Object.keys(Transform3D).length && { Transform3D }),
      ...(part.Collider3D && { Collider3D }),
    };
}
const save = (file: string, data: object) =>
  Bun.write(root + file, JSON.stringify(data, null, 2) + "\n");

function eulerYXZ(yaw: number, pitch: number, roll = 0) {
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

const sunRotation = eulerYXZ(0.52, -0.95);
const entities: Record<string, unknown> = {
  match: { Transform3D: {} },
  overview: {
    domain: "presentation",
    Transform3D: { y: 400, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 },
    Camera3D: { projection: "orthographic", height: 528, near: 1, far: 500, layerMask: "world" },
  },
  terrain: { Transform3D: {}, StaticTransform3D: {}, RigidBody3D: { type: "fixed" } },
  sky: {
    domain: "presentation",
    Transform3D: {},
    Light3D: {
      kind: "hemisphere",
      intensity: 1.08,
      color: "#D6ECFF",
      groundColor: "#5C7896",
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
function slab(
  key: string,
  x: number,
  z: number,
  width: number,
  depth: number,
  angle: number,
  color: string,
  solid: boolean,
  options?: {
    yOffset?: number;
    roughness?: number;
    metalness?: number;
    receiveShadow?: boolean;
  },
) {
  const y = elevation(z);
  const run = solid ? depth : depth * Math.abs(detCos(angle));
  const pitch = run < 0.001 ? 0 : detAtan2(elevation(z - run / 2) - elevation(z + run / 2), run);
  const qx = detSin(pitch / 2),
    qw = detCos(pitch / 2);
  const scaleZ = solid
    ? depth / detCos(pitch)
    : detHypot(depth * detSin(angle), run / detCos(pitch));
  if (!solid) angle = detAtan2(detSin(angle), detCos(angle) / detCos(pitch));
  const transform = { x, z, y, qx, qw };
  if (solid)
    entities[key] = {
      parent: "terrain",
      StaticTransform3D: {},
      Transform3D: transform,
      Collider3D: { y: -0.25, hx: width / 2, hy: 0.25, hz: scaleZ / 2 },
    };
  entities[key + "-surface"] = {
    domain: "presentation",
    Transform3D: {
      ...transform,
      y: y + (options?.yOffset ?? (solid ? 0 : 0.012)),
      qx: qx * detCos(angle / 2),
      qy: qw * detSin(angle / 2),
      qz: qx * detSin(angle / 2),
      qw: qw * detCos(angle / 2),
      scaleX: width,
      scaleY: 0.01,
      scaleZ,
    },
    Primitive3D: { kind: "box", receiveShadow: options?.receiveShadow ?? true },
    Surface3D: {
      color,
      roughness: options?.roughness ?? 0.9,
      ...(options?.metalness ? { metalness: options.metalness } : {}),
    },
  };
}
function snowTone(lowY: number, highY: number) {
  if (lowY !== highY) return { color: "#B8CFE0", roughness: 0.8 };
  if (lowY >= 18) return { color: "#E4F0F7", roughness: 0.88 };
  if (lowY >= 14) return { color: "#DCEBF4", roughness: 0.88 };
  if (lowY >= 7) return { color: "#CFE2EE", roughness: 0.9 };
  return { color: "#C6DCEB", roughness: 0.9 };
}
for (let i = 1; i < relief.length; i++) {
  const [a, lowY] = relief[i - 1]!,
    [b, highY] = relief[i]!;
  const tone = snowTone(lowY, highY);
  slab("snow-" + i, 0, (a + b) / 2, 512, b - a, 0, tone.color, true, {
    roughness: tone.roughness,
  });
  // Seamless outer alpine snow aprons beyond ±256 m (presentation-only, zero colliders)
  const stripZ = (a + b) / 2;
  const stripDepth = b - a;
  const stripY = elevation(stripZ);
  const stripPitch = detAtan2(lowY - highY, stripDepth);
  const stripScaleZ = stripDepth / detCos(stripPitch);
  const sqx = detSin(stripPitch / 2),
    sqw = detCos(stripPitch / 2);
  for (const side of [-1, 1]) {
    entities["skirt-x-" + i + "-" + (side < 0 ? "w" : "e")] = {
      domain: "presentation",
      Transform3D: {
        x: side * 616,
        y: stripY,
        z: stripZ,
        qx: sqx,
        qw: sqw,
        scaleX: 720,
        scaleY: 0.02,
        scaleZ: stripScaleZ + 0.5,
      },
      Primitive3D: { kind: "box", receiveShadow: false },
      Surface3D: { color: tone.color, roughness: tone.roughness },
    };
  }
}
for (const side of [-1, 1]) {
  entities["skirt-z-" + (side < 0 ? "n" : "s")] = {
    domain: "presentation",
    Transform3D: {
      x: 0,
      y: 20,
      z: side * 616,
      scaleX: 1952,
      scaleY: 0.02,
      scaleZ: 720,
    },
    Primitive3D: { kind: "box", receiveShadow: false },
    Surface3D: { color: "#E4F0F7", roughness: 0.88 },
  };
}
// Gentle rising alpine basin valley walls beyond ±272 m (4 broad snow slopes = 48 triangles total)
const wallSlope = 0.16;
const wallSpan = 340;
const wallRise = detSin(wallSlope) * wallSpan;
const wallMidDist = 272 + (detCos(wallSlope) * wallSpan) / 2;
entities["basin-wall-n"] = {
  domain: "presentation",
  Transform3D: {
    x: 0,
    y: 20 + wallRise * 0.5,
    z: -wallMidDist,
    ...eulerYXZ(0, wallSlope, 0),
    scaleX: 1960,
    scaleY: 0.04,
    scaleZ: wallSpan,
  },
  Primitive3D: { kind: "box", receiveShadow: false },
  Surface3D: { color: "#D6E7F2", roughness: 0.9 },
};
entities["basin-wall-s"] = {
  domain: "presentation",
  Transform3D: {
    x: 0,
    y: 20 + wallRise * 0.5,
    z: wallMidDist,
    ...eulerYXZ(0, -wallSlope, 0),
    scaleX: 1960,
    scaleY: 0.04,
    scaleZ: wallSpan,
  },
  Primitive3D: { kind: "box", receiveShadow: false },
  Surface3D: { color: "#DDECF6", roughness: 0.9 },
};
entities["basin-wall-w"] = {
  domain: "presentation",
  Transform3D: {
    x: -wallMidDist,
    y: wallRise * 0.5,
    z: 0,
    ...eulerYXZ(0, 0, -wallSlope),
    scaleX: wallSpan,
    scaleY: 0.04,
    scaleZ: 1280,
  },
  Primitive3D: { kind: "box", receiveShadow: false },
  Surface3D: { color: "#CFE2EE", roughness: 0.9 },
};
entities["basin-wall-e"] = {
  domain: "presentation",
  Transform3D: {
    x: wallMidDist,
    y: wallRise * 0.5,
    z: 0,
    ...eulerYXZ(0, 0, wallSlope),
    scaleX: wallSpan,
    scaleY: 0.04,
    scaleZ: 1280,
  },
  Primitive3D: { kind: "box", receiveShadow: false },
  Surface3D: { color: "#D8E9F4", roughness: 0.9 },
};

// Voxel-cohesive alpine mountain crags (scaled rock.voxel) & outer timberline pines (spruce-far.voxel)
const mountainRng = createRng(0xf8057);
function wallBaseY(x: number, z: number) {
  const clampedZ = Math.max(-256, Math.min(256, z));
  const rimY = elevation(clampedZ);
  const outX = Math.max(0, Math.abs(x) - 272);
  const outZ = Math.max(0, Math.abs(z) - 272);
  return rimY + Math.max(outX, outZ) * detSin(wallSlope) * 0.85;
}
let peakIndex = 0;
function addAlpineCrag(cx: number, cz: number, scaleXZ: number, scaleY: number) {
  const id = peakIndex++;
  const baseY = wallBaseY(cx, cz) - 2;
  entities["alpine-crag-" + id] = {
    domain: "presentation",
    Transform3D: {
      x: cx,
      y: baseY,
      z: cz,
      ...eulerYXZ(mountainRng() * Math.PI * 2, 0, 0),
      scaleX: scaleXZ,
      scaleY,
      scaleZ: scaleXZ * (0.8 + mountainRng() * 0.4),
    },
    Model3D: { source: "rock.voxel", castShadow: false, receiveShadow: false },
  };
}
// Staggered alpine rock crag chains along the rising basin rim walls
for (let i = 0; i < 12; i++) {
  const t = -310 + i * 56 + (mountainRng() - 0.5) * 18;
  for (const side of [-1, 1]) {
    addAlpineCrag(
      t,
      side * (302 + mountainRng() * 68),
      8 + mountainRng() * 7,
      10 + mountainRng() * 9,
    );
    addAlpineCrag(
      side * (302 + mountainRng() * 68),
      t,
      8 + mountainRng() * 7,
      10 + mountainRng() * 9,
    );
  }
}
// High backdrop peaks along the outer caldera ring for carrier & skydive framing
for (let i = 0; i < 12; i++) {
  const angle = (i * Math.PI * 2) / 12 + 0.15;
  const dist = 420 + mountainRng() * 80;
  addAlpineCrag(
    detCos(angle) * dist,
    detSin(angle) * dist,
    13 + mountainRng() * 9,
    16 + mountainRng() * 12,
  );
}
// Outer alpine timberline pine clusters framing the playable ±256 m rim
let rimDecor = 0;
for (let cluster = 0; cluster < 24; cluster++) {
  const edge = cluster % 4;
  const along = -245 + mountainRng() * 490;
  const out = 266 + mountainRng() * 44;
  const cx = edge === 0 ? -out : edge === 1 ? out : along;
  const cz = edge === 2 ? -out : edge === 3 ? out : along;
  const count = 2 + Math.floor(mountainRng() * 3);
  for (let m = 0; m < count; m++) {
    const px = cx + (mountainRng() - 0.5) * 22;
    const pz = cz + (mountainRng() - 0.5) * 22;
    if (Math.abs(px) < 260 && Math.abs(pz) < 260) continue;
    const scale = 1.0 + mountainRng() * 0.55;
    entities["rim-pine-" + rimDecor++] = {
      domain: "presentation",
      Transform3D: {
        x: px,
        y: wallBaseY(px, pz) - 0.4,
        z: pz,
        scaleX: scale,
        scaleY: scale,
        scaleZ: scale,
      },
      Model3D: { source: "spruce-far.voxel", castShadow: false, receiveShadow: false },
    };
  }
}
// Soft organic snowdrift contour patches inside the valley (presentation-only, zero colliders)
const driftRng = createRng(0xd81f7);
for (let i = 0; i < 14; i++) {
  const dx = -220 + driftRng() * 440;
  const dz = -220 + driftRng() * 440;
  let flat = false;
  for (let r = 1; r < relief.length; r++) {
    const [a, lowY] = relief[r - 1]!,
      [b, highY] = relief[r]!;
    if (dz > a + 10 && dz < b - 10 && lowY === highY) {
      flat = true;
      break;
    }
  }
  if (!flat) continue;
  if (Math.abs(dx - -104) < 34 && Math.abs(dz - 32) < 34) continue;
  entities["snowdrift-" + i] = {
    domain: "presentation",
    Transform3D: {
      x: dx,
      y: elevation(dz) + 0.004,
      z: dz,
      ...eulerYXZ(driftRng() * Math.PI, 0, 0),
      scaleX: 16 + driftRng() * 24,
      scaleY: 0.01,
      scaleZ: 9 + driftRng() * 14,
    },
    Primitive3D: { kind: "cylinder", receiveShadow: true },
    Surface3D: { color: i % 2 === 0 ? "#E6F2F9" : "#C4D9E8", roughness: 0.9 },
  };
}
// Frozen Ice Lake visual landmark matching the ice friction zone at (-104, 32)
const iceLake = map.districts.find((d) => d.id === "ice-lake");
if (iceLake) {
  slab("ice-lake-shore", iceLake.x, iceLake.z, 48, 48, 0.14, "#9CCAE3", false, {
    yOffset: 0.008,
    roughness: 0.34,
  });
  slab("ice-lake-sheet", iceLake.x, iceLake.z, 42, 42, 0, "#6BB5DC", false, {
    yOffset: 0.014,
    roughness: 0.14,
    metalness: 0.08,
  });
  slab("ice-lake-core", iceLake.x + 2, iceLake.z - 2, 26, 22, 0.36, "#4E98C2", false, {
    yOffset: 0.02,
    roughness: 0.1,
    metalness: 0.12,
  });
}
for (const edge of [-1, 1])
  for (const axis of ["x", "z"]) {
    entities[axis + "-rim-" + edge] = {
      parent: "terrain",
      StaticTransform3D: {},
      Transform3D: { [axis]: edge * 255.875, y: 12 },
      Collider3D: { hx: axis === "x" ? 0.125 : 256, hy: 13, hz: axis === "z" ? 0.125 : 256 },
    };
  }
const props: Record<string, string[]> = {
  airfield: ["truck", "barricade", "wreck"],
  depot: ["generator", "tank", "drum"],
  "rail-yard": ["train", "train", "cargo-cover"],
  relay: ["dish", "generator", "watch"],
  sawmill: ["logs", "truck", "logs"],
  clinic: ["truck", "field-cot", "barricade"],
  "north-array": ["dish", "dish", "generator"],
  "tank-farm": ["tank", "tank", "tank"],
  "solar-field": ["solar", "solar", "generator"],
  "ice-lake": ["rock", "logs", "rock"],
};
async function prop(key: string, name: string, x: number, z: number) {
  const { size, pivot, cellSize } = await Bun.file(root + "assets/" + name + ".voxel").json();
  const [hx, hy, hz] = size.map((length: number) => (length * cellSize) / 2);
  const trunk = name === "spruce" || name === "fir";
  const bin = name === "supply-bin";
  const Model3D = { source: name + ".voxel", castShadow: true, receiveShadow: true };
  if (bin)
    entities[key + "-model"] = {
      domain: "presentation",
      parent: key,
      Transform3D: { z: pivot[2] * cellSize - 2 * hz },
      Model3D,
    };
  entities[key] = {
    parent: "terrain",
    StaticTransform3D: {},
    Transform3D: { x, y: elevation(z), z },
    Collider3D: {
      hx: trunk ? 0.35 : hx,
      hy,
      hz: trunk ? 0.35 : hz,
      y: hy,
      z: bin ? -hz : hz - pivot[2] * cellSize,
    },
    ...(!bin && { presentation: { components: { Model3D } } }),
  };
}
for (const site of map.districts) {
  const { id, x, y, z, tier } = site;
  if (id !== "ice-lake") {
    slab(
      id + "-pad",
      x + 1,
      z + 1,
      58,
      38,
      0,
      tier === "high" ? "#849BAD" : tier === "mid" ? "#91A7B8" : "#9DB2C2",
      false,
      { yOffset: 0.008, roughness: 0.92 },
    );
  }
  entities[id] = {
    prefab: "prefabs/station",
    overrides: { ...overrides, station: { Transform3D: { x, y, z } } },
  };
  for (const { name, x, y, z } of anchors(site))
    entities[id + "-" + name] = { Transform3D: { x, y, z }, StaticTransform3D: {} };
  for (const [i, name] of props[id]!.entries()) {
    await prop(id + "-yard-" + i, name, x + 24, z - 8 + i * 8);
    await prop(id + "-screen-" + i, ["rock", "fir", "spruce"][i]!, x - 24, z - 7 + i * 6);
  }
  const bin = binPosition(site);
  await prop(id + "-bin", "supply-bin", bin.x, bin.z);
  await prop(id + "-approach", "barricade", x + 7, z + 16);
}
for (const [i, site] of map.outposts.entries()) {
  await prop("post-" + i, "watch", site.x + 9, site.z);
  await prop("post-screen-" + i, "cargo-cover", site.x - 9, site.z + 2);
}
for (const [i, { from, to }] of map.roads.entries()) {
  const dz = to.z - from.z,
    dx = to.x - from.x;
  const stops = [
    from.z,
    ...relief
      .map(([z]) => z)
      .filter((z) => (z - from.z) * (z - to.z) < 0)
      .sort((a, b) => (a - b) * dz),
    to.z,
  ];
  for (let j = 1; j < stops.length; j++) {
    const a = stops[j - 1]!,
      b = stops[j]!,
      z = (a + b) / 2;
    const x = dz ? from.x + ((z - from.z) * dx) / dz : (from.x + to.x) / 2;
    const length = detHypot(dz ? ((b - a) * dx) / dz : dx, b - a);
    const angle = detAtan2(dx, dz);
    slab("road-berm-" + i + "-" + j, x, z, 7.6, length, angle, "#B1C8D8", false, {
      yOffset: 0.009,
      roughness: 0.9,
    });
    slab("road-" + i + "-" + j, x, z, 5, length, angle, "#6D8598", false, {
      yOffset: 0.015,
      roughness: 0.86,
    });
  }
}
// Deterministic seeded organic forest clusters & alpine rocks (preserving all stations, roads, bins & test corridors)
const forestRng = createRng(0x5a11e7);
function distToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number) {
  const vx = bx - ax,
    vz = bz - az;
  const lenSq = vx * vx + vz * vz;
  const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / lenSq)) : 0;
  return detHypot(px - (ax + t * vx), pz - (az + t * vz));
}
const placedForest: { x: number; z: number }[] = [];
function isClearForProp(x: number, z: number, kind: string) {
  if (Math.abs(x) > 236 || Math.abs(z) > 236) return false;
  if (map.districts.some((d) => Math.abs(d.x - x) < 35 && Math.abs(d.z - z) < 29)) return false;
  if (map.outposts.some((o) => Math.abs(o.x - x) < 17 && Math.abs(o.z - z) < 13)) return false;
  if (iceLake && Math.abs(x - iceLake.x) < 28 && Math.abs(z - iceLake.z) < 28) return false;
  if (map.roads.some(({ from, to }) => distToSegment(x, z, from.x, from.z, to.x, to.z) < 10))
    return false;
  // Keep clear of relief slope creases so navmesh detail triangulation stays clean
  if (relief.some(([rz]) => Math.abs(z - rz) < 4)) return false;
  // Keep rocks on level terraces only (avoid sloped terrain collider intersection seams)
  if (kind === "rock") {
    for (let i = 1; i < relief.length; i++) {
      const [a, lowY] = relief[i - 1]!,
        [b, highY] = relief[i]!;
      if (z >= a && z <= b && lowY !== highY) return false;
    }
  }
  // Preserve rim-to-rim elevation probe column and patrol/rescue test corridors
  if (Math.abs(x - 220) < 6) return false;
  if (x >= 88 && x <= 148 && z >= 24 && z <= 40) return false;
  if (detHypot(x - -183, z - -80) < 8) return false;
  if (placedForest.some((p) => detHypot(p.x - x, p.z - z) < 7.5)) return false;
  return true;
}
let forestCount = 0;
for (let attempt = 0; attempt < 140 && placedForest.length < 118; attempt++) {
  const gx = -224 + forestRng() * 448;
  const gz = -224 + forestRng() * 448;
  const clusterSize = 3 + Math.floor(forestRng() * 4);
  for (let m = 0; m < clusterSize && placedForest.length < 118; m++) {
    const r = m === 0 ? 0 : 8 + forestRng() * 16;
    const theta = forestRng() * Math.PI * 2;
    const x = Math.round(gx + detCos(theta) * r);
    const z = Math.round(gz + detSin(theta) * r);
    const roll = forestRng();
    const kind = roll < 0.7 ? "spruce" : roll < 0.88 ? "fir" : "rock";
    if (!isClearForProp(x, z, kind)) continue;
    placedForest.push({ x, z });
    await prop("grove-" + forestCount++, kind, x, z);
  }
}
for (const round of [2, 4])
  entities["package-" + round] = {
    Transform3D: {},
    presentation: {
      components: { Model3D: { source: "care-package.voxel", visible: false, castShadow: true } },
    },
  };
await save(valleyScene, { entities });
const { documents } = await loadDocuments({ readText }, registry, [valleyScene]);
const { valley } = bakeDocumentMaps3D(navigation3D, documents, registry);
process.stdout.write(valley!.digest + "\n");
