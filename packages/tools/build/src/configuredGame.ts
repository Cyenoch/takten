import { existsSync, realpathSync } from "node:fs";
import { SourceMap } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { checkPhysicsGeometry } from "./runtime/physicsGeometry";
import {
  atExit,
  enginePackages,
  isMiniGameTarget,
  platformOf,
  problemFile,
  resolveContainedServerEntry,
  ProblemError,
  temporaryFolder,
  type Project,
  type Target,
} from "@takten/tools-host";
import { Option, Schema } from "effect";

import { loadAuthoring } from "./authoring";
import { bundleCode, MINI_GAME_GLOBALS, NO_BUILD_ID, type Bundle } from "./bundle";
import type { Failure, FromRunner, Seen, ToRunner } from "./configureRunner";
import type { ReadFile } from "./runtime/headless";
import type { CompiledDocuments } from "./sceneCompiler";
import { resolveBuildSibling } from "./sibling";

/** In the project's code. `file` as in a problem. Without a line it is the entry, because nothing tells more. */
export interface CodePlace {
  readonly file: string;
  readonly line?: number;
}

export const formatPlace = ({ file, line }: CodePlace): string =>
  line === undefined ? file : `${file}:${line}`;

/** What the game did while it was loaded for a target and its `configure` was called, which builds nothing. */
export interface ConfiguredGame {
  readonly soundPools?: ReadonlyMap<string, readonly string[]>;
  readonly spatialPrograms?: ReadonlyMap<string, string>;
  readonly prediction?: PredictionAudit;
  readonly geometry3D?: Seen["geometry3D"];
  readonly transform3D?: true;
  readonly animation?: true;
  readonly visualEffects?: NonNullable<Seen["visualEffects"]>;
  readonly includedEffects?: readonly string[];
  readonly startupSubpackages?: readonly string[];
  readonly particles?: { readonly files: boolean; readonly recipes: ReadonlyMap<string, string> };
  readonly graphics3D?: true;
  readonly spatialPicking?: true;
  readonly spatialWebGPU?: true;
  readonly fxaa?: true;
  readonly smaa?: true;
  /** Read from the same target-specific module that provided configure. */
  readonly entry?: NonNullable<Seen["entry"]>;
  readonly pixiRender: readonly (CodePlace & {
    readonly backend: string;
    readonly ssr?: boolean;
    readonly ssil?: boolean;
  })[];
  readonly defineShader: readonly (CodePlace & {
    readonly name: string;
    readonly hasWgsl: boolean;
  })[];
  /** Calls of `wechatServices` and `douyinServices`, without an API of the game's own. */
  readonly wechatServices: readonly CodePlace[];
  readonly douyinServices: readonly CodePlace[];
  /** Read-only plugin/service/system snapshot captured from `builder.inspect()` without opening devices. */
  readonly plan?: NonNullable<Seen["plan"]>;
  /** Why it got no further. */
  readonly failure?: Pick<Failure, "message" | "device"> & CodePlace;
}

/** From the start of the process, also if the game never gives control back. */
const TIMEOUT_MS = 10_000;

/** What the process has of a page, which has no `window`, because code would take it for a browser. */
const OF_WINDOW = Object.fromEntries(
  ["location", "navigator", "localStorage", "sessionStorage"].map((name) => [
    `window.${name}`,
    name,
  ]),
);

const RUNNER = resolveBuildSibling(import.meta.dir, "configureRunner.ts");
const SEEN_MODULE = "configure-seen";

/** Nothing can take `Bun` away from the process, so the game asks for this instead. */
const NO_BUN = "Bun_is_missing";

const NOTHING_SEEN: Seen = {
  pixiRender: [],
  defineShader: [],
  wechatServices: [],
  douyinServices: [],
};

const SEEN = `
const seen = ${JSON.stringify(NOTHING_SEEN)};
const services = (config, api) => (api === undefined ? {} : undefined);
const note = {
  pixiRender: (options) => ({
    backend: String(options?.backend ?? "webgl2"),
    ...(options?.ssr && { ssr: true }),
    ...(options?.ssil && { ssil: true }),
  }),
  defineShader: (def) => ({ name: String(def.name), hasWgsl: def.wgsl !== undefined }),
  wechatServices: services,
  douyinServices: services,
};
const watch = (name, call) => (...args) => {
  const noted = note[name](...args);
  if (noted) seen[name].push({ stack: new Error().stack, ...noted });
  return call(...args);
};
export { seen, watch };`;

