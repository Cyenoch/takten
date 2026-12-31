import { Environment3D } from "@takten/graphics3d";
import {
  spatialOcclusionLimits,
  type PhysicalResourceLedger,
  type QualityTier,
  type View3D,
} from "@takten/render";
import {
  Color,
  DirectionalLight,
  Frustum,
  Group,
  HemisphereLight,
  Light,
  LinearFilter,
  Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PointLight,
  RectAreaLight,
  SpotLight,
  NearestFilter,
  NoBlending,
  RedFormat,
  RGFormat,
  Vector3,
  Vector4,
  type Camera,
  type RenderTarget,
  type Object3D,
  type RenderTargetOptions,
  type Scene,
  type Texture,
  type WebGLRenderer,
} from "three";
import type { WebGPURenderer } from "three/webgpu";
import type { ContactShadows, PixiRenderOptions } from "../backend";
import { bytesOf, ViewAttachments } from "./measure";
import { spatialDepthTexture } from "./depth";
import type { OutlineFlood } from "./outlines";

declare const ENGINE_RENDER_DEBUG: boolean | undefined;

export interface ViewOcclusion {
  readonly contact?: ContactShadows & { readonly light: DirectionalLight };
  readonly aoStrength: number;
  readonly aoRadius: number;
  readonly limits: (typeof spatialOcclusionLimits)[QualityTier];
  readonly range: View3D["range"];
  visibility?: Texture;
}

export function viewOcclusion(
  setting: PixiRenderOptions["contactShadows"],
  view: View3D,
  destination: number | undefined,
  tier: QualityTier,
  light: DirectionalLight | undefined,
  { aoStrength, aoRadius } = { aoStrength: 0, aoRadius: 0 },
): ViewOcclusion | undefined {
  if (tier === "low") return;
  if (
    (typeof ENGINE_RENDER_DEBUG === "undefined" || ENGINE_RENDER_DEBUG) &&
    view.debugView === "aoBentNormal" &&
    !aoStrength
  ) {
    aoStrength = 1;
    aoRadius ||= Environment3D.schema.aoRadius.defaultValue;
  }
  const selected = light && (typeof setting === "function" ? setting(view, destination) : setting);
  if (
    selected &&
    (!(selected.maxDistance > 0) ||
      !Number.isFinite(selected.maxDistance) ||
      !(selected.thickness > 0) ||
      !Number.isFinite(selected.thickness))
  )
    throw new Error(
      "[render-pixi] camera " +
        view.camera +
        " contactShadows requires positive finite maxDistance and thickness",
    );
  if (
    !(aoStrength >= 0 && aoStrength <= 1) ||
    (aoStrength && (!(aoRadius > 0) || !Number.isFinite(aoRadius)))
  )
    throw new Error(
      "[render-pixi] camera " +
        view.camera +
        " Environment3D requires aoStrength in [0,1] and positive finite aoRadius",
    );
  if (!selected && !aoStrength) return;
  return {
    contact:
      light && selected
        ? { light, maxDistance: selected.maxDistance, thickness: selected.thickness }
        : undefined,
    aoStrength,
    aoRadius,
    limits: spatialOcclusionLimits[tier],
    range: view.range,
  };
}

type Target<T> = new (width: number, height: number, options: RenderTargetOptions) => T;

export interface VisibilityPass<T extends RenderTarget> {
  render(surface: SurfaceTargets<T>, camera: Camera, settings: ViewOcclusion): void;
  dispose(): void;
}

export interface SurfaceBackend<T extends RenderTarget> {
  material(
    source: Material,
    caster: boolean,
    edge?: boolean,
    seed?: Vector4,
    albedo?: boolean,
  ): Material;
  visibility(surface: SurfaceTargets<T>): VisibilityPass<T>;
  flood(first: Texture): OutlineFlood;
}

/** All attachments use native pixel coordinates. RG is an octahedral view normal,
 * B is perceptual roughness. A packs the shadow-caster bit over seven metalness bits. */
export class SurfaceTargets<T extends RenderTarget> {
  readonly target: T;
  readonly albedo?: Texture;
  readonly mask?: T;
  readonly horizons?: T;
  readonly filtered?: T;
  private readonly targets: T[] = [];
  private readonly attachments = new ViewAttachments();

  get bytes() {
    return this.attachments.bytes;
  }

