## Why

Transient geometry and instance buffers need a lifetime shorter than the app session.

## What Changes

Allow callers to register releasable mesh and outline definitions or explicitly remove instance sets after despawning the entities that use them.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` adds runtime shape registration lifetimes.

## Impact

`@takten/shapes` owns runtime geometry on all targets. Existing shape components consume the new handles.