/**
 * Lets these functions of this bundle note what others call them with. Calls within the file itself,
 * which are for shader files, are not noted.
 */
function watchCalls(): Bun.BunPlugin {
  const packages = enginePackages("game");
  const fileOf = (name: string) => {
    const file = packages.get(name);
    if (file === undefined) throw new Error(`[build] the engine has no package "${name}"`);
    return realpathSync(file);
  };
  const renderDir = dirname(fileOf("@takten/render"));
  const shaderTs = join(renderDir, "shader.ts");
  const shaderFile = existsSync(shaderTs) ? shaderTs : join(renderDir, "shader.js");
  const watched = new Map<string, keyof Seen>([
    [fileOf("@takten/render-pixi"), "pixiRender"],
    [shaderFile, "defineShader"],
    [fileOf("@takten/platform-services/wechat"), "wechatServices"],
    [fileOf("@takten/platform-services/douyin"), "douyinServices"],
  ]);
  return {
    name: "configure-seen",
    setup(build) {
      build.onLoad({ filter: /[/\\](?:index|shader|wechat|douyin)\.[jt]s$/ }, async ({ path }) => {
        const name = watched.get(path);
        if (name === undefined) return undefined;
        const text = await Bun.file(path).text();
        const declared = `export function ${name}`;
        if (!text.includes(declared)) throw new Error(`[build] ${path} does not declare ${name}`);
        const contents = `import { watch } from "@project/${SEEN_MODULE}"; ${text.replace(declared, `function ${name}`)}
const watched = watch("${name}", ${name});
export { watched as ${name} };`;
        return { contents, loader: path.endsWith(".js") ? "js" : "ts" };
      });
    },
  };
}

/** The places of a stack in this bundle and no other file, the innermost first. Functions of the language have none. */
async function placesIn(
  project: Project,
  bundle: Bundle,
  file: string,
): Promise<(stack: string) => CodePlace[]> {
  const map = bundle.sourceMaps.get(bundle.entry.path);
  if (!map) throw new Error("[build] the bundle that calls configure() has no source map");
  const positions = new SourceMap(JSON.parse(await map.text()));
  return (stack) =>
    stack.split("\n").flatMap((frame) => {
      const [, position] = frame.split(`${file}:`);
      const [, line, column] = /^(\d+):(\d+)/.exec(position ?? "") ?? [];
      if (line === undefined) return [];
      const found = positions.findEntry(Number(line) - 1, Number(column) - 1);
      if (!("originalSource" in found)) return [];
      const source = problemFile(project, resolve(found.originalSource));
      return [{ file: source, line: found.originalLine + 1 }];
    });
}

