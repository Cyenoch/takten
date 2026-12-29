## Why

A level designer can place a Terrain3D tile but must leave the editor to change its elevation. An immutable named heightfield has no edit history or paintable surface. Games often repeat the renderer’s height interpolation to place props and actors.

## What Changes

- Give the existing Terrain3D heightfield an optional vertex tint and share triangle height sampling with games and tools.
- Provide opt-in terrain data documents and a deterministic stroke command through the existing edit session. Support sculpting, leveling, smoothing and tint painting.
- Add a terrain tool in the 3D viewport with hit preview, brush options, cancellation, undo and redo. Preview edited terrain in the same application without rebuilding unrelated geometry.
- Let projects preview their own grounding rules on selected 3D branches while editing terrain. Keep transform fields and edit history in authored coordinates.
- Let a project declare that fixed steps read its terrain. Include those heightfields and their effective placements in recording compatibility and preserve the captured simulation inputs during Play.
- Give fixed-step pointer queries the first front-facing intersection with a transformed heightfield. Keep project grounding relative to the parent already shared by a prop and its terrain.

## Capabilities

### Modified Capabilities

- `system-3d-rendering`: named heightfield updates, sampling and vertex paint.
- `module-editor-launcher`: viewport terrain editing with document history and project-defined display offsets.
- `module-playtest-replay`: recording identity and hot updates for project-declared terrain inputs.

## Impact

The change affects math, graphics3d authoring, 3D transform sampling, terrain caches in both spatial backends and the editor. Scene compilation and Play use a project declaration on the data kind to include simulation inputs in recordings. Existing games may keep registering plain heightfields.
