import { existsSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ModelAnimationData } from "@takten/animation/documents";
import type { MotionDocument } from "@takten/animation/motion";
import {
  createOpaqueBoundsManifest,
  type OpaqueBounds,
  type OpaqueBoundsManifest,
} from "@takten/atlas/plugin";
import {
  environmentFormat,
  materialTextureKind,
  validateTextureRegion,
  type TextureRegion,
} from "@takten/assets";
import type { SceneData } from "@takten/scene";
import {
  configFile,
  definePlugin,
  isMiniGameTarget,
  matchesAny,
  ScopedRegistry,
  sha256Hex,
  type DuplicateRegistrationError,
  type PlatformTarget,
  type Problem,
  type Project,
} from "@takten/tools-host";
import { Context, Effect, Layer, type Scope } from "effect";

import { formatBytes } from "./budget";
import {
  LOCALE_DATA,
  localeDataPath,
  localesInProject,
  localesInSubpackages,
  managedLocaleFiles,
  type CompiledProjectI18n,
} from "./i18n";
import {
  isInsideAnyDir,
  listDocumentInputs,
  overrideExcludedDirs,
  resolveAssetsForTarget,
} from "./overrides";
import { diskMotions, hasModelTools, levelSourceReader } from "./modelSources";
import { siblingSource, type PublishedAssets } from "./runtime/assetPaths";
import { compressedPath } from "./runtime/compressedTextures";
import { contentHash, remoteName } from "./runtime/remoteFiles";
import { SCENE_DATA, sceneDataPath, type ScenesInSubpackages } from "./runtime/sceneData";
import { assignedWasm, resolveCodeSubpackages } from "./subpackages";
import { isManagedShaderFile } from "./shaders/files";
import { TABLE_DATA, tableDataPath, tablesInSubpackages } from "./tables";
import { checkEffectModel, effectModels, type CompiledEffect } from "./visualEffects";
import { spriteAssets } from "./spriteGeneration";
import { reviewedPages } from "./reviewedEffects";

export interface Asset {
  /** Relative to the assets folder, with forward slashes: the name game code uses. */
  readonly path: string;
  readonly file: string;
  readonly bytes: number;
  readonly sprite?: {
    cache: string;
    digest: string;
    content: Buffer;
    manifest: string;
    generation: string;
  };
}

/** `dev` is the dev server and `takten run`, which read the project's own files. */
export type AssetTarget = PlatformTarget | "dev";

export interface AssetContext {
  readonly project: Project;
  readonly target: AssetTarget;
  /** The compiled scenes and prefabs by file, in releases only. */
  readonly scenes?: Readonly<Record<string, SceneData>>;
  /** Target-resolved i18n compilation from Batch 1 of the active build batch (avoids re-reading disk). */
  readonly i18n?: CompiledProjectI18n;
  /** The selected action document and whether a game clip consumes the decoded curves. */
  readonly motion?: MotionDocument;
  /** Target-selected, frozen model inputs shared by a recipe and its exact placement. */
  readonly readModelSource?: (path: string) => Promise<Uint8Array>;
  readonly readModelAnimation?: boolean;
  readonly signal?: AbortSignal;
}

export interface ImportedFile {
  /** Where it goes, relative to the assets folder of the build. */
  readonly name: string;
  readonly content: Blob;
  /** Game animation data from exactly the bytes used to create this descriptor. */
  readonly modelAnimation?: ModelAnimationData;
  /** Frozen sources of a prepared model. A different target may require
   * another encoding even when a save has already replaced the files. */
  readonly modelInput?: {
    readonly target: AssetTarget;
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly levelBytes?: Uint8Array;
    readonly motion?: MotionDocument;
    readonly readModelAnimation?: boolean;
  };
  /** The exact logical GLB used to generate a display level. */
  readonly levelSource?: string;
  /** Private outputs at `<logical source>.parts/<revision>/<file>`, already converted. */
  readonly siblings?: readonly {
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly compressed?: Uint8Array;
  }[];
  /** What the game has to load, if the platform adds something to the name itself. */
  readonly loadAs?: string;
  /**
   * The same image as an `.astc` file, compressed with zlib. It ships next to `content`, and GPUs that can read it get
   * it from `platform.compressedTexture`.
   */
  readonly compressed?: Blob;
}

export interface ConvertedAsset {
  readonly file: ImportedFile;
  readonly changes: readonly AssetChange[];
}

export interface PreparedModels {
  readonly spatialIndex?: import("./spatialLevels").SpatialIndex;
  readonly sprites?: readonly Asset[];
  readonly assets: ReadonlyMap<string, ConvertedAsset>;
  /** Game clips and controllers linked to model curves, also usable without a renderer. */
  readonly animations: ReadonlySet<string>;
  /** A complete dev page owns these extensions, including the absence of a newly added file. */
  readonly frozenExtensions?: ReadonlySet<string>;
}

