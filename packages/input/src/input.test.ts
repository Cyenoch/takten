import { describe, expect, test } from "bun:test";
import { defineBinaryResource, f64, u32 } from "@takten/ecs";
import { createApp, FRAME_ORDER, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { PointerInputEvent } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";

import {
  axis,
  button,
  defineActions,
  floatingJoystick,
  holdInput,
  inputPlugin,
  inputResource,
  LiveInput,
  readInput,
  vector,
} from "./index";

const stick = floatingJoystick({ radius: 50, deadzone: 0 });
const actions = defineActions({
  steer: axis({ negative: ["KeyA"], positive: ["KeyD"], gamepadAxis: 0 }),
  jump: button({ keys: ["Space", "KeyJ"], gamepadButtons: [0, 1] }),
  fire: button({ pointerButtons: ["primary"] }),
  move: vector({ left: ["ArrowLeft"], up: ["ArrowUp"], joystick: stick }),
});

const Player = defineBinaryResource("Player", { jumps: u32(0), x: f64(0) });
const player: Plugin = {
  name: "player",
  requires: ["input"],
  build(b) {
    b.resource(Player).system("update", "player.move", (app) => {
      const input = readInput(app, actions);
      const state = app.world.resource(Player);
      return (_world, dt) => {
        if (input.justPressed("jump")) state.jumps += 1;
        state.x += (input.axis("steer") + input.vector("move").x) * dt + input.pointer.x;
      };
    });
  },
};

function setup() {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(createApp().use(inputPlugin(actions, platform.input)).use(player));
  const { emit } = platform.input;
  return {
    platform,
    app,
    input: readInput(app, actions),
    key: (type: "keydown" | "keyup", code: string) => emit({ type, code }),
    touch: (type: PointerInputEvent["type"], id: number, x: number, y: number) =>
      emit({
        type,
        id,
        x,
        y,
        pointerType: "touch",
        buttons: type === "pointerdown" || type === "pointermove" ? 1 : 0,
      }),
  };
}

describe("buttons", () => {
  test("pose inputs see a tap on its display frame even when no simulation step is due", () => {
    const platform = headlessForTests();
    const taps: boolean[] = [];
    const app = buildTestApp(
      createApp()
        .presentationFrame(
          "pose",
          (app) => () => taps.push(app.get(LiveInput).justPressed("jump")),
          FRAME_ORDER.poseInput,
        )
        .use(inputPlugin(actions, platform.input)),
    );
    platform.input.emit({ type: "keydown", code: "Space" });
    platform.input.emit({ type: "keyup", code: "Space" });
    app.frame(0);
    app.frame(0);
    expect(taps).toEqual([true, false]);
  });

  test("a key tapped between two steps is justPressed on the next step only", () => {
    const { app, input, key } = setup();
    app.step();
    key("keydown", "Space");
    key("keyup", "Space");
    app.step();
    expect(input.justPressed("jump")).toBe(true);
    expect(input.justReleased("jump")).toBe(true);
    expect(input.pressed("jump")).toBe(false);
    app.step();
    expect(input.justPressed("jump")).toBe(false);
    expect(app.world.resource(Player).jumps).toBe(1);
  });

  test("switching between two keys of one action is neither a press nor a release", () => {
    const { app, input, key } = setup();
    key("keydown", "Space");
    app.step();
    expect(input.justPressed("jump")).toBe(true);
    key("keydown", "KeyJ");
    key("keyup", "Space");
    app.step();
    expect(input.pressed("jump")).toBe(true);
    expect(input.justPressed("jump")).toBe(false);
    expect(input.justReleased("jump")).toBe(false);
  });

  test("swapping between two gamepad buttons of one action within a poll is not an edge", () => {
    const { app, input, platform } = setup();
    const pad = (...down: boolean[]) =>
      platform.input.setGamepads([
        { index: 0, axes: [], buttons: down.map((pressed) => ({ pressed, value: 1 })) },
      ]);
    for (const [first, second] of [
      [true, false],
      [false, true],
      [true, false],
    ] as const) {
      const start = !input.pressed("jump");
      pad(first, second);
      app.step();
      expect(input.pressed("jump")).toBe(true);
      expect(input.justPressed("jump")).toBe(start);
      expect(input.justReleased("jump")).toBe(false);
    }
  });

  test("losing focus releases what was held", () => {
    const { app, input, key, platform } = setup();
    key("keydown", "Space");
    key("keydown", "KeyD");
    app.step();
    platform.input.emit({ type: "blur" });
    app.step();
    expect(input.pressed("jump")).toBe(false);
    expect(input.justReleased("jump")).toBe(true);
    expect(input.axis("steer")).toBe(0);
  });

  test("taps made while a replay had live input turned off do not fire afterwards", () => {
    const { app, input, key } = setup();
    app.step();
    app.setStepHookEnabled("input.sample", false);
    key("keydown", "Space");
    key("keyup", "Space");
    app.stepN(3);
    app.setStepHookEnabled("input.sample", true);
    app.step();
    expect(input.justPressed("jump")).toBe(false);
  });
});

describe("axes and sticks", () => {
  test("a gamepad stick is rescaled past its dead zone and its buttons have edges", () => {
    const { app, input, platform } = setup();
    const pad = (x: number, pressed: boolean) =>
      platform.input.setGamepads([
        { index: 0, axes: [x, 0, 0, 0], buttons: [{ pressed, value: Number(pressed) }] },
      ]);
    pad(0.1, false);
    app.step();
    expect(input.axis("steer")).toBe(0);
    pad(-0.6, true);
    app.step();
    expect(input.axis("steer")).toBeCloseTo(-0.5, 3);
    expect(input.justPressed("jump")).toBe(true);
  });

  test("a finger on the joystick steers without moving the pointer; a second finger is the pointer", () => {
    const { app, input, touch } = setup();
    touch("pointerdown", 1, 100, 200);
    touch("pointermove", 1, 70, 160);
    touch("pointerdown", 2, 600, 50.5);
    app.step();
    expect(input.vector("move").x).toBeCloseTo(-0.6, 3);
    expect(input.vector("move").y).toBeCloseTo(-0.8, 3);
    expect([input.pointer.x, input.pointer.y]).toEqual([600, 50.5]);
    expect(input.pressed("fire")).toBe(true);

    // Pulled 100 px past the base with a 50 px radius: the base follows, the output stays at full length.
    touch("pointermove", 1, 100, 300);
    expect(app.get(LiveInput).joystick(stick).base).toEqual({ x: 100, y: 250 });
    touch("pointercancel", 1, 0, 0);
    app.step();
    expect(input.vector("move")).toEqual({ x: 0, y: 0 });
    expect(input.pressed("fire")).toBe(true);
  });
});

test("replaying the recorded bytes of each step reproduces every state hash", () => {
  const resource = inputResource(actions);
  const live = setup();
  const recorded: { bytes: Uint8Array; hash: number }[] = [];
  const script: Record<number, () => void> = {
    1: () => live.key("keydown", "KeyD"),
    3: () => {
      live.key("keydown", "Space");
      live.key("keyup", "Space");
    },
    5: () => live.touch("pointerdown", 1, 100, 200),
    6: () => live.touch("pointermove", 1, 83, 211),
    8: () => live.touch("pointerdown", 2, 512.3, 77.7),
    9: () => live.key("keyup", "KeyD"),
  };
  for (let i = 0; i < 12; i++) {
    script[i]?.();
    live.app.step();
    recorded.push({
      bytes: live.app.world.readRawResource(resource).slice(),
      hash: live.app.world.stateHash(),
    });
  }
  expect(live.app.world.resource(Player).jumps).toBe(1);

  const replay = setup();
  replay.app.setStepHookEnabled("input.sample", false);
  for (const { bytes, hash } of recorded) {
    expect(bytes.byteLength).toBe(resource.byteLength);
    replay.app.world.rawResource(resource).set(bytes);
    replay.app.step();
    expect(replay.app.world.stateHash()).toBe(hash);
  }
});

test("holdInput predicts what live sampling writes when the controls do not change", () => {
  const { app, key, touch, platform } = setup();
  const bytes = app.world.readRawResource(inputResource(actions));
  const expectPredicted = () => {
    const predicted = new Uint8Array(bytes.byteLength);
    holdInput(actions, bytes, predicted);
    const inPlace = bytes.slice();
    holdInput(actions, inPlace, inPlace);
    app.step();
    expect(predicted).toEqual(bytes.slice());
    expect(inPlace).toEqual(predicted);
  };
  // Pressed: a held button, axis, stick and pointer, and a button tapped within the step.
  key("keydown", "KeyD");
  key("keydown", "Space");
  touch("pointerdown", 1, 100, 200);
  touch("pointermove", 1, 83, 211);
  touch("pointerdown", 2, 512.3, 77.7);
  app.step();
  expectPredicted();
  expectPredicted();
  // Released, and a gamepad held instead.
  key("keyup", "Space");
  touch("pointerup", 2, 512.3, 77.7);
  platform.input.setGamepads([
    {
      index: 0,
      axes: [-0.6, 0, 0, 0],
      buttons: [
        { pressed: false, value: 0 },
        { pressed: true, value: 1 },
      ],
    },
  ]);
  app.step();
  expectPredicted();
  platform.input.setGamepads([]);
  key("keydown", "KeyJ");
  key("keyup", "KeyJ");
  app.step();
  expectPredicted();
});

test("inputPlugin fails explicitly when platformInput is missing or malformed instead of destructuring null or undefined", () => {
  expect(() => buildTestApp(createApp().use(inputPlugin(actions, undefined as never)))).toThrow(
    "[input] inputPlugin requires a PlatformInput with onEvent() (received undefined); pass platform.input",
  );
  expect(() => buildTestApp(createApp().use(inputPlugin(actions, null as never)))).toThrow(
    "[input] inputPlugin requires a PlatformInput with onEvent() (received null); pass platform.input",
  );
  expect(() => buildTestApp(createApp().use(inputPlugin(actions, {} as never)))).toThrow(
    "[input] inputPlugin requires a PlatformInput with onEvent() (received object); pass platform.input",
  );
});
