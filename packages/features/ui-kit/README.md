# @takten/ui-kit

The built-in controls of Takten, made only of the public API of [`@takten/ui`](../ui/README.md): what a menu, a HUD or an inventory of a game needs, working with mouse, touch, keyboard and gamepad.

```ts
import { Row, signal } from "@takten/ui";
import { Button, Modal, ProgressBar } from "@takten/ui-kit";

const paused = signal(false);
Row({ gap: "md" }, [
  ProgressBar({ value: hp, width: 200, trail: true }),
  Button({ onPress: () => paused.set(true) }, "Pause"),
  Button({ action: "jump", size: "lg", radius: "full" }, "Jump"),
]);
Modal({ open: paused, onClose: () => paused.set(false) }, () =>
  Button({ autoFocus: true }, "Continue"),
);
```

## Controls

`Button`, `Toggle`, `Checkbox`, `RadioGroup` / `Radio`, `SegmentedControl`, `Slider`, `NumberInput`, `ProgressBar`, `TextInput`, `Select`, `ListBox`, `Tree`, `Tabs`, `Split`, `Modal`, `Popover`, `Tooltip`, `RichTooltip`, `createToasts` / `Toasts`, `KeyHint` / `KeyHintBar`, `Badge`, `ItemGrid`, `CardFan`, `RadialMenu`, `Dialogue`, `Cooldown`, `CountUp`, `PageDots`, `PrefabPortrait`, `Joystick`, `TouchControls` / `TouchEditor`.

A `value` that is a signal is written by the control; anything else needs `onChange`. Controls contain no words, so there is nothing to translate in them. `label`, the name for `inspect`, and the labels of tabs and options can be bindings, so they follow a change of language.

`Modal` and `Select` contain a `FocusScope`: while they are open, keyboard and gamepad belong to them and not to the game. `Button({ action: "jump" })` holds the virtual key `uiKey("jump")` of `@takten/ui`, so the simulation sees it like a key.

- **`PageDots({ of: pages })`** shows where a `Scroll` with `snap` is.
- **`ItemGrid`** shows the slots of an inventory and reports moves. A long press picks up half of a stack. `transfer(from, to, { count, max })` is the rule for stacking, splitting and swapping; call it in the simulation.
- **`Dialogue`** types a line. The first press shows all of it, the next one calls `onNext`. Put it into a `FocusScope`. After a click or a tap, the first confirm of a keyboard or gamepad goes on at once. With other controls it only shows the focus, so nothing is bought or deleted twice, unless there is nothing else to choose.
- **`Cooldown`** goes into the box of a skill: `Cooldown({ left, radius: 12 })`.
- **`Joystick`** draws a stick of `@takten/input`, floating or fixed; mount it with `safeArea: false`.
- **`TouchControls`** draws the virtual buttons and sticks of `@takten/input`, `TouchEditor` lets the player move, resize and fade them. Both take functions for another look.

## Popups

`Popover`, `Tooltip` and `RichTooltip` use `Positioner`. A custom control can use `Overlay(open, () => Positioner({ anchor, side: "right" }, panel))`. Each frame places menus before tips using the current anchor positions. A popup that still fits tracks its anchor without layout. If hover moves an anchor or opens a popup, placement catches up before drawing.

