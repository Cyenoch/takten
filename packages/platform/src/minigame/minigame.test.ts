import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runTest } from "@takten/core/testing";
import {
  Cause,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Scope,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";

import { douyinPlatform, MiniGame, type DouyinApi } from "../douyin";
import { downloadErrorIn } from "../downloadError";
import { WebGL2Error } from "../graphics";
import { DOWNLOAD_PAUSES } from "../retries";
import type {
  AudioStreamEvent,
  InputCapabilities,
  RawInputEvent,
  SocketEvent,
  SubpackageProgress,
  TextInputEvent,
  Viewport,
} from "../types";
import { wechatPlatform, type WechatApi } from "../wechat";
import type {
  HostAudioContext,
  HostCallbacks,
  HostGamepadLike,
  HostRect,
  HostRequest,
  HostRequestTask,
  HostSubpackageTask,
  HostTouch,
  HostWindowInfo,
  MiniGameApi,
} from "./api";

const rect = (left: number, top: number, right: number, bottom: number): HostRect => ({
  left,
  top,
  right,
  bottom,
  width: right - left,
  height: bottom - top,
});

/** A phone held in landscape with the host's menu button in the top-right corner. */
function fakeHost(name: "wechat" | "douyin") {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const on = (type: string) => (listener: (event: never) => void) => {
    const set = listeners.get(type) ?? new Set();
    listeners.set(type, set.add(listener as (event: unknown) => void));
  };
  const off = (type: string) => (listener: (event: never) => void) => {
    listeners.get(type)?.delete(listener as (event: unknown) => void);
  };
  const stored = new Map<string, string>();
  const files = new Map<string, string>();
  const state = {
    window: { windowWidth: 800, windowHeight: 360, pixelRatio: 3 } as HostWindowInfo,
    menuButton: rect(690, 8, 777, 40),
    now: () => performance.now() * 1000,
    respond: (_request: HostRequest): HostRequestTask | void => {
      throw new Error("no network in this test");
    },
    audio: {
      src: "",
      volume: 1,
      loop: false,
      currentTime: 0,
      duration: 0,
      listeners: new Map<string, (event: unknown) => void>(),
      play() {},
      pause() {},
      stop() {},
      seek() {},
      destroy() {},
    },
    sockets: [] as FakeSocketTask[],
    socketFailsAtOnce: false,
    device: { platform: "android", system: "Android 15" },
    benchmark: 30 as number | undefined,
    language: undefined as string | undefined,
    gamepads: [] as (HostGamepadLike | null | undefined)[],
    webgl2: true,
    attributes: [] as unknown[],
    fps: 0,
    audioContext: (): Partial<HostAudioContext> => ({}),
    keyboard: undefined as Parameters<MiniGameApi["showKeyboard"]>[0] | undefined,
    keyboardHides: 0,
    pointerLocked: false,
    /** What the player may do with the mouse, and with the sensors. */
    allowsLock: true,
    sensors: { accelerometer: true, gyroscope: true },
    running: new Set<string>(),
    subpackages: [] as (HostCallbacks<unknown> & {
      readonly name: string;
      progress?: Parameters<HostSubpackageTask["onProgressUpdate"]>[0];
    })[],
  };
  const transforms: number[][] = [];
  const context2d = { setTransform: (...m: number[]) => transforms.push(m) };
  const getContext = (kind: string, attributes?: unknown) => {
    if (kind === "2d") return context2d;
    state.attributes.push(attributes);
    return state.webgl2 ? {} : null;
  };
  const startSensor = (
    kind: "accelerometer" | "gyroscope",
    { success, fail }: HostCallbacks<unknown>,
  ) => {
    if (!state.sensors[kind]) return fail({ errMsg: `${kind}:fail` });
    state.running.add(kind);
    success(undefined);
  };
  const api: WechatApi & DouyinApi = {
    createCanvas: () => ({ getContext }) as unknown as HTMLCanvasElement,
    getDeviceBenchmarkInfo({ success, fail }) {
      if (state.benchmark === undefined) fail({ errMsg: "getDeviceBenchmarkInfo:fail" });
      else success({ benchmarkLevel: state.benchmark });
    },
    setPreferredFramesPerSecond: (fps) => void (state.fps = fps),
    createImage: () => ({}) as HTMLImageElement,
    createInnerAudioContext: () => {
      const on = (type: string) => (listener: (event: never) => void) =>
        void state.audio.listeners.set(type, listener as (event: unknown) => void);
      const off = (type: string) => () => void state.audio.listeners.delete(type);
      return Object.assign(state.audio, {
        onCanplay: on("canplay"),
        offCanplay: off("canplay"),
        onEnded: on("ended"),
        offEnded: off("ended"),
        onError: on("error"),
        offError: off("error"),
      });
    },
    connectSocket(options) {
      if (state.socketFailsAtOnce) {
        options.fail({ errMsg: `connectSocket:fail ${options.url}` });
        return undefined;
      }
      const task = fakeSocketTask(options);
      state.sockets.push(task);
      return task;
    },
    createWebAudioContext: () => state.audioContext(),
    getAudioContext: () => state.audioContext(),
    getDeviceInfo: () => state.device,
    loadFont: (path) => (files.has(path) ? `host-${path}` : null),
    getPerformance: () => ({ now: () => state.now() }),
    getFileSystemManager: () => ({
      readFile({ filePath, encoding, success, fail }) {
        const text = files.get(filePath);
        if (text === undefined) fail({ errMsg: "readFile:fail no such file" });
        else success({ data: encoding ? text : new TextEncoder().encode(text).buffer });
      },
      // With files of a real folder in tools/build/src/remoteFiles.test.ts.
      ...({} as Omit<ReturnType<MiniGameApi["getFileSystemManager"]>, "readFile">),
    }),
    env: { USER_DATA_PATH: "wxfile://usr" },
    downloadFile: ({ fail }) => void fail({ errMsg: "downloadFile:fail" }),
    request: (request) => state.respond(request) ?? undefined,
    getStorage({ key, success, fail }) {
      const data = stored.get(key);
      if (data !== undefined || name === "douyin") success({ data: data ?? "" });
      else fail({ errMsg: "getStorage:fail" });
    },
    getStorageInfo: ({ success }) => success({ keys: [...stored.keys()] }),
    setStorage({ key, data, success }) {
      stored.set(key, data);
      success(undefined);
    },
    removeStorage({ key, success }) {
      stored.delete(key);
      success(undefined);
    },
    showKeyboard: (options) => (state.keyboard = options),
    hideKeyboard: () => state.keyboardHides++,
    onKeyboardInput: on("keyboardInput"),
    offKeyboardInput: off("keyboardInput"),
    onKeyboardConfirm: on("keyboardConfirm"),
    offKeyboardConfirm: off("keyboardConfirm"),
    onKeyboardComplete: on("keyboardComplete"),
    offKeyboardComplete: off("keyboardComplete"),
    loadSubpackage(options) {
      const entry: (typeof state.subpackages)[number] = { ...options };
      state.subpackages.push(entry);
      // Douyin's typings return nothing.
      if (name === "douyin") return undefined;
      return { onProgressUpdate: (listener) => (entry.progress = listener) };
    },
    onAudioInterruptionBegin: on("interruptionBegin"),
    offAudioInterruptionBegin: off("interruptionBegin"),
    onAudioInterruptionEnd: on("interruptionEnd"),
    offAudioInterruptionEnd: off("interruptionEnd"),
    getWindowInfo: () => state.window,
    getSystemInfoSync: () => ({
      ...state.window,
      ...(state.language !== undefined && { language: state.language }),
    }),
    getAppBaseInfo: () => ({ language: state.language ?? "" }),
    getGamepads: () => state.gamepads,
    onGamepadConnected: on("gamepadConnected"),
    offGamepadConnected: off("gamepadConnected"),
    onGamepadDisconnected: on("gamepadDisconnected"),
    offGamepadDisconnected: off("gamepadDisconnected"),
    getMenuButtonBoundingClientRect: () => state.menuButton,
    getMenuButtonLayout: () => state.menuButton,
    onShow: on("show"),
    offShow: off("show"),
    onHide: on("hide"),
    offHide: off("hide"),
    onTouchStart: on("start"),
    offTouchStart: off("start"),
    onTouchMove: on("move"),
    offTouchMove: off("move"),
    onTouchEnd: on("end"),
    offTouchEnd: off("end"),
    onTouchCancel: on("cancel"),
    offTouchCancel: off("cancel"),
    onKeyDown: on("keydown"),
    offKeyDown: off("keydown"),
    onKeyUp: on("keyup"),
    offKeyUp: off("keyup"),
    onMouseDown: on("mousedown"),
    offMouseDown: off("mousedown"),
    onMouseUp: on("mouseup"),
    offMouseUp: off("mouseup"),
    onMouseMove: on("mousemove"),
    offMouseMove: off("mousemove"),
    onWheel: on("wheel"),
    offWheel: off("wheel"),
    requestPointerLock: () => void (state.pointerLocked = state.allowsLock),
    exitPointerLock: () => void (state.pointerLocked = false),
    isPointerLocked: () => state.pointerLocked,
    onDeviceOrientationChange: on("turn"),
    offDeviceOrientationChange: off("turn"),
    startAccelerometer: (options) => startSensor("accelerometer", options),
    stopAccelerometer: () => void state.running.delete("accelerometer"),
    onAccelerometerChange: on("accelerometer"),
    offAccelerometerChange: off("accelerometer"),
    startGyroscope: (options) => startSensor("gyroscope", options),
    stopGyroscope: () => void state.running.delete("gyroscope"),
    onGyroscopeChange: on("gyroscope"),
    offGyroscopeChange: off("gyroscope"),
    onWindowStateChange: on("windowState"),
    offWindowStateChange: off("windowState"),
    onNetworkStatusChange: on("network"),
    offNetworkStatusChange: off("network"),
    onMemoryWarning: on("memory"),
    offMemoryWarning: off("memory"),
  };
  const fire = (type: string, event?: unknown) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  return {
    api,
    state,
    transforms,
    files,
    fire,
    /** Each host names the coordinates the way its documentation does. */
    touch(
      type: "start" | "move" | "end" | "cancel",
      ...points: [id: number, x: number, y: number][]
    ) {
      const changedTouches = points.map(([identifier, x, y]): HostTouch =>
        name === "wechat"
          ? { identifier, clientX: x, clientY: y }
          : { identifier, screenX: x, screenY: y },
      );
      fire(type, { changedTouches });
    },
    listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
    layer: name === "wechat" ? wechatPlatform(api) : douyinPlatform(api),
    start() {
      const scope = Scope.makeUnsafe();
      openScopes.push(scope);
      const layer = name === "wechat" ? wechatPlatform(api) : douyinPlatform(api);
      const ctx = Effect.runSync(Layer.buildWithScope(layer, scope));
      const platform = Context.get(ctx, MiniGame);
      return Object.assign(platform, {
        scope,
        closeScope: () => Effect.runSync(Scope.close(scope, Exit.void)),
        openSocket: (url: string, options?: Parameters<typeof platform.connectSocket>[1]) =>
          Effect.runSync(platform.connectSocket(url, options).pipe(Scope.provide(scope))),
      });
    },
  };
}

type FakeSocketTask = ReturnType<typeof fakeSocketTask>;

/** A SocketTask whose events the test fires. */
function fakeSocketTask(options: Parameters<MiniGameApi["connectSocket"]>[0]) {
  const on = new Map<string, (value: never) => void>();
  const listen = (type: string) => (listener: (value: never) => void) =>
    void on.set(type, listener);
  return {
    options,
    sent: [] as (ArrayBuffer | string)[],
    closes: [] as { code?: number; reason?: string }[],
    failSend: undefined as undefined | ((error: { readonly errMsg?: string }) => void),
    send({
      data,
      fail,
    }: {
      readonly data: ArrayBuffer | string;
      readonly fail: (error: { readonly errMsg?: string }) => void;
    }) {
      this.failSend = fail;
      this.sent.push(data);
    },
    close({ code, reason }: { readonly code?: number; readonly reason?: string }) {
      this.closes.push({ code, reason });
    },
    onOpen: listen("open"),
    onMessage: listen("message"),
    onClose: listen("close"),
    onError: listen("error"),
    fire(type: "open" | "message" | "close" | "error", value?: unknown) {
      on.get(type)?.(value as never);
    },
  };
}

const fakeAudioContext = (): Partial<HostAudioContext> => ({
  currentTime: 0,
  state: "running",
  destination: {} as AudioNode,
  createGain: () => ({}) as GainNode,
  createBufferSource: () => ({}) as AudioBufferSourceNode,
  decodeAudioData: () => undefined,
  suspend: async () => {},
  resume: async () => {},
});

const globals = globalThis as Record<string, unknown>;
let openScopes: Scope.Closeable[] = [];
let nextFrame = 1;
let frames = new Map<number, () => void>();
const displayFrame = () => {
  const due = frames;
  frames = new Map();
  for (const frame of due.values()) frame();
};

beforeEach(() => {
  openScopes = [];
  frames = new Map();
  globals.requestAnimationFrame = (cb: () => void) => {
    frames.set(nextFrame, cb);
    return nextFrame++;
  };
  globals.cancelAnimationFrame = (handle: number) => frames.delete(handle);
});
afterEach(() => {
  for (const scope of openScopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void));
  for (const name of [
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "WXWebAssembly",
    "TTWebAssembly",
    "GameGlobal",
  ]) {
    delete globals[name];
  }
});

