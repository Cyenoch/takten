import { expect, test } from "bun:test";

import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { GamepadSnapshot, PointerInputEvent, Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render, view2D } from "@takten/render";

import {
  axis,
  bindingLabel,
  button,
  captureBinding,
  defineActions,
  fixedJoystick,
  holdInput,
  inputResource,
  inputPlugin,
  isValidInput,
  LiveInput,
  longPress,
  pinch,
  playerBindings,
  playerInput,
  readInput,
  swipe,
  tap,
  vector,
  virtualButton,
  type Actions,
  type BindingCapture,
  type CaptureOptions,
  type ActionDefs,
  type Chord,
} from "./index";

const jumpButton = virtualButton({
  anchor: { x: 1, y: 1 },
  offset: { x: -50, y: -50 },
  radius: 30,
});
const stick = fixedJoystick({ anchor: { x: 0, y: 1 }, offset: { x: 100, y: -100 }, radius: 50 });
const defs = {
  jump: button({ keys: ["Space"], gamepadButtons: [0], touch: jumpButton, context: "play" }),
  punch: button({ keys: ["KeyP"], gamepadButtons: [2], context: "play" }),
  down: button({ keys: ["KeyS"] }),
  save: button({ keys: ["ControlLeft&KeyS"] }),
  pause: button({ keys: ["Escape"], fixed: true }),
  confirm: button({ keys: ["Space"], context: "menu" }),
  steer: axis({ gamepadAxis: 2 }),
  move: vector({
    left: ["KeyA"],
    right: ["KeyD"],
    down: ["KeyX"],
    gamepadStick: "left",
    joystick: stick,
  }),
  poke: tap(),
  grab: longPress({ steps: 4 }),
  dash: swipe(),
  zoom: pinch(),
} as const;
const solo = defineActions(defs, {
  combos: { fireball: { steps: ["move.down", "move.right", "punch"], within: 10 } },
});
const duo = defineActions(defs, { players: 2 });

function setup<D extends ActionDefs, C extends string>(actions: Actions<D, C>) {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(createApp().use(inputPlugin(actions, platform.input)));
  const { emit } = platform.input;
  return {
    platform,
    app,
    live: app.get(LiveInput),
    key: (type: "down" | "up", code: string) => emit({ type: `key${type}`, code }),
    touch: (type: "down" | "move" | "up", id: number, x: number, y: number) => {
      const full: PointerInputEvent["type"] = `pointer${type}`;
      emit({ type: full, id, x, y, pointerType: "touch", buttons: type === "up" ? 0 : 1 });
    },
  };
}

const pad = (index: number, down: readonly number[], axes: readonly number[] = []) =>
  ({
    index,
    axes,
    buttons: Array.from({ length: 17 }, (_, i) => ({
      pressed: down.includes(i),
      value: Number(down.includes(i)),
    })),
  }) satisfies GamepadSnapshot;

test("a rebound key works at once, and saved bindings work the same in a fresh app", () => {
  const first = setup(solo);
  const bindings = playerBindings(first.app, solo);
  expect(bindings.rebind("jump", "key:KeyP")).toEqual({ status: "conflict", slots: ["punch"] });
  expect(bindings.rebind("jump", "key:Escape")).toEqual({ status: "fixed", slots: ["pause"] });
  expect(bindings.rebind("jump", "key:KeyP", { replace: "key:Space", onConflict: "swap" })).toEqual(
    { status: "ok" },
  );
  bindings.tune("move", { deadzone: 0.5, invertY: true });

  const second = setup(solo);
  const saved: unknown = JSON.parse(JSON.stringify(bindings.save()));
  expect(playerBindings(second.app, solo).load(saved)).toEqual([]);
  for (const { app, key, platform } of [first, second]) {
    const input = readInput(app, solo);
    key("down", "KeyP");
    platform.input.setGamepads([pad(0, [], [0, 0.75])]);
    app.step();
    expect([input.pressed("jump"), input.pressed("punch")]).toEqual([true, false]);
    expect(input.vector("move").y).toBeCloseTo(-0.5, 3);
    key("up", "KeyP");
    key("down", "Space");
    app.step();
    expect([input.pressed("jump"), input.pressed("punch")]).toEqual([false, true]);
  }
  const old = {
    version: 1,
    slots: { gone: ["key:KeyQ"], jump: ["nonsense"], punch: ["key:KeyK"] },
  };
  expect(playerBindings(second.app, solo).load(old)).toHaveLength(2);
  expect(playerBindings(second.app, solo).get("jump")).toEqual(["key:Space", "pad:0"]);
  expect(playerBindings(second.app, solo).get("punch")).toEqual(["key:KeyK"]);
});

