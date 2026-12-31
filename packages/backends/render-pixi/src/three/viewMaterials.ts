import { casterCoverage3D } from "@takten/graphics3d";
import {
  showsLayer,
  SpatialSurfaceCapture,
  type SpatialMaterialPath,
  type SpatialDecalDiagnostic,
  type View3D,
  type QualityTier,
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
  type DirectionalLight,
  type Object3D,
  type Scene,
  ShaderMaterial,
  type UniformsGroup,
  type Vector4,
  Vector3,
  type Texture,
} from "three";
import {
  installCut,
  cutSample,
  stencilReceiver,
  type CoverageSample,
  type Cutaways,
} from "./cutaway";
import { ApertureGL } from "./apertureGL";
import { lightingView } from "./lightingView";
import { Atmosphere } from "./atmosphere";
import { shadowPrograms } from "./casterPass";
import { deblocking, installMapGL, type Deblock } from "./deblock";
import { remapsPaint } from "./detailShader";
import { installShadingGL } from "./shadingGL";
import { installToonGL } from "./toonGL";
import type { ToonProfile } from "./toon";
import type { DetailView, TerrainContact } from "./surfaceDetail";
import { installDetailGL } from "./surfaceDetailGL";
import { crowds } from "./crowd";
import { installCrowdGL } from "./crowdGL";
import { installMaskGL } from "./maskGL";
import { IndoorSky } from "./indoor";
import { modelResidual, ViewProbes, type ProbeField } from "./probes";
import { ViewPlants, foliageMeshes, landscapeSamples, type LandscapeInputs } from "./landscape";
import { installLandscapeGL } from "./landscapeGL";
import { installProbesGL, probeBlockGL } from "./probeGL";
import { installReflectionsGL } from "./reflectionGL";
import type { ReflectionBinding, ReflectionProbes } from "./reflectionProbes";
import { indoorBlockGL, installIndoorGL } from "./indoorGL";
import { installWeatherGL, weatherBlockGL } from "./weatherGL";
import { ViewWeather, type WeatherReceiver, type WeatherView } from "./weather";
import type { BakedShadow } from "./bakedShadow";
import { installBakedShadowGL } from "./bakedShadowGL";
import type { ViewOcclusion } from "./surface";
import { installVisibilityGL } from "./visibilityGL";
import { installScatteringGL } from "./scatteringGL";
import type { ScatteringInputs } from "./scattering";
import { decalLayout, installDecals, type Decals, type DecalInputs, type DecalRun } from "./decals";
import type { Drawable } from "./instances";
import type { SpatialDevice } from "./device";
import { defaultSurface, surfaceInputs, type Sampling } from "./materials";
import { surfaceBindings, type ProgramBinding } from "./programs";
import { destinationMode, destinationInputs } from "./blend";
import { weightedMaterial } from "./transparency";
import { installWeightedGL } from "./transparencyGL";
import { installTransmissionGL } from "./transmissionGL";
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
  private readonly bindings = new Map<Material, number>();
  peakSamplers = 0;

  trackBindings(material: Material, count: number) {
    this.bindings.set(material, count);
  }
  private readonly decals = new Map<Mesh, Map<Material, readonly SpatialDecalDiagnostic[]>>();

  bind(mesh: Mesh, material: Material, rows: readonly SpatialDecalDiagnostic[]) {
    let slots = this.decals.get(mesh);
    if (!slots) this.decals.set(mesh, (slots = new Map()));
    slots.set(material, rows);
  }

  submit(mesh: Mesh, material: Material) {
    this.peakSamplers = Math.max(this.peakSamplers, this.bindings.get(material) ?? 0);
    const path = this.programs.get(material);
    if (path) this.report.material(path);
    else if (material instanceof MeshPhysicalMaterial || "isMeshPhysicalNodeMaterial" in material)
      this.report.material("physical");
    else if (material instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in material)
      this.report.material("lit");
    else this.report.material("unlit");
    if (mesh.userData.particles || mesh.userData.particleStrip) {
      const instances = mesh instanceof InstancedMesh ? mesh.count : 1;
      this.report.particles += instances;
      const { geometry } = mesh;
      const indices = geometry.index?.count ?? geometry.getAttribute("position").count;
      const triangles =
        (instances * Math.min(indices - geometry.drawRange.start, geometry.drawRange.count)) / 3;
      const emitters = [mesh.userData.particles?.emitter ?? "strip"];
      if (mesh.userData.particleSources)
        for (const rows of mesh.userData.particleSources) emitters.push(rows.emitter ?? "particle");
      this.report.particleDraws.push({ emitters, instances, triangles });
    }
    const projected = this.decals.get(mesh)?.get(material);
    if (projected) for (const row of projected) this.report.decal(row);
  }
}

