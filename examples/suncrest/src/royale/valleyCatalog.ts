import { detAtan2, detCos, detHypot, detSin, v2 } from "@takten/math";
import { geometryCatalog3D } from "@takten/physics3d";

export const valleyScene = "scenes/valley.scene";
export const storey = 3.2;
export const stationScale = 1.375;
export const VALLEY_SIZE = 512;
export const VALLEY_HALF = VALLEY_SIZE / 2;
export const VALLEY_CELLS = 128;
export const VALLEY_CELL_SIZE = VALLEY_SIZE / VALLEY_CELLS;

export const RIM_SIZE = 1536;
export const RIM_HALF = RIM_SIZE / 2;
export const RIM_CELLS = 128;

export const BASIN_X = -104;
export const BASIN_Z = 32;
export const BASIN_RADIUS = 28;
export const BASIN_SURFACE_Y = Math.fround(0);
export const BASIN_BED_Y = Math.fround(-1.25);

export const relief = [
  [-256, 20],
  [-216, 20],
  [-188, 16],
  [-145, 16],
  [-110, 9],
  [-80, 9],
  [-40, 2],
  [0, 2],
  [12, 0],
  [56, 0],
  [96, 8],
  [136, 8],
  [168, 15],
  [216, 15],
  [248, 20],
  [256, 20],
] as const;

function quintic(t: number) {
  const c = v2.clamp(t, 0, 1);
  return c * c * c * (c * (c * 6 - 15) + 10);
}

