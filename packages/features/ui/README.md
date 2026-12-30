# @takten/ui

Interfaces made of plain functions, drawn on the game's canvas: signals, Flexbox and Grid, themes, transitions, and focus that works with mouse, touch, keyboard and gamepad, for each seat. The controls built on it (buttons, sliders, dialogs, tooltips, ...) are in [`@takten/ui-kit`](../ui-kit/README.md).

```ts
import { button, defineActions, inputPlugin } from "@takten/input";
import { pixiUi } from "@takten/render-pixi";
import { poll, Row, signal, Spacer, Text, UiApi, uiKey, uiPlugin } from "@takten/ui";
import { Button, Modal, ProgressBar } from "@takten/ui-kit";

const actions = defineActions({ jump: button({ keys: ["Space", uiKey("jump")] }) });
const ui = uiPlugin({ platform, scale: (v) => Math.max(1, v.height / 720) });

const app =
  yield *
  buildApp(
    createApp()
      // transform, assets, sprite, pixiRender, textPlugin, pixiText ...
      .use(ui)
      .use(pixiUi())
      .use(inputPlugin(actions, ui.input)), // not platform.input
  );

const paused = signal(false);

function Hud() {
  const hp = poll(() => app.world.resource(Player).hp / 100);
  return Row({ padding: "md", gap: "md", align: "start" }, [
    ProgressBar({ value: hp, width: 200, trail: true }),
    Text(() => `${Math.round(hp() * 100)}%`, { tabularNumbers: true }),
    Spacer(),
    Button({ onPress: () => paused.set(true) }, "Pause"),
    Button({ action: "jump", size: "lg", radius: "full" }, "Jump"),
  ]);
}

const view = app.get(UiApi);
const resume = () => paused.set(false);
view.mount(Hud);
view.mount(() =>
  Modal({ open: paused, onClose: resume }, () =>
    Button({ variant: "primary", autoFocus: true, onPress: resume }, "Continue"),
  ),
);
```

Use `mountHot(ui, id, View, props?, options?)` and `hotSignal` from `@takten/ui/hmr` for development hot reload. The fourth argument always supplies view props, even if they include `exit` or `safeArea`. To pass only mount options, call `mountHot(ui, id, View, undefined, { safeArea: false, exit: false })`. In development, `@takten/build` derives the module path and export name from `View`. Release builds lower the call directly to `ui.mount`.

## How it works

**A function returns its box.** `Row(props, children)` makes a `UiNode` and returns it, so code that needs a box keeps it in a variable; there are no refs. Children are a box, text, a number, nothing, a function, or an array of these. Widgets with a label take it as the second argument, `Text` takes its text first.

**A component runs once.** Only functions inside it run again: `Text(() => hp())`, `Box({ width: () => hp() * 200 })`. A function child or prop follows every signal it reads. There is nothing to compare and nothing to memoize. A signal is such a function already: `Box({ width: hp })` follows `hp`, `Box({ width: () => hp() * 2 })` follows what is made of it, and `Box({ width: hp() })` reads it once and keeps that value. Effects, timers and subscriptions end with the component (`onCleanup`).

**Content that may not exist yet is a function**, and so is content that needs something from around it: `Show`, `Switch`, `For`, `Modal`, `Popover`, `Tabs`, `FocusScope`, `RadioGroup`, `DragArea`, `Provide`, `ThemeProvider`. Nothing in it is made before it is needed.

**Values that are not signals** (components, resources) are read once per frame with `poll(() => ...)`. Lists and records from the World use `pollStore(() => readBag(world), { key: "id" })`: it merges what it read into a store, so only the parts that changed wake their bindings, and `For` keeps the rows of items with the same key.

**Lists and conditions:**

```ts
Show(open, () => Panel());
Switch(page, { home: () => Home(), shop: () => Shop() });
For(items, (item) => Text(() => item().name), { by: (item) => item.id });
```

Rows of `For` keep their boxes, state and running transitions when the list is reordered; pass `by` if items are replaced by copies. `array.map` is fine for lists that never change. `() => (open() ? a : b)` works too: boxes made inside the function are made again each time, boxes made outside of it are kept.

