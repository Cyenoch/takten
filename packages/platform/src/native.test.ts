import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Effect, Fiber, Layer, Scope } from "effect";

import {
  createNativeInputDecodeState,
  decodeNativeEvents,
  NATIVE_EVENT,
  NATIVE_PRESENT_MODE,
  NativeHost,
  nativePlatform,
  openNativeBindings,
  sdlScancodeToCode,
  snapshotNativeGamepads,
  TAKTEN_NATIVE_ABI_VERSION,
  type NativeEventHandlers,
  type NativeHostBindings,
} from "./native";
import { Platform, type RawInputEvent } from "./types";

function makeFakeBindings(overrides: Partial<NativeHostBindings> = {}) {
  const calls: string[] = [];
  let queuedEvents: Int32Array = new Int32Array(0);
  let queuedText: Uint8Array = new Uint8Array(0);
  let winInfo: [number, number, number, number, number] = [2560, 1440, 1280, 720, 120];
  let clipboard = "initial";
  let freed = false;

  const bindings: NativeHostBindings = {
    init(width, height, title, presentMode) {
      calls.push(`init:${width}x${height}:${title}:${presentMode}`);
      return 12345;
    },
    lastError(_host, outBuf) {
      const bytes = new TextEncoder().encode("fake error");
      outBuf.set(bytes);
      return bytes.byteLength;
    },
    windowInfo(_host, outF32) {
      outF32.set(winInfo);
    },
    setTitle(_host, title) {
      calls.push(`setTitle:${title}`);
    },
    setFullscreen(_host, fullscreen) {
      calls.push(`setFullscreen:${fullscreen}`);
    },
    setPresentMode(_host, presentMode) {
      calls.push(`setPresentMode:${presentMode}`);
    },
    pollEvents(_host, outI32, maxEvents, textBuf) {
      const count = Math.min(maxEvents, Math.floor(queuedEvents.length / 4));
      if (count > 0) outI32.set(queuedEvents.subarray(0, count * 4));
      if (queuedText.byteLength > 0) textBuf.set(queuedText.subarray(0, textBuf.byteLength));
      queuedEvents = queuedEvents.subarray(count * 4);
      queuedText = new Uint8Array(0);
      return count;
    },
    setRelativeMouseMode: () => true,
    setTextInput(_host, active, x, y, w, h) {
      calls.push(`setTextInput:${active}:${x},${y},${w},${h}`);
    },
    clipboardGet(_host, outBuf) {
      const bytes = new TextEncoder().encode(clipboard);
      outBuf.set(bytes);
      return bytes.byteLength;
    },
    clipboardSet(_host, text) {
      clipboard = text;
      calls.push(`clipboardSet:${text}`);
    },
    registerShader: () => 0,
    uploadTexture: () => 0,
    destroyTexture() {},
    submitFrame: () => 0,
    readbackRgba: () => 0,
    free() {
      freed = true;
      calls.push("free");
    },
    audioInit: () => 0,
    audioLoadBytes: () => 0,
    audioUnload() {},
    audioPlay: () => 0,
    audioSetVoice() {},
    audioStopVoice() {},
    audioSeekVoice() {},
    audioVoicePos: () => 0,
    audioSetBusGain() {},
    audioSetBusEffects: () => 0,
    audioSetSuspended() {},
    ...overrides,
  };

  return {
    bindings,
    calls,
    get freed() {
      return freed;
    },
    setWindowInfo(next: [number, number, number, number, number]) {
      winInfo = next;
    },
    queueEvents(words: number[], text = "") {
      queuedEvents = new Int32Array(words);
      queuedText = new TextEncoder().encode(text);
    },
  };
}

