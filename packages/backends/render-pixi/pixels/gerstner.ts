import type { World } from "@takten/ecs";
import { Water3D, waterWaves3D } from "@takten/graphics3d";
import { sampleGerstner } from "@takten/math";
import {
  FloatType,
  Mesh,
  NearestFilter,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Vector2,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { NodeMaterial, WebGPURenderer } from "three/webgpu";
import { positionGeometry, uniform, vec4 } from "three/tsl";
import { WaveUniforms } from "../src/three/water";
import { gerstnerShader } from "../src/three/waterFields";
import { waterVertexGPU } from "../src/three/waterOpticsGPU";
import { check } from "./report";
import { BACKEND } from "./scene";

/** Every vertex evaluates the same input, so raster interpolation preserves all four float channels. */
export async function gerstner(world: World) {
  const webgl = BACKEND === "webgl2" ? new WebGLRenderer() : undefined;
  const gpu = webgl ? undefined : new WebGPURenderer();
  if (gpu) await gpu.init();
  const renderer = webgl ?? gpu!;
  const target = new WebGLRenderTarget(1, 1, {
    type: FloatType,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    depthBuffer: false,
  });
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 5);
  camera.position.z = 1;
  const scene = new Scene();
  const field = new WaveUniforms();
  const point = new Vector2();
  const material = webgl
    ? new ShaderMaterial({
        uniforms: {
          locationXZ: { value: point },
          waves: { value: field.waves },
          phases: { value: field.phase },
        },
        vertexShader: `precision highp float;
uniform vec2 locationXZ;
uniform mat4 waves;
uniform vec4 phases;
varying vec4 result;
${gerstnerShader("glsl")}
void main() {
  mat3 sampleWave = tkGerstner(locationXZ, waves, phases);
  result = vec4(sampleWave[0].y, sampleWave[1]);
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`,
        fragmentShader: `precision highp float;
varying vec4 result;
void main() { gl_FragColor = result; }`,
      })
    : new NodeMaterial();
  if (material instanceof NodeMaterial) {
    const { offset, normal } = waterVertexGPU(uniform(point), field);
    material.vertexNode = vec4(positionGeometry.xy, 0, 1);
    material.fragmentNode = vec4(offset.y, normal).toVarying();
  }
  material.toneMapped = false;
  material.blending = NoBlending;
  const mesh = new Mesh(new PlaneGeometry(2, 2), material);
  scene.add(mesh);
  const lake = world.spawn();
  world.add(lake, Water3D, {
    amplitude: 0.23,
    direction: -0.78,
    speed: 2.3,
    wavelength: 3.2,
    steepness: 1,
  });
  const rgba = new Float32Array(4);
  const read = async () => {
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    if (webgl) {
      webgl.readRenderTargetPixels(target, 0, 0, 1, 1, rgba);
      if (webgl.getContext().getError() !== 0) throw new Error("Gerstner float readback failed");
    } else {
      const data = await gpu!.readRenderTargetPixelsAsync(target, 0, 0, 1, 1);
      if (!(data instanceof Float32Array)) throw new Error("expected RGBA32F wave samples");
      rgba.set(data);
    }
    return rgba.slice();
  };
  try {
    for (const count of [0, 1, 2, 3, 4]) {
      world.setField(lake, Water3D, "octaves", count);
      const data = world.get(lake, Water3D);
      const waves = waterWaves3D(data);
      let elevation = 0,
        normal = 0,
        repeat = true;
      for (const [x, z, seconds] of [
        [0, 0, 0],
        [-0.5, 0.75, 0.125],
        [2, 4.5, 4.1],
        [-7.25, 0, 40.5],
        [3.125, -2.625, 86400.375],
      ] as const) {
        field.set(data, seconds);
        point.set(x, z);
        const sample = sampleGerstner(waves, x, z, seconds);
        const gpuSample = await read();
        const again = await read();
        repeat &&= gpuSample.every((component, i) => component === again[i]);
        elevation = Math.max(elevation, Math.abs(sample.y - gpuSample[0]!));
        normal = Math.max(
          normal,
          Math.abs(sample.normalX - gpuSample[1]!),
          Math.abs(sample.normalY - gpuSample[2]!),
          Math.abs(sample.normalZ - gpuSample[3]!),
        );
      }
      check(
        count + " Gerstner bands reproduce CPU elevation and analytic normals in the vertex shader",
        elevation < 2e-6 && normal < 1e-5 && repeat,
        { elevation, normal, repeat },
      );
    }
  } finally {
    world.destroyImmediate(lake);
    mesh.geometry.dispose();
    material.dispose();
    camera.dispose();
    target.dispose();
    await renderer.dispose();
  }
}
