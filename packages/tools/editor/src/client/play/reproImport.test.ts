import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { Assets, assetsPlugin } from "@takten/assets";
import { AudioMixer, audioPlugin } from "@takten/audio";
import { silentAudio, type SilentAudio } from "@takten/audio-silent";
import { EditSession, type CommandCall } from "@takten/commands";
import { captureGeometry, collisionKind, collisionPartName } from "@takten/build/collision";
import { runContentHash } from "@takten/build/content";
import { bakeDocumentMaps3D } from "@takten/build/navigation3d";
import { buildApp, createApp, type AppOptions } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { geometryCatalog3D, Physics3D, physics3dPlugin } from "@takten/physics3d";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Transform2D, transformPlugin } from "@takten/transform";
import { authoring as transforms } from "@takten/transform/authoring";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";

import { EMPTY_CONTENT_META, EMPTY_CONTENT_SNAPSHOT } from "../../contentTypes";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom } from "../../ui/testDomHarness";
import type { EditorService } from "../editor";
import { Store } from "../store";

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

async function fixture({
  onConfigure,
  initialStepRate,
  audio,
  collision,
}: {
  onConfigure?: (id: number) => Effect.Effect<void>;
  initialStepRate?: number;
  audio?: SilentAudio;
  collision?: {
    disk: ReturnType<typeof collisionProject>;
    draft: ReturnType<typeof collisionProject>;
  };
} = {}) {
  const dom = installTestDom({ clientWidth: () => 640, clientHeight: () => 360 });
  const media = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: window.matchMedia });
  const scope = Scope.makeUnsafe();
  const project =
    collision?.draft.session ?? new EditSession({ registry, documents: new Map([[file, source]]) });
  const closed: number[] = [];
  let opened = 0;
  const actions = new Map<string, () => void>();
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
    allDataKinds: collision ? [collisionKind] : [],
    assetPathOf: () => null,
    extensions: new Store({ dataFiles: [] }),
    connection,
    project: {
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
            const game = createApp(
              initial ? { ...options, stepRate: initialStepRate } : options,
            ).use(transformPlugin);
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
        if (path !== "/api/content/play") return { ...command, dbCheckpointId: 1 };
        const { source, geometryFingerprint } = command as {
          source: "disk" | "session";
          geometryFingerprint?: string;
        };
        const selected = source === "disk" && collision ? collision.disk.session : project;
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
    action: (action: { id: string; run(): void }) =>
      Effect.sync(() => {
        actions.set(action.id, action.run);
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
    await play.start("first", collision ? { source: "disk" } : undefined);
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
  let releaseRead!: (json: string) => void;
  let opened!: () => void;
  const opening = new Promise<void>((resolve) => {
    opened = resolve;
  });
  await using h = await fixture({
    onConfigure(id) {
      if (id !== 2) return Effect.void;
      opened();
      return Effect.never;
    },
  });
  const slowRead = h.pick(
    new Promise((resolve) => {
      releaseRead = resolve;
    }),
  );
  const slowGame = h.pick(Promise.resolve(h.repro.json));
  await Promise.race([opening, slowGame]);
  const latest = h.pick(Promise.resolve(JSON.stringify({ ...h.repro.bundle, currentStep: 1 })));
  await latest;
  releaseRead(h.repro.json);
  await Promise.all([slowRead, slowGame]);
  expect(h.play.state.state.run?.timeline.step).toBe(1);
  expect(h.closed).toEqual([2, 1]);
  expect(h.errors).toEqual([]);
  expect(h.play.container?.querySelectorAll("canvas")).toHaveLength(1);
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
