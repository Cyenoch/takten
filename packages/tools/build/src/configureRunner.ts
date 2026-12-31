import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import { Worker } from "node:worker_threads";
import { VisualEffects, type configuredVfxSources } from "@takten/animation/vfx";
import type { configuredSoundPools } from "@takten/audio";
import type { AnyAppBuilder, AnyPlugin, Capabilities } from "@takten/core";
import type { PredictionProfile, configuredPrediction } from "@takten/net";
import type { configuredParticles } from "@takten/particles";
import { particleRecipeEntries } from "@takten/particles/authoring";
import { Physics3D } from "@takten/physics3d";
import { Render } from "@takten/render";
import { Platform, type PlatformApi } from "@takten/platform";
import { headlessPlatform } from "@takten/platform/headless";
import type { AssetValue, SceneLaunch } from "@takten/scene/runtime";
import type { Target } from "@takten/tools-host";
import { Cause, Context, Effect, Exit, Layer, Scope } from "effect";

import { asksForDevice, becomeDevice } from "./configureDevice";
import type { Guarded } from "./configureGuard";
import type { GameModule, GameStart } from "./runtime/createGameApp";

/**
 * The process that `configureGame` starts: bun configureRunner.ts <bundle> <target> <id of that process>. It only talks over IPC, because the
 * game prints what it likes.
 */

export interface Failure {
  readonly message: string;
  readonly stack: string;
  /** Asks for something that a device has and this process has not, so it says little about the game. */
  readonly device: boolean;
}

/** What the module in `configuredGame.ts` notes, where `stack` is that of the call. */
export interface Seen {
  readonly soundPools?: readonly (readonly [string, readonly string[]])[];
  readonly spatialPrograms?: readonly (readonly [string, string])[];
  readonly prediction?: PredictionProfile & { readonly remotePlayers: number };
  readonly geometry3D?: Capabilities["geometry3D"];
  readonly transform3D?: true;
  readonly animation?: true;
  readonly includedEffects?: readonly string[];
  readonly startupSubpackages?: readonly string[];
  readonly visualEffects?: {
    readonly files: boolean;
    readonly spatial: boolean;
    readonly programs?: true;
    readonly sources?: Readonly<Record<string, { kind: string; space?: string; access?: string }>>;
    readonly particleCompute?: true;
    readonly webgl2Fallback?: true;
  };
  readonly particles?: {
    readonly files: boolean;
    readonly recipes: readonly (readonly [string, string])[];
  };
  /** Absent when the game omitted the plugin, false when the chosen client cannot draw it. */
  readonly graphics3D?: boolean;
  readonly spatialPicking?: true;
  readonly spatialWebGPU?: true;
  readonly spatialLdr?: true;
  readonly fxaa?: true;
  readonly smaa?: true;
  readonly entry?: {
    readonly launch: SceneLaunch;
    readonly catalog: readonly {
      readonly id: string;
      readonly layout?: string;
      readonly embedded?: true;
      readonly params?: unknown;
    }[];
    readonly embeddedAssets: readonly AssetValue[];
  };
  readonly pixiRender: readonly {
    readonly stack: string;
    readonly backend: string;
    readonly ssr?: boolean;
    readonly ssil?: boolean;
  }[];
  readonly defineShader: readonly {
    readonly stack: string;
    readonly name: string;
    readonly hasWgsl: boolean;
  }[];
  /** Without an API of the game's own. */
  readonly wechatServices: readonly { readonly stack: string }[];
  readonly douyinServices: readonly { readonly stack: string }[];
  /** Read-only plugin/service/system snapshot captured from `builder.inspect()` without mutating state or opening devices. */
  readonly plan?: {
    readonly plugins: readonly string[];
    readonly pluginDependencies: Readonly<
      Record<
        string,
        {
          readonly requires: readonly string[];
          readonly includes: readonly string[];
          readonly isDefault?: true;
          readonly overridden?: true;
        }
      >
    >;
    readonly services: Readonly<Record<string, string>>;
    readonly providerOrder: readonly {
      readonly service: string;
      readonly backend: string;
      readonly plugin: string;
      readonly overridden?: true;
    }[];
    readonly overriddenServices: readonly string[];
    readonly cycleError?: string;
    readonly capabilities: Readonly<
      Record<
        string,
        {
          readonly deterministic?: boolean;
          readonly rollback?: boolean;
          readonly presentationOnly?: boolean;
        }
      >
    >;
    readonly systems: readonly {
      readonly phase: string;
      readonly name: string;
      readonly plugin: string;
    }[];
    readonly phases: readonly { readonly name: string; readonly plugin: string }[];
    readonly inputs?: readonly string[];
    readonly stepRate?: number;
    readonly deterministic?: boolean;
    readonly rollback?: boolean;
    readonly hasPresentationWorld: boolean;
  };
}