  constructor(
    Target: Target<T>,
    width: number,
    height: number,
    reversed: boolean,
    settings?: ViewOcclusion,
    readonly edgeShadows = false,
    albedo = false,
    owner = "surface",
  ) {
    const create = (name: string, w: number, h: number, options: RenderTargetOptions) => {
      const target = new Target(w, h, {
        minFilter: NearestFilter,
        magFilter: NearestFilter,
        depthBuffer: false,
        ...options,
      });
      const mask = edgeShadows && target.textures[1];
      if (mask) {
        mask.format = RedFormat;
        mask.magFilter = mask.minFilter = LinearFilter;
        mask.name = "edgeShadow";
      }
      this.targets.push(target);
      const owner = "spatial.view." + name;
      this.attachments.add(
        owner,
        bytesOf(target.texture) + (target.depthTexture ? bytesOf(target.depthTexture) : 0),
      );
      for (const extra of target.textures.slice(1))
        this.attachments.add(owner + (extra === mask ? ".edgeShadow" : ".albedo"), bytesOf(extra));
      return target;
    };
    this.target = create(owner, width, height, {
      count: 1 + Number(edgeShadows) + Number(albedo),
      depthBuffer: true,
      depthTexture: spatialDepthTexture(width, height, reversed),
    });
    if (albedo) this.albedo = this.target.textures[edgeShadows ? 2 : 1];
    if (settings) {
      // Contact and visibility use RG. BA carries the octahedral bent normal only for GTAO.
      this.mask = create(
        "visibility",
        width,
        height,
        settings.aoStrength ? {} : { format: RGFormat },
      );
      if (settings.aoStrength) {
        const w = Math.ceil(width / 2);
        const h = Math.ceil(height / 2);
        this.horizons = create("gtao", w, h, {});
        this.filtered = create("gtao.horizontal", w, h, {});
      }
    }
  }

  track(ledger: PhysicalResourceLedger) {
    this.attachments.track(ledger);
  }

  dispose(ledger?: PhysicalResourceLedger) {
    this.attachments.release(ledger);
    for (const target of this.targets) target.dispose();
  }
}

/** One set of geometry variants per device, shared by views and retired with
 * the source materials. The original graph and its shadow casters stay intact. */
export class SurfaceGeometry<T extends RenderTarget> {
  private readonly clearColor = new Color();
  private readonly passes = new Map<boolean, VisibilityPass<T>>();
  private readonly originals = new Map<Mesh, Material | Material[]>();
  private readonly lightLayers = new Map<Light, number>();
  private readonly submittedLayouts = new Map<string, WeakSet<Material>>();
  private readonly variants = new Map<
    Material,
    { version: number; materials: Material[]; dispose(): void }
  >();
  private readonly skip = new Material();
  private flood?: OutlineFlood;

  constructor(readonly backend: SurfaceBackend<T>) {
    this.skip.visible = false;
  }

  // Preparation retires its scratch picture. Keep the compiled programs on the
  // device and rebind the active picture at its actual dimensions.
  shade(surface: SurfaceTargets<T>, camera: Camera, settings: ViewOcclusion) {
    const ao = !!settings.aoStrength;
    let pass = this.passes.get(ao);
    if (!pass) this.passes.set(ao, (pass = this.backend.visibility(surface)));
    pass.render(surface, camera, settings);
  }

  jump(input: Texture, step: number) {
    this.flood ??= this.backend.flood(input);
    this.flood.draw(input, step);
  }

  outlineMaterial(source: Material, rank: number) {
    return this.variant(source, false, undefined, rank);
  }

  private variant(source: Material, caster: boolean, edge?: boolean, rank = 0, albedo = false) {
    if (!source.visible || source.transparent || !source.depthWrite) return this.skip;
    let item = this.variants.get(source);
    if (item && item.version !== source.version) {
      item.dispose();
      item = undefined;
    }
    if (!item) {
      const dispose = () => {
        source.removeEventListener("dispose", dispose);
        this.variants.delete(source);
        for (const material of item!.materials) material?.dispose();
      };
      source.addEventListener("dispose", dispose);
      this.variants.set(source, (item = { version: source.version, materials: [], dispose }));
    }
    // Three edge modes, a caster bit and a diffuse attachment bit precede outline ranks.
    const edgeMode = edge === undefined ? 0 : edge ? 2 : 1;
    const geometrySlots = 3 * 2 * 2;
    const slot = rank
      ? geometrySlots + rank - 1
      : (Number(albedo) * 3 + edgeMode) * 2 + Number(caster);
    let material = item.materials[slot];
    if (!material) {
      const seed = rank
        ? new Vector4(127, 127, rank & 255, rank >> 8).divideScalar(255)
        : undefined;
      material = item.materials[slot] = this.backend.material(source, caster, edge, seed, albedo);
    }
    material.blending = NoBlending;
    material.opacity = source.opacity;
    if (albedo && "color" in source && "color" in material) material.color = source.color;
    material.alphaTest = source.alphaTest;
    material.alphaHash = source.alphaHash;
    if (
      "roughness" in source &&
      "metalness" in source &&
      "emissive" in source &&
      "emissiveIntensity" in source
    ) {
      Object.assign(material, {
        roughness: source.roughness,
        metalness: source.metalness,
        emissive: source.emissive,
        emissiveIntensity: source.emissiveIntensity,
      });
    }
    return material;
  }

