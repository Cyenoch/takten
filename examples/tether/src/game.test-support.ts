import { Read } from "@takten/ecs";
import { createTestGame } from "@takten/build/testing";
import type { App } from "@takten/core";
import { createRng } from "@takten/math";
import { Transform2D } from "@takten/transform";

import { Match, Phase, Puck, Weight } from "./components";
import { readLaunch, type Launch } from "./launch";
import { createTether } from "./main";

/** The whole game without a screen. It is not recorded: a client jumps to the step of the host. */
export async function openGame(launch: Launch = readLaunch()) {
  const { app, platform, close } = await createTestGame(import.meta.dir, {
    record: false,
    configure: (options) => createTether(options, launch),
  });
  const press = (code: string, down: boolean) =>
    platform.input.emit({ type: down ? "keydown" : "keyup", code });
  return { app, platform, press, close };
}

const KEYS = [
  { left: "KeyA", right: "KeyD", up: "KeyW", down: "KeyS", reel: "Space" },
  {
    left: "ArrowLeft",
    right: "ArrowRight",
    up: "ArrowUp",
    down: "ArrowDown",
    reel: "ShiftRight",
  },
] as const;

/**
 * Plays a seat: swings the weight round for a moment, then goes for the other player, and so on. The same seed makes the
 * same decisions. Call the result once per frame; it presses the keys of `side`.
 */
export function createBot(
  app: App,
  press: (code: string, down: boolean) => void,
  { seat, side = seat, seed = seat + 1 }: { seat: number; side?: number; seed?: number },
): () => void {
  const pucks = app.world.query(Read(Puck), Read(Transform2D));
  const weights = app.world.query(Read(Weight), Read(Transform2D));
  const random = createRng(seed);
  const keys = KEYS[side as 0 | 1];
  const held = new Set<string>();
  const set = (code: string, down: boolean) => {
    if (held.has(code) === down) return;
    if (down) held.add(code);
    else held.delete(code);
    press(code, down);
  };
  let frames = 0;
  let swinging = false;
  let turn = 1;
  return () => {
    if (--frames <= 0) {
      swinging = !swinging;
      frames = 20 + Math.floor(random() * 50);
      turn = random() < 0.5 ? -1 : 1;
    }
    const me = { x: 0, y: 0 };
    const foe = { x: 0, y: 0 };
    const weight = { x: 0, y: 0 };
    pucks.each((_eid, puck, at) => {
      const who = puck.seat === seat ? me : foe;
      who.x = at.x;
      who.y = at.y;
    });
    weights.each((_eid, { seat: owner }, at) => {
      if (owner !== seat) return;
      weight.x = at.x;
      weight.y = at.y;
    });
    // Across the rope while swinging, otherwise towards the other player.
    const x = swinging ? (weight.y - me.y) * turn : foe.x - me.x;
    const y = swinging ? (me.x - weight.x) * turn : foe.y - me.y;
    const length = Math.hypot(x, y) || 1;
    set(keys.left, x / length < -0.38);
    set(keys.right, x / length > 0.38);
    set(keys.up, y / length < -0.38);
    set(keys.down, y / length > 0.38);
    set(keys.reel, swinging && frames < 18);
  };
}

export function matchOf(app: App) {
  const { phase, round, score0, score1, winner } = app.world.resource(Match);
  return { phase, round, score: [score0, score1], winner, over: phase === Phase.MatchOver };
}
