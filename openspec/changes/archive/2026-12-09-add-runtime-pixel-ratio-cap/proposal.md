# Runtime pixel ratio cap

## Why

Games need to change canvas resolution from graphics settings and keep that choice when the platform resizes the viewport.

## What Changes

- Add `RenderApi.setMaxPixelRatio(max)` to change the renderer's canvas pixel ratio cap immediately.
- Apply the cap to subsequent platform and explicit resizes, alongside any view budget.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` gains runtime canvas resolution control.

## Impact

The render contract exposes the cap setter. Pixi uses its existing initialization option as the starting cap.
