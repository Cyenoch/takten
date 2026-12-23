import { VFX_SUFFIX, validateVfxBudget, type VfxDoc } from "@takten/animation/vfx";
import { rigidGeometry } from "@takten/animation/vfx/spatial";
import {
  DataError,
  DataReader,
  isAddress,
  readModelDescriptor3D,
  splitReference,
} from "@takten/assets";
import type { DataRoot } from "@takten/commands";
import type { ParticleEffect, ParticleEffectDef, ParticleEffectsInput } from "@takten/particles";
import {
  checkedNames,
  noNames,
  particleKind,
  particleRecipeEntries,
  readEffect,
} from "@takten/particles/authoring";
import { DocumentError, jsonPointer } from "@takten/scene";
import type { Target } from "@takten/tools-host";

import type { ConvertedAsset } from "./assets";
import type { ConfiguredGame } from "./configuredGame";
import type { NamedByData, TextFiles } from "./sceneCompiler";

export interface CompiledEffect {
  readonly file: string;
  readonly doc: VfxDoc;
  /** Logical files only. Registered names are never paths in the package. */
  readonly dependencies: ReadonlySet<string>;
  /** Includes indirect bindings reached through onDeath, attributed to their first layer. */
  readonly bindings: ReadonlyMap<string, { index: number; recipe?: string }>;
  /** The subset needed when code requests a particle directly. */
  readonly particleFiles: ReadonlyMap<string, ReadonlySet<string>>;
}

export function checkEffectTarget(
  { file, doc, bindings }: CompiledEffect,
  target: Target,
  configured: ConfiguredGame,
  models: boolean,
) {
  const fail = (missing: string, index = 0) =>
    problem(
      file,
      doc.layers[index] ? `/layers/${index}/source` : "/space",
      `${target} layer "${doc.layers[index]?.id ?? doc.space}" requires ${missing}`,
    );
  if (configured.failure) fail(`a valid game configuration: ${configured.failure.message}`);
  if (!configured.visualEffects?.files) fail("visualEffectsPlugin({ platform })");
  if (doc.space === "planar") {
    const particles = configured.particles;
    if (!particles) {
      return fail(
        `particlesPlugin() and ${target === "native" ? "nativeParticles" : "pixiParticles"}()`,
      );
    }
    for (const [name, { index, recipe }] of bindings) {
      const runtime = particles.recipes.get(name);
      if (recipe !== undefined) {
        if (runtime !== recipe)
          fail(
            `recipe "${name}" registered in particlesPlugin({ effects }) with the same definition as src/authoring.ts`,
            index,
          );
      } else if (runtime !== undefined) {
        fail(`particle file "${name}" but a runtime recipe shadows that file`, index);
      } else if (!particles.files) {
        fail(`particlesPlugin({ platform }) to load "${name}"`, index);
      }
    }
  }
  if (doc.space === "spatial" && (!configured.graphics3D || !configured.visualEffects?.spatial)) {
    fail("graphics3D(), presentationEntities and visualEffectsPlugin({ spatial: spatialEffects })");
  }
  const index = doc.layers.findIndex(({ source }) => "model" in source);
  if (index >= 0 && !models) {
    problem(
      file,
      `/layers/${index}/source/model`,
      `${target} layer "${doc.layers[index]!.id}" requires @takten/media/models`,
    );
  }
}

function problem(file: string, path: string, message: string): never {
  throw new DocumentError({ issues: [{ file, path, message }] });
}

function registeredEffects(input: ParticleEffectsInput, files: ReadonlySet<string>) {
  const recipes = new Map<string, ParticleEffectDef>();
  for (const [name, def] of particleRecipeEntries(input)) {
    const fail = (message: string) => problem("src/authoring.ts", "/particleEffects", message);
    if (!name?.trim()) fail("particleEffects needs a named recipe for every array entry");
    if (name.endsWith(particleKind.suffix) && files.has(name))
      fail(`recipe "${name}" conflicts with a particle file`);
    const previous = recipes.get(name);
    if (previous && JSON.stringify(previous) !== JSON.stringify(def)) {
      fail(`recipe "${name}" is registered with different definitions`);
    }
    recipes.set(name, def);
  }
  return recipes;
}

