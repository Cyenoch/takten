import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import { Platform, type PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import { signal, type Signal } from "@takten/signals";
import { Sprite } from "@takten/sprite";
import { addTransform } from "@takten/transform";
import { Effect } from "effect";

import addWasm from "./add.wasm";
import { Display } from "./display";
import { HASHES } from "./expected";
import { checkBox2d } from "./box2d";
import { checkGraphics, checkPicture, QUADRANTS } from "./graphics";
import { measureFloor } from "./floor";
import { describeHost } from "./host";
import { HOST_LIMIT, within } from "./limit";
import { measureLoads, measureRounds } from "./load";
import { deferred, Person } from "./person";
import { describeError, formatResults, spread, type Check, type Result } from "./results";
import { createSimulation, runSimulation, recoveryGame, recoveryBurst, STEPS } from "./simulation";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { soundChecks } from "./sound";
import { checkStorage } from "./storage";

const contextOf = (platform: PlatformApi): WebGL2RenderingContext => {
  // The renderer has made it; the canvas gives the same one again.
  const gl = platform.getCanvas().getContext("webgl2");
  if (!gl) throw new Error("the canvas gives no WebGL2 context");
  return gl;
};

const PICTURE_SIZE = 256;

async function checkDrawing(app: App, gl: WebGL2RenderingContext): Promise<Result> {
  const { world } = app;
  const assets = app.get(Assets);
  const entity = world.spawn();
  const texture = assets.texture("quadrants.png");
  const display = app.get(Display);
  await within(HOST_LIMIT, display.run(assets.whenLoaded([texture])));
  addTransform(world, entity, { scaleX: PICTURE_SIZE / 64, scaleY: PICTURE_SIZE / 64 });
  world.add(entity, Sprite, { texture });
  // Transforms are worked out in steps.
  const start = app.stepIndex;
  while (app.stepIndex < start + 2) await display.drawn();
  await display.drawn();
  const render = app.get(Render);
  const { pixelRatio } = render.size;
  const points = QUADRANTS.map(({ x, y, color }) => {
    const at = render.worldToScreen((x * PICTURE_SIZE) / 4, (y * PICTURE_SIZE) / 4);
    return { x: at.x * pixelRatio, y: at.y * pixelRatio, color };
  });
  const result = checkPicture(gl, points);
  world.destroyImmediate(entity);
  return result;
}

async function checkWasm(app: App, platform: PlatformApi): Promise<Result> {
  const { exports } = await within(HOST_LIMIT, app.get(Display).run(platform.loadWasm(addWasm)));
  const sum = (exports["add"] as (a: number, b: number) => number)(40, 2);
  return {
    state: sum === 42 ? "PASS" : "FAIL",
    name: "WebAssembly",
    text: sum === 42 ? "a module of the package runs" : `40 + 2 is ${sum}`,
  };
}

async function checkSimulation(app: App, platform: PlatformApi): Promise<Result[]> {
  const display = app.get(Display);
  const times = { step: [], snapshot: [], restore: [] };
  const hashes = await display.run(
    Effect.scoped(
      Effect.gen(function* () {
        const sim = yield* createSimulation(box2dPhysics2d()).pipe(
          Effect.provideService(Platform, platform),
          Effect.timeoutOrElse({
            duration: `${HOST_LIMIT} seconds`,
            orElse: () => Effect.fail(new Error(`no answer within ${HOST_LIMIT} s`)),
          }),
        );
        const run = runSimulation(sim, () => platform.clock.now(), times);
        let next = run.next();
        while (!next.done) {
          yield* Effect.promise(() => display.drawn());
          next = run.next();
        }
        return next.value;
      }),
    ),
  );
  const wrong = hashes.findIndex((hash, i) => hash !== HASHES[i]);
  return [
    {
      state: wrong === -1 ? "PASS" : "FAIL",
      name: "simulation",
      text:
        wrong === -1
          ? `the hashes are those of a computer: ${hashes.at(-1)}`
          : `hash ${wrong + 1} of ${hashes.length} differs: ${hashes.join(" ")}`,
    },
    {
      state: "INFO",
      name: "simulation, times",
      text: `step ${spread(times.step)} ms, snapshot ${spread(times.snapshot)} ms, restore ${spread(times.restore)} ms`,
    },
  ];
}

const WANTED_TOUCHES = 2;

function checkRecovery(app: App, platform: PlatformApi): Promise<Result[]> {
  const display = app.get(Display);
  return display.run(
    Effect.gen(function* () {
      const results: Result[] = [];
      let expected: readonly { hash: number; contacts: string[] }[] | undefined;
      for (const delay of [0, 1, 10] as const) {
        const { confirmed, times } = yield* Effect.scoped(
          Effect.gen(function* () {
            const game = yield* recoveryGame(box2dPhysics2d()).pipe(
              Effect.provideService(Platform, platform),
            );
            const times = [];
            while (game.timeline.step < STEPS) {
              times.push(recoveryBurst(game.timeline, delay, () => platform.clock.now()).ms);
              yield* Effect.promise(() => display.drawn());
            }
            return { confirmed: game.confirmed, times };
          }),
        );
        expected ??= confirmed;
        const reference = expected;
        const mismatch = confirmed.findIndex(
          (row, i) =>
            row.hash !== reference[i]?.hash ||
            row.contacts.join() !== reference[i]?.contacts.join(),
        );
        const contacts = confirmed.reduce((sum, row) => sum + row.contacts.length, 0);
        const ok = mismatch === -1 && contacts > 0 && confirmed.length === STEPS;
        results.push({
          state: ok ? "PASS" : "FAIL",
          name: "Box2D recovery ×" + delay,
          text:
            mismatch >= 0
              ? "first different step " + (mismatch + 1)
              : `${contacts} contacts, final ${confirmed.at(-1)?.hash}, reconcile ${spread(times)} ms`,
        });
      }
      return results;
    }),
  );
}

async function askTouch(platform: PlatformApi, person: Person): Promise<Result> {
  const down = new Set<number>();
  let most = 0;
  let outside = 0;
  const { promise: seen, resolve } = deferred<void>();
  const { width, height } = platform.getViewport();
  const stop = platform.input.onEvent((event) => {
    if (!event.type.startsWith("pointer") || !("id" in event) || event.pointerType !== "touch")
      return;
    if (event.type === "pointerdown") down.add(event.id);
    else if (event.type !== "pointermove") down.delete(event.id);
    most = Math.max(most, down.size);
    if (event.x < 0 || event.y < 0 || event.x > width || event.y > height) outside++;
    if (most >= WANTED_TOUCHES && down.size === 0) resolve();
  });
  await person.ask("Hold the screen with two fingers, then lift both together", ["Skip"], {
    done: seen,
  });
  stop();
  const all = most >= WANTED_TOUCHES && down.size === 0;
  return {
    state: all ? "PASS" : "SKIP",
    name: "touch",
    text: `${most} fingers at once, ${down.size} still down, ${outside} positions outside the screen`,
  };
}

async function describeDevice(app: App, platform: PlatformApi): Promise<Result> {
  const { width, height, devicePixelRatio, safeArea } = platform.getViewport();
  const speed = await app.get(Display).run(platform.getDeviceTier());
  return {
    state: "INFO",
    name: "device",
    text: `${describeHost()}, ${width} x ${height} at ${devicePixelRatio}, safe area ${JSON.stringify(safeArea)}, speed ${speed}, quality ${app.get(Render).quality}`,
  };
}

/** Seconds for a check that needs nobody. Each takes less than 30. */
const LIMIT = 60;

export interface CheckRun {
  readonly person: Person;
  /** Of the check that runs now; undefined before the start and at the end. */
  readonly current: Signal<string | undefined>;
  /** The whole text, once everything is done. */
  readonly report: Signal<string | undefined>;
  /** From a touch: sounds need one. */
  start(): void;
  soak(): void;
}

export function createRun(app: App, platform: PlatformApi): CheckRun {
  const person = new Person();
  const current = signal<string | undefined>(undefined);
  const report = signal<string | undefined>(undefined);
  const alone = (name: string, check: () => Promise<Result | Result[]>): Check => [
    name,
    () => within(LIMIT, check()),
  ];
  const inWebGL2 = (
    name: string,
    check: (gl: WebGL2RenderingContext) => Result[] | Promise<Result>,
  ): Check =>
    alone(name, async () => {
      const { backend } = app.get(Render);
      if (backend === "webgl2") return check(contextOf(platform));
      return { state: "SKIP", name, text: `only reads WebGL2, and the game draws with ${backend}` };
    });
  const sound = soundChecks({ app, platform, person });
  const checks: Check[] = [
    alone("device", () => describeDevice(app, platform)),
    inWebGL2("graphics", checkGraphics),
    inWebGL2("picture", (gl) => checkDrawing(app, gl)),
    alone("storage", () => app.get(Display).run(checkStorage(platform))),
    alone("WebAssembly", () => checkWasm(app, platform)),
    alone("simulation", () => checkSimulation(app, platform)),
    alone("Box2D", () => checkBox2d(app, platform)),
    alone("recovery", () => checkRecovery(app, platform)),
    alone("frames", () => measureLoads(app)),
    inWebGL2("lit floor", (gl) => measureFloor(app, platform, gl)),
    ["touch", () => askTouch(platform, person)],
    ...sound.alone.map(([name, check]) => alone(name, check)),
    ...sound.asking,
  ];

  const runAll = async () => {
    const results: Result[] = [];
    const started = platform.clock.now();
    for (const [name, check] of checks) {
      current.set(name);
      try {
        results.push(...[await check()].flat());
      } catch (error) {
        // That a check fails is what the page is for; the others still run.
        results.push({ state: "FAIL", name, text: describeError(error) });
      }
    }
    const head = [
      `engine device check, ${platform.name}, build ${import.meta.env.BUILD_ID}, ${new Date().toISOString()}`,
      `times are median / 95 % / longest; ${((platform.clock.now() - started) / 1000).toFixed(0)} s in all`,
    ];
    const text = formatResults(head, results);
    console.log(text);
    current.set(undefined);
    report.set(text);
  };
  return {
    person,
    current,
    report,
    start: () => void runAll(),
    soak: () => {
      current.set("Loading rooms");
      void measureRounds(app, platform, (value) => current.set(value)).then(
        (results) => {
          const text = formatResults(
            [
              "device rounds v1, " + platform.name + ", " + import.meta.env.BUILD_ID,
              describeHost(),
            ],
            results,
          );
          console.log(text);
          report.set(text);
        },
        (error) => {
          const text = "FAIL rooms: " + describeError(error);
          console.log(text);
          report.set(text);
        },
      );
    },
  };
}
