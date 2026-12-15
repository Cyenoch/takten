## 1. Package skeleton and move (no behaviour change)

- [x] 1.1 Create `packages/features/ui-kit` (`@takten/ui-kit`, exact-pinned workspace deps, README) and add it to the README ownership table and `docs/llms.txt`
- [x] 1.2 Add `@takten/ui/compose` with `setPlaced`, `isInside`, `keepClear`, `FOCUS_RING`, `NO_RING`, and temporarily `onLayout` and `wayOut` (removed with the placement solver, which adds `onPlace` and `clipRectOf`)
- [x] 1.3 Keep `FocusScope` and `Overlay` in the base `widgets/overlay.ts` and move the themed overlays to the kit
- [x] 1.4 Move the widgets listed in `design.md` with their tests; export the same names from `@takten/ui-kit`; remove them from `@takten/ui` without re-exports
- [x] 1.4a Resolve each non-base dependency exception listed in `design.md` as approved (keep, replace or leave the widget in the base)
- [x] 1.5 Add the lint rule that forbids kit imports into `@takten/ui` internals
- [x] 1.6 Update `packages/features/debug`, `examples/lampwright`, `examples/tether`, `examples/device-check` and `packages/tools/build` tests; switch base tests that used widgets as focusable nodes to base primitives
- [x] 1.7 Test: base exports no themed components and the kit exports them (spec: Base exports no themed components)
- [x] 1.8 `bun run check` and `bun run test` pass with no behaviour change

## 2. Parts, skins and values

- [-] 2.1 Skin context, `defaultSkin`, `unstyledSkin`, typed part state, `disabled` versus `unavailable` (Deferred; theme-level `kitParts` and `MenuItem.unavailable` landed separately)
- [-] 2.2 `onChange` cause (seat, device) for new and reworked value controls (Deferred)
- [-] 2.3 Tests for Phase 2 skin context and value cause (Deferred)

## 3. Anchored placement

- [x] 3.1 Allocation-free `place(input, out)` solver with candidates, shift, hysteresis, obstacles, docking and hide fallback
- [x] 3.2 `Positioner` part running in `onPlace` (`Arrow` part added separately); per-frame registry of placed popups ordered by kind, seat and open order
- [x] 3.3 Rework `Tooltip`, `RichTooltip` and `Popover` on the solver; per-seat focus trigger; seat-owned popover scope
- [x] 3.2a `keepClearOfPopups(node, { seat })`: nodes popups keep off, per seat
- [x] 3.2c Part looks: `Theme.parts` with `kitParts`; `skin` on `Tooltip`, `RichTooltip`, `Popover` and `Menu` (cards, panels and menu rows, with state)
- [x] 3.2b Companion card: `Positioner` arrangements; `RichTooltip` `compare` stacked, side by side or collapsed to `compareSummary`, `compareExpanded`
- [x] 3.3a Tooltip group delay and per-seat detail toggle with a named shortcut (`createTooltipGroup`); `RichTooltip` stays a separate component
- [x] 3.4 Tests: flip; shift near a corner; four seats with long translation in a narrow viewport; host-obscured area; anchor scrolled out; an earlier menu does not cover a later seat's focus; stable side while the anchor moves; shrink instead of covering; one tip per seat; seat-owned popover
- [x] 3.5 Tests with `Menu` (no room for one row rejects in `menu.test.ts`; inline key-prompt and anchor rebound by a list deferred with Task 7.3)

## 4. Seat-owned layers (after base gaps G1 and G2)

- [-] 4.1 `Dialog` (from `Modal`) and `ConfirmDialog` with `seat`, initial focus, wrap and restore (Deferred; `Modal` remains)
- [x] 4.2 `Menu` with submenus; `Select` rebuilt on `Menu` and `Positioner`
- [x] 4.3 Tests: seat-owned menu and popover dismissal, scrolling constrained menu (`menu.test.ts`, `positioner.test.ts`; `ConfirmDialog` deferred)

## 5. Prompts

- [-] 5.1 `KeyPrompt` and `ActionBar` (from `KeyHint`, `KeyHintBar`) bound to bindings, seat device and layer shortcuts (Deferred)
- [-] 5.2 Test: action bar follows the active layer (Deferred)

## 6. Controls

- [-] 6.1 `Cycler`, `HoldButton`, `Switch`, `NumberField`; directional step, page step and hold repeat for value controls (Deferred)
- [x] 6.2 `Tabs` shoulder paging (Landed and covered in `system-ui-focus` spec)
- [-] 6.3 Tests: cycler on a settings row; hold button released early (Deferred; `Tabs` paging tested)

## 7. Display, toasts and collections

- [-] 7.1 `Progress`, `Meter` with segments and trail, `ValueRow` (Deferred)
- [-] 7.2 `Toasts` per seat with merge and cap (Deferred)
- [-] 7.3 `ScrollArea`; virtualized `List` and `Grid` with keyed recycling (Deferred)
- [-] 7.4 Reactive kit string table (Deferred)
- [-] 7.5 Tests: meter trail after damage; burst of repeats; focus survives recycling; locale change at runtime (Deferred)

## 8. Base authoring entry and seat dismissal

- [x] 8.1 `onPlace`, `clipRectOf` and `seatsOf` in `@takten/ui/compose`, covered by the placement tests
- [x] 8.2 Seat-aware dismissal in `Ui.dismissFor` (G2); seat-owned overlay scopes (G1) landed separately
- [x] 8.3 Test: another seat's press keeps a popover open

## 9. Close

- [x] 9.1 `openspec validate --all --strict --no-interactive` and archive implemented Phase 1 slices
