import { encodeLightProbeData, probeRows } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { bakeLightProbeVolume } from "@takten/media/model-bake";

// The same quadratic basis term has opposite signs in the red and green channels.
export function signedProbe() {
  const data = new Float32Array(probeRows * 4);
  data[18] = -1;
  data[19] = 1;
  data[27] = 1;
  for (let i = 31; i < data.length; i += 4) data[i] = 2;
  const size = { x: 1, y: 1, z: 1 };
  return encodeLightProbeData({ size, resolution: size, data });
}

// A red emitter overhangs only the +X face of the wall. The wall itself is the receiver.
export function bakeWall() {
  const wall = {
    world: affine3D.identity(),
    doubleSided: true,
    color: 0xffffff,
    positions: Float32Array.of(0.05, -2, -2, 0.05, 2, -2, 0.05, 2, 2, 0.05, -2, 2),
    indices: Uint16Array.of(0, 1, 2, 0, 2, 3),
  };
  const emitter = {
    ...wall,
    positions: Float32Array.of(0.05, -2, 0.35, 2, -2, 0.35, 2, 2, 0.35, 0.05, 2, 0.35),
    emissive: 0xff0000,
  };
  return bakeLightProbeVolume({
    size: { x: 0.5, y: 0.5, z: 0.5 },
    resolution: { x: 2, y: 2, z: 2 },
    surfaces: [wall, emitter],
    lights: [],
    samples: 512,
  });
}

// A matte panel faces -Z. The lamp and panel are both on the positive X side of a thin wall.
export function bakePanel(color: number, sealed: boolean) {
  const size = { x: 2, y: 2, z: 2 };
  const panel = {
    world: affine3D.identity(),
    color,
    positions: new Float32Array([0, -2, 1.5, 3, -2, 1.5, 3, 2, 1.5, 0, 2, 1.5]),
    indices: new Uint16Array([0, 2, 1, 0, 3, 2]),
  };
  const wall = {
    ...panel,
    color: 0,
    positions: new Float32Array([0, -3, -3, 0, 3, -3, 0, 3, 3, 0, -3, 3]),
  };
  return bakeLightProbeVolume({
    size,
    resolution: size,
    surfaces: sealed ? [panel, wall] : [panel],
    lights: [{ kind: "point", position: { x: 1, y: 0, z: 0.75 }, intensity: 12, range: 6 }],
    samples: 512,
  });
}
