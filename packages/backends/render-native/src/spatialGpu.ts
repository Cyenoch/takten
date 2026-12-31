import type { ModelPart3D } from "@takten/assets";
import type { OutlineStyle3D, Surface3D, ToneMapping3D } from "@takten/graphics3d";
import { linearColorChannels3D as colorChannel } from "@takten/graphics3d";
import { probeResidual } from "@takten/graphics3d/probe-bindings";
import { detCos, detSin, type Affine3D } from "@takten/math";
import type { NativeHostBindings, NativeHostPtr } from "@takten/platform/native";
import {
  BlendMode,
  blendModes,
  type BlendName,
  type LightClusters,
  projectionSpan3D,
  spatialExposure,
  spotConeLimit,
  surfaceHandle,
  type ShaderDef,
  type SpatialAAPolicy,
  type SpatialMaterialValues,
  type SurfaceProgram,
  type View3D,
} from "@takten/render";
import {
  CAST_SUN,
  CMD_KIND_BEGIN_SPATIAL,
  CMD_KIND_DRAW_SPATIAL,
  CMD_KIND_END_SPATIAL,
  CMD_KIND_LOCAL_SHADOWS,
  CMD_KIND_SPATIAL_PROBES,
  SHADOW_ONLY,
  type NativeBatchBuffer,
} from "./batch";
import { spatialWgsl } from "./spatial.wgsl";
import { buildCustomFragmentGlsl } from "./customShader";
import type { NativePostSettings } from "./spatialPost";
import { postPrograms, preparePostPrograms } from "./spatialPost.wgsl";
import type { LocalShadows } from "./spatialShadows";

/** Pass the modes used by a published surface to compile just those pipelines.
 * A standalone program enables every valid mode for dynamic material bindings. */
export type NativeSurfaceProgram =
  | SurfaceProgram
  | {
      readonly shader: SurfaceProgram;
      readonly modes: readonly ("opaque" | BlendName)[];
    };

export interface SpatialMeshData {
  // Little-endian CCW triangles. 36 B: f32x3 position, f32x3 normal, f32x2 uv,
  // unorm8x4 linear RGBA (white by default). If skinned append uint16x4 joints,
  // unorm16x4 weights (52 B total). UV origin top left, as in glTF.
  readonly vertices: Uint8Array;
  readonly indices: Uint32Array;
  readonly skinned?: boolean;
  // Optional attributes follow the base and skin data in layout-bit order.
  readonly extendedUv?: boolean;
  // Terrain LOD: six f32s, position delta then normal delta.
  readonly morph?: boolean;
  /** One f32 per vertex for plants with independent roots in a combined mesh. */
  readonly foliageHeight?: boolean;
  /** Extra f32 for vertex opacity with more than eight bits of precision. */
  readonly floatAlpha?: boolean;
}

export interface SpatialSampling {
  readonly linear: boolean;
  /** Packed RGBA8 levels from largest to smallest, including level zero. */
  readonly mipLevels?: number;
  readonly wrapU: "clamp" | "repeat" | "mirror";
  readonly wrapV: "clamp" | "repeat" | "mirror";
}

export interface SpatialCutaway {
  readonly x: number;
  readonly y: number;
  readonly depth: number;
  readonly radius: number;
  readonly feather: number;
  readonly amount: number;
  readonly clip: boolean;
  readonly shadow: boolean;
}

export interface SpatialMaterial {
  /** Submitted sprites or mesh particles, or one continuous trail. */
  readonly particleCount?: number;
  readonly decals?: { readonly first: number; readonly count: number };
  readonly foliage?: number;
  readonly morph?: number;
  readonly cutaway?: SpatialCutaway;
  readonly program?: SpatialMaterialValues & { readonly shader: SurfaceProgram };
  // All colors 0xRRGGBB sRGB. Textures are host texIds, 0 = absent.
  readonly kind?: typeof Surface3D.schema.kind.defaultValue;
  readonly color?: number;
  readonly texture?: number;
  /** Set for shared 2D textures whose stored sRGB bytes already include alpha. */
  readonly texturePremultiplied?: boolean;
  readonly softDepthRange?: number;
  readonly normalMap?: number;
  readonly normalScale?: number;
  readonly normalScaleY?: number;
  readonly occlusionMap?: number;
  readonly occlusionStrength?: number;
  readonly emissive?: number;
  readonly emissiveIntensity?: number;
  readonly emissiveMap?: number;
  readonly metallicRoughnessMap?: number;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly clearcoat?: number;
  readonly clearcoatRoughness?: number;
  readonly opacity?: number;
  readonly alphaMode?: "opaque" | "mask" | "blend" | "hash";
  readonly alphaCutoff?: number;
  readonly side?: "front" | "back" | "double";
  readonly blend?: number;
  readonly sourceAlpha?: "straight" | "premultiplied";
  readonly uvScaleX?: number;
  readonly uvScaleY?: number;
  readonly uvOffsetX?: number;
  readonly uvOffsetY?: number;
  readonly sheet?: { cols: number; rows: number; frame: number; blend: boolean };
  readonly wrapU?: "clamp" | "repeat" | "mirror";
  readonly wrapV?: "clamp" | "repeat" | "mirror";
}

/** A program can affect coverage through either alpha testing or an explicit discard. */
export function constantShadowCoverage(material: SpatialMaterial): boolean {
  return (
    material.program?.shader.spatial.discards === false &&
    material.alphaMode !== "hash" &&
    (material.alphaMode !== "mask" || material.alphaCutoff === 0)
  );
}

