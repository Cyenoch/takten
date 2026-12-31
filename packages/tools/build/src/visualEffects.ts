import {
  VFX_SUFFIX,
  VFX_LIBRARY_SUFFIX,
  VFX_TIERS,
  portableFlipbook,
  selectVfxProfile,
  compileVfxGraphs,
  compileVfxVariants,
  validateVfxBudget,
  type VfxDoc,
  type VfxExecutable,
  type VfxProfileData,
  type VfxLibrary,
} from "@takten/animation/vfx";
import { rigidGeometry } from "@takten/animation/vfx/spatial";
import {
  DataError,
  DataReader,
  isAddress,
  readModelDescriptor3D,
  splitReference,
} from "@takten/assets";
import type { DataRoot } from "@takten/commands";
import type {
  ParticleProgramData,
  ParticleEffect,
  ParticleEffectDef,
  ParticleEffectsInput,
} from "@takten/particles";
import { computeLayerIssue } from "@takten/particles/compute";
import {
  checkedNames,
  noNames,
  particleKind,
  particleRecipeEntries,
  readEffect,
} from "@takten/particles/authoring";
import { DocumentError, jsonPointer } from "@takten/scene";
import { platformOf, type Target } from "@takten/tools-host";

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
  readonly baseDependencies: ReadonlySet<string>;
  readonly libraries: ReadonlyMap<string, VfxLibrary>;
  readonly particles: ReadonlyMap<string | ParticleEffectDef, ParticleEffect>;
}

// Qualities commonly differ only in scheduling. Share identical instruction streams.
export function intern<T>(data: T[], indices: Map<string, number>, item: T) {
  const key = JSON.stringify(item);
  const existing = indices.get(key);
  if (existing !== undefined) return existing;
  const index = data.push(item) - 1;
  indices.set(key, index);
  return index;
}

