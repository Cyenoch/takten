import {
  AlwaysDepth,
  type Camera,
  type DepthTexture,
  type DirectionalLight,
  Matrix4,
  NoBlending,
  type Object3D,
  PointLight,
  type Scene,
  SpotLight,
  Vector2,
} from "three";
import {
  type Node,
  type NodeBuilder,
  NodeMaterial,
  QuadMesh,
  type Renderer,
  ShadowBaseNode,
  StandardDrawingPipeline,
} from "three/webgpu";
import {
  Fn,
  If,
  bool,
  context,
  diffuseColor,
  float,
  highpModelViewMatrix,
  materialAlphaTest,
  mix,
  normalView,
  normalWorld,
  positionView,
  reference,
  renderGroup,
  screenCoordinate,
  shadowPositionWorld,
  smoothstep,
  textureLoad,
  uniform,
  uniformTexture,
  vec4,
  wgslFn,
} from "three/tsl";
import { CascadedShadow } from "./cascades";
import type { ShadowBlit } from "./casterPass";
import { casterFrustums, receiverFrustum } from "./casters";
import { lightingView } from "./lightingView";
import { shadowSample, type ShadowLight } from "./shadowAtlas";
import { shadowFilterGPU } from "./shadowFilter";

// r188 discards alpha <= alphaTest. A sample exactly on Takten's cutoff must
// survive, including in the depth override and at a cutoff of 1.
export function coverageThreshold(cutoff: Node<"float"> = materialAlphaTest) {
  return diffuseColor.a.equal(cutoff).select(float(-1), cutoff);
}

// r188 projects shadow passes like any other camera on WebGPU, bypassing
// LightShadow.getFrustum(). Use the current face and the actual depth convention.
export class ShadowCulling extends StandardDrawingPipeline {
  override beginRenderList(list: { scene: Scene }) {
    super.beginRenderList(list);
    const material = list.scene.overrideMaterial;
    if (material instanceof NodeMaterial && "isShadowPassMaterial" in material) {
      // Build model-to-light before the f32 upload. A narrow shadow camera
      // can otherwise round a thin, translated blocker off the light axis.
      material.contextNode ??= context({ modelViewMatrix: highpModelViewMatrix });
      material.alphaTestNode ??= coverageThreshold();
    }
  }

  override begin(camera: Camera, context: unknown) {
    super.begin(camera, context);
    casterFrustums.get(camera)?.copy(receiverFrustum(camera));
  }

  override isCulled(object: Object3D, camera: Camera) {
    const frustum = object.castShadow && casterFrustums.get(camera);
    if (!frustum) return super.isCulled(object, camera);
    return object.frustumCulled && !object.intersectsFrustum(frustum);
  }
}

function fadeShadow(visibility: Node<"float">, fade: Node<"vec2">) {
  const lit = visibility.toVar();
  If(fade.y.greaterThan(fade.x), () => {
    lit.assign(mix(lit, 1, smoothstep(fade.x, fade.y, positionView.z.negate())));
  });
  return lit;
}

// Color and depth share a render pass on WebGPU. A load-op clear ignores
// scissor, so clear or restore partial tiles with a depth-only triangle.
export function createShadowBlit(reversed: boolean): ShadowBlit {
  const offset = uniform(new Vector2());
  const image = textureLoad(undefined, screenCoordinate.add(offset));
  function depthPass(depth: Node<"float">) {
    const material = new NodeMaterial();
    material.blending = NoBlending;
    material.depthFunc = AlwaysDepth;
    material.colorWrite = false;
    material.depthNode = depth;
    material.fragmentNode = vec4(0);
    return { quad: new QuadMesh(material), material };
  }
  const clear = depthPass(float(reversed ? 0 : 1));
  const copy = depthPass(image.r);
  return {
    draw(renderer, source, x = 0, y = 0) {
      if (source) {
        image.value = source.depthTexture!;
        offset.value.set(x, y);
      }
      const previous = renderer.getRenderObjectFunction();
      renderer.setRenderObjectFunction(null);
      try {
        (source ? copy : clear).quad.render(renderer);
      } finally {
        renderer.setRenderObjectFunction(previous);
      }
    },
    dispose() {
      clear.material.dispose();
      copy.material.dispose();
    },
  };
}

