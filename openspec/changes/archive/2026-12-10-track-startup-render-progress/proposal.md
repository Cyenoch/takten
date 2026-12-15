## Why

The start screen reaches 100% after scene downloads, but renderer warmup can take several more seconds before the first frame. The full bar makes both development and web releases look stuck.

## What Changes

- Count renderer preparation and the first frame in startup progress.
- Keep existing shader warmup and download retry behavior.

## Impact

- `system-rendering-shaders`, `@takten/render`, `@takten/render-pixi`, and the shared game startup path.