export function checkEffectTarget(
  effect: CompiledEffect,
  target: Target,
  configured: ConfiguredGame,
  models: boolean,
  share: (path: string, program: ParticleProgramData) => number,
) {
  const { file, doc, bindings } = effect;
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
  const program = doc.layers.findIndex(({ source }) => "program" in source);
  if (doc.space === "spatial" && program >= 0 && !configured.visualEffects?.programs)
    fail("particlesPlugin()", program);
  const compute =
    platformOf(target) === "web" &&
    !!configured.visualEffects?.particleCompute &&
    doc.space === "spatial";
  const devices = compute && configured.visualEffects?.webgl2Fallback ? [true, false] : [compute];
  const dependencies = new Set(effect.baseDependencies);
  const executable: VfxExecutable = {
    programs: [],
    variants: [],
    ...(compute && { compute: {} }),
    ...(devices.includes(false) && { portable: {} }),
  };
  const local = new Map<string, number>();
  const variants = new Map<string, number>();
  let selected = doc;
  try {
    for (const device of devices)
      for (const tier of program >= 0 ? VFX_TIERS : (["high"] as const)) {
        const profile = selectVfxProfile(doc, file, tier, device);
        if (!compute) selected = profile.doc;
        const graphs = compileVfxGraphs(profile.doc, file, effect.libraries, {}, tier);
        validateVfxBudget(
          profile.doc,
          file,
          (source) => effect.particles.get(source)!,
          undefined,
          graphs.programs,
          tier,
        );
        const curves = [...graphs.dependencies].filter((path) => !effect.libraries.has(path));
        for (const path of curves) dependencies.add(path);
        const programs: VfxProfileData["programs"][number][] = [];
        for (const { id, source } of profile.doc.layers) {
          if (!("program" in source)) continue;
          const data = graphs.programData.get(id)!;
          const library = source.program.library;
          if (library) {
            dependencies.add(library);
            programs.push([id, share(library, data), library]);
          } else {
            programs.push([id, intern(executable.programs, local, data)]);
          }
        }
        const variant = { ...graphs.inputs, curves, programs, locations: [...graphs.locations] };
        const tiers = device ? executable.compute! : executable.portable!;
        tiers[tier] = intern(executable.variants, variants, variant);
        const sources = { ...configured.visualEffects?.sources };
        for (const path of graphs.dependencies)
          if (path.endsWith(".curve.json")) sources[path] = { kind: "curve" };
        for (const { id, source } of profile.doc.layers) {
          if ("billboard" in source && typeof source.billboard === "object")
            for (const frame of source.billboard.frames)
              dependencies.add(splitReference(frame).file);
          if (!("program" in source)) continue;
          const failProgram = (reason: string) =>
            fail(
              tier + " " + reason,
              doc.layers.findIndex((layer) => layer.id === id),
            );
          const plan = graphs.programs.get(id)!;
          if (source.execution !== "compute") {
            try {
              plan.bindings.resolveHost(sources);
            } catch (error) {
              if (!(error instanceof Error)) throw error;
              failProgram("visualEffectsPlugin({ sources }): " + error.message);
            }
            continue;
          }
          const issue = computeLayerIssue(plan);
          if (issue) failProgram(issue);
        }
      }
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    problem(file, jsonPointer(error.path.map(String)), target + " " + error.reason);
  }
  if (compute && devices.length === 1) {
    selected = {
      ...doc,
      layers: doc.layers
        .filter((layer) => !portableFlipbook(layer))
        .map((layer) => {
          const { source } = layer;
          if (
            !("program" in source) ||
            !source.fallback ||
            (source.computeTiers && source.computeTiers.length < VFX_TIERS.length)
          )
            return layer;
          const strict = { ...source };
          delete strict.fallback;
          return { ...layer, source: strict };
        }),
    };
  }
  const result = { ...effect, doc: selected, dependencies, executable };
  for (const { output } of recipeOutputs(selected, effect.libraries)) {
    const asset = output.kind === "mesh" ? output.model : output.texture;
    if (asset && !isAddress(asset)) dependencies.add(splitReference(asset).file);
  }
  if (!models) {
    const use = effectModelSources(result).next().value;
    if (use)
      problem(
        use.library ?? file,
        use.path + "/model",
        `${target} layer "${use.id}" requires @takten/media/models`,
      );
  }
  return result;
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
  const libraries = new Map<string, VfxLibrary>();
  for (const path of assets.paths) {
    if (!path.endsWith(VFX_LIBRARY_SUFFIX)) continue;
    const library = parsed.get(assets.folder + path);
    if (!library) problem(assets.folder + path, "", "expected a VFX library");
    libraries.set(path, library as unknown as VfxLibrary);
  }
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
    const include = (name: string, pointer: string, owner = file) => {
      if (isAddress(name)) return;
      const asset = splitReference(name).file;
      if (!files.has(asset)) problem(owner, pointer, `missing effect dependency "${asset}"`);
      dependencies.add(asset);
      for (const files of ancestors) files.add(asset);
    };
    for (const ref of references.get(file) ?? []) {
      if (
        ref.path.startsWith("/layers/") &&
        !ref.path.endsWith("/library") &&
        !ref.path.includes("/billboard/frames/")
      )
        include(ref.asset, ref.path);
    }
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
      if ("model" in source && !/\.(?:glb|voxel|lod)$/i.test(source.model)) {
        problem(
          file,
          `/layers/${i}/source/model`,
          `layer "${id}": expected a .glb, .voxel or .lod model`,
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
      const variants = compileVfxVariants(doc, file, libraries);
      validateVfxBudget(doc, file, resolve, undefined, variants[0]!.programs);
      // Frame sequences and graph inputs belong to the composition, outside the last particle chain.
      ancestors.length = 0;
      const baseDependencies = new Set(dependencies);
      // Check every authored alternative here. Publication retains only the selected profiles.
      for (const { output, path, library } of recipeOutputs(doc, libraries)) {
        if (output.kind === "mesh") include(output.model, path + "/model", library);
        else if (output.texture) include(output.texture, path + "/texture", library);
      }
      for (const ref of references.get(file) ?? [])
        if (ref.path.includes("/billboard/frames/")) include(ref.asset, ref.path);
      for (const graphs of variants)
        for (const path of graphs.dependencies) include(path, "/definitions");
      effects.set(path, {
        file,
        doc,
        dependencies,
        bindings,
        particleFiles,
        baseDependencies,
        libraries,
        particles,
      });
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      problem(file, jsonPointer(error.path.map(String)), error.reason);
    }
  }
  return { effects, namedByData: named };
}

function* recipeOutputs(doc: VfxDoc, libraries: ReadonlyMap<string, VfxLibrary>) {
  for (const { source, id } of doc.layers) {
    if (!("program" in source)) continue;
    for (const ref of [source.program, source.fallback]) {
      if (!ref) continue;
      const owner = ref.library ? libraries.get(ref.library) : doc;
      const def = owner?.definitions?.[ref.id];
      if (def?.kind !== "emitter" || !def.recipe) continue;
      for (const [i, output] of def.recipe.outputs.entries())
        yield {
          id,
          output,
          path: `/definitions/${ref.id}/recipe/outputs/${i}`,
          library: ref.library,
        };
    }
  }
}

function* effectModelSources({ doc, libraries }: CompiledEffect) {
  for (const [index, { source, id }] of doc.layers.entries()) {
    if ("model" in source)
      yield { id, source, path: `/layers/${index}/source`, library: undefined };
  }
  for (const { id, output, path, library } of recipeOutputs(doc, libraries)) {
    if (output.kind === "mesh")
      yield {
        id,
        source: { model: output.model, slot: output.slot, scene: undefined },
        path,
        library,
      };
  }
}

export function effectModels(effects: Iterable<CompiledEffect>) {
  const owners = new Map<string, Set<CompiledEffect>>();
  for (const effect of effects) {
    for (const { source } of effectModelSources(effect)) {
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
  for (const effect of effects) {
    for (const use of effectModelSources(effect)) {
      const { id, source, path } = use;
      if (source.model !== model) continue;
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
        problem(use.library ?? effect.file, `${path}/${field}`, error.message);
      }
    }
  }
}
