import {
  clusteredLightLimits,
  LightClusters,
  spatialLightLimits,
  spotConeLimit,
} from "@takten/render";
import {
  type Light,
  type Matrix4,
  MeshBasicMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  PointLight,
  type Scene,
  SpotLight,
  Vector3,
} from "three";
import {
  AnalyticLightNode,
  ArrayElementNode,
  Lighting,
  type LightingNode,
  LightsNode,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  type Node,
  type NodeBuilder,
  NodeUtils,
  SpotLightNode,
} from "three/webgpu";
import {
  Break,
  If,
  Loop,
  NodeUpdateType,
  buffer,
  cameraNear,
  cameraProjectionMatrix,
  countTrailingZeros,
  float,
  getDistanceAttenuation,
  int,
  ivec2,
  normalView,
  normalViewGeometry,
  positionViewDirection,
  negateOnBackSide,
  positionView,
  renderGroup,
  sharedUniformGroup,
  smoothstep,
  uint,
  uniform,
  vec2,
  vec4,
} from "three/tsl";
import { lightingView, type LightingView } from "./lightingView";
import { LocalSpotLight, localLightBounds } from "./lights";
import { directAreaLight } from "./areaLightsGPU";
import { setupIndoorLightsGPU } from "./indoorGPU";
import { setupScatteringGPU, transmitBacklight } from "./scatteringGPU";

type LocalLight = PointLight | SpotLight;
const { columns, rows: tileRows, slices } = LightClusters;
const tiles = columns * tileRows;

// IES and projector subclasses supply their own analytic shading in Three.
function isPlainLocal(light: Light): light is LocalLight {
  if (light.castShadow || "colorNode" in light) return false;
  if (light instanceof SpotLight && (light.map || light.target.parent)) return false;
  return (
    light.constructor === PointLight ||
    light.constructor === SpotLight ||
    light.constructor === LocalSpotLight
  );
}

// Subtract before the f32 upload. At large world offsets the two endpoints
// can round to the same coordinate even when the cone axis is tilted.
function spotAxis(light: SpotLight, view: Matrix4, target: Vector3) {
  return target.subVectors(light.position, light.target.position).transformDirection(view);
}

// Squared chord length preserves narrow cones whose cosines both round to 1.
function spotWeight(
  direction: Node<"vec3">,
  axis: Node<"vec3">,
  outer: Node<"float">,
  inner: Node<"float">,
) {
  const delta = direction.sub(axis).toVar();
  const distance = delta.dot(delta).toVar();
  const hard = distance.lessThan(outer).or(distance.equal(0));
  return inner.lessThan(outer).select(smoothstep(inner, outer, distance).oneMinus(), float(hard));
}

// r188 invokes this hook inside its own direct, shadow and projector path.
class LocalSpotNode extends SpotLightNode {
  private readonly axis = uniform(new Vector3())
    .setGroup(renderGroup)
    .onRenderUpdate(({ camera }, node) =>
      spotAxis(this.light!, camera!.matrixWorldInverse, node.value),
    );
  private readonly outer = uniform(0)
    .setGroup(renderGroup)
    .onRenderUpdate(() => spotConeLimit(this.light!.angle));
  private readonly inner = uniform(0)
    .setGroup(renderGroup)
    .onRenderUpdate(() => spotConeLimit(this.light!.angle * (1 - this.light!.penumbra)));

  getSpotAttenuation(builder: NodeBuilder) {
    const delta = this.getLightVector(builder) as Node<"vec3">;
    return spotWeight(delta.normalize(), this.axis, this.outer, this.inner);
  }
}

LocalSpotLight.registerNode(LocalSpotNode);

// Three r188 refreshes only shared uniform buffers on unchanged meshes. A separate
// group lets all materials in a render share the same two prefix uploads.
function lightBuffer<T extends "vec4" | "uvec4">(
  data: Float32Array | Uint32Array,
  type: T,
  group: ReturnType<typeof sharedUniformGroup>,
) {
  const node = buffer(data, type, data.length / 4)
    .setName(type === "vec4" ? "tkLocalLightRows" : "tkLocalLightMasks")
    .setGroup(group);
  // r188 clears BufferNode.updateRanges after each upload. The declaration omits
  // this public array, so keep the range and reuse it on the next render.
  const range = { start: 0, count: 0 };
  const { updateRanges } = node as typeof node & { updateRanges: (typeof range)[] };
  return {
    node,
    at: (index: Node<"int">) => new ArrayElementNode<T>(node, index),
    upload(count: number) {
      range.count = count;
      updateRanges[0] = range;
      return count * data.BYTES_PER_ELEMENT;
    },
  };
}

