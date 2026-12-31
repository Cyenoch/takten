import { expect, test } from "bun:test";
import { animationPlugin, Animations } from "@takten/animation";
import { Assets, assetsPlugin, type AssetRegistry } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Model3D, VisibilityRange3D } from "@takten/graphics3d";
import { ComponentRegistry, compileScene, decodeDocument, resolveDocument } from "@takten/scene";
import type { SessionStatus } from "@takten/session/client";
import { Transform3D, transformPlugin } from "@takten/transform";
import { Effect, Fiber, Queue, Semaphore } from "effect";
import type { EditorService } from "../editor";
import { Store } from "../store";
import { clearDocumentViewFlags, soloEntityVisibility, visibilityGroupOf } from "../tree";
import { editModelRequests } from "./assetResolver";
import { EditModels } from "./editModels";

const model = "actor.glb";
const level = "actor.lod";
const clip = "wave.clip.json";
const part = (hash: string, path = model) => `${path}.parts/${hash}/0.bin`;

test("a cold group loads a shared model once and defers only excluded display models", async () => {
  const file = "scenes/shop.scene";
  const registry = new ComponentRegistry()
    .register(Transform3D)
    .register(Model3D, {
      fields: {
        source: { asset: "model3d", inSteps: false },
        skin: { asset: "model3d", inSteps: false },
      },
    })
    .register(VisibilityRange3D, { fields: { base: { asset: "model3d", inSteps: false } } });
  const member = (chunk: string, source: string) => ({
    Model3D: { source },
    VisibilityRange3D: { chunk },
  });
  const scene = decodeDocument(
    {
      entities: {
        front: {},
        back: {},
        a: member("front", "oak.glb"),
        b: member("front", "oak.glb"),
        c: member("back", "oak.glb"),
        gallery: { domain: "presentation", Transform3D: {} },
        d: {
          Transform3D: {},
          Model3D: { source: "remote.glb" },
          presentation: { components: { VisibilityRange3D: { chunk: "gallery" } } },
        },
        e: {
          Model3D: { source: "exact.glb" },
          VisibilityRange3D: { chunk: "back", base: "coarse.glb", deviation: 0.1 },
        },
      },
    },
    file,
    registry,
  );
  const documents = new Map([[file, scene]]);
  const resolved = resolveDocument(documents, registry, file);
  const calls: string[] = [];
  const editor = {
    connection: new Store({ data: new Map(), assets: [], status: drafts() }),
    service: {
      requestJson: async (_method: string, _path: string, body: { model: string }) => {
        calls.push(body.model);
        return response("a", 1);
      },
    },
  };
  const models = new EditModels(editor as unknown as EditorService, () => {});
  try {
    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(createApp({ maxEntities: 12 }).use(assetsPlugin));
        const assets = app.get(Assets) as AssetRegistry;
        assets.setLoader("model3d", { load: (path) => models.text(path)!, unload() {} });
        const resolve = (kind: string, path: string, deferred?: boolean) =>
          assets.byPath(kind, path, deferred);
        soloEntityVisibility(file, resolved, "a", "group");
        const waiting = new Set<string>();
        const resolveAsset = editModelRequests(resolved, resolve, waiting);
        compileScene(file, { documents, registry, mergedPreview: true, resolveAsset });
        yield* assets.whenLoaded();
        expect(calls).toEqual(["oak.glb"]);
        expect(visibilityGroupOf(resolved, "d")).toBe("gallery");
        soloEntityVisibility(file, resolved, "b", "group");
        editModelRequests(resolved, resolve, waiting);
        yield* assets.whenLoaded();
        expect(calls.sort()).toEqual(["coarse.glb", "oak.glb", "remote.glb"]);
      }),
    );
  } finally {
    models.dispose();
    clearDocumentViewFlags(file);
  }
});

function drafts(
  sourceDrafts: Record<string, string> = {},
  sourceDraftAssets: Record<string, string[]> = {},
  busy: SessionStatus["busy"] = null,
) {
  return { busy, conflicts: [], diskProblems: [], sourceDrafts, sourceDraftAssets };
}

function response(hash: string, node: number) {
  const rest = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
  const binding = {
    source: model,
    scene: {
      name: "Main",
      nodes: [
        { ...rest, id: "root", index: 1 - node, parent: -1 },
        { ...rest, id: "hand", index: node, parent: 1 - node },
      ],
    },
    take: {
      name: "Wave",
      duration: 1,
      channels: [
        {
          node,
          path: "translation",
          interpolation: "LINEAR",
          times: [0, 1],
          values: [0, 0, 0, 4, 0, 0],
        },
      ],
    },
  };
  return {
    ok: true,
    data: {
      descriptor: JSON.stringify({ hash, node }),
      parts: { [part(hash)]: hash },
      machines: {
        "wave.machine.json": {
          version: 2,
          kind: "machine",
          start: "wave",
          states: { wave: { clip: { library: model, take: "Wave", loop: "loop" } } },
          takes: { [JSON.stringify([model, null, "Wave"])]: binding },
        },
      },
      clips: { [clip]: { version: 2, kind: "clip", model: binding } },
    },
  };
}