export type FromRunner =
  | { readonly type: "read"; readonly id: number; readonly path: string }
  | { readonly type: "result"; readonly seen: Seen; readonly failure?: Failure };

export interface ToRunner {
  readonly id: number;
  readonly bytes?: Uint8Array<ArrayBuffer>;
  readonly error?: string;
}

/** How long something may still fail that `configure` started and did not wait for. */
const LATE_MS = 1000;
/** Nothing in this process ends by itself before that of its parent. */
const FOREVER_MS = 2 ** 30;

const [bundle, target, parent] = process.argv.slice(2) as [string, Target, string];
const send = (message: FromRunner) => process.send?.(message);

const guarded: Guarded = { parent: Number(parent), folder: dirname(bundle) };
const guardUrl = existsSync(new URL("./configureGuard.ts", import.meta.url))
  ? new URL("./configureGuard.ts", import.meta.url)
  : new URL("./configureGuard.js", import.meta.url);
const guard = new Worker(guardUrl, { workerData: guarded });
guard.unref();
process.on("disconnect", () => guard.postMessage("end"));

// The place of an error in the game may be far below where it is thrown.
Error.stackTraceLimit = 100;
becomeDevice(target);

interface Read {
  resolve(bytes: Uint8Array<ArrayBuffer>): void;
  reject(message: string | undefined): void;
}
const reads = new Map<number, Read>();
/** The channel does not keep the process open, so that it ends when the game has nothing more to do. */
let waiting: Timer | undefined;
process.on("message", ({ id, bytes, error }: ToRunner) => {
  const read = reads.get(id);
  reads.delete(id);
  if (reads.size === 0) clearInterval(waiting);
  if (bytes) read?.resolve(bytes);
  else read?.reject(error);
});
process.channel?.unref();

let lastRead = 0;
async function readFile(path: string): Promise<Uint8Array<ArrayBuffer>> {
  if (/^https?:/i.test(path)) {
    throw new Error(`[platform/headless] cannot load "${path}": a build downloads nothing`);
  }
  if (reads.size === 0) waiting = setInterval(() => {}, FOREVER_MS);
  // Made here, because nothing of the game is in the stack when the answer comes.
  const error = new Error();
  const { promise, resolve, reject } = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
  const id = ++lastRead;
  reads.set(id, {
    resolve,
    reject: (message = "") => reject(Object.assign(error, { message })),
  });
  send({ type: "read", id, path });
  return promise;
}

const scope = Scope.makeUnsafe();
const platformCtx = Effect.runSync(Layer.buildWithScope(headlessPlatform({ readFile }), scope));
const platform = Context.get(platformCtx, Platform);
let seen: Seen = { pixiRender: [], defineShader: [], wechatServices: [], douyinServices: [] };
let isOver = false;

/** The game can throw anything, also what cannot be read. */
function describe(error: unknown, isDevice: boolean | undefined, extraStack?: string): Failure {
  try {
    const { message, stack } = error instanceof Error ? error : new Error(String(error));
    const device = isDevice ?? asksForDevice(target, error, () => readFileSync(bundle, "utf8"));
    const fullStack = extraStack ? `${String(stack)}\n${extraStack}` : String(stack);
    return { message: String(message), stack: fullStack, device };
  } catch {
    return { message: "it throws something that cannot be read", stack: "", device: false };
  }
}

