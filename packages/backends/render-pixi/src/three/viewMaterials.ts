import {
  showsLayer,
  SpatialSurfaceCapture,
  type SpatialMaterialPath,
  type SpatialDecalDiagnostic,
  type View3D,
} from "@takten/render";
import {
  Box3,
  InstancedMesh,
  Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  MeshStandardMaterial,
  MeshPhysicalMaterial,
  NearestFilter,
  type Object3D,
  type Scene,
  ShaderMaterial,
  type UniformsGroup,
  Vector3,
  type Texture,
} from "three";
import { installCut, cutSample, type CoverageSample, type Cutaways } from "./cutaway";
import { Atmosphere } from "./atmosphere";
import { shadowPrograms } from "./casterPass";
import { installMaskGL } from "./maskGL";
import { IndoorSky } from "./indoor";
import { modelResidual, ViewProbes, type ProbeField } from "./probes";
import { ViewPlants, foliageMeshes, landscapeSamples, type LandscapeInputs } from "./landscape";
import { installLandscapeGL } from "./landscapeGL";
import { installProbesGL, probeBlockGL } from "./probeGL";
import { indoorBlockGL, installIndoorGL } from "./indoorGL";
import { installWeatherGL, weatherBlockGL } from "./weatherGL";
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

/** Attribute the final color callback to the bindings that survived camera selection. */
export class ViewSurfaceCapture {
  readonly roots = new Set<Object3D>();
  readonly programs = new Map<Material, SpatialMaterialPath>();
  readonly report = new SpatialSurfaceCapture();
  private readonly decals = new Map<Mesh, Map<Material, readonly SpatialDecalDiagnostic[]>>();

  bind(mesh: Mesh, material: Material, rows: readonly SpatialDecalDiagnostic[]) {
    let slots = this.decals.get(mesh);
    if (!slots) this.decals.set(mesh, (slots = new Map()));
    slots.set(material, rows);
  }

  submit(mesh: Mesh, material: Material) {
    const path = this.programs.get(material);
    if (path) this.report.material(path);
    else if (material instanceof MeshPhysicalMaterial || "isMeshPhysicalNodeMaterial" in material)
      this.report.material("physical");
    else if (material instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in material)
      this.report.material("lit");
    else this.report.material("unlit");
    if (mesh.userData.particles || mesh.userData.particleStrip)
      this.report.particles += mesh instanceof InstancedMesh ? mesh.count : 1;
    const projected = this.decals.get(mesh)?.get(material);
    if (projected) for (const row of projected) this.report.decal(row);
  }
}

export interface ViewInputs extends LandscapeInputs {
  indoor?: Float32Array;
  weather?: Float32Array;
  probes?: ProbeField;
  baked?: BakedShadow;
  lighting?: ViewOcclusion;
  particle?: ParticleShader;
  mode?: number;
  instances?: boolean;
  maskShadow?: boolean;
  cut?: CoverageSample;
  decals?: DecalInputs;
}

interface Variant {
  release(): void;
  material: Material;
  inputs: ViewInputs;
  residual?: Vector3;
  depth?: MeshDepthMaterial;
  distance?: MeshDistanceMaterial;
  used: boolean;
}

type ViewDevice = Pick<SpatialDevice, "remainingFragmentSlots" | "viewMaterial">;

// The supported glTF profile covers metallic-roughness and clearcoat. Count
// bindings, not distinct images (e.g. roughness and metalness share a source).
const receiverMaps = [
  "map",
  "lightMap",
  "aoMap",
  "normalMap",
  "emissiveMap",
  "roughnessMap",
  "metalnessMap",
  "clearcoatMap",
  "clearcoatRoughnessMap",
  "clearcoatNormalMap",
] as const;

