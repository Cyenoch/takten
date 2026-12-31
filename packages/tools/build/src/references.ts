import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { CLIP_SUFFIX, MACHINE_SUFFIX, TIMELINE_SUFFIX } from "@takten/animation/documents";
import { VFX_SUFFIX, VFX_LIBRARY_SUFFIX, type VfxUse } from "@takten/animation/vfx";
import { splitReference } from "@takten/assets";
import { AudioMixer } from "@takten/audio";
import type { ParticleProgramData } from "@takten/particles";
import { sceneAssets } from "@takten/scene/runtime";
import type { Project, Target } from "@takten/tools-host";

import { scanAssets, subpackageOf, type Asset } from "./assets";
import type { NamedAsset } from "./runtime/createGameApp";
import type { ConfiguredGame } from "./configuredGame";
import { hasModelTools } from "./modelSources";
import { extractJsStringLiterals } from "./overlayGate";
import type { GeneratedDocuments } from "./projectTypes";
import { checkEffectTarget, intern, type CompiledEffect } from "./visualEffects";

/** Files that can name an asset: code, and text formats such as scenes, atlases and bitmap fonts. */
const REFERRING_FILE =
  /\.(?:ts|tsx|js|mjs|json|scene|prefab|messages|atlas|fnt|plist|xml|csv|txt)$/;
const NOT_SOURCE = /(?:^|[/\\])(?:node_modules|dist)[/\\]/;

/** The texts among these files that can name an asset, by file. */
export function referringTexts(files: readonly (string | Asset)[]): Map<string, string> {
  const texts = new Map<string, string>();
  for (const input of files) {
    const { file, sprite } = typeof input === "string" ? { file: input, sprite: undefined } : input;
    if (REFERRING_FILE.test(file))
      texts.set(file, sprite?.content.toString("utf8") ?? readFileSync(file, "utf8"));
  }
  return texts;
}

/** Everything in `src`, and what is next to the entry of the game and below, if that is elsewhere. */
export function sourceFiles({ root, entry }: Project): string[] {
  const src = join(root, "src");
  const dirs = entry.startsWith(src + sep) ? [src] : [src, dirname(entry)];
  const files = dirs
    .filter(existsSync)
    .flatMap((dir) =>
      [...new Bun.Glob("**/*").scanSync({ cwd: dir, onlyFiles: true })]
        .filter((path) => !NOT_SOURCE.test(path))
        .map((path) => join(dir, path)),
    );
  return [...new Set(files)];
}

/** What "used" means for an asset. A path put together at runtime is not seen. */
export const isReferred = (asset: Asset, texts: ReadonlyMap<string, string>): boolean =>
  [...texts].some(([file, text]) => file !== asset.file && text.includes(asset.path));

const PLAYED = [
  [CLIP_SUFFIX, "animation"],
  [MACHINE_SUFFIX, "stateMachine"],
  [TIMELINE_SUFFIX, "timeline"],
  [".particle.json", "particle"],
] as const;

/**
 * Clips, state machines, timelines and particle effects that the sources name, which no scene has to. Without those in
 * subpackages, and those that name something there, also through other files: at the start of a game it is not there
 * yet.
 */
export function playedByCode(
  project: Project,
  effects?: ReadonlyMap<string, CompiledEffect>,
): NamedAsset[] {
  const assets = scanAssets(project);
  const sources = referringTexts(sourceFiles(project));
  const texts = referringTexts(assets);
  const isInMainPackage = (asset: Asset, seen = new Set<Asset>()): boolean => {
    if (seen.has(asset)) return true;
    seen.add(asset);
    if (subpackageOf(project, asset.path) !== null) return false;
    const text = texts.get(asset.file);
    return (
      text === undefined ||
      assets.every((other) => !text.includes(other.path) || isInMainPackage(other, seen))
    );
  };
  // A file linked by a composition can reach textures through a registered recipe.
  // Select it with its resolved dependencies once the target code is available.
  const linked = new Set<string>();
  for (const effect of effects?.values() ?? []) {
    for (const path of effect.particleFiles.keys()) linked.add(path);
  }
  return assets.flatMap((asset) => {
    if (linked.has(asset.path)) return [];
    const kind = PLAYED.find(([suffix]) => asset.path.endsWith(suffix))?.[1];
    if (kind === undefined || !isReferred(asset, sources) || !isInMainPackage(asset)) return [];
    return [{ kind, path: asset.path }];
  });
}