test("a chord counts instead of its last key, until that key is pressed again", () => {
  const { app, key } = setup(solo);
  const input = readInput(app, solo);
  const state = () => {
    app.step();
    return [input.pressed("save"), input.pressed("down")];
  };
  key("down", "ControlLeft");
  key("down", "KeyS");
  expect(state()).toEqual([true, false]);
  key("up", "ControlLeft");
  expect(state()).toEqual([false, false]);
  key("up", "KeyS");
  key("down", "KeyS");
  expect(state()).toEqual([false, true]);
});

test("each player only gets the devices assigned to them", () => {
  const { app, live, key, platform } = setup(duo);
  const players = [readInput(app, duo, 0), readInput(app, duo, 1)];
  const jumps = () => players.map((p) => p.pressed("jump"));
  platform.input.setGamepads([pad(0, []), pad(1, [0])]);
  app.step();
  expect(jumps()).toEqual([false, true]);
  expect([live.activeDevice(0)?.kind, live.activeDevice(1)?.kind]).toEqual([undefined, "gamepad"]);
  live.assignDevices(0, ["pad:1"]);
  live.assignDevices(1, ["keyboard"]);
  app.step();
  expect(jumps()).toEqual([true, false]);
  key("down", "Space");
  platform.input.setGamepads([]);
  app.step();
  expect(jumps()).toEqual([false, true]);
});

test("on-screen controls press their action and are no pointer or gesture", () => {
  const { app, live, touch } = setup(solo);
  const input = readInput(app, solo);
  touch("down", 1, 745, 355);
  touch("down", 2, 130, 300);
  app.step();
  expect(input.pressed("jump")).toBe(true);
  expect(input.vector("move").x).toBeGreaterThan(0.5);
  expect(input.pointer.seen).toBe(false);
  expect(live.virtualButton(jumpButton)).toEqual({
    x: 750,
    y: 350,
    width: 60,
    height: 60,
    radius: 30,
    opacity: 1,
    pressed: true,
  });
  touch("up", 1, 745, 355);
  touch("up", 2, 130, 300);
  app.step();
  expect(input.justReleased("jump")).toBe(true);
  expect(input.justPressed("poke")).toBe(false);
  expect(live.joystick(stick)).toMatchObject({
    active: false,
    visible: true,
    base: { x: 100, y: 300 },
  });
});

test("on-screen controls stay in the safe area and off the menu button, and a recording fits any screen", () => {
  const right = virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -72, y: -72 } });
  const top = virtualButton({ anchor: { x: 1, y: 0 }, offset: { x: -40, y: 40 }, radius: 30 });
  const game = defineActions({ hit: button({ touch: right }), map: button({ touch: top }) });
  const start = (viewport: Partial<Viewport>) => {
    const platform = headlessForTests({ viewport });
    const app = buildTestApp(createApp().use(inputPlugin(game, platform.input)));
    return { app, platform, live: app.get(LiveInput), input: readInput(app, game) };
  };
  const menu = { x: 690, y: 8, width: 87, height: 32 };
  const phone = start({
    width: 844,
    height: 390,
    safeArea: { top: 0, right: 44, bottom: 21, left: 44 },
    occluded: [menu],
  });
  const hit = phone.live.virtualButton(right);
  expect(hit).toMatchObject({ x: 844 - 44 - 72, y: 390 - 21 - 72, radius: 36 });
  expect(hit.x + hit.radius).toBeLessThanOrEqual(844 - 44);
  // Its place would be (760, 40), half under the menu button.
  expect(phone.live.virtualButton(top)).toMatchObject({ x: 760, y: 70 });

  const resource = inputResource(game);
  const recorded: { input: Uint8Array; hash: number }[] = [];
  for (const type of ["pointerdown", "pointermove", "pointerup"] as const) {
    const buttons = type === "pointerup" ? 0 : 1;
    phone.platform.input.emit({ type, id: 1, x: 760, y: 72, pointerType: "touch", buttons });
    phone.app.step();
    recorded.push({
      input: phone.app.world.readRawResource(resource).slice(),
      hash: phone.app.world.stateHash(),
    });
    if (type === "pointerdown") expect(phone.input.justPressed("map")).toBe(true);
  }
  const tablet = start({ width: 1180, height: 820 });
  tablet.app.setStepHookEnabled("input.sample", false);
  for (const { input, hash } of recorded) {
    tablet.app.world.rawResource(resource).set(input);
    tablet.app.step();
    expect(tablet.app.world.stateHash()).toBe(hash);
  }
});

