# AnimationPart

Component of @takten/animation.

Names an entity for the clips, skins and scripts of the animated entity above it: a track `arm:Transform2D.x`
moves the descendant whose `AnimationPart.id` is `partId("arm")`.

## Fields

- `id` (Part name): path of a part, or "" for none. Default: `""`. Edit in the source document.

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