**Layout** is CSS Flexbox and Grid, always `border-box`. A change lays out the boxes it can affect and no others; `ui.lastPlacements` says how many. Every container is a `Box` with other defaults:

|                         |                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------- |
| `Box`, `Column`         | children from top to bottom                                                             |
| `Row`                   | side by side, vertically centred                                                        |
| `Grid`                  | `columns: ["1fr", minmax(120, "2fr"), "auto"]`, or `columns: 3`; `gridColumn: "span 2"` |
| `Stack`                 | on top of each other                                                                    |
| `Scroll`, `VirtualList` | a window onto more; the second one only builds the rows in view                         |

Every style key is a prop, and `style`, `hoverStyle`, `pressStyle`, `focusStyle` and `disabledStyle` take whole styles.

### Rehearse host geometry and localized text

Use the TSX Preview resolution menu for desktop, narrow phone (390×844) and rotated phone (844×390) profiles. Both phone profiles model a 3× display with a reserved menu capsule. Safe Area toggles both insets and capsule. The state factory can read `ctx.viewport`, `ctx.textScale` and `ctx.locale`. Text scale uses `ui.zoom` to scale the UI and its hit areas together. For projects with I18n, switch languages or choose `en-XA` for longer labels.

The findings menu and `ui.inspect()` report `text-overflow`, `outside-safe-area`, `host-overlap` and `clipped-target` on the affected control. Check `debugSource` for file, line and column or use `focusId` and `sourceId`. `font-unavailable` means the requested face has yet to load or failed. `missing-glyph` identifies the character that required a fallback from a bitmap font. For outline fonts the host chooses from the CSS family list. The media fonts plugin checks declared files for coverage. Verify final system glyphs in a host capture. Recheck the same action after rotation, a suspended press and a switch to keyboard navigation.

**Themes** are tokens for colours, spacing, radii, font sizes, shadows, motion and control heights: `darkTheme`, `lightTheme`, `createTheme(base, overrides)`. `ui.theme.set(...)` changes all of it at once, `ThemeProvider` a part. Text in both themes has at least 4.5:1 contrast, which a test checks. A colour token can carry an opacity: `accent/40`.

## Motion

`transition: "fast"` animates every drawn property of a box when its style changes, with `layout: true` also its place. Whatever is added later fades in and whatever is removed fades out, unless `enter` / `exit` say how, or `false`. A removed box stays until its exit is over.

For a scene that must disappear before the next one starts, use `const unmount = ui.mount(Hud, { exit: false })`. Calling `unmount()` immediately removes the whole view, including overlays and children already fading out. Local transitions still run while the view is mounted.

**Signals say where to go, motion gets there.** A running animation writes what is drawn on every frame without touching a signal, the style or the layout; a signal only starts, retargets or stops it. Something that moves every frame belongs in `animate`, a `transition` or `Follow`, not in a binding that changes every frame.

Everything else starts from the box that a function returned:

```ts
const panel = Column({ padding: "md" }, [title, ...cards]);

panel.animate({ y: [40, 0], scale: 1.1 }, "bouncy"); // [from, to], or just where to
panel.animate({ scale: undefined }); // back to what the style says
animate(cards, { opacity: [0, 1], x: [-20, 0] }, { bounce: 0.2, stagger: 0.04 });
const pulse = badge.animate({ scale: 1.1 }, { ease: "sineInOut", loop: "alternate" });

const intro = timeline([
  [panel, { opacity: [0, 1] }, "fast"],
  [cards, { scale: [0, 1] }, { bounce: 0.4, stagger: 0.05, at: "-0.1" }],
  [() => chime.play(), { at: "with" }],
]);
Button({ onPress: () => intro.finish({ silent: true }) }, "Skip");
```

