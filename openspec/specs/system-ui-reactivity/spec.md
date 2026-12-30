# UI Reactivity

## Purpose

`@takten/signals` owns signals, computeds, watchers, scopes and nested stores. `@takten/ui` owns the JSX runtime, control flow and how bindings reach drawn nodes. Signals carry intent; motion writes poses without the signal graph. All of it is presentation state, outside snapshots and state hashes.

## Requirements

### Requirement: Keyed list updates are atomic

The system SHALL validate every key of a new list given to `For` before it creates, disposes or writes any row. A rejected update SHALL leave the list's rows, their scopes, their `item` and `index` signals and the drawn children exactly as they were. Its error SHALL name the duplicate key and SHALL suggest `by` only when none was given.

#### Scenario: Duplicate key leaves the list untouched

- **WHEN** a `For` keyed with `by: (i) => i.id` shows items `a` and `b`, and its list is set to `c, b, a, a`
- **THEN** the write throws an error that names key `a` and does not mention passing `by`, no row for `c` was set up or is left alive, the rows of `a` and `b` still read index 0 and 1, and the drawn children are still `a`, `b`

#### Scenario: Duplicate item without `by`

- **WHEN** a `For` without `by` receives a list that holds the same object twice
- **THEN** the error says that two items are the same item and suggests passing `by`

### Requirement: Keyed list updates notify only changed rows

An accepted `For` update SHALL write the kept rows' `item` and `index` signals in one batch. A row whose item and index did not change SHALL not be notified. A row whose item or index changed SHALL be notified at most once, and SHALL see the final values.

#### Scenario: Reorder notifies only moved rows

- **WHEN** a `For` over the same objects `a, b, c` is set to `c, b, a`, and each row's binding reads both `item` and `index`
- **THEN** the bindings of `a` and `c` each run exactly once and read their final indices 2 and 0, the binding of `b` does not run, and all three rows keep their nodes

### Requirement: Nested stores with path-level tracking

The system SHALL provide `createStore(initial)`, which returns a read-only state and a setter. Reading a property path inside a binding, computed or `watch` SHALL subscribe to that path only. Writing through the setter SHALL notify only the readers of the paths whose values changed. Writing to the state directly SHALL throw an error that names the path. Stores are presentation state and SHALL be in no snapshot and no state hash.

#### Scenario: One slot does not wake another

- **WHEN** two bindings read `inventory.slots[0].count` and `inventory.slots[1].count` from one store, and slot 0's count is set from 3 to 4
- **THEN** the first binding runs once and the second does not run

#### Scenario: Direct writes are rejected

- **WHEN** code assigns `state.slots[2].count = 5` on a store's state
- **THEN** it throws an error that names `slots.2.count` and points to the setter, and the store is unchanged

### Requirement: Reconciling plain data into a store

The system SHALL provide `reconcile(next, { key })` to merge plain data into a store, and `pollStore(read, { key })` in `@takten/ui` to reconcile simulation data into a store once per frame. Leaves SHALL be compared by value. Array items SHALL be matched by `key`, and a matched item SHALL keep its identity. Data equal to what the store already holds SHALL notify nothing.

#### Scenario: Reconciling polled simulation data

- **WHEN** `pollStore(() => readInventory(world), { key: "id" })` feeds a `For` with `by: (s) => s.id`, and between two frames the simulation changes one stack's count and swaps two other stacks
- **THEN** after the next frame only the bindings that read the changed count run, the two swapped rows keep their nodes and move, and no row is set up again

#### Scenario: A frame without changes is silent

- **WHEN** a polled store reconciles data equal to what it already holds
- **THEN** no binding, computed or `watch` that reads the store runs

### Requirement: Running motion stays outside the signal graph

Poses that `animate`, `timeline`, transitions and `Follow` produce frame by frame SHALL be written to the drawn node without writing any signal, without resolving style again, and without laying anything out. Signals SHALL only start, retarget or stop motion.

#### Scenario: Hundreds of animations notify nothing

- **WHEN** 666 rows run looping `animate({ x: [0, 64] })` for 60 frames, and a `watch` reads a signal that each row's style binding also reads
- **THEN** the `watch` and the style bindings do not run during those frames, no layout placement happens, and each row's drawn `x` changes every frame

