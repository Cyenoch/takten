import {
  type Camera,
  type Object3D,
  type Scene,
  DepthTexture,
  type DirectionalLight,
  PointLight,
  type SpotLight,
  type Vector2,
  Matrix4,
  GreaterEqualCompare,
  LessEqualCompare,
  LinearFilter,
  RenderTarget,
  type LightShadow,
} from "three";
import {
  type Node,
  type NodeBuilder,
  type NodeFrame,
  NodeMaterial,
  PointShadowNode,
  ShadowNode,
  StandardDrawingPipeline,
} from "three/webgpu";
import {
  Fn,
  If,
  PCFShadowFilter,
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
  shadowPositionWorld,
  smoothstep,
  uniform,
  vec3,
  vec4,
} from "three/tsl";
import { CascadedShadow } from "./cascades";
import { casterFrustums, receiverFrustum } from "./casters";
import { lightingView } from "./lightingView";
import { localShadowCoverage } from "./lights";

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

// r188's filter takes the same options as LightShadow.filterNode. The standalone
// TSL declaration still lists the older positional arguments.
type FilterInputs = Parameters<NonNullable<LightShadow["filterNode"]>>[0];
const filter = PCFShadowFilter as unknown as (inputs: FilterInputs) => Node<"float">;

function fadeShadow(visibility: Node<"float">, fade: Node<"vec2">) {
  const lit = visibility.toVar();
  If(fade.y.greaterThan(fade.x), () => {
    lit.assign(mix(lit, 1, smoothstep(fade.x, fade.y, positionView.z.negate())));
  });
  return lit;
}

export function setupDirectionalShadow(light: DirectionalLight, range: Vector2) {
  const fade = uniform(range).setGroup(renderGroup);
  const { shadow } = light;
  if (shadow instanceof CascadedShadow) shadow.shadowNode = new CascadeNode(light, shadow, fade);
  else {
    shadow.shadowNode = new DirectionalShadowNode(light, shadow);
    shadow.filterNode = Fn(({ depthTexture, shadowCoord, depthLayer }: FilterInputs) =>
      fadeShadow(filter({ depthTexture, shadowCoord, depthLayer, shadow }), fade),
    );
  }
}

// Three tracks refreshes per camera and frame. The shared map holds only the
// last camera's casters, so replaying an earlier view needs a fresh pass.
class DirectionalShadowNode extends ShadowNode {
  declare light: DirectionalLight;
  private cameraId?: number;

  override needsRefresh(frame: NodeFrame) {
    return (
      this.shadow.needsUpdate || this.cameraId !== frame.camera!.id || super.needsRefresh(frame)
    );
  }

  override updateShadow(frame: NodeFrame) {
    // The nested shadow render reuses the NodeFrame with the light's camera.
    const cameraId = frame.camera!.id;
    super.updateShadow(frame);
    this.cameraId = cameraId;
  }

  protected replacement(): ShadowNode {
    return new DirectionalShadowNode(this.light, this.shadow);
  }

  override dispose() {
    super.dispose();
    // A disposed ShadowNode carries a version for the old depth texture. r188
    // would invalidate every lit pipeline again one frame after re-enabling it.
    if (this.shadow.shadowNode === this) this.shadow.shadowNode = this.replacement();
  }
}

// Three owns the target, comparison sampler, shadow materials and light-space filtering.
// An explicit update is required even when this camera revisits a light in the same frame.
class LocalSpotNode extends ShadowNode {
  declare light: SpotLight;
  private projectionDepth!: Node<"float">;

  setupShadowCoord(builder: NodeBuilder, shadowPosition: Node<"vec4">): Node<"vec3"> {
    // Fold the camera translation into the projection before the f32 upload.
    // A narrow cone can be smaller than one world-space coordinate step.
    const projection = uniform(new Matrix4())
      .setGroup(renderGroup)
      .onRenderUpdate(({ camera }, self) =>
        self.value.multiplyMatrices(this.shadow.matrix, camera!.matrixWorld),
      );
    const bias = reference("normalBias", "float", this.shadow).setGroup(renderGroup);
    const projected = Fn((current) => {
      // Three shares the shadow graph across receivers. Respect per-material
      // overrides and volumetric samples when building each receiver.
      if (
        (current.material instanceof NodeMaterial && current.material.receivedShadowPositionNode) ||
        (current.context as { shadowPositionWorld?: Node }).shadowPositionWorld
      )
        return shadowPosition;
      const point = positionView.add(normalView.normalize().mul(bias));
      return projection.mul(vec4(point, 1));
    })();
    // Keep linear depth before Three divides by w and applies the comparison bias.
    this.projectionDepth = projected.w;
    // @ts-expect-error r188 omits ShadowNode.setupShadowCoord from its declarations.
    return super.setupShadowCoord(builder, projected);
  }

  setupShadowFilter(builder: NodeBuilder, inputs: FilterInputs) {
    const bounds = uniform(localShadowCoverage.get(this.shadow.matrix)!).setGroup(renderGroup);
    const uv = inputs.shadowCoord.xy;
    const covered = this.projectionDepth
      .greaterThan(bounds.x)
      .and(this.projectionDepth.lessThan(bounds.y))
      .and(uv.greaterThanEqual(0).all())
      .and(uv.lessThanEqual(1).all());
    // @ts-expect-error r188 omits ShadowNode.setupShadowFilter from its declarations.
    return covered.select(super.setupShadowFilter(builder, inputs), bounds.z);
  }

