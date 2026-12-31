import { existsSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { brotliDecompressSync, inflateSync } from "node:zlib";
import {
  environmentFormat,
  readEnvironmentHeader,
  readAstc,
  materialTextureKind,
  readMaterialTextureHeader,
  readModelDescriptor3D,
  MODEL_MESHOPT,
  type ModelDescriptor3D,
} from "@takten/assets";
import {
  isMiniGameTarget,
  matchesAny,
  platformOf,
  problemFile,
  sha256Hex,
  type PlatformTarget,
  type Problem,
  type Project,
} from "@takten/tools-host";
import sharp from "sharp";

import { authoringFile } from "./authoring";
import {
  evaluateBudgetSizes,
  remoteBudget,
  subpackageNameOf,
  type OutputFile,
  type RemoteBudget,
} from "./budget";
import type { BuildOutput } from "./build";
import type { ScriptEvidence } from "./bundle";
import { localSubpackages, resolveCodeSubpackages, runtimeSubpackage } from "./subpackages";

export type AuditTarget = PlatformTarget | "headless";

export interface FeaturePlan {
  readonly prediction?: NonNullable<BuildOutput["configured"]["prediction"]> & {
    readonly buildId: string;
  };
  readonly target: AuditTarget;
  readonly plugins: readonly string[];
  readonly authoring: readonly string[];
  readonly services: Readonly<Record<string, string>>;
  readonly imports: readonly string[];
  readonly subpackages: readonly string[];
  readonly simulationFingerprint: string;
}

export interface FeatureCheck {
  readonly feature: string;
  readonly dimension: "2d" | "3d";
  readonly target: AuditTarget;
  readonly result: "available" | "needsProvider" | "missingInput" | "incompatible";
  readonly location: string;
  readonly reason: string;
}

export interface ArtifactAudioMeta {
  readonly duration: number;
  readonly loudness: number;
  readonly peak: number;
  readonly delay: number;
  readonly loop?: boolean;
}

export interface ArtifactCost {
  readonly path: string;
  readonly origin: string;
  readonly package: string;
  readonly bytes: number;
  readonly kind: "code" | "wasm" | "texture" | "model" | "audio" | "data";
  readonly decodedBytes?: number;
  readonly gpuBytes?: number;
  readonly variants: readonly string[];
  readonly audio?: ArtifactAudioMeta;
  readonly script?: ScriptEvidence;
  /** A remote row is one logical reference to a published name. Only local rows enter package sizes. */
  readonly remote?: true;
  /** Geometry costs on the descriptor only. The binary and image siblings
   * retain their own package bytes and texture residency. */
  readonly model?: Pick<
    ModelDescriptor3D,
    "bufferBytes" | "decodedBufferBytes" | "generatedTangentBytes"
  >;
}

export type AssetIssueCode =
  | "UnknownPackage"
  | "HostLimitExceeded"
  | "NearMainLimit"
  | "UncompressedAudio"
  | "OversizedTexture"
  | "DuplicateWasm"
  | "UnsupportedVariant"
  | "ProjectBudgetExceeded";

export interface DiagnosticIssue {
  readonly code: AssetIssueCode;
  readonly severity: "warning" | "error";
  readonly target: AuditTarget;
  readonly file?: string;
  readonly field?: string;
  readonly detail: string;
  readonly required?: number;
  readonly available?: number;
}

export interface TargetBudgetSize {
  readonly package: string;
  readonly used: number;
  readonly budget?: number;
  readonly limit?: number;
}

export interface TargetBudgetReport {
  readonly target: AuditTarget;
  readonly revision: string;
  readonly files: readonly ArtifactCost[];
  readonly remote?: RemoteBudget;
  readonly remoteFiles?: readonly ArtifactCost[];
  readonly sizes: readonly TargetBudgetSize[];
  readonly estimates: {
    readonly peakUploadBytes?: number;
    readonly textures?: number;
    readonly models?: number;
    readonly audio?: number;
  };
  readonly issues: readonly DiagnosticIssue[];
}

export interface IncompleteTarget {
  readonly target: AuditTarget;
  readonly reason: string;
  readonly problems: readonly Problem[];
}

export interface AuditReport {
  readonly revision: string;
  readonly targets: readonly PlatformTarget[];
  readonly reports: readonly TargetBudgetReport[];
  readonly incomplete: readonly IncompleteTarget[];
  readonly featurePlans: readonly FeaturePlan[];
  readonly featureChecks: readonly FeatureCheck[];
  readonly problems: readonly Problem[];
}

export interface PagedFilesOk {
  readonly stale: false;
  readonly revision: string;
  readonly target: AuditTarget;
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly nextCursor: string | null;
  readonly files: readonly ArtifactCost[];
}

export interface PagedFilesStale {
  readonly stale: true;
  readonly target: AuditTarget;
  readonly expectedRevision: string;
  readonly currentRevision: string;
  readonly reason: string;
}

export type PagedFilesResult = PagedFilesOk | PagedFilesStale;

export const LOW_TIER_MAX_TEXTURE_EDGE = 2048;

/** Bound decompression memory so malformed or crafted compressed assets cannot exhaust RAM. */
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".avif"]);
const TEXTURE_EXTS = new Set([...IMAGE_EXTS, ".astc", ".ktx", ".dds", ".pvr", ".pkm", ".etc"]);
const MODEL_EXTS = new Set([
  ".glb",
  ".gltf",
  ".lod",
  ".voxel",
  ".obj",
  ".fbx",
  ".dae",
  ".mesh",
  ".skel",
]);
const AUDIO_EXTS = new Set([
  ".wav",
  ".mp3",
  ".ogg",
  ".m4a",
  ".aac",
  ".flac",
  ".webm",
  ".aiff",
  ".pcm",
  ".silk",
]);
const UNCOMPRESSED_AUDIO_EXTS = new Set([".wav", ".aiff", ".pcm"]);
const CODE_EXTS = new Set([".js", ".mjs", ".cjs", ".html", ".css"]);

