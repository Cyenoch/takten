# Proposal

## Why

A reticle follows the pointer in UI units. A construction label follows a projected world point after the game has moved it clear of the toolbar. Both change during camera motion. Binding their coordinates to layout properties makes that movement compete with measuring text and placing controls.

## What Changes

- Let `Follow` take a screen point in UI units and align a chosen point on the drawn box with it during placement.
- Conceal the subtree while the point is unavailable and restore it on the next valid placement.
- Use the same placement lifecycle as world-space followers, including under transformed parents.

## Capabilities

### Modified Capabilities

- `system-ui-reactivity` adds screen-space tracking to the motion primitives.

## Impact

`@takten/ui` owns the public prop type, widget, tests and usage guide. Games can supply a pointer position or the result of their own projection and clamping. Existing 2D and 3D calls keep their coordinate systems.
