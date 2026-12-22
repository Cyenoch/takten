# `@takten/platform`

What the engine needs from the app it runs in: canvas, clock, input, storage, files, audio output, text input, sockets and lifecycle. One interface, four hosts.

```ts
// Layer<Platform> for webPlatform({ container }), wechatPlatform(), douyinPlatform(), headlessPlatform():
const platform = yield * Platform;
const gl = platform.createWebGL2({ stencil: true });
yield * listenScoped(platform.lifecycle.onHide, save);
```

`headlessPlatform` is for tests and servers: the test moves the clock, presses keys, refuses the sensors, hides the game and takes away memory.

Sharing, ads, payment and the like are in [`@takten/platform-services`](../features/platform-services/README.md), sound in [`@takten/audio`](../features/audio/README.md).

Browser tools can import `createFetchHttpSend` from `@takten/platform/http` to use the same GET, POST, PUT and DELETE transport without starting a game. It accepts a diagnostic label, an optional fetch implementation and optional fetch `mode` and `redirect` settings. Interrupting the Effect aborts the underlying request. Games normally use the configured `Platform.httpSend` service.

## What each host has

|                        | Web                                  | WeChat                                             | Douyin                                         |
| ---------------------- | ------------------------------------ | -------------------------------------------------- | ---------------------------------------------- |
| Touch                  | Yes                                  | Yes                                                | Yes                                            |
| Mouse                  | 5 buttons, wheel                     | On a PC: 3 buttons, wheel                          | No: arrives as touch                           |
| Keyboard               | Yes                                  | Where the client sends keys                        | Where the client sends keys                    |
| `getKeyNames`          | Chromium; elsewhere empty            | Empty                                              | Empty                                          |
| `capturePointer`       | Yes, not on iOS                      | On a PC                                            | No                                             |
| `startMotion`          | Phones, on https                     | Phones                                             | Gravity only, 5 times a second                 |
| Pinch on a trackpad    | `zoom`                               | No: arrives as `wheel`                             | No                                             |
| Gamepad                | Yes                                  | Where the client has it                            | Where the client has it                        |
| Gamepad rumble         | Where browser and pad can            | Only if its gamepads have an actuator              | Only if its gamepads have one                  |
| `onHide`, `onShow`     | Tab hidden and shown                 | Background; on a PC also minimize                  | Background                                     |
| `onMemoryPressure`     | Never: browsers do not tell          | Android: `low` or `critical`; iOS: `critical`      | Like WeChat, if the client sends it            |
| `languages`            | The browser's list                   | WeChat's own setting                               | Douyin's own setting, if it tells (unverified) |
| `getDeviceTier`        | `unknown`                            | iOS and Android                                    | `unknown`                                      |
| `setFrameRate`         | Skips display frames                 | Set in the host                                    | Set in the host                                |
| `createWebGL2` refuses | No WebGL2                            | No WebGL2; iOS below 15.5 in high performance mode | No WebGL2                                      |
| `webGPU`               | Where the browser has it, https only | Missing                                            | Missing                                        |
| `loadFont`             | What the browser reads, with axes    | TTF, no axes                                       | TTF, no axes                                   |
| `loadWasm`             | Any                                  | From the package                                   | From the package, brotli, no SIMD              |
| `loadSubpackage`       | Nothing to load                      | Yes, tried again for a minute                      | Yes, tried again for a minute                  |
| `onOnline`             | The browser's `online`               | The network changed and is not `none`              | The same                                       |
| `fileStore`            | Missing: browsers have a cache       | Yes, in `USER_DATA_PATH`                           | Yes, in `ttfile://user` (unverified)           |
| `viewport.occluded`    | Empty                                | The menu button                                    | The menu button                                |

A missing call of the host is left out without an error, unless the game cannot run without it.

Mouse capture and motion can be refused, so both answer `granted`, `denied` or `unsupported`:

