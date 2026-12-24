# `@takten/input`

Actions instead of keys: buttons, axes, vectors and gestures, sampled into the Arena before each step. Input is part of snapshots, and a replay needs nothing but these bytes.

```ts
const jumpButton = virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -72, y: -72 } });

export const actions = defineActions(
  {
    move: vector({
      left: ["KeyA"],
      right: ["KeyD"],
      up: ["KeyW"],
      down: ["KeyS"],
      gamepadStick: "left",
      joystick: floatingJoystick(),
    }),
    jump: button({ keys: ["Space"], gamepadButtons: [0], touch: jumpButton }),
    punch: button({ keys: ["KeyJ"], gamepadButtons: [2] }),
    quickSave: button({ keys: ["ControlLeft&KeyS"] }),
    nextWeapon: button({ keys: ["wheel:down", "KeyE"] }),
    pause: button({ keys: ["Escape"], gamepadButtons: [9], fixed: true }),
    gas: trigger({ keys: ["KeyG"], gamepadButtons: [7] }),
    zoom: pinch(),
    scrollMap: scroll(),
    dash: swipe(),
  },
  { combos: { fireball: { steps: ["move.down", "move.right", "punch"], within: 12 } } },
);

createApp().use(inputPlugin(actions, platform.input)); // with `@takten/ui`: `ui.input`

// In a system. Wrong names do not compile.
const input = readInput(app, actions);
input.vector("move", out);
if (grounded && input.buffered("jump", 6)) {
  input.consume("jump");
  // jump
}
if (input.combo("fireball")) cast();
for (let i = input.presses("nextWeapon"); i > 0; i--) nextWeapon();
speed += input.strength("gas") * acceleration;
mapY += input.delta("scrollMap").y;
if (input.pressed("zoom")) scale *= input.gesture("zoom").scale;
```

- All times are simulation steps, all distances canvas CSS px.
- A press that starts and ends between two steps is still `justPressed`, and moves an axis for one step.
- Lists of keys also take other controls and chords: `"pad:7"`, `"axis:2+"`, `"pointer:back"`, `"wheel:up"`, `"ShiftLeft&KeyE"`. A chord is its last key pressed while the others are held; that key then does nothing else.
- A notch of the wheel is a press that ends at once. Several can come within one step; `presses` counts them. Browsers do not say what a notch is, so an event of 40 px or more counts as at least one, and smaller ones add up to 100 px.
- `scroll` gives the same movement as a number, in px. A notch can be both, so bind one of them per situation. A step holds a movement of at most `max` px in any direction, by default `DELTA_MAX` = 1000 px, i.e. 60,000 px a second at 60 steps. Real flicks were not measured; raise it if one is cut off. More is cut off in its direction, at most one more step's worth comes in the next step, and `isValidInput` refuses blocks with more, so a modified client cannot scroll faster.
- A `trigger` is a button with a `strength` from 0 to 1. It is above 0 before the button counts as pressed, and 1 for keys and on-screen buttons. Dead zone and curve are those of `bindings.tune`.
- Presses of a combo may have others in between. Those that arrive within one step have no order and count in the order of the combo.
- A single tap is also recognized as the first one of a double tap, without waiting for the second.
- Pinch and rotate leave out the movement up to their threshold, so the view does not jump.
- A pinch on a trackpad is a `pinch` too, without a threshold. The trackpad does not say when it ends, so it ends 6 steps after the last change.

## Mouse look and motion

```ts
const actions = defineActions({
  aim: look({ gyro: 600 }), // px of the mouse, and 600 px for each radian the device turns
  roll: vector({ left: ["KeyA"], right: ["KeyD"], tilt: 0.4 }), // radians for a full push
});

platform.input.onEvent((e) => {
  if (e.type === "pointerdown" && e.pointerType === "mouse") void platform.input.capturePointer();
  if (e.type === "pointerup" && e.pointerType === "touch") void platform.input.startMotion();
});
```

- `delta("aim")` is what the mouse moved since the last step, captured or not. While it is captured, the pointer itself stands still.
- The platform captures the mouse and starts the sensors, because browsers only allow it inside certain events; it also says when the player pressed Esc. See `PlatformInput`.
- Tilt is measured from how the device was held at the first reading, or at `LiveInput.centerTilt()`: call it when a run starts. It follows with a short delay that takes out trembling. Dead zone, curve and inversion are those of the vector.
- Motion belongs to the player who has touch.
- Only tested with made-up events. No real sensor, captured mouse or trackpad was tried with these actions.

### Aiming at a place