test("every notch of the wheel is a press, and a trackpad has to slide for one", () => {
  const weapons = defineActions({
    next: button({ keys: ["wheel:down", "KeyE"] }),
    previous: button({ keys: ["wheel:up"] }),
    zoom: button({ keys: ["ControlLeft&wheel:down"] }),
    back: button({ pointerButtons: ["back"] }),
  });
  const { app, platform, key } = setup(weapons);
  const input = readInput(app, weapons);
  const block = playerInput(app, weapons, 0);
  const step = (...deltas: readonly number[]) => {
    for (const dy of deltas) platform.input.emit({ type: "wheel", x: 5, y: 5, dx: 0, dy });
    app.step();
    expect(isValidInput(weapons, block)).toBe(true);
    return [input.presses("next"), input.presses("previous")];
  };
  expect(step(100, 100, 100)).toEqual([3, 0]);
  expect([input.justPressed("next"), input.pressed("next")]).toEqual([true, false]);
  const predicted = new Uint8Array(block.length);
  holdInput(weapons, block, predicted);
  expect(step()).toEqual([0, 0]);
  expect(predicted).toEqual(block.slice());
  // Three lines in Firefox, and two notches that the browser put into one event.
  expect(step(-48, -200)).toEqual([0, 3]);
  expect(step(...Array.from({ length: 9 }, () => 10))).toEqual([0, 0]);
  expect(step(10)).toEqual([1, 0]);

  key("down", "ControlLeft");
  step(100);
  expect([input.presses("zoom"), input.presses("next")]).toEqual([1, 0]);
  const mouse = { type: "pointerdown", id: 9, x: 5, y: 5, pointerType: "mouse" } as const;
  platform.input.emit({ ...mouse, buttons: 8 });
  step();
  expect([input.pressed("back"), input.pointer.pressed("back")]).toEqual([true, true]);
  expect(input.pointer.pressed()).toBe(false);

  const got: (Chord | undefined)[] = [];
  captureBinding(platform.input, (b) => got.push(b)).poll();
  step(-100);
  expect(got).toEqual(["wheel:up"]);
});

test("a buffered press lasts its window, is used once, and comes back with a snapshot", () => {
  const { app, key } = setup(solo);
  const input = readInput(app, solo);
  key("down", "Space");
  app.stepN(4);
  // Called between steps, so the press is four steps back.
  expect([input.buffered("jump", 4), input.buffered("jump", 3)]).toEqual([true, false]);
  const before = app.world.snapshot();
  input.consume("jump");
  expect(input.buffered("jump", 100)).toBe(false);
  app.world.restore(before);
  expect(input.buffered("jump", 4)).toBe(true);
});

test("a combo needs its presses in order and in time", () => {
  const perform = (codes: readonly string[], pause: number) => {
    const { app, key } = setup(solo);
    const input = readInput(app, solo);
    let done = false;
    app.onAfterStep(() => (done ||= input.buffered("fireball", 1)));
    for (const code of codes) {
      key("down", code);
      app.step();
      key("up", code);
      app.stepN(pause);
    }
    return done;
  };
  expect(perform(["KeyX", "KeyD", "KeyP"], 3)).toBe(true);
  expect(perform(["KeyX", "Space", "KeyD", "KeyP"], 3)).toBe(true);
  expect(perform(["KeyD", "KeyX", "KeyP"], 3)).toBe(false);
  expect(perform(["KeyX", "KeyD", "KeyP"], 12)).toBe(false);
});

