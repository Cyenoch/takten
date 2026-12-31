import { beforeAll, expect, test } from "bun:test";
import type { TrialSelection } from "./actionTrial";
import { join } from "node:path";
import { Assets, assetsPlugin } from "@takten/assets";
import { AudioMixer, audioPlugin } from "@takten/audio";
import { silentAudio, type SilentAudio } from "@takten/audio-silent";
import { captureGeometry, collisionKind, collisionPartName } from "@takten/build/collision";
import { runContentHash } from "@takten/build/content";
import { bakeDocumentMaps3D } from "@takten/build/navigation3d";
import { cameraPlugin } from "@takten/camera";
import { EditSession, projectCommands, type CommandCall } from "@takten/commands";
import { buildApp, createApp, type AppOptions } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { graphics3D, Terrain3D, terrainPlacements, terrainSource } from "@takten/graphics3d";
import { simulationTerrainKind, terrainKind } from "@takten/graphics3d/authoring";
import { geometryCatalog3D, Physics3D, physics3dPlugin } from "@takten/physics3d";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { Platform, PlatformError, type PlatformHttpSend } from "@takten/platform";
import { headlessPlatform } from "@takten/platform/headless";
import { DEFAULT_LAYERS, Render, RenderBase } from "@takten/render";
import {
  ComponentRegistry,
  decodeDocument,
  findSceneData,
  Library,
  parseDocument,
} from "@takten/scene";
import { openWebSocket, SessionClient, SOCKET_PATH } from "@takten/session/client";
import { spritePlugin } from "@takten/sprite";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Transform2D, Transform3D, transformPlugin } from "@takten/transform";
import { authoring as transforms } from "@takten/transform/authoring";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";

import { EMPTY_CONTENT_META, EMPTY_CONTENT_SNAPSHOT } from "../../contentTypes";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom } from "../../ui/testDomHarness";
import type { EditorService } from "../editor";
import { ServiceClient } from "../service";
import { Store } from "../store";
import { terrainFiles } from "../viewport/terrainFiles";

type Modules = Pick<
  typeof import("./plugin"),
  "createPlayServicePlugin" | "playPlugin" | "PlayServiceKey"
> &
  Pick<typeof import("../editor"), "EditorServiceKey" | "EditorService"> &
  Pick<typeof import("../console/log"), "ConsoleLog">;