test("the viewport publishes the installed model and its level together, leaving a cold sibling deferred", () =>
  runTest(
    Effect.gen(function* () {
      const hidden = "hidden.lod";
      const floor = { source: model, error: 0.1 };
      const connection = new Store({
        assets: [model, level, hidden],
        data: new Map([
          ["assets/" + level, floor],
          ["assets/" + hidden, floor],
        ]),
        status: drafts(),
      });
      let revision = 0;
      const requested: string[] = [];
      const delayed = Promise.withResolvers<void>();
      const overtaken = Promise.withResolvers<void>();
      const rebuilding = Promise.withResolvers<void>();
      const oldReady = Promise.withResolvers<void>();
      let ready = Promise.withResolvers<void>();
      const failures: Error[] = [];
      const editor = {
        connection,
        assetFileOf: (path: string) => "assets/" + path,
        assetPathOf: (file: string) => file.slice(7),
        service: {
          async requestJson(_method: string, _path: string, body: { model: string }) {
            const path = body.model;
            const hash = String(revision);
            requested.push(path);
            if (revision === 1 && path === level) await delayed.promise;
            if (revision === 4 && path === model) await overtaken.promise;
            if (revision === 7 && path === model) await rebuilding.promise;
            if (revision === 1 && path === model) oldReady.resolve();
            const result = response(hash, 0);
            if (path.endsWith(".lod")) Object.assign(result.data, { clips: {}, machines: {} });
            return result;
          },
        },
        report: (error: Error) => failures.push(error),
      };
      const app = yield* buildApp(createApp().use(assetsPlugin));
      const models = new EditModels(editor as unknown as EditorService, () => ready.resolve());
      yield* Effect.addFinalizer(() => Effect.sync(() => models.dispose()));
      const assets = app.get(Assets) as AssetRegistry;
      const loader = assets.setLoader<string, unknown, "model3d">("model3d", {
        load: (path) => Effect.map(models.text(path)!, (text) => JSON.parse(text).hash),
        fileChanged() {},
        inUse: () => false,
        unload() {},
        validateReplacement(handle, version, related) {
          if (!related?.clips.has(clip)) throw new Error("missing shared clip");
          if (assets.nameOf(handle) === level && version === "2") throw new Error("invalid level");
        },
      });
      const a = assets.asset("model3d", model);
      const b = assets.asset("model3d", level);
      const cold = assets.declare("model3d", hidden);
      yield* assets.whenLoaded([a, b]);
      const installed = () => [loader.get(a), loader.get(b)];
      const update = () => {
        revision++;
        ready = Promise.withResolvers<void>();
        connection.set({ assets: [model, level, hidden] });
        models.sync(app);
        return Effect.promise(() => ready.promise);
      };
      const first = update();
      yield* Effect.promise(() => oldReady.promise);
      yield* Effect.yieldNow;
      assets.advance(0);
      expect(installed()).toEqual(["0", "0"]);
      delayed.resolve();
      yield* first;
      assets.advance(0);
      expect(installed()).toEqual(["1", "1"]);
      expect(models.url(part("1"))).toBe("1");
      yield* update();
      assets.advance(0);
      expect(failures.map((failure) => failure.message)).toEqual([
        expect.stringContaining("invalid level"),
      ]);
      expect(installed()).toEqual(["1", "1"]);
      expect(models.url(part("2"))).toBeUndefined();
      yield* update();
      assets.advance(0);
      expect(installed()).toEqual(["3", "3"]);
      expect(assets.status(cold).state).toBe("released");
      expect(requested).not.toContain(hidden);
      yield* assets.whenLoaded([cold]);
      expect(loader.get(cold)).toBe("3");
      expect(requested.filter((path) => path === hidden)).toHaveLength(1);
      assets.release([cold]);
      assets.advance(0);
      assets.advance(0);
      expect(assets.status(cold).state).toBe("released");
      update();
      revision++;
      ready = Promise.withResolvers<void>();
      connection.set({
        data: new Map(connection.state.data).set("assets/" + level, { ...floor, error: 0.02 }),
      });
      models.sync(app);
      overtaken.resolve();
      yield* Effect.promise(() => ready.promise);
      assets.advance(0);
      expect(installed()).toEqual(["5", "5"]);
      yield* update();
      assets.advance(0);
      expect(installed()).toEqual(["6", "6"]);
      expect(requested.filter((path) => path === hidden)).toHaveLength(1);
      yield* assets.whenLoaded([cold]);
      expect(loader.get(cold)).toBe("6");

      // Zooming out can release the detailed model during the HTTP rebuild.
      const rebuilt = update();
      assets.release([a, cold], [b]);
      assets.advance(0);
      assets.advance(0);
      expect(assets.status(a).state).toBe("released");
      rebuilding.resolve();
      yield* rebuilt;
      assets.advance(0);
      expect(loader.get(b)).toBe("7");
      expect(assets.status(a).state).toBe("released");
      yield* assets.whenLoaded([a]);
      expect(installed()).toEqual(["7", "7"]);
      expect(requested.filter((path) => path === model)).toHaveLength(8);
    }),
  ));

