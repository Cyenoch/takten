## Why

`@takten/ui` mixes two jobs: the retained UI base (nodes, layout, text, themes, focus and seats, input routing, scrolling, motion) and about thirty themed widgets. Widgets reach into base internals, so the base has no clear public surface for building controls, and games that need their own look rebuild whole controls instead of reskinning them. The anchored overlays have the gaps games keep hitting: a popup clamped to the screen can cover its own anchor, nothing stops two seats' tips from overlapping, a press by one seat dismisses every seat's popover, a modal freezes every seat, and tooltips follow the global focus rather than each seat's focus. A game shipped on the engine had to rebuild its own focus-following detail tip, pressable button and labeled value row, and then fix tips that covered the focused row and tips that four players' columns pushed into each other.

## What Changes

- New runtime package `@takten/ui-kit` (`packages/features/ui-kit`): the built-in component library. It depends only on the public API of `@takten/ui` (main entry and a new `@takten/ui/compose` entry) and on other engine packages' public APIs.
- The themed widgets move from `@takten/ui` to `@takten/ui-kit` with no behaviour change first; `@takten/ui` stops exporting them, with no forwarding re-exports. Behaviour primitives stay in the base: `FocusScope`, `Overlay`, drag and drop, `Follow`/`Offscreen`, `FloatingNumbers`, `ViewportHud`, `Scroll`/`VirtualList`.
- Components are built from parts (root, trigger, positioner, popup, arrow, item, indicator) that draw nothing by themselves; a skin maps each part and its typed state (pressed, focused by which seat, disabled, unavailable, open, side, ...) to a style. The kit ships a default skin made from theme tokens and an unstyled skin.
- One anchored placement solver for every popup (tooltip, popover, menu, select): side and alignment with flip, shift along the edge, clamp to the seat's safe region, avoidance of host-obscured areas, never covering its anchor, at most one tip per seat, no overlap between seats' popups, and explicit fallbacks when nothing fits.
- Seat-owned layers: a dialog or menu opened by one seat takes only that seat's input; other seats keep navigating; Back closes it and returns that seat's focus.
- New and reworked components for common game needs: Dialog and ConfirmDialog, Toasts, Tooltip (hover, focus, hold; rich text with inline key prompts; compare card), Popover, Menu, Select, Checkbox, Radio, Switch, Cycler, Slider, NumberField, HoldButton, Tabs with shoulder paging, Progress and Meter (segments, trailing damage), ValueRow, KeyPrompt and ActionBar bound to input bindings and to the active layer's shortcuts, ScrollArea, virtualized List and Grid.
- **BREAKING (internal consumers only):** imports of widgets move from `@takten/ui` to `@takten/ui-kit`; later slices rename `NumberInput` to `NumberField`, `ProgressBar` to `Progress`, `KeyHint`/`KeyHintBar` to `KeyPrompt`/`ActionBar` and `ListBox` to `List`, updating every consumer in the same slice.

## Capabilities

### New Capabilities

- `system-ui-kit`: the built-in component library: package boundary, parts and skins, values, anchored placement, seat-owned layers, prompts, controls, feedback and collections.

### Modified Capabilities

- `system-ui-focus`: themed controls leave the base; the base gains a component authoring entry (`@takten/ui/compose`) and seat-owned overlay scopes that components need.

## Impact

- New package `packages/features/ui-kit`; `packages/features/ui` loses `src/widgets/*` except the primitives listed above, and gains `src/compose.ts`.
- Consumers updated per slice: `packages/features/debug` (overlay), `examples/lampwright`, `examples/tether`, `examples/device-check`, `packages/tools/build` tests, base tests in `packages/features/ui` that used widgets as convenient focusable nodes. The editor (`packages/tools/editor`) uses only base inspection APIs and needs no change.
- Runtime targets: Web, WeChat and Douyin mini games and Electrobun desktop; the kit follows `tsconfig.games.json` (no Bun, no `node:*`, no Effect in per-frame paths).
- README ownership table, `docs/llms.txt` and package READMEs.
- Base changes owned by other work (seat-owned scopes, per-seat input device, named scope shortcuts, motion primitives) are listed in `design.md` and are prerequisites for the slices that need them.