describe.each(["wechat", "douyin"] as const)("%s platform", (name) => {
  test("two fingers become two pointers that keep their ids until they lift", () => {
    const host = fakeHost(name);
    const seen: RawInputEvent[] = [];
    host.start().input.onEvent((e) => seen.push(e));
    host.touch("start", [7, 10, 20]);
    host.touch("start", [9, 700, 300]);
    host.touch("move", [7, 15, 25], [9, 710, 310]);
    host.touch("end", [7, 15, 25]);
    host.touch("cancel", [9, 710, 310]);
    const pointerType = "touch";
    expect(seen).toEqual([
      { type: "pointerdown", id: 7, pointerType, x: 10, y: 20, buttons: 1 },
      { type: "pointerdown", id: 9, pointerType, x: 700, y: 300, buttons: 1 },
      { type: "pointermove", id: 7, pointerType, x: 15, y: 25, buttons: 1 },
      { type: "pointermove", id: 9, pointerType, x: 710, y: 310, buttons: 1 },
      { type: "pointerup", id: 7, pointerType, x: 15, y: 25, buttons: 0 },
      { type: "pointercancel", id: 9, pointerType, x: 710, y: 310, buttons: 0 },
    ]);
  });

  test("going to the background releases held input, and its late releases are dropped", () => {
    const host = fakeHost(name);
    const platform = host.start();
    const seen: string[] = [];
    platform.input.onEvent((e) => seen.push(e.type));
    platform.lifecycle.onHide(() => seen.push("hide"));
    platform.lifecycle.onShow(() => seen.push("show"));
    host.fire("show"); // sent at launch
    host.touch("start", [1, 0, 0]);
    host.fire("keydown", { code: "KeyW" });
    host.fire("keydown", { code: "KeyW" }); // auto-repeat
    host.fire("hide");
    expect(platform.lifecycle.hidden).toBe(true);
    host.touch("end", [1, 0, 0]);
    host.fire("keyup", { code: "KeyW" });
    host.fire("show");
    expect(seen).toEqual(["pointerdown", "keydown", "blur", "hide", "show"]);
  });

  test("a memory warning is critical unless Android says it is the mildest", () => {
    const host = fakeHost(name);
    const seen: string[] = [];
    host.start().lifecycle.onMemoryPressure((level) => seen.push(level));
    for (const warning of [{ level: 5 }, { level: 10 }, { level: 15 }, {}, undefined]) {
      host.fire("memory", warning);
    }
    expect(seen).toEqual(["low", "critical", "critical", "critical", "critical"]);
  });

  test("the safe area leaves out the notch; the menu button is reported apart from it", () => {
    const host = fakeHost(name);
    // The notch is 44 px at the top of the upright phone, the home indicator 34 px at its bottom.
    host.state.window = { ...host.state.window, safeArea: rect(0, 44, 360, 766) };
    expect(host.start().getViewport()).toEqual({
      width: 800,
      height: 360,
      devicePixelRatio: 3,
      safeArea: { top: 0, right: 44, bottom: 0, left: 44 },
      occluded: [{ x: 690, y: 8, width: 87, height: 32 }],
    });
  });

  test("a menu button that is reported late arrives as a resize", () => {
    const host = fakeHost(name);
    const { menuButton } = host.state;
    host.state.menuButton = rect(0, 0, 0, 0);
    const platform = host.start();
    const resizes: Viewport[] = [];
    platform.onResize((v) => resizes.push(v));
    expect(platform.getViewport().occluded).toEqual([]);
    host.state.menuButton = menuButton;
    host.fire("show");
    expect(resizes.map((v) => v.occluded)).toEqual([[{ x: 690, y: 8, width: 87, height: 32 }]]);
  });

  test("display metrics use the host screen size and refresh when returning to the game", () => {
    const host = fakeHost(name);
    host.state.window = { ...host.state.window, screenWidth: 820, screenHeight: 390, dpi: 460 };
    const platform = host.start();
    expect(platform.getDisplay?.()).toEqual({
      width: 820,
      height: 390,
      devicePixelRatio: 3,
      physicalDpi: 460,
      deviceClass: "phone",
    });
    host.state.window = {
      ...host.state.window,
      screenWidth: 1024,
      screenHeight: 768,
      pixelRatio: 2,
      dpi: 264,
    };
    host.fire("show");
    expect(platform.getDisplay?.()).toEqual({
      width: 1024,
      height: 768,
      devicePixelRatio: 2,
      physicalDpi: 264,
      deviceClass: "tablet",
    });
  });

  test("layers in one game share a storage handle across teardown, separate hosts stay isolated", async () => {
    const host = fakeHost(name);
    const first = host.start();
    const other = host.start();
    expect(other.storage).toBe(first.storage);
    await Effect.runPromise(first.storage.set("profile", "ann"));
    first.closeScope();
    expect(await Effect.runPromise(other.storage.get("profile"))).toBe("ann");
    expect(await Effect.runPromise(fakeHost(name).start().storage.get("profile"))).toBeNull();
  });

  test("storage keeps strings, and an empty one is not a missing one", () => {
    const host = fakeHost(name);
    let infoCalls = 0;
    const rawInfo = host.api.getStorageInfo;
    host.api.getStorageInfo = (callbacks) => {
      infoCalls++;
      rawInfo(callbacks);
    };
    return runTest(
      Effect.gen(function* () {
        const { storage } = yield* MiniGame;
        expect(yield* storage.get("save")).toBeNull();
        yield* storage.set("save", '{"level":3}');
        infoCalls = 0;
        expect(yield* storage.get("save")).toBe('{"level":3}');
        expect(infoCalls).toBe(0);
        yield* storage.set("save", "");
        expect(yield* storage.get("save")).toBe("");
        yield* storage.remove("save");
        expect(yield* storage.get("save")).toBeNull();
      }),
      host.layer,
    );
  });

  test("storage reports the per-value ceiling, snapshots keys and surfaces listing failures", () => {
    const host = fakeHost(name);
    return runTest(
      Effect.gen(function* () {
        const { storage } = yield* MiniGame;
        expect(storage.maxItemBytes).toBe(1_048_576);
        yield* storage.set("empty", "");
        yield* storage.set("save", "progress");
        const keys = yield* storage.listKeys!();
        yield* storage.remove("save");
        expect(keys.toSorted()).toEqual(["empty", "save"]);
        expect(yield* storage.listKeys!()).toEqual(["empty"]);
        host.api.getStorageInfo = ({ fail }) => fail({ errMsg: "getStorageInfo:fail denied" });
        expect((yield* Effect.flip(storage.listKeys!())).reason).toBe("io");
      }),
      host.layer,
    );
  });

  test("storage classifies single-key size limits separately from total quota errors", () => {
    const host = fakeHost(name);
    let failWith = "";
    host.api.setStorage = ({ fail }) => fail({ errMsg: failWith });
    return runTest(
      Effect.gen(function* () {
        const { storage } = yield* MiniGame;
        failWith = "setStorage:fail exceed storage item max length";
        const tooLarge = yield* Effect.flip(storage.set("big", "x"));
        expect(tooLarge.reason).toBe("item-too-large");

        failWith = "setStorage:fail exceed storage max size";
        const quota = yield* Effect.flip(storage.set("full", "x"));
        expect(quota.reason).toBe("quota");

        failWith = "setStorage:fail permission denied";
        const io = yield* Effect.flip(storage.set("denied", "x"));
        expect(io.reason).toBe("io");
      }),
      host.layer,
    );
  });

  test("storage.set settles an already-dispatched native write before honoring interruption", () => {
    const host = fakeHost(name);
    const written = new Map<string, string>();
    let finishWrite: (() => void) | undefined;
    let settled = false;
    host.api.setStorage = ({ key, data, success }) => {
      finishWrite = () => {
        written.set(key, data);
        settled = true;
        success(undefined);
      };
    };
    return runTest(
      Effect.gen(function* () {
        const { storage } = yield* MiniGame;
        const writeFiber = yield* Effect.forkChild(storage.set("k", "v"));
        yield* Effect.yieldNow;
        expect(finishWrite).toBeDefined();
        const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(writeFiber));
        yield* Effect.yieldNow;
        expect(settled).toBe(false);
        expect(interruptFiber.pollUnsafe()).toBeUndefined();
        finishWrite?.();
        yield* Fiber.join(interruptFiber);
        expect(settled).toBe(true);
        expect(written.get("k")).toBe("v");
      }),
      host.layer,
    );
  });

  test("files come from the package, or over HTTP with failures reported", () => {
    const host = fakeHost(name);
    host.files.set("data/level.json", "\uFEFF{}");
    return runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        expect(yield* platform.fetchText("/data/level.json")).toBe("{}");
        expect((yield* platform.fetchBytes("./data/level.json")).byteLength).toBe(5);
        const missing = yield* Effect.flip(platform.fetchText("nope.json"));
        expect(missing.message).toMatch(/nope\.json.*no such file/);

        host.state.respond = ({ success }) => {
          success({ statusCode: 404, data: "not here" });
          return undefined;
        };
        const url = "https://cdn.example.com/a.json";
        const notFound = yield* Effect.flip(platform.fetchText(url));
        expect(notFound.message).toContain(`${url}: 404`);
      }),
      host.layer,
    );
  });

  test("httpSend supports GET/POST/PUT/DELETE with headers, body and non-2xx responses, and rejects PATCH or DELETE body", () => {
    const host = fakeHost(name);
    const seen: HostRequest[] = [];
    return runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;

        host.state.respond = (request) => {
          seen.push(request);
          if (request.method === "POST") {
            request.success({
              statusCode: 201,
              data: '{"roomId":"r1"}',
              header: { "content-type": "application/json" },
            });
          } else if (request.method === "PUT") {
            request.success({ statusCode: 200, data: '{"ok":true}' });
          } else if (request.method === "DELETE") {
            request.success({ statusCode: 204, data: "" });
          } else {
            request.success({ statusCode: 401, data: '{"_tag":"UnauthorizedError"}' });
          }
          return undefined;
        };

        const post = yield* platform.httpSend({
          url: "https://api.example.com/api/rooms",
          method: "POST",
          header: {
            Authorization: "Bearer tok-123",
            "Content-Type": "application/json",
          },
          data: '{"mode":"coop"}',
          timeout: 15_000,
        });
        expect(post.statusCode).toBe(201);
        expect(post.data).toBe('{"roomId":"r1"}');
        expect(post.header["content-type"]).toBe("application/json");

        const put = yield* platform.httpSend({
          url: "https://api.example.com/api/save",
          method: "PUT",
          data: "raw-save",
        });
        expect(put.statusCode).toBe(200);

        const del = yield* platform.httpSend({
          url: "https://api.example.com/api/rooms/r1",
          method: "DELETE",
          header: { Authorization: "Bearer tok-123" },
        });
        expect(del.statusCode).toBe(204);

        // Non-2xx returns structured status + body instead of throwing, so API clients can decode typed errors.
        const unauth = yield* platform.httpSend({
          url: "https://api.example.com/api/me",
          method: "GET",
        });
        expect(unauth.statusCode).toBe(401);
        expect(unauth.data).toBe('{"_tag":"UnauthorizedError"}');

        expect(seen.map((r) => r.method)).toEqual(["POST", "PUT", "DELETE", "GET"]);
        expect(seen[0]?.header?.Authorization).toBe("Bearer tok-123");
        expect(seen[0]?.data).toBe('{"mode":"coop"}');
        expect(seen[0]?.timeout).toBe(15_000);
        expect(seen[2]?.data).toBeUndefined();

        // Unsupported PATCH, implicit GET with body, and DELETE with body are rejected at both compile time and runtime.
        const countBefore = seen.length;
        const patchErr = yield* Effect.flip(
          platform.httpSend({
            url: "https://api.example.com/api/rooms/r1",
            // @ts-expect-error mini games do not support PATCH
            method: "PATCH",
          }),
        );
        expect(patchErr._tag).toBe("PlatformError");
        expect(patchErr.message).toContain("PATCH");

        const getBodyErr = yield* Effect.flip(
          platform.httpSend(
            // @ts-expect-error GET requests cannot carry a body on mini games
            {
              url: "https://api.example.com/api/rooms/r1",
              data: '{"unexpected":true}',
            },
          ),
        );
        expect(getBodyErr._tag).toBe("PlatformError");
        expect(getBodyErr.message).toContain("GET");

        const deleteBodyErr = yield* Effect.flip(
          platform.httpSend(
            // @ts-expect-error DELETE requests cannot carry a body on mini games
            {
              url: "https://api.example.com/api/rooms/r1",
              method: "DELETE",
              data: '{"reason":"x"}',
            },
          ),
        );
        expect(deleteBodyErr._tag).toBe("PlatformError");
        expect(deleteBodyErr.message).toContain("DELETE");
        expect(seen).toHaveLength(countBefore);
      }),
      host.layer,
    );
  });

  test("httpSend and fetchText call task.abort() on Effect fiber interruption and release concurrency permits", () => {
    const host = fakeHost(name);
    let abortCount = 0;
    let lateFail: ((error: { readonly errMsg: string }) => void) | undefined;
    let started: (() => void) | undefined;
    return runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;

        host.state.respond = (request) => {
          lateFail = request.fail;
          started?.();
          return {
            abort() {
              abortCount++;
              // Real mini-game hosts often invoke `fail` synchronously during `abort()`.
              request.fail({ errMsg: "request:fail abort" });
            },
          };
        };

        let requestStarted = false;
        started = () => {
          requestStarted = true;
        };
        const fiber = yield* Effect.forkChild(
          platform.httpSend({
            url: "https://api.example.com/api/slow",
            method: "POST",
            data: "{}",
          }),
        );
        while (!requestStarted) yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(abortCount).toBe(1);
        // Late host callback after abort must not crash.
        lateFail?.({ errMsg: "late" });

        // fetchText shares the same abortable HTTP transport.
        requestStarted = false;
        const textFiber = yield* Effect.forkChild(
          platform.fetchText("https://cdn.example.com/slow.txt"),
        );
        while (!requestStarted) yield* Effect.yieldNow;
        yield* Fiber.interrupt(textFiber);
        expect(abortCount).toBe(2);

        // Semaphore permit was released: subsequent request completes normally.
        host.state.respond = ({ success }) => {
          success({ statusCode: 200, data: "ok" });
          return undefined;
        };
        expect((yield* platform.httpSend({ url: "https://api.example.com/ping" })).data).toBe("ok");
      }),
      host.layer,
    );
  });

  test("an image tells a lost network from one that the server does not have or that is no image", () => {
    const host = fakeHost(name);
    host.api.createImage = () => {
      const image = {} as HTMLImageElement;
      queueMicrotask(() => image.onerror?.(new Event("error")));
      return image;
    };
    return runTest(
      Effect.gen(function* () {
        const { loadImage } = yield* MiniGame;
        const failure = (url: string) =>
          loadImage(url).pipe(
            Effect.map(() => "none" as const),
            Effect.catch((error) => Effect.succeed(downloadErrorIn(error)?.passing)),
          );
        const url = "https://cdn.example.com/a.png";
        host.state.respond = ({ fail }) => fail({ errMsg: "request:fail timeout" });
        expect(yield* failure(url)).toBe(true);
        host.state.respond = ({ success }) => success({ statusCode: 404, data: "" });
        expect(yield* failure(url)).toBe(false);
        host.state.respond = ({ success }) => success({ statusCode: 200, data: "<html>" });
        expect(yield* failure(url)).toBeUndefined();
        // Of the package, so nothing is asked for.
        expect(yield* failure("a.png")).toBeUndefined();
      }),
      host.layer,
    );
  });

  test("a font resolves with the family the host chose, a missing one rejects with its path", () => {
    const host = fakeHost(name);
    host.files.set("fonts/round.ttf", "");
    return runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        expect(yield* platform.loadFont("/fonts/round.ttf", "Round")).toBe("host-fonts/round.ttf");
        const missing = yield* Effect.flip(platform.loadFont("fonts/none.ttf", "None"));
        expect(missing.message).toMatch(/fonts\/none\.ttf/);
        const axes = yield* Effect.flip(
          platform.loadFont("fonts/round.ttf", "Round", { featureSettings: '"tnum" 1' }),
        );
        expect(axes.message).toMatch(
          /fonts\/round\.ttf: this platform cannot set font axes or features/,
        );
      }),
      host.layer,
    );
  });

  test("a stream plays a package path and reports the host's events until it is destroyed", () => {
    const host = fakeHost(name);
    const { audio } = host.state;
    const stream = host.start().createAudioStream();
    const seen: AudioStreamEvent[] = [];
    stream.onEvent((event) => seen.push(event));
    stream.src = "/bgm/calm.mp3";
    stream.volume = 1.5;
    expect(audio).toMatchObject({ src: "bgm/calm.mp3", volume: 1 });
    audio.listeners.get("canplay")?.(undefined);
    audio.listeners.get("error")?.({ errCode: 10004 });
    audio.listeners.get("ended")?.(undefined);
    expect(seen).toEqual([
      { type: "canplay" },
      { type: "error", message: "code 10004" },
      { type: "ended" },
    ]);
    stream.destroy();
    expect(audio.listeners.size).toBe(0);
  });

  test("an audio context that lacks a member effects need counts as none", async () => {
    const host = fakeHost(name);
    expect(host.start().getAudioContext()).toBeUndefined();
    const full = fakeAudioContext();
    host.state.audioContext = () => full;
    const ctx = host.start().getAudioContext();
    expect(ctx?.state).toBe("running");
    expect(ctx?.createStereoPanner).toBeUndefined();
  });

  test.each(["callbacks", "a promise"])(
    "decoding works when the host answers with %s",
    async (style) => {
      const host = fakeHost(name);
      const buffer = { length: 1 } as AudioBuffer;
      let fails = false;
      host.state.audioContext = () => ({
        ...fakeAudioContext(),
        decodeAudioData(_data, success, fail) {
          if (style === "a promise")
            return fails ? Promise.reject(new Error("bad")) : Promise.resolve(buffer);
          if (fails) fail(new Error("bad"));
          else success(buffer);
          return undefined;
        },
      });
      const ctx = host.start().getAudioContext();
      expect(await ctx?.decodeAudioData(new ArrayBuffer(1))).toBe(buffer);
      fails = true;
      await expect(ctx?.decodeAudioData(new ArrayBuffer(1))).rejects.toThrow(
        "decodeAudioData failed",
      );
    },
  );

  test.each([
    ["microseconds", 1000],
    ["milliseconds", 1],
  ])("the clock runs in milliseconds when the host counts %s", (_unit, perMillisecond) => {
    const host = fakeHost(name);
    host.state.now = () => performance.now() * perMillisecond;
    const { clock } = host.start();
    host.state.now = () => 5000 * perMillisecond;
    expect(clock.now()).toBe(5000);
  });

  test("the WASM clock remains available until the last platform closes", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "performance")!;
    const host = fakeHost(name);
    host.state.now = () => Date.now() * 1000;
    try {
      delete globals.performance;
      const first = host.start();
      const second = host.start();
      first.closeScope();
      host.state.now = () => 1234000;
      expect(performance.now()).toBe(1234);
      second.closeScope();
      expect(globals.performance).toBeUndefined();
    } finally {
      Object.defineProperty(globalThis, "performance", original);
    }
  });

  test("a lost and restored WebGL context is reported once each", () => {
    const platform = fakeHost(name).start();
    let lost = false;
    const seen: string[] = [];
    const stop = platform.watchContext?.({ isContextLost: () => lost }, (s) => seen.push(s));
    for (const next of [false, true, true, false]) {
      lost = next;
      displayFrame();
    }
    expect(seen).toEqual(["lost", "restored"]);
    stop?.();
    lost = true;
    displayFrame();
    expect(seen).toHaveLength(2);
  });

  test("typing, confirming and the keyboard hiding arrive in order, and close comes once", () => {
    const host = fakeHost(name);
    const seen: TextInputEvent[] = [];
    const session = host
      .start()
      .textInput.open({ value: "Eg", maxLength: 12, confirmType: "send" }, (e) => seen.push(e));
    expect(host.state.keyboard).toMatchObject({
      defaultValue: "Eg",
      maxLength: 12,
      multiple: false,
      confirmHold: false,
      confirmType: "send",
    });
    host.fire("keyboardInput", { value: "Egg" });
    host.fire("keyboardConfirm", { value: "Egg" });
    host.fire("keyboardComplete", { value: "Egg" });
    host.fire("keyboardInput", { value: "late" });
    session.close();
    expect(seen).toEqual([
      { type: "value", value: "Egg" },
      { type: "confirm", value: "Egg" },
      { type: "close", value: "Egg" },
    ]);
    expect(session.value).toBe("Egg");
    expect(host.state.keyboardHides).toBe(0);
  });

  test("a new session opens its keyboard only after the old one has hidden", async () => {
    const host = fakeHost(name);
    const { textInput } = host.start();
    const seen: string[] = [];
    textInput.open({ value: "a" }, (e) => seen.push(`first ${e.type}`));
    textInput.open({ value: "b" }, (e) => seen.push(`second ${e.type}`));
    expect(host.state.keyboardHides).toBe(1);
    expect(host.state.keyboard?.defaultValue).toBe("a");
    // The old keyboard reports that it is gone after the new session started.
    host.fire("keyboardComplete", { value: "a" });
    await Promise.resolve();
    expect(host.state.keyboard?.defaultValue).toBe("b");
    host.fire("keyboardInput", { value: "bc" });
    expect(seen).toEqual(["first close", "second value"]);
  });

  test("a keyboard that cannot open closes the session with the host's message", () => {
    const host = fakeHost(name);
    const seen: TextInputEvent[] = [];
    host.start().textInput.open({}, (e) => seen.push(e));
    host.state.keyboard?.fail({ errMsg: "showKeyboard:fail busy" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: "close", value: "" });
    expect(seen[0]?.type === "close" && seen[0].error?.message).toMatch(/showKeyboard.*busy/);
    expect(host.state.keyboardHides).toBe(0);
  });

  test("an audio interruption is reported once when it begins and once when it ends", () => {
    const host = fakeHost(name);
    const { audioInterruption } = host.start();
    const seen: string[] = [];
    audioInterruption.onBegin(() => seen.push(`begin ${audioInterruption.interrupted}`));
    audioInterruption.onEnd(() => seen.push(`end ${audioInterruption.interrupted}`));
    for (const type of ["interruptionBegin", "interruptionBegin", "interruptionEnd"])
      host.fire(type);
    expect(seen).toEqual(["begin true", "end false"]);
  });

  test("a subpackage loads once for every caller, also when the network was gone for a while", () => {
    const host = fakeHost(name);
    return runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        const progress: string[] = [];
        const note = (who: string) => (p: SubpackageProgress) =>
          progress.push(`${who} ${p.loaded} ${p.problem?.problem ?? ""}`);
        const first = yield* Effect.forkChild(platform.loadSubpackage("levels", note("a")));
        const second = yield* Effect.forkChild(platform.loadSubpackage("levels", note("b")));
        yield* Effect.yieldNow;
        const { subpackages } = host.state;
        expect(subpackages.map((s) => s.name)).toEqual(["levels"]);
        subpackages[0]?.progress?.({ totalBytesWritten: 512, totalBytesExpectedToWrite: 1024 });
        subpackages[0]?.fail({ errMsg: "loadSubpackage:fail timeout" });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const loaded = name === "wechat" ? ["a 512 ", "b 512 "] : [];
        expect(progress).toEqual([...loaded, "a 0 network", "b 0 network"]);

        host.fire("network", { isConnected: false, networkType: "none" });
        yield* Effect.yieldNow;
        expect(subpackages).toHaveLength(1);
        host.fire("network", { isConnected: true, networkType: "4g" });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(subpackages).toHaveLength(2);
        subpackages[1]?.success(undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
      }),
      host.layer,
    );
  });

  test("a later start reacquires a package after the host exhausts its retry window", () => {
    const host = fakeHost(name);
    return runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        const calls = host.state.subpackages;
        const load = platform.loadSubpackage("physics");
        const first = yield* Effect.forkChild(Effect.flip(load));
        yield* Effect.yieldNow;
        for (const [attempt, seconds] of DOWNLOAD_PAUSES.entries()) {
          expect(calls).toHaveLength(attempt + 1);
          calls[attempt]!.fail({ errMsg: "timeout" });
          yield* TestClock.adjust(Duration.seconds(seconds));
        }
        calls.at(-1)!.fail({ errMsg: "timeout" });
        expect((yield* Fiber.join(first)).problem).toBe("network");
        const later = yield* Effect.forkChild(load);
        yield* Effect.yieldNow;
        expect(calls).toHaveLength(DOWNLOAD_PAUSES.length + 2);
        calls.at(-1)!.success(undefined);
        yield* Fiber.join(later);
        yield* load;
        expect(calls).toHaveLength(DOWNLOAD_PAUSES.length + 2);
      }),
      host.layer,
    );
  });

  test("an offscreen canvas has the size asked for and a working resetTransform", () => {
    const host = fakeHost(name);
    const offscreen = host.start().createCanvas(64, 32);
    expect([offscreen.width, offscreen.height]).toEqual([64, 32]);
    offscreen.getContext("2d")?.resetTransform();
    expect(host.transforms).toEqual([[1, 0, 0, 1, 0, 0]]);
  });

  test("a device without WebGL2 is an error with a reason", async () => {
    const host = fakeHost(name);
    const platform = host.start();
    expect(platform.createWebGL2({ alpha: false })).toBeDefined();
    expect(host.state.attributes).toEqual([{ alpha: false }]);
    host.state.webgl2 = false;
    expect(() => platform.createWebGL2()).toThrow(
      expect.objectContaining({ name: "WebGL2Error", problem: "device" }),
    );
  });

  test("the frame rate goes to the host; one it would refuse throws", () => {
    const host = fakeHost(name);
    const platform = host.start();
    platform.setFrameRate(30);
    expect(host.state.fps).toBe(30);
    for (const fps of [0, 61, 29.5]) expect(() => platform.setFrameRate(fps)).toThrow(RangeError);
  });

  test("the language of the host app is one that i18n and Intl read; a host may not tell", () => {
    const host = fakeHost(name);
    const platform = host.start();
    expect(platform.languages).toEqual([]);
    host.state.language = "zh_TW";
    expect(platform.languages).toEqual(["zh-TW"]);
  });

  test("a rumble in seconds reaches the gamepad in milliseconds", () => {
    const host = fakeHost(name);
    const effects: unknown[] = [];
    const vibrationActuator = { playEffect: async (...effect: unknown[]) => effects.push(effect) };
    host.state.gamepads = [{ index: 0, connected: true, vibrationActuator } as unknown as Gamepad];
    host.start().input.rumble(0, { strong: 1, weak: 0.5, duration: 0.25 });
    expect(effects).toEqual([
      ["dual-rumble", { strongMagnitude: 1, weakMagnitude: 0.5, duration: 250 }],
    ]);
  });

  test("closing the platform layer scope leaves no listener on the host and no frame requested", () => {
    const host = fakeHost(name);
    const platform = host.start();
    platform.textInput.open({}, () => {});
    platform.watchContext?.({ isContextLost: () => false }, () => {});
    displayFrame();
    expect(frames.size).toBe(1);
    expect(host.listenerCount()).toBeGreaterThan(0);
    platform.closeScope();
    expect(host.listenerCount()).toBe(0);
    expect(frames.size).toBe(0);
  });
});