- **Timing** is a token (`fast`, `normal`, `slow`, `spring`, `bouncy`), a curve of `@takten/tween` (`duration`, `ease`) or a spring (`duration`, `bounce` from 0 to below 1). A spring whose target changes goes on from where it is, with the speed it has. Curves start again from where the box is.
- **`fps: 12`** holds each pose for a hand-drawn look, and shows the first one at once. It can be in a motion token, for a whole theme.
- **Cost.** `animate` only takes properties that do not change the layout: position, scale, rotation, opacity, `reveal` (the part of a box that is drawn, from one side), colours, radius, outline. Text at rest is drawn at the size it has on the screen, so it is sharp at any scale.
- **Effects:** `pop`, `shake`, `flash`, `typewriter(text)`, and `animated(coins)`, a number that counts up to another one. `pop`, `shake` and `flash` go on top of whatever else the box is doing.
- **Fingers:** `pressStyle: { scale: themeScale, transition: pressTiming }` animates the press. The box's normal `transition` controls release. Use `pan(box, { axis: "x", bounds, settle })` for things to swipe, pull and throw.
- **Screens:** `Screens(page, { map: MapScreen, shop: ShopScreen }, { change: (from, to) => slide("left") })`, with `fade`, `slide`, `zoom` or a function of your own.
- **Shared elements:** boxes with the same `sharedId` on two screens, or in a list and the dialog it opens, are one thing to the player. The new one starts from where the old one was, and flies above both screens.
- **Lists:** `stagger` on the parent lets children with an `enter` appear one after another.

Interface time is real time: menus animate while the game is paused, and nothing here touches the World.

Create an entry guard inside the screen component with `createInputGuard(seconds)`, then spread `guardedPress(guard, confirm)` onto its pressable controls. A press started before the guard opens stays blocked through release. For shared feedback, `createRejector({ x, duration, cooldown }, onReject)` returns a function that shakes a target node and plays the companion callback at most once per cooldown across those targets.

The entry guard blocks activation and its sound. `onPressStart`, `onPressEnd`, and `onLongPress` still run for a blocked press. `onPressStart` receives the original guard result as a boolean for held actions. Focus shortcuts bypass node press handlers, so check `guard.isOpen()` in the shortcut callback. With the platform's reduced-motion preference enabled, `createRejector` runs its callback without a shake.

`timeline.finish()` completes the visual tracks and runs pending callback cues. Pass `{ silent: true }` to complete the visual tracks while skipping those cues.

## The game and the interface

The tree is plain objects outside of the World, so `world.snapshot()` / `world.restore()` do not serialize `UiNode`s implicitly:

- **ECS-derived UI state** (`poll`, `pollStore`, `Follow`, `Offscreen`, `onceEvent` with `FloatingNumbers`) automatically recomputes from restored ECS components and signals.
- **Explicit UI snapshot contract** (`ui.snapshot()`, `ui.restore(snap)`, `ui.registerSnapshotAdapter(key, { capture, restore })`) captures and restores UI-only state for time-travel scrubbing: deterministic `Scroll` offsets (keyed by `focusId`, `label`, or traversal slot), primary and per-seat `focusId` + focus-visible modality, and any widget/overlay/tab state registered via `registerSnapshotAdapter` (auto-unregistered on reactive scope cleanup). `ui.restore(snap)` restores registered adapters first, settles newly mounted trees, and applies scroll offsets before focus. It checks missing targets once more after the next frame places its followers.

There are two ways to act:

- `onPress` for everything outside the simulation: menus, settings, pausing.
- `action="jump"` for everything inside it. The button holds the virtual key `uiKey("jump")`, which the action lists next to its real ones. The press is sampled per step like any key, so it is recorded, replayed and sent over the network. Keyboard and gamepad reach such a button only in a `FocusScope`; elsewhere they stay with the game.

`ui.input` is `platform.input` without what the interface used. A touch on a button or on a box with `hit: "block"` never fires a weapon. Boxes without handlers let touches through. Two more modes take a box out: `ignoreSelf` only the box, so buttons in a full-screen layer still work; `ignoreAll` the box and everything in it. Both hold for keyboard and gamepad too.

Bind menu-only keys with `ui.focus.bindShortcuts({ toggle: { keys: ["KeyT"], onPress: toggle } })` inside `FocusScope`. The focus scope receives the shortcut before gameplay input. Its binding ends when the scope closes.

**Fingers.** On a phone (shorter side below 600 CSS px) widgets are at least 44 CSS px large in both directions, whatever the `scale`; elsewhere they have the size of the theme. `rowHeight` and `slotSize` stay as given, and text does not grow with them. For controls of your own, `const touch = useTouchSize()` and `leastSize: () => touch(36)` do the same: at least 36 units, on a phone at least a finger, and never less than the content.