  override needsRefresh() {
    return this.shadow.needsUpdate;
  }

  renderShadow({ renderer, scene }: NodeFrame) {
    lightingView(scene!)!.shadows!.renderGPU(renderer!, scene!, this.light);
  }
}

class LocalPointNode extends PointShadowNode {
  declare light: PointLight;

  setupShadowFilter(builder: NodeBuilder, inputs: FilterInputs) {
    const bounds = uniform(localShadowCoverage.get(this.shadow.matrix)!).setGroup(renderGroup);
    const ray = inputs.shadowCoord.xyz.abs();
    const depth = ray.x.max(ray.y).max(ray.z);
    const covered = depth.greaterThan(bounds.x).and(depth.lessThan(bounds.y));
    // @ts-expect-error r188 omits PointShadowNode.setupShadowFilter from its declarations.
    return covered.select(super.setupShadowFilter(builder, inputs), bounds.z);
  }

  override needsRefresh() {
    return this.shadow.needsUpdate;
  }

  renderShadow({ renderer, scene }: NodeFrame) {
    lightingView(scene!)!.shadows!.renderGPU(renderer!, scene!, this.light);
  }
}

export function setupLocalShadow(light: PointLight | SpotLight) {
  const { shadow } = light;
  shadow.shadowNode ??=
    light instanceof PointLight
      ? new LocalPointNode(light, shadow)
      : new LocalSpotNode(light, shadow);
  shadow.autoUpdate = false;
  shadow.needsUpdate = true;
}

/** ShadowNode owns pass state, caster materials, camera refresh and target disposal. */
class CascadeNode extends DirectionalShadowNode {
  declare shadow: CascadedShadow;
  declare shadowMap: RenderTarget;

  constructor(
    light: DirectionalLight,
    shadow: CascadedShadow,
    private readonly fade: Node<"vec2">,
    // r188 orders shared uniforms by node ID. Retain them across map lifetimes.
    private readonly inputs = {
      intensity: reference("intensity", "float", shadow).setGroup(renderGroup),
      bias: reference("bias", "float", shadow).setGroup(renderGroup),
      direction: uniform(shadow.direction).setGroup(renderGroup),
      slices: shadow.slices.map((slice) => uniform(slice).setGroup(renderGroup)),
      matrices: shadow.matrices.map((matrix) => uniform(matrix).setGroup(renderGroup)),
    },
  ) {
    super(light, shadow);
  }

  protected override replacement(): ShadowNode {
    return new CascadeNode(this.light, this.shadow, this.fade, this.inputs);
  }

  setupShadow() {
    const { shadow } = this;
    const size = shadow.mapSize.x;
    const reversed = shadow.camera.reversedDepth;
    // Match Three's comparison depth format. r188 omits the PCF sampler for
    // FloatType on devices without float32-filterable.
    const depthTexture = new DepthTexture(
      size,
      size,
      undefined,
      undefined,
      undefined,
      undefined,
      LinearFilter,
      LinearFilter,
      undefined,
      undefined,
      shadow.count,
    );
    depthTexture.compareFunction = reversed ? GreaterEqualCompare : LessEqualCompare;
    this.shadowMap = new RenderTarget(size, size, {
      count: 0,
      depth: shadow.count,
      useArrayDepthTexture: true,
      depthTexture,
    });
    shadow.map = this.shadowMap;
    const { direction, intensity, bias, slices, matrices } = this.inputs;
    return Fn(() => {
      const world = (shadowPositionWorld as Node<"vec3">).toVar();
      const depth = positionView.z.negate().toVar();
      const cosine = normalWorld.dot(direction).toVar();
      const offset = normalWorld.mul(cosine.mul(cosine).oneMinus().max(0).sqrt()).toVar();
      const visibility = float(1).toVar();
      for (let i = shadow.count - 1; i >= 0; i--) {
        const slice = slices[i]!;
        const matrix = matrices[i]!;
        If(depth.greaterThanEqual(slice.x).and(depth.lessThan(slice.y)), () => {
          const uvz = matrix.mul(vec4(world.add(offset.mul(slice.w)), 1)).toVar();
          const shadowCoord = vec3(uvz.xy, reversed ? uvz.z.sub(bias) : uvz.z.add(bias));
          const lit = filter({ depthTexture, shadowCoord, shadow, depthLayer: i });
          const blend = depth.sub(slice.z).div(slice.y.sub(slice.z).max(1e-6)).clamp();
          visibility.assign(mix(lit, visibility, blend));
        });
      }
      return mix(1, fadeShadow(visibility, this.fade), intensity);
    })().toVar();
  }

  renderShadow({ renderer, scene }: NodeFrame) {
    this.shadow.updateMatrices();
    for (let i = 0; i < this.shadow.count; i++) {
      renderer!.setRenderTarget(this.shadowMap, i);
      renderer!.render(scene!, this.shadow.getCamera(i));
    }
  }
}
