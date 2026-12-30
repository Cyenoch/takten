# Batch interleaved 2D materials in drawing order

## Why

In a 4,000-sprite scene, moving the same 500 shaded sprites from a contiguous run to every eighth slot raises frame draws from 14 to 1,012. Alternating two source textures can also split almost every shaded draw.

## What Changes

- Bound draw growth for compatible interleaved materials and multiple textures while preserving transparent order and blend semantics.
- Offer measured atlas groupings from usage evidence and expose splits that still cost a draw.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` — Bound draw growth for compatible interleaved materials and multiple textures while preserving transparent order and blend semantics.
- `module-content-assets` — Offer measured atlas groupings from usage evidence and expose splits that still cost a draw.

## Impact

P1. Pixi sprite batches, shader preparation, atlas planning and frame diagnostics. Work can start independently. Final integration consumes `measure-2d-gameplay`.