/** Knows a type of file: which asset kind it is, and what to turn it into. */
export interface AssetImporter {
  /** Without the dot. */
  readonly extensions: readonly string[];
  /** The kind in `assets.asset(kind, path)`; gives the paths of these files a type. */
  readonly kind?: string;
  /** Returns undefined to leave a file as it is on this target. */
  convert?(
    file: { readonly path: string; readonly content: Blob },
    context: AssetContext,
  ): Promise<ImportedFile | undefined>;
}

export interface CombinedAssets {
  /** New files. They can be converted like any other. */
  readonly files: readonly { readonly path: string; readonly content: Blob }[];
  /** Images that are now part of one of the new files and are not shipped on their own. */
  readonly regions: Readonly<Record<string, TextureRegion & { readonly page: string }>>;
  /** Optional per-asset untrimmed-source opaque bounding boxes keyed by logical asset path. */
  readonly opaqueBounds?: Readonly<Record<string, OpaqueBounds>>;
}

/** Makes few files out of many, in release builds only. Gets what earlier steps left over. */
export type CombineStep = (
  assets: readonly Asset[],
  context: {
    readonly project: Project;
    readonly target: PlatformTarget;
    readonly scenes?: Readonly<Record<string, SceneData>>;
  },
) => Promise<CombinedAssets>;

/** One thing a build did to the size of assets. */
export interface AssetChange {
  /** The importer or combine step. */
  readonly by: string;
  readonly from: readonly string[];
  readonly to: string;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
}

export interface AssetBuild {
  readonly effectPages?: readonly {
    readonly asset: string;
    readonly path: string;
    readonly subpackage: string | null;
    readonly owners: readonly string[];
    readonly bytes: number;
    readonly rgbaBytes: number;
    /** One linear sample per referenced frame after the full sequence has played. */
    readonly samplePixels: number;
  }[];
  readonly published: PublishedAssets;
  readonly changes: readonly AssetChange[];
  /** Output path to the asset it came from. */
  readonly origins: ReadonlyMap<string, string>;
  readonly remote: readonly RemoteFile[];
  /** Optional canonical opaque-bounds manifest collected from combine steps (e.g. `@takten/build/atlas`). */
  readonly opaqueBounds?: OpaqueBoundsManifest;
}

/** A file for the game's own server, which is not part of the build. */
export interface RemoteFile {
  /** Made from `content`. */
  readonly name: string;
  readonly subpackage: string;
  /** The asset it was made from. */
  readonly asset: string;
  /** The bytes as the build read them. The asset's file can change before they are published. */
  readonly content: Uint8Array;
}

export interface PublishOptions extends Pick<AssetContext, "scenes" | "i18n"> {
  readonly effects?: {
    readonly selected: ReadonlyMap<string, CompiledEffect>;
    readonly omitted: ReadonlySet<string>;
  };
  readonly hashNames: boolean;
  /** A configured 2D variant omits the model importer's source assets. */
  readonly graphics3D?: boolean;
  readonly animation?: boolean;
  /** Immutable compiled payload snapshot for this build batch (overrides shared `this.compiled`). */
  readonly compiled?: ReadonlyMap<string, string>;
  readonly models?: PreparedModels;
  /** Frozen imported binaries by logical key. */
  readonly wasm?: ReadonlyMap<string, Blob>;
  /** Cancels in-flight asset writes when the owning build is interrupted. */
  readonly signal?: AbortSignal | undefined;
}

interface PendingFile {
  /** The key in `PublishedAssets.files`. */
  readonly path: string;
  /** Relative to the folder of its package. */
  readonly name: string;
  readonly content: Blob;
  readonly subpackage: string | null;
}

const extensionOf = (path: string): string => /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";

const realPathsOverlap = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);

/** Canonical real paths of managed raw i18n/table directories and files that must never ship as raw assets. */
function managedRawRealPaths(project: Project): readonly string[] {
  const candidates: string[] = [];
  if (project.config.i18n) {
    candidates.push(resolve(project.root, project.config.i18n.dir));
    for (const rel of managedLocaleFiles(project)) {
      candidates.push(resolve(project.root, rel));
    }
  }
  if (project.config.tables) {
    candidates.push(resolve(project.root, project.config.tables.dir));
  }
  const out: string[] = [];
  for (const abs of candidates) {
    if (!existsSync(abs)) continue;
    try {
      out.push(realpathSync(abs));
    } catch {
      // Unreadable or dangling target; handled by the i18n/tables compilers.
    }
  }
  return [...new Set(out)];
}