function* openFamily(
  scenario:
    | "animated"
    | "invalid detail"
    | "invalid level"
    | "display only"
    | "broken detail"
    | "broken return"
    | "missing level" = "animated",
  stageReplacement = () => ({ current: () => true, prepare: async () => {} }),
) {
  const displayOnly = scenario === "display only";
  const data = new Map<string, object>([["assets/" + level, { source: model, error: 0.1 }]]);
  if (!displayOnly) data.set("assets/" + clip, { model: { source: model, clip: "Wave" } });
  const connection = new Store({
    assets: [model, level],
    data,
    status: drafts(),
  });
  const requests: string[] = [];
  const failures: Error[] = [];
  const rebuild = Promise.withResolvers<void>();
  const readingLevel = Promise.withResolvers<void>();
  const redraws = yield* Queue.unbounded<void>();
  let revision = 0;
  let rebuilding = rebuild.promise;
  const editor = {
    connection,
    assetFileOf: (path: string) => "assets/" + path,
    assetPathOf: (file: string) => file.slice(7),
    service: {
      async requestJson(_method: string, _path: string, { model: path }: { model: string }) {
        const hash = String(revision);
        if (scenario === "missing level" && path === level && hash === "0")
          return { ok: false, data: { code: "LIMIT", message: "missing level" } };
        if (revision) {
          requests.push(path);
          if (path === model) await rebuilding;
        }
        const result = response(hash, hash === "0" ? 1 : 0);
        if (path === model && !displayOnly) return result;
        return {
          ok: true,
          data: {
            descriptor: result.data.descriptor,
            parts: { [part(hash, path)]: hash },
            clips: {},
            machines: {},
          },
        };
      },
    },
    report: (error: Error) => failures.push(error),
  };
  const app = yield* buildApp(
    createApp().use(transformPlugin).use(assetsPlugin).use(animationPlugin()),
  );
  const assets = app.get(Assets) as AssetRegistry;
  const animations = app.get(Animations);
  const models = new EditModels(editor as unknown as EditorService, () =>
    Queue.offerUnsafe(redraws, undefined),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => models.dispose()));
  yield* models.prime();
  models.start(app);
  // The renderer can admit just one model at a time, including descriptor reads.
  const admission = yield* Semaphore.make(1);
  const loader = assets.setLoader<string, unknown, "model3d">("model3d", {
    load: (path) =>
      admission.withPermit(
        Effect.suspend(() => {
          if (path === level && revision === 1) readingLevel.resolve();
          return Effect.map(models.text(path)!, (text) => {
            const { hash } = JSON.parse(text);
            if (
              path === model &&
              hash === "0" &&
              (scenario === "broken detail" || (scenario === "broken return" && revision === 1))
            )
              throw new Error("could not decode detail");
            return hash;
          });
        }),
      ),
    fileChanged() {},
    inUse: () => false,
    unload() {},
    interruptibleReload: true,
    stageReplacement,
    validateReplacement(handle, _value, related) {
      if (
        !displayOnly &&
        (!related?.clips.has(clip) || !related.machines?.has("wave.machine.json"))
      )
        throw new Error("missing shared animation");
      if (scenario === "invalid level" && assets.nameOf(handle) === level)
        throw new Error("invalid level");
      if (scenario === "invalid detail" && assets.nameOf(handle) === model)
        throw new Error("invalid detail");
    },
  });
  const detail = assets.asset("model3d", model);
  const base = assets.asset("model3d", level);
  if (scenario === "broken detail" || scenario === "missing level") {
    const failure = yield* Effect.flip(assets.whenLoaded([detail, base]));
    expect(failure.message).toContain(
      scenario === "broken detail" ? "could not decode detail" : "missing level",
    );
  } else yield* assets.whenLoaded([detail, base]);
  const initial = animations.revision;
  const edit = (waitFor = rebuild.promise) => {
    revision++;
    rebuilding = waitFor;
    connection.set({ assets: [model, level] });
    models.sync(app);
  };
  const leaveDetail = () => {
    assets.release([detail], [base]);
    assets.advance(0);
    assets.advance(0);
    expect(assets.status(detail).state).toBe("released");
  };
  return {
    assets,
    animations,
    models,
    loader,
    detail,
    base,
    initial,
    failures,
    requests,
    edit,
    leaveDetail,
    rebuild,
    readingLevel,
    ready: Queue.take(redraws),
    sync: () => models.sync(app),
  };
}

test("a rejected edit preserves a lone returning model and its waiting reader", () =>
  runTest(
    Effect.gen(function* () {
      const family = yield* openFamily("invalid detail");
      const { assets, animations, models, loader, detail, base, initial } = family;
      assets.release([detail, base]);
      assets.advance(0);
      assets.advance(0);
      expect(assets.status(detail).state).toBe("released");
      family.edit();
      const reader = yield* Effect.forkChild(assets.whenLoaded([detail]), {
        startImmediately: true,
      });
      expect(assets.status(detail).state).toBe("pending");
      family.rebuild.resolve();
      yield* family.ready;
      assets.advance(0);
      expect(family.failures.map((error) => error.message)).toEqual([
        expect.stringContaining("invalid detail"),
      ]);
      expect(assets.status(detail).state).toBe("loaded");
      yield* Fiber.join(reader);
      expect(loader.get(detail)).toBe("0");
      expect(models.url(part("0"))).toBe("0");
      expect(models.url(part("1"))).toBeUndefined();
      expect(animations.revision).toBe(initial);
      expect(family.requests).toEqual([model]);
    }),
  ));

