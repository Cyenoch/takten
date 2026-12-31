import type { AnimationEventDef } from "@takten/animation";
import { animationKinds, vfxKind, vfxLibraryKind } from "@takten/animation/authoring";
import {
  compileAnimations,
  skinSetConflicts,
  validateModelDrivers,
} from "@takten/animation/documents";
import type { MotionDocument } from "@takten/animation/motion";
import type { SoundConfig } from "@takten/audio";
import type { Effect3DRecipe, ParticleEffectsInput } from "@takten/particles";
import type { RenderVariant } from "@takten/render";
import type { PlatformTarget } from "@takten/tools-host";
import { particleKind, particleKindFor } from "@takten/particles/authoring";
import { curveKind, gradientKind } from "@takten/tween/authoring";
import { fixedOccurrences3D, type FixedOccurrence3D } from "@takten/physics3d/authoring";
import {
  findDataKind,
  parseData,
  type DataAsset,
  type DataKind,
  type DataRoot,
} from "@takten/commands";
import {
  buildScene,
  DocumentError,
  documentKind,
  generateJsonSchema,
  generatePrefabTypes,
  prefabBindingDeclarations,
  jsonPointer,
  loadDocuments,
  resolveDocument,
  type ComponentRegistry,
  type DocumentSet,
  type DocumentIssue,
  type GeometryAuthoring3D,
  type NameList,
  type SceneData,
  type SceneSelection,
  type SceneTarget,
} from "@takten/scene";

import type { PreparedModels } from "./assets";
import { captureSimulationAssets, runContentHash } from "./content";
import { validatePhysicsTracks } from "./physicsTracks";
import { compileVisualEffects, type CompiledEffect } from "./visualEffects";

type Selection<K extends RenderVariant["kind"]> = Omit<
  Extract<RenderVariant, { kind: K }>,
  "kind" | "revision" | "program" | "programRevision"
>;

export interface PreparationSelection {
  readonly models?: readonly Selection<"model">[];
  readonly materials?: readonly (Selection<"material"> & { readonly shader?: string })[];
  readonly particles?: readonly (Selection<"particle"> & { readonly recipe: Effect3DRecipe })[];
  readonly sounds?: readonly (string | (SoundConfig & { readonly path: string }))[];
}

/** A platform replacement names its own complete set of dependencies. */
export type PreparationSets = Readonly<
  Record<
    string,
    PreparationSelection & {
      readonly alternatives?: Partial<
        Record<PlatformTarget, PreparationSelection & { readonly reason: string }>
      >;
    }
  >
>;

export interface Authoring {
  readonly preparationSets?: PreparationSets;
  readonly particleEffects?: ParticleEffectsInput;
  readonly navigation3D?: readonly import("@takten/navigation/spatial/map").MapRecipe3D[];
  readonly registry: ComponentRegistry;
  readonly dataKinds?: readonly DataKind[];
  /** The events that clips may fire. */
  readonly animationEvents?: readonly AnimationEventDef[];
}

/** Paths are relative to one folder. */
export interface TextFiles {
  /** Where that is in the project, "" or with a "/" at the end. */
  readonly folder: string;
  readonly paths: readonly string[];
  readText(path: string): Promise<string>;
}

/** A place in a data file, e.g. a clip, that names a file in the assets folder. */
export interface NamedByData {
  /** Relative to the project. */
  readonly file: string;
  /** JSON Pointer. */
  readonly path: string;
  readonly asset: string;
  readonly projectFile?: DataAsset["projectFile"];
}

export interface CompiledDocuments {
  readonly effects: ReadonlyMap<string, CompiledEffect>;
  readonly navigation3D?: Readonly<
    Record<string, import("@takten/navigation/spatial/map").NavigationAsset3D>
  >;
  readonly fixedOccurrences3D?: ReadonlyMap<string, readonly FixedOccurrence3D[]>;
  readonly geometry3D?: Pick<GeometryAuthoring3D, "names" | "fingerprint">;
  /** By file, relative to the project. */
  readonly data: Readonly<Record<string, SceneData>>;
  /** The lists of the registry, e.g. the layers, which the game needs to load the data. */
  readonly names: Readonly<Record<string, NameList>>;
  /** What games load instead of the clips, machines, skins and skin sets in the assets folder: JSON by path. */
  readonly animations: ReadonlyMap<string, string>;
  /** Model outputs staged with those clips, keyed by logical asset path. */
  readonly models: PreparedModels;
  /** Text of a module that exports `prefabFiles`. */
  readonly prefabTypes: string;
  readonly schemas: { readonly scene: string; readonly prefab: string };
  /** E.g. overrides of something a prefab no longer has, or a clip and a skin set that choose the same texture. */
  readonly warnings: readonly DocumentIssue[];
  readonly namedByData: readonly NamedByData[];
  /** For recordings; see `runContentHash`. */
  contentHashFrom(startScene: SceneTarget, scene?: SceneSelection): string;
}

