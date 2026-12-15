import { expect, test } from "bun:test";

import { defineEvent } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import type { GamepadSnapshot } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";

import {
  bindingLabel,
  button,
  defineActions,
  DELTA_MAX,
  fixedJoystick,
  inputPlugin,
  joinPlayers,
  keyNames,
  LiveInput,
  look,
  monitorInput,
  pinch,
  playerBindings,
  readInput,
  swipe,
  scroll,
  holdInput,
  isValidInput,
  playerInput,
  tap,
  trigger,
  vector,
  virtualButton,
} from "./index";
import { placeOn, shapeOf } from "./touch";

const attack = virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -60, y: -60 } });
const skill = virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -160, y: -60 }, slide: true });
const stick = fixedJoystick({ anchor: { x: 0, y: 1 }, offset: { x: 100, y: -100 } });
const defs = {
  attack: button({ keys: ["KeyJ"], gamepadButtons: [0], touch: attack }),
  skill: button({ touch: skill }),
  move: vector({ left: ["KeyA"], gamepadStick: "left", joystick: stick }),
  dash: swipe({ on: stick }),
  block: tap({ on: stick }),
  poke: tap(),
} as const;

function setup(players = 1) {
  const actions = defineActions(defs, { players });
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const vibrations: number[] = [];
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(
        inputPlugin(actions, platform.input, {
          vibrate: (effect) => vibrations.push(effect.strong),
        }),
      )
      .use({ name: "hit", build: (b) => void b.event(Hit) }),
  );
  const touch = (type: "down" | "move" | "up", id: number, x: number, y: number) =>
    platform.input.emit({
      type: `pointer${type}`,
      id,
      x,
      y,
      pointerType: "touch",
      buttons: type === "up" ? 0 : 1,
    });
  const input = readInput(app, actions);
  return { actions, app, platform, live: app.get(LiveInput), touch, input, vibrations };
}

const Hit = defineEvent(
  "Hit",
  () => ({ player: 0 }),
  (ev) => {
    ev.player = 0;
  },
);

const pad = (index: number, id: string, pressed: readonly number[] = []): GamepadSnapshot => ({
  index,
  id,
  axes: [0, 0, 0, 0],
  buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: pressed.includes(i), value: 0 })),
});

test("a player's layout of the touch controls is used, saved, and reset to the definitions", () => {
  const first = setup();
  const bindings = playerBindings(first.app, first.actions);
  first.live.moveControl("attack", 400, 200);
  // Far outside: as far as the screen goes.
  first.live.moveControl("move", -500, 5000);
  bindings.setTouchLayout("attack", { scale: 1.5, opacity: 0.4 });
  const size = { width: 108, height: 108, radius: 54 };
  const expected = { x: 400, y: 200, ...size, opacity: 0.4, pressed: false };
  expect(first.live.virtualButton(attack)).toEqual(expected);
  expect(first.live.joystick(stick).base).toEqual({ x: 56, y: 344 });
  first.touch("down", 1, 440, 230);
  first.app.step();
  expect(first.input.pressed("attack")).toBe(true);

  const second = setup();
  const loaded = playerBindings(second.app, second.actions);
  const doc = JSON.parse(JSON.stringify(bindings.save()));
  expect(loaded.load(doc)).toEqual([]);
  expect(second.live.virtualButton(attack)).toEqual(expected);
  expect(second.live.joystick(stick).base).toEqual({ x: 56, y: 344 });
  // Not in the file, so as defined.
  expect(second.live.virtualButton(skill)).toMatchObject({
    x: 640,
    y: 340,
    radius: 36,
    opacity: 1,
  });
  expect(loaded.load({ version: 1, touch: { attack: { scale: 9 }, gone: {} } })).toHaveLength(2);
  expect(second.live.virtualButton(attack)).toMatchObject({ x: 740, y: 340, radius: 36 });

  bindings.rebind("attack", "key:KeyK");
  bindings.reset("touch");
  expect(first.live.virtualButton(attack)).toMatchObject({
    x: 740,
    y: 340,
    radius: 36,
    opacity: 1,
  });
  expect(bindings.get("attack")).toContain("key:KeyK");
});