export interface SpatialLight {
  readonly pose: Readonly<Affine3D>;
  readonly kind: "ambient" | "directional" | "point" | "spot" | "hemisphere";
  readonly intensity: number;
  readonly color: number;
  readonly groundColor?: number;
  readonly range?: number;
  readonly angle?: number;
  readonly penumbra?: number;
  readonly castShadow?: boolean;
  readonly shadowSize?: number;
  readonly shadowNear?: number;
  readonly shadowFar?: number;
  readonly shadowBias?: number;
  readonly shadowNormalBias?: number;
}
const environmentCurves = { linear: 0, aces: 1, neutral: 2, agx: 3 } as const;

export interface SpatialLighting {
  readonly lights: readonly SpatialLight[];
  readonly firstLocal?: number;
  readonly clusters?: LightClusters;
  readonly localShadows?: LocalShadows;
  indoor?: Float32Array;
  weather?: Float32Array;
  decals?: { header: number };
  probes?: { readonly handle: number; readonly rows: Float32Array };
  readonly bakedShadow?: {
    readonly index: number;
    readonly image: number;
    readonly texelSize: number;
    readonly heightUnit: number;
  };
  readonly fog?: {
    readonly mode: "distance" | "height" | "combined";
    readonly color: number;
    readonly density: number;
    readonly start: number;
    readonly baseY: number;
    readonly falloff: number;
  };
  readonly sky?: { readonly image: number; readonly yaw: number; readonly intensity: number };
  readonly environment?: {
    readonly image: number;
    readonly intensity: number;
    readonly exposure: number;
    readonly toneMapping: ToneMapping3D;
    readonly shadows: boolean;
  };
  readonly shadowResolution?: number; // 0 disables, 1024 by default
}

export function color(out: Float32Array, offset: number, rgb: number, a: number): void {
  out[offset] = colorChannel[(rgb >>> 16) & 255]!;
  out[offset + 1] = colorChannel[(rgb >>> 8) & 255]!;
  out[offset + 2] = colorChannel[rgb & 255]!;
  out[offset + 3] = a;
}

function row(out: Float32Array, at: number, x: number, y: number, z: number, w: number): void {
  out[at] = x;
  out[at + 1] = y;
  out[at + 2] = z;
  out[at + 3] = w;
}

function writeLight(out: Float32Array, at: number, light: SpatialLight): void {
  const p = light.pose;
  const kind = light.kind;
  color(out, at, light.color, light.intensity);
  const id =
    kind === "ambient"
      ? 0
      : kind === "hemisphere"
        ? 1
        : kind === "directional"
          ? 2
          : kind === "point"
            ? 3
            : 4;
  row(out, at + 4, p.m03, p.m13, p.m23, id);
  if (kind === "hemisphere") {
    row(out, at + 8, p.m01, p.m11, p.m21, 0);
    color(out, at + 12, light.groundColor ?? 0, 0);
  } else {
    row(out, at + 8, p.m02, p.m12, p.m22, light.range ?? 0);
    if (kind !== "spot") {
      out.fill(0, at + 12, at + 16);
      return;
    }
    const angle = light.angle ?? Math.PI / 3;
    row(
      out,
      at + 12,
      spotConeLimit(angle),
      spotConeLimit(angle * (1 - (light.penumbra ?? 0))),
      0,
      0,
    );
  }
}

function writeShadow(
  out: Float32Array,
  at: number,
  light: SpatialLight,
  index: number,
  resolution: number,
  distance: number,
): void {
  const p = light.pose;
  const size = light.shadowSize ?? 40;
  const texel = size / resolution;
  const right = p.m00 * p.m03 + p.m10 * p.m13 + p.m20 * p.m23;
  const up = p.m01 * p.m03 + p.m11 * p.m13 + p.m21 * p.m23;
  row(out, at, p.m00, p.m10, p.m20, -Math.round(right / texel) * texel);
  row(out, at + 4, p.m01, p.m11, p.m21, -Math.round(up / texel) * texel);
  row(out, at + 8, -p.m02, -p.m12, -p.m22, p.m02 * p.m03 + p.m12 * p.m13 + p.m22 * p.m23);
  row(out, at + 12, 2 / size, light.shadowNear ?? 0.1, light.shadowFar ?? 120, distance);
  row(out, at + 16, light.shadowBias ?? 0, light.shadowNormalBias ?? 0, index, resolution);
}

interface OutlineSpan {
  readonly style: OutlineStyle3D;
  readonly presentation: boolean;
  readonly command: number;
  readonly instance: number;
  readonly start: number;
  readonly count: number;
}

// Sort the small selection independently of the color batches. A higher palette
// index wins a tie, including on coplanar geometry with reversed GreaterEqual depth.
function writeOutlines(batch: NativeBatchBuffer, spans: OutlineSpan[]) {
  spans.sort(
    (a, b) =>
      a.style.priority - b.style.priority ||
      Number(b.presentation) - Number(a.presentation) ||
      b.style.owner - a.style.owner ||
      a.command - b.command ||
      a.start - b.start,
  );
  let styles = 0;
  let width = 0;
  let previous: OutlineSpan | undefined;
  for (const span of spans) {
    if (span.style !== previous?.style) {
      styles++;
      width = Math.max(width, span.style.widthPixels);
    }
    previous = span;
  }
  // Writing these rows after the last color instance keeps its range contiguous.
  const start = batch.reserveFrameData(styles * 8 + spans.length * 4, 4);
  let at = start + styles * 8;
  const { uboData: out, uboWords: words } = batch;
  let rank = 0;
  previous = undefined;
  for (const span of spans) {
    const { style, instance, count } = span;
    if (style !== previous?.style) {
      const entry = start + rank * 8;
      color(out, entry, style.color, style.widthPixels);
      row(out, entry + 4, style.opacity, style.occludedOpacity, 0, 0);
      rank++;
    }
    words[at] = instance;
    words[at + 1] = rank;
    words[at + 2] = span.start;
    words[at + 3] = count;
    at += 4;
    const grouped =
      previous?.command === span.command &&
      previous.start === span.start &&
      previous.count === count;
    batch.countSpatial(grouped ? 0 : 1, count);
    previous = span;
  }
  // The destination pass also performs the last unit jump.
  const jumps = 31 - Math.clz32(Math.ceil(width));
  batch.countSpatial(jumps, jumps * 3);
  batch.spatialCommand(CMD_KIND_END_SPATIAL, start / 4, styles, spans.length, 1 << jumps);
  spans.length = 0;
}

