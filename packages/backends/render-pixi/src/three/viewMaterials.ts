import { showsLayer, type View3D } from "@takten/render";
import {
  Box3,
  Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  MeshStandardMaterial,
  type MeshPhysicalMaterial,
  NearestFilter,
  type Scene,
  ShaderMaterial,
  type UniformsGroup,
  Vector3,
  type Texture,
} from "three";
import { installCut, cutSample, type CoverageSample, type Cutaways } from "./cutaway";
import { Atmosphere } from "./atmosphere";
import { IndoorSky } from "./indoor";
import { indoorBlockGL, installIndoorGL } from "./indoorGL";
import type { BakedShadow } from "./bakedShadow";
import { installBakedShadowGL } from "./bakedShadowGL";
import type { ViewOcclusion } from "./surface";
import { installVisibilityGL } from "./visibilityGL";
import { decalLayout, installDecals, type Decals, type DecalInputs, type DecalRun } from "./decals";
import type { Drawable } from "./instances";
import type { SpatialDevice } from "./device";
import type { ProgramBinding } from "./programs";
import { destinationMode, destinationInputs } from "./blend";
import {
  installParticleGL,
  particleDepth,
  type BindParticleDepth,
  type ParticleShader,
} from "./particleShaders";

export interface ViewInputs {
  indoor?: Float32Array;
  baked?: BakedShadow;
  lighting?: ViewOcclusion;
  particle?: ParticleShader;
  mode?: number;
  instances?: boolean;
  cut?: CoverageSample;
  decals?: DecalInputs;
}

interface Variant {
  release(): void;
  material: Material;
  inputs: ViewInputs;
  depth?: MeshDepthMaterial;
  distance?: MeshDistanceMaterial;
  used: boolean;
}

type ViewDevice = Pick<SpatialDevice, "remainingFragmentSlots" | "viewMaterial">;

// The supported glTF profile covers metallic-roughness and clearcoat. Count
// bindings, not distinct images (e.g. roughness and metalness share a source).
const receiverMaps = [
  "map",
  "aoMap",
  "normalMap",
  "emissiveMap",
  "roughnessMap",
  "metalnessMap",
  "clearcoatMap",
  "clearcoatRoughnessMap",
  "clearcoatNormalMap",
] as const;

function decalBudget(
  device: ViewDevice,
  scene: Scene,
  shadowMaps: number,
  mesh: Mesh,
  source: Material,
  lit: boolean,
  visibility: boolean,
  baked: boolean,
  program?: ProgramBinding,
) {
  const gpu = !!device.viewMaterial;
  let pairs = Number(Atmosphere.samplesPanorama(scene, source));
  if (lit) {
    // Three r188 uses a DFG lookup for physical lighting. A cascade set
    // occupies one atlas/array. Only WebGPU specializes away non-receivers.
    pairs += 1 + Number(!!scene.environment);
    if (!gpu || mesh.receiveShadow) pairs += shadowMaps;
  }
  const shader = program?.program.shader;
  if (shader) {
    const { map, detail, layers } = shader.spatial;
    pairs += Number(!!map) + Number(!!detail) + Number(!!layers);
  }
  // The projection table uses texelFetch/textureLoad without a WebGPU sampler.
  let loads = 1 + Number(visibility) + Number(baked);
  const material = source as MeshPhysicalMaterial;
  for (const key of receiverMaps) {
    const image = material[key];
    if (!image || (!material.clearcoat && key.startsWith("clearcoat"))) continue;
    if (gpu && key === "normalMap" && shader?.channels?.includes("tangentNormal")) continue;
    if (gpu && image.minFilter === NearestFilter && image.magFilter === NearestFilter) loads++;
    else pairs++;
  }
  return Math.max(0, device.remainingFragmentSlots(pairs + loads, pairs));
}

/** Restore the original bindings before another seat or a new frame selects its geometry. */
export class ViewMaterials {
  readonly indoor = new IndoorSky();
  readonly edgeShadows = new Set<Mesh>();
  private readonly originals = new Map<Mesh, Material | Material[]>();
  private readonly variants = new Map<string, Variant>();
  private readonly programVariants = new Map<Material, Material>();
  private readonly receiverBounds = new Box3();
  private readonly decalRows: number[] = [];
  private readonly unproject = new Matrix4();
  private readonly rasterSize = new Vector3();
  private indoorBlock?: UniformsGroup;

  programMaterial(source: Material) {
    return this.programVariants.get(source) ?? source;
  }

  restore() {
    this.edgeShadows.clear();
    for (const [mesh, original] of this.originals) {
      mesh.material = original;
      mesh.customDepthMaterial = undefined;
      mesh.customDistanceMaterial = undefined;
    }
    this.originals.clear();
    this.programVariants.clear();
  }
  begin() {
    this.restore();
    for (const item of this.variants.values()) {
      if (!item.used) {
        item.release();
      } else item.used = false;
    }
  }
  dispose() {
    this.restore();
    for (const variant of this.variants.values()) {
      variant.release();
    }
    this.variants.clear();
    this.indoorBlock?.dispose();
    this.indoorBlock = undefined;
  }

