import { describe, expect, test } from "bun:test";
import { drainMicrotasks } from "bun:jsc";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { Platform, type InputCapabilities } from "./types";
import { webPlatform } from "./web";

function withMockBrowserDom<T>(
  config: {
    readonly maxTouchPoints?: number;
    readonly coarsePointer?: boolean;
    readonly fineAnyPointer?: boolean;
    readonly getGamepads?: () => readonly (Gamepad | null)[];
    readonly localStorage?: Pick<Storage, "length" | "key">;
  },
  run: (env: { readonly windowTarget: EventTarget }) => T,
): T {
  const keys = [
    "window",
    "document",
    "localStorage",
    "navigator",
    "matchMedia",
    "HTMLElement",
    "getComputedStyle",
    "ResizeObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  const setGlobal = (key: string, value: unknown) =>
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });

  const windowTarget = new EventTarget();
  const docTarget = new EventTarget();
  const container = {
    clientWidth: 1280,
    clientHeight: 720,
    appendChild: () => {},
    addEventListener: () => {},
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
    }),
  };
  const createElement = (tag: string) =>
    Object.assign(new EventTarget(), {
      tagName: tag.toUpperCase(),
      clientWidth: 1280,
      clientHeight: 720,
      style: { cssText: "", setProperty: () => {} },
      parentElement: container,
      appendChild: () => {},
      remove: () => {},
      captured: new Set<number>(),
      setPointerCapture(id: number) {
        this.captured.add(id);
      },
      hasPointerCapture(id: number) {
        return this.captured.has(id);
      },
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 1280,
        bottom: 720,
        width: 1280,
        height: 720,
      }),
    });

  const matchMedia = (query: string) => ({
    matches:
      query === "(pointer: coarse)"
        ? Boolean(config.coarsePointer)
        : query === "(any-pointer: fine)"
          ? Boolean(config.fineAnyPointer)
          : false,
    addEventListener: () => {},
  });
  setGlobal("matchMedia", matchMedia);
  if (config.localStorage) setGlobal("localStorage", config.localStorage);
  setGlobal("HTMLElement", class {});
  setGlobal(
    "window",
    Object.assign(windowTarget, {
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      matchMedia,
    }),
  );
  setGlobal(
    "document",
    Object.assign(docTarget, {
      hidden: false,
      body: { appendChild: () => {} },
      activeElement: null,
      fonts: { delete: () => {} },
      createElement,
    }),
  );
  setGlobal("navigator", {
    onLine: true,
    maxTouchPoints: config.maxTouchPoints ?? 0,
    languages: ["en-US"],
    ...(config.getGamepads !== undefined ? { getGamepads: config.getGamepads } : {}),
  });
  setGlobal("getComputedStyle", () => ({
    paddingTop: "0px",
    paddingRight: "0px",
    paddingBottom: "0px",
    paddingLeft: "0px",
  }));
  setGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  setGlobal("requestAnimationFrame", () => 1);
  setGlobal("cancelAnimationFrame", () => {});

  try {
    return run({ windowTarget });
  } finally {
    for (const key of keys) {
      const desc = saved.get(key);
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

function openWebPlatform(scope: Scope.Scope, inputEnabled?: () => boolean) {
  const layer = webPlatform({ container: document.createElement("div"), inputEnabled });
  return Context.get(Effect.runSync(Layer.buildWithScope(layer, scope)), Platform);
}

test("web storage snapshots all keys and reports enumeration failures", () => {
  const keys = ["", "save/p/ann/dir/0"];
  let blocked = false;
  const localStorage = {
    get length() {
      return keys.length;
    },
    key(index: number) {
      if (blocked) throw new Error("storage blocked");
      return keys[index] ?? null;
    },
  };
  withMockBrowserDom({ localStorage }, () => {
    const scope = Scope.makeUnsafe();
    try {
      const { storage } = openWebPlatform(scope);
      const snapshot = Effect.runSync(storage.listKeys!());
      keys.pop();
      expect(snapshot).toEqual(["", "save/p/ann/dir/0"]);
      expect(Effect.runSync(storage.listKeys!())).toEqual([""]);
      blocked = true;
      expect(Effect.runSync(Effect.flip(storage.listKeys!()))).toMatchObject({
        reason: "io",
        detail: expect.stringContaining("storage blocked"),
      });
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  });
});

describe("web platform input capabilities", () => {
  test("Ctrl shortcuts reach the game without triggering browser commands", () => {
    withMockBrowserDom({}, ({ windowTarget }) => {
      const scope = Scope.makeUnsafe();
      try {
        const host = openWebPlatform(scope);
        const seen: string[] = [];
        host.input.onEvent((event) => {
          if (event.type === "keydown") seen.push(event.code);
        });
        const press = (code: string, modifiers: Partial<KeyboardEvent> = {}) => {
          const event = Object.assign(new Event("keydown", { cancelable: true }), {
            code,
            ctrlKey: true,
            ...modifiers,
          });
          windowTarget.dispatchEvent(event);
          windowTarget.dispatchEvent(Object.assign(new Event("keyup"), { code }));
          return event.defaultPrevented;
        };
        const keys = ["KeyS", "KeyR", "KeyD", "KeyA", "KeyW", "Tab", "Digit0", "ArrowLeft"];
        for (const code of keys) expect(press(code)).toBe(true);
        expect(seen).toEqual(keys);
        expect(press("KeyI", { shiftKey: true })).toBe(false);
        expect(press("KeyR", { shiftKey: true })).toBe(false);
        expect(press("KeyW", { ctrlKey: false, metaKey: true })).toBe(false);
        expect(press("KeyS", { altKey: true })).toBe(false);
        expect(press("KeyL")).toBe(false);
        const input = Object.assign(new HTMLElement(), { tagName: "INPUT" });
        const event = Object.assign(new Event("keydown", { cancelable: true }), {
          code: "KeyC",
          ctrlKey: true,
        });
        Object.defineProperty(event, "target", { value: input });
        windowTarget.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
        expect(seen).not.toContain("KeyC");
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
    });
  });

  test("inactive views leave browser keys alone and still release keys they accepted", () => {
    withMockBrowserDom({}, ({ windowTarget }) => {
      const scope = Scope.makeUnsafe();
      let enabled = false;
      try {
        const { input } = openWebPlatform(scope, () => enabled);
        const seen: string[][] = [];
        input.onEvent((event) => {
          if (event.type === "keydown" || event.type === "keyup")
            seen.push([event.type, event.code]);
        });
        const key = (type: string, code: string, modifiers: Partial<KeyboardEvent> = {}) => {
          const event = Object.assign(new Event(type, { cancelable: true }), {
            code,
            ...modifiers,
          });
          windowTarget.dispatchEvent(event);
          return event.defaultPrevented;
        };
        expect(key("keydown", "KeyC", { ctrlKey: true })).toBe(false);
        expect(key("keydown", "Space")).toBe(false);
        enabled = true;
        key("keyup", "KeyC");
        expect(key("keydown", "Space", { repeat: true })).toBe(true);
        expect(seen).toEqual([]);
        expect(key("keydown", "Space")).toBe(true);
        expect(key("keydown", "Space", { repeat: true })).toBe(true);
        enabled = false;
        expect(key("keydown", "Space", { repeat: true })).toBe(false);
        key("keyup", "Space");
        key("keyup", "Space");
        enabled = true;
        key("keydown", "Space");
        expect(seen).toEqual([
          ["keydown", "Space"],
          ["keyup", "Space"],
          ["keydown", "Space"],
        ]);
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
    });
  });

  test("an inactive view neither locks the keyboard nor reads the gamepads", () => {
    let reads = 0;
    withMockBrowserDom(
      {
        getGamepads: () => {
          reads++;
          return [];
        },
      },
      ({ windowTarget }) => {
        const scope = Scope.makeUnsafe();
        let locked = false;
        let enabled = false;
        Object.assign(navigator, {
          keyboard: {
            lock: async () => {
              locked = true;
            },
            unlock: () => {
              locked = false;
            },
          },
        });
        try {
          const { input } = openWebPlatform(scope, () => enabled);
          Object.assign(document, { fullscreenElement: document.body });
          document.dispatchEvent(new Event("fullscreenchange"));
          windowTarget.dispatchEvent(new Event("gamepadconnected"));
          expect(input.getGamepads()).toEqual([]);
          expect(locked).toBe(false);
          expect(reads).toBe(0);
          enabled = true;
          document.dispatchEvent(new Event("fullscreenchange"));
          input.getGamepads();
          expect(locked).toBe(true);
          expect(reads).toBe(1);
          enabled = false;
          windowTarget.dispatchEvent(new Event("blur"));
          expect(locked).toBe(false);
          expect(input.getGamepads()).toEqual([]);
          expect(reads).toBe(1);
          enabled = true;
          windowTarget.dispatchEvent(new Event("focus"));
          expect(locked).toBe(true);
        } finally {
          Effect.runSync(Scope.close(scope, Exit.void));
        }
      },
    );
  });

  test("fullscreen keyboard lock releases on exit and platform disposal", () => {
    withMockBrowserDom({}, () => {
      const scope = Scope.makeUnsafe();
      const locks: string[][] = [];
      let releases = 0;
      Object.assign(navigator, {
        keyboard: {
          lock(keys: string[]) {
            locks.push(keys);
            return Promise.resolve();
          },
          unlock() {
            releases++;
          },
        },
      });
      const fullscreen = (element: Element | null) => {
        Object.assign(document, { fullscreenElement: element });
        document.dispatchEvent(new Event("fullscreenchange"));
      };
      try {
        openWebPlatform(scope);
        fullscreen(document.body);
        expect(locks[0]).toEqual([
          "KeyW",
          "KeyA",
          "KeyS",
          "KeyD",
          "KeyR",
          "KeyT",
          "KeyN",
          "KeyC",
          "ControlLeft",
          "ControlRight",
          "Tab",
          "Escape",
        ]);
        fullscreen(null);
        expect(releases).toBe(1);
        fullscreen(document.body);
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
      expect(releases).toBe(2);
      fullscreen(document.body);
      expect(locks).toHaveLength(2);
    });
  });

  test("a denied keyboard lock can be requested on focus without retiring a later lock", () => {
    withMockBrowserDom({}, ({ windowTarget }) => {
      const scope = Scope.makeUnsafe();
      const reject: Array<() => void> = [];
      let releases = 0;
      Object.assign(navigator, {
        keyboard: {
          lock: () => new Promise<void>((_, fail) => reject.push(fail)),
          unlock: () => releases++,
        },
      });
      const fullscreen = (element: Element | null) => {
        Object.assign(document, { fullscreenElement: element });
        document.dispatchEvent(new Event("fullscreenchange"));
      };
      try {
        openWebPlatform(scope);
        fullscreen(document.body);
        reject[0]!();
        drainMicrotasks();
        windowTarget.dispatchEvent(new Event("focus"));
        expect(reject).toHaveLength(2);
        fullscreen(null);
        fullscreen(document.body);
        reject[1]!();
        drainMicrotasks();
        windowTarget.dispatchEvent(new Event("focus"));
        expect(reject).toHaveLength(3);
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
      expect(releases).toBe(2);
    });
  });

  test("unload guards release independently and expire with the platform", () => {
    withMockBrowserDom({}, ({ windowTarget }) => {
      const scope = Scope.makeUnsafe();
      const unload = () => {
        const event = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent;
        Object.defineProperty(event, "returnValue", { writable: true, value: "initial" });
        windowTarget.dispatchEvent(event);
        return event;
      };
      try {
        const { lifecycle } = openWebPlatform(scope);
        expect(unload().defaultPrevented).toBe(false);
        const first = lifecycle.preventUnload();
        const second = lifecycle.preventUnload();
        first();
        first();
        const guarded = unload();
        expect(guarded.defaultPrevented).toBe(true);
        expect(guarded.returnValue).toBe("");
        second();
        expect(unload().defaultPrevented).toBe(false);
        lifecycle.preventUnload();
        expect(unload().defaultPrevented).toBe(true);
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
      expect(unload().defaultPrevented).toBe(false);
    });
  });

  test("rotation and tab visibility jointly suspend the game and release held input", () => {
    withMockBrowserDom({ coarsePointer: true }, ({ windowTarget }) => {
      const scope = Scope.makeUnsafe();
      const query = Object.assign(new EventTarget(), { matches: true });
      const setOrientation = (matches: boolean) => {
        query.matches = matches;
        query.dispatchEvent(new Event("change"));
      };
      const setHidden = (hidden: boolean) => {
        Object.assign(document, { hidden });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      const down = () =>
        windowTarget.dispatchEvent(Object.assign(new Event("keydown"), { code: "KeyW" }));
      const seen: string[] = [];
      try {
        const layer = webPlatform({
          container: document.createElement("div"),
          suspendWhen: query as MediaQueryList,
        });
        const host = Context.get(Effect.runSync(Layer.buildWithScope(layer, scope)), Platform);
        host.input.onEvent((e) => seen.push(e.type));
        host.lifecycle.onShow(() => seen.push("show"));
        host.lifecycle.onHide(() => seen.push("hide"));
        expect(host.lifecycle.hidden).toBe(true);
        down();
        setOrientation(false);
        down();
        setOrientation(true);
        setHidden(true);
        setOrientation(false);
        expect(host.lifecycle.hidden).toBe(true);
        expect(seen).toEqual(["show", "keydown", "blur", "hide"]);
        down();
        setHidden(false);
        down();
        expect(host.lifecycle.hidden).toBe(false);
        expect(seen).toEqual(["show", "keydown", "blur", "hide", "show", "keydown"]);
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
      setOrientation(true);
      expect(seen.at(-1)).toBe("keydown");
    });
  });

  test("reacts to gamepadconnected and gamepaddisconnected hot-plug events and keyboard observation on tablet", () => {
    let pads: (Gamepad | null)[] = [];
    withMockBrowserDom(
      {
        maxTouchPoints: 5,
        coarsePointer: true,
        fineAnyPointer: false,
        getGamepads: () => pads,
      },
      ({ windowTarget }) => {
        const scope = Scope.makeUnsafe();
        try {
          const ctx = Effect.runSync(
            Layer.buildWithScope(
              webPlatform({
                container: (
                  globalThis as unknown as { document: { createElement(t: string): HTMLElement } }
                ).document.createElement("div"),
              }),
              scope,
            ),
          );
          const platform = Context.get(ctx, Platform);
          const seen: InputCapabilities[] = [];
          const stop = platform.input.onCapabilitiesChange?.((caps) => seen.push(caps));

          expect(platform.input.touchPrimary).toBe(true);
          expect(platform.input.getCapabilities?.()).toEqual({
            hasKeyboard: false,
            hasTouch: true,
            gamepadApiSupported: true,
            connectedGamepads: [],
          });

          pads = [
            {
              index: 0,
              id: "DualSense",
              connected: true,
              axes: [0, 0],
              buttons: [],
            } as unknown as Gamepad,
          ];
          windowTarget.dispatchEvent(new Event("gamepadconnected"));

          windowTarget.dispatchEvent(
            Object.assign(new Event("keydown"), { code: "KeyW", key: "w" }),
          );

          pads = [];
          windowTarget.dispatchEvent(new Event("gamepaddisconnected"));

          expect(seen).toEqual([
            {
              hasKeyboard: false,
              hasTouch: true,
              gamepadApiSupported: true,
              connectedGamepads: [{ index: 0, id: "DualSense" }],
            },
            {
              hasKeyboard: true,
              hasTouch: true,
              gamepadApiSupported: true,
              connectedGamepads: [{ index: 0, id: "DualSense" }],
            },
            {
              hasKeyboard: true,
              hasTouch: true,
              gamepadApiSupported: true,
              connectedGamepads: [],
            },
          ]);
          stop?.();
        } finally {
          Effect.runSync(Scope.close(scope, Exit.void));
        }
      },
    );
  });

  test("degrades cleanly when navigator.getGamepads throws SecurityError", () => {
    withMockBrowserDom(
      {
        maxTouchPoints: 0,
        getGamepads: () => {
          throw new DOMException("blocked", "SecurityError");
        },
      },
      () => {
        const scope = Scope.makeUnsafe();
        try {
          const ctx = Effect.runSync(
            Layer.buildWithScope(
              webPlatform({
                container: (
                  globalThis as unknown as { document: { createElement(t: string): HTMLElement } }
                ).document.createElement("div"),
              }),
              scope,
            ),
          );
          const platform = Context.get(ctx, Platform);
          expect(platform.input.touchPrimary).toBe(false);
          expect(platform.input.getCapabilities?.()).toEqual({
            hasKeyboard: true,
            hasTouch: false,
            gamepadApiSupported: false,
            connectedGamepads: [],
          });
          expect(platform.input.getGamepads()).toEqual([]);
        } finally {
          Effect.runSync(Scope.close(scope, Exit.void));
        }
      },
    );
  });

  test("isolates capability snapshots from caller mutation, observes touch dynamically, and stops emitting after scope close", () => {
    let pads: (Gamepad | null)[] = [
      { index: 0, id: "Xbox", connected: true, axes: [0, 0], buttons: [] } as unknown as Gamepad,
    ];
    withMockBrowserDom(
      {
        maxTouchPoints: 0,
        getGamepads: () => pads,
      },
      ({ windowTarget }) => {
        const scope = Scope.makeUnsafe();
        const seen: InputCapabilities[] = [];
        let platformRef!: Context.Service.Shape<typeof Platform>;
        try {
          const ctx = Effect.runSync(
            Layer.buildWithScope(
              webPlatform({
                container: (
                  globalThis as unknown as {
                    document: { createElement(t: string): HTMLElement };
                  }
                ).document.createElement("div"),
              }),
              scope,
            ),
          );
          platformRef = Context.get(ctx, Platform);
          platformRef.input.onCapabilitiesChange?.((caps) => {
            // Mutate payload received by listener; internal tracker must stay isolated.
            (caps as { hasKeyboard: boolean }).hasKeyboard = false;
            (caps.connectedGamepads as { index: number; id: string }[]).push({
              index: 99,
              id: "Mutated",
            });
            seen.push(caps);
          });

          const snap = platformRef.input.getCapabilities!();
          (snap as { hasKeyboard: boolean }).hasKeyboard = false;
          (snap.connectedGamepads as { index: number; id: string }[])[0]!.id = "Corrupted";
          (snap.connectedGamepads as { index: number; id: string }[]).push({
            index: 77,
            id: "Fake",
          });

          expect(platformRef.input.getCapabilities!()).toEqual({
            hasKeyboard: true,
            hasTouch: false,
            gamepadApiSupported: true,
            connectedGamepads: [{ index: 0, id: "Xbox" }],
          });

          // Dynamic touch observation on a desktop-like browser upgrades hasTouch: false -> true.
          const canvas = platformRef.getCanvas() as unknown as EventTarget;
          canvas.dispatchEvent(
            Object.assign(new Event("pointerdown"), {
              pointerId: 1,
              pointerType: "touch",
              clientX: 20,
              clientY: 30,
              buttons: 1,
            }),
          );
          expect(platformRef.input.getCapabilities!().hasTouch).toBe(true);
          expect(seen).toHaveLength(1);
        } finally {
          Effect.runSync(Scope.close(scope, Exit.void));
        }

        // After scope close, further window events must not trigger capability listeners.
        pads = [];
        windowTarget.dispatchEvent(new Event("gamepaddisconnected"));
        windowTarget.dispatchEvent(Object.assign(new Event("keydown"), { code: "KeyA", key: "a" }));
        expect(seen).toHaveLength(1);
      },
    );
  });

  test("maps pointer coordinates and deltas cleanly when canvas is visually CSS-scaled below logical viewSize", () => {
    withMockBrowserDom({}, () => {
      const scope = Scope.makeUnsafe();
      try {
        const container = (
          globalThis as unknown as {
            document: { createElement(t: string): HTMLElement };
          }
        ).document.createElement("div");
        const containerChildren: unknown[] = [];
        const bodyChildren: unknown[] = [];
        const docObj = (
          globalThis as unknown as {
            document: {
              body: { appendChild: (el: unknown) => void };
              fullscreenElement?: Element | null;
              hasFocus?: () => boolean;
              createElement: (tag: string) => Record<string, unknown>;
            };
          }
        ).document;
        const origAppend = docObj.body.appendChild;
        docObj.body.appendChild = (el) => bodyChildren.push(el);
        docObj.fullscreenElement = null;
        docObj.hasFocus = () => true;
        const origCreate = docObj.createElement;
        docObj.createElement = (tag: string) => {
          const el = origCreate(tag) as Record<string, unknown>;
          el.setAttribute = () => {};
          el.focus = () => {};
          el.setSelectionRange = () => {};
          el.selectionStart = 0;
          el.selectionEnd = 0;
          return el;
        };
        (container as unknown as { appendChild: (el: unknown) => void }).appendChild = (el) =>
          containerChildren.push(el);

        const ctx = Effect.runSync(Layer.buildWithScope(webPlatform({ container }), scope));
        const platform = Context.get(ctx, Platform);
        const canvas = platform.getCanvas() as unknown as {
          clientWidth: number;
          clientHeight: number;
          getBoundingClientRect: () => DOMRectReadOnly;
        } & EventTarget;

        // Logical 1280x720 canvas scaled visually via CSS transform into 880x495 at (100, 120).
        canvas.clientWidth = 1280;
        canvas.clientHeight = 720;
        canvas.getBoundingClientRect = () =>
          ({
            left: 100,
            top: 120,
            right: 980,
            bottom: 615,
            width: 880,
            height: 495,
          }) as DOMRectReadOnly;

        const events: unknown[] = [];
        platform.input.onEvent((e) => events.push(e));

        // Hover, press in a black bar, then drag back in with the same pointer.
        for (const buttons of [0, 1, 2]) {
          canvas.dispatchEvent(
            Object.assign(new Event("pointermove"), {
              pointerId: 1,
              pointerType: "mouse",
              clientX: 540,
              clientY: 367.5,
              movementX: 0,
              movementY: 0,
              buttons,
            }),
          );
        }
        expect(events).toMatchObject([{ type: "pointermove", buttons: 0 }]);
        events.length = 0;

        canvas.dispatchEvent(
          Object.assign(new Event("pointerdown"), {
            pointerId: 1,
            pointerType: "mouse",
            clientX: 540, // center X: 100 + 880 / 2
            clientY: 367.5, // center Y: 120 + 495 / 2
            buttons: 1,
          }),
        );
        canvas.dispatchEvent(
          Object.assign(new Event("pointermove"), {
            pointerId: 1,
            pointerType: "mouse",
            clientX: 980, // bottom-right corner
            clientY: 615,
            movementX: 11,
            movementY: -9,
            buttons: 1,
          }),
        );

        expect(events[0]).toMatchObject({ type: "pointerdown", x: 640, y: 360 });
        expect(events[1]).toMatchObject({
          type: "pointermove",
          x: 1280,
          y: 720,
          dx: 16,
          dy: (-9 * 720) / 495,
        });

        // IME field must mount onto `document.body` (outside CSS-transformed `container`) with visually scaled fixed CSS box.
        const containerCountBeforeIme = containerChildren.length;
        const bodyCountBeforeIme = bodyChildren.length;
        const textSession = platform.textInput.open(
          { rect: { x: 640, y: 360, width: 160, height: 32 } },
          () => {},
        );
        expect(containerChildren.length).toBe(containerCountBeforeIme);
        expect(bodyChildren.length).toBe(bodyCountBeforeIme + 1);
        const imeField = bodyChildren[bodyChildren.length - 1] as { style: { cssText: string } };
        expect(imeField.style.cssText).toContain("left:540px;");
        expect(imeField.style.cssText).toContain("top:367.5px;");
        expect(imeField.style.cssText).toContain("width:110px;");
        expect(imeField.style.cssText).toContain("height:22px;");
        textSession.close();
        docObj.body.appendChild = origAppend;
        docObj.createElement = origCreate;
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
    });
  });
});

test("Web keeps binary traffic on one WSS connection until scope close", () => {
  withMockBrowserDom({}, () => {
    const scope = Scope.makeUnsafe();
    const sockets: Socket[] = [];
    class Socket {
      binaryType = "";
      onopen?: () => void;
      sent: ArrayBuffer[] = [];
      closed = false;
      constructor(readonly url: string) {
        sockets.push(this);
      }
      send(data: ArrayBuffer) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
      }
    }
    const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: Socket });
    try {
      const layer = webPlatform({ container: document.createElement("div") });
      const host = Context.get(Effect.runSync(Layer.buildWithScope(layer, scope)), Platform);
      const url = "wss://play.example.com/rooms/a/ws";
      const client = Effect.runSync(host.connectSocket(url).pipe(Scope.provide(scope)));
      const socket = sockets[0];
      expect(socket).toMatchObject({ url, binaryType: "arraybuffer" });
      socket?.onopen?.();
      client.send(new Uint8Array([1, 2]));
      client.send(new Uint8Array([3, 4]));
      expect(sockets).toHaveLength(1);
      expect(socket?.sent.map((bytes) => [...new Uint8Array(bytes)])).toEqual([
        [1, 2],
        [3, 4],
      ]);
    } finally {
      if (original) Object.defineProperty(globalThis, "WebSocket", original);
      else Reflect.deleteProperty(globalThis, "WebSocket");
      Effect.runSync(Scope.close(scope, Exit.void));
    }
    expect(sockets[0]?.closed).toBe(true);
  });
});
