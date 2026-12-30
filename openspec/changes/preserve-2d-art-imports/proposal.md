# Preserve external 2D art through import and revision

## Why

Authors need to know which source features survive delivery. Partial DragonBones conversion and unsupported Tiled geometry can change gameplay or animation even when an output file exists.

## What Changes

- Report fidelity and preserve local work across layered images, skeletal animation, Tiled and LDtk revisions.
- Retain mesh deformation, animated IK, cue timing and skin selection through supported skeletal imports.

## Capabilities

### Modified Capabilities

- `module-content-assets` — Report fidelity and preserve local work across layered images, skeletal animation, Tiled and LDtk revisions.
- `system-tween-motion` — Retain mesh deformation, animated IK, cue timing and skin selection through supported skeletal imports.

## Impact

P2. Media importers, tile and animation compilers, asset browser and build diagnostics. Work can start independently. Final integration consumes `protect-2d-map-edits`, `author-2d-character-rigs`.
