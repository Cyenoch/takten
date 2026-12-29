## Why

An impact on a tilted wall needs a single contact that gameplay, particle emitters, sounds and projected marks can share. A planar target centre or a later camera pick can place a mark across a doorway or move it when the camera changes.

## What Changes

- Resolve a finite segment against tagged hit volumes using the same world-space point and outward-normal convention as committed casts. Preserve the struck part and material independently.
- Expose the same contact data for an existing solver witness. Distinguish a miss and a start within a solid from a surface entry.
- Orient a `Decal3D` projector from the contact, including vertical and inverted surfaces. Allow callers to rotate the artwork about its normal.
- Exercise these public operations with transformed objects, competing hits, a replay and a rotated projector.

## Capabilities

### Modified Capabilities

- `system-physics3d` — Deterministic contact points, outward normals and part identity for authored volumes and committed hit data.
- `system-3d-rendering` — Contact-aligned placement of an existing projected decal.

## Impact

`@takten/physics3d` owns the hit result and part queries. `@takten/graphics3d` owns projector placement. Both use the existing `@takten/math` affine and geometry operations. Existing physics scenes, collider identities, renderer materials, shader interfaces and saved component layouts retain their contracts. Games choose damage rules, surface labels, mark budgets and lifetimes.