const sampleAtlas = wgslFn<Record<string, Node>>(shadowFilterGPU);
const pointCoord = wgslFn<Record<string, Node>>(`
fn tkPointProjection(ray: vec3f, depth: vec4f, direction: f32) -> vec4f {
  let a = abs(ray);
  let distance = max(max(a.x, a.y), a.z);
  var face: f32;
  var uv: vec2f;
  if (distance == a.x) {
    face = select(1.0, 0.0, ray.x >= 0.0);
    uv = vec2f(sign(ray.x) * ray.z, ray.y);
  } else if (distance == a.y) {
    face = select(3.0, 2.0, ray.y >= 0.0);
    uv = vec2f(-ray.x, -sign(ray.y) * ray.z);
  } else {
    face = select(5.0, 4.0, ray.z >= 0.0);
    uv = vec2f(-sign(ray.z) * ray.x, ray.y);
  }
  let d = max(distance, depth.x);
  let z = (depth.y - depth.x * depth.y / d) / (depth.y - depth.x);
  return vec4f(0.5 + 0.5 * uv / d, select(1.0 - z, z, direction > 0.0), face);
}`);

// A texture node represents a binding, so every light on a device must use
// the very same node. The current scene supplies its camera's depth storage.
const atlases = new WeakMap<Renderer, ReturnType<typeof uniformTexture>>();
function atlasNode(renderer: Renderer, initial: DepthTexture) {
  let atlas = atlases.get(renderer);
  if (!atlas) {
    atlas = uniformTexture(initial).onRenderUpdate(
      ({ scene }) => lightingView(scene!)?.shadows?.active.texture,
    );
    atlases.set(renderer, atlas);
  }
  return atlas;
}

export function setupDirectionalShadow(light: DirectionalLight, fade: Vector2) {
  light.shadow.shadowNode = new AtlasNode(light, fade);
}

export function setupLocalShadow(light: PointLight | SpotLight) {
  light.shadow.shadowNode ??= new AtlasNode(light);
}

class AtlasNode extends ShadowBaseNode {
  private readonly inputs;
  private readonly fade;
  private readonly ranges;
  private readonly tiles;
  private readonly radii;
  private readonly bias;
  private readonly strength;
  private readonly normalBias;
  private readonly matrix;
  private readonly spotFromView;
  private readonly cascades;

  constructor(light: ShadowLight, fade?: Vector2) {
    super(light);
    const { shadow } = light;
    const sample = (this.inputs = shadowSample(light));
    this.fade = fade && uniform(fade).setGroup(renderGroup);
    this.ranges = sample.depth.map((v) => uniform(v).setGroup(renderGroup));
    this.tiles = sample.bounds.map((v) => uniform(v).setGroup(renderGroup));
    this.radii = uniform(sample.filter).setGroup(renderGroup);
    this.bias = reference("bias", "float", shadow).setGroup(renderGroup);
    this.strength = reference("intensity", "float", shadow).setGroup(renderGroup);
    this.normalBias = reference("normalBias", "float", shadow).setGroup(renderGroup);
    this.matrix = uniform(shadow.matrix).setGroup(renderGroup);
    if (light instanceof SpotLight) {
      // Compose in double precision before uploading a very narrow spot cone.
      this.spotFromView = uniform(new Matrix4())
        .setGroup(renderGroup)
        .onRenderUpdate(({ camera }, self) =>
          self.value.multiplyMatrices(shadow.matrix, camera!.matrixWorld),
        );
    }
    if (shadow instanceof CascadedShadow) {
      this.cascades = {
        direction: uniform(shadow.direction).setGroup(renderGroup),
        matrices: shadow.matrices
          .slice(0, shadow.count)
          .map((m) => uniform(m).setGroup(renderGroup)),
        slices: shadow.slices.slice(0, shadow.count).map((s) => uniform(s).setGroup(renderGroup)),
      };
    }
  }