let modules: Modules;
beforeAll(async () => {
  const path = (file: string) => JSON.stringify(join(import.meta.dir, file));
  ({ mods: modules } = await compileEditorTestModule<Modules>({
    resolveFrom: import.meta.dir,
    code: `
export { createPlayServicePlugin, playPlugin, PlayServiceKey } from ${path("plugin.tsx")};
export { EditorServiceKey, EditorService } from ${path("../editor.ts")};
export { ConsoleLog } from ${path("../console/log.ts")};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

const file = "scenes/main.scene";
const registry = new ComponentRegistry().register(Transform2D);
const source = parseDocument(
  '{"entities":{"box":{"Transform2D":{"x":10}},"ball":{"Transform2D":{}}}}',
  file,
  registry,
);
const edit = (x: number, entity = "box") => ({ entity, component: "Transform2D", fields: { x } });

function collisionProject(keys: string[], placed = true) {
  const children = keys.map((key, index) => {
    const name = collisionPartName("deck", key);
    const x = index * 2;
    const vertices = [x, 0, 0, x + 1, 0, 0, x, -1, 0, x, 0, 1];
    const geometry = { name, kind: "hull" as const, vertices };
    return { key, id: "piece" + index, geometry, fields: { shape: "hull", geometry: name } };
  });
  const catalog = geometryCatalog3D(
    children.map(({ geometry }) => ({ ...geometry, recipe: "deck" })),
  );
  const registry = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
    transforms,
    physics3dAuthoring(catalog),
  );
  const path = "deck.collision.json";
  const recipe = collisionKind.normalize(
    {
      name: "deck",
      source: "deck.voxel",
      kind: "decompose",
      requestedParts: 1,
      ...(placed && {
        placement: { file, body: "deck", fingerprint: catalog.fingerprint, children },
      }),
    },
    path,
  );
  const entities = {
    deck: { Transform3D: {}, RigidBody3D: { type: "fixed" } },
    ...Object.fromEntries(
      children.map(({ id, fields }) => [id, { parent: "deck", Collider3D: fields }]),
    ),
  };
  const document = parseDocument(JSON.stringify({ entities }), file, registry);
  const session = new EditSession({
    registry,
    kinds: [collisionKind],
    documents: new Map([[file, document]]),
    data: new Map([[path, recipe]]),
  });
  return { session, catalog };
}

const ridge = "ridge.terrain.json";
const valley = "valley.terrain.json";
const grid = { columns: 2, rows: 2, width: 2, depth: 2, heights: Array<number>(9).fill(0) };

function terrainProject(kind = simulationTerrainKind(), initialSource = ridge) {
  const registry = new ComponentRegistry()
    .register(Transform3D)
    .register(Terrain3D, { domain: "presentation" });
  const scene = (y = 0, source = ridge, stride = 1) => {
    const entities = source
      ? {
          mount: { domain: "presentation", Transform3D: { y } },
          hill: {
            parent: "mount",
            domain: "presentation",
            Transform3D: {},
            Terrain3D: { source, stride },
          },
        }
      : {};
    return new Map([[file, decodeDocument({ entities }, file, registry)]]);
  };
  const session = new EditSession({
    registry,
    documents: scene(0, initialSource),
    kinds: [kind],
    commands: projectCommands({ registry, dataKinds: [kind] }),
    data: new Map([
      ["assets/" + ridge, grid],
      ["assets/" + valley, grid],
    ]),
  });
  return { kind, session, scene };
}

async function fixture({
  onConfigure,
  initialStepRate,
  audio,
  collision,
  terrain,
}: {
  onConfigure?: (id: number) => Effect.Effect<void, never, Platform>;
  initialStepRate?: number;
  audio?: SilentAudio;
  terrain?: ReturnType<typeof terrainProject> & { disk?: EditSession };
  collision?: {
    disk: ReturnType<typeof collisionProject>;
    draft: ReturnType<typeof collisionProject>;
  };
} = {}) {
  const dom = installTestDom({ clientWidth: () => 640, clientHeight: () => 360 });
  const media = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: window.matchMedia });
  const scope = Scope.makeUnsafe();
  const disk = terrain?.disk ?? collision?.disk.session;
  const project =
    terrain?.session ??
    collision?.draft.session ??
    new EditSession({ registry, documents: new Map([[file, source]]) });
  const closed: number[] = [];
  let opened = 0;
  const actions = new Map<string, () => void>();
  const sandboxRequests: object[] = [];
  const blocked = new Map<string, () => string | null>();
  const errors: unknown[] = [];
  const content = {
    buildId: "test",
    version: 1,
    meta: EMPTY_CONTENT_META,
    snapshot: EMPTY_CONTENT_SNAPSHOT,
  };
  const connection = Object.assign(
    new Store({
      connection: "open",
      documents: project.documents,
      data: project.data,
      assets: [],
      status: { conflicts: [], unsaved: [], revision: 1 },
    }),
    {
      revision: "R1",
      async request(
        request:
          | { type: "list"; expectedRevision: string }
          | { type: "edit"; label: string; commands: CommandCall[]; expectedRevision: string },
      ) {
        if (request.expectedRevision !== this.revision) throw new Error("revision conflict");
        if (request.type === "edit") {
          const step = project.begin("user:test", request.label);
          for (const { name, input } of request.commands) step.run(name, input);
          step.commit();
          this.revision = "R2";
          connection.set({ documents: project.documents });
        }
      },
    },
  );
  const attempts: Promise<unknown>[] = [];
  const notices: string[] = [];
  const host = {
    registry: project.registry,
    allDataKinds: terrain ? [terrain.kind] : collision ? [collisionKind] : [],
    assetPathOf: (path: string) => (path.startsWith("assets/") ? path.slice(7) : null),
    extensions: new Store({ dataFiles: terrain ? [terrainFiles] : [] }),
    connection,
    project: {
      assetsFolder: "assets/",
      registry: project.registry,
      navigation3D: collision
        ? [
            {
              scene: file,
              profile: {
                cellSize: 0.04,
                cellHeight: 0.05,
                radius: 0.05,
                height: 0.4,
                climb: 0.1,
                slope: 45,
              },
            },
          ]
        : [],
      startScene: file,
      codeHash: "code",
      generatedFiles: [],
      animationEvents: [],
      game: {
        inputs: [],
        configure: (options: AppOptions) =>
          Effect.gen(function* () {
            const id = ++opened;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed.push(id);
              }),
            );
            if (onConfigure) yield* onConfigure(id);
            const initial = id === 1 && initialStepRate !== undefined;
            const game = createApp({
              ...options,
              ...(initial && { stepRate: initialStepRate }),
              ...(terrain && { presentationEntities: 8 }),
            }).use(transformPlugin);
            if (terrain)
              game.use(assetsPlugin).use(spritePlugin).use(cameraPlugin).use(graphics3D());
            if (collision)
              game.use(
                physics3dPlugin({ backend: rapierPhysics3d(), geometry: collision.draft.catalog }),
              );
            if (audio) {
              game
                .use(assetsPlugin)
                .use(audioPlugin({ backend: audio }))
                .startup((app) => {
                  void app.get(AudioMixer).playMusic(`ambience-${id}.wav`);
                });
            }
            return game;
          }),
      },
    },
    ui: new Store({ file, selection: [] }),
    running: new Store<EditorService["running"]["state"]>({
      resolved: null,
      before: null,
      edits: null,
      from: null,
    }),
    contentMeta: new Store(EMPTY_CONTENT_META),
    requireContent: () => content,
    validDocument: (path: string) => project.resolve(path),
    sourceDocument: (path: string) => project.resolve(path),
    problemsOf: () => [],
    canOpen: (path: string) => project.documents.has(path),
    open: (path: string) => host.ui.set({ file: path }),
    service: {
      post: async (path: string, command: object) => {
        if (path === "/_sandbox/ctl") sandboxRequests.push(command);
        if (path !== "/api/content/play") return { ...command, dbCheckpointId: 1 };
        const { source, geometryFingerprint } = command as {
          source: "disk" | "session";
          geometryFingerprint?: string;
        };
        const selected = source === "disk" && disk ? disk : project;
        const geometry3D = captureGeometry(selected, geometryFingerprint);
        return {
          source,
          revision: "R1",
          snapshot: content.snapshot,
          ...(geometry3D && { geometry3D }),
          documents: Object.fromEntries(selected.documents),
          data: Object.fromEntries(selected.data),
          animations: {},
          playedByCode: [],
          modified: [],
          assets: [],
        };
      },
    },
    notices: { add: ({ title }: { title: string }) => notices.push(title) },
    report: (error: unknown) => errors.push(error),
    attempt: (promise: Promise<unknown>) => {
      attempts.push(promise);
      return promise.then(
        () => true,
        (error) => {
          host.report(error);
          return false;
        },
      );
    },
    action: (action: { id: string; run(): void; blocked?: () => string | null }) =>
      Effect.sync(() => {
        actions.set(action.id, action.run);
        if (action.blocked) blocked.set(action.id, action.blocked);
      }),
    panel: () => Effect.void,
    sendAll: modules.EditorService.prototype.sendAll,
  };
  const { EditorServiceKey, PlayServiceKey, ConsoleLog, createPlayServicePlugin, playPlugin } =
    modules;
  const close = async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    if (media) Object.defineProperty(globalThis, "matchMedia", media);
    else Reflect.deleteProperty(globalThis, "matchMedia");
    dom.cleanup();
  };
  try {
    const play = await Effect.runPromise(
      Effect.gen(function* () {
        const plugins = Context.get(yield* Layer.build(PluginHost.layer), PluginHost);
        const editor = definePlugin({
          name: "test-editor",
          provides: [EditorServiceKey],
          layer: () => Layer.succeed(EditorServiceKey, host as unknown as EditorService),
        });
        yield* plugins.loadAll([
          { plugin: editor },
          { plugin: createPlayServicePlugin(new ConsoleLog()) },
          { plugin: playPlugin },
        ]);
        return Option.getOrThrow(yield* plugins.getService(PlayServiceKey));
      }).pipe(Scope.provide(scope)),
    );
    play.container = document.createElement("div");
    await play.start("first", disk ? { source: "disk" } : undefined);
    const run = play.state.state.run!;
    run.pause();
    run.stepBy(3);
    const repro = run.exportRepro();
    const pick = (text: Promise<string> | null) => {
      const make = document.createElement;
      document.createElement = ((tag: string) => {
        const node = make.call(document, tag);
        if (tag === "input") {
          node.click = () => {
            if (text === null) node.oncancel?.(new Event("cancel"));
            else {
              Object.defineProperty(node, "files", { value: [{ text: () => text }] });
              node.onchange?.(new Event("change"));
            }
          };
        }
        return node;
      }) as typeof make;
      try {
        actions.get("play.importRepro")!();
        return attempts.at(-1)!;
      } finally {
        document.createElement = make;
      }
    };
    const waitForOffer = async (work: Promise<unknown>) => {
      const offered = new Promise<void>((resolve) => {
        const stop = play.writing.subscribe(() => {
          if (play.writing.state.offer) {
            stop();
            resolve();
          }
        });
      });
      await Promise.race([offered, work]);
      expect(play.writing.state.offer?.leaving?.to).toBe("import");
    };
    return {
      play,
      run,
      host,
      project,
      closed,
      errors,
      notices,
      pick,
      waitForOffer,
      sandboxRequests,
      blocked,
      toggleRunEnv: actions.get("play.toggleRunEnv")!,
      repro,
      content,
      async [Symbol.asyncDispose]() {
        const active = play.state.state.run;
        await close();
        await active?.dispose();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

test("Play retains captured heights and shows compatible tint and density through replay and undo", async () => {
  await using h = await fixture({ terrain: terrainProject() });
  const { run, project, host, repro } = h;
  const field = () => terrainSource(run.app, ridge);
  const step = () => {
    host.connection.set({ data: project.data });
    run.stepFrame(0);
  };
  const brush = (mode: "raise" | "paint" | "density", source = ridge) => {
    const stroke = { mode, radius: 0.5, strength: 1, points: [{ x: 0, z: 0 }], color: 0x123456 };
    project.runBatch(
      [{ name: "terrain.stroke", input: { file: "assets/" + source, stroke } }],
      "user:test",
    );
    step();
  };
  expect(field()).toEqual(grid);
  brush("raise", valley);
  expect(terrainSource(run.app, valley)).toEqual(grid);
  brush("density");
  expect(field().density?.[4]).toBe(1);
  expect(run.exportRepro().bundle.contentHash).toBe(repro.bundle.contentHash);
  brush("paint");
  expect(field().colors?.[4]).toBe(0x123456);
  const painted = field();
  brush("raise");
  expect(field()).toBe(painted);
  expect(run.state.state.drawError).toBeNull();
  await expect(h.play.importReproJson(repro.json)).rejects.toThrow("contentHash");
  expect(h.play.state.state.run).toBe(run);
  project.undo("user:test");
  step();
  expect(field()).toEqual(painted);
  project.undo("user:test");
  step();
  expect(field().density?.[4]).toBe(1);
  expect(field().colors).toBeUndefined();
  project.undo("user:test");
  step();
  expect(field()).toEqual(grid);
  expect(run.exportRepro().bundle.contentHash).toBe(repro.bundle.contentHash);
  brush("density");
  brush("paint");
  await h.play.importReproJson(repro.json);
  const replay = h.play.state.state.run!;
  expect(replay.reproResult?.verdict).toBe("verified");
  expect(terrainSource(replay.app, ridge)).toEqual(painted);
});

test("disk Play keeps its capture when the open draft already contains another terrain", async () => {
  const terrain = terrainProject();
  const disk = terrainProject(simulationTerrainKind(), "").session;
  await using h = await fixture({ terrain: { ...terrain, disk } });
  h.run.stepFrame(0);
  expect(h.run.state.state.drawError).toBeNull();
  const library = h.run.app.world.getResource(Library);
  expect(findSceneData(library, library.active!.hash)?.presentation).toBeUndefined();
  h.host.connection.set({ documents: terrain.scene(1) });
  h.run.stepFrame(0);
  expect(String(h.run.state.state.drawError)).toContain("Restart playback");
  expect(findSceneData(library, library.active!.hash)?.presentation).toBeUndefined();
});

test.each([true, false])(
  "Play protects only opted-in terrain placement (simulation %s)",
  async (simulation) => {
    const terrain = terrainProject(simulation ? simulationTerrainKind() : terrainKind);
    await using h = await fixture({ terrain });
    const { run, host } = h;
    const library = run.app.world.getResource(Library);
    const scene = () => findSceneData(library, library.active!.hash)!;
    const update = (documents: ReturnType<typeof terrain.scene>) => {
      host.connection.set({ documents });
      run.stepFrame(0);
      return run.state.state.drawError;
    };
    expect(update(terrain.scene(0, ridge, 2))).toBeNull();
    const placement = () => {
      const [tile] = terrainPlacements(scene());
      return tile && ([tile.source, tile.transform.m13] as const);
    };
    expect(
      scene().presentation?.entities.find((part) => part.id === "hill")?.components.Terrain3D
        ?.stride,
    ).toBe(2);
    for (const [changed, art] of [
      [terrain.scene(1.25), [ridge, 1.25]],
      [terrain.scene(0, valley), [valley, 0]],
      [terrain.scene(0, ""), undefined],
    ] as const) {
      const result = update(changed);
      if (simulation) {
        expect(String(result)).toContain("Restart playback");
        expect(placement()).toEqual([ridge, 0]);
      } else {
        expect(result).toBeNull();
        expect(placement()).toEqual(art);
      }
    }
    expect(update(terrain.scene())).toBeNull();
    expect(run.stepBy(1)).toBeNull();
    expect(run.timeline.step).toBe(4);
  },
);

test.each([true, false])(
  "disk Play keeps all four saved hulls after a draft merges them into one (placed %s)",
  async (placed) => {
    const disk = collisionProject(["a", "b", "c", "d"], placed);
    const draft = collisionProject(["merged"], placed);
    // Load Rapier through the filesystem before entering the DOM harness without a WASM server.
    await runTest(
      Effect.asVoid(
        buildApp(
          createApp()
            .use(transformPlugin)
            .use(physics3dPlugin({ backend: rapierPhysics3d() })),
        ),
      ),
      headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
    );
    await using h = await fixture({ collision: { disk, draft } });
    const { before, resolved } = h.host.running.state;
    expect(before?.diagnostics).toEqual([]);
    expect(resolved?.entities.get("piece3")?.components.Collider3D?.geometry).toBe("deck-d");
    const physics = h.run.app.get(Physics3D);
    expect(
      physics.ray({ x: 6.2, y: 2, z: 0.2 }, { x: 0, y: -1, z: 0 }, 3)[0]?.distance,
    ).toBeCloseTo(2, 2);
    const { documents, registry } = disk.session;
    const navigation3D = bakeDocumentMaps3D(h.host.project.navigation3D, documents, registry);
    expect(h.repro.bundle.contentHash).toBe(
      runContentHash({ documents, registry, navigation3D, animations: {}, startScene: file }),
    );
  },
);

test("import freezes live music, cancellation restores it and only takeover starts the candidate score", async () => {
  const audio = silentAudio();
  await using h = await fixture({ audio });
  const { play, run, repro } = h;
  run.edits.set([edit(321)]);
  await run.whenSeekReady();
  run.resume();
  run.stepFrame(0);
  audio.clear();
  const cancel = play.importReproJson(repro.json);
  await h.waitForOffer(cancel);
  expect(audio.calls.filter((call) => call.type.startsWith("music"))).toEqual([
    { type: "musicPause", paths: ["ambience-1.wav"] },
  ]);
  play.writing.back();
  await cancel;
  run.stepFrame(0);
  expect(audio.calls).toContainEqual({ type: "musicResume", paths: ["ambience-1.wav"] });
  audio.clear();
  run.pause();
  expect(audio.calls).toContainEqual({ type: "musicPause", paths: ["ambience-1.wav"] });
  const paused = play.importReproJson(repro.json);
  await h.waitForOffer(paused);
  play.writing.back();
  await paused;
  run.stepFrame(0);
  expect(run.state.state.mode).toBe("paused");
  const accept = play.importReproJson(repro.json);
  await h.waitForOffer(accept);
  play.writing.finish();
  await accept;
  const next = play.state.state.run!;
  expect(next.reproResult?.verdict).toBe("verified");
  expect(
    audio.calls.some((call) => call.type === "musicStart" || call.type === "musicResume"),
  ).toBe(false);
  next.suspendFrames();
  play.takeOver();
  await next.whenSeekReady();
  next.stepFrame(0);
  await expect
    .poll(() => audio.calls, { interval: 5 })
    .toContainEqual({
      type: "musicSeek",
      paths: ["ambience-4.wav"],
      seconds: 3 / 60,
    });
});

test("Play finishes a pending picture at step zero and can stop during preparation", async () => {
  await using h = await fixture();
  const { play, host } = h;
  play.stop();
  await h.run.dispose();
  let first = Promise.withResolvers<void>();
  const steps: number[] = [];
  const render = new (class extends RenderBase {
    override get pending() {
      return steps.length < 3;
    }
    override textureSize() {
      return undefined;
    }
    override screenshot() {
      return Effect.fail(new PlatformError({ detail: "no capture" }));
    }
  })(DEFAULT_LAYERS, { width: 640, height: 360, pixelRatio: 1 });
  const configure = host.project.game.configure;
  host.project.game.configure = (options) =>
    configure(options).pipe(
      Effect.map((game) => {
        game
          .provide(Render, {
            backend: "incremental",
            capabilities: { deterministic: true, rollback: true, presentationOnly: true },
            layer: Layer.succeed(Render, render),
          })
          .frame("picture", (app) => () => {
            steps.push(app.stepIndex);
            first.resolve();
          });
        return game;
      }),
    );
  await play.start("first");
  expect(steps).toEqual([0, 0, 0]);
  const run = play.state.state.run!;
  expect(run.timeline.step).toBe(0);
  play.stop();
  await run.dispose();
  steps.length = 0;
  first = Promise.withResolvers<void>();
  const next = play.start("first");
  await Promise.race([next, first.promise]);
  expect(play.state.state.starting).toBe(true);
  expect(host.running.state.edits === null).toBeTrue();
  play.stop();
  await next;
  expect(play.state.state.run).toBeNull();
  expect(h.closed).toEqual([1, 2, 3]);
  expect(host.running.state.edits).toBeNull();
  await play.start("first");
  expect(host.running.state.edits).toBe(play.state.state.run!.edits);
  expect(play.edits.state.list).toEqual([]);
});

test.each(["start", "stop"])(
  "a rejected %s notification leaves Play ready to reopen",
  async (stage) => {
    await using h = await fixture();
    const { play } = h;
    if (stage === "start") {
      play.stop();
      await h.run.dispose();
    }
    const unsubscribe = play.state.subscribe(() => {
      unsubscribe();
      throw new Error("panel failed");
    });
    if (stage === "start") await expect(play.start("first")).rejects.toThrow("panel failed");
    else expect(() => play.stop()).toThrow("panel failed");
    expect(play.state.state.starting).toBeFalse();
    await play.start("first");
    expect(h.closed).toEqual([1]);
    expect(play.container?.querySelectorAll("canvas")).toHaveLength(1);
  },
);

test.each(["panel error", "stop", "stop on shared edits"])(
  "Play releases the opening run on %s during publication",
  async (reason) => {
    const before = globalThis.fetch;
    await using h = await fixture();
    const { host, play } = h;
    play.stop();
    await h.run.dispose();
    const changes = reason === "stop on shared edits" ? play.edits : host.running;
    const unsubscribe = changes.subscribe(() => {
      const { edits } = host.running.state;
      if (!edits) return;
      unsubscribe();
      edits.set([edit(735)]);
      if (reason === "panel error") throw new Error("first live update");
      play.stop();
    });
    const opening = play.start("first");
    if (reason === "panel error") await expect(opening).rejects.toThrow("first live update");
    else await opening;
    expect(play.state.state.starting).toBeFalse();
    expect(play.state.state.run === null).toBeTrue();
    expect(host.running.state.edits === null).toBeTrue();
    expect(play.edits.state.list).toEqual([]);
    expect(play.container?.querySelectorAll("canvas")).toHaveLength(0);
    expect(h.closed).toEqual([1, 2]);
    expect(globalThis.fetch).toBe(before);
    await play.start("first");
    expect(play.edits.state.list).toEqual([]);
    expect(play.container?.querySelectorAll("canvas")).toHaveLength(1);
  },
);

test("stopping during startup releases the game and its music while an asset is still loading", async () => {
  const audio = silentAudio();
  await using h = await fixture({ audio });
  const { play, host } = h;
  play.stop();
  await h.run.dispose();
  audio.clear();
  const loading = Promise.withResolvers<void>();
  const asset = Promise.withResolvers<void>();
  const configure = host.project.game.configure;
  host.project.game.configure = (options) =>
    configure(options).pipe(
      Effect.map((game) =>
        game.startup((app) => {
          const assets = app.get(Assets);
          assets.setLoader("slow", {
            load: () =>
              Effect.promise(() => {
                loading.resolve();
                return asset.promise;
              }),
            unload() {},
          });
          assets.byPath("slow", "pending.dat");
        }),
      ),
    );
  const pending = play.start("first");
  try {
    await Promise.race([loading.promise, pending]);
    expect(play.state.state.starting).toBe(true);
    play.stop();
    await pending;
    expect(play.state.state.run).toBeNull();
    expect(h.closed).toEqual([1, 2]);
    expect(audio.calls).toContainEqual(
      expect.objectContaining({ type: "musicStop", paths: ["ambience-2.wav"] }),
    );
  } finally {
    asset.resolve();
  }
});

test("Play branches an action trial at step six and restores the original input without enabling writes", async () => {
  await using h = await fixture();
  const { play } = h;
  play.stop();
  await h.run.dispose();
  expect(h.sandboxRequests.length).toBeGreaterThan(0);
  h.sandboxRequests.length = 0;
  const trial: TrialSelection = {
    scene: file,
    actor: "box",
    target: "ball",
    seed: 1,
    inputs: [{ step: 8, action: "interrupt" }],
    fixture: {
      title: "Interrupt",
      actors: ["box"],
      targets: ["ball"],
      scenes: [file],
      actions: ["interrupt"],
      inputs: [],
      open() {
        let attempted = false;
        return {
          prepare(step, action) {
            attempted = action === "interrupt";
            return { canCancel: step >= 8 };
          },
          observe(step) {
            if (!attempted) return {};
            return { cancel: step >= 8 ? "accepted" : "rejected" };
          },
        };
      },
    },
  };
  await play.start(file, { trial });
  const run = play.state.state.run!;
  run.pause();
  run.stepBy(12);
  await run.seekAsync(8);
  expect(run.trial?.get(8)?.cancel).toBe("accepted");
  await run.branchTrial([{ step: 7, action: "interrupt" }]);
  expect(run.timeline.step).toBe(6);
  await run.whenSeekReady();
  run.stepFrame(run.app.stepDt * 6);
  run.pause();
  expect(run.timeline.step).toBeGreaterThanOrEqual(8);
  expect(run.trial?.firstChange).toBe(7);
  expect(run.trial?.scheduledInputs).toEqual([{ step: 7, action: "interrupt" }]);
  expect(run.trial?.get(7)?.cancel).toBe("rejected");
  expect(run.trial?.get(8)?.input).toBeUndefined();
  expect(run.trial?.source(8)?.cancel).toBe("accepted");
  expect(play.writeBackRestriction()).toContain("temporary scene");
  run.switchToLiveDev();
  expect(run.state.state.runEnv.mode).toBe("sandbox");
  play.returnToOriginal();
  await run.whenSeekReady();
  expect(run.timeline.inAttempt).toBe(false);
  expect(run.trial?.firstChange).toBeUndefined();
  expect(run.trial?.scheduledInputs).toEqual(trial.inputs);
  expect(run.trial?.get(7)?.input).toBeUndefined();
  expect(run.trial?.get(8)?.cancel).toBe("accepted");
  await run.seekAsync(8);
  expect(run.trial?.get(8)?.cancel).toBe("accepted");
  expect(run.timeline.divergence).toBeNull();
  expect(h.sandboxRequests).toEqual([]);
  expect(h.blocked.get("play.exportRepro")!()).toContain("trial");
  expect(() => run.exportRepro()).toThrow(/trial/);
  expect(play.writeBackRestriction()).toContain("temporary scene");
});

test("failed, interrupted and completed action trials preserve the draft pose, undo and scoped services", async () => {
  const audio = silentAudio();
  let send!: PlatformHttpSend;
  await using h = await fixture({
    audio,
    onConfigure: () =>
      Effect.gen(function* () {
        send = (yield* Platform).httpSend;
      }),
  });
  const { play, host, project } = h;
  play.stop();
  await h.run.dispose();
  project.runBatch([{ name: "component.set", input: { file, ...edit(73) } }], "user:test");
  host.connection.set({ documents: project.documents });
  const draft = project.documents.get(file);
  const revision = host.connection.revision;
  const disposed: string[] = [];
  for (const mode of ["failed", "interrupted", "completed"]) {
    const trial: TrialSelection = {
      scene: file,
      actor: "box",
      target: "ball",
      seed: 1,
      inputs: [{ step: 2, action: "swing" }],
      fixture: {
        title: "Swing",
        actors: ["box"],
        targets: ["ball"],
        scenes: [file],
        actions: ["swing"],
        inputs: [],
        open(app) {
          app.onDispose(() => {
            disposed.push(mode);
          });
          if (mode === "failed") throw new Error("missing target");
          return { prepare: () => ({ damage: [] }), observe: () => ({ pose: "swing" }) };
        },
      },
    };
    audio.clear();
    const opening = play.start(file, { trial });
    if (mode === "failed") await expect(opening).rejects.toThrow("missing target");
    else {
      await opening;
      const run = play.state.state.run!;
      run.switchToLiveDev();
      expect(run.state.state.runEnv.mode).toBe("sandbox");
      expect(run.writeBackRestriction()).toContain("temporary scene");
      const write = await Effect.runPromiseExit(
        send({ method: "POST", url: "/api/save", data: "trial" }),
      );
      expect(Exit.isFailure(write)).toBe(true);
      if (mode === "completed") {
        run.pause();
        run.stepBy(3);
        expect(run.trial?.get(2)).toEqual({ step: 2, input: "swing", damage: [], pose: "swing" });
        expect(run.trial?.get(2)?.camera).toBeUndefined();
      }
      play.stop();
      await run.dispose();
      expect(run.app.world.disposed).toBe(true);
    }
    expect(disposed.at(-1)).toBe(mode);
    expect(audio.calls.some((call) => call.type === "musicStop")).toBe(true);
    expect(play.state.state.run).toBeNull();
    expect(host.running.state.edits).toBeNull();
    expect(host.connection.revision).toBe(revision);
    expect(project.documents.get(file)).toBe(draft);
    expect(project.resolve(file).entities.get("box")?.components.Transform2D?.x).toBe(73);
  }
  project.undo("user:test");
  expect(project.documents.get(file)).toEqual(source);
  expect(h.closed).toEqual([1, 2, 3, 4]);
});

test("a game save uses the sandbox if prepared or executed there", async () => {
  const received: string[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      received.push(await request.text());
      return new Response("saved");
    },
  });
  let send!: PlatformHttpSend;
  await using h = await fixture({
    onConfigure: () =>
      Effect.gen(function* () {
        send = (yield* Platform).httpSend;
      }),
  });
  const url = new URL("/api/save", server.url).href;
  h.run.upsertNetworkRule({ tag: "POST /api/save", mode: "value", valueJson: '"preview"' });
  const sandboxSave = send({ method: "POST", url, data: "sandbox" });
  h.toggleRunEnv();
  const liveSave = send({ method: "POST", url, data: "live" });
  expect((await Effect.runPromise(sandboxSave)).data).toBe("preview");
  expect((await Effect.runPromise(liveSave)).data).toBe("saved");
  h.toggleRunEnv();
  expect((await Effect.runPromise(liveSave)).data).toBe("preview");
  expect(received).toEqual(["live"]);
});

test.each(["sandbox", "recording"])(
  "authenticated editor requests stay outside the game's %s",
  async (mode) => {
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (request.headers.get("Authorization") !== "Bearer editor") {
          return new Response(null, { status: 403 });
        }
        if (new URL(request.url).pathname === "/api/movie") {
          return Response.json({
            _tag: "Complete",
            path: "intro.mp4",
            frames: 12,
            fps: 30,
            revision: "R1",
          });
        }
        return Response.json(request.method);
      },
    });
    const client = new ServiceClient("editor");
    // Bun needs an origin for the relative export URL.
    const hostFetch = globalThis.fetch.bind(globalThis);
    const exporter = new ServiceClient("editor", (path, init) =>
      hostFetch(new URL(path, server.url), init),
    );
    await using h = await fixture();
    const inGame = () => fetch("/api/movie", { method: "POST" }).then((res) => res.text());
    h.run.upsertNetworkRule({ tag: "POST /api/movie", mode: "value", valueJson: '"game"' });
    if (mode === "recording") {
      expect(await inGame()).toBe("game");
      await h.play.importReproJson(h.run.exportRepro().json);
    }
    const run = h.play.state.state.run!;
    const model = new URL("/api/models/generation", server.url).href;
    expect((await client.requestJson("POST", model, { model: "actor.glb" })).data).toBe("POST");
    expect(await client.get(new URL("/_session/alive", server.url).href)).toBe("GET");
    const movie = await exporter.exportMovie(
      { file: "intro.timeline.json", expectedRevision: "R1" },
      () => {},
      new AbortController().signal,
    );
    expect(movie.path).toBe("intro.mp4");
    expect(run.liveDevGuard.records()).toEqual([]);
    expect(await inGame()).toBe("game");
    expect(run.writeBackRestriction()).toBeNull();
  },
);

test("a refused editor connection during playback leaves the recording editable", async () => {
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 403 }),
  });
  const url = new URL(SOCKET_PATH, server.url);
  url.protocol = "ws:";
  const open = openWebSocket(url, "expired");
  await using h = await fixture();
  await h.play.importReproJson(h.repro.json);
  const client = new SessionClient(open);
  try {
    await expect(client.ready()).rejects.toThrow();
    expect(client.state.connection).toBe("refused");
    expect(h.play.state.state.run!.writeBackRestriction()).toBeNull();
  } finally {
    client.dispose();
  }
});

test.each(["live", "history", "detached"])(
  "game cleanup retains the %s write policy",
  async (mode) => {
    let send!: PlatformHttpSend;
    await using h = await fixture({
      onConfigure: () =>
        Effect.gen(function* () {
          send = (yield* Platform).httpSend;
        }),
    });
    const { run, play, host } = h;
    const close = () => send({ method: "POST", url: "data:text/plain,closed" });
    const prepared = close();
    if (mode === "detached") run.switchToLiveDev();
    if (mode !== "live") await run.seekAsync(1);
    if (mode === "detached") {
      run.returnToLive();
      await run.whenSeekReady();
      const off = host.running.subscribe(() => {
        if (host.running.state.edits) return;
        off();
        run.switchToSandbox("schema-mock");
      });
    }
    const results: string[] = [];
    run.app.onDispose(() =>
      Effect.gen(function* () {
        results.push((yield* Effect.exit(prepared))._tag, (yield* Effect.exit(close()))._tag);
      }),
    );
    play.stop();
    await run.dispose();
    expect(results).toEqual(mode === "live" ? ["Success", "Success"] : ["Failure", "Failure"]);
  },
);

test.each(["success", "service unavailable", "late sandbox switch"])(
  "a live save during replay import receives its own response exactly once on %s",
  async (scenario) => {
    const received: string[] = [];
    const status = scenario === "service unavailable" ? 503 : 200;
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        received.push(await request.text());
        return new Response("live", { status });
      },
    });
    const url = new URL("/api/save", server.url).href;
    const senders: PlatformHttpSend[] = [];
    await using h = await fixture({
      onConfigure: () =>
        Effect.gen(function* () {
          senders.push((yield* Platform).httpSend);
        }),
    });
    const { run, play } = h;
    const live = senders[0]!;
    const checkpoint = { method: "POST", url, data: "checkpoint" } as const;
    run.upsertNetworkRule({ tag: "POST /api/save", mode: "value", valueJson: '"recorded"' });
    expect((await Effect.runPromise(live(checkpoint))).data).toBe("recorded");
    const recording = run.exportRepro();
    run.switchToLiveDev();
    run.app.onDispose(() => {
      if (scenario === "late sandbox switch") run.switchToSandbox("schema-mock");
      return live({ ...checkpoint, data: "final" }).pipe(Effect.asVoid, Effect.orDie);
    });

    await play.importReproJson(recording.json);
    await run.dispose();
    expect(received).toEqual(["final"]);
    expect(run.liveDevGuard.records().at(-1)).toMatchObject({
      ok: status === 200,
      dryRun: false,
      response: { statusCode: status, data: "live" },
    });
    const replay = play.state.state.run!;
    expect(replay.reproResult?.verdict).toBe("verified");
    expect((await Effect.runPromise(senders[1]!(checkpoint))).data).toBe("recorded");
    expect(replay.writeBackRestriction()).toBeNull();
  },
);

test("a save that finishes after the old World closes keeps its response and final step", async () => {
  const reply = Promise.withResolvers<Response>();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => reply.promise });
  let send!: PlatformHttpSend;
  await using h = await fixture({
    onConfigure: () =>
      Effect.gen(function* () {
        send = (yield* Platform).httpSend;
      }),
  });
  const { play, run, repro } = h;
  run.switchToLiveDev();
  const pending = Effect.runPromise(send({ url: server.url.href, method: "POST", data: "final" }));
  run.stepBy(2);
  const step = run.app.stepIndex;
  try {
    await play.importReproJson(repro.json);
    expect(run.app.world.disposed).toBeTrue();
  } finally {
    reply.resolve(new Response("saved"));
  }
  expect((await pending).data).toBe("saved");
  expect(run.liveDevGuard.records().at(-1)).toMatchObject({ stepIndex: step, ok: true });
  expect(play.writeBackRestriction()).toBeNull();
});

test("stop releases a pending seek before a reentrant async game cleanup fails", async () => {
  await using h = await fixture();
  const { run, play } = h;
  const restoring = Promise.withResolvers<AbortSignal>();
  const cleanup = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  run.registerSeekHook(({ signal }) => {
    restoring.resolve(signal);
    return release.promise;
  });
  let closing: Promise<void> | undefined;
  run.app.onDispose(() => {
    closing = run.dispose();
    cleanup.resolve();
    return Effect.promise(() => release.promise);
  });
  run.seek(0);
  const signal = await restoring.promise;
  const ready = run.whenSeekReady();
  expect(run.app.stepHookEnabled("scenes.sample")).toBeFalse();
  play.stop();
  await cleanup.promise;
  try {
    expect(closing).toBe(run.dispose());
    expect(signal.aborted).toBeTrue();
    expect(run.app.stepHookEnabled("scenes.sample")).toBeTrue();
    await ready;
  } finally {
    release.reject(new Error("plugin cleanup"));
    await expect(run.dispose()).rejects.toThrow("plugin cleanup");
  }
  expect(run.app.world.disposed).toBeTrue();
  expect(h.closed).toEqual([1]);
});

test("taking over drops only later overrides and keeps active edits undoable and promotable", async () => {
  await using h = await fixture();
  const { play, run, host } = h;
  run.edits.set([edit(321)]);
  run.edits.set([edit(99, "ball")], { kind: "step-override", step: 3 });
  run.seek(1);
  await run.whenSeekReady();
  run.edits.set([edit(42, "ball")], { kind: "step-override", step: 1 });
  play.takeOver();
  expect(play.writing.state.offer?.leaving?.to).toBe("take-over");
  play.writing.finish();
  run.pause();
  await run.whenSeekReady();
  expect(run.timeline.end).toBe(1);
  expect(run.timeline.overrideSteps()).toEqual([1]);
  expect(play.edits.state.list.map((e) => e.value)).toEqual([321, 42]);
  expect(host.running.state.resolved?.entities.get("box")?.components["Transform2D"]).toMatchObject(
    {
      x: 321,
    },
  );
  run.edits.undo();
  expect(play.edits.state.list.map((e) => e.value)).toEqual([321]);
  expect(run.edits.canUndo).toBe(true);
  play.stop();
  await play.writing.write();
  expect(h.project.resolve(file).entities.get("box")?.components["Transform2D"]).toMatchObject({
    x: 321,
  });
});

test("inspecting edits can cancel or restore the original cursor, world and edit history", async () => {
  await using h = await fixture();
  const { play, run, host } = h;
  run.edits.set([edit(321)]);
  run.edits.set([edit(77, "ball")], { kind: "step-override", step: 3 });
  run.edits.set([edit(50)]);
  run.edits.undo();
  run.seek(1);
  await run.whenSeekReady();
  const pending = play.edits.state;
  play.inspectPendingEdits();
  play.writing.back();
  expect(run.timeline.step).toBe(1);
  expect(run.timeline.inAttempt).toBe(true);
  expect(play.edits.state).toBe(pending);
  expect(run.edits.canRedo).toBe(true);
  play.inspectPendingEdits();
  play.writing.finish();
  await run.whenSeekReady();
  expect(run.timeline.inAttempt).toBe(false);
  expect(run.timeline.step).toBe(h.repro.bundle.currentStep);
  expect(run.timeline.overrideSteps()).toEqual([]);
  expect(run.timeline.initialWriteEntries()).toEqual([]);
  expect(host.running.state.resolved?.entities.get("box")?.components["Transform2D"]).toMatchObject(
    {
      x: 10,
    },
  );
  expect(play.edits.state.list).toEqual([]);
  expect(run.edits.canUndo).toBe(false);
  expect(run.edits.canRedo).toBe(false);
  expect(h.project.documents.get(file)).toEqual(source);
});

test("a failed promotion keeps the attempt and allows an explicit discard", async () => {
  await using h = await fixture();
  const { run, play, host } = h;
  run.edits.set([edit(321)]);
  play.returnToOriginal();
  expect(play.writing.state.offer?.leaving?.to).toBe("return-original");
  host.sendAll = async () => {
    throw new Error("stale revision");
  };
  await play.writing.write();
  expect(h.errors.map(String)).toContain("Error: stale revision");
  expect(play.writing.state.writing).toBe(false);
  expect(run.timeline.inAttempt).toBe(true);
  expect(run.edits.canUndo).toBe(true);
  play.writing.finish();
  expect(run.timeline.inAttempt).toBe(false);
  expect(run.timeline.step).toBe(h.repro.bundle.currentStep);
  expect(play.edits.state.list).toEqual([]);
});

test("an incompatible import preserves the live document, attempt, cursor and pending edits", async () => {
  await using h = await fixture();
  const { play, run, repro, host } = h;
  run.edits.set([edit(321)]);
  const before = host.running.state;
  const pending = play.edits.state;
  host.project.codeHash = "new";
  await expect(play.importReproJson(repro.json)).rejects.toThrow("codeHash");
  host.project.codeHash = "code";
  const change = h.project.begin("user:test", "move");
  change.run("component.set", { file, ...edit(16) });
  change.commit();
  await expect(play.importReproJson(repro.json)).rejects.toThrow("contentHash");
  expect(h.closed).toEqual([2, 3]);
  expect(play.state.state.run).toBe(run);
  expect(host.running.state).toBe(before);
  expect(play.edits.state).toBe(pending);
  expect(run.timeline.step).toBe(h.repro.bundle.currentStep);
  expect(run.timeline.inAttempt).toBe(true);
  expect(run.isDisposed).toBe(false);
  expect(play.container?.querySelectorAll("canvas")).toHaveLength(1);
});

function holdSecondGame() {
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    onConfigure(id: number) {
      if (id !== 2) return Effect.void;
      preparing.resolve();
      return Effect.promise(() => release.promise);
    },
    preparing: preparing.promise,
    release: release.resolve,
  };
}

test.each(["view", "run"])(
  "rejecting the imported %s restores edits made while preparing the replay",
  async (stage) => {
    const game = holdSecondGame();
    await using h = await fixture(game);
    const { play, host, run } = h;
    const opening = play.importReproJson(h.repro.json);
    await Promise.race([game.preparing, opening]);
    run.edits.set([edit(321)]);
    const live = host.running.state;
    const changes = stage === "view" ? host.running : play.state;
    const unsubscribe = changes.subscribe(() => {
      if (!host.running.state.edits || host.running.state.edits === run.edits) return;
      unsubscribe();
      throw new Error("cannot inspect this recording");
    });
    game.release();
    await h.waitForOffer(opening);
    play.writing.finish();
    await expect(opening).rejects.toThrow("cannot inspect this recording");
    expect(play.state.state.run === run).toBeTrue();
    expect(host.running.state.edits === live.edits).toBeTrue();
    expect(host.running.state.resolved === live.resolved).toBeTrue();
    expect(play.edits.state.list.map((change) => change.value)).toEqual([321]);
    expect(h.closed).toEqual([2]);
    run.edits.undo();
    expect(play.edits.state.list).toEqual([]);
  },
);

test("an inspector edit during rollback becomes the only value offered for promotion", async () => {
  await using h = await fixture();
  const { play, host, run, project } = h;
  run.edits.set([edit(321)]);
  const unsubscribe = play.state.subscribe(() => {
    const { run: active, starting } = play.state.state;
    if (!active || starting) return;
    if (active.importedRepro) throw new Error("cannot inspect this recording");
    unsubscribe();
    active.edits.undo();
    host.running.state.edits!.set([edit(735)]);
  });
  const opening = play.importReproJson(h.repro.json);
  await h.waitForOffer(opening);
  play.writing.finish();
  await expect(opening).rejects.toThrow("cannot inspect this recording");
  expect(h.errors).toEqual([]);
  expect(run.app.world.getField(run.liveEntity("box")!, Transform2D, "x")).toBe(735);
  expect(host.running.state.resolved?.entities.get("box")?.components.Transform2D?.x).toBe(735);
  expect(play.edits.state.list.map((entry) => entry.value)).toEqual([735]);
  play.stop();
  await play.writing.write();
  expect(project.resolve(file).entities.get("box")?.components.Transform2D?.x).toBe(735);
  project.undo("user:test");
  expect(project.documents.get(file)).toEqual(source);
});

test("command-palette cancellation and rejected writeback release only the hidden candidate", async () => {
  await using h = await fixture();
  const { play, run, repro, host } = h;
  run.edits.set([edit(321)]);
  const pending = play.edits.state;
  const view = host.running.state;
  await h.pick(null);
  await expect(h.pick(Promise.reject(new Error("read failed")))).rejects.toThrow("read failed");
  expect(play.writing.state.offer).toBeNull();
  const cancel = h.pick(Promise.resolve(repro.json));
  await h.waitForOffer(cancel);
  expect(play.state.state.run).toBe(run);
  expect(host.running.state).toBe(view);
  expect(play.edits.state).toBe(pending);
  expect(play.container?.querySelectorAll("canvas")).toHaveLength(2);
  play.writing.back();
  await cancel;
  expect(h.closed).toEqual([2]);
  const refused = h.pick(Promise.resolve(repro.json));
  await h.waitForOffer(refused);
  host.connection.revision = "R2";
  await play.writing.write();
  await refused;
  expect(h.errors.map(String)).toContain("Error: revision conflict");
  expect(h.closed).toEqual([2, 3]);
  expect(play.state.state.run).toBe(run);
  expect(host.running.state).toBe(view);
  expect(play.edits.state).toBe(pending);
  expect(run.timeline.step).toBe(h.repro.bundle.currentStep);
  expect(play.container?.querySelectorAll("canvas")).toHaveLength(1);
  run.edits.undo();
  expect(play.edits.state.list).toEqual([]);
});

test("an imported run uses the exported 30 Hz simulation rate when configuring the game", async () => {
  await using h = await fixture({ initialStepRate: 30 });
  expect(h.repro.bundle.stepRate).toBe(30);
  await h.play.importReproJson(h.repro.json);
  const next = h.play.state.state.run!;
  expect(next.stepRate).toBe(30);
  expect(next.reproResult?.verdict).toBe("verified");
});

test("one accepted import takes over the live view paused and always uses isolated services", async () => {
  await using h = await fixture();
  const { play, run, repro, host } = h;
  const json = JSON.stringify({
    ...repro.bundle,
    currentStep: 2,
    environment: {
      ...repro.bundle.environment,
      runEnv: { mode: "live-dev", sync: "live-attached" },
    },
  });
  run.edits.set([edit(100)]);
  const transitions: unknown[] = [];
  play.state.subscribe(() => transitions.push(play.state.state.run));
  const work = play.importReproJson(json);
  await h.waitForOffer(work);
  play.writing.finish();
  await work;
  const next = play.state.state.run!;
  expect(next).not.toBe(run);
  expect(transitions).toEqual([run, next]);
  expect(next.state.state).toMatchObject({
    mode: "paused",
    step: 2,
    end: 3,
    runEnv: { mode: "sandbox" },
  });
  expect(next.reproResult?.verdict).toBe("verified");
  expect(next.dbBridge).toBeUndefined();
  expect(host.running.state.edits).toBe(next.edits);
  expect(play.edits.state.list).toEqual([]);
  expect(h.closed).toEqual([1]);
  expect(play.container?.querySelectorAll("canvas")).toHaveLength(1);
  next.edits.set([edit(88)]);
  expect(play.edits.state.list.map((e) => e.value)).toEqual([88]);
  await expect(fetch("/api/unknown", { method: "POST" })).rejects.toThrow(
    "missing HTTP observation",
  );
});

test.each(["view", "run", "rejected run"])(
  "a takeover requested by the first %s notification belongs to that recording",
  async (stage) => {
    await using h = await fixture();
    const { play, run, project, host } = h;
    await run.seekAsync(1);
    const recording = run.exportRepro();
    run.edits.set([edit(321)]);
    const changes = stage === "view" ? host.running : play.state;
    const unsubscribe = changes.subscribe(() => {
      const next = play.state.state.run;
      if (!next?.importedRepro) return;
      unsubscribe();
      host.running.state.edits!.set([edit(735)]);
      play.takeOver();
      play.inspectPendingEdits();
      if (stage === "rejected run") throw new Error("panel refused the recording");
    });
    const opening = play.importReproJson(recording.json);
    await h.waitForOffer(opening);
    play.writing.finish();
    if (stage === "rejected run") {
      await expect(opening).rejects.toThrow("panel refused the recording");
      expect(play.state.state.run).toBe(run);
      expect(play.writing.state.offer).toBeNull();
      expect(play.edits.state.list.map((entry) => entry.value)).toEqual([321]);
      return;
    }
    await opening;
    expect(play.writing.state.offer?.leaving?.to).toBe("take-over");
    await play.writing.write();
    const accepted = play.state.state.run!;
    expect(accepted.isDisposed).toBeFalse();
    expect(accepted.timeline.end).toBe(1);
    expect(project.resolve(file).entities.get("box")?.components.Transform2D?.x).toBe(735);
  },
);

test("a panel returning to the first step cannot carry discarded edits into the next run", async () => {
  await using h = await fixture();
  const { play, run, host, project } = h;
  run.edits.createInitialEntity({ file, entity: "ghost", components: {} });
  host.running.state.edits!.set([edit(321)]);
  play.stop();
  const off = play.edits.subscribe(() => {
    if (play.edits.state.list.length) return;
    off();
    play.state.state.run?.seek(0);
  });
  play.writing.finish();
  await run.dispose();
  await play.start("first");
  const next = play.state.state.run!;
  next.pause();
  host.running.state.edits!.set([edit(42, "ball")]);
  play.stop();
  await play.writing.write();
  await next.dispose();
  const { entities } = project.resolve(file);
  expect(entities.get("ball")?.components.Transform2D?.x).toBe(42);
  expect(entities.get("box")?.components.Transform2D?.x).toBe(10);
  expect(entities.has("ghost")).toBeFalse();
});

test("a failing Inspector cannot hide undo from the next subscriber or break redo", async () => {
  await using h = await fixture();
  const { play, host, run } = h;
  host.running.state.edits!.set([edit(321)]);
  const recorded: unknown[] = [];
  play.edits.subscribe(() => recorded.push(play.edits.state.list.map((entry) => entry.value)));
  const error = new Error("panel cannot display the selection");
  const off = host.running.subscribe(() => {
    off();
    throw error;
  });
  run.edits.undo();
  expect(h.errors).toContain(error);
  expect(recorded).toEqual([[]]);
  run.edits.redo();
  expect(recorded).toEqual([[], [321]]);
});

test("the first Live Dev edit reaches the Inspector before observers see divergence", async () => {
  await using h = await fixture();
  const { play, run, host } = h;
  run.switchToLiveDev();
  let frame: unknown;
  const off = run.state.subscribe(() => {
    off();
    frame = [
      host.running.state.resolved?.entities.get("box")?.components.Transform2D?.x,
      play.edits.state.list.map((entry) => entry.value),
      run.state.state.runEnv,
    ];
  });
  host.running.state.edits!.set([edit(735)]);
  expect(frame).toEqual([735, [735], expect.objectContaining({ sync: "diverged-dry-run" })]);
});

test("an edit made from an undo notification has its own undo step", async () => {
  await using h = await fixture();
  const { play, run, host } = h;
  run.edits.set([edit(321)]);
  const off = play.edits.subscribe(() => {
    off();
    host.running.state.edits!.set([edit(735)]);
  });
  run.edits.undo();
  expect(run.edits.canRedo).toBeFalse();
  expect(play.edits.state.list.map((entry) => entry.value)).toEqual([735]);
  run.edits.undo();
  expect(play.edits.state.list).toEqual([]);
  expect(host.running.state.resolved?.entities.get("box")?.components.Transform2D?.x).toBe(10);
});

test("a file chosen while clearing edits can supersede the restart", async () => {
  await using h = await fixture();
  const { play, run, repro } = h;
  run.edits.set([edit(321)]);
  play.restart();
  const selected = Promise.withResolvers<string>();
  let opening: Promise<void> | undefined;
  const off = play.edits.subscribe(() => {
    off();
    opening = play.importReproJson(() => selected.promise);
  });
  play.writing.finish();
  await run.dispose();
  selected.resolve(repro.json);
  await opening;
  expect(play.state.state.run?.importedRepro).toBeTruthy();
  expect(play.edits.state.list).toEqual([]);
});

test.each(["end", "undo"])(
  "an %s during the write notification cancels the pending promotion",
  async (action) => {
    await using h = await fixture();
    const { play, run, project } = h;
    run.edits.set([edit(321)]);
    play.stop();
    const unsubscribe = play.writing.subscribe(() => {
      if (!play.writing.state.writing) return;
      unsubscribe();
      if (action === "end") play.end();
      else run.edits.undo();
    });
    await play.writing.write();
    expect(h.errors).toEqual([]);
    expect(project.documents.get(file)).toEqual(source);
    expect(run.isDisposed).toBe(action === "end");
    if (action === "end") expect(play.writing.state.offer).toBeNull();
    else expect(run.edits.canRedo).toBeTrue();
  },
);

test("ending play during a pending import releases both games without activating the candidate", async () => {
  const nativeFetch = globalThis.fetch;
  await using h = await fixture();
  h.run.edits.set([edit(53)]);
  const pending = h.play.edits.state;
  const work = h.play.importReproJson(h.repro.json);
  await h.waitForOffer(work);
  h.play.end();
  await work;
  await h.run.dispose();
  expect(h.closed.toSorted()).toEqual([1, 2]);
  expect(h.play.writing.state.offer).toBeNull();
  expect(h.play.edits.state).toBe(pending);
  expect(h.play.state.state.run).toBeNull();
  expect(h.play.container?.querySelectorAll("canvas")).toHaveLength(0);
  expect(globalThis.fetch).toBe(nativeFetch);
});

test("a project change after preparation aborts even an accepted discard", async () => {
  await using h = await fixture();
  h.run.edits.set([edit(321)]);
  const pending = h.play.edits.state;
  const work = h.play.importReproJson(h.repro.json);
  await h.waitForOffer(work);
  h.content.version++;
  h.play.writing.finish();
  await expect(work).rejects.toThrow("changed during import");
  expect(h.closed).toEqual([2]);
  expect(h.play.edits.state).toBe(pending);
  expect(h.run.edits.canUndo).toBe(true);
  expect(h.play.state.state.run).toBe(h.run);
});

test("an import from Edit mode reports an unchecked suffix while opening the requested cursor", async () => {
  await using h = await fixture();
  h.play.stop();
  const { bundle } = h.repro;
  await h.play.importReproJson(
    JSON.stringify({
      ...bundle,
      currentStep: 1,
      evidence: { ...bundle.evidence, gaps: [{ step: 2, reason: "missing observation" }] },
    }),
  );
  const run = h.play.state.state.run!;
  expect(run.timeline.step).toBe(1);
  expect(run.reproResult).toMatchObject({ verdict: "incomplete", step: 2 });
  expect(h.notices).toEqual([run.reproResult!.summary]);
  expect(h.closed).toEqual([1]);
});

test("a pending revision check does not hold a newer import", async () => {
  await using h = await fixture();
  const { connection } = h.host;
  let checking!: () => void;
  const ready = new Promise<void>((resolve) => {
    checking = resolve;
  });
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = connection.request;
  connection.request = async () => {
    checking();
    await wait;
  };
  const first = h.play.importReproJson(h.repro.json);
  await Promise.race([ready, first]);
  connection.request = request;
  try {
    await h.play.importReproJson(JSON.stringify({ ...h.repro.bundle, currentStep: 1 }));
  } finally {
    release();
  }
  await first;
  expect(h.play.state.state.run?.timeline.step).toBe(1);
  expect(h.closed).toEqual([2, 1]);
});

test("saving during import commits once and cancels the prepared replay without a conflict", async () => {
  await using h = await fixture();
  h.run.edits.set([edit(321)]);
  const work = h.play.importReproJson(h.repro.json);
  await h.waitForOffer(work);
  await h.play.writing.write();
  await work;
  expect(h.errors).toEqual([]);
  expect(h.play.writing.state.offer).toBeNull();
  expect(h.play.state.state.starting).toBe(false);
  expect(h.project.resolve(file).entities.get("box")?.components["Transform2D"]).toMatchObject({
    x: 321,
  });
  expect(h.play.state.state.run).toBe(h.run);
  expect(h.run.timeline.inAttempt).toBe(true);
  expect(h.run.edits.canUndo).toBe(true);
  expect(h.play.writing.groups(null)).toEqual([]);
  expect(h.closed).toEqual([2]);
  h.play.inspectPendingEdits();
  expect(h.play.writing.state.offer?.leaving?.to).toBe("inspect");
  h.play.writing.finish();
  await h.run.whenSeekReady();
  expect(h.run.timeline.inAttempt).toBe(false);
  expect(h.project.resolve(file).entities.get("box")?.components["Transform2D"]).toMatchObject({
    x: 321,
  });
  h.project.undo("user:test");
  expect(h.project.documents.get(file)).toEqual(source);
});

test("discarding during import still checks the prepared revision before handing off edits", async () => {
  await using h = await fixture();
  h.run.edits.set([edit(321)]);
  const pending = h.play.edits.state;
  const work = h.play.importReproJson(h.repro.json);
  await h.waitForOffer(work);
  h.host.connection.revision = "R2";
  h.play.writing.finish();
  await expect(work).rejects.toThrow("revision conflict");
  expect(h.play.state.state.run).toBe(h.run);
  expect(h.play.edits.state).toBe(pending);
  expect(h.run.edits.canUndo).toBe(true);
  expect(h.closed).toEqual([2]);
});

test("only a step override still requires a decision before reconnecting live services", async () => {
  await using h = await fixture();
  h.run.switchToLiveDev();
  h.run.edits.set([edit(73)], { kind: "step-override", step: h.repro.bundle.currentStep });
  h.play.reconnectLiveDev();
  expect(h.play.writing.state.offer?.leaving?.to).toBe("return-original");
  expect(h.play.writing.chosen(h.play.writing.groups(null)).flatMap((group) => group.rows)).toEqual(
    [],
  );
  h.play.writing.back();
  expect(h.run.timeline.inAttempt).toBe(true);
  expect(h.run.timeline.overrideSteps()).toEqual([3]);
  expect(h.run.liveDevGuard.getState()).toMatchObject({ sync: "diverged-dry-run" });
  h.play.reconnectLiveDev();
  h.play.writing.finish();
  await h.run.whenSeekReady();
  expect(h.run.timeline.inAttempt).toBe(false);
  expect(h.run.timeline.overrideSteps()).toEqual([]);
});

test("superseding an import awaiting a decision closes its scope and asks about the same edits", async () => {
  await using h = await fixture();
  h.run.edits.set([edit(321)]);
  const first = h.play.importReproJson(h.repro.json);
  await h.waitForOffer(first);
  const second = h.play.importReproJson(h.repro.json);
  await h.waitForOffer(second);
  await first;
  expect(h.closed).toEqual([2]);
  expect(h.play.edits.state.list.map((e) => e.value)).toEqual([321]);
  h.play.writing.back();
  await second;
  expect(h.closed).toEqual([2, 3]);
  expect(h.play.state.state.run).toBe(h.run);
});

test("newer imports supersede pending file reads and interrupt an opening game", async () => {
  const game = holdSecondGame();
  await using h = await fixture(game);
  const reading = Promise.withResolvers<string>();
  const slowRead = h.pick(reading.promise);
  const slowGame = h.pick(Promise.resolve(h.repro.json));
  await Promise.race([game.preparing, slowGame]);
  const latest = h.pick(Promise.resolve(JSON.stringify({ ...h.repro.bundle, currentStep: 1 })));
  await latest;
  reading.resolve(h.repro.json);
  await Promise.all([slowRead, slowGame]);
  expect(h.play.state.state.run?.timeline.step).toBe(1);
  expect(h.closed).toEqual([2, 1]);
  expect(h.errors).toEqual([]);
  expect(h.play.container?.querySelectorAll("canvas")).toHaveLength(1);
});

test("a superseded start stays cancelled when the newer replay fails", async () => {
  const reading = Promise.withResolvers<string | null>();
  const game = holdSecondGame();
  await using h = await fixture(game);
  const { play, host } = h;
  play.stop();
  await h.run.dispose();
  host.project.codeHash = "new";
  const first = play.importReproJson(() => reading.promise);
  const second = play.start("first");
  await Promise.race([game.preparing, second]);
  const third = play.importReproJson(h.repro.json);
  reading.resolve(null);
  game.release();
  await Promise.all([first, second, expect(third).rejects.toThrow("codeHash")]);
  expect(play.state.state.run === null).toBeTrue();
  expect(play.container?.querySelectorAll("canvas")).toHaveLength(0);
});

test("stop, restart and a new takeover respect cancellation, then promote only selected initial edits in one undo", async () => {
  await using h = await fixture();
  const { play, run, project } = h;
  run.edits.set([edit(321), edit(20, "ball")]);
  run.edits.set([{ entity: "ball", component: "Transform2D", fields: { rotation: 5 } }]);
  run.edits.set([edit(99)], { kind: "step-override", step: h.repro.bundle.currentStep });
  run.seek(1);
  await run.whenSeekReady();
  const pending = play.edits.state;
  for (const [to, request] of [
    ["restart", () => play.restart()],
    ["take-over", () => play.takeOver()],
    ["stop", () => play.stop()],
    ["return-original", () => play.returnToOriginal()],
  ] as const) {
    request();
    expect(play.writing.state.offer?.leaving?.to).toBe(to);
    play.writing.back();
    expect(play.edits.state).toBe(pending);
    expect(play.state.state.run).toBe(run);
    expect(run.timeline.step).toBe(1);
    expect(run.timeline.end).toBe(h.repro.bundle.endStep);
  }
  play.stop();
  const rows = play.writing.groups(null).flatMap((group) => group.rows);
  const ticks = Object.fromEntries(
    rows.map((row) => [row.key, !row.edits.some((e) => e.field === "rotation")]),
  );
  play.writing.set({ ticks });
  await play.writing.write();
  expect(play.state.state.run).toBeNull();
  expect(project.resolve(file).entities.get("box")?.components["Transform2D"]).toMatchObject({
    x: 321,
  });
  expect(project.resolve(file).entities.get("ball")?.components["Transform2D"]).toMatchObject({
    x: 20,
  });
  expect(
    project.resolve(file).entities.get("ball")?.components["Transform2D"]?.["rotation"],
  ).not.toBe(5);
  project.undo("user:test");
  expect(project.documents.get(file)).toEqual(source);
});
