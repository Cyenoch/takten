# Proposal

## Why

Nearest sphere sweeps can pick a different collider from the complete list at the same distance. A ray leaving a terrain ridge can hit the face behind it and obstruct visibility.

## What Changes

Use the same candidate tests for complete and reusable queries. Keep surface and initial-overlap ordering, exact travel endpoints and filtered obstruction. Resolve terrain departures on the face ahead of the ray.

## Capabilities

### Modified Capabilities

- `system-physics3d` clarifies mixed-shape ties and ray origins on terrain seams.

## Impact

The deterministic Rapier backend owns these query decisions in committed scenes and edit previews. Existing callers can observe corrected hit identities, distances, normals and visibility.
