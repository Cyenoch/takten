# Transform2D

Component of @takten/transform.

Local transform, relative to the `ChildOf` parent (or the world when there is none). Rotation in radians, y down.

## Fields

- `x` (Position X): number in px. Default: `0`.
- `y` (Position Y): number in px. Default: `0`.
- `rotation`: angle in radians. Default: `0`.
- `scaleX`: number. Default: `1`.
- `scaleY`: number. Default: `1`.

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
