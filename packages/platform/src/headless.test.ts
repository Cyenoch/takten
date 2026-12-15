import { describe, expect, test } from "bun:test";
import { buildApp, createApp, startLoop } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Effect } from "effect";

import { Headless, headlessPlatform, type HeadlessPlatform } from "./headless";
import { listenScoped } from "./retries";
import type { RawInputEvent } from "./types";

describe("headless platform", () => {
  test("advancing the clock drives the app loop, one display frame per call", () =>
    runTest(
      Effect.gen(function* () {
        const { clock } = yield* Headless;
        const app = yield* buildApp(createApp({ stepRate: 50 }));
        const stop = startLoop(app, clock);
        clock.advance(20);
        expect(app.stepIndex).toBe(1);
        clock.advance(40);
        expect(app.stepIndex).toBe(3);
        stop();
        clock.advance(100);
        expect(app.stepIndex).toBe(3);
      }),
      headlessPlatform(),
    ));

  test("what it cannot do fails with a message that names the fix", () =>
    runTest(
      Effect.gen(function* () {
        const platform = yield* Headless;
        expect(() => platform.getCanvas()).toThrow(/no canvas/);
        const error = yield* Effect.flip(platform.fetchText("level.json"));
        expect(error.message).toMatch(/"level.json".*readFile/);
      }),
      headlessPlatform(),
    ));

  test("hiding the app releases held input before onHide listeners run", () =>
    runTest(
      Effect.gen(function* () {
        const platform = yield* Headless;
        const seen: string[] = [];
        platform.input.onEvent((e) => seen.push(e.type));
        platform.lifecycle.onHide(() => seen.push("hide"));
        platform.hide();
        expect(seen).toEqual(["blur", "hide"]);
        expect(platform.lifecycle.hidden).toBe(true);
      }),
      headlessPlatform(),
    ));

  test("a test decides what the player allows, and lets the mouse go", () =>
    runTest(
      Effect.gen(function* () {
        const platform = yield* Headless;
        const { input } = platform;
        const seen: RawInputEvent[] = [];
        input.onEvent((e) => seen.push(e));
        input.access.motion = "denied";
        expect(yield* input.startMotion()).toBe("denied");
        expect(input.motionRunning).toBe(false);
        expect(yield* input.capturePointer()).toBe("granted");
        input.emit({ type: "capture", captured: false });
        expect(input.captured).toBe(false);
        yield* input.capturePointer();
        platform.hide();
        expect(seen.map((e) => (e.type === "capture" ? e.captured : e.type))).toEqual([
          true,
          false,
          true,
          "blur",
          false,
        ]);
      }),
      headlessPlatform(),
    ));

  test("tests type into the open text input and close it", () =>
    runTest(
      Effect.gen(function* () {
        const { textInput } = yield* Headless;
        expect(() => textInput.emit({ type: "value", value: "x" })).toThrow(
          /no text input is open/,
        );
        const seen: string[] = [];
        const session = textInput.open({ value: "a", multiline: true }, (e) => seen.push(e.type));
        expect(textInput.current).toEqual({ value: "a", multiline: true });
        textInput.emit({ type: "value", value: "ab" });
        textInput.emit({ type: "close", value: "ab" });
        expect(seen).toEqual(["value", "close"]);
        expect(session.value).toBe("ab");
        expect(textInput.current).toBeUndefined();
      }),
      headlessPlatform(),
    ));

  test("a test plays the far end of a scoped socket, and closing the scope closes it", () =>
    runTest(
      Effect.gen(function* () {
        const platform = yield* Headless;
        const seen: unknown[] = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* platform.connectSocket("ws://relay.test/room", {
              protocols: ["p"],
            });
            socket.onEvent((e) => seen.push(e.type === "message" ? e.data : e.type));
            const [peer] = platform.sockets;
            expect(peer?.protocols).toEqual(["p"]);
            peer?.accept("p");
            socket.send(new Uint8Array([1, 2, 3]).subarray(1));
            peer?.send("hello");
            socket.close(4000, "done");
            yield* Effect.promise(() => Promise.resolve());
            yield* Effect.promise(() => Promise.resolve());
            expect(seen).toEqual(["open", "hello", "close"]);
            expect(peer?.received).toEqual([new Uint8Array([2, 3])]);
            expect(peer?.closedBy).toEqual({ code: 4000, reason: "done" });
          }),
        );
      }),
      headlessPlatform(),
    ));

  test("closing a listenScoped scope or the platform layer scope removes listeners", () =>
    runTest(
      Effect.gen(function* () {
        let leaked!: HeadlessPlatform;
        const seen: string[] = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const platform = yield* Headless;
            leaked = platform;
            platform.lifecycle.onHide(() => seen.push("platform-hide"));
            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* listenScoped(platform.input.onEvent, (e) => seen.push(`scoped:${e.type}`));
                platform.input.emit({ type: "keydown", code: "KeyA" });
              }),
            );
            // Inner listenScoped unsubscribed; platform listener still alive.
            platform.input.emit({ type: "keydown", code: "KeyB" });
            platform.hide();
          }).pipe(Effect.provide(headlessPlatform())),
        );
        // Platform layer scope closed: further host events trigger no listeners.
        leaked.show();
        leaked.hide();
        expect(seen).toEqual(["scoped:keydown", "platform-hide"]);
      }),
    ));

  test("tracks live InputCapabilities from options, setGamepads, setCapabilities, and observed events", () =>
    runTest(
      Effect.gen(function* () {
        const { input } = yield* Headless;
        const changes: unknown[] = [];
        const stop = input.onCapabilitiesChange?.((caps) => changes.push(caps));
        expect(input.getCapabilities?.()).toEqual({
          hasKeyboard: false,
          hasTouch: true,
          gamepadApiSupported: true,
          connectedGamepads: [],
        });
        input.setGamepads([{ index: 0, id: "Xbox", axes: [0, 0], buttons: [] }]);
        input.emit({ type: "keydown", code: "KeyW" });
        input.setCapabilities({ gamepadApiSupported: false });
        expect(input.getGamepads()).toEqual([]);
        input.setCapabilities({ gamepadApiSupported: true });
        expect(input.getCapabilities?.().connectedGamepads).toEqual([{ index: 0, id: "Xbox" }]);
        expect(changes).toEqual([
          {
            hasKeyboard: false,
            hasTouch: true,
            gamepadApiSupported: true,
            connectedGamepads: [{ index: 0, id: "Xbox" }],
          },
          {
            hasKeyboard: true,
            hasTouch: true,
            gamepadApiSupported: true,
            connectedGamepads: [{ index: 0, id: "Xbox" }],
          },
          {
            hasKeyboard: true,
            hasTouch: true,
            gamepadApiSupported: false,
            connectedGamepads: [],
          },
          {
            hasKeyboard: true,
            hasTouch: true,
            gamepadApiSupported: true,
            connectedGamepads: [{ index: 0, id: "Xbox" }],
          },
        ]);
        stop?.();
      }),
      headlessPlatform({ inputCapabilities: { hasKeyboard: false, hasTouch: true } }),
    ));
});