test("a finger that slides to another button changes over within a step, and a stick can be tapped and flicked", () => {
  const { app, input, touch } = setup();
  touch("down", 1, 740, 340);
  app.step();
  expect([input.pressed("attack"), input.pressed("skill")]).toEqual([true, false]);
  // Between the buttons it still holds the first one.
  touch("move", 1, 690, 340);
  app.step();
  expect([input.pressed("attack"), input.pressed("skill")]).toEqual([true, false]);
  touch("move", 1, 640, 340);
  app.step();
  expect([input.justReleased("attack"), input.justPressed("skill")]).toEqual([true, true]);
  // `attack` is not for sliding.
  touch("move", 1, 740, 340);
  app.step();
  expect([input.pressed("attack"), input.pressed("skill")]).toEqual([false, true]);
  touch("up", 1, 740, 340);
  app.step();

  touch("down", 2, 100, 300);
  touch("up", 2, 100, 300);
  app.step();
  expect([input.justPressed("block"), input.justPressed("poke")]).toEqual([true, false]);
  touch("down", 3, 100, 300);
  touch("move", 3, 170, 300);
  touch("up", 3, 170, 300);
  app.step();
  expect(input.justPressed("dash")).toBe(true);
  expect(input.gesture("dash").dx).toBe(70);
  touch("down", 4, 400, 100);
  touch("up", 4, 400, 100);
  app.step();
  expect([input.justPressed("block"), input.justPressed("poke")]).toEqual([false, true]);
});

test("only the gamepad of the player who was hit rumbles, and a rollback does not repeat it", () => {
  const { app, platform, live, touch, vibrations } = setup(2);
  const { world } = app;
  platform.input.setGamepads([pad(0, "a", [0]), pad(1, "b", [0])]);
  app.frame(0);
  app.onceEvent(
    Hit,
    (ev) => ev.player,
    (ev) => live.rumble(ev.player, { strong: 0.8, weak: 0.2, duration: 0.08 }),
  );
  const hit = () => {
    world.events.emit(Hit, (ev) => {
      ev.player = 1;
    });
    app.step();
  };
  app.step();
  const before = world.snapshot();
  hit();
  world.restore(before);
  hit();
  app.frame(0);
  expect(platform.input.rumbles).toEqual([{ index: 1, strong: 0.8, weak: 0.2, duration: 0.08 }]);

  touch("down", 1, 400, 100);
  live.rumble(0, { strong: 0.5, weak: 0, duration: 0.03 });
  expect(vibrations).toEqual([0.5]);
  expect(platform.input.rumbles).toHaveLength(1);
});

test("the monitor shows what moved an action and its last steps, also after a rollback", () => {
  const { actions, app, platform } = setup();
  const monitor = monitorInput(app, actions, { steps: 8 });
  const of = (name: string) => monitor.actions.find((a) => a.action === name);
  app.stepN(2);
  const before = app.world.snapshot();
  platform.input.emit({ type: "keydown", code: "KeyJ" });
  platform.input.emit({ type: "keyup", code: "KeyJ" });
  platform.input.setGamepads([{ ...pad(0, "a"), axes: [-1, 0, 0, 0] }]);
  app.step();
  expect(of("attack")).toMatchObject({ value: 1, by: ["key:KeyJ"] });
  expect(of("move")).toMatchObject({ value: 1, by: ["stick:left"] });
  expect(monitor.events.map((e) => [e.step, e.event.type])).toEqual([
    [2, "keydown"],
    [2, "keyup"],
  ]);
  app.step();
  expect(of("attack")?.timeline).toEqual([0, 0, 0, 0, 0, 0, 1, 0]);
  expect(monitor.text().split("\n")[0]).toMatch(/^attack +0\.00 ······█·/);
  expect(monitor.text()).toContain('2 {"type":"keydown","code":"KeyJ"}');
  app.world.restore(before);
  app.stepN(2);
  expect(of("attack")?.timeline).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
});