test("revisiting a detail level while its sibling awaits validation reads the published bytes", () =>
  runTest(
    Effect.gen(function* () {
      const family = yield* openFamily("invalid level");
      const { assets, animations, models, loader, detail, base, initial, failures } = family;
      family.edit();
      family.leaveDetail();
      family.rebuild.resolve();
      yield* family.ready;
      yield* assets.whenLoaded([detail]);
      expect(loader.get(detail)).toBe("0");
      expect(models.url(part("0"))).toBe("0");
      expect(models.url(part("1"))).toBeUndefined();
      assets.advance(0);
      expect(failures.map((error) => error.message)).toEqual([
        expect.stringContaining("invalid level"),
      ]);
      expect([loader.get(detail), loader.get(base)]).toEqual(["0", "0"]);
      expect(animations.revision).toBe(initial);
      expect(models.url(part("1"))).toBeUndefined();
    }),
  ));

test.each(["pending", "loaded"])(
  "a returning %s model rejoins the replacement before any level or animation publishes",
  (state) =>
    runTest(
      Effect.gen(function* () {
        const family = yield* openFamily();
        const { assets, animations, loader, detail, base, initial } = family;
        family.edit();
        family.leaveDetail();
        family.rebuild.resolve();
        yield* family.ready;
        assets.asset("model3d", model);
        if (state === "loaded") yield* assets.whenLoaded([detail]);
        expect(assets.status(detail).state).toBe(state);
        assets.advance(0);
        expect(animations.revision).toBe(initial);
        expect(loader.get(base)).toBe("0");
        yield* assets.whenLoaded([detail]);
        yield* family.ready;
        expect(loader.get(detail)).toBe("0");
        assets.advance(0);
        expect([loader.get(detail), loader.get(base)]).toEqual(["1", "1"]);
        expect(animations.revision).toBe(initial + 1);
        expect(family.failures).toEqual([]);
        expect(family.requests.toSorted()).toEqual([model, level]);
      }),
    ),
);

test("an evicted animation library waits for its loaded level to pass validation", () =>
  runTest(
    Effect.gen(function* () {
      const family = yield* openFamily("invalid level");
      const { assets, animations, models, loader, detail, base, initial, failures } = family;
      family.leaveDetail();
      family.edit();
      family.rebuild.resolve();
      yield* family.ready;
      expect(animations.revision).toBe(initial);
      assets.advance(0);
      expect(failures.map((error) => error.message)).toEqual([
        expect.stringContaining("invalid level"),
      ]);
      expect(loader.get(base)).toBe("0");
      expect(assets.status(detail).state).toBe("released");
      expect(models.url(part("0"))).toBe("0");
      expect(models.url(part("1"))).toBeUndefined();
      expect(animations.revision).toBe(initial);
    }),
  ));

test("eviction during upload reuses the compiled family for the surviving level", () =>
  runTest(
    Effect.gen(function* () {
      const staging = Promise.withResolvers<void>();
      const upload = Promise.withResolvers<void>();
      const family = yield* openFamily("animated", () => ({
        current: () => true,
        prepare: async () => {
          staging.resolve();
          await upload.promise;
        },
      }));
      const { assets, animations, models, loader, detail, base, initial, failures } = family;
      family.edit();
      family.rebuild.resolve();
      yield* Effect.promise(() => staging.promise);
      try {
        family.leaveDetail();
        family.sync();
        expect(family.requests.toSorted()).toEqual([model, level]);
      } finally {
        upload.resolve();
      }
      yield* family.ready;
      expect(loader.get(base)).toBe("0");
      expect(animations.revision).toBe(initial);
      assets.advance(0);
      expect(failures).toEqual([]);
      expect(loader.get(base)).toBe("1");
      expect(animations.revision).toBe(initial + 1);
      expect(assets.status(detail).state).toBe("released");
      expect(models.url(part("1"))).toBe("1");
      yield* assets.whenLoaded([detail]);
      expect(loader.get(detail)).toBe("1");
      expect(family.requests.toSorted()).toEqual([model, level]);
    }),
  ));

test("an edit repairs a failed first decode alongside a displayed sibling", () =>
  runTest(
    Effect.gen(function* () {
      const family = yield* openFamily("broken detail");
      const { assets, animations, loader, detail, base, initial } = family;
      expect(assets.status(detail).state).toBe("failed");
      family.edit();
      family.rebuild.resolve();
      yield* family.ready;
      expect(loader.get(base)).toBe("0");
      expect(animations.revision).toBe(initial);
      assets.advance(0);
      expect(assets.status(detail).state).not.toBe("failed");
      yield* assets.whenLoaded([detail]);
      expect([loader.get(detail), loader.get(base)]).toEqual(["1", "1"]);
      expect(animations.revision).toBe(initial + 1);
      expect(family.failures).toEqual([]);
      expect(family.requests.toSorted()).toEqual([model, level]);
    }),
  ));

