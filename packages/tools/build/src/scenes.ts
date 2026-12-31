import { realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { readModelDescriptor3D, validateModelSelection3D } from "@takten/assets";
import { sceneAssets } from "@takten/scene/runtime";
import { hasModelTools, indexMotions, levelSourceReader } from "./modelSources";
import { checkEffectModel, effectModels } from "./visualEffects";
import { DocumentError, documentKind, loadDocuments } from "@takten/scene";
import { configFile, platformOf, problemFile, type Project, type Target } from "@takten/tools-host";

import { scanAssets, subpackageOf, type AssetsService, type ConvertedAsset } from "./assets";
import { loadAuthoring } from "./authoring";
import { resolveAssetsForTarget, listDocumentInputs } from "./overrides";
import { isEffectAsset, isProjectInput } from "./projectFiles";
import { playedByCode } from "./references";
import { presentationModule } from "./presentation";
import type { GeneratedDocuments } from "./projectTypes";
import {
  collisionPlacements,
  compileDocuments,
  compileNavigation3D,
  compileSceneData,
  type ExtraRunContent,
  type TextFiles,
} from "./sceneCompiler";

const filesIn = (project: Project, dir: string, paths: readonly string[]): TextFiles => ({
  folder: dir === project.root ? "" : `${problemFile(project, dir)}/`,
  paths,
  readText: (path) => Bun.file(join(dir, path)).text(),
});

/** Server bundles need authored data, independent of client asset preparation. */
export async function compileServerDocuments(
  project: Project,
  modules: ReadonlyMap<string, string>,
) {
  const paths = listDocumentInputs(project, /\.(?:scene|prefab)$/);
  const { registry, navigation3D: recipes = [] } = await loadAuthoring(project, modules);
  const { documents } = await loadDocuments(filesIn(project, project.root, paths), registry, paths);
  const fixedOccurrences3D = collisionPlacements(documents, registry);
  const navigation3D = await compileNavigation3D(project.root, recipes, fixedOccurrences3D);
  return {
    ...compileSceneData(documents, registry),
    fixedOccurrences3D,
    geometry3D: registry.geometry3D,
    ...(navigation3D && { navigation3D }),
  };
}

/** Compiles all scenes, prefabs, animations, and managed data files as they are on disk now. */
export async function compileScenes(
  project: Project,
  assets: AssetsService,
  target: Target | "dev",
  extraContent: ExtraRunContent = {},
  modules?: ReadonlyMap<string, string>,
  recordBakeInput?: (file: string, bytes: Uint8Array) => void,
): Promise<GeneratedDocuments> {
  const paths = listDocumentInputs(project);
  const { startScene } = project.config;
  if (typeof startScene === "string" && !paths.includes(startScene)) {
    throw new Error(
      `[build] ${configFile(project.root)}: "startScene" is ${startScene}, but ${join(project.root, startScene)} does not exist`,
    );
  }
  const authoring = await loadAuthoring(project, modules);
  const platform = target === "dev" ? target : platformOf(target);
  const base = scanAssets(project);
  const effective = platform === "dev" ? base : resolveAssetsForTarget(project, platform, base);
  const sources = new Map(effective.map(({ path, file }) => [path, file]));
  const texts = new Map<string, Promise<string>>();
  for (const { file, path, sprite } of effective) {
    if (sprite && path.endsWith(".clip.json"))
      texts.set(file, Promise.resolve(sprite.content.toString("utf8")));
  }
  const selectedBytes = new Map<string, Uint8Array<ArrayBuffer>>();
  const capture = async (file: string) => {
    const known = selectedBytes.get(file);
    if (known) return known;
    const bytes = await Bun.file(file).bytes();
    selectedBytes.set(file, bytes);
    recordBakeInput?.(problemFile(project, file), bytes);
    return bytes;
  };
  const readText = (file: string) => {
    let text = texts.get(file);
    if (!text) {
      if (/\.lod$/i.test(file)) {
        text = capture(file).then((bytes) =>
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } else if (
        recordBakeInput &&
        (documentKind(file) || (file.startsWith(project.assetsDir + sep) && isEffectAsset(file)))
      ) {
        text = Bun.file(file)
          .bytes()
          .then((bytes) => {
            recordBakeInput(problemFile(project, file), bytes);
            return new TextDecoder().decode(bytes);
          });
      } else {
        text = Bun.file(file).text();
      }
      texts.set(file, text);
    }
    return text;
  };
  const bakedClips = effective
    .filter((a) => a.sprite && a.path.endsWith(".clip.json"))
    .map((a) => problemFile(project, project.assetsDir) + "/" + a.path);
  const projectFiles = filesIn(project, project.root, [...paths, ...bakedClips]);
  const assetFiles = filesIn(project, project.assetsDir, [...sources.keys()]);
  const logicalFile = (path: string) =>
    path.startsWith(assetFiles.folder)
      ? (sources.get(path.slice(assetFiles.folder.length)) ?? join(project.root, path))
      : join(project.root, path);
  const documents = await compileDocuments(
    project.root,
    authoring,
    { ...projectFiles, readText: (path) => readText(logicalFile(path)) },
    { ...assetFiles, readText: (path) => readText(sources.get(path)!) },
    extraContent,
    async (motions, references, scenes, effects) => {
      const linked = new Set(
        references
          .filter(
            ({ file, path }) =>
              (file.endsWith(".clip.json") && path === "/model/source") ||
              (file.endsWith(".machine.json") && path.endsWith("/clip/library")),
          )
          .map(({ asset }) => asset),
      );
      const animations = new Set<string>();
      const users = new Map<string, (typeof references)[number][]>();
      for (const ref of references) {
        if (!ref.file.startsWith(assetFiles.folder) || !/\.(?:clip|machine)\.json$/.test(ref.file))
          continue;
        const list = users.get(ref.asset) ?? [];
        list.push(ref);
        users.set(ref.asset, list);
      }
      for (const dependency of linked) {
        const pending = [dependency];
        while (pending.length) {
          const name = pending.pop()!;
          for (const { file, path } of users.get(name) ?? []) {
            const consumer = file.slice(assetFiles.folder.length);
            const owner = subpackageOf(project, name);
            if (owner && owner !== subpackageOf(project, consumer)) {
              throw new DocumentError({
                issues: [
                  {
                    file,
                    path,
                    message: `${name} belongs to subpackage "${owner}", unavailable to ${consumer}`,
                  },
                ],
              });
            }
            if (!animations.has(consumer)) {
              animations.add(consumer);
              pending.push(consumer);
            }
          }
        }
      }
      const { spatialLevels, verifyLevels } = await import("./spatialLevels");
      const levels = spatialLevels(scenes);
      const variants = Object.values(authoring.preparationSets ?? {}).flatMap(
        (set) => set.models ?? [],
      );
      const selected = new Set([
        ...variants.map((v) => v.path),
        ...levels.flatMap((level) => [level.exact, level.base]),
      ]);
      for (const { file, asset } of references) {
        if (file.startsWith(assetFiles.folder) && file.endsWith(".lod")) {
          selected.add(file.slice(assetFiles.folder.length));
          selected.add(asset);
        }
      }
      const edited = indexMotions(motions, assetFiles.folder, sources);
      const readModelSource = levelSourceReader(sources, edited, capture);
      const models = new Map<string, ConvertedAsset>();
      const placed = new Set(
        sceneAssets(Object.values(scenes))
          .filter(({ asset }) => asset === "model3d")
          .map(({ path }) => path),
      );
      const voxel = authoring.dataKinds.some((kind) => kind.suffix === ".voxel");
      // Releases defer model validation until the target bundle selects its compositions.
      const previews =
        target === "dev" && hasModelTools(project) ? effectModels(effects.values()) : undefined;
      for (const [path, file] of sources) {
        const sidecar = edited.get(path);
        const readModelAnimation = linked.has(path);
        const recipe = voxel && path.endsWith(".voxel");
        const layers = previews?.get(path);
        if (
          !selected.has(path) &&
          !layers &&
          !sidecar &&
          !readModelAnimation &&
          !(voxel && placed.has(path))
        )
          continue;
        if (selected.has(path)) await capture(file);
        const frozen = selectedBytes.get(file);
        const content = frozen
          ? new Blob([frozen])
          : recipe
            ? new Blob([await readText(file)])
            : Bun.file(file);
        const result = await assets
          .convert(path, content, {
            project,
            target: platform,
            scenes,
            readModelSource,
            readModelAnimation,
            ...(sidecar && { motion: sidecar.motion }),
          })
          .catch((error: unknown) => {
            if (!(error instanceof Error)) throw error;
            throw new DocumentError({
              issues: [
                {
                  file: sidecar?.file ?? assetFiles.folder + path,
                  path: "",
                  message: error.message,
                },
              ],
            });
          });
        if (!result.changes.length) {
          throw new Error(`[models] ${path}: enable @takten/media/models in takten.json`);
        }
        if (layers) await checkEffectModel(path, result, layers);
        models.set(path, result);
      }
      await verifyLevels(project.root, levels, models);
      for (const variant of variants) {
        const asset = models.get(variant.path);
        if (!asset)
          throw new Error(target + " preparationSets " + variant.id + ": missing " + variant.path);
        const descriptor = readModelDescriptor3D(variant.path, await asset.file.content.json());
        validateModelSelection3D(
          target + " preparationSets " + variant.id + " " + variant.path,
          descriptor,
          variant,
        );
      }
      return { assets: models, animations, sprites: base.filter((asset) => asset.sprite) };
    },
  );
  const preparationInputs: string[] = [];
  const presentation =
    authoring.preparationSets &&
    (await presentationModule(
      authoring.preparationSets,
      sources,
      target,
      selectedBytes,
      documents.models,
      (file, bytes) => {
        const path = problemFile(project, file);
        preparationInputs.push(path);
        recordBakeInput?.(path, bytes);
      },
    ));
  const root = realpathSync(project.root);
  // Keep the bytes validated above even if a source is saved during importer work.
  const effectFiles = new Map<string, string>();
  for (const [path, file] of sources) {
    const text = texts.get(file);
    if (text && isEffectAsset(path)) effectFiles.set(path, await text);
  }
  const authoringSources = authoring.sources
    .map((path) => relative(root, path).replaceAll("\\", "/"))
    .filter(isProjectInput);
  if (
    recordBakeInput &&
    (presentation ||
      authoring.navigation3D?.length ||
      modules?.has("collision") ||
      documents.effects.size)
  ) {
    for (const file of authoringSources) {
      const bytes = authoring.files.get(join(root, file));
      if (bytes) recordBakeInput(file, bytes);
    }
  }
  return {
    ...documents,
    ...(presentation && { presentationModule: presentation }),
    effectFiles,
    authoringSources: [...authoringSources, ...preparationInputs],
    playedByCode: playedByCode(project, documents.effects),
  };
}
