import { expect, test } from "bun:test";
import { animationPlugin, Animations } from "@takten/animation";
import { Assets, assetsPlugin, type AssetRegistry } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Model3D, VisibilityRange3D } from "@takten/graphics3d";
import { ComponentRegistry, compileScene, decodeDocument, resolveDocument } from "@takten/scene";
import type { SessionStatus } from "@takten/session/client";
import { Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import type { EditorService } from "../editor";
import { Store } from "../store";
import { clearDocumentViewFlags, soloEntityVisibility, visibilityGroupOf } from "../tree";
import { editModelRequests } from "./assetResolver";
import { EditModels } from "./editModels";

const model = "actor.glb";
const clip = "wave.clip.json";
const part = (hash: string) => `${model}.parts/${hash}/0.bin`;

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

test("the editor replaces model bytes and game tracks together at a frame boundary", () => {
  const connection = new Store({
    assets: [model],
    data: new Map([["assets/" + clip, { model: { source: model, clip: "Wave" } }]]),
    status: drafts({ ["assets/" + clip]: "doc_1:2" }),
  });
  const errors: Error[] = [];
  let next = response("a", 1);
  const editor = {
    connection,
    assetPathOf: (file: string) => file.slice("assets/".length),
    service: { requestJson: async () => next },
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
      loader.release();
      registry.advance(0);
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
