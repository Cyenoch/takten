import type { PreparedModels } from "./assets";
import type { PreparationSets } from "./sceneCompiler";

/** Select from the same target-specific sources as the document compiler. */
export async function presentationModule(
  sets: PreparationSets,
  sources: ReadonlyMap<string, string>,
  target: string,
  selectedBytes: ReadonlyMap<string, Uint8Array>,
  prepared: PreparedModels,
  record?: (file: string, bytes: Uint8Array) => void,
) {
  const names = Object.keys(sets).sort();
  if (!names.length) return;
  const revisions = new Map<string, string>();
  const entries = [];
  let render = false,
    audio = false;
  for (const name of names) {
    const { models = [], sounds = [] } = sets[name]!;
    const location = target + " src/authoring.ts preparationSets." + name;
    if (!name || name === "__proto__" || (!models.length && !sounds.length))
      throw new Error(location + ": expected a named nonempty set");
    const identifiers = new Set<string>();
    const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify([models, sounds]));
    for (const path of [...models.map((model) => model.path), ...sounds]) {
      const file = sources.get(path);
      if (!file) throw new Error(location + ": missing dependency " + path);
      let revision = revisions.get(path);
      if (!revision) {
        const bytes = selectedBytes.get(file) ?? (await Bun.file(file).bytes());
        record?.(file, bytes);
        const hash = new Bun.CryptoHasher("sha256").update(bytes);
        const source = prepared.assets.get(path)?.file.levelSource;
        if (source) {
          const input = sources.get(source)!;
          const content = selectedBytes.get(input)!;
          record?.(input, content);
          hash.update(content);
        }
        revision = hash.digest("hex");
        revisions.set(path, revision);
      }
      digest.update(revision);
    }
    const variants = models.map((model) => {
      if (
        !model.id ||
        identifiers.has(model.id) ||
        !model.passes?.length ||
        model.passes.some((pass) => !["color", "pick", "shadow"].includes(pass))
      )
        throw new Error(location + ": invalid variant id or passes for " + model.path);
      identifiers.add(model.id);
      return { ...model, kind: "model", revision: revisions.get(model.path) };
    });
    render ||= variants.length > 0;
    audio ||= sounds.length > 0;
    entries.push([name, { variants, sounds, revision: digest.digest("hex") }]);
  }
  return [
    "// Generated from src/authoring.ts.",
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
    "const sets = " + JSON.stringify(Object.fromEntries(entries)) + " as const;",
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
    "  }));",
    "}",
    "",
  ].join("\n");
}