const call = { stack: Schema.String };
/** The game can find the channel as well, e.g. by a package for Node. */
const origin = {
  id: Schema.String,
  layout: Schema.optionalKey(Schema.String),
  embedded: Schema.optionalKey(Schema.Literal(true)),
};
const intent = Schema.Literals(["project", "direct"]);
const fromRunner: Schema.Decoder<FromRunner> = Schema.Union([
  Schema.Struct({ type: Schema.Literal("read"), id: Schema.Finite, path: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("result"),
    seen: Schema.Struct({
      prediction: Schema.optionalKey(
        Schema.Struct({
          fingerprint: Schema.String,
          versionCode: Schema.Int,
          stepRate: Schema.Int,
          snapshotRate: Schema.Int,
          commandBytes: Schema.Int,
          selfBytes: Schema.Int,
          componentBytes: Schema.Array(Schema.Int),
          eventBytes: Schema.Array(Schema.Int),
          maxInputBytes: Schema.Int,
          snapshotBytes: Schema.Int,
          maxRecordBytes: Schema.Int,
          remotePlayers: Schema.Int,
        }),
      ),
      transform3D: Schema.optionalKey(Schema.Literal(true)),
      animation: Schema.optionalKey(Schema.Literal(true)),
      includedEffects: Schema.optionalKey(Schema.Array(Schema.String)),
      startupSubpackages: Schema.optionalKey(Schema.Array(Schema.String)),
      visualEffects: Schema.optionalKey(
        Schema.Struct({
          files: Schema.Boolean,
          spatial: Schema.Boolean,
          programs: Schema.optionalKey(Schema.Literal(true)),
          sources: Schema.optionalKey(
            Schema.Record(
              Schema.String,
              Schema.Struct({
                kind: Schema.String,
                space: Schema.optionalKey(Schema.String),
                access: Schema.optionalKey(Schema.String),
              }),
            ),
          ),
          particleCompute: Schema.optionalKey(Schema.Literal(true)),
          webgl2Fallback: Schema.optionalKey(Schema.Literal(true)),
        }),
      ),
      particles: Schema.optionalKey(
        Schema.Struct({
          files: Schema.Boolean,
          recipes: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
        }),
      ),
      soundPools: Schema.optionalKey(
        Schema.Array(Schema.Tuple([Schema.String, Schema.Array(Schema.String)])),
      ),
      spatialPrograms: Schema.optionalKey(
        Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
      ),
      geometry3D: Schema.optionalKey(
        Schema.Struct({
          fingerprint: Schema.String,
          names: Schema.Array(Schema.String),
        }),
      ),
      graphics3D: Schema.optionalKey(Schema.Boolean),
      spatialPicking: Schema.optionalKey(Schema.Literal(true)),
      spatialWebGPU: Schema.optionalKey(Schema.Literal(true)),
      spatialLdr: Schema.optionalKey(Schema.Literal(true)),
      fxaa: Schema.optionalKey(Schema.Literal(true)),
      smaa: Schema.optionalKey(Schema.Literal(true)),
      entry: Schema.optionalKey(
        Schema.Struct({
          launch: Schema.Union([
            Schema.Struct({ kind: Schema.Literal("layout"), file: Schema.String, intent }),
            Schema.Struct({
              kind: Schema.Literal("definition"),
              ...origin,
              intent,
              params: Schema.optionalKey(Schema.Json),
              paramsJson: Schema.optionalKey(Schema.String),
              inputJson: Schema.optionalKey(Schema.String),
            }),
          ]),
          catalog: Schema.Array(
            Schema.Struct({ ...origin, params: Schema.optionalKey(Schema.Json) }),
          ),
          embeddedAssets: Schema.Array(
            Schema.Struct({ asset: Schema.String, path: Schema.String }),
          ),
        }),
      ),
      pixiRender: Schema.Array(
        Schema.Struct({
          ...call,
          backend: Schema.String,
          ssr: Schema.optionalKey(Schema.Boolean),
          ssil: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      defineShader: Schema.Array(
        Schema.Struct({ ...call, name: Schema.String, hasWgsl: Schema.Boolean }),
      ),
      wechatServices: Schema.Array(Schema.Struct(call)),
      douyinServices: Schema.Array(Schema.Struct(call)),
      plan: Schema.optionalKey(
        Schema.Struct({
          plugins: Schema.Array(Schema.String),
          pluginDependencies: Schema.Record(
            Schema.String,
            Schema.Struct({
              requires: Schema.Array(Schema.String),
              includes: Schema.Array(Schema.String),
              isDefault: Schema.optionalKey(Schema.Literal(true)),
              overridden: Schema.optionalKey(Schema.Literal(true)),
            }),
          ),
          services: Schema.Record(Schema.String, Schema.String),
          providerOrder: Schema.Array(
            Schema.Struct({
              service: Schema.String,
              backend: Schema.String,
              plugin: Schema.String,
              overridden: Schema.optionalKey(Schema.Literal(true)),
            }),
          ),
          overriddenServices: Schema.Array(Schema.String),
          cycleError: Schema.optionalKey(Schema.String),
          capabilities: Schema.Record(
            Schema.String,
            Schema.Struct({
              deterministic: Schema.optionalKey(Schema.Boolean),
              rollback: Schema.optionalKey(Schema.Boolean),
              presentationOnly: Schema.optionalKey(Schema.Boolean),
            }),
          ),
          systems: Schema.Array(
            Schema.Struct({
              phase: Schema.String,
              name: Schema.String,
              plugin: Schema.String,
            }),
          ),
          phases: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              plugin: Schema.String,
            }),
          ),
          inputs: Schema.optionalKey(Schema.Array(Schema.String)),
          stepRate: Schema.optionalKey(Schema.Finite),
          deterministic: Schema.optionalKey(Schema.Boolean),
          rollback: Schema.optionalKey(Schema.Boolean),
          hasPresentationWorld: Schema.Boolean,
        }),
      ),
    }),
    failure: Schema.optionalKey(
      Schema.Struct({ message: Schema.String, stack: Schema.String, device: Schema.Boolean }),
    ),
  }),
]);