interface Mesh {
  readonly layout: number;
  readonly indexCount: number;
}

interface ResidentMesh extends Mesh {
  readonly vertices: { readonly bytes: number; owners: number };
}

interface Program {
  readonly id: number;
  readonly reads: number;
  readonly modes: number;
  readonly uniforms: readonly string[];
}

function wrap(mode: SpatialMaterial["wrapU"]): number {
  return mode === "repeat" ? 1 : mode === "mirror" ? 2 : 0;
}

// Bit 0 writes depth. Subsequent bits follow the public BlendMode order.
const ALL_MODES = (1 << (Object.keys(blendModes).length + 1)) - 1;

function modeMask(entry: NativeSurfaceProgram, reads: number): number {
  if (!("shader" in entry)) return reads ? ALL_MODES & ~1 : ALL_MODES;
  let mask = 0;
  for (const mode of entry.modes) {
    if (mode === "opaque") mask |= 1;
    else if (Object.hasOwn(blendModes, mode)) mask |= 1 << (blendModes[mode] + 1);
    else throw new Error(`[render-native] ${entry.shader.sourceFile}: unknown blend mode ${mode}`);
  }
  if (!mask || (reads && mask & 1)) {
    throw new Error(
      `[render-native] ${entry.shader.sourceFile}: invalid surface modes [${entry.modes}]`,
    );
  }
  return mask;
}

const encoder = new TextEncoder();
const MATERIAL_FLOATS = 48;
const LIGHT_FLOATS = 16;
const INSTANCE_FLOATS = 16;
const VIEW_FLOATS = 64;
const STREAM_MESH = 0x80000000;

/** Each shadow pass binds a complete, aligned SpatialView. The light shader
 * reads its final four projection rows directly from the same storage. */
function writeLocalShadows(batch: NativeBatchBuffer, camera: number, local: LocalShadows) {
  const descriptors = batch.reserveFrameData(4 * local.projections.length, 4);
  const first = batch.reserveFrameData(VIEW_FLOATS * local.faceCount);
  const { uboData: out, uboWords: words } = batch;
  let descriptor = descriptors;
  let at = first;
  for (const { light, lightIndex, views, cotangent, first: face } of local.projections) {
    const point = light.kind === "point";
    const layer = point ? face : face - local.pointFaces;
    const pointer = descriptor / 4;
    out[camera + VIEW_FLOATS + lightIndex * LIGHT_FLOATS + 14] =
      light.occlusion === "required" ? -pointer : pointer;
    row(out, descriptor, (at + 44) / 4, layer, light.shadowBias ?? 0, light.shadowNormalBias ?? 0);
    descriptor += 4;
    for (let i = 0; i < views.length; i++) {
      const p = views[i]!.view.pose;
      words.copyWithin(at, camera, camera + 44);
      row(out, at + 44, p.m00, p.m10, p.m20, -(p.m00 * p.m03 + p.m10 * p.m13 + p.m20 * p.m23));
      row(out, at + 48, p.m01, p.m11, p.m21, -(p.m01 * p.m03 + p.m11 * p.m13 + p.m21 * p.m23));
      row(out, at + 52, -p.m02, -p.m12, -p.m22, p.m02 * p.m03 + p.m12 * p.m13 + p.m22 * p.m23);
      row(out, at + 56, cotangent, light.shadowNear!, light.range!, 0);
      words[at + 60] = light.entity;
      words[at + 61] = light.domain;
      words[at + 62] = point ? i : 6;
      words[at + 63] = light.layer;
      at += VIEW_FLOATS;
    }
  }
  batch.spatialCommand(
    CMD_KIND_LOCAL_SHADOWS,
    first * 4,
    local.faceCount | (local.forceFull ? 0x80000000 : 0),
    local.pointFaces | (local.pointSize << 16),
    local.camera,
    local.generation,
  );
}

type SpatialBindings = Pick<
  NativeHostBindings,
  | "lastError"
  | "prepareSpatial"
  | "prepareSpatialPost"
  | "uploadSpatialMesh"
  | "uploadSpatialIndices"
  | "destroySpatialMesh"
  | "uploadTexture"
  | "destroyTexture"
  | "disposeSpatial"
  | "uploadSpatialProbes"
  | "destroySpatialProbes"
>;