const ASTC_FILE_RE = /\.astc(?:\.[0-9a-f]{8,})?(?:\.bin)?$/i;

/** Presentation-only plugins whose phases/systems must not alter simulation fingerprints. */
const PRESENTATION_PLUGINS = new Set([
  "render",
  "render-pixi",
  "render-native",
  "ui",
  "ui-kit",
  "sprite",
  "shapes",
  "text",
  "particles",
  "light2d",
  "audio",
  "camera",
  "graphics3D",
  "visualEffects",
  "animation",
  "debug",
]);

/** Exact Context.Service keys for engine features. */
const SERVICE_KEYS = {
  render: "@takten/render/Render",
  physics2d: "@takten/physics2d/Physics2D",
  physics3d: "@takten/physics3d/Physics3D",
  audio: "@takten/audio/AudioMixer",
  camera: "@takten/camera/LocalCamera",
  ui: "@takten/ui/UiApi",
  input: "@takten/input/LiveInput",
  assets: "@takten/assets/Assets",
} as const;

export function toAuditTarget(target: string): AuditTarget {
  if (target === "wechat" || target === "douyin" || target === "headless" || target === "native")
    return target;
  return "web";
}

function isAstcFile(path: string): boolean {
  return ASTC_FILE_RE.test(path);
}

function canonicalAssetOrigin(raw: string): string {
  return raw.replace(ASTC_FILE_RE, "");
}

function isWasmFile(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".wasm") || lower.endsWith(".wasm.br");
}

/** Classifies a staged output file into its audit artifact category. */
export function artifactKindOf(path: string, origin = path): ArtifactCost["kind"] {
  if (isWasmFile(path) || isWasmFile(origin)) return "wasm";
  if (
    isAstcFile(path) ||
    isAstcFile(origin) ||
    materialTextureKind(origin) ||
    environmentFormat(origin)
  )
    return "texture";
  const ext = extname(path).toLowerCase();
  if (CODE_EXTS.has(ext)) return "code";
  if (TEXTURE_EXTS.has(ext)) return "texture";
  if (MODEL_EXTS.has(ext) || MODEL_EXTS.has(extname(origin).toLowerCase())) return "model";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "data";
}

function logicalWasmKey(path: string): string {
  const withoutBr = path.replace(/\.br$/i, "");
  const name = basename(withoutBr);
  return name.replace(/\.[0-9a-f]{8,}\.wasm$/i, ".wasm").toLowerCase();
}

function normalizeWasmLookupKey(path: string): string {
  return `wasm/${logicalWasmKey(path)}`;
}

/**
 * Detects duplicate WASM payloads across physical release files by exact SHA-256 content
 * and by logical WASM module key. Names every colliding physical path.
 */
export function detectDuplicateWasm(
  files: readonly OutputFile[],
  target: AuditTarget,
): DiagnosticIssue[] {
  const wasmFiles = files.filter((file) => isWasmFile(file.path));
  if (wasmFiles.length < 2) return [];

  const issues: DiagnosticIssue[] = [];
  const reportedPairs = new Set<string>();

  const recordGroup = (label: string, group: readonly OutputFile[]) => {
    if (group.length < 2) return;
    const sorted = [...group].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const pairKey = sorted.map((f) => f.path).join("\0");
    if (reportedPairs.has(pairKey)) return;
    reportedPairs.add(pairKey);
    const paths = sorted.map((f) => f.path);
    issues.push({
      code: "DuplicateWasm",
      severity: "error",
      target,
      file: paths[0]!,
      field: "wasm",
      detail: `duplicate WASM payload (${label}) shipped at ${paths.join(" and ")}; remove the extra copy so only one package ships this binary`,
      required: sorted.reduce((sum, f) => sum + f.bytes, 0),
      available: sorted[0]!.bytes,
    });
  };

  const byHash = new Map<string, OutputFile[]>();
  const byKey = new Map<string, OutputFile[]>();
  for (const file of wasmFiles) {
    const hashList = byHash.get(file.sha256) ?? [];
    hashList.push(file);
    byHash.set(file.sha256, hashList);

    const key = logicalWasmKey(file.asset ?? file.path);
    const keyList = byKey.get(key) ?? [];
    keyList.push(file);
    byKey.set(key, keyList);
  }

  for (const [hash, group] of byHash) {
    recordGroup(`sha256:${hash.slice(0, 12)}`, group);
  }
  for (const [key, group] of byKey) {
    recordGroup(`module:${key}`, group);
  }
  return issues;
}

function readAudioPluginConfig(project: Project): {
  readonly keep: readonly string[];
  readonly loops: readonly string[];
} {
  const keep: string[] = [];
  const loops: string[] = [];
  for (const plugin of project.config.plugins) {
    if (plugin.use !== "@takten/media/audio") continue;
    const rawKeep = plugin.config["keep"];
    if (Array.isArray(rawKeep)) {
      for (const item of rawKeep) {
        if (typeof item === "string" && item.length > 0) keep.push(item);
      }
    }
    const rawLoops = plugin.config["loops"];
    if (Array.isArray(rawLoops)) {
      for (const entry of rawLoops) {
        if (!entry || typeof entry !== "object") continue;
        const include = (entry as { include?: unknown }).include;
        if (Array.isArray(include)) {
          for (const pattern of include) {
            if (typeof pattern === "string" && pattern.length > 0) loops.push(pattern);
          }
        }
      }
    }
  }
  return { keep, loops };
}