Keyboard and gamepad belong to the game until a `FocusScope` exists, which `Modal` and `Select` contain. Then the game gets neither, and what it knew as held ends. When the scope closes, keys and buttons that were held when it opened or did something in it only count after they were released; a direction, or a key the menu did not use, that was pressed meanwhile and is still held counts at once. The gamepad press with which the game opened a menu does nothing in it. A `TextInput` with the focus opens on the first key that writes or deletes. Arrow keys and the stick go to the nearest box in that direction; `nav: { right: "someFocusId" }` overrides it. A page for changing controls calls `const release = ui.holdKeys()` while `captureBinding` waits, so the captured key does nothing else.

Keyboard and gamepad focus scopes show the initial focus ring as soon as the layout settles. At boot, the ring is visible by default and starts hidden on touch-primary platforms. A pointer press hides the ring for its focus scope until the next navigation input. `onLongPress` is a held finger, the right mouse button, the gamepad's west button or Shift + Enter.

**Safe areas.** `mount` keeps a view off notches; `safeArea: false` gives it the whole screen. What reacts or has content moves out from under the menu button of a mini game (`occluded` of the viewport), together with the group it belongs to. What scrolls does not.

**Sounds** are a matter of the theme: `createTheme(darkTheme, { sounds: { press: "click.mp3", focus: "tick.mp3" } })`. `pressSound` changes it for one box, `false` silences it. They need `@takten/audio`.

## On top of the game

```ts
const numbers = new FloatingNumbers();
ui.mount(
  () => [
    Follow({ at: enemy, offset: { x: 0, y: -30 } }, ProgressBar({ value: hp, width: 40 })),
    Offscreen({ at: boss }),
    FloatingNumberLayer(numbers),
  ],
  { safeArea: false },
);
app.onceEvent(
  Hit,
  (hit) => hit.target,
  (hit) => numbers.add({ value: hit.damage, x: hit.x, y: hit.y, target: hit.target }),
);
```

- **`setConcealed(node, hidden)`** hides or reveals a retained subtree during placement. Its layout space stays reserved and hidden descendants leave hit testing.
- **`Follow`** tracks a 2D or 3D (`space: "3d"`) entity, socket or world point between steps. For a pointer or an already projected point, use `Follow({ space: "screen", at: () => ui.pointer.mousePosition }, reticle)`. Screen positions use viewport UI units. Pass `origin: { x: 0.5, y: 1 }` to align the bottom centre of a label with the point. Each frame samples the target once and moves the drawn box without layout. The subtree stays hidden until placement succeeds. Returning `undefined` hides it again and cancels its active gestures and focus.
- **`Offscreen`** stands at the inset safe edge of the screen while its 2D or 3D (`space: "3d"`) target is out of view, clears mini-game host capsules, and reports clockwise radians from `+X` and distance in metres via `onDirection`.
- **`FloatingNumbers`** pools labels without per-hit layout. Use `add` in 2D or `push3D` with a `VisualPoint`, complete `ViewRef`, and `occurrence` in 3D. The optional 3D `offset` displaces the projected label in layer units. Supply `avoid(view)` to reserve screen rectangles in UI units on every projection. Placement accounts for the pop, outline and rise. The pool deduplicates by timeline/view/occurrence, merges per `(view, target, look)` within `merge` and retires the oldest low-priority entries when full. A rollback keeps the surviving `app.onceEvent` contributions to each total. Replacing the timeline clears the pool.

## Building blocks

`FocusScope`, `Overlay`, `DragArea` / `Draggable` / `DropTarget`, `Scroll`, `VirtualList`, `Image`, `NineSlice`, `Icon`, `Text`, `Vector`, `Drawing`. The controls are in `@takten/ui-kit`; libraries of controls of their own import `@takten/ui/compose` as well, which game code does not need.

