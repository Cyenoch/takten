import { afterAll, beforeAll, expect, jest, spyOn, test } from "bun:test";

import { AiAgent, Senses, perceptionStats } from "@takten/ai";
import { AudioMixer, DEFAULT_BUSES } from "@takten/audio";
import { With } from "@takten/ecs";
import { Animations } from "@takten/animation";
import { compileClip, type ClipDoc } from "@takten/animation/documents";
import { Assets } from "@takten/assets";
import { createTestGame, type GameRun } from "@takten/build/testing";
import { PointLight2D } from "@takten/light2d";
import { syncTest } from "@takten/net/synctest";
import { Navigation } from "@takten/navigation";
import {
  box,
  CharacterMotor2D,
  CharacterController2D,
  Collider2D,
  Physics2D,
} from "@takten/physics2d";
import { downloadError, Platform, type DownloadProblem } from "@takten/platform";
import { recordingFromBytes, ReplayPlayer, replayPlugin, type Recording } from "@takten/replay";
import { currentScene } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { addTransform, Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { animationEvents, registry } from "./authoring";
import { Foe, FoeKind, FoePhase, Gate, Hero, Lamp, Run, Stage, Vital } from "./components";
import { hurtHero } from "./combat";
import { RoomLoading } from "./preload";
import { openGameSaves } from "./saves";
import { actions, DANGER, names, ROOMS } from "./setup";
import { createBot } from "./testing/bot";

const inputs = [actions.resource];
let configure: typeof import("./main").configure;

const WALL = 1 << names.physics.indexOf("wall");
/** A wall of the cellar, and floor in the glasshouse. */
const CELLAR_WALL = { x: 912, y: 1340 };

const presser =
  ({ platform }: GameRun) =>
  (code: string, down: boolean) =>
    platform.input.emit({ type: down ? "keydown" : "keyup", code });

let game: GameRun;
let recording: Recording;

/** The bot plays from the title to the last lamp. */
beforeAll(async () => {
  game = await createTestGame(import.meta.dir, { seed: 1 });
  ({ configure } = await import("./main"));
  const bot = createBot(game.app, presser(game));
  const run = () => game.app.world.resource(Run);
  while (run().stage !== Stage.won && game.stepIndex < 60 * 180) {
    bot();
    game.frame();
  }
  recording = recordingFromBytes(game.recording());
}, 120_000);
afterAll(() => game.close());

test("a run leads through both rooms to the last lamp, and is saved", async () => {
  const { world } = game.app;
  expect(world.resource(Run)).toMatchObject({ stage: Stage.won, room: 1, whole: true });
  expect(currentScene(world).file).toBe(ROOMS[1]);
  expect(game.entities(Lamp).map((lamp) => world.getField(lamp, Lamp, "lit"))).toEqual(
    Array(5).fill(true),
  );
  // Nothing of the cellar is left.
  expect(game.entities(With(Gate))).toEqual([]);
  expect(game.entities(With(Hero))).toHaveLength(1);
  const { x, y } = CELLAR_WALL;
  expect(game.app.get(Physics2D).overlapCircle(x, y, 4, { layers: WALL })).toEqual([]);

  // Changes are stored when the game is hidden; the storage of the headless platform is memory.
  game.frame();
  game.platform.hide();
  const stored = () =>
    Effect.runPromise(
      openGameSaves(game.platform).pipe(
        Effect.scoped,
        Effect.map((s) => s.progress.value),
      ),
    );
  for (let i = 0; i < 200 && (await stored()).best === 0; i++) await Bun.sleep(10);
  expect(await stored()).toEqual({ reached: true, best: world.resource(Run).steps });
});

test.each([
  ["the title comes first", undefined, { stage: Stage.title, room: 0 }],
  [
    "a run begins at once in the first room",
    ROOMS[0],
    { stage: Stage.playing, room: 0, whole: true },
  ],
  [
    "a run begins at once in the second room",
    ROOMS[1],
    { stage: Stage.playing, room: 1, whole: false },
  ],
])("%s when the game is started with the scene %p", async (_, scene, expected) => {
  const run = await createTestGame(import.meta.dir, { record: false, ...(scene && { scene }) });
  const { world } = run.app;
  // Before the first step, so a replay begins with the same state.
  expect(world.resource(Run)).toMatchObject(expected);
  expect(currentScene(world).file).toBe(scene ?? ROOMS[0]);
  run.frame();
  expect(world.resource(Run).steps).toBe(scene ? 1 : 0);
  run.close();
});

test("the lamp at the carved pedestal wakes the same moths with or without sound", async () => {
  const { lightLamp } = await import("./rooms");
  async function listen(muted: boolean) {
    const run = await createTestGame(import.meta.dir, { seed: 1, record: false, scene: ROOMS[0] });
    try {
      const { app } = run;
      const { world } = app;
      run.frame(60);
      app.get(AudioMixer).setMuted(DEFAULT_BUSES.master, muted);
      const foes = run.entities(Senses);
      for (const id of foes) world.set(id, Senses, { sightRange: 0, known: false, visible: false });
      const lamp = run.entities(Lamp)[2]!;
      const { x, y } = world.get(lamp, Transform2D);
      const emitted = app.stepIndex;
      app.schedule.addSystem("update", "light pedestal", () => {
        if (app.stepIndex === emitted) lightLamp(app, lamp);
      });
      const trace = [];
      let woke = false;
      do {
        run.frame();
        const stats = perceptionStats(world);
        expect(stats.expanded).toBeLessThanOrEqual(128);
        const heard = foes
          .filter((id) => world.getField(id, Senses, "evidence") === "noise")
          .map((id) => {
            const wake = world.getField(id, AiAgent, "wake");
            const { lastX, lastY, lastStep, target, visible } = world.get(id, Senses);
            expect({ lastX, lastY, lastStep, target, visible }).toEqual({
              lastX: x,
              lastY: y,
              lastStep: emitted,
              target: run.entities(Hero)[0]!,
              visible: false,
            });
            woke ||= wake;
            return { id, wake, lastX, lastY, lastStep, target };
          });
        trace.push({ hash: run.stateHash, heard });
      } while (perceptionStats(world).count && trace.length < 60);
      expect(perceptionStats(world).count).toBe(0);
      expect(trace.length).toBeGreaterThan(1);
      expect(woke).toBe(true);
      return trace;
    } finally {
      await run.close();
    }
  }
  expect(await listen(true)).toEqual(await listen(false));
});

test("a lamp whose light is on in the scene burns from the start, as bright as there", async () => {
  const run = await createTestGame(import.meta.dir, { record: false, scene: ROOMS[0] });
  const { world } = run.app;
  const [placed, cold] = run.entities(Lamp);
  // Before the first step, so it is like in the scene.
  world.setField(placed!, PointLight2D, "enabled", true);
  world.setField(placed!, PointLight2D, "energy", 1.5);
  run.frame(30);
  expect(world.get(placed!, PointLight2D)).toMatchObject({ enabled: true, energy: 1.5 });
  expect(world.getField(cold!, PointLight2D, "enabled")).toBe(false);
  expect(world.resource(Run)).toMatchObject({ lamps: 3, lit: 1 });
  run.close();
});

test("lampwright loads compiled tables and locales via Tables and Texts", async () => {
  const { lamps } = await import("@project/tables");
  const { Texts } = await import("./messages");
  const tables = game.app.get(Tables);
  expect(tables.get(lamps, "oil")).toEqual({
    id: "oil",
    nameKey: "lamp.oil.name",
    lightRadius: 180,
    energy: 1.2,
  });
  const i18n = game.app.get(Texts);
  await i18n.setLocale("en");
  expect(i18n.t("lamp.oil.name")).toBe("Oil Lamp");
  await i18n.setLocale("zh-CN");
  expect(i18n.t("lamp.oil.name")).toBe("油灯");
  expect(i18n.t("title.name")).toBe("掌灯人");
  await i18n.setLocale("en");
});

test("after the last lamp a new run begins in the first room", () => {
  const { world } = game.app;
  const press = presser(game);
  game.platform.show();
  game.frame(60);
  press("Enter", true);
  game.frame();
  press("Enter", false);
  game.frame(40);
  expect(currentScene(world).file).toBe(ROOMS[0]);
  expect(world.resource(Run)).toMatchObject({ stage: Stage.playing, room: 0, whole: true, lit: 0 });
});

test("its recording gives the same state after every step", async () => {
  const replay = await createTestGame(import.meta.dir, {
    seed: recording.seed,
    record: false,
    configure: (...args) => Effect.map(configure(...args), (b) => b.use(replayPlugin)),
  });
  const { contentHash, codeHash } = recording;
  const player = new ReplayPlayer(replay.app, recording, { inputs, contentHash, codeHash });
  expect(player.run({ stopAtDivergence: true })).toBeNull();
  expect(player.position).toBe(recording.steps.length);
  expect(replay.app.world.resource(Run).stage).toBe(Stage.won);
  replay.close();
}, 60_000);

test("a rollback of any few steps, the switch of rooms included, changes nothing", async () => {
  const run = await createTestGame(import.meta.dir, { seed: recording.seed, record: false });
  run.app.setStepHookEnabled("input.sample", false);
  const [input] = inputs;
  const fault = syncTest(run.app, {
    steps: recording.steps.length,
    depth: 3,
    input: ({ world }, step) => world.rawResource(input!).set(recording.steps[step]!.input),
  });
  expect(fault).toBeUndefined();
  expect(run.app.world.resource(Run).stage).toBe(Stage.won);
  run.close();
}, 120_000);

test("standing still ends the run; the keys retry the room and quit", async () => {
  const run = await createTestGame(import.meta.dir, { record: false });
  const press = presser(run);
  const { world } = run.app;
  const tap = (code: string) => {
    press(code, true);
    run.frame();
    press(code, false);
    run.frame(40);
  };
  const until = (stage: number) => {
    for (let i = 0; i < 60 * 60 && world.resource(Run).stage !== stage; i++) run.frame();
    expect(world.resource(Run).stage).toBe(stage);
  };
  run.frame(40);
  tap("Enter");
  const { x, y } = CELLAR_WALL;
  expect(run.app.get(Physics2D).overlapCircle(x, y, 4, { layers: WALL })).toHaveLength(1);
  // To where the moths are.
  press("KeyD", true);
  run.frame(150);
  press("KeyD", false);
  press("KeyW", true);
  run.frame(60);
  press("KeyW", false);
  until(Stage.fallen);
  const { steps } = world.resource(Run);

  run.frame(60);
  tap("Enter");
  until(Stage.playing);
  const [hero] = run.entities(With(Hero));
  expect(world.getField(hero!, Vital, "hp")).toBe(5);
  expect(run.entities(With(Foe))).toHaveLength(6);
  expect(world.resource(Run).steps).toBeGreaterThan(steps);

  // The last button of the pause menu leads back to the title.
  for (const code of ["Escape", "ArrowDown", "ArrowDown", "Enter"]) tap(code);
  expect(world.resource(Run).stage).toBe(Stage.title);
  run.close();
}, 60_000);

test("in a browser the second room loads during play, and its gate waits for slow files", async () => {
  const asked: string[] = [];
  const slow = Promise.withResolvers<void>();
  const run = await createTestGame(import.meta.dir, {
    record: false,
    configure(options, start) {
      return Effect.gen(function* () {
        const platform = yield* Platform;
        const files = Object.assign(Object.create(platform) as typeof platform, {
          fetchText(path: string) {
            asked.push(path);
            const read = platform.fetchText(path);
            return path.includes("glasshouse")
              ? Effect.promise(() => slow.promise).pipe(Effect.andThen(read))
              : read;
          },
        });
        return yield* configure(options, start, false).pipe(Effect.provideService(Platform, files));
      });
    },
  });
  const { world } = run.app;
  const press = presser(run);
  /** Files arrive between frames. */
  const frames = async (count: number) => {
    for (let i = 0; i < count; i++) {
      run.frame();
      await Bun.sleep(0);
    }
  };
  const room = () => currentScene(world).file;
  const ofGlasshouse = () => asked.filter((path) => path.includes("glasshouse"));
  await frames(40);
  expect(ofGlasshouse()).toEqual([]);
  press("Enter", true);
  await frames(1);
  press("Enter", false);
  await frames(40);
  expect(world.resource(Run).stage).toBe(Stage.playing);
  expect(ofGlasshouse()).not.toEqual([]);

  for (const lamp of run.entities(Lamp)) world.setField(lamp, Lamp, "lit", true);
  await frames(2);
  const [gate] = run.entities(Gate);
  const [hero] = run.entities(With(Hero));
  expect(world.getField(gate!, Gate, "open")).toBe(true);
  const { x, y } = world.get(gate!, Transform2D);
  world.set(hero!, Transform2D, { x, y });
  const { stepIndex } = run.app;
  await frames(30);
  expect([room(), run.app.stepIndex]).toEqual([ROOMS[0], stepIndex]);

  slow.resolve();
  for (let i = 0; i < 2000 && room() !== ROOMS[1]; i++) {
    run.frame();
    await Bun.sleep(1);
  }
  expect(room()).toBe(ROOMS[1]);
  run.close();
}, 60_000);

/** A game whose files come over a network. `problem` says why one does not. */
async function startOnline(problem: (path: string) => DownloadProblem | undefined) {
  const run = await createTestGame(import.meta.dir, {
    record: false,
    configure(options, start) {
      return Effect.gen(function* () {
        const platform = yield* Platform;
        const files = Object.assign(Object.create(platform) as typeof platform, {
          fetchText(path: string) {
            return Effect.suspend(() => {
              const why = problem(path);
              if (why) return Effect.fail(downloadError(why, `${why} problem`));
              return platform.fetchText(path);
            });
          },
        });
        return yield* configure(options, start, false).pipe(Effect.provideService(Platform, files));
      });
    },
  });
  const { world } = run.app;
  const press = presser(run);
  /** Plays until `done`, at most for `seconds`. */
  const until = async (done: () => boolean, seconds: number) => {
    for (let i = 0; i < seconds * 60 && !done(); i++) {
      jest.advanceTimersByTime(1000 / 60);
      run.frame();
      // The clock is not real, but files are.
      await Bun.file(import.meta.path).bytes();
    }
    expect(done()).toBe(true);
  };
  const enter = () => {
    // The menu appears first.
    run.frame(40);
    press("Enter", true);
    run.frame();
    press("Enter", false);
    run.frame();
  };
  return {
    run,
    until,
    enter,
    loading: run.app.get(RoomLoading),
    /** From the title until all lamps of the first room are lit. */
    async openGate() {
      const { switches } = currentScene(world);
      enter();
      // The room starts anew.
      await until(() => currentScene(world).switches > switches, 5);
      for (const lamp of run.entities(Lamp)) world.setField(lamp, Lamp, "lit", true);
    },
    async walkThroughGate() {
      const [gate] = run.entities(Gate);
      const [hero] = run.entities(With(Hero));
      const { x, y } = world.get(gate!, Transform2D);
      world.set(hero!, Transform2D, { x, y });
      await until(() => currentScene(world).file === ROOMS[1], 5);
    },
  };
}

/** On a clock of its own. */
async function playOnline(
  problem: (path: string) => DownloadProblem | undefined,
  play: (game: Awaited<ReturnType<typeof startOnline>>) => Promise<void>,
) {
  const game = await startOnline(problem);
  const logs = [spyOn(console, "error"), spyOn(console, "warn")];
  for (const log of logs) log.mockImplementation(() => {});
  jest.useFakeTimers();
  try {
    await play(game);
  } finally {
    jest.useRealTimers();
    for (const log of logs) log.mockRestore();
    game.run.close();
  }
}

test("without a network the gate stays shut, and a key tries again once the game has given up", async () => {
  let online = true;
  await playOnline(
    () => (online ? undefined : "network"),
    async ({ run, until, enter, loading, openGate, walkThroughGate }) => {
      run.frame();
      online = false;
      await openGate();
      await until(() => loading.state === "offline", 5);
      const { stepIndex } = run.app;
      await until(() => loading.state === "stopped", 90);
      // Still without a network.
      enter();
      await until(() => loading.state === "offline", 5);
      await until(() => loading.state === "stopped", 90);
      expect([currentScene(run.app.world).file, run.app.stepIndex]).toEqual([ROOMS[0], stepIndex]);

      online = true;
      enter();
      await until(() => loading.state === "ready", 5);
      await walkThroughGate();
    },
  );
}, 60_000);

test("a map that the server does not have is an error, also while the network keeps other files", async () => {
  const problems = {
    "other.particle.json": "network",
    "glasshouse.tilemap.json": "server",
  } as const;
  await playOnline(
    (path) => Object.entries(problems).find(([file]) => path.endsWith(file))?.[1],
    async ({ run, until, loading, openGate, walkThroughGate }) => {
      const assets = run.app.get(Assets);
      assets.byPath("particle", "other.particle.json");
      await until(() => assets.failures().some(({ state }) => state === "stopped"), 90);
      await openGate();
      await until(() => loading.state !== "ready", 5);
      await until(() => loading.state === "ready", 5);
      await expect(walkThroughGate()).rejects.toThrow(
        /cannot switch .*glasshouse\.tilemap.*server problem/,
      );
    },
  );
}, 60_000);

test("while a Snuffer winds up, moths keep out of the ground its slam reaches", async () => {
  const run = await createTestGame(import.meta.dir, { record: false, scene: ROOMS[1] });
  const { world } = run.app;
  const nav = run.app.get(Navigation);
  const [snuffer] = run
    .entities(Foe)
    .filter((e) => world.getField(e, Foe, "kind") === FoeKind.snuffer);
  const areaAround = (dx: number) => {
    const { x, y } = world.get(snuffer!, Transform2D);
    return nav.areaAt(x + dx, y, 22);
  };
  run.frame(2);
  expect(areaAround(150)).not.toBe(DANGER);
  world.set(snuffer!, Foe, { phase: FoePhase.windup, left: 40 });
  run.frame(3);
  expect([areaAround(150), areaAround(-150)]).toEqual([DANGER, DANGER]);
  for (let i = 0; i < 60 && world.getField(snuffer!, Foe, "phase") === FoePhase.windup; i++) {
    run.frame();
  }
  run.frame(2);
  expect(areaAround(150)).not.toBe(DANGER);
  run.close();
});

test("the lantern hits in the steps that the clip of the strike says", async () => {
  const run = await createTestGame(import.meta.dir, { record: false });
  const { world } = run.app;
  const press = presser(run);
  const tap = (code: string) => {
    press(code, true);
    run.frame();
    press(code, false);
  };
  run.frame(40);
  tap("Enter");
  run.frame(40);
  for (const foe of run.entities(With(Foe))) world.commands.destroy(foe);
  const [hero] = run.entities(With(Hero));
  const [lamp] = run.entities(Lamp);
  const away = { ...world.get(hero!, Transform2D) };
  const { x, y } = world.get(lamp!, Transform2D);

  /** The steps after the press in which standing at the lamp lights it. */
  const hits = () =>
    Array.from({ length: 14 }, (_, step) => step).filter((step) => {
      tap("Space");
      run.frame(step);
      world.set(hero!, Transform2D, { x, y: y + 40 });
      run.frame();
      world.set(hero!, Transform2D, { x: away.x, y: away.y });
      run.frame(40);
      const lit = world.getField(lamp!, Lamp, "lit");
      world.setField(lamp!, Lamp, "lit", false);
      return lit;
    });
  expect(hits()).toEqual([2, 3, 4, 5, 6]);

  const clip: ClipDoc = await Bun.file(
    new URL("../assets/hero-strike.clip.json", import.meta.url),
  ).json();
  const later = {
    ...clip,
    events: {
      hits: { event: "StrikeHits", keys: { 0.066: { on: true }, 0.15: { on: false } } },
    },
  };
  const name = "hero-strike.clip.json";
  run.app
    .get(Animations)
    .replaceClip(name, compileClip(later, name, { registry, events: animationEvents }));
  expect(hits()).toEqual([3, 4, 5, 6, 7]);
  run.close();
}, 60_000);

test("the wall spends a strike lunge and knockback replays without entering steering", async () => {
  const run = await createTestGame(import.meta.dir, { scene: ROOMS[0], record: false });
  try {
    const { app } = run;
    const { world } = app;
    for (const foe of run.entities(Foe)) world.commands.destroy(foe);
    run.frame(40);
    const hero = run.entities(Hero)[0]!;
    const { x, y } = world.get(hero, Transform2D);
    world.set(hero, Hero, { faceX: 1, faceY: 0 });
    const wall = world.spawn();
    addTransform(world, wall, { x: x + 29.5, y });
    world.add(wall, Collider2D, { ...box(5, 60), layer: WALL });
    const press = presser(run);
    press("Space", true);
    run.frame();
    press("Space", false);
    run.frame(3);
    const blocked = world.get(hero, CharacterMotor2D);
    expect(blocked.requestedX).toBeGreaterThan(0);
    expect(blocked.gait).toBeCloseTo(0);
    expect(world.get(hero, CharacterController2D).onWall).toBeTrue();
    expect(hurtHero(app, hero, -1, 0, 240)).toBeTrue();
    run.frame();
    const checkpoint = world.snapshot();
    const replay = () =>
      Array.from({ length: 8 }, () => {
        app.step();
        expect(world.get(hero, CharacterController2D).vx).toBe(0);
        return [world.get(hero, Transform2D).x, world.get(hero, Vital).pushX, world.stateHash()];
      });
    const trace = replay();
    expect(trace[7]![0]!).toBeLessThan(x - 4);
    expect(trace[7]![1]!).toBeGreaterThan(trace[0]![1]!);
    world.restore(checkpoint);
    expect(replay()).toEqual(trace);
  } finally {
    await run.close();
  }
});
