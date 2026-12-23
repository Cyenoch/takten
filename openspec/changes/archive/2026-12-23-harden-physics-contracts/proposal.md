## Why

Live edits to locks, joint filtering and body type can leave motion or contacts from the previous configuration. A level can also produce different collision bounds in the editor, command line and game.

## What Changes

- Apply motion constraints and joint changes at the fixed-step boundary, including after restore.
- Wake affected 3D bodies on gravity changes and clear stale velocity on fixed bodies.
- Preserve valid thin geometry and compound footprints, reject invalid outlines and align tool queries with authored shapes.
- Exercise transitions on the supported backends and check rollback storage against the existing benchmark budget.

## Capabilities

### Modified Capabilities

- `system-physics2d` — consistent locks, joint endpoints and reaction loads, geometry and authored collision queries.
- `system-physics3d` — changes to degrees of freedom, motion type, gravity and joint contact policy.

## Impact

Physics features, simulation backends, scene authoring, editor handles, CLI and MCP queries, and the 3D rollback benchmark. Games relying on residual velocities or malformed geometry will observe corrected behavior.