describe("sdlScancodeToCode", () => {
  test("maps common keyboard, arrow, function, and modifier scancodes", () => {
    expect(sdlScancodeToCode(4)).toBe("KeyA");
    expect(sdlScancodeToCode(26)).toBe("KeyW");
    expect(sdlScancodeToCode(29)).toBe("KeyZ");
    expect(sdlScancodeToCode(30)).toBe("Digit1");
    expect(sdlScancodeToCode(39)).toBe("Digit0");
    expect(sdlScancodeToCode(40)).toBe("Enter");
    expect(sdlScancodeToCode(41)).toBe("Escape");
    expect(sdlScancodeToCode(44)).toBe("Space");
    expect(sdlScancodeToCode(79)).toBe("ArrowRight");
    expect(sdlScancodeToCode(80)).toBe("ArrowLeft");
    expect(sdlScancodeToCode(81)).toBe("ArrowDown");
    expect(sdlScancodeToCode(82)).toBe("ArrowUp");
    expect(sdlScancodeToCode(58)).toBe("F1");
    expect(sdlScancodeToCode(69)).toBe("F12");
    expect(sdlScancodeToCode(224)).toBe("ControlLeft");
    expect(sdlScancodeToCode(225)).toBe("ShiftLeft");
    expect(sdlScancodeToCode(227)).toBe("MetaLeft");
    expect(sdlScancodeToCode(9999)).toBeUndefined();
  });
});

