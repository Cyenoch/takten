import { expect, test } from "bun:test";
import { With } from "@takten/ecs";
import { createApp, type AppOptions } from "@takten/core";
import { headlessForTests } from "@takten/platform/testing";
import { headlessPlatform } from "@takten/platform/headless";
import {
  SCENE_DATA_VERSION,
  SceneInput,
  SceneScoped,
  currentScene,
  currentSceneParams,
  defineScene,
  enterScene,
  markPersistent,
  registerSceneScreenHost,
  registerSceneUiHost,
  requestSceneChange,
  sceneEntity,
  scenesPlugin,
} from "@takten/scene/runtime";
import { Effect, Schema, Scope } from "effect";

import { openRun } from "./runtime/gameRun";
import { createGameApp, type GameStart } from "./runtime/createGameApp";

const file = "room.scene";
const room = {
  file,
  formatVersion: SCENE_DATA_VERSION,
  fields: {},
  entities: [{ id: "door", components: {}, parent: -1, relations: {} }],
  ui: [{ key: "hud", id: "overlay", props: {}, order: 0 }],
} as const;

test("a recorded SceneInput transition can be rewound in a game without a keyboard sampler", async () => {
  const battle = defineScene({ id: "battle", layout: file, params: Schema.Int });
  const training = defineScene({ id: "training", layout: file, params: Schema.Int });
  const game = {
    inputs: [SceneInput],
    scenes: [battle, training],
    configure: (options: AppOptions) => Effect.succeed(createApp(options)),
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const run = yield* openRun(
        game,
        headlessForTests({}, scope),
        { documents: { [file]: room }, names: {}, startScene: { id: "battle", params: 1 } },
        { contentHash: "0123456789abcdef", codeHash: "test" },
      );
      const first = run.stateHash;
      run.step();
      requestSceneChange(run.app, training, 3);
      run.step();
      const second = run.stateHash;
      run.step();
      run.goTo(2);
      expect(run.stateHash).toBe(second);
      expect(currentSceneParams(run.app)).toBe(3);
      run.goTo(0);
      expect(run.stateHash).toBe(first);
      expect(currentSceneParams(run.app)).toBe(1);
    }).pipe(Effect.scoped),
  );
});

test("project, direct mode and explicit file use the same layout with distinct lifecycles", async () => {
  const log: string[] = [];
  const starts: GameStart[] = [];
  const title = defineScene({
    id: "title",
    onEnter(ctx) {
      log.push("title");
      ctx.onCleanup(() => log.push("closed"));
    },
  });
  const mode = (id: string) =>
    defineScene({
      id,
      layout: file,
      params: Schema.Struct({ difficulty: Schema.Int }),
      screen: () => id,
      onEnter(ctx) {
        log.push(`enter ${id} ${ctx.params.difficulty}`);
        ctx.spawn();
      },
      onLeave() {
        log.push(`leave ${id}`);
      },
    });
  const battle = mode("battle");
  const training = mode("training");
  const game = {
    inputs: [],
    scenes: [title, battle, training],
    configure(options: AppOptions, start: GameStart) {
      starts.push(start);
      return Effect.succeed(
        createApp(options)
          .use(scenesPlugin)
          .startup((app) => {
            registerSceneScreenHost(app, {
              mount(request) {
                log.push("screen " + request.scene);
                return () => log.push("hide " + request.scene);
              },
            });
            registerSceneUiHost(app, {
              mount(ref) {
                log.push(ref.key);
                return () => log.push("hide " + ref.key);
              },
            });
          }),
      );
    },
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const base = { app: { seed: 1 }, names: {}, documents: { [file]: room } };
      const first = yield* createGameApp(game, {
        ...base,
        documents: {},
        startScene: { id: "title" },
      });
      expect(starts[0]).toEqual({});
      expect(first.launch).toEqual({ intent: "project", kind: "definition", id: "title" });
      expect(log).toEqual(["title"]);
      const direct = yield* createGameApp(game, { ...base, asked: true, startScene: file });
      expect(starts[1]).toEqual({ scene: file });
      expect(log).toEqual(["title", "hud"]);
      expect(currentScene(direct.app.world).file).toBe(file);
      const selection = { id: "battle", params: { difficulty: 2 } };
      const { app, launch } = yield* createGameApp(game, {
        ...base,
        asked: true,
        startScene: selection,
      });
      expect(starts[2]?.definition).toMatchObject(selection);
      expect(launch).toMatchObject({ ...selection, intent: "direct", layout: file });
      expect(log.splice(0)).toEqual(["title", "hud", "enter battle 2", "hud", "screen battle"]);
      const { world } = app;
      const persistent = world.spawn();
      markPersistent(world, persistent);
      const countScoped = () => {
        let total = 0;
        world.query(With(SceneScoped)).each(() => {
          total++;
        });
        return total;
      };
      expect(countScoped()).toBe(2);
      expect(sceneEntity(world, "door")).toBeDefined();
      const before = world.snapshot();
      const initial = world.stateHash();
      requestSceneChange(app, training, { difficulty: 3 });
      app.step();
      const after = world.snapshot();
      const changed = world.stateHash();
      expect(log.splice(0)).toEqual([
        "leave battle",
        "hide battle",
        "hide hud",
        "enter training 3",
        "hud",
        "screen training",
      ]);
      for (const [bytes, hash, id, difficulty] of [
        [before, initial, "battle", 2],
        [after, changed, "training", 3],
      ] as const) {
        world.restore(bytes);
        expect(world.stateHash()).toBe(hash);
        expect(currentScene(world).file).toBe(id);
        expect(currentSceneParams(world)).toEqual({ difficulty });
        expect(world.isAlive(persistent)).toBe(true);
        expect(countScoped()).toBe(2);
        expect(log.splice(0)).toEqual([
          "hide " + (id === "battle" ? "training" : "battle"),
          "hide hud",
          "hud",
          "screen " + id,
        ]);
      }
      enterScene(app, battle, { difficulty: 4 });
      expect(countScoped()).toBe(2);
      expect(log.filter((line) => line.startsWith("enter"))).toEqual(["enter battle 4"]);
      enterScene(app, file);
      expect(countScoped()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(headlessPlatform())),
  );
  expect(log.filter((line) => line === "closed")).toHaveLength(1);
});
