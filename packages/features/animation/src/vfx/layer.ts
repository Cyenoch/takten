import { Assets, createDataAssets, type AssetsApi, type DataFiles } from "@takten/assets";
import { CurrentApp, FRAME_ORDER, type AnyAppBuilder, type Plugin } from "@takten/core";
import {
  bindParticleProgram,
  type CompiledParticleProgram,
  type ParticleProgramData,
  type ProgramSource,
} from "@takten/particles";
import type { QualityTier } from "@takten/render";
import { readCurve, sampleCurve } from "@takten/tween";
import { Context, Effect, Layer } from "effect";
import { bindVfxInputs, type VfxExecutable, type VfxProfileData } from "./executable";
import { readVfx } from "./document";
import { compileVfxGraphs } from "./graphs";
import { readVfxLibrary, vfxLibraryFiles, type VfxLibrary } from "./library";
import { portableFlipbook, selectVfxProfile, VFX_TIERS } from "./profile";
import type { Composition } from "./player";
import type { service } from "./plugin";
import type {
  SpatialFactory,
  VfxDoc,
  VfxInstance,
  VfxOptions,
  VfxPreview,
  VfxStartOptions,
} from "./types";

export interface VisualEffectsApi {
  /** Silent replay of authored inspection inputs, independent of the game clock. */
  trace(
    handle: number,
    options: VfxOptions | ((parameters: import("./types").VfxValues) => VfxOptions),
    trace: import("./types").VfxTrace,
  ): import("./types").VfxInspection;
  start(handle: number, options: VfxStartOptions): VfxInstance;
  play(handle: number, options: VfxOptions): () => void;
  /** Publish a single scratch handle after its complete dependency graph has validated. */
  prepare(doc: VfxDoc, file: string): Effect.Effect<number, unknown>;
  preview(handle: number, options: VfxOptions | VfxInstance): VfxPreview;
}

export class VisualEffects extends Context.Service<VisualEffects, VisualEffectsApi>()(
  "@takten/animation/VisualEffects",
) {}

export interface PluginOptions {
  readonly platform?: DataFiles;
  readonly spatial?: SpatialFactory;
  readonly sources?: Readonly<Record<string, ProgramSource>>;
}

const registrations = new WeakMap<AnyAppBuilder, NonNullable<PluginOptions["sources"]>>();

/** Read the project's samplers in the configured bundle, without starting the game. */
export function registeredVfxSources(builder: AnyAppBuilder) {
  return registrations.get(builder);
}

/** Inspect binding declarations without sampling game state during configuration. */
export function configuredVfxSources(builder: AnyAppBuilder) {
  const sources = registeredVfxSources(builder);
  if (!sources) return;
  return Object.fromEntries(
    Object.entries(sources).map(([name, { kind, space, access }]) => [
      name,
      { kind, ...(space !== undefined && { space }), ...(access !== undefined && { access }) },
    ]),
  );
}

declare const ENGINE_VFX_AUTHORING: boolean | undefined;

type Profile = { doc: VfxDoc; graphs: ReturnType<typeof bindVfxInputs> };
export interface GraphResources {
  readonly portable?: Composition;
  readonly profiles: ReadonlyMap<QualityTier, Profile>;
  readonly graphs: Profile["graphs"];
  readonly sources: Readonly<Record<string, ProgramSource>>;
}

type Needs = <T>(ask: () => T) => T;
type Selection = ReadonlyMap<QualityTier, VfxDoc>;

function createAuthoring(assets: AssetsApi, platform?: DataFiles) {
  const files = createDataAssets(assets, "vfxlib", readVfxLibrary, platform);
  const prepare = Effect.fn("VisualEffects.authoring")(function* (
    selected: Selection,
    file: string,
    needs: Needs,
  ) {
    const libraries = new Map<string, VfxLibrary>();
    const handles: number[] = [];
    const profiles = new Map<QualityTier, Profile>();
    const paths = new Set<string>();
    for (const [tier, doc] of selected) {
      const requests = vfxLibraryFiles(doc, libraries);
      for (;;) {
        const next = yield* Effect.try({ try: () => requests.next(), catch: (cause) => cause });
        if (next.done) break;
        const path = next.value;
        const handle = needs(() => files.file(path));
        handles.push(handle);
        yield* assets.whenLoaded([handle]);
        const library = files.get(handle);
        if (!library) return yield* Effect.fail(new Error(file + ": missing library " + path));
        libraries.set(path, library);
      }
      const graphs = yield* Effect.try({
        try: () => compileVfxGraphs(doc, file, libraries, {}, tier),
        catch: (cause) => cause,
      });
      profiles.set(tier, { doc, graphs });
      for (const path of graphs.dependencies) if (!libraries.has(path)) paths.add(path);
    }
    return { profiles, handles, paths };
  });
  return { readVfx, prepare, release: files.release };
}