/** `closed` are the folders that may not be read; `leaked` are assets/symlinks resolving into managed raw i18n/table files. */
function readAssets(
  project: Project,
  sprites = spriteAssets(project),
): { assets: Asset[]; closed: string[]; leaked: string[] } {
  const { assetsDir } = project;
  const managedRaw = managedRawRealPaths(project);
  const overrideDirs = overrideExcludedDirs(project);
  const paths: string[] = [];
  const closed: string[] = [];
  const leaked: string[] = [];
  const isOverridePath = (abs: string): boolean => {
    if (overrideDirs.length === 0) return false;
    if (isInsideAnyDir(abs, overrideDirs)) return true;
    try {
      return isInsideAnyDir(realpathSync(abs), overrideDirs);
    } catch {
      return false;
    }
  };
  const checkManagedLeak = (abs: string, rel: string): boolean => {
    if (managedRaw.length === 0) return false;
    try {
      const real = realpathSync(abs);
      if (managedRaw.some((target) => realPathsOverlap(real, target))) {
        leaked.push(rel);
        return true;
      }
    } catch {
      // Broken symlink: ignored like other symlinks.
    }
    return false;
  };
  const visit = (folder: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(assetsDir, folder), { withFileTypes: true });
    } catch (error) {
      const { code = "" } = error as NodeJS.ErrnoException;
      if (folder === "" || !["EACCES", "EPERM"].includes(code)) throw error;
      closed.push(join(assetsDir, folder));
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const rel = folder + entry.name;
      const abs = join(assetsDir, rel);
      if (isOverridePath(abs)) continue;
      if (entry.isSymbolicLink()) {
        checkManagedLeak(abs, rel);
        continue;
      }
      if (entry.isDirectory()) {
        if (!checkManagedLeak(abs, rel)) visit(`${rel}/`);
      } else if (entry.isFile()) {
        const projectRel = relative(project.root, abs).replaceAll("\\", "/");
        if (!isManagedShaderFile(project, projectRel) && !checkManagedLeak(abs, rel)) {
          paths.push(rel);
        }
      }
    }
  };
  if (existsSync(assetsDir)) {
    const admin = join(project.root, "admin");
    if (existsSync(admin) && realPathsOverlap(realpathSync(assetsDir), realpathSync(admin))) {
      throw new Error(`[build] assets folder ${assetsDir} overlaps the admin console at ${admin}`);
    }
    checkManagedLeak(assetsDir, ".");
    visit("");
  }
  const assets = paths.sort().map((path) => {
    const file = join(assetsDir, path);
    return { path, file, bytes: Bun.file(file).size };
  });
  if (sprites.length) {
    const taken = new Set(paths.map((path) => path.toLowerCase()));
    for (const asset of sprites) {
      if (taken.has(asset.path.toLowerCase()))
        throw new Error("Sprite output conflicts with " + asset.path);
      taken.add(asset.path.toLowerCase());
      assets.push(asset);
    }
    assets.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  return { assets, closed, leaked };
}

/** Every file of the assets folder that can be found, except dotfiles and links, sorted by path. */
export const scanAssets = (project: Project, sprites?: readonly Asset[]): Asset[] =>
  readAssets(project, sprites).assets;

/** The subpackage of an asset, or null for the main package. */
export function subpackageOf({ config }: Project, path: string): string | null {
  const found = Object.entries(config.subpackages).find(([, { assets }]) =>
    matchesAny(assets, path),
  );
  return found?.[0] ?? null;
}

/** Of the scenes whose data is in a subpackage, by file. */
export function scenesInSubpackages({ config }: Project): ScenesInSubpackages {
  return Object.fromEntries(
    Object.entries(config.subpackages).flatMap(([name, { scenes }]) =>
      scenes.map((file) => [file, name]),
    ),
  );
}

/** Where a package is in a build. */
const folderOf = (subpackage: string | null): string =>
  subpackage === null ? "assets" : `subpackages/${subpackage}`;

/** The assets as they are on disk, for running a project without building it. */
export function looseAssets(
  project: Project,
  locate: (path: string) => string,
  assets: readonly Asset[] = scanAssets(project),
): PublishedAssets {
  const paths = assets.map((asset) => asset.path);
  const packages = paths.map((path) => [path, subpackageOf(project, path)] as const);
  const scenes = Object.entries(scenesInSubpackages(project)).map(
    ([file, name]) => [sceneDataPath(file), name] as const,
  );
  const tables = Object.entries(tablesInSubpackages(project)).map(
    ([table, name]) => [tableDataPath(table), name] as const,
  );
  const localePaths = localesInProject(project).map((locale) => localeDataPath(locale));
  const localeSubpkgs = Object.entries(localesInSubpackages(project)).map(
    ([locale, name]) => [localeDataPath(locale), name] as const,
  );
  const codeSubpackages = Object.keys(resolveCodeSubpackages(project).entries);
  return {
    loose: true,
    files: Object.fromEntries(
      [
        ...paths,
        ...scenes.map(([path]) => path),
        ...tables.map(([path]) => path),
        ...localePaths,
      ].map((path) => [path, locate(path)]),
    ),
    regions: {},
    subpackages: Object.fromEntries([
      ...packages.filter((entry): entry is [string, string] => entry[1] !== null),
      ...scenes,
      ...tables,
      ...localeSubpkgs,
    ]),
    ...(codeSubpackages.length > 0 && { codeSubpackages }),
  };
}