/** Ends a process group, also if nothing of it is left. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    // macOS says EPERM while it still knows the processes.
    const { code = "" } = error as NodeJS.ErrnoException;
    if (!["ESRCH", "EPERM"].includes(code)) throw error;
  }
}

/** Runs the bundle in a process that is gone when this returns, with all its timers, connections and own processes. */
async function run(
  file: string,
  target: Target,
  readFile: ReadFile,
  signal?: AbortSignal,
): Promise<Omit<FromRunner & { type: "result" }, "type">> {
  signal?.throwIfAborted();
  const { promise, resolve: answer } =
    Promise.withResolvers<Omit<FromRunner & { type: "result" }, "type">>();
  const stopped = (message: string, device: boolean) =>
    answer({ seen: NOTHING_SEEN, failure: { message, stack: "", device } });
  /** The game may still read a file when its process ends. */
  let isOver = false;
  const child = Bun.spawn([process.execPath, RUNNER, file, target, String(process.pid)], {
    // Without the `.env` and `bunfig.toml` of wherever the command runs.
    cwd: dirname(file),
    // With tail calls, a function that ends with a call is in no stack.
    env: { ...process.env, BUN_JSC_useTailCalls: "0" },
    // A process group of its own, to end what the game starts too.
    detached: true,
    stdin: "ignore",
    // Standard output is for results.
    stdout: 2,
    stderr: 2,
    serialization: "advanced",
    ipc(received: unknown, from) {
      const parsed = Schema.decodeUnknownOption(fromRunner)(received);
      if (Option.isNone(parsed)) return;
      const message = parsed.value;
      if (message.type === "result") return answer(message);
      const { id, path } = message;
      const reply = (content: Omit<ToRunner, "id">) => {
        if (!isOver) from.send({ id, ...content } satisfies ToRunner);
      };
      readFile(path).then(
        (bytes) => reply({ bytes }),
        (error: unknown) =>
          reply({ error: error instanceof Error ? error.message : String(error) }),
      );
    },
  });
  const forget = atExit(() => killGroup(child.pid));
  const onAbort = () => {
    killGroup(child.pid);
    stopped("aborted", false);
  };
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(
    () => stopped(`it did not end within ${TIMEOUT_MS / 1000} seconds`, true),
    TIMEOUT_MS,
  );
  void child.exited.then((code) => stopped(`the game ended its process with code ${code}`, false));
  try {
    return await promise;
  } finally {
    isOver = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    killGroup(child.pid);
    await child.exited;
    forget();
  }
}

export interface PredictionAudit {
  readonly host: NonNullable<Seen["prediction"]>;
  readonly client: NonNullable<Seen["prediction"]>;
  readonly file: string;
}

