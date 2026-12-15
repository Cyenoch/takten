import { describe, expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Platform, type GamepadSnapshot, type InputCapabilities } from "@takten/platform";
import { douyinPlatform, type DouyinApi } from "@takten/platform/douyin";
import { headlessForTests } from "@takten/platform/testing";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import {
  button,
  defineActions,
  fixedJoystick,
  inputPlugin,
  LiveInput,
  LocalSeatRegistry,
  readInput,
  vector,
  virtualButton,
  type InputSlotSource,
  type LocalSeatState,
} from "./index";

const stick = fixedJoystick({ anchor: { x: 0, y: 1 }, offset: { x: 100, y: -100 }, radius: 50 });
const actionBtn = virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -60, y: -60 }, radius: 30 });

const coopActions = defineActions(
  {
    move: vector({
      left: ["KeyA", "ArrowLeft"],
      right: ["KeyD", "ArrowRight"],
      up: ["KeyW", "ArrowUp"],
      down: ["KeyS", "ArrowDown"],
      gamepadStick: "left",
      joystick: stick,
    }),
    confirm: button({
      keys: ["KeyE", "Space", "Enter", "Numpad0", "Digit0", "KeyY"],
      gamepadButtons: [0],
      touch: actionBtn,
    }),
  },
  { players: 4 },
);

const makePad = (
  index: number,
  id: string,
  options: { readonly x?: number; readonly y?: number; readonly buttons?: readonly number[] } = {},
): GamepadSnapshot => ({
  index,
  id,
  axes: [options.x ?? 0, options.y ?? 0, 0, 0],
  buttons: Array.from({ length: 16 }, (_, i) => ({
    pressed: options.buttons?.includes(i) ?? false,
    value: options.buttons?.includes(i) ? 1 : 0,
  })),
});

function setupGame(inputCapabilities?: Partial<InputCapabilities>, maxSeats?: number) {
  const platform = headlessForTests({
    viewport: { width: 800, height: 400 },
    ...(inputCapabilities !== undefined ? { inputCapabilities } : {}),
  });
  const app = buildTestApp(
    createApp({ rollback: true }).use(inputPlugin(coopActions, platform.input)),
  );
  const changes: (readonly LocalSeatState[])[] = [];
  const registry = new LocalSeatRegistry({
    app,
    input: platform.input,
    ...(maxSeats !== undefined ? { maxSeats } : {}),
    onChange: (seats) => changes.push(seats),
  });
  return {
    platform,
    app,
    live: app.get(LiveInput),
    registry,
    changes,
    reader: (player: number) => readInput(app, coopActions, player),
  };
}