test("sampling a block for the network: prediction, validation and the Arena agree", () => {
  const { app, live, key, touch } = setup(duo);
  app.setStepHookEnabled("input.sample", false);
  live.assignDevices(0, "all");
  const { length } = playerInput(app, duo, 1);
  const block = new Uint8Array(length);
  let predicted = new Uint8Array(length);
  let step = 0;
  const next = (unchanged: boolean) => {
    live.samplePlayer(0, step++, block);
    if (unchanged) expect(predicted).toEqual(block);
    expect(isValidInput(duo, block)).toBe(true);
    predicted = new Uint8Array(length);
    holdInput(duo, block, predicted);
    // Seat 1 is played with the devices of local player 0.
    playerInput(app, duo, 1).set(block);
    app.step();
  };
  const seat = readInput(app, duo, 1);
  key("down", "KeyD");
  touch("down", 1, 400, 100);
  next(false);
  // The long press is recognized in a predicted step.
  for (let i = 0; i < 6; i++) {
    next(true);
    expect(seat.justPressed("grab")).toBe(i === 2);
  }
  expect([seat.pressed("grab"), seat.vector("move").x]).toEqual([true, 1]);
  touch("down", 2, 500, 100);
  touch("move", 2, 520, 100);
  touch("move", 2, 600, 100);
  next(false);
  expect(seat.gesture("zoom").scale).toBeCloseTo(200 / 120, 4);
  next(true);
  touch("up", 1, 400, 100);
  touch("up", 2, 600, 100);
  next(false);
  next(true);
  touch("down", 3, 400, 100);
  touch("up", 3, 300, 100);
  next(false);
  expect([seat.justPressed("dash"), seat.gesture("dash").dx]).toEqual([true, -100]);
  next(true);

  const moveAt = duo.layout.values.get("move") as number;
  const fast = block.slice();
  new DataView(fast.buffer).setInt16(moveAt, 32767, true);
  new DataView(fast.buffer).setInt16(moveAt + 2, 32767, true);
  expect(isValidInput(duo, fast)).toBe(false);
  const heldTap = new Uint8Array(length);
  const tapBit = duo.layout.bits.get("poke") as number;
  for (const set of [0, 1]) {
    const at = 14 + set * duo.layout.bitBytes + (tapBit >> 3);
    heldTap[at] = (heldTap[at] as number) | (1 << (tapBit & 7));
  }
  expect(isValidInput(duo, heldTap)).toBe(false);
  const padding = block.slice();
  padding[13] = 1;
  expect(isValidInput(duo, padding)).toBe(false);
});

test("rolling back into the middle of a combo and writing the same blocks again ends the same", () => {
  // The blocks of a remote player, sampled on another machine.
  const remote = setup(solo);
  const blocks: Uint8Array[] = [];
  const script = ["KeyX", "", "KeyD", "", "", "KeyP", "", ""];
  script.forEach((code, step) => {
    const block =
      blocks[step - 1]?.slice() ?? new Uint8Array(playerInput(remote.app, solo, 0).length);
    if (code) remote.key("down", code);
    remote.live.samplePlayer(0, step, block);
    if (code) remote.key("up", code);
    blocks.push(block);
  });

  const platform = headlessForTests();
  const casts: number[] = [];
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(inputPlugin(solo, platform.input))
      .use({
        name: "caster",
        build(b) {
          b.system("update", "cast", (built) => {
            const input = readInput(built, solo);
            return () => {
              // A window, so that without `consume` it would cast again in the next steps.
              if (!input.buffered("fireball", 5)) return;
              input.consume("fireball");
              casts.push(built.stepIndex);
            };
          });
        },
      }),
  );
  app.setStepHookEnabled("input.sample", false);
  const run = (from: number) => {
    for (const block of blocks.slice(from)) {
      playerInput(app, solo, 0).set(block);
      app.step();
    }
    return app.world.stateHash();
  };
  for (const block of blocks.slice(0, 2)) {
    playerInput(app, solo, 0).set(block);
    app.step();
  }
  const afterFirstPress = app.world.snapshot();
  const hash = run(2);
  app.world.restore(afterFirstPress);
  expect(run(2)).toBe(hash);
  expect(casts).toEqual([5, 5]);
});

