## Why

A game that holds its time (`app.time.hold(0)`) runs no step, and button edges exist only in steps: the button that paused the game cannot be heard to let it go on. UI navigation also hard-codes which gamepad buttons confirm and go back, so Start cannot close the menu it opened.

## What Changes

- `@takten/input`: `LiveInput.isDown`, `justPressed` and `justReleased` say what a button action did between two frames, whether or not a step ran. They are for presentation; the simulation keeps reading its input in steps. The per-frame poll now runs before the views, so that every other frame callback reads the same frame.
- `@takten/ui`: `navigation.pad` chooses the gamepad buttons for confirm, back, hold, previous and next; several buttons may do the same.

## Impact

`packages/input`, `packages/features/ui`. No change to recorded input or to step edges.