export class NativeSpatialGpu {
  private readonly outlines: OutlineSpan[] = [];
  private readonly meshes = new Map<number, ResidentMesh>();
  private readonly streams = new Map<number, Mesh>();
  private readonly textures = new Map<number, { wrap: number; bytes: number }>();
  private readonly programs = new Map<SurfaceProgram, Program>();
  private readonly pipelines = new Map<number, Program>();
  private postShaders = new WeakMap<ShaderDef, number>();
  private readonly postSources = new Map<string, number>();
  private nextMesh = 1;
  // The low half is allocated by the shared 2D texture loader.
  private nextTexture = 0x80000000;
  private prepared = false;
  private batch?: NativeBatchBuffer;
  private nextProbes = 1;
  private viewFlags = 0;
  private weather = 0;
  private eye!: Readonly<Affine3D>;
  private useOrigins = false;
  private probeLow?: number;
  private originNext = 0;
  private originEnd = 0;
  private lastMaterial?: SpatialMaterial;
  private lastMesh = 0;
  private lastFlags = 0;
  private lastCommand = -1;
  private instanceEnd = 0;
  private materialOffset = 0;
  geometryBytes = 0;
  textureBytes = 0;
  uploadedBytes = 0;

  get programsCompiled() {
    return this.pipelines.size + this.postSources.size + Number(this.prepared);
  }

  constructor(
    private readonly bindings: SpatialBindings,
    private readonly hostPtr: NativeHostPtr,
    readonly aa: SpatialAAPolicy = "off",
  ) {}

  private check(code: number, action: string): void {
    if (code === 0) return;
    const bytes = new Uint8Array(8192);
    const length = this.bindings.lastError(this.hostPtr, bytes);
    throw new Error(
      `[render-native] ${action} failed (${code}): ${new TextDecoder().decode(bytes.subarray(0, length))}`,
    );
  }

  private preparePost(id: number, name: string, source: string, tables?: Uint8Array) {
    const prepare = this.bindings.prepareSpatialPost;
    if (!prepare) throw new Error("[render-native] missing spatial camera pass binding");
    this.check(
      prepare(this.hostPtr, id, encoder.encode(source), tables),
      "prepare spatial " + name,
    );
    if (tables) {
      this.textureBytes += tables.byteLength;
      this.uploadedBytes += tables.byteLength;
    }
  }

  postShader(def: ShaderDef): number {
    const cached = this.postShaders.get(def);
    if (cached !== undefined) return cached;
    const source = buildCustomFragmentGlsl(def);
    let id = this.postSources.get(source);
    if (id === undefined) {
      id = 16 + this.postSources.size;
      this.preparePost(id, def.name, source);
      this.postSources.set(source, id);
    }
    this.postShaders.set(def, id);
    return id;
  }

  prepare(programs: readonly NativeSurfaceProgram[] = []): void {
    const { prepareSpatial, uploadSpatialMesh, destroySpatialMesh, disposeSpatial } = this.bindings;
    if (!prepareSpatial || !uploadSpatialMesh || !destroySpatialMesh || !disposeSpatial)
      throw new Error("[render-native] native host is missing spatial GPU bindings");
    if (!this.prepared) {
      this.check(
        prepareSpatial(this.hostPtr, 0, encoder.encode(spatialWgsl()), ALL_MODES),
        "prepare spatial pipelines",
      );
      this.prepared = true;
      try {
        preparePostPrograms(this.aa, (name, source, tables) =>
          this.preparePost(postPrograms[name], name, source, tables),
        );
      } catch (error) {
        this.dispose();
        throw error;
      }
    }
    for (const entry of programs) {
      const shader = "shader" in entry ? entry.shader : entry;
      const known = this.programs.get(shader);
      if (known && !("shader" in entry)) continue;
      const id = known?.id ?? surfaceHandle(shader);
      const previous = known ?? this.pipelines.get(id);
      const reads = (shader.spatial.color ? 32 : 0) | (shader.spatial.depth ? 64 : 0);
      const modes = previous && !("shader" in entry) ? previous.modes : modeMask(entry, reads);
      if (previous) {
        if ((previous.modes & modes) !== modes) {
          throw new Error(
            `[render-native] ${shader.sourceFile}: declare all modes together at startup`,
          );
        }
        this.programs.set(shader, previous);
        continue;
      }
      this.check(
        prepareSpatial(this.hostPtr, id, encoder.encode(spatialWgsl(shader)), modes),
        "prepare " + shader.sourceFile,
      );
      const program = { id, reads, modes, uniforms: Object.keys(shader.uniforms) };
      this.programs.set(shader, program);
      this.pipelines.set(id, program);
    }
  }

  uploadMesh(data: SpatialMeshData): number {
    if (!this.prepared)
      throw new Error("[render-native] prepare spatial pipelines before uploading meshes");
    const id = this.nextMesh++;
    const layout =
      (data.skinned ? 1 : 0) |
      (data.extendedUv ? 2 : 0) |
      (data.morph ? 4 : 0) |
      (data.foliageHeight ? 8 : 0) |
      (data.floatAlpha ? 16 : 0);
    this.check(
      this.bindings.uploadSpatialMesh!(this.hostPtr, id, data.vertices, data.indices, layout),
      "upload mesh " + id,
    );
    const bytes = data.vertices.byteLength + data.indices.byteLength;
    this.meshes.set(id, {
      layout,
      indexCount: data.indices.length,
      vertices: { bytes: data.vertices.byteLength, owners: 1 },
    });
    this.geometryBytes += bytes;
    this.uploadedBytes += bytes;
    return id;
  }