#### Scenario: A signal retargets a transition

- **WHEN** a box with `transition: "spring"` binds `opacity` to a signal, and the signal changes again while the spring is halfway to the first value
- **THEN** the opacity continues from its drawn value with its current velocity towards the new value, without a jump

### Requirement: Paint-only bindings skip restyle and layout

The system SHALL apply a change to a bound key that affects only drawing (`x`, `y`, `scale`, `scaleX`, `scaleY`, `rotate`, `opacity` and colours) without resolving the node's whole style again and without laying anything out, and SHALL draw the new value on the next update. Keys that affect layout or are inherited SHALL keep the full style resolution.

#### Scenario: Bound position changes without restyle or layout

- **WHEN** 666 rows bind `x` to signals, all signals change in one batch, and the interface updates
- **THEN** every row is drawn at its new `x` on that update, no layout placement happens, and no row's style is resolved again

### Requirement: State styles win over paint-only bindings

A hover, focus, press, disabled, animated or placed source that sets the same key as a paint-only binding SHALL win over the binding while it is active. The binding's latest value SHALL be drawn again when that source ends.

#### Scenario: Hover colour wins, then the bound colour returns

- **WHEN** a box binds `background` to a signal and sets `hoverStyle: { background: "accent" }`, the pointer hovers it, the signal changes, and the pointer leaves
- **THEN** it is drawn in `accent` while hovered and in the signal's latest colour after the pointer leaves

### Requirement: Dev-mode warning for consecutive per-frame visible signal writes

In non-production builds (`process.env.NODE_ENV !== "production"`), when user code writes to a signal subscribed by a visible mounted node on consecutive frames meeting the threshold, the UI system SHALL emit one structured warning per signal/binding recommending `animate()`, `transition`, or `Follow`. Built-in motion, transitions, `Follow`, `Scroll`, hidden nodes, and production builds (`process.env.NODE_ENV === "production"`) SHALL emit zero warnings.

#### Scenario: Per-frame visible signal loop warns once while motion primitives stay silent

- **GIVEN** a mounted visible `Box` reading a signal and another node driven by `animate()`, `transition`, `Follow`, or `Scroll`
- **WHEN** application code mutates the bound signal on consecutive frames past the threshold in dev mode
- **THEN** one structured warning is logged for the bound signal with `animate`/`transition`/`Follow` guidance, hidden nodes and production mode log nothing, and built-in motion/scroll primitives log zero warnings.

### Requirement: Layout percentage padding, baseline alignment, and unified rounded clipping

The UI layout and rendering pipeline SHALL resolve percentage padding against parent box width in Flex, Grid, and absolute containers, align items with `align: "baseline"` or `alignSelf: "baseline"` in horizontal rows along first-line text baselines, and apply unified rounded `radius` + `overflow: "hidden"` clipping across SDF rendering, nested stencil masks, and pointer hit-testing.

#### Scenario: Percentage padding, baseline row alignment, and rounded corner clip semantics

- **GIVEN** a container with percentage padding, a `Row` with `align: "baseline"` containing mixed font sizes, and a rounded `overflow: "hidden"` container
- **WHEN** layout, hit-testing, and `UiSync` execute
- **THEN** percentage padding scales with container width, row items align on their first-line baselines, pointer hit-testing excludes rounded cut corners, and nested inner mask clips preserve outer per-corner SDF clip bounds.

### Requirement: Explicit UI snapshot and time-travel restore contract

Because `UiNode`s live outside ECS snapshots, `Ui` SHALL provide an explicit, deterministic snapshot contract (`snapshot()`, `restore(snapshot)`, and `registerSnapshotAdapter(key, adapter)`) separating ECS-derived reactive state (`poll`, `pollStore`, `Follow`, `FloatingNumbers`) from explicit UI state (`Scroll` offsets, primary and per-seat `focusId` and focus-visible modality, and registered adapter state) without adding serialization bloat to UI nodes.

#### Scenario: Restoring a UI snapshot alongside ECS time-travel rollback

