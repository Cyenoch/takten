import { ExternalSource, Texture, type WebGPURenderer as PixiRenderer } from "pixi.js";
import {
  ACESFilmicToneMapping,
  DepthTexture,
  Vector2,
  Vector3,
  Vector4,
  ExternalTexture,
  HalfFloatType,
  LinearSRGBColorSpace,
  LinearToneMapping,
  Mesh,
  MeshBasicMaterial,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  RenderTarget,
  Scene,
  SRGBColorSpace,
} from "three";
import {
  type Node,
  NodeMaterial,
  MeshStandardNodeMaterial,
  PMREMGenerator,
  QuadMesh,
  WebGPUBackend,
  WebGPURenderer,
  type CubeRenderTarget,
} from "three/webgpu";
import { BlendMode } from "@takten/render";
import type { ViewInputs } from "./viewMaterials";
import { destinationInputs } from "./blend";
import { surfaceSettings, surfaceWgsl, type DeviceProgram } from "./programs";
import {
  cameraProjectionMatrixInverse,
  getViewPosition,
  highpModelNormalViewMatrix,
  positionWorld,
  normalWorldGeometry,
  faceDirection,
  bool,
  Fn,
  Discard,
  output,
  attribute,
  materialColor,
  materialEmissive,
  normalViewGeometry,
  normalMap,
  float,
  positionLocal,
  positionView,
  positionViewDirection,
  screenUV,
  screenSize,
  uniform,
  wgslFn,
  colorSpaceToWorking,
  renderOutput,
  texture,
  premultiplyAlpha,
  unpremultiplyAlpha,
  uv,
  vertexColor,
  vec4,
  vec3,
  vec2,
} from "three/tsl";
import type { RendererOptions } from "../device";
import { gpuCaps } from "../gpuCaps";
import type { ParticleCompute } from "../compute/runtime";
import { spatialDevice, type SpatialDevice } from "./device";

export async function openSpatialGPU(
  pixi: PixiRenderer,
  platform: RendererOptions["platform"],
  device: GPUDevice,
  antialias: boolean,
  compute?: boolean,
): Promise<SpatialDevice> {
  const canvas = platform.createCanvas(4, 4);
  const renderer = new WebGPURenderer({ canvas, device, alpha: true });
  renderer.frameAutoUpdate = false;
  // PixiRender observes device.lost even when the device was explicitly destroyed.
  renderer.onDeviceLost = () => {};
  const onError = device.onuncapturederror;
  try {
    await renderer.init();
    if (!(renderer.backend instanceof WebGPUBackend))
      throw new Error("[render-pixi] Three failed to initialize native WebGPU");
    const particles = compute
      ? new (await import("../compute/runtime")).ParticleCompute(device, renderer)
      : undefined;
    const volumes = compute
      ? new (await import("../fields/volume")).FluidVolumes(device)
      : undefined;
    return createDevice(pixi, device, renderer, antialias, platform.name, particles, volumes);
  } catch (error) {
    await renderer.dispose();
    throw error;
  } finally {
    // r188 assigns the supplied device's handler. Keep the engine's single reporting path.
    device.onuncapturederror = onError;
  }
}