```ts
platform.input.onEvent((e) => {
  if (e.type === "pointerup")
    app.fork(Effect.tap(platform.input.startMotion({ consent }), showAnswer));
  if (e.type === "motion") tilt(e.gravity.x);
});
```

`consent` is for mini games, where the player has to agree to the privacy policy first; get the answer from `Privacy.ensure` of `@takten/platform-services`. Browsers ask by themselves. The sensors run from `startMotion` to `stopMotion` and rest while the game is hidden. Actions, dead zones and smoothing are in [`@takten/input`](../input).

On `onMemoryPressure`, `memoryPlugin(platform.lifecycle)` of `@takten/assets` frees images and sounds that nothing uses. Games started by the build have it already.

`fetchText`, `fetchBytes`, `loadImage` and the web's `loadFont` try once. They fail with a `DownloadError` (`Schema.TaggedError`) if the network or the server is at fault, and its `passing` says whether trying again can help; any other error (`PlatformError`, `FontError`, `WasmError`) means that the file itself is wrong. `retryDownload(effect, { signals: platform })` does the trying again for assets, subpackages and music on the web, pausing while `platform.hidden` is true and waking early on `platform.online`.

For a device of tier `unknown`, start with the middle quality and measure the first seconds. `setFrameRate` changes only what is drawn; the simulation makes the same steps.