test("gamepads join in the order they press start and get their seat back after they were unplugged", () => {
  const { actions, app, platform, live } = setup(2);
  const changes: (readonly (boolean | undefined)[])[] = [];
  const join = joinPlayers(app, platform.input, 2, {
    onChange: (seats) => changes.push(seats.map((s) => s?.connected)),
  });
  const frame = (...pads: readonly GamepadSnapshot[]) => {
    platform.input.setGamepads(pads);
    join.poll();
    app.step();
    return [0, 1].map((i) => readInput(app, actions, i).pressed("attack"));
  };
  frame(pad(0, "a"), pad(1, "b"));
  frame(pad(0, "a"), pad(1, "b", [9]));
  frame(pad(0, "a", [9]), pad(1, "b", [9]));
  // The second one was first.
  expect(frame(pad(0, "a"), pad(1, "b", [0]))).toEqual([true, false]);
  expect(frame(pad(0, "a", [0]), pad(1, "b"))).toEqual([false, true]);
  frame(pad(1, "b"));
  // Another gamepad in its place does not play for it, and the right one comes back with another number.
  expect(frame(pad(0, "c", [0, 9]), pad(1, "b"))).toEqual([false, false]);
  expect(frame(pad(0, "c"), pad(1, "b"), pad(2, "a", [0]))).toEqual([false, true]);
  expect(changes).toEqual([
    [true, undefined],
    [true, true],
    [true, false],
    [true, true],
  ]);
  join.leave(0);
  platform.input.emit({ type: "keydown", code: "Enter" });
  expect(join.seats[0]).toMatchObject({ device: "keyboard", connected: true });
  expect(live.activeDevice(1)?.kind).toBe("gamepad");
});

test("a gamepad that changes hands only rumbles for its new player", () => {
  const { app, platform, live } = setup(2);
  const shake = { strong: 1, weak: 0, duration: 0.05 };
  live.assignDevices(0, ["pad:0"]);
  live.assignDevices(1, []);
  platform.input.setGamepads([pad(0, "a", [9])]);
  app.frame(0);
  // The button is still down from before, as when somebody joins with it.
  live.assignDevices(0, []);
  live.assignDevices(1, ["pad:0"]);
  app.frame(0);
  live.rumble(0, shake);
  expect(platform.input.rumbles).toEqual([]);
  expect(live.activeDevice(0)).toBeUndefined();
  live.rumble(1, shake);
  expect(platform.input.rumbles).toEqual([{ index: 0, ...shake }]);
});

test("a held gamepad disconnects and a replacement at its index becomes active on first use", () => {
  const { app, input, live, platform } = setup();
  platform.input.setGamepads([pad(0, "Xbox", [0])]);
  app.step();
  expect(live.activeDevice()).toEqual({ kind: "gamepad", index: 0, family: "xbox" });

  platform.input.setGamepads([]);
  app.step();
  expect(input.justReleased("attack")).toBe(true);
  expect(live.activeDevice()).toBeUndefined();

  platform.input.setGamepads([pad(0, "DualSense", [0])]);
  app.step();
  expect(live.activeDevice()).toEqual({ kind: "gamepad", index: 0, family: "playstation" });
  expect(input.justPressed("attack")).toBe(true);
});

