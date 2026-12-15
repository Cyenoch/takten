/**
 * What the state of physics costs a rollback game: memory of the window, bytes copied per step, and the time to correct
 * 8 steps, on the real World and the timeline of @takten/net.
 *
 *     bun packages/backends/physics2d-box2d/bench/window.ts
 */
import { SnapshotRing } from "@takten/ecs";
import { ROLLBACK_WINDOW } from "@takten/core";
import { Net } from "@takten/net";

import { IMPORTS } from "../src/native";
import { box2dCave, type Box2DCaveWorld } from "../src/testing/box2dCave";
import { caveGame, type CaveGame, type CaveGameOptions } from "../src/testing/caveGame";
import { Timeline } from "../../../net/src/timeline";
import { makeCave, median, milliseconds, random } from "./scenes";

const DEPTH = 8;
const wasm = new WebAssembly.Module(
  await Bun.file(new URL("../box2d.wasm", import.meta.url)).arrayBuffer(),
);
const small = makeCave(256);
const large = makeCave(1000);

type Scene = Pick<CaveGameOptions, "chunks" | "bodies" | "gravity" | "sleep" | "loadAll">;

const next = random(1);
/** Boxes that the digging removes before the walls. */
const spare = Array.from({ length: 8 }, (_, i) => [30 + 40 * i, 10, 4, 4]);
const pile: Scene = {
  chunks: [
    [...spare, [256, 470, 220, 40], [256, 40, 220, 20], [60, 256, 30, 200], [452, 256, 30, 200]],
  ],
  bodies: Array.from({ length: 200 }, (_, i) => [
    110 + (i % 20) * 15,
    140 + Math.floor(i / 20) * 18,
    next() * 100 - 50,
    0,
  ]),
  gravity: 980,
  sleep: false,
};
const spread = (cave: typeof small): Scene => ({
  chunks: cave.boxes,
  bodies: cave.bodies,
  gravity: 980,
  loadAll: true,
});
const SCENES: Record<string, Scene> = {
  "200 bodies in one pile, all awake": pile,
  "256x256 cave, all loaded, 200 bodies everywhere": spread(small),
  "same, weightless and never asleep": { ...spread(small), gravity: 0, sleep: false },
  "1000x1000 cave, all loaded, 200 bodies everywhere": spread(large),
  "same, weightless and never asleep ": { ...spread(large), gravity: 0, sleep: false },
  "1000x1000 cave, only chunks near bodies loaded": { ...spread(large), loadAll: false },
};

function start(
  scene: Scene,
  imageBytes: number,
): { game: CaveGame<Box2DCaveWorld>; timeline: Timeline } {
  const game = caveGame({
    ...scene,
    backend: box2dCave({ instantiate: () => new WebAssembly.Instance(wasm, IMPORTS), imageBytes }),
    links: false,
    maxEntities: 512,
  });
  const timeline = new Timeline(game.app, game.app.get(Net));
  return { game, timeline };
}

const entry = (step: number, seat: number) =>
  Uint8Array.from([1, (step + seat) % 3, (step * 5) % 3, 0, step % 97 === 0 ? 1 : 0]);

/** Runs `DEPTH` steps while the input of one player is missing, then lets it arrive: all of them were wrong. */
function correct({ game, timeline }: ReturnType<typeof start>) {
  const first = timeline.step;
  const [known, late] = timeline.streams;
  for (let i = 0; i < DEPTH; i++) {
    known!.push(entry(first + i, 0));
    timeline.advance();
  }
  for (let i = 0; i < DEPTH; i++) late!.push(entry(first + i + 1, 1));
  let corrected = 0;
  const before = game.chunkTime();
  const time = milliseconds(() => {
    corrected = timeline.reconcile();
  });
  if (corrected !== DEPTH) throw new Error(`[bench] corrected ${corrected} steps, not ${DEPTH}`);
  const after = game.chunkTime();
  return { time, choose: after.choose - before.choose, change: after.change - before.change };
}

const MB = (bytes: number) => `${(bytes / 1e6).toFixed(2)} MB`;
const ms = (times: number[]) => `${median(times).toFixed(2)} ms`;

function measure(name: string, scene: Scene): void {
  // Once to find out how large the image gets, then with a fixed size that fits it with some room.
  const trial = start(scene, 4_000_000);
  let largest = 0;
  for (let i = 0; i < 60; i++) {
    correct(trial);
    largest = Math.max(largest, trial.game.physics.stateBytes());
  }
  const imageBytes = Math.ceil((largest * 1.25) / 65536) * 65536;
  const scenario = start(scene, imageBytes);
  const { game } = scenario;
  const { app, physics } = game;
  const { image } = physics;
  const { world } = app;
  const corrections = Array.from({ length: 60 }, () => correct(scenario));
  const times = corrections.map(({ time }) => time);
  const arena = world.arenaByteLength;
  const { awake, bodies, shapes, outside, repeated } = physics.counts();
  const tiles = scene.chunks.flat().length;

  const ring = new SnapshotRing(world, 1);
  const repeat = (run: () => void) => Array.from({ length: 41 }, () => milliseconds(run));
  const capture = repeat(() => ring.capture(world));
  const save = repeat(() => image.save());
  const load = repeat(() => {
    ring.restore(world, world.tick);
    image.loadIfRestored();
  });
  const hash = repeat(() => world.stateHash());
  const snapshot = world.snapshotByteLength;
  // With the room to grow that each copy has.
  const copy = ring.byteLength;

  console.log(`${name}
  ${awake} of ${bodies} bodies awake; ${shapes} shapes simulated, ${tiles} tiles; ${game.loadedChunks()} chunks loaded
  image ${MB(largest)}, room for ${MB(imageBytes)}; Arena ${MB(arena)}; snapshot ${MB(snapshot)}, of it without physics ${MB(snapshot - image.size)}
  window of ${ROLLBACK_WINDOW} steps ${MB(ROLLBACK_WINDOW * copy)}; net with maxPrediction 30: ring ${MB(31 * copy)} + checkpoints ${MB(8 * copy)}
  WASM memory ${MB(physics.memoryBytes())}; copied per step ${MB(2 * image.size + snapshot)}
  correction of ${DEPTH} steps ${ms(times)}, slowest of 60 ${Math.max(...times).toFixed(2)} ms
  of it the game: choose chunks ${ms(corrections.map((c) => c.choose))}, put and remove them ${ms(corrections.map((c) => c.change))}
  steps repeated since the start ${repeated}, bodies outside their region ${outside}
  once per step: save ${ms(save)}, capture ${ms(capture)}; once per correction: restore and load ${ms(load)}; once per checkpoint: hash ${ms(hash)}`);
}

// Each in a process of its own, like in a game: garbage and compiled code of other scenes would count otherwise.
const [only] = process.argv.slice(2);
if (only !== undefined) {
  measure(only, SCENES[only]!);
} else {
  for (const name of Object.keys(SCENES)) {
    await Bun.spawn(["bun", import.meta.path, name], { stdio: ["ignore", "inherit", "inherit"] })
      .exited;
  }
}