describe("WebGL2 in WeChat on iOS", () => {
  const OK = "ok";
  test.each([
    ["iOS 15.4", { isIOSHighPerformanceMode: true }, true, "system"],
    ["iOS 15.5", { isIOSHighPerformanceMode: true }, true, OK],
    ["iOS 14.2", { isIOSHighPerformanceMode: true, isIOSHighPerformanceModePlus: true }, true, OK],
    ["iOS 13.1", {}, false, "system"],
    ["iOS 18.0", {}, false, "app"],
  ])("%s, %o, context %p: %s", (system, mode, webgl2, expected) => {
    const host = fakeHost("wechat");
    host.state.device = { platform: "ios", system };
    host.state.webgl2 = webgl2;
    globals.GameGlobal = mode;
    const platform = host.start();
    let result = OK;
    try {
      platform.createWebGL2();
    } catch (error) {
      if (!(error instanceof WebGL2Error)) throw error;
      result = error.problem;
    }
    expect(result).toBe(expected);
  });
});

test("WeChat's device score gives the tier by its own table, a PC and an unknown device none", async () => {
  const host = fakeHost("wechat");
  const tierOf = (platform: string, benchmark: number | undefined) => {
    host.state.device = { platform, system: "iOS 18" };
    host.state.benchmark = benchmark;
    return Effect.runPromise(host.start().getDeviceTier());
  };
  const tiers = async (platform: string, levels: (number | undefined)[]) =>
    Promise.all(levels.map((level) => tierOf(platform, level)));
  expect(await tiers("android", [22, 23, 29, 30])).toEqual(["low", "mid", "mid", "high"]);
  expect(await tiers("ios", [29, 30, 35, 36])).toEqual(["low", "mid", "mid", "high"]);
  expect(await tiers("ios", [-1, undefined])).toEqual(["unknown", "unknown"]);
  expect(await tiers("windows", [40])).toEqual(["unknown"]);
});