  /** Another immutable index set on an existing vertex allocation. */
  uploadIndices(source: number, indices: Uint32Array): number {
    const mesh = this.meshes.get(source);
    if (!mesh) throw new Error("[render-native] unknown mesh " + source);
    const upload = this.bindings.uploadSpatialIndices;
    if (!upload) throw new Error("[render-native] native host is missing spatial index uploads");
    const id = this.nextMesh++;
    this.check(upload(this.hostPtr, id, source, indices), "upload indices " + id);
    mesh.vertices.owners++;
    this.meshes.set(id, { ...mesh, indexCount: indices.length });
    this.geometryBytes += indices.byteLength;
    this.uploadedBytes += indices.byteLength;
    return id;
  }

  /** Vertex and index bytes live in the frame upload. The handle is local to this view. */
  dynamic(vertices: Uint8Array, indices: Uint32Array): number {
    const batch = this.batch;
    if (!batch) throw new Error("[render-native] dynamic geometry outside a spatial view");
    if (!vertices.length || vertices.length % 36 || !indices.length || indices.length % 3)
      throw new Error(
        "[render-native] dynamic meshes require 36-byte vertices and indexed triangles",
      );
    // Align to a whole vertex so draw_indexed can apply base_vertex without
    // another shader variant or a second copy to rebase all the indices.
    const vertexWords = vertices.byteLength / 4;
    if (this.useOrigins) this.lastMaterial = undefined;
    const start = batch.reserveFrameData(vertexWords + 2 + indices.length, 9);
    const header = start + vertexWords;
    batch.uboBytes.set(vertices, start * 4);
    batch.uboWords[header] = start / 9;
    batch.uboWords[header + 1] = indices.length;
    batch.uboWords.set(indices, header + 2);
    const id = STREAM_MESH + header;
    this.streams.set(id, { layout: 0, indexCount: indices.length });
    return id;
  }

  destroyMesh(id: number): void {
    const mesh = this.meshes.get(id);
    if (!mesh) return;
    this.meshes.delete(id);
    this.geometryBytes -= mesh.indexCount * Uint32Array.BYTES_PER_ELEMENT;
    if (--mesh.vertices.owners === 0) this.geometryBytes -= mesh.vertices.bytes;
    this.bindings.destroySpatialMesh!(this.hostPtr, id);
  }

  uploadTexture(
    rgba: Uint8Array,
    width: number,
    height: number,
    sampling?: SpatialSampling,
  ): number {
    const texId = this.nextTexture++;
    const linear = sampling?.linear ?? true;
    const mipLevels = sampling?.mipLevels ?? 1;
    this.check(
      this.bindings.uploadTexture(this.hostPtr, texId, rgba, width, height, linear, {
        kind: "model",
        mipLevels,
      }),
      "upload model texture " + texId,
    );
    this.textures.set(texId, {
      wrap: wrap(sampling?.wrapU ?? "repeat") | (wrap(sampling?.wrapV ?? "repeat") << 2),
      bytes: rgba.byteLength,
    });
    this.textureBytes += rgba.byteLength;
    this.uploadedBytes += rgba.byteLength;
    return texId;
  }

  destroyTexture(texId: number): void {
    const entry = this.textures.get(texId);
    if (!entry) return;
    this.textures.delete(texId);
    this.textureBytes -= entry.bytes;
    this.bindings.destroyTexture(this.hostPtr, texId);
  }

  uploadProbes(rows: Float32Array) {
    if (!this.bindings.uploadSpatialProbes || !this.bindings.destroySpatialProbes)
      throw new Error("[render-native] native host is missing probe storage bindings");
    const id = this.nextProbes++;
    this.check(
      this.bindings.uploadSpatialProbes(this.hostPtr, id, rows),
      "upload probe buffer " + id,
    );
    this.uploadedBytes += rows.byteLength;
    return id;
  }

  destroyProbes(handle: number) {
    this.bindings.destroySpatialProbes!(this.hostPtr, handle);
  }

