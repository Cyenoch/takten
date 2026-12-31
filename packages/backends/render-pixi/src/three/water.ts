import type { ComponentSnapshot, EntityId, World } from "@takten/ecs";
import { PlanarReflection3D, Water3D, waterWaves3D } from "@takten/graphics3d";
import { gerstnerPhase, type GerstnerBand } from "@takten/math";
import type { PhysicalResourceLedger, View3D } from "@takten/render";
import {
  Color,
  DoubleSide,
  Matrix3,
  Matrix4,
  NoBlending,
  Plane,
  Sphere,
  Vector2,
  Vector3,
  Vector4,
  type Box3,
  type Camera,
  type Material,
  type Mesh,
  type RenderTarget,
  type Scene,
  type Texture,
} from "three";
import type { PlanarSettings, PlanarTargets } from "./planar";
import type { ReflectionBinding, ReflectionProbes } from "./reflectionProbes";
import { skyRotation } from "./sky";
import { lightingView } from "./lightingView";
import { opaqueMaxLod } from "./pyramid";
import type { DepthPyramid } from "./hiz";
import type { ReflectionSettings } from "./reflections";
import type { RippleTargets, WaterContacts } from "./ripples";
import { CausticShadows } from "./waterShadows";
import type { Range } from "./visibility";

declare const ENGINE_SPATIAL_SSR: boolean | undefined;

export interface WaterView {
  readonly opaque: RenderTarget;
  readonly multisampled: boolean;
  readonly ripples?: RippleTargets<RenderTarget>;
  readonly hiz?: DepthPyramid<RenderTarget>;
  readonly reflection?: ReflectionSettings;
  readonly surface?: Texture;
}

type Water = ComponentSnapshot<typeof Water3D.schema>;
const tangent = new Vector3();
const bitangent = new Vector3();

/** Four wave vectors and orbital amplitudes are static between edits. Only their phases advance. */
export class WaveUniforms {
  readonly waves = new Matrix4();
  readonly phase = new Vector4();
  private bands: readonly GerstnerBand[] = [];
  private settings?: Water;
  margin = 0;

  set(data: Water, seconds: number) {
    const previous = this.settings;
    if (
      !previous ||
      previous.amplitude !== data.amplitude ||
      previous.direction !== data.direction ||
      previous.wavelength !== data.wavelength ||
      previous.speed !== data.speed ||
      previous.steepness !== data.steepness ||
      previous.octaves !== data.octaves
    ) {
      this.bands = waterWaves3D(data);
      this.settings = data;
      this.waves.elements.fill(0);
      this.margin = 0;
      for (const [i, { kx, kz, amplitude, orbit }] of this.bands.entries()) {
        this.waves.elements.splice(4 * i, 4, kx, kz, amplitude, orbit);
        this.margin += amplitude + Math.sqrt(kx * kx + kz * kz) * orbit;
      }
    }
    for (const [i, wave] of this.bands.entries())
      this.phase.setComponent(i, gerstnerPhase(wave, seconds));
  }
}

export class WaterUniforms extends WaveUniforms {
  readonly basis = new Matrix3();
  readonly absorption = new Vector3();
  readonly scatter = new Color();
  readonly optics = new Vector4();
  readonly foam = new Vector4();
  readonly detail = new Vector4();
  readonly sun = new Vector3();
  readonly radiance = new Color();
  readonly shadows = new CausticShadows();
  readonly inverse = new Matrix4();
  readonly project = new Matrix4();
  readonly trace = new Vector4();
  readonly domain = new Vector4();
  ripple?: Texture;
  odd?: Texture;
  even?: Texture;
  surface?: Texture;
  map?: Texture;
  second?: Texture;
  opaque?: Texture;
  depth?: Texture;

  update(data: Water, plane: Plane, seconds: number) {
    this.set(data, seconds);
    const up = plane.normal;
    tangent.set(Math.abs(up.x) < 0.99 ? 1 : 0, 0, Math.abs(up.x) < 0.99 ? 0 : 1);
    tangent.addScaledVector(up, -tangent.dot(up)).normalize();
    bitangent.crossVectors(tangent, up);
    this.basis.set(
      tangent.x,
      up.x,
      bitangent.x,
      tangent.y,
      up.y,
      bitangent.y,
      tangent.z,
      up.z,
      bitangent.z,
    );
    this.absorption.set(data.absorptionR, data.absorptionG, data.absorptionB);
    this.scatter.setHex(data.deepColor);
    this.optics.set(data.refraction, data.turbidity, seconds, 0);
    this.detail.set(
      data.normalMap ? data.normalScale : 0,
      data.detailMap ? data.normalScale : 0,
      0,
      0,
    );
    this.foam.set(data.foamDepth, data.foam, data.caustics, data.causticFalloff);
  }

