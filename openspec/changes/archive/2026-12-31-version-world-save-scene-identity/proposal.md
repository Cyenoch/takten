# Version scene identities in World saves

## Why

A World save stores scene origins as table indices. Adding a part before an existing one can silently assign saved state to a different part, even when the World passes every layout check.

## What Changes

- Bind a saved World to the simulation revisions of its active scene, recorded transition targets and surviving scene origins.
- Validate those revisions before installing the image. Report the conflicting scene and keep the running World available for recovery.
- Allow the same simulation to load across presentation changes and different sets of unrelated, preloaded scenes.
- **BREAKING** Introduce the metadata at the next World save format change. An old scene image alone cannot prove its origin. Retain access through the matching build or a migration with verified source content.

## Capabilities

### New Capabilities

### Modified Capabilities

- `module-scene-prefabs` defines which simulation references and layout data identify a saved scene.
- `system-save-persistence` defines the version boundary, validation order and failure behavior of World saves.

## Impact

This proposal is for the next coordinated save format release. It affects `@takten/scene/runtime`, `@takten/save` and games that embed World images in a save kind. ECS snapshots and rollback continue to use their existing Arena format. Data saves retain their game-defined schemas and migrations.
