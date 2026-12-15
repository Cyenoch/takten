## ADDED Requirements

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