class LocalTable {
  private readonly point = new Vector3();
  private readonly target = new Vector3();
  private readonly clusters?: LightClusters;
  private readonly data: Float32Array;
  private readonly rows;
  private readonly masks;

  constructor(
    lights: readonly LocalLight[],
    readonly expanded: boolean,
  ) {
    const capacity = expanded ? clusteredLightLimits.high : spatialLightLimits.high.lights;
    const group = sharedUniformGroup("tkLocalLights", 0, NodeUpdateType.RENDER);
    // Header, then three vec4s per light. Both buffers fit a 16 KiB binding.
    this.data = new Float32Array(4 + capacity * 12);
    this.rows = lightBuffer(this.data, "vec4", group);
    if (expanded) {
      this.clusters = new LightClusters();
      this.masks = lightBuffer(this.clusters.masks, "uvec4", group);
    }
    this.rows.node.onRenderUpdate(({ camera, scene }) => {
      if (camera instanceof OrthographicCamera || camera instanceof PerspectiveCamera)
        this.update(lights, camera, scene ? lightingView(scene) : undefined);
      return undefined;
    });
  }

  get id() {
    return this.rows.node.id;
  }

  private update(
    lights: readonly LocalLight[],
    camera: OrthographicCamera | PerspectiveCamera,
    view?: LightingView,
  ) {
    const capture = view?.diagnostic;
    const start = capture ? performance.now() : 0;
    const { data, point, target } = this;
    const { matrixWorldInverse, near, far } = camera;
    const clusters =
      view?.mode === "clustered" && lights.length > spatialLightLimits.high.lights
        ? this.clusters
        : undefined;
    if (clusters) {
      const m = camera.projectionMatrix.elements;
      const ortho = camera instanceof OrthographicCamera;
      clusters.begin(
        lights.length,
        ortho,
        near,
        far,
        m[0],
        m[5],
        ortho ? m[12] : -m[8],
        ortho ? m[13] : -m[9],
      );
    }
    let offset = 4;
    for (let i = 0; i < lights.length; i++, offset += 12) {
      const light = lights[i]!;
      const { color, intensity, distance } = light;
      point.setFromMatrixPosition(light.matrixWorld).applyMatrix4(matrixWorldInverse);
      point.toArray(data, offset);
      data[offset + 3] = distance;
      data[offset + 4] = color.r * intensity;
      data[offset + 5] = color.g * intensity;
      data[offset + 6] = color.b * intensity;
      if (light instanceof SpotLight) {
        data[offset + 7] = spotConeLimit(light.angle);
        spotAxis(light, matrixWorldInverse, target).toArray(data, offset + 8);
        data[offset + 11] = spotConeLimit(light.angle * (1 - light.penumbra));
        if (clusters) {
          const bounds = localLightBounds(light);
          point.copy(bounds.center).applyMatrix4(matrixWorldInverse);
          clusters.add(i, point.x, point.y, -point.z, bounds.radius);
        }
      } else {
        // A unit vector is always inside this hard cone around the zero vector.
        data[offset + 7] = 2;
        data[offset + 8] = data[offset + 9] = data[offset + 10] = 0;
        data[offset + 11] = 2;
        clusters?.add(i, point.x, point.y, -point.z, distance);
      }
    }
    const binned = clusters?.dense ? undefined : clusters;
    data[0] = lights.length;
    data[1] = binned?.words ?? 0;
    data[2] = binned?.depthScale ?? 0;
    data[3] = binned?.depthBias ?? 0;
    const uploaded =
      this.rows.upload(offset) + (this.masks?.upload((binned?.words ?? 0) * (tiles + slices)) ?? 0);
    if (capture) {
      const { cost } = capture;
      cost.buildCpuMs = (cost.buildCpuMs ?? 0) + performance.now() - start;
      cost.uploadBytes = (cost.uploadBytes ?? 0) + uploaded;
      cost.tableBytes = data.byteLength + (this.clusters?.masks.byteLength ?? 0);
      if (binned) capture.clusters(binned, lights);
      else if (view.mode === "clustered") capture.report.directReason = clusters ? "dense" : "few";
    }
  }