/** Inspect portable role factories in distinct resolution graphs. Never evaluate the server entry. */
export async function inspectPrediction(
  project: Project,
  target: Target,
  modules: ReadonlyMap<string, string> | undefined,
  signal?: AbortSignal,
): Promise<PredictionAudit | undefined> {
  const file = project.config.server?.prediction;
  if (!file) return undefined;
  const path = resolveContainedServerEntry(project, "prediction", file, target);
  const issue = (role: string, message: string, place: CodePlace = { file }) =>
    new ProblemError(message, [
      {
        severity: "error",
        code: "prediction",
        target,
        ...place,
        path: "/prediction/" + role,
        message: role + " " + target + " " + message,
      },
    ]);
  const inspect = async (role: "client" | "host") => {
    const source = [
      "export * as prediction from " + JSON.stringify(path) + ";",
      'export { configuredPrediction } from "@takten/net";',
      "export const role=" + JSON.stringify(role) + ";",
      "export const seen=" + JSON.stringify(NOTHING_SEEN) + ";",
    ].join("\n");
    const bundle = await bundleCode(project, role === "host" ? "headless" : target, source, {
      modules,
      buildId: NO_BUILD_ID,
      minify: false,
      sourceMaps: true,
      splitting: false,
      define: { Bun: NO_BUN, "globalThis.Bun": "undefined" },
    });
    if (role === "client") {
      const { serverLeakCheck } = await import("./checks");
      for (const finding of serverLeakCheck({
        project,
        target,
        modules: bundle.modules,
        inputs: bundle.inputs,
        imports: bundle.imports,
      })) {
        if (typeof finding === "string") throw issue(role, finding);
        throw issue(role, finding.message, { file: finding.file ?? file });
      }
    }
    await using temp = await temporaryFolder("prediction-audit-");
    const entry = join(realpathSync(temp.path), "profile.mjs");
    await Bun.write(entry, bundle.entry);
    const { seen, failure } = await run(
      entry,
      target,
      async (name) => {
        throw new Error("prediction configuration requested " + name);
      },
      signal,
    );
    if (failure || !seen.prediction) {
      const places = await placesIn(project, bundle, entry);
      const own = places(failure?.stack ?? "").find(
        (p) => !isAbsolute(p.file) && !p.file.startsWith(".takten/"),
      );
      throw issue(role, failure?.message ?? "missing declaration", own);
    }
    return seen.prediction;
  };
  const host = await inspect("host");
  const client = await inspect("client");
  for (const key of ["fingerprint", "stepRate", "snapshotRate", "remotePlayers"] as const) {
    if (client[key] !== host[key])
      throw issue("client", key + "=" + client[key] + ", expected host " + host[key]);
  }
  return { file, host, client };
}

/**
 * Loads the game as it ships to `target`, but readable, and calls `configure` with a platform of that name, which has the
 * files of the game and no device. What the game starts there ends with it.
 */