  bind(
    { opaque, multisampled, hiz, reflection, surface }: WaterView,
    camera: Camera,
    scene: Scene,
  ) {
    this.opaque = opaque.texture;
    this.depth = opaque.depthTexture!;
    this.detail.z = Number(multisampled);
    this.project.copy(camera.projectionMatrix);
    this.odd = hiz?.levels[0]?.target.texture;
    this.even = hiz?.levels[1]?.target.texture ?? this.odd;
    this.surface = reflection && surface;
    this.trace.set(
      reflection?.maxRoughness ?? 0,
      reflection?.maxDistance ?? 0,
      reflection?.thickness ?? 0,
      hiz?.levels.length ?? 0,
    );
    this.optics.w = opaqueMaxLod(opaque.width, opaque.height);
    this.inverse.copy(camera.projectionMatrixInverse);
    const sun = lightingView(scene)?.sun;
    this.shadows.bind(sun);
    if (sun) {
      this.sun.subVectors(sun.position, sun.target.position).normalize();
      this.radiance.copy(sun.color).multiplyScalar(sun.intensity / Math.PI);
    } else {
      this.sun.set(0, 1, 0);
      this.radiance.setScalar(0);
    }
  }
}

class LocalReflection {
  readonly capture = new Matrix4();
  readonly toLocal = new Matrix3();
  readonly extent = new Vector4();
  readonly params = new Vector4();
  cube?: Texture;

  set(binding?: ReflectionBinding) {
    if (binding) {
      this.capture.copy(binding.capture);
      this.toLocal.copy(binding.toLocal);
      this.extent.copy(binding.extent);
      this.params.copy(binding.params);
      this.cube = binding.maps.cube;
    } else {
      this.params.x = 0;
      this.cube = undefined;
    }
  }
}

export class PlaneUniforms {
  readonly textures: (() => void)[] = [];
  readonly water?: WaterUniforms;
  readonly mirrorProjection = new Matrix4();
  readonly mirror = new Vector2();
  readonly environment = new Vector4();
  readonly rotation = new Matrix3();
  readonly background = new Color();
  readonly probes = [new LocalReflection(), new LocalReflection()] as const;
  readonly tint = new Color();
  planar?: Texture;
  sky?: Texture;
  constructor(water: boolean) {
    if (water) this.water = new WaterUniforms();
  }
}

export type CreatePlane = (inputs: PlaneUniforms) => Material;

/** A material belongs to one drawable. The camera owns every image sampled by the material. */
export class PlaneSurface {
  readonly plane = new Plane();
  readonly inputs: PlaneUniforms;
  readonly bounds = new Sphere();
  readonly material: Material;
  readonly bindings: number;
  readonly handles: number[] = [];
  mesh!: Mesh;
  layer = 0;
  contacts: readonly WaterContacts[] = [];
  visibility?: { range: Range; bounds: Box3 };
  settings?: PlanarSettings;
  water?: ComponentSnapshot<typeof Water3D.schema>;
  private materialId?: number;

  constructor(
    create: CreatePlane,
    water: boolean,
    private readonly ledger?: PhysicalResourceLedger,
  ) {
    this.inputs = new PlaneUniforms(water);
    this.material = create(this.inputs);
    // Planar, two local cubes, sky. Water also binds two normals, two scene inputs,
    // two alternating depth images, ripples, the sun atlas and optional SSR surface data.
    this.bindings = water
      ? 12 + Number(typeof ENGINE_SPATIAL_SSR === "undefined" || ENGINE_SPATIAL_SSR)
      : 4;
    this.material.transparent = water;
    this.material.depthWrite = !water;
    this.material.side = DoubleSide;
    this.material.forceSinglePass = true;
    this.material.blending = NoBlending;
    this.material.toneMapped = false;
    this.material.userData.ordered = true;
    this.track();
  }