function fragmentBindings(
  device: ViewDevice,
  scene: Scene,
  shadowMaps: number,
  mesh: Mesh,
  source: Material,
  lit: boolean,
  visibility: boolean,
  baked: boolean,
  softDepth: boolean,
  program?: ProgramBinding,
) {
  const gpu = !!device.viewMaterial;
  let pairs =
    Number(Atmosphere.samplesPanorama(scene, source)) + Number(destinationMode.has(source));
  if (lit) {
    // Three r188 uses a DFG lookup for physical lighting. A cascade set
    // occupies one atlas/array. Only WebGPU specializes away non-receivers.
    pairs += 1 + Number(!!scene.environment);
    if (!gpu || mesh.receiveShadow) pairs += shadowMaps;
  }
  const shader = program?.program.shader;
  if (shader) {
    const { map, detail, layers, color } = shader.spatial;
    pairs += Number(!!map) + Number(!!detail) + Number(!!layers) + Number(!!color);
  }
  let loads =
    Number(visibility) + Number(baked) + Number(softDepth) + Number(!!shader?.spatial.depth);
  const material = source as MeshPhysicalMaterial;
  for (const key of receiverMaps) {
    const image = material[key];
    if (!image || (!material.clearcoat && key.startsWith("clearcoat"))) continue;
    if (gpu && key === "normalMap" && shader?.channels?.includes("tangentNormal")) continue;
    if (gpu && image.minFilter === NearestFilter && image.magFilter === NearestFilter) loads++;
    else pairs++;
  }
  return { textures: pairs + loads, samplers: pairs };
}