describe("WeChat on a PC", () => {
  const start = () => {
    const host = fakeHost("wechat");
    host.state.device = { platform: "windows", system: "Windows 11" };
    const platform = host.start();
    const seen: RawInputEvent[] = [];
    platform.input.onEvent((e) => seen.push(e));
    return { host, platform, seen };
  };

  test("a left click, sent as a touch and as mouse events, is one press of the mouse", () => {
    const { host, seen } = start();
    host.fire("mousemove", { x: 5, y: 6 });
    host.fire("mousedown", { button: 0, x: 5, y: 6 });
    host.touch("start", [0, 5, 6]);
    host.fire("mousemove", { x: 7, y: 6 });
    host.touch("move", [0, 7, 6]);
    host.fire("mouseup", { button: 0, x: 7, y: 6 });
    host.touch("end", [0, 7, 6]);
    const mouse = { id: -1, pointerType: "mouse" } as const;
    expect(seen).toEqual([
      { ...mouse, type: "pointermove", x: 5, y: 6, buttons: 0, dx: 0, dy: 0 },
      { ...mouse, type: "pointerdown", x: 5, y: 6, buttons: 1 },
      { ...mouse, type: "pointermove", x: 7, y: 6, buttons: 1, dx: 2, dy: 0 },
      { ...mouse, type: "pointerup", x: 7, y: 6, buttons: 0 },
    ]);
  });

  test("a captured mouse reports how far it went, until the player presses Esc", async () => {
    const { host, platform, seen } = start();
    const { input } = platform;
    const access = Effect.runPromise(input.capturePointer());
    displayFrame();
    expect(await access).toBe("granted");
    host.touch("start", [0, 5, 6]);
    host.fire("mousemove", { x: 5, y: 6, movementX: 30, movementY: -4 });
    host.touch("move", [0, 5, 6]);
    host.state.pointerLocked = false;
    displayFrame();
    displayFrame();
    expect(seen.map((e) => (e.type === "pointermove" ? [e.dx, e.dy] : e))).toEqual([
      { type: "capture", captured: true },
      expect.objectContaining({ type: "pointerdown" }),
      [30, -4],
      { type: "capture", captured: false },
    ]);
  });

  test("a capture the host does not make is refused after a second", async () => {
    const { host, platform, seen } = start();
    host.state.allowsLock = false;
    const access = Effect.runPromise(platform.input.capturePointer());
    displayFrame();
    const { now } = host.state;
    host.state.now = () => now() + 1_000_000;
    displayFrame();
    expect(await access).toBe("denied");
    expect(frames.size).toBe(0);
    expect(seen).toEqual([]);
  });

  test("a second button changes the buttons of the same press; minimizing releases them", () => {
    const { host, platform, seen } = start();
    platform.lifecycle.onHide(() => host.fire("mouseup", { button: 1, x: 1, y: 1 }));
    host.fire("mousedown", { button: 2, x: 1, y: 1 });
    host.touch("start", [0, 1, 1]);
    host.fire("mouseup", { button: 2, x: 1, y: 1 });
    host.fire("mousedown", { button: 1, x: 1, y: 1 });
    host.fire("windowState", { state: "minimize" });
    host.touch("end", [0, 1, 1]);
    expect(seen.map((e) => ("buttons" in e ? [e.type, e.buttons] : [e.type]))).toEqual([
      ["pointerdown", 2],
      ["pointermove", 3],
      ["pointermove", 1],
      ["pointermove", 5],
      ["blur"],
    ]);
  });

  test("small wheel steps arrive as they are", () => {
    const { host, seen } = start();
    host.fire("wheel", { x: 40, y: 50, deltaX: 0, deltaY: 0.75, deltaZ: 0 });
    expect(seen).toEqual([{ type: "wheel", x: 40, y: 50, dx: 0, dy: 0.75 }]);
  });

  test.each([
    ["minimize only", ["windowState:minimize", "windowState:normalize"]],
    ["both signals", ["windowState:minimize", "hide", "show", "windowState:maximize"]],
  ])("%s: hidden once and shown once", (_, signals) => {
    const { host, platform } = start();
    const seen: string[] = [];
    platform.lifecycle.onHide(() => seen.push("hide"));
    platform.lifecycle.onShow(() => seen.push("show"));
    host.fire("windowState", { state: "maximize" }); // resizing a visible window
    for (const signal of signals) {
      const [type = "", state] = signal.split(":");
      host.fire(type, { state });
    }
    expect(seen).toEqual(["hide", "show"]);
  });
});