describe("decodeNativeEvents", () => {
  test("decodes keyboard (filtering repeat), pointer motion/buttons, wheel, focus, resize, quit, and IME text", () => {
    const state = createNativeInputDecodeState();
    const emitted: RawInputEvent[] = [];
    const textChunks: string[] = [];
    const resizes: [number, number][] = [];
    const focuses: boolean[] = [];
    let quits = 0;

    const handlers: NativeEventHandlers = {
      onQuit: () => void quits++,
      onResize: (w, h) => void resizes.push([w, h]),
      onFocus: (focused) => void focuses.push(focused),
      onTextInput: (t) => void textChunks.push(t),
      onGamepadsChanged() {},
    };

    const textBytes = new TextEncoder().encode("你好");
    const buf = new Int32Array([
      NATIVE_EVENT.KeyDown,
      26,
      0,
      0, // KeyW down
      NATIVE_EVENT.KeyDown,
      26,
      1,
      0, // KeyW repeat (dropped)
      NATIVE_EVENT.KeyUp,
      26,
      0,
      0, // KeyW up
      NATIVE_EVENT.MouseMotion,
      12550,
      24025,
      0, // (125.5, 240.25)
      NATIVE_EVENT.MouseButton,
      1,
      12550,
      24025, // primary down -> mask 1
      NATIVE_EVENT.MouseMotion,
      13050,
      25025,
      0, // dx=5, dy=10, buttons=1
      NATIVE_EVENT.MouseButton,
      3,
      13050,
      25025, // secondary down -> mask 3
      NATIVE_EVENT.MouseButton,
      -1,
      13050,
      25025, // primary up -> mask 2
      NATIVE_EVENT.MouseWheel,
      -150,
      325,
      0, // (-1.5, 3.25)
      NATIVE_EVENT.Resized,
      1920,
      1080,
      0,
      NATIVE_EVENT.Focus,
      0,
      0,
      0,
      NATIVE_EVENT.TextInput,
      0,
      textBytes.byteLength,
      0,
      NATIVE_EVENT.Quit,
      0,
      0,
      0,
    ]);

    decodeNativeEvents(buf, buf.length / 4, textBytes, state, (e) => emitted.push(e), handlers);

    expect(emitted).toEqual([
      { type: "keydown", code: "KeyW" },
      { type: "keyup", code: "KeyW" },
      {
        type: "pointermove",
        id: 0,
        pointerType: "mouse",
        x: 125.5,
        y: 240.25,
        buttons: 0,
        dx: 0,
        dy: 0,
      },
      { type: "pointerdown", id: 0, pointerType: "mouse", x: 125.5, y: 240.25, buttons: 1 },
      {
        type: "pointermove",
        id: 0,
        pointerType: "mouse",
        x: 130.5,
        y: 250.25,
        buttons: 1,
        dx: 5,
        dy: 10,
      },
      {
        type: "pointermove",
        id: 0,
        pointerType: "mouse",
        x: 130.5,
        y: 250.25,
        buttons: 3,
        dx: 0,
        dy: 0,
      },
      {
        type: "pointermove",
        id: 0,
        pointerType: "mouse",
        x: 130.5,
        y: 250.25,
        buttons: 2,
        dx: 0,
        dy: 0,
      },
      { type: "wheel", x: 130.5, y: 250.25, dx: -1.5, dy: 3.25 },
    ]);
    expect(resizes).toEqual([[1920, 1080]]);
    expect(focuses).toEqual([false]);
    expect(textChunks).toEqual(["你好"]);
    expect(quits).toBe(1);
  });

  test("tracks gamepad connect, normalized axis values, buttons, and disconnect", () => {
    const state = createNativeInputDecodeState();
    let padChanges = 0;
    const handlers: NativeEventHandlers = {
      onQuit() {},
      onResize() {},
      onFocus() {},
      onTextInput() {},
      onGamepadsChanged: () => void padChanges++,
    };

    const connectAndMove = new Int32Array([
      NATIVE_EVENT.GamepadConnected,
      2,
      1,
      0,
      NATIVE_EVENT.GamepadAxis,
      2,
      0,
      16384,
      NATIVE_EVENT.GamepadAxis,
      2,
      1,
      -32768,
      NATIVE_EVENT.GamepadButton,
      2,
      0,
      1,
    ]);
    decodeNativeEvents(connectAndMove, 4, new Uint8Array(0), state, () => {}, handlers);
    expect(padChanges).toBe(1);

    const pads = snapshotNativeGamepads(state.gamepads);
    expect(pads.length).toBe(1);
    expect(pads[0]!.index).toBe(2);
    expect(pads[0]!.axes.length).toBe(4);
    expect(pads[0]!.buttons.length).toBe(17);
    expect(pads[0]!.axes[0]).toBeCloseTo(16384 / 32767, 4);
    expect(pads[0]!.axes[1]).toBe(-1);
    expect(pads[0]!.buttons[0]).toEqual({ pressed: true, value: 1 });

    // SDL3 TriggerLeft (axis 4) / TriggerRight (axis 5) map into W3C analog buttons 6/7
    // without growing pad.axes past 4, and Guide maps to button 16.
    const triggersAndGuide = new Int32Array([
      NATIVE_EVENT.GamepadAxis,
      2,
      4,
      16384, // LT ~ 0.5 -> button 6 pressed
      NATIVE_EVENT.GamepadAxis,
      2,
      5,
      1000, // RT ~ 0.03 -> button 7 not pressed (< 0.1 threshold)
      NATIVE_EVENT.GamepadButton,
      2,
      16,
      1, // Guide button 16
    ]);
    decodeNativeEvents(triggersAndGuide, 3, new Uint8Array(0), state, () => {}, handlers);
    const updated = snapshotNativeGamepads(state.gamepads)[0]!;
    expect(updated.axes.length).toBe(4);
    expect(updated.buttons[6]!.pressed).toBe(true);
    expect(updated.buttons[6]!.value).toBeCloseTo(16384 / 32767, 4);
    expect(updated.buttons[7]!.pressed).toBe(false);
    expect(updated.buttons[7]!.value).toBeCloseTo(1000 / 32767, 4);
    expect(updated.buttons[16]).toEqual({ pressed: true, value: 1 });

    const disconnect = new Int32Array([NATIVE_EVENT.GamepadConnected, 2, 0, 0]);
    decodeNativeEvents(disconnect, 1, new Uint8Array(0), state, () => {}, handlers);
    expect(padChanges).toBe(2);
    expect(snapshotNativeGamepads(state.gamepads)).toEqual([]);
  });
});