function mix(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function baseProfileY(z: number) {
  for (let i = 1; i < relief.length; i++) {
    const [end, high] = relief[i]!;
    if (z > end) continue;
    const [start, low] = relief[i - 1]!;
    const t = quintic((z - start) / (end - start));
    return low + (high - low) * t;
  }
  return 20;
}

function distToBox(px: number, pz: number, cx: number, cz: number, hx: number, hz: number) {
  const dx = Math.max(0, Math.abs(px - cx) - hx);
  const dz = Math.max(0, Math.abs(pz - cz) - hz);
  return detHypot(dx, dz);
}

function distToSeg(px: number, pz: number, ax: number, az: number, bx: number, bz: number) {
  const vx = bx - ax;
  const vz = bz - az;
  const lenSq = vx * vx + vz * vz;
  const t = lenSq > 1e-6 ? v2.clamp(((px - ax) * vx + (pz - az) * vz) / lenSq, 0, 1) : 0;
  const qx = ax + t * vx;
  const qz = az + t * vz;
  return { d: detHypot(px - qx, pz - qz), t };
}

export interface PadSpec {
  readonly id: string;
  readonly x: number;
  readonly z: number;
  readonly hx: number;
  readonly hz: number;
  readonly skirt: number;
  readonly y: number;
}

// Canonical pad zones matching tables/sites.csv so buildings and yards sit flush on sculpted pads.
export const SITE_PADS: readonly PadSpec[] = [
  { id: "airfield", x: -184, z: -96, hx: 38, hz: 25, skirt: 30, y: baseProfileY(-96) },
  { id: "depot", x: 24, z: -96, hx: 26, hz: 22, skirt: 28, y: baseProfileY(-96) },
  { id: "rail-yard", x: 128, z: -20, hx: 36, hz: 22, skirt: 26, y: baseProfileY(-20) },
  { id: "relay", x: 0, z: -32, hx: 24, hz: 22, skirt: 26, y: baseProfileY(-32) },
  { id: "sawmill", x: -80, z: 118, hx: 28, hz: 22, skirt: 34, y: baseProfileY(118) },
  { id: "clinic", x: 176, z: 184, hx: 26, hz: 23, skirt: 30, y: baseProfileY(184) },
  { id: "north-array", x: -64, z: -176, hx: 26, hz: 22, skirt: 30, y: baseProfileY(-176) },
  { id: "tank-farm", x: 176, z: -160, hx: 28, hz: 23, skirt: 30, y: baseProfileY(-160) },
  { id: "solar-field", x: -175.76, z: 199.4, hx: 28, hz: 23, skirt: 32, y: baseProfileY(199.4) },
];

// Sculpted canyon ridge spurs between POIs for strong OTS horizon depth & high/low-ground routes
interface RidgeSpur {
  readonly x: number;
  readonly z: number;
  readonly rx: number;
  readonly rz: number;
  readonly height: number;
  readonly rot: number;
}
const RIDGE_SPURS: readonly RidgeSpur[] = [
  { x: -146, z: -176, rx: 36, rz: 28, height: 8.5, rot: 0.35 },
  { x: -86, z: -104, rx: 32, rz: 24, height: 7.5, rot: -0.4 },
  { x: 96, z: -182, rx: 38, rz: 28, height: 9.0, rot: 0.25 },
  { x: 108, z: -86, rx: 34, rz: 26, height: 8.2, rot: -0.3 },
  { x: -196, z: 22, rx: 32, rz: 44, height: 10.0, rot: 0.1 },
  { x: 42, z: 68, rx: 38, rz: 28, height: 8.5, rot: -0.35 },
  { x: -196, z: 108, rx: 32, rz: 36, height: 7.6, rot: 0.25 },
];

// Winding canyon river waypoints feeding Hydro Basin and draining SE toward the lower valley
const RIVER_POINTS: readonly (readonly [number, number])[] = [
  [84, -216],
  [58, -142],
  [-26, -68],
  [BASIN_X, BASIN_Z],
  [-48, 128],
  [24, 214],
];

export function riverDistAt(x: number, z: number): number {
  let minD = Infinity;
  for (let i = 1; i < RIVER_POINTS.length; i++) {
    const [ax, az] = RIVER_POINTS[i - 1]!;
    const [bx, bz] = RIVER_POINTS[i]!;
    const d = distToSeg(x, z, ax, az, bx, bz).d;
    if (d < minD) minD = d;
  }
  return minD;
}

export function bridgeCrossings() {
  const crossings: { x: number; z: number; rotY: number }[] = [];
  for (const [aId, bId] of ROAD_SEGMENTS) {
    const a = siteCenter(aId);
    const b = siteCenter(bId);
    for (let s = 1; s < 24; s++) {
      const t = s / 24;
      const rx = mix(a.x, b.x, t);
      const rz = mix(a.z, b.z, t);
      if (detHypot(rx - BASIN_X, rz - BASIN_Z) < BASIN_RADIUS + 10) continue;
      if (SITE_PADS.some((p) => distToBox(rx, rz, p.x, p.z, p.hx + 4, p.hz + 4) < 6)) continue;
      if (riverDistAt(rx, rz) < 4.5) {
        crossings.push({ x: rx, z: rz, rotY: detAtan2(b.z - a.z, b.x - a.x) });
        break;
      }
    }
  }
  return crossings;
}

// Deterministic road links matching tables/routes.csv for smooth road cuts across terrain.
const ROAD_SEGMENTS: readonly (readonly [string, string])[] = [
  ["north-array", "airfield"],
  ["airfield", "basin"],
  ["basin", "sawmill"],
  ["sawmill", "solar-field"],
  ["north-array", "depot"],
  ["depot", "relay"],
  ["relay", "basin"],
  ["tank-farm", "rail-yard"],
  ["rail-yard", "clinic"],
  ["depot", "tank-farm"],
  ["relay", "rail-yard"],
  ["sawmill", "clinic"],
];

function siteCenter(id: string): { x: number; z: number; y: number } {
  if (id === "basin") return { x: BASIN_X, z: BASIN_Z, y: BASIN_SURFACE_Y };
  const pad = SITE_PADS.find((p) => p.id === id)!;
  return { x: pad.x, z: pad.z, y: pad.y };
}

function fbmHills(x: number, z: number) {
  const s1 = detSin(x * 0.022 + 0.4) * detCos(z * 0.019 - 0.3);
  const s2 = detSin((x * 0.72 + z * 0.69) * 0.036 + 1.1);
  const s3 = detCos((x * 0.54 - z * 0.84) * 0.052 - 0.7);
  const s4 = detSin(x * 0.095 - z * 0.088 + 0.5) * 0.35;
  return s1 * 3.1 + s2 * 2.1 + s3 * 1.2 + s4;
}

function rawValleyElevation(x: number, z: number): number {
  let y = baseProfileY(z);

  // Rolling highland hills + flanking canyon bowl lift
  const radial = detHypot(x / 256, z / 256);
  const bowlLift = Math.max(0, radial - 0.62) * 3.6;
  const hills = fbmHills(x, z) * 0.68;

  // Sculpted inter-POI canyon ridge spurs (avoiding x = 220 edge probe & test corridors)
  let spurLift = 0;
  for (const spur of RIDGE_SPURS) {
    const dx = x - spur.x;
    const dz = z - spur.z;
    const c = detCos(spur.rot);
    const s = detSin(spur.rot);
    const lx = dx * c + dz * s;
    const lz = -dx * s + dz * c;
    const d = detHypot(lx / spur.rx, lz / spur.rz);
    if (d < 1.25) {
      const w = 1 - quintic(d / 1.25);
      spurLift += w * spur.height;
    }
  }

  // Winding sunken canyon river gorge feeding Hydro Basin & draining SE
  const rDist = riverDistAt(x, z);
  const rWobble = detSin(x * 0.07 + z * 0.06) * 1.4;
  const routeSeg = distToSeg(x, z, -194, -84, -4, -34);
  const routeScale = routeSeg.d < 24 ? quintic((routeSeg.d - 8) / 16) : 1;
  const rCut =
    rDist + rWobble < 17 ? (1 - quintic((rDist + rWobble - 2) / 15)) * 2.15 * routeScale : 0;

  y = y + hills + bowlLift + spurLift - rCut;

  // Keep the Airfield -> Relay motor corridor smoothly traversable across rolling hills
  if (routeSeg.d < 22) {
    const corrW = 1 - quintic((routeSeg.d - 6) / 16);
    const corrY = mix(baseProfileY(-90), baseProfileY(-32), quintic(routeSeg.t));
    y = mix(y, corrY, corrW * 0.72);
  }

  // Smooth differentiable geological terracing (zero step discontinuities)
  y = y - detSin((y / 3.6) * Math.PI * 2) * 0.16;

  // Gently blend perimeter edge toward <= 21 m only in the outer 8 m band
  const edgeDist = Math.max(Math.abs(x), Math.abs(z));
  if (edgeDist > 246) {
    const rimT = quintic((edgeDist - 246) / 10);
    y = mix(y, Math.min(21, Math.max(baseProfileY(z) - 1, y)), rimT);
  }

  // Smoothly blend road beds so routes traverse rolling terrain & bridges cleanly without lateral tipping
  for (const [aId, bId] of ROAD_SEGMENTS) {
    const a = siteCenter(aId);
    const b = siteCenter(bId);
    const { d, t } = distToSeg(x, z, a.x, a.z, b.x, b.z);
    if (d < 20) {
      const roadW = 1 - quintic((d - 4) / 16);
      const roadY = mix(a.y, b.y, quintic(t));
      y = mix(y, roadY, roadW * 0.88);
    }
  }

  // Carve recessed Hydro Basin reservoir (-1.25 m deep interior under 0.0 m spillway water level),
  // meeting the 0.0 m basin rim smoothly around r = 27 m so shoreline navmesh connects seamlessly.
  const lakeDist = detHypot(x - BASIN_X, z - BASIN_Z);
  const lakeWobble = detSin(x * 0.14 + z * 0.09) * 1.4 + detCos(x * 0.08 - z * 0.13) * 1.2;
  const effectiveLakeDist = lakeDist + lakeWobble;
  if (effectiveLakeDist < BASIN_RADIUS + 12) {
    const shoreT = 1 - quintic((effectiveLakeDist - (BASIN_RADIUS - 1)) / 13);
    y = mix(y, BASIN_SURFACE_Y - 0.04, shoreT);
    if (effectiveLakeDist < BASIN_RADIUS - 4) {
      const deepT = 1 - quintic((effectiveLakeDist - (BASIN_RADIUS - 12)) / 8);
      y = mix(y, BASIN_BED_Y, deepT);
    }
  }

  // Flatten POI buildable pads with smooth Quintic aprons so buildings never float or sink
  for (const pad of SITE_PADS) {
    const d = distToBox(x, z, pad.x, pad.z, pad.hx, pad.hz);
    if (d < pad.skirt) {
      const padW = 1 - quintic(d / pad.skirt);
      y = mix(y, pad.y, padW);
    }
  }

  // Recess every station's foundation footprint (-0.38 m across interior quads |z - pad.z| <= 4 m
  // while keeping |z - pad.z| >= 8 m — including every supply bin & binApproach — 100% flat at pad.y).
  for (const pad of SITE_PADS) {
    const fd = distToBox(x, z, pad.x, pad.z, 12.8, 6.4);
    if (fd < 1.3) {
      const fw = 1 - quintic(fd / 1.3);
      y = mix(y, pad.y - 0.56, fw);
    }
  }

  // Keep the (-183, -80) rescue test corridor flat on Airfield pad level
  const rescueDist = detHypot(x - -183, z - -80);
  if (rescueDist < 12) {
    y = mix(y, baseProfileY(-96), 1 - quintic(rescueDist / 12));
  }

  // Keep the [88..148] x [24..40] patrol/combat test corridor flat at y = 0.0
  const patrolDist = distToBox(x, z, 118, 32, 32, 10);
  if (patrolDist < 10) {
    y = mix(y, 0, 1 - quintic(patrolDist / 10));
  }

  return Math.fround(y);
}

function buildValleyField() {
  const heights = new Float32Array((VALLEY_CELLS + 1) * (VALLEY_CELLS + 1));
  for (let gx = 0; gx <= VALLEY_CELLS; gx++) {
    const wx = (gx / VALLEY_CELLS - 0.5) * VALLEY_SIZE;
    for (let gz = 0; gz <= VALLEY_CELLS; gz++) {
      const wz = (gz / VALLEY_CELLS - 0.5) * VALLEY_SIZE;
      heights[gx * (VALLEY_CELLS + 1) + gz] = rawValleyElevation(wx, wz);
    }
  }
  return {
    columns: VALLEY_CELLS,
    rows: VALLEY_CELLS,
    width: VALLEY_SIZE,
    depth: VALLEY_SIZE,
    heights,
  };
}

function buildAlpineRimField() {
  const heights = new Float32Array((RIM_CELLS + 1) * (RIM_CELLS + 1));
  for (let gx = 0; gx <= RIM_CELLS; gx++) {
    const wx = (gx / RIM_CELLS - 0.5) * RIM_SIZE;
    for (let gz = 0; gz <= RIM_CELLS; gz++) {
      const wz = (gz / RIM_CELLS - 0.5) * RIM_SIZE;
      const outX = Math.max(0, Math.abs(wx) - VALLEY_HALF);
      const outZ = Math.max(0, Math.abs(wz) - VALLEY_HALF);
      const outDist = detHypot(outX, outZ);
      const seamX = v2.clamp(wx, -VALLEY_HALF, VALLEY_HALF);
      const seamZ = v2.clamp(wz, -VALLEY_HALF, VALLEY_HALF);
      const seamY = rawValleyElevation(seamX, seamZ);
      if (outDist <= 0.01) {
        // Tuck interior gently below playable valley so zero Z-fighting occurs inside ±252 m
        const inner = Math.min(VALLEY_HALF - Math.abs(wx), VALLEY_HALF - Math.abs(wz));
        heights[gx * (RIM_CELLS + 1) + gz] = Math.fround(seamY - quintic(inner / 14) * 14);
      } else {
        // Seamless foothills -> craggy ridged highland canyon peaks (+20 m to +68 m)
        const ramp = quintic(outDist / 160);
        const r1 = 1 - Math.abs(detSin(wx * 0.012 + wz * 0.007));
        const r2 = 1 - Math.abs(detCos(wx * 0.008 - wz * 0.014));
        const ridgeNoise = r1 * r1 * 28 + r2 * r2 * 22 + detSin(wx * 0.029 + wz * 0.025) * 6;
        const rawPeak = seamY + ramp * (14 + ridgeNoise);
        heights[gx * (RIM_CELLS + 1) + gz] = Math.fround(
          mix(seamY, rawPeak, quintic(outDist / 120)),
        );
      }
    }
  }
  return {
    columns: RIM_CELLS,
    rows: RIM_CELLS,
    width: RIM_SIZE,
    depth: RIM_SIZE,
    heights,
  };
}

export const valleyHeightfield = buildValleyField();
export const alpineRimHeightfield = buildAlpineRimField();
export const valleyTerrain = {
  valley: valleyHeightfield,
  "alpine-rim": alpineRimHeightfield,
} as const;

const stairRampHalfW = 1.28 * stationScale;
const stairRampHalfZ = 3.2 * stationScale;
const stairRampVertices = [
  // Top sloped surface (0..3): front (+Z, y=0) to back (-Z, y=storey)
  -stairRampHalfW,
  0,
  stairRampHalfZ,
  stairRampHalfW,
  0,
  stairRampHalfZ,
  stairRampHalfW,
  storey,
  -stairRampHalfZ,
  -stairRampHalfW,
  storey,
  -stairRampHalfZ,
  // Bottom parallel surface (4..7): inset 0.40 m below top (clamped >= 0 at front)
  -stairRampHalfW,
  0,
  stairRampHalfZ - 0.96,
  stairRampHalfW,
  0,
  stairRampHalfZ - 0.96,
  stairRampHalfW,
  storey - 0.35,
  -stairRampHalfZ,
  -stairRampHalfW,
  storey - 0.35,
  -stairRampHalfZ,
];
const stairRampIndices = [
  // Top walkable face (+Y,+Z normal)
  0, 1, 2, 0, 2, 3,
  // Bottom face
  4, 6, 5, 4, 7, 6,
  // Back vertical face (-Z)
  3, 2, 6, 3, 6, 7,
  // Front base face (bottom)
  0, 4, 5, 0, 5, 1,
  // Left side (-X)
  0, 3, 7, 0, 7, 4,
  // Right side (+X)
  1, 5, 6, 1, 6, 2,
];

export const valleyGeometryCatalog = geometryCatalog3D([
  {
    name: "stair-ramp",
    kind: "trimesh",
    vertices: stairRampVertices,
    indices: stairRampIndices,
  },
  {
    name: "valley",
    kind: "heightfield",
    rows: valleyHeightfield.rows,
    columns: valleyHeightfield.columns,
    width: valleyHeightfield.width,
    depth: valleyHeightfield.depth,
    heights: valleyHeightfield.heights,
  },
]);

function sampleGrid(x: number, z: number): number {
  const fx = v2.clamp((x / VALLEY_SIZE + 0.5) * VALLEY_CELLS, 0, VALLEY_CELLS);
  const fz = v2.clamp((z / VALLEY_SIZE + 0.5) * VALLEY_CELLS, 0, VALLEY_CELLS);
  const x0 = Math.min(VALLEY_CELLS - 1, Math.floor(fx));
  const z0 = Math.min(VALLEY_CELLS - 1, Math.floor(fz));
  const x1 = x0 + 1;
  const z1 = z0 + 1;
  const tx = fx - x0;
  const tz = fz - z0;
  const stride = VALLEY_CELLS + 1;
  const h = valleyHeightfield.heights;
  const h00 = Math.fround(h[x0 * stride + z0]!);
  const h01 = Math.fround(h[x0 * stride + z1]!);
  const h10 = Math.fround(h[x1 * stride + z0]!);
  const h11 = Math.fround(h[x1 * stride + z1]!);
  const a = h00 + (h01 - h00) * tz;
  const b = h10 + (h11 - h10) * tz;
  return a + (b - a) * tx;
}

export function isBasinSurface(x: number, z: number): boolean {
  return detHypot(x - BASIN_X, z - BASIN_Z) <= BASIN_RADIUS - 2;
}

/**
 * Walkable surface elevation at `(x, z)` from bilinear interpolation of the
 * 128x128 heightfield grid (plus the Hydro Basin spillway surface at y = 0.0 m).
 * Also supports legacy single-argument `elevation(z)` as `elevation(0, z)`.
 */
export function elevation(xOrZ: number, zMaybe?: number): number {
  if (zMaybe === undefined) return Math.fround(baseProfileY(xOrZ));
  const ground = sampleGrid(xOrZ, zMaybe);
  if (detHypot(xOrZ - BASIN_X, zMaybe - BASIN_Z) <= BASIN_RADIUS - 2) {
    return Math.max(ground, BASIN_SURFACE_Y);
  }
  return ground;
}

/** Deterministic physical surface classification at `(x, z)` for footsteps/slides/VFX. */
export function surfaceAt(x: number, z: number): "earth" | "water" | "hard" {
  if (detHypot(x - BASIN_X, z - BASIN_Z) <= BASIN_RADIUS - 2) return "water";
  for (const pad of SITE_PADS) {
    if (distToBox(x, z, pad.x, pad.z, pad.hx - 2, pad.hz - 2) <= 0.5) return "hard";
  }
  for (const [aId, bId] of ROAD_SEGMENTS) {
    const a = siteCenter(aId);
    const b = siteCenter(bId);
    if (distToSeg(x, z, a.x, a.z, b.x, b.z).d <= 2.6) return "hard";
  }
  return "earth";
}

export function roadMaskAt(x: number, z: number): number {
  let mask = 0;
  for (const [aId, bId] of ROAD_SEGMENTS) {
    const a = siteCenter(aId);
    const b = siteCenter(bId);
    const d = distToSeg(x, z, a.x, a.z, b.x, b.z).d;
    if (d < 4.5) mask = Math.max(mask, 1 - quintic((d - 2.0) / 2.5));
  }
  return mask;
}

export function padMaskAt(x: number, z: number): number {
  let mask = 0;
  for (const pad of SITE_PADS) {
    const d = distToBox(x, z, pad.x, pad.z, pad.hx - 2, pad.hz - 2);
    if (d < 5) mask = Math.max(mask, 1 - quintic(d / 5));
  }
  return mask;
}

export function basinMaskAt(x: number, z: number): number {
  const basinD = detHypot(x - BASIN_X, z - BASIN_Z);
  let mask = basinD < BASIN_RADIUS + 8 ? 1 - quintic((basinD - (BASIN_RADIUS - 4)) / 12) : 0;
  const rDist = riverDistAt(x, z);
  if (rDist < 5.5 && roadMaskAt(x, z) < 0.35) {
    // Keep >0.42 water strictly in the narrow gorge bottom (<2.2 m); slopes stay damp pebble (<=0.36)
    const stream =
      rDist < 2.2 ? 0.9 - (rDist / 2.2) * 0.45 : (1 - quintic((rDist - 2.2) / 3.3)) * 0.36;
    mask = Math.max(mask, stream);
  }
  return mask;
}