- **GIVEN** an application with ECS-derived UI via `poll`, a scrolled container, focused controls, and an adapter registered via `registerSnapshotAdapter`
- **WHEN** `world.snapshot()` and `ui.snapshot()` are captured, mutated, and later restored together
- **THEN** registered adapters restore first, layout settles synchronously, and saved scroll positions, focus targets, and focus-visible state are re-applied cleanly (including panels mounting on the next frame from restored ECS state).

### Requirement: Declarative UI keyframe timelines with zero signal writes

`@takten/ui` SHALL provide `createUiNodeTimelineAdapter` for `UnifiedTimelinePlayer` targeting TSX-mounted `UiNode`s by `sourceId` or `focusId`. Continuous and discrete tracks SHALL update UI visual channels directly with zero per-frame signal writes, restyles, layout passes, or dev warnings, and handle pre-styled nodes and mid-timeline unmounts gracefully.

#### Scenario: Unified timeline playback, scrubbing, unmount safety, and re-entrant markers stay outside the signal graph

- **GIVEN** TSX-mounted UI nodes with `sourceId`/`focusId` targeted by a unified timeline through `createUiNodeTimelineAdapter` and `UnifiedTimelinePlayer` with continuous transforms/colors, discrete `reveal`/`visible` tracks, and named markers
- **WHEN** `UnifiedTimelinePlayer` advances across 60 frames, scrubs via `seek(time, { scrub: true })`, unmounts a target node mid-playback, and crosses a marker callback that invokes `seek` or `reset`
- **THEN** zero reactive signals or `watch` observers run, `ui.lastPlacements` remains zero, zero dev-mode signal-write warnings are emitted, unmounted targets retire without throwing, `seek(..., { scrub: true })` updates visual state without invoking `onMarker`, and an epoch guard prevents outer marker continuation or state overwrite after re-entrant `seek`/`reset`/`advance`.

### Requirement: Overflow clips include custom drawing geometry

The UI SHALL clip the transformed triangles of a descendant `Drawing` to each ancestor with `overflow: "hidden"`, including geometry outside the drawing's layout box. Inspection and rendering SHALL use the current geometry after a reactive change.

#### Scenario: A changing drawing inside a fixed window

- **WHEN** a drawing inside a square clipping window changes from an inset shape to a shape that crosses the window edge while its layout rectangle stays inside
- **THEN** the crossing shape is clipped on that frame and returns to normal when the shape fits again

#### Scenario: A translated mesh reaches a rounded corner

- **WHEN** a nested drawing with a small layout box emits triangles into a rounded corner of an ancestor clip
- **THEN** the clipped corner stays clear after the nested transform is applied

### Requirement: Screen-space followers

`Follow` with `space: "screen"` SHALL read a position in viewport UI units during placement. A valid position SHALL align the specified fractional origin of the drawn box, defaulting to its centre, with the screen point through the parent transform. Motion of the point alone SHALL leave layout and style bindings idle. A missing or non-finite position SHALL conceal the subtree and remove it from hit testing until placement succeeds.

#### Scenario: Pointer tracking inside a transformed container

- **WHEN** a pointer moves each frame at UI scale two and a follower lies inside a translated, scaled container
- **THEN** its chosen anchor follows the pointer in UI units on each frame with zero additional layout placements or style evaluations

#### Scenario: Losing and recovering a target

- **WHEN** a target becomes unavailable or supplies a non-finite coordinate and later returns a valid position
- **THEN** the follower and its descendants lose visibility and hit testing while unavailable and resume at the current position on that valid frame

#### Scenario: First placement and input

- **WHEN** a follower mounts, including from a hover callback on the current frame
- **THEN** its subtree remains hidden and ineligible for focus or activation until placement succeeds, and a valid point is applied on its first displayed frame
- **AND** focus requested by a child during construction resolves through its mounted seat and respects the request's scroll preference

#### Scenario: Confirmation before popup placement

- **WHEN** a popup anchored to a follower receives input before its anchor is available
- **THEN** the popup's controls and scoped shortcuts stay inactive, and early confirmation preserves the requested initial item for use once placement succeeds

#### Scenario: Dismissing a popup above a pending choice