  beginView(
    batch: NativeBatchBuffer,
    view: View3D,
    lighting: SpatialLighting,
    x: number,
    y: number,
    width: number,
    height: number,
    clearAlpha = 1,
    post?: NativePostSettings,
  ): number {
    if (!this.prepared || this.batch) throw new Error("[render-native] invalid spatial view start");
    this.weather = 0;
    const { lights, fog, sky, environment, clusters, localShadows, indoor, probes } = lighting;
    const mapping = environment?.toneMapping ?? "linear";
    const lightFloats = lights.length * LIGHT_FLOATS;
    const header = VIEW_FLOATS + lightFloats + (post ? 8 : 0);
    const masks = (clusters?.words ?? 0) * 168;
    const extra =
      clusters || indoor || probes || lighting.decals
        ? 8 + masks + (indoor?.length ?? 0) + (probes?.rows.length ?? 0)
        : 0;
    const at = batch.reserveFrameData(header + extra);
    const settings = post?.block ? batch.reserveFrameData(VIEW_FLOATS) : 0;
    const out = batch.uboData;
    const words = batch.uboWords;
    const { pose: p, projection, range } = view;
    const span = projectionSpan3D(projection, 1) / 2;
    row(out, at, p.m00, p.m10, p.m20, range?.horizonStart ?? 0);
    row(out, at + 4, p.m01, p.m11, p.m21, range?.horizonEnd ?? 0);
    row(out, at + 8, p.m02, p.m12, p.m22, range?.shadowStrength ?? 1);
    row(out, at + 12, p.m03, p.m13, p.m23, projection.kind === "perspective" ? 1 : 0);
    row(
      out,
      at + 16,
      (span * view.viewport.width) / view.viewport.height,
      span,
      projection.near,
      projection.far,
    );
    color(out, at + 20, view.clearColor, clearAlpha);
    color(out, at + 24, fog?.color ?? 0, range?.shadowFadeStart ?? 0);
    row(
      out,
      at + 28,
      fog?.density ?? 0,
      fog?.mode === "height" ? 0 : (fog?.start ?? 0),
      fog?.baseY ?? 0,
      fog?.mode === "distance" ? 0 : (fog?.falloff ?? 0),
    );
    const yaw = sky?.yaw ?? 0;
    row(out, at + 32, detCos(yaw), detSin(yaw), sky?.image ? sky.intensity : -1, 0);
    words[at + 35] = sky?.image ?? 0;
    row(
      out,
      at + 36,
      environment?.image ? environment.intensity : 0,
      environment?.exposure ?? 1,
      environmentCurves[mapping],
      0,
    );
    words[at + 39] = environment?.image ?? 0;
    out[at + 40] = width;
    out[at + 41] = height;
    words[at + 42] = (at + VIEW_FLOATS) / 4;
    this.viewFlags = at + 43;
    words[this.viewFlags] = lights.length | (post ? 0x40000000 : 0) | (extra ? 0x20000000 : 0);
    if (extra) {
      const meta = at + header;
      const rooms = meta + 8 + masks;
      const volumes = rooms + (indoor?.length ?? 0);
      row(
        out,
        meta,
        lighting.firstLocal ?? 0,
        clusters?.words ?? 0,
        clusters?.depthScale ?? 0,
        clusters?.depthBias ?? 0,
      );
      row(out, meta + 4, indoor ? rooms / 4 : 0, probes ? volumes / 4 : 0, 0, 0);
      if (lighting.decals) lighting.decals.header = meta + 6;
      if (clusters) {
        for (let i = 0; i < masks; i++) words[meta + 8 + i] = clusters.masks[i]!;
      }
      if (indoor) out.set(indoor, rooms);
      if (probes) out.set(probes.rows, volumes);
    }
    if (post) {
      const grade = post.grade;
      const start = at + VIEW_FLOATS + lightFloats;
      const exposure = spatialExposure(
        view,
        grade,
        environment?.exposure ?? 1,
        mapping !== "linear",
      );
      row(out, start, exposure, grade?.contrast ?? 1, grade?.saturation ?? 1, grade?.tonemap ?? 0);
      color(out, start + 4, grade?.tint ?? 0xffffff, 0);
      if (post.block) {
        words.set(post.block, settings);
        words[start + 7] = settings / 4;
        words[settings + 22] = start / 4;
        words[settings + 23] = settings / 4;
      }
    }
    out.fill(0, at + 44, at + VIEW_FLOATS);
    let sun = false;
    const resolution = environment?.shadows === false ? 0 : (lighting.shadowResolution ?? 1024);
    const baked = environment?.shadows === false ? undefined : lighting.bakedShadow;
    for (let i = 0; i < lights.length; i++) {
      const light = lights[i]!;
      const start = at + VIEW_FLOATS + LIGHT_FLOATS * i;
      writeLight(out, start, light);
      if (baked?.image && baked.index === i) {
        // The last light row is free for directional lights. Keep the camera at 256 bytes.
        out[start + 12] = baked.texelSize;
        out[start + 13] = baked.heightUnit;
        words[start + 15] = baked.image;
      }
      if (!sun && resolution > 0 && light.kind === "directional" && light.castShadow) {
        writeShadow(out, at + 44, light, i, resolution, range?.shadowDistance ?? 0);
        sun = true;
      }
    }
    if (lighting.weather) {
      const start = batch.reserveFrameData(lighting.weather.length, 4);
      batch.uboData.set(lighting.weather, start);
      this.weather = start / 4;
    }
    this.batch = batch;
    this.eye = p;
    this.useOrigins = !!probes || !!lighting.decals;
    this.probeLow = probes ? 0 : undefined;
    this.originNext = this.originEnd = 0;
    this.lastCommand = -1;
    this.lastMaterial = undefined;
    this.instanceEnd = 0;
    batch.spatialCommand(CMD_KIND_BEGIN_SPATIAL, at * 4, x, y, width, height);
    if (localShadows) writeLocalShadows(batch, at, localShadows);
    if (probes) batch.spatialCommand(CMD_KIND_SPATIAL_PROBES, probes.handle);
    batch.countSpatial(2, 6);
    return at * 4;
  }

  /** Keep camera origins contiguous. A probe view also carries the low parts of world positions. */
  reserveOrigins(count: number, transitioning: boolean) {
    this.useOrigins ||= transitioning;
    if (!this.useOrigins || !count) return;
    this.lastMaterial = undefined;
    this.originNext = this.batch!.reserveFrameData(
      count * (this.probeLow === undefined ? 4 : 8),
      4,
    );
    this.originEnd = this.originNext + count * 4;
    if (this.probeLow !== undefined) this.probeLow = this.originEnd;
  }

  palette(matrices: Float32Array): number {
    const batch = this.batch;
    if (!batch || !matrices.length || matrices.length % 12 !== 0)
      throw new Error("[render-native] a palette requires an active view and 3x4 bone transforms");
    if (this.useOrigins) this.lastMaterial = undefined;
    const offset = batch.reserveFrameData(matrices.length, 4);
    batch.uboData.set(matrices, offset);
    return offset / 4;
  }