/** `ui/icon.png` to `ui/icon.<hash>.png`. */
function hashedName(name: string, content: Uint8Array): string {
  const hash = contentHash(content);
  const dot = name.lastIndexOf(".");
  if (dot <= name.lastIndexOf("/")) return `${name}.${hash}`;
  return `${name.slice(0, dot)}.${hash}${name.slice(dot)}`;
}

/** WeChat can read dots in file names, but treats dotted directories as files. */
function wechatAssetName(name: string): string {
  const start = name.lastIndexOf("/") + 1;
  const directory = name.slice(0, start);
  if (!directory.includes(".")) return name;
  return `packed/${sha256Hex(directory).slice(0, 32)}/${name.slice(start)}`;
}

export function groupRemoteNames(files: readonly RemoteFile[]): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  for (const { name, subpackage } of files) {
    names.set(subpackage, (names.get(subpackage) ?? new Set()).add(name));
  }
  return names;
}

/** What the game has to know about them. */
function remoteFiles({ config }: Project, files: readonly RemoteFile[]): PublishedAssets["remote"] {
  const names = groupRemoteNames(files);
  return {
    // `loadProject` refuses remote subpackages without it.
    url: config.remoteUrl as string,
    subpackages: Object.fromEntries([...names].map(([name, own]) => [name, [...own]])),
  };
}