describe("LocalSeatRegistry", () => {
  test("shared-keyboard 2P separates keyboard-wasd (P0) and keyboard-arrows (P1) in simulation steps", () => {
    const { platform, app, live, registry, reader } = setupGame();

    expect(registry.availableSources()).toEqual([
      { kind: "keyboard-wasd" },
      { kind: "keyboard-arrows" },
    ]);

    expect(registry.join({ kind: "keyboard-wasd" })).toBe(0);
    expect(registry.join({ kind: "keyboard-arrows" })).toBe(1);
    expect(registry.availableSources()).toEqual([]);

    const p0 = reader(0);
    const p1 = reader(1);

    // P0 presses D + E while P1 presses ArrowLeft + Enter simultaneously.
    platform.input.emit({ type: "keydown", code: "KeyD" });
    platform.input.emit({ type: "keydown", code: "KeyE" });
    platform.input.emit({ type: "keydown", code: "ArrowLeft" });
    platform.input.emit({ type: "keydown", code: "Enter" });
    app.step();

    expect(p0.vector("move")).toEqual({ x: 1, y: 0 });
    expect(p0.pressed("confirm")).toBe(true);
    expect(p1.vector("move")).toEqual({ x: -1, y: 0 });
    expect(p1.pressed("confirm")).toBe(true);
    expect(live.activeDevice(0)?.kind).toBe("keyboardMouse");
    expect(live.activeDevice(1)?.kind).toBe("keyboardMouse");

    // Releasing P0 keys leaves P1 unaffected.
    platform.input.emit({ type: "keyup", code: "KeyD" });
    platform.input.emit({ type: "keyup", code: "KeyE" });
    app.step();

    expect(p0.vector("move")).toEqual({ x: 0, y: 0 });
    expect(p0.pressed("confirm")).toBe(false);
    expect(p1.vector("move")).toEqual({ x: -1, y: 0 });
    expect(p1.pressed("confirm")).toBe(true);

    // Digit0 and KeyY belong exclusively to keyboard-arrows and never bleed into keyboard-wasd.
    platform.input.emit({ type: "keyup", code: "Enter" });
    platform.input.emit({ type: "keydown", code: "Digit0" });
    app.step();
    expect([p0.pressed("confirm"), p1.pressed("confirm")]).toEqual([false, true]);
    platform.input.emit({ type: "keyup", code: "Digit0" });
    platform.input.emit({ type: "keydown", code: "KeyY" });
    app.step();
    expect([p0.pressed("confirm"), p1.pressed("confirm")]).toEqual([false, true]);

    registry.dispose();
  });

  test("mobile/tablet with Bluetooth gamepad supports touch-virtual P0 + gamepad P1 and rejects a second touch seat", () => {
    const { platform, app, registry, reader } = setupGame({
      hasKeyboard: false,
      hasTouch: true,
      gamepadApiSupported: true,
    });
    platform.input.setGamepads([makePad(0, "Backbone One")]);

    expect(registry.availableSources()).toEqual([
      { kind: "touch-virtual" },
      { kind: "gamepad", padIndex: 0, padId: "Backbone One" },
    ]);

    expect(registry.join({ kind: "touch-virtual" })).toBe(0);
    expect(() => registry.join({ kind: "touch-virtual" })).toThrow(/touch-virtual/);
    expect(() => registry.assignSeat(1, { kind: "touch-virtual" })).toThrow(/touch-virtual/);

    expect(registry.join({ kind: "gamepad", padIndex: 0, padId: "Backbone One" })).toBe(1);

    // Touch input moves P0 only; gamepad 0 moves P1 only.
    platform.input.emit({
      type: "pointerdown",
      id: 1,
      x: 100,
      y: 300,
      pointerType: "touch",
      buttons: 1,
    });
    platform.input.emit({
      type: "pointermove",
      id: 1,
      x: 150,
      y: 300,
      pointerType: "touch",
      buttons: 1,
    });
    platform.input.emit({
      type: "pointerdown",
      id: 2,
      x: 740,
      y: 340,
      pointerType: "touch",
      buttons: 1,
    });
    platform.input.setGamepads([makePad(0, "Backbone One", { x: -1, buttons: [0] })]);
    app.step();

    const p0 = reader(0);
    const p1 = reader(1);
    expect(p0.vector("move").x).toBeGreaterThan(0.9);
    expect(p0.pressed("confirm")).toBe(true);
    expect(p1.vector("move").x).toBeCloseTo(-1, 2);
    expect(p1.pressed("confirm")).toBe(true);

    // External Bluetooth keyboard observed dynamically unlocks keyboard sources.
    platform.input.emit({ type: "keydown", code: "KeyW" });
    expect(registry.availableSources()).toEqual([
      { kind: "keyboard-wasd" },
      { kind: "keyboard-arrows" },
    ]);

    registry.dispose();
  });

  test("mobile host lacking gamepad API cleanly supports 1P touch-virtual with zero errors", () => {
    const { registry, app, platform, reader } = setupGame({
      hasKeyboard: false,
      hasTouch: true,
      gamepadApiSupported: false,
    });

    expect(registry.availableSources()).toEqual([{ kind: "touch-virtual" }]);
    expect(registry.join({ kind: "touch-virtual" })).toBe(0);
    expect(registry.availableSources()).toEqual([]);

    expect(() => registry.join({ kind: "gamepad", padIndex: 0, padId: "Xbox" })).toThrow(
      /gamepadApiSupported=false/,
    );
    expect(() => registry.join({ kind: "keyboard-wasd" })).toThrow(/hasKeyboard=false/);

    platform.input.emit({
      type: "pointerdown",
      id: 1,
      x: 740,
      y: 340,
      pointerType: "touch",
      buttons: 1,
    });
    app.step();
    expect(reader(0).pressed("confirm")).toBe(true);

    registry.dispose();
  });

  test("4-gamepad hot-plug handles disconnect without corrupting other seats and re-associates on reconnect", () => {
    const { platform, app, registry, reader } = setupGame();
    platform.input.setGamepads([
      makePad(0, "PadA"),
      makePad(1, "PadB"),
      makePad(2, "PadC"),
      makePad(3, "PadD"),
    ]);

    expect(registry.join({ kind: "gamepad", padIndex: 0, padId: "PadA" })).toBe(0);
    expect(registry.join({ kind: "gamepad", padIndex: 1, padId: "PadB" })).toBe(1);
    expect(registry.join({ kind: "gamepad", padIndex: 2, padId: "PadC" })).toBe(2);
    expect(registry.join({ kind: "gamepad", padIndex: 3, padId: "PadD" })).toBe(3);

    // Unplug PadB (index 1); other seats stay active and functional.
    platform.input.setGamepads([
      makePad(0, "PadA", { buttons: [0] }),
      makePad(2, "PadC", { x: 1 }),
      makePad(3, "PadD"),
    ]);
    app.step();

    expect(registry.seats[1]).toMatchObject({
      seat: 1,
      status: "disconnected",
      source: { kind: "gamepad", padIndex: 1, padId: "PadB" },
    });
    expect(registry.seats[0]?.status).toBe("active");
    expect(registry.seats[2]?.status).toBe("active");
    expect(registry.seats[3]?.status).toBe("active");
    expect(reader(0).pressed("confirm")).toBe(true);
    expect(reader(1).pressed("confirm")).toBe(false);
    expect(reader(2).vector("move").x).toBeCloseTo(1, 2);

    // Another controller plugging into index 1 does NOT steal PadB's seat.
    platform.input.setGamepads([
      makePad(0, "PadA"),
      makePad(1, "PadStranger", { buttons: [0] }),
      makePad(2, "PadC"),
      makePad(3, "PadD"),
    ]);
    app.step();
    expect(registry.seats[1]?.status).toBe("disconnected");
    expect(reader(1).pressed("confirm")).toBe(false);

    // PadB reconnects at a new OS index (4) and re-associates cleanly to seat 1.
    platform.input.setGamepads([
      makePad(0, "PadA"),
      makePad(1, "PadStranger"),
      makePad(2, "PadC"),
      makePad(3, "PadD"),
      makePad(4, "PadB", { buttons: [0], x: -1 }),
    ]);
    app.step();

    expect(registry.seats[1]).toEqual({
      seat: 1,
      status: "active",
      source: { kind: "gamepad", padIndex: 4, padId: "PadB" },
    });
    expect(reader(1).pressed("confirm")).toBe(true);
    expect(reader(1).vector("move").x).toBeCloseTo(-1, 2);

    registry.dispose();
  });

  test("rejects duplicate sources, >4 seats, invalid seat indices, and frees devices on leaveSeat", () => {
    const { platform, app, registry, reader } = setupGame({
      hasKeyboard: true,
      hasTouch: true,
      gamepadApiSupported: true,
    });
    platform.input.setGamepads([
      makePad(0, "Pad0"),
      makePad(1, "Pad1"),
      makePad(2, "Pad2"),
      makePad(3, "Pad3"),
    ]);

    expect(() => new LocalSeatRegistry({ app, input: platform.input, maxSeats: 5 })).toThrow(
      /1\.\.4/,
    );
    expect(() => new LocalSeatRegistry({ app, input: platform.input, maxSeats: 0 })).toThrow(
      /1\.\.4/,
    );
    expect(() => registry.assignSeat(4, { kind: "keyboard-wasd" })).toThrow(/0\.\.3/);
    expect(() => registry.leaveSeat(-1)).toThrow(/0\.\.3/);

    registry.join({ kind: "keyboard-wasd" });
    expect(() => registry.join({ kind: "keyboard-wasd" })).toThrow(/keyboard-wasd/);
    expect(() => registry.assignSeat(1, { kind: "keyboard-wasd" })).toThrow(/keyboard-wasd/);

    registry.join({ kind: "keyboard-arrows" });
    expect(() => registry.join({ kind: "keyboard-arrows" })).toThrow(/keyboard-arrows/);

    registry.join({ kind: "gamepad", padIndex: 0, padId: "Pad0" });
    expect(() => registry.join({ kind: "gamepad", padIndex: 0, padId: "Pad0" })).toThrow(
      /gamepad 0/,
    );

    registry.join({ kind: "gamepad", padIndex: 1, padId: "Pad1" });

    // All 4 seats occupied: joining a 5th source fails explicitly.
    const fifth: InputSlotSource = { kind: "gamepad", padIndex: 2, padId: "Pad2" };
    expect(() => registry.join(fifth)).toThrow(/occupied/);

    // Leaving seat 0 clears its devices and allows a new source to take seat 0.
    platform.input.emit({ type: "keydown", code: "KeyE" });
    app.step();
    expect(reader(0).pressed("confirm")).toBe(true);

    registry.leaveSeat(0);
    expect(registry.seats[0]).toEqual({ seat: 0, status: "empty" });
    app.step();
    expect(reader(0).pressed("confirm")).toBe(false);

    expect(registry.join(fifth)).toBe(0);
    registry.dispose();
  });

  test("isolates capabilities snapshots from mutation and stops notifying after dispose", () => {
    const { platform, app, registry, changes } = setupGame();
    const snap = registry.capabilities;
    (snap as { hasKeyboard: boolean }).hasKeyboard = false;
    (snap.connectedGamepads as { index: number; id: string }[]).push({ index: 42, id: "Fake" });

    expect(registry.capabilities).toEqual({
      hasKeyboard: true,
      hasTouch: false,
      gamepadApiSupported: true,
      connectedGamepads: [],
    });

    platform.input.setGamepads([makePad(0, "Pad0")]);
    registry.join({ kind: "gamepad", padIndex: 0, padId: "Pad0" });
    const countBeforeDispose = changes.length;
    registry.dispose();

    platform.input.setGamepads([]);
    expect(changes).toHaveLength(countBeforeDispose);
    expect(app.get(LiveInput)).toBeDefined();
  });

  test("poll() discovers gamepad connect and disconnect on polling-only hosts without hot-plug events", () => {
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    const prevCaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
    let rawPads: (Gamepad | null)[] = [];
    const stubApi = {
      createCanvas: () => ({ getContext: () => ({}) }) as unknown as HTMLCanvasElement,
      getPerformance: () => ({ now: () => performance.now() * 1000 }),
      getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 400, pixelRatio: 2 }),
      getMenuButtonLayout: () => ({
        left: 700,
        top: 8,
        right: 780,
        bottom: 40,
        width: 80,
        height: 32,
      }),
      getAudioContext: () => undefined,
      createImage: () => ({}) as HTMLImageElement,
      createInnerAudioContext: () => ({}) as never,
      connectSocket: () => undefined,
      loadFont: () => null,
      getFileSystemManager: () => ({}) as never,
      request: () => undefined,
      downloadFile: () => undefined,
      getStorage: () => {},
      getStorageInfo: () => {},
      setStorage: () => {},
      removeStorage: () => {},
      showKeyboard: () => {},
      hideKeyboard: () => {},
      onKeyboardInput: () => {},
      offKeyboardInput: () => {},
      onKeyboardConfirm: () => {},
      offKeyboardConfirm: () => {},
      onKeyboardComplete: () => {},
      offKeyboardComplete: () => {},
      loadSubpackage: () => undefined,
      onShow: () => {},
      offShow: () => {},
      onHide: () => {},
      offHide: () => {},
      onTouchStart: () => {},
      offTouchStart: () => {},
      onTouchMove: () => {},
      offTouchMove: () => {},
      onTouchEnd: () => {},
      offTouchEnd: () => {},
      onTouchCancel: () => {},
      offTouchCancel: () => {},
    } as unknown as DouyinApi;

    try {
      Object.defineProperty(globalThis, "requestAnimationFrame", {
        configurable: true,
        value: () => 1,
      });
      Object.defineProperty(globalThis, "cancelAnimationFrame", {
        configurable: true,
        value: () => {},
      });
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { getGamepads: () => rawPads },
      });
      const scope = Scope.makeUnsafe();
      try {
        const ctx = Effect.runSync(Layer.buildWithScope(douyinPlatform(stubApi), scope));
        const { input } = Context.get(ctx, Platform);
        const registry = new LocalSeatRegistry({ input });
        expect(registry.availableSources()).toEqual([{ kind: "touch-virtual" }]);

        // Plug in gamepad 0 without any hot-plug event: poll() must discover it.
        rawPads = [
          {
            index: 0,
            id: "Backbone",
            connected: true,
            axes: [0, 0],
            buttons: [],
          } as unknown as Gamepad,
        ];
        registry.poll();
        expect(registry.availableSources()).toEqual([
          { kind: "touch-virtual" },
          { kind: "gamepad", padIndex: 0, padId: "Backbone" },
        ]);

        expect(registry.join({ kind: "gamepad", padIndex: 0, padId: "Backbone" })).toBe(0);

        // Unplug gamepad 0 without any hot-plug event: poll() must mark seat disconnected.
        rawPads = [];
        registry.poll();
        expect(registry.seats[0]).toMatchObject({
          seat: 0,
          status: "disconnected",
          source: { kind: "gamepad", padIndex: 0, padId: "Backbone" },
        });
        registry.dispose();
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
    } finally {
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (prevRaf) Object.defineProperty(globalThis, "requestAnimationFrame", prevRaf);
      else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
      if (prevCaf) Object.defineProperty(globalThis, "cancelAnimationFrame", prevCaf);
      else Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
    }
  });
});