  track() {
    if (this.ledger?.tracking && !this.ledger.isLive(this.materialId))
      this.materialId = this.ledger.create({
        resourceClass: "material",
        owner: "spatial.plane",
        bytes: 0,
      });
  }

  place(world: World, entity: EntityId, mesh: Mesh, layer: number, tint: number, seconds: number) {
    this.mesh = mesh;
    this.layer = layer;
    this.inputs.tint.setHex(tint);
    this.plane.setComponents(0, 0, 1, 0).applyMatrix4(mesh.matrixWorld);
    const settings = world.has(entity, PlanarReflection3D)
      ? world.get(entity, PlanarReflection3D)
      : undefined;
    if (settings) {
      for (const [key, min, max] of [
        ["resolutionScale", 0.25, 1],
        ["clipBias", 0, Infinity],
        ["blur", 0, 1],
        ["maxDistance", 0, Infinity],
      ] as const) {
        const value = settings[key];
        if (!(Number.isFinite(value) && value >= min && value <= max))
          throw new Error("[render-pixi] entity " + entity + " invalid PlanarReflection3D." + key);
      }
    }
    this.settings = settings;
    this.water = world.has(entity, Water3D) ? world.get(entity, Water3D) : undefined;
    if (this.water) {
      for (const key of [
        "normalScale",
        "absorptionR",
        "absorptionG",
        "absorptionB",
        "turbidity",
        "caustics",
        "causticFalloff",
        "foamDepth",
        "refraction",
        "foam",
      ] as const) {
        const value = this.water[key];
        const limit = key === "foam" || key === "refraction" ? 1 : Infinity;
        if (!(Number.isFinite(value) && value >= 0 && value <= limit))
          throw new Error("[render-pixi] entity " + entity + " invalid Water3D." + key);
      }
      const surface = this.inputs.water!;
      this.handles[0] = this.water.normalMap;
      this.handles[1] = this.water.detailMap;
      try {
        surface.update(this.water, this.plane, seconds);
      } catch (cause) {
        throw new Error("[render-pixi] entity " + entity + " " + String(cause), { cause });
      }
      if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
      this.bounds.copy(mesh.geometry.boundingSphere!).applyMatrix4(mesh.matrixWorld);
      this.bounds.radius += surface.margin;
      // Culling uses the displaced world-space sphere, including the horizontal orbit.
      mesh.frustumCulled = false;
    }
  }

  view(view: View3D, scene: Scene, camera: Camera, probes?: ReflectionProbes) {
    const { inputs } = this;
    this.material.visible = true;
    const env = scene.environment;
    inputs.sky = env ?? undefined;
    inputs.background.setHex(env ? 0 : view.clearColor);
    skyRotation(inputs.rotation, scene.environmentRotation.y);
    inputs.environment.set(
      env ? scene.environmentIntensity : 0,
      env ? Math.max(0, env.mipmaps.length - 1) : 0,
      this.settings?.blur ?? 0,
      Number(camera.reversedDepth),
    );
    const pair = probes?.receiver(this.mesh, 2);
    for (const [i, slot] of inputs.probes.entries()) slot.set(pair?.[i]);
  }

  bind(
    planars: PlanarTargets<RenderTarget> | undefined,
    camera: Camera,
    scene: Scene,
    water?: WaterView,
  ) {
    const { inputs } = this;
    if (inputs.water) {
      if (!water) {
        this.material.visible = false;
        return;
      }
      inputs.water.bind(water, camera, scene);
      const field = water.ripples?.fields.get(this);
      inputs.water.ripple = field?.current.texture;
      if (field) inputs.water.domain.copy(field.domain);
      else inputs.water.domain.w = 0;
    }
    const slot = planars?.get(this);
    inputs.planar = slot?.target.texture;
    if (slot) {
      const { width, height } = slot.target;
      inputs.mirrorProjection.copy(slot.projection);
      inputs.mirror.set(1, this.settings!.blur * Math.floor(Math.log2(Math.max(width, height))));
    } else inputs.mirror.x = 0;
    for (const update of inputs.textures) update();
  }

  dispose() {
    if (this.materialId !== undefined) this.ledger?.release(this.materialId);
    this.material.dispose();
  }
}