interface ParsedSoundInfo {
  readonly duration: number;
  readonly loudness: number;
  readonly peak: number;
  readonly delay: number;
}

/** Extracts `@project/sounds` metadata emitted by `@takten/media/audio` without creating a circular dependency. */
function parseGeneratedSoundsModule(
  source: string | undefined,
): ReadonlyMap<string, ParsedSoundInfo> {
  if (!source) return new Map();
  const match = /export const sounds[^=]*=\s*(\{[\s\S]*\});\s*$/.exec(source);
  if (!match?.[1]) return new Map();
  try {
    const parsed = JSON.parse(match[1]) as Record<string, Partial<ParsedSoundInfo>>;
    const map = new Map<string, ParsedSoundInfo>();
    for (const [path, info] of Object.entries(parsed)) {
      if (
        typeof info.duration === "number" &&
        typeof info.loudness === "number" &&
        typeof info.peak === "number" &&
        typeof info.delay === "number"
      ) {
        map.set(path, {
          duration: info.duration,
          loudness: info.loudness,
          peak: info.peak,
          delay: info.delay,
        });
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

function readAstcHeader(raw: Uint8Array, path: string) {
  const bytes =
    raw[0] === 0x78 ? inflateSync(raw, { maxOutputLength: MAX_DECOMPRESSED_BYTES }) : raw;
  const { width, height, levels, transfer } = readAstc(bytes, path);
  return {
    width,
    height,
    inflatedBytes: bytes.length,
    gpuBytes: levels.reduce((sum, level) => sum + level.data.byteLength, 0),
    transfer,
  };
}

// WeChat replaces dotted model directories with packed/<hash>. Pair variants by
// their published image paths, not the shared model origin or directory spelling.
function imageOrigin(file: OutputFile) {
  if (
    file.path.includes(".parts/") ||
    (file.asset && MODEL_EXTS.has(extname(file.asset).toLowerCase()))
  )
    return canonicalAssetOrigin(file.path).replace(/\.[a-f0-9]{8,}(?=\.(?:png|jpe?g)$)/i, "");
  return canonicalAssetOrigin(file.asset ?? file.path);
}

function looksLikeRasterImage(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true;
  }
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  return false;
}

function resolveUncompressedWasmInfo(
  file: OutputFile,
  dir: string,
  wasmSources?: Readonly<Record<string, { readonly sha256: string; readonly bytes: number }>>,
): { readonly sha256: string; readonly bytes: number } {
  const key = normalizeWasmLookupKey(file.asset ?? file.path);
  const fromBuild = wasmSources?.[key];
  if (fromBuild) return fromBuild;
  if (file.path.toLowerCase().endsWith(".br")) {
    const absPath = join(dir, file.path);
    if (existsSync(absPath)) {
      try {
        const rawBytes = readFileSync(absPath);
        const inflated = brotliDecompressSync(rawBytes, {
          maxOutputLength: MAX_DECOMPRESSED_BYTES,
        });
        return { sha256: sha256Hex(inflated), bytes: inflated.byteLength };
      } catch {
        // Fallback below if unreadable.
      }
    }
  }
  return { sha256: file.sha256, bytes: file.bytes };
}

/**
 * Inspects shipped media and solver files, links variants to canonical logical origins,
 * computes base/mip/upload/decoded estimates, attributes `@takten/media/audio` metadata,
 * and flags uncompressed audio, >2048 low-tier textures (deduplicated per origin), and orphan ASTC variants.
 */
export async function inspectMediaArtifacts(
  project: Project,
  target: AuditTarget,
  dir: string,
  files: readonly OutputFile[],
  options?: {
    readonly soundsModuleSource?: string;
    readonly wasmSources?: Readonly<
      Record<string, { readonly sha256: string; readonly bytes: number }>
    >;
  },
): Promise<{
  readonly costs: readonly ArtifactCost[];
  readonly issues: readonly DiagnosticIssue[];
  readonly estimates: TargetBudgetReport["estimates"];
}> {
  const isLowTier = target === "wechat" || target === "douyin";
  const audioCfg = readAudioPluginConfig(project);
  const soundInfos = parseGeneratedSoundsModule(options?.soundsModuleSource);
  const costs: ArtifactCost[] = [];
  const issues: DiagnosticIssue[] = [];

  const compressedOrigins = new Set<string>();
  const fallbackOrigins = new Set<string>();
  for (const file of files) {
    const rawOrigin = file.asset ?? file.path;
    const baseOrigin = imageOrigin(file);
    if (isAstcFile(file.path) || isAstcFile(rawOrigin)) {
      compressedOrigins.add(baseOrigin);
    } else if (IMAGE_EXTS.has(extname(file.path).toLowerCase())) {
      fallbackOrigins.add(baseOrigin);
    }
  }

  let textureResidentTotal = 0;
  let geometryTotal = 0;
  let audioDiskTotal = 0;
  let peakUploadBytes = 0;
  const countedResidentOrigins = new Set<string>();
  const reportedOversized = new Set<string>();

  const recordOversized = (
    baseOrigin: string,
    filePath: string,
    width: number,
    height: number,
    detailSuffix: string,
  ) => {
    if (!isLowTier || reportedOversized.has(baseOrigin)) return;
    reportedOversized.add(baseOrigin);
    issues.push({
      code: "OversizedTexture",
      severity: "warning",
      target,
      file: baseOrigin,
      field: "dimensions",
      detail: `${filePath} is ${width}x${height} (exceeds ${LOW_TIER_MAX_TEXTURE_EDGE}px low-tier edge threshold; ${detailSuffix})`,
      required: Math.max(width, height),
      available: LOW_TIER_MAX_TEXTURE_EDGE,
    });
  };

  for (const file of files) {
    const origin = file.asset ?? file.path;
    const baseOrigin = imageOrigin(file);
    const pkg = subpackageNameOf(file) ?? "main";
    const kind = artifactKindOf(file.path, origin);
    const ext = extname(file.path).toLowerCase();
    const variants: string[] = [];
    let decodedBytes: number | undefined;
    let gpuBytes: number | undefined;
    let audioMeta: ArtifactAudioMeta | undefined;
    let model: ArtifactCost["model"];

    if (kind === "wasm") {
      if (file.path.toLowerCase().endsWith(".br")) {
        variants.push("br", "wasm");
        const uncompressed = resolveUncompressedWasmInfo(file, dir, options?.wasmSources);
        decodedBytes = uncompressed.bytes;
      } else {
        variants.push("wasm");
        decodedBytes = file.bytes;
      }
    } else if (kind === "texture") {
      const material = materialTextureKind(origin);
      if (isAstcFile(file.path) || isAstcFile(origin)) {
        variants.push("astc", "compressed");
        const hasFallback = fallbackOrigins.has(baseOrigin);
        if (!hasFallback) {
          issues.push({
            code: "UnsupportedVariant",
            severity: "error",
            target,
            file: baseOrigin,
            field: "variant",
            detail: `compressed ASTC texture "${file.path}" has no conventional fallback image for hosts without ASTC upload support`,
          });
        }
        const absPath = join(dir, file.path);
        if (existsSync(absPath)) {
          const raw = await Bun.file(absPath).bytes();
          const info = readAstcHeader(raw, file.path);
          if (info.transfer !== "premultiplied") variants.push("mipmaps", info.transfer);
          const baseGpu = info.width * info.height * 4;
          const mipGpu = Math.floor(baseGpu / 3);
          decodedBytes = info.inflatedBytes;
          gpuBytes = info.gpuBytes;
          if (!hasFallback && !countedResidentOrigins.has(baseOrigin)) {
            countedResidentOrigins.add(baseOrigin);
            textureResidentTotal += gpuBytes;
            if (gpuBytes > peakUploadBytes) peakUploadBytes = gpuBytes;
          }
          if (info.width > LOW_TIER_MAX_TEXTURE_EDGE || info.height > LOW_TIER_MAX_TEXTURE_EDGE) {
            recordOversized(
              baseOrigin,
              file.path,
              info.width,
              info.height,
              `fallback base ${baseGpu} B, mips ${mipGpu} B`,
            );
          }
        }
      } else if (environmentFormat(origin)) {
        // A panorama used only as a sky has no cube. Filtered cubes belong to the render ledger.
        const bytes = await Bun.file(join(dir, file.path)).bytes();
        const { format, width, height } = readEnvironmentHeader(origin, bytes);
        variants.push(format, "rgba16float");
        decodedBytes = gpuBytes = width * height * 8;
        peakUploadBytes = Math.max(peakUploadBytes, gpuBytes);
        if (!countedResidentOrigins.has(baseOrigin)) {
          countedResidentOrigins.add(baseOrigin);
          textureResidentTotal += gpuBytes;
        }
        if (width > LOW_TIER_MAX_TEXTURE_EDGE || height > LOW_TIER_MAX_TEXTURE_EDGE)
          recordOversized(baseOrigin, file.path, width, height, `${gpuBytes} B linear panorama`);
      } else if (material) {
        variants.push(material === "layers" ? "rgba8-array" : "rgba8-srgb", "compressed");
        const header = await Bun.file(join(dir, file.path)).slice(0, 8).bytes();
        const { width, height, layers, byteLength } = readMaterialTextureHeader(header, material);
        decodedBytes = byteLength;
        gpuBytes = decodedBytes;
        let w = width;
        let h = height;
        while (w > 1 || h > 1) {
          w = Math.max(1, w >> 1);
          h = Math.max(1, h >> 1);
          gpuBytes += w * h * layers * 4;
        }
        peakUploadBytes = Math.max(peakUploadBytes, gpuBytes);
        if (!countedResidentOrigins.has(baseOrigin)) {
          countedResidentOrigins.add(baseOrigin);
          textureResidentTotal += gpuBytes;
        }
        if (width > LOW_TIER_MAX_TEXTURE_EDGE || height > LOW_TIER_MAX_TEXTURE_EDGE)
          recordOversized(
            baseOrigin,
            file.path,
            width,
            height,
            `${layers} layers, ${gpuBytes} B with mips`,
          );
      } else if (IMAGE_EXTS.has(ext)) {
        variants.push(ext.slice(1));
        if (compressedOrigins.has(baseOrigin)) {
          variants.push("fallback");
        }
        const absPath = join(dir, file.path);
        if (existsSync(absPath)) {
          const raw = await Bun.file(absPath).bytes();
          if (looksLikeRasterImage(raw)) {
            try {
              const meta = await sharp(raw).metadata();
              if (meta.width && meta.height) {
                const baseGpu = meta.width * meta.height * 4;
                const mipGpu = Math.floor(baseGpu / 3);
                decodedBytes = baseGpu;
                gpuBytes = baseGpu + mipGpu;
                if (gpuBytes > peakUploadBytes) peakUploadBytes = gpuBytes;
                if (!countedResidentOrigins.has(baseOrigin)) {
                  countedResidentOrigins.add(baseOrigin);
                  textureResidentTotal += gpuBytes;
                }
                if (
                  meta.width > LOW_TIER_MAX_TEXTURE_EDGE ||
                  meta.height > LOW_TIER_MAX_TEXTURE_EDGE
                ) {
                  recordOversized(
                    baseOrigin,
                    file.path,
                    meta.width,
                    meta.height,
                    `base ${baseGpu} B, mips ${mipGpu} B${compressedOrigins.has(baseOrigin) ? "; compressed variant also shipped on disk" : ""}`,
                  );
                }
              }
            } catch {
              // Synthetic or unreadable image bytes: omit decoded/GPU estimates instead of guessing.
            }
          }
        }
      }
    } else if (
      kind === "model" &&
      (ext === ".glb" || ext === ".json") &&
      /\.(?:glb|voxel|lod)$/i.test(origin)
    ) {
      const descriptorFile = Bun.file(join(dir, file.path));
      // Raw GLB assets may also ship as ordinary game data.
      if ((await descriptorFile.exists()) && (await descriptorFile.slice(0, 1).text()) === "{") {
        const descriptor = readModelDescriptor3D(origin, await descriptorFile.json());
        const { bufferBytes, decodedBufferBytes, generatedTangentBytes } = descriptor;
        model = {
          bufferBytes,
          decodedBufferBytes,
          ...(generatedTangentBytes && { generatedTangentBytes }),
        };
        decodedBytes = descriptor.meshoptDecodedBytes ?? bufferBytes;
        gpuBytes = decodedBufferBytes;
        geometryTotal += gpuBytes;
        peakUploadBytes = Math.max(peakUploadBytes, gpuBytes);
        const used = descriptor.gltf.extensionsUsed;
        if (Array.isArray(used) && used.includes("KHR_mesh_quantization"))
          variants.push("KHR_mesh_quantization");
        if (descriptor.meshoptDecodedBytes) variants.push(MODEL_MESHOPT);
      }
    } else if (kind === "audio") {
      audioDiskTotal += file.bytes;
      const isUncompressed = UNCOMPRESSED_AUDIO_EXTS.has(ext);
      const isLoop = audioCfg.loops.length > 0 && matchesAny(audioCfg.loops, origin);
      const soundInfo = soundInfos.get(origin);
      if (soundInfo) {
        audioMeta = {
          ...soundInfo,
          ...(isLoop && { loop: true }),
        };
      }
      if (isUncompressed) {
        const explicitlyKept = audioCfg.keep.length > 0 && matchesAny(audioCfg.keep, origin);
        variants.push(ext.slice(1), "uncompressed");
        if (explicitlyKept) variants.push("keep");
        if (isLoop) variants.push("loop");
        decodedBytes = file.bytes;
        issues.push({
          code: "UncompressedAudio",
          severity: "warning",
          target,
          file: origin,
          field: "encoding",
          detail: explicitlyKept
            ? `${file.path} ships uncompressed (${file.bytes.toLocaleString("en-US")} B) due to explicit @takten/media/audio "keep" rule`
            : `${file.path} ships uncompressed (${file.bytes.toLocaleString("en-US")} B); convert to MP3 with @takten/media/audio`,
          required: file.bytes,
        });
      } else {
        variants.push(ext.slice(1) || "audio");
        if (isLoop) variants.push("loop");
      }
    }

    costs.push({
      path: file.path,
      origin,
      package: pkg,
      bytes: file.bytes,
      kind,
      ...(decodedBytes !== undefined && { decodedBytes }),
      ...(gpuBytes !== undefined && { gpuBytes }),
      variants,
      ...(audioMeta !== undefined && { audio: audioMeta }),
      ...(model && { model }),
    });
  }

  const estimates: TargetBudgetReport["estimates"] = {
    ...(peakUploadBytes > 0 && { peakUploadBytes }),
    ...(textureResidentTotal > 0 && { textures: textureResidentTotal }),
    ...(geometryTotal > 0 && { models: geometryTotal }),
    ...(audioDiskTotal > 0 && { audio: audioDiskTotal }),
  };

  return { costs, issues, estimates };
}

function isPresentationPlugin(
  pluginName: string,
  plan: NonNullable<BuildOutput["configured"]["plan"]> | undefined,
): boolean {
  if (PRESENTATION_PLUGINS.has(pluginName)) return true;
  if (!plan) return false;
  const provided = plan.providerOrder.filter((p) => p.plugin === pluginName);
  return (
    provided.length > 0 &&
    provided.every((p) => plan.capabilities[p.service]?.presentationOnly === true)
  );
}

/**
 * Deterministic SHA-256 fingerprint of simulation topology, solver identity, uncompressed solver WASM bytes,
 * input layout, and simulation assets (independent of presentation plugins and host target).
 */
export function computeSimulationFingerprint(output: BuildOutput): string {
  const plan = output.configured.plan;
  const simPhases = (plan?.phases ?? [])
    .filter((entry) => !isPresentationPlugin(entry.plugin, plan))
    .map((entry) => entry.name);
  const simSystems = (plan?.systems ?? [])
    .filter((entry) => !isPresentationPlugin(entry.plugin, plan))
    .map((entry) => `${entry.phase}:${entry.name}`);
  const wasmHashes = output.files
    .filter((file) => isWasmFile(file.path))
    .map((file) => {
      const info = resolveUncompressedWasmInfo(file, output.dir, output.wasmSources);
      return [logicalWasmKey(file.asset ?? file.path), info.sha256] as const;
    });
  // Native imports are compiled into the executable and have no separate output file.
  if (output.target === "native") {
    for (const [path, source] of Object.entries(output.wasmSources ?? {})) {
      wasmHashes.push([logicalWasmKey(path), source.sha256]);
    }
  }
  wasmHashes.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const solvers: Record<string, string> = {};
  const physics2dProvider = plan?.services[SERVICE_KEYS.physics2d];
  if (physics2dProvider !== undefined) {
    solvers[SERVICE_KEYS.physics2d] = physics2dProvider;
  }
  const physics3dProvider = plan?.services[SERVICE_KEYS.physics3d];
  if (physics3dProvider !== undefined) {
    solvers[SERVICE_KEYS.physics3d] = physics3dProvider;
  }
  const simScenes = Object.keys(output.scenes)
    .sort()
    .map((name) => [name, sha256Hex(JSON.stringify(output.scenes[name]))] as const);
  const payload = {
    phases: simPhases,
    systems: simSystems,
    solvers,
    inputs: plan?.inputs ?? [],
    stepRate: plan?.stepRate ?? null,
    deterministic: plan?.deterministic ?? null,
    rollback: plan?.rollback ?? null,
    geometry3D: output.configured.geometry3D ?? null,
    wasm: wasmHashes,
    scenes: simScenes,
  };
  return sha256Hex(JSON.stringify(payload));
}

/** Builds a target-specific `FeaturePlan` from a staged build without opening any host device. */
export function buildFeaturePlan(output: BuildOutput): FeaturePlan {
  const target = toAuditTarget(output.target);
  const platform = platformOf(output.target);
  const plan = output.configured.plan;
  const importsSet = new Set<string>();
  for (const [, deps] of output.imports) {
    for (const [spec] of deps) importsSet.add(spec);
  }
  const subCfg = resolveCodeSubpackages(output.project);
  const subpackages = isMiniGameTarget(platform)
    ? localSubpackages(output.project, platform, subCfg).sort()
    : Object.keys(output.project.config.subpackages).sort();
  const authoring = existsSync(authoringFile(output.project)) ? ["src/authoring.ts"] : [];
  return {
    target,
    plugins: plan?.plugins ?? [],
    authoring,
    services: plan?.services ?? {},
    imports: [...importsSet].sort(),
    subpackages,
    ...(output.configured.prediction &&
      output.budgetReport && {
        prediction: { ...output.configured.prediction, buildId: output.budgetReport.revision },
      }),
    simulationFingerprint: computeSimulationFingerprint(output),
  };
}

/**
 * Derives feature availability checks by dimension (2D/3D) using exact service keys,
 * plugin dependency chains, provider order, overrides, and cycle diagnostics.
 */
export function buildFeatureChecks(output: BuildOutput): FeatureCheck[] {
  const target = toAuditTarget(output.target);
  const platform = platformOf(output.target);
  const plan = output.configured.plan;
  const plugins = new Set(plan?.plugins ?? []);
  const services = plan?.services ?? {};
  const entryLocation = problemFile(output.project, output.project.entry);
  const checks: FeatureCheck[] = [];

  const depSuffix = (pluginName: string): string => {
    const dep = plan?.pluginDependencies[pluginName];
    if (!dep) return "";
    const parts: string[] = [];
    if (dep.requires.length > 0) parts.push(`requires: ${dep.requires.join(", ")}`);
    if (dep.includes.length > 0) parts.push(`includes: ${dep.includes.join(", ")}`);
    if (dep.overridden) parts.push("overridden");
    return parts.length > 0 ? ` [${parts.join("; ")}]` : "";
  };

  const add = (
    feature: string,
    dimension: "2d" | "3d",
    result: FeatureCheck["result"],
    reason: string,
    location = entryLocation,
  ) => {
    checks.push({ feature, dimension, target, result, location, reason });
  };

  if (plan?.cycleError) {
    add("dependencies", "2d", "incompatible", plan.cycleError, entryLocation);
  }

  if (plugins.has("physics2d") || Object.hasOwn(services, SERVICE_KEYS.physics2d)) {
    const provider = services[SERVICE_KEYS.physics2d];
    add(
      "physics2d",
      "2d",
      provider ? "available" : "needsProvider",
      provider
        ? `provider "${provider}" declared${depSuffix("physics2d")} (host runtime unverified offline)`
        : `physics2d registered without a ${SERVICE_KEYS.physics2d} provider${depSuffix("physics2d")}`,
    );
  }

  if (
    plugins.has("physics3d") ||
    output.configured.geometry3D !== undefined ||
    Object.hasOwn(services, SERVICE_KEYS.physics3d)
  ) {
    const provider = services[SERVICE_KEYS.physics3d];
    add(
      "physics3d",
      "3d",
      provider ? "available" : "needsProvider",
      provider
        ? `provider "${provider}" declared${depSuffix("physics3d")} (host runtime unverified offline)`
        : `physics3d selected without a ${SERVICE_KEYS.physics3d} provider${depSuffix("physics3d")}`,
    );
  }

  if (output.configured.graphics3D || plugins.has("graphics3D")) {
    const renderBackend = services[SERVICE_KEYS.render];
    if (output.render.webGPU !== undefined && isMiniGameTarget(platform)) {
      const place = output.render.webGPU.line
        ? `${output.render.webGPU.file}:${output.render.webGPU.line}`
        : output.render.webGPU.file;
      add(
        "graphics3d",
        "3d",
        "incompatible",
        `webgpu requested on ${target}; mini games require webgl2`,
        place,
      );
    } else {
      add(
        "graphics3d",
        "3d",
        renderBackend ? "available" : "needsProvider",
        renderBackend
          ? `render backend "${renderBackend}" declared${depSuffix("graphics3D")} (device WebGL2 upload unverified offline)`
          : `graphics3D requires a ${SERVICE_KEYS.render} provider with spatial support`,
      );
    }
  }

  if (plugins.has("render") || Object.hasOwn(services, SERVICE_KEYS.render)) {
    const renderBackend = services[SERVICE_KEYS.render];
    if (output.render.webGPU !== undefined && isMiniGameTarget(platform)) {
      const place = output.render.webGPU.line
        ? `${output.render.webGPU.file}:${output.render.webGPU.line}`
        : output.render.webGPU.file;
      add(
        "render",
        output.configured.graphics3D ? "3d" : "2d",
        "incompatible",
        `webgpu backend is unsupported on ${target}; select webgl2`,
        place,
      );
    } else {
      add(
        "render",
        output.configured.graphics3D ? "3d" : "2d",
        renderBackend ? "available" : "needsProvider",
        renderBackend
          ? `provider "${renderBackend}" declared${depSuffix("render")} (device rendering unverified offline)`
          : `render registered without a ${SERVICE_KEYS.render} provider`,
      );
    }
  }

  if (plugins.has("navigation3d")) {
    add(
      "navigation3d",
      "3d",
      "available",
      `navigation3d declared${depSuffix("navigation3d")} (host runtime unverified offline)`,
    );
  } else if (plugins.has("navigation")) {
    add(
      "navigation",
      "2d",
      "available",
      `navigation declared${depSuffix("navigation")} (host runtime unverified offline)`,
    );
  }

  if (plugins.has("perception3d") || plugins.has("ai")) {
    const name = plugins.has("perception3d") ? "perception3d" : "ai";
    add(
      name,
      plugins.has("perception3d") ? "3d" : "2d",
      "available",
      `${name} declared${depSuffix(name)} (host runtime unverified offline)`,
    );
  }

  if (plugins.has("animation")) {
    add(
      "animation",
      output.configured.graphics3D ? "3d" : "2d",
      "available",
      `animation declared${depSuffix("animation")} (host runtime unverified offline)`,
    );
  }

  if (plugins.has("particles") || output.configured.particles !== undefined) {
    add(
      "particles",
      output.configured.visualEffects?.spatial ? "3d" : "2d",
      "available",
      `particles declared${depSuffix("particles")} (host runtime unverified offline)`,
    );
  }

  if (plugins.has("camera") || Object.hasOwn(services, SERVICE_KEYS.camera)) {
    add(
      "camera",
      output.configured.graphics3D ? "3d" : "2d",
      "available",
      `camera declared${depSuffix("camera")} (host runtime unverified offline)`,
    );
  }

  if (plugins.has("input") || Object.hasOwn(services, SERVICE_KEYS.input)) {
    add(
      "input",
      "2d",
      "available",
      `input declared${depSuffix("input")} (device input unverified offline)`,
    );
  }

  if (plugins.has("ui") || Object.hasOwn(services, SERVICE_KEYS.ui)) {
    const provider = services[SERVICE_KEYS.ui];
    add(
      "ui",
      "2d",
      provider ? "available" : "needsProvider",
      provider
        ? `provider "${provider}" declared${depSuffix("ui")} (device layout unverified offline)`
        : `ui registered without a ${SERVICE_KEYS.ui} provider`,
    );
  }

  if (plugins.has("audio") || Object.hasOwn(services, SERVICE_KEYS.audio)) {
    const provider = services[SERVICE_KEYS.audio];
    add(
      "audio",
      "2d",
      provider ? "available" : "needsProvider",
      provider
        ? `provider "${provider}" declared${depSuffix("audio")} (device audio unverified offline)`
        : `audio registered without a ${SERVICE_KEYS.audio} provider`,
    );
  }

  if (target === "wechat") {
    const subCfg = resolveCodeSubpackages(output.project);
    const declaredLocal = new Set(localSubpackages(output.project, "wechat", subCfg));
    declaredLocal.delete(runtimeSubpackage(output.project, subCfg));
    for (const preloadName of Object.keys(output.project.config.targets.wechat?.preload ?? {})) {
      if (!declaredLocal.has(preloadName)) {
        const isRemote = output.project.config.subpackages[preloadName]?.remote === true;
        add(
          `preload:${preloadName}`,
          "2d",
          "incompatible",
          isRemote
            ? `wechat preload "${preloadName}" references a remote subpackage; only local subpackages can be preloaded`
            : `wechat preload "${preloadName}" is not declared as a local subpackage; declare it in subpackages or remove it from targets.wechat.preload`,
          "takten.json",
        );
      }
    }
  }

  if (output.configured.failure) {
    const failure = output.configured.failure;
    const place = failure.line ? `${failure.file}:${failure.line}` : failure.file;
    const msg = failure.message;
    const dimOf = (label: string): "2d" | "3d" =>
      output.configured.graphics3D ||
      /3d|rapier3d|graphics3d|navigation3d|perception3d/i.test(label)
        ? "3d"
        : "2d";

    const reqMatch = /\[app\] plugin "([^"]+)" requires "([^"]+)"; add "([^"]+)" first/.exec(msg);
    const dupMatch = /\[app\] two different plugins are named "([^"]+)"/.exec(msg);
    const cycleMatch = /\[app\] plugin dependency cycle involving "([^"]+)"/.exec(msg);
    const rollbackMatch =
      /\[app\] rollback is on, but backend "([^"]+)" for "([^"]+)" cannot be snapshotted/.exec(msg);
    const detMatch =
      /\[app\] determinism is required, but backend "([^"]+)" for "([^"]+)" is not deterministic/.exec(
        msg,
      );

    if (reqMatch) {
      const [, feat = "configure", missing = ""] = reqMatch;
      add(
        feat,
        dimOf(`${feat} ${missing}`),
        "needsProvider",
        `${msg} (register "${missing}" before "${feat}")`,
        place,
      );
    } else if (dupMatch) {
      const [, feat = "configure"] = dupMatch;
      add(
        feat,
        dimOf(feat),
        "incompatible",
        `${msg} (remove or merge the duplicate plugin registration for "${feat}")`,
        place,
      );
    } else if (cycleMatch) {
      const [, feat = "configure"] = cycleMatch;
      add(
        feat,
        dimOf(feat),
        "incompatible",
        `${msg} (break the plugin dependency cycle involving "${feat}")`,
        place,
      );
    } else if (rollbackMatch) {
      const [, backend = "", svc = "configure"] = rollbackMatch;
      add(
        svc,
        dimOf(svc),
        "incompatible",
        `${msg} (replace backend "${backend}" with a rollback-capable provider or set rollback: false)`,
        place,
      );
    } else if (detMatch) {
      const [, backend = "", svc = "configure"] = detMatch;
      add(
        svc,
        dimOf(svc),
        "incompatible",
        `${msg} (replace backend "${backend}" with a deterministic provider or set deterministic: false)`,
        place,
      );
    } else {
      add("configure", dimOf(msg), failure.device ? "missingInput" : "incompatible", msg, place);
    }
  }

  return checks;
}