function createDevice(
  pixi: PixiRenderer,
  device: GPUDevice,
  renderer: WebGPURenderer,
  antialias: boolean,
  platform: RendererOptions["platform"]["name"],
  particleCompute?: ParticleCompute,
  volumes?: import("../fields/volume").FluidVolumes,
) {
  const input = texture(undefined, uv().flipY());
  const straight = unpremultiplyAlpha(input);
  const linear = texture();
  function pass(fragmentNode: NodeMaterial["fragmentNode"]) {
    const material = new NodeMaterial();
    material.fragmentNode = fragmentNode;
    material.depthTest = material.depthWrite = false;
    material.blending = NoBlending;
    return material;
  }
  const data = pass(straight);
  const decoded = colorSpaceToWorking(straight, SRGBColorSpace);
  const color = pass(decoded);
  const associated = pass(premultiplyAlpha(decoded));
  // r188 renderOutput unassociates before tone mapping and reassociates in the output space.
  const neutral = pass(renderOutput(linear, LinearToneMapping, SRGBColorSpace, false));
  const filmic = pass(renderOutput(linear, ACESFilmicToneMapping, SRGBColorSpace, false));
  const linearExposure = uniform(1);
  const linearNeutral = pass(
    linear.a
      .lessThanEqual(0)
      .select(vec4(0), vec4(linear.rgb.max(0).mul(linearExposure), linear.a.clamp(0, 1))),
  );
  const linearFilmic = pass(
    renderOutput(linear, ACESFilmicToneMapping, LinearSRGBColorSpace, false),
  );
  const quad = new QuadMesh(neutral);
  return spatialDevice<RenderTarget, CubeRenderTarget>({
    particleCompute,
    volumes,
    available: true,
    renderer,
    pixi,
    Target: RenderTarget,
    createProgram: createSurfaceGPU,
    viewMaterial(source, { cut, decals, mode, instances }) {
      const material = renderer.library.fromMaterial(source.clone());
      if (instances) {
        const coverage = attribute("tkCoverage", "vec2");
        material.opacityNode = coverage.x;
        material.alphaTestNode = coverage.y;
      }
      if (cut) {
        const clip = uniform(cut.projection).mul(vec4(positionWorld, 1));
        const circle = uniform(cut.circle),
          raster = uniform(cut.raster),
          edge = uniform(cut.edge);
        const ndc = clip.xyz.div(clip.w);
        const distance = ndc.xy.sub(circle.xy).mul(raster.xy).length().div(circle.w);
        const pixel = ndc.xy.add(1).mul(raster.zw).floor();
        const threshold = edge.z
          .greaterThan(0.5)
          .select(float(0.5), pixel.dot(vec2(0.06711, 0.00584)).fract().mul(52.982).fract());
        const removed = edge.y.mul(
          distance.smoothstep(edge.x.max(0.000001).oneMinus(), 1).oneMinus(),
        );
        const keep = clip.w
          .lessThanEqual(0)
          .or(ndc.z.greaterThanEqual(circle.z))
          .or(distance.greaterThanEqual(1))
          .or(removed.lessThanEqual(threshold));
        material.maskNode = keep;
        material.maskShadowNode = cut.edge.w ? keep : bool(true);
        if (material.fragmentNode) {
          const fragment = material.fragmentNode;
          material.fragmentNode = Fn(() => {
            Discard(keep.not());
            return fragment;
          })();
        }
      }
      if (decals) installDecalsGPU(material, decals);
      if (mode !== undefined) {
        const dst = texture(undefined, screenUV);
        destinationInputs.set(material, (image) => {
          dst.value = image;
        });
        const src = (material.fragmentNode ?? material.outputNode ?? output) as Node<"vec4">;
        const S =
          material.fragmentNode && material.premultipliedAlpha
            ? vec4(src.rgb.mul(src.a), src.a)
            : src;
        const rgb =
          mode === BlendMode.Multiply
            ? S.rgb.mul(dst.rgb).add(S.rgb.mul(dst.a.oneMinus())).add(dst.rgb.mul(S.a.oneMinus()))
            : dst.rgb.sub(S.rgb).max(0);
        const composite = vec4(rgb, S.a.add(dst.a.mul(S.a.oneMinus())));
        if (material.fragmentNode) {
          material.fragmentNode = composite;
          material.premultipliedAlpha = false;
        } else material.outputNode = composite;
      }
      return material;
    },
    createFilter: () => new PMREMGenerator(renderer),
    caps: () => gpuCaps(pixi, platform),
    samples: antialias ? 4 : 0,
    beginFrame: (seconds) => renderer.updateFrame(seconds),
    enter() {},
    leave: () => renderer.setRenderTarget(null),
    bind: (target) => renderer.setRenderTarget(target),
    publish(target) {
      const { width, height } = target;
      const format = target.texture.type === HalfFloatType ? "rgba16float" : "rgba8unorm";
      const resource = device.createTexture({
        label: "Takten spatial color",
        size: { width, height },
        format,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      });
      const destination = new ExternalTexture(resource);
      destination.generateMipmaps = false;
      const texture = new Texture({
        source: new ExternalSource({ resource, renderer: pixi, width, height }),
      });
      return {
        texture,
        update: () => renderer.copyTextureToTexture(target.texture, destination),
        dispose() {
          texture.destroy(true);
          destination.dispose();
          resource.destroy();
        },
      };
    },
    borrow: (source) => pixi.texture.getGpuSource(source.source),
    bindSampler(texture, owner) {
      // r188 WebGPUBackend owns the texture and caches independent GPUSamplers.
      const backend = renderer.backend as unknown as {
        get(source: typeof owner): { texture: GPUTexture };
      };
      texture.sourceTexture = backend.get(owner).texture;
      return () => {};
    },
    decode(source, role) {
      input.value = source;
      quad.material = role === "data" ? data : role === "premultiplied" ? associated : color;
      quad.render(renderer);
    },
    encode(source, options) {
      linear.value = source;
      renderer.toneMappingExposure = options.exposure;
      linearExposure.value = options.exposure;
      quad.material = options.linearOutput
        ? options.filmic
          ? linearFilmic
          : linearNeutral
        : options.filmic
          ? filmic
          : neutral;
      quad.render(renderer);
    },
    async dispose() {
      for (const material of [
        color,
        associated,
        data,
        neutral,
        filmic,
        linearNeutral,
        linearFilmic,
      ])
        material.dispose();
      await renderer.dispose();
    },
  });
}

