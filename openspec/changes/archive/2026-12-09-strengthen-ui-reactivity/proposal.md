## Why

Game interfaces built on `@takten/signals` and `@takten/ui` have four gaps under game load:

- `For` applies a keyed update row by row before it finds a duplicate key. A rejected update leaves the rows it created alive and never disposed, and index signals that no longer match what is drawn. Its error suggests `by` even when `by` was given. This is reproducible today.
- Simulation data such as inventories, party lists and quest logs reaches the interface through `poll()`. `poll()` replaces the whole array every frame, so every `For` over it diffs every frame and nothing narrower than "the list changed" can be observed.
- Per-frame poses must not go through bindings. Nothing in the specs states this boundary yet.
- Bound paint props are expensive. When 666 rows' `x` are driven through reactive style props, a frame costs 2.4 ms on Bun. The same motion through `animate`, which writes poses directly, costs 0.07 ms. That is too slow for mini-game HUDs, floating numbers and lists.

## What Changes

- **Keyed lists update all at once or not at all.** `For` checks every key before touching any row. A rejected update creates, disposes and writes nothing, and its error names the duplicate key. An accepted update writes `item` and `index` in one batch and notifies only the rows whose item or index changed.
- **Nested stores.** `@takten/signals` gains `createStore(initial)`, which returns a read-only state and a setter. Reading a path subscribes to that path only. `reconcile(next, { key })` merges plain data and notifies only the leaves that changed, keeping the identity of keyed array items. `@takten/ui` gains `pollStore(read, { key })`, which reconciles simulation data into a store once per frame.
- **Motion stays outside the signal graph.** A requirement records that running motion writes drawn poses without signals, restyle or layout, and that signals only start, retarget or stop it.
- **Paint-only bindings skip restyle and layout.** The bound-`x` cost is profiled first. Then a change to a bound `x`, `y`, scale, rotation, opacity or colour writes the drawn target directly, as motion does. A state style that sets the same key still wins. Allocation-free dependency re-tracking is done only if the profile shows that it matters.
- **Reactive props stay as they are, with no compile step.** Pass a signal (`width={hp}`) or a function for a derived value (`width={() => hp() * 2}`). The READMEs state that `width={hp()}` is a one-time read.

## Capabilities

### New Capabilities

- `system-ui-reactivity`: signals, stores, the JSX runtime, control flow, and the boundary between bindings and motion.

### Modified Capabilities

None.

## Impact

- `packages/signals` (a new `store.ts`, exports, README, tests).
- `packages/features/ui`: `control.ts` (`For`), `create.ts` (`pollStore`), `box.ts` and `restyle.ts` (the paint-only path), README, tests, and a bench beside `motion/motion.bench.ts`.
- Motion code (`motion/*`) has another owner. The paint-only path calls its existing retarget code only where a transition is set. Any change inside `motion/*` is agreed through the coordinator first.
- No change to simulation, snapshots or state hashes. Everything here is presentation state.