test("equal gamepads that come back get their seats by a press, and one that can only be one by itself", () => {
  const { actions, app, platform } = setup(2);
  const join = joinPlayers(app, platform.input, 2);
  const frame = (...pads: readonly GamepadSnapshot[]) => {
    platform.input.setGamepads(pads);
    join.poll();
    return join.seats.map((s) =>
      !s ? "free" : s.connected ? "there" : s.mustPress ? "ask" : "lost",
    );
  };
  const same = (index: number, ...pressed: number[]) => pad(index, "same", pressed);
  const isPlaying = (player: number, index: number) => {
    platform.input.setGamepads([0, 1, 2].map((i) => same(i, ...(i === index ? [0] : []))));
    app.step();
    return readInput(app, actions, player).pressed("attack");
  };
  frame(same(0), same(1));
  frame(same(0, 9), same(1));
  frame(same(0), same(1, 9));
  // A spare one that was there before is nobody's.
  expect(frame(same(0), same(1), same(2))).toEqual(["there", "there"]);
  expect(frame(same(1), same(2))).toEqual(["lost", "there"]);
  expect(frame(same(0), same(1), same(2))).toEqual(["there", "there"]);

  expect(frame(same(2))).toEqual(["lost", "lost"]);
  // Back with the same numbers, but they may have been swapped. One comes with its button held.
  expect(frame(same(0, 9), same(1), same(2))).toEqual(["ask", "ask"]);
  expect(frame(same(0, 9), same(1), same(2))).toEqual(["ask", "ask"]);
  // Player 0 is asked first and has the one with number 1. What is left belongs to player 1.
  expect(frame(same(0), same(1, 9), same(2))).toEqual(["there", "there"]);
  expect([isPlaying(0, 1), isPlaying(1, 0)]).toEqual([true, true]);
  expect([isPlaying(0, 0), isPlaying(0, 2)]).toEqual([false, false]);
});

const driving = defineActions({
  gas: trigger({ keys: ["KeyW"], gamepadButtons: [7], deadzone: 0.1 }),
  zoom: scroll(),
  use: button({
    touch: virtualButton({
      anchor: { x: 0.5, y: 1 },
      offset: { x: 0, y: -40 },
      size: { width: 200, height: 40 },
      radius: 10,
    }),
  }),
});

function drive() {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(createApp({ rollback: true }).use(inputPlugin(driving, platform.input)));
  return { app, platform, input: readInput(app, driving), bytes: playerInput(app, driving, 0) };
}

test("a trigger says how far it is pulled, a key counts as all the way, and prediction keeps only what is held", () => {
  const { app, platform, input, bytes } = drive();
  const pull = (value: number) => {
    const buttons = Array.from({ length: 8 }, (_, i) => ({
      pressed: i === 7 && value > 0.5,
      value: i === 7 ? value : 0,
    }));
    platform.input.setGamepads([{ index: 0, axes: [], buttons }]);
    app.step();
    expect(isValidInput(driving, bytes)).toBe(true);
    return [input.pressed("gas"), input.strength("gas")] as const;
  };
  expect(pull(0.05)).toEqual([false, 0]);
  const [pressed, strength] = pull(0.55);
  expect(pressed).toBe(true);
  expect(strength).toBeCloseTo(0.5, 2);
  const next = new Uint8Array(bytes.length);
  holdInput(driving, bytes, next);
  bytes.set(next);
  expect(input.strength("gas")).toBeCloseTo(0.5, 2);
  expect(pull(0)).toEqual([false, 0]);

  platform.input.emit({ type: "keydown", code: "KeyW" });
  platform.input.emit({ type: "keyup", code: "KeyW" });
  app.step();
  expect([input.pressed("gas"), input.strength("gas")]).toEqual([false, 1]);
  holdInput(driving, bytes, bytes);
  expect(input.strength("gas")).toBe(0);
});

test("scrolling adds up over the events of a step and loses nothing to rounding", () => {
  const { app, platform, input, bytes } = drive();
  const wheel = (dx: number, dy: number) =>
    platform.input.emit({ type: "wheel", x: 9, y: 9, dx, dy });
  wheel(0, 3);
  wheel(-2, 4.5);
  app.step();
  expect(input.delta("zoom")).toEqual({ x: -2, y: 7.5 });
  holdInput(driving, bytes, bytes);
  expect(input.delta("zoom")).toEqual({ x: 0, y: 0 });
  let sum = 0;
  for (let i = 0; i < 100; i++) {
    wheel(0, 0.01);
    app.step();
    sum += input.delta("zoom").y;
  }
  expect(sum).toBeCloseTo(1, 1);
});