async function bundledPaths(chunks: readonly Bun.BuildArtifact[], revisions?: ReadonlySet<string>) {
  const paths = new Set<string>();
  for (const chunk of chunks) {
    if (chunk.kind !== "entry-point" && chunk.kind !== "chunk") continue;
    for (const literal of extractJsStringLiterals(await chunk.text())) {
      if (revisions?.has(literal)) paths.add(literal);
      else if (literal.includes(".")) paths.add(splitReference(literal).file);
    }
  }
  return paths;
}

/** The same target-specific discovery bundles supply preloads for Play, replay and release. */
function startupEffects(
  project: Project,
  documents: GeneratedDocuments,
  paths: ReadonlySet<string>,
  selected = documents.effects,
): NamedAsset[] {
  const startup = [...documents.playedByCode];
  const particles = new Map<string, ReadonlySet<string>>();
  const consider = (kind: string, path: string, dependencies: ReadonlySet<string>) => {
    if (!paths.has(path) || subpackageOf(project, path) !== null) return;
    for (const file of dependencies) {
      if (subpackageOf(project, file) !== null) return;
    }
    startup.push({ kind, path });
  };
  for (const [path, effect] of documents.effects) {
    consider("vfx", path, selected.get(path)?.dependencies ?? effect.dependencies);
    for (const [file, dependencies] of effect.particleFiles) particles.set(file, dependencies);
  }
  for (const [file, dependencies] of particles) consider("particle", file, dependencies);
  return startup;
}

export async function bundledPreloads(
  project: Project,
  documents: GeneratedDocuments,
  chunks: readonly Bun.BuildArtifact[],
) {
  if (!documents.effects.size) return documents.playedByCode;
  return startupEffects(project, documents, await bundledPaths(chunks));
}

/** The first bundle has already applied platform overrides and removed dead branches.
 * Its generated documents deliberately omit VFX preloads until this selection is known. */
