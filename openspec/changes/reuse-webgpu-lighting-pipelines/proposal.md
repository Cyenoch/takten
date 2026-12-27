# Proposal

## Why

A moving camera brings different local lights into view. On macOS WebKit with WebGPU, switching these lights can compile several variants of every visible PBR material during a single frame. A player descending toward a populated area can experience repeated pauses lasting several seconds.

## What Changes

- Reuse the WebGPU lighting pipeline when only the admitted unshadowed point and spot lights change after their first use.
- Keep the shader layout for a given cascaded sun stable across a temporary shadow disable, while allowing the depth maps to be released.
- Check per-view contributions, shadow recovery and pipeline creation with the real GPU backends.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` gains a bounded pipeline reuse requirement for moving between groups of local lights.

## Impact

The change is local to the spatial WebGPU path and the render-pixi pixel suite. It uses the installed Three.js lighting addon, the current graphics components and the existing per-tier light and shadow budgets.
