# Make 2D lighting follow visible coverage

## Why

Lights on hidden layers evict a visible shadow. A shader returning transparent black can also flatten a normal-mapped surface behind it.

## What Changes

- Allocate shadow rows per visible view and composite normals with the coverage of the rendered material, including masks and fades.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` — Allocate shadow rows per visible view and composite normals with the coverage of the rendered material, including masks and fades.

## Impact

P1. Light2D, Render material semantics and Pixi lighting passes on both graphics backends. This change can proceed independently.