describe("nativePlatform", () => {
  test.each(["interrupt", 404, 503] as const)("fetchBytes cancels on %s", async (outcome) => {
    const received = Promise.withResolvers<AbortSignal>();
    const response = Promise.withResolvers<Response>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        received.resolve(request.signal);
        return response.promise;
      },
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const platform = yield* Platform;
          const download = yield* Effect.forkChild(platform.fetchBytes(server.url.href));
          const signal = yield* Effect.promise(() => received.promise);
          expect(signal.aborted).toBe(false);
          if (outcome === "interrupt") {
            yield* Fiber.interrupt(download);
          } else {
            const body = new ReadableStream({
              start(controller) {
                controller.enqueue(Uint8Array.of(1));
              },
            });
            response.resolve(
              new Response(body, { status: outcome, headers: { "content-length": "4" } }),
            );
            expect(yield* Effect.flip(Fiber.join(download))).toMatchObject({
              _tag: "DownloadError",
              problem: "server",
              passing: outcome === 503,
              detail: expect.stringContaining(`: ${outcome}`),
            });
          }
          // Check promptly since Bun may eventually close an abandoned response on its own.
          yield* Effect.promise(() =>
            expect.poll(() => server.pendingRequests, { interval: 5, timeout: 250 }).toBe(0),
          );
          expect(signal.aborted).toBe(true);
        }).pipe(
          Effect.provide(nativePlatform({ bindings: makeFakeBindings().bindings })),
          Effect.timeout("2 seconds"),
        ),
      );
    } finally {
      response.resolve(new Response());
      await server.stop(true);
    }
  });

  test("fetchBytes keeps a permanent HTTP error even if the error body is corrupt", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("invalid gzip", { status: 404, headers: { "content-encoding": "gzip" } }),
    });
    try {
      const error = await Effect.runPromise(
        Platform.use((platform) => Effect.flip(platform.fetchBytes(server.url.href))).pipe(
          Effect.provide(nativePlatform({ bindings: makeFakeBindings().bindings })),
        ),
      );
      expect(error).toMatchObject({
        problem: "server",
        passing: false,
        detail: expect.stringContaining(": 404"),
      });
    } finally {
      await server.stop(true);
    }
  });

  test("instantiates the embedded WASM module afresh for each load, without disk access", async () => {
    const bytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    const module = new WebAssembly.Module(bytes);
    const path = "wasm/engine.wasm";
    const host = nativePlatform({
      bindings: makeFakeBindings().bindings,
      wasm: new Map([[path, { module, file: "/$bunfs/root/engine.wasm" }]]),
    });
    const instances = await Effect.runPromise(
      Effect.gen(function* () {
        const platform = yield* Platform;
        return [yield* platform.loadWasm(path), yield* platform.loadWasm(path)];
      }).pipe(Effect.provide(host)),
    );
    expect(instances[0]).toBeInstanceOf(WebAssembly.Instance);
    expect(instances[0]).not.toBe(instances[1]);
  });

  test("keeps captured clicks in place and releases relative motion on Esc, blur and disposal", async () => {
    let relative = false;
    const fake = makeFakeBindings({
      setRelativeMouseMode(_host, enabled) {
        relative = enabled;
        return true;
      },
    });
    const received: RawInputEvent[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const { input } = yield* Platform;
        const host = yield* NativeHost;
        input.onEvent((event) => received.push(event));
        fake.queueEvents([NATIVE_EVENT.MouseButton, 1, 5100, 8200]);
        host.pollEvents();
        expect(yield* input.capturePointer()).toBe("granted");
        expect(yield* input.capturePointer()).toBe("granted");
        expect(relative).toBe(true);
        fake.queueEvents([
          NATIVE_EVENT.MouseMotion,
          525,
          -150,
          1,
          NATIVE_EVENT.MouseButton,
          -1,
          0,
          0,
          NATIVE_EVENT.KeyDown,
          41,
          0,
          0,
        ]);
        host.pollEvents();
        const mouse = { id: 0, pointerType: "mouse", x: 51, y: 82 } as const;
        expect(received).toEqual([
          { ...mouse, type: "pointerdown", buttons: 1 },
          { type: "capture", captured: true },
          { ...mouse, type: "pointermove", buttons: 1, dx: 5.25, dy: -1.5 },
          { ...mouse, type: "pointerup", buttons: 0 },
          { type: "capture", captured: false },
          { type: "keydown", code: "Escape" },
        ]);
        expect(relative).toBe(false);
        yield* input.capturePointer();
        fake.queueEvents([NATIVE_EVENT.Focus, 0, 0, 0]);
        host.pollEvents();
        expect(received.slice(-2)).toEqual([
          { type: "capture", captured: false },
          { type: "blur" },
        ]);
        expect(yield* input.capturePointer()).toBe("denied");
        expect(relative).toBe(false);
        fake.queueEvents([NATIVE_EVENT.Focus, 1, 0, 0]);
        host.pollEvents();
        expect(yield* input.capturePointer()).toBe("granted");
      }).pipe(Effect.provide(nativePlatform({ bindings: fake.bindings }))),
    );
    expect(relative).toBe(false);
  });

  test("reports denied capture when SDL rejects relative mode", async () => {
    const fake = makeFakeBindings({ setRelativeMouseMode: () => false });
    const access = await Effect.runPromise(
      Effect.gen(function* () {
        const { input } = yield* Platform;
        return yield* input.capturePointer();
      }).pipe(Effect.provide(nativePlatform({ bindings: fake.bindings }))),
    );
    expect(access).toBe("denied");
  });

  test("retains a key release behind a burst of mouse motion in one frame", async () => {
    const fake = makeFakeBindings();
    const keys: RawInputEvent[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const { input } = yield* Platform;
        const host = yield* NativeHost;
        input.onEvent((event) => {
          if (event.type === "keydown" || event.type === "keyup") keys.push(event);
        });
        const words = [NATIVE_EVENT.KeyDown, 26, 0, 0];
        for (let i = 0; i < 512; i++) words.push(NATIVE_EVENT.MouseMotion, i, i, 0);
        words.push(NATIVE_EVENT.KeyUp, 26, 0, 0);
        fake.queueEvents(words);
        host.pollEvents();
      }).pipe(Effect.provide(nativePlatform({ bindings: fake.bindings }))),
    );
    expect(keys).toEqual([
      { type: "keydown", code: "KeyW" },
      { type: "keyup", code: "KeyW" },
    ]);
  });

  test("rejects stale injected host bindings before opening a window", async () => {
    const older = TAKTEN_NATIVE_ABI_VERSION - 1;
    const fake = makeFakeBindings({ abiVersion: () => older });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(Layer.build(nativePlatform({ bindings: fake.bindings }))),
    );
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain(`expected ${TAKTEN_NATIVE_ABI_VERSION}, got ${older}`);
    expect(fake.calls).toEqual([]);
  });

  test("fails explicitly with host diagnostic when tn_init returns null", async () => {
    const fake = makeFakeBindings({
      init(_w, _h, _t, _pm, errBuf) {
        errBuf.set(new TextEncoder().encode("Vulkan driver not found"));
        return null;
      },
    });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(Layer.build(nativePlatform({ bindings: fake.bindings }))),
    );
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain("Vulkan driver not found");
    expect(fake.freed).toBe(false);
  });

  test("wires window info, events, clipboard, storage, text input, and frees host on scope close", async () => {
    const fake = makeFakeBindings();
    const dir = await mkdtemp(join(tmpdir(), "takten-native-storage-"));
    try {
      const scope = Effect.runSync(Scope.make());
      const ctx = await Effect.runPromise(
        Layer.buildWithScope(
          nativePlatform({
            bindings: fake.bindings,
            width: 1280,
            height: 720,
            title: "Demo",
            presentMode: "fifo",
            storageDir: dir,
          }),
          scope,
        ),
      );
      const platform = ctx.mapUnsafe.get(Platform.key) as Platform["Service"];
      const nativeHost = ctx.mapUnsafe.get(NativeHost.key) as NativeHost["Service"];

      expect(platform.name).toBe("native");
      expect(fake.calls).toContain(`init:1280x720:Demo:${NATIVE_PRESENT_MODE.fifo}`);
      expect(platform.getViewport()).toMatchObject({
        width: 1280,
        height: 720,
        devicePixelRatio: 2,
      });

      const received: RawInputEvent[] = [];
      platform.input.onEvent((e) => received.push(e));
      let quitFired = false;
      nativeHost.onQuit(() => {
        quitFired = true;
      });
      fake.queueEvents([NATIVE_EVENT.KeyDown, 44, 0, 0, NATIVE_EVENT.Quit, 0, 0, 0]);
      nativeHost.pollEvents();
      expect(received).toEqual([{ type: "keydown", code: "Space" }]);
      expect(quitFired).toBe(true);
      expect(nativeHost.quitRequested).toBe(true);

      // Clipboard round-trip
      expect(await Effect.runPromise(platform.clipboard!.readText())).toBe("initial");
      await Effect.runPromise(platform.clipboard!.writeText("copied"));
      expect(await Effect.runPromise(platform.clipboard!.readText())).toBe("copied");

      // Storage round-trip including key sanitization
      await Effect.runPromise(platform.storage.set("../save:1", "hello"));
      expect(await Effect.runPromise(platform.storage.get("../save:1"))).toBe("hello");
      await Effect.runPromise(platform.storage.remove("../save:1"));
      expect(await Effect.runPromise(platform.storage.get("../save:1"))).toBeNull();

      // IME text input
      const textEvents: string[] = [];
      const session = platform.textInput.open(
        { rect: { x: 10, y: 20, width: 200, height: 32 } },
        (e) => {
          if (e.type === "value") textEvents.push(e.value);
        },
      );
      fake.queueEvents([NATIVE_EVENT.TextInput, 0, 2, 0], "hi");
      nativeHost.pollEvents();
      expect(textEvents).toEqual(["hi"]);
      session.close();
      expect(fake.calls).toContain("setTextInput:true:10,20,200,32");
      expect(fake.calls).toContain("setTextInput:false:0,0,0,0");

      // Uncapped clock accepts valid frame rate cap and rejects out-of-range values
      expect(() => platform.setFrameRate(60)).not.toThrow();
      expect(() => platform.setFrameRate(120)).toThrow();

      // Browser-only APIs fail explicitly
      expect(() => platform.getCanvas()).toThrow(/native/i);
      expect(() => platform.createCanvas(64, 64)).toThrow(/Canvas2D/i);

      await Effect.runPromise(Scope.close(scope, Effect.void as any));
      expect(fake.freed).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("strips query strings such as ?alphaMode=no-premultiply-alpha when loading local assets", async () => {
    const fake = makeFakeBindings();
    const assetDir = await mkdtemp(join(tmpdir(), "takten-native-assets-"));
    try {
      await writeFile(join(assetDir, "lut.png"), new Uint8Array([1, 2, 3, 4]));
      const scope = Effect.runSync(Scope.make());
      const ctx = await Effect.runPromise(
        Layer.buildWithScope(
          nativePlatform({ bindings: fake.bindings, assetRoot: assetDir, storageDir: assetDir }),
          scope,
        ),
      );
      const platform = ctx.mapUnsafe.get(Platform.key) as Platform["Service"];
      const loaded = await Effect.runPromise(
        platform.loadImage("lut.png?alphaMode=no-premultiply-alpha"),
      );
      expect(Array.from(loaded.source as unknown as Uint8Array)).toEqual([1, 2, 3, 4]);
      await Effect.runPromise(Scope.close(scope, Effect.void as any));
    } finally {
      await rm(assetDir, { recursive: true, force: true });
    }
  });
});

function findBuiltNativeLib(): string | undefined {
  const libName =
    process.platform === "darwin"
      ? "libtakten_native.dylib"
      : process.platform === "win32"
        ? "takten_native.dll"
        : "libtakten_native.so";
  const candidates = [
    process.env["TAKTEN_NATIVE_LIB"],
    resolve(import.meta.dir, "../../native-host/target/debug", libName),
    resolve(import.meta.dir, "../../native-host/target/release", libName),
  ];
  return candidates.find((p): p is string => typeof p === "string" && existsSync(p));
}

describe("bun:ffi <-> libtakten_native contract", () => {
  const nativeLibPath = findBuiltNativeLib();

  test.skipIf(!nativeLibPath)(
    "dlopens real libtakten_native, verifies tn_abi_version(), and round-trips ABI guards",
    () => {
      using bindings = openNativeBindings(nativeLibPath!);
      expect(bindings.abiVersion?.()).toBe(TAKTEN_NATIVE_ABI_VERSION);

      // Verify real FFI marshalling for all pointer/typed-array/scalar signatures with null host
      // (zero GUI window needed; confirms exact symbol presence & FFIType compatibility).
      const errBuf = new Uint8Array(64);
      expect(bindings.lastError(0, errBuf)).toBe(0);
      expect(bindings.setRelativeMouseMode(0, true)).toBe(false);
      expect(bindings.registerShader(0, 1, new Uint8Array([65]), 0)).toBe(-1);
      expect(bindings.prepareSpatial!(0, 1, new Uint8Array([65]), 1)).toBe(-1);
      expect(bindings.prepareSpatialPost!(0, 1, new Uint8Array([65]))).toBe(-1);
      expect(bindings.uploadSpatialProbes!(0, 1, new Float32Array(4))).toBe(-1);
      expect(bindings.destroySpatialProbes!(0, 1)).toBeUndefined();
      expect(bindings.spatialTargetBytes!(0, new Float64Array(3))).toBe(-1);
      expect(bindings.spatialShadowStats!(0, 0, new Uint32Array(17))).toBe(-1);
      expect(bindings.readbackSpatialLighting!(0, 0, 0, 0, 0, new Float32Array(9))).toBe(-1);
      expect(bindings.readbackSpatialLighting!(0, 0, 0xffffffff, 0, 0, new Float32Array(14))).toBe(
        -1,
      );
      expect(bindings.readbackSpatialLighting!(0, 0, 0xffffffff, 0, 0, new Float32Array(17))).toBe(
        -1,
      );
      expect(() => bindings.readbackSpatialLighting!(0, 0, 0, 0, 0, new Float32Array(8))).toThrow(
        RangeError,
      );
      expect(
        bindings.uploadSpatialMesh!(0, 1, new Uint8Array(3 * 36), new Uint32Array([0, 1, 2]), 0),
      ).toBe(-1);
      expect(bindings.uploadSpatialIndices!(0, 2, 1, new Uint32Array([0, 1, 2]))).toBe(-1);
      expect(bindings.destroySpatialMesh!(0, 1)).toBeUndefined();
      expect(bindings.disposeSpatial!(0)).toBeUndefined();
      expect(bindings.uploadTexture(0, 2, new Uint8Array(4), 1, 1, true)).toBe(-1);
      expect(
        bindings.uploadTexture(0, 2, new Uint8Array(8), 1, 1, true, { kind: "layers", layers: 2 }),
      ).toBe(-1);
      expect(
        bindings.uploadTexture(0, 2, new Uint8Array(20), 2, 2, true, {
          kind: "model",
          mipLevels: 2,
        }),
      ).toBe(-1);
      expect(
        bindings.uploadImageBytes!(
          0,
          2,
          new Uint8Array([1, 2]),
          true,
          false,
          0,
          0,
          0,
          0,
          new Uint32Array(2),
        ),
      ).toBe(-1);
      expect(bindings.createRenderTarget!(0, 3, 16, 16)).toBe(-1);
      expect(
        bindings.submitFrame(
          0,
          0,
          0,
          0,
          1,
          new Uint8Array(0),
          new Uint8Array(0),
          new Uint8Array(0),
          new Uint32Array(0),
          0,
          640,
          360,
        ),
      ).toBe(-1);
      expect(bindings.readbackRgba(0, new Uint8Array(0), new Uint32Array(2))).toBe(-1);
      expect(bindings.audioInit(0)).toBe(-1);
      expect(bindings.audioLoadBytes(0, 1, new Uint8Array([1, 2]))).toBe(-1);
      expect(bindings.audioSoundDuration!(0, 1)).toBe(-1);
      expect(bindings.audioDrainFinishedVoices!(0, new Uint32Array(8))).toBe(0);
      expect(bindings.audioSetBusEffects(0, 1, new Float32Array([1, 940, -3, 0, 0]), 0.1)).toBe(-1);
      expect(bindings.audioSetBusEffects(0, 1, new Float32Array(), 0)).toBe(-1);
      expect(bindings.audioPlay(0, 1, 1, 0, 1, 0, 1, false, 0, 0, 0, -1)).toBe(-1);
      expect(bindings.audioVoicePos(0, 1)).toBe(0);
      expect(bindings.fontLoad!(0, "alias", new Uint8Array([1, 2]), errBuf)).toBe(-1);
      expect(bindings.textAtlasGeneration!(0)).toBe(0);
      const text = new TextEncoder().encode("hi");
      expect(
        bindings.textMeasure!(0, "sans-serif", 400, false, 16, text, new Float32Array(3)),
      ).toBe(-1);
      expect(
        bindings.glyphRaster!(0, "sans-serif", 400, false, 16, 1, text, new Float32Array(8)),
      ).toBe(-1);
    },
  );
});
