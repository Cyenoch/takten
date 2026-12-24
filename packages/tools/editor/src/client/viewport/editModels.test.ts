import { expect, test } from "bun:test";
import { animationPlugin, Animations } from "@takten/animation";
import { Assets, assetsPlugin, type AssetRegistry } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { withPatchedGlobals } from "../../testing";
import type { EditorService } from "../editor";
import { ServiceClient } from "../service";
import { EditModels } from "./editModels";

const model = "actor.glb";
const clip = "wave.clip.json";
const part = (hash: string) => `${model}.parts/${hash}/0.bin`;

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
  return Response.json({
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
  });
}

test("the editor replaces model bytes and game tracks together at a frame boundary", () => {
  const state = {
    assets: [model],
    data: new Map([["assets/" + clip, { model: { source: model, clip: "Wave" } }]]),
  };
  const errors: Error[] = [];
  const editor = {
    connection: { state },
    service: new ServiceClient("test"),
    report: (error: Error) => errors.push(error),
  };
  let next = response("a", 1);
  return withPatchedGlobals({ fetch: async () => next }, () =>
    runTest(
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
          state.assets = [model];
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
        yield* update("d");
        loader.release();
        registry.advance(0);
        expect(models.url(part("d"))).toBeUndefined();
        expect(animations.revision).toBe(initial + 1);
        models.dispose();
        expect(models.url(part("b"))).toBeUndefined();
      }),
    ),
  );
});

test("same-path updates supersede a slow initial response and repair an initial failure", async () => {
  const state = { assets: [model], data: new Map() };
  const slow = Promise.withResolvers<Response>();
  let reply = slow.promise;
  const editor = { connection: { state }, service: new ServiceClient("test") };
  await withPatchedGlobals({ fetch: () => reply }, () =>
    runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(createApp().use(assetsPlugin));
        for (const delayed of [true, false]) {
          const ready = Promise.withResolvers<void>();
          const models = new EditModels(editor as unknown as EditorService, () => ready.resolve());
          if (!delayed)
            reply = Promise.resolve(Response.json({ message: "model too large" }, { status: 400 }));
          const initial = runTest(models.text(model)!);
          if (!delayed)
            yield* Effect.promise(() => expect(initial).rejects.toThrow(/model too large/));
          reply = Promise.resolve(response("b", 0));
          state.assets = [model];
          models.sync(app);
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
    ),
  );
});