export interface ViewInputs extends LandscapeInputs {
  toon?: ToonProfile;
  finish?: DetailView;
  scattering?: ScatteringInputs;
  weighted?: boolean;
  pick?: Vector4 | "instances";
  deblock?: Deblock;
  shading?: QualityTier;
  indoor?: Float32Array;
  weather?: WeatherReceiver;
  probes?: ProbeField;
  reflections?: readonly ReflectionBinding[];
  baked?: BakedShadow;
  lighting?: ViewOcclusion;
  particle?: ParticleShader;
  particleSun?: DirectionalLight;
  particleFlow?: Texture;
  mode?: number;
  instances?: boolean;
  palette?: import("./crowd").CrowdBinding;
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
  baseline?: { source: Material; version: number };
}

type ViewDevice = Pick<
  SpatialDevice,
  "remainingFragmentSlots" | "viewMaterial" | "deblockInspection" | "shadingTier" | "caps"
>;

const lightMapInput = surfaceInputs.indexOf("lightMap");
const defaultLightSampling: Sampling = { ...defaultSurface, channel: 1 };

// A packed image can consume several bindings, e.g. roughness and metalness.
const receiverMaps = [
  "map",
  "lightMap",
  "aoMap",
  "normalMap",
  "emissiveMap",
  "roughnessMap",
  "metalnessMap",
  "transmissionMap",
  "thicknessMap",
  "specularIntensityMap",
  "specularColorMap",
  "sheenColorMap",
  "sheenRoughnessMap",
  "iridescenceMap",
  "iridescenceThicknessMap",
  "anisotropyMap",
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
  flow: boolean,
  scattering: import("./materials").ScatteringProfile | undefined,
  toon: ToonProfile | undefined,
  finish: DetailView | undefined,
  program?: ProgramBinding,
) {
  const gpu = !!device.viewMaterial;
  let pairs =
    Atmosphere.samplesPanorama(scene, source) + Number(destinationMode.has(source)) + Number(flow);
  if (lit) {
    pairs += Number(!!scattering?.map) + Number(!!toon?.ramp);
    if (lightingView(scene)?.areaLights) pairs += 2;
    // All projections share one atlas. WebGL PCSS also binds a raw sampler.
    pairs += 1 + Number(!!scene.environment);
    if (shadowMaps && (!gpu || mesh.receiveShadow))
      pairs += !gpu && lightingView(scene)?.shadows?.pcss ? 2 : 1;
  }
  const shader = program?.program.shader;
  if (finish) pairs += Object.values(finish.images).filter(Boolean).length;
  if (shader) {
    const { map, detail, layers, color } = shader.spatial;
    pairs += Number(!!map) + Number(!!detail) + Number(!!layers) + Number(!!color);
  }
  let loads =
    (finish?.contact ? 3 : 0) +
    Number(visibility) +
    Number(baked) +
    Number(softDepth) +
    Number(!!shader?.spatial.depth) +
    Number(scattering?.mode === "separable");
  const material = source as MeshPhysicalMaterial;
  if (material.transmission > 0) pairs++;
  for (const key of receiverMaps) {
    const image = material[key];
    if (
      !image ||
      (!material.transmission && (key === "transmissionMap" || key === "thicknessMap")) ||
      (!material.clearcoat && key.startsWith("clearcoat")) ||
      (!material.sheen && key.startsWith("sheen")) ||
      (!material.iridescence && key.startsWith("iridescence")) ||
      (!material.anisotropy && key === "anisotropyMap")
    )
      continue;
    if (gpu && key === "normalMap" && shader?.channels?.includes("tangentNormal")) continue;
    if (gpu && image.minFilter === NearestFilter && image.magFilter === NearestFilter) loads++;
    else pairs++;
  }
  return { textures: pairs + loads, samplers: pairs };
}

