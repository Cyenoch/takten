# Make component field permissions consistent

## Why

Adding a unit through explicit registration can drop a discovered numeric range. A field such as Lampwright's `Lamp.lit` can be hidden in the Editor yet accepted by a command and compiled into a scene.

## What Changes

- Normalize inline declarations and explicit authoring entries once, with documented conflict rules and source locations.
- Separate display hints, initial values, system state, derived values and permitted sandbox edits. Publish the result to inspectors, types, schemas and agents.
- **BREAKING** Reject forbidden persisted fields across all input paths. Diagnose affected projects and supply versioned migrations for shipped content.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-cli-mcp` Expose field permissions and constraints consistently in machine-readable and generated references.
- `module-scene-prefabs` Enforce field ownership in documents, commands, compilation and promotion.
- `module-content-assets` Normalize field metadata across discovery and explicit registration.

## Impact

Affects the scene registry, build discovery, commands, session catalog, Editor and project authoring entries. This changes content validation and leaves ECS storage layout under the existing component schemas.

This change can ship independently.
