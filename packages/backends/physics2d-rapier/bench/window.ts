/**
 * What the state of physics costs a rollback game, with Rapier and Box2D in turns: memory of the window, and the time to
 * correct 8 steps, on the real World and the timeline of @takten/net.
 *
 *     bun packages/backends/physics2d-rapier/bench/window.ts [rounds]
 */
import { SnapshotRing } from "@takten/ecs";
import { ROLLBACK_WINDOW } from "@takten/core";
import { Net } from "@takten/net";

import { Timeline } from "../../../net/src/timeline";
import { makeCave, median, milliseconds, random } from "../../physics2d-box2d/bench/scenes";
import { IMPORTS } from "../../physics2d-box2d/src/native";
import { box2dCave } from "../../physics2d-box2d/src/testing/box2dCave";
import {
  caveGame,
  type CaveBackend,
  type CaveGameOptions,
} from "../../physics2d-box2d/src/testing/caveGame";
import { newInstance } from "../src/testing/instances";
import { rapierCave } from "../src/testing/rapierCave";

const DEPTH = 8;
const CORRECTIONS = 60;
const MAX_ENTITIES = 512;

const box2dWasm = new WebAssembly.Module(
  await Bun.file(new URL("../../physics2d-box2d/box2d.wasm", import.meta.url)).arrayBuffer(),
);
const BACKENDS: Record<string, (imageBytes: number) => CaveBackend> = {
  rapier: (imageBytes) =>
    rapierCave({ rapier: newInstance(), imageBytes, maxEntities: MAX_ENTITIES }),
  box2d: (imageBytes) =>
    box2dCave({ instantiate: () => new WebAssembly.Instance(box2dWasm, IMPORTS), imageBytes }),
};

type Scene = Pick<CaveGameOptions, "chunks" | "bodies" | "gravity" | "sleep" | "loadAll">;

function pile(): Scene {
  const next = random(1);
  /** Boxes that the digging removes before the walls. */
  const spare = Array.from({ length: 8 }, (_, i) => [30 + 40 * i, 10, 4, 4]);
  return {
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
}

function spread(size: number, options: Partial<Scene> = {}): Scene {
  const cave = makeCave(size);
  return { chunks: cave.boxes, bodies: cave.bodies, gravity: 980, loadAll: true, ...options };
}

/** One shape for each solid cell instead of merged boxes: the worst case, a tile layer merges what it can. */
function tiles(size: number): Scene {
  const cave = spread(size);
  const split = ([x, y, w, h]: readonly number[]) =>
    Array.from({ length: (w! * h!) / 64 }, (_, i) => {
      const across = w! / 8;
      const [column, row] = [i % across, Math.floor(i / across)];
      return [x! - w! + 8 + 16 * column, y! - h! + 8 + 16 * row, 8, 8];
    });
  return { ...cave, chunks: cave.chunks.map((boxes) => boxes.flatMap(split)) };
}

const weightless = { gravity: 0, sleep: false };
const SCENES: Record<string, () => Scene> = {
  "One pile, all awake": pile,
  "256x256 cave, all loaded": () => spread(256),
  "256x256 cave, weightless, never asleep": () => spread(256, weightless),
  "1000x1000 cave, all loaded": () => spread(1000),
  "1000x1000 cave, weightless, never asleep": () => spread(1000, weightless),
  "1000x1000 cave, chunks near the bodies": () => spread(1000, { loadAll: false }),
  "256x256 cave, a shape per tile": () => tiles(256),
};

function start(scene: Scene, backend: CaveBackend) {
  const game = caveGame({ ...scene, backend, links: false, maxEntities: MAX_ENTITIES });
  return { game, timeline: new Timeline(game.app, game.app.get(Net)) };
}

const entry = (step: number, seat: number) =>
  Uint8Array.from([1, (step + seat) % 3, (step * 5) % 3, 0, step % 97 === 0 ? 1 : 0]);

/** Runs `DEPTH` steps while the input of one player is missing, then lets it arrive: all of them were wrong. */
function correct({ timeline }: ReturnType<typeof start>): number {
  const first = timeline.step;
  const [known, late] = timeline.streams;
  for (let i = 0; i < DEPTH; i++) {
    known!.push(entry(first + i, 0));
    timeline.advance();
  }
  for (let i = 0; i < DEPTH; i++) late!.push(entry(first + i + 1, 1));
  let corrected = 0;
  const time = milliseconds(() => {
    corrected = timeline.reconcile();
  });
  if (corrected !== DEPTH) throw new Error(`[bench] corrected ${corrected} steps, not ${DEPTH}`);
  return time;
}

interface Result {
  readonly image: number;
  readonly snapshot: number;
  /** Memory of the copies of `ROLLBACK_WINDOW` steps. */
  readonly window: number;
  readonly memory: number;
  readonly median: number;
  readonly slowest: number;
}

function measure(scene: Scene, makeBackend: (imageBytes: number) => CaveBackend): Result {
  // Once to warm up and to find out how large the image gets, then with a fixed size that fits it with some room.
  const trial = start(scene, makeBackend(4_000_000));
  let image = 0;
  for (let i = 0; i < CORRECTIONS; i++) {
    correct(trial);
    image = Math.max(image, trial.game.physics.stateBytes());
  }
  const measured = start(scene, makeBackend(Math.ceil((image * 1.25) / 65536) * 65536));
  const times = Array.from({ length: CORRECTIONS }, () => correct(measured));
  const { world } = measured.game.app;
  const ring = new SnapshotRing(world, 1);
  ring.capture(world);
  return {
    image,
    snapshot: world.snapshotByteLength,
    window: ROLLBACK_WINDOW * ring.byteLength,
    memory: measured.game.physics.memoryBytes(),
    median: median(times),
    slowest: Math.max(...times),
  };
}

const MB = (bytes: number) => `${(bytes / 1e6).toFixed(2)} MB`;

const [first, scene] = process.argv.slice(2);
if (scene !== undefined) {
  console.log(JSON.stringify(measure(SCENES[scene]!(), BACKENDS[first!]!)));
} else {
  // Each in a process of its own, like in a game: garbage and compiled code of other scenes would count otherwise.
  const names = Object.keys(BACKENDS);
  for (const name of Object.keys(SCENES)) {
    const results: Record<string, Result[]> = Object.fromEntries(names.map((n) => [n, []]));
    for (let round = 0; round < Number(first ?? 3); round++) {
      for (const backend of round % 2 === 0 ? names : names.toReversed()) {
        const child = Bun.spawn(["bun", "--no-install", import.meta.path, backend, name], {
          stderr: "inherit",
        });
        results[backend]!.push(JSON.parse(await new Response(child.stdout).text()));
      }
    }
    console.log(name);
    for (const [backend, rounds] of Object.entries(results)) {
      const medians = rounds.map((r) => r.median);
      const { image, memory, snapshot, window } = rounds[0]!;
      console.log(
        `  ${backend.padEnd(7)} 8 steps ${median(medians).toFixed(2)} ms (${Math.min(...medians).toFixed(2)}-${Math.max(...medians).toFixed(2)}), slowest ${Math.max(...rounds.map((r) => r.slowest)).toFixed(1)}; image ${MB(image)}, snapshot ${MB(snapshot)}, ${ROLLBACK_WINDOW} steps ${MB(window)}, WASM ${MB(memory)}`,
      );
    }
  }
}
