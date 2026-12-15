## Why

Compiling a fixed array with omitted coordinates shifts the remaining values into the wrong slots. A line through the origin can therefore draw with different geometry after its authored document is built.

## What changes

- Resolve explicit fixed-array positions and fill intervening slots with the declared element default.
- Use those same positions when displaying and editing a sparse array in the editor.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs`: preserve indexed fixed-array values in builds and edits.

## Impact

Scene compilation, the editor inspector and point handles, and scene/prefab regression tests.
