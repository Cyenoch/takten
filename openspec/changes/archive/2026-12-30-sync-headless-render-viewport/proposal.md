# Match headless projection to the host viewport

## Why

A portrait test with a 400 × 800 platform currently projects onto a 1280 × 720 surface. A resize before the first simulation step also leaves the renderer at the default size. A test can therefore pass with the wrong camera or pointer coordinates.

## What Changes

- Use the viewport of a supplied platform for headless rendering and follow its resize events for the app lifetime.
- Keep explicit surface sizes under caller control and support file readers without a viewport.
- Check projection at step zero and across pixel density changes through the normal test host.

## Capabilities

### Modified Capabilities

- `system-camera-viewport` — Bind headless projection to the logical size and density of the supplied host.

## Impact

The change belongs to `@takten/render`. It affects headless games, CLI runs and in-process tests that pass a platform to the renderer. Tests that need a fixed canvas can specify `size`.
