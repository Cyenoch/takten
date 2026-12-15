# PhysicalBone2D

Component of @takten/animation.

A bone that physics can take over: a body that follows the animation until `setPhysicalBones` lets it fall. While
`active`, clips, inverse kinematics and jiggle leave the bone's place alone. Needs `animationPhysicsPlugin`; its body
and joint are built at the end of the first step, or at once by `addPhysicalBone`.

## Fields

- `radius`: number of at least 0 in px. Default: `4`. Half the thickness of the bone's body, in world units.
- `active` (Moved by physics): true or false. Default: `false`. Physics moves the bone. Change it with `setPhysicalBones`.
- `follow` (Follows the animation): number from 0 to 1. Default: `0`. While `active`: how strongly the bone turns towards the angle the animation gives it, relative to its parent. 0 hangs limp, 1 holds the pose in each step against gravity and hits.

## Example

With the defaults:

```json
{
  "PhysicalBone2D": {}
}
```
