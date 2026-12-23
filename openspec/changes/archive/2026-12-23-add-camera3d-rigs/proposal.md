# Proposal

## Why

Sunshift places its camera with game-specific transform arithmetic every frame. A player needs to follow and orbit a moving character through a narrow gate, switch shots and still pick exactly what the screen shows.

## What Changes

- Attach a follow or orbit rig to an existing `Camera3D`. Accept local seat-specific controls and support perspective and orthographic framing.
- Offer collision protection against committed physics. Keep the near plane clear when space permits, report an obstructed start and ease back out after a blocker moves.
- Blend compatible shots from the last displayed pose, including interrupted transitions. Reset transient motion on discontinuities.
- Let 2D and 3D transitions select real or scaled time. Resolve a specific displayed view by World, camera and destination, including an explicit 2D projection before first display.
- Preview the resolved shot and its constraints in the editor. Use that same shot for projection, rays, picking and capture.

## Capabilities

### Modified Capabilities

- `system-camera-viewport` defines rig control, obstruction and transition semantics, with 2D and 3D sample selection.
- `module-editor-launcher` adds inspection and audition of a game rig.
- `module-playtest-replay` defines discontinuities, held views and recording actions through a rig.

## Impact

`@takten/camera` resolves shots before `@takten/render` publishes views. An optional integration reads `Physics3D`. Transform-driven cameras keep their direct path. Games can adopt rigs independently of collision baking, character motion, navigation and audio.

The first route follows the Sunshift courier onto the lift, orbits near the gate and switches shots mid-blend. See the [design](design.md) and [tasks](tasks.md).
