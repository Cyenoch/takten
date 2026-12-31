import type { EntityId } from "@takten/ecs";
import {
  Bone,
  BufferAttribute,
  FloatType,
  HalfFloatType,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  type Material,
  NearestFilter,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  Skeleton,
  SkinnedMesh,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { MeshStandardNodeMaterial, WebGPURenderer } from "three/webgpu";
import { normalViewGeometry, positionView, vec4 } from "three/tsl";
import { crowds, type CrowdBinding } from "../src/three/crowd";
import { installCrowdGL } from "../src/three/crowdGL";
import { skinningNode } from "../src/three/crowdGPU";
import { Instances, type Drawable } from "../src/three/instances";
import { BACKEND } from "./scene";
import { check } from "./report";

/** Read full-precision interpolants from the same r188 vertex shaders used by the renderer. */
export async function skinFloats() {
  const gl = BACKEND === "webgl2" ? new WebGLRenderer() : undefined;
  const gpu = gl ? undefined : new WebGPURenderer();
  if (gpu) {
    await gpu.init();
    if (!("isWebGPUBackend" in gpu.backend)) {
      await gpu.dispose();
      throw new Error("Skin verification requires WebGPU");
    }
  }
  const renderer = gl ?? gpu!;
  try {
    await evaluatePalette(renderer, FloatType);
    await evaluatePalette(renderer, HalfFloatType);
    if (gl) compactIndex(gl);
  } finally {
    await renderer.dispose();
  }
}

async function evaluatePalette(
  renderer: WebGPURenderer | WebGLRenderer,
  type: typeof FloatType | typeof HalfFloatType,
) {
  const gl = renderer instanceof WebGLRenderer ? renderer : undefined;
  const gpu = renderer instanceof WebGPURenderer ? renderer : undefined;
  const width = 256;
  const target = new WebGLRenderTarget(width, 1, {
    type: FloatType,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    depthBuffer: false,
  });
  const camera = new OrthographicCamera(-16, 16, 0.25, -0.25, 0.1, 10);
  camera.position.z = 4;
  const single = new Scene();
  const packed = new Scene();
  const geometry = new PlaneGeometry(0.75, 0.75);
  const skinIndex = new BufferAttribute(new Uint16Array(16), 4);
  const skinWeight = new BufferAttribute(new Float32Array(16), 4);
  for (let i = 0; i < 4; i++) {
    skinIndex.setXYZW(i, 0, 1, 0, 0);
    const t = (i + 1) / 5;
    skinWeight.setXYZW(i, t, 1 - t, 0, 0);
  }
  geometry.setAttribute("skinIndex", skinIndex);
  geometry.setAttribute("skinWeight", skinWeight);
  const instances = new Instances(packed, undefined, { maxTextureSize: 4096, type });
  instances.beginFrame(1);
  const materials: Material[] = [];
  const base = new MeshStandardMaterial();
  const actors = Array.from({ length: 32 }, (_, i) => {
    const skin: SkinnedMesh = new SkinnedMesh(geometry, base);
    const a = new Bone(),
      b = new Bone();
    skin.add(a, b);
    skin.bind(new Skeleton([a, b]));
    if (type === HalfFloatType) {
      // Exact binary fractions isolate the half texture's row addressing and
      // decoding from the unavoidable quantization of arbitrary angles.
      a.matrixAutoUpdate = b.matrixAutoUpdate = false;
      a.matrix.makeShear(0, 0, 0, 0, (i - 16) / 32, 0);
      b.matrix.makeShear(0, 0, 0, 0, 0, (32 - i) / 64).setPosition(0, 0, (i - 8) / 64);
      skin.position.set(i - 15.5, 0, 0.25);
    } else {
      a.rotation.y = (i - 16) / 40;
      b.rotation.x = (32 - i) / 60;
      b.position.z = (i - 8) * 0.02;
      skin.position.set(i - 15.5, 0, 0.2);
      skin.scale.set(1, 0.8, 1.3);
      skin.rotation.y = 0.1;
    }
    skin.updateMatrixWorld(true);
    instances.add((i + 1) as EntityId, { root: skin, layer: 0, surface: undefined });
    single.add(skin);
    return skin;
  });
  const groups: Drawable[] = [];
  instances.finish(groups, () => {});
  const mesh = packed.children[0];
  if (!(mesh instanceof InstancedMesh) || groups.length !== 1)
    throw new Error("expected one skin pool");
  const binding = crowds.get(mesh)!;
  for (const actor of actors) actor.visible = true;
  function material(normal: boolean, crowd?: CrowdBinding) {
    if (gpu) {
      const result = new MeshStandardNodeMaterial();
      if (crowd) result.positionNode = skinningNode(crowd);
      result.fragmentNode = vec4(normal ? normalViewGeometry : positionView, 1);
      result.blending = NoBlending;
      materials.push(result);
      return result;
    }
    const result = new MeshStandardMaterial({ blending: NoBlending });
    result.customProgramCacheKey = () => (normal ? "readSkinNormal" : "readSkinPosition");
    result.onBeforeCompile = (shader) => {
      shader.fragmentShader =
        "precision highp float;\nvarying vec3 vViewPosition;\nvarying vec3 vNormal;\nvoid main() { gl_FragColor=vec4(" +
        (normal ? "normalize(vNormal)" : "-vViewPosition") +
        ",1.0); }";
    };
    if (crowd) installCrowdGL(result, crowd);
    materials.push(result);
    return result;
  }
  async function read(scene: Scene) {
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    if (gl) {
      const values = new Float32Array(width * 4);
      gl.readRenderTargetPixels(target, 0, 0, width, 1, values);
      if (gl.getContext().getError()) throw new Error("Skin float readback failed");
      return values;
    }
    const values = await gpu!.readRenderTargetPixelsAsync(target, 0, 0, width, 1);
    if (!(values instanceof Float32Array)) throw new Error("expected RGBA32F skin samples");
    return values;
  }
  try {
    for (const normal of [false, true]) {
      const reference = material(normal);
      for (const actor of actors) actor.material = reference;
      mesh.material = material(normal, binding);
      const original = await read(single);
      const result = await read(packed);
      let maximum = 0,
        magnitude = 0;
      for (let i = 0; i < actors.length; i++) {
        for (const x of [3, 4]) {
          const offset = (8 * i + x) * 4;
          if (result[offset + 3] !== 1 || original[offset + 3] !== 1)
            throw new Error("missing sample for actor " + i);
          let error = 0;
          for (let j = 0; j < 3; j++) {
            error += (original[offset + j]! - result[offset + j]!) ** 2;
            magnitude += Math.abs(result[offset + j]!);
          }
          maximum = Math.max(maximum, Math.sqrt(error));
        }
      }
      const format = type === FloatType ? "RGBA32F" : "RGBA16F";
      check(
        format +
          " palette " +
          (normal ? "normals" : "positions") +
          " match 32 separate two-joint skins within 1e-4",
        binding.texture.type === type && magnitude > 50 && maximum < 1e-4,
        { maximum, magnitude },
      );
    }
  } finally {
    instances.dispose();
    for (const skin of actors) {
      skin.skeleton.dispose();
      skin.dispose();
    }
    for (const material of [...materials, base]) material.dispose();
    geometry.dispose();
    packed.dispose();
    single.dispose();
    camera.dispose();
    renderer.setRenderTarget(null);
    target.dispose();
  }
}

// Explicitly select the portable GL submission on devices that also offer multi-draw.
function compactIndex(renderer: WebGLRenderer) {
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 0.5, -0.5, 0.1, 10);
  const target = new WebGLRenderTarget(64, 32);
  const instances = new Instances(scene);
  const material = new MeshBasicMaterial({ color: 0xffffff });
  const planes = [1, 2, 3].map((segments) => new PlaneGeometry(0.5, 0.75, segments));
  try {
    instances.beginFrame(1);
    for (const [i, geometry] of planes.entries()) {
      const root = new Mesh(geometry, material);
      root.position.x = i - 0.5;
      root.updateMatrixWorld();
      instances.add((i + 1) as EntityId, {
        root,
        layer: 0,
        surface: undefined,
        staticGeometry: true,
      });
    }
    const groups: Drawable[] = [];
    instances.finish(groups, () => {}, "webgl2");
    renderer.setRenderTarget(target);
    const scans = [0, 1, 2, 0].map((x) => {
      camera.position.set(x, 0, 2);
      renderer.render(scene, camera);
      const pixels = new Uint8Array(64 * 4);
      renderer.readRenderTargetPixels(target, 0, 16, 64, 1, pixels);
      const { calls, triangles } = renderer.info.render;
      return { calls, triangles, left: pixels[16 * 4], right: pixels[48 * 4] };
    });
    check(
      "the WebGL2 compact index follows camera changes and returns to the original visible ranges",
      groups.length === 1 &&
        scans.every(
          ({ calls, triangles, left, right }, i) =>
            calls === 1 &&
            triangles === (i === 1 ? 10 : 6) &&
            left === 255 &&
            right === (i === 2 ? 0 : 255),
        ) &&
        renderer.getContext().getError() === 0,
      scans,
    );
  } finally {
    renderer.setRenderTarget(null);
    instances.dispose();
    for (const geometry of planes) geometry.dispose();
    material.dispose();
    target.dispose();
    scene.dispose();
    camera.dispose();
  }
}