With `defineActions(defs, { worldPointer: true })`, `input.pointer.world()` is the point in the world under the pointer, as the player saw it in the last frame, through the camera with its smoothing, look-ahead and shake. The topmost canvas view containing the pointer and assigned to that player (or shared) wins. The left and top edges are inclusive, the right and bottom exclusive. Outside all eligible views the stored point is (0, 0). This option requires a 2D view and keeps the compact v4 block layout.

For 3D games, opt into the signed v5 spatial pointer sample via `defineActions(defs, { worldPointer3D: true })` (or `{ worldPointer3D: { mode: "ray" } }`, +36 bytes/seat) or `{ worldPointer3D: { mode: "plane", plane: { point, normal } } }` (+16 bytes/seat). The sampler routes unquantized logical coordinates through `render.displayedViews` after UI input handling, excludes render-target textures, and writes a tagged sample (`absent`, `noView`, `outside`, `miss`, `ray`, or `point`) read via `input.pointer.worldPointer3D()`, `input.pointer.ray3D(out)`, or `input.pointer.point3D(out)`. Both `worldPointer` and `worldPointer3D` may be enabled together for hybrid scenes, with the winning view's kind selecting which payload is active. The point or ray is part of the recorded input block, so replays and remote machines need no camera. Leave both options out if nothing aims: the sample also changes when only the camera moves, and network games send every change.

Pointer and view are the newest ones when the step runs, which shows in three cases:

- If a frame runs no step, as on a fast display or during hit-stop, a click waits for the next step. When the camera cuts in between, the click aims through the new view.
- If a frame runs several steps to catch up, all of them use the view of the last frame. After a teleport in one of them, the rest have the new place of the player and the old view, so the aim can point the wrong way.
- Before the first frame of the camera, the point comes from the default view around (0, 0).

## Bindings

```ts
const bindings = playerBindings(app, actions);
const result = bindings.rebind("move.left", "key:KeyQ", { replace: "key:KeyA" });
if (result.status === "conflict") ask(result.slots); // again with onConflict: "swap" or "unbind"

bindings.tune("move", { deadzone: 0.15, exponent: 2, invertY: true });

const doc = bindings.save(); // JSON with only what differs from the definitions
const problems = bindings.load(doc); // what an older version had and this one does not, for the log
```

Slots are `jump`, `steer.negative`, `steer.positive`, `steer.axis`, `move.left` ... `move.stick`. Actions of different `context`s may share controls; one without a context clashes with all. The context only matters for conflicts: which actions a system reads is up to the game.

"Press a key" dialogs use `captureBinding(platform.input, done)` and call its `poll()` every frame. Give it the platform's input, because `ui.input` lacks the keys an open menu uses.

`bindingLabel("pad:0", { family: "playstation" })` is `"Cross"`. `app.get(LiveInput).activeDevice()` says what the player used last, with the gamepad family guessed from its name. With `inputPlugin(actions, ui.input)` what the player does in a menu counts too, so a phone starts a game with its touch controls. Key names are those of a US keyboard; `bindingLabel(binding, { names: await keyNames(platform.input) })` uses what is printed on the player's, where the host tells.

## Players

`defineActions(defs, { players: 2 })` and `readInput(app, actions, 1)`. Each player has bindings and devices of their own; by default player 0 has keyboard, mouse, touch and gamepad 0, and player `i` gamepad `i`. `LiveInput.assignDevices(1, ["pad:3"])` changes that.

All players start with the bindings of the definitions. `defaults` replaces some of them per player. A player whose defaults name keys or the mouse also has that device from the start, so two can share a keyboard:

```ts
defineActions(
  { jump: button({ keys: ["Space"] }) },
  { players: 2, defaults: [undefined, { jump: ["Enter"] }] },
);
```

`LiveInput.bindings(1)` rebinds, resets and saves against these defaults of the player.

For "press start to join", `joinPlayers` takes the devices from all players and gives each device to the first free player when its start button (or Enter) is pressed:

```ts
const join = joinPlayers(app, platform.input, 2, { onChange: (seats) => showSeats(seats) });
join.poll(); // every frame, also during the game
join.close(); // the game starts, nobody else can join
```

A seat stays taken while its gamepad is unplugged (`connected: false`, a reason to pause). When a gamepad with the same name appears and it can only be that one, it gets the seat back, whatever its number. If several could be the one, nothing is guessed: the seats have `mustPress`. Ask those players to press the join button, one after the other, beginning with the first. This also works after `close`.