  private writeMaterial(
    batch: NativeBatchBuffer,
    material: SpatialMaterial,
    program?: Program,
  ): number {
    const values = material.program;
    const { decals, foliage } = material;
    const size = MATERIAL_FLOATS + (program?.uniforms.length ?? Number(!!material.sheet)) * 4;
    const extended = !!(decals || this.weather || foliage);
    const at = batch.reserveFrameData(size + (extended ? 4 : 0));
    const out = batch.uboData;
    const words = batch.uboWords;
    color(out, at, material.color ?? 0xffffff, material.opacity ?? 1);
    color(
      out,
      at + 4,
      material.emissive ?? 0,
      material.alphaMode === "mask" ? (material.alphaCutoff ?? 0.5) : 0,
    );
    row(
      out,
      at + 8,
      material.roughness ?? 1,
      material.metalness ?? 0,
      material.clearcoat ?? 0,
      material.clearcoatRoughness ?? 0,
    );
    row(
      out,
      at + 12,
      material.uvScaleX ?? 1,
      material.uvScaleY ?? 1,
      material.uvOffsetX ?? 0,
      material.uvOffsetY ?? 0,
    );
    row(
      out,
      at + 16,
      material.normalMap ? (material.normalScale ?? 1) : 0,
      material.occlusionStrength ?? 1,
      material.emissiveIntensity ?? 1,
      material.morph ?? 0,
    );
    const side = material.side === "double" ? 0 : material.side === "back" ? -1 : 1;
    const alpha =
      material.sourceAlpha ?? (values?.shader.lighting === "unlit" ? "premultiplied" : "straight");
    const encoded = !values && material.texturePremultiplied;
    const flags =
      (values ? Number(values.shader.lighting === "unlit") : Number(material.kind === "basic")) |
      (alpha === "premultiplied" ? 2 : 0) |
      (material.alphaMode === "blend" ? 4 : 0) |
      (material.blend === BlendMode.Add ? 8 : 0) |
      (encoded ? 16 : 0) |
      (material.sheet ? 32 : 0) |
      (material.alphaMode === "hash" ? 64 : 0);
    row(
      out,
      at + 20,
      side,
      flags,
      values?.time ?? 0,
      material.normalMap ? (material.normalScaleY ?? material.normalScale ?? 1) : 0,
    );
    const cut = material.cutaway;
    if (cut) {
      row(out, at + 24, cut.x, cut.y, cut.depth, cut.radius);
      row(out, at + 28, cut.feather, cut.amount, cut.clip ? 1 : 0, cut.shadow ? 1 : 0);
    } else out.fill(0, at + 24, at + 32);
    words[at + 32] = values?.map ?? material.texture ?? 0;
    words[at + 33] = material.normalMap ?? 0;
    words[at + 34] = material.emissiveMap ?? 0;
    words[at + 35] = material.metallicRoughnessMap ?? 0;
    words[at + 36] = material.occlusionMap ?? 0;
    words[at + 37] = values?.detail ?? 0;
    words[at + 38] = values?.layers ?? 0;
    const sampling = wrap(material.wrapU) | (wrap(material.wrapV) << 2);
    let samplers = 0;
    for (let i = 0; i < 5; i++) {
      const texId = words[at + 32 + i]!;
      if (texId) samplers |= (this.textures.get(texId)?.wrap ?? sampling) << (4 * i);
    }
    // A premultiplied sRGB page needs a raw UNORM view before unassociation.
    words[at + 39] =
      samplers |
      (encoded ? 1 << 20 : 0) |
      (values?.map !== undefined ? 1 << 21 : 0) |
      (values?.detail !== undefined ? 1 << 22 : 0);
    words[at + 40] = program?.id ?? 0;
    out[at + 41] = material.softDepthRange ?? 0;
    words[at + 42] = program?.uniforms.length ?? 0;
    // Depth can ignore the whole program (bit 0), or just its camera inputs (bit 1).
    words[at + 43] = constantShadowCoverage(material)
      ? 1
      : values?.shader.spatial.viewDependent === false
        ? 2
        : 0;
    out.fill(0, at + 44, at + MATERIAL_FLOATS);
    if (material.sheet) {
      const { cols, rows, frame, blend } = material.sheet;
      row(out, at + MATERIAL_FLOATS, cols, rows, frame, Number(blend));
    }
    if (extended) {
      // The extension follows the program's uniforms. Offsets are in vec4 rows.
      const inputs = at + size;
      words[at + 46] = inputs / 4;
      words[inputs] = decals?.first ?? 0;
      words[inputs + 1] = decals?.count ?? 0;
      words[inputs + 2] = this.weather;
      words[inputs + 3] = foliage ?? 0;
    }
    if (program && values) {
      for (let i = 0; i < program.uniforms.length; i++) {
        const key = program.uniforms[i]!;
        const value = values.uniforms[key];
        const destination = at + MATERIAL_FLOATS + i * 4;
        out.fill(0, destination, destination + 4);
        if (typeof value === "number") out[destination] = value;
        else if (value) out.set(value, destination);
        else throw new Error(`[render-native] missing ${values.shader.name} uniform ${key}`);
      }
    }
    return at;
  }