describe("loadWasm", () => {
  const instance = { exports: { step: () => 1 } } as unknown as WebAssembly.Instance;
  const imports = { env: { log: () => {} } };
  let calls: unknown[][] = [];
  const loader = (global: string, result: unknown) => {
    globals[global] = {
      instantiate: async (...args: unknown[]) => {
        calls.push([global, ...args]);
        return result;
      },
    };
  };
  beforeEach(() => {
    calls = [];
    loader("WXWebAssembly", instance); // the shape in WeChat's typings
    loader("TTWebAssembly", { module: {}, instance });
  });

  test("WeChat gets the path in the package", () =>
    runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        expect(yield* platform.loadWasm("/wasm/physics.wasm", imports)).toBe(instance);
        expect(calls).toEqual([["WXWebAssembly", "wasm/physics.wasm", imports]]);
      }),
      fakeHost("wechat").layer,
    ));

  test("Douyin gets the brotli file next to it", () =>
    runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        expect(yield* platform.loadWasm("/wasm/physics.wasm", imports)).toBe(instance);
        expect(calls).toEqual([["TTWebAssembly", "wasm/physics.wasm.br", imports]]);
      }),
      fakeHost("douyin").layer,
    ));

  test.each([
    "https://cdn.example.com/physics.wasm",
    "//cdn.example.com/physics.wasm",
    "wxfile://usr/physics.wasm",
    "../physics.wasm",
  ])("%s is refused before it reaches the host", (path) =>
    runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        const error = yield* Effect.flip(platform.loadWasm(path));
        expect(error.message).toMatch(/physics\.wasm.*inside the game package/);
        expect(calls).toEqual([]);
      }),
      fakeHost("wechat").layer,
    ),
  );

  test("a client without WASM fails with the path", () =>
    runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        delete globals.WXWebAssembly;
        const error = yield* Effect.flip(platform.loadWasm("physics.wasm"));
        expect(error.message).toMatch(/physics\.wasm.*too old/);
      }),
      fakeHost("wechat").layer,
    ));
});

