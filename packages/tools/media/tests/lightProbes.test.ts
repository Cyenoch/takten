import { expect, test } from "bun:test";
import { Document, NodeIO, type GLTF } from "@gltf-transform/core";
import { KHRMaterialsUnlit, KHRTextureTransform } from "@gltf-transform/extensions";
import { readLightProbeData, sampleLightProbe3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { temporaryFolder } from "@takten/tools-host";
import sharp from "sharp";
import { BoxGeometry } from "three";
import {
  bakeLightProbeVolume,
  cachedLightProbeVolume,
  lightProbeSurfaces,
  type LightProbeSurface3D,
  type LightProbeEmitter3D,
} from "../src/models/bake";
import { maskCases, maskSheet, panelModel } from "./maskCoverage";

const panel = {
  world: affine3D.identity(),
  color: 0xff2010,
  positions: new Float32Array([0, -2, 1.5, 3, -2, 1.5, 3, 2, 1.5, 0, 2, 1.5]),
  indices: new Uint16Array([0, 2, 1, 0, 3, 2]),
};
const wall = {
  ...panel,
  color: 0,
  positions: new Float32Array([0, -3, -3, 0, 3, -3, 0, 3, 3, 0, -3, 3]),
};
const lamp = { kind: "point", position: { x: 1, y: 0, z: 0.75 }, intensity: 12, range: 6 } as const;
const box = { x: 2, y: 2, z: 2 };
const input = { size: box, resolution: box, surfaces: [panel, wall], lights: [lamp], samples: 512 };
const front = { x: 0, y: 0, z: 1 };
const right = { x: 0.1, y: 0, z: 0 };
const left = { x: -0.1, y: 0, z: 0 };

const unit = { x: 1, y: 1, z: 1 };
const origin = { x: 0, y: 0, z: 0 };
const flat = {
  ...panel,
  color: 0xffffff,
  positions: new Float32Array([-3, -3, 1, 3, -3, 1, 3, 3, 1, -3, 3, 1]),
};
const sun = { kind: "directional", direction: front, intensity: 1 } as const;
function bounced(surfaces: LightProbeSurface3D[], lights: LightProbeEmitter3D[] = [sun]) {
  const bytes = bakeLightProbeVolume({
    surfaces,
    lights,
    samples: 1024,
    resolution: unit,
    size: unit,
  });
  return sampleLightProbe3D(readLightProbeData(bytes, "test"), origin, front).irradiance;
}

test("invalid bake recipes identify the offending geometry, material, emitter or grid field", () => {
  const surfaces = (patch: Partial<LightProbeSurface3D>) =>
    bakeLightProbeVolume({ ...input, surfaces: [wall, { ...flat, ...patch }] });
  expect(() => surfaces({ indices: Uint16Array.of(0, 1, 80) })).toThrow(/surfaces\[1\].*triangle/);
  expect(() => surfaces({ world: { ...flat.world, m00: 0 } })).toThrow(/surfaces\[1\].*world/);
  expect(() => surfaces({ normals: new Float32Array(4) })).toThrow(/surfaces\[1\].*normals/);
  expect(() => surfaces({ opacity: -1 })).toThrow(/surfaces\[1\].*opacity/);
  expect(() => surfaces({ colors: new Float32Array(16).fill(-0.5) })).toThrow(
    /surfaces\[1\].*colors/,
  );
  const spot = { ...lamp, kind: "spot", direction: front, angle: Math.PI / 2 - 1e-9 } as const;
  expect(() => bakeLightProbeVolume({ ...input, lights: [lamp, spot] })).toThrow(
    /lights\[1\].*angle/,
  );
  expect(() => bakeLightProbeVolume({ ...input, size: { ...unit, y: 1e-50 } })).toThrow(/size.y/);
  expect(() => bakeLightProbeVolume({ ...input, resolution: { ...unit, y: 1.4 } })).toThrow(
    /resolution.y/,
  );
  expect(() => bakeLightProbeVolume({ ...input, resolution: { ...unit, x: 4097 } })).toThrow(
    /4096/,
  );
});

test("an opaque back face blocks without reflecting, while a double-sided material reflects", () => {
  const back = { ...flat, indices: new Uint16Array([0, 1, 2, 0, 2, 3]) };
  const diffuse = bounced([flat]);
  expect(diffuse.x).toBeGreaterThan(0.8);
  expect(diffuse.x).toBeLessThan(1.15);
  expect(bounced([back])).toEqual(origin);
  expect(bounced([{ ...back, doubleSided: true }])).toEqual(diffuse);
  expect(bounced([{ ...flat, world: { ...flat.world, m00: -1 } }])).toEqual(diffuse);
  expect(bounced([{ ...flat, metalness: 1 }])).toEqual(origin);
  expect(bounced([{ ...flat, unlit: true }])).toEqual(origin);
  expect(bounced([flat], [{ ...sun, direction: { ...front, z: -1 } }])).toEqual(origin);
  expect(bounced([{ ...flat, emissive: 0x0000ff, emissiveIntensity: 2 }], []).z).toBeCloseTo(
    diffuse.x * 2 * Math.PI,
    4,
  );
});

test("material coverage affects primary and shadow rays, including the opaque hit behind a cutout", () => {
  const screen = { ...flat, color: 0, world: { ...flat.world, m23: -0.5 } };
  const texture = {
    width: 2,
    height: 1,
    nearest: true,
    pixels: Uint8Array.of(255, 255, 255, 0, 255, 255, 255, 255),
    uv: Float32Array.of(0, 0, 1, 0, 1, 1, 0, 1),
  };
  const masked = { ...screen, texture, alphaMode: "mask" } as const;
  const clear = bounced([flat]).x;
  expect(bounced([screen, flat]).x).toBe(0);
  expect(bounced([{ ...screen, alphaMode: "mask", alphaCutoff: 1.5 }, flat]).x).toBe(clear);
  expect(bounced([masked, flat]).x / clear).toBeCloseTo(0.5, 1);
  const hole = { ...masked, texture: { ...texture, uv: new Float32Array(8) } };
  expect(bounced([hole, flat]).x).toBe(clear);
  // A transparent decal and its wall may be exactly coplanar in an imported mesh.
  expect(bounced([hole, screen, flat]).x).toBe(0);
  expect(bounced([screen, hole, flat]).x).toBe(0);
  expect(bounced([{ ...hole, alphaMode: "opaque" }, flat]).x).toBe(0);
  const glass = { ...screen, alphaMode: "blend", opacity: 0.5 } as const;
  // Transmitting glass retains its visible coverage without writing a shadow.
  expect(bounced([glass, flat]).x / clear).toBeCloseTo(0.5, 5);
  expect(bounced([{ ...glass, opacity: 0 }, flat]).x).toBe(clear);
  const behind = { ...screen, world: { ...screen.world, m23: -1.5 } };
  expect(bounced([behind, flat]).x).toBe(0);
  expect(bounced([{ ...hole, world: behind.world }, behind, flat]).x).toBe(0);
  expect(
    bounced([{ ...behind, alphaMode: "blend", opacity: 0.5, castShadow: false }, flat]).x,
  ).toBe(clear);
  expect(bounced([{ ...behind, alphaMode: "blend", opacity: 0, castShadow: true }, flat]).x).toBe(
    0,
  );
  expect(bounced([{ ...behind, alphaMode: "mask", opacity: 0, castShadow: true }, flat]).x).toBe(
    clear,
  );
  expect(bounced([{ ...behind, castShadow: false }, flat]).x).toBe(clear);
  const back = { ...screen, castShadow: false, indices: new Uint16Array([0, 1, 2, 0, 2, 3]) };
  expect(bounced([back, flat]).x).toBe(clear);
  expect(bounced([{ ...back, doubleSided: true }, flat]).x).toBe(0);
});

test("explicit blended casters seal the partition while transmitting glass keeps its aperture", () => {
  const sample = (castShadow: boolean) => {
    const glass = { ...wall, alphaMode: "blend", opacity: 0.1, castShadow } as const;
    const data = readLightProbeData(
      bakeLightProbeVolume({ ...input, surfaces: [panel, glass] }),
      "glass",
    );
    return sampleLightProbe3D(data, left, front);
  };
  expect(sample(true).irradiance.x).toBe(0);
  expect(sample(false).irradiance.x).toBeGreaterThan(0.5);
});

test("the clear center of a masked sheet admits only unobstructed probe directions", () => {
  const pixels = new Uint8Array(16 * 16 * 4).fill(255);
  for (let y = 6; y < 10; y++) {
    for (let x = 6; x < 10; x++) pixels[4 * (y * 16 + x) + 3] = 0;
  }
  const window = {
    ...wall,
    castShadow: true,
    alphaMode: "mask",
    positions: Float32Array.of(0, -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5),
    texture: {
      pixels,
      width: 16,
      height: 16,
      uv: Float32Array.of(0, 0, 1, 0, 1, 1, 0, 1),
      nearest: true,
    },
  } as const;
  function through(surfaces: LightProbeSurface3D[], z = 0) {
    const size = { x: 2, y: 1, z: 1 };
    const bytes = bakeLightProbeVolume({
      size,
      resolution: size,
      surfaces,
      lights: [],
      samples: 8,
    });
    const data = readLightProbeData(bytes, "masked");
    return sampleLightProbe3D(data, { ...left, z }, front).weights[1];
  }
  expect(through([window])).toBeCloseTo(0.4);
  expect(through([window], 0.25)).toBe(0);
  expect(through([window, { ...wall, world: { ...wall.world, m03: -0.03 } }])).toBe(0);
  // A one-texel mullion can fall between the centre and all corners of a probe bin.
  const strip = new Uint8Array(256 * 4);
  strip[4 * 139 + 3] = 255;
  for (const nearest of [true, false]) {
    const texture = { ...window.texture, width: 1, height: 256, pixels: strip, nearest };
    expect(through([{ ...window, texture }], 1.2 * (139.5 / 256 - 0.5))).toBe(0);
    expect(through([{ ...window, texture }], 0.2)).toBeCloseTo(0.4);
    expect(through([{ ...window, texture, opacity: 0.25 }], 0.05)).toBeCloseTo(0.4);
  }
});

test("a narrow mullion between angular sample centres blocks just its covered directions", () => {
  const mullion = {
    ...wall,
    positions: Float32Array.of(0, -2, 0.055, 0, 2, 0.055, 0, 2, 0.065, 0, -2, 0.065),
  };
  const size = { x: 2, y: 1, z: 1 };
  const data = readLightProbeData(
    bakeLightProbeVolume({ ...input, size, resolution: size, surfaces: [mullion] }),
    "window",
  );
  // The segment crosses x=0 at z=0.06, halfway between the coarse sample rays.
  expect(sampleLightProbe3D(data, { ...left, z: 0.072 }, front).weights[1]).toBe(0);
  expect(sampleLightProbe3D(data, { ...left, z: 0.25 }, front).weights[1]).toBeCloseTo(0.4);
});

test("a partial baffle in front of a wall leaves its open directions lit", () => {
  const sheet = (x: number, bottom: number) => ({
    ...wall,
    doubleSided: true,
    positions: Float32Array.of(x, bottom, -2, x, 2, -2, x, 2, 2, x, bottom, 2),
  });
  const size = { x: 2, y: 1, z: 1 };
  const source = { ...sheet(0.99, -2), emissive: 0xff0000 };
  const rear = sheet(-0.2, -2);
  const bake = (...occluders: LightProbeSurface3D[]) =>
    readLightProbeData(
      bakeLightProbeVolume({
        size,
        resolution: size,
        lights: [],
        surfaces: [source, rear, ...occluders],
        samples: 512,
      }),
      "baffle",
    );
  const surface = { x: 1, y: 0, z: 0 };
  const point = { x: 0, y: 0.035, z: 0.035 };
  const unobstructed = sampleLightProbe3D(bake(), point, surface);
  expect(unobstructed.irradiance.x).toBeGreaterThan(2);
  const partial = bake(sheet(0.2, 0.1));
  // At the near sheet the segment is at y = 0.021. The rear wall is beyond the receiver.
  expect(sampleLightProbe3D(partial, point, surface)).toEqual(unobstructed);
  expect(sampleLightProbe3D(partial, { ...point, y: 0.21 }, surface).irradiance.x).toBe(0);
  expect(sampleLightProbe3D(bake(sheet(0.2, -2)), point, surface).irradiance.x).toBe(0);
});

test("hidden layers behind a wall do not extinguish its lit surface", () => {
  const surface = { ...wall, doubleSided: true, world: { ...wall.world, m03: 0.125 } };
  const hidden = [0.12, 0.11, 0.1, 0.09].map((m03) => ({
    ...wall,
    world: { ...wall.world, m03 },
  }));
  const normal = { x: 1, y: 0, z: 0 };
  const point = { x: 0.125, y: 0.1, z: -0.05 };
  const bake = (surfaces: LightProbeSurface3D[]) =>
    readLightProbeData(
      bakeLightProbeVolume({ ...input, surfaces: [panel, ...surfaces] }),
      "layers",
    );
  const clean = sampleLightProbe3D(bake([surface]), point, normal);
  expect(clean.irradiance.x).toBeGreaterThan(0);
  for (const layers of [
    [surface, ...hidden],
    [...hidden, surface],
  ]) {
    const detailed = bake(layers);
    expect(sampleLightProbe3D(detailed, point, normal)).toEqual(clean);
    expect(sampleLightProbe3D(detailed, { ...point, x: 0.12495 }, normal).irradiance.x).toBe(0);
  }
});

function boxAt(x: number, y: number, z: number, width: number, height: number, depth: number) {
  const geometry = new BoxGeometry(width, height, depth).translate(x, y, z);
  return {
    world: affine3D.identity(),
    color: 0,
    positions: Float32Array.from(geometry.getAttribute("position").array),
    indices: Uint16Array.from(geometry.getIndex()!.array),
  };
}

test("a receiver just outside a cabinet keeps the four probes in front of it", () => {
  const source = { ...flat, emissive: 0xff0000 };
  const bytes = bakeLightProbeVolume({
    ...input,
    surfaces: [source, boxAt(0, 0, 0, 0.4, 0.4, 0.4)],
    lights: [],
  });
  const data = readLightProbeData(bytes, "cabinet");
  for (const z of [0.2, 0.202, 0.21]) {
    const point = { x: 0.002, y: 0.011, z };
    const lit = sampleLightProbe3D(data, point, front);
    expect(lit.irradiance.x).toBeGreaterThan(2);
    expect(lit.weights.slice(0, 4)).toEqual([0, 0, 0, 0]);
    expect(lit.weights.slice(4).every((w) => w > 0)).toBe(true);
  }
  const inside = sampleLightProbe3D(data, { x: 0.002, y: 0.011, z: 0.19995 }, front);
  expect(inside.irradiance.x).toBe(0);
});

test("an intricate occluder preserves indirect light above a table and between its legs", () => {
  const surfaces: LightProbeSurface3D[] = [
    { ...flat, emissive: 0xff0000 },
    boxAt(0, 0.1, 0, 0.6, 0.04, 0.5),
  ];
  for (const x of [-0.24, 0.24])
    for (const z of [-0.2, 0.2]) surfaces.push(boxAt(x, -0.2, z, 0.05, 0.6, 0.05));
  const data = readLightProbeData(
    bakeLightProbeVolume({ ...input, surfaces, lights: [] }),
    "table",
  );
  const above = sampleLightProbe3D(data, { x: 0, y: 0.2, z: 0 }, front);
  const below = sampleLightProbe3D(data, { x: 0.15, y: -0.2, z: 0 }, front);
  const inside = sampleLightProbe3D(data, { x: 0.25, y: -0.2, z: 0.2 }, front);
  expect(above.irradiance.x).toBeGreaterThan(1);
  expect(above.weights).toEqual([0, 0, 0.25, 0.25, 0, 0, 0.25, 0.25]);
  expect(below.irradiance.x).toBeGreaterThan(1);
  expect(inside.irradiance.x).toBe(0);
  // Camera reconstruction can straddle a cube-face diagonal by a few ulps.
  const edge = { x: 0.15208333, y: -0.15208333, z: 0.2 };
  const reference = sampleLightProbe3D(data, edge, front).irradiance.x;
  expect(reference).toBeGreaterThan(1);
  for (const delta of [-2e-7, 2e-7]) {
    const near = { ...edge, y: edge.y + delta };
    expect(sampleLightProbe3D(data, near, front).irradiance.x).toBeCloseTo(reference, 5);
  }
});

test("a blocker just across a cube seam still seals each covered direction", () => {
  // This ray crosses x = 0.125 at y = 0.1250000833. The lower edge of
  // the opaque band is 0.12500003, just beyond the strict +X cube face.
  // The second ray hits even when the float32 face threshold rounds down.
  for (const [edge, x, y] of [
    [0.12500003, 0.3, 0.3000002],
    [0.125000122, 0.2968747019767761, 0.296875],
  ] as const) {
    for (const masked of [false, true]) {
      const lo = masked ? edge - 0.125 : edge;
      const hi = edge + 0.125;
      const sheet: LightProbeSurface3D = {
        world: affine3D.identity(),
        positions: Float64Array.of(0.125, lo, -1, 0.125, lo, 1, 0.125, hi, 1, 0.125, hi, -1),
        indices: wall.indices,
        alphaMode: masked ? "mask" : "opaque",
        texture: {
          width: 2,
          height: 1,
          nearest: true,
          pixels: Uint8Array.of(255, 255, 255, 0, 255, 255, 255, 255),
          uv: Float32Array.of(0, 0, 0, 1, 1, 1, 1, 0),
        },
      };
      const bytes = bakeLightProbeVolume({
        size: unit,
        resolution: unit,
        samples: 1,
        lights: [],
        surfaces: [sheet],
      });
      const grid = readLightProbeData(bytes, "seam");
      const weight = (ordinate: number) =>
        sampleLightProbe3D(grid, { x, y: ordinate, z: 0.013 }, front).weights[0];
      expect(weight(y)).toBe(0);
      expect(weight(0.248)).toBe(1);
    }
  }
});

test("a sheet touching the cube seam leaves the adjacent open direction visible", () => {
  for (const masked of [false, true]) {
    const start = masked ? -1.5 : 0;
    const jamb: LightProbeSurface3D = {
      ...wall,
      positions: Float64Array.of(0, -1.5, start, 0, 1.5, start, 0, 1.5, 1.5, 0, -1.5, 1.5),
      alphaMode: masked ? "mask" : "opaque",
      texture: {
        width: 2,
        height: 1,
        nearest: true,
        pixels: Uint8Array.of(255, 255, 255, 0, 255, 255, 255, 255),
        uv: Float32Array.of(0, 0, 0, 1, 1, 1, 1, 0),
      },
    };
    const rear = { ...wall, world: { ...wall.world, m03: 0.25 } };
    for (const surfaces of [[jamb], [rear, jamb], [jamb, rear]]) {
      const bytes = bakeLightProbeVolume({ ...input, surfaces, samples: 1, lights: [] });
      const field = readLightProbeData(bytes, "doorway");
      const crossing = (x: number, z: number) =>
        sampleLightProbe3D(field, { x, y: 0, z }, front).weights[0];
      expect(crossing(0.2, 0.199)).toBeGreaterThan(0);
      expect(crossing(0.2, 0.201)).toBe(0);
      // The front plane is absent for both directions. At the second point
      // the ray to the lower corner still crosses a solid rear wall.
      expect(crossing(0.2, 0.08)).toBeGreaterThan(0);
      expect(crossing(0.3, 0.08)! > 0).toBe(surfaces.length === 1);
      expect(crossing(0.3, 0.28)! > 0).toBe(surfaces.length === 1);
    }
  }
});

test("a closed slab separates storeys, and all-invalid corners fall back to local lighting", () => {
  const floor = { ...wall, positions: Float32Array.of(-3, 0, -3, 3, 0, -3, 3, 0, 3, -3, 0, 3) };
  const ceiling = {
    ...floor,
    world: { ...floor.world, m13: 1.5 },
    emissive: 0x33ccff,
    doubleSided: true,
  };
  const grid = readLightProbeData(
    bakeLightProbeVolume({ ...input, surfaces: [floor, ceiling], lights: [] }),
    "floors",
  );
  const up = { x: 0, y: 1, z: 0 };
  const above = sampleLightProbe3D(grid, { x: 0, y: 0.08, z: 0 }, up);
  const below = sampleLightProbe3D(grid, { x: 0, y: -0.08, z: 0 }, up);
  expect(above.irradiance.z).toBeGreaterThan(1);
  expect(below.irradiance).toEqual(origin);
  const embedded = readLightProbeData(
    bakeLightProbeVolume({ ...input, surfaces: [floor], resolution: unit }),
    "embedded",
  );
  expect(embedded.validCount).toBe(0);
  expect(sampleLightProbe3D(embedded, origin, up).weights).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
});

test("a probe enclosed by solid faces contributes nothing and the remaining weights renormalize", () => {
  // An outward-facing box encloses just the left-hand probe at (-0.5, 0, 0).
  const solid = boxAt(-0.5, 0, 0, 0.4, 0.4, 0.4);
  const size = { x: 2, y: 1, z: 1 };
  const bytes = bakeLightProbeVolume({
    ...input,
    size,
    resolution: size,
    surfaces: [panel, solid],
  });
  const field = readLightProbeData(bytes, "solid");
  expect(field.validCount).toBe(1);
  const sample = sampleLightProbe3D(field, origin, front);
  expect(sample.weights).toEqual([0, 1, 0, 0, 0, 0, 0, 0]);
  expect(sample.irradiance.x).toBeGreaterThan(0.5);
  // Double-sided sheets define a hollow room with no solid interior.
  const hollow = { ...solid, doubleSided: true, emissive: 0x0000ff };
  const room = readLightProbeData(
    bakeLightProbeVolume({ ...input, lights: [], size, resolution: size, surfaces: [hollow] }),
    "room",
  );
  expect(room.validCount).toBe(2);
  expect(sampleLightProbe3D(room, { ...origin, x: -0.5 }, front).irradiance.z).toBeCloseTo(
    Math.PI,
    2,
  );
});

test("stationary cones, range, sky visibility and normal maps are evaluated at the hit", () => {
  const spot = {
    kind: "spot",
    position: origin,
    direction: front,
    angle: 0.8,
    intensity: 10,
  } as const;
  expect(bounced([flat], [spot]).x).toBeGreaterThan(1);
  expect(bounced([flat], [{ ...spot, direction: { ...front, z: -1 } }])).toEqual(origin);
  expect(bounced([flat], [{ ...spot, range: 0.5 }])).toEqual(origin);
  const sky = { kind: "sky", intensity: 1 } as const;
  expect(bounced([flat], [sky]).x).toBeGreaterThan(0.3);
  const roof = {
    ...flat,
    color: 0,
    positions: Float32Array.of(-100, 3, -100, 100, 3, -100, 100, 3, 100, -100, 3, 100),
  };
  expect(bounced([flat, roof], [sky]).x).toBe(0);
  const normalMap = {
    pixels: Uint8Array.of(255, 128, 128, 255),
    width: 1,
    height: 1,
    uv: Float32Array.of(0, 0, 1, 0, 1, 1, 0, 1),
  };
  expect(bounced([{ ...flat, normalMap }]).x).toBeLessThan(0.01);
  // The green channel points down in a glTF map without authored tangents.
  const slope = { ...flat, normalMap: { ...normalMap, pixels: Uint8Array.of(128, 255, 255, 255) } };
  const upper = { ...sun, direction: { x: 0, y: -1, z: 1 } };
  const lower = { ...sun, direction: { x: 0, y: 1, z: 1 } };
  expect(bounced([slope], [upper]).x).toBeLessThan(0.01);
  expect(bounced([slope], [lower]).x).toBeGreaterThan(0.8);
  const stretch = {
    ...slope,
    normalMap: { ...slope.normalMap, uv: Float32Array.of(0, 0, 4, 0, 4, 1, 0, 1) },
  };
  const vertical = bounced([stretch]).x / bounced([flat]).x;
  expect(vertical).toBeCloseTo(1 / Math.sqrt(1 + 0.25 ** 2), 3);
});

test("a grazing ray cannot cross a slanted partition or escape past a nearer wall at a corner", () => {
  // x + 1.5y = 0.3. Both (-0.5, 0.5, ±0.5) probes are across the wall.
  const slant = {
    ...wall,
    positions: new Float32Array([4.8, -3, -3, -4.2, 3, -3, -4.2, 3, 3, 4.8, -3, 3]),
  };
  const floor = { ...wall, positions: new Float32Array([-3, 0, -3, 3, 0, -3, 3, 0, 3, -3, 0, 3]) };
  const side = { ...wall, world: { ...wall.world, m03: 0.15 } };
  const bake = (surfaces: (typeof wall)[]) =>
    readLightProbeData(
      bakeLightProbeVolume({
        ...input,
        lights: [],
        samples: 8,
        surfaces,
      }),
      "corner",
    );
  const tilted = sampleLightProbe3D(bake([slant]), { x: 0.15, y: 0.15, z: 0 }, front);
  expect(tilted.weights).toEqual([0, 0, 0, 0.5, 0, 0, 0, 0.5]);
  // The receiver stays on the +X side, but sits below the floor.
  const corner = sampleLightProbe3D(bake([side, floor]), { x: 0.16, y: -0.1, z: 0 }, front);
  expect(corner.weights).toEqual([0, 0.5, 0, 0, 0, 0.5, 0, 0]);
});

test("the two faces of a zero-thickness sheet use only visible probes on their side", () => {
  const data = readLightProbeData(bakeLightProbeVolume(input), "thin-sheet");
  const leftSide = sampleLightProbe3D(data, origin, { x: -1, y: 0, z: 0 });
  const rightSide = sampleLightProbe3D(data, origin, { x: 1, y: 0, z: 0 });
  expect(leftSide.weights).toEqual([0.25, 0, 0.25, 0, 0.25, 0, 0.25, 0]);
  expect(rightSide.weights).toEqual([0, 0.25, 0, 0.25, 0, 0.25, 0, 0.25]);
  // Away from the plane the geometric test stands on its own, even for a flipped normal.
  const beside = sampleLightProbe3D(data, { ...left, x: -0.00005 }, { x: 1, y: 0, z: 0 });
  expect(beside.weights).toEqual(leftSide.weights);
});

test("a normal map changes irradiance without changing the occupied side of a wall", () => {
  const white = { ...wall, doubleSided: true, color: 0xffffff };
  const data = readLightProbeData(
    bakeLightProbeVolume({ ...input, surfaces: [panel, white] }),
    "white wall",
  );
  const point = { ...origin, z: -0.3 };
  const geometric = { x: -1, y: 0, z: 0 };
  const expected = sampleLightProbe3D(data, point, geometric);
  expect(expected.irradiance).toEqual(origin);
  for (const x of [-0.82, -0.64, 0.2]) {
    const mapped = { x, y: 0, z: Math.sqrt(1 - x * x) };
    expect(sampleLightProbe3D(data, point, mapped, geometric)).toEqual(expected);
    if (x < 0) expect(sampleLightProbe3D(data, point, mapped)).toEqual(expected);
  }
  const otherSide = { x: 1, y: 0, z: 0 };
  const flat = sampleLightProbe3D(data, point, otherSide);
  const tilted = sampleLightProbe3D(data, point, front, otherSide);
  expect(tilted.weights).toEqual(flat.weights);
  expect(tilted.irradiance.x).not.toBeCloseTo(flat.irradiance.x);
});

test("the project cache reuses surface capture when relighting and retires it when optical inputs change", async () => {
  await using folder = await temporaryFolder("takten-probe-bake-");
  const root = folder.path;
  const pixels = Uint8Array.of(255, 255, 255, 255);
  const texture = { width: 1, height: 1, pixels, uv: new Float32Array(8) };
  const recipe = { ...input, surfaces: [{ ...panel, texture }, wall] };
  const cold = await cachedLightProbeVolume(root, recipe);
  expect([cold.geometryHit, cold.lightingHit]).toEqual([false, false]);
  expect(cold.bytes).toEqual(bakeLightProbeVolume(recipe));
  const warm = await cachedLightProbeVolume(root, recipe);
  expect([warm.geometryHit, warm.lightingHit]).toEqual([true, true]);
  expect(warm.bytes).toEqual(cold.bytes);
  const light = { ...recipe, lights: [{ ...lamp, position: { ...lamp.position, y: 0.5 } }] };
  const changed = await cachedLightProbeVolume(root, light);
  expect([changed.geometryHit, changed.lightingHit]).toEqual([true, false]);
  expect(changed.bytes).not.toEqual(cold.bytes);
  expect(changed.bytes).toEqual(bakeLightProbeVolume(light));
  pixels[0] = 0;
  const pending = cachedLightProbeVolume(root, recipe);
  pixels[0] = 255;
  const painted = await pending;
  expect([painted.geometryHit, painted.lightingHit]).toEqual([false, false]);
  expect(painted.bytes).not.toEqual(cold.bytes);
  const moved = await cachedLightProbeVolume(root, {
    ...recipe,
    surfaces: [panel, { ...wall, world: { ...wall.world, m03: -0.3 } }],
  });
  expect(moved.geometryHit).toBe(false);
  expect(moved.bytes).not.toEqual(cold.bytes);
  const newSampling = await cachedLightProbeVolume(root, { ...recipe, samples: 128 });
  expect(newSampling.geometryHit).toBe(false);
  const transparent = await cachedLightProbeVolume(root, {
    ...recipe,
    surfaces: [panel, { ...wall, castShadow: false }],
  });
  expect(transparent.geometryHit).toBe(false);
  expect(transparent.bytes).not.toEqual(cold.bytes);
});

test("concurrent cache readers see one consistent publication and aborted bakes can be requested again", async () => {
  await using folder = await temporaryFolder("takten-probe-concurrent-");
  const abort = new AbortController();
  abort.abort(new Error("room removed"));
  await expect(cachedLightProbeVolume(folder.path, input, abort.signal)).rejects.toThrow(
    "room removed",
  );
  const results = await Promise.all([
    cachedLightProbeVolume(folder.path, input),
    cachedLightProbeVolume(folder.path, input),
  ]);
  expect(results.filter((r) => !r.lightingHit)).toHaveLength(1);
  expect(results[0]!.bytes).toEqual(results[1]!.bytes);
});

test("a real colored bounce is directional and cannot cross a thin partition", () => {
  const bytes = bakeLightProbeVolume(input);
  const data = readLightProbeData(bytes, "studio");
  const lit = sampleLightProbe3D(data, right, front).irradiance;
  // Integrating the red panel's reflected radiance over its area at the four
  // visible probes gives mean E = 3.326804. Allow for finite rays and three SH bands.
  expect(Math.abs(lit.x / 3.326804 - 1)).toBeLessThan(0.02);
  expect(lit.y / lit.x).toBeCloseTo(0.01444, 4);
  expect(lit.z / lit.x).toBeCloseTo(0.00518, 4);
  expect(sampleLightProbe3D(data, right, { ...front, z: -1 }).irradiance.x).toBeLessThan(
    lit.x * 0.1,
  );
  expect(sampleLightProbe3D(data, left, front).irradiance.x).toBe(0);
  expect(sampleLightProbe3D(data, left, { x: 0, y: 1, z: 0 }).weights).toEqual([
    0.25, 0, 0.25, 0, 0.25, 0, 0.25, 0,
  ]);
  const open = readLightProbeData(bakeLightProbeVolume({ ...input, surfaces: [panel] }), "open");
  expect(sampleLightProbe3D(open, left, front).irradiance.x).toBeGreaterThan(0.1);
  const off = readLightProbeData(bakeLightProbeVolume({ ...input, lights: [] }), "off");
  expect(sampleLightProbe3D(off, right, front).irradiance.x).toBe(0);
  const empty = readLightProbeData(bakeLightProbeVolume({ ...input, surfaces: [] }), "empty");
  expect(sampleLightProbe3D(empty, right, front).irradiance.x).toBe(0);
});

async function checkMask(bytes: Uint8Array, covered: boolean) {
  const [sheet] = await lightProbeSurfaces(bytes, { castShadow: true });
  const red = { ...flat, emissive: 0xff0000 };
  const shadow = { ...sheet!, world: { ...sheet!.world, m23: -1 } };
  expect(bounced([sheet!, red], []).x > 0).toBe(!covered);
  expect(bounced([shadow, flat]).x > 0).toBe(!covered);
  const size = { x: 1, y: 1, z: 2 };
  const volume = bakeLightProbeVolume({
    size,
    resolution: size,
    lights: [],
    samples: 1,
    surfaces: [{ ...sheet!, world: { ...sheet!.world, m23: -0.5 } }],
  });
  const field = readLightProbeData(volume, "mask");
  const { weights } = sampleLightProbe3D(field, { ...origin, z: -0.1 }, front);
  expect(weights[4]).toBeCloseTo(covered ? 0 : 0.4, 6);
  expect(weights[0]).toBeCloseTo(covered ? 1 : 0.6, 6);
}

test("constant GLB alpha at the mask cutoff blocks primary, shadow and interpolation paths", async () => {
  const { doc, material, primitive, attr } = panelModel(0.5);
  material.setAlphaMode("MASK");
  const io = new NodeIO();
  const white = new Float32Array(12).fill(1);
  const rgba = (alpha: number) =>
    Float32Array.from({ length: 16 }, (_, i) => (i % 4 === 3 ? alpha : 1));
  async function check(
    cutoff: number,
    opacity: number,
    colors: Float32Array<ArrayBuffer>,
    covered: boolean,
  ) {
    material.setAlphaCutoff(cutoff).setBaseColorFactor([0, 0, 0, opacity]);
    primitive.setAttribute("COLOR_0", attr(colors.length === 12 ? "VEC3" : "VEC4", colors));
    await checkMask(await io.writeBinary(doc), covered);
  }
  await check(0.75, 0.75, white, true);
  await check(0.75, 1, rgba(0.75), true);
  await check(0.7, 1, rgba(0.7), true);
  await check(0.75, 1, rgba(0.74999), false);
  // The two JSON material factors become the same uniform on the device.
  await check(0.27, 0.6, rgba(0.45), true);
  await check(0.27, Math.fround(0.6), rgba(0.45), true);
  await check(0.27, 0.6, rgba(0.44999), false);
});

for (const sample of maskCases) {
  test("GLB mask coverage across all probe rays: " + sample.name, async () => {
    await checkMask(await maskSheet(sample), sample.covered);
  });
}

test("the GLB unlit fallback never emits, and hand-authored emission remains explicit", async () => {
  const { doc, material } = panelModel(0.5);
  const unlit = doc.createExtension(KHRMaterialsUnlit);
  material
    .setBaseColorFactor([0, 0, 0, 1])
    .setEmissiveFactor([1, 0, 0])
    .setExtension(KHRMaterialsUnlit.EXTENSION_NAME, unlit.createUnlit());
  const bytes = await new NodeIO().registerExtensions([KHRMaterialsUnlit]).writeBinary(doc);
  const surfaces = await lightProbeSurfaces(bytes);
  const behind = { ...flat, emissive: 0x00ff00 };
  expect(bounced([...surfaces, behind], [])).toEqual(origin);
  expect(bounced([{ ...surfaces[0]!, emissive: 0x0000ff }], []).z).toBeGreaterThan(1);
  await using folder = await temporaryFolder("probe-unlit-");
  const recipe = { resolution: unit, size: unit, surfaces, lights: [] };
  for (const warm of [false, true]) {
    const result = await cachedLightProbeVolume(folder.path, recipe);
    expect(result.lightingHit).toBe(warm);
    expect(
      sampleLightProbe3D(readLightProbeData(result.bytes, "basic"), origin, front).irradiance,
    ).toEqual(origin);
  }
});

test("scaled GLB instances shade like baked vertex positions and unit world normals", async () => {
  async function panelAt(scale: number, flatten: boolean) {
    const { doc, node, primitive, attr } = panelModel(1);
    const sx = flatten ? 1 : scale;
    node.setScale([sx, 1, 1]);
    const positions = flat.positions.map((value, i) => (i % 3 === 0 ? value / sx : value));
    primitive.setAttribute("POSITION", attr("VEC3", positions));
    const x = flatten ? 0.6 / scale : 0.6;
    const length = Math.sqrt(x * x + 0.64);
    primitive.setAttribute(
      "NORMAL",
      attr("VEC3", Float32Array.of(0, 0, -1, x / length, 0, -0.8 / length, 0, 0, -1, 0, 0, -1)),
    );
    return lightProbeSurfaces(await new NodeIO().writeBinary(doc));
  }
  for (const scale of [0.25, 0.125]) {
    const scaled = await panelAt(scale, false);
    const saved = scaled[0]!.normals!.slice();
    const direct = bounced(scaled).x;
    expect(direct).toBeGreaterThan(0.1);
    expect(direct).toBeCloseTo(bounced(await panelAt(scale, true)).x, 6);
    expect(scaled[0]!.normals).toEqual(saved);
  }
});

test("GLB captures the selected scene, parent transforms and textured material at each occurrence", async () => {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const attr = (type: GLTF.AccessorType, values: number[]) =>
    doc.createAccessor("", buffer).setType(type).setArray(new Float32Array(values));
  const pixels = Buffer.from([255, 128, 0, 0, 255, 255, 255, 255]);
  const image = await sharp(pixels, { raw: { width: 2, height: 1, channels: 4 } })
    .png()
    .toBuffer();
  const texture = doc.createTexture().setMimeType("image/png").setImage(image);
  const paint = doc
    .createMaterial("paint")
    .setBaseColorTexture(texture)
    .setAlphaMode("MASK")
    .setAlphaCutoff(0.3)
    .setMetallicFactor(0.25)
    .setDoubleSided(true);
  paint.getBaseColorTextureInfo()!.setMagFilter(9728).setWrapS(33071);
  const triangle = doc
    .createPrimitive()
    .setAttribute("POSITION", attr("VEC3", [0, 0, 0, 1, 0, 0, 0, 1, 0]))
    .setAttribute("COLOR_0", attr("VEC3", [1, 0, 0, 0, 1, 0, 0, 0, 1]))
    .setAttribute("TEXCOORD_0", attr("VEC2", [0, 0, 1, 0, 0, 1]))
    .setMaterial(paint);
  const mesh = doc.createMesh().addPrimitive(triangle);
  doc.createScene("Elsewhere").addChild(doc.createNode().setMesh(mesh).setTranslation([9, 0, 0]));
  const scene = doc.createScene("Workshop").addChild(
    doc
      .createNode()
      .setScale([-2, 1, 1])
      .addChild(doc.createNode().setMesh(mesh).setTranslation([1, 0, 2])),
  );
  doc.getRoot().setDefaultScene(scene);
  const bytes = await new NodeIO().writeBinary(doc);
  const world = { ...affine3D.identity(), m03: 3 };
  const [surface] = await lightProbeSurfaces(bytes, { world, castShadow: false });
  expect(surface!.slot).toBe("paint");
  expect(surface!.castShadow).toBe(false);
  expect(surface!.world).toMatchObject({ m03: 1, m00: -2, m23: 2 });
  expect(surface!.doubleSided).toBe(true);
  expect(surface!.metalness).toBeCloseTo(0.25);
  expect(surface!.alphaMode).toBe("mask");
  expect(surface!.alphaCutoff).toBeCloseTo(0.3);
  expect(surface!.colors!.subarray(4, 8)).toEqual(new Float32Array([0, 1, 0, 1]));
  expect(Array.from(surface!.texture!.pixels)).toEqual(Array.from(pixels));
  expect(surface!.texture!.nearest).toBe(true);
  const light = bounced([surface!]);
  expect(light.x + light.y + light.z).toBeGreaterThan(0);
  expect(light.y).toBeGreaterThan(light.x);
  expect(light.y).toBeGreaterThan(light.z);
  const [other] = await lightProbeSurfaces(bytes, { scene: "Elsewhere" });
  expect(other!.world.m03).toBe(9);
  await expect(lightProbeSurfaces(bytes, { name: "part.glb", scene: "bad" })).rejects.toThrow(
    /part\.glb.*bad/,
  );
  const rotation = doc
    .createExtension(KHRTextureTransform)
    .createTransform()
    .setScale([0.25, 0.5])
    .setOffset([0.125, 0.875])
    .setRotation(Math.PI / 2);
  paint.getBaseColorTextureInfo()!.setExtension(KHRTextureTransform.EXTENSION_NAME, rotation);
  const transformed = await new NodeIO().registerExtensions([KHRTextureTransform]).writeBinary(doc);
  const [bound] = await lightProbeSurfaces(transformed);
  // Same T × R × S binding as GLTFLoader and nativeGeometry.
  expect(bound!.texture!.uv).toEqual(Float32Array.of(0.125, 0.875, 0.125, 0.625, 0.625, 0.875));
  paint.setName("");
  const unnamed = await new NodeIO().registerExtensions([KHRTextureTransform]).writeBinary(doc);
  expect((await lightProbeSurfaces(unnamed))[0]!.slot).toBe("material_0");
});

test("GLB morph normals and joint rotations affect the authored surface response", async () => {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const vectors = (values: number[]) =>
    doc.createAccessor("", buffer).setType("VEC3").setArray(Float32Array.from(values));
  const attributes = (x: number, y: number, z: number) => vectors([x, y, z, x, y, z, x, y, z]);
  const target = doc.createPrimitiveTarget().setAttribute("NORMAL", attributes(0.8, 0, 0.4));
  const triangle = doc
    .createPrimitive()
    .setAttribute("POSITION", vectors([-3, -2, 0, 0, 3, 0, 3, -2, 0]))
    .setAttribute("NORMAL", attributes(0, 0, -1))
    .setAttribute(
      "JOINTS_0",
      doc.createAccessor("", buffer).setType("VEC4").setArray(new Uint8Array(12)),
    )
    .setAttribute(
      "WEIGHTS_0",
      doc
        .createAccessor("", buffer)
        .setType("VEC4")
        .setNormalized(true)
        .setArray(Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0)),
    )
    .setMaterial(doc.createMaterial().setMetallicFactor(0))
    .addTarget(target);
  const joint = doc
    .createNode("joint")
    .setTranslation([0, 0, 1])
    .setRotation([0, 0, Math.SQRT1_2, Math.SQRT1_2]);
  const skin = doc.createSkin().addJoint(joint);
  const node = doc
    .createNode("panel")
    .setMesh(doc.createMesh().addPrimitive(triangle).setWeights([1]))
    .setSkin(skin);
  doc.createScene("room").addChild(joint).addChild(node);
  const surfaces = await lightProbeSurfaces(await new NodeIO().writeBinary(doc));
  const direct = bounced(surfaces).x;
  const oblique = bounced(surfaces, [{ ...sun, direction: { x: 0, y: -0.8, z: 0.6 } }]).x;
  expect(oblique).toBeGreaterThan(0.5);
  expect(direct / oblique).toBeCloseTo(0.6, 4);
});