export async function configureGame(
  project: Project,
  target: Target,
  readerOf: (bundle: Bundle) => ReadFile,
  modules?: ReadonlyMap<string, string>,
  signal?: AbortSignal,
  documents: Partial<Pick<CompiledDocuments, "data" | "geometry3D" | "navigation3D">> | null = null,
  devFiles?: ReadonlyMap<string, Uint8Array>,
): Promise<ConfiguredGame> {
  signal?.throwIfAborted();
  const platform = platformOf(target);
  const prediction = devFiles
    ? undefined
    : await inspectPrediction(project, target, modules, signal);
  const defaults = resolveBuildSibling(import.meta.dir, "runtime/runtimeDefaults.ts");
  const tableData = project.config.tables === undefined ? "undefined" : "{}";
  const layouts =
    documents?.data && !devFiles
      ? Object.keys(documents.data).filter((file) => file.endsWith(".scene"))
      : null;
  const source = `${isMiniGameTarget(platform) ? MINI_GAME_GLOBALS : ""}
import { seen } from "@project/${SEEN_MODULE}";
import { runtimeDefaults } from ${JSON.stringify(defaults)};
import * as game from ${JSON.stringify(project.entry)};
export { configuredParticles } from "@takten/particles";
export { configuredSoundPools } from "@takten/audio";
export { configuredVfxSources } from "@takten/animation/vfx";
import { resolveSceneLaunch, sceneCatalog, sceneSource, sceneAssets } from "@takten/scene/runtime";
const definitions = game.scenes ?? [];
const files = ${JSON.stringify(layouts)};
// A failed document compilation has already reported its errors. Other target checks still run.
if (files !== null) {
const launch = resolveSceneLaunch(definitions, files, ${JSON.stringify(project.config.startScene)}, "project");
const layout = launch.kind === "definition" && launch.embedded && definitions.find(def => def.id === launch.id)?.layout;
const embedded = layout && sceneSource(layout);
seen.entry = { launch, catalog: sceneCatalog(definitions, files), embeddedAssets: embedded ? sceneAssets([embedded]) : [] };
}
export const { defaultPlugins } = runtimeDefaults(undefined, ${tableData});
export const start = ${JSON.stringify(documents?.navigation3D ? { navigation3D: documents.navigation3D } : {})};
export { game, seen };`;
  const bundle = await bundleCode(project, devFiles ? "web-dev" : target, source, {
    buildId: NO_BUILD_ID,
    minify: false,
    splitting: false,
    sourceMaps: true,
    webGPU: true,
    ...(devFiles && { files: devFiles }),
    modules: new Map([...(modules ?? []), [SEEN_MODULE, SEEN]]),
    strictModules: modules !== undefined,
    plugins: [watchCalls()],
    define: {
      Bun: NO_BUN,
      "globalThis.Bun": "undefined",
      ...(platform === "web" && OF_WINDOW),
    },
  });
  signal?.throwIfAborted();
  await using dir = await temporaryFolder("engine-configure-");
  // Stacks have the real path.
  const file = join(realpathSync(dir.path), "game.mjs");
  await Bun.write(file, bundle.entry);
  // The static client of a Cloudflare deployment sees the same Platform as a web release.
  const { seen, failure } = await run(file, platform, readerOf(bundle), signal);
  signal?.throwIfAborted();
  if (seen.geometry3D && !failure && (documents || devFiles)) {
    const authored = documents ?? (await loadAuthoring(project, modules)).registry;
    checkPhysicsGeometry(
      target,
      problemFile(project, project.entry),
      authored.geometry3D,
      seen.geometry3D,
    );
  }
  if (seen.spatialLdr && documents?.data) {
    for (const scene of Object.values(documents.data)) {
      for (const table of [scene, scene.presentation]) {
        for (const { id, components } of table?.entities ?? []) {
          const bloom = components.Bloom;
          if (
            components.Camera3D &&
            bloom?.requireHdr &&
            bloom.enabled !== false &&
            bloom.intensity !== 0
          )
            throw new Error(
              `[build] ${target} ${scene.file} camera ${id}: Bloom.requireHdr conflicts with pixiRender({ spatialHdr: false }) (hdrUnavailable)`,
            );
        }
      }
    }
  }
  if (seen.graphics3D === false) {
    throw new Error(
      `[build] ${problemFile(project, project.entry)} selects graphics3D() for ${target}, but the selected Render provider cannot draw 3D`,
    );
  }
  const places = await placesIn(project, bundle, file);
  const entry = { file: problemFile(project, project.entry) };
  const calls = <T extends { readonly stack: string }>(list: readonly T[]) =>
    list.map(({ stack, ...call }) => {
      // The first is `watch`. There is no other if the language calls, as in `.then(defineShader)`.
      const [, place = entry] = places(stack);
      return { ...call, ...place };
    });
  const own =
    failure &&
    places(failure.stack).find(
      // `.takten` has the module that watches the calls.
      ({ file: at }) => !isAbsolute(at) && !/(?:^|\/)(?:node_modules|\.takten)\//.test(at),
    );
  return {
    ...(prediction && { prediction }),
    ...(seen.geometry3D && { geometry3D: seen.geometry3D }),
    ...(seen.transform3D && { transform3D: true }),
    ...(seen.graphics3D && { graphics3D: true }),
    ...(seen.spatialPicking && { spatialPicking: true }),
    ...(seen.spatialWebGPU && { spatialWebGPU: true }),
    ...(seen.soundPools && { soundPools: new Map(seen.soundPools) }),
    ...(seen.spatialPrograms && { spatialPrograms: new Map(seen.spatialPrograms) }),
    ...(seen.fxaa && { fxaa: true }),
    ...(seen.smaa && { smaa: true }),
    ...(seen.animation && { animation: true }),
    ...(seen.visualEffects && { visualEffects: seen.visualEffects }),
    ...(seen.includedEffects && { includedEffects: seen.includedEffects }),
    ...(seen.startupSubpackages && { startupSubpackages: seen.startupSubpackages }),
    ...(seen.particles && {
      particles: { files: seen.particles.files, recipes: new Map(seen.particles.recipes) },
    }),
    ...(seen.entry && { entry: seen.entry }),
    pixiRender: calls(seen.pixiRender),
    defineShader: calls(seen.defineShader),
    wechatServices: calls(seen.wechatServices),
    douyinServices: calls(seen.douyinServices),
    ...(seen.plan && { plan: seen.plan }),
    ...(failure && {
      failure: {
        message: failure.message.replaceAll(NO_BUN, "Bun"),
        device: failure.device,
        ...(own ?? entry),
      },
    }),
  };
}