`app.get(LiveInput).rumble(player, { strong: 0.6, weak: 0.2, duration: 0.08 })` shakes the gamepad the player used last. For touch it calls `vibrate`, if there is one:

```ts
inputPlugin(actions, platform.input, { vibrate: ({ strong }) => vibrateDevice(strong) });
app.onceEvent(
  Hurt,
  (ev) => ev.player,
  (ev) => live.rumble(ev.player, hurt),
); // a rollback does not repeat it
```

## Touch controls

Sticks and buttons are data on the actions. This package tests which finger is on them; a UI draws them from `LiveInput.virtualControls`, `joystick(def)` and `virtualButton(def)`. A finger on one is neither the pointer nor part of a gesture.

Anchors are corners, edges or the centre of the safe area. A button or fixed stick never leaves it, and moves aside for the menu button of a mini game. `LiveInput` gives the final position in canvas px: do not add insets again. Recordings hold the actions, not the positions, so they fit any screen. The `region` of a floating stick is a part of the whole canvas.

Players can change them. Only what differs from the definitions is kept, in the same document as the bindings:

```ts
live.moveControl("jump", x, y); // while it is dragged on a settings page
bindings.setTouchLayout("jump", { scale: 1.25, opacity: 0.6 });
bindings.reset("touch"); // "bindings" for the rest, nothing for both
```

- `virtualButton({ ..., size: { width: 160, height: 44 }, radius: 22 })` is a rectangle with round corners instead of a circle.
- `virtualButton({ ..., slide: true })` is also pressed by a finger that slides there from another button, which is released in the same step.
- `tap({ on: stick })` and `swipe({ on: stick })` are taps and flicks on a stick. Without `on`, gestures only see fingers that are on no control.

## Debugging

`monitorInput(app, actions, { player: 0 })` keeps the last device events and, per action, its value, the bindings that move it and the last 60 steps. `text()` is all of it as lines for an overlay, with the last 8 events; `stop()` ends it. `inputDebug(actions)` from `@takten/input/debug` shows the same in the overlay of `@takten/debug`.

## Previewing between fixed steps

After UI routing and `input.poll`, read `app.get(LiveInput).preview(actions, player)` from a frame callback. The reader borrows one scratch block until the next preview of that seat. It includes mapped levels, presses, analog strengths, vectors, deltas and release gestures. Copy any values needed later. Repeated reads leave the next fixed sample and its history intact.

Keep `readInput(app, actions, player)` in the fixed input phase. The predicted stepper uses `deferUntil(step)` to hold earlier intent for catch-up and let the eligible step consume new transitions. Use `cancellationGeneration(player)` to cancel pending feedback after blur, pointer cancellation, device reassignment or gamepad disconnection and reconnection. Suppress actions until buttons and sticks return to neutral. Exclusive callers of `samplePlayer` must suspend the normal sampling hook and restore it on exit.

## Bytes, replays and netcode

The v4 planar and optional v5 spatial pointer blocks are local recording formats. For a predicted world, convert the routed point or ray to game intent and submit the independent protocol 5 command layout.

The layout is in [src/layout.ts](src/layout.ts): one self-contained block per player. Record `inputResource(actions)` with `@takten/replay`. When presses happened, for buffers and combos, is computed from the bytes inside the step and also lives in the Arena.

| For netcode                                   |                                                |
| --------------------------------------------- | ---------------------------------------------- |
| `LiveInput.samplePlayer(player, step, block)` | Samples a local player into a block of yours   |
| `playerInput(app, actions, player)`           | The Arena block of a player, for writing       |
| `holdInput(actions, block, out)`              | The next block if the player changes nothing   |
| `isValidInput(actions, block)`                | Whether sampling could have produced the block |

## Measured

16 actions with a combo, in Node 26 on an Apple M5 Pro, whole steps of an App that has nothing else. A phone was not measured.

| Players | Fingers moving | Median   | p99      | Allocated a step |
| ------- | -------------- | -------- | -------- | ---------------- |
| 1       | 0              | 0.003 ms | 0.031 ms | 6 KB             |
| 1       | 10             | 0.007 ms | 0.075 ms | 15 KB            |
| 4       | 0              | 0.011 ms | 0.051 ms | 18 KB            |
| 4       | 10             | 0.014 ms | 0.048 ms | 28 KB            |

Known gap: the budget asks for no allocations in a step, and sampling still makes 6 to 28 KB. It is left until a phone shows whether it matters. With ten fingers, the events of the benchmark itself are in these numbers. `bench/sample.bench.ts` says how to run it. A tap is `justPressed` in the first step after its event.
