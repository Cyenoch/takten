import type { FluidVolumeBinding, FluidRecovery, FluidVolumeOptions } from "@takten/particles";
import { showsLayer, type View3D } from "@takten/render";
import {
  AmbientLight,
  Box3,
  Color,
  DepthTexture,
  DirectionalLight,
  ExternalTexture,
  Frustum,
  HalfFloatType,
  LinearFilter,
  Matrix4,
  Mesh,
  PlaneGeometry,
  Vector3,
  Vector4,
  type Camera,
  type Scene,
} from "three";
import { NodeMaterial, type Node } from "three/webgpu";
import {
  cameraProjectionMatrixInverse,
  cameraWorldMatrix,
  float,
  getViewPosition,
  positionLocal,
  screenUV,
  texture,
  texture3D,
  uniform,
  vec4,
  wgslFn,
} from "three/tsl";
import { surfaceSettings } from "../three/programs";
import { allocateField } from "./compute";

// The segment starts on the current pixel's near plane and ends at the opaque depth.
// Clip in segment coordinates to handle perspective and orthographic views alike.
const march = `fn volumeRay(
  grid: texture_3d<f32>, gridSampler: sampler, start: vec3f, solid: vec3f,
  corner: vec3f, extent: vec3f, coeff: vec4f, fire: vec3f, smoke: vec3f, light: vec3f
) -> vec4f {
  let ray = solid - start;
  var enter = 0.0;
  var leave = 1.0;
  for (var axis = 0u; axis < 3u; axis++) {
    let offset = corner[axis] - start[axis];
    let delta = ray[axis];
    if (abs(delta) < 1e-7) {
      if (offset > 0.0 || offset + extent[axis] < 0.0) { return vec4f(0.0); }
    } else {
      let a = offset / delta;
      let b = (offset + extent[axis]) / delta;
      enter = max(enter, min(a,b));
      leave = min(leave, max(a,b));
    }
  }
  if (leave <= enter) { return vec4f(0.0); }
  let step = ray * ((leave - enter) / coeff.w);
  let distance = length(step);
  var location = start + ray * enter + step * 0.5;
  var rgb = vec3f(0.0);
  var transmission = 1.0;
  for (var i = 0u; i < u32(coeff.w); i++) {
    let cell = textureSampleLevel(grid, gridSampler, (location - corner) / extent, 0.0);
    let opacity = 1.0 - exp(-cell.b * coeff.y * distance);
    let emission = fire * cell.g * cell.g * coeff.x * distance;
    rgb += transmission * (emission + smoke * light * coeff.z * opacity);
    transmission *= 1.0 - opacity;
    if (transmission < 0.001) { break; }
    location += step;
  }
  return vec4f(min(rgb,vec3f(65504.0)), 1.0 - transmission);
}`;

function volumeMesh(resource: GPUTexture, options: FluidVolumeOptions) {
  const { min, size, emission, extinction, lighting, samples } = options;
  // r188 uses is3DTexture for the WGSL binding and ExternalTexture for borrowed ownership.
  const external = Object.assign(new ExternalTexture(resource), { is3DTexture: true });
  external.generateMipmaps = false;
  external.minFilter = LinearFilter;
  external.type = HalfFloatType;
  const grid = texture3D(external);
  const depth = texture(new DepthTexture(1, 1), screenUV);
  // This WebGPU-only pass starts at the reversed near plane.
  const near = getViewPosition(screenUV, float(1), cameraProjectionMatrixInverse);
  const solid = getViewPosition(screenUV, depth, cameraProjectionMatrixInverse);
  const corner = new Vector3().copy(min);
  const extent = new Vector3().copy(size);
  const box = new Box3(corner, corner.clone().add(extent));
  const light = uniform(new Color());
  const material = new NodeMaterial();
  Object.assign(material, surfaceSettings);
  material.depthTest = false;
  material.vertexNode = vec4(positionLocal.xy, 0, 1);
  material.fragmentNode = wgslFn<Record<string, Node>>(march)({
    grid,
    gridSampler: grid,
    start: cameraWorldMatrix.mul(vec4(near, 1)).xyz,
    solid: cameraWorldMatrix.mul(vec4(solid, 1)).xyz,
    corner: uniform(corner),
    extent: uniform(extent),
    coeff: uniform(new Vector4(emission, extinction, lighting, samples)),
    fire: uniform(new Color(options.fire)),
    smoke: uniform(new Color(options.smoke)),
    light,
  });
  const mesh = new Mesh(new PlaneGeometry(2, 2), material);
  box.getCenter(mesh.position);
  mesh.frustumCulled = false;
  return {
    box,
    mesh,
    attach(scene: Scene, capture: DepthTexture) {
      depth.value = capture;
      const illumination = light.value.setRGB(0, 0, 0);
      // Isotropic single scattering under the visible ambient and parallel lights.
      for (const lamp of scene.children) {
        if (!lamp.visible || !(lamp instanceof AmbientLight || lamp instanceof DirectionalLight))
          continue;
        illumination.r += lamp.color.r * lamp.intensity;
        illumination.g += lamp.color.g * lamp.intensity;
        illumination.b += lamp.color.b * lamp.intensity;
      }
      scene.add(mesh);
    },
    dispose() {
      mesh.removeFromParent();
      material.dispose();
      mesh.geometry.dispose();
      external.dispose();
    },
  };
}