test("capturing a binding ignores what was held before and can take a chord", () => {
  const { input } = headlessForTests();
  const got: (Chord | undefined)[] = [];
  const start = (options?: CaptureOptions) => {
    return captureBinding(input, (b) => got.push(b), options);
  };
  input.setGamepads([pad(0, [0])]);
  const first = start();
  first.poll();
  expect(got).toEqual([]);
  input.setGamepads([pad(0, [0, 3])]);
  first.poll();
  expect(got).toEqual(["pad:3"]);

  // Opened by a button that the Enter key pressed.
  let opened: BindingCapture | undefined;
  const unsubscribe = input.onEvent(() => (opened ??= start({ chords: true })));
  input.emit({ type: "keydown", code: "Enter" });
  unsubscribe();
  opened?.poll();
  input.emit({ type: "keyup", code: "Enter" });
  input.emit({ type: "keydown", code: "ShiftLeft" });
  input.emit({ type: "keydown", code: "KeyE" });
  input.emit({ type: "keyup", code: "KeyE" });
  expect(got).toEqual(["pad:3", "key:ShiftLeft&key:KeyE"]);

  const mouse = (type: PointerInputEvent["type"], buttons: number) =>
    input.emit({ type, id: 1, x: 0, y: 0, pointerType: "mouse", buttons });
  start().poll();
  mouse("pointermove", 1);
  mouse("pointerup", 0);
  expect(got).toHaveLength(2);
  mouse("pointerdown", 2);
  start().poll();
  input.emit({ type: "keydown", code: "Escape" });
  expect(got.slice(2)).toEqual(["pointer:secondary", undefined]);

  expect(bindingLabel("key:ShiftLeft&key:KeyE")).toBe("Left Shift + E");
  expect(bindingLabel("pad:0", { family: "playstation" })).toBe("Cross");
});

test("wrong names do not compile", () => {
  const { app } = setup(solo);
  const input = readInput(app, solo);
  const bindings = playerBindings(app, solo);
  const wrong = [
    // @ts-expect-error `move` is a vector
    () => input.pressed("move"),
    // @ts-expect-error no such combo
    () => input.combo("firebal"),
    // @ts-expect-error a gesture has no slot
    () => bindings.get("poke"),
    // @ts-expect-error no such direction
    () => defineActions(defs, { combos: { x: { steps: ["move.dwn", "punch"], within: 5 } } }),
  ];
  for (const call of wrong) expect(call).toThrow();
});

test("two start with different keys at one keyboard, and each rebinds and resets without the other", () => {
  const duel = defineActions(
    { move: axis({ negative: ["KeyA"], positive: ["KeyD"] }), hit: button({ keys: ["Space"] }) },
    {
      players: 2,
      defaults: [
        undefined,
        { "move.negative": ["ArrowLeft"], "move.positive": ["KeyL"], hit: ["Enter"] },
      ],
    },
  );
  const platform = headlessForTests();
  const app = buildTestApp(createApp().use(inputPlugin(duel, platform.input)));
  const inputs = [readInput(app, duel, 0), readInput(app, duel, 1)];
  const press = (code: string) => {
    platform.input.emit({ type: "keydown", code });
    app.step();
    const state = inputs.map((input) => [input.axis("move"), input.pressed("hit")]);
    platform.input.emit({ type: "keyup", code });
    app.step();
    return state;
  };
  const still = [0, false];
  expect(press("KeyD")).toEqual([[1, false], still]);
  expect(press("KeyL")).toEqual([still, [1, false]]);
  expect(press("Enter")).toEqual([still, [0, true]]);

  const second = playerBindings(app, duel, 1);
  expect(second.save().slots).toEqual({});
  second.rebind("hit", "key:Space", { replace: "key:Enter" });
  expect(press("Space")).toEqual([
    [0, true],
    [0, true],
  ]);
  second.reset();
  expect(press("Space")).toEqual([[0, true], still]);
  expect(press("Enter")).toEqual([still, [0, true]]);
});