test("a failed return to the old detail does not discard the compiled repair", () =>
  runTest(
    Effect.gen(function* () {
      const family = yield* openFamily("broken return");
      const { assets, animations, loader, detail, base, initial } = family;
      family.edit();
      family.leaveDetail();
      family.rebuild.resolve();
      yield* family.ready;
      assets.asset("model3d", model);
      assets.advance(0);
      const failure = yield* Effect.flip(assets.whenLoaded([detail]));
      expect(failure.message).toContain("could not decode detail");
      expect(animations.revision).toBe(initial);
      expect(loader.get(base)).toBe("0");
      yield* family.ready;
      assets.advance(0);
      yield* assets.whenLoaded([detail]);
      expect([loader.get(detail), loader.get(base)]).toEqual(["1", "1"]);
      expect(animations.revision).toBe(initial + 1);
      expect(family.requests.toSorted()).toEqual([model, level]);
    }),
  ));

test.each(["pending", "loaded"])(
  "a first-load waiter follows the replacement when a %s sibling rejoins",
  (state) =>
    runTest(
      Effect.gen(function* () {
        const family = yield* openFamily("missing level");
        const { assets, animations, loader, detail, base, initial } = family;
        family.leaveDetail();
        family.edit();
        family.rebuild.resolve();
        yield* family.ready;
        expect(assets.status(base).state).toBe("pending");
        const reader = yield* Effect.forkChild(
          Effect.map(assets.whenLoaded([base]), () => loader.get(base)),
          { startImmediately: true },
        );
        assets.asset("model3d", model);
        if (state === "loaded") yield* assets.whenLoaded([detail]);
        expect(assets.status(detail).state).toBe(state);
        assets.advance(0);
        expect(assets.status(base).state).toBe("pending");
        expect(animations.revision).toBe(initial);
        yield* family.ready;
        expect(reader.pollUnsafe()).toBeUndefined();
        assets.advance(0);
        expect(yield* Fiber.join(reader)).toBe("1");
        expect(loader.get(detail)).toBe("1");
        expect(animations.revision).toBe(initial + 1);
        expect(family.failures).toEqual([]);
        expect(family.requests.toSorted()).toEqual([model, level]);
      }),
    ),
);

test("a regrouped first load waits for repaired bytes even when the failed decode was cached", () =>
  runTest(
    Effect.gen(function* () {
      const family = yield* openFamily("broken detail");
      const { assets, loader, detail, base } = family;
      family.edit();
      assets.release([base], [detail]);
      assets.advance(0);
      assets.advance(0);
      expect(assets.status(base).state).toBe("released");
      family.rebuild.resolve();
      yield* family.ready;
      const reader = yield* Effect.forkChild(assets.whenLoaded([detail]), {
        startImmediately: true,
      });
      yield* assets.whenLoaded([base]);
      assets.advance(0);
      yield* family.ready;
      expect(reader.pollUnsafe()).toBeUndefined();
      assets.advance(0);
      yield* Fiber.join(reader);
      expect([loader.get(detail), loader.get(base)]).toEqual(["1", "1"]);
      expect(family.requests.toSorted()).toEqual([model, level]);
    }),
  ));

test.each(["invalid upload", "no active graphics device"])(
  "a rejected regroup reports %s to the first reader without fetching the rejected edit again",
  (reason) =>
    runTest(
      Effect.gen(function* () {
        const family = yield* openFamily("missing level", () => {
          if (reason === "no active graphics device") throw new Error(reason);
          return {
            current: () => true,
            prepare: async () => {
              throw new Error(reason);
            },
          };
        });
        const { assets, animations, loader, detail, base, initial } = family;
        family.leaveDetail();
        family.edit();
        family.rebuild.resolve();
        yield* family.ready;
        const reader = yield* Effect.forkChild(assets.whenLoaded([base]), {
          startImmediately: true,
        });
        yield* assets.whenLoaded([detail]);
        assets.advance(0);
        const failure = yield* Effect.flip(Fiber.join(reader));
        expect(failure.message).toContain(reason);
        expect(family.failures.map((error) => error.message)).toEqual([
          expect.stringContaining(reason),
        ]);
        expect(assets.status(base).state).toBe("failed");
        expect(assets.failures().map(({ handle }) => handle)).toEqual([base]);
        expect(loader.get(detail)).toBe("0");
        expect(animations.revision).toBe(initial);
        expect(family.requests.toSorted()).toEqual([model, level]);
      }),
    ),
);

test.each(["dispose", "next edit"])(
  "cancelling a staged first read before the frame reports an abort on %s",
  (action) =>
    runTest(
      Effect.gen(function* () {
        const family = yield* openFamily("missing level");
        const { assets, animations, loader, models, base, initial } = family;
        family.leaveDetail();
        family.edit();
        family.rebuild.resolve();
        yield* family.ready;
        const reader = yield* Effect.forkChild(assets.whenLoaded([base]), {
          startImmediately: true,
        });
        const next = Promise.withResolvers<void>();
        if (action === "dispose") models.dispose();
        else family.edit(next.promise);
        assets.advance(0);
        const error = yield* Effect.flip(Fiber.join(reader));
        expect(error.message).toMatch(/abort/i);
        expect(assets.status(base).state).toBe("failed");
        expect(animations.revision).toBe(initial);
        expect(models.url(part("1", level))).toBeUndefined();
        if (action === "next edit") {
          next.resolve();
          yield* family.ready;
          assets.advance(0);
          expect(assets.status(base).state).toBe("loaded");
          expect(loader.get(base)).toBe("2");
          expect(assets.failures()).toEqual([]);
          expect(family.requests.toSorted()).toEqual([model, model, level, level]);
          expect(animations.revision).toBe(initial + 1);
        }
      }),
    ),
);

