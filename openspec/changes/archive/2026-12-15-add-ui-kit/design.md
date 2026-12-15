## Context

`@takten/ui` is a retained UI: plain functions create nodes, signals drive fine-grained updates, flex/grid lay out, a `FocusController` navigates by direction, `MultiFocusManager` gives up to four seats their own focus channels, `InputRouter` lets on-screen buttons press input actions (`uiKey`), and motion, scrolling and virtual lists are in the base. Its `src/widgets/` holds about thirty themed controls that import base internals (`createNode`, `bindBox`, `mountChildren`, `portal`, `setPlaced`, `isInside`, `wayOut`, `Ui.onLayout`, `Ui.keepClear`).

What breaks in games today, from reading `widgets/overlay.ts`, `ui.ts` and `multiFocus.ts`:

- `follow()` flips only to the opposite side, then clamps both axes into the safe area, so a popup that fits neither side is pushed over its own anchor; `wayOut` then moves it out of host-obscured areas without checking the anchor either.
- Nothing knows about other open popups: two seats' tips can overlap, and one seat can open any number of them.
- `Ui.dismissFor` dismisses every non-ancestor dismissable on any press, so one seat's press closes another seat's popover.
- `FocusScope` always opens a global scope (`ui.focus.openScope`); while any global scope is open, `Ui` only settles the seat channels (`multiFocusManager.settleOnly()`), so a dialog opened by one seat freezes all seats.
- `Tooltip`'s focus trigger reads the global `ui.focus.focused`, not a seat's channel.
- A game built on the engine re-implemented a focus-following detail tip, a pressable button with press/focus feedback and a labeled value row, then had to fix tips that covered the focused row and four players' tips that did not fit their columns.

## Goals / Non-Goals

**Goals:** a component package with a clear one-way boundary to the base; components that work first with gamepad and keyboard, per seat, then pointer and touch; one placement solver with defined fallbacks; reskinning without rewriting behaviour; zero allocation on per-frame paths; mini-game friendly size.

**Non-Goals:** DOM or ARIA semantics beyond the base's existing roles and values; a second router, focus system or layer manager beside the base's; game-specific widgets (rarity frames, stat icons, art); rich text editing; RTL mirroring (alignments are already logical `start`/`end`, mirroring comes later with base text direction).

## Design principles

Starting point is what game menus and HUDs need: directional focus that is predictable with a pad, focus per seat, prompts that match the device in hand, layered screens with Back, HUD and world-anchored UI, big touch targets, tactile feedback, and the budgets of mini-game hosts.

| Pattern                                         | What Takten does                                                                                                                                                                                                                                    | Why it fits games                                                                                           |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Per-seat layer stack with Back restoration      | Dialog, Menu and Popover open a layer that owns the input of the seat that opened it (or all seats when global); Back closes the top layer of that seat and restores its focus. Built on base `FocusScope`, with no second stack.                   | Pause menus, shops and inventories are layer stacks driven by a pad; split-screen needs one stack per seat. |
| Device-matched action prompts                   | `KeyPrompt` resolves an input action to the glyph of the seat's current device and pad family; `ActionBar` lists the named shortcuts of the seat's active layer.                                                                                    | Prompts must update the frame the player switches device, and never show an action the layer ignores.       |
| Explicit focus neighbours with geometric search | Components set base `nav` overrides where geometry misleads (tab strip to panel, dialog button row wraps, grid edges); everything else uses base directional search.                                                                                | Pads expect deterministic moves; layout-only search jumps across panels.                                    |
| State-driven styling and node recycling         | Skins map typed part state to styles; `List`/`Grid` recycle a fixed node pool and rebind by key.                                                                                                                                                    | Reskinning per game without touching behaviour; long inventories within mini-game memory.                   |
| Composable parts and unified placement solver   | Parts are plain functions sharing state through a context; values use base `Bindable` (signal or value + `onChange`); one solver handles flip, shift, collision padding and available size; tooltip groups open neighbours without delay once open. | Games restyle everything while sharing deterministic, non-overlapping overlay layout.                       |
| Pad-friendly shop, confirmation, and HUD roles  | `Tooltip` focus trigger + compare card + global detail toggle; `HoldButton`; `Cycler`; `unavailable` state with reason and reject feedback; `Tabs` paging; `Meter` trail.                                                                           | Matches core console, roguelite, and deckbuilder menu patterns.                                             |