/** Restore the original bindings before another seat or a new frame selects its geometry. */
export class ViewMaterials {
  readonly terrainContact: TerrainContact = { roots: [] };
  readonly weighted = new Set<Material>();
  readonly transmissive = new Set<Material>();
  readonly scattering = new Map<Material, ScatteringInputs>();
  readonly indoor = new IndoorSky();
  readonly weather = new ViewWeather();
  readonly probes = new ViewProbes();
  readonly plants = new ViewPlants();
  readonly edgeShadows = new Set<Mesh>();
  readonly silhouettes = new Map<Mesh, import("./silhouettes").Silhouette>();
  private apertures?: ApertureGL;
  stencil = false;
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
  private probeBlock?: UniformsGroup;

  programMaterial(source: Material) {
    return this.programVariants.get(source) ?? source;
  }

  restore() {
    this.terrainContact.roots.length = 0;
    this.terrainContact.target = undefined;
    this.weighted.clear();
    this.transmissive.clear();
    this.scattering.clear();
    this.edgeShadows.clear();
    this.silhouettes.clear();
    this.apertures?.reset();
    this.stencil = false;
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
        if (!item.baseline || item.baseline.version !== item.baseline.source.version)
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
    this.apertures?.dispose();
    this.apertures = undefined;
    this.indoorBlock?.dispose();
    this.indoorBlock = undefined;
    this.weatherBlock?.dispose();
    this.weatherBlock = undefined;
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
    sample: (handle: number, data: boolean, sampling?: Sampling) => Texture | undefined,
    inView: (mesh: Mesh) => boolean,
    device: ViewDevice,
    scene: Scene,
    shadowMaps: number,
    occlusion?: ViewOcclusion,
    bindSun?: () => BakedShadow,
    capture?: ViewSurfaceCapture,
    weather?: WeatherView,
    wboit = false,
    reflectionVolumes?: ReflectionProbes,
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
    for (const {
      root,
      plane,
      members,
      heightfield,
      silhouette,
      mark,
      layer,
      surface,
      grounds,
      edgeShadow,
      foliage,
      detailCoverage,
      casterMask,
    } of draws) {
      if (!root.visible) continue;
      capture?.roots.add(root);
      if (plane) {
        capture?.trackBindings(plane.material, plane.bindings);
        continue;
      }
      const cut = mark && focus?.coverage(root, mark);
      const xray = silhouette ?? members?.[0]?.draw.silhouette;
      const instances = root instanceof Mesh && root.geometry.hasAttribute("tkCoverage");
      const group = root instanceof Mesh ? crowds.get(root) : undefined;
      const palette = group && { texture: group.texture, vertex: group.vertex };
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
        !capture &&
        !foliage &&
        !detailCoverage &&
        !casterMask &&
        !occlusion &&
        !bindSun &&
        !edgeShadow &&
        !xray &&
        !particle &&
        !cut &&
        !instances &&
        !palette &&
        !indices.length &&
        !this.indoor.enabled &&
        !weather &&
        !this.probes.selection.enabled &&
        single &&
        !(wboit && single.transparent) &&
        !single.userData.deblock &&
        !single.userData.tkAssociateMap &&
        !(surface && "finish" in surface && surface.finish) &&
        !device.deblockInspection &&
        !(gpu && destinationMode.has(single)) &&
        !(single instanceof MeshStandardMaterial) &&
        !("isMeshStandardNodeMaterial" in single) &&
        !single.alphaHash &&
        !(single.alphaTest && (gpu || shadowMaps || single.vertexColors))
      )
        continue;
      let previousLit: boolean | undefined;
      let previousSlots: number | undefined;
      let previousRuns: DecalRun[] | undefined;
      root.traverseVisible((mesh) => {
        if (!(mesh instanceof Mesh)) return;
        if (edgeShadow && inView(mesh)) this.edgeShadows.add(mesh);
        if (xray && inView(mesh)) this.silhouettes.set(mesh, xray);
        if (cut?.stencil && inView(mesh)) this.stencil = true;
        const profile = foliage && foliageMeshes.get(mesh)?.profile;
        const plant = profile && this.plants.active(mesh, profile) ? profile : undefined;
        const heights = !!plant && mesh.geometry.hasAttribute("_takten_foliage");
        const variant = (source: Material) => {
          const binding =
            surface?.material === source
              ? surface
              : grounds?.find((ground) => ground.surface.material === source)?.surface;
          const program = binding && "program" in binding ? binding : undefined;
          const finishData = binding && "finish" in binding ? binding.finish : undefined;
          const finish: DetailView | undefined =
            finishData && source.visible
              ? {
                  ...finishData,
                  contact:
                    finishData.settings.w && this.terrainContact.roots.length && !heightfield
                      ? this.terrainContact
                      : undefined,
                  tier: device.shadingTier ?? ("high" as const),
                  sun: finishData.selfShadow ? lightingView(scene)?.sun : undefined,
                }
              : undefined;
          const detail = !source.transparent && detailCoverage;
          const caster =
            casterMask &&
            casterCoverage3D(casterMask.fade, source.transparent ? 0 : casterMask.detail);
          const lit =
            source instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in source;
          const shading = lit && !particle?.smoke ? device.shadingTier : undefined;
          const toon = binding?.toon;
          const strands = !!toon?.bands.z && mesh.geometry.hasAttribute("tangent");
          const profile = lit && surface?.material === source ? surface.scattering : undefined;
          const scattering =
            profile?.mode === "separable" &&
            (shading !== "high" ||
              source.transparent ||
              !source.depthWrite ||
              (source instanceof MeshPhysicalMaterial && source.transmission > 0) ||
              !device.caps?.().halfFloatTargets)
              ? { ...profile, mode: "thin" as const }
              : profile;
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
          const decalReceiver = !source.transparent && indices.length > 0 && inView(mesh);
          const project = decalReceiver && (lit || source instanceof MeshBasicMaterial);
          let selected: DecalRun[] | undefined;
          let probes: ProbeField | undefined;
          const reflect = lit && !particle && reflectionVolumes?.enabled && inView(mesh);
          let reflections: ReflectionBinding[] | undefined;
          let bindings = 0;
          if (project || wantsProbes || reflect || capture) {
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
              !!(surface && "flow" in surface && surface.flow),
              scattering,
              toon,
              finish,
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
            let maps = 0;
            if (selected) for (const run of selected) maps += run.normal ? 2 : 1;
            bindings = textures + maps + Number(maps > 0);
            const paired = samplers + maps;
            // A full sampler table can still accommodate an unfiltered probe texture.
            if (wantsProbes && device.remainingFragmentSlots(bindings + 1, paired) >= 0) {
              probes = this.probes.bind();
              bindings += Number(!!probes);
            }
            if (reflect) {
              // Each probe needs a cube sampler and one unfiltered SH texture.
              let limit = 2;
              while (
                limit &&
                device.remainingFragmentSlots(bindings + 2 * limit, paired + limit) < 0
              )
                limit--;
              if (limit) {
                const first = members?.[0];
                reflections = reflectionVolumes.receiver(
                  first?.mesh ?? mesh,
                  limit,
                  first?.matrix,
                  first?.draw.playback?.bounds,
                );
                bindings += 2 * (reflections?.length ?? 0);
              }
            }
          }
          const decisions =
            capture && decalReceiver ? decals.decisions(indices, selected, lit, images) : undefined;
          const mode = destinationMode.get(source);
          const transmissive = source instanceof MeshPhysicalMaterial && source.transmission > 0;
          const weighted = wboit && weightedMaterial(source) && inView(mesh);
          const builtin =
            source instanceof MeshBasicMaterial || source instanceof MeshStandardMaterial;
          const deblock =
            builtin && !program
              ? deblocking(source, device.shadingTier ?? "high", width, device.deblockInspection)
              : undefined;
          const mask =
            !gpu &&
            builtin &&
            !program &&
            !particle &&
            !instances &&
            (source.alphaHash || source.alphaTest > 0);
          const maskColor = mask && source.vertexColors;
          const maskShadow =
            shadowMaps > 0 &&
            mesh.castShadow &&
            builtin &&
            (source.alphaHash ||
              mask ||
              ((gpu || source.vertexColors) && (instances || source.alphaTest > 0)));
          const indoor = lit && this.indoor.enabled ? this.indoor.table : undefined;
          const weatherMask = binding?.weatherMask ?? 1;
          const climate =
            lit && !source.transparent && !particle && weatherMask > 0 ? weather : undefined;
          // The same model slot can span primitives with different UV sets.
          const light = surface?.material === source && surface.handles[lightMapInput];
          const secondaryLight =
            light && mesh.geometry.hasAttribute("uv1")
              ? sample(
                  light,
                  false,
                  surface.sampling ? { ...surface.sampling, channel: 1 } : defaultLightSampling,
                )
              : undefined;
          const baseline =
            !toon &&
            !finish &&
            !scattering &&
            !transmissive &&
            !weighted &&
            !secondaryLight &&
            !plant &&
            !detail &&
            !caster &&
            !indoor &&
            !climate &&
            !probes &&
            !reflections &&
            !baked &&
            !lighting &&
            !particle &&
            !cut &&
            !instances &&
            !palette &&
            !deblock &&
            !source.userData.tkAssociateMap &&
            !maskColor &&
            !maskShadow &&
            !(gpu && source.alphaTest > 0) &&
            !selected?.length &&
            !(gpu && mode !== undefined);
          if (baseline && !shading) {
            capture?.trackBindings(source, bindings);
            if (decisions) capture?.bind(mesh, source, decisions);
            if (wantsProbes) this.probes.capture?.skipProbeMaterial(source);
            return source;
          }
          const particleSun = particle?.smoke ? lightingView(scene)?.sun : undefined;
          let key = [
            source.id,
            source.version,
            toon?.ramp?.id,
            strands,
            finish?.sun?.id,
            !!finish?.contact,
            finish?.tier,
            finish &&
              Object.values(finish.images)
                .map((image) => image?.id)
                .join(","),
            scattering?.mode,
            scattering?.color.getHex(),
            scattering?.radius,
            scattering?.map?.id,
            weighted,
            secondaryLight?.id,
            !!deblock,
            shading,
            plant?.key,
            plant && this.plants.field().id,
            heights,
            detail && mesh.id,
            caster && mesh.id,
            !!indoor,
            climate && !!climate.table,
            !!probes,
            reflections?.[0]?.index,
            reflections?.[1]?.index,
            baked?.light.id,
            lighting?.contact?.light.id,
            !!lighting?.aoStrength,
            instances,
            palette?.texture.id,
            maskShadow,
            particle?.centerline,
            particleSun?.id,
            cut && JSON.stringify(mark),
            cut?.stencil,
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
              toon,
              finish,
              scattering: scattering && { ...scattering, value: null },
              weighted,
              deblock,
              shading,
              foliage: plant && this.plants.bind(plant, heights),
              detail: detail ? new Vector3(detail, 0, 0) : undefined,
              caster: caster ? new Vector3(caster, 0, 0) : undefined,
              indoor,
              weather: climate && { ...climate, mask: weatherMask },
              probes,
              reflections,
              baked,
              lighting,
              particle,
              particleSun,
              particleFlow: surface && "flow" in surface ? surface.flow : undefined,
              mode,
              instances,
              palette,
              maskShadow,
              cut: cut && {
                stencil: cut.stencil,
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
            if (inputs.cut?.stencil) stencilReceiver(material);
            if (secondaryLight && "lightMap" in material) material.lightMap = secondaryLight;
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
              if (palette) installCrowdGL(material, palette);
              if (plant || detail) installLandscapeGL(material, inputs);
              if (particle)
                installParticleGL(material, particle, scene, inputs.particleFlow, deblock);
              if (inputs.cut) {
                installCut(material, inputs.cut, true);
                if (inputs.cut.stencil)
                  (this.apertures ??= new ApertureGL()).install(material, inputs.cut);
              }
              if (indoor) {
                this.indoorBlock ??= indoorBlockGL(indoor);
                installIndoorGL(material, this.indoorBlock, !!inputs.weather);
              }
              if (inputs.weather) {
                const group =
                  inputs.weather.table &&
                  (this.weatherBlock ??= weatherBlockGL(inputs.weather.table));
                installWeatherGL(material, inputs.weather, indoor && this.indoorBlock, group);
              }
              if (inputs.decals) installDecals(material, inputs.decals, lit);
              if (lighting) installVisibilityGL(material, inputs);
              if (inputs.scattering) installScatteringGL(material, inputs.scattering);
              if (toon) installToonGL(material, toon, strands);
              if (baked) installBakedShadowGL(material, baked, scene);
              if (finish) installDetailGL(material, finish, scene, deblock);
              if (!particle?.flipbook && !remapsPaint(finish)) installMapGL(material, deblock);
              if (reflections) installReflectionsGL(material, reflections);
              if (probes) {
                this.probeBlock ??= probeBlockGL(probes);
                installProbesGL(material, this.probeBlock, probes, low!);
              }
              if (shading) installShadingGL(material, shading);
              if (transmissive && material instanceof MeshPhysicalMaterial)
                installTransmissionGL(material);
              if (weighted) installWeightedGL(material);
            }
            const release = () => {
              source.removeEventListener("dispose", release);
              palette?.texture.removeEventListener("dispose", release);
              material.dispose();
              item?.depth?.dispose();
              item?.distance?.dispose();
              this.variants.delete(key);
            };
            source.addEventListener("dispose", release);
            palette?.texture.addEventListener("dispose", release);
            // Keep one plain lighting variant warm while another effect temporarily owns the draw.
            item = { material, inputs, residual: low, used: true, release };
            if (baseline) item.baseline = { source, version: source.version };
            if (plant || detail || caster) landscapeSamples.set(material, inputs);
            if (
              !gpu &&
              (plant ||
                detail ||
                caster ||
                maskShadow ||
                palette ||
                instances ||
                (inputs.cut && mark?.shadow === "match"))
            ) {
              item.depth = new MeshDepthMaterial();
              item.distance = new MeshDistanceMaterial();
              for (const shadow of [item.depth, item.distance]) {
                shadow.alphaHash = source.alphaHash;
                if (source.vertexColors) installVertexAlpha(shadow);
                if (mask) installMaskGL(shadow);
                if (instances) installCoverage(shadow);
                if (palette) installCrowdGL(shadow, palette);
                if (plant || detail || caster) installLandscapeGL(shadow, inputs, true);
                if (inputs.cut && mark?.shadow === "match") installCut(shadow, inputs.cut);
              }
            }
            this.variants.set(key, item);
          }
          item.used = true;
          if (weighted && source.visible) this.weighted.add(item.material);
          if (item.inputs.scattering?.mode === "separable" && source.visible && inView(mesh))
            this.scattering.set(item.material, item.inputs.scattering);
          if (transmissive && source.visible && inView(mesh)) this.transmissive.add(item.material);
          if (residual) item.residual!.copy(residual);
          if (detail) item.inputs.detail!.x = detail;
          if (caster) item.inputs.caster!.x = caster;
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
          const projectionInputs = item.inputs.decals;
          if (projectionInputs && selected) {
            projectionInputs.table = decals.texture!;
            projectionInputs.runs = selected;
          }
          // Layout and map changes advance source.version and select a new
          // variant. Only the per-draw parameters below change in place.
          if (deblock) item.inputs.deblock!.inspection.copy(deblock.inspection);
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
              to.aoMapIntensity = from.aoMapIntensity;
              to.lightMapIntensity = from.lightMapIntensity;
            }
          }
          if (program) {
            this.programVariants.set(source, item.material);
            surfaceBindings.set(item.material, program);
            const shadow = shadowPrograms.get(source);
            if (shadow) shadowPrograms.set(item.material, shadow);
          }
          capture?.trackBindings(item.material, bindings);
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

export function installCoverage(material: Material) {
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