test.each(["editor", "loader"])(
  "closing the %s settles first readers during a regroup without publishing",
  (owner) =>
    runTest(
      Effect.gen(function* () {
        const family = yield* openFamily("missing level");
        const { assets, animations, loader, models, detail, base, initial } = family;
        family.leaveDetail();
        family.edit();
        family.rebuild.resolve();
        yield* family.ready;
        const reader = yield* Effect.forkChild(assets.whenLoaded([base]), {
          startImmediately: true,
        });
        yield* assets.whenLoaded([detail]);
        assets.advance(0);
        yield* family.ready;
        if (owner === "loader") loader.release();
        else models.dispose();
        const error = yield* Effect.flip(Fiber.join(reader));
        if (owner === "loader") expect(error._tag).toBe("NoLoaderError");
        else expect(error.message).toMatch(/abort/i);
        family.sync();
        assets.advance(0);
        expect(animations.revision).toBe(initial);
        expect(models.url(part("1"))).toBeUndefined();
        expect(models.url(part("1", level))).toBeUndefined();
        expect(family.requests.toSorted()).toEqual([model, level]);
      }),
    ),
);

test("a first read with no published bytes waits for the related edit to commit", () =>
  runTest(
    Effect.gen(function* () {
      const family = yield* openFamily("missing level");
      const { assets, loader, detail, base } = family;
      family.edit();
      assets.retry(base);
      yield* Effect.promise(() => family.readingLevel.promise);
      family.rebuild.resolve();
      yield* family.ready;
      expect(assets.status(base).state).toBe("pending");
      expect(loader.get(detail)).toBe("0");
      assets.advance(0);
      yield* assets.whenLoaded([base]);
      expect([loader.get(detail), loader.get(base)]).toEqual(["1", "1"]);
      expect(family.requests.toSorted()).toEqual([model, level]);
    }),
  ));

test("detaching the loader cancels first readers waiting for a family to publish", () =>
  runTest(
    Effect.gen(function* () {
      const family = yield* openFamily("missing level");
      const { assets, models, loader, base, animations, initial } = family;
      family.edit();
      assets.retry(base);
      yield* Effect.promise(() => family.readingLevel.promise);
      const reading = runTest(models.text(level)!);
      family.rebuild.resolve();
      yield* family.ready;
      loader.release();
      family.sync();
      yield* Effect.promise(() => expect(reading).rejects.toThrow(/abort/i));
      assets.advance(0);
      expect(animations.revision).toBe(initial);
      expect(models.url(part("1"))).toBeUndefined();
      expect(models.url(part("1", level))).toBeUndefined();
      expect(family.requests.toSorted()).toEqual([model, level]);
    }),
  ));

test.each(["detail", "both"])(
  "a display-only family drops private parts for %s evicted during compilation",
  (evicted) =>
    runTest(
      Effect.gen(function* () {
        const family = yield* openFamily("display only");
        const { assets, detail, base, loader, models } = family;
        family.edit();
        assets.release(evicted === "both" ? [detail, base] : [detail]);
        assets.advance(0);
        assets.advance(0);
        family.rebuild.resolve();
        yield* family.ready;
        assets.advance(0);
        expect(assets.status(detail).state).toBe("released");
        expect(models.url(part("0"))).toBeUndefined();
        expect(models.url(part("1"))).toBeUndefined();
        if (evicted === "both") {
          expect(assets.status(base).state).toBe("released");
          expect(models.url(part("1", level))).toBeUndefined();
        } else expect(loader.get(base)).toBe("1");
        yield* assets.whenLoaded([detail]);
        expect(loader.get(detail)).toBe("1");
        expect(models.url(part("1"))).toBe("1");
      }),
    ),
);

