import { rigidGeometry } from "@takten/animation/vfx/spatial";
import { readModelDescriptor3D, validateModelSelection3D } from "@takten/assets";
import { soundPoolPaths } from "@takten/audio";
import {
  defineEffect3D,
  effect3DAssets,
  effect3DRevision,
  emitParticleProgram,
} from "@takten/particles";
import { renderVariant, type RenderVariant, type SurfaceProgram } from "@takten/render";
import type { Project } from "@takten/tools-host";
import { subpackageOf, type AssetTarget, type PreparedModels } from "./assets";
import { bakeFingerprint } from "./bakes";
import { resolveInsideProject } from "./i18n";
import type { PreparationSets } from "./sceneCompiler";
import { compileSpatialShaderSource, discoverProjectShaders } from "./shaders";
import { modelResource } from "./spatialLevels";

export function preparationSelections(sets: PreparationSets, platform: AssetTarget) {
  const models = new Set<string>();
  const selections = Object.keys(sets)
    .sort()
    .map((name) => {
      const paths = new Set<string>();
      const declaration = sets[name]!;
      const alternative = platform === "dev" ? undefined : declaration.alternatives?.[platform];
      if (alternative && !alternative.reason?.trim())
        throw new Error(platform + " preparationSets." + name + ": missing alternative reason");
      const selected = alternative ?? declaration;
      const location = platform + " src/authoring.ts preparationSets." + name;
      for (const entry of [...(selected.models ?? []), ...(selected.materials ?? [])])
        models.add(entry.path);
      for (const entry of selected.particles ?? []) {
        try {
          emitParticleProgram(
            defineEffect3D(entry.recipe, entry.path, entry.space),
            entry.path,
            "cpu",
          );
        } catch (cause) {
          throw new Error(location + "." + entry.id + " " + entry.path + ": " + String(cause), {
            cause,
          });
        }
        for (const root of effect3DAssets(entry.recipe.outputs))
          if (root.asset === "model3d") models.add(root.path);
      }
      for (const set of [declaration, ...Object.values(declaration.alternatives ?? {})]) {
        for (const entry of set.models ?? []) paths.add(entry.path);
        for (const entry of set.materials ?? [])
          for (const path of [entry.path, entry.texture, entry.detail, entry.layers])
            if (path) paths.add(path);
        for (const entry of set.particles ?? [])
          for (const root of effect3DAssets(entry.recipe.outputs)) paths.add(root.path);
        for (const sound of set.sounds ?? []) {
          if (typeof sound === "string") paths.add(sound);
          else for (const path of soundPoolPaths(sound.path, sound)) paths.add(path);
        }
      }
      return { name, selected, paths, reason: alternative?.reason, location };
    });
  return { models, selections };
}

export interface PreparationGroup {
  readonly name: string;
  readonly revision: string;
  readonly variants: readonly RenderVariant[];
  readonly pools: readonly { path: string; clips: readonly string[] }[];
  readonly dependencies: readonly string[];
  readonly candidates: readonly string[];
}