/** Exercise the actual mesh, resolve and texture copy before requesting a presentation context. */
export function probeMesh(spatial: SpatialDevice): Texture {
  const scene = new Scene();
  const geometry = new PlaneGeometry(2, 2);
  const material = new MeshBasicMaterial({ color: 0x3366cc });
  scene.add(new Mesh(geometry, material));
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 1;
  try {
    return spatial.draw(scene, camera, spatial, 4, 4, {
      clearColor: 0,
      clearAlpha: 0,
      exposure: 1,
      filmic: false,
    });
  } finally {
    material.dispose();
    geometry.dispose();
  }
}

export function createSurfaceGPU(
  shader: DeviceProgram["shader"],
  vertexColors = false,
): DeviceProgram {
  const code = surfaceWgsl(shader);
  const material = shader.lighting === "pbr" ? new MeshStandardNodeMaterial() : new NodeMaterial();
  if (shader.lighting !== "pbr") Object.assign(material, surfaceSettings);
  material.name = shader.sourceFile;
  const time = uniform(0);
  const transform = uniform(new Vector4(1, 1, 0, 0));
  const inputs: Record<string, Node> = {
    tkUv: shader.spatial.uv ? uv().mul(transform.xy).add(transform.zw) : vec2(0),
    localPosition: positionLocal,
    normalMatrix: highpModelNormalViewMatrix,
    viewNormal: shader.spatial.normal ? normalViewGeometry : vec3(0, 0, 1),
    viewDirection: positionViewDirection,
    screenUv: screenUV,
    uSize: screenSize,
    uTime: time,
  };
  const color = shader.spatial.color ? texture() : undefined;
  const map = shader.spatial.map ? texture() : undefined;
  const depth = shader.spatial.depth ? texture(new DepthTexture(1, 1), screenUV) : undefined;
  if (color) inputs.tkColor = inputs.tkColorSampler = color;
  if (map) inputs.tkMap = inputs.tkMapSampler = map;
  if (depth) {
    const solid = getViewPosition(screenUV, depth, cameraProjectionMatrixInverse);
    inputs.depthGap = positionView.z.sub(solid.z).max(0);
  }
  const params = Object.entries(shader.uniforms).map(([name, type]) => {
    const node =
      type === "float"
        ? uniform(0)
        : type === "vec2"
          ? uniform(new Vector2())
          : type === "vec3"
            ? uniform(new Vector3())
            : uniform(new Vector4());
    inputs[name] = node;
    return { name, node };
  });
  const tint = uniform(new Vector4(1, 1, 1, 1));
  const modulation = vertexColors ? tint.mul(vertexColor()) : tint;
  // The managed effect signature guarantees vec4<f32>. Three's native function type erases it.
  const entry = wgslFn<Record<string, Node>>(code);
  const channels = shader.channels ?? [];
  const sample = (index: number) =>
    entry(channels.length ? { ...inputs, tkChannel: float(index) } : inputs) as Node<"vec4">;
  const result = sample(0);
  const emissionScale = uniform(1);
  const cutoff = uniform(0);
  const straight = uniform(0);
  const opaque = uniform(false);
  if (material instanceof MeshStandardNodeMaterial) {
    const associated = straight.equal(0).and(opaque.not());
    const albedo = associated.select(unpremultiplyAlpha(result), result);
    material.colorNode = vec4(albedo.rgb.max(0), result.a.clamp()).mul(modulation);
    // Three handles straight input in setupOutput. A pre-associated entry was unassociated for lighting.
    material.outputNode = associated.select(premultiplyAlpha(output), output);
    for (const [index, name] of channels.entries()) {
      const value = sample(index + 1);
      if (name === "emission")
        material.emissiveNode = materialEmissive.add(value.rgb.max(0).mul(emissionScale));
      if (name === "materialFactors") {
        material.roughnessNode = value.x.clamp();
        material.metalnessNode = value.y.clamp();
      }
      if (name === "tangentNormal")
        material.normalNode = normalMap(value.xyz.normalize().mul(0.5).add(0.5));
    }
  } else {
    const opacity = result.a.mul(modulation.a);
    material.fragmentNode = Fn(() => {
      Discard(opacity.lessThan(cutoff));
      return vec4(
        result.rgb
          .mul(modulation.rgb)
          .mul(opaque.or(straight.greaterThan(0)).select(float(1), modulation.a)),
        opaque.select(float(1), opacity),
      );
    })();
  }
  return {
    shader,
    material,
    tint: tint.value,
    update(values, image, sampling) {
      transform.value.set(
        sampling?.uvScaleX ?? 1,
        sampling?.uvScaleY ?? 1,
        sampling?.uvOffsetX ?? 0,
        sampling?.uvOffsetY ?? 0,
      );
      if (material instanceof MeshStandardNodeMaterial)
        emissionScale.value = material.emissiveIntensity;
      cutoff.value = material.alphaTest;
      straight.value = Number(material.premultipliedAlpha);
      opaque.value = !material.transparent;
      time.value = values.time;
      if (map && image) map.value = image;
      for (const { name, node } of params) {
        const value = values.uniforms[name]!;
        if (typeof value === "number") node.value = value;
        else if (typeof node.value !== "number") node.value.fromArray(value);
      }
    },
    bind(_camera, _width, _height, capture) {
      if (color) color.value = capture!.texture;
      if (depth) depth.value = capture!.depthTexture!;
    },
  };
}