test("the editor replaces model bytes and game tracks together at a frame boundary", () => {
  const connection = new Store({
    assets: [model],
    data: new Map([["assets/" + clip, { model: { source: model, clip: "Wave" } }]]),
    status: drafts({ ["assets/" + clip]: "doc_1:2" }),
  });
  const errors: Error[] = [];
  let next = response("a", 1);
  let requests = 0;
  const editor = {
    connection,
    assetPathOf: (file: string) => file.slice("assets/".length),
    service: {
      async requestJson() {
        requests++;
        return next;
      },
    },
    report: (error: Error) => errors.push(error),
  };
  return runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp().use(transformPlugin).use(assetsPlugin).use(animationPlugin()),
      );
      const registry = app.get(Assets) as AssetRegistry;
      const animations = app.get(Animations);
      let ready = Promise.withResolvers<void>();
      const models = new EditModels(editor as unknown as EditorService, () => ready.resolve());
      yield* models.prime();
      models.start(app);
      const loader = registry.setLoader<{ hash: string; node: number }, unknown, "model3d">(
        "model3d",
        {
          load: (path) => Effect.map(models.text(path)!, (text) => JSON.parse(text)),
          unload() {},
          fileChanged() {},
          validateReplacement(_handle, value, related) {
            const channel = related?.clips.get(clip)?.model?.take.channels[0];
            if (channel?.node !== value.node || related?.animations !== animations)
              throw new Error("stale binding");
            if (value.hash === "c") throw new Error("bad replacement");
          },
        },
      );
      const handle = registry.byPath("model3d", model);
      yield* registry.whenLoaded();
      const machine = animations.machine("wave.machine.json");
      const boundNode = () => {
        const motion = animations.machineOf(machine).states[0]!.motion;
        return motion.kind === "clip" ? motion.take?.model?.take.channels[0]!.node : undefined;
      };
      expect(boundNode()).toBe(1);
      const initial = animations.revision;
      expect(loader.get(handle)?.hash).toBe("a");
      const update = (hash: string) => {
        next = response(hash, 0);
        ready = Promise.withResolvers<void>();
        if (hash === "b") connection.set({ status: drafts() });
        else connection.set({ assets: [model] });
        models.sync(app);
        return Effect.promise(() => ready.promise);
      };
      yield* update("b");
      expect(animations.revision).toBe(initial);
      expect(loader.get(handle)?.hash).toBe("a");
      expect(models.url(part("b"))).toBe("b");
      registry.advance(0);
      expect(errors).toHaveLength(0);
      expect(animations.revision).toBe(initial + 1);
      expect(loader.get(handle)).toEqual({ hash: "b", node: 0 });
      expect(boundNode()).toBe(0);
      expect(models.url(part("a"))).toBeUndefined();
      yield* update("c");
      registry.advance(0);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toContain("bad replacement");
      expect(animations.revision).toBe(initial + 1);
      expect(loader.get(handle)?.hash).toBe("b");
      expect(models.url(part("c"))).toBeUndefined();
      yield* update("stale");
      connection.set({ status: drafts({ ["assets/" + clip]: "doc_2:3" }) });
      registry.advance(0);
      expect(animations.revision).toBe(initial + 1);
      expect(loader.get(handle)?.hash).toBe("b");
      expect(models.url(part("stale"))).toBeUndefined();
      yield* update("d");
      const beforeRelease = requests;
      loader.release();
      registry.advance(0);
      expect(models.url(part("d"))).toBeUndefined();
      expect(animations.revision).toBe(initial + 1);
      models.sync(app);
      yield* Effect.yieldNow;
      registry.advance(0);
      expect(requests).toBe(beforeRelease);
      expect(models.url(part("d"))).toBeUndefined();
      expect(animations.revision).toBe(initial + 1);
      models.dispose();
      expect(models.url(part("b"))).toBeUndefined();
    }),
  );
});

test.each(["same-path update", "draft discard", "edit and discard between frames"])(
  "%s supersedes a slow initial response and repairs an initial failure",
  async (change) => {
    const file = "assets/wave.machine.json";
    const connection = new Store({
      assets: [model],
      data: new Map([[file, { states: { wave: { clip: { library: model, take: "Wave" } } } }]]),
      status: drafts(),
    });
    const draft = { [file]: "doc_1:2" };
    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(createApp().use(assetsPlugin));
        for (const delayed of [true, false]) {
          const sourceDrafts = change === "draft discard" ? draft : {};
          connection.set({ status: drafts(sourceDrafts) });
          const slow = Promise.withResolvers<ReturnType<typeof response>>();
          const error = { ok: false, data: { code: "LIMIT", message: "model too large" } };
          let reply = delayed ? slow.promise : Promise.resolve(error);
          let calls = 0;
          const editor = {
            connection,
            service: {
              requestJson: () => {
                calls++;
                return reply;
              },
            },
            assetPathOf: (path: string) => path.slice("assets/".length),
          };
          const ready = Promise.withResolvers<void>();
          const models = new EditModels(editor as unknown as EditorService, () => ready.resolve());
          const initial = runTest(models.text(model)!);
          if (!delayed)
            yield* Effect.promise(() => expect(initial).rejects.toThrow(/model too large/));
          connection.set({
            status: drafts({ ...sourceDrafts, "scenes/main.scene": "doc_2:3" }),
          });
          models.sync(app);
          connection.set({ status: drafts(sourceDrafts) });
          models.sync(app);
          expect(calls).toBe(1);
          reply = Promise.resolve(response("b", 0));
          if (change === "same-path update") connection.set({ assets: [model] });
          if (change === "edit and discard between frames")
            connection.set({ status: drafts(draft) });
          connection.set({ status: drafts() });
          models.sync(app);
          expect(calls).toBe(2);
          yield* Effect.promise(() => ready.promise);
          if (delayed) {
            slow.resolve(response("a", 1));
            yield* Effect.promise(() => expect(initial).rejects.toThrow(/abort/i));
          }
          expect(JSON.parse(yield* models.text(model)!)).toEqual({ hash: "b", node: 0 });
          expect(models.url(part("a"))).toBeUndefined();
          models.dispose();
        }
      }),
    );
  },
);