async function finish(thrown?: {
  readonly error: unknown;
  readonly device?: boolean;
  readonly extraStack?: string | undefined;
}): Promise<void> {
  if (isOver) return;
  isOver = true;
  // Keep the process alive while async scope finalizers complete and until the parent ends it.
  setInterval(() => {}, FOREVER_MS);
  const closeExit = await Effect.runPromiseExit(
    Scope.close(scope, thrown ? Exit.fail(thrown.error) : Exit.void),
  );
  let failure = thrown && describe(thrown.error, thrown.device, thrown.extraStack);
  if (!failure && Exit.isFailure(closeExit)) {
    const error = Cause.squash(closeExit.cause);
    let extraStack: string | undefined;
    try {
      extraStack = Cause.prettyErrors(closeExit.cause)[0]?.stack;
    } catch {
      extraStack = undefined;
    }
    failure = describe(error, undefined, extraStack);
  }
  send({ type: "result", seen, ...(failure && { failure }) });
}

process.on("uncaughtException", (error) => {
  void finish({ error });
});
process.on("unhandledRejection", (error) => {
  void finish({ error });
});
let isConfigured = false;
process.on("beforeExit", () => {
  if (isConfigured) void finish();
  // Such as for a tap.
  else void finish({ error: new Error("it waits for something that never comes"), device: true });
});