  apply(
    draws: readonly Drawable[],
    view: View3D,
    focus: ReturnType<Cutaways["sample"]>,
    decals: Decals,
    projection: Matrix4,
    width: number,
    height: number,
    sample: (handle: number, data: boolean) => Texture | undefined,
    inView: (mesh: Mesh) => boolean,
    device: ViewDevice,
    scene: Scene,
    shadowMaps: number,
    occlusion?: ViewOcclusion,
    bindSun?: () => BakedShadow,
  ) {
    const gpu = device.viewMaterial;
    let sun: BakedShadow | undefined;
    let softParticles: Set<BindParticleDepth> | undefined;
    if (decals.rows.length && !gpu) {
      this.unproject.copy(projection).invert();
      this.rasterSize.set(width, height, 0);
    }
    const images = new Map<number, Texture | undefined>();
    const image = (handle: number, data: boolean) => {
      const key = data ? -handle : handle;
      if (!images.has(key)) images.set(key, sample(handle, data));
      return images.get(key);
    };
    const assignments = new Map<string, Map<string, number>>();
    const { decalRows: indices, receiverBounds: bounds } = this;
    for (const { root, mark, layer, surface, edgeShadow } of draws) {
      if (!root.visible) continue;
      const cut = mark && focus?.coverage(root, mark);
      const instances = root instanceof Mesh && root.geometry.hasAttribute("tkCoverage");
      const particle = surface && "particle" in surface ? surface.particle : undefined;
      indices.length = 0;
      const single =
        root instanceof Mesh && !Array.isArray(root.material) ? root.material : undefined;
      if (decals.rows.length && layer < 32 && !single?.transparent) {
        bounds.setFromObject(root);
        for (const [i, { data }] of decals.rows.entries()) {
          if (
            !showsLayer(view, data.layer) ||
            !(data.receiverMask & (1 << layer)) ||
            !bounds.intersectsBox(decals.bounds[i]!)
          )
            continue;
          indices.push(i);
        }
      }
      if (
        !occlusion &&
        !bindSun &&
        !edgeShadow &&
        !particle &&
        !cut &&
        !instances &&
        !indices.length &&
        !this.indoor.enabled &&
        !(gpu && (!single || destinationMode.has(single)))
      )
        continue;
      let previousLit: boolean | undefined;
      let previousSlots: number | undefined;
      let previousRuns: DecalRun[] | undefined;
      root.traverseVisible((mesh) => {
        if (!(mesh instanceof Mesh)) return;
        if (edgeShadow && inView(mesh)) this.edgeShadows.add(mesh);
        const variant = (source: Material) => {
          const lit =
            source instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in source;
          const baked = lit && mesh.receiveShadow && bindSun ? (sun ??= bindSun()) : undefined;
          const lighting =
            lit && !source.transparent && !particle && (occlusion?.aoStrength || mesh.receiveShadow)
              ? occlusion
              : undefined;
          let selected: DecalRun[] | undefined;
          if (
            !source.transparent &&
            indices.length &&
            (lit || source instanceof MeshBasicMaterial)
          ) {
            const program =
              surface && "program" in surface && surface.material === source ? surface : undefined;
            const slots = decalBudget(
              device,
              scene,
              shadowMaps,
              mesh,
              source,
              lit,
              !!lighting,
              !!baked,
              program,
            );
            if (lit !== previousLit || slots !== previousSlots) {
              previousRuns = decals.runs(indices, lit, slots, image);
              previousLit = lit;
              previousSlots = slots;
            }
            selected = previousRuns;
          }
          const mode = destinationMode.get(source);
          const indoor = lit && this.indoor.enabled ? this.indoor.table : undefined;
          if (
            !indoor &&
            !baked &&
            !lighting &&
            !particle &&
            !cut &&
            !instances &&
            !selected?.length &&
            !(gpu && mode !== undefined)
          )
            return source;
          let key = [
            source.id,
            source.version,
            !!indoor,
            baked?.light.id,
            lighting?.contact?.light.id,
            !!lighting?.aoStrength,
            instances,
            particle?.centerline,
            cut && JSON.stringify(mark),
            selected && decalLayout(selected),
          ].join("/");
          if (selected?.length) {
            // A draw must keep its bindings until the entire view has rendered. Reuse the
            // same pool in the next view, regardless of projector offsets or table growth.
            let groups = assignments.get(key);
            if (!groups) assignments.set(key, (groups = new Map()));
            const ranges = selected.map((run) => run.start + ":" + run.count).join(",");
            let group = groups.get(ranges);
            if (group === undefined) groups.set(ranges, (group = groups.size));
            key += "/" + group;
          }
          let item = this.variants.get(key);
          if (!item) {
            const inputs: ViewInputs = {
              indoor,
              baked,
              lighting,
              particle,
              mode,
              instances,
              cut: cut && {
                projection: cut.projection.clone(),
                circle: cut.circle.clone(),
                raster: cut.raster.clone(),
                edge: cut.edge.clone(),
              },
              decals: selected?.length
                ? {
                    table: decals.texture!,
                    runs: selected,
                    inverse: this.unproject,
                    size: this.rasterSize,
                  }
                : undefined,
            };
            const material = gpu ? gpu(source, inputs) : source.clone();
            const bind = destinationInputs.get(source);
            if (bind && !gpu) destinationInputs.set(material, bind);
            if (mode !== undefined) destinationMode.set(material, mode);
            if (!gpu) {
              material.onBeforeRender = source.onBeforeRender;
              material.onBeforeCompile = source.onBeforeCompile;
              material.customProgramCacheKey = source.customProgramCacheKey.bind(source);
              if (source instanceof ShaderMaterial && material instanceof ShaderMaterial)
                material.uniforms = source.uniforms;
              if (instances) installCoverage(material);
              if (particle) installParticleGL(material, particle);
              if (inputs.cut) installCut(material, inputs.cut);
              if (inputs.decals) installDecals(material, inputs.decals, lit);
              if (lighting) installVisibilityGL(material, inputs);
              if (baked) installBakedShadowGL(material, baked, scene);
              if (indoor) {
                this.indoorBlock ??= indoorBlockGL(indoor);
                installIndoorGL(material, this.indoorBlock);
              }
            }
            const release = () => {
              source.removeEventListener("dispose", release);
              material.dispose();
              item?.depth?.dispose();
              item?.distance?.dispose();
              this.variants.delete(key);
            };
            source.addEventListener("dispose", release);
            item = { material, inputs, used: true, release };
            if (!gpu && (instances || (inputs.cut && mark?.shadow === "match"))) {
              item.depth = new MeshDepthMaterial();
              item.distance = new MeshDistanceMaterial();
              for (const shadow of [item.depth, item.distance]) {
                if (instances) installCoverage(shadow);
                if (inputs.cut && mark?.shadow === "match") installCut(shadow, inputs.cut);
              }
            }
            this.variants.set(key, item);
          }
          item.used = true;
          item.inputs.lighting = lighting;
          if (particle?.softDepthRange && inView(mesh)) {
            (softParticles ??= new Set()).add(particleDepth.get(item.material)!);
          }
          const current = item.inputs.cut;
          if (cut && current) {
            current.circle.copy(cut.circle);
            current.raster.copy(cut.raster);
            current.projection.copy(cut.projection);
            current.edge.copy(cut.edge);
            cutSample.set(item.material, current);
          }
          if (item.depth && item.distance) {
            item.depth.opacity = item.distance.opacity = source.opacity;
            mesh.customDepthMaterial = item.depth;
            mesh.customDistanceMaterial = item.distance;
          }
          const binding = item.inputs.decals;
          if (binding && selected) {
            binding.table = decals.texture!;
            binding.runs = selected;
          }
          // Layout and map changes advance source.version and select a new
          // variant. Only the per-draw parameters below change in place.
          item.material.visible = source.visible;
          if (!(source instanceof ShaderMaterial)) {
            item.material.polygonOffset = source.polygonOffset;
            item.material.polygonOffsetFactor = source.polygonOffsetFactor;
            item.material.polygonOffsetUnits = source.polygonOffsetUnits;
            item.material.opacity = source.opacity;
            item.material.alphaTest = source.alphaTest;
            if ("color" in source && "color" in item.material) item.material.color = source.color;
            if (lit) {
              // Managed PBR programs reuse the same source across changes to these uniforms.
              const from = source as MeshStandardMaterial;
              const to = item.material as MeshStandardMaterial;
              to.emissive = from.emissive;
              to.emissiveIntensity = from.emissiveIntensity;
              to.roughness = from.roughness;
              to.metalness = from.metalness;
            }
          }
          if (surface && "program" in surface && source === surface.material)
            this.programVariants.set(source, item.material);
          if (instances) item.material.userData.instanceCoverage = true;
          return item.material;
        };
        this.originals.set(mesh, mesh.material);
        mesh.material = Array.isArray(mesh.material)
          ? mesh.material.map(variant)
          : variant(mesh.material);
      });
    }
    return softParticles;
  }
}

function installCoverage(material: Material) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => key + "/instanceCoverage";
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    shader.vertexShader =
      "attribute vec2 tkCoverage; varying vec2 tkAlpha;\n" +
      shader.vertexShader.replace(
        "#include <project_vertex>",
        "#include <project_vertex>\n tkAlpha=tkCoverage;",
      );
    shader.fragmentShader =
      "precision highp float;\nvarying vec2 tkAlpha;\n" +
      shader.fragmentShader.replace(
        "#include <alphatest_fragment>",
        "diffuseColor.a*=tkAlpha.x; if(diffuseColor.a<tkAlpha.y)discard;",
      );
  };
}