export function installDecalsGPU(
  material: NodeMaterial,
  decals: NonNullable<ViewInputs["decals"]>,
) {
  // materialColor includes map alpha when present. WGSL requests a vec4 input.
  let base = material.colorNode ?? materialColor;
  for (const run of decals.runs) {
    const image = texture(run.color);
    const table = texture(decals.table);
    base = wgslFn<Record<string, Node>>(projectPaint)({
      base,
      world: positionWorld,
      face: normalWorldGeometry.mul(faceDirection),
      rows: table,
      paint: image,
      paintSampler: image,
      limits: uniform(new Vector2(run.start, run.start + run.count)),
    }) as Node<"vec4">;
  }
  material.colorNode = base;
}

const projectPaint = `fn projectPaint(base:vec4f,world:vec3f,face:vec3f,rows:texture_2d<f32>,paint:texture_2d<f32>,paintSampler:sampler,limits:vec2f)->vec4f {
  var D=base.rgb;
  let dx=dpdx(world); let dy=dpdy(world);
  for(var i=i32(limits.x);i<i32(limits.y);i++) {
    let box=mat4x4f(textureLoad(rows,vec2i(0,i),0),textureLoad(rows,vec2i(1,i),0),textureLoad(rows,vec2i(2,i),0),textureLoad(rows,vec2i(3,i),0));
    let p=(box*vec4f(world,1.0)).xyz;
    let axis=textureLoad(rows,vec2i(4,i),0);
    let tint=textureLoad(rows,vec2i(5,i),0);
    let params=textureLoad(rows,vec2i(6,i),0);
    if(abs(p.x)>0.5 || abs(p.y)>0.5 || p.z>params.z || p.z< -1.0-params.z || dot(axis.xyz,face)<axis.w){continue;}
    let c=textureSampleGrad(paint,paintSampler,p.xy+0.5,(box*vec4f(dx,0.0)).xy,(box*vec4f(dy,0.0)).xy)*tint;
    if(c.a<params.x){continue;}
    let S=c.rgb*c.a;
    switch i32(params.y) {
      case 0:{D=S+D*(1.0-c.a);} case 1:{D=S+D;} case 2:{D=S*D+D*(1.0-c.a);}
      case 3:{D=S+D-S*D;} case 4:{D=D*(1.0-c.a);} default:{D=max(D-S,vec3f(0.0));}
    }
  }
  return vec4f(D,base.a);
}`;
