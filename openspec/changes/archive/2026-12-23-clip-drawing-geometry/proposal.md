# Proposal

## Why

A custom drawing can extend beyond its layout rectangle. In Frostline the storm projected past both sides of the tactical map and covered the controls because the clip decision only saw the drawing's box.

## What Changes

- Include the bounds of custom triangles when deciding whether a window clips its children.
- Share the bounds of the current drawing across inspection and Pixi rendering.

## Capabilities

### Modified Capabilities

- `system-ui-reactivity` covers drawing geometry in an overflow window, including reactive mesh replacement.

## Impact

The shared UI clip classifier and Pixi draw ordering consume the same measured geometry. Game authors continue to use `Drawing` inside a clipping `Box`.