/** Bind the same normalized asset documents used by commands, including target overrides. */
export function compileVisualEffects(
  assets: TextFiles,
  parsed: ReadonlyMap<string, DataRoot>,
  input: ParticleEffectsInput = [],
  named: readonly NamedByData[],
) {
  const effects = new Map<string, CompiledEffect>();
  const paths = assets.paths.filter((path) => path.endsWith(VFX_SUFFIX));
  if (!paths.length) return { effects, namedByData: named };
  const files = new Set(assets.paths);
  const recipes = registeredEffects(input, files);
  const particles = new Map<string | ParticleEffectDef, ParticleEffect>();
  const references = new Map<string, NamedByData[]>();
  for (const ref of named) {
    const list = references.get(ref.file) ?? [];
    list.push(ref);
    references.set(ref.file, list);
  }
  for (const path of paths) {
    const file = assets.folder + path;
    const doc = parsed.get(file) as unknown as VfxDoc;
    if (!doc) problem(file, "", "the project data kind must match this visual effect");
    const dependencies = new Set<string>();
    const bindings = new Map<string, { index: number; recipe?: string }>();
    const particleFiles = new Map<string, Set<string>>();
    const ancestors: Set<string>[] = [];
    let layerIndex: number | undefined;
    const include = (name: string, pointer: string) => {
      if (isAddress(name)) return;
      const asset = splitReference(name).file;
      if (!files.has(asset)) problem(file, pointer, `missing effect dependency "${asset}"`);
      dependencies.add(asset);
      for (const files of ancestors) files.add(asset);
    };
    for (const ref of references.get(file) ?? []) include(ref.asset, ref.path);
    for (const [i, { id, source }] of doc.layers.entries()) {
      if ("recipe" in source && !recipes.has(source.recipe)) {
        problem(
          file,
          `/layers/${i}/source/recipe`,
          `layer "${id}": unknown recipe "${source.recipe}" in src/authoring.ts particleEffects`,
        );
      }
      if ("particle" in source && !source.particle.endsWith(particleKind.suffix)) {
        problem(
          file,
          `/layers/${i}/source/particle`,
          `layer "${id}": expected a ${particleKind.suffix} file`,
        );
      }
      if ("model" in source && !/\.(?:glb|voxel)$/i.test(source.model)) {
        problem(
          file,
          `/layers/${i}/source/model`,
          `layer "${id}": expected a .glb or .voxel model`,
        );
      }
    }
    const resolve = (source: string | ParticleEffectDef, index: number) => {
      if (layerIndex !== index) {
        ancestors.length = 0;
        layerIndex = index;
      }
      const recipe = typeof source === "string" ? recipes.get(source) : source;
      const asset = typeof source === "string" && !recipe ? source : undefined;
      if (asset !== undefined && !asset.endsWith(particleKind.suffix)) {
        throw new Error(`unknown particle recipe or file "${asset}"`);
      }
      const data = asset === undefined ? recipe : parsed.get(assets.folder + asset);
      if (!data) throw new Error(`missing onDeath.effect or particle file "${source}"`);
      if (typeof source === "string" && !bindings.has(source)) {
        bindings.set(source, { index, ...(recipe && { recipe: JSON.stringify(recipe) }) });
      }
      if (asset !== undefined) {
        include(asset, "/onDeath/effect");
        const children = particleFiles.get(asset) ?? new Set<string>();
        particleFiles.set(asset, children);
        ancestors.push(children);
        for (const ref of references.get(assets.folder + asset) ?? []) {
          if (ref.path.endsWith("/onDeath/effect")) continue;
          include(ref.asset, ref.path);
        }
      }
      let effect = particles.get(source);
      if (!effect) {
        const label = typeof source === "string" ? source : "inline onDeath.effect";
        effect = readEffect(new DataReader(data, label), recipe ? noNames : checkedNames, !!recipe);
        particles.set(source, effect);
      }
      for (const texture of effect.textures) include(texture, "/textures");
      return effect;
    };
    try {
      validateVfxBudget(doc, file, resolve);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      problem(file, jsonPointer(error.path.map(String)), error.reason);
    }
    effects.set(path, { file, doc, dependencies, bindings, particleFiles });
  }
  return { effects, namedByData: named };
}

export function effectModels(effects: Iterable<CompiledEffect>) {
  const owners = new Map<string, Set<CompiledEffect>>();
  for (const effect of effects) {
    for (const { source } of effect.doc.layers) {
      if (!("model" in source)) continue;
      const users = owners.get(source.model) ?? new Set<CompiledEffect>();
      users.add(effect);
      owners.set(source.model, users);
    }
  }
  return owners;
}

export async function checkEffectModel(
  model: string,
  converted: ConvertedAsset,
  effects: Iterable<CompiledEffect>,
) {
  const descriptor = readModelDescriptor3D(model, await converted.file.content.json());
  for (const { file, doc } of effects) {
    for (const [index, { id, source }] of doc.layers.entries()) {
      if (!("model" in source) || source.model !== model) continue;
      try {
        rigidGeometry(`layer "${id}" model "${model}"`, descriptor, source);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        const field =
          source.scene && !descriptor.scenes.includes(source.scene)
            ? "scene"
            : source.slot
              ? "slot"
              : "model";
        problem(file, `/layers/${index}/source/${field}`, error.message);
      }
    }
  }
}