test("a second editor primes the live clip and machine targets and ignores unrelated drafts", async () => {
  const file = "assets/" + clip;
  const machine = "assets/wave.machine.json";
  const unrelated = "assets/cloud.vfx.json";
  const connection = new Store({
    assets: [model, "live.glb", "library.glb", "other.glb"],
    data: new Map<string, object>([
      [file, { model: { source: model } }],
      [machine, { states: { wave: { clip: { library: model, take: "Wave" } } } }],
      [unrelated, {}],
    ]),
    status: drafts(
      { [file]: "doc_1:2", [machine]: "doc_2:4", [unrelated]: "doc_3:1" },
      { [file]: ["live.glb"], [machine]: [clip, "library.glb"], [unrelated]: ["other.glb"] },
    ),
  });
  const calls: string[] = [];
  const editor = {
    connection,
    assetFileOf: (path: string) => "assets/" + path,
    service: {
      requestJson: async (_method: string, _path: string, body: { model: string }) => {
        calls.push(body.model);
        return response("a", 1);
      },
    },
  };
  const models = new EditModels(editor as unknown as EditorService, () => {});
  try {
    await runTest(models.prime());
    expect(calls.toSorted()).toEqual(["library.glb", "live.glb"]);
  } finally {
    models.dispose();
  }
});

test("retargeting a motion replaces both libraries and cancels a discarded draft in flight", async () => {
  const motion = "motions/wave.motion3d.json";
  const other = "other.glb";
  const second = "second.glb";
  const saved = drafts();
  const connection = new Store({
    assets: [model, other, second],
    data: new Map([[motion, { model }]]),
    status: saved,
  });
  const calls: string[] = [];
  const delayed = Promise.withResolvers<ReturnType<typeof response>>();
  const ready = Promise.withResolvers<void>();
  const editor = {
    connection,
    assetPathOf: (path: string) => (path.startsWith("assets/") ? path.slice(7) : null),
    service: {
      requestJson: async (_method: string, _path: string, body: { model: string }) => {
        calls.push(body.model);
        if (calls.length === 2) return delayed.promise;
        return response(String(calls.length), 1);
      },
    },
  };
  let published = 0;
  const models = new EditModels(editor as unknown as EditorService, () => {
    if (++published === 2) ready.resolve();
  });
  try {
    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(createApp().use(assetsPlugin));
        yield* models.text(other)!;
        connection.set({ status: drafts({ [motion]: "doc_1:2" }, { [motion]: [second] }) });
        models.sync(app);
        const loading = runTest(models.text(second)!);
        yield* models.text(model)!;
        connection.set({ status: saved });
        models.sync(app);
        delayed.resolve(response("dead", 0));
        yield* Effect.promise(() => expect(loading).rejects.toThrow(/abort/i));
        expect(calls.toSorted()).toEqual([model, model, other, second, second].sort());
        yield* Effect.promise(() => ready.promise);
        expect(JSON.parse(yield* models.text(second)!)).not.toMatchObject({ hash: "dead" });
      }),
    );
  } finally {
    models.dispose();
  }
});

test.each(["drag", "invalid scene", "missing child machine", "late rejection"])(
  "a draft discard during %s replaces the old generation once the session accepts it",
  async (blocker) => {
    const file = "assets/" + clip;
    const nested = blocker === "missing child machine";
    const invalid = { [nested ? "assets/group.machine.json" : "scenes/main.scene"]: "doc_2:3" };
    const connection = new Store({
      assets: [model],
      data: new Map([[file, { model: { source: model, clip: "Wave" } }]]),
      status: drafts({ [file]: "doc_1:2" }),
    });
    const rejected = Promise.withResolvers<{
      ok: false;
      data: { code: string; message: string };
    }>();
    const reported = Promise.withResolvers<Error>();
    let calls = 0;
    const editor = {
      connection,
      assetPathOf: (path: string) => path.slice("assets/".length),
      service: {
        requestJson: async () => {
          calls++;
          if (calls === 1) return response("a", 1);
          if (calls === 2 && blocker !== "drag") return rejected.promise;
          return response("b", 0);
        },
      },
      report: reported.resolve,
    };
    const ready = Promise.withResolvers<void>();
    const models = new EditModels(editor as unknown as EditorService, () => {
      if (models.url(part("b"))) ready.resolve();
    });
    try {
      await runTest(
        Effect.gen(function* () {
          const app = yield* buildApp(createApp().use(assetsPlugin));
          yield* models.prime();
          const blocked =
            blocker === "drag"
              ? drafts({}, {}, { source: "user:b", label: "move" })
              : drafts(invalid);
          connection.set({ status: blocked });
          models.sync(app);
          expect(calls).toBe(blocker === "drag" ? 1 : 2);
          const clear = () => {
            connection.set({ status: drafts() });
            models.sync(app);
          };
          if (blocker === "late rejection") clear();
          if (blocker !== "drag") {
            rejected.resolve({
              ok: false,
              data: {
                code: nested ? "document" : "INVALID_DOCUMENT",
                message: "incomplete document",
              },
            });
            expect((yield* Effect.promise(() => reported.promise)).message).toContain("incomplete");
          }
          if (blocker !== "late rejection") {
            connection.set({ status: { ...blocked } });
            models.sync(app);
            expect(calls).toBe(blocker === "drag" ? 1 : 2);
          }
          expect(models.url(part("a"))).toBe("a");
          clear();
          expect(calls).toBe(blocker === "drag" ? 2 : 3);
          yield* Effect.promise(() => ready.promise);
          models.sync(app);
          expect(models.url(part("b"))).toBe("b");
          expect(calls).toBe(blocker === "drag" ? 2 : 3);
        }),
      );
    } finally {
      models.dispose();
    }
  },
);