/** Builds a complete `TargetBudgetReport` from a staged build using the canonical budget and media paths. */
export async function buildTargetBudgetReport(
  output: BuildOutput,
  revision: string,
): Promise<TargetBudgetReport> {
  const target = toAuditTarget(output.target);
  const budgetTarget = target === "headless" ? "web" : target;
  const { sizes, diagnostics } = evaluateBudgetSizes(output.project, budgetTarget, output.files);
  const budgetIssues: DiagnosticIssue[] = diagnostics.map((d) => ({
    code: d.code,
    severity: d.severity,
    target,
    ...(d.file !== undefined && { file: d.file }),
    field: d.field,
    detail: d.detail,
    required: d.required,
    available: d.available,
  }));
  const duplicateWasmIssues = detectDuplicateWasm(output.files, target);
  const media = await inspectMediaArtifacts(output.project, target, output.dir, output.files, {
    soundsModuleSource: output.generatedModules?.get("sounds"),
    wasmSources: output.wasmSources,
  });
  const files = media.costs.map((file): ArtifactCost => {
    const script = output.scripts?.get(file.path);
    if (script) return { ...file, script };
    if (/\.[cm]?js$/i.test(file.path)) return { ...file, script: { stage: "unavailable" } };
    return file;
  });
  return {
    target,
    revision,
    files: files.sort(
      (a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    ),
    ...(output.remote?.length && {
      remote: remoteBudget(output.remote),
      remoteFiles: output.remote.map(({ name, asset, subpackage, content }): ArtifactCost => ({
        remote: true,
        path: name,
        package: subpackage,
        origin: asset,
        bytes: content.byteLength,
        kind: artifactKindOf(name, asset),
        variants: [],
      })),
    }),
    sizes,
    estimates: media.estimates,
    issues: [...budgetIssues, ...duplicateWasmIssues, ...media.issues],
  };
}

interface CursorPayload {
  readonly r: string;
  readonly t: AuditTarget;
  readonly o: number;
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): CursorPayload | null {
  try {
    const raw = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as Partial<CursorPayload>;
    if (
      typeof raw.r !== "string" ||
      typeof raw.t !== "string" ||
      typeof raw.o !== "number" ||
      !Number.isInteger(raw.o) ||
      raw.o < 0
    ) {
      return null;
    }
    return { r: raw.r, t: raw.t as AuditTarget, o: raw.o };
  } catch {
    return null;
  }
}

/** Validates a pagination cursor against the current revision and target before running expensive audit work. */
export function verifyPageCursor(
  cursor: string,
  currentRevision: string,
  target: AuditTarget,
): { readonly ok: true; readonly offset: number } | PagedFilesStale {
  const parsed = decodeCursor(cursor);
  if (!parsed) {
    return {
      stale: true,
      target,
      expectedRevision: "invalid-cursor",
      currentRevision,
      reason: "invalid pagination cursor; run a fresh audit",
    };
  }
  if (parsed.r !== currentRevision || parsed.t !== target) {
    return {
      stale: true,
      target,
      expectedRevision: parsed.r,
      currentRevision,
      reason:
        parsed.t !== target
          ? `cursor belongs to target "${parsed.t}", not "${target}"`
          : "cursor belongs to an older project revision; run a fresh audit",
    };
  }
  return { ok: true, offset: parsed.o };
}

/**
 * Page physical local files and individual remote references together. Owners can span pages.
 * Refuses stale continuations when `expectedRevision` or cursor revision does not match `report.revision`.
 */
export function pageTargetFiles(
  report: TargetBudgetReport,
  options?: {
    readonly cursor?: string;
    readonly limit?: number;
    readonly expectedRevision?: string;
  },
): PagedFilesResult {
  const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
  if (options?.expectedRevision !== undefined && options.expectedRevision !== report.revision) {
    return {
      stale: true,
      target: report.target,
      expectedRevision: options.expectedRevision,
      currentRevision: report.revision,
      reason: "project revision changed; run a fresh audit before reading more pages",
    };
  }
  let offset = 0;
  if (options?.cursor !== undefined) {
    const verified = verifyPageCursor(options.cursor, report.revision, report.target);
    if ("stale" in verified) return verified;
    offset = verified.offset;
  }
  const sorted = [...report.files, ...(report.remoteFiles ?? [])].sort((a, b) => {
    if (a.bytes !== b.bytes) return b.bytes - a.bytes;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.package !== b.package) return a.package < b.package ? -1 : 1;
    return a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0;
  });
  const page = sorted.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    stale: false,
    revision: report.revision,
    target: report.target,
    total: sorted.length,
    offset,
    limit,
    nextCursor:
      nextOffset < sorted.length
        ? encodeCursor({ r: report.revision, t: report.target, o: nextOffset })
        : null,
    files: page,
  };
}