// Not awaited by this module, which would keep a process open that has nothing left to do.
async function configure(): Promise<void> {
  try {
    const code = (await import(bundle)) as {
      readonly role?: "host" | "client";
      readonly prediction?: {
        readonly remotePlayers: number;
        readonly host?: () => AnyAppBuilder;
        readonly client?: () => AnyAppBuilder;
      };
      readonly configuredPrediction: typeof configuredPrediction;
      readonly game: GameModule;
      readonly configuredParticles: typeof configuredParticles;
      readonly configuredSoundPools: typeof configuredSoundPools;
      readonly configuredVfxSources: typeof configuredVfxSources;
      readonly start: GameStart;
      readonly seen: Seen;
      readonly defaultPlugins: readonly AnyPlugin[];
    };
    ({ seen } = code);
    if (code.role) {
      const { prediction, role } = code;
      const configure = prediction?.[role];
      if (typeof configure !== "function")
        throw new Error("prediction." + role + " is missing, expected an AppBuilder factory");
      const remotePlayers = prediction!.remotePlayers;
      if (!Number.isInteger(remotePlayers) || remotePlayers < 1 || remotePlayers > 63)
        throw new Error("remotePlayers=" + remotePlayers + " requires 1..63 (seat 0 reserved)");
      const builder = configure();
      const error = builder.checkCapabilities();
      if (error) throw error;
      const profile = code.configuredPrediction(builder);
      if (!profile) throw new Error("prediction." + role + " must register a predicted world");
      seen = { ...seen, prediction: { ...profile, remotePlayers } };
      await finish();
      return;
    }
    const { includedEffects, startupSubpackages } = code.game;
    if (startupSubpackages !== undefined) {
      if (
        !Array.isArray(startupSubpackages) ||
        !startupSubpackages.every((name) => typeof name === "string")
      )
        throw new Error("[game] startupSubpackages must be an array of subpackage names");
      seen = { ...seen, startupSubpackages };
    }
    if (includedEffects !== undefined) {
      if (
        !Array.isArray(includedEffects) ||
        !includedEffects.every((path) => typeof path === "string")
      ) {
        throw new Error("[game] includedEffects must be an array of .vfx.json paths");
      }
      seen = { ...seen, includedEffects };
    }
    if (typeof code.game.configure !== "function") {
      throw new Error("[game] the entry module of the project does not export `configure`");
    }
    const named = Object.assign(Object.create(platform) as PlatformApi, { name: target });
    const configured = code.game.configure({ defaultPlugins: code.defaultPlugins }, code.start);
    const exit = await Effect.runPromiseExit(
      Effect.isEffect(configured)
        ? (configured as Effect.Effect<AnyAppBuilder, unknown, Platform | Scope.Scope>).pipe(
            Effect.provide(Context.add(platformCtx, Platform, named)),
            Scope.provide(scope),
          )
        : Effect.die(new Error("[game] `configure` must return an Effect<AppBuilder>")),
    );
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      let extraStack: string | undefined;
      try {
        extraStack = Cause.prettyErrors(exit.cause)[0]?.stack;
      } catch {
        extraStack = undefined;
      }
      await finish({ error, extraStack });
      return;
    }
    const builder = exit.value;
    const inspected = builder.inspect({ materializeDefaults: true });
    const inputLayout = Array.isArray(code.game.inputs)
      ? code.game.inputs
          .map((item) => {
            if (typeof item === "string") return item;
            if (item && typeof item === "object" && "name" in item) {
              const name = String((item as { name: unknown }).name);
              const size =
                "byteLength" in item &&
                typeof (item as { byteLength: unknown }).byteLength === "number"
                  ? `:${(item as { byteLength: number }).byteLength}`
                  : "";
              return `${name}${size}`;
            }
            return String(item);
          })
          .sort()
      : [];
    seen = {
      ...seen,
      plan: {
        plugins: inspected.plugins,
        pluginDependencies: inspected.pluginDependencies,
        services: inspected.services,
        providerOrder: inspected.providerOrder,
        overriddenServices: inspected.overriddenServices,
        ...(inspected.cycleError !== undefined && { cycleError: inspected.cycleError }),
        capabilities: inspected.capabilities,
        systems: inspected.systems,
        phases: inspected.phases,
        ...(inputLayout.length > 0 && { inputs: inputLayout }),
        ...(inspected.stepRate !== undefined && { stepRate: inspected.stepRate }),
        ...(inspected.deterministic !== undefined && { deterministic: inspected.deterministic }),
        ...(inspected.rollback !== undefined && { rollback: inspected.rollback }),
        hasPresentationWorld: inspected.hasPresentationWorld,
      },
    };
    if (builder.has("physics3d") || builder.has("graphics3D") || builder.has("visualEffects")) {
      // Resolve pending providers before inspecting either service. Their Layers remain unopened.
      const error = builder.checkCapabilities();
      if (error) throw error;
    }
    const geometry3D = builder.serviceCapabilities(Physics3D)?.geometry3D;
    if (geometry3D) seen = { ...seen, geometry3D };
    if (builder.has("animation")) seen = { ...seen, animation: true };
    const pools = code.configuredSoundPools(builder);
    const particles = code.configuredParticles(builder);
    if (pools) seen = { ...seen, soundPools: pools };
    if (particles?.spatial) seen = { ...seen, spatialPrograms: particles.spatial.programs };
    if (builder.has("visualEffects")) {
      const extra = builder.serviceCapabilities(VisualEffects)?.extra;
      const spatial = !!(extra?.["spatial"] && builder.options.presentationEntities);
      const render = builder.serviceCapabilities(Render)?.extra;
      const backend = builder.serviceBackend(Render);
      const drawsParticles =
        backend === "pixi" || backend === "native"
          ? builder.has(`render-${backend}.particles`)
          : backend && backend !== "headless";
      // The options live in the configured bundle's own plugin registry.
      const sources = code.configuredVfxSources(builder);
      seen = {
        ...seen,
        visualEffects: {
          spatial,
          files: !!extra?.["files"],
          ...(particles && spatial && { programs: true }),
          ...(sources && { sources }),
          ...(render?.["particleCompute"] && { particleCompute: true }),
          ...(render?.["webgl2Fallback"] && { webgl2Fallback: true }),
        },
      };
      if (particles && drawsParticles) {
        const recipes = new Map<string, string>();
        for (const [name, def] of particleRecipeEntries(particles.effects ?? [])) {
          if (!name?.trim()) throw new Error("[particles] expected a named recipe");
          const key = JSON.stringify(def);
          if (recipes.has(name) && recipes.get(name) !== key) {
            throw new Error(`[particles] conflicting definitions for "${name}"`);
          }
          recipes.set(name, key);
        }
        seen = { ...seen, particles: { files: !!particles.platform, recipes: [...recipes] } };
      }
    }
    if (builder.has("transform3D")) seen = { ...seen, transform3D: true };
    if (builder.has("graphics3D")) {
      // This runner only configures client targets. Headless inspection and servers skip packaging.
      const capabilities = builder.serviceCapabilities(Render)?.extra;
      seen = {
        ...seen,
        graphics3D: capabilities?.["graphics3D"] === true,
        ...(capabilities?.["spatialPicking"] && { spatialPicking: true }),
        ...(capabilities?.["spatialWebGPU"] && { spatialWebGPU: true }),
        ...(capabilities?.["spatialLdr"] && { spatialLdr: true }),
        ...(capabilities?.["fxaa"] && { fxaa: true }),
        ...(capabilities?.["smaa"] && { smaa: true }),
      };
    }
    isConfigured = true;
    setTimeout(() => {
      void finish();
    }, LATE_MS).unref();
  } catch (error) {
    await finish({ error });
  }
}
void configure();