/** Checks the files of these formats, e.g. tile sets, CSV tables, and message catalogs, and returns the files that they name. */
async function checkData(
  kinds: readonly DataKind[],
  { folder, paths, readText }: TextFiles,
  parsed: Map<string, DataRoot>,
): Promise<NamedByData[]> {
  const issues: DocumentIssue[] = [];
  const named: NamedByData[] = [];
  for (const path of paths) {
    const kind = findDataKind(kinds, folder + path);
    if (!kind) continue;
    try {
      const data = parseData(kind, await readText(path), folder + path);
      if (
        kind.simulationAssets ||
        kind.suffix === ".motion3d.json" ||
        kind.suffix === vfxKind.suffix ||
        kind.suffix === vfxLibraryKind.suffix ||
        kind.suffix === particleKind.suffix
      ) {
        parsed.set(folder + path, data);
      }
      for (const { path: keys, asset, key, projectFile } of kind.assets?.(data) ?? []) {
        // A key is for when that file is used too, e.g. how long to fade from that clip.
        if (asset !== "" && !key) {
          named.push({
            file: folder + path,
            path: jsonPointer(keys),
            asset,
            ...(projectFile && { projectFile }),
          });
        }
      }
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      issues.push(...error.issues);
    }
  }
  if (issues.length > 0) throw new DocumentError({ issues });
  return named;
}

/** Runs all of them, then throws what is wrong with the files of any as one error. */
async function allValid<const T extends readonly unknown[]>(tasks: {
  readonly [K in keyof T]: { readonly folder: string; run(): Promise<T[K]> };
}): Promise<T> {
  const results: unknown[] = [];
  const issues: DocumentIssue[] = [];
  for (const { folder, run } of tasks) {
    try {
      results.push(await run());
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      issues.push(...error.issues.map((issue) => ({ ...issue, file: folder + issue.file })));
    }
  }
  if (issues.length > 0) throw new DocumentError({ issues });
  return results as unknown as T;
}