  // A later view can introduce different materials under the same lights.
  // Count only the lights that Three uses to specialize this view's programs.
  private prepareColor(renderer: WebGLRenderer, scene: Scene, camera: Camera) {
    let points = 0;
    let spots = 0;
    let directions = 0;
    let hemispheres = 0;
    let panels = 0;
    let pointShadows = 0;
    let spotShadows = 0;
    let directionalShadows = 0;
    for (const light of this.lightLayers.keys()) {
      if (!light.layers.test(camera.layers)) continue;
      if (light instanceof PointLight) {
        points++;
        if (light.castShadow) pointShadows++;
      } else if (light instanceof SpotLight) {
        spots++;
        if (light.castShadow) spotShadows++;
      } else if (light instanceof DirectionalLight) {
        directions++;
        if (light.castShadow) directionalShadows++;
      } else if (light instanceof HemisphereLight) {
        hemispheres++;
      } else if (light instanceof RectAreaLight) {
        panels++;
      }
    }
    const key = [
      points,
      spots,
      directions,
      hemispheres,
      panels,
      pointShadows,
      spotShadows,
      directionalShadows,
      renderer.shadowMap.enabled,
    ].join("/");
    let submitted = this.submittedLayouts.get(key);
    if (!submitted) this.submittedLayouts.set(key, (submitted = new WeakSet()));
    let group: Group | undefined;
    let frustum: Frustum | undefined;
    let single: Material | undefined;
    for (const [mesh, material] of this.originals) {
      if (
        mesh.children.length ||
        !(material instanceof MeshStandardMaterial) ||
        !material.visible ||
        material.transparent ||
        !mesh.layers.test(camera.layers) ||
        submitted.has(material)
      )
        continue;
      if (mesh.frustumCulled) {
        frustum ??= new Frustum().setFromProjectionMatrix(
          new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
          camera.coordinateSystem,
          camera.reversedDepth,
        );
        if (!frustum.intersectsObject(mesh)) continue;
      }
      // compile traverses children. Borrow leaves without reparenting the live graph.
      group ??= new Group();
      group.children.push(mesh);
      single = material;
    }
    if (!group || !single) return;
    // A single link has no other program to overlap. Leave it to the draw.
    if (group.children.length === 1) {
      submitted.add(single);
      return;
    }
    for (const material of renderer.compile(group, camera, scene)) submitted.add(material);
  }

  render(
    renderer: WebGLRenderer | WebGPURenderer,
    scene: Scene,
    camera: Camera,
    roots?: Object3D[],
    edges?: ReadonlySet<Mesh>,
    albedo = false,
  ) {
    const { background, environment, fogNode, children } = scene;
    const shadows = renderer.shadowMap.enabled;
    const lighting = "lighting" in renderer && renderer.lighting.enabled;
    const alpha = renderer.getClearAlpha();
    try {
      if (edges) {
        renderer.getClearColor(this.clearColor);
        renderer.setClearColor(0, 0);
      }
      // Both Three backends put scene lights in the program key for this unlit pass.
      if (lighting) renderer.lighting.enabled = false;
      if (roots) scene.children = roots;
      scene.traverseVisible((mesh) => {
        if (mesh instanceof Light && "extensions" in renderer)
          this.lightLayers.set(mesh, mesh.layers.mask);
        if (mesh instanceof Mesh) this.originals.set(mesh, mesh.material);
      });
      // Use the real lights and materials before the unlit pass resets Three's light state.
      if (!roots && "extensions" in renderer) this.prepareColor(renderer, scene, camera);
      scene.background = scene.environment = scene.fogNode = null;
      renderer.shadowMap.enabled = false;
      for (const light of this.lightLayers.keys()) light.layers.disableAll();
      for (const [mesh, material] of this.originals) {
        const edge = edges?.has(mesh);
        mesh.material = Array.isArray(material)
          ? material.map((m) => this.variant(m, mesh.castShadow, edge, 0, albedo))
          : this.variant(material, mesh.castShadow, edge, 0, albedo);
      }
      renderer.render(scene, camera);
    } finally {
      for (const [mesh, material] of this.originals) mesh.material = material;
      this.originals.clear();
      if (edges) renderer.setClearColor(this.clearColor, alpha);
      for (const [light, mask] of this.lightLayers) light.layers.mask = mask;
      this.lightLayers.clear();
      if (lighting) renderer.lighting.enabled = true;
      renderer.shadowMap.enabled = shadows;
      scene.children = children;
      scene.background = background;
      scene.environment = environment;
      scene.fogNode = fogNode;
    }
  }

  dispose() {
    for (const item of this.variants.values()) item.dispose();
    this.skip.dispose();
    this.flood?.dispose();
    for (const pass of this.passes.values()) pass.dispose();
  }
}

/** Both shader languages consume the same physical distances and projected light. */
export class VisibilityUniforms {
  readonly sun = new Vector3();
  readonly trace = new Vector4();
  readonly fade = new Vector4();
  readonly ao = new Vector4();

  update(camera: Camera, { contact, limits, range, aoRadius, aoStrength }: ViewOcclusion) {
    if (contact) {
      const { light } = contact;
      this.sun
        .subVectors(light.position, light.target.position)
        .transformDirection(camera.matrixWorldInverse);
      this.trace.set(contact.maxDistance, contact.thickness, limits.taps, light.shadow.intensity);
    } else this.trace.set(0, 0, 0, 0);
    this.fade.set(
      range?.shadowFadeStart ?? 0,
      range?.shadowDistance ?? 0,
      Number(camera.reversedDepth),
      0,
    );
    this.ao.set(aoRadius, aoStrength, limits.slices, limits.steps);
  }
}