- **WHEN** a pointer closes a popup above multiple choices with a pending focus request on a follower
- **THEN** the returning scope discards the old request and the first confirmation reveals focus, activating a choice only if it is marked harmless
- **AND** an explicit blur or a restored snapshot with no focus target cancels pending requests in that controller's active scope

#### Scenario: Recycling a dialog trigger

- **WHEN** a focused row leaves the tree while a dialog is open and the same row is later reused
- **THEN** closing the dialog can restore only a continuously mounted control in the returning scope, and the recycled row cannot replay its previous focus request

#### Scenario: Changes to the drawn coordinate system

- **WHEN** motion, shared element handoff, placement callbacks or hover styles change the transform of a follower or an ancestor
- **THEN** the follower aligns to its single sample for that frame, hits use the drawn position, and ordinary placement callbacks run once
- **AND** a shared element inside a newly placed follower begins its flight at the previous holder's screen position, even if an ancestor starts its own flight in the same update

#### Scenario: Immediate disposal during shared handoff

- **WHEN** the previous view disposes itself with `exit: false` from a release handler while a follower takes over its shared ID
- **THEN** the follower appears at its own position and the next handoff starts from that displayed holder

#### Scenario: Cancelling interaction on target loss

- **WHEN** a follower loses its point during a press, capture, long press or keyboard or controller confirmation
- **THEN** the affected subtree relinquishes its own input and focus, the old gesture cannot activate it after recovery, and other seats retain their independent input
- **AND** a tooltip on that subtree stops painting immediately, including during a paused exit

#### Scenario: Restoring focus after world rollback

- **WHEN** world and UI snapshots restore a previously concealed follower with a saved global or per-seat focus target
- **THEN** the saved focus ID resolves after placement on the restored frame, before confirmation, provided that the control is reachable

### Requirement: Offscreen direction after placement

A visible 3D `Offscreen` marker with `onDirection` SHALL report its placed direction and distance once per update, after motion and obstacle avoidance.

#### Scenario: A moving ancestor changes the marker's clearance

- **WHEN** an ancestor's scale changes how far the marker must move to clear a host control
- **THEN** the reported angle and the marker's content state both point from the placed anchor toward the projected target

### Requirement: Paint-only visibility of retained elements

The UI runtime SHALL expose `setConcealed(node, concealed)` to hide and reveal a retained element and its descendants without changing their layout. Visibility changes SHALL be reflected in rendered output and hit testing even when every ancestor is stationary.

#### Scenario: Hide and restore an isolated indicator

- **WHEN** a caller conceals and then reveals a visible indicator under two static clipped ancestors
- **THEN** the next frame after each change shows the background and then the original indicator at the same coordinates

### Requirement: Retained vector invalidation

A retained vector SHALL update dynamic sweep, paint, stroke and dash phase without rebuilding stable topology or laying out unrelated nodes. Changes to geometry or tessellation error bounds SHALL invalidate the affected representation. Ancestor transforms and rounded clipping SHALL apply equally to displayed and inspected geometry. Restore SHALL resample derived placement and disposal SHALL detach bindings.

#### Scenario: Run a cooldown for 600 frames

- **WHEN** sweep, tint and dash phase change on every frame for 600 frames after preparation
- **THEN** the same vertex storage supplies each update, vector rebuild count remains zero and no unrelated layout or repeated visible-signal warning occurs

#### Scenario: Inspect a changed shape

- **WHEN** a translated polyline changes topology across a rounded clip, then the HUD restores and unmounts
- **THEN** inspection and pixels agree at the clipped edge on the change frame, restored anchors follow the selected sample and later writes produce no notifications to the retired tree

### Requirement: Dependency-aware HUD text updates

Changing fixed-width single-line text SHALL skip unrelated layout when external geometry and baseline are fixed. Changes affecting metrics, fallback, intrinsic size, wrapping, automatic parent size, clipping or ellipsis SHALL propagate to actual dependents.

#### Scenario: Count down and switch fonts

- **WHEN** 100 fixed-size counters change digits, then one switches to a taller fallback and another becomes ellipsized
- **THEN** ordinary ticks repaint without unrelated layout, while affected measurements, baselines and clipping update on the first dependent frame