/** Restore the original bindings before another seat or a new frame selects its geometry. */
export class ViewMaterials {
  readonly indoor = new IndoorSky();
  readonly probes = new ViewProbes();
  readonly plants = new ViewPlants();
  readonly edgeShadows = new Set<Mesh>();
  private readonly originals = new Map<Mesh, Material | Material[]>();
  private readonly variants = new Map<string, Variant>();
  private readonly programVariants = new Map<Material, Material>();
  private readonly receiverBounds = new Box3();
  private readonly decalRows: number[] = [];
  private readonly unproject = new Matrix4();
  private readonly rasterSize = new Vector3();
  private readonly residual = new Vector3();
  private indoorBlock?: UniformsGroup;
  private weatherBlock?: UniformsGroup;
  private weatherTable?: Float32Array;
  private probeBlock?: UniformsGroup;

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
    this.probes.beginFrame();
    this.plants.beginFrame();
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
    this.weatherBlock?.dispose();
    this.weatherBlock = undefined;
    this.weatherTable = undefined;
    this.probeBlock?.dispose();
    this.probeBlock = undefined;
    this.probes.dispose();
    this.plants.dispose();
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
    capture?: ViewSurfaceCapture,
    weather?: Float32Array,
  ) {
    const gpu = device.viewMaterial;
    if (weather) {
      // All variants share one upload. Keep its identity when another camera
      // reuses this material pool with a different ground field.
      this.weatherTable ??= new Float32Array(weather.length);
      this.weatherTable.set(weather);
    }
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
    for (const {
      root,
      mark,
      layer,
      surface,
      grounds,
      edgeShadow,
      foliage,
      detailCoverage,
    } of draws) {
      if (!root.visible) continue;
      capture?.roots.add(root);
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
        !foliage &&
        !detailCoverage &&
        !occlusion &&
        !bindSun &&
        !edgeShadow &&
        !particle &&
        !cut &&
        !instances &&
        !indices.length &&
        !this.indoor.enabled &&
        !weather &&
        !this.probes.selection.enabled &&
        single &&
        !(gpu && destinationMode.has(single)) &&
        !(single.alphaTest && (gpu || shadowMaps || (single.vertexColors && single.map)))
      )
        continue;
      let previousLit: boolean | undefined;
      let previousSlots: number | undefined;
      let previousRuns: DecalRun[] | undefined;
      root.traverseVisible((mesh) => {
        if (!(mesh instanceof Mesh)) return;
        if (edgeShadow && inView(mesh)) this.edgeShadows.add(mesh);
        const profile = foliage && foliageMeshes.get(mesh)?.profile;
        const plant = profile && this.plants.active(mesh, profile) ? profile : undefined;
        const heights = !!plant && mesh.geometry.hasAttribute("_takten_foliage");
        const variant = (source: Material) => {
          const program =
            surface && "program" in surface && surface.material === source
              ? surface
              : grounds?.find((ground) => ground.surface.material === source)?.surface;
          const detail = !source.transparent && detailCoverage;
          const lit =
            source instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in source;
          const baked = lit && mesh.receiveShadow && bindSun ? (sun ??= bindSun()) : undefined;
          const lighting =
            lit && !source.transparent && !particle && (occlusion?.aoStrength || mesh.receiveShadow)
              ? occlusion
              : undefined;
          const wantsProbes =
            lit &&
            this.probes.selection.enabled &&
            !("lightMap" in source && source.lightMap) &&
            !("lightMapNode" in source && source.lightMapNode);
          const project =
            !source.transparent &&
            indices.length > 0 &&
            (lit || source instanceof MeshBasicMaterial);
          let selected: DecalRun[] | undefined;
          let probes: ProbeField | undefined;
          if (project || wantsProbes) {
            const { textures, samplers } = fragmentBindings(
              device,
              scene,
              shadowMaps,
              mesh,
              source,
              lit,
              !!lighting,
              !!baked,
              !!particle?.softDepthRange,
              program,
            );
            if (project) {
              // The table uses textureLoad on WebGPU. Only color and normal maps need samplers.
              const slots = Math.max(0, device.remainingFragmentSlots(textures + 1, samplers));
              if (lit !== previousLit || slots !== previousSlots) {
                previousRuns = decals.runs(indices, lit, slots, image);
                previousLit = lit;
                previousSlots = slots;
              }
              selected = previousRuns;
            }
            if (wantsProbes) {
              let maps = 0;
              if (selected) for (const run of selected) maps += run.normal ? 2 : 1;
              // A full sampler table can still accommodate an unfiltered probe texture.
              const tables = 1 + Number(maps > 0);
              if (device.remainingFragmentSlots(textures + maps + tables, samplers + maps) >= 0)
                probes = this.probes.bind();
            }
          }
          const decisions =
            capture && !source.transparent && indices.length
              ? decals.decisions(indices, selected, lit, images)
              : undefined;
          const mode = destinationMode.get(source);
          const builtin =
            source instanceof MeshBasicMaterial || source instanceof MeshStandardMaterial;
          const mask =
            !gpu && builtin && !program && !particle && !instances && source.alphaTest > 0;
          const maskColor = mask && source.vertexColors && !!source.map;
          const maskShadow =
            shadowMaps > 0 &&
            mesh.castShadow &&
            builtin &&
            (mask || ((gpu || source.vertexColors) && (instances || source.alphaTest > 0)));
          const indoor = lit && this.indoor.enabled ? this.indoor.table : undefined;
          const climate =
            lit && !source.transparent && !particle && weather ? this.weatherTable : undefined;
          if (
            !plant &&
            !detail &&
            !indoor &&
            !climate &&
            !probes &&
            !baked &&
            !lighting &&
            !particle &&
            !cut &&
            !instances &&
            !maskColor &&
            !maskShadow &&
            !(gpu && source.alphaTest > 0) &&
            !selected?.length &&
            !(gpu && mode !== undefined)
          ) {
            if (decisions) capture?.bind(mesh, source, decisions);
            if (wantsProbes) this.probes.capture?.skipProbeMaterial(source);
            return source;
          }
          let key = [
            source.id,
            source.version,
            plant?.key,
            plant && this.plants.field().id,
            heights,
            detail && mesh.id,
            !!indoor,
            !!climate,
            !!probes,
            baked?.light.id,
            lighting?.contact?.light.id,
            !!lighting?.aoStrength,
            instances,
            maskShadow,
            particle?.centerline,
            cut && JSON.stringify(mark),
            selected && decalLayout(selected),
          ].join("/");
          const residual =
            probes && !gpu ? modelResidual(this.residual, mesh.matrixWorld) : undefined;
          if (selected?.length || residual) {
            // A draw must keep its bindings until the entire view has rendered. Reuse the
            // same pool in the next view, regardless of projector offsets or table growth.
            let groups = assignments.get(key);
            if (!groups) assignments.set(key, (groups = new Map()));
            // Three uploads regular GL uniforms only when the material changes. Share a
            // variant only when both the projector ranges and the translation agree.
            let ranges = selected?.map((run) => run.start + ":" + run.count).join(",") ?? "";
            if (residual) ranges += "/" + residual.x + "/" + residual.y + "/" + residual.z;
            let group = groups.get(ranges);
            if (group === undefined) groups.set(ranges, (group = groups.size));
            key += "/" + group;
          }
          let item = this.variants.get(key);
          if (!item) {
            const inputs: ViewInputs = {
              foliage: plant && this.plants.bind(plant, heights),
              detail: detail ? new Vector3(detail, 0, 0) : undefined,
              indoor,
              weather: climate,
              probes,
              baked,
              lighting,
              particle,
              mode,
              instances,
              maskShadow,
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
            const low = residual?.clone();
            const bind = destinationInputs.get(source);
            if (bind && !gpu) destinationInputs.set(material, bind);
            if (mode !== undefined) destinationMode.set(material, mode);
            if (!gpu) {
              material.onBeforeRender = source.onBeforeRender;
              material.onBeforeCompile = source.onBeforeCompile;
              material.customProgramCacheKey = source.customProgramCacheKey.bind(source);
              if (source instanceof ShaderMaterial && material instanceof ShaderMaterial)
                material.uniforms = source.uniforms;
              if (maskColor) installMaskGL(material);
              if (instances) installCoverage(material);
              if (plant || detail) installLandscapeGL(material, inputs);
              if (particle) installParticleGL(material, particle);
              if (inputs.cut) installCut(material, inputs.cut);
              if (climate) {
                this.weatherBlock ??= weatherBlockGL(climate);
                installWeatherGL(material, this.weatherBlock);
              }
              if (inputs.decals) installDecals(material, inputs.decals, lit);
              if (lighting) installVisibilityGL(material, inputs);
              if (baked) installBakedShadowGL(material, baked, scene);
              if (indoor) {
                this.indoorBlock ??= indoorBlockGL(indoor);
                installIndoorGL(material, this.indoorBlock);
              }
              if (probes) {
                this.probeBlock ??= probeBlockGL(probes);
                installProbesGL(material, this.probeBlock, probes, low!);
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
            item = { material, inputs, residual: low, used: true, release };
            if (plant || detail) landscapeSamples.set(material, inputs);
            if (
              !gpu &&
              (plant ||
                detail ||
                maskShadow ||
                instances ||
                (inputs.cut && mark?.shadow === "match"))
            ) {
              item.depth = new MeshDepthMaterial();
              item.distance = new MeshDistanceMaterial();
              for (const shadow of [item.depth, item.distance]) {
                if (source.vertexColors) installVertexAlpha(shadow);
                if (mask) installMaskGL(shadow);
                if (instances) installCoverage(shadow);
                if (plant || detail) installLandscapeGL(shadow, inputs);
                if (inputs.cut && mark?.shadow === "match") installCut(shadow, inputs.cut);
              }
            }
            this.variants.set(key, item);
          }
          item.used = true;
          if (residual) item.residual!.copy(residual);
          if (detail) item.inputs.detail!.x = detail;
          if (wantsProbes && !probes) this.probes.capture?.skipProbeMaterial(item.material);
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
          item.material.alphaTest = source.alphaTest;
          if (!(source instanceof ShaderMaterial)) {
            item.material.polygonOffset = source.polygonOffset;
            item.material.polygonOffsetFactor = source.polygonOffsetFactor;
            item.material.polygonOffsetUnits = source.polygonOffsetUnits;
            item.material.opacity = source.opacity;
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
          if (program) {
            this.programVariants.set(source, item.material);
            const shadow = shadowPrograms.get(source);
            if (shadow) shadowPrograms.set(item.material, shadow);
          }
          if (decisions) capture?.bind(mesh, item.material, decisions);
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

// Three's depth shaders skip COLOR_0. Match the displayed glTF mask before the alpha test.
function installVertexAlpha(material: MeshDepthMaterial | MeshDistanceMaterial) {
  material.vertexColors = true;
  material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      "#include <color_pars_vertex>\n" +
      shader.vertexShader.replace(
        "#include <morphinstance_vertex>",
        "#include <color_vertex>\n#include <morphinstance_vertex>\n#include <morphcolor_vertex>",
      );
    shader.fragmentShader =
      "precision highp float;\n#include <color_pars_fragment>\n" +
      shader.fragmentShader.replace(
        "#include <map_fragment>",
        "#include <map_fragment>\n#include <color_fragment>",
      );
  };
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
