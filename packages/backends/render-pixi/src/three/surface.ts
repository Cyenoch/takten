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
import { bytesOf } from "./measure";
import { spatialDepthTexture } from "./depth";
import type { OutlineFlood } from "./outlines";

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
  material(source: Material, caster: boolean, edge?: boolean, seed?: Vector4): Material;
  visibility(surface: SurfaceTargets<T>): VisibilityPass<T>;
  flood(first: Texture): OutlineFlood;
}

/** All attachments use native pixel coordinates. RG is an octahedral view normal,
 * B is perceptual roughness. A packs the shadow-caster bit over seven metalness bits. */
export class SurfaceTargets<T extends RenderTarget> {
  readonly target: T;
  readonly mask?: T;
  readonly horizons?: T;
  readonly filtered?: T;
  private readonly attachments: {
    name: string;
    target: RenderTarget;
    bytes: number;
    id?: number;
  }[] = [];
  bytes = 0;

  constructor(
    Target: Target<T>,
    width: number,
    height: number,
    reversed: boolean,
    settings?: ViewOcclusion,
    edgeShadows = false,
  ) {
    const create = (name: string, w: number, h: number, options: RenderTargetOptions) => {
      const target = new Target(w, h, {
        minFilter: NearestFilter,
        magFilter: NearestFilter,
        depthBuffer: false,
        ...options,
      });
      const mask = target.textures[1];
      if (mask) {
        mask.format = RedFormat;
        mask.magFilter = mask.minFilter = LinearFilter;
        mask.name = "edgeShadow";
      }
      const bytes =
        target.textures.reduce((sum, texture) => sum + bytesOf(texture), 0) +
        (target.depthTexture ? bytesOf(target.depthTexture) : 0);
      this.attachments.push({ name, target, bytes });
      this.bytes += bytes;
      return target;
    };
    this.target = create("surface", width, height, {
      count: edgeShadows ? 2 : 1,
      depthBuffer: true,
      depthTexture: spatialDepthTexture(width, height, reversed),
    });
    if (settings) {
      this.mask = create("visibility", width, height, { format: RGFormat });
      if (settings.aoStrength) {
        const w = Math.ceil(width / 2);
        const h = Math.ceil(height / 2);
        this.horizons = create("gtao", w, h, { format: RedFormat });
        this.filtered = create("gtao.horizontal", w, h, { format: RedFormat });
      }
    }
  }

  track(ledger: PhysicalResourceLedger) {
    for (const attachment of this.attachments) {
      if (!ledger.isLive(attachment.id))
        attachment.id = ledger.create({
          resourceClass: "target",
          owner: "spatial.view." + attachment.name,
          bytes: attachment.bytes,
          pass: "world3D",
        });
    }
  }

  dispose(ledger?: PhysicalResourceLedger) {
    for (const { id, target } of this.attachments) {
      if (id !== undefined) ledger?.release(id);
      target.dispose();
    }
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

  constructor(private readonly backend: SurfaceBackend<T>) {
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

  private variant(source: Material, caster: boolean, edge?: boolean, rank = 0) {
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
    // Both masked and unmasked geometry must write to the second attachment.
    const slot = rank ? 5 + rank : Number(caster) + (edge === undefined ? 0 : edge ? 4 : 2);
    let material = item.materials[slot];
    if (!material) {
      const seed = rank
        ? new Vector4(127, 127, rank & 255, rank >> 8).divideScalar(255)
        : undefined;
      material = item.materials[slot] = this.backend.material(source, caster, edge, seed);
    }
    material.blending = NoBlending;
    material.opacity = source.opacity;
    material.alphaTest = source.alphaTest;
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
      }
    }
    const key = [
      points,
      spots,
      directions,
      hemispheres,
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
          ? material.map((m) => this.variant(m, mesh.castShadow, edge))
          : this.variant(material, mesh.castShadow, edge);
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