  draw(
    mesh: number,
    transform: Readonly<Affine3D>,
    material: SpatialMaterial,
    palette = 0,
    shadowFlags = 0,
    receiveShadow = true,
    edgeShadow = false,
    caster = 0,
    outline?: OutlineStyle3D,
    ranges?: readonly ModelPart3D[],
    presentation = false,
    detailCoverage = 0,
  ): void {
    const batch = this.batch;
    if (!batch) throw new Error("[render-native] mesh draw outside a spatial view");
    const shadowOnly = (shadowFlags & SHADOW_ONLY) !== 0;
    const geometry = mesh >= STREAM_MESH ? this.streams.get(mesh) : this.meshes.get(mesh);
    if (!geometry) throw new Error("[render-native] unknown mesh " + mesh);
    if (geometry.layout & 1 && !palette)
      throw new Error("[render-native] missing palette for mesh " + mesh);
    const program = material.program && this.programs.get(material.program.shader);
    if (material.program && !program)
      throw new Error("[render-native] unprepared surface " + material.program.shader.sourceFile);
    const blend = material.alphaMode === "blend" ? (material.blend ?? BlendMode.Normal) + 1 : 0;
    if (program && !(program.modes & (1 << blend))) {
      throw new Error(
        `[render-native] ${material.program!.shader.sourceFile}: missing pipeline for ${blend ? "blend " + (blend - 1) : "opaque"}`,
      );
    }
    const casts = (shadowFlags & CAST_SUN) !== 0;
    const soft = (material.softDepthRange ?? 0) > 0;
    if (soft && !blend) throw new Error("[render-native] soft depth requires a blended material");
    const flags = blend | shadowFlags | (program?.reads ?? 0) | (soft ? 64 : 0);
    if (this.originNext === this.originEnd && (this.useOrigins || detailCoverage))
      this.reserveOrigins(1, !!detailCoverage);
    const reuse = this.lastMaterial === material;
    if (!reuse) {
      this.materialOffset = this.writeMaterial(batch, material, program);
      this.lastMaterial = material;
    }
    const previousEnd = this.instanceEnd;
    const at = batch.reserveFrameData(INSTANCE_FLOATS, INSTANCE_FLOATS);
    this.instanceEnd = at + INSTANCE_FLOATS;
    const out = batch.uboData;
    const m = transform;
    if (this.useOrigins) {
      // The material indexes a parallel row for each contiguous instance.
      // Keep absolute transforms intact for shadow projection and reuse.
      if (!reuse) {
        batch.uboWords[this.materialOffset + 44] = this.originNext / 4;
        batch.uboWords[this.materialOffset + 45] = at / INSTANCE_FLOATS;
      }
      if (this.probeLow !== undefined) {
        if (!reuse) batch.uboWords[this.materialOffset + 47] = this.probeLow / 4;
        row(
          out,
          this.probeLow,
          probeResidual(m.m03),
          probeResidual(m.m13),
          probeResidual(m.m23),
          0,
        );
        this.probeLow += 4;
      }
      const eye = this.eye;
      row(out, this.originNext, m.m03 - eye.m03, m.m13 - eye.m13, m.m23 - eye.m23, detailCoverage);
      this.originNext += 4;
    }
    row(out, at, m.m00, m.m01, m.m02, m.m03);
    row(out, at + 4, m.m10, m.m11, m.m12, m.m13);
    row(out, at + 8, m.m20, m.m21, m.m22, m.m23);
    // Only depth-writing surfaces can define the visible silhouette. The last
    // instance word carries both switches without splitting compatible batches.
    const edge = edgeShadow && !shadowOnly && blend === 0;
    if (edge) batch.uboWords[this.viewFlags] = batch.uboWords[this.viewFlags]! | 0x80000000;
    row(
      out,
      at + 12,
      this.materialOffset / 4,
      palette,
      geometry.layout | ((caster & 0xffff) << 5),
      (receiveShadow ? 1 : 0) | (edge ? 2 : 0) | ((caster >>> 16) << 2),
    );
    const passes = (shadowOnly ? 0 : 1) + (casts ? 1 : 0);
    if (
      reuse &&
      mesh === this.lastMesh &&
      flags === this.lastFlags &&
      previousEnd === at &&
      this.lastCommand >= 0
    ) {
      const offset = this.lastCommand + 3;
      batch.commandsU32[offset] = batch.commandsU32[offset]! + 1;
      batch.countSpatial(0, geometry.indexCount * passes);
    } else {
      this.lastCommand = batch.spatialCommand(
        CMD_KIND_DRAW_SPATIAL,
        mesh,
        at / INSTANCE_FLOATS,
        1,
        this.materialOffset * 4,
        flags,
      );
      this.lastMesh = mesh;
      this.lastFlags = flags;
      batch.countSpatial(passes, geometry.indexCount * passes);
    }
    if (outline && !shadowOnly && blend === 0) {
      const instance = at / INSTANCE_FLOATS;
      const command = this.lastCommand;
      if (!outline.part) {
        this.outlines.push({
          style: outline,
          presentation,
          command,
          instance,
          start: 0,
          count: geometry.indexCount,
        });
      } else if (ranges) {
        for (const { part, start, count } of ranges) {
          if (part === outline.part)
            this.outlines.push({ style: outline, presentation, command, instance, start, count });
        }
      }
    }
  }

  endView(): void {
    const batch = this.batch;
    if (!batch) throw new Error("[render-native] no active spatial view");
    if (this.outlines.length) writeOutlines(batch, this.outlines);
    else batch.spatialCommand(CMD_KIND_END_SPATIAL);
    this.streams.clear();
    this.useOrigins = false;
    this.batch = undefined;
    this.lastMaterial = undefined;
  }

  dispose(): void {
    for (const id of this.textures.keys()) this.bindings.destroyTexture(this.hostPtr, id);
    this.textures.clear();
    this.meshes.clear();
    this.geometryBytes = this.textureBytes = 0;
    this.streams.clear();
    this.programs.clear();
    this.pipelines.clear();
    this.postShaders = new WeakMap();
    this.postSources.clear();
    this.outlines.length = 0;
    if (this.prepared) this.bindings.disposeSpatial!(this.hostPtr);
    this.prepared = false;
    this.batch = undefined;
    this.lastMaterial = undefined;
  }
}