  setup(builder: NodeBuilder, owner: LightsNode) {
    const { rows, masks } = this;
    const context = builder.context as {
      positionView?: Node<"vec3">;
      reflectedLight: { directDiffuse: Node<"vec3">; directSpecular: Node<"vec3"> };
    };
    const surface = context.positionView ?? positionView;
    const header = rows.at(int(0)).toVar();
    // Declare the accumulators outside divergent control flow, as in r188's
    // ClusteredLightsNode. The receiver owns the full direct BRDF and clearcoat.
    context.reflectedLight.directDiffuse.toStack();
    context.reflectedLight.directSpecular.toStack();
    const xy = int(0).toVar();
    const z = int(0).toVar();
    const words = int(header.y);
    const next = int(0).toVar();
    const bits = uint(0).toVar();
    if (masks) {
      If(words.greaterThan(0), () => {
        const clip = cameraProjectionMatrix.mul(vec4(surface, 1));
        const tile = ivec2(
          clip.xy
            .div(clip.w)
            .add(1)
            .mul(vec2(columns / 2, tileRows / 2))
            .clamp(vec2(0), vec2(columns - 1, tileRows - 1)),
        );
        const depth = surface.z.negate();
        const bandDepth =
          builder.camera instanceof OrthographicCamera ? depth : depth.max(cameraNear).log2();
        const band = bandDepth
          .mul(header.z)
          .add(header.w)
          .clamp(0, slices - 1);
        xy.assign(tile.y.mul(int(columns)).add(tile.x).mul(words));
        z.assign(int(band).add(int(tiles)).mul(words));
      });
    }
    Loop(int(header.x), ({ i }) => {
      const index = i.toVar();
      if (masks) {
        const read = (address: Node<"int">) =>
          new ArrayElementNode<"uint">(masks.at(address.div(int(4))), address.bitAnd(int(3)));
        If(words.greaterThan(0), () => {
          Loop(() => {
            If(bits.notEqual(uint(0)).or(next.equal(words)), () => {
              Break();
            });
            bits.assign(read(xy.add(next)).bitAnd(read(z.add(next))));
            next.addAssign(int(1));
          });
          If(bits.equal(uint(0)), () => {
            Break();
          });
          // r188's declaration erases the integer input type of this WGSL intrinsic.
          const bit = countTrailingZeros(bits) as unknown as Node<"uint">;
          index.assign(next.sub(int(1)).mul(int(32)).add(int(bit)));
          bits.bitAndAssign(bits.sub(uint(1)));
        });
      }
      const base = index.mul(int(3)).add(int(1)).toVar();
      const position = rows.at(base).toVar();
      const delta = position.xyz.sub(surface).toVar();
      const squared = delta.dot(delta).toVar();
      const inRange = position.w.equal(0).or(squared.lessThan(position.w.mul(position.w)));
      If(squared.greaterThan(0).and(inRange), () => {
        const emitted = rows.at(base.add(int(1))).toVar();
        const cone = rows.at(base.add(int(2))).toVar();
        const lightDirection = delta.normalize().toVar();
        const angle = spotWeight(lightDirection, cone.xyz, emitted.w, cone.w).toVar();
        If(angle.greaterThan(0), () => {
          const falloff = getDistanceAttenuation({
            lightDistance: squared.sqrt(),
            cutoffDistance: position.w,
            decayExponent: float(2),
          });
          owner.setupDirectLight(builder, owner, {
            lightColor: emitted.rgb.mul(angle).mul(falloff),
            lightDirection,
          });
        });
      });
    });
  }
}

class ViewLightsNode extends LightsNode {
  readonly shadowNode = null;
  private readonly builtin: Light[] = [];
  private readonly local: LocalLight[] = [];
  private table?: LocalTable;
  private scene?: Scene;

  bind(scene: Scene) {
    if (this.scene) return;
    this.scene = scene;
    scene.addEventListener("dispose", this.release);
  }

  private readonly release = () => this.dispose();

  override dispose() {
    this.scene?.removeEventListener("dispose", this.release);
    super.dispose();
  }