## Package boundary

`@takten/ui-kit` lives in `packages/features/ui-kit` (runtime, covered by `tsconfig.games.json`). It imports `@takten/ui` and `@takten/ui/compose` only. Moved widgets today also use other packages; each is an exception to approve or remove:

- `@takten/signals`: none needed; `@takten/ui` re-exports the signal API.
- `@takten/math` (`v2.clamp` in slider, split, popover): replace with local arithmetic or keep as a pure math dependency.
- `@takten/text` (`caretAt`, `selectionRects` in `TextInput`): keep, or have the base expose caret queries on its text nodes.
- `@takten/input` (types `LiveInput`, `VirtualButtonDef`, `VirtualControl` in `TouchControls`): keep as types only, or keep `TouchControls` in the base next to `uiKey` routing.
- `@takten/platform` (types `ConfirmType`, `TextInputSession` in `TextInput`): types only.
- `@takten/render` (`MeshWriter`, `MeshData` in `Cooldown`): the mesh API that the base `Drawing` takes.

Key prompts do not read input bindings or guess devices themselves: they call the base key resolver the game configures (`UiOptions.resolveKey`), extended with the seat (G3). An oxlint `no-restricted-imports` rule forbids `@takten/ui/src/*` and relative paths into `packages/features/ui`. `@takten/ui` never imports the kit.

**Stays in `@takten/ui`** (behaviour primitives, or required by base specs): node, box, layout, text, image, drawing, theme and tokens, control flow, signals re-exports, focus and seats, input routing and `uiKey`, pointer, `Scroll`/`VirtualList`, motion and screens, clearance, inspect/debug/hmr, `FocusScope` and `Overlay` (move from `widgets/overlay.ts` into a base file), drag and drop (`DragArea`, `Draggable`, `DropTarget`, `useDragged`), `Follow`/`Offscreen` (world anchors), `FloatingNumbers`/`FloatingNumberLayer` (pooled feedback the motion requirement asks for), `ViewportHud` and local safe areas.

**Moves to `@takten/ui-kit`:** `Badge`, `Button`, `CardFan`, `Cooldown`, `CountUp`, `Dialogue`, `ItemGrid` with `stacks` (`halfOf`, `transfer`), `Joystick`, `KeyHint`/`KeyHintBar`, `ListBox`/`Tree`, `Modal`, `Popover`, `Tooltip`, `RichTooltip`, `createToasts`/`Toasts`, `PageDots`, `RadialMenu`, `SegmentedControl`, `Select`, `Slider`/`ProgressBar`/`NumberInput`, `Split`, `Tabs`, `TextInput`, `Toggle`/`Checkbox`/`Radio`/`RadioGroup`, `TouchControls`/`TouchEditor`, `Bindable`/`ValueProps`/`useValue`, with their tests (`game.test.ts`, `touchControls.test.ts`, `touchSize.test.ts`).

**`@takten/ui/compose`** (new entry for component authors, kept out of the game-facing main entry). After the moves, the kit needs five operations the main entry does not offer; each was checked against a public alternative:

| Export                       | Used for                                                       | Why not a public alternative                                      |
| ---------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------- |
| `setPlaced(node, placement)` | tab indicator                                                  | a reactive `style` restyles the subtree on every move             |
| `onPlace(ui, fn)`            | run the placement solver once per frame after sizes are known  | `onFrame` runs before layout; `onLayout` runs extra layout passes |
| `keepClear(ui, node)`        | dialogs move aside for host-drawn areas                        | no other way to join clearance                                    |
| `isInside(node, ancestor)`   | tooltip focus trigger                                          | copying a parent walk duplicates base logic                       |
| `clipRectOf(node)`           | detect an anchor scrolled out of its clipping ancestors        | `rectOf` ignores clipping                                         |
| `seatsOf(ui)`                | every seat's focused control is an obstacle for popups         | `ui.multiFocus` creates a manager when there is none              |
| `FOCUS_RING`, `NO_RING`      | the focus ring shared by base drag and drop and the controls   | one definition of the ring                                        |
| `onLayout(ui, fn)`           | temporary, for `Tabs` and `TextInput` until they use `onPlace` |                                                                   |

