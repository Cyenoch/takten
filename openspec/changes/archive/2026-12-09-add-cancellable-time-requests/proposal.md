## Why

A run ending early needs to release its pending hit-stop and slow motion. Dramatic slow motion also needs control over the shape of recovery.

## What Changes

- Return a release handle from each timed request.
- Accept an optional slow-motion recovery curve while keeping linear recovery as the default.

## Capabilities

### Modified Capabilities

- `system-ecs-determinism` adds a timed request lifecycle under presentation time control.

## Impact

The `@takten/core` `App.time` API gains independent cancellation and customizable recovery.
