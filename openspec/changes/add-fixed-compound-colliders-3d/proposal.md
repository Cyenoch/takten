# Proposal

## Why

Dense fixed scenery can dominate simulation storage and rollback time. A 2 km square test scene with a 500 by 500 cell heightfield, 32 characters, 10,000 trunks, 200 buildings and 1,000 cover boxes needs 7,012,828 physics image bytes even with all scenery attached to one fixed body.

## What Changes

- Let authors place a named group of locally oriented solid boxes and cylinders as one fixed collider with one identity and surface.
- Use native compound geometry for authoritative physics, queries, static character prediction and rollback. Keep the same local poses in build and editor surfaces.
- Preserve individually addressable colliders for independently interactive objects.
- Keep rays on the authored heightfield at every resolution, including both sides of a grid line and either direction of approach. Return compound hits at the inclusive range limit.
- Sweep a sphere against the finite terrain surface, including ridges and corners. Use the same contact geometry for the motor's upright cap probes in prediction and authority.
- Confirm upright landings on individual boxes and grouped solids at the solved pose, including contacts near the motor skin.
- Bound ground snapping at an already touching box or compound and preserve tangential travel through a clear passage while respecting steps, walls and ceilings. Reuse clearance shapes across changing velocities without evicting warmed query shapes.
- Preserve the configured cap separation when a supported motor snaps down a continuous inclined box face.
- Measure complete snapshot, restore and motor costs including dense terrain and 32 simultaneous characters.

## Capabilities

### Modified Capabilities

- `system-physics3d` gains named fixed compound geometry and its observable identity, validation, placement and restoration rules. It also specifies ray coverage at terrain grid lines, the inclusive cast limit and sphere contacts with terrain.

## Impact

The physics feature owns the catalog, component and authoring contract. The existing deterministic Rapier provider supplies the native shape. Build and editor tools consume the same catalog. Scene authors opt in per collider and size the existing full solver image for their workload.