Popups move through their bound `x`/`y`, which the base draws without restyling or layout.

`portal`, `createNode`, `bindBox`, `mountChildren`, `wayOut`, `toLocal`, `markPaint`, `hitTest`, `DRAG_SLOP`, `resolveColor` stay internal: their remaining users stay in the base, `Toasts` uses `Overlay`, and the solver replaced `wayOut`.

## Anatomy: parts, skins, state, values

- A component is a root function that creates a small context (signals for open, value, highlighted index, placement) and part functions that read it: `Popover.Root`, `Popover.Trigger`, `Popover.Positioner`, `Popover.Popup`, `Popover.Arrow`. Every component also keeps a one-call form (`Popover({ open, anchor, ... }, content)`) built from its parts; the one-call form is what most game code uses.
- Parts draw nothing themselves. A skin is `{ [partName]: (state) => Style }` provided with `Skin.Provide`; `defaultSkin` is built from theme tokens (`ColorToken`, spacing, radius, motion and sound tokens), `unstyledSkin` returns layout-only styles. A game skin can override one part and inherit the rest.
- Part state is a typed, read-only object: interaction (`hovered`, `pressed`, `focused`, `focusSeats` bit mask, `device`), availability (`disabled` = inert and skipped by navigation; `unavailable` = focusable, shows its reason, rejects activation with the theme's reject feedback), and component state (`checked`, `open`, `side`, `align`, `availableWidth`, `availableHeight`, `anchorHidden`, `index`).
- Skins are evaluated through the base's reactive `style` only when a state field they read changes. The default skin memoizes one style object per state combination, so idle controls allocate nothing per frame.
- Values use the base `Bindable<T>`: a `Signal<T>` the control writes (uncontrolled for the caller), or a `Reactive<T>` plus `onChange` (controlled: the control shows the new value only when the owner updates it). New components add a second `onChange` argument `{ seat, device }` so games can play per-seat sounds or rumble; moved components keep their current signature until their rework slice.
- Feedback (press squash, focus lift, reject shake, hold progress) uses the base motion primitives and sound tokens; the kit only decides when each plays per state.

## Anchored placement

One solver, `place(input, out)`, a pure, allocation-free function over plain numbers, shared by Tooltip, Popover, Menu and Select. It runs in `Ui.onPlace` once per frame, writes with `setPlaced`, and never triggers layout of unrelated trees.

Inputs: anchor rect (from `rectOf`, or a screen point for world anchors); popup content size measured at its natural size up to its max size; preferred `side` and `align`, `sideOffset`, `alignOffset`, `padding`; the seat boundary = viewport minus safe area, intersected with the seat's region (split-screen viewport or channel pointer region), minus host-obscured rects; obstacles = every active anchor of this frame (each open popup's anchor and each seat's focused node), collected before anything is placed, plus the rects of popups already placed this frame; whether the popup is interactive. Collecting all anchors first keeps an early menu from covering a seat's focused row that is handled later.

Order of candidates: preferred side; opposite side; then the two perpendicular sides (tooltips and popovers; menus and selects only use the two sides of their axis). For each candidate, align, then shift along the edge into the boundary (only along the edge, never toward the anchor), then test the rect against the boundary, host-obscured rects and obstacles. The first candidate that passes wins, except that the side chosen last frame is kept while it still passes (no flicker when an anchor moves).

Constraints in priority order:

1. Never cover the own anchor.
2. Stay inside the seat boundary.
3. Do not overlap other popups or their anchors.
4. Prefer the requested side and alignment.

When no candidate fits at the measured size:

- Interactive popups (menu, select, popover) take the candidate side with the most room and constrain their size to it; `availableWidth`/`availableHeight` are exposed so the content scrolls inside a `ScrollArea`, and the focused item is kept scrolled into view. If that room cannot hold one item (or the popover's minimum size), the popup does not open: it takes no input, focus stays on its trigger, the trigger plays reject feedback and a structured warning names the anchor.
- Non-interactive tips first wrap to the available width, then dock: placed against the far edge of the seat boundary from the anchor, still not covering it. If that still collides, the tip is hidden (`state.collided`), draws nothing and holds no input, and a structured warning names the anchor once.

Seats: at most one tip per seat; opening a new tip for a seat closes that seat's previous tip. Each frame, interactive popups are placed before tips, and within each group by seat slot, then by open order, so results are deterministic and a tip yields to a menu. An anchor that is disposed, clipped out of its scroll container, or rebound by a virtual list to another key closes interactive popups (their layer and input are released, focus goes back to the seat's previous focus) and hides tips.

## Seat-owned layers and input

- `Dialog`, `Menu`, `Popover`, `Select` take `seat?: PlayerSlot`. Without it they behave as today: a global scope that pauses all seats. With it, the layer is a seat-owned scope (base gap G1): only that seat's keys, pad and pointer region reach it, other seats keep navigating, Back closes it and restores that seat's focus. Pressing outside dismisses only popups of the seat whose pointer pressed (G2).
- Dialog has `initialFocus` (default: the first non-destructive action), wraps focus, and restores focus when closed. `ConfirmDialog` puts the safe choice first and needs a hold or a second press for destructive confirms when `hold` is set.
- `KeyPrompt({ action, seat })` asks the base key resolver for the seat's glyph, the same resolver rich text uses for `[key=jump]`; the game builds that resolver from its input bindings (`bindingLabel`, `padFamily` from `@takten/input`). `ActionBar({ seat })` lists the named shortcuts of that seat's active layer (from the shortcut work in the base) with their prompts.
- Hot paths: one placement pass per frame, focus tracking by comparing a cached node per seat, no closures or arrays created per frame, pools sized at mount.

## Component set

E = exists (moved in slice 1, reworked where noted); N = new.

| Group         | Component                                                                     | E/N | Notes                                                                                                             |
| ------------- | ----------------------------------------------------------------------------- | --- | ----------------------------------------------------------------------------------------------------------------- |
| Layers        | `Dialog` (was `Modal`), `ConfirmDialog`                                       | E/N | seat-owned option, initial focus, keep-clear                                                                      |
| Layers        | `Toasts`                                                                      | E   | per-seat region, cap and merge of repeats, no input capture                                                       |
| Anchored      | `Positioner`, `Arrow` parts                                                   | N   | the solver                                                                                                        |
| Anchored      | `Tooltip` (absorbs `RichTooltip`)                                             | E   | hover, seat focus, touch hold; rich text; compare card; group delay; detail visibility toggle bound to a shortcut |
| Anchored      | `Popover`, `Menu` (submenus, disabled and unavailable items)                  | E/N |                                                                                                                   |
| Anchored      | `Select`                                                                      | E   | rebuilt on `Menu` + `Positioner`                                                                                  |
| Controls      | `Button`, `HoldButton`                                                        | E/N | press/focus/reject feedback; hold with progress                                                                   |
| Controls      | `Checkbox`, `Radio`/`RadioGroup`, `Switch` (was `Toggle`), `SegmentedControl` | E   |                                                                                                                   |
| Controls      | `Cycler`                                                                      | N   | left/right through options on a focused row                                                                       |
| Controls      | `Slider`, `NumberField` (was `NumberInput`)                                   | E   | step, page step, hold repeat, clamp                                                                               |
| Controls      | `TextInput`                                                                   | E   |                                                                                                                   |
| Controls      | `Tabs`                                                                        | E   | shoulder-button paging, wrap                                                                                      |
| Display       | `Progress` (was `ProgressBar`), `Meter`                                       | E/N | segments, trailing ghost after damage, thresholds                                                                 |
| Display       | `ValueRow`                                                                    | N   | icon slot, label, value with tabular digits, delta with tone                                                      |
| Display       | `KeyPrompt`, `ActionBar` (were `KeyHint`, `KeyHintBar`)                       | E   | bound to bindings and layer shortcuts, per seat                                                                   |
| Display       | `Badge`, `Cooldown`, `CountUp`, `PageDots`                                    | E   |                                                                                                                   |
| Collections   | `ScrollArea`                                                                  | N   | themed scrollbar and edge fade over base `Scroll`, right-stick scroll, focus follow                               |
| Collections   | `List` (was `ListBox`), `Tree`, `Grid`                                        | E/N | virtualized, keyed, focus kept on the logical item                                                                |
| Collections   | `ItemGrid`, `CardFan`, `RadialMenu`                                           | E   |                                                                                                                   |
| HUD and touch | `TouchControls`, `TouchEditor`, `Joystick`, `Dialogue`, `Split`               | E   |                                                                                                                   |

## Base API gaps (need approval; not edited by this change's slices unless approved)

- **G1 Seat-owned overlay scope.** Open a focus scope on a seat's channel for a node portaled into the overlay layer, so `channelForNode` resolves it to that seat and the global scope count does not change. Area: focus and seats (owned by the concurrent focus work).
- **G2 Seat-aware dismiss.** `Dismissable` gains the owning seat; a press dismisses only dismissables of the seat that owns the pressing pointer (by channel pointer region or filter). Area: `ui.ts` pointer dismissal.
- **G3 Per-seat input device.** A seat channel exposes the device it was last driven by and its gamepad, and the key resolver receives the seat. The global `ui.inputDevice` cannot tell four seats apart, so until G3 lands `KeyPrompt` takes an explicit `device` and seat-following prompts are not offered. Area: seats and key resolver.
- **G4 `@takten/ui/compose`.** The five exports above. Area: base exports only.
- Also consumed, owned elsewhere: named consumable shortcuts on focus scopes (for `ActionBar`, Back, detail toggle, tab paging), motion primitives for press/focus/reject feedback, and a `reject` sound token.

## Migration

- **Slice 1 (no behaviour change):** create the package, move the files listed above, export the same names from `@takten/ui-kit`, add `@takten/ui/compose`, move `FocusScope`/`Overlay` into a base file (after the shortcut work on `FocusScope` lands, rebased on it), update imports in `packages/features/debug/src/overlay.ts`, `examples/lampwright`, `examples/tether`, `examples/device-check`, `packages/tools/build/src/uiHmr.test.ts`. Base tests that used `Button`, `Modal`, `Select`, `Slider`, `Toggle` or `TextInput` only as convenient focusable nodes (`ui.test.ts`, `multiFocus.test.ts`, `devtools.test.ts`) switch to base `Box({ focusable })` and `Overlay` + `FocusScope`; tests that check the widget itself move to the kit. Editor: no change; its UI inspector reads base nodes, which kit components are.
- **Later slices**, one component each, with behaviour tests: solver + `Positioner` and `Tooltip`/`Popover`; seat-owned `Dialog` (after G1/G2); `Menu` and `Select`; `KeyPrompt`/`ActionBar`; controls (`Cycler`, `HoldButton`, `NumberField`, `Switch`); `Progress`/`Meter`/`ValueRow`; `ScrollArea`, `List`/`Grid`; `Toasts`; `Tabs`. Renames happen in the slice that reworks the component, with all consumers updated, no aliases.
- **Games outside this repository:** a game's detail tip becomes `Tooltip` with the focus trigger, `compare` and the detail toggle; its pressable button keeps its art as a game skin over `Button`'s parts (state exposed, feedback from the base motion primitives); its labeled stat row becomes `ValueRow` with the game's icon in the icon slot; its trailing HP bar state becomes `Meter`'s trail; its keycaps become a `KeyPrompt` skin. Game-specific looks (rarity frames, stat colours, panels) stay in the game.

## Risks / Trade-offs

- Moving files while the focus work edits `FocusScope` can conflict: slice 1 waits for that work to land and rebases on it.
- A part-based API is wider than today's one-call widgets; the one-call forms stay the documented default.
- Hiding a tip that cannot be placed loses information; the alternative, overlapping another seat's tip or the anchor, is the defect this change removes. The warning makes it visible during development.
- Per-seat layers depend on G1; until it lands, seat-owned dialogs are not offered and dialogs stay global.