When graphics cannot start, `createWebGL2` throws a `WebGL2Error`. Its `problem` says what helps: `system` (update the system), `app` (update the host app) or `device` (nothing). Games that the build starts then tell the player with their [start screen](../tools/cli/README.md#start-screen).

## Versions

| Needs                                       | WeChat                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| To start at all (`getWindowInfo`)           | Base library 2.25.3                                                     |
| WebGL2 on iOS                               | iOS 15.5 in high performance mode; iOS 14 in high performance+          |
| High performance+                           | WeChat 8.0.45, on iOS 14 WeChat 8.0.49; older ones use high performance |
| Decoded sounds, otherwise they are streamed | Base library 2.19.0                                                     |
| Keyboard                                    | Base library 2.10.1                                                     |
| `getDeviceTier`                             | Base library 3.4.5                                                      |
| Gamepads                                    | Base library 3.6.4                                                      |
| Motion                                      | Base library 2.3.0 with a gyroscope, 2.1.0 without                      |
| `capturePointer`                            | Base library 3.2.0, on Windows and Mac                                  |
| Minimize on a PC                            | Base library 3.8.8; before that the game does not notice                |

From the official typings and guides, read in 2026. Set the minimum base library in the console. Browsers need WebGL2.

Douyin: unverified. Its typings list no versions, and its pages could not be read.

## Not verified

The web platform was tried in headless Chrome: wheel, pinch, mouse buttons and capture, key names, motion with emulated sensors, WebGL2 and `setFrameRate`. Not tried: Safari, Firefox, a real mouse, trackpad or phone, Esc while the mouse is captured, and rumble.

**Nothing has run on a WeChat or Douyin client.** The tests use hosts that behave as documented. These points are guesses, because the documentation does not say:

- The left mouse button on PC WeChat arrives only as a touch. If it also came as a mouse event, it is ignored.
- Wheel steps on PC WeChat are CSS px.
- The accelerometer gives the direction of gravity in g and the gyroscope radians per second, both in the axes of the upright phone. Published measurements on WeChat show the first; they do not say on which phone.
- A game that starts with the home button on the left gets an orientation event. Without it, motion is upside down until the phone is turned.
- While PC WeChat has captured the mouse, `onMouseMove` reports the movement, also with the left button held.
- Minimizing sends `minimize`, and every other window state means that the game is visible again.
- A memory warning without a level is `critical`.
- A subpackage that failed can be loaded again in the same session, and a failure always means the network.
- Whether high performance+ works with this engine. It is off unless `targets.<host>.highPerformancePlus` is set.
- Everything about Douyin that its typings do not contain: unverified.

## Checks on real devices

Build with `takten build --target wechat`, open `dist/wechat` in the host's developer tools with an appid of your own, and scan its preview code. Write down device, system, host version and base library for every run. Where a check fails, the section above says which guess was wrong.

**iPhone and Android phone, each host**

1. Start the game. The picture is right, nothing lies under the notch or the menu button.
2. Play with two fingers, then pull down the notification centre while holding one. Back in the game nothing is still pressed.
3. Start music and a looping sound. Go to the home screen for 10 seconds and come back: both are silent while away and play again. Repeat during a phone call.
4. Change something that is saved, go to the home screen, end the host app, start the game: the change is there.
5. Turn the phone by 180 degrees. Buttons still keep clear of the notch.
6. Open a text field, type Chinese, confirm, and open the next field at once. The second one starts with its own text.
7. Android: start other large apps in between until a memory warning arrives. The game goes on, and sounds still play.
8. Log `getDeviceTier()` on a fast and a slow phone.
9. Call `setFrameRate(30)` in a menu: the host's performance panel shows 30, and a timer in the game runs at the same speed.

**Motion: an iPhone and an Android phone, each host, and a browser with https**

1. Start motion from a button and refuse. The answer is `denied`, and the game goes on. Allow it the next time: `granted`.
2. Hold the phone upright in the way the game is played: `gravity` is about `(0, 1, 0)`. Flat on a table it is `(0, 0, 1)`. Right edge down: `x` is positive.
3. Turn the phone by 180 degrees until the picture follows. The numbers are the same as before.
4. Turn it clockwise by a quarter, like a steering wheel: the sum of `rotation.z` is about 1.57.
5. Go to the home screen for 10 seconds and turn the phone meanwhile. Nothing jumps when you are back.

**High performance+ on an iPhone**

1. Build twice, with `highPerformancePlus` on and off. `platform.iosPerformanceMode` must be `"high-plus"` and `"high"`.
2. Play the same scene for 5 minutes with each, after the phone has cooled down. Note the frame time, the memory of the performance panel, and how warm the phone is at the end.
3. Look for a garbled first screen (textures in RGB instead of RGBA) and for late touches.
4. Turn it on for players only if it is better in both and nothing is garbled.

**iPhone below iOS 15.5**

With high performance+ off the game shows the text `oldSystem` of its [start screen](../tools/cli/README.md#start-screen) and not a black screen.

**WeChat on Windows and on a Mac**

1. Click, drag, right-click and middle-click. Each click counts once; a drag keeps going outside the window.
2. Turn the wheel over a list and over the game. One notch moves the list about as far as in other programs. Repeat with a trackpad, slowly: it moves without jumps.
3. Call `capturePointer` on a click: the cursor is gone, and moving the mouse gives `dx` and `dy`, also while a button is held. Esc brings the cursor back and sends `capture` with `false`.
4. Minimize while music plays: it stops, and comes back with the window. End WeChat while the game is minimized: progress from before is saved.
5. Maximize and restore the window: the picture fits, and the game does not think it was hidden.
6. Play with keyboard and mouse together, switch to another window while holding a key: it is released.

**Browser**

1. Safari on iOS and macOS, Chrome on Android: checks 1 to 6 above.
2. Firefox: the wheel over a list on a page that can scroll. The list moves, the page does not.
3. A mouse with side buttons: they reach the game, and the browser does not go back.
4. Capture the mouse and press Esc: the cursor is back, and `capture` with `false` arrives.
5. A trackpad: a pinch zooms the game and not the page, in Chrome, Firefox and Safari. Ctrl and a mouse wheel stay `wheel`.
6. A keyboard that is not QWERTY: `getKeyNames()` has the printed letters in Chrome.
7. A gamepad: `input.rumble(0, { strong: 1, weak: 1, duration: 0.2 })`.