function createVolume(device: GPUDevice, binding: FluidVolumeBinding) {
  const owned: (GPUTexture | GPUBuffer)[] = [];
  function release() {
    for (const resource of owned) resource.destroy();
    owned.length = 0;
  }
  try {
    const { field, advance } = allocateField(device, binding.plan, owned, () => owned.length > 0);
    const view = volumeMesh(field.material, binding.options);
    let previous: FluidVolumeBinding["published"];
    return {
      view,
      update() {
        const { tick, source, options, published } = binding;
        if (!source) return;
        const { revision } = source;
        if (previous?.revision === revision && previous.tick === tick) return;
        let reason: FluidRecovery["reason"] | undefined;
        if (published && published.revision !== revision) reason = "source";
        else if (published && !previous) reason = "device";
        else if (previous && tick < previous.tick) reason = "seek";
        let from = reason ? 0 : (previous?.tick ?? 0);
        const reset = tick - from > options.maxSteps;
        if (reset) {
          if (options.onOverflow === "error")
            throw new RangeError(
              "volume: missing ticks " +
                (from + 1) +
                " through " +
                tick +
                " exceed " +
                options.maxSteps +
                " steps",
            );
          reason ??= "gap";
          from = tick - 1;
        }
        for (let i = from + 1; i <= tick; i++) {
          advance(source.injection(i), !!reason && i === from + 1);
        }
        if (reason)
          binding.recovery = {
            reason,
            action: reset ? "reset" : "reconstruct",
            revision,
            tick,
            steps: tick - from,
          };
        binding.published = previous = { tick, revision };
      },
      dispose() {
        view.dispose();
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

export class FluidVolumes {
  bindings = new Set<FluidVolumeBinding>();
  private readonly live = new Map<FluidVolumeBinding, ReturnType<typeof createVolume>>();
  private readonly visible: ReturnType<typeof volumeMesh>[] = [];
  private readonly frustum = new Frustum();
  private readonly projection = new Matrix4();

  constructor(private readonly device: GPUDevice) {}

  beginFrame() {
    for (const [binding, volume] of this.live) {
      if (!this.bindings.has(binding) || !binding.tick) {
        volume.dispose();
        this.live.delete(binding);
      }
    }
    for (const binding of this.bindings) {
      if (!binding.tick) {
        binding.published = undefined;
        continue;
      }
      let volume = this.live.get(binding);
      if (!volume) {
        volume = createVolume(this.device, binding);
        this.live.set(binding, volume);
      }
      try {
        volume.update();
      } catch (error) {
        volume.dispose();
        this.live.delete(binding);
        throw error;
      }
    }
  }

  select(camera: Camera, view?: View3D) {
    if (!this.live.size) return false;
    this.frustum.setFromProjectionMatrix(
      this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    for (const [binding, volume] of this.live) {
      if (
        (!view || showsLayer(view, binding.options.layer)) &&
        this.frustum.intersectsBox(volume.view.box)
      )
        this.visible.push(volume.view);
    }
    return this.visible.length > 0;
  }

  draw(scene: Scene, depth: DepthTexture) {
    for (const view of this.visible) view.attach(scene, depth);
  }

  detach() {
    for (const view of this.visible) view.mesh.removeFromParent();
    this.visible.length = 0;
  }

  bytes() {
    let bytes = 0;
    for (const binding of this.live.keys()) bytes += binding.plan.residentBytes;
    return bytes;
  }

  dispose() {
    this.detach();
    for (const volume of this.live.values()) volume.dispose();
    this.live.clear();
  }
}