/** Select from the same target-specific sources as the document compiler. */
export async function presentationModule(
  project: Project,
  declarations: ReturnType<typeof preparationSelections>,
  sources: ReadonlyMap<string, string>,
  target: string,
  capture: (file: string) => Promise<Uint8Array>,
  prepared: PreparedModels,
  record: (file: string) => void,
) {
  const { selections } = declarations;
  const index =
    prepared.spatialIndex &&
    "export const spatialIndex = " + JSON.stringify(prepared.spatialIndex) + " as const;\n";
  if (!selections.length) return index ? { source: index, groups: [] } : undefined;
  const resources = new Map<string, Awaited<ReturnType<typeof modelResource>>>();
  const groups: PreparationGroup[] = [];
  const entries = [];
  let managed: ReadonlySet<string> | undefined;
  let render = false,
    audio = false;
  for (const { name, selected, reason, location, paths } of selections) {
    const { models = [], materials = [], particles = [], sounds = [] } = selected;
    if (
      !name ||
      name === "__proto__" ||
      (!models.length && !materials.length && !particles.length && !sounds.length)
    )
      throw new Error(location + ": expected a named nonempty set");
    const ids = new Set<string>();
    const dependencies = new Set<string>();
    const need = async (path: string, id: string) => {
      dependencies.add(path);
      const existing = resources.get(path);
      if (existing) return existing.revision;
      const file = sources.get(path);
      if (!file) throw new Error(location + "." + id + ": missing dependency " + path);
      const bytes = await capture(file);
      record(file);
      const converted = prepared.assets.get(path);
      const source = converted?.file.levelSource;
      if (source) record(sources.get(source)!);
      const resource = converted
        ? await modelResource(project, path, converted)
        : {
            revision: bakeFingerprint(bytes),
            bytes: bytes.length,
            files: [path],
            subpackage: subpackageOf(project, path),
          };
      resources.set(path, resource);
      return resource.revision;
    };
    const variants: RenderVariant[] = [];
    const recipes = [
      ...models.map((entry) => ({ ...entry, kind: "model" as const })),
      ...materials.map((entry) => ({ ...entry, kind: "material" as const })),
      ...particles.map((entry) => ({ ...entry, kind: "particle" as const })),
    ];
    for (const variant of recipes) {
      const { id, path } = variant;
      const where = location + "." + id + " " + path;
      if (ids.has(id)) throw new Error(where + ": duplicate variant id");
      ids.add(id);
      const inputs = [JSON.stringify(variant)];
      if (variant.kind === "particle") {
        const { recipe, ...options } = variant;
        for (const root of effect3DAssets(recipe.outputs)) inputs.push(await need(root.path, id));
        for (const output of recipe.outputs) {
          if (output.kind !== "mesh") continue;
          const model = prepared.assets.get(output.model)!;
          rigidGeometry(
            where,
            readModelDescriptor3D(output.model, await model.file.content.json()),
            output,
          );
        }
        variants.push(
          renderVariant(
            {
              ...options,
              revision: bakeFingerprint(...inputs),
              programRevision: effect3DRevision(recipe),
            },
            where,
          ),
        );
        continue;
      }
      inputs.push(await need(path, id));
      const asset = prepared.assets.get(path);
      if (!asset) throw new Error(where + ": missing model");
      const descriptor = readModelDescriptor3D(path, await asset.file.content.json());
      if (variant.kind === "model") {
        validateModelSelection3D(where, descriptor, variant);
        variants.push(renderVariant({ ...variant, revision: bakeFingerprint(...inputs) }, where));
        continue;
      }
      const { shader, ...options } = variant;
      let program: SurfaceProgram | undefined;
      if (shader) {
        managed ??= new Set(discoverProjectShaders(project));
        if (!managed.has(shader)) throw new Error(where + ": missing shader " + shader);
        const file = resolveInsideProject(project, shader, "shaders");
        const bytes = await capture(file);
        record(file);
        program = compileSpatialShaderSource(new TextDecoder().decode(bytes), shader);
        inputs.push(program.sourceHash);
      }
      validateModelSelection3D(where, descriptor, {
        scene: options.scene,
        material: options.slot,
        blend: options.alphaMode === "blend",
        uv: program?.spatial.uv ?? !!options.texture,
        normal: program?.spatial.normal,
      });
      for (const file of [options.texture, options.detail, options.layers])
        if (file) inputs.push(await need(file, id));
      try {
        variants.push(
          renderVariant({ ...options, program, revision: bakeFingerprint(...inputs) }, where),
        );
      } catch (cause) {
        throw new Error(where + ": " + String(cause), { cause });
      }
    }
    const pools = [];
    for (const sound of sounds) {
      const path = typeof sound === "string" ? sound : sound.path;
      const clips = typeof sound === "string" ? [sound] : soundPoolPaths(path, sound);
      for (const clip of clips) await need(clip, path);
      pools.push({ path, clips });
    }
    const selectedResources = Object.fromEntries(
      [...dependencies].map((path) => [path, resources.get(path)!]),
    );
    const revision = bakeFingerprint(JSON.stringify([variants, pools, selectedResources, reason]));
    groups.push({
      name,
      revision,
      variants,
      pools,
      dependencies: [...dependencies],
      candidates: [...paths],
    });
    render ||= variants.length > 0;
    audio ||= pools.length > 0;
    entries.push([
      name,
      {
        variants,
        sounds: pools.map((pool) => pool.path),
        revision,
        resources: selectedResources,
        reason,
        target,
      },
    ]);
  }
  const source = [
    "// Generated from src/authoring.ts.",
    index ?? "",
    'import type { App } from "@takten/core";',
    'import { Effect } from "effect";',
    'import { prepared, prepareScoped, PreparationFailure, type Prepared } from "@takten/assets";',
    audio ? 'import { Assets } from "@takten/assets";' : "",
    render
      ? 'import { Render, type RenderProof } from "@takten/render";'
      : 'import type { RenderProof } from "@takten/render";',
    audio
      ? 'import { AudioMixer, type SoundProof } from "@takten/audio";'
      : 'import type { SoundProof } from "@takten/audio";',
    "export const preparationSets = " + JSON.stringify(Object.fromEntries(entries)) + " as const;",
    "const sets = preparationSets;",
    "export type PreparationSet = keyof typeof sets;",
    "export function prepareVariants<Name extends PreparationSet>(app: App, name: Name) {",
    "  return prepareScoped(name, Effect.gen(function* () {",
    '    if (!Object.hasOwn(sets, name)) return yield* new PreparationFailure({subject:name,reason:"capability",detail:"Unknown preparation set"});',
    "    const set = sets[name];",
    "    const leases: Prepared<readonly (RenderProof | SoundProof)[]>[] = [];",
    render
      ? `    if (set.variants.length) {
      const render = app.tryGet(Render);
      if (!render) return yield* new PreparationFailure({subject:name,reason:"capability",detail:"Render service unavailable"});
      leases.push(yield* render.prepare({variants: set.variants}));
    }`
      : "",
    audio
      ? `    if (set.sounds.length) {
      const mixer = app.tryGet(AudioMixer);
      const assets = app.tryGet(Assets);
      if (!mixer || !assets) return yield* new PreparationFailure({subject:name,reason:"capability",detail:"AudioMixer or Assets service unavailable"});
      leases.push(yield* mixer.prepareSounds(set.sounds.map(path => assets.declare("sound", path))));
    }`
      : "",
    "    const variants: (RenderProof | SoundProof)[] = [];",
    "    for (const lease of leases) {",
    "      const state = lease.inspect();",
    '      if (state.kind === "invalidated") return yield* new PreparationFailure({subject:name,reason:"invalidated",detail:state.reason});',
    "      variants.push(...state.evidence);",
    "    }",
    "    return prepared({set:name,revision:set.revision,variants}, () => {",
    '      for (const lease of leases) { const state = lease.inspect(); if (state.kind === "invalidated") return state.reason; }',
    "      return undefined;",
    "    });",
    "  }).pipe(Effect.mapError(cause => new PreparationFailure({",
    '    subject: cause._tag === "PreparationFailure" ? cause.subject : name,',
    '    reason: cause._tag === "PreparationFailure" ? cause.reason : "execution",',
    '    detail: name + ": " + (cause._tag === "PreparationFailure" ? cause.detail : cause.message), cause,',
    "  }))));",
    "}",
    "",
  ].join("\n");
  return { source, groups };
}