  inherit(displayed: ViewLightsNode) {
    if (displayed.table) this.table = new LocalTable(this.local, displayed.table.expanded);
  }

  override customCacheKey() {
    return NodeUtils.hash(super.customCacheKey(), this.table?.id ?? 0);
  }

  override setLights(lights: Light[]) {
    const view = this.scene && lightingView(this.scene);
    const expanded = view ? (view.expanded ?? view.mode !== "auto") : false;
    const capacity =
      view && view.mode !== "auto" ? clusteredLightLimits.high : spatialLightLimits.high.lights;
    this.builtin.length = this.local.length = 0;
    for (const light of lights) {
      if (
        light.parent === this.scene &&
        this.local.length < capacity &&
        isPlainLocal(light) &&
        light.decay === 2
      )
        this.local.push(light);
      else this.builtin.push(light);
    }
    // r188 shares render objects across cameras with matching attachments and
    // projection. Keep the widest requested layout so a second camera can use
    // fewer lights without evicting the first camera's physical pipelines.
    if ((expanded && !this.table?.expanded) || (!this.table && this.local.length))
      this.table = new LocalTable(this.local, expanded);
    // Keep the complete scene roster for Three's nested render save/restore.
    return super.setLights(lights);
  }

  override getBuiltinLights() {
    return this.builtin;
  }

  override get hasLights() {
    return this.table !== undefined || this.builtin.length > 0;
  }

  override setupLightsNode(builder: NodeBuilder) {
    // r188 sorts materials and lights by IDs from separate counters. Keep the
    // material terms after the analytic lights when shadow nodes are recreated.
    return super
      .setupLightsNode(builder)
      .sort(
        (a, b) => Number(b instanceof AnalyticLightNode) - Number(a instanceof AnalyticLightNode),
      );
  }

  override setupLights(builder: NodeBuilder, nodes: LightingNode[]) {
    setupScatteringGPU(builder);
    setupIndoorLightsGPU(builder, nodes, (lights) => super.setupLights(builder, lights));
    // Three's basic model uses the lighting stack for baked and environment terms only.
    if (
      builder.material instanceof MeshBasicMaterial ||
      builder.material instanceof MeshBasicNodeMaterial
    )
      return;
    const material = builder.material;
    if (
      material instanceof MeshStandardNodeMaterial &&
      (material.normalMap || material.normalNode)
    ) {
      const geometric = material.flatShading
        ? normalViewGeometry
        : negateOnBackSide(normalViewGeometry);
      const reflection = positionViewDirection.negate().reflect(normalView);
      const horizon = reflection.dot(geometric).mul(1.3).add(1).clamp();
      const { radiance } = builder.context as { radiance: Node<"vec3"> };
      radiance.mulAssign(horizon.mul(horizon));
    }
    this.table?.setup(builder, this);
  }

  override setupDirectRectAreaLight(
    builder: NodeBuilder,
    light: Node,
    data: Parameters<LightsNode["setupDirectRectAreaLight"]>[2],
  ) {
    if (!directAreaLight(builder, data)) super.setupDirectRectAreaLight(builder, light, data);
  }

  override setupDirectLight(
    builder: NodeBuilder,
    light: Node,
    data: Parameters<LightsNode["setupDirectLight"]>[2],
  ) {
    const { tkParallax } = builder.context as {
      tkParallax?: { sun: Light; visibility: Node<"float"> };
    };
    if (tkParallax && light instanceof AnalyticLightNode && light.light === tkParallax.sun)
      data = { ...data, lightColor: (data.lightColor as Node<"vec3">).mul(tkParallax.visibility) };
    super.setupDirectLight(builder, light, data);
    transmitBacklight(
      builder,
      data.lightDirection as Node<"vec3">,
      data.lightColor as Node<"vec3">,
    );
  }
}

export class ViewLighting extends Lighting {
  override createNode(lights: Light[] = []) {
    return new ViewLightsNode().setLights(lights);
  }

  override getNode(scene: Scene) {
    const node = super.getNode(scene);
    if (node instanceof ViewLightsNode) node.bind(scene);
    return node;
  }

  copyLayout(displayed: Scene, staging: Scene) {
    const source = this.getNode(displayed) as ViewLightsNode;
    const target = this.getNode(staging) as ViewLightsNode;
    target.inherit(source);
  }
}
