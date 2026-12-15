import { expect, test } from "bun:test";

import { defineBinaryResource, f64, u32 } from "@takten/ecs";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { PointerInputEvent } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { createRecorder, ReplayPlayer, replayPlugin, type Recorder } from "@takten/replay";

import {
  button,
  defineActions,
  doubleTap,
  inputPlugin,
  inputResource,
  longPress,
  pinch,
  readInput,
  rotate,
  swipe,
  tap,
} from "./index";

const actions = defineActions(
  {
    jump: button({ keys: ["Space"] }),
    poke: tap(),
    open: doubleTap(),
    grab: longPress({ steps: 5 }),
    dash: swipe(),
    zoom: pinch(),
    turn: rotate(),
  },
  { combos: { special: { steps: ["jump", "dash"], within: 20 } } },
);

const Seen = defineBinaryResource("Seen", {
  pokes: u32(0),
  opens: u32(0),
  grabs: u32(0),
  jumps: u32(0),
  specials: u32(0),
  dashX: f64(0),
  zoom: f64(1),
  angle: f64(0),
});
const game: Plugin = {
  name: "game",
  requires: ["input"],
  build(b) {
    b.resource(Seen).system("update", "game.gestures", (app) => {
      const input = readInput(app, actions);
      const seen = app.world.resource(Seen);
      return () => {
        if (input.justPressed("poke")) seen.pokes++;
        if (input.justPressed("open")) seen.opens++;
        if (input.justPressed("grab")) seen.grabs++;
        if (input.justPressed("dash")) seen.dashX += input.gesture("dash").dx;
        if (input.combo("special")) seen.specials++;
        seen.zoom *= input.gesture("zoom").scale;
        seen.angle += input.gesture("turn").angle;
        // Jumps are possible every 8th step only, so most presses wait in the buffer.
        if (app.stepIndex % 8 === 0 && input.buffered("jump", 8)) {
          input.consume("jump");
          seen.jumps++;
        }
      };
    });
  },
};

function build(recorder?: Recorder) {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const b = createApp({ rollback: true }).use(recorder ? recorder.plugin : replayPlugin);
  const app = buildTestApp(b.use(inputPlugin(actions, platform.input)).use(game));
  return { app, platform };
}

test("a recorded session with gestures, a buffer and a combo replays to the same hashes", () => {
  const inputs = [inputResource(actions)];
  const hashes = { contentHash: "c", codeHash: "c" };
  const recorder = createRecorder({ inputs, ...hashes });
  const { app, platform } = build(recorder);
  const touch = (type: "down" | "move" | "up", id: number, x: number, y: number) => {
    const full: PointerInputEvent["type"] = `pointer${type}`;
    platform.input.emit({
      type: full,
      id,
      x,
      y,
      pointerType: "touch",
      buttons: type === "up" ? 0 : 1,
    });
  };
  const script: Record<number, () => void> = {
    2: () => (touch("down", 1, 50, 50), touch("up", 1, 50, 50)),
    6: () => (touch("down", 1, 51, 50), touch("up", 1, 51, 50)),
    30: () => touch("down", 1, 200, 200),
    48: () => touch("up", 1, 200, 200),
    50: () => {
      platform.input.emit({ type: "keydown", code: "Space" });
      platform.input.emit({ type: "keyup", code: "Space" });
    },
    55: () => touch("down", 1, 100.3, 100),
    58: () => (touch("move", 1, 180, 104), touch("up", 1, 200.7, 105)),
    70: () => (touch("down", 1, 100, 100), touch("down", 2, 200, 100)),
    71: () => touch("move", 2, 230, 130),
    72: () => touch("move", 2, 260.1, 170.9),
    73: () => touch("move", 1, 90.4, 80.2),
    75: () => (touch("up", 1, 90, 80), touch("up", 2, 260, 170)),
  };
  for (let i = 0; i < 100; i++) {
    script[i]?.();
    app.step();
  }
  const seen = app.world.resource(Seen);
  expect([seen.pokes, seen.opens, seen.grabs, seen.jumps, seen.specials]).toEqual([2, 1, 1, 1, 1]);
  expect(seen.dashX).toBeGreaterThan(100);
  expect(seen.zoom).toBeGreaterThan(1.1);
  expect(seen.angle).not.toBe(0);

  const fresh = build();
  const player = new ReplayPlayer(fresh.app, recorder.recording(), { inputs, ...hashes });
  expect(player.run()).toBeNull();
  expect(fresh.app.world.stateHash()).toBe(app.world.stateHash());
  // Back into the middle of the long press, and on from there.
  player.seek(33);
  expect(player.run()).toBeNull();
  expect(fresh.app.world.stateHash()).toBe(app.world.stateHash());
});