export function loadCompositions(
  assets: AssetsApi,
  options: PluginOptions,
  device: () => { compute: boolean; fallback: boolean; reason?: string },
  compile: (
    doc: VfxDoc,
    file: string,
    resources: GraphResources,
  ) => { composition: Composition; dependencies: number[] },
  validate: (composition: Composition) => void,
) {
  const authoring =
    typeof ENGINE_VFX_AUTHORING === "undefined" || ENGINE_VFX_AUTHORING
      ? createAuthoring(assets, options.platform)
      : undefined;
  const programFiles = createDataAssets(
    assets,
    "vfxPrograms",
    (root) =>
      root
        .at("programs")
        .list()
        .map((item) => {
          try {
            return bindParticleProgram(item.value as ParticleProgramData);
          } catch (cause) {
            return item.fail(String(cause));
          }
        }),
    options.platform,
  );
  const curves = createDataAssets(assets, "vfxCurve", readCurve, options.platform);
  const loadPrograms = Effect.fn("VisualEffects.loadPrograms")(function* (
    selected: Selection,
    file: string,
    needs: Needs,
    executable: VfxExecutable,
    device: "compute" | "portable",
  ) {
    const libraries = new Map<string, number>();
    const variants = new Map<QualityTier, VfxProfileData>();
    const paths = new Set<string>();
    for (const tier of selected.keys()) {
      const index = executable[device]?.[tier];
      const variant = index === undefined ? undefined : executable.variants[index];
      if (!variant || !Array.isArray(variant.curves) || !Array.isArray(variant.programs))
        return yield* Effect.fail(new Error(file + ": missing " + device + " program for " + tier));
      variants.set(tier, variant);
      for (const path of variant.curves) paths.add(path);
      for (const [, , path] of variant.programs)
        if (path && !libraries.has(path))
          libraries.set(
            path,
            needs(() => programFiles.file(path)),
          );
    }
    const handles = [...libraries.values()];
    yield* assets.whenLoaded(handles);
    const profiles = new Map<QualityTier, Profile>();
    const prepared = new Map<VfxProfileData, Profile["graphs"]>();
    const local = new Map<number, CompiledParticleProgram>();
    function bind(variant: VfxProfileData) {
      const programs = new Map<string, CompiledParticleProgram>();
      for (const [id, slot, path] of variant.programs) {
        let program = path ? programFiles.get(libraries.get(path)!)?.[slot] : local.get(slot);
        if (!path && !program && executable.programs[slot]) {
          program = bindParticleProgram(executable.programs[slot]);
          local.set(slot, program);
        }
        if (!program)
          throw new Error("layer " + id + ": missing program " + slot + " in " + (path ?? file));
        programs.set(id, program);
      }
      return bindVfxInputs(file, variant, programs);
    }
    yield* Effect.try({
      try: () => {
        for (const [tier, doc] of selected) {
          const variant = variants.get(tier)!;
          const graphs = prepared.get(variant) ?? bind(variant);
          prepared.set(variant, graphs);
          profiles.set(tier, { doc, graphs });
        }
      },
      catch: (cause) => new Error(file + ": " + String(cause), { cause }),
    });
    return { profiles, handles, paths };
  });
  const resolveDevice = Effect.fn("VisualEffects.resolveDevice")(function* (
    doc: VfxDoc,
    file: string,
    needs: Needs,
    compute: boolean,
    executable: VfxExecutable | undefined,
    reason?: string,
    portable?: Composition,
  ) {
    const tiers = doc.layers.some((layer) => "program" in layer.source)
      ? VFX_TIERS
      : (["high"] as const);
    const selected = yield* Effect.try({
      try: () =>
        new Map(
          tiers.map(
            (tier) => [tier, selectVfxProfile(doc, file, tier, compute, reason).doc] as const,
          ),
        ),
      catch: (cause) => cause,
    });
    const device = compute && doc.space === "spatial" ? "compute" : "portable";
    const { profiles, handles, paths } = executable
      ? yield* loadPrograms(selected, file, needs, executable, device)
      : yield* authoring!.prepare(selected, file, needs);
    const primary = profiles.get("high")!;
    const sources: Record<string, ProgramSource> = { ...options.sources };
    const { composition, dependencies } = yield* Effect.try({
      try: () =>
        needs(() =>
          compile(primary.doc, file, { graphs: primary.graphs, sources, profiles, portable }),
        ),
      catch: (cause) => cause,
    });
    dependencies.push(...handles);
    const named = new Map<string, number>();
    for (const path of paths) {
      const handle = needs(() => curves.file(path));
      named.set(path, handle);
      dependencies.push(handle);
    }
    yield* assets.whenLoaded(dependencies);
    for (const [path, handle] of named) {
      const curve = curves.get(handle);
      if (!curve) return yield* Effect.fail(new Error(file + ": missing curve " + path));
      const sample = {
        revision: JSON.stringify(curve),
        value: (t: number) => sampleCurve(curve, t),
      };
      sources[path] = { kind: "curve", sample: () => sample };
    }
    yield* Effect.try({
      try: () => {
        for (const { graphs } of profiles.values()) {
          for (const plan of graphs.programs.values()) plan.bindings.resolveHost(sources);
        }
      },
      catch: (cause) => cause,
    });
    return { composition, dependencies };
  });
  const resolve = Effect.fn("VisualEffects.resolve")(function* (
    doc: VfxDoc,
    file: string,
    needs: Needs,
    executable?: VfxExecutable,
  ) {
    const { compute, fallback, reason } = device();
    const dual =
      compute &&
      fallback &&
      doc.space === "spatial" &&
      doc.layers.some(
        (layer) =>
          portableFlipbook(layer) ||
          ("program" in layer.source && layer.source.execution === "compute"),
      );
    // Publish both dependency sets together. A device can disappear while a file is loading.
    const portable = dual
      ? yield* resolveDevice(doc, file, needs, false, executable, "WebGPU device lost")
      : undefined;
    const result = yield* resolveDevice(
      doc,
      file,
      needs,
      compute,
      executable,
      reason,
      portable?.composition,
    );
    if (portable) {
      yield* Effect.try({ try: () => validate(portable.composition), catch: (cause) => cause });
      result.dependencies.push(...portable.dependencies);
    }
    return result;
  });
  const binding = assets.setLoader<Composition>("vfx", {
    load: (file, needs) =>
      Effect.gen(function* () {
        if (!options.platform) return yield* Effect.fail(new Error("Missing platform for " + file));
        const text = yield* options.platform.fetchText(file);
        const { doc, executable } = yield* Effect.try({
          try: () => {
            const raw: unknown = JSON.parse(text);
            if (raw && typeof raw === "object" && "executable" in raw) {
              const { executable, ...doc } = raw as VfxDoc & { executable: VfxExecutable };
              if (
                doc.formatVersion !== 2 ||
                !Array.isArray(doc.layers) ||
                !Array.isArray(executable?.programs) ||
                !Array.isArray(executable.variants)
              )
                throw new Error(file + ": invalid compiled effect");
              return { doc, executable };
            }
            if (!authoring) throw new Error(file + ": expected a compiled effect");
            return { doc: authoring.readVfx(raw, file), executable: undefined };
          },
          catch: (cause) => cause,
        });
        const { composition } = yield* resolve(doc, file, needs, executable);
        yield* Effect.try({ try: () => validate(composition), catch: (cause) => cause });
        return composition;
      }),
    // All compiled state belongs to the generation, including its dependency set.
    fileChanged() {},
    unload() {},
  });
  let revision = 0;
  const prepare = Effect.fn("VisualEffects.prepare")(function* (doc: VfxDoc, file: string) {
    const request = ++revision;
    if (!authoring) return yield* Effect.fail(new Error(file + ": preview requires authoring"));
    const source = yield* Effect.try({
      try: () => authoring.readVfx(doc, file),
      catch: (cause) => cause,
    });
    const { composition, dependencies } = yield* resolve(source, file, (ask) => ask());
    return yield* Effect.try({
      try: () => {
        if (request !== revision) throw new Error(file + ": preview superseded");
        validate(composition);
        return binding.replace("inline:vfx-preview", () => composition, dependencies);
      },
      catch: (cause) => cause,
    });
  });
  return {
    binding,
    prepare,
    release() {
      binding.release();
      authoring?.release();
      programFiles.release();
      curves.release();
    },
  };
}

export function provideVisualEffects(options: PluginOptions, make: typeof service): Plugin {
  return {
    name: "visualEffects",
    requires: ["assets"],
    build(b) {
      if (options.sources) registrations.set(b, options.sources);
      let runtime: ReturnType<typeof service>;
      b.provide(VisualEffects, {
        backend: "builtin",
        capabilities: {
          deterministic: true,
          rollback: true,
          extra: { spatial: !!options.spatial, files: !!options.platform },
        },
        layer: Layer.effect(
          VisualEffects,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const assets = yield* Assets;
            runtime = make(app, assets, options);
            yield* Effect.addFinalizer(() => Effect.sync(runtime.release));
            return runtime.api;
          }),
        ),
      });
      b.presentationFrame("visualEffects", () => runtime.frame, FRAME_ORDER.effects);
      b.presentationFrame("visualEffectAdmissions", () => runtime.finish, 1);
      if (options.spatial)
        b.presentationFrame(
          "visualEffectModels",
          () => runtime.retireReplacedModels,
          FRAME_ORDER.draw - 1,
        );
    },
  };
}