test("a wide button is hit in its corners only where they are, and stays on the screen as a whole", () => {
  const { app, platform, input } = drive();
  const isHit = (x: number, y: number) => {
    const at = { id: 1, x, y, pointerType: "touch" } as const;
    platform.input.emit({ type: "pointerdown", ...at, buttons: 1 });
    app.step();
    const hit = input.pressed("use");
    platform.input.emit({ type: "pointerup", ...at, buttons: 0 });
    app.step();
    return hit;
  };
  // From 300 to 500 and from 340 to 380.
  expect([isHit(302, 360), isHit(400, 342), isHit(296, 360)]).toEqual([true, true, false]);
  expect([isHit(301, 341), isHit(304, 344)]).toEqual([false, true]);
  app.get(LiveInput).moveControl("use", 0, 0);
  const { touch } = driving.defs.use;
  expect(app.get(LiveInput).virtualButton(touch as never)).toMatchObject({ x: 100, y: 20 });
});

test("a fast flick (synthetic events) is cut to the largest distance of a step, the rest comes once, and a forged block is refused", () => {
  const { app, platform, input, bytes } = drive();
  // Ten events of 400 px within one step.
  for (let i = 0; i < 10; i++) platform.input.emit({ type: "wheel", x: 9, y: 9, dx: 0, dy: -400 });
  const seen: number[] = [];
  for (let i = 0; i < 3; i++) {
    app.step();
    expect(isValidInput(driving, bytes)).toBe(true);
    seen.push(input.delta("zoom").y);
  }
  expect(seen).toEqual([-DELTA_MAX, -DELTA_MAX, 0]);
  // Diagonally the length counts, and the direction stays.
  for (let i = 0; i < 4; i++) platform.input.emit({ type: "wheel", x: 9, y: 9, dx: 600, dy: 800 });
  app.step();
  const { x, y } = input.delta("zoom");
  expect(Math.hypot(x, y)).toBeLessThanOrEqual(DELTA_MAX);
  expect(Math.hypot(x, y)).toBeGreaterThan(DELTA_MAX - 0.2);
  expect(y / x).toBeCloseTo(800 / 600, 3);
  expect(isValidInput(driving, bytes)).toBe(true);
  const at = (driving.layout.deltas.get("zoom") as number) + 4;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setInt32(at - 4, 0, true);
  view.setInt32(at, DELTA_MAX * 16, true);
  expect(isValidInput(driving, bytes)).toBe(true);
  view.setInt32(at, -(DELTA_MAX * 16 + 1), true);
  expect(isValidInput(driving, bytes)).toBe(false);
  // Each part alone would fit.
  view.setInt32(at - 4, DELTA_MAX * 12, true);
  view.setInt32(at, DELTA_MAX * 12, true);
  expect(isValidInput(driving, bytes)).toBe(false);
});

test("a button with square corners moves off what the host draws, and one that only touches it stays", () => {
  const surface = {
    width: 800,
    height: 400,
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    occluded: [{ x: 700, y: 0, width: 100, height: 40 }],
  };
  const shape = shapeOf({ radius: 0, size: { width: 80, height: 40 } }, 1);
  const at = (y: number) =>
    placeOn(surface, { anchor: { x: 1, y: 0 }, offset: { x: -40, y } }, shape);
  expect(at(20)).toEqual({ x: 760, y: 60 });
  expect(at(60)).toEqual({ x: 760, y: 60 });
});

test("a touch that a menu took still says that the player is on a touch screen", () => {
  const platform = headlessForTests();
  const menu = { ...headlessForTests().input, getGamepads: () => [], devices: platform.input };
  const actions = defineActions({
    attack: button({ keys: ["KeyJ"], pointerButtons: ["primary"] }),
  });
  const app = buildTestApp(createApp().use(inputPlugin(actions, menu)));
  platform.input.emit({
    type: "pointerdown",
    id: 1,
    x: 5,
    y: 5,
    buttons: 1,
    pointerType: "touch",
  });
  expect(app.get(LiveInput).activeDevice()?.kind).toBe("touch");
  app.step();
  expect(readInput(app, actions).pressed("attack")).toBe(false);
});