export function toUrl(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

type AssetReadMode = "runtime" | "preview";

export interface AssetsServiceShape {
  /** The converters of several importers for one file type run in the order they were added. */
  readonly importer: (
    name: string,
    importer: AssetImporter,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  readonly combine: (
    name: string,
    step: CombineStep,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /**
   * Texts that games get instead of the files with these paths, or where there is no file, from
   * `BuildService.generate`.
   */
  readonly setCompiled: (texts: ReadonlyMap<string, string>, models?: PreparedModels) => void;
  /** Convert with the same scoped importer chain used by dev and publication. */
  readonly convert: (
    path: string,
    original: Blob,
    context: AssetContext,
  ) => Promise<ConvertedAsset>;
  /** Select the same runtime inputs for editor Play and a packaged game. */
  readonly runtimeAssets: (
    assets: readonly Asset[],
    options: Pick<PublishOptions, "graphics3D" | "animation" | "models">,
  ) => readonly Asset[];
  /** Include models requested by game code even when no scene or clip refers to them. */
  readonly prepareDevModels: (
    project: Project,
    assets: readonly Asset[],
    linked: PreparedModels,
    signal: AbortSignal,
  ) => Promise<PreparedModels>;
  /** Every path per asset kind, for the generated types. */
  readonly kinds: (
    project: Project,
    onUnreadable?: (problems: readonly Problem[]) => void,
  ) => Map<string, string[]>;
  /** Read a development asset. Image previews need the source PNG of a packed material texture. */
  readonly read: (
    project: Project,
    path: string,
    mode?: AssetReadMode,
  ) => Promise<Blob | undefined>;
  /** Freeze a descriptor and all its resources from a single development conversion. */
  readonly readImport: (project: Project, path: string) => Promise<ImportedFile | undefined>;
  /**
   * Writes the assets of a release build to `outDir/assets`, and those of subpackages to
   * `outDir/subpackages/<name>`. Nothing is combined across packages.
   */
  readonly publish: (
    project: Project,
    target: PlatformTarget,
    outDir: string,
    options: PublishOptions,
  ) => Promise<AssetBuild>;
}

export type AssetsService = AssetsServiceShape;

/** What happens to the files of the assets folder on their way into a game. */
export class AssetsServiceKey extends Context.Service<AssetsServiceKey, AssetsServiceShape>()(
  "@takten/build/AssetsService",
) {}

function createAssetsService(): AssetsServiceShape {
  const importers = new ScopedRegistry<string, AssetImporter>("importer");
  const steps = new ScopedRegistry<string, CombineStep>("combine step");
  let compiled: ReadonlyMap<string, string> = new Map();
  let prepared: PreparedModels | undefined;

  const contentOf = (
    path: string,
    file: string,
    payloads: ReadonlyMap<string, string> = compiled,
  ): Blob => {
    const text = payloads.get(path);
    return text === undefined ? Bun.file(file) : new Blob([text]);
  };

  const convert = async (
    path: string,
    original: Blob,
    context: AssetContext,
  ): Promise<{ file: ImportedFile; changes: AssetChange[] }> => {
    let file: ImportedFile = { name: path, content: original };
    const changes: AssetChange[] = [];
    const recipe = /\.(?:voxel|lod)$/i.test(path);
    for (const [by, { kind, extensions, convert: runConvert }] of importers.entries()) {
      if (!runConvert || !extensions.includes(extensionOf(file.name))) continue;
      if (recipe && kind !== "model3d") continue;
      if (extensionOf(path) === "lod" && !context.readModelSource) {
        const { project, target } = context;
        const all = scanAssets(project);
        const inputs = target === "dev" ? all : resolveAssetsForTarget(project, target, all);
        const files = new Map(inputs.map(({ path, file }) => [path, file]));
        const motions = await diskMotions(project, files);
        context = {
          ...context,
          readModelSource: levelSourceReader(files, motions, (file) => Bun.file(file).bytes()),
        };
      }
      const next = await runConvert(
        { path: file.name, content: file.content },
        kind === "model3d" && context.target === "native"
          ? { ...context, readModelAnimation: true }
          : context,
      );
      if (!next) continue;
      const { name, compressed } = next;
      const siblingBytes =
        next.siblings?.reduce(
          (total, part) => total + part.bytes.byteLength + (part.compressed?.byteLength ?? 0),
          0,
        ) ?? 0;
      changes.push({
        by,
        from: [path],
        to: compressed
          ? `${name} and its ASTC form, which adds ${formatBytes(compressed.size)}:`
          : name,
        bytesBefore: file.content.size,
        bytesAfter: next.content.size + (compressed?.size ?? 0) + siblingBytes,
      });
      // Converting the image once more does not change what its ASTC form shows.
      file = {
        ...next,
        compressed: compressed ?? file.compressed,
        ...(file.siblings && { siblings: [...file.siblings, ...(next.siblings ?? [])] }),
      };
      if (kind === "model3d") break;
    }
    if ((recipe || environmentFormat(path)) && !changes.length) {
      throw new Error(
        `[assets] ${path}: enable @takten/media/models in takten.json to import .${extensionOf(path)} files`,
      );
    }
    if (file.siblings?.length) {
      const seen = new Set<string>();
      for (const part of file.siblings) {
        if (siblingSource(part.path) !== path) {
          throw new Error(`[assets] ${path}: invalid private output "${part.path}"`);
        }
        const key = part.path.toLowerCase();
        if (seen.has(key) || existsSync(join(context.project.assetsDir, part.path))) {
          throw new Error(`[assets] ${path}: duplicate private output "${part.path}"`);
        }
        seen.add(key);
      }
    }
    return { file, changes };
  };

  const combineAll = async (
    assets: readonly Asset[],
    subpackage: string | null,
    context: {
      readonly project: Project;
      readonly target: PlatformTarget;
      readonly scenes?: Readonly<Record<string, SceneData>>;
    },
    payloads: ReadonlyMap<string, string> = compiled,
  ): Promise<{
    files: readonly PendingFile[];
    regions: CombinedAssets["regions"];
    opaqueBounds: Readonly<Record<string, OpaqueBounds>>;
    changes: readonly AssetChange[];
  }> => {
    // Every package can have an `atlas/main-0.png` of its own.
    const keyOf = (path: string) =>
      subpackage === null ? path : `${folderOf(subpackage)}/${path}`;
    const files: PendingFile[] = [];
    const regions: Record<string, CombinedAssets["regions"][string]> = {};
    const opaqueBounds: Record<string, OpaqueBounds> = {};
    const changes: AssetChange[] = [];
    let loose = assets;
    for (const [by, step] of steps.entries()) {
      const combined = await step(loose, context);
      for (const { path, content } of combined.files) {
        files.push({ path: keyOf(path), name: path, content, subpackage });
        const parts = loose.filter((a) => combined.regions[a.path]?.page === path);
        changes.push({
          by,
          from: parts.map((a) => a.path),
          to: keyOf(path),
          bytesBefore: parts.reduce((sum, a) => sum + a.bytes, 0),
          bytesAfter: content.size,
        });
      }
      for (const [path, region] of Object.entries(combined.regions)) {
        validateTextureRegion(region, path);
        regions[path] = { ...region, page: keyOf(region.page) };
      }
      if (combined.opaqueBounds) {
        for (const [path, bounds] of Object.entries(combined.opaqueBounds)) {
          Object.defineProperty(opaqueBounds, path, {
            value: bounds,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      loose = loose.filter((a) => !Object.hasOwn(combined.regions, a.path));
    }
    for (const { path, file } of loose) {
      files.push({ path, name: path, content: contentOf(path, file, payloads), subpackage });
    }
    return { files, regions, opaqueBounds, changes };
  };

  const modelExtensions = () => {
    const extensions = new Set(["voxel", "lod"]);
    for (const [, importer] of importers.entries()) {
      if (importer.kind === "model3d")
        for (const extension of importer.extensions) extensions.add(extension);
    }
    return extensions;
  };

  const runtimeAssets: AssetsServiceShape["runtimeAssets"] = (
    assets,
    { graphics3D, animation, models },
  ) => {
    if (graphics3D !== false) return assets;
    const excluded = modelExtensions();
    return assets.filter(
      ({ path }) =>
        !excluded.has(extensionOf(path)) &&
        !environmentFormat(path) &&
        (animation || !models?.animations.has(path)),
    );
  };

  const readImport = async (
    project: Project,
    path: string,
    mode: AssetReadMode = "runtime",
  ): Promise<ImportedFile | undefined> => {
    const model = prepared?.assets.get(path);
    if (model) return model.file;
    if (prepared?.frozenExtensions?.has(extensionOf(path))) return undefined;
    if (
      prepared?.animations.has(path) ||
      path.startsWith(SCENE_DATA) ||
      path.startsWith(TABLE_DATA) ||
      path.startsWith(LOCALE_DATA)
    ) {
      const text = compiled.get(path);
      return text === undefined ? undefined : { name: path, content: new Blob([text]) };
    }
    if (path.startsWith("sprites/")) {
      const baked = (prepared?.sprites ?? spriteAssets(project)).find(
        (asset) => asset.path === path,
      );
      if (baked?.sprite) {
        const text = compiled.get(path);
        return { name: path, content: new Blob([text ?? new Uint8Array(baked.sprite.content)]) };
      }
    }
    const file = join(project.assetsDir, path);
    const inside = relative(project.assetsDir, file);
    if (inside.startsWith("..") || inside.split(sep).some((part) => part.startsWith("."))) {
      return undefined;
    }
    if (!(await Bun.file(file).exists())) return undefined;
    // Links are not part of a build, and `Hero.png` is not `hero.png` on a phone.
    const realFile = await realpath(file);
    if (realFile !== join(await realpath(project.assetsDir), inside)) return undefined;
    if (isInsideAnyDir(realFile, overrideExcludedDirs(project))) return undefined;
    if (isManagedShaderFile(project, relative(project.root, file).replaceAll("\\", "/"))) {
      return undefined;
    }
    if (managedRawRealPaths(project).some((target) => realPathsOverlap(realFile, target))) {
      return undefined;
    }
    const content = contentOf(path, file);
    if (mode === "preview" && materialTextureKind(path)) return { name: path, content };
    let motion: MotionDocument | undefined;
    if (!prepared && hasModelTools(project) && /\.(voxel|glb)$/i.test(path)) {
      const files = new Map(scanAssets(project).map(({ path, file }) => [path, file]));
      motion = (await diskMotions(project, files)).get(path)?.motion;
    }
    return (await convert(path, content, { project, target: "dev", ...(motion && { motion }) }))
      .file;
  };

  return {
    importer: (name, importer, owner = "assets") => importers.add(name, importer, owner),
    combine: (name, step, owner = "assets") => steps.add(name, step, owner),
    convert,
    setCompiled(texts, models) {
      compiled = texts;
      prepared = models;
    },
    kinds(project, onUnreadable) {
      const result = new Map<string, string[]>();
      const assets = scanAssets(project);
      for (const [, { kind, extensions }] of importers.entries()) {
        if (kind === undefined) continue;
        const paths = assets.filter((a) => extensions.includes(extensionOf(a.path)));
        result.set(kind, [...(result.get(kind) ?? []), ...paths.map((a) => a.path)]);
      }
      result.set("prefab", listDocumentInputs(project, /\.prefab$/, onUnreadable));
      return result;
    },
    readImport,
    runtimeAssets,
    async prepareDevModels(project, assets, linked, signal) {
      const frozenExtensions = modelExtensions();
      const models = new Map(linked.assets);
      for (const { path, file, sprite } of assets) {
        if (sprite && path.endsWith(".png")) {
          models.set(path, {
            file: {
              name: path,
              content: new Blob([new Uint8Array(sprite.content)], { type: "image/png" }),
            },
            changes: [],
          });
          continue;
        }
        if (!frozenExtensions.has(extensionOf(path)) || models.has(path)) continue;
        signal.throwIfAborted();
        models.set(path, await convert(path, Bun.file(file), { project, target: "dev", signal }));
      }
      return { ...linked, assets: models, frozenExtensions };
    },
    async read(project, path, mode) {
      const source = siblingSource(path);
      if (source) {
        const imported = await readImport(project, source);
        if (imported?.siblings) {
          const part = imported.siblings.find((part) => part.path === path);
          return part && new Blob([new Uint8Array(part.bytes)], { type: Bun.file(path).type });
        }
      }
      return (await readImport(project, path, mode))?.content;
    },
    async publish(
      project,
      target,
      outDir,
      {
        hashNames,
        graphics3D,
        animation,
        effects,
        scenes,
        wasm = new Map(),
        compiled: batchCompiled,
        models,
        i18n,
        signal,
      },
    ) {
      signal?.throwIfAborted();
      const compiledPayloads = batchCompiled ?? compiled;
      // A previous preview can omit curves and use a different set of target overrides.
      const native =
        target === "native" && graphics3D !== false ? await import("./nativeModel") : undefined;
      const generation = batchCompiled || native ? models : (models ?? prepared);
      const files: Record<string, string> = {};
      const regions: Record<string, PublishedAssets["regions"][string]> = {};
      const opaqueBoundsEntries: Record<string, OpaqueBounds> = {};
      const subpackages: Record<string, string> = {};
      const compressed: string[] = [];
      const changes: AssetChange[] = [];
      const origins = new Map<string, string>();
      const remote: RemoteFile[] = [];
      const isRemote = (subpackage: string | null): subpackage is string =>
        isMiniGameTarget(target) &&
        subpackage !== null &&
        project.config.subpackages[subpackage]?.remote === true;
      /** Many file systems ignore case. */
      const written = new Map<string, string>();

      const { assets: baseAll, closed, leaked } = readAssets(project);
      if (closed.length > 0) throw new Error(`[build] ${closed.join(", ")} may not be read`);
      if (leaked.length > 0) {
        throw new Error(
          `[build] assets folder exposes managed raw i18n/table files (${leaked.join(", ")}); remove symlinks or overlapping paths`,
        );
      }
      const all = resolveAssetsForTarget(project, target, baseAll);
      const pages = effects && reviewedPages(project, target, all, effects.selected.values());
      const motions =
        !generation && hasModelTools(project)
          ? await diskMotions(project, new Map(all.map(({ path, file }) => [path, file])))
          : undefined;
      const pending: PendingFile[] = [];
      const modelUsers = effects && effectModels(effects.selected.values());
      for (const subpackage of [null, ...Object.keys(project.config.subpackages)]) {
        const assets = all.filter((asset) => subpackageOf(project, asset.path) === subpackage);
        const onlyScenes = project.config.subpackages[subpackage ?? ""]?.assets.length === 0;
        if (subpackage !== null && assets.length === 0 && !onlyScenes) {
          throw new Error(
            `[build] subpackage "${subpackage}" in ${configFile(project.root)} has no assets: its patterns match nothing that an earlier one does not`,
          );
        }
        const combined = await combineAll(
          runtimeAssets(
            effects
              ? assets.filter(({ path }) => !effects.omitted.has(path) && !pages?.has(path))
              : assets,
            {
              ...(graphics3D !== undefined && { graphics3D }),
              ...(animation !== undefined && { animation }),
              ...(generation && { models: generation }),
            },
          ),
          subpackage,
          { project, target, ...(scenes !== undefined && { scenes }) },
          compiledPayloads,
        );
        pending.push(...combined.files);
        changes.push(...combined.changes);
        Object.assign(regions, combined.regions);
        for (const [path, bounds] of Object.entries(combined.opaqueBounds)) {
          Object.defineProperty(opaqueBoundsEntries, path, {
            value: bounds,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }

      const subConfig = resolveCodeSubpackages(project);
      const owners = isMiniGameTarget(target) ? assignedWasm(subConfig, target, wasm) : undefined;
      for (const [path, file] of wasm) {
        pending.push({ path, name: path, content: file, subpackage: owners?.get(path) ?? null });
      }

      /** `origin` is the asset it was made from. */
      const write = async (
        path: string,
        { name: plain, content, loadAs }: ImportedFile,
        { path: origin, subpackage }: Pick<PendingFile, "path" | "subpackage">,
        hash = hashNames,
      ) => {
        if (Object.hasOwn(files, path)) {
          throw new Error(
            `[build] ${join(project.assetsDir, path)} has the name of a generated file`,
          );
        }
        // Read once: an asset that is saved meanwhile must not get the name of one content and the bytes of another.
        const bytes = await content.bytes();
        if (isRemote(subpackage)) {
          if (/\.wasm(?:\.br)?$/i.test(plain)) {
            throw new Error(
              `[build] ${join(project.assetsDir, path)} is in the remote subpackage "${subpackage}", but ${target} only runs WASM from its own package`,
            );
          }
          const name = remoteName(bytes, /\.\w+$/.exec(plain)?.[0] ?? "");
          remote.push({ name, subpackage, asset: origin, content: bytes });
          files[path] = name;
          subpackages[path] = subpackage;
          return;
        }
        const name = hash ? hashedName(plain, bytes) : plain;
        const folder = folderOf(subpackage);
        const inPackage = (file: string) =>
          `${folder}/${target === "wechat" ? wechatAssetName(file) : file}`;
        const output = inPackage(name);
        const other = written.get(output.toLowerCase());
        if (other !== undefined) {
          throw new Error(`[build] "${other}" and "${path}" would both be written to ${output}`);
        }
        written.set(output.toLowerCase(), path);
        origins.set(output, origin);
        files[path] = loadAs === undefined ? output : inPackage(loadAs);
        if (subpackage !== null) subpackages[path] = subpackage;
        signal?.throwIfAborted();
        await mkdir(dirname(join(outDir, output)), { recursive: true });
        signal?.throwIfAborted();
        await Bun.write(join(outDir, output), bytes);
      };
      const effectPages = [];
      for (const [path, page] of pages ?? []) {
        const subpackage = subpackageOf(project, path);
        await write(
          path,
          { name: path, content: new Blob([new Uint8Array(page.bytes)]) },
          { path, subpackage },
        );
        effectPages.push({
          asset: path,
          path: files[path]!,
          subpackage,
          owners: page.owners,
          bytes: page.bytes.length,
          rgbaBytes: page.rgbaBytes,
          samplePixels: [...page.frames.values()].reduce((sum, n) => sum + n, 0),
        });
      }
      if (native) {
        const primitives = native.nativePrimitives();
        await write(primitives.name, primitives, { path: primitives.name, subpackage: null });
      }
      const nativeExtensions = native && modelExtensions();
      for (const asset of pending) {
        signal?.throwIfAborted();
        const { path, name, content } = asset;
        const motion = motions?.get(name)?.motion;
        const context: AssetContext = {
          project,
          target,
          ...(signal && { signal }),
          ...(motion && { motion }),
          ...(scenes !== undefined && { scenes }),
          ...(i18n !== undefined && { i18n }),
        };
        const preparedAsset = generation?.assets.get(name);
        const input = preparedAsset?.file.modelInput;
        let converted = preparedAsset;
        if (input && input.target !== target) {
          const levelBytes = input.levelBytes;
          converted = await convert(name, new Blob([input.bytes]), {
            ...context,
            ...(input.motion && { motion: input.motion }),
            ...(input.readModelAnimation && { readModelAnimation: true }),
            ...(levelBytes && { readModelSource: async () => levelBytes }),
          });
        }
        converted ??= await convert(name, content, context);
        const layers = modelUsers?.get(name);
        if (layers) await checkEffectModel(name, converted, layers);
        changes.push(...converted.changes);
        const file = converted.file;
        if (native && nativeExtensions?.has(extensionOf(name))) {
          const packed = await native.compileNativeModel(project.root, name, file, signal);
          changes.push({
            by: "native.model",
            from: [name],
            to: packed.name,
            bytesBefore:
              file.content.size +
              (file.siblings ?? []).reduce((n, part) => n + part.bytes.length, 0),
            bytesAfter: packed.content.size,
          });
          await write(path, packed, asset);
          continue;
        }
        for (const part of file.siblings ?? []) {
          await write(
            part.path,
            { name: part.path, content: new Blob([new Uint8Array(part.bytes)]) },
            asset,
          );
          if (part.compressed) {
            const variant = compressedPath(part.path);
            await write(
              variant,
              { name: variant + ".bin", content: new Blob([new Uint8Array(part.compressed)]) },
              asset,
            );
            compressed.push(part.path);
          }
        }
        await write(path, file, asset);
        if (materialTextureKind(path)) compressed.push(path);
        if (!file.compressed) continue;
        // An ending that every host takes on upload.
        const compressedName = `${compressedPath(file.name)}.bin`;
        await write(
          compressedPath(path),
          { name: compressedName, content: file.compressed },
          asset,
        );
        compressed.push(path);
      }
      for (const [file, subpackage] of Object.entries(scenesInSubpackages(project))) {
        const path = sceneDataPath(file);
        const content = new Blob([compiledPayloads.get(path) ?? ""]);
        // Always hashed: the build id comes from the code, and has to change with the data.
        await write(path, { name: `scene-data/${file}`, content }, { path, subpackage }, true);
      }
      for (const [tableName, subpackage] of Object.entries(tablesInSubpackages(project))) {
        const path = tableDataPath(tableName);
        const text = compiledPayloads.get(path);
        if (text === undefined) {
          throw new Error(`[build] compiled subpackage table ${path} is missing`);
        }
        await write(
          path,
          { name: `table-data/${tableName}.json`, content: new Blob([text]) },
          { path, subpackage },
          true,
        );
      }
      const localeSubs = localesInSubpackages(project);
      for (const locale of localesInProject(project)) {
        const path = localeDataPath(locale);
        const text = compiledPayloads.get(path);
        if (text === undefined) {
          throw new Error(`[build] compiled locale catalog ${path} is missing`);
        }
        const subpackage = Object.hasOwn(localeSubs, locale) ? localeSubs[locale]! : null;
        await write(
          path,
          { name: `locale-data/${locale}.json`, content: new Blob([text]) },
          { path, subpackage },
          true,
        );
      }
      const codeSubpackages = Object.keys(subConfig.entries);
      const opaqueBounds =
        Object.keys(opaqueBoundsEntries).length > 0
          ? createOpaqueBoundsManifest(opaqueBoundsEntries)
          : undefined;
      return {
        published: {
          files,
          regions,
          subpackages,
          ...(owners && owners.size > 0 && { packagedWasm: [...owners.keys()].sort() }),
          ...(codeSubpackages.length > 0 && { codeSubpackages }),
          ...(compressed.length > 0 && { compressed }),
          ...(remote.length > 0 && { remote: remoteFiles(project, remote) }),
        },
        changes,
        origins,
        remote,
        ...(effectPages.length && { effectPages }),
        ...(opaqueBounds !== undefined && { opaqueBounds }),
      };
    },
  };
}

export const assetsServicePlugin = definePlugin({
  name: "assets",
  provides: [AssetsServiceKey],
  layer: () => Layer.sync(AssetsServiceKey, createAssetsService),
});