test("the pointer's point in the world is what the player saw there, in either half of a split screen", () => {
  const aim = defineActions(
    { shoot: button({ pointerButtons: ["primary"] }) },
    { worldPointer: true },
  );
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(
    createApp().use(headlessRender({ platform })).use(inputPlugin(aim, platform.input)),
  );
  const half = (x: number, at: number, zoom: number) =>
    view2D({
      x: at,
      y: 50,
      zoom,
      rotation: 0,
      viewport: { x, y: 0, width: 400, height: 400 },
      clearColor: 0,
    });
  app.get(Render).setViews([half(0, 1000, 2), half(400, -300, 4)]);
  app.frame(0);
  const { pointer } = readInput(app, aim);
  const block = playerInput(app, aim, 0);
  app.step();
  expect(pointer.world()).toEqual({ x: 0, y: 0 });
  expect(isValidInput(aim, block)).toBe(true);
  const move = (x: number, y: number) => {
    platform.input.emit({
      type: "pointermove",
      id: 1,
      pointerType: "mouse",
      x,
      y,
      buttons: 0,
      pressure: 0,
    } as PointerInputEvent);
    app.step();
    return pointer.world();
  };
  expect(move(220, 200)).toEqual({ x: 1010, y: 50 });
  expect(move(600, 240)).toEqual({ x: -300, y: 60 });
  // The camera moves on under a mouse that rests.
  app.get(Render).setViews([half(0, 1000, 2), half(400, -200, 4)]);
  app.step();
  expect(pointer.world()).toEqual({ x: -300, y: 60 });
  app.frame(0);
  app.step();
  expect(pointer.world()).toEqual({ x: -200, y: 60 });
  // Another camera draws over both halves.
  const overlay = view2D({
    x: 0,
    y: 0,
    zoom: 1,
    rotation: 0,
    viewport: { x: 0, y: 0, width: 800, height: 400 },
    clearColor: 0,
  });
  const views = [half(0, 1000, 2), half(400, -200, 4)];
  app.get(Render).setViews([...views, overlay]);
  app.frame(0);
  app.step();
  expect(pointer.world()).toEqual({ x: 200, y: 40 });
  app.get(Render).setViews([...views, { ...overlay, seat: 1 }]);
  app.frame(0);
  app.step();
  expect(pointer.world()).toEqual({ x: -200, y: 60 });
  expect(move(400, 200)).toEqual({ x: -250, y: 50 });
  expect(move(800, 200)).toEqual({ x: 0, y: 0 });
  expect(isValidInput(aim, block)).toBe(true);
  // From another machine.
  new DataView(block.buffer, block.byteOffset).setFloat32(aim.layout.worldPointer, NaN, true);
  expect(isValidInput(aim, block)).toBe(false);
});

test("assignDevices releases only pointers, virtual controls, and gestures whose owning device was removed", () => {
  // 1. Touch-only seat retains active touch button, virtual stick, primary pointer, and touch gesture across assign(["touch"]).
  const touchSetup = setup(solo);
  const touchInput = readInput(touchSetup.app, solo);
  touchSetup.live.assignDevices(0, ["touch"]);

  // Press virtual jump button (id 1), push virtual stick (id 2), and start longPress gesture + touch pointer (id 3).
  touchSetup.touch("down", 1, 745, 355);
  touchSetup.touch("down", 2, 130, 300);
  touchSetup.touch("down", 3, 400, 200);
  touchSetup.app.step();
  touchSetup.app.step();
  expect(touchInput.pressed("jump")).toBe(true);
  expect(touchInput.vector("move").x).toBeGreaterThan(0.5);
  expect(touchInput.pointer.pressed("primary")).toBe(true);

  // Re-assigning ["touch"] (no mouse) must NOT cancel active touch controls, pointer, or gesture progress.
  touchSetup.live.assignDevices(0, ["touch"]);
  touchSetup.app.step();
  touchSetup.app.step();
  expect(touchInput.pressed("jump")).toBe(true);
  expect(touchInput.vector("move").x).toBeGreaterThan(0.5);
  expect(touchInput.pointer.pressed("primary")).toBe(true);
  expect(touchInput.pressed("grab")).toBe(true);

  // Removing "touch" (e.g. switching to ["keyboard"]) DOES release touch pointer, virtual controls, and gesture.
  touchSetup.live.assignDevices(0, ["keyboard"]);
  touchSetup.app.step();
  expect(touchInput.pressed("jump")).toBe(false);
  expect(touchInput.vector("move")).toEqual({ x: 0, y: 0 });
  expect(touchInput.pointer.pressed("primary")).toBe(false);
  expect(touchInput.pressed("grab")).toBe(false);

  // 2. Mouse+keyboard seat keeps active mouse hold across assign(["mouse", "keyboard"]) while narrowing from "all" releases only lost device.
  const mouseSetup = setup(solo);
  const mouseInput = readInput(mouseSetup.app, solo);
  mouseSetup.live.assignDevices(0, ["mouse", "keyboard"]);
  mouseSetup.platform.input.emit({
    type: "pointerdown",
    id: 10,
    x: 300,
    y: 150,
    pointerType: "mouse",
    buttons: 1,
  });
  mouseSetup.app.step();
  expect(mouseInput.pointer.pressed("primary")).toBe(true);

  mouseSetup.live.assignDevices(0, ["mouse", "keyboard"]);
  mouseSetup.app.step();
  expect(mouseInput.pointer.pressed("primary")).toBe(true);

  // Narrowing to ["touch"] releases the mouse hold.
  mouseSetup.live.assignDevices(0, ["touch"]);
  mouseSetup.app.step();
  expect(mouseInput.pointer.pressed("primary")).toBe(false);
});