export interface ExtraRunContent {
  readonly tables?: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  readonly messages?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export function collisionPlacements(
  documents: DocumentSet,
  registry: ComponentRegistry,
  validate?: (file: string, entities: ReturnType<typeof resolveDocument>["entities"]) => void,
) {
  const fixed = new Map<string, readonly FixedOccurrence3D[]>();
  for (const file of [...documents.keys()].sort()) {
    const kind = documentKind(file);
    if (!kind || (!validate && (!registry.geometry3D || kind !== "scene"))) continue;
    const { entities } = resolveDocument(documents, registry, file);
    if (registry.geometry3D && kind === "scene")
      fixed.set(file, fixedOccurrences3D(entities, registry));
    validate?.(file, entities);
  }
  return fixed;
}

/** Compiles the document data shared by client and server bundles. */
export function compileSceneData(
  documents: DocumentSet,
  registry: ComponentRegistry,
): Pick<CompiledDocuments, "data" | "names" | "prefabTypes"> {
  const files = [...documents.keys()].filter((file) => documentKind(file) !== null).sort();
  const data = Object.fromEntries(
    files.map((file) => [file, buildScene(file, { documents, registry })]),
  );
  prefabBindingDeclarations(Object.values(data));
  return {
    data,
    names: registry.nameLists,
    prefabTypes: generatePrefabTypes(documents, registry),
  };
}

/** Runs in a bundle together with the project's `src/authoring.ts`, so both use one copy of the engine. */
export async function compileDocuments(
  bakeRoot: string,
  {
    registry,
    dataKinds = [],
    animationEvents: events = [],
    navigation3D: recipes = [],
    particleEffects,
  }: Authoring,
  /** Every JSON and CSV file of the project. */
  project: TextFiles,
  assets: TextFiles,
  extraContent: ExtraRunContent,
  prepareModels: (
    motions: ReadonlyMap<string, MotionDocument>,
    references: readonly NamedByData[],
    scenes: CompiledDocuments["data"],
    effects: CompiledDocuments["effects"],
  ) => Promise<PreparedModels>,
): Promise<CompiledDocuments> {
  const scenes = project.paths.filter((path) => documentKind(path) !== null);
  const schema = { registry, events };
  // Clips need no kind in the project to be compiled, only to be edited.
  const builtins = [...animationKinds(schema)];
  if (
    assets.paths.some(
      (path) => path.endsWith(vfxKind.suffix) || path.endsWith(vfxLibraryKind.suffix),
    )
  ) {
    builtins.push(particleKindFor(particleEffects), curveKind, gradientKind);
  }
  const others = builtins.filter(({ suffix }) => !dataKinds.some((kind) => kind.suffix === suffix));
  const parsed = new Map<string, DataRoot>();
  const [{ documents }, named, more] = await allValid([
    { folder: project.folder, run: () => loadDocuments(project, registry, scenes) },
    { folder: project.folder, run: () => checkData(dataKinds, project, parsed) },
    { folder: "", run: () => checkData(others, assets, parsed) },
  ]);
  const motions = new Map<string, MotionDocument>();
  for (const [file, data] of parsed) {
    if (file.endsWith(".motion3d.json")) motions.set(file, data as MotionDocument);
  }
  const { effects, namedByData } = compileVisualEffects(assets, parsed, particleEffects, [
    ...named,
    ...more,
  ]);
  const sceneData = compileSceneData(documents, registry);
  const simulation = captureSimulationAssets({
    data: parsed,
    dataKinds,
    assetsFolder: assets.folder,
    scenes: sceneData.data,
  });
  const models = await prepareModels(motions, namedByData, sceneData.data, effects);
  const curves = new Map(
    [...models.assets].flatMap(([path, { file }]) =>
      file.modelAnimation ? [[path, file.modelAnimation] as const] : [],
    ),
  );
  const [compiled] = await allValid([
    {
      folder: assets.folder,
      run: () => compileAnimations(schema, assets.readText, assets.paths, curves),
    },
  ]);
  const files = [...documents.keys()].filter((file) => documentKind(file) !== null).sort();
  const fixed = collisionPlacements(documents, registry, (file, entities) => {
    validateModelDrivers(file, entities, compiled);
    if (registry.geometry3D || registry.get("KinematicDrive2D"))
      validatePhysicsTracks(file, entities, compiled, namedByData, assets.folder);
  });
  const animations = new Map(
    Object.entries(compiled)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, data]) => [path, JSON.stringify(data)]),
  );
  const navigation3D = await compileNavigation3D(bakeRoot, recipes, fixed);
  const catalog = registry.geometry3D;
  return {
    ...sceneData,
    effects,
    ...(navigation3D && { navigation3D }),
    ...(fixed.size && { fixedOccurrences3D: fixed }),
    models,
    ...(catalog && { geometry3D: { names: catalog.names, fingerprint: catalog.fingerprint } }),
    animations,
    schemas: {
      scene: generateJsonSchema("scene", registry),
      prefab: generateJsonSchema("prefab", registry),
    },
    warnings: [
      ...files.flatMap((file) => resolveDocument(documents, registry, file).diagnostics),
      ...skinSetConflicts(compiled).map((issue) => ({
        ...issue,
        file: assets.folder + issue.file,
      })),
    ],
    namedByData,
    contentHashFrom: (startScene, scene) =>
      runContentHash({
        documents,
        simulation,
        registry,
        animations: compiled,
        ...(navigation3D && { navigation3D }),
        ...(extraContent.tables !== undefined && { tables: extraContent.tables }),
        ...(extraContent.messages !== undefined && { messages: extraContent.messages }),
        startScene,
        scene,
      }),
  };
}

export async function compileNavigation3D(
  root: string,
  recipes: NonNullable<Authoring["navigation3D"]>,
  fixed: ReadonlyMap<string, readonly FixedOccurrence3D[]>,
) {
  if (!recipes.length) return;
  const { cachedMaps3D } = await import("./bakes");
  return cachedMaps3D(root, recipes, fixed);
}