- **`Scroll` with `snap`** stops only where one of its children begins. Children as large as the view are pages, and a flick turns one.
- **`Vector`** renders retained analytic arcs/sectors/radial fills/dashed arcs and tessellated filled SVG paths (`nonzero` / `evenodd`) or polylines. The project builder turns `<Vector d="M0 0h12v12z" color={0xffffff} />` and literal path shapes into numeric contours and absolute commands. Curves adapt when the display scale crosses a power of two. Arc paint, width and dash changes reuse the quad. Mesh stroke and dash changes rebuild the affected geometry. The bounded scanline fill handles crossing contours under both winding rules. The math package triangulates simple polygons, and the minified libtess.js distribution alone exceeds Suncrest’s remaining mini-game main package space.
- **`iconPath(d, viewBox)`** compiles literal SVG paths uniformly into 24×24 stroke icons (max chord error 0.125 UI units). Built-in stroke icons include `direction`, `aim`, `ammunition`, `pack`, `map`, and `sound`.
- **`Drawing`** is for arbitrary custom meshes made with `MeshWriter` from `@takten/render`.
- **Diagnostics**: `ui.diagnostics` and root `inspect(ui.root).diagnostics` report `layouts`, `textMeasures`, `vectorRebuilds`, `vectorGeometryBytes`, `groupBytes`, and per-node `groups` allocations. `vectorGeometryBytes` counts CPU mesh arrays built since reset. A rendered frame’s `stats.uploadBytes` measures transfers across all GPU resources.

`Text` takes the markup of `@takten/text` with `markup`.

## Unified Declarative Timelines (`createUiNodeTimelineAdapter`)

TSX (`@takten/ui/jsx-runtime`) is Takten's sole UI format. For dynamic or staggered motion in code, use `timeline()` / `animate()` above. For keyframed declarative timelines coordinated across UI nodes, entities, camera, audio cues, and sub-clips, plug `createUiNodeTimelineAdapter` into `@takten/animation`'s `UnifiedTimelinePlayer`:

```tsx
import { createUnifiedTimelinePlayer } from "@takten/animation";
import { parseTimeline } from "@takten/animation/documents";
import { Box, Text, createUiNodeTimelineAdapter } from "@takten/ui";

ui.mount(() => (
  <Box sourceId="banner" opacity={0}>
    <Text>Level Clear</Text>
  </Box>
));

const doc = parseTimeline(timelineJsonText, "intro.timeline.json");
const player = createUnifiedTimelinePlayer(doc, {
  adapters: {
    ui: createUiNodeTimelineAdapter({ ui }),
  },
  onMarker: (m) => {
    if (m.name === "chime") playChime();
  },
});
player.advance(dt);
player.seek(0.5, { scrub: true }); // Samples visual tracks without firing markers
```

- **`createUiNodeTimelineAdapter`**: Resolves TSX `UiNode`s by `sourceId` (or `focusId` fallback) and animates `x`, `y`, `scale`, `scaleX`, `scaleY`, `rotation`, `opacity`, `color`, and discrete `reveal` / `visible` directly on `UiNode` visual channels (`node.paint` / `node.concealed`) with zero per-frame signal writes, zero layout passes, zero dev signal-write warnings, and graceful mid-timeline unmount handling.

## Editor and tests

`inspect(node)` returns the tree as plain data: name, box on screen, style, text, role, label, value. `nodeAt(ui.root, x, y)` finds the box under the mouse. Both work without a renderer, as everything here does: use `headlessPlatform`, `headlessRender()` and `textPlugin()`, which measures with made-up sizes.

## Limits

- No percentages for margin and gaps (padding accepts percentages resolved against the parent box width; `Row` supports `align: "baseline"` and `alignSelf: "baseline"`).
- Grids with a fixed or minimum height and items that span rows can come out differently than in a browser.
- A box that grows or shrinks on its way to a new place does not lay out its content on the way.
- `color: [from, to]` on a box starts only its own text from there, not that of its children.
- `radius` supports a single value or a `[tl, tr, br, bl]` corner tuple; `overflow: "hidden"` clips visuals, preserves outer rounded SDF clips around inner mask clips, and excludes clipped corners from pointer hit-testing.
- `opacity` between 0 and 1 needs a render target for each box that has several parts. That is fine for a panel that fades, not for a screen full of boxes that stay half transparent; `wash` is cheaper there.
- `overflow: "hidden"` cuts in the same draw call. It needs a stencil mask only for content that reaches into a round corner, and for turned content, tiled images and `Drawing`s that stick out, and for floating numbers.
- `reveal` does not cut a `Drawing` or a tiled image.
- There is no minimap widget.
