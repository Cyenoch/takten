# Bone2D

Component of @takten/animation.

A joint. It starts at its `Transform2D` and runs `length` along its own x axis; its children are `ChildOf` it.
The rest pose is the one skins are bound to and limits are measured from.

## Fields

- `length`: number of at least 0 in px. Default: `0`.
- `restX` (Rest position X): number in px. Default: `0`.
- `restY` (Rest position Y): number in px. Default: `0`.
- `restRotation`: angle in radians. Default: `0`.
- `restScaleX`: number. Default: `1`.
- `restScaleY`: number. Default: `1`.
- `minAngle`: angle in radians. Default: `-3.141592653589793`. How far the `ccd` solver may turn it from its rest rotation, in radians. The defaults do not limit it.
- `maxAngle`: angle in radians. Default: `3.141592653589793`.

## Example

From the preset Bone (`animation/bone`):

```json
{
  "Transform2D": {},
  "AnimationPart": {
    "id": "bone"
  },
  "Bone2D": {
    "length": 32
  }
}
```