test("on iOS 17.5 WeChat gets a new audio context after the background, before onShow", () => {
  for (const [system, replaced] of [
    ["iOS 17.4.1", false],
    ["iOS 17.5", true],
    ["iOS 26.0", true],
  ] as const) {
    const host = fakeHost("wechat");
    host.state.device = { platform: "ios", system };
    let closed = 0;
    host.state.audioContext = () => ({ ...fakeAudioContext(), close: async () => void closed++ });
    const platform = host.start();
    const first = platform.getAudioContext();
    let onShow = first;
    platform.lifecycle.onShow(() => (onShow = platform.getAudioContext()));
    host.fire("hide");
    host.fire("show");
    expect(onShow !== first).toBe(replaced);
    expect(closed).toBe(replaced ? 1 : 0);
  }
});

describe.each(["wechat", "douyin"] as const)("%s sockets", (name) => {
  const url = "wss://play.example.com:8443/room/7?token=s3cret";

  test("events arrive in order after connectSocket returns, and binary frames are views", async () => {
    const host = fakeHost(name);
    const socket = host.start().openSocket(url, { protocols: ["eggs.v1"] });
    const seen: unknown[] = [];
    socket.onEvent((e) => seen.push(e.type === "message" ? [...(e.data as Uint8Array)] : e));
    expect(host.state.sockets).toHaveLength(1);
    const [task] = host.state.sockets;
    expect(task?.options).toMatchObject({ url, protocols: ["eggs.v1"] });
    task?.fire("open", { header: { "Sec-WebSocket-Protocol": "eggs.v1" } });
    task?.fire("message", { data: new Uint8Array([1, 2]).buffer });
    task?.fire("close", { code: 4001, reason: "full" });
    task?.fire("close", { code: 1000, reason: "again" });
    await Promise.resolve();
    expect(seen).toEqual([
      { type: "open", protocol: "eggs.v1" },
      [1, 2],
      { type: "close", code: 4001, reason: "full" },
    ]);
    expect(socket.state).toBe("closed");
  });

  test("a late send failure retires the negotiated task once and excludes host credentials", async () => {
    const host = fakeHost(name);
    const socket = host.start().openSocket(url);
    const task = host.state.sockets[0]!;
    const seen: SocketEvent[] = [];
    task.fire("open", { header: { "SEC-Websocket-PROTOCOL": "takten.v1" } });
    expect(socket.protocol).toBe("takten.v1");
    socket.onEvent((event) => seen.push(event));
    socket.send(Uint8Array.of(1));
    task.failSend!({ errMsg: "Authorization: private ticket.secret" });
    task.fire("error", { errMsg: "cookie: private" });
    task.fire("close", { code: 1006 });
    await Promise.resolve();
    expect(task.closes).toHaveLength(1);
    expect(seen.map((e) => e.type)).toEqual(["open", "close"]);
    const last = seen.at(-1);
    expect(last?.type === "close" && last.error?.message).toBe(
      "[platform] the connection to wss://play.example.com:8443 failed",
    );
  });

  test("send copies just the viewed bytes, and only while open", () => {
    const host = fakeHost(name);
    const socket = host.start().openSocket(url);
    expect(() => socket.send("x")).toThrow(
      "cannot send to wss://play.example.com:8443: the socket is connecting",
    );
    host.state.sockets[0]?.fire("open");
    const buffer = new Uint8Array([9, 1, 2, 3, 9]);
    socket.send(buffer.subarray(1, 4));
    buffer.fill(0);
    socket.send("hi");
    const sent = host.state.sockets[0]?.sent ?? [];
    expect([[...new Uint8Array(sent[0] as ArrayBuffer)], sent[1]]).toEqual([[1, 2, 3], "hi"]);
  });

  test("a failure closes with 1006 and names only the origin", async () => {
    const host = fakeHost(name);
    const socket = host.start().openSocket(url);
    const seen: SocketEvent[] = [];
    socket.onEvent((e) => seen.push(e));
    host.state.sockets[0]?.fire("error", { errMsg: `connect ${url} timed out` });
    host.state.sockets[0]?.fire("close", { code: 1006, reason: "" });
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    const [close] = seen;
    expect(close).toMatchObject({ type: "close", code: 1006 });
    const message = close?.type === "close" ? close.error?.message : "";
    expect(message).toBe("[platform] the connection to wss://play.example.com:8443 failed");
    expect(host.state.sockets[0]?.closes).toHaveLength(1);
  });

  test("a host that fails at once still reports only after connectSocket returned", async () => {
    const host = fakeHost(name);
    host.state.socketFailsAtOnce = true;
    const socket = host.start().openSocket(url);
    const seen: string[] = [];
    socket.onEvent((e) => seen.push(e.type === "close" ? (e.error?.message ?? "") : e.type));
    await Promise.resolve();
    expect(seen).toEqual(["[platform] the connection to wss://play.example.com:8443 failed"]);
  });

  test("closing while connecting, or closing the scope, ends with one close event", async () => {
    const host = fakeHost(name);
    const platform = host.start();
    const first = platform.openSocket(url);
    const second = platform.openSocket(url);
    const seen: string[] = [];
    first.onEvent((e) => seen.push(`first ${e.type} ${e.type === "close" ? e.code : ""}`));
    second.onEvent((e) => seen.push(`second ${e.type} ${e.type === "close" ? e.code : ""}`));
    first.close(4000, "bye");
    expect(() => first.send("x")).toThrow(/is closed/);
    platform.closeScope();
    host.state.sockets[0]?.fire("close", { code: 1000, reason: "" });
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toEqual(["first close 4000", "second close 1001"]);
    expect(host.state.sockets.map((t) => t.closes)).toEqual([
      [{ code: 4000, reason: "bye" }],
      [{ code: 1000, reason: "" }],
    ]);
    expect(() => second.close(1001)).toThrow(/1000 or 3000-4999/);
  });

  test("a URL of another scheme is refused at once without its query", () => {
    const platform = fakeHost(name).start();
    const exit = Effect.runSyncExit(
      platform
        .connectSocket("https://example.com/?token=s3cret")
        .pipe(Scope.provide(platform.scope)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect((Cause.squash(exit.cause) as Error).message).toBe(
        "[platform] a socket needs a ws:// or wss:// URL, not https://example.com",
      );
    }
  });
});

describe("motion", () => {
  const start = () => {
    const host = fakeHost("wechat");
    const seen: RawInputEvent[] = [];
    return {
      host,
      seen,
      layer: host.layer,
    };
  };
  /** A motion event rounded, without -0. */
  const rounded = (event: RawInputEvent | undefined) =>
    JSON.parse(
      JSON.stringify(event, (_, v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v)),
    );

  test("follows the picture when the phone is turned, and gives the angle since the last event", () => {
    const { host, seen, layer } = start();
    const { now } = host.state;
    const t0 = now();
    const at = (ms: number) => (host.state.now = () => t0 + ms * 1000);
    return runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        platform.input.onEvent((e) => e.type === "motion" && seen.push(e));
        const access = yield* Effect.forkChild(platform.input.startMotion());
        yield* Effect.yieldNow;
        at(0);
        // Upright in front of the player with the home button on the right: the left edge of the phone is down.
        host.fire("accelerometer", { x: -1, y: 0, z: 0 });
        host.fire("gyroscope", { x: 0, y: 0, z: 0 });
        expect(yield* Fiber.join(access)).toBe("granted");
        at(20);
        // Counterclockwise for the player, then the top of the picture away from the player.
        host.fire("gyroscope", { x: 0, y: 0, z: 2 });
        at(40);
        host.fire("gyroscope", { x: 0, y: 1, z: 0 });
        host.fire("turn", { value: "landscapeReverse" });
        host.fire("accelerometer", { x: 1, y: 0, z: 0 });
        at(60);
        host.fire("gyroscope", { x: 0, y: 0, z: 0 });
        const gravity = { x: 0, y: 1, z: 0 };
        expect(seen.slice(-3).map(rounded)).toEqual([
          { type: "motion", gravity, rotation: { x: 0, y: 0, z: -0.04 } },
          { type: "motion", gravity, rotation: { x: -0.02, y: 0, z: 0 } },
          { type: "motion", gravity, rotation: { x: 0, y: 0, z: 0 } },
        ]);
      }),
      layer,
    );
  });

  test("the sensors rest while the game is hidden, and the gap turns nothing", () => {
    const { host, seen, layer } = start();
    return runTest(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const ctx = yield* Layer.buildWithScope(layer, scope);
        const platform = Context.get(ctx, MiniGame);
        platform.input.onEvent((e) => e.type === "motion" && seen.push(e));
        const fiber = yield* Effect.forkChild(platform.input.startMotion());
        yield* Effect.yieldNow;
        const read = () => {
          host.fire("accelerometer", { x: 0, y: -1, z: 0 });
          host.fire("gyroscope", { x: 0, y: 0, z: 5 });
        };
        read();
        yield* Fiber.join(fiber);
        host.fire("hide");
        expect(host.state.running.size).toBe(0);
        read();
        const before = seen.length;
        const { now } = host.state;
        host.state.now = () => now() + 60_000_000;
        host.fire("show");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(host.state.running.size).toBe(2);
        read();
        expect(seen).toHaveLength(before + 1);
        expect(rounded(seen.at(-1)).rotation).toEqual({ x: 0, y: 0, z: 0 });
        platform.input.stopMotion();
        expect(host.state.running.size).toBe(0);
        yield* Scope.close(scope, Exit.void);
        expect(host.listenerCount()).toBe(0);
      }),
    );
  });

  test("without a gyroscope only gravity arrives", () => {
    const { host, seen, layer } = start();
    host.state.sensors.gyroscope = false;
    return runTest(
      Effect.gen(function* () {
        const platform = yield* MiniGame;
        platform.input.onEvent((e) => e.type === "motion" && seen.push(e));
        const access = yield* Effect.forkChild(platform.input.startMotion());
        yield* Effect.yieldNow;
        host.fire("accelerometer", { x: 0, y: 0, z: -1 });
        expect(yield* Fiber.join(access)).toBe("granted");
        expect(seen.map(rounded)).toEqual([{ type: "motion", gravity: { x: 0, y: 0, z: 1 } }]);
      }),
      layer,
    );
  });

  test("no consent starts no sensor; a later yes does", () => {
    const { host, layer } = start();
    return runTest(
      Effect.gen(function* () {
        const { input } = yield* MiniGame;
        expect(yield* input.startMotion({ consent: () => Effect.succeed(false) })).toBe("denied");
        expect(host.state.running.size).toBe(0);
        const again = yield* Effect.forkChild(
          input.startMotion({ consent: () => Effect.succeed(true) }),
        );
        yield* Effect.yieldNow;
        host.fire("accelerometer", { x: 0, y: 0, z: -1 });
        expect(yield* Fiber.join(again)).toBe("granted");
      }),
      layer,
    );
  });

  test("a host that throws rejects the start, and the next one works", () => {
    const { host, layer } = start();
    const { startAccelerometer } = host.api;
    host.api.startAccelerometer = () => {
      throw new Error("no such sensor");
    };
    return runTest(
      Effect.gen(function* () {
        const { input } = yield* MiniGame;
        const error = yield* Effect.flip(input.startMotion());
        expect(error.message).toContain("no such sensor");
        expect(host.state.running.size).toBe(0);
        host.api.startAccelerometer = startAccelerometer;
        const again = yield* Effect.forkChild(input.startMotion());
        yield* Effect.yieldNow;
        host.fire("accelerometer", { x: 0, y: 0, z: -1 });
        expect(yield* Fiber.join(again)).toBe("granted");
      }),
      layer,
    );
  });

  test("a sensor that the host refuses is denied, one that stays silent is unsupported", () => {
    const { host, layer } = start();
    host.state.sensors.accelerometer = false;
    return runTest(
      Effect.gen(function* () {
        const { input } = yield* MiniGame;
        expect(yield* input.startMotion()).toBe("denied");
        host.state.sensors.accelerometer = true;
        const silent = yield* Effect.forkChild(input.startMotion());
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* Fiber.join(silent)).toBe("unsupported");
        expect(host.state.running.size).toBe(0);
      }),
      layer,
    );
  });
});