test("a captured mouse and the gyroscope look around, and tilting steers", () => {
  const platform = headlessForTests();
  const actions = defineActions({
    aim: look({ gyro: 100 }),
    zoom: scroll(),
    steer: vector({ tilt: 0.5 }),
  });
  const app = buildTestApp(createApp().use(inputPlugin(actions, platform.input)));
  const input = readInput(app, actions);
  const { emit } = platform.input;
  const mouse = {
    type: "pointermove",
    id: 1,
    pointerType: "mouse",
    x: 40,
    y: 40,
    buttons: 0,
  } as const;
  emit({ ...mouse, dx: 12, dy: -3 });
  emit({ ...mouse, dx: 8, dy: 0 });
  // Turned to the right by 0.1 and up by 0.2.
  const flat = { x: 0, y: 0.5, z: 0.866 };
  emit({ type: "motion", gravity: flat, rotation: { x: 0.2, y: 0.1, z: 0 } });
  app.step();
  expect(input.delta("aim")).toEqual({ x: 30, y: -23 });
  expect(input.delta("zoom")).toEqual({ x: 0, y: 0 });
  expect(app.get(LiveInput).activeDevice()?.kind).toBe("keyboardMouse");
  // How it was held at first is level.
  expect(input.vector("steer")).toEqual({ x: 0, y: 0 });

  const hold = (gravity: { x: number; y: number; z: number }) => {
    for (let i = 0; i < 60; i++) emit({ type: "motion", gravity });
    app.step();
    return input.vector("steer");
  };
  expect(hold({ x: 0.7, y: 0.36, z: 0.61 }).x).toBeGreaterThan(0.99);
  // The near edge goes down.
  expect(hold({ x: 0, y: 0.95, z: 0.3 }).y).toBeGreaterThan(0.99);
  app.get(LiveInput).centerTilt();
  app.step();
  expect(input.vector("steer")).toEqual({ x: 0, y: 0 });
  expect(isValidInput(actions, playerInput(app, actions, 0))).toBe(true);
});

test("a pinch on a trackpad is a pinch that ends by itself", () => {
  const platform = headlessForTests();
  const actions = defineActions({ zoom: pinch() });
  const app = buildTestApp(createApp().use(inputPlugin(actions, platform.input)));
  const input = readInput(app, actions);
  let zoom = 1;
  const step = () => {
    app.step();
    zoom *= input.gesture("zoom").scale;
    expect(isValidInput(actions, playerInput(app, actions, 0))).toBe(true);
    return [input.justPressed("zoom"), input.pressed("zoom"), input.justReleased("zoom")];
  };
  platform.input.emit({ type: "zoom", x: 100, y: 50, scale: 1.25 });
  platform.input.emit({ type: "zoom", x: 100, y: 50, scale: 1.2 });
  expect(step()).toEqual([true, true, false]);
  expect(zoom).toBeCloseTo(1.5, 4);
  expect(input.gesture("zoom")).toMatchObject({ x: 100, y: 50 });
  const rest = Array.from({ length: 8 }, step);
  expect(rest.filter(([, , ended]) => ended)).toEqual([[false, false, true]]);
  expect(zoom).toBeCloseTo(1.5, 4);
});

test("labels show what is printed on the player's keyboard", async () => {
  const platform = headlessForTests();
  platform.input.setKeyNames(
    new Map([
      ["KeyY", "z"],
      ["Minus", "ß"],
    ]),
  );
  const names = await runTest(keyNames(platform.input));
  expect(bindingLabel("key:KeyY", { names })).toBe("Z");
  expect(bindingLabel("key:Minus", { names })).toBe("ß");
  expect(bindingLabel("key:Space", { names })).toBe("Space");
});
