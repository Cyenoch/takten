// What sampling and the history cost per step, against the budget of 0.1 ms for one player and 0.3 ms for four.
// Memory needs Node: bun build --target=node --outfile=<file>.mjs, then node --expose-gc --max-semi-space-size=256 <file>.mjs
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { GamepadSnapshot } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";

import {
  axis,
  button,
  defineActions,
  fixedJoystick,
  inputPlugin,
  longPress,
  pinch,
  scroll,
  swipe,
  tap,
  trigger,
  vector,
  virtualButton,
} from "../src";

const STEPS = 20_000;
const corner = { x: 1, y: 1 };
const place = (x: number, y: number) =>
  virtualButton({ anchor: corner, offset: { x, y }, slide: true });

/** About what an action game has. */
const defs = {
  move: vector({
    left: ["KeyA"],
    right: ["KeyD"],
    up: ["KeyW"],
    down: ["KeyS"],
    gamepadStick: "left",
    joystick: fixedJoystick({ anchor: { x: 0, y: 1 }, offset: { x: 100, y: -100 } }),
  }),
  aim: vector({ gamepadStick: "right" }),
  steer: axis({ negative: ["KeyQ"], positive: ["KeyE"], gamepadAxis: 2 }),
  gas: trigger({ keys: ["KeyG"], gamepadButtons: [7] }),
  attack: button({ keys: ["KeyJ"], gamepadButtons: [0], touch: place(-60, -60) }),
  skill: button({ keys: ["KeyK"], gamepadButtons: [1], touch: place(-150, -60) }),
  dodge: button({ keys: ["KeyL"], gamepadButtons: [2], touch: place(-60, -150) }),
  swap: button({ keys: ["wheel:down", "KeyR"], gamepadButtons: [3] }),
  save: button({ keys: ["ControlLeft&KeyS"] }),
  map: button({ keys: ["KeyM"], gamepadButtons: [8] }),
  pause: button({ keys: ["Escape"], gamepadButtons: [9], fixed: true }),
  zoom: pinch(),
  scroll: scroll(),
  dash: swipe(),
  poke: tap(),
  hold: longPress(),
} as const;

const percentile = (sorted: readonly number[], part: number) =>
  (sorted[Math.floor(sorted.length * part)] as number).toFixed(4);

/** What an empty step and reading the heap allocate by themselves. */
function emptyStep(): number {
  const app = buildTestApp(createApp());
  let bytes = 0;
  for (let i = 0; i < STEPS; i++) {
    const heap = process.memoryUsage().heapUsed;
    app.step();
    bytes += Math.max(0, process.memoryUsage().heapUsed - heap);
  }
  return bytes / STEPS;
}
const empty = "gc" in globalThis ? emptyStep() : 0;

for (const players of [1, 4]) {
  const actions = defineActions(defs, {
    players,
    combos: { special: { steps: ["move.down", "move.right", "attack"], within: 15 } },
  });
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(createApp().use(inputPlugin(actions, platform.input)));
  const pads = (step: number): GamepadSnapshot[] =>
    Array.from({ length: players }, (_, index) => ({
      index,
      axes: [Math.sin(step / 20 + index), Math.cos(step / 20 + index), 0.5, 0],
      buttons: Array.from({ length: 16 }, (_unused, i) => {
        const pressed = (step + i * 7) % 40 < 5;
        return { pressed, value: pressed ? 1 : 0 };
      }),
    }));
  const states = Array.from({ length: 360 }, (_, i) => pads(i));
  const fingers = (step: number, count: number) => {
    for (let id = 1; id <= count; id++) {
      const type = step % 60 === 0 ? "pointerdown" : step % 60 === 59 ? "pointerup" : "pointermove";
      const x = (id * 77 + step) % 800;
      const y = (id * 53 + step) % 400;
      const buttons = type === "pointerup" ? 0 : 1;
      platform.input.emit({ type, id, pointerType: "touch", x, y, buttons });
    }
  };
  for (const touches of [0, 10]) {
    const times: number[] = [];
    let bytes = 0;
    const gc = (globalThis as { gc?: () => void }).gc;
    for (let step = 0; step < STEPS + 2000; step++) {
      platform.input.setGamepads(states[step % states.length] as GamepadSnapshot[]);
      if (step === 2000) gc?.();
      const heap = gc ? process.memoryUsage().heapUsed : 0;
      const start = performance.now();
      fingers(step, touches);
      app.step();
      const spent = performance.now() - start;
      if (step < 2000) continue;
      times.push(spent);
      if (gc) bytes += Math.max(0, process.memoryUsage().heapUsed - heap);
    }
    times.sort((a, b) => a - b);
    const memory = gc ? `, ${Math.round(bytes / STEPS - empty)} bytes allocated` : "";
    console.log(
      `${players} players, ${touches} fingers: median ${percentile(times, 0.5)} ms, p99 ${percentile(times, 0.99)} ms a step${memory}`,
    );
  }
}