- the side of the last frame while it fits, then the requested side, its opposite and (for tips) the other two, each moved along the anchor's edge into the safe area and off what it must not cover;
- it never covers its anchor, a visible focus of any seat, another popup, what the host draws (`occluded`) or a node passed to `keepClearOfPopups(node, { seat })`, such as a column of offers (with `seat`, only that seat's popups keep off it);
- with several seats it stays in the area of its anchor's seat (its pointer region, else its panel), and each seat has one tip at a time;
- a tip on a row of a menu goes beside the menu;
- when nothing fits, a menu or popover shrinks to the larger room that keeps off what the host draws (`state.maxHeight`, put a `Scroll` in it) and grows back when there is room again, or closes when there is none; a tip goes into a corner of its area or is hidden;
- when its anchor is gone or scrolled out of view, a popover calls `onClose` and a tip hides immediately, even during a paused exit.

`RichTooltip({ content, compare, compareSummary, compareExpanded })` places a tip and its companion card as one: the second card below the first while that fits beside the anchor, else beside it, else `compareSummary` instead of it, else the first card alone. `compareExpanded` shows it whole anyway; bind it to a named shortcut of the screen's focus scope. `Positioner` does this for any tip with `arrangements`, the number of ways it can be laid out, most wanted first; `state.arrangement` says which to show. It measures each way as laid out and keeps those sizes, so a tip settles on one layout and comes back to the one it would open with when room returns.

Tips of one screen can share a group: `const group = createTooltipGroup(ui)`, given to them with `TooltipGroupProvider(group, content)` or their `group` prop. Once a tip of a seat is open, the next one of that seat opens without its delay (until `skipDelay`, 0.3 s, after the last closed), as a player moves along a row. `group.details(seat)` turns tips opened by focus on and off for a seat, those of the mouse and of a finger stay; bind `group.shortcut({ keys: ["KeyT"], gamepadButtons: [3] }, seat)` as a named shortcut of the screen's focus scope or of the seat's channel, so `KeyPrompt` can show it. A tip with its own `open` is not in a group.

A `Popover` whose anchor belongs to a seat takes only that seat's input; the other seats go on.

## Looks of parts

The card of a tip, the panel of a popover and the panel of a menu are parts a game can give its own look, once in its theme or for one instance:

```ts
const theme = createTheme(darkTheme, {
  parts: kitParts({
    "tooltip.card": (s) => ({
      background: "#3a2140",
      borderWidth: 3,
      borderColor: "#14101a",
      radius: 14,
      padding: 14,
    }),
    "popover.panel": { background: "surface", radius: "lg", padding: "md" },
  }),
});
RichTooltip({ content, compare, skin: { card: (s) => (s.card === "summary" ? small : big) } }, row);
```

A look replaces the kit's whole look of that part, padding included, so what goes into a card should not draw a frame of its own. The instance's `skin` comes first, then the theme's part, then the kit's look. `"tooltip.card"` gets `{ card: "main" | "compare" | "summary", narrowed, docked, side, focused }`; `"popover.panel"` and `"menu.panel"` (which falls back to `"popover.panel"`) get `{ side, narrowed }`. Rows of menus and selects are `"menu.item"`, with `{ focused, hovered, pressed, disabled, unavailable, hasSubmenu, side }` (the side its submenu opens on); a `Menu` takes `skin: { panel, item }`, and a `Select` takes the theme's.

`Menu({ open, onClose, anchor, items })` is a list of actions on a `Popover`: arrow keys, stick or pointer move through it past disabled items, confirm chooses and closes it, Back closes it and gives the focus back. An item with `unavailable: "Not enough gold"` can be reached and says why, but shakes instead of being chosen; an item with `items` opens a menu beside it, also with the direction toward it. A menu shrinks to the room it has and keeps the focused item in view; with no room for one row it does not open and its anchor shakes. `Select` is a `Menu` of its options.

## Fingers

On a phone (shorter side below 600 CSS px) controls are at least 44 CSS px large in both directions, whatever the `scale`; elsewhere they have the size of the theme. `rowHeight` and `slotSize` stay as given.

## Prefab portraits

`PrefabPortrait` frames and displays a compiled prefab directly in UI (character select, cards, bestiary, HUD portraits) through a backend-agnostic `PrefabPortraitSource` registered with `PrefabPortraitProvider` or passed via the `source` prop:

```tsx
import { Render } from "@takten/render";
import { createPrefabPortraitSource, type PixiRender } from "@takten/render-pixi";
import { PrefabPortrait, PrefabPortraitProvider } from "@takten/ui-kit";
import { Text } from "@takten/ui";

const portraits = createPrefabPortraitSource(app.get(Render) as PixiRender);

PrefabPortraitProvider(portraits, () => (
  <PrefabPortrait
    prefab={selectedHero}
    overrides={() => ({ hat: { Sprite: { tint: accentColor() } } })}
    width={96}
    height={96}
    fit="contain"
    portraitPadding={6}
    outline={{ color: 0xffffff, width: 2 }}
    loading={() => <Text>Loading...</Text>}
    fallback={() => <Text>Empty</Text>}
    skin={{ frame: { borderWidth: 2, borderColor: "borderStrong", radius: "md" } }}
  />
));
```

- **Decoupled provider:** `@takten/ui-kit` never imports Pixi directly; `createPrefabPortraitSource(pixiRender)` bridges `PixiRender` (and `Assets` loading state) into `PrefabPortraitSource`.
- **Reactive updates & ref-counting:** When `prefab`, `partId`, `overrides`, `fit`, `flipX`, `flipY`, `background`, or `outline` change, `PrefabPortrait` acquires the updated portrait handle and releases the previous ref. Unmounting releases the active ref cleanly.
- **Skinning:** Supports theme `kitParts` (`"portrait.root"`, `"portrait.frame"`) and per-instance `skin: { root, frame }` receiving `{ status, fit }`.