export async function selectEffectAssets(
  project: Project,
  documents: GeneratedDocuments,
  target: Target,
  configured: ConfiguredGame,
  chunks: readonly Bun.BuildArtifact[],
) {
  const selected = new Map<string, CompiledEffect>();
  const omitted = new Set<string>();
  for (const path of documents.effectFiles.keys()) {
    if (path.endsWith(VFX_LIBRARY_SUFFIX)) omitted.add(path);
  }
  const groups = documents.preparationGroups ?? [];
  const retained = await bundledPaths(chunks, new Set(groups.map((group) => group.revision)));
  for (const group of groups) {
    for (const path of group.candidates) omitted.add(path);
    if (!retained.has(group.revision)) continue;
    const where = target + " src/authoring.ts preparationSets." + group.name;
    for (const variant of group.variants) {
      const location = where + "." + variant.id;
      if (!configured.graphics3D) throw new Error(location + " requires graphics3D()");
      if (
        target === "native" &&
        (variant.kind !== "model" ||
          variant.passes.includes("pick") ||
          (variant.samples !== undefined && variant.samples !== 1))
      )
        throw new Error(
          location + " requires a native single-sample color or shadow model alternative",
        );
      if (variant.passes.includes("pick") && !configured.spatialPicking)
        throw new Error(location + " requires spatialPicking for the pick pass");
      if (variant.samples === 2 && configured.spatialWebGPU)
        throw new Error(location + " requires 2 samples, WebGPU supports 1 or 4");
      if (
        variant.kind === "particle" &&
        configured.spatialPrograms?.get(variant.path) !== variant.programRevision
      )
        throw new Error(
          location +
            ": register the selected particle recipe " +
            variant.path +
            " with spatialParticles",
        );
    }
    for (const { path, clips } of group.pools) {
      if (!configured.soundPools) throw new Error(where + "." + path + " requires audioPlugin()");
      if (configured.plan?.services[AudioMixer.key] === "silent")
        throw new Error(where + "." + path + ": silent audio cannot prepare decoded sound");
      const members = configured.soundPools.get(path) ?? [path];
      if (members.length !== clips.length || members.some((clip) => !clips.includes(clip)))
        throw new Error(
          where + "." + path + ": mixer pool differs from selected clips " + clips.join(", "),
        );
    }
    for (const path of group.dependencies) retained.add(path);
  }
  for (const path of configured.includedEffects ?? []) {
    if (!documents.effects.has(path)) {
      throw new Error(`[build] ${target} includedEffects names unknown composition "${path}"`);
    }
    retained.add(path);
  }
  const startup = new Set(retained);
  const compiled = new Map<string, string>();
  const libraries = new Map<
    string,
    { programs: ParticleProgramData[]; indices: Map<string, number> }
  >();
  function share(path: string, program: ParticleProgramData) {
    const library = libraries.get(path) ?? { programs: [], indices: new Map<string, number>() };
    libraries.set(path, library);
    return intern(library.programs, library.indices, program);
  }
  for (const { path } of sceneAssets(Object.values(documents.data)))
    retained.add(splitReference(path).file);
  const folder = relative(project.root, project.assetsDir).replaceAll("\\", "/") + "/";
  const particleFiles = new Map<string, readonly string[]>();
  for (const ref of documents.namedByData) {
    if (ref.file.endsWith(VFX_SUFFIX) || ref.file.endsWith(VFX_LIBRARY_SUFFIX)) {
      if (ref.path.startsWith("/definitions/")) omitted.add(splitReference(ref.asset).file);
      continue;
    }
    const path = splitReference(ref.asset).file;
    if (ref.file.startsWith(folder) && ref.file.endsWith(".particle.json")) {
      const particle = ref.file.slice(folder.length);
      particleFiles.set(particle, [...(particleFiles.get(particle) ?? []), path]);
    } else {
      retained.add(path);
    }
  }
  for (const [path, effect] of documents.effects) {
    for (const [file, dependencies] of effect.particleFiles)
      particleFiles.set(file, [...dependencies]);
    for (const dependency of effect.dependencies) omitted.add(dependency);
    if (retained.has(path)) {
      const profile = checkEffectTarget(effect, target, configured, hasModelTools(project), share);
      selected.set(path, profile);
      for (const dependency of profile.dependencies) retained.add(dependency);
      const { definitions: _definitions, uniforms: _uniforms, ...doc } = profile.doc;
      const layers = doc.layers.map((layer) => {
        const { source } = layer;
        if ("program" in source) {
          const reference = ({ id }: VfxUse) => ({ id });
          return {
            ...layer,
            ...(layer.material && { material: reference(layer.material) }),
            source: {
              ...source,
              program: reference(source.program),
              ...(source.fallback && { fallback: reference(source.fallback) }),
            },
          };
        }
        if (
          !("billboard" in source) ||
          typeof source.billboard === "string" ||
          !source.billboard.review
        )
          return layer;
        const { frames, portableOnly, review } = source.billboard;
        return {
          ...layer,
          source: { billboard: { frames, portableOnly, worldSize: review.height } },
        };
      });
      compiled.set(path, JSON.stringify({ ...doc, layers, executable: profile.executable }));
    } else {
      omitted.add(path);
    }
  }
  // Leave standalone emitters intact, including shared descendants of an omitted composition.
  for (const path of particleFiles.keys()) {
    if (!omitted.has(path)) retained.add(path);
  }
  for (const path of retained) {
    for (const dependency of particleFiles.get(path) ?? []) retained.add(dependency);
    if (!path.endsWith(VFX_LIBRARY_SUFFIX) || libraries.has(path)) omitted.delete(path);
  }
  for (const [path, { programs }] of libraries) compiled.set(path, JSON.stringify({ programs }));
  return {
    selected,
    omitted,
    compiled,
    playedByCode: startupEffects(project, documents, startup, selected),
  };
}