  override setup(builder: NodeBuilder) {
    const atlas = atlasNode(builder.renderer, this.inputs.atlas!.texture);
    // r188 skips FloatType samplers without float32-filterable. Depth comparison
    // is a core feature, and our WGSL function explicitly takes its sampler.
    builder.addSamplerNode(atlas);
    const direction = float(builder.renderer.reversedDepthBuffer ? -1 : 1);
    const sample = (
      coord: Node<"vec3">,
      tile: Node<"vec4">,
      index: number,
      covered: Node<"bool">,
    ) =>
      sampleAtlas({
        atlas,
        comparison: atlas,
        coord,
        tile,
        depth: this.ranges[index]!,
        radii: this.radii,
        bias: this.bias,
        direction,
        perspective: bool(!this.fade),
        covered,
        pixel: screenCoordinate,
      }) as Node<"float">;
    return Fn(() => {
      this.setupShadowPosition(builder);
      const world = shadowPositionWorld as Node<"vec3">;
      let visibility: Node<"float">;
      if (this.cascades) {
        const { direction: sun, matrices, slices } = this.cascades;
        const distance = positionView.z.negate().toVar();
        const cosine = normalWorld.dot(sun).toVar();
        const offset = normalWorld.mul(cosine.mul(cosine).oneMinus().max(0).sqrt()).toVar();
        const result = float(1).toVar();
        for (let i = matrices.length - 1; i >= 0; i--) {
          const slice = slices[i]!;
          const inside = distance.greaterThanEqual(slice.x).and(distance.lessThan(slice.y));
          const p = matrices[i]!.mul(vec4(world.add(offset.mul(slice.w)), 1)).xyz;
          const lit = sample(p, this.tiles[i]!, i, inside).toVar();
          const blend = distance.sub(slice.z).div(slice.y.sub(slice.z).max(1e-6)).clamp();
          result.assign(inside.select(mix(lit, result, blend), result));
        }
        visibility = result;
      } else {
        const custom =
          (builder.material instanceof NodeMaterial &&
            builder.material.receivedShadowPositionNode) ||
          (builder.context as { shadowPositionWorld?: Node }).shadowPositionWorld;
        const p =
          this.spotFromView && !custom
            ? this.spotFromView
                .mul(vec4(positionView.add(normalView.normalize().mul(this.normalBias)), 1))
                .toVar()
            : this.matrix.mul(vec4(world.add(normalWorld.mul(this.normalBias)), 1)).toVar();
        const depth = this.ranges[0]!;
        if (this.light instanceof PointLight) {
          const a = p.xyz.abs();
          const distance = a.x.max(a.y).max(a.z);
          const local = (pointCoord({ ray: p.xyz, depth, direction }) as Node<"vec4">).toVar();
          let tile: Node<"vec4"> = this.tiles[0]!;
          for (let i = 1; i < 6; i++) tile = local.w.equal(i).select(this.tiles[i]!, tile);
          visibility = sample(
            local.xyz,
            tile,
            0,
            distance.greaterThan(depth.x).and(distance.lessThan(depth.y)),
          );
        } else {
          const covered = this.spotFromView
            ? p.w.greaterThan(depth.x).and(p.w.lessThan(depth.y))
            : bool(true);
          visibility = sample(p.xyz.div(p.w.max(1e-20)), this.tiles[0]!, 0, covered);
        }
      }
      if (this.fade) visibility = fadeShadow(visibility, this.fade);
      const lit = mix(1, visibility, this.strength);
      // r188 invokes this hook with the sampled visibility, omitted in its declaration.
      const receive = (builder.material as NodeMaterial).receivedShadowNode as
        ((value: Node<"float">) => Node) | null;
      return receive ? receive(lit) : lit;
    })();
  }

  override dispose() {
    this.disposeShadowMaterial();
    super.dispose();
  }
}