describe("minigame input capability probing", () => {
  test("PC WeChat probes wx.getGamepads with string indices, sparse slots, and hot-plug events", () => {
    const host = fakeHost("wechat");
    host.state.device = { platform: "windows", system: "Windows 11" };
    host.state.gamepads = [
      null,
      {
        index: "0",
        id: "Xbox One",
        connected: true,
        axes: [0.5, 0],
        buttons: [{ pressed: true, value: 1 }],
      },
      undefined,
      { index: "1", id: "Unplugged", connected: false, axes: [], buttons: [] },
    ];
    const platform = host.start();
    const seen: InputCapabilities[] = [];
    const unsubscribe = platform.input.onCapabilitiesChange?.((caps) => seen.push(caps));

    expect(platform.input.getCapabilities?.()).toEqual({
      hasKeyboard: true,
      hasTouch: false,
      gamepadApiSupported: true,
      connectedGamepads: [{ index: 0, id: "Xbox One" }],
    });
    expect(SubscriptionRef.getUnsafe(platform.input.capabilities!)).toEqual({
      hasKeyboard: true,
      hasTouch: false,
      gamepadApiSupported: true,
      connectedGamepads: [{ index: 0, id: "Xbox One" }],
    });
    expect(platform.input.getGamepads()).toEqual([
      { index: 0, id: "Xbox One", axes: [0.5, 0], buttons: [{ pressed: true, value: 1 }] },
    ]);

    host.state.gamepads = [
      ...host.state.gamepads,
      { index: "2", id: "DualSense", connected: true, axes: [0, 0], buttons: [] },
    ];
    host.fire("gamepadConnected", {
      gamepad: { index: "2", id: "DualSense", connected: true },
    });
    expect(seen.at(-1)).toEqual({
      hasKeyboard: true,
      hasTouch: false,
      gamepadApiSupported: true,
      connectedGamepads: [
        { index: 0, id: "Xbox One" },
        { index: 2, id: "DualSense" },
      ],
    });

    host.state.gamepads = [host.state.gamepads[1]];
    host.fire("gamepadDisconnected", { gamepad: { index: "2", id: "DualSense" } });
    expect(platform.input.getCapabilities?.().connectedGamepads).toEqual([
      { index: 0, id: "Xbox One" },
    ]);

    unsubscribe?.();
    platform.closeScope();
    expect(host.listenerCount()).toBe(0);
  });

  test("mobile WeChat with missing or throwing getGamepads degrades silently and observes external keyboard", () => {
    const missingHost = fakeHost("wechat");
    missingHost.state.device = { platform: "ios", system: "iOS 17.5" };
    missingHost.api.getGamepads = undefined;
    const mobileA = missingHost.start();
    expect(mobileA.input.getCapabilities?.()).toEqual({
      hasKeyboard: false,
      hasTouch: true,
      gamepadApiSupported: false,
      connectedGamepads: [],
    });
    expect(mobileA.input.getGamepads()).toEqual([]);

    // Observing an external Bluetooth keyboard upgrades hasKeyboard dynamically.
    const updates: InputCapabilities[] = [];
    mobileA.input.onCapabilitiesChange?.((caps) => updates.push(caps));
    missingHost.fire("keydown", { code: "KeyW", key: "w" });
    expect(updates).toEqual([
      {
        hasKeyboard: true,
        hasTouch: true,
        gamepadApiSupported: false,
        connectedGamepads: [],
      },
    ]);

    const throwingHost = fakeHost("wechat");
    throwingHost.state.device = { platform: "android", system: "Android 15" };
    throwingHost.api.getGamepads = () => {
      throw new Error("wx.getGamepads:fail not supported");
    };
    const mobileB = throwingHost.start();
    expect(mobileB.input.getCapabilities?.()).toEqual({
      hasKeyboard: false,
      hasTouch: true,
      gamepadApiSupported: false,
      connectedGamepads: [],
    });
    expect(() => mobileB.input.getGamepads()).not.toThrow();
    expect(mobileB.input.getGamepads()).toEqual([]);
  });

  test("minigame falls back to globalThis.navigator.getGamepads safely when callable, and ignores SecurityError", () => {
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          getGamepads: () => [
            { index: 0, id: "Backbone One", connected: true, axes: [0, 0], buttons: [] },
          ],
        },
      });
      const host = fakeHost("douyin");
      host.api.getGamepads = undefined;
      const platform = host.start();
      expect(platform.input.getCapabilities?.()).toEqual({
        hasKeyboard: false,
        hasTouch: true,
        gamepadApiSupported: true,
        connectedGamepads: [{ index: 0, id: "Backbone One" }],
      });
      expect(platform.input.getGamepads()).toHaveLength(1);

      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          getGamepads: () => {
            throw new DOMException("Gamepad access blocked", "SecurityError");
          },
        },
      });
      const blockedHost = fakeHost("douyin");
      blockedHost.api.getGamepads = undefined;
      const blocked = blockedHost.start();
      expect(blocked.input.getCapabilities?.()).toEqual({
        hasKeyboard: false,
        hasTouch: true,
        gamepadApiSupported: false,
        connectedGamepads: [],
      });
      expect(blocked.input.getGamepads()).toEqual([]);
    } finally {
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
  });

  test("skips gamepad event hooks when unsupported and isolates throwing offGamepad* during teardown", () => {
    const unsupportedHost = fakeHost("wechat");
    let connectedSubscribeCalls = 0;
    Object.assign(unsupportedHost.api, {
      getGamepads: undefined,
      onGamepadConnected: () => {
        connectedSubscribeCalls++;
      },
    });
    const unsupported = unsupportedHost.start();
    expect(connectedSubscribeCalls).toBe(0);
    unsupported.closeScope();

    const brokenOffHost = fakeHost("wechat");
    brokenOffHost.state.device = { platform: "windows", system: "Windows 11" };
    Object.assign(brokenOffHost.api, {
      offGamepadConnected: () => {
        throw new Error("offGamepadConnected:fail");
      },
      offGamepadDisconnected: () => {
        throw new Error("offGamepadDisconnected:fail");
      },
    });
    const platform = brokenOffHost.start();
    const received: RawInputEvent[] = [];
    platform.input.onEvent((e) => received.push(e));
    expect(() => platform.closeScope()).not.toThrow();
    // Other listeners (keyboard, touch, show/hide) still cleaned up even though offGamepad* threw.
    brokenOffHost.fire("keydown", { code: "KeyW", key: "w" });
    expect(received).toEqual([]);
    expect(brokenOffHost.listenerCount()).toBe(2);
  });
});
